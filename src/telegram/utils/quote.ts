import type { Message } from "grammy/types";
import { extractQuoteFromMessageNative, type ParsedTelegramQuote } from "../../utils/native-core";

export interface ExtractedQuote {
	readonly markdown: string;
	readonly isExternal: boolean;
	readonly origin?: string;
	readonly isRichMessage?: boolean;
}

const MAX_QUOTE_DEPTH = 32;
const MAX_REPLY_SNIPPET_CHARS = 32_768;

interface NativeQuoteWire extends Partial<ParsedTelegramQuote> {
	readonly formattedText?: string;
	readonly isExternal?: boolean;
	readonly externalOrigin?: string | null;
	readonly isRichMessage?: boolean;
}

function isRecord(v: unknown): v is Record<string, unknown> {
	return typeof v === "object" && v !== null && !Array.isArray(v);
}

function renderRichTextToMarkdown(node: unknown, depth = 0): string {
	if (depth >= MAX_QUOTE_DEPTH || node === null || node === undefined) return "";
	if (typeof node === "string") return node;
	if (Array.isArray(node)) {
		let out = "";
		for (let i = 0; i < node.length; i++) {
			out += renderRichTextToMarkdown(node[i], depth + 1);
		}
		return out;
	}
	if (!isRecord(node)) return "";

	const inner = renderRichTextToMarkdown(node.text, depth + 1);
	const type = typeof node.type === "string" ? node.type.toLowerCase() : "";
	switch (type) {
		case "bold":
			return `**${inner}**`;
		case "italic":
			return `*${inner}*`;
		case "underline":
			return `__${inner}__`;
		case "strikethrough":
			return `~~${inner}~~`;
		case "spoiler":
			return `||${inner}||`;
		case "marked":
			return `==${inner}==`;
		case "code":
			return `\`${inner}\``;
		case "pre": {
			const lang = typeof node.language === "string" ? node.language : "";
			return `\`\`\`${lang}\n${inner}\n\`\`\``;
		}
		case "url":
		case "text_link": {
			const url = typeof node.url === "string" ? node.url : "";
			return url ? `[${inner}](${url})` : inner;
		}
		case "mathematical_expression":
		case "math": {
			const expr =
				typeof node.expression === "string" && node.expression.length > 0
					? node.expression
					: inner;
			return expr ? `$${expr}$` : "";
		}
		case "superscript":
			return `^(${inner})`;
		case "subscript":
			return `~(${inner})`;
		case "custom_emoji":
			return inner || (typeof node.alternative_text === "string" ? node.alternative_text : "");
		default:
			if (inner) return inner;
			if (typeof node.value === "string") return node.value;
			if (typeof node.body === "string") return node.body;
			return "";
	}
}

function extractRichMessageBlocksText(richMessage: unknown, depth = 0): string {
	if (depth >= 12 || !isRecord(richMessage)) return "";
	const blocks = Array.isArray(richMessage.blocks) ? richMessage.blocks : null;
	if (!blocks || blocks.length === 0) return "";
	const parts: string[] = [];
	for (let i = 0; i < blocks.length; i++) {
		const block = blocks[i];
		if (!isRecord(block)) continue;
		if (block.text !== undefined) {
			const t = renderRichTextToMarkdown(block.text).trim();
			if (t) parts.push(t);
		} else if (block.summary !== undefined) {
			const s = renderRichTextToMarkdown(block.summary).trim();
			if (s) parts.push(s);
		}
		if (typeof block.expression === "string" && block.expression.trim()) {
			parts.push(`$$${block.expression.trim()}$$`);
		}
		if (Array.isArray(block.blocks)) {
			const nested = extractRichMessageBlocksText({ blocks: block.blocks }, depth + 1);
			if (nested) parts.push(nested);
		}
		if (Array.isArray(block.items)) {
			const nested = extractRichMessageBlocksText({ blocks: block.items }, depth + 1);
			if (nested) parts.push(nested);
		}
	}
	return parts.join("\n").trim();
}

function extractFallbackOrigin(externalReply: unknown): string | undefined {
	if (!isRecord(externalReply)) return undefined;
	const origin = isRecord(externalReply.origin) ? externalReply.origin : undefined;
	const sender = origin && isRecord(origin.sender_user) ? origin.sender_user : undefined;
	if (sender) {
		const name = [sender.first_name, sender.last_name]
			.filter((x): x is string => typeof x === "string" && x.length > 0)
			.join(" ");
		const uname = typeof sender.username === "string" && sender.username ? sender.username : "";
		const label = name || uname || "User";
		return uname && name ? `User ${label} (@${uname})` : `User ${label}`;
	}
	if (origin && typeof origin.sender_user_name === "string" && origin.sender_user_name) {
		return `User ${origin.sender_user_name}`;
	}
	const chat =
		(origin && isRecord(origin.chat) ? origin.chat : undefined) ??
		(isRecord(externalReply.chat) ? externalReply.chat : undefined);
	if (chat && typeof chat.title === "string" && chat.title) {
		const chatType = typeof chat.type === "string" && chat.type ? chat.type : "Chat";
		const uname = typeof chat.username === "string" && chat.username ? ` (@${chat.username})` : "";
		return `${chatType}: "${chat.title}"${uname}`;
	}
	return "External Source";
}

