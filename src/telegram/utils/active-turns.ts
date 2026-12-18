export type TurnToken = symbol;

export type AbortReason = "timeout" | "stop" | "user_stop" | "superseded" | "error";

export interface ActiveTurnStopper {
	stop: () => void;
}
export type TurnTimerHandle = ReturnType<typeof setInterval> | ActiveTurnStopper;

export interface ActiveTurn {
	abortController: AbortController;
	typingTimer?: TurnTimerHandle;
	startedAt: number;
	token: TurnToken;
	abortReason?: AbortReason;
	userId?: number;
	sentMessageIds: Set<number>;
	activeDraftId?: number;
	draftWasSent?: boolean;
	threadId?: number;
	statusNote?: string;
	steeringQueue?: string[];
}

export interface AbortedTurnArtifacts {
	messageIds: number[];
	draftId?: number;
	draftWasSent?: boolean;
	threadId?: number;
	timestamp: number;
}

const activeTurns = new Map<string, ActiveTurn>();
const lastAbortReasons = new Map<string, AbortReason>();
const abortedTurnArtifacts = new Map<string, AbortedTurnArtifacts>();

function stashAbortedArtifacts(key: string, turn: ActiveTurn): void {
	if (turn.sentMessageIds.size === 0 && turn.activeDraftId === undefined) return;
	if (abortedTurnArtifacts.size >= 500) {
		const first = abortedTurnArtifacts.keys().next().value;
		if (first !== undefined) abortedTurnArtifacts.delete(first);
	}
	const existing = abortedTurnArtifacts.get(key);
	const mergedIds = new Set<number>([
		...(existing?.messageIds ?? []),
		...Array.from(turn.sentMessageIds),
	]);
	abortedTurnArtifacts.set(key, {
		messageIds: Array.from(mergedIds),
		draftId: turn.activeDraftId ?? existing?.draftId,
		draftWasSent: Boolean(turn.draftWasSent || existing?.draftWasSent),
		threadId: turn.threadId ?? existing?.threadId,
		timestamp: Date.now(),
	});
}
export interface ChatAbortEpochRecord {
	timestampMs: number;
	userId?: number;
}

const chatAbortEpochs = new Map<string, ChatAbortEpochRecord | number>();

export function setChatAbortEpoch(chatId: number, timestampMs: number, userId?: number): void {
	if (chatAbortEpochs.size >= 5000) {
		const firstKey = chatAbortEpochs.keys().next().value;
		if (firstKey !== undefined) {
			chatAbortEpochs.delete(firstKey);
		}
	}
	if (userId !== undefined) {
		const rec: ChatAbortEpochRecord = { timestampMs, userId };
		chatAbortEpochs.set(getTurnKey(chatId, userId), rec);
	} else {
		chatAbortEpochs.set(String(chatId), timestampMs);
	}
}

export function getChatAbortEpoch(
	chatId: number,
	userId?: number,
): ChatAbortEpochRecord | number | undefined {
	const chatWide = chatAbortEpochs.get(String(chatId));
	if (userId !== undefined && chatId < 0) {
		const scoped = chatAbortEpochs.get(getTurnKey(chatId, userId));
		if (scoped === undefined) return chatWide;
		if (chatWide === undefined) return scoped;
		const scopedTs = typeof scoped === "number" ? scoped : scoped.timestampMs;
		const chatWideTs = typeof chatWide === "number" ? chatWide : chatWide.timestampMs;
		return scopedTs >= chatWideTs ? scoped : chatWide;
	}
	return chatWide;
}

function getTurnKey(chatId: number, userId?: number): string {
	if (chatId < 0 && userId !== undefined) {
		return `${chatId}:${userId}`;
	}
	return String(chatId);
}

function recordLastAbortReason(key: string, reason: AbortReason): void {
	if (lastAbortReasons.size >= 1000) {
		const firstKey = lastAbortReasons.keys().next().value;
		if (firstKey !== undefined) {
			lastAbortReasons.delete(firstKey);
		}
	}
	lastAbortReasons.set(key, reason);
}

function stopTurnTimer(timer?: TurnTimerHandle): void {
	if (!timer) return;
	if (typeof timer === "object" && "stop" in timer && typeof timer.stop === "function") {
		timer.stop();
	} else {
		clearInterval(timer as ReturnType<typeof setInterval>);
	}
}

/**
 * Register an active turn for a chat so it can be aborted externally (e.g. by /stop).
 * When userId is provided in group chats (chatId < 0), keyed by `${chatId}:${userId}`.
 */
