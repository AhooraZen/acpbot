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

const EMPTY_P_TAG_RE = /<p\b[^>]*>\s*<\/p>/gi;

export function stripRichButtons(markdown: string): string {
	if (!markdown) return markdown;
	const stripped = transformOutsideCodeBlocks(markdown, (input) =>
		stripRichButtonsNative(input).replace(EMPTY_P_TAG_RE, ""),
	);
	if (!isNativeFormatterAvailable() || stripped.includes("\n\n\n")) {
		return stripped.replace(/\n{3,}/g, "\n\n").trim();
	}
	return stripped.trim();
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

// ---------------------------------------------------------------------------
// Pure-TS fallback helpers (parity with Rust bot_core formatter)
// ---------------------------------------------------------------------------

const UNICODE_WORD_CHAR_RE = /[\p{L}\p{N}_]/u;
const HTML_TAG_STRIP_RE = /<[^>]+>/g;
const HTML_ASIDE_RE = /<aside(?:\s+[^>]*)?>([\s\S]*?)<\/aside>/gi;
const HTML_FOOTER_RE = /<footer(?:\s+[^>]*)?>([\s\S]*?)<\/footer>/gi;
const HTML_CITE_RE = /<cite(?:\s+[^>]*)?>([\s\S]*?)<\/cite>/gi;
const HTML_MARK_RE = /<mark>([\s\S]*?)<\/mark>/gi;
const DETAILS_BLOCK_RE =
	/<details(\s+open)?[^>]*>\s*(?:<summary>([\s\S]*?)<\/summary>)?\s*([\s\S]*?)\s*<\/details>/gi;
const DETAILS_MSG_RE =
	/<details(?:\s+open)?>\s*(?:<summary>([\s\S]*?)<\/summary>)?([\s\S]*?)<\/details>/gi;
const ROBOTIC_SUMMARY_RE =
	/^(?:توضیحات و جزئیات پاسخ|Detailed Response|توضیحات|پاسخ|Response|Summary|Explanation)$/i;
const HIGHLIGHT_MD_RE = /==([^=\r\n]+)==/g;
const BOLD_ITALIC_STAR_RE = /\*\*\*([^*\n]+)\*\*\*/g;
const CELL_BOLD_RE = /\*\*([^*]+)\*\*/g;
const BOLD_STAR_RE = /\*\*([^*\n]+)\*\*/g;
const SPOILER_MD_RE = /\|\|([^|\r\n]+)\|\|/g;
const MD_LINK_HTTP_RE = /\[([^\]]+)\]\((https?:\/\/[^\s()]+(?:\([^\s()]*\)[^\s()]*)*)\)/g;
const MD_LINK_ANY_RE = /\[([^\]]+)\]\([^\s()]+(?:\([^\s()]*\)[^\s()]*)*\)/g;
const H1_3_LINE_RE = /^#{1,3}\s+(.+)$/;
const LEADING_H1_3_STRIP_RE = /^\s*#{1,3}\s+[^\r\n]*(?:\r?\n)?/;
const H1_MD_RE = /^#\s+(.+)$/gm;
const H2_MD_RE = /^##\s+(.+)$/gm;
const H3_6_MD_RE = /^#{3,6}\s+(.+)$/gm;
const HTML_TABLE_BLOCK_RE =
	/(?:^[ \t]*\|.+\|[ \t]*\r?\n)+[ \t]*\|\s*:?-{2,}:?[\s|:-]*\|[ \t]*(?:\r?\n[ \t]*\|.+\|[ \t]*)+/gm;
const TABLE_SEP_RE = /^\|?[\s:|-]+\|?$/;
const CELL_CODE_RE = /`([^`]+)`/g;
const DISPLAY_MATH_RE = /\$\$([\s\S]+?)\$\$|\\\[([\s\S]+?)\\\]/g;
const INLINE_PAREN_MATH_RE = /\\\(([\s\S]+?)\\\)/g;
const FRAC_RE = /\\frac\{([^{}]+)\}\{([^{}]+)\}/g;
const INLINE_HTML_ALLOWED_TAG_RE =
	/<(u|ins|b|strong|i|em|s|strike|del|tg-spoiler)>([\s\S]*?)<\/\1>/gi;
const HEADER_HTML_RE =
	/^([^\n]*?(?:<b>[\s\S]*?<\/b>|<h[1-6]>[\s\S]*?<\/h[1-6]>)[^\n]*)(?:\n\s*\n|\n|$)/i;
const PRE_BLOCK_RE = /<pre(?:\s+[^>]*)?>[\s\S]*?<\/pre>/gi;
const XML_SOURCES_WRAPPER_RE =
	/<(?:sources|search_results|references|citations)>([\s\S]*?)<\/(?:sources|search_results|references|citations)>/gi;
const XML_SOURCE_PLAIN_RE =
	/<(?:source|citation|reference)[^>]*>([\s\S]*?)<\/(?:source|citation|reference)>/gi;
const XML_DANGLING_RE =
	/<\/?(?:sources|search_results|source|citation|reference|citations|context|result|results|antArtifact|response|query|document|documents|snippet|snippets|important|warning|caution|note|tip|alert|danger|info)[^>]*\/?>/gi;
const XML_CALLOUT_KINDS: ReadonlyArray<readonly [string, string, string]> = [
	["<important", "</important>", "IMPORTANT"],
	["<warning", "</warning>", "WARNING"],
	["<caution", "</caution>", "CAUTION"],
	["<note", "</note>", "NOTE"],
	["<tip", "</tip>", "TIP"],
	["<alert", "</alert>", "ALERT"],
	["<danger", "</danger>", "DANGER"],
	["<info", "</info>", "INFO"],
];
const REASONING_TAGS = new Set([
	"think",
	"thought",
	"thinking",
	"reasoning",
	"antthinking",
	"thought_process",
	"richblockthinking",
]);
const HAS_ASIDE_RE = /<aside/i;
const HAS_FOOTER_RE = /<footer/i;
const HAS_CODE_OR_PRE_RE = /<(?:code|pre)/i;
const HAS_DETAILS_RE = /<details/i;
const HAS_DETAILS_CLOSE_RE = /<\/details>/i;
const HAS_SUMMARY_RE = /<summary/i;
const HAS_MARK_RE = /<mark/i;
const HAS_CITE_RE = /<cite/i;
const HAS_PLAIN_MARKUP_TRIGGER_RE = /[<[*_`~|>#+☑☐\n\r]/;
const PH_OPEN = "\uE000";
const PH_CLOSE = "\uE001";

