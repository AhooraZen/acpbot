import { type Api, InputFile } from "grammy";
import type { Message } from "grammy/types";
import { setBounded } from "../../utils/bounded-cache";
import { redactSensitiveSecrets } from "../../utils/secret-redactor";
import { consumeTurnDraftId } from "./active-turns";
import {
	adjustSurrogateBoundary,
	extractRichAndCopyButtonsAsInlineKeyboard,
	formatSmartTelegramMessage,
	isStandaloneShellCommand,
	repairTelegramHtml,
	sanitizeUnclosedRichTags,
	splitTelegramHtml,
	stripMarkdownLinkUrls,
	stripRichButtons,
} from "./formatter";
import {
	exceedsRichMessageCharLimit,
	type ExtractedInlineMedia,
	extractNoCollapseDirective,
	prepareRichMessageDispatchPayload,
} from "./rich-media";
import { enhanceReplyToRichMarkdown } from "./rich-auto";

interface RawRichApi {
	sendRichMessage?: (payload: Record<string, unknown>) => Promise<RichMessageResult | undefined>;
	editMessageText?: (
		payload: Record<string, unknown>,
	) => Promise<RichMessageResult | boolean | undefined>;
	deleteMessage?: (payload: { chat_id: number; message_id: number }) => Promise<unknown>;
}

type RichMessageResult = Message.TextMessage & { richMediaDelivered?: boolean };

function getRawRichApi(api: Api): RawRichApi | undefined {
	return (api as unknown as { raw?: RawRichApi }).raw;
}

const HTML_TAG_RE = /<[^>]+>/g;
const REPLY_NOT_FOUND_RE =
	/message to be replied not found|replied_message_not_found|reply_to_message_not_found/i;
const THREAD_ERROR_RE =
	/thread not found|not a forum|topic_id_invalid|topic_deleted|message_thread_id|chat is not a forum/i;
const UNKNOWN_DELIVERY_RE =
	/\b5\d{2}\b|bad gateway|service unavailable|gateway timeout|timed?\s*out|timeout|etimedout|econnreset|econnrefused|epipe|enotfound|eai_again|enetunreach|ehostunreach|socket hang up|socket closed|connection reset|connection closed|premature close|fetch failed|failed to fetch|network error|und_err_/i;
const NETWORK_ERR_CODES = new Set([
	"ETIMEDOUT",
	"ECONNRESET",
	"ECONNREFUSED",
	"EPIPE",
	"ENOTFOUND",
	"EAI_AGAIN",
	"ENETUNREACH",
	"EHOSTUNREACH",
	"ABORT_ERR",
]);
const RATE_LIMIT_RE = /\b429\b|too many requests|retry_after|retry after/i;
const RETRY_AFTER_TEXT_RE = /retry[-_ ]?after[:\s]+(\d+(?:\.\d+)?)/i;
const MAX_RATE_LIMIT_WAIT_MS = 35_000;
const RATE_LIMIT_BUFFER_MS = 500;
const MAX_RATE_LIMIT_RETRIES = 2;
const chatRateLimitUntil = new Map<number, number>();

export function parseRetryAfterMs(err: unknown): number | undefined {
	if (err && typeof err === "object") {
		const retryAfter = (err as { parameters?: { retry_after?: unknown } }).parameters?.retry_after;
		if (typeof retryAfter === "number" && Number.isFinite(retryAfter) && retryAfter > 0) {
			return Math.ceil(retryAfter * 1000);
		}
	}
	const errMsg = err instanceof Error ? err.message : String(err);
	const match = errMsg.match(RETRY_AFTER_TEXT_RE);
	if (match?.[1]) {
		const secs = Number(match[1]);
		if (Number.isFinite(secs) && secs > 0) {
			return Math.ceil(secs * 1000);
		}
	}
	return undefined;
}

export function isRateLimitError(err: unknown): boolean {
	if (err && typeof err === "object" && (err as { error_code?: unknown }).error_code === 429) {
		return true;
	}
	if (parseRetryAfterMs(err) !== undefined) {
		return true;
	}
	const errMsg = err instanceof Error ? err.message : String(err);
	return RATE_LIMIT_RE.test(errMsg);
}

export function recordChatRateLimit(chatId: number, retryAfterMs: number): void {
	const clamped = Math.min(Math.max(retryAfterMs, 500), MAX_RATE_LIMIT_WAIT_MS);
	const nextUntil = Date.now() + clamped;
	const prevUntil = chatRateLimitUntil.get(chatId) ?? 0;
	if (nextUntil > prevUntil) {
		setBounded(chatRateLimitUntil, chatId, nextUntil, 500);
	}
}

export function getChatRateLimitRemainingMs(chatId: number): number {
	const until = chatRateLimitUntil.get(chatId);
	if (!until) return 0;
	const remaining = until - Date.now();
	if (remaining <= 0) {
		chatRateLimitUntil.delete(chatId);
		return 0;
	}
	return remaining;
}

export function clearChatRateLimit(chatId: number): void {
	chatRateLimitUntil.delete(chatId);
}

async function waitForRateLimitCooldown(chatId: number, extraWaitMs?: number): Promise<void> {
	const remaining = getChatRateLimitRemainingMs(chatId);
	const waitMs = Math.min(Math.max(remaining, extraWaitMs ?? 0), MAX_RATE_LIMIT_WAIT_MS);
	if (waitMs > 0) {
		await new Promise((r) => setTimeout(r, waitMs));
	}
}
const FORBIDDEN_RE = /\b403\b|blocked|kicked|deactivated|chat_write_forbidden/i;
const CHAT_NOT_FOUND_RE = /chat not found|peer_id_invalid/i;
const QUOTE_ERROR_RE = /QUOTE_TEXT_INVALID|QUOTE_POSITION_INVALID|\bquote\b/i;
const RICH_RETRYABLE_RE =
	/bad request|rich_?message|can't parse entities|failed_to_get_media|entity_url_invalid|webp_image_invalid|parse|markdown|invalid tag|unclosed/i;
const BAD_TG_BUTTONS_RE = /<tg-button(?=\s|>)[^>]*>[\s\S]*?<\/tg-button>/gi;

