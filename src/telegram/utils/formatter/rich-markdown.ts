import {
	formatAsExpandableQuoteNative,
	formatConditionalExpandableQuoteNative,
	formatSmartTelegramMessageNative,
	formatSmartTelegramRichMarkdownNative,
	isLikelyImageUrlNative,
	isNativeFormatterAvailable,
	isValidPublicHttpHostnameNative,
	mdToTelegramHtmlNative,
	preserveRichMarkdownLineBreaksNative,
	sanitizeButtonUrlNative,
	sanitizeMarkdownLinksNative,
	sanitizeNativeCopyButtonsNative,
	sanitizeUnclosedRichTagsNative,
	sanitizeUrlNative,
	stripMarkdownLinkUrlsNative,
	stripRichButtonsNative,
} from "../../../utils/native-core";
import { transformOutsideCodeBlocks } from "./code-parser";

const PERSIAN_ARABIC_RE = /[\u0600-\u06FF\uFB50-\uFDFF\uFE70-\uFEFF]/;

export function isLikelyImageUrl(url: string): boolean {
	if (!url) return false;
	return isLikelyImageUrlNative(url);
}

export function sanitizeUrl(rawUrl: string): string | null {
	if (!rawUrl) return null;
	return sanitizeUrlNative(rawUrl);
}

export function isValidPublicHttpHostname(hostname: string): boolean {
	if (!hostname) return false;
	return isValidPublicHttpHostnameNative(hostname);
}

export function sanitizeButtonUrl(rawUrl: string): string | null {
	if (!rawUrl) return null;
	return sanitizeButtonUrlNative(rawUrl);
}

export function stripRichButtons(markdown: string): string {
	if (!markdown) return markdown;
	return transformOutsideCodeBlocks(markdown, (input) => stripRichButtonsNative(input));
}

/** Wrap/strip bare or unclosed RichMessage XML tags outside code blocks before retry. */
export function sanitizeUnclosedRichTags(markdown: string): string {
	if (!markdown || !markdown.includes("<")) return markdown;
	return sanitizeUnclosedRichTagsNative(markdown);
}

export function sanitizeMarkdownLinks(markdown: string): string {
	if (!markdown) return markdown;
	return sanitizeMarkdownLinksNative(markdown);
}

export function stripMarkdownLinkUrls(markdown: string): string {
	if (!markdown) return markdown;
	return stripMarkdownLinkUrlsNative(markdown);
}

export function formatAsExpandableQuote(html: string): string {
	if (!html) return html;
	return formatAsExpandableQuoteNative(html);
}

export function formatConditionalExpandableQuote(html: string, minLength: number = 100): string {
	if (!html) return html;
	return formatConditionalExpandableQuoteNative(html, minLength);
}

export function preserveRichMarkdownLineBreaks(markdown: string): string {
	if (!markdown) return markdown;
	return preserveRichMarkdownLineBreaksNative(markdown);
}

const TG_BUTTON_OPEN_RE = /^<tg-button\b/i;
const TG_BUTTON_CLOSE_RE = /<\/tg-button>/i;

function isAsciiIdentCharCode(code: number): boolean {
	return (
		(code >= 48 && code <= 57) || // 0-9
		(code >= 65 && code <= 90) || // A-Z
		(code >= 97 && code <= 122) || // a-z
		code === 95 // _
	);
}

function isWhitespaceCharCode(code: number): boolean {
	return code === 32 || code === 9 || code === 10 || code === 13 || code === 12 || code === 11;
}

/**
 * Converts `++underline++` to `<u>underline</u>` outside code blocks, inline backticks,
 * and HTML tag attributes, ignoring postfix operators like `c++` / `g++` and multiline spans.
 */