export function registerActiveTurn(
	chatId: number,
	ac: AbortController,
	typingTimer?: TurnTimerHandle,
	userId?: number,
): TurnToken {
	const key = getTurnKey(chatId, userId);
	const existing = activeTurns.get(key);
	if (existing) {
		existing.abortReason = "superseded";
		recordLastAbortReason(key, "superseded");
		try {
			existing.abortController.abort("superseded");
		} catch {}
		stopTurnTimer(existing.typingTimer);
	}
	const token = Symbol("turn");
	if (existing) {
		stashAbortedArtifacts(key, existing);
	}
	activeTurns.set(key, {
		abortController: ac,
		typingTimer,
		startedAt: Date.now(),
		token,
		userId,
		sentMessageIds: new Set<number>(),
	});
	return token;
}

/**
 * Unregister the active turn for a chat when completed.
 * If token is provided, only removes if the currently registered turn matches the token.
 * Returns true if turn was removed, false if not found or token mismatched.
 */
export function unregisterActiveTurn(chatId: number, token?: TurnToken, userId?: number): boolean {
	const key = getTurnKey(chatId, userId);
	const turn = activeTurns.get(key);
	if (turn && (token === undefined || turn.token === token)) {
		activeTurns.delete(key);
		lastAbortReasons.delete(key);
		return true;
	}

	if (token !== undefined) {
		for (const [k, t] of activeTurns.entries()) {
			if ((k === String(chatId) || k.startsWith(`${chatId}:`)) && t.token === token) {
				activeTurns.delete(k);
				lastAbortReasons.delete(k);
				return true;
			}
		}
	}

	if (userId !== undefined) {
		const defaultTurn = activeTurns.get(String(chatId));
		if (defaultTurn && (token === undefined || defaultTurn.token === token)) {
			activeTurns.delete(String(chatId));
			lastAbortReasons.delete(String(chatId));
			return true;
		}
	}

	return false;
}

/**
 * Abort active turn for a chat:
 * Records abort reason, aborts controller, clears typing interval, removes entry.
 * Returns true if an active turn was aborted, false otherwise.
 */
export function abortActiveTurn(
	chatId: number,
	reason: AbortReason = "stop",
	userId?: number,
): boolean {
	if (userId !== undefined) {
		const key = getTurnKey(chatId, userId);
		let turn = activeTurns.get(key);
		let targetKey = key;
		if (!turn && chatId < 0) {
			turn = activeTurns.get(String(chatId));
			targetKey = String(chatId);
		}
		if (!turn) return false;
		turn.abortReason = reason;
		recordLastAbortReason(targetKey, reason);
		stashAbortedArtifacts(targetKey, turn);
		try {
			turn.abortController.abort(reason);
		} catch {}
		stopTurnTimer(turn.typingTimer);
		activeTurns.delete(targetKey);
		return true;
	}

	let abortedAny = false;
	const defaultKey = String(chatId);
	const turn = activeTurns.get(defaultKey);
	if (turn) {
		turn.abortReason = reason;
		recordLastAbortReason(defaultKey, reason);
		stashAbortedArtifacts(defaultKey, turn);
		try {
			turn.abortController.abort(reason);
		} catch {}
		stopTurnTimer(turn.typingTimer);
		activeTurns.delete(defaultKey);
		abortedAny = true;
	}

	for (const [k, t] of activeTurns.entries()) {
		if (k.startsWith(`${chatId}:`)) {
			t.abortReason = reason;
			recordLastAbortReason(k, reason);
			stashAbortedArtifacts(k, t);
			try {
				t.abortController.abort(reason);
			} catch {}
			stopTurnTimer(t.typingTimer);
			activeTurns.delete(k);
			abortedAny = true;
		}
	}
	return abortedAny;
}

/**
 * Track a Telegram message ID emitted during an active turn (tool status bubble,
 * retry bubble, or tool-sent media/message) so it can be deleted if the turn is aborted.
 */
export function registerTurnMessageId(
	chatId: number,
	messageId: number | undefined | null,
	userId?: number,
): void {
	if (!messageId || messageId <= 0) return;
	const turn = getActiveTurn(chatId, userId);
	if (turn) {
		turn.sentMessageIds.add(messageId);
		return;
	}
	const key = getTurnKey(chatId, userId);
	const stashed = abortedTurnArtifacts.get(key) ?? abortedTurnArtifacts.get(String(chatId));
	if (stashed && !stashed.messageIds.includes(messageId)) {
		stashed.messageIds.push(messageId);
	}
}

/**
 * Track an active Bot API 9.5/10.3 streaming draft ID for immediate wipe on abort.
 */