function extractQuoteFallback(rawQuote: unknown, externalReply: unknown): ExtractedQuote | null {
	if (!isRecord(rawQuote)) return null;
	const richTexts = Array.isArray(rawQuote.rich_texts) ? rawQuote.rich_texts : null;
	const isRich = Boolean(richTexts && richTexts.length > 0);
	const richMd = isRich ? renderRichTextToMarkdown(richTexts).trim() : "";
	const plain = typeof rawQuote.text === "string" ? rawQuote.text.trim() : "";
	const markdown = richMd || plain;
	if (!markdown) return null;
	const isExternal = Boolean(externalReply);
	return {
		markdown,
		isExternal,
		origin: isExternal ? extractFallbackOrigin(externalReply) : undefined,
		isRichMessage: isRich,
	};
}

function clipSurrogateSafe(text: string, maxChars: number): string {
	if (text.length <= maxChars) return text;
	const lastCode = text.charCodeAt(maxChars - 1);
	const cut = lastCode >= 0xd800 && lastCode <= 0xdbff ? maxChars - 1 : maxChars;
	return `${text.slice(0, cut)}…`;
}

/** Extract reply/external quote (including Bot API 10.4 TextQuote.rich_texts) from a Telegram message. */
export function extractTelegramQuote(msg: Message | undefined): ExtractedQuote | null {
	if (!msg) return null;
	const rawMsg = msg as unknown as Record<string, unknown>;
	const rawQuote = rawMsg.quote;
	const externalReply = rawMsg.external_reply;
	if (!rawQuote && !externalReply) return null;

	// Pass only quote/external_reply to avoid serializing the entire Telegram Message object across FFI.
	const minimalPayload: Record<string, unknown> = {};
	if (rawQuote !== undefined) minimalPayload.quote = rawQuote;
	if (externalReply !== undefined) minimalPayload.external_reply = externalReply;

	const parsed = extractQuoteFromMessageNative(minimalPayload) as NativeQuoteWire | null;
	if (parsed) {
		// Native quote_parser serializes camelCase (formattedText, isExternal, externalOrigin, isRichMessage).
		const raw = (parsed.formattedText || parsed.formatted_text || parsed.text || "").trim();
		if (raw) {
			const origin = parsed.externalOrigin ?? parsed.external_origin ?? undefined;
			const isExternal = Boolean(parsed.isExternal ?? parsed.is_external ?? false);
			const isRichMessage = Boolean(parsed.isRichMessage ?? parsed.is_rich_message ?? false);
			return {
				markdown: raw,
				isExternal,
				origin: origin ?? undefined,
				isRichMessage,
			};
		}
	}

	const effectiveQuote =
		rawQuote ?? (isRecord(externalReply) ? externalReply.quote : undefined);
	return extractQuoteFallback(effectiveQuote, externalReply);
}

/** Build a clean Markdown prefix block for a replied-to or quoted message. */
export function formatReplyContextPrefix(
	msg: Message | undefined,
	opts?: { selfBotId?: number },
): string {
	if (!msg) return "";
	const quote = extractTelegramQuote(msg);
	if (quote) {
		const header = quote.origin ? `> [Quoted from ${quote.origin}]` : "> [Quoted message]";
		const clipped = clipSurrogateSafe(quote.markdown, MAX_REPLY_SNIPPET_CHARS);
		const lines = clipped.split("\n").map((line) => `> ${line}`);
		return `${header}\n${lines.join("\n")}\n\n`;
	}
	const replied = msg.reply_to_message;
	if (!replied) return "";
	// Replies to THIS bot are already in the session transcript/history; skip dumping them back.
	if (
		opts?.selfBotId !== undefined &&
		replied.from?.is_bot &&
		replied.from.id === opts.selfBotId
	) {
		return "";
	}
	let repliedText = (replied.text ?? replied.caption ?? "").trim();
	if (!repliedText) {
		const richMsg = (replied as unknown as Record<string, unknown>).rich_message;
		if (richMsg) {
			repliedText = extractRichMessageBlocksText(richMsg);
		}
	}
	if (!repliedText) return "";
	const clipped = clipSurrogateSafe(repliedText, MAX_REPLY_SNIPPET_CHARS);
	const lines = clipped.split("\n").map((line) => `> ${line}`);
	return `> [Replying to message]\n${lines.join("\n")}\n\n`;
}