// Precompiled shouldUseRichMessage patterns
const RICH_PIPE_SEP_RE = /^\s*\|?(?:\s*:?-{2,}:?\s*\|)+\s*:?-{2,}:?\s*\|?\s*$/m;
const RICH_PIPE_ROWS_RE = /(?:^[ \t]*\|.+\|[ \t]*\r?\n){2,}/m;
const RICH_HTML_TAG_RE =
	/<(?:details|summary|aside|cite|footer|table|hr|figure|figcaption|h[1-6]|ul|ol|img|video|audio|tg-time|tg-button-row|tg-button|tg-thinking|tg-spoiler|tg-emoji|tg-collage|tg-slideshow|tg-map|tg-math|tg-math-block|tg-reference|kbd|blockquote|pre|code|u|ins|s|strike|del|mark|sup|sub)[\s/>]/i;
const RICH_DISPLAY_DOLLAR_RE = /\$\$[\s\S]+?\$\$/;
const RICH_DISPLAY_BRACKET_RE = /\\\[[\s\S]+?\\\]/;
const RICH_INLINE_PAREN_RE = /\\\([\s\S]+?\\\)/;
const RICH_INLINE_MATH_RE =
	/(?:^|[^\w$\\])\$(?!\s)(?:[^$\r\n]*?[\\^_{}=<>+\-*/][\s\S]*?)(?<!\s)\$(?!\d)/m;
const RICH_FENCE_BT_RE = /```[\s\S]*?```/;
const RICH_FENCE_TILDE_RE = /~~~[\s\S]*?~~~/;
const RICH_INLINE_CODE_RE = /`[^`\r\n]+`/;
const RICH_ATX_HEADING_RE = /^\s*#{1,6}\s+\S/m;
const RICH_HR_RE = /^\s*(?:-\s*-\s*-[- ]*|\*\s*\*\s*\*[* ]*|_\s*_\s*_[_ ]*)\s*$/m;
const RICH_BLOCKQUOTE_RE = /^\s*(?:\*\*)?>\s*\S/m;
const RICH_GH_ALERT_RE =
	/^\s*(?:>\s*)?(?:[-*+]\s+)?(?:[*_]{1,3})?\[!(?:NOTE|INFO|TIP|IMPORTANT|WARNING|ALERT|CAUTION|DANGER)\]/im;
const RICH_CALLOUT_TAG_RE = /<(?:important|warning|caution|note|tip|alert|danger|info)[\s>]/i;
const RICH_TASK_LIST_RE =
	/^\s*(?:[-*+•▪▫▸◆◇●○✓✗⚙★✦➤↻☑☐☒⊘]|(?:⚠|ℹ)\uFE0E?)\s+\[[ xX]\]\s+\S/m;
const RICH_UL_RE = /^\s*(?:[-*+•▪▫▸◆◇●○✓✗⚙★✦➤↻☑☐☒⊘]|(?:⚠|ℹ)\uFE0E?)\s+\S/m;
const RICH_OL_RE = /^\s*(?:\d+|[۰-۹]+)[.)]\s+\S/m;
const RICH_BOLD_ITALIC_STAR_RE = /\*\*\*[^*\r\n]+\*\*\*/;
const RICH_BOLD_ITALIC_UNDER_RE = /___[^_\r\n]+___/;
const RICH_BOLD_STAR_RE = /\*\*[^*\r\n]+\*\*/;
const RICH_BOLD_UNDER_RE = /(?:^|\s)__[^_\r\n]+__(?=\s|$|[.,!?;:])/;
const RICH_ITALIC_STAR_RE = /(?:^|[^\w*])\*[^*\s][^*\r\n]*\*(?!\*)/;
const RICH_ITALIC_UNDER_RE = /(?:^|[^\w_])_[^_\s][^_\r\n]*_(?!_)/;
const RICH_STRIKE_RE = /~~(?=\S)[\s\S]*?\S~~/;
const RICH_SPOILER_RE = /\|\|[^|\r\n]+\|\|/;
const RICH_UNDERLINE_RE = /\+\+[^+\r\n]+\+\+/;
const RICH_HIGHLIGHT_RE = /==[^=\r\n]+==/;
const RICH_MEDIA_LINK_RE = /!?\[(?:🎥|🎬|📹|🎵|🎙️|🔊|📄|📎|📁|🖼️)[^\]]*\]\([^\s)]+\)/;
const RICH_MD_LINK_RE =
	/!?\[[^\]]+\]\((?:https?:\/\/|\/|tg:\/\/|\.\.?\/)[^\s()]+(?:\([^\s()]*\)[^\s()]*)*\)/;
const RICH_FOOTNOTE_RE = /\[\^[^\]]+\]/;
const SHELL_CMD_CANDIDATE_RE =
	/^[ \t]*(?:[$❯#`]|>>>|[a-z]|(?:Get|Set|New|Remove)-[A-Z]|Invoke-WebRequest|\.?\/)/m;

function normalizePositiveInt(value: unknown): number | undefined {
	return typeof value === "number" && Number.isInteger(value) && value > 0 ? value : undefined;
}

function hasNetworkErrCode(err: unknown): boolean {
	if (!err || typeof err !== "object") return false;
	const code = (err as { code?: unknown }).code;
	if (typeof code === "string" && (NETWORK_ERR_CODES.has(code) || code.startsWith("UND_ERR_"))) {
		return true;
	}
	return false;
}

/**
 * Classifies errors where the delivery outcome is unknown (429, 5xx, timeouts, transport/network
 * errors) or terminal (403, chat not found). Per Bot API 10.4 delivery semantics, callers MUST NOT
 * blind-retry or silently fall back to a second send when this returns true.
 */
function isTerminalOrUnknownDeliveryError(err: unknown): boolean {
	const errMsg = err instanceof Error ? err.message : String(err);
	const errObj = err && typeof err === "object" ? (err as Record<string, unknown>) : undefined;
	const errCode = errObj?.error_code;
	const params = errObj?.parameters as { retry_after?: unknown } | undefined;
	const hasRetryAfter = typeof params?.retry_after === "number";
	const nestedErr = errObj?.error;
	const causeErr = errObj?.cause;
	const nestedErrMsg =
		nestedErr instanceof Error ? nestedErr.message : nestedErr ? String(nestedErr) : "";
	const causeErrMsg =
		causeErr instanceof Error ? causeErr.message : causeErr ? String(causeErr) : "";
	const isUnknownDeliveryError =
		(typeof errCode === "number" && errCode >= 500 && errCode < 600) ||
		(err instanceof Error &&
			(err.name === "TimeoutError" || err.name === "AbortError" || err.name === "HttpError")) ||
		hasNetworkErrCode(err) ||
		hasNetworkErrCode(nestedErr) ||
		hasNetworkErrCode(causeErr) ||
		UNKNOWN_DELIVERY_RE.test(errMsg) ||
		(nestedErrMsg.length > 0 && UNKNOWN_DELIVERY_RE.test(nestedErrMsg)) ||
		(causeErrMsg.length > 0 && UNKNOWN_DELIVERY_RE.test(causeErrMsg));
	return (
		errCode === 429 ||
		errCode === 403 ||
		hasRetryAfter ||
		isUnknownDeliveryError ||
		RATE_LIMIT_RE.test(errMsg) ||
		FORBIDDEN_RE.test(errMsg) ||
		CHAT_NOT_FOUND_RE.test(errMsg)
	);
}

