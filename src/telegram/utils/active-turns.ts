export type TurnToken = symbol;

export type AbortReason = "timeout" | "stop" | "user_stop" | "user_steer" | "superseded" | "error";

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

export interface ChatAbortEpochRecord {
	timestampMs: number;
	userId?: number;
}

const MAX_ABORTED_ARTIFACTS = 500;
const MAX_ABORT_EPOCHS = 5000;
const MAX_ABORT_REASONS = 1000;
const ABORTED_ARTIFACT_TTL_MS = 10 * 60_000;
const DRAFT_EXPIRY_MS = 35_000;
const MAX_DELETE_MESSAGES_BATCH = 100;

const activeTurns = new Map<string, ActiveTurn>();
const lastAbortReasons = new Map<string, AbortReason>();
const abortedTurnArtifacts = new Map<string, AbortedTurnArtifacts>();
const chatAbortEpochs = new Map<string, ChatAbortEpochRecord | number>();

function getTurnKey(chatId: number, userId?: number, threadId?: number): string {
	if (chatId < 0 && threadId !== undefined) {
		return userId !== undefined ? `${chatId}:t${threadId}:${userId}` : `${chatId}:t${threadId}`;
	}
	if (chatId < 0 && userId !== undefined) {
		return `${chatId}:${userId}`;
	}
	return String(chatId);
}

function setBoundedLru<K, V>(map: Map<K, V>, key: K, value: V, maxSize: number): void {
	if (map.has(key)) {
		map.delete(key);
	} else if (map.size >= maxSize) {
		const oldest = map.keys().next().value;
		if (oldest !== undefined) map.delete(oldest);
	}
	map.set(key, value);
}

function pruneExpiredAbortedArtifacts(now: number): void {
	if (abortedTurnArtifacts.size === 0) return;
	for (const [key, artifact] of abortedTurnArtifacts) {
		if (now - artifact.timestamp > ABORTED_ARTIFACT_TTL_MS) {
			abortedTurnArtifacts.delete(key);
		}
	}
}

function stashAbortedArtifacts(key: string, turn: ActiveTurn): void {
	if (turn.sentMessageIds.size === 0 && turn.activeDraftId === undefined) return;
	const now = Date.now();
	const existing = abortedTurnArtifacts.get(key);
	const isExistingFresh =
		existing !== undefined && now - existing.timestamp <= ABORTED_ARTIFACT_TTL_MS;
	const existingDraftFresh =
		isExistingFresh && existing.draftWasSent && now - existing.timestamp <= DRAFT_EXPIRY_MS;

	const mergedIds = new Set<number>(isExistingFresh ? existing.messageIds : undefined);
	for (const id of turn.sentMessageIds) {
		mergedIds.add(id);
	}

	if (!isExistingFresh && abortedTurnArtifacts.size >= MAX_ABORTED_ARTIFACTS) {
		pruneExpiredAbortedArtifacts(now);
	}

	setBoundedLru(
		abortedTurnArtifacts,
		key,
		{
			messageIds: Array.from(mergedIds),
			draftId: turn.activeDraftId ?? (existingDraftFresh ? existing?.draftId : undefined),
			draftWasSent: Boolean(turn.draftWasSent || existingDraftFresh),
			threadId: turn.threadId ?? (isExistingFresh ? existing?.threadId : undefined),
			timestamp: now,
		},
		MAX_ABORTED_ARTIFACTS,
	);
}

export function setChatAbortEpoch(chatId: number, timestampMs: number, userId?: number): void {
	if (userId !== undefined) {
		const rec: ChatAbortEpochRecord = { timestampMs, userId };
		setBoundedLru(chatAbortEpochs, getTurnKey(chatId, userId), rec, MAX_ABORT_EPOCHS);
	} else {
		setBoundedLru(chatAbortEpochs, String(chatId), timestampMs, MAX_ABORT_EPOCHS);
	}
}