export function replaceRichUnderline(input: string): string {
	if (!input?.includes("++")) return input;
	return transformOutsideCodeBlocks(input, (segment) => {
		if (!segment.includes("++")) return segment;
		let out = "";
		let lastEmit = 0;
		let i = 0;
		const len = segment.length;
		while (i < len) {
			const code = segment.charCodeAt(i);
			if (code === 60 /* < */) {
				const tagClose = segment.indexOf(">", i + 1);
				if (tagClose !== -1) {
					const tagText = segment.slice(i, tagClose + 1);
					if (TG_BUTTON_OPEN_RE.test(tagText)) {
						const btnClose = segment.slice(tagClose + 1).search(TG_BUTTON_CLOSE_RE);
						if (btnClose !== -1) {
							i = tagClose + 1 + btnClose + "</tg-button>".length;
							continue;
						}
					}
					i = tagClose + 1;
					continue;
				}
			}

			if (code === 43 /* + */ && i + 1 < len && segment.charCodeAt(i + 1) === 43) {
				const precededByIdent = i > 0 && isAsciiIdentCharCode(segment.charCodeAt(i - 1));
				const contentStart = i + 2;
				if (!precededByIdent && contentStart < len) {
					const firstCode = segment.charCodeAt(contentStart);
					if (!isWhitespaceCharCode(firstCode) && firstCode !== 43) {
						const closeIdx = segment.indexOf("++", contentStart);
						if (closeIdx !== -1 && closeIdx > contentStart) {
							const nlIdx = segment.indexOf("\n", contentStart);
							const crIdx = segment.indexOf("\r", contentStart);
							const lineEnd =
								nlIdx === -1
									? crIdx === -1
										? len
										: crIdx
									: crIdx === -1
										? nlIdx
										: nlIdx < crIdx
											? nlIdx
											: crIdx;
							if (closeIdx < lineEnd) {
								const lastCode = segment.charCodeAt(closeIdx - 1);
								if (!isWhitespaceCharCode(lastCode) && lastCode !== 43) {
									out += segment.slice(lastEmit, i);
									out += `<u>${segment.slice(contentStart, closeIdx)}</u>`;
									i = closeIdx + 2;
									lastEmit = i;
									continue;
								}
							}
						}
					}
				}
			}

			i += 1;
		}
		return lastEmit === 0 ? segment : out + segment.slice(lastEmit);
	});
}

const INLINE_CODE_TG_BTN_RE = /`([^`\n]*<\/?tg-button[^`\n]*)`/gi;
const TG_BTN_TAG_IN_CODE_RE = /<(\/?)(tg-button)/gi;

/** Break Telegram's XML button parser on literal `<tg-button>` mentions inside inline code. */
function neutralizeInlineCodeTgButtons(markdown: string): string {
	if (!markdown.includes("tg-button") || !markdown.includes("`")) return markdown;
	return markdown.replace(INLINE_CODE_TG_BTN_RE, (m) =>
		m.replace(TG_BTN_TAG_IN_CODE_RE, "<\u200b$1$2"),
	);
}

export function formatSmartTelegramRichMarkdown(
	text: string,
	options?: {
		noCollapse?: boolean;
		minCollapseLength?: number;
		isFa?: boolean;
		injectRichCopyButtons?: boolean;
	},
): string {
	if (!text) return "";
	const isFa = options?.isFa ?? PERSIAN_ARABIC_RE.test(text);
	const mergedOptions = {
		...options,
		injectRichCopyButtons: options?.injectRichCopyButtons ?? false,
	};
	let formatted = formatSmartTelegramRichMarkdownNative(
		neutralizeInlineCodeTgButtons(text),
		isFa,
		JSON.stringify(mergedOptions),
	);
	if (!isNativeFormatterAvailable() && formatted.includes("++")) {
		formatted = replaceRichUnderline(formatted);
	}
	return formatted;
}

export function formatSmartTelegramMessage(
	text: string,
	options?: {
		noCollapse?: boolean;
		minCollapseLength?: number;
		isFa?: boolean;
	},
): string {
	if (!text) return "";
	const isFa = options?.isFa ?? PERSIAN_ARABIC_RE.test(text);
	return formatSmartTelegramMessageNative(
		text,
		isFa,
		options ? JSON.stringify(options) : undefined,
	);
}

export function mdToTelegramHtml(md: string, isFa: boolean = false): string {
	if (!md) return "";
	return mdToTelegramHtmlNative(md, isFa);
}

export function sanitizeNativeCopyButtons(text: string): string {
	if (!text) return text;
	return transformOutsideCodeBlocks(text, (input) => sanitizeNativeCopyButtonsNative(input));
}
