import type { Api } from "grammy";
import { htmlToPlainText as dispatchHtmlToPlainText } from "./rich-dispatch";

export type ChatAction = Parameters<Api["sendChatAction"]>[1];

export interface SendChatActionResult {
	success: boolean;
	threadRejected: boolean;
	retryAfterMs?: number;
	permanentError?: boolean;
}

const THREAD_RELATED_ERROR_RE =
	/thread not found|not a forum|topic_id_invalid|topic_deleted|message_thread_id|chat is not a forum/i;
const RETRY_AFTER_TRIGGER_RE = /\b429\b|too many requests|retry after/i;
const RETRY_AFTER_NUM_RE = /retry after\s+(\d+)/i;
const PERMANENT_CHAT_ERROR_RE =
	/bot was blocked|chat not found|user is deactivated|bot was kicked|group chat was deactivated|chat_write_forbidden/i;

const DEFAULT_HEARTBEAT_INTERVAL_MS = 4200;

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null;
}

function getErrorMessage(err: unknown): string {
	return typeof err === "string" ? err : err instanceof Error ? err.message : String(err ?? "");
}

function parseRetryAfterMs(err: unknown): number | undefined {
	if (isRecord(err) && isRecord(err.parameters)) {
		const retryAfter = err.parameters.retry_after;
		if (typeof retryAfter === "number" && retryAfter > 0) {
			return Math.ceil(retryAfter * 1000);
		}
	}
	const msg = getErrorMessage(err);
	if (RETRY_AFTER_TRIGGER_RE.test(msg)) {
		const match = msg.match(RETRY_AFTER_NUM_RE);
		const secs = match ? Number(match[1]) : 5;
		return Math.max(1, Number.isFinite(secs) ? secs : 5) * 1000;
	}
	return undefined;
}

function isPermanentChatError(err: unknown): boolean {
	if (isRecord(err) && err.error_code === 403) return true;
	return PERMANENT_CHAT_ERROR_RE.test(getErrorMessage(err));
}

export function htmlToPlainText(html: string): string {
	return dispatchHtmlToPlainText(html);
}

export function isThreadRelatedError(err: unknown): boolean {
	if (!err) return false;
	return THREAD_RELATED_ERROR_RE.test(getErrorMessage(err));
}

export async function sendChatActionSafe(
	api: Api,
	chatId: number,
	action: ChatAction,
	threadId?: number,
): Promise<SendChatActionResult> {
	if (!api || typeof api.sendChatAction !== "function") {
		return { success: false, threadRejected: false };
	}
	if (threadId !== undefined) {
		try {
			await api.sendChatAction(chatId, action, { message_thread_id: threadId });
			return { success: true, threadRejected: false };
		} catch (err) {
			if (isThreadRelatedError(err)) {
				try {
					await api.sendChatAction(chatId, action);
					return { success: true, threadRejected: true };
				} catch (retryErr) {
					return {
						success: false,
						threadRejected: true,
						retryAfterMs: parseRetryAfterMs(retryErr),
						permanentError: isPermanentChatError(retryErr),
					};
				}
			}
			return {
				success: false,
				threadRejected: false,
				retryAfterMs: parseRetryAfterMs(err),
				permanentError: isPermanentChatError(err),
			};
		}
	}
	try {
		await api.sendChatAction(chatId, action);
		return { success: true, threadRejected: false };
	} catch (err) {
		return {
			success: false,
			threadRejected: false,
			retryAfterMs: parseRetryAfterMs(err),
			permanentError: isPermanentChatError(err),
		};
	}
}

export interface ChatActionHeartbeatOptions {
	api: Api;
	chatId: number;
	threadId?: number;
	initialAction?: ChatAction;
	intervalMs?: number; // default: 4200 (Telegram chat action persists 5s)
	signal?: AbortSignal;
}

export class ChatActionHeartbeat {
	private readonly api: Api;
	private readonly chatId: number;
	private effectiveThreadId?: number;
	private currentAction: ChatAction;
	private readonly intervalMs: number;
	private timer: ReturnType<typeof setInterval> | null = null;
	private isSending = false;
	private pendingImmediateTick = false;
	private active = false;
	private backoffUntil = 0;
	private readonly abortListener?: () => void;
	private readonly signal?: AbortSignal;

