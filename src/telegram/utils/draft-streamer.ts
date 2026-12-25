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

export interface LiveDraftStreamerParams {
	api: Api;
	chatId: number;
	threadId?: number;
	signal?: AbortSignal;
	userId?: number;
	throttleMs?: number;
	keepAliveMs?: number;
	isPrivateChat?: boolean;
}

type DraftMethod = (payload: Record<string, unknown>) => Promise<unknown>;

interface RawDraftApi {
	readonly sendRichMessageDraft?: DraftMethod;
	readonly sendMessageDraft?: DraftMethod;
}

/**
 * Bot API 9.5–10.4 Live Draft & Native <tg-thinking> Streamer (Private Chats Only).
 * - Uses `sendRichMessageDraft` with `<tg-thinking>...</tg-thinking>` (`RichBlockThinking`)
 *   for instant phase/tool/step/swarm feedback, dropping `<tg-thinking>` cleanly on pure text streaming.
 * - Adaptive flush throttle: snappy first content chunk, smooth flicker-free steady state,
 *   and automatic `retry_after` backoff + rate-limit floor adaptation.
 * - Proactive keep-alive before Telegram's 30s draft expiry so long pauses never drop drafts.
 * - Automatically falls back to `sendMessageDraft` if `sendRichMessageDraft` is unavailable.
 * - Never sends `text: ""` on abort (which triggers Telegram's 30s 'Thinking…' lock).
 */
