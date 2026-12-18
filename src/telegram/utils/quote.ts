import type { Message } from "grammy/types";
import { extractQuoteFromMessageNative } from "../../utils/native-core";

export interface ExtractedQuote {
	readonly markdown: string;
	readonly isExternal: boolean;
	readonly origin?: string;
}

/** Extract reply/external quote from an incoming Telegram message via native quote_parser. */
export function extractTelegramQuote(msg: Message | undefined): ExtractedQuote | null {
	if (!msg) return null;
	const parsed = extractQuoteFromMessageNative(msg);
	if (!parsed) return null;
	const raw = (parsed.formatted_text || parsed.text || "").trim();
	if (!raw) return null;
	return {
		markdown: raw,
		isExternal: parsed.is_external,
		origin: parsed.external_origin ?? undefined,
	};
}

/** Build a clean Markdown prefix block for a replied-to or quoted message. */
export function formatReplyContextPrefix(msg: Message | undefined): string {
	if (!msg) return "";
	const quote = extractTelegramQuote(msg);
	if (quote) {
		const header = quote.origin ? `> [Quoted from ${quote.origin}]` : "> [Quoted message]";
		const lines = quote.markdown.split("\n").map((line) => `> ${line}`);
		return `${header}\n${lines.join("\n")}\n\n`;
	}
	const replied = msg.reply_to_message;
	if (!replied) return "";
	const repliedText = (replied.text ?? replied.caption ?? "").trim();
	if (!repliedText) return "";
	const clipped = repliedText.length > 1500 ? `${repliedText.slice(0, 1500)}…` : repliedText;
	const lines = clipped.split("\n").map((line) => `> ${line}`);
	return `> [Replying to message]\n${lines.join("\n")}\n\n`;
}