export function registerTurnDraftId(
	chatId: number,
	draftId: number | undefined,
	userId?: number,
	threadId?: number,
): void {
	if (!draftId) return;
	const turn = getActiveTurn(chatId, userId);
	if (turn) {
		turn.activeDraftId = draftId;
		if (threadId !== undefined) turn.threadId = threadId;
	}
}

/**
 * Mark that at least one draft frame was dispatched to Telegram for this turn.
 */
export function markTurnDraftSent(chatId: number, userId?: number): void {
	const turn = getActiveTurn(chatId, userId);
	if (turn) {
		turn.draftWasSent = true;
		return;
	}
	const key = getTurnKey(chatId, userId);
	const stashed = abortedTurnArtifacts.get(key) ?? abortedTurnArtifacts.get(String(chatId));
	if (stashed) {
		stashed.draftWasSent = true;
	}
}

/**
 * Consume active turn draft ID and sent status.
 * Used during response delivery to ensure the Telegram client draft slot is cleared.
 */
export function consumeTurnDraftId(
	chatId: number,
	userId?: number,
): { draftId?: number; draftWasSent?: boolean; threadId?: number } {
	const turn = getActiveTurn(chatId, userId);
	if (!turn) return {};
	const draftId = turn.activeDraftId;
	const draftWasSent = turn.draftWasSent;
	const threadId = turn.threadId;
	turn.activeDraftId = undefined;
	turn.draftWasSent = false;
	return { draftId, draftWasSent, threadId };
}

/**
 * Deletes all messages, tool status logs, and streaming drafts generated during an aborted turn.
 * IMPORTANT: Never pass `text: ""` to `sendMessageDraft` on abort, as empty text triggers
 * Telegram's 30-second 'Thinking…' (`...`) placeholder and locks the user's Send button!
 * Instead, in Private Chats (`chatId > 0`) when a draft was sent and aborted via /stop or inline button,
 * flush and immediately delete a transient message so the client unlocks the Send button in 0ms.
 */
export async function cleanupTurnArtifacts(
	api:
		| {
				sendMessage?: (
					chatId: number,
					text: string,
					other?: Record<string, unknown>,
				) => Promise<{ message_id?: number } | unknown>;
				deleteMessage?: (chatId: number, messageId: number) => Promise<unknown>;
				deleteMessages?: (chatId: number, messageIds: number[]) => Promise<unknown>;
				raw?: Record<string, (payload: Record<string, unknown>) => Promise<unknown>>;
		  }
		| undefined,
	chatId: number,
	userId?: number,
	extraMessageIds?: Array<number | null | undefined>,
	options?: { skipDraftFlush?: boolean },
): Promise<number> {
	if (!api) return 0;
	const collectedIds = new Set<number>();
	let draftId: number | undefined;
	let draftWasSent = false;
	let threadId: number | undefined;

	if (extraMessageIds) {
		for (const id of extraMessageIds) {
			if (typeof id === "number" && id > 0) collectedIds.add(id);
		}
	}

	const active = getActiveTurn(chatId, userId);
	if (active) {
		for (const id of active.sentMessageIds) collectedIds.add(id);
		active.sentMessageIds.clear();
		if (active.activeDraftId) draftId = active.activeDraftId;
		if (active.draftWasSent) draftWasSent = true;
		if (active.threadId) threadId = active.threadId;
		active.activeDraftId = undefined;
		active.draftWasSent = false;
	}

	const keysToCheck =
		userId !== undefined
			? [getTurnKey(chatId, userId), String(chatId)]
			: [
					String(chatId),
					...Array.from(abortedTurnArtifacts.keys()).filter((k) => k.startsWith(`${chatId}:`)),
				];

	for (const k of keysToCheck) {
		const stashed = abortedTurnArtifacts.get(k);
		if (stashed) {
			for (const id of stashed.messageIds) collectedIds.add(id);
			if (!draftId && stashed.draftId) draftId = stashed.draftId;
			if (stashed.draftWasSent) draftWasSent = true;
			if (!threadId && stashed.threadId) threadId = stashed.threadId;
			abortedTurnArtifacts.delete(k);
		}
	}

	// 1. In Private Chats (chatId > 0), if a streaming draft was active and not stopped via native stopped_message_generation,
	// flush the pending draft slot with a silent transient message and delete it immediately to unlock the Send button without 3-dots lock!
	if (
		!options?.skipDraftFlush &&
		chatId > 0 &&
		draftId &&
		draftWasSent &&
		typeof api.sendMessage === "function" &&
		typeof api.deleteMessage === "function"
	) {
		try {
			const sent = (await api.sendMessage(chatId, "─", {
				disable_notification: true,
				...(threadId !== undefined ? { message_thread_id: threadId } : {}),
			})) as { message_id?: number } | undefined;
			if (sent && typeof sent.message_id === "number" && sent.message_id > 0) {
				await api.deleteMessage(chatId, sent.message_id).catch(() => {});
			}
		} catch {}
	}

	// 2. Delete all messages/media/tool-logs sent in this turn
	const ids = Array.from(collectedIds).filter((id) => id > 0);
	if (ids.length === 0) return 0;

	if (ids.length > 1 && typeof api.deleteMessages === "function") {
		try {
			await api.deleteMessages(chatId, ids);
			return ids.length;
		} catch {}
	}

	if (typeof api.deleteMessage === "function") {
		await Promise.allSettled(ids.map((id) => api.deleteMessage!(chatId, id).catch(() => {})));
	}
	return ids.length;
}