	constructor(options: ChatActionHeartbeatOptions) {
		this.api = options.api;
		this.chatId = options.chatId;
		this.effectiveThreadId = options.threadId;
		this.currentAction = options.initialAction ?? "typing";
		this.intervalMs = options.intervalMs ?? DEFAULT_HEARTBEAT_INTERVAL_MS;
		this.signal = options.signal;
		if (this.signal && !this.signal.aborted) {
			this.abortListener = () => this.stop();
			this.signal.addEventListener("abort", this.abortListener, {
				once: true,
			});
		}
	}

	start(): void {
		if (this.active || this.signal?.aborted) return;
		if (this.signal && this.abortListener) {
			this.signal.removeEventListener("abort", this.abortListener);
			this.signal.addEventListener("abort", this.abortListener, { once: true });
		}
		this.active = true;
		void this.tick();
		this.armInterval();
	}

	stop(): void {
		this.active = false;
		this.pendingImmediateTick = false;
		if (this.timer !== null) {
			clearInterval(this.timer);
			this.timer = null;
		}
		if (this.signal && this.abortListener) {
			this.signal.removeEventListener("abort", this.abortListener);
		}
	}

	setAction(action: ChatAction, immediate = true): void {
		if (action === this.currentAction) return;
		this.currentAction = action;
		if (this.active && immediate) {
			this.armInterval();
			if (this.isSending) {
				this.pendingImmediateTick = true;
			} else {
				void this.tick();
			}
		}
	}

	getCurrentAction(): ChatAction {
		return this.currentAction;
	}

	isActive(): boolean {
		return this.active;
	}

	private armInterval(): void {
		if (this.timer !== null) {
			clearInterval(this.timer);
		}
		this.timer = setInterval(() => {
			void this.tick();
		}, this.intervalMs);
		this.timer.unref?.();
	}

	private async tick(): Promise<void> {
		if (!this.active || this.isSending) return;
		if (Date.now() < this.backoffUntil) return;
		this.isSending = true;
		try {
			const action = this.currentAction;
			const threadId = this.effectiveThreadId;
			const res = await sendChatActionSafe(this.api, this.chatId, action, threadId);
			if (res.threadRejected) {
				this.effectiveThreadId = undefined;
			}
			if (res.retryAfterMs !== undefined && res.retryAfterMs > 0) {
				this.backoffUntil = Math.max(this.backoffUntil, Date.now() + res.retryAfterMs);
			}
			if (res.permanentError) {
				this.stop();
			}
		} finally {
			this.isSending = false;
			if (this.pendingImmediateTick && this.active && Date.now() >= this.backoffUntil) {
				this.pendingImmediateTick = false;
				void this.tick();
			}
		}
	}
}

export function createChatActionHeartbeat(
	options: ChatActionHeartbeatOptions,
): ChatActionHeartbeat {
	return new ChatActionHeartbeat(options);
}

export async function withChatAction<T>(
	api: Api,
	chatId: number,
	action: ChatAction,
	fn: () => Promise<T>,
	options?: {
		threadId?: number;
		intervalMs?: number;
		signal?: AbortSignal;
	},
): Promise<T> {
	const heartbeat = new ChatActionHeartbeat({
		api,
		chatId,
		threadId: options?.threadId,
		initialAction: action,
		intervalMs: options?.intervalMs ?? DEFAULT_HEARTBEAT_INTERVAL_MS,
		signal: options?.signal,
	});
	heartbeat.start();
	try {
		return await fn();
	} finally {
		heartbeat.stop();
	}
}

export {
	createLiveDraftStreamer,
	type LiveDraftStreamer,
	type LiveDraftStreamerParams,
} from "./draft-streamer";
export { extractRichAndCopyButtonsAsInlineKeyboard } from "./formatter";
export {
	editHtml,
	editRichMessage,
	getCachedRichMessageText,
	normalizeReplyQuote,
	recordSentRichMessageText,
	sendHtml,
	sendRichMessage,
	shouldUseRichMessage,
} from "./rich-dispatch";
export {
	appendMissingRichMediaReferences,
	type ExtractedInlineMedia,
	extractInlineMediaFromRichMarkdown,
	extractInlineMediaFromRichMarkdownAsync,
	extractNoCollapseDirective,
	getRichMediaUriScheme,
	type LocalPathScope,
	MAX_RICH_MESSAGE_UTF8_CHARS,
	type PreparedRichPayload,
	prepareRichMessageDispatchPayload,
	resolveLocalPath,
	verifyImageUrl,
} from "./rich-media";