export function getChatAbortEpoch(
	chatId: number,
	userId?: number,
): ChatAbortEpochRecord | number | undefined {
	const chatKeyStr = String(chatId);
	const chatWide = chatAbortEpochs.get(chatKeyStr);
	if (userId !== undefined && chatId < 0) {
		const scoped = chatAbortEpochs.get(`${chatId}:${userId}`);
		if (scoped === undefined) return chatWide;
		if (chatWide === undefined) return scoped;
		const scopedTs = typeof scoped === "number" ? scoped : scoped.timestampMs;
		const chatWideTs = typeof chatWide === "number" ? chatWide : chatWide.timestampMs;
		return scopedTs >= chatWideTs ? scoped : chatWide;
	}
	return chatWide;
}

function recordLastAbortReason(key: string, reason: AbortReason): void {
	setBoundedLru(lastAbortReasons, key, reason, MAX_ABORT_REASONS);
}

function stopTurnTimer(timer?: TurnTimerHandle): void {
	if (!timer) return;
	if (typeof timer === "object" && "stop" in timer && typeof timer.stop === "function") {
		timer.stop();
	} else {
		clearInterval(timer as ReturnType<typeof setInterval>);
	}
}

function abortTurnEntry(key: string, turn: ActiveTurn, reason: AbortReason): void {
	turn.abortReason = reason;
	recordLastAbortReason(key, reason);
	stashAbortedArtifacts(key, turn);
	try {
		turn.abortController.abort(reason);
	} catch {}
	stopTurnTimer(turn.typingTimer);
	activeTurns.delete(key);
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
	threadId?: number,
): TurnToken {
	const key = getTurnKey(chatId, userId, threadId);
	const existing = activeTurns.get(key);
	if (existing) {
		abortTurnEntry(key, existing, "superseded");
	}
	const token = Symbol("turn");
	activeTurns.set(key, {
		abortController: ac,
		typingTimer,
		startedAt: Date.now(),
		token,
		userId,
		threadId,
		sentMessageIds: new Set<number>(),
	});
	return token;
}

/**
 * Unregister the active turn for a chat when completed.
 * If token is provided, only removes if the currently registered turn matches the token.
 * Returns true if turn was removed, false if not found or token mismatched.
 */