export function htmlToPlainText(html: string): string {
	return html
		.replace(HTML_TAG_RE, "")
		.replace(/&lt;/g, "<")
		.replace(/&gt;/g, ">")
		.replace(/&quot;/g, '"')
		.replace(/&#39;/g, "'")
		.replace(/&amp;/g, "&");
}

/** Send text as Telegram HTML with fallback to plain on parse failure. */
export async function sendHtml(
	api: Api,
	chatId: number,
	html: string,
	other?: Record<string, unknown>,
): Promise<Message.TextMessage | undefined> {
	if (!api || typeof api.sendMessage !== "function") {
		return undefined;
	}
	const safeHtml = repairTelegramHtml(redactSensitiveSecrets(html));
	if (safeHtml.length > 4096) {
		const chunks = splitTelegramHtml(safeHtml, 4096);
		if (chunks.length > 1) {
			let lastMsg: Message.TextMessage | undefined;
			for (let i = 0; i < chunks.length; i++) {
				const isFirst = i === 0;
				const isLast = i === chunks.length - 1;
				const { reply_markup, reply_parameters, ...restOther } = other ?? {};
				const chunkOpts: Record<string, unknown> = {
					...restOther,
					...(isFirst && reply_parameters !== undefined ? { reply_parameters } : {}),
					...(isLast && reply_markup !== undefined ? { reply_markup } : {}),
					...(!isFirst ? { draft_id: 0 } : {}),
				};
				const chunk = chunks[i];
				if (!chunk) continue;
				lastMsg = await sendHtml(api, chatId, chunk, chunkOpts);
			}
			return lastMsg;
		}
	}
	const {
		draft_id: rawDraftId,
		rich_message: _ignoredRichMessage,
		message_thread_id: rawThreadId,
		...cleanOther
	} = other ?? {};
	const validThreadId = normalizePositiveInt(rawThreadId);
	if (validThreadId !== undefined) {
		cleanOther.message_thread_id = validThreadId;
	}
	const replyParamsObj = cleanOther.reply_parameters as Record<string, unknown> | undefined;
	const hasReplyQuote = Boolean(
		replyParamsObj &&
		((typeof replyParamsObj.quote === "string" && replyParamsObj.quote.trim().length > 0) ||
			(Array.isArray(replyParamsObj.quote_rich_texts) &&
				replyParamsObj.quote_rich_texts.length > 0)),
	);
	const consumedDraft = chatId > 0 && rawDraftId === undefined ? consumeTurnDraftId(chatId) : {};
	const effectiveDraftId = hasReplyQuote
		? undefined
		: typeof rawDraftId === "number" && rawDraftId > 0
			? rawDraftId
			: rawDraftId === 0
				? undefined
				: consumedDraft.draftWasSent
					? consumedDraft.draftId
					: undefined;
	const effectiveOther = {
		link_preview_options: { is_disabled: true },
		...cleanOther,
		...(effectiveDraftId ? { draft_id: effectiveDraftId } : {}),
	};
	try {
		return await api.sendMessage(chatId, safeHtml, {
			parse_mode: "HTML",
			...effectiveOther,
		});
	} catch (err) {
		if (
			err instanceof Error &&
			(err.message.includes("Too Many Requests") ||
				(err as { error_code?: number }).error_code === 429)
		) {
			const retryAfter =
				(err as { parameters?: { retry_after?: number } }).parameters?.retry_after ?? 1;
			await new Promise((r) => setTimeout(r, (retryAfter + 0.5) * 1000));
			try {
				return await api.sendMessage(chatId, safeHtml, {
					parse_mode: "HTML",
					...effectiveOther,
				});
			} catch {
				return undefined;
			}
		}

		if (
			err instanceof Error &&
			(err.message.includes("bot was blocked") ||
				err.message.includes("user is deactivated") ||
				err.message.includes("chat not found"))
		) {
			return undefined;
		}

		if (
			err instanceof Error &&
			THREAD_ERROR_RE.test(err.message) &&
			"message_thread_id" in effectiveOther
		) {
			const { message_thread_id: _, ...rest } = other ?? {};
			return sendHtml(api, chatId, safeHtml, rest);
		}

		if (
			err instanceof Error &&
			REPLY_NOT_FOUND_RE.test(err.message) &&
			other &&
			"reply_parameters" in other
		) {
			const { reply_parameters: _, ...rest } = other;
			return sendHtml(api, chatId, safeHtml, rest);
		}

		if (
			err instanceof Error &&
			(err.message.includes("can't parse") || err.message.includes("parse entities"))
		) {
			const plain = htmlToPlainText(safeHtml);
			const safePlain = plain.slice(0, adjustSurrogateBoundary(plain, 4096));
			try {
				return await api.sendMessage(chatId, safePlain, effectiveOther);
			} catch (innerErr) {
				if (
					innerErr instanceof Error &&
					innerErr.message.includes("message to be replied not found") &&
					"reply_parameters" in effectiveOther
				) {
					const { reply_parameters: _, ...rest } = effectiveOther;
					return await api.sendMessage(chatId, safePlain, rest);
				} else {
					return undefined;
				}
			}
		} else {
			throw err;
		}
	}
}

/**
 * Returns true when the message contains ANY Markdown or rich formatting structure
 * that benefits from Bot API 10.x RichMessage rendering:
 * - Markdown pipe tables (| A | B |)
 * - Collapsible <details>/<summary>, <tg-spoiler>, <tg-emoji>, <kbd>, <blockquote expandable>
 * - Display or inline LaTeX math ($...$, \[...\], \(...\), $...$)
 * - Fenced code blocks (```lang ... ``` or ~~~...~~~) and inline code (`code`)
 * - ATX headings (# H1 .. ###### H6)
 * - Standard & expandable blockquotes (> ..., **> ...) and GitHub alerts (> [!NOTE], > [!TIP], etc.)
 * - Task lists (- [ ], - [x]), bullet lists (- , * , + ), and numbered lists (1. , ۱. )
 * - Bold (**...**, __...__), Italic (*...*, _..._), Bold-Italic (***...***), Strikethrough (~~...~~),
 *   Spoilers (||...||), Underline (++...++), Highlight (==...==)
 * - Markdown links [text](url), footnotes [^1], and horizontal rules (---, ***, ___)
 * Plain conversational text without Markdown returns false so it uses simple sendMessage.
 */
export function shouldUseRichMessage(rawText: string): boolean {
	if (!rawText) return false;
	let candidate = rawText;
	if (rawText.includes("[") || rawText.includes("<")) {
		const { text: strippedDirectiveText, noCollapse } = extractNoCollapseDirective(rawText);
		if (noCollapse && strippedDirectiveText.trim().length > 0) return true;
		candidate = strippedDirectiveText;
	}
	const text = candidate.trim();
	if (!text) return false;

	// Lazy checks ordered by common markdown/rich-block hit rate (avoid scanning all 13 markers upfront)
	if (text.includes("`") && (RICH_FENCE_BT_RE.test(text) || RICH_INLINE_CODE_RE.test(text))) {
		return true;
	}

	if (text.includes("<") && (RICH_HTML_TAG_RE.test(text) || RICH_CALLOUT_TAG_RE.test(text))) {
		return true;
	}

	if (text.includes("*")) {
		if (
			text.includes("**") &&
			(RICH_BOLD_STAR_RE.test(text) || RICH_BOLD_ITALIC_STAR_RE.test(text))
		) {
			return true;
		}
		if (RICH_ITALIC_STAR_RE.test(text)) {
			return true;
		}
	}

	if (text.includes("#") && RICH_ATX_HEADING_RE.test(text)) {
		return true;
	}

	if (
		text.includes("|") &&
		(RICH_PIPE_SEP_RE.test(text) ||
			RICH_PIPE_ROWS_RE.test(text) ||
			(text.includes("||") && RICH_SPOILER_RE.test(text)))
	) {
		return true;
	}

	if (text.includes(">") && RICH_BLOCKQUOTE_RE.test(text)) {
		return true;
	}

	if (
		text.includes("[") &&
		(RICH_MD_LINK_RE.test(text) ||
			RICH_MEDIA_LINK_RE.test(text) ||
			RICH_FOOTNOTE_RE.test(text) ||
			RICH_GH_ALERT_RE.test(text) ||
			RICH_TASK_LIST_RE.test(text))
	) {
		return true;
	}

	if (text.includes("_")) {
		if (
			text.includes("__") &&
			(RICH_BOLD_UNDER_RE.test(text) || RICH_BOLD_ITALIC_UNDER_RE.test(text))
		) {
			return true;
		}
		if (RICH_ITALIC_UNDER_RE.test(text)) {
			return true;
		}
	}

	if (text.includes("~~") && (RICH_FENCE_TILDE_RE.test(text) || RICH_STRIKE_RE.test(text))) {
		return true;
	}

	if (
		text.includes("$") &&
		((text.includes("$$") && RICH_DISPLAY_DOLLAR_RE.test(text)) || RICH_INLINE_MATH_RE.test(text))
	) {
		return true;
	}

	if (text.includes("\\") && (RICH_DISPLAY_BRACKET_RE.test(text) || RICH_INLINE_PAREN_RE.test(text))) {
		return true;
	}

	if (text.includes("++") && RICH_UNDERLINE_RE.test(text)) {
		return true;
	}

	if (text.includes("==") && RICH_HIGHLIGHT_RE.test(text)) {
		return true;
	}

	if (RICH_UL_RE.test(text) || RICH_OL_RE.test(text)) {
		return true;
	}

	if ((text.includes("-") || text.includes("*") || text.includes("_")) && RICH_HR_RE.test(text)) {
		return true;
	}

	// Standalone shell command check last (avoids FFI overhead on rich markdown, >600 chars, or capitalized/RTL prose)
	if (text.length <= 600 && SHELL_CMD_CANDIDATE_RE.test(text) && isStandaloneShellCommand(text)) {
		return true;
	}

	return false;
}

const sentRichMessageTextCache = new Map<string, string>();
const MAX_SENT_RICH_CACHE = 2000;

export function recordSentRichMessageText(
	chatId: number | string | undefined,
	messageId: number | undefined,
	text: string | undefined,
): void {
	if (!messageId || !text?.trim()) return;
	const clean = text.trim();
	if (chatId !== undefined && chatId !== null && chatId !== 0 && chatId !== "") {
		setBounded(sentRichMessageTextCache, `${chatId}:${messageId}`, clean, MAX_SENT_RICH_CACHE);
	}
}

export function getCachedRichMessageText(
	chatId: number | string | undefined,
	messageId: number | undefined,
): string | undefined {
	if (!messageId) return undefined;
	// Chat-scoped only. A bare `msg:<id>` alias collides across chats because Telegram message
	// IDs are small per-chat integers, so a reply in chat B could resolve chat A's cached text.
	if (chatId === undefined || chatId === null || chatId === 0 || chatId === "") return undefined;
	return sentRichMessageTextCache.get(`${chatId}:${messageId}`);
}

const MAX_REPLY_QUOTE_CHARS = 1024;

export function normalizeReplyQuote(quote: string | undefined): string | undefined {
	if (typeof quote !== "string") return undefined;
	const trimmed = quote.trim();
	if (!trimmed) return undefined;
	if (trimmed.length <= MAX_REPLY_QUOTE_CHARS) return trimmed;
	const cut = adjustSurrogateBoundary(trimmed, MAX_REPLY_QUOTE_CHARS);
	const sliced = trimmed.slice(0, cut).trimEnd();
	return sliced || undefined;
}

export async function sendRichMessage(
	api: Api,
	chatId: number,
	rawText: string,
	options?: {
		replyMsgId?: number;
		quote?: string;
		quoteRichTexts?: unknown[];
		threadId?: number;
		isFa?: boolean;
		minCollapseLength?: number;
		noCollapse?: boolean;
		preferQuotableHtml?: boolean;
		media?: ExtractedInlineMedia[];
		other?: Record<string, unknown>;
		isRetry?: boolean;
		draftId?: number;
		senderId?: number;
		isAdmin?: boolean;
		allowedRoots?: readonly string[];
		autoRich?: boolean;
		strictMediaPreflight?: boolean;
		skipEntityDetection?: boolean;
		retryOnRateLimit?: boolean;
	},
): Promise<Message.TextMessage | undefined> {
	if (!api) return undefined;
	const isFa = options?.isFa ?? false;
	const { text: cleanRaw, noCollapse: directiveNoCollapse } = extractNoCollapseDirective(
		redactSensitiveSecrets(rawText),
	);
	const safeRaw = options?.autoRich
		? enhanceReplyToRichMarkdown(cleanRaw, { isFa })
		: cleanRaw;
	const effectiveNoCollapse = options?.noCollapse ?? (directiveNoCollapse ? true : undefined);
	const normalizedQuote = normalizeReplyQuote(options?.quote);
	const validQuoteRichTexts =
		Array.isArray(options?.quoteRichTexts) && options.quoteRichTexts.length > 0
			? options.quoteRichTexts
			: undefined;
	const validReplyMsgId = normalizePositiveInt(options?.replyMsgId);
	const {
		draft_id: otherDraftId,
		text: _ignoredText,
		parse_mode: _ignoredParseMode,
		entities: _ignoredEntities,
		rich_message: _ignoredRichMessage,
		message_thread_id: otherThreadId,
		...otherWithoutDraft
	} = options?.other ?? {};
	const validThreadId =
		normalizePositiveInt(options?.threadId) ?? normalizePositiveInt(otherThreadId);

	const buildReplyParams = (includeQuote = true) => {
		if (!validReplyMsgId) return undefined;
		const params: Record<string, unknown> = {
			message_id: validReplyMsgId,
			allow_sending_without_reply: true,
		};
		if (includeQuote) {
			if (normalizedQuote) params.quote = normalizedQuote;
			if (validQuoteRichTexts) params.quote_rich_texts = validQuoteRichTexts;
		}
		return params;
	};

	const replyParams = buildReplyParams(true);
	const otherReplyParams = otherWithoutDraft.reply_parameters as Record<string, unknown> | undefined;
	const effectiveReplyParams = replyParams ?? otherReplyParams;
	const hasReplyQuote = Boolean(
		effectiveReplyParams &&
			((typeof effectiveReplyParams.quote === "string" &&
				effectiveReplyParams.quote.trim().length > 0) ||
				(Array.isArray(effectiveReplyParams.quote_rich_texts) &&
					effectiveReplyParams.quote_rich_texts.length > 0)),
	);

	const consumedDraft =
		chatId > 0 && options?.draftId === undefined ? consumeTurnDraftId(chatId) : {};
	const rawActiveDraftId =
		options?.draftId ??
		(typeof otherDraftId === "number" ? otherDraftId : undefined) ??
		(consumedDraft.draftWasSent ? consumedDraft.draftId : undefined);
	// Telegram drops or rejects reply_parameters quoting when combined with draft_id
	const activeDraftId = hasReplyQuote ? undefined : rawActiveDraftId;
	const hasMedia = Boolean(options?.media && options.media.length > 0);
	const useRich =
		hasMedia ||
		(!(options?.preferQuotableHtml && hasReplyQuote) &&
			((chatId > 0 && Boolean(activeDraftId)) ||
				!options?.preferQuotableHtml ||
				shouldUseRichMessage(safeRaw)));
	const cleanedOther = Object.keys(otherWithoutDraft).length > 0 ? otherWithoutDraft : undefined;
	const baseOther: Record<string, unknown> | undefined = activeDraftId
		? {
				...otherWithoutDraft,
				draft_id: activeDraftId,
			}
		: cleanedOther;
	let cachedEffectiveOther: Record<string, unknown> | undefined | null = null;
	const getEffectiveOther = (): Record<string, unknown> | undefined => {
		if (cachedEffectiveOther !== null) return cachedEffectiveOther;
		const autoInlineRows =
			!options?.isRetry && !otherWithoutDraft.reply_markup
				? extractRichAndCopyButtonsAsInlineKeyboard(safeRaw, isFa)
				: [];
		cachedEffectiveOther =
			autoInlineRows.length > 0
				? {
						...baseOther,
						reply_markup: { inline_keyboard: autoInlineRows },
					}
				: baseOther;
		return cachedEffectiveOther;
	};

	const rawApi = getRawRichApi(api);
	let debugRichMarkdown = safeRaw;
	if (useRich && typeof rawApi?.sendRichMessage === "function") {
		try {
			const {
				richMarkdown,
				richMessagePayload,
				finalRichMarkdown,
				richMediaOnly,
				docMediaItems,
				hasRichButtons,
				mediaPreflight,
			} = prepareRichMessageDispatchPayload(safeRaw, {
				noCollapse: effectiveNoCollapse,
				minCollapseLength: options?.minCollapseLength,
				isFa,
				media: options?.media,
				isRetry: options?.isRetry,
				senderId: options?.senderId,
				isAdmin: options?.isAdmin,
				allowedRoots: options?.allowedRoots,
				skipEntityDetection: options?.skipEntityDetection,
			});
			debugRichMarkdown = richMarkdown;
			if (!mediaPreflight.ok) {
				const msg = `[sendRichMessage] Media binding preflight failed: ${mediaPreflight.error}`;
				console.error(msg);
				if (options?.strictMediaPreflight) {
					throw new Error(msg);
				}
			} else if (!exceedsRichMessageCharLimit(finalRichMarkdown)) {
				let richOther: Record<string, unknown> | undefined;
				if (hasRichButtons) {
					if (baseOther && "reply_markup" in baseOther) {
						const { reply_markup: _dupMarkup, ...withoutMarkup } = baseOther;
						richOther = withoutMarkup;
					} else {
						richOther = baseOther;
					}
				} else {
					richOther = getEffectiveOther();
				}
				const payload: Record<string, unknown> = {
					...richOther,
					chat_id: chatId,
					rich_message: richMessagePayload,
					...(replyParams ? { reply_parameters: replyParams } : {}),
					...(validThreadId !== undefined ? { message_thread_id: validThreadId } : {}),
				};
				if (options?.retryOnRateLimit && getChatRateLimitRemainingMs(chatId) > 0) {
					await waitForRateLimitCooldown(chatId);
				}
				let res: RichMessageResult | undefined;
				for (let attempt = 0; ; attempt++) {
					try {
						res = await rawApi.sendRichMessage(payload);
						break;
					} catch (sendErr) {
						if (!isRateLimitError(sendErr)) {
							throw sendErr;
						}
						const retryAfterMs = (parseRetryAfterMs(sendErr) ?? 1000) + RATE_LIMIT_BUFFER_MS;
						recordChatRateLimit(chatId, retryAfterMs);
						if (!options?.retryOnRateLimit || attempt >= MAX_RATE_LIMIT_RETRIES) {
							throw sendErr;
						}
						await waitForRateLimitCooldown(chatId, retryAfterMs);
					}
				}
				if (res?.message_id) {
					recordSentRichMessageText(chatId, res.message_id, safeRaw);
					if (richMediaOnly.length > 0) {
						res.richMediaDelivered = true;
					}
					for (const doc of docMediaItems) {
						try {
							const rawDoc = doc.media.media;
							const docInput =
								typeof rawDoc === "string" || rawDoc instanceof InputFile
									? rawDoc
									: new InputFile(rawDoc);
							await api.sendDocument(chatId, docInput, {
								caption: doc.media.caption || doc.media.fileName,
								reply_parameters: {
									message_id: res.message_id,
									allow_sending_without_reply: true,
								},
								...(validThreadId !== undefined ? { message_thread_id: validThreadId } : {}),
							});
						} catch (docErr) {
							console.error("[sendRichMessage] Error delivering document attachment:", docErr);
						}
					}
					return res;
				}
			}
		} catch (err) {
			if (options?.strictMediaPreflight && err instanceof Error && err.message.startsWith("[sendRichMessage] Media binding preflight failed:")) {
				throw err;
			}
			console.error("[sendRichMessage] Error dispatching rich message:", err);
			if (isTerminalOrUnknownDeliveryError(err)) {
				throw err;
			}
			const errMsg = err instanceof Error ? err.message : String(err);
			const errCode =
				err && typeof err === "object" ? (err as { error_code?: unknown }).error_code : undefined;
			if (err instanceof Error && err.message.includes("BUTTON_")) {
				const badBtns = debugRichMarkdown.match(BAD_TG_BUTTONS_RE);
				console.error(
					"[sendRichMessage] Offending buttons:",
					badBtns?.slice(0, 6) ?? "(none found in markdown)",
				);
			}
			if (err instanceof Error && QUOTE_ERROR_RE.test(err.message) && hasReplyQuote) {
				const { quote: _q, quoteRichTexts: _qr, ...restOpts } = options ?? {};
				return sendRichMessage(api, chatId, rawText, {
					...restOpts,
					draftId: rawActiveDraftId,
				});
			}
			if (
				err instanceof Error &&
				THREAD_ERROR_RE.test(err.message) &&
				validThreadId !== undefined
			) {
				const { threadId: _t, other: origOther, ...restOpts } = options ?? {};
				const { message_thread_id: _mt, ...restOther } = origOther ?? {};
				return sendRichMessage(api, chatId, rawText, {
					...restOpts,
					other: Object.keys(restOther).length > 0 ? restOther : undefined,
					draftId: rawActiveDraftId,
				});
			}
			if (
				err instanceof Error &&
				REPLY_NOT_FOUND_RE.test(err.message) &&
				validReplyMsgId !== undefined
			) {
				const { replyMsgId: _, quote: _q, quoteRichTexts: _qr, ...restOpts } = options ?? {};
				return sendRichMessage(api, chatId, rawText, {
					...restOpts,
					draftId: rawActiveDraftId,
				});
			}

			const isButtonError =
				errMsg.includes("BUTTON_URL_INVALID") ||
				errMsg.includes("BUTTON_COPY_TEXT_INVALID") ||
				errMsg.includes("BUTTON_DATA_INVALID") ||
				errMsg.includes("BUTTON_TEXT_EMPTY");
			const isRichRetryableError =
				isButtonError || errCode === 400 || RICH_RETRYABLE_RE.test(errMsg);

			if (isRichRetryableError && !options?.isRetry) {
				try {
					const strippedBase = isButtonError
						? stripRichButtons(stripMarkdownLinkUrls(safeRaw))
						: stripMarkdownLinkUrls(safeRaw);
					const sanitizedRaw = sanitizeUnclosedRichTags(strippedBase);
					let retryOther = options?.other;
					if (isButtonError && retryOther && "reply_markup" in retryOther) {
						const { reply_markup: _, ...restOther } = retryOther;
						retryOther = restOther;
					}
					const retryOpts = {
						...options,
						other: retryOther,
						draftId: activeDraftId,
						isRetry: true,
						media: [],
					};
					const retried = await sendRichMessage(api, chatId, sanitizedRaw, retryOpts);
					if (retried) return retried;
				} catch (retryErr) {
					if (isTerminalOrUnknownDeliveryError(retryErr)) {
						throw retryErr;
					}
					console.error("[sendRichMessage] Shielded retry also failed:", retryErr);
				}
			}
		}
	}

	const formattedHtml = formatSmartTelegramMessage(safeRaw, {
		minCollapseLength: options?.minCollapseLength,
		noCollapse: effectiveNoCollapse,
		isFa,
	});
	const fallbackDraftOpt = options?.draftId === 0 || hasReplyQuote ? { draft_id: 0 } : undefined;
	const fallbackOther = getEffectiveOther();
	try {
		return await sendHtml(api, chatId, formattedHtml, {
			...fallbackOther,
			...(replyParams ? { reply_parameters: replyParams } : {}),
			...(validThreadId !== undefined ? { message_thread_id: validThreadId } : {}),
			...fallbackDraftOpt,
		});
	} catch (err) {
		if (err instanceof Error && QUOTE_ERROR_RE.test(err.message) && hasReplyQuote) {
			const fallbackReplyParams = buildReplyParams(false);
			return sendHtml(api, chatId, formattedHtml, {
				...fallbackOther,
				...(fallbackReplyParams ? { reply_parameters: fallbackReplyParams } : {}),
				...(validThreadId !== undefined ? { message_thread_id: validThreadId } : {}),
				...fallbackDraftOpt,
			});
		}
		throw err;
	}
}

/**
 * Edits a message using native Bot API 10.x editMessageText with rich_message.
 * Falls back to editHtml on error.
 */
export async function editRichMessage(
	api: Api,
	chatId: number,
	messageId: number,
	rawText: string,
	options?: {
		replyMsgId?: number;
		quote?: string;
		threadId?: number;
		isFa?: boolean;
		minCollapseLength?: number;
		noCollapse?: boolean;
		preferQuotableHtml?: boolean;
		media?: ExtractedInlineMedia[];
		other?: Record<string, unknown>;
		isRetry?: boolean;
		senderId?: number;
		isAdmin?: boolean;
		allowedRoots?: readonly string[];
		strictMediaPreflight?: boolean;
		skipEntityDetection?: boolean;
		retryOnRateLimit?: boolean;
		skipIfRateLimited?: boolean;
	},
): Promise<Message | boolean | undefined> {
	if (!api) return undefined;
	if (options?.skipIfRateLimited && getChatRateLimitRemainingMs(chatId) > 0) {
		return undefined;
	}
	const isFa = options?.isFa ?? false;
	const { text: cleanRaw, noCollapse: directiveNoCollapse } = extractNoCollapseDirective(
		redactSensitiveSecrets(rawText),
	);
	const safeRaw = cleanRaw;
	const effectiveNoCollapse = options?.noCollapse ?? (directiveNoCollapse ? true : undefined);
	const useRich =
		(options?.media && options.media.length > 0) ||
		!options?.preferQuotableHtml ||
		shouldUseRichMessage(safeRaw);
	const {
		text: _ignoredText,
		parse_mode: _ignoredParseMode,
		entities: _ignoredEntities,
		rich_message: _ignoredRichMessage,
		draft_id: _ignoredDraftId,
		reply_parameters: _ignoredReplyParams,
		message_thread_id: otherThreadId,
		...sanitizedEditOther
	} = options?.other ?? {};
	const validThreadId =
		normalizePositiveInt(options?.threadId) ?? normalizePositiveInt(otherThreadId);
	const baseEditOther =
		Object.keys(sanitizedEditOther).length > 0 ? sanitizedEditOther : undefined;
	const passedMarkup = sanitizedEditOther.reply_markup as { inline_keyboard?: unknown[] } | undefined;
	const isExplicitEmptyMarkup =
		passedMarkup !== undefined &&
		Array.isArray(passedMarkup.inline_keyboard) &&
		passedMarkup.inline_keyboard.length === 0;

	// Lazily extract fallback inline keyboard buttons only when native <tg-button-row> is absent or falling back to HTML
	let cachedEffectiveOther: Record<string, unknown> | undefined | null = null;
	const getEffectiveOther = (): Record<string, unknown> | undefined => {
		if (cachedEffectiveOther !== null) return cachedEffectiveOther;
		const autoInlineRows =
			!options?.isRetry && (!passedMarkup || isExplicitEmptyMarkup)
				? extractRichAndCopyButtonsAsInlineKeyboard(safeRaw, isFa)
				: [];
		cachedEffectiveOther =
			autoInlineRows.length > 0
				? {
						...baseEditOther,
						reply_markup: { inline_keyboard: autoInlineRows },
					}
				: isExplicitEmptyMarkup
					? {
							...baseEditOther,
							reply_markup: { inline_keyboard: [] },
						}
					: baseEditOther;
		return cachedEffectiveOther;
	};
	const rawApi = getRawRichApi(api);
	const rawEditFn = rawApi?.editMessageText;
	let debugEditRichMarkdown = safeRaw;

	if (useRich && typeof rawEditFn === "function") {
		try {
			const {
				richMarkdown,
				richMessagePayload,
				finalRichMarkdown,
				richMediaOnly,
				docMediaItems,
				hasRichButtons,
				mediaPreflight,
			} = prepareRichMessageDispatchPayload(safeRaw, {
				noCollapse: effectiveNoCollapse,
				minCollapseLength: options?.minCollapseLength,
				isFa,
				media: options?.media,
				isRetry: options?.isRetry,
				senderId: options?.senderId,
				isAdmin: options?.isAdmin,
				allowedRoots: options?.allowedRoots,
				skipEntityDetection: options?.skipEntityDetection,
			});
			debugEditRichMarkdown = richMarkdown;
			if (!mediaPreflight.ok) {
				const msg = `[editRichMessage] Media binding preflight failed: ${mediaPreflight.error}`;
				console.error(msg);
				if (options?.strictMediaPreflight) {
					throw new Error(msg);
				}
			} else if (!exceedsRichMessageCharLimit(finalRichMarkdown)) {
				const richOther = hasRichButtons
					? {
							...baseEditOther,
							reply_markup: { inline_keyboard: [] },
						}
					: getEffectiveOther();
				// Bot API 10.4 editMessageText: `text` and `rich_message` are strictly mutually exclusive
				const payload: Record<string, unknown> = {
					...richOther,
					chat_id: chatId,
					message_id: messageId,
					rich_message: richMessagePayload,
				};
				if (options?.retryOnRateLimit && getChatRateLimitRemainingMs(chatId) > 0) {
					await waitForRateLimitCooldown(chatId);
				}
				let res: RichMessageResult | boolean | undefined;
				for (let attempt = 0; ; attempt++) {
					try {
						res = await rawEditFn(payload);
						break;
					} catch (editErr) {
						if (!isRateLimitError(editErr)) {
							throw editErr;
						}
						const retryAfterMs = (parseRetryAfterMs(editErr) ?? 1000) + RATE_LIMIT_BUFFER_MS;
						recordChatRateLimit(chatId, retryAfterMs);
						if (!options?.retryOnRateLimit || attempt >= MAX_RATE_LIMIT_RETRIES) {
							throw editErr;
						}
						await waitForRateLimitCooldown(chatId, retryAfterMs);
					}
				}
				if (res) {
					recordSentRichMessageText(chatId, messageId, safeRaw);
					if (richMediaOnly.length > 0 && typeof res === "object") {
						res.richMediaDelivered = true;
					}
					for (const doc of docMediaItems) {
						try {
							const rawDoc = doc.media.media;
							const docInput =
								typeof rawDoc === "string" || rawDoc instanceof InputFile
									? rawDoc
									: new InputFile(rawDoc);
							await api.sendDocument(chatId, docInput, {
								caption: doc.media.caption || doc.media.fileName,
								reply_parameters: {
									message_id: messageId,
									allow_sending_without_reply: true,
								},
								...(validThreadId !== undefined ? { message_thread_id: validThreadId } : {}),
							});
						} catch (docErr) {
							console.error("[editRichMessage] Error delivering document attachment:", docErr);
						}
					}
					return res;
				}
			}
		} catch (err) {
			if (options?.strictMediaPreflight && err instanceof Error && err.message.startsWith("[editRichMessage] Media binding preflight failed:")) {
				throw err;
			}
			console.error("[editRichMessage] Error dispatching rich message:", err);
			if (err instanceof Error && err.message.includes("BUTTON_")) {
				const badBtns = debugEditRichMarkdown.match(BAD_TG_BUTTONS_RE);
				console.error(
					"[editRichMessage] Offending buttons:",
					badBtns?.slice(0, 6) ?? "(none found in markdown)",
				);
			}
			const errMsg = err instanceof Error ? err.message : String(err);
			if (errMsg.includes("not modified") || errMsg.includes("message to edit not found")) {
				return undefined;
			}
			if (isTerminalOrUnknownDeliveryError(err)) {
				throw err;
			}
			if (
				(errMsg.includes("message can't be edited") || errMsg.includes("MESSAGE_ID_INVALID")) &&
				typeof chatId === "number" &&
				chatId < 0
			) {
				// TDLib RichMessage in group chats cannot be edited; delete old status card and send fresh RichMessage!
				await rawApi
					?.deleteMessage?.({ chat_id: chatId, message_id: messageId })
					.catch(() => {});
				return await sendRichMessage(api, chatId, rawText, options);
			}

			const errCode =
				err && typeof err === "object" ? (err as { error_code?: unknown }).error_code : undefined;
			const isButtonError =
				errMsg.includes("BUTTON_URL_INVALID") ||
				errMsg.includes("BUTTON_COPY_TEXT_INVALID") ||
				errMsg.includes("BUTTON_DATA_INVALID") ||
				errMsg.includes("BUTTON_TEXT_EMPTY");
			const isRichRetryableError =
				isButtonError || errCode === 400 || RICH_RETRYABLE_RE.test(errMsg);

			if (isRichRetryableError && !options?.isRetry) {
				try {
					const strippedBase = isButtonError
						? stripRichButtons(stripMarkdownLinkUrls(safeRaw))
						: stripMarkdownLinkUrls(safeRaw);
					const sanitizedRaw = sanitizeUnclosedRichTags(strippedBase);
					const retryOther = isButtonError
						? { ...baseEditOther, reply_markup: { inline_keyboard: [] } }
						: baseEditOther;
					const retryOpts = {
						...options,
						other: retryOther,
						isRetry: true,
						media: [],
					};
					return await editRichMessage(api, chatId, messageId, sanitizedRaw, retryOpts);
				} catch (retryErr) {
					if (isTerminalOrUnknownDeliveryError(retryErr)) {
						throw retryErr;
					}
					console.error("[editRichMessage] Shielded retry also failed:", retryErr);
				}
			}
		}
	}

	// Fallback to editHtml
	const formattedHtml = formatSmartTelegramMessage(safeRaw, {
		minCollapseLength: options?.minCollapseLength,
		noCollapse: effectiveNoCollapse,
		isFa,
	});
	const htmlFallbackOther =
		validThreadId !== undefined
			? { ...getEffectiveOther(), message_thread_id: validThreadId }
			: getEffectiveOther();
	return editHtml(api, chatId, messageId, formattedHtml, htmlFallbackOther);
}

/** Edit a message to Telegram HTML with fallback to plain. */
export async function editHtml(
	api: Api,
	chatId: number,
	messageId: number,
	html: string,
	other?: Record<string, unknown>,
): Promise<Message | boolean | undefined> {
	const repairedHtml = repairTelegramHtml(redactSensitiveSecrets(html));
	const chunks =
		repairedHtml.length > 4096 ? splitTelegramHtml(repairedHtml, 4096) : [repairedHtml];
	const safeHtml = chunks[0] ?? repairedHtml.slice(0, adjustSurrogateBoundary(repairedHtml, 4096));
	const remainingChunks = chunks.slice(1);
	const {
		reply_markup,
		rich_message: _ignoredRichMessage,
		text: _ignoredText,
		draft_id: _ignoredDraftId,
		reply_parameters: _ignoredReplyParams,
		message_thread_id: rawThreadId,
		...otherWithoutMarkup
	} = other ?? {};
	const validThreadId = normalizePositiveInt(rawThreadId);
	const editOther: Record<string, unknown> = {
		link_preview_options: { is_disabled: true },
		...otherWithoutMarkup,
		...(remainingChunks.length === 0 && reply_markup !== undefined && reply_markup !== null
			? { reply_markup }
			: {}),
	};
	const sendRemainingChunks = async (
		fallbackResult: Message | boolean | undefined,
	): Promise<Message | boolean | undefined> => {
		let lastRes: Message | boolean | undefined = fallbackResult;
		for (let i = 0; i < remainingChunks.length; i++) {
			const isLast = i === remainingChunks.length - 1;
			const followOpts: Record<string, unknown> = {
				draft_id: 0,
				...(validThreadId !== undefined ? { message_thread_id: validThreadId } : {}),
				...(isLast && reply_markup !== undefined ? { reply_markup } : {}),
			};
			const chunk = remainingChunks[i];
			if (!chunk) continue;
			const sentChunk = await sendHtml(api, chatId, chunk, followOpts);
			if (sentChunk) lastRes = sentChunk;
		}
		return lastRes;
	};
	const safePlainForEdit = () => {
		const plain = htmlToPlainText(safeHtml);
		return plain.slice(0, adjustSurrogateBoundary(plain, 4096));
	};
	try {
		const edited = await api.editMessageText(chatId, messageId, safeHtml, {
			parse_mode: "HTML",
			...editOther,
		});
		return remainingChunks.length > 0 ? await sendRemainingChunks(edited) : edited;
	} catch (err) {
		if (
			err instanceof Error &&
			(err.message.includes("Too Many Requests") ||
				(err as { error_code?: number }).error_code === 429)
		) {
			const retryAfter =
				(err as { parameters?: { retry_after?: number } }).parameters?.retry_after ?? 1;
			await new Promise((r) => setTimeout(r, Math.min(retryAfter + 0.5, 30) * 1000));
			try {
				const edited = await api.editMessageText(chatId, messageId, safeHtml, {
					parse_mode: "HTML",
					...editOther,
				});
				return remainingChunks.length > 0 ? await sendRemainingChunks(edited) : edited;
			} catch (retryErr) {
				if (
					retryErr instanceof Error &&
					(retryErr.message.includes("Too Many Requests") ||
						(retryErr as { error_code?: number }).error_code === 429)
				) {
					return undefined;
				}
				try {
					const edited = await api.editMessageText(
						chatId,
						messageId,
						safePlainForEdit(),
						editOther,
					);
					return remainingChunks.length > 0 ? await sendRemainingChunks(edited) : edited;
				} catch {
					return undefined;
				}
			}
		}
		if (
			err instanceof Error &&
			(err.message.includes("not modified") ||
				err.message.includes("message to edit not found") ||
				err.message.includes("bot was blocked") ||
				err.message.includes("user is deactivated") ||
				err.message.includes("chat not found"))
		) {
			return undefined;
		}
		if (
			err instanceof Error &&
			(err.message.includes("can't parse") || err.message.includes("parse entities"))
		) {
			try {
				const edited = await api.editMessageText(chatId, messageId, safePlainForEdit(), editOther);
				return remainingChunks.length > 0 ? await sendRemainingChunks(edited) : edited;
			} catch {
				return undefined;
			}
		}
		throw err;
	}
}