function escapeHtmlFallback(s: string): string {
	if (!s.includes("&") && !s.includes("<") && !s.includes(">")) return s;
	return s.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

function escapeHtmlAttrFallback(s: string): string {
	if (!s.includes("&") && !s.includes("<") && !s.includes(">") && !s.includes('"')) return s;
	return s
		.replaceAll("&", "&amp;")
		.replaceAll("<", "&lt;")
		.replaceAll(">", "&gt;")
		.replaceAll('"', "&quot;");
}

function isWordCharAt(str: string, idx: number): boolean {
	if (idx < 0 || idx >= str.length) return false;
	const code = str.charCodeAt(idx);
	if (code < 128) return isAsciiIdentCharCode(code);
	return UNICODE_WORD_CHAR_RE.test(str[idx] ?? "");
}

function isAsciiAlphaCode(code: number): boolean {
	return (code >= 65 && code <= 90) || (code >= 97 && code <= 122);
}

function isAsciiDigitCode(code: number): boolean {
	return code >= 48 && code <= 57;
}

function sanitizeFallbackUrl(rawUrl: string): string | null {
	const trimmed = rawUrl.trim();
	if (!trimmed || /[\s\u0000-\u001f\u007f]/.test(trimmed)) return null;
	let parsed: URL;
	try {
		parsed = new URL(trimmed);
	} catch {
		return null;
	}
	if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
	if (parsed.username || parsed.password) return null;
	const host = parsed.hostname.toLowerCase();
	if (
		!host ||
		host === "localhost" ||
		host === "0.0.0.0" ||
		host === "::1" ||
		host === "[::1]" ||
		host.endsWith(".local") ||
		host.endsWith(".internal") ||
		/^127\./.test(host) ||
		/^10\./.test(host) ||
		/^192\.168\./.test(host) ||
		/^169\.254\./.test(host) ||
		/^172\.(?:1[6-9]|2\d|3[01])\./.test(host)
	) {
		return null;
	}
	return trimmed;
}

function findAsciiCaseInsensitive(haystack: string, needleLower: string, from: number): number {
	const nLen = needleLower.length;
	if (nLen === 0) return from;
	const max = haystack.length - nLen;
	const firstLower = needleLower.charCodeAt(0);
	const firstUpper = firstLower >= 97 && firstLower <= 122 ? firstLower - 32 : firstLower;
	for (let i = from; i <= max; i += 1) {
		const c = haystack.charCodeAt(i);
		if (c !== firstLower && c !== firstUpper) continue;
		let match = true;
		for (let j = 1; j < nLen; j += 1) {
			const hc = haystack.charCodeAt(i + j);
			const lowered = hc >= 65 && hc <= 90 ? hc + 32 : hc;
			if (lowered !== needleLower.charCodeAt(j)) {
				match = false;
				break;
			}
		}
		if (match) return i;
	}
	return -1;
}

function scanInlineCodeClose(
	input: string,
	afterOpen: number,
	tickCount: number,
	lineEnd: number,
): number {
	let pos = afterOpen;
	while (pos < lineEnd) {
		if (input.charCodeAt(pos) === 96 /* ` */) {
			let m = 0;
			while (pos + m < lineEnd && input.charCodeAt(pos + m) === 96) {
				m += 1;
			}
			if (m === tickCount) {
				return pos + m;
			}
			pos += m;
		} else {
			pos += 1;
		}
	}
	return -1;
}

function stripCommonmarkCodePadding(raw: string, tickCount: number): string {
	if (
		tickCount >= 2 &&
		raw.length >= 2 &&
		raw.charCodeAt(0) === 32 &&
		raw.charCodeAt(raw.length - 1) === 32
	) {
		for (let i = 1; i < raw.length - 1; i += 1) {
			if (raw.charCodeAt(i) !== 32) {
				return raw.slice(1, raw.length - 1);
			}
		}
	}
	return raw;
}

interface HtmlProtectedSpan {
	readonly innerStart: number;
	readonly innerEnd: number;
	readonly fullEnd: number;
}

/** Matches a balanced HTML tag starting at `start` (e.g. `<code ...>...</code>`) in O(n). */
function scanHtmlProtectedTag(
	input: string,
	start: number,
	openPrefixLower: string,
	closeTagLower: string,
): HtmlProtectedSpan | null {
	const pLen = openPrefixLower.length;
	if (start + pLen >= input.length) return null;
	for (let j = 0; j < pLen; j += 1) {
		const hc = input.charCodeAt(start + j);
		const lowered = hc >= 65 && hc <= 90 ? hc + 32 : hc;
		if (lowered !== openPrefixLower.charCodeAt(j)) return null;
	}
	const after = input.charCodeAt(start + pLen);
	if (after !== 62 && after !== 32 && after !== 9 && after !== 13 && after !== 10) {
		return null;
	}
	const gtIdx = input.indexOf(">", start + pLen);
	if (gtIdx === -1) return null;
	const innerStart = gtIdx + 1;
	const closeIdx = findAsciiCaseInsensitive(input, closeTagLower, innerStart);
	if (closeIdx === -1) return null;
	return { innerStart, innerEnd: closeIdx, fullEnd: closeIdx + closeTagLower.length };
}

function findLineEndCrLf(input: string, from: number): number {
	const nl = input.indexOf("\n", from);
	const cr = input.indexOf("\r", from);
	if (nl === -1) return cr === -1 ? input.length : cr;
	if (cr === -1) return nl;
	return nl < cr ? nl : cr;
}

function matchFenceAt(
	input: string,
	lineStart: number,
	lineEnd: number,
): { ch: number; len: number; afterFence: number } | null {
	let ws = lineStart;
	while (ws < lineEnd && ws - lineStart < 3 && input.charCodeAt(ws) === 32) {
		ws += 1;
	}
	if (ws + 2 >= lineEnd) return null;
	const ch = input.charCodeAt(ws);
	if (ch !== 96 /* ` */ && ch !== 126 /* ~ */) return null;
	let count = 0;
	while (ws + count < lineEnd && input.charCodeAt(ws + count) === ch) {
		count += 1;
	}
	return count >= 3 ? { ch, len: count, afterFence: ws + count } : null;
}

function findFenceBlockEnd(input: string, start: number): number {
	const len = input.length;
	const infoNl = input.indexOf("\n", start);
	const infoEnd = infoNl === -1 ? len : infoNl;
	const open = matchFenceAt(input, start, infoEnd);
	if (!open) return -1;
	if (open.ch === 96 && input.slice(open.afterFence, infoEnd).includes("`")) {
		return -1;
	}
	let scan = infoEnd < len ? infoEnd + 1 : len;
	while (scan < len) {
		const lineNl = input.indexOf("\n", scan);
		const lineEnd = lineNl === -1 ? len : lineNl;
		const close = matchFenceAt(input, scan, lineEnd);
		if (close && close.ch === open.ch && close.len >= open.len) {
			let onlyWs = true;
			for (let k = close.afterFence; k < lineEnd; k += 1) {
				const c = input.charCodeAt(k);
				if (c !== 32 && c !== 9 && c !== 13) {
					onlyWs = false;
					break;
				}
			}
			if (onlyWs) {
				return lineNl === -1 ? len : lineNl + 1;
			}
		}
		scan = lineNl === -1 ? len : lineNl + 1;
	}
	return len;
}

function restorePlaceholders(text: string, prefix: string, items: readonly string[]): string {
	if (items.length === 0 || !text.includes(PH_OPEN)) return text;
	const len = text.length;
	const pLen = prefix.length;
	let out = "";
	let cursor = 0;
	let pos = 0;
	let replacedAny = false;

	while (pos < len) {
		const start = text.indexOf(PH_OPEN, pos);
		if (start === -1) break;
		const afterOpen = start + 1;
		if (!text.startsWith(prefix, afterOpen)) {
			pos = afterOpen;
			continue;
		}
		const numStart = afterOpen + pLen;
		let numEnd = numStart;
		while (numEnd < len && isAsciiDigitCode(text.charCodeAt(numEnd))) {
			numEnd += 1;
		}
		if (numEnd > numStart && numEnd < len && text.charCodeAt(numEnd) === 0xe001) {
			const idx = Number(text.slice(numStart, numEnd));
			const val = items[idx];
			if (val !== undefined) {
				out += text.slice(cursor, start) + val;
				cursor = numEnd + 1;
				pos = cursor;
				replacedAny = true;
				continue;
			}
		}
		pos = numStart;
	}

	if (!replacedAny) return text;
	return out + text.slice(cursor);
}

/**
 * Masks fenced code blocks (```` ``` ```` / `~~~`), CommonMark multi-backtick inline code spans,
 * and balanced HTML `<code>`/`<pre>` tags with `\uE000RCODE{idx}\uE001` placeholders so
 * block-level regexes neither get swallowed by inline code examples nor split across code spans.
 */
function maskCodeSpansAndFences(input: string): { masked: string; spans: string[] } {
	const hasTick = input.includes("`");
	const hasTilde = input.includes("~~~");
	const hasHtmlCode = HAS_CODE_OR_PRE_RE.test(input);
	if (!hasTick && !hasTilde && !hasHtmlCode) {
		return { masked: input, spans: [] };
	}

	const len = input.length;
	const spans: string[] = [];
	let out = "";
	let lastCopy = 0;
	let i = 0;

	while (i < len) {
		const atLineStart = i === 0 || input.charCodeAt(i - 1) === 10;
		if (atLineStart && (hasTick || hasTilde)) {
			const fenceEnd = findFenceBlockEnd(input, i);
			if (fenceEnd !== -1) {
				out += input.slice(lastCopy, i);
				out += `${PH_OPEN}RCODE${spans.length}${PH_CLOSE}`;
				spans.push(input.slice(i, fenceEnd));
				i = fenceEnd;
				lastCopy = fenceEnd;
				continue;
			}
		}

		if (hasTick && input.charCodeAt(i) === 96 /* ` */) {
			let k = 0;
			while (i + k < len && input.charCodeAt(i + k) === 96) {
				k += 1;
			}
			const lineEnd = findLineEndCrLf(input, i + k);
			const closeEnd = scanInlineCodeClose(input, i + k, k, lineEnd);
			if (closeEnd > i + 2 * k) {
				out += input.slice(lastCopy, i);
				out += `${PH_OPEN}RCODE${spans.length}${PH_CLOSE}`;
				spans.push(input.slice(i, closeEnd));
				i = closeEnd;
				lastCopy = closeEnd;
				continue;
			}
			i += k;
			continue;
		}

		if (hasHtmlCode && input.charCodeAt(i) === 60 /* < */) {
			const matched =
				scanHtmlProtectedTag(input, i, "<code", "</code>") ??
				scanHtmlProtectedTag(input, i, "<pre", "</pre>");
			if (matched) {
				out += input.slice(lastCopy, i);
				out += `${PH_OPEN}RCODE${spans.length}${PH_CLOSE}`;
				spans.push(input.slice(i, matched.fullEnd));
				i = matched.fullEnd;
				lastCopy = matched.fullEnd;
				continue;
			}
		}

		i += 1;
	}

	if (spans.length === 0) return { masked: input, spans };
	return { masked: out + input.slice(lastCopy), spans };
}

function replaceStarItalicWith(input: string, openTag: string, closeTag: string): string {
	const len = input.length;
	let out = "";
	let lastCopy = 0;
	let i = 0;
	while (i < len) {
		if (input.charCodeAt(i) === 42 /* * */) {
			const prevOk = i === 0 || (!isWordCharAt(input, i - 1) && input.charCodeAt(i - 1) !== 42);
			if (prevOk) {
				const contentStart = i + 1;
				let j = contentStart;
				let found = -1;
				while (j < len) {
					const ch = input.charCodeAt(j);
					if (ch === 10 || ch === 13) break;
					if (ch === 42) {
						const nextIsStar = j + 1 < len && input.charCodeAt(j + 1) === 42;
						if (j > contentStart && !nextIsStar) {
							found = j;
						}
						break;
					}
					j += 1;
				}
				if (found !== -1) {
					out += input.slice(lastCopy, i);
					out += `${openTag}${input.slice(contentStart, found)}${closeTag}`;
					i = found + 1;
					lastCopy = i;
					continue;
				}
			}
		}
		i += 1;
	}
	return lastCopy === 0 ? input : out + input.slice(lastCopy);
}

function replaceUnderscoreItalicWith(input: string, openTag: string, closeTag: string): string {
	const len = input.length;
	let out = "";
	let lastCopy = 0;
	let i = 0;
	while (i < len) {
		if (input.charCodeAt(i) === 95 /* _ */) {
			const prevOk = i === 0 || !isWordCharAt(input, i - 1);
			if (prevOk && i + 1 < len) {
				const next = input.charCodeAt(i + 1);
				if (next !== 95 && next !== 32 && next !== 13 && next !== 10) {
					const contentStart = i + 1;
					let j = contentStart;
					let found = -1;
					while (j < len) {
						if (input.charCodeAt(j) === 95) {
							const nextIsUs = j + 1 < len && input.charCodeAt(j + 1) === 95;
							const prevEnd = input.charCodeAt(j - 1);
							const prevOkEnd =
								prevEnd !== 95 && prevEnd !== 32 && prevEnd !== 13 && prevEnd !== 10;
							if (j > contentStart && prevOkEnd && !nextIsUs) {
								found = j;
							}
							break;
						}
						j += 1;
					}
					if (found !== -1) {
						out += input.slice(lastCopy, i);
						out += `${openTag}${input.slice(contentStart, found)}${closeTag}`;
						i = found + 1;
						lastCopy = i;
						continue;
					}
				}
			}
		}
		i += 1;
	}
	return lastCopy === 0 ? input : out + input.slice(lastCopy);
}

function replaceStrikethroughWith(input: string, openTag: string, closeTag: string): string {
	const len = input.length;
	let out = "";
	let lastCopy = 0;
	let i = 0;
	while (i < len) {
		if (i + 1 < len && input.charCodeAt(i) === 126 && input.charCodeAt(i + 1) === 126) {
			const contentStart = i + 2;
			if (contentStart < len && !isWhitespaceCharCode(input.charCodeAt(contentStart))) {
				const end = input.indexOf("~~", contentStart);
				if (end !== -1 && end > contentStart && !isWhitespaceCharCode(input.charCodeAt(end - 1))) {
					out += input.slice(lastCopy, i);
					out += `${openTag}${input.slice(contentStart, end)}${closeTag}`;
					i = end + 2;
					lastCopy = i;
					continue;
				}
			}
		}
		i += 1;
	}
	return lastCopy === 0 ? input : out + input.slice(lastCopy);
}

/** Strips all HTML tags except exact `<mark>` and `</mark>` (case-insensitive, no attrs). */
function stripHtmlExceptMark(input: string): string {
	const len = input.length;
	let out = "";
	let last = 0;
	let i = 0;
	while (i < len) {
		const start = input.indexOf("<", i);
		if (start === -1) break;
		const next = start + 1 < len ? input.charCodeAt(start + 1) : 0;
		const looksLikeTag = isAsciiAlphaCode(next) || next === 47;
		if (looksLikeTag) {
			const gt = input.indexOf(">", start + 1);
			if (gt !== -1) {
				const end = gt + 1;
				const tagLower = input.slice(start, end).toLowerCase();
				if (tagLower === "<mark>" || tagLower === "</mark>") {
					i = end;
					continue;
				}
				out += input.slice(last, start);
				i = end;
				last = end;
				continue;
			}
		}
		i = start + 1;
	}
	return last === 0 ? input : out + input.slice(last);
}

function hasInlineBlockTrigger(raw: string): boolean {
	return (
		raw.includes("`") ||
		raw.includes("<") ||
		raw.includes("=") ||
		raw.includes("*") ||
		raw.includes("_") ||
		raw.includes("~") ||
		raw.includes("](")
	);
}

function normalizeInlineBlockMarkdown(raw: string): string {
	if (!hasInlineBlockTrigger(raw)) return raw;
	const stashed: string[] = [];
	const stash = (val: string): string => {
		const ph = `${PH_OPEN}RBLK${stashed.length}${PH_CLOSE}`;
		stashed.push(val);
		return ph;
	};

	let inner = raw;
	if (raw.includes("`") || HAS_CODE_OR_PRE_RE.test(raw)) {
		const len = raw.length;
		let buf = "";
		let last = 0;
		let i = 0;
		while (i < len) {
			if (raw.charCodeAt(i) === 96) {
				let k = 0;
				while (i + k < len && raw.charCodeAt(i + k) === 96) k += 1;
				const lineEnd = findLineEndCrLf(raw, i + k);
				const closeEnd = scanInlineCodeClose(raw, i + k, k, lineEnd);
				if (closeEnd > i + 2 * k) {
					const codeInner = stripCommonmarkCodePadding(raw.slice(i + k, closeEnd - k), k);
					buf += raw.slice(last, i) + stash(`<code>${escapeHtmlFallback(codeInner)}</code>`);
					i = closeEnd;
					last = closeEnd;
					continue;
				}
				i += k;
				continue;
			}
			if (raw.charCodeAt(i) === 60) {
				const matched =
					scanHtmlProtectedTag(raw, i, "<code", "</code>") ??
					scanHtmlProtectedTag(raw, i, "<pre", "</pre>");
				if (matched) {
					buf += raw.slice(last, i) + stash(raw.slice(i, matched.fullEnd));
					i = matched.fullEnd;
					last = matched.fullEnd;
					continue;
				}
			}
			i += 1;
		}
		inner = last === 0 ? raw : buf + raw.slice(last);
	}

	if (inner.includes("](")) {
		inner = inner.replace(MD_LINK_HTTP_RE, (full, label: string, rawUrl: string) => {
			const safeUrl = sanitizeFallbackUrl(rawUrl);
			if (!safeUrl) return full;
			return `${stash(`<a href="${escapeHtmlAttrFallback(safeUrl)}">`)}${label}</a>`;
		});
	}
	if (inner.includes("==")) {
		inner = inner.replace(HIGHLIGHT_MD_RE, "<mark>$1</mark>");
	}
	if (inner.includes("***")) {
		inner = inner.replace(BOLD_ITALIC_STAR_RE, "<b><i>$1</i></b>");
	}
	if (inner.includes("**")) {
		inner = inner.replace(CELL_BOLD_RE, "<b>$1</b>");
	}
	if (inner.includes("*")) {
		inner = replaceStarItalicWith(inner, "<i>", "</i>");
	}
	if (inner.includes("_")) {
		inner = replaceUnderscoreItalicWith(inner, "<i>", "</i>");
	}
	if (inner.includes("~~")) {
		inner = replaceStrikethroughWith(inner, "<s>", "</s>");
	}

	return restorePlaceholders(inner, "RBLK", stashed);
}

/**
 * Normalizes `<footer>...</footer>` content for Telegram Bot API 10.4:
 * plain text and `<mark>` (`==highlight==`) only; unsupported HTML tags and
 * raw markdown delimiters are stripped while preserving `snake_case`, HTML entities,
 * and literal code content (`==raw==`).
 */
function normalizeFooterMarkdown(raw: string): string {
	if (!hasInlineBlockTrigger(raw)) return raw;
	const stashed: string[] = [];
	const stash = (val: string): string => {
		const ph = `${PH_OPEN}RFTR${stashed.length}${PH_CLOSE}`;
		stashed.push(val);
		return ph;
	};

	let inner = raw;
	if (raw.includes("`") || HAS_CODE_OR_PRE_RE.test(raw)) {
		const len = raw.length;
		let buf = "";
		let last = 0;
		let i = 0;
		while (i < len) {
			if (raw.charCodeAt(i) === 96) {
				let k = 0;
				while (i + k < len && raw.charCodeAt(i + k) === 96) k += 1;
				const lineEnd = findLineEndCrLf(raw, i + k);
				const closeEnd = scanInlineCodeClose(raw, i + k, k, lineEnd);
				if (closeEnd > i + 2 * k) {
					const codeInner = stripCommonmarkCodePadding(raw.slice(i + k, closeEnd - k), k);
					buf += raw.slice(last, i) + stash(escapeHtmlFallback(codeInner));
					i = closeEnd;
					last = closeEnd;
					continue;
				}
				i += k;
				continue;
			}
			if (raw.charCodeAt(i) === 60) {
				const matched =
					scanHtmlProtectedTag(raw, i, "<code", "</code>") ??
					scanHtmlProtectedTag(raw, i, "<pre", "</pre>");
				if (matched) {
					const stripped = raw.slice(matched.innerStart, matched.innerEnd).replace(HTML_TAG_STRIP_RE, "");
					buf += raw.slice(last, i) + stash(stripped);
					i = matched.fullEnd;
					last = matched.fullEnd;
					continue;
				}
			}
			i += 1;
		}
		inner = last === 0 ? raw : buf + raw.slice(last);
	}

	if (inner.includes("<")) {
		inner = stripHtmlExceptMark(inner);
	}
	if (inner.includes("](")) {
		inner = inner.replace(MD_LINK_ANY_RE, "$1");
	}
	if (inner.includes("==")) {
		inner = inner.replace(HIGHLIGHT_MD_RE, "<mark>$1</mark>");
	}
	if (inner.includes("***")) {
		inner = inner.replace(BOLD_ITALIC_STAR_RE, "$1");
	}
	if (inner.includes("**")) {
		inner = inner.replace(CELL_BOLD_RE, "$1");
	}
	if (inner.includes("*")) {
		inner = replaceStarItalicWith(inner, "", "");
	}
	if (inner.includes("_")) {
		inner = replaceUnderscoreItalicWith(inner, "", "");
	}
	if (inner.includes("~~")) {
		inner = replaceStrikethroughWith(inner, "", "");
	}

	return restorePlaceholders(inner, "RFTR", stashed);
}

function normalizeAsideInlineMarkdown(md: string): string {
	const hasAside = HAS_ASIDE_RE.test(md);
	const hasFooter = HAS_FOOTER_RE.test(md);
	if (!hasAside && !hasFooter) return md;
	const { masked, spans } = maskCodeSpansAndFences(md);
	let out = masked;
	if (HAS_ASIDE_RE.test(out)) {
		out = out.replace(HTML_ASIDE_RE, (full, rawInner: string) => {
			const openEnd = full.indexOf(">");
			const openTag = openEnd === -1 ? "<aside>" : full.slice(0, openEnd + 1);
			const restoredInner = restorePlaceholders(rawInner, "RCODE", spans);
			return `${openTag}${normalizeInlineBlockMarkdown(restoredInner)}</aside>`;
		});
	}
	if (HAS_FOOTER_RE.test(out)) {
		out = out.replace(HTML_FOOTER_RE, (full, rawInner: string) => {
			const openEnd = full.indexOf(">");
			const openTag = openEnd === -1 ? "<footer>" : full.slice(0, openEnd + 1);
			const restoredInner = restorePlaceholders(rawInner, "RCODE", spans);
			return `${openTag}${normalizeFooterMarkdown(restoredInner)}</footer>`;
		});
	}
	return restorePlaceholders(out, "RCODE", spans);
}

function repairUnclosedMarkdownCore(text: string): string {
	if (!text || (!text.includes("`") && !text.includes("~"))) return text;
	const len = text.length;
	let out = "";
	let lastCopy = 0;
	let inFence: { ch: number; len: number } | null = null;
	let lineStart = 0;

	while (lineStart <= len) {
		const nl = text.indexOf("\n", lineStart);
		const lineEnd = nl === -1 ? len : nl;
		const lineNoCr = lineEnd > lineStart && text.charCodeAt(lineEnd - 1) === 13 ? lineEnd - 1 : lineEnd;
		const fence = matchFenceAt(text, lineStart, lineNoCr);

		if (inFence) {
			if (fence && fence.ch === inFence.ch && fence.len >= inFence.len) {
				let onlyWs = true;
				for (let k = fence.afterFence; k < lineNoCr; k += 1) {
					const c = text.charCodeAt(k);
					if (c !== 32 && c !== 9) {
						onlyWs = false;
						break;
					}
				}
				if (onlyWs) inFence = null;
			}
		} else if (fence) {
			if (fence.ch === 126 || !text.slice(fence.afterFence, lineNoCr).includes("`")) {
				inFence = { ch: fence.ch, len: fence.len };
			}
		} else {
			let j = lineStart;
			let hasUnclosedSingle = false;
			while (j < lineNoCr) {
				if (text.charCodeAt(j) === 96) {
					let k = 0;
					while (j + k < lineNoCr && text.charCodeAt(j + k) === 96) k += 1;
					const closeEnd = scanInlineCodeClose(text, j + k, k, lineNoCr);
					if (closeEnd !== -1) {
						j = closeEnd;
						continue;
					}
					if (k === 1) hasUnclosedSingle = true;
					j += k;
					continue;
				}
				j += 1;
			}
			if (hasUnclosedSingle) {
				out += `${text.slice(lastCopy, lineNoCr)}\``;
				lastCopy = lineNoCr;
			}
		}

		if (nl === -1) break;
		lineStart = nl + 1;
	}

	if (inFence) {
		out += text.slice(lastCopy);
		if (!text.endsWith("\n")) out += "\n";
		out += `${String.fromCharCode(inFence.ch).repeat(inFence.len)}\n`;
		return out;
	}
	return lastCopy === 0 ? text : out + text.slice(lastCopy);
}

/**
 * Masks balanced HTML `<code>`/`<pre>` tags (outside valid inline backtick spans)
 * before line-level backtick repair so literal backticks inside HTML code never
 * desync spans or append bogus trailing backticks.
 */
function repairUnclosedMarkdownSafe(input: string): string {
	if (!input.includes("`") || !HAS_CODE_OR_PRE_RE.test(input)) {
		return repairUnclosedMarkdownCore(input);
	}
	const len = input.length;
	const htmlCode: string[] = [];
	let out = "";
	let lastCopy = 0;
	let i = 0;
	while (i < len) {
		if (input.charCodeAt(i) === 96) {
			let k = 0;
			while (i + k < len && input.charCodeAt(i + k) === 96) k += 1;
			const lineEnd = findLineEndCrLf(input, i + k);
			const closeEnd = scanInlineCodeClose(input, i + k, k, lineEnd);
			if (closeEnd > i + 2 * k) {
				i = closeEnd;
				continue;
			}
			i += k;
			continue;
		}
		if (input.charCodeAt(i) === 60) {
			const matched =
				scanHtmlProtectedTag(input, i, "<code", "</code>") ??
				scanHtmlProtectedTag(input, i, "<pre", "</pre>");
			if (matched) {
				out += input.slice(lastCopy, i);
				out += `${PH_OPEN}RHCODE${htmlCode.length}${PH_CLOSE}`;
				htmlCode.push(input.slice(i, matched.fullEnd));
				i = matched.fullEnd;
				lastCopy = matched.fullEnd;
				continue;
			}
		}
		i += 1;
	}
	if (htmlCode.length === 0) return repairUnclosedMarkdownCore(input);
	const masked = out + input.slice(lastCopy);
	return restorePlaceholders(repairUnclosedMarkdownCore(masked), "RHCODE", htmlCode);
}

function parseXmlTag(
	text: string,
	pos: number,
): { isClosing: boolean; name: string; end: number; isSelfClosing: boolean } | null {
	const len = text.length;
	if (pos >= len || text.charCodeAt(pos) !== 60) return null;
	let i = pos + 1;
	const isClosing = i < len && text.charCodeAt(i) === 47;
	if (isClosing) i += 1;
	const nameStart = i;
	while (i < len) {
		const c = text.charCodeAt(i);
		if (isAsciiAlphaCode(c) || isAsciiDigitCode(c) || c === 95 || c === 45) {
			i += 1;
		} else {
			break;
		}
	}
	if (i === nameStart) return null;
	const nameEnd = i;
	let isSelfClosing = false;
	let tagEnd = -1;
	while (i < len) {
		const c = text.charCodeAt(i);
		if (c === 62) {
			let prev = i - 1;
			while (prev >= nameEnd && isWhitespaceCharCode(text.charCodeAt(prev))) prev -= 1;
			if (text.charCodeAt(prev) === 47) isSelfClosing = true;
			tagEnd = i + 1;
			break;
		}
		i += 1;
	}
	if (tagEnd === -1) return null;
	return { isClosing, name: text.slice(nameStart, nameEnd), end: tagEnd, isSelfClosing };
}

function stripReasoningXmlTags(input: string): string {
	if (!input.includes("<")) return input;
	const len = input.length;
	let out = "";
	let lastCopy = 0;
	let cursor = 0;
	while (cursor < len) {
		if (input.charCodeAt(cursor) === 60) {
			const tag = parseXmlTag(input, cursor);
			if (tag && REASONING_TAGS.has(tag.name.toLowerCase())) {
				out += input.slice(lastCopy, cursor);
				if (tag.isClosing || tag.isSelfClosing) {
					cursor = tag.end;
					lastCopy = cursor;
					continue;
				}
				let depth = 1;
				let scan = tag.end;
				let closeEnd = -1;
				while (scan < len) {
					if (input.charCodeAt(scan) === 60) {
						const sub = parseXmlTag(input, scan);
						if (sub) {
							if (REASONING_TAGS.has(sub.name.toLowerCase())) {
								if (sub.isClosing) {
									depth -= 1;
									if (depth === 0) {
										closeEnd = sub.end;
										break;
									}
								} else if (!sub.isSelfClosing) {
									depth += 1;
								}
							}
							scan = sub.end;
							continue;
						}
					}
					scan += 1;
				}
				cursor = closeEnd === -1 ? tag.end : closeEnd;
				lastCopy = cursor;
				continue;
			}
		}
		cursor += 1;
	}
	return lastCopy === 0 ? input : out + input.slice(lastCopy);
}

function convertXmlCalloutTags(input: string): string {
	let out = input;
	for (const [openPrefix, closeTag, upperKind] of XML_CALLOUT_KINDS) {
		let searchFrom = 0;
		while (searchFrom < out.length) {
			const start = findAsciiCaseInsensitive(out, openPrefix, searchFrom);
			if (start === -1) break;
			const afterName = start + openPrefix.length;
			const next = afterName < out.length ? out.charCodeAt(afterName) : 0;
			if (next !== 62 && next !== 32 && next !== 9 && next !== 10) {
				searchFrom = afterName;
				continue;
			}
			const gt = out.indexOf(">", afterName);
			if (gt === -1) {
				searchFrom = afterName;
				continue;
			}
			const contentStart = gt + 1;
			const closeIdx = findAsciiCaseInsensitive(out, closeTag, contentStart);
			if (closeIdx === -1) {
				searchFrom = contentStart;
				continue;
			}
			const tagEnd = closeIdx + closeTag.length;
			const inner = out.slice(contentStart, closeIdx).trim();
			const replacement = inner
				? `\n\n> [!${upperKind}]\n${inner
						.split("\n")
						.map((l) => `> ${l}`)
						.join("\n")}\n\n`
				: "";
			out = out.slice(0, start) + replacement + out.slice(tagEnd);
			searchFrom = start + replacement.length;
		}
	}
	return out;
}

function cleanRawXmlTags(text: string): string {
	if (!text) return "";
	if (!text.includes("<")) return text.trim();
	const { masked, spans } = maskCodeSpansAndFences(text);
	if (!masked.includes("<")) return text.trim();
	let cleaned = stripReasoningXmlTags(masked);
	if (cleaned.includes("<")) {
		cleaned = cleaned.replace(XML_SOURCES_WRAPPER_RE, (_m, rawInner: string) => {
			const inner = rawInner.trim();
			if (!inner) return "";
			return `\n\n> ◈ **منابع و نتایج جستجو:**\n> ${inner.replaceAll("\n", "\n> ")}\n\n`;
		});
		cleaned = convertXmlCalloutTags(cleaned);
		cleaned = cleaned.replace(XML_SOURCE_PLAIN_RE, "$1").replace(XML_DANGLING_RE, "");
	}
	return restorePlaceholders(cleaned, "RCODE", spans).trim();
}

function isInlineParenWrapped(text: string, start: number, end: number): boolean {
	if (text.slice(start, end).includes("\n")) return false;
	const before = text.slice(0, start).replace(/[ \t]+$/, "");
	const after = text.slice(end).replace(/^[ \t]+/, "");
	return before.endsWith("(") && after.startsWith(")");
}

function hasRealDetailsBlock(input: string): boolean {
	if (!HAS_DETAILS_RE.test(input) || !HAS_DETAILS_CLOSE_RE.test(input)) return false;
	const { masked } = maskCodeSpansAndFences(input);
	if (!HAS_DETAILS_RE.test(masked)) return false;
	DETAILS_BLOCK_RE.lastIndex = 0;
	let m: RegExpExecArray | null;
	while ((m = DETAILS_BLOCK_RE.exec(masked)) !== null) {
		if (!isInlineParenWrapped(masked, m.index, m.index + m[0].length)) {
			DETAILS_BLOCK_RE.lastIndex = 0;
			return true;
		}
	}
	DETAILS_BLOCK_RE.lastIndex = 0;
	return false;
}

function expandDetailsForHtmlMessage(raw: string): string {
	if (!HAS_DETAILS_RE.test(raw) && !HAS_SUMMARY_RE.test(raw)) return raw;
	const { masked, spans } = maskCodeSpansAndFences(raw);
	if (!HAS_DETAILS_RE.test(masked)) return raw;
	let changed = false;
	const replaced = masked.replace(
		DETAILS_MSG_RE,
		(full, rawSum: string | undefined, rawBody: string | undefined, offset: number) => {
			changed = true;
			if (isInlineParenWrapped(masked, offset, offset + full.length)) {
				return `\`${full}\``;
			}
			const cleanSum = (rawSum ?? "").trim();
			const content = (rawBody ?? "").trim();
			if (!cleanSum || ROBOTIC_SUMMARY_RE.test(cleanSum)) return content;
			return `<b>${cleanSum}</b>\n\n${content}`;
		},
	);
	return changed ? restorePlaceholders(replaced, "RCODE", spans) : raw;
}

function detailsFallbackHeader(isFa: boolean): string {
	return isFa ? "جزئیات" : "Details";
}

function formatSmartTelegramRichMarkdownFallback(
	text: string,
	isFa: boolean,
	noCollapse: boolean,
	minCollapse: number,
): string {
	const rawTrimmed = text.trim();
	if (!rawTrimmed) return "";
	if (rawTrimmed.length <= minCollapse && !HAS_PLAIN_MARKUP_TRIGGER_RE.test(rawTrimmed)) {
		return rawTrimmed;
	}
	const neutralized = neutralizeInlineCodeTgButtons(text);
	const cleanedXml = cleanRawXmlTags(neutralized);
	const repaired = repairUnclosedMarkdownSafe(cleanedXml).trim();
	if (!repaired) return "";

	if (hasRealDetailsBlock(repaired)) {
		const { masked, spans } = maskCodeSpansAndFences(repaired);
		const replaced = masked.replace(
			DETAILS_BLOCK_RE,
			(
				full,
				openAttr: string | undefined,
				rawSum: string | undefined,
				rawBody: string | undefined,
				offset: number,
			) => {
				if (isInlineParenWrapped(masked, offset, offset + full.length)) {
					return `\`${full}\``;
				}
				const open = openAttr ? " open" : "";
				const sum = (rawSum ?? "").trim() || detailsFallbackHeader(isFa);
				const body = (rawBody ?? "").trim();
				return `<details${open}>\n<summary>${sum}</summary>\n\n${body}\n</details>`;
			},
		);
		let normalized = restorePlaceholders(replaced, "RCODE", spans);
		if (normalized.includes("++")) normalized = replaceRichUnderline(normalized);
		return normalizeAsideInlineMarkdown(normalized);
	}

	let processed = repaired;
	if (processed.includes("++")) processed = replaceRichUnderline(processed);
	if (noCollapse || processed.length <= minCollapse) {
		return normalizeAsideInlineMarkdown(processed);
	}
	const firstLine = processed.split("\n", 1)[0]?.trim() ?? "";
	const headingMatch = H1_3_LINE_RE.exec(firstLine);
	const header = headingMatch?.[1]?.trim() || detailsFallbackHeader(isFa);
	const rawBody = headingMatch ? processed.replace(LEADING_H1_3_STRIP_RE, "").trim() : processed;
	const wrapped = rawBody
		? `<details>\n<summary>${escapeHtmlFallback(header)}</summary>\n\n${rawBody}\n</details>`
		: minCollapse === 0
			? `<details>\n<summary>${escapeHtmlFallback(detailsFallbackHeader(isFa))}</summary>\n\n### ${header}\n</details>`
			: `### ${header}`;
	return normalizeAsideInlineMarkdown(wrapped);
}

function prettifyLatexFallback(tex: string): string {
	return tex.includes("\\frac{") ? tex.replace(FRAC_RE, "($1)/($2)").trim() : tex.trim();
}

function replaceInlineDollarMath(input: string, render: (tex: string) => string): string {
	const len = input.length;
	let out = "";
	let last = 0;
	let i = 0;
	while (i < len) {
		if (input.charCodeAt(i) === 36 /* $ */) {
			const prev = i > 0 ? input.charCodeAt(i - 1) : 0;
			const next = i + 1 < len ? input.charCodeAt(i + 1) : 0;
			if (prev !== 92 && next !== 36 && next !== 0 && !isWhitespaceCharCode(next)) {
				let j = i + 1;
				let close = -1;
				while (j < len) {
					const ch = input.charCodeAt(j);
					if (ch === 10 || ch === 13) break;
					if (ch === 36 && input.charCodeAt(j - 1) !== 92) {
						if (j > i + 1 && !isWhitespaceCharCode(input.charCodeAt(j - 1))) {
							close = j;
						}
						break;
					}
					j += 1;
				}
				if (close !== -1) {
					out += input.slice(last, i) + render(input.slice(i + 1, close));
					i = close + 1;
					last = i;
					continue;
				}
			}
		}
		i += 1;
	}
	return last === 0 ? input : out + input.slice(last);
}

function formatMarkdownTableToMonospaceHtmlFallback(tableText: string): string {
	const rawLines = tableText
		.trim()
		.split(/\r?\n/)
		.map((l) => l.trim())
		.filter(Boolean);
	if (rawLines.length < 2) {
		return `<pre><code>${escapeHtmlFallback(tableText.trim())}</code></pre>`;
	}
	const rows: string[][] = [];
	for (const line of rawLines) {
		if (TABLE_SEP_RE.test(line) && line.includes("-")) continue;
		const stripped = line.replace(/^\|/, "").replace(/\|$/, "");
		rows.push(
			stripped
				.split("|")
				.map((cell) => cell.trim().replace(CELL_BOLD_RE, "$1").replace(CELL_CODE_RE, "$1")),
		);
	}
	if (rows.length === 0) {
		return `<pre><code>${escapeHtmlFallback(tableText.trim())}</code></pre>`;
	}
	const colCount = rows.reduce((m, r) => Math.max(m, r.length), 0);
	const colWidths = new Array<number>(colCount).fill(0);
	for (const r of rows) {
		for (let c = 0; c < colCount; c += 1) {
			const len = [...(r[c] ?? "")].length;
			colWidths[c] = Math.max(colWidths[c] ?? 0, Math.min(len, 32));
		}
	}
	const lines: string[] = [];
	for (let rowIdx = 0; rowIdx < rows.length; rowIdx += 1) {
		const r = rows[rowIdx] ?? [];
		const padded: string[] = [];
		for (let c = 0; c < colCount; c += 1) {
			const cell = r[c] ?? "";
			const w = colWidths[c] ?? 0;
			const clen = [...cell].length;
			padded.push(clen < w ? `${cell}${" ".repeat(w - clen)}` : cell);
		}
		lines.push(padded.join(" │ ").trimEnd());
		if (rowIdx === 0 && rows.length > 1) {
			lines.push(colWidths.map((w) => "─".repeat(Math.max(w, 1))).join("─┼─"));
		}
	}
	return `<pre><code>${escapeHtmlFallback(lines.join("\n"))}</code></pre>`;
}

function mdToTelegramHtmlFallback(md: string): string {
	if (!md) return "";
	const repaired = repairUnclosedMarkdownSafe(md);
	const tokens: string[] = [];
	const stash = (val: string): string => {
		const ph = `${PH_OPEN}TGH${tokens.length}${PH_CLOSE}`;
		tokens.push(val);
		return ph;
	};

	// Mask fenced code blocks (``` / ~~~) without swallowing trailing newline after close fence
	let out = repaired;
	if (out.includes("```") || out.includes("~~~")) {
		const len = out.length;
		let buf = "";
		let last = 0;
		let i = 0;
		while (i < len) {
			const atLineStart = i === 0 || out.charCodeAt(i - 1) === 10;
			if (atLineStart) {
				const rawFenceEnd = findFenceBlockEnd(out, i);
				if (rawFenceEnd !== -1) {
					const hasTrailNl = rawFenceEnd > i && out.charCodeAt(rawFenceEnd - 1) === 10;
					const fenceEnd = hasTrailNl ? rawFenceEnd - 1 : rawFenceEnd;
					const infoNl = out.indexOf("\n", i);
					const infoEnd = infoNl === -1 ? fenceEnd : infoNl;
					const open = matchFenceAt(out, i, infoEnd);
					const lang = open ? (out.slice(open.afterFence, infoEnd).trim().split(/\s+/)[0] ?? "") : "";
					let body = infoNl === -1 ? "" : out.slice(infoNl + 1, fenceEnd);
					const lastNl = body.lastIndexOf("\n");
					if (lastNl !== -1) {
						const tailLine = body.slice(lastNl + 1);
						if (open && matchFenceAt(tailLine, 0, tailLine.length)?.ch === open.ch) {
							body = body.slice(0, lastNl);
						}
					} else if (open && matchFenceAt(body, 0, body.length)?.ch === open.ch) {
						body = "";
					}
					const escaped = escapeHtmlFallback(body.replace(/\n$/, ""));
					const rendered = lang
						? `<pre><code class="language-${escapeHtmlAttrFallback(lang)}">${escaped}</code></pre>`
						: `<pre>${escaped}</pre>`;
					buf += out.slice(last, i) + stash(rendered);
					i = fenceEnd;
					last = fenceEnd;
					continue;
				}
			}
			i += 1;
		}
		if (last > 0) out = buf + out.slice(last);
	}

	// Markdown pipe tables -> monospace <pre><code>
	if (out.includes("|")) {
		out = out.replace(HTML_TABLE_BLOCK_RE, (m) =>
			stash(formatMarkdownTableToMonospaceHtmlFallback(m)),
		);
	}

	// Single left-to-right pass over CommonMark multi-backtick spans and balanced HTML <code>/<pre>
	if (out.includes("`") || HAS_CODE_OR_PRE_RE.test(out)) {
		const len = out.length;
		let buf = "";
		let last = 0;
		let i = 0;
		while (i < len) {
			if (out.charCodeAt(i) === 96) {
				let k = 0;
				while (i + k < len && out.charCodeAt(i + k) === 96) k += 1;
				const lineEnd = findLineEndCrLf(out, i + k);
				const closeEnd = scanInlineCodeClose(out, i + k, k, lineEnd);
				if (closeEnd > i + 2 * k) {
					const codeInner = stripCommonmarkCodePadding(out.slice(i + k, closeEnd - k), k);
					buf += out.slice(last, i) + stash(`<code>${escapeHtmlFallback(codeInner)}</code>`);
					i = closeEnd;
					last = closeEnd;
					continue;
				}
				i += k;
				continue;
			}
			if (out.charCodeAt(i) === 60) {
				const matched =
					scanHtmlProtectedTag(out, i, "<code", "</code>") ??
					scanHtmlProtectedTag(out, i, "<pre", "</pre>");
				if (matched) {
					buf += out.slice(last, i) + stash(out.slice(i, matched.fullEnd));
					i = matched.fullEnd;
					last = matched.fullEnd;
					continue;
				}
			}
			i += 1;
		}
		if (last > 0) out = buf + out.slice(last);
	}

	// LaTeX display & inline math
	if (out.includes("$") || out.includes("\\[") || out.includes("\\(")) {
		if (out.includes("$$") || out.includes("\\[")) {
			out = out.replace(DISPLAY_MATH_RE, (_m, g1: string | undefined, g2: string | undefined) =>
				stash(`<pre><code>${escapeHtmlFallback(prettifyLatexFallback(g1 ?? g2 ?? ""))}</code></pre>`),
			);
		}
		if (out.includes("\\(")) {
			out = out.replace(INLINE_PAREN_MATH_RE, (_m, tex: string) =>
				stash(`<code>${escapeHtmlFallback(prettifyLatexFallback(tex))}</code>`),
			);
		}
		if (out.includes("$")) {
			out = replaceInlineDollarMath(out, (tex) =>
				stash(`<code>${escapeHtmlFallback(prettifyLatexFallback(tex))}</code>`),
			);
		}
	}

	// Stash <aside> and allowed inline HTML tags, then escape all remaining raw <, >, &
	if (out.includes("<") || out.includes("&")) {
		if (HAS_ASIDE_RE.test(out)) {
			out = out.replace(HTML_ASIDE_RE, (_full, rawInner: string) => {
				let normalized = normalizeInlineBlockMarkdown(restorePlaceholders(rawInner, "TGH", tokens));
				if (HAS_MARK_RE.test(normalized)) {
					normalized = normalized.replace(HTML_MARK_RE, "<b><u>$1</u></b>");
				}
				if (HAS_CITE_RE.test(normalized)) {
					normalized = normalized.replace(HTML_CITE_RE, (_c, citeRaw: string) => {
						const citeText = citeRaw.trim();
						return citeText ? `\n— <i>${citeText}</i>` : "";
					});
				}
				return stash(`<blockquote>${normalized.trim()}</blockquote>`);
			});
		}
		for (let pass = 0; pass < 3 && out.includes("<"); pass += 1) {
			const next = out.replace(INLINE_HTML_ALLOWED_TAG_RE, (_m, tag: string, inner: string) => {
				const t = tag.toLowerCase();
				return `${stash(`<${t}>`)}${inner}${stash(`</${t}>`)}`;
			});
			if (next === out) break;
			out = next;
		}
		out = escapeHtmlFallback(out);
	}

	if (out.includes("](")) {
		out = out.replace(MD_LINK_HTTP_RE, (full, label: string, rawUrl: string) => {
			const safeUrl = sanitizeFallbackUrl(rawUrl);
			return safeUrl
				? `${stash(`<a href="${escapeHtmlAttrFallback(safeUrl)}">`)}${label}${stash("</a>")}`
				: full;
		});
	}
	if (out.includes("***")) out = out.replace(BOLD_ITALIC_STAR_RE, "<b><i>$1</i></b>");
	if (out.includes("**")) out = out.replace(BOLD_STAR_RE, "<b>$1</b>");
	if (out.includes("*")) out = replaceStarItalicWith(out, "<i>", "</i>");
	if (out.includes("_")) out = replaceUnderscoreItalicWith(out, "<i>", "</i>");
	if (out.includes("~~")) out = replaceStrikethroughWith(out, "<s>", "</s>");
	if (out.includes("||")) out = out.replace(SPOILER_MD_RE, "<tg-spoiler>$1</tg-spoiler>");
	if (out.includes("++")) out = replaceRichUnderline(out);
	if (out.includes("==")) out = out.replace(HIGHLIGHT_MD_RE, "<b><u>$1</u></b>");
	if (out.includes("#")) {
		out = out
			.replace(H1_MD_RE, "<b>◆ $1</b>")
			.replace(H2_MD_RE, "<b>▫️ $1</b>")
			.replace(H3_6_MD_RE, "<b>• $1</b>");
	}

	for (let pass = 0; pass < 5 && out.includes(PH_OPEN); pass += 1) {
		const next = restorePlaceholders(out, "TGH", tokens);
		if (next === out) break;
		out = next;
	}
	return out;
}

function formatSmartTelegramMessageFallback(
	text: string,
	noCollapse: boolean,
	minCollapse: number,
): string {
	const trimmed = text.trim();
	if (!trimmed) return "";
	const expanded = expandDetailsForHtmlMessage(cleanRawXmlTags(trimmed));
	const raw = mdToTelegramHtmlFallback(expanded);
	if (noCollapse || raw.startsWith("<blockquote")) return raw;

	let header = "";
	let rest = raw;
	const hMatch = HEADER_HTML_RE.exec(raw);
	if (hMatch) {
		const candidateRest = raw.slice(hMatch[0].length).trim();
		if (candidateRest) {
			header = hMatch[1]?.trim() ?? "";
			rest = candidateRest;
		}
	}
	const bodyChars = rest.replace(PRE_BLOCK_RE, "").replace(HTML_TAG_STRIP_RE, "").length;
	if (bodyChars <= minCollapse) return raw;
	return header
		? `${header}\n\n<blockquote expandable>${rest}</blockquote>`
		: `<blockquote expandable>${rest}</blockquote>`;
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
	if (!isNativeFormatterAvailable()) {
		return formatSmartTelegramRichMarkdownFallback(
			text,
			isFa,
			options?.noCollapse ?? false,
			options?.minCollapseLength ?? 200,
		);
	}
	const mergedOptions = {
		...options,
		injectRichCopyButtons: options?.injectRichCopyButtons ?? false,
	};
	return formatSmartTelegramRichMarkdownNative(
		neutralizeInlineCodeTgButtons(text),
		isFa,
		JSON.stringify(mergedOptions),
	);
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
	if (!isNativeFormatterAvailable()) {
		return formatSmartTelegramMessageFallback(
			text,
			options?.noCollapse ?? false,
			options?.minCollapseLength ?? 150,
		);
	}
	return formatSmartTelegramMessageNative(
		text,
		isFa,
		options ? JSON.stringify(options) : undefined,
	);
}

export function mdToTelegramHtml(md: string, isFa: boolean = false): string {
	if (!md) return "";
	if (!isNativeFormatterAvailable()) {
		return mdToTelegramHtmlFallback(md);
	}
	return mdToTelegramHtmlNative(md, isFa);
}

export function sanitizeNativeCopyButtons(text: string): string {
	if (!text) return text;
	return transformOutsideCodeBlocks(text, (input) => sanitizeNativeCopyButtonsNative(input));
}
