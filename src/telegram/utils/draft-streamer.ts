import type { Api } from "grammy";
import { redactSensitiveSecrets } from "../../utils/secret-redactor";
import { markTurnDraftSent, registerTurnDraftId } from "./active-turns";
import {
	adjustSurrogateBoundary,
	escapeHtml,
	formatDurationShort,
	renderMiraThinkingText,
	repairUnclosedMarkdown,
	sanitizeUnclosedRichTags,
	type ToolPipelineItem,
} from "./formatter";

export interface LiveDraftStreamer {
	draftId: number;
	isSupported: () => boolean;
	isRichThinkingSupported: () => boolean;
	startThinking: (isFa?: boolean) => void;
	updateTools: (items: ToolPipelineItem[], isFa?: boolean) => void;
	updateSteps: (stepsMarkdown: string) => void;
	updateTasks: (
		tasksMarkdown: string,
		hasRunningTasks?: boolean,
		activeTaskLabel?: string,
		swarmTitle?: string,
	) => void;
	setCustomThinking: (label: string) => void;
	pushDelta: (accumulatedText: string) => void;
	clearOnAbort: () => Promise<void>;
	stop: () => void;
	finalize: () => void;
	waitForInFlight: () => Promise<void>;
}

/**
 * Bot API 9.5–10.3 @mira-Style Live Draft & Native <tg-thinking> Streamer (Private Chats Only).
 * - In Private Chats (`chatId > 0`):
 *   - Uses `sendRichMessageDraft` with `<tg-thinking>...</tg-thinking>` (`InputRichBlockThinking`)
 *     and a 1-second live elapsed timer (`1s` -> `2s` -> `3s`) updating in-place on the same `draft_id`.
 *   - Automatically falls back to `sendMessageDraft` if `sendRichMessageDraft` is unavailable.
 * - Never sends `text: ""` on abort (which would trigger Telegram's 30s 'Thinking…' 3-dots lock).
 */