/**
 * Retrieve the active turn object for a chat if present.
 */
export function getActiveTurn(chatId: number, userId?: number): ActiveTurn | undefined {
	if (userId !== undefined) {
		const specific = activeTurns.get(getTurnKey(chatId, userId));
		if (specific) return specific;
		return activeTurns.get(String(chatId));
	}
	const defaultTurn = activeTurns.get(String(chatId));
	if (defaultTurn) return defaultTurn;
	if (chatId < 0) {
		for (const [k, turn] of activeTurns.entries()) {
			if (k.startsWith(`${chatId}:`)) return turn;
		}
	}
	return undefined;
}

/**
 * Check if a chat currently has an active turn.
 */
export function hasActiveTurn(chatId: number, userId?: number): boolean {
	if (userId !== undefined) {
		return activeTurns.has(getTurnKey(chatId, userId)) || activeTurns.has(String(chatId));
	}
	if (activeTurns.has(String(chatId))) return true;
	if (chatId < 0) {
		for (const k of activeTurns.keys()) {
			if (k.startsWith(`${chatId}:`)) return true;
		}
	}
	return false;
}

export function getActiveTurnCount(): number {
	return activeTurns.size;
}

/**
 * Pushes a mid-turn guidance instruction to an active running turn.
 * Returns true if an active turn was found and instruction was queued, false otherwise.
 */
export function steerTurn(
	chatId: number,
	text: string,
	userId?: number,
	adminUserId?: number,
): boolean {
	const trimmed = text.trim();
	if (!trimmed) return false;

	const isOwner = Boolean(adminUserId && userId === adminUserId);
	let turn: ActiveTurn | undefined;
	if (chatId < 0 && userId !== undefined && !isOwner) {
		turn = activeTurns.get(getTurnKey(chatId, userId));
	} else {
		turn = getActiveTurn(chatId, userId);
		if (!turn && userId !== undefined && (chatId > 0 || isOwner)) {
			turn = getActiveTurn(chatId);
		}
	}
	// Fallback 1: match by userId across guest mode or thread isolated keys
	if (!turn && userId !== undefined) {
		for (const t of activeTurns.values()) {
			if (t.userId === userId) {
				turn = t;
				break;
			}
		}
	}
	// Fallback 2: if owner, match any currently active running turn
	if (!turn && isOwner && activeTurns.size > 0) {
		turn = activeTurns.values().next().value;
	}
	if (!turn) return false;

	if (!turn.steeringQueue) {
		turn.steeringQueue = [];
	}
	turn.steeringQueue.push(trimmed);
	return true;
}

/**
 * Atomically drains and returns all pending mid-turn steering instructions for an active turn.
 */
export function drainTurnSteering(chatId: number, userId?: number): string[] {
	let turn = getActiveTurn(chatId, userId);
	if (!turn && userId !== undefined) {
		turn = getActiveTurn(chatId);
	}
	if (!turn?.steeringQueue || turn.steeringQueue.length === 0) {
		return [];
	}
	const queued = [...turn.steeringQueue];
	turn.steeringQueue = [];
	return queued;
}

export function setActiveTurnStatus(chatId: number, statusNote: string, userId?: number): void {
	const turn = getActiveTurn(chatId, userId);
	if (turn) {
		turn.statusNote = statusNote;
	}
}

export function _resetActiveTurnsForTesting(): void {
	for (const turn of activeTurns.values()) {
		try {
			turn.abortController.abort();
		} catch {}
		stopTurnTimer(turn.typingTimer);
	}
	activeTurns.clear();
	lastAbortReasons.clear();
	chatAbortEpochs.clear();
	abortedTurnArtifacts.clear();
}
