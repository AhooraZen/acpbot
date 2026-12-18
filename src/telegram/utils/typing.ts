import type { Api } from "grammy";
import { htmlToPlainText as dispatchHtmlToPlainText } from "./rich-dispatch";

export type ChatAction = Parameters<Api["sendChatAction"]>[1];

export function htmlToPlainText(html: string): string {
	return dispatchHtmlToPlainText(html);
}

export function isThreadRelatedError(err: unknown): boolean {
	if (!err) return false;
	const msg = typeof err === "string" ? err : err instanceof Error ? err.message : String(err);
	const lower = msg.toLowerCase();
	return (
		lower.includes("thread not found") ||
		lower.includes("not a forum") ||
		lower.includes("topic_id_invalid") ||
		lower.includes("topic_deleted") ||
		lower.includes("message_thread_id") ||
		lower.includes("chat is not a forum")
	);
}

export async function sendChatActionSafe(
	api: Api,
	chatId: number,
	action: ChatAction,
	threadId?: number,
): Promise<{ success: boolean; threadRejected: boolean }> {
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
				} catch {
					return { success: false, threadRejected: true };
				}
			}
			return { success: false, threadRejected: false };
		}
	}
	try {
		await api.sendChatAction(chatId, action);
		return { success: true, threadRejected: false };
	} catch {
		return { success: false, threadRejected: false };
	}
}

export interface ChatActionHeartbeatOptions {
	api: Api;
	chatId: number;
	threadId?: number;
	initialAction?: ChatAction;
	intervalMs?: number; // default: 3500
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
	private active = false;
	private readonly abortListener?: () => void;
	private readonly signal?: AbortSignal;

	constructor(options: ChatActionHeartbeatOptions) {
		this.api = options.api;
		this.chatId = options.chatId;
		this.effectiveThreadId = options.threadId;
		this.currentAction = options.initialAction ?? "typing";
		this.intervalMs = options.intervalMs ?? 3500;
		this.signal = options.signal;
		if (this.signal) {
			if (this.signal.aborted) {
				this.active = false;
			} else {
				this.abortListener = () => this.stop();
				this.signal.addEventListener("abort", this.abortListener, {
					once: true,
				});
			}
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
		if (this.timer !== null) {
			clearInterval(this.timer);
		}
		this.timer = setInterval(() => {
			void this.tick();
		}, this.intervalMs);
		this.timer.unref?.();
	}

	stop(): void {
		this.active = false;
		if (this.timer !== null) {
			clearInterval(this.timer);
			this.timer = null;
		}
		if (this.signal && this.abortListener) {
			this.signal.removeEventListener("abort", this.abortListener);
		}
	}

	setAction(action: ChatAction, immediate = true): void {
		this.currentAction = action;
		if (this.active && immediate) {
			if (this.timer !== null) {
				clearInterval(this.timer);
			}
			this.timer = setInterval(() => {
				void this.tick();
			}, this.intervalMs);
			this.timer.unref?.();
			void this.tick();
		}
	}

	getCurrentAction(): ChatAction {
		return this.currentAction;
	}

	isActive(): boolean {
		return this.active;
	}

	private async tick(): Promise<void> {
		if (!this.active || this.isSending) return;
		this.isSending = true;
		try {
			const action = this.currentAction;
			const threadId = this.effectiveThreadId;
			const res = await sendChatActionSafe(this.api, this.chatId, action, threadId);
			if (res.threadRejected) {
				this.effectiveThreadId = undefined;
			}
		} finally {
			this.isSending = false;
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
		intervalMs: options?.intervalMs ?? 3500,
		signal: options?.signal,
	});
	heartbeat.start();
	try {
		return await fn();
	} finally {
		heartbeat.stop();
	}
}

export { createLiveDraftStreamer, type LiveDraftStreamer } from "./draft-streamer";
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