const RETRY_AFTER_TRIGGER_RE = /\b429\b|too many requests|retry after/i;
const RETRY_AFTER_NUM_RE = /retry after\s+(\d+)/i;
const UNSUPPORTED_METHOD_RE = /method not found|unknown method|unsupported|sendRichMessageDraft/i;
const LABEL_CLEAN_RE = /[\r\n`]+/g;

let nextDraftIdSeq = Date.now() & 0x0fffffff || 1;
function allocateDraftId(): number {
	nextDraftIdSeq = (nextDraftIdSeq % 0x3fffffff) + 1;
	return nextDraftIdSeq;
}

export function createLiveDraftStreamer(params: {
	api: Api;
	chatId: number;
	threadId?: number;
	signal?: AbortSignal;
	userId?: number;
	throttleMs?: number;
	isPrivateChat?: boolean;
}): LiveDraftStreamer {
	const { api, chatId, threadId, signal, userId, throttleMs = 250 } = params;
	const isPrivateChat = params.isPrivateChat ?? chatId > 0;
	const draftId = allocateDraftId();
	if (isPrivateChat) {
		registerTurnDraftId(chatId, draftId, userId, threadId);
	}

	let latestText = "";
	let lastSentAt = 0;
	let timer: ReturnType<typeof setTimeout> | null = null;
	let thinkingInterval: ReturnType<typeof setInterval> | null = null;
	let inFlight = false;
	let inFlightPromise: Promise<unknown> | null = null;
	let pendingFlushDraftText: string | null = null;
	let backoffUntil = 0;
	let stopped = false;

	const parseRetryAfterMs = (err: unknown): number | null => {
		const paramsRetry = (err as { parameters?: { retry_after?: number } })?.parameters?.retry_after;
		if (typeof paramsRetry === "number" && paramsRetry > 0) {
			return paramsRetry * 1000;
		}
		const msg = err instanceof Error ? err.message : String(err ?? "");
		if (RETRY_AFTER_TRIGGER_RE.test(msg)) {
			const m = msg.match(RETRY_AFTER_NUM_RE);
			return (m ? Number(m[1]) : 3) * 1000;
		}
		return null;
	};

	const schedulePendingFlush = (canStop: boolean) => {
		if (pendingFlushDraftText === null || stopped || signal?.aborted || timer) return;
		const now = Date.now();
		const waitMs = Math.max(backoffUntil - now, throttleMs - (now - lastSentAt), 50);
		timer = setTimeout(() => {
			timer = null;
			if (stopped || signal?.aborted) return;
			const next = pendingFlushDraftText;
			pendingFlushDraftText = null;
			if (next !== null) {
				void flushDraft(next, canStop);
			}
		}, waitMs);
		timer.unref?.();
	};

	const rawApi = (
		api as unknown as {
			raw?: Record<string, (payload: Record<string, unknown>) => Promise<unknown>>;
		}
	)?.raw;

	let richDraftSupported = isPrivateChat && typeof rawApi?.sendRichMessageDraft === "function";
	let plainDraftSupported = isPrivateChat && typeof rawApi?.sendMessageDraft === "function";

	let thinkingActive = false;
	let phaseStartedAt = Date.now();
	let currentPipelineItems: ToolPipelineItem[] = [];
	let currentStepsMarkdown = "";
	let currentTasksMarkdown = "";
	let cachedProgressSteps = "";
	let cachedProgressTasks = "";
	let cachedProgressSection = "";
	let currentHasRunningTasks = false;
	let currentActiveTaskLabel = "";
	let currentSwarmTitle = "";
	let currentIsFa = false;
	let customThinkingLabel: string | null = null;
	let lastThinkingHeader = "";

	const formatElapsedCompact = (sec: number): string => {
		const s = Math.max(1, Math.floor(sec));
		if (s < 60) return `${s}s`;
		const m = Math.floor(s / 60);
		const rem = s % 60;
		if (m < 60) return rem > 0 ? `${m}m ${rem}s` : `${m}m`;
		const h = Math.floor(m / 60);
		return `${h}h ${m % 60}m`;
	};

	const stopThinkingInterval = () => {
		if (thinkingInterval) {
			clearInterval(thinkingInterval);
			thinkingInterval = null;
		}
	};

	const computeThinkingLabel = (): string => {
		const elapsedSec = Math.max(1, Math.floor((Date.now() - phaseStartedAt) / 1000));
		const elapsedText = formatElapsedCompact(elapsedSec);
		if (customThinkingLabel) {
			return `${redactSensitiveSecrets(customThinkingLabel)} · ${elapsedText}`;
		}
		const hasRunningForegroundTool = currentPipelineItems.some((it) => it.status === "running");
		if (!hasRunningForegroundTool && currentHasRunningTasks) {
			const taskPart = currentActiveTaskLabel
				? redactSensitiveSecrets(currentActiveTaskLabel)
				: "subagent";
			if (currentSwarmTitle) {
				return `${redactSensitiveSecrets(currentSwarmTitle)} · Waiting on ${taskPart} · ${elapsedText}`;
			}
			return `Waiting on ${taskPart} · ${elapsedText}`;
		}
		return renderMiraThinkingText(currentPipelineItems, currentIsFa, elapsedSec);
	};

	const isUnsupportedMethodError = (err: unknown): boolean => {
		const msg = err instanceof Error ? err.message : String(err ?? "");
		const code = (err as { error_code?: unknown })?.error_code;
		return code === 404 || UNSUPPORTED_METHOD_RE.test(msg);
	};

	const renderLiveToolListMarkdown = (): string => {
		const len = currentPipelineItems.length;
		if (len === 0) return "";
		const start = Math.max(0, len - 6);
		const now = Date.now();
		const lines: string[] = [];
		for (let i = start; i < len; i++) {
			const it = currentPipelineItems[i]!;
			const icon = it.status === "done" ? "✓" : it.status === "error" ? "✗" : "⏳";
			const durMs = it.durationMs ?? Math.max(0, now - it.startTime);
			const dur = formatDurationShort(durMs, currentIsFa);
			const label = redactSensitiveSecrets(
				(it.preview || it.title || it.name).replace(LABEL_CLEAN_RE, " ").trim(),
			);
			const clipped = label.length > 56 ? `${label.slice(0, 53)}...` : label;
			lines.push(`- ${icon} \`${it.name}\` — ${clipped} *(${dur})*`);
		}
		return lines.join("\n");
	};

	const clipLinesToBudget = (text: string, maxChars: number): string => {
		if (text.length <= maxChars) return text;
		const lines = text.split("\n");
		const kept: string[] = [];
		let len = 0;
		for (const line of lines) {
			const nextLen = kept.length === 0 ? line.length : len + 1 + line.length;
			if (nextLen > maxChars - 3) break;
			kept.push(line);
			len = nextLen;
		}
		if (kept.length === 0) {
			const first = lines[0] ?? text;
			return repairUnclosedMarkdown(first.slice(0, adjustSurrogateBoundary(first, maxChars - 3))) + "...";
		}
		return `${kept.join("\n")}\n…`;
	};

	const buildProgressSection = (): string => {
		if (
			currentStepsMarkdown === cachedProgressSteps &&
			currentTasksMarkdown === cachedProgressTasks
		) {
			return cachedProgressSection;
		}
		cachedProgressSteps = currentStepsMarkdown;
		cachedProgressTasks = currentTasksMarkdown;
		const s = currentStepsMarkdown.trim();
		const t = currentTasksMarkdown.trim();
		const combined = s && t ? `${s}\n\n${t}` : s || t;
		if (!combined) {
			cachedProgressSection = "";
			return "";
		}
		const redacted = redactSensitiveSecrets(combined);
		cachedProgressSection = repairUnclosedMarkdown(clipLinesToBudget(redacted, 1800));
		return cachedProgressSection;
	};

	const flushRichThinkingOnly = async (canStop = true) => {
		if (stopped || signal?.aborted || !isPrivateChat || inFlight) return;
		if (Date.now() < backoffUntil) return;
		const label = computeThinkingLabel();
		lastThinkingHeader = label;
		const liveTools = renderLiveToolListMarkdown();
		const progressSection = buildProgressSection();
		const liveBody = sanitizeUnclosedRichTags(
			repairUnclosedMarkdown([liveTools, progressSection].filter(Boolean).join("\n\n")),
		);

		inFlight = true;
		try {
			if (richDraftSupported && rawApi?.sendRichMessageDraft) {
				lastSentAt = Date.now();
				try {
					const richMessage: Record<string, unknown> = liveBody
						? {
								markdown: `<tg-thinking>${escapeHtml(label)}</tg-thinking>\n\n${liveBody}`,
								...(currentIsFa ? { is_rtl: true } : {}),
							}
						: {
								html: `<tg-thinking>${escapeHtml(label)}</tg-thinking>`,
								...(currentIsFa ? { is_rtl: true } : {}),
							};
					await (inFlightPromise = rawApi.sendRichMessageDraft({
						chat_id: chatId,
						draft_id: draftId,
						...(threadId !== undefined ? { message_thread_id: threadId } : {}),
						rich_message: richMessage,
						can_stop: canStop,
						keep_on_stop: false,
					}));
					markTurnDraftSent(chatId, userId);
					return;
				} catch (err) {
					const retryMs = parseRetryAfterMs(err);
					if (retryMs !== null) {
						backoffUntil = Date.now() + retryMs;
						return;
					}
					if (liveBody) {
						try {
							await (inFlightPromise = rawApi.sendRichMessageDraft({
								chat_id: chatId,
								draft_id: draftId,
								...(threadId !== undefined ? { message_thread_id: threadId } : {}),
								rich_message: {
									html: `<tg-thinking>${escapeHtml(label)}</tg-thinking>`,
									...(currentIsFa ? { is_rtl: true } : {}),
								},
								can_stop: canStop,
								keep_on_stop: false,
							}));
							markTurnDraftSent(chatId, userId);
							return;
						} catch {}
					}
					if (isUnsupportedMethodError(err)) {
						richDraftSupported = false;
					}
				}
			}

			// Fallback when only sendMessageDraft is supported
			if (plainDraftSupported && rawApi?.sendMessageDraft && !stopped && !signal?.aborted) {
				lastSentAt = Date.now();
				const plainProgress = progressSection ? `\n\n${progressSection}` : "";
				const plainRaw = `✦ ${label}${plainProgress}`;
				const plainBody =
					plainRaw.length <= 4000
						? plainRaw
						: plainRaw.slice(0, adjustSurrogateBoundary(plainRaw, 3997)) + "...";
				try {
					await (inFlightPromise = rawApi.sendMessageDraft({
						chat_id: chatId,
						draft_id: draftId,
						...(threadId !== undefined ? { message_thread_id: threadId } : {}),
						text: plainBody,
						can_stop: canStop,
						keep_on_stop: false,
					}));
					markTurnDraftSent(chatId, userId);
				} catch (err) {
					const retryMs = parseRetryAfterMs(err);
					if (retryMs !== null) {
						backoffUntil = Date.now() + retryMs;
						return;
					}
					plainDraftSupported = false;
				}
			}
		} finally {
			inFlight = false;
			schedulePendingFlush(canStop);
		}
	};

	const ensureThinkingTicker = (intervalMs = 2000) => {
		if (thinkingInterval || stopped || signal?.aborted) return;
		if (!richDraftSupported && !plainDraftSupported) return;
		thinkingInterval = setInterval(() => {
			if (stopped || signal?.aborted || (!thinkingActive && !currentHasRunningTasks)) {
				stopThinkingInterval();
				return;
			}
			if (latestText) {
				void flushDraft(latestText, true);
				return;
			}
			void flushRichThinkingOnly(true);
		}, intervalMs);
	};

	const flushDraft = async (textToSend: string, canStop = true) => {
		if (inFlight && !stopped && !signal?.aborted && isPrivateChat) {
			pendingFlushDraftText = textToSend;
		}
		if (stopped || signal?.aborted || !isPrivateChat || inFlight) return;
		if (Date.now() < backoffUntil) {
			pendingFlushDraftText = textToSend;
			schedulePendingFlush(canStop);
			return;
		}
		const redacted = redactSensitiveSecrets(textToSend);
		const richLimit = richDraftSupported ? 16_000 : 4000;
		let trimmed = redacted.slice(0, adjustSurrogateBoundary(redacted, richLimit));
		if (trimmed.length === richLimit && (trimmed.charCodeAt(richLimit - 1) & 0xfc00) === 0xd800) {
			trimmed = trimmed.slice(0, richLimit - 1);
		}
		if (!trimmed) return; // Never send empty text "" to sendMessageDraft!

		inFlight = true;
		try {
			if (richDraftSupported && rawApi?.sendRichMessageDraft) {
				lastSentAt = Date.now();
				const progressSection = buildProgressSection();
				const safeStreamMd = sanitizeUnclosedRichTags(repairUnclosedMarkdown(trimmed));
				const combinedMd = progressSection
					? `${safeStreamMd}\n\n${sanitizeUnclosedRichTags(progressSection)}`
					: safeStreamMd;
				const hasRunningTools = currentPipelineItems.some((it) => it.status === "running");
				const header =
					thinkingActive || hasRunningTools || currentHasRunningTasks
						? computeThinkingLabel() || lastThinkingHeader
						: "";
				const markdownBody = header
					? `<tg-thinking>${escapeHtml(header)}</tg-thinking>\n\n${combinedMd}`
					: combinedMd;
				try {
					await (inFlightPromise = rawApi.sendRichMessageDraft({
						chat_id: chatId,
						draft_id: draftId,
						...(threadId !== undefined ? { message_thread_id: threadId } : {}),
						rich_message: {
							markdown: markdownBody,
							...(currentIsFa ? { is_rtl: true } : {}),
						},
						can_stop: canStop,
						keep_on_stop: false,
					}));
					markTurnDraftSent(chatId, userId);
					return;
				} catch (err) {
					const retryMs = parseRetryAfterMs(err);
					if (retryMs !== null) {
						backoffUntil = Date.now() + retryMs;
						pendingFlushDraftText = textToSend;
						return;
					}
					if (!isUnsupportedMethodError(err)) {
						// Partial markdown rejected by Telegram parser; fallback cleanly to escaped HTML for this frame
						const htmlClip = trimmed.slice(0, adjustSurrogateBoundary(trimmed, 3800));
						const htmlBody = header
							? `<tg-thinking>${escapeHtml(header)}</tg-thinking>\n\n${escapeHtml(htmlClip)}`
							: escapeHtml(htmlClip);
						try {
							await (inFlightPromise = rawApi.sendRichMessageDraft({
								chat_id: chatId,
								draft_id: draftId,
								...(threadId !== undefined ? { message_thread_id: threadId } : {}),
								rich_message: {
									html: htmlBody,
									...(currentIsFa ? { is_rtl: true } : {}),
								},
								can_stop: canStop,
								keep_on_stop: false,
							}));
							markTurnDraftSent(chatId, userId);
							return;
						} catch {}
					} else {
						richDraftSupported = false;
					}
				}
			}

			if (!plainDraftSupported || !rawApi?.sendMessageDraft || stopped || signal?.aborted) return;
			const plainTrimmed = trimmed.slice(0, adjustSurrogateBoundary(trimmed, 4000));
			lastSentAt = Date.now();
			try {
				await (inFlightPromise = rawApi.sendMessageDraft({
					chat_id: chatId,
					draft_id: draftId,
					...(threadId !== undefined ? { message_thread_id: threadId } : {}),
					text: plainTrimmed,
					can_stop: canStop,
					keep_on_stop: false,
				}));
				markTurnDraftSent(chatId, userId);
			} catch (err) {
				const retryMs = parseRetryAfterMs(err);
				if (retryMs !== null) {
					backoffUntil = Date.now() + retryMs;
					pendingFlushDraftText = textToSend;
					return;
				}
				plainDraftSupported = false;
			}
		} finally {
			inFlight = false;
			schedulePendingFlush(canStop);
		}
	};

	if (signal) {
		signal.addEventListener(
			"abort",
			() => {
				stopped = true;
				stopThinkingInterval();
				if (timer) {
					clearTimeout(timer);
					timer = null;
				}
			},
			{ once: true },
		);
	}

	const releaseDraftLock = () => {
		pendingFlushDraftText = null;
	};

	return {
		draftId,
		isSupported: () => isPrivateChat && (richDraftSupported || plainDraftSupported),
		isRichThinkingSupported: () => isPrivateChat && richDraftSupported,
		startThinking: (isFa = false) => {
			if (stopped || signal?.aborted || !isPrivateChat) return;
			if (!richDraftSupported && !plainDraftSupported) return;
			thinkingActive = true;
			currentIsFa = isFa;
			currentPipelineItems = [];
			currentStepsMarkdown = "";
			currentTasksMarkdown = "";
			currentHasRunningTasks = false;
			currentActiveTaskLabel = "";
			currentSwarmTitle = "";
			customThinkingLabel = null;
			phaseStartedAt = Date.now();
			void flushRichThinkingOnly(true);
			ensureThinkingTicker();
		},
		updateTools: (items: ToolPipelineItem[], isFa = false) => {
			if (stopped || signal?.aborted || !isPrivateChat) return;
			if (timer) {
				clearTimeout(timer);
				timer = null;
			}
			if (!richDraftSupported && !plainDraftSupported) return;
			const hasRunning = items.some((it) => it.status === "running");
			thinkingActive = latestText.length === 0 || hasRunning || currentHasRunningTasks;
			currentIsFa = isFa;
			currentPipelineItems = items;
			customThinkingLabel = null;
			let active: ToolPipelineItem | undefined;
			for (let i = items.length - 1; i >= 0; i--) {
				if (items[i]!.status === "running") {
					active = items[i];
					break;
				}
			}
			if (!active) active = items[items.length - 1];
			if (active?.startTime && !currentHasRunningTasks) {
				phaseStartedAt = active.startTime;
			}
			if (latestText.length > 0) {
				if (hasRunning || currentHasRunningTasks) {
					void flushDraft(latestText, true);
					ensureThinkingTicker(hasRunning ? 2000 : 5000);
				} else {
					stopThinkingInterval();
				}
				return;
			}
			void flushRichThinkingOnly(true);
			ensureThinkingTicker();
		},
		updateSteps: (stepsMarkdown: string) => {
			if (stopped || signal?.aborted || !isPrivateChat) return;
			if (!richDraftSupported && !plainDraftSupported) return;
			if (stepsMarkdown === currentStepsMarkdown) return;
			currentStepsMarkdown = stepsMarkdown;
			if (latestText.length > 0) {
				void flushDraft(latestText, true);
			} else if (thinkingActive || currentPipelineItems.length > 0 || currentStepsMarkdown || currentTasksMarkdown) {
				void flushRichThinkingOnly(true);
			}
		},
		updateTasks: (
			tasksMarkdown: string,
			hasRunningTasks = false,
			activeTaskLabel = "",
			swarmTitle = "",
		) => {
			if (stopped || signal?.aborted || !isPrivateChat) return;
			if (!richDraftSupported && !plainDraftSupported) return;
			const runningChanged = hasRunningTasks !== currentHasRunningTasks;
			const labelChanged = activeTaskLabel !== currentActiveTaskLabel;
			const mdChanged = tasksMarkdown !== currentTasksMarkdown;
			const swarmChanged = swarmTitle !== currentSwarmTitle;
			if (!runningChanged && !labelChanged && !mdChanged && !swarmChanged) return;
			if (hasRunningTasks && !currentHasRunningTasks) {
				phaseStartedAt = Date.now();
			}
			currentTasksMarkdown = tasksMarkdown;
			currentHasRunningTasks = hasRunningTasks;
			currentActiveTaskLabel = activeTaskLabel;
			currentSwarmTitle = swarmTitle;
			if (hasRunningTasks) {
				thinkingActive = true;
				ensureThinkingTicker(5000);
			} else if (latestText.length > 0 && !currentPipelineItems.some((it) => it.status === "running")) {
				thinkingActive = false;
				stopThinkingInterval();
			}
			if (latestText.length > 0) {
				void flushDraft(latestText, true);
			} else if (thinkingActive || currentPipelineItems.length > 0 || currentStepsMarkdown || currentTasksMarkdown) {
				void flushRichThinkingOnly(true);
			}
		},
		setCustomThinking: (label: string) => {
			if (stopped || signal?.aborted || !isPrivateChat) return;
			if (timer) {
				clearTimeout(timer);
				timer = null;
			}
			if (!richDraftSupported && !plainDraftSupported) return;
			thinkingActive = true;
			customThinkingLabel = label;
			phaseStartedAt = Date.now();
			void flushRichThinkingOnly(true);
			ensureThinkingTicker();
		},
		pushDelta: (accumulatedText: string) => {
			if ((!richDraftSupported && !plainDraftSupported) || stopped || signal?.aborted) return;
			const hasRunning = currentPipelineItems.some((it) => it.status === "running");
			thinkingActive = hasRunning || currentHasRunningTasks;
			if (!hasRunning && !currentHasRunningTasks) {
				stopThinkingInterval();
			}
			latestText = accumulatedText;
			const now = Date.now();
			const elapsed = now - lastSentAt;
			if (!inFlight && elapsed >= throttleMs) {
				if (timer) {
					clearTimeout(timer);
					timer = null;
				}
				void flushDraft(latestText, true);
			} else if (!timer) {
				timer = setTimeout(
					() => {
						timer = null;
						if (!stopped && !signal?.aborted && latestText) {
							void flushDraft(latestText, true);
						}
					},
					Math.max(50, throttleMs - elapsed),
				);
			}
		},
		clearOnAbort: async () => {
			stopped = true;
			stopThinkingInterval();
			if (timer) {
				clearTimeout(timer);
				timer = null;
			}
			releaseDraftLock();
			while (inFlightPromise) {
				const pending = inFlightPromise;
				await pending.catch(() => {});
				if (inFlightPromise === pending) {
					inFlightPromise = null;
				}
			}
		},
		stop: () => {
			stopped = true;
			stopThinkingInterval();
			if (timer) {
				clearTimeout(timer);
				timer = null;
			}
			releaseDraftLock();
		},
		finalize: () => {
			stopped = true;
			stopThinkingInterval();
			if (timer) {
				clearTimeout(timer);
				timer = null;
			}
			releaseDraftLock();
		},
		waitForInFlight: async () => {
			while (inFlightPromise) {
				const pending = inFlightPromise;
				await pending.catch(() => {});
				if (inFlightPromise === pending) {
					inFlightPromise = null;
				}
			}
		},
	};
}