export function unregisterActiveTurn(
	chatId: number,
	token?: TurnToken,
	userId?: number,
	threadId?: number,
): boolean {
	const key = getTurnKey(chatId, userId, threadId);
	const turn = activeTurns.get(key);
	if (turn && (token === undefined || turn.token === token)) {
		stopTurnTimer(turn.typingTimer);
		activeTurns.delete(key);
		lastAbortReasons.delete(key);
		return true;
	}

	const chatKeyStr = String(chatId);
	if (token !== undefined) {
		const prefix = `${chatId}:`;
		for (const [k, t] of activeTurns) {
			if ((k === chatKeyStr || k.startsWith(prefix)) && t.token === token) {
				stopTurnTimer(t.typingTimer);
				activeTurns.delete(k);
				lastAbortReasons.delete(k);
				return true;
			}
		}
	}

	if (key !== chatKeyStr) {
		const defaultTurn = activeTurns.get(chatKeyStr);
		if (defaultTurn && (token === undefined || defaultTurn.token === token)) {
			stopTurnTimer(defaultTurn.typingTimer);
			activeTurns.delete(chatKeyStr);
			lastAbortReasons.delete(chatKeyStr);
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
	threadId?: number,
): boolean {
	const chatKeyStr = String(chatId);
	if (userId !== undefined || threadId !== undefined) {
		const key = getTurnKey(chatId, userId, threadId);
		let turn = activeTurns.get(key);
		let targetKey = key;
		if (!turn && threadId !== undefined && userId !== undefined) {
			const userKey = getTurnKey(chatId, userId);
			turn = activeTurns.get(userKey);
			targetKey = userKey;
		}
		if (!turn && key !== chatKeyStr) {
			turn = activeTurns.get(chatKeyStr);
			targetKey = chatKeyStr;
		}
		if (!turn) return false;
		abortTurnEntry(targetKey, turn, reason);
		return true;
	}

	let abortedAny = false;
	const defaultTurn = activeTurns.get(chatKeyStr);
	if (defaultTurn) {
		abortTurnEntry(chatKeyStr, defaultTurn, reason);
		abortedAny = true;
	}

	if (chatId < 0) {
		const prefix = `${chatId}:`;
		for (const [k, t] of activeTurns) {
			if (k.startsWith(prefix)) {
				abortTurnEntry(k, t, reason);
				abortedAny = true;
			}
		}
	}
	return abortedAny;
}

function getStashedArtifacts(chatId: number, userId?: number): AbortedTurnArtifacts | undefined {
	if (abortedTurnArtifacts.size === 0) return undefined;
	const key = getTurnKey(chatId, userId);
	const exact = abortedTurnArtifacts.get(key);
	if (exact) return exact;
	const chatKeyStr = String(chatId);
	return key !== chatKeyStr ? abortedTurnArtifacts.get(chatKeyStr) : undefined;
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
	const stashed = getStashedArtifacts(chatId, userId);
	if (stashed && !stashed.messageIds.includes(messageId)) {
		stashed.messageIds.push(messageId);
	}
}

/**
 * Track an active Bot API 9.5/10.4 streaming draft ID for immediate wipe on abort.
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
	const stashed = getStashedArtifacts(chatId, userId);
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

interface CleanupApiLike {
	sendMessage?: (
		chatId: number,
		text: string,
		other?: Record<string, unknown>,
	) => Promise<{ message_id?: number } | unknown>;
	deleteMessage?: (chatId: number, messageId: number) => Promise<unknown>;
	deleteMessages?: (chatId: number, messageIds: number[]) => Promise<unknown>;
	raw?: Record<string, (payload: Record<string, unknown>) => Promise<unknown>>;
}

function extractMessageId(value: unknown): number | undefined {
	if (typeof value !== "object" || value === null) return undefined;
	const id = (value as { message_id?: unknown }).message_id;
	return typeof id === "number" && id > 0 ? id : undefined;
}

/**
 * Deletes all messages, tool status logs, and streaming drafts generated during an aborted turn.
 * IMPORTANT: Never pass `text: ""` to `sendMessageDraft` on abort, as empty text triggers
 * Telegram's 30-second 'Thinking…' (`...`) placeholder and locks the user's Send button!
 * Instead, in Private Chats (`chatId > 0`) when a live draft was sent and aborted via /stop or inline button,
 * flush and immediately delete a transient message so the client unlocks the Send button in 0ms.
 */
export async function cleanupTurnArtifacts(
	api: CleanupApiLike | undefined,
	chatId: number,
	userId?: number,
	extraMessageIds?: Array<number | null | undefined>,
	options?: { skipDraftFlush?: boolean },
): Promise<number> {
	if (!api) return 0;
	const now = Date.now();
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
		if (active.threadId !== undefined) threadId = active.threadId;
		active.activeDraftId = undefined;
		active.draftWasSent = false;
	}

	if (abortedTurnArtifacts.size > 0) {
		const chatKeyStr = String(chatId);
		const keysToCheck: string[] = [];
		if (userId !== undefined) {
			const scopedKey = getTurnKey(chatId, userId);
			keysToCheck.push(scopedKey);
			if (scopedKey !== chatKeyStr) keysToCheck.push(chatKeyStr);
		} else {
			keysToCheck.push(chatKeyStr);
			if (chatId < 0) {
				const prefix = `${chatId}:`;
				for (const k of abortedTurnArtifacts.keys()) {
					if (k.startsWith(prefix)) keysToCheck.push(k);
				}
			}
		}

		for (const k of keysToCheck) {
			const stashed = abortedTurnArtifacts.get(k);
			if (!stashed) continue;
			abortedTurnArtifacts.delete(k);
			const ageMs = now - stashed.timestamp;
			if (ageMs > ABORTED_ARTIFACT_TTL_MS) continue;
			for (const id of stashed.messageIds) {
				if (id > 0) collectedIds.add(id);
			}
			if (ageMs <= DRAFT_EXPIRY_MS) {
				if (!draftId && stashed.draftId) draftId = stashed.draftId;
				if (stashed.draftWasSent) draftWasSent = true;
			}
			if (threadId === undefined && stashed.threadId !== undefined) {
				threadId = stashed.threadId;
			}
		}
	}

	const turnMessageCount = collectedIds.size;

	// 1. In Private Chats (chatId > 0), if a streaming draft was active and not stopped via native stopped_message_generation,
	// flush the pending draft slot with a silent transient message and delete it immediately to unlock the Send button without 3-dots lock!
	let transientMsgId: number | undefined;
	if (
		!options?.skipDraftFlush &&
		chatId > 0 &&
		draftId &&
		draftWasSent &&
		typeof api.sendMessage === "function" &&
		(typeof api.deleteMessage === "function" || typeof api.deleteMessages === "function")
	) {
		try {
			const sent = await api.sendMessage(chatId, "─", {
				disable_notification: true,
				...(threadId !== undefined ? { message_thread_id: threadId } : {}),
			});
			transientMsgId = extractMessageId(sent);
		} catch {}
	}

	// If we only have the transient flush message, delete it directly and return 0 turn messages deleted.
	if (turnMessageCount === 0) {
		if (transientMsgId !== undefined && typeof api.deleteMessage === "function") {
			await api.deleteMessage(chatId, transientMsgId).catch(() => {});
		}
		return 0;
	}

	// Batch the transient flush message together with turn messages to save an extra Telegram RTT.
	if (transientMsgId !== undefined) {
		collectedIds.add(transientMsgId);
	}

	// 2. Delete all messages/media/tool-logs sent in this turn (chunked to Telegram's 100-ID limit)
	const ids = Array.from(collectedIds);
	if (ids.length > 1 && typeof api.deleteMessages === "function") {
		for (let i = 0; i < ids.length; i += MAX_DELETE_MESSAGES_BATCH) {
			const batch = ids.slice(i, i + MAX_DELETE_MESSAGES_BATCH);
			try {
				await api.deleteMessages(chatId, batch);
			} catch {
				if (typeof api.deleteMessage === "function") {
					await Promise.allSettled(
						batch.map((id) => api.deleteMessage?.(chatId, id).catch(() => {})),
					);
				}
			}
		}
		return turnMessageCount;
	}

	if (typeof api.deleteMessage === "function") {
		await Promise.allSettled(ids.map((id) => api.deleteMessage?.(chatId, id).catch(() => {})));
	}
	return turnMessageCount;
}

/**
 * Retrieve the active turn object for a chat if present.
 */
export function getActiveTurn(
	chatId: number,
	userId?: number,
	threadId?: number,
): ActiveTurn | undefined {
	const chatKeyStr = String(chatId);
	if (userId !== undefined || threadId !== undefined) {
		const key = getTurnKey(chatId, userId, threadId);
		const specific = activeTurns.get(key);
		if (specific) return specific;
		if (threadId !== undefined && userId !== undefined) {
			const userSpecific = activeTurns.get(getTurnKey(chatId, userId));
			if (userSpecific) return userSpecific;
		}
		return key !== chatKeyStr ? activeTurns.get(chatKeyStr) : undefined;
	}
	const defaultTurn = activeTurns.get(chatKeyStr);
	if (defaultTurn) return defaultTurn;
	if (chatId < 0) {
		const prefix = `${chatId}:`;
		for (const [k, turn] of activeTurns) {
			if (k.startsWith(prefix)) return turn;
		}
	}
	return undefined;
}

/**
 * Check if a chat currently has an active turn.
 */
export function hasActiveTurn(chatId: number, userId?: number, threadId?: number): boolean {
	const chatKeyStr = String(chatId);
	if (userId !== undefined || threadId !== undefined) {
		const key = getTurnKey(chatId, userId, threadId);
		if (activeTurns.has(key)) return true;
		if (threadId !== undefined && userId !== undefined && activeTurns.has(getTurnKey(chatId, userId))) {
			return true;
		}
		return key !== chatKeyStr ? activeTurns.has(chatKeyStr) : false;
	}
	if (activeTurns.has(chatKeyStr)) return true;
	if (chatId < 0) {
		const prefix = `${chatId}:`;
		for (const k of activeTurns.keys()) {
			if (k.startsWith(prefix)) return true;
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
	const queued = turn.steeringQueue;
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