const RETRY_AFTER_TRIGGER_RE = /\b429\b|too many requests|retry after/i;
const RETRY_AFTER_NUM_RE = /retry after\s+(\d+)/i;
const UNSUPPORTED_METHOD_RE = /method not found|unknown method|unsupported|sendRichMessageDraft/i;
const LABEL_CLEAN_RE = /[\r\n`]+/g;
const MULTI_SPACE_RE = /\s{2,}/g;
const STEP_COUNT_RE = /\bSteps\b[^(\n]*\(`?(\d+\/\d+)`?\)/i;
const ACTIVE_STEP_RE = /^- \[ \] \*\*(.+?)\*\* — \*in progress\*/m;

const DEFAULT_THROTTLE_MS = 250;
const DEFAULT_KEEPALIVE_MS = 22_000;
const STEADY_THROTTLE_SHORT_MS = 450;
const STEADY_THROTTLE_MED_MS = 750;
const STEADY_THROTTLE_LONG_MS = 1000;
const MAX_RATE_LIMIT_FLOOR_MS = 2000;
const MIN_TIMER_DELAY_MS = 50;
const MAX_RICH_DRAFT_CHARS = 16_000;
const MAX_PLAIN_DRAFT_CHARS = 4000;
const MAX_HTML_FALLBACK_CHARS = 3800;
const MAX_PROGRESS_CHARS = 1800;
const MAX_LIVE_TOOL_ROWS = 6;

let nextDraftIdSeq = Date.now() & 0x0fffffff || 1;
function allocateDraftId(): number {
	nextDraftIdSeq = (nextDraftIdSeq % 0x3fffffff) + 1;
	return nextDraftIdSeq;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null;
}

function extractRawDraftApi(api: Api): RawDraftApi | undefined {
	const raw: unknown = isRecord(api) ? api.raw : undefined;
	if (!isRecord(raw)) return undefined;
	const sendRich = raw.sendRichMessageDraft;
	const sendPlain = raw.sendMessageDraft;
	return {
		sendRichMessageDraft:
			typeof sendRich === "function" ? (sendRich.bind(raw) as DraftMethod) : undefined,
		sendMessageDraft:
			typeof sendPlain === "function" ? (sendPlain.bind(raw) as DraftMethod) : undefined,
	};
}

function parseRetryAfterMs(err: unknown): number | null {
	if (isRecord(err) && isRecord(err.parameters)) {
		const retryAfter = err.parameters.retry_after;
		if (typeof retryAfter === "number" && retryAfter > 0) {
			return Math.ceil(retryAfter * 1000);
		}
	}
	const msg = err instanceof Error ? err.message : String(err ?? "");
	if (RETRY_AFTER_TRIGGER_RE.test(msg)) {
		const m = msg.match(RETRY_AFTER_NUM_RE);
		const secs = m ? Number(m[1]) : 3;
		return Math.max(1, Number.isFinite(secs) ? secs : 3) * 1000;
	}
	return null;
}

function isUnsupportedMethodError(err: unknown): boolean {
	if (isRecord(err) && err.error_code === 404) return true;
	const msg = err instanceof Error ? err.message : String(err ?? "");
	return UNSUPPORTED_METHOD_RE.test(msg);
}

function formatElapsedCompact(sec: number): string {
	const s = Math.max(1, Math.floor(sec));
	if (s < 60) return `${s}s`;
	const m = Math.floor(s / 60);
	const rem = s % 60;
	if (m < 60) return rem > 0 ? `${m}m ${rem}s` : `${m}m`;
	const h = Math.floor(m / 60);
	return `${h}h ${m % 60}m`;
}

function sanitizeInlineLabel(raw: string, maxLen = 72): string {
	const cleaned = redactSensitiveSecrets(raw)
		.replace(LABEL_CLEAN_RE, " ")
		.replace(MULTI_SPACE_RE, " ")
		.trim();
	if (cleaned.length <= maxLen) return cleaned;
	return `${cleaned.slice(0, adjustSurrogateBoundary(cleaned, maxLen - 1))}…`;
}

function clipSurrogateSafe(text: string, maxChars: number): string {
	if (text.length <= maxChars) return text;
	let clipped = text.slice(0, adjustSurrogateBoundary(text, maxChars));
	if (clipped.length === maxChars && (clipped.charCodeAt(maxChars - 1) & 0xfc00) === 0xd800) {
		clipped = clipped.slice(0, maxChars - 1);
	}
	return clipped;
}

function clipLinesToBudget(text: string, maxChars: number): string {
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
		return `${repairUnclosedMarkdown(clipSurrogateSafe(first, maxChars - 3))}...`;
	}
	return `${kept.join("\n")}\n…`;
}

function extractStepHint(stepsMarkdown: string): string {
	if (!stepsMarkdown) return "";
	const countMatch = stepsMarkdown.match(STEP_COUNT_RE);
	const activeMatch = stepsMarkdown.match(ACTIVE_STEP_RE);
	const count = countMatch?.[1] ?? "";
	const activeLabel = activeMatch?.[1] ? sanitizeInlineLabel(activeMatch[1], 44) : "";
	if (count && activeLabel) return `${count} · ${activeLabel}`;
	if (activeLabel) return activeLabel;
	if (count) return count;
	return "";
}

export function createLiveDraftStreamer(params: LiveDraftStreamerParams): LiveDraftStreamer {
	const {
		api,
		chatId,
		threadId,
		signal,
		userId,
		throttleMs = DEFAULT_THROTTLE_MS,
		keepAliveMs = DEFAULT_KEEPALIVE_MS,
	} = params;
	const baseThrottleMs = Math.max(0, throttleMs);
	const effectiveKeepAliveMs = keepAliveMs > 0 ? Math.max(50, keepAliveMs) : 0;
	const isPrivateChat = params.isPrivateChat ?? chatId > 0;
	const draftId = allocateDraftId();

	let stopped = Boolean(signal?.aborted);
	if (isPrivateChat && !stopped) {
		registerTurnDraftId(chatId, draftId, userId, threadId);
	}

	const rawApi = extractRawDraftApi(api);
	let richDraftSupported = isPrivateChat && typeof rawApi?.sendRichMessageDraft === "function";
	let plainDraftSupported = isPrivateChat && typeof rawApi?.sendMessageDraft === "function";

	let latestText = "";
	let lastSentAt = 0;
	let timer: ReturnType<typeof setTimeout> | null = null;
	let thinkingInterval: ReturnType<typeof setInterval> | null = null;
	let thinkingIntervalMs = 0;
	let keepAliveTimer: ReturnType<typeof setTimeout> | null = null;

	let inFlight = false;
	let inFlightPromise: Promise<unknown> | null = null;
	let pendingFlushDraftText: string | null = null;
	let pendingThinkingFlush = false;
	let pendingForceKeepAlive = false;

	let backoffUntil = 0;
	let rateLimitFloorMs = 0;
	let textFrameCount = 0;
	let hasDispatchedDraft = false;
	let lastDispatchedKey = "";
	let lastDraftHadThinkingHeader = false;

	// Stream text transform cache (avoids re-redacting/re-repairing unchanged text on timer ticks)
	let cachedRawText = "";
	let cachedRichLimit = 0;
	let cachedTrimmedText = "";
	let cachedSafeStreamMd = "";

	// Thinking / progress state
	let thinkingActive = false;
	let phaseStartedAt = Date.now();
	let currentPipelineItems: ToolPipelineItem[] = [];
	let currentHasRunningTool = false;
	let currentStepsMarkdown = "";
	let currentStepHint = "";
	let currentTasksMarkdown = "";
	let cachedProgressSteps = "";
	let cachedProgressTasks = "";
	let cachedProgressSection = "";
	let cachedStaticToolsRef: ToolPipelineItem[] | null = null;
	let cachedStaticToolsIsFa = false;
	let cachedStaticToolsMd = "";
	let currentHasRunningTasks = false;
	let currentActiveTaskLabel = "";
	let currentSwarmTitle = "";
	let currentIsFa = false;
	let customThinkingLabel: string | null = null;
	let lastThinkingHeader = "";

	const clearPendingTimer = () => {
		if (timer !== null) {
			clearTimeout(timer);
			timer = null;
		}
	};

	const stopThinkingInterval = () => {
		if (thinkingInterval !== null) {
			clearInterval(thinkingInterval);
			thinkingInterval = null;
			thinkingIntervalMs = 0;
		}
	};

	const clearKeepAliveTimer = () => {
		if (keepAliveTimer !== null) {
			clearTimeout(keepAliveTimer);
			keepAliveTimer = null;
		}
	};

	const onSignalAbort = () => {
		teardown();
	};

	if (signal && !stopped) {
		signal.addEventListener("abort", onSignalAbort, { once: true });
	}

	const teardown = () => {
		stopped = true;
		stopThinkingInterval();
		clearPendingTimer();
		clearKeepAliveTimer();
		pendingFlushDraftText = null;
		pendingThinkingFlush = false;
		pendingForceKeepAlive = false;
		if (signal) {
			signal.removeEventListener("abort", onSignalAbort);
		}
	};

	const applyRateLimitBackoff = (retryMs: number) => {
		backoffUntil = Math.max(backoffUntil, Date.now() + retryMs);
		if (baseThrottleMs > 0) {
			const nextFloor = rateLimitFloorMs > 0 ? Math.round(rateLimitFloorMs * 1.5) : 1000;
			rateLimitFloorMs = Math.min(MAX_RATE_LIMIT_FLOOR_MS, Math.max(baseThrottleMs, nextFloor));
		}
	};

	const computeAdaptiveThrottleMs = (textLen: number): number => {
		if (baseThrottleMs === 0) return 0;
		if (textFrameCount === 0) return rateLimitFloorMs;
		let target = baseThrottleMs;
		if (textFrameCount >= 3) {
			target =
				textLen >= 6000
					? STEADY_THROTTLE_LONG_MS
					: textLen >= 2000
						? STEADY_THROTTLE_MED_MS
						: STEADY_THROTTLE_SHORT_MS;
		}
		return Math.max(baseThrottleMs, target, rateLimitFloorMs);
	};

	const armKeepAliveTimer = () => {
		clearKeepAliveTimer();
		if (stopped || signal?.aborted || effectiveKeepAliveMs <= 0 || !hasDispatchedDraft) return;
		if (!richDraftSupported && !plainDraftSupported) return;
		keepAliveTimer = setTimeout(() => {
			keepAliveTimer = null;
			if (stopped || signal?.aborted || !hasDispatchedDraft) return;
			const now = Date.now();
			if (now < backoffUntil) {
				pendingForceKeepAlive = true;
				if (latestText.length > 0) {
					pendingFlushDraftText = latestText;
				} else {
					pendingThinkingFlush = true;
				}
				schedulePendingFlush(true);
				return;
			}
			if (inFlight) {
				pendingForceKeepAlive = true;
				if (latestText.length > 0) {
					pendingFlushDraftText = latestText;
				} else {
					pendingThinkingFlush = true;
				}
				return;
			}
			if (latestText.length > 0) {
				void flushDraft(latestText, true, true);
			} else if (thinkingActive || hasDispatchedDraft) {
				void flushRichThinkingOnly(true, true);
			}
		}, effectiveKeepAliveMs);
		keepAliveTimer.unref?.();
	};

	const recordDispatchSuccess = (dispatchKey: string, hadThinkingHeader: boolean, isTextFrame: boolean) => {
		hasDispatchedDraft = true;
		lastSentAt = Date.now();
		lastDispatchedKey = dispatchKey;
		lastDraftHadThinkingHeader = hadThinkingHeader;
		pendingForceKeepAlive = false;
		if (isTextFrame) {
			textFrameCount += 1;
		}
		markTurnDraftSent(chatId, userId);
		armKeepAliveTimer();
	};

	const schedulePendingFlush = (canStop: boolean) => {
		if (stopped || signal?.aborted || timer !== null || inFlight) return;
		const hasText = pendingFlushDraftText !== null;
		const hasThinking = pendingThinkingFlush;
		if (!hasText && !hasThinking) return;

		const now = Date.now();
		const backoffWait = Math.max(0, backoffUntil - now);
		const force = pendingForceKeepAlive;

		let waitMs: number;
		if (hasText) {
			const nextText = pendingFlushDraftText!;
			const throttle = force ? 0 : computeAdaptiveThrottleMs(nextText.length);
			const throttleWait = Math.max(0, throttle - (now - lastSentAt));
			waitMs = Math.max(backoffWait, throttleWait);
			if (waitMs > 0 && baseThrottleMs > 0) {
				waitMs = Math.max(MIN_TIMER_DELAY_MS, waitMs);
			}
		} else {
			waitMs = backoffWait;
		}

		if (waitMs === 0) {
			const nextText = pendingFlushDraftText;
			const runThinking = pendingThinkingFlush;
			pendingFlushDraftText = null;
			pendingThinkingFlush = false;
			pendingForceKeepAlive = false;
			if (nextText !== null) {
				void flushDraft(nextText, canStop, force);
			} else if (runThinking) {
				void flushRichThinkingOnly(canStop, force);
			}
			return;
		}

		timer = setTimeout(() => {
			timer = null;
			if (stopped || signal?.aborted) return;
			const nextText = pendingFlushDraftText;
			const runThinking = pendingThinkingFlush;
			const nextForce = pendingForceKeepAlive;
			pendingFlushDraftText = null;
			pendingThinkingFlush = false;
			pendingForceKeepAlive = false;
			if (nextText !== null) {
				void flushDraft(nextText, canStop, nextForce);
			} else if (runThinking) {
				void flushRichThinkingOnly(canStop, nextForce);
			}
		}, waitMs);
		timer.unref?.();
	};

	const computeThinkingLabel = (): string => {
		const elapsedSec = Math.max(1, Math.floor((Date.now() - phaseStartedAt) / 1000));
		const elapsedText = formatElapsedCompact(elapsedSec);
		if (customThinkingLabel) {
			const cleanCustom = sanitizeInlineLabel(customThinkingLabel, 72);
			if (cleanCustom) {
				return `${cleanCustom} · ${elapsedText}`;
			}
		}
		if (!currentHasRunningTool && currentHasRunningTasks) {
			const taskPart = currentActiveTaskLabel
				? sanitizeInlineLabel(currentActiveTaskLabel, 48)
				: "subagent";
			if (currentSwarmTitle) {
				return `${sanitizeInlineLabel(currentSwarmTitle, 40)} · Waiting on ${taskPart} · ${elapsedText}`;
			}
			return `Waiting on ${taskPart} · ${elapsedText}`;
		}
		if (currentPipelineItems.length === 0) {
			if (currentStepHint) {
				const prefix = currentIsFa ? "مرحله" : "Step";
				return `${prefix} ${currentStepHint} · ${elapsedText}`;
			}
			if (currentSwarmTitle) {
				const phase = currentIsFa ? "در حال تفکر" : "Thinking";
				return `${sanitizeInlineLabel(currentSwarmTitle, 40)} · ${phase} · ${elapsedText}`;
			}
			return currentIsFa ? `◈ در حال تفکر… · ${elapsedText}` : `◈ Thinking… · ${elapsedText}`;
		}
		const base = renderMiraThinkingText(currentPipelineItems, currentIsFa, elapsedSec);
		if (currentSwarmTitle && currentHasRunningTool) {
			return `${sanitizeInlineLabel(currentSwarmTitle, 36)} · ${base}`;
		}
		return base;
	};

	const renderLiveToolListMarkdown = (): string => {
		const len = currentPipelineItems.length;
		if (len === 0) return "";
		if (
			!currentHasRunningTool &&
			cachedStaticToolsRef === currentPipelineItems &&
			cachedStaticToolsIsFa === currentIsFa
		) {
			return cachedStaticToolsMd;
		}
		const start = Math.max(0, len - MAX_LIVE_TOOL_ROWS);
		const now = Date.now();
		const lines: string[] = [];
		for (let i = start; i < len; i++) {
			const it = currentPipelineItems[i];
			if (!it) continue;
			const icon = it.status === "done" ? "✓" : it.status === "error" ? "✗" : "▸";
			const durMs = it.durationMs ?? Math.max(0, now - it.startTime);
			const dur = formatDurationShort(durMs, currentIsFa);
			const safeName = it.name.replace(LABEL_CLEAN_RE, " ").trim() || "tool";
			const label = sanitizeInlineLabel(it.preview || it.title || safeName, 56);
			if (label && label !== safeName) {
				lines.push(`- ${icon} \`${safeName}\` — ${label} *(${dur})*`);
			} else {
				lines.push(`- ${icon} \`${safeName}\` *(${dur})*`);
			}
		}
		const rendered = lines.join("\n");
		if (!currentHasRunningTool) {
			cachedStaticToolsRef = currentPipelineItems;
			cachedStaticToolsIsFa = currentIsFa;
			cachedStaticToolsMd = rendered;
		}
		return rendered;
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
		cachedProgressSection = sanitizeUnclosedRichTags(
			repairUnclosedMarkdown(clipLinesToBudget(redacted, MAX_PROGRESS_CHARS)),
		);
		return cachedProgressSection;
	};

	const getPreparedStreamText = (textToSend: string, richLimit: number): {
		trimmed: string;
		safeStreamMd: string;
	} => {
		if (textToSend === cachedRawText && richLimit === cachedRichLimit) {
			return { trimmed: cachedTrimmedText, safeStreamMd: cachedSafeStreamMd };
		}
		const redacted = redactSensitiveSecrets(textToSend);
		const trimmed = clipSurrogateSafe(redacted, richLimit);
		const safeStreamMd = trimmed
			? sanitizeUnclosedRichTags(repairUnclosedMarkdown(trimmed))
			: "";
		cachedRawText = textToSend;
		cachedRichLimit = richLimit;
		cachedTrimmedText = trimmed;
		cachedSafeStreamMd = safeStreamMd;
		return { trimmed, safeStreamMd };
	};

	const flushRichThinkingOnly = async (canStop = true, forceKeepAlive = false) => {
		if (stopped || signal?.aborted || !isPrivateChat) return;
		if (inFlight) {
			pendingThinkingFlush = true;
			if (forceKeepAlive) pendingForceKeepAlive = true;
			return;
		}
		if (Date.now() < backoffUntil) {
			pendingThinkingFlush = true;
			if (forceKeepAlive) pendingForceKeepAlive = true;
			schedulePendingFlush(canStop);
			return;
		}

		const label = computeThinkingLabel();
		lastThinkingHeader = label;
		const liveTools = renderLiveToolListMarkdown();
		const progressSection = buildProgressSection();
		const liveBody =
			liveTools && progressSection
				? `${liveTools}\n\n${progressSection}`
				: liveTools || progressSection;

		const escapedLabel = escapeHtml(label);
		const richMarkdown = liveBody ? `<tg-thinking>${escapedLabel}</tg-thinking>\n\n${liveBody}` : "";
		const richHtml = `<tg-thinking>${escapedLabel}</tg-thinking>`;

		if (richDraftSupported && rawApi?.sendRichMessageDraft) {
			const dispatchKey = liveBody
				? `rm\0${currentIsFa ? 1 : 0}\0${canStop ? 1 : 0}\0${richMarkdown}`
				: `rh\0${currentIsFa ? 1 : 0}\0${canStop ? 1 : 0}\0${richHtml}`;
			if (!forceKeepAlive && dispatchKey === lastDispatchedKey) {
				return;
			}
			inFlight = true;
			let activePromise: Promise<unknown> | null = null;
			try {
				const richMessage: Record<string, unknown> = liveBody
					? { markdown: richMarkdown, ...(currentIsFa ? { is_rtl: true } : {}) }
					: { html: richHtml, ...(currentIsFa ? { is_rtl: true } : {}) };
				activePromise = rawApi.sendRichMessageDraft({
					chat_id: chatId,
					draft_id: draftId,
					...(threadId !== undefined ? { message_thread_id: threadId } : {}),
					rich_message: richMessage,
					can_stop: canStop,
					keep_on_stop: false,
				});
				inFlightPromise = activePromise;
				await activePromise;
				recordDispatchSuccess(dispatchKey, true, false);
				return;
			} catch (err) {
				const retryMs = parseRetryAfterMs(err);
				if (retryMs !== null) {
					applyRateLimitBackoff(retryMs);
					pendingThinkingFlush = true;
					return;
				}
				if (liveBody && !isUnsupportedMethodError(err)) {
					const fallbackKey = `rh\0${currentIsFa ? 1 : 0}\0${canStop ? 1 : 0}\0${richHtml}`;
					try {
						activePromise = rawApi.sendRichMessageDraft({
							chat_id: chatId,
							draft_id: draftId,
							...(threadId !== undefined ? { message_thread_id: threadId } : {}),
							rich_message: {
								html: richHtml,
								...(currentIsFa ? { is_rtl: true } : {}),
							},
							can_stop: canStop,
							keep_on_stop: false,
						});
						inFlightPromise = activePromise;
						await activePromise;
						recordDispatchSuccess(fallbackKey, true, false);
						return;
					} catch (fallbackErr) {
						const fbRetryMs = parseRetryAfterMs(fallbackErr);
						if (fbRetryMs !== null) {
							applyRateLimitBackoff(fbRetryMs);
							pendingThinkingFlush = true;
							return;
						}
					}
				}
				if (isUnsupportedMethodError(err)) {
					richDraftSupported = false;
				}
			} finally {
				if (inFlightPromise === activePromise) {
					inFlightPromise = null;
				}
				inFlight = false;
				if (!richDraftSupported && plainDraftSupported && !stopped && !signal?.aborted) {
					pendingThinkingFlush = true;
				}
				schedulePendingFlush(canStop);
			}
			return;
		}

		// Fallback when only sendMessageDraft is supported
		if (!plainDraftSupported || !rawApi?.sendMessageDraft || stopped || signal?.aborted) return;
		const plainProgress = progressSection ? `\n\n${progressSection}` : "";
		const plainRaw = `✦ ${label}${plainProgress}`;
		const plainBody =
			plainRaw.length <= MAX_PLAIN_DRAFT_CHARS
				? plainRaw
				: `${clipSurrogateSafe(plainRaw, MAX_PLAIN_DRAFT_CHARS - 3)}...`;
		const plainKey = `pm\0${canStop ? 1 : 0}\0${plainBody}`;
		if (!forceKeepAlive && plainKey === lastDispatchedKey) {
			return;
		}
		inFlight = true;
		let activePromise: Promise<unknown> | null = null;
		try {
			activePromise = rawApi.sendMessageDraft({
				chat_id: chatId,
				draft_id: draftId,
				...(threadId !== undefined ? { message_thread_id: threadId } : {}),
				text: plainBody,
				can_stop: canStop,
				keep_on_stop: false,
			});
			inFlightPromise = activePromise;
			await activePromise;
			recordDispatchSuccess(plainKey, true, false);
		} catch (err) {
			const retryMs = parseRetryAfterMs(err);
			if (retryMs !== null) {
				applyRateLimitBackoff(retryMs);
				pendingThinkingFlush = true;
				return;
			}
			plainDraftSupported = false;
		} finally {
			if (inFlightPromise === activePromise) {
				inFlightPromise = null;
			}
			inFlight = false;
			schedulePendingFlush(canStop);
		}
	};

	const ensureThinkingTicker = (intervalMs = 2000) => {
		if (stopped || signal?.aborted) return;
		if (!richDraftSupported && !plainDraftSupported) return;
		if (thinkingInterval !== null && thinkingIntervalMs === intervalMs) return;
		stopThinkingInterval();
		thinkingIntervalMs = intervalMs;
		thinkingInterval = setInterval(() => {
			if (stopped || signal?.aborted || (!thinkingActive && !currentHasRunningTasks)) {
				stopThinkingInterval();
				return;
			}
			if (latestText.length > 0) {
				void flushDraft(latestText, true);
				return;
			}
			void flushRichThinkingOnly(true);
		}, intervalMs);
		thinkingInterval.unref?.();
	};

	const flushDraft = async (textToSend: string, canStop = true, forceKeepAlive = false) => {
		if (stopped || signal?.aborted || !isPrivateChat) return;
		if (inFlight) {
			pendingFlushDraftText = textToSend;
			if (forceKeepAlive) pendingForceKeepAlive = true;
			return;
		}
		if (Date.now() < backoffUntil) {
			pendingFlushDraftText = textToSend;
			if (forceKeepAlive) pendingForceKeepAlive = true;
			schedulePendingFlush(canStop);
			return;
		}

		const richLimit = richDraftSupported ? MAX_RICH_DRAFT_CHARS : MAX_PLAIN_DRAFT_CHARS;
		const { trimmed, safeStreamMd } = getPreparedStreamText(textToSend, richLimit);
		if (!trimmed) return; // Never send empty text "" to sendMessageDraft!

		if (richDraftSupported && rawApi?.sendRichMessageDraft) {
			const progressSection = buildProgressSection();
			const combinedMd = progressSection ? `${safeStreamMd}\n\n${progressSection}` : safeStreamMd;
			const header =
				thinkingActive || currentHasRunningTool || currentHasRunningTasks
					? computeThinkingLabel() || lastThinkingHeader
					: "";
			const markdownBody = header
				? `<tg-thinking>${escapeHtml(header)}</tg-thinking>\n\n${combinedMd}`
				: combinedMd;
			const dispatchKey = `rm\0${currentIsFa ? 1 : 0}\0${canStop ? 1 : 0}\0${markdownBody}`;
			if (!forceKeepAlive && dispatchKey === lastDispatchedKey) {
				return;
			}

			inFlight = true;
			let activePromise: Promise<unknown> | null = null;
			try {
				activePromise = rawApi.sendRichMessageDraft({
					chat_id: chatId,
					draft_id: draftId,
					...(threadId !== undefined ? { message_thread_id: threadId } : {}),
					rich_message: {
						markdown: markdownBody,
						...(currentIsFa ? { is_rtl: true } : {}),
					},
					can_stop: canStop,
					keep_on_stop: false,
				});
				inFlightPromise = activePromise;
				await activePromise;
				recordDispatchSuccess(dispatchKey, Boolean(header), true);
				return;
			} catch (err) {
				const retryMs = parseRetryAfterMs(err);
				if (retryMs !== null) {
					applyRateLimitBackoff(retryMs);
					pendingFlushDraftText = textToSend;
					return;
				}
				if (!isUnsupportedMethodError(err)) {
					// Partial markdown rejected by Telegram parser; fallback cleanly to escaped HTML for this frame
					const htmlClip = clipSurrogateSafe(trimmed, MAX_HTML_FALLBACK_CHARS);
					const htmlBody = header
						? `<tg-thinking>${escapeHtml(header)}</tg-thinking>\n\n${escapeHtml(htmlClip)}`
						: escapeHtml(htmlClip);
					const htmlKey = `rh\0${currentIsFa ? 1 : 0}\0${canStop ? 1 : 0}\0${htmlBody}`;
					try {
						activePromise = rawApi.sendRichMessageDraft({
							chat_id: chatId,
							draft_id: draftId,
							...(threadId !== undefined ? { message_thread_id: threadId } : {}),
							rich_message: {
								html: htmlBody,
								...(currentIsFa ? { is_rtl: true } : {}),
							},
							can_stop: canStop,
							keep_on_stop: false,
						});
						inFlightPromise = activePromise;
						await activePromise;
						recordDispatchSuccess(htmlKey, Boolean(header), true);
						return;
					} catch (fallbackErr) {
						const fbRetryMs = parseRetryAfterMs(fallbackErr);
						if (fbRetryMs !== null) {
							applyRateLimitBackoff(fbRetryMs);
							pendingFlushDraftText = textToSend;
							return;
						}
					}
				} else {
					richDraftSupported = false;
				}
			} finally {
				if (inFlightPromise === activePromise) {
					inFlightPromise = null;
				}
				inFlight = false;
				if (!richDraftSupported && plainDraftSupported && !stopped && !signal?.aborted) {
					pendingFlushDraftText = textToSend;
					pendingForceKeepAlive = true;
				}
				schedulePendingFlush(canStop);
			}
			return;
		}

		if (!plainDraftSupported || !rawApi?.sendMessageDraft || stopped || signal?.aborted) return;
		const plainTrimmed = clipSurrogateSafe(trimmed, MAX_PLAIN_DRAFT_CHARS);
		const plainKey = `pm\0${canStop ? 1 : 0}\0${plainTrimmed}`;
		if (!forceKeepAlive && plainKey === lastDispatchedKey) {
			return;
		}
		inFlight = true;
		let activePromise: Promise<unknown> | null = null;
		try {
			activePromise = rawApi.sendMessageDraft({
				chat_id: chatId,
				draft_id: draftId,
				...(threadId !== undefined ? { message_thread_id: threadId } : {}),
				text: plainTrimmed,
				can_stop: canStop,
				keep_on_stop: false,
			});
			inFlightPromise = activePromise;
			await activePromise;
			recordDispatchSuccess(plainKey, false, true);
		} catch (err) {
			const retryMs = parseRetryAfterMs(err);
			if (retryMs !== null) {
				applyRateLimitBackoff(retryMs);
				pendingFlushDraftText = textToSend;
				return;
			}
			plainDraftSupported = false;
		} finally {
			if (inFlightPromise === activePromise) {
				inFlightPromise = null;
			}
			inFlight = false;
			schedulePendingFlush(canStop);
		}
	};

	const awaitInFlight = async () => {
		while (inFlightPromise) {
			const pending = inFlightPromise;
			await pending.catch(() => {});
			if (inFlightPromise === pending) {
				inFlightPromise = null;
			}
		}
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
			currentHasRunningTool = false;
			cachedStaticToolsRef = null;
			currentStepsMarkdown = "";
			currentStepHint = "";
			currentTasksMarkdown = "";
			currentHasRunningTasks = false;
			currentActiveTaskLabel = "";
			currentSwarmTitle = "";
			customThinkingLabel = null;
			phaseStartedAt = Date.now();
			void flushRichThinkingOnly(true);
			ensureThinkingTicker(2000);
		},
		updateTools: (items: ToolPipelineItem[], isFa = false) => {
			if (stopped || signal?.aborted || !isPrivateChat) return;
			clearPendingTimer();
			if (!richDraftSupported && !plainDraftSupported) return;
			let active: ToolPipelineItem | undefined;
			let hasRunning = false;
			for (let i = items.length - 1; i >= 0; i--) {
				const candidate = items[i];
				if (candidate?.status === "running") {
					hasRunning = true;
					active = candidate;
					break;
				}
			}
			if (!active) active = items[items.length - 1];
			currentHasRunningTool = hasRunning;
			thinkingActive = latestText.length === 0 || hasRunning || currentHasRunningTasks;
			currentIsFa = isFa;
			currentPipelineItems = items;
			cachedStaticToolsRef = null;
			customThinkingLabel = null;
			if (active?.startTime && !currentHasRunningTasks) {
				phaseStartedAt = active.startTime;
			}
			if (latestText.length > 0) {
				if (hasRunning || currentHasRunningTasks) {
					void flushDraft(latestText, true);
					ensureThinkingTicker(hasRunning ? 2000 : 5000);
				} else {
					stopThinkingInterval();
					if (lastDraftHadThinkingHeader) {
						void flushDraft(latestText, true);
					}
				}
				return;
			}
			void flushRichThinkingOnly(true);
			ensureThinkingTicker(2000);
		},
		updateSteps: (stepsMarkdown: string) => {
			if (stopped || signal?.aborted || !isPrivateChat) return;
			if (!richDraftSupported && !plainDraftSupported) return;
			if (stepsMarkdown === currentStepsMarkdown) return;
			currentStepsMarkdown = stepsMarkdown;
			currentStepHint = extractStepHint(stepsMarkdown);
			if (latestText.length > 0) {
				void flushDraft(latestText, true);
			} else if (
				thinkingActive ||
				currentPipelineItems.length > 0 ||
				currentStepsMarkdown ||
				currentTasksMarkdown
			) {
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
			} else if (latestText.length > 0 && !currentHasRunningTool) {
				thinkingActive = false;
				stopThinkingInterval();
			}
			if (latestText.length > 0) {
				void flushDraft(latestText, true);
			} else if (
				thinkingActive ||
				currentPipelineItems.length > 0 ||
				currentStepsMarkdown ||
				currentTasksMarkdown
			) {
				void flushRichThinkingOnly(true);
			}
		},
		setCustomThinking: (label: string) => {
			if (stopped || signal?.aborted || !isPrivateChat) return;
			if (!richDraftSupported && !plainDraftSupported) return;
			if (thinkingActive && customThinkingLabel === label && latestText.length === 0) return;
			clearPendingTimer();
			thinkingActive = true;
			customThinkingLabel = label;
			phaseStartedAt = Date.now();
			void flushRichThinkingOnly(true);
			ensureThinkingTicker(2000);
		},
		pushDelta: (accumulatedText: string) => {
			if ((!richDraftSupported && !plainDraftSupported) || stopped || signal?.aborted) return;
			if (accumulatedText === latestText && textFrameCount > 0) return;
			thinkingActive = currentHasRunningTool || currentHasRunningTasks;
			if (!thinkingActive) {
				stopThinkingInterval();
			}
			latestText = accumulatedText;
			if (inFlight) {
				pendingFlushDraftText = accumulatedText;
				return;
			}
			const now = Date.now();
			const effectiveThrottle = computeAdaptiveThrottleMs(accumulatedText.length);
			const backoffWait = Math.max(0, backoffUntil - now);
			const elapsed = now - lastSentAt;
			if (backoffWait === 0 && (textFrameCount === 0 || elapsed >= effectiveThrottle)) {
				clearPendingTimer();
				void flushDraft(latestText, true);
				return;
			}
			if (timer === null) {
				const rawWait = Math.max(backoffWait, effectiveThrottle - elapsed);
				const waitMs = baseThrottleMs === 0 ? backoffWait : Math.max(MIN_TIMER_DELAY_MS, rawWait);
				timer = setTimeout(() => {
					timer = null;
					if (!stopped && !signal?.aborted && latestText) {
						void flushDraft(latestText, true);
					}
				}, waitMs);
				timer.unref?.();
			}
		},
		clearOnAbort: async () => {
			teardown();
			await awaitInFlight();
		},
		stop: () => {
			teardown();
		},
		finalize: () => {
			teardown();
		},
		waitForInFlight: awaitInFlight,
	};
}
