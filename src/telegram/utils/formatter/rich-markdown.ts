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
import { enforceRtlPersianLines } from "./persian";
import { formatDomainName, scrubLeakedInternals } from "./sanitizer";

const PERSIAN_ARABIC_RE = /[\u0600-\u06FF\uFB50-\uFDFF\uFE70-\uFEFF]/;
const MAX_TELEGRAM_COPY_TEXT_LENGTH = 256;
const BUTTON_URL_MAX_LEN = 2048;
const EMPTY_P_TAG_RE = /<p\b[^>]*>\s*<\/p>/gi;
const UTF8_ENCODER = new TextEncoder();

function utf8ByteLength(s: string): number {
	return UTF8_ENCODER.encode(s).byteLength;
}

function charCount(s: string): number {
	return [...s].length;
}

export function isLikelyImageUrl(url: string): boolean {
	if (!url) return false;
	if (!isNativeFormatterAvailable()) return isLikelyImageUrlFallback(url);
	return isLikelyImageUrlNative(url);
}

export function sanitizeUrl(rawUrl: string): string | null {
	if (!rawUrl) return null;
	if (!isNativeFormatterAvailable()) return sanitizeUrlFallback(rawUrl);
	return sanitizeUrlNative(rawUrl);
}

export function isValidPublicHttpHostname(hostname: string): boolean {
	if (!hostname) return false;
	if (!isNativeFormatterAvailable()) return isValidPublicHttpHostnameFallback(hostname);
	return isValidPublicHttpHostnameNative(hostname);
}

export function sanitizeButtonUrl(rawUrl: string): string | null {
	if (!rawUrl) return null;
	if (!isNativeFormatterAvailable()) return sanitizeButtonUrlFallback(rawUrl);
	return sanitizeButtonUrlNative(rawUrl);
}

export function stripRichButtons(markdown: string): string {
	if (!markdown) return markdown;
	if (!isNativeFormatterAvailable()) {
		return transformOutsideCodeBlocks(markdown, (input) =>
			stripRichButtonsFallback(input).replace(EMPTY_P_TAG_RE, ""),
		)
			.replace(/\n{3,}/g, "\n\n")
			.trim();
	}
	const stripped = transformOutsideCodeBlocks(markdown, (input) =>
		stripRichButtonsNative(input).replace(EMPTY_P_TAG_RE, ""),
	);
	return stripped.includes("\n\n\n")
		? stripped.replace(/\n{3,}/g, "\n\n").trim()
		: stripped.trim();
}

/** Wrap/strip bare or unclosed RichMessage XML tags outside code blocks before retry. */
export function sanitizeUnclosedRichTags(markdown: string): string {
	if (!markdown || !markdown.includes("<")) return markdown;
	if (!isNativeFormatterAvailable()) return sanitizeMalformedRichTagsOutsideCode(markdown);
	return sanitizeUnclosedRichTagsNative(markdown);
}

export function sanitizeMarkdownLinks(markdown: string): string {
	if (!markdown) return markdown;
	if (!isNativeFormatterAvailable()) return sanitizeMarkdownLinksFallback(markdown);
	return sanitizeMarkdownLinksNative(markdown);
}

export function stripMarkdownLinkUrls(markdown: string): string {
	if (!markdown) return markdown;
	if (!isNativeFormatterAvailable()) return stripMarkdownLinkUrlsFallback(markdown);
	return stripMarkdownLinkUrlsNative(markdown);
}

export function formatAsExpandableQuote(html: string): string {
	if (!html) return html;
	if (!isNativeFormatterAvailable()) return formatAsExpandableQuoteFallback(html);
	return formatAsExpandableQuoteNative(html);
}

export function formatConditionalExpandableQuote(html: string, minLength: number = 100): string {
	if (!html) return html;
	if (!isNativeFormatterAvailable()) return formatConditionalExpandableQuoteFallback(html, minLength);
	return formatConditionalExpandableQuoteNative(html, minLength);
}

export function preserveRichMarkdownLineBreaks(markdown: string): string {
	if (!markdown) return markdown;
	if (!isNativeFormatterAvailable()) return preserveRichMarkdownLineBreaksFallback(markdown);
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

function isAsciiAlphaCode(code: number): boolean {
	return (code >= 65 && code <= 90) || (code >= 97 && code <= 122);
}

function isAsciiDigitCode(code: number): boolean {
	return code >= 48 && code <= 57;
}

function isAsciiAlnumCode(code: number): boolean {
	return isAsciiAlphaCode(code) || isAsciiDigitCode(code);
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
							const lineEnd = findLineEndCrLf(segment, contentStart);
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
// Pure-TS fallback helpers (1:1 parity with Rust bot_core url.rs / rich_markdown.rs)
// ---------------------------------------------------------------------------

const UNICODE_WORD_CHAR_RE = /[\p{L}\p{N}_]/u;
const HTML_TAG_STRIP_RE = /<[^>]+>/g;
const FENCE_LINE_RE = /^(?:`{3,}|~{3,})/;
const PLACEHOLDER_LINE_RE = /^___(?:CODE|TABLE)_BLOCK_\d+___$/;
const PIPE_LINE_RE = /^\|.+\|$/;
const HEADING_LINE_RE = /^#{1,6}\s+/;
const HR_LINE_RE = /^(?:-{3,}|\*{3,}|_{3,})$/;
const STRUCTURAL_TAG_LINE_RE =
	/^<\/?(?:details|summary|tg-button-row|tg-button|tg-thinking)\b/i;

const CALLOUT_MD_LINE_RE =
	/^[ \t]*(\*\*>\s*|(?:>\s*)+)?(?:[-*+]\s+)?(?:[*_]{1,3})?\[!(NOTE|INFO|TIP|IMPORTANT|WARNING|ALERT|CAUTION|DANGER)\](?:[*_]{1,3})?:?[ \t]*(.*)$/i;
const INDENTED_QUOTE_MD_RE = /^[ \t]+(\*\*>\s*|>\s*)(.*)$/;
const INLINE_CALLOUT_MD_RE =
	/(?:[*_]{1,3})?\[!(NOTE|INFO|TIP|IMPORTANT|WARNING|ALERT|CAUTION|DANGER)\](?:[*_]{1,3})?:?[ \t]*/gi;
const LEADING_EMPH_RE = /^(?:[*_]{1,3})\s*/;
const QUOTE_START_RE = /^(?:\*\*)?>/;
const BULLET_LIST_START_RE = /^[*\-+]\s+/;
const ORDERED_LIST_START_RE = /^(?:\d+|[۰-۹]+)[.)]\s+/;

const HTML_ASIDE_RE = /<aside(?:\s+[^>]*)?>([\s\S]*?)<\/aside>/gi;
const HTML_FOOTER_RE = /<footer(?:\s+[^>]*)?>([\s\S]*?)<\/footer>/gi;
const HTML_CITE_RE = /<cite(?:\s+[^>]*)?>([\s\S]*?)<\/cite>/gi;
const HTML_MARK_RE = /<mark>([\s\S]*?)<\/mark>/gi;
const HTML_BLOCKQUOTE_RE = /<blockquote(?:\s+(expandable))?>([\s\S]*?)<\/blockquote>/gi;
const BLOCKQUOTE_TAG_STRIP_RE = /<blockquote(?:\s+expandable)?>|<\/blockquote>/gi;
const HTML_PRE_RE = /<pre(?:\s+class="([^"]*)")?>([\s\S]*?)<\/pre>/gi;
const HTML_CODE_TAG_STRIP_RE = /<\/?code[^>]*>/gi;
const HTML_CODE_RE = /<code>([\s\S]*?)<\/code>/gi;
const HTML_TG_BUTTON_RE = /<tg-button((?:\s[^>]*)?)>([\s\S]*?)<\/tg-button>/gi;
const HTML_TG_BUTTON_ROW_TAG_RE = /<\/?tg-button-row[^>]*>/gi;
const TG_BUTTON_ROW_RE = /<tg-button-row\b[^>]*>[\s\S]*?<\/tg-button-row>/gi;
const TG_BUTTON_ROW_FULL_RE = /<tg-button-row(\b[^>]*)>([\s\S]*?)<\/tg-button-row>/gi;
const EMPTY_TG_BUTTON_ROW_RE = /<tg-button-row\b[^>]*>\s*<\/tg-button-row>/gi;
const TG_BUTTON_PAIR_RE = /<tg-button(?:\s[^>]*)?>[\s\S]*?<\/tg-button>/gi;
const TG_BUTTON_DANGLING_RE = /<\/?tg-button(?:-row)?\b[^>]*>/gi;
const TG_BUTTON_SELF_CLOSING_RE = /<tg-button(?:\s[^>]*)?\/\s*>/gi;
const TG_BUTTON_EMPTY_RE = /<tg-button(?:\s[^>]*)?>\s*<\/tg-button>/gi;
const TG_BUTTON_OPEN_ATTRS_RE = /<tg-button((?:\s[^>]*)?)>/gi;
const DISABLED_WORD_RE = /\bdisabled\b/i;
const EMOJI_ID_RE = /^\d{5,25}$/;

const TG_THINKING_CLOSED_RE = /<tg-thinking>([\s\S]*?)<\/tg-thinking>/gi;
const TG_THINKING_OPEN_RE = /<tg-thinking>([\s\S]*)$/gi;
const TG_EMOJI_OPEN_RE = /<tg-emoji\b([^>]*)>/gi;
const TG_EMOJI_ID_ATTR_RE = /(^|[^a-zA-Z0-9_-])id=(["'][^"']+["'])/gi;
const INLINE_PAREN_RICH_TAG_RE =
	/\(([ \t]*(?:<\/?(?:tg-button-row|tg-button|tg-collage|tg-slideshow|tg-thinking|details|summary|aside|cite|footer)\b[^>]*>[^()\r\n]*)+)\)/gi;
const RICH_PAIR_TAG_RE =
	/<(\/?)(tg-button-row|tg-button|tg-collage|tg-slideshow|tg-thinking|details|aside|footer)(?:\s+[^>]*)?>/gi;
const FAKE_CHECKBOX_LINE_RE = /^([ \t]*)(?:(☑\uFE0F?)|(☐))[ \t]+/gm;

const DETAILS_BLOCK_RE =
	/<details(\s+open)?[^>]*>\s*(?:<summary>([\s\S]*?)<\/summary>)?\s*([\s\S]*?)\s*<\/details>/gi;
const DETAILS_MSG_RE =
	/<details(?:\s+open)?>\s*(?:<summary>([\s\S]*?)<\/summary>)?([\s\S]*?)<\/details>/gi;
const ROBOTIC_SUMMARY_RE =
	/^(?:توضیحات و جزئیات پاسخ|Detailed Response|توضیحات|پاسخ|Response|Summary|Explanation)$/i;
const RICH_TABLE_BLOCK_RE =
	/(?:^[ \t]*[\u200E\u200F]*\|.*\|[\u200E\u200F]*[ \t]*\r?\n)+[ \t]*[\u200E\u200F]*\|.*\|[\u200E\u200F]*[ \t]*/gm;
const HTML_TABLE_BLOCK_RE =
	/(?:^[ \t]*\|.+\|[ \t]*\r?\n)+[ \t]*\|\s*:?-{2,}:?[\s|:-]*\|[ \t]*(?:\r?\n[ \t]*\|.+\|[ \t]*)+/gm;
const TABLE_SEP_RE = /^\|?[\s:|-]+\|?$/;

const HIGHLIGHT_MD_RE = /==([^=\r\n](?:[^=\r\n]|=[^=\r\n])*?)==/g;
const BOLD_ITALIC_STAR_RE = /\*\*\*([^*\n]+)\*\*\*/g;
const CELL_BOLD_RE = /\*\*([^*]+)\*\*/g;
const CELL_CODE_RE = /`([^`]+)`/g;
const BOLD_STAR_RE = /\*\*([^*\n]+)\*\*/g;
const SPOILER_MD_RE = /\|\|([^|\r\n]+)\|\|/g;
const TASK_LIST_RE = /^[ \t]*[*\-+]\s+\[([ xX])\]\s+(.+)$/gm;
const BULLET_LIST_RE = /^[ \t]*[*\-+]\s+(.+)$/gm;
const HR_MULTILINE_RE = /^[ \t]*(?:-{3,}|\*{3,}|_{3,})[ \t]*$/gm;

const MD_IMG_HTTP_RE = /!\[([^\]]*)\]\((https?:\/\/[^\s()]+(?:\([^\s()]*\)[^\s()]*)*)\)/g;
const MD_IMG_TG_PHOTO_RE = /!\[([^\]]*)\]\(tg:\/\/photo\?id=[^\s)]+\)/g;
const MD_TG_MEDIA_LINK_RE = /\[([^\]]+)\]\(tg:\/\/(?:audio|video|document)\?id=[^\s)]+\)/g;
const MD_REF_DEF_RE = /^\[([^\]^]+)\]:\s*(https?:\/\/\S+)[ \t]*$/gm;
const MD_REF_USE_RE = /\[([^\]]+)\]\[([^\]]*)\]/g;
const MD_LINK_HTTP_RE = /\[([^\]]+)\]\((https?:\/\/[^\s()]+(?:\([^\s()]*\)[^\s()]*)*)\)/g;
const MD_LINK_ANY_RE = /\[([^\]]+)\]\([^\s()]+(?:\([^\s()]*\)[^\s()]*)*\)/g;

const H1_3_LINE_RE = /^#{1,3}\s+(.+)$/;
const LEADING_H1_3_STRIP_RE = /^\s*#{1,3}\s+[^\r\n]*(?:\r?\n)?/;
const H1_MD_RE = /^#\s+(.+)$/gm;
const H2_MD_RE = /^##\s+(.+)$/gm;
const H3_6_MD_RE = /^#{3,6}\s+(.+)$/gm;

const DISPLAY_MATH_RE = /\$\$([\s\S]+?)\$\$|\\\[([\s\S]+?)\\\]/g;
const INLINE_PAREN_MATH_RE = /\\\(([\s\S]+?)\\\)/g;
const SQRT_RE = /\\sqrt\{([^{}]+)\}/g;
const FRAC_RE = /\\frac\{([^{}]+)\}\{([^{}]+)\}/g;

const HEADER_HTML_RE =
	/^([^\n]*?(?:<b>[\s\S]*?<\/b>|<h[1-6]>[\s\S]*?<\/h[1-6]>)[^\n]*)(?:\n\s*\n|\n|$)/i;
const PRE_BLOCK_RE = /<pre(?:\s+[^>]*)?>[\s\S]*?<\/pre>/gi;

const HTML_ANCHOR_RE = /<a\s+href="([^"]+)">([\s\S]*?)<\/a>/gi;
const HTML_TG_EMOJI_RE = /<tg-emoji\s+(?:emoji-id|id)="([^"]+)">([\s\S]*?)<\/tg-emoji>/gi;
const HTML_SPOILER_RE = /<tg-spoiler>([\s\S]*?)<\/tg-spoiler>/gi;
const HTML_B_RE = /<b>([\s\S]*?)<\/b>/gi;
const HTML_STRONG_RE = /<strong>([\s\S]*?)<\/strong>/gi;
const HTML_I_RE = /<i>([\s\S]*?)<\/i>/gi;
const HTML_EM_RE = /<em>([\s\S]*?)<\/em>/gi;
const HTML_U_RE = /<u>([\s\S]*?)<\/u>/gi;
const HTML_INS_RE = /<ins>([\s\S]*?)<\/ins>/gi;
const HTML_S_RE = /<s>([\s\S]*?)<\/s>/gi;
const HTML_STRIKE_RE = /<strike>([\s\S]*?)<\/strike>/gi;
const HTML_DEL_RE = /<del>([\s\S]*?)<\/del>/gi;
const HTML_KBD_RE = /<kbd>([\s\S]*?)<\/kbd>/gi;
const HTML_SUP_RE = /<sup>([\s\S]*?)<\/sup>/gi;
const HTML_SUB_RE = /<sub>([\s\S]*?)<\/sub>/gi;
const HTML_BR_RE = /<br\s*\/?>/gi;
const HTML_HR_RE = /<hr\s*\/?>/gi;
const HTML_P_RE = /<p[^>]*>([\s\S]*?)<\/p>/gi;
const HTML_AUTOLINK_RE = /<(https?:\/\/[^\s<>]+)>/gi;

const TG_TOKEN_LINE_RE = /^___TG_TOKEN_\d+___$/;
const CALLOUT_HTML_LINE_RE =
	/^[ \t]*(\*\*&gt;\s*|(?:&gt;\s*)+)?(?:[-*+]\s+)?(?:[*_]{1,3})?\[!(NOTE|INFO|TIP|IMPORTANT|WARNING|ALERT|CAUTION|DANGER)\](?:[*_]{1,3})?:?[ \t]*(.*)$/i;
const INDENTED_QUOTE_HTML_RE = /^[ \t]+(\*\*&gt;\s*|&gt;\s*)(.*)$/;
const QUOTE_HTML_START_RE = /^(?:\*\*)?&gt;/;
const EXPANDABLE_QUOTE_BLOCK_RE = /(?:^\*\*&gt;\s*.*(?:\r?\n|$))+/gm;
const STANDARD_QUOTE_BLOCK_RE = /(?:^&gt;\s*.*(?:\r?\n|$))+/gm;
const QUOTE_ALERT_FIRST_LINE_RE =
	/^(?:[*_]{1,3})?\[!(NOTE|INFO|TIP|IMPORTANT|WARNING|ALERT|CAUTION|DANGER)\](?:[*_]{1,3})?:?\s*(.*)$/i;
const STRIP_EXP_QUOTE_PREFIX_RE = /^\*\*&gt;\s?/;
const STRIP_STD_QUOTE_PREFIX_RE = /^&gt;\s?/;

const XML_SOURCE_HREF_RE =
	/<source(?:\s+[^>]*)?href=["']([^"']+)["'](?:\s+title=["']([^"']+)["'])?[^>]*>([\s\S]*?)<\/source>/gi;
const XML_SOURCE_URL_RE =
	/<source(?:\s+[^>]*)?url=["']([^"']+)["'](?:\s+title=["']([^"']+)["'])?[^>]*>([\s\S]*?)<\/source>/gi;
const XML_CITATION_URL_RE = /<citation(?:\s+[^>]*)?url=["']([^"']+)["'][^>]*>([\s\S]*?)<\/citation>/gi;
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

const DANGEROUS_SCHEME_RE = /^(?:javascript|file|data|vbscript|about|blob):/i;
const HAS_SCHEME_RE =
	/^(?:[a-z][a-z0-9+.-]*:\/\/|(?:javascript|file|data|vbscript|about|blob|mailto|tel):)/i;
const BARE_DOMAIN_RE = /^(?:www\.|[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,}(?::\d+)?(?:\/.*)?$/i;
const LOCALHOST_BARE_RE = /^(?:localhost|127\.0\.0\.1)(?::\d+)?(?:\/.*)?$/i;
const STRICT_TG_BUTTON_URI_RE =
	/^tg:\/\/(?:resolve\?domain=[a-z0-9_]{3,}(?:&[a-z0-9_]+=[a-z0-9_.-]+)*|join\?invite=[a-z0-9_-]+|addstickers\?set=[a-z0-9_]+|openmessage\?user_id=\d+&message_id=\d+)$/i;
const TG_MEDIA_URI_RE = /^tg:\/\/(?:photo|video|audio|document|animation)\?/i;
const TLD_RE = /^(?:[a-z]{2,}|xn--[a-z0-9-]+)$/i;
const HOST_LABEL_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i;
const IPV4_CANDIDATE_RE = /^\d+(?:\.\d+){3}$/;
const NON_IMAGE_EXTENSIONS = new Set([
	"html", "htm", "php", "jsp", "asp", "aspx", "pdf", "mp4", "mov", "avi", "mkv", "webm", "mp3",
	"wav", "ogg", "flac", "m4a", "zip", "tar", "gz", "7z", "rar", "bz2", "xz", "exe", "dmg", "pkg",
	"deb", "rpm", "apk", "iso", "json", "xml", "txt", "csv", "tsv", "doc", "docx", "xls", "xlsx",
	"ppt", "pptx",
]);
const IMAGE_EXTENSIONS = new Set(["jpg", "jpeg", "png", "webp", "gif", "bmp", "svg", "ico"]);

const SHELL_PROMPT_STRIP_RE = /^\s*(?:\$|❯|>>>)\s+/;
const SHELL_CMD_PREFIX_RE =
	/^(?:\$|❯|sudo|bun|npm|npx|pnpm|yarn|node|deno|git|docker|docker-compose|kubectl|helm|cargo|rustc|rustup|go|python|python3|pip|pip3|uv|poetry|apt|apt-get|pacman|yay|brew|dnf|yum|systemctl|journalctl|curl|wget|ssh|scp|rsync|tar|unzip|chmod|chown|mkdir|rm|cp|mv|ls|cat|grep|rg|fd|find|sed|awk|jq|kill|pkill|ps|top|htop|free|df|du|ping|dig|nslookup|ip|ss|netstat|ufw|iptables|nginx|caddy|sqlite3|psql|mysql|redis-cli|ffmpeg|yt-dlp|make|cmake|gcc|g\+\+|clang)\b/i;
const INLINE_BACKTICK_SHELL_RE = /`([^`\r\n]{3,256})`/g;

const HAS_ASIDE_RE = /<aside/i;
const HAS_FOOTER_RE = /<footer/i;
const HAS_CODE_OR_PRE_RE = /<(?:code|pre)/i;
const HAS_DETAILS_RE = /<details/i;
const HAS_DETAILS_CLOSE_RE = /<\/details>/i;
const HAS_SUMMARY_RE = /<summary/i;
const HAS_MARK_RE = /<mark/i;
const HAS_TG_BTN_RE = /<tg-button/i;
const HAS_TG_BTN_ROW_RE = /<tg-button-row/i;
const HAS_TG_EMOJI_RE = /<tg-emoji/i;
const HAS_TG_THINKING_RE = /<tg-thinking/i;
const HAS_TG_THINKING_CLOSE_RE = /<\/tg-thinking/i;
const HAS_RICH_TAG_RE =
	/<\/?(?:tg-|details|aside|footer)|<(?:summary|cite)/i;
const HAS_PLAIN_MARKUP_TRIGGER_RE = /[<[*_`~|>#+☑☐\n\r]/;
const PH_OPEN = "\uE000";
const PH_CLOSE = "\uE001";

const LATEX_SYMBOLS: Readonly<Record<string, string>> = {
	alpha: "α",
	beta: "β",
	gamma: "γ",
	delta: "δ",
	pi: "π",
	theta: "θ",
	lambda: "λ",
	sigma: "σ",
	omega: "ω",
	infty: "∞",
	times: "×",
	div: "÷",
	pm: "±",
	le: "≤",
	leq: "≤",
	ge: "≥",
	geq: "≥",
	ne: "≠",
	neq: "≠",
	approx: "≈",
	rightarrow: "→",
	to: "→",
	Rightarrow: "⇒",
	sum: "∑",
	prod: "∏",
	int: "∫",
	partial: "∂",
};

interface LangSpec {
	readonly canonical: string;
	readonly displayFa: string;
	readonly displayEn: string;
	readonly isShell: boolean;
}

const LANG_SPECS: Readonly<Record<string, LangSpec>> = {
	sh: { canonical: "bash", displayFa: "Shell", displayEn: "Shell", isShell: true },
	bash: { canonical: "bash", displayFa: "Shell", displayEn: "Shell", isShell: true },
	zsh: { canonical: "bash", displayFa: "Shell", displayEn: "Shell", isShell: true },
	shell: { canonical: "bash", displayFa: "Shell", displayEn: "Shell", isShell: true },
	console: { canonical: "bash", displayFa: "Shell", displayEn: "Shell", isShell: true },
	terminal: { canonical: "bash", displayFa: "Shell", displayEn: "Shell", isShell: true },
	fish: { canonical: "bash", displayFa: "Shell", displayEn: "Shell", isShell: true },
	cmd: { canonical: "cmd", displayFa: "CMD", displayEn: "CMD", isShell: true },
	batch: { canonical: "cmd", displayFa: "CMD", displayEn: "CMD", isShell: true },
	ps1: { canonical: "powershell", displayFa: "PowerShell", displayEn: "PowerShell", isShell: true },
	pwsh: { canonical: "powershell", displayFa: "PowerShell", displayEn: "PowerShell", isShell: true },
	powershell: { canonical: "powershell", displayFa: "PowerShell", displayEn: "PowerShell", isShell: true },
	py: { canonical: "python", displayFa: "Python (پایتون)", displayEn: "Python", isShell: false },
	python: { canonical: "python", displayFa: "Python (پایتون)", displayEn: "Python", isShell: false },
	python3: { canonical: "python", displayFa: "Python (پایتون)", displayEn: "Python", isShell: false },
	c: { canonical: "c", displayFa: "C (سی)", displayEn: "C", isShell: false },
	h: { canonical: "c", displayFa: "C (سی)", displayEn: "C", isShell: false },
	cpp: { canonical: "cpp", displayFa: "C++", displayEn: "C++", isShell: false },
	"c++": { canonical: "cpp", displayFa: "C++", displayEn: "C++", isShell: false },
	cc: { canonical: "cpp", displayFa: "C++", displayEn: "C++", isShell: false },
	cxx: { canonical: "cpp", displayFa: "C++", displayEn: "C++", isShell: false },
	hpp: { canonical: "cpp", displayFa: "C++", displayEn: "C++", isShell: false },
	cs: { canonical: "csharp", displayFa: "C# (سی‌شارپ)", displayEn: "C#", isShell: false },
	csharp: { canonical: "csharp", displayFa: "C# (سی‌شارپ)", displayEn: "C#", isShell: false },
	"c#": { canonical: "csharp", displayFa: "C# (سی‌شارپ)", displayEn: "C#", isShell: false },
	js: { canonical: "javascript", displayFa: "JavaScript", displayEn: "JavaScript", isShell: false },
	javascript: { canonical: "javascript", displayFa: "JavaScript", displayEn: "JavaScript", isShell: false },
	jsx: { canonical: "javascript", displayFa: "JavaScript", displayEn: "JavaScript", isShell: false },
	mjs: { canonical: "javascript", displayFa: "JavaScript", displayEn: "JavaScript", isShell: false },
	cjs: { canonical: "javascript", displayFa: "JavaScript", displayEn: "JavaScript", isShell: false },
	ts: { canonical: "typescript", displayFa: "TypeScript", displayEn: "TypeScript", isShell: false },
	typescript: { canonical: "typescript", displayFa: "TypeScript", displayEn: "TypeScript", isShell: false },
	tsx: { canonical: "typescript", displayFa: "TypeScript", displayEn: "TypeScript", isShell: false },
	mts: { canonical: "typescript", displayFa: "TypeScript", displayEn: "TypeScript", isShell: false },
	cts: { canonical: "typescript", displayFa: "TypeScript", displayEn: "TypeScript", isShell: false },
	rs: { canonical: "rust", displayFa: "Rust (راست)", displayEn: "Rust", isShell: false },
	rust: { canonical: "rust", displayFa: "Rust (راست)", displayEn: "Rust", isShell: false },
	go: { canonical: "go", displayFa: "Go", displayEn: "Go", isShell: false },
	golang: { canonical: "go", displayFa: "Go", displayEn: "Go", isShell: false },
	java: { canonical: "java", displayFa: "Java", displayEn: "Java", isShell: false },
	php: { canonical: "php", displayFa: "PHP", displayEn: "PHP", isShell: false },
	rb: { canonical: "ruby", displayFa: "Ruby", displayEn: "Ruby", isShell: false },
	ruby: { canonical: "ruby", displayFa: "Ruby", displayEn: "Ruby", isShell: false },
	pl: { canonical: "perl", displayFa: "Perl", displayEn: "Perl", isShell: false },
	perl: { canonical: "perl", displayFa: "Perl", displayEn: "Perl", isShell: false },
	sql: { canonical: "sql", displayFa: "SQL", displayEn: "SQL", isShell: false },
	sqlite: { canonical: "sql", displayFa: "SQL", displayEn: "SQL", isShell: false },
	postgres: { canonical: "sql", displayFa: "SQL", displayEn: "SQL", isShell: false },
	mysql: { canonical: "sql", displayFa: "SQL", displayEn: "SQL", isShell: false },
	json: { canonical: "json", displayFa: "JSON", displayEn: "JSON", isShell: false },
	jsonc: { canonical: "json", displayFa: "JSON", displayEn: "JSON", isShell: false },
	yaml: { canonical: "yaml", displayFa: "YAML", displayEn: "YAML", isShell: false },
	yml: { canonical: "yaml", displayFa: "YAML", displayEn: "YAML", isShell: false },
	toml: { canonical: "toml", displayFa: "TOML", displayEn: "TOML", isShell: false },
	html: { canonical: "html", displayFa: "HTML", displayEn: "HTML", isShell: false },
	htm: { canonical: "html", displayFa: "HTML", displayEn: "HTML", isShell: false },
	xml: { canonical: "html", displayFa: "HTML", displayEn: "HTML", isShell: false },
	css: { canonical: "css", displayFa: "CSS", displayEn: "CSS", isShell: false },
	scss: { canonical: "css", displayFa: "CSS", displayEn: "CSS", isShell: false },
	less: { canonical: "css", displayFa: "CSS", displayEn: "CSS", isShell: false },
	dockerfile: { canonical: "dockerfile", displayFa: "Dockerfile", displayEn: "Dockerfile", isShell: false },
	docker: { canonical: "dockerfile", displayFa: "Dockerfile", displayEn: "Dockerfile", isShell: false },
};

function calloutBadgeMd(kind: string): string {
	switch (kind) {
		case "TIP":
			return "✦ **Tip**";
		case "IMPORTANT":
			return "❖ **Important**";
		case "WARNING":
		case "ALERT":
			return "⛨ **Warning**";
		case "CAUTION":
		case "DANGER":
			return "✕ **Caution**";
		default:
			return "◈ **Note**";
	}
}

function calloutBadgeHtml(kind: string): string {
	switch (kind) {
		case "TIP":
			return "✦ Tip";
		case "IMPORTANT":
			return "❖ Important";
		case "WARNING":
		case "ALERT":
			return "⛨ Warning";
		case "CAUTION":
		case "DANGER":
			return "✕ Caution";
		default:
			return "◈ Note";
	}
}

function escapeHtmlFallback(s: string): string {
	if (!s.includes("&") && !s.includes("<") && !s.includes(">")) return s;
	return s.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

function escapeHtmlAttrFallback(s: string): string {
	if (
		!s.includes("&") &&
		!s.includes("<") &&
		!s.includes(">") &&
		!s.includes('"') &&
		!s.includes("\n") &&
		!s.includes("\r")
	) {
		return s;
	}
	return s
		.replaceAll("&", "&amp;")
		.replaceAll('"', "&quot;")
		.replaceAll("<", "&lt;")
		.replaceAll(">", "&gt;")
		.replaceAll("\r\n", "&#10;")
		.replaceAll("\r", "&#10;")
		.replaceAll("\n", "&#10;");
}

function decodeHtmlEntitiesOnce(input: string): string {
	if (!input.includes("&")) return input;
	return input.replace(/&(amp|quot|apos|lt|gt|#x[0-9a-f]{1,6}|#\d{1,7});/gi, (m, body: string) => {
		const lower = body.toLowerCase();
		if (lower === "amp") return "&";
		if (lower === "quot") return '"';
		if (lower === "apos") return "'";
		if (lower === "lt") return "<";
		if (lower === "gt") return ">";
		if (lower.startsWith("#")) {
			const isHex = lower.startsWith("#x");
			const code = Number.parseInt(lower.slice(isHex ? 2 : 1), isHex ? 16 : 10);
			if (code >= 1 && code <= 0x10ffff && !(code >= 0xd800 && code <= 0xdfff)) {
				return String.fromCodePoint(code);
			}
		}
		return m;
	});
}

function decodeHtmlEntitiesLoop(input: string): string {
	let prev = input;
	for (let i = 0; i < 3; i += 1) {
		const next = decodeHtmlEntitiesOnce(prev);
		if (next === prev) break;
		prev = next;
	}
	return prev;
}

const INVISIBLE_UNICODE_RE = /[\u200B\u200D-\u200F\u202A-\u202E\u2060\uFEFF]/g;

function stripInvisibleUnicode(s: string): string {
	return s.replace(INVISIBLE_UNICODE_RE, "");
}

function hasControlChar(s: string): boolean {
	for (let i = 0; i < s.length; i += 1) {
		const c = s.charCodeAt(i);
		if (c <= 0x1f || c === 0x7f) return true;
	}
	return false;
}

function hasForbiddenButtonChars(s: string): boolean {
	return /[<>{}[\]]/.test(s);
}

function parseDecimalOctet(part: string): number | null {
	if (!part || (part.length > 1 && part.startsWith("0"))) return null;
	const n = Number(part);
	return Number.isInteger(n) && n >= 0 ? n : null;
}

function isPrivateOrReservedIpv4(host: string): boolean {
	const parts = host.split(".");
	if (parts.length !== 4) return false;
	const a = parseDecimalOctet(parts[0] ?? "");
	const b = parseDecimalOctet(parts[1] ?? "");
	const c = parseDecimalOctet(parts[2] ?? "");
	const d = parseDecimalOctet(parts[3] ?? "");
	if (a === null || b === null || c === null || d === null) return true;
	if (a > 255 || b > 255 || c > 255 || d > 255) return true;
	return (
		a === 0 ||
		a === 10 ||
		a === 127 ||
		(a === 100 && b >= 64 && b <= 127) ||
		(a === 169 && b === 254) ||
		(a === 172 && b >= 16 && b <= 31) ||
		(a === 192 && b === 168) ||
		a >= 224
	);
}

function isValidPublicHttpHostnameFallback(hostname: string): boolean {
	const host = hostname.trim().toLowerCase();
	if (
		!host ||
		host === "localhost" ||
		host.endsWith(".localhost") ||
		host.endsWith(".local") ||
		host.endsWith(".internal") ||
		host.startsWith(".") ||
		host.endsWith(".") ||
		host.includes("..") ||
		!host.includes(".") ||
		host.includes(":") ||
		host.startsWith("[") ||
		host.endsWith("]")
	) {
		return false;
	}
	if (IPV4_CANDIDATE_RE.test(host)) return !isPrivateOrReservedIpv4(host);
	const labels = host.split(".");
	const tld = labels.pop();
	if (!tld || !TLD_RE.test(tld)) return false;
	return labels.every((label) => HOST_LABEL_RE.test(label));
}

function isLikelyImageUrlFallback(url: string): boolean {
	const trimmed = url.trim();
	if (!trimmed || trimmed.startsWith("//")) return false;
	if (trimmed.startsWith("/")) {
		const path = trimmed.split(/[?#]/, 1)[0] ?? trimmed;
		const dotIdx = path.lastIndexOf(".");
		if (dotIdx === -1) return false;
		const ext = path.slice(dotIdx + 1).toLowerCase();
		if (NON_IMAGE_EXTENSIONS.has(ext)) return false;
		return IMAGE_EXTENSIONS.has(ext);
	}
	if (!/^https?:\/\//i.test(trimmed)) return false;
	let parsed: URL;
	try {
		parsed = new URL(trimmed);
	} catch {
		return false;
	}
	if (!isValidPublicHttpHostnameFallback(parsed.hostname)) return false;
	const pathname = parsed.pathname.toLowerCase();
	const dotIdx = pathname.lastIndexOf(".");
	if (dotIdx !== -1 && NON_IMAGE_EXTENSIONS.has(pathname.slice(dotIdx + 1))) return false;
	return true;
}

function sanitizeUrlFallback(rawUrl: string): string | null {
	const trimmed = stripInvisibleUnicode(decodeHtmlEntitiesLoop(rawUrl)).trim();
	if (!trimmed || DANGEROUS_SCHEME_RE.test(trimmed)) return null;
	let candidate: string;
	if (HAS_SCHEME_RE.test(trimmed)) {
		candidate = trimmed;
	} else if (BARE_DOMAIN_RE.test(trimmed) || LOCALHOST_BARE_RE.test(trimmed)) {
		candidate = `https://${trimmed}`;
	} else {
		return null;
	}
	if (/^(?:tg|ton):\/\//i.test(candidate)) {
		if (
			hasControlChar(candidate) ||
			hasForbiddenButtonChars(candidate) ||
			candidate.includes('"') ||
			/\s/.test(candidate)
		) {
			return null;
		}
		return candidate;
	}
	if (!/^https?:\/\//i.test(candidate)) return null;
	let parsed: URL;
	try {
		parsed = new URL(candidate);
	} catch {
		return null;
	}
	const host = parsed.hostname;
	if (!host || (!host.includes(".") && host !== "localhost")) return null;
	const href = parsed.href;
	if (
		parsed.pathname === "/" &&
		!parsed.search &&
		!parsed.hash &&
		!candidate.endsWith("/") &&
		href.endsWith("/")
	) {
		return href.slice(0, -1);
	}
	return href;
}

function sanitizeButtonUrlFallback(rawUrl: string): string | null {
	const unescaped = stripInvisibleUnicode(decodeHtmlEntitiesLoop(rawUrl)).trim();
	if (
		!unescaped ||
		unescaped.length > BUTTON_URL_MAX_LEN ||
		hasControlChar(unescaped) ||
		hasForbiddenButtonChars(unescaped) ||
		/^ton:\/\//i.test(unescaped)
	) {
		return null;
	}
	if (/^tg:\/\//i.test(unescaped)) {
		return STRICT_TG_BUTTON_URI_RE.test(unescaped) ? unescaped : null;
	}
	const normalized = sanitizeUrlFallback(unescaped);
	if (!normalized || normalized.length > BUTTON_URL_MAX_LEN || !/^https?:\/\//i.test(normalized)) {
		return null;
	}
	let parsed: URL;
	try {
		parsed = new URL(normalized);
	} catch {
		return null;
	}
	if (
		(parsed.protocol !== "http:" && parsed.protocol !== "https:") ||
		parsed.username ||
		parsed.password ||
		parsed.port === "0" ||
		!isValidPublicHttpHostnameFallback(parsed.hostname)
	) {
		return null;
	}
	const canonical = parsed.href;
	if (
		canonical.length > BUTTON_URL_MAX_LEN ||
		hasControlChar(canonical) ||
		hasForbiddenButtonChars(canonical) ||
		/\s/.test(canonical)
	) {
		return null;
	}
	return canonical;
}

function isAttrWs(c: number): boolean {
	return c === 32 || c === 9 || c === 10 || c === 13 || c === 12;
}

function readTagAttr(attrs: string, name: string): string | null {
	const len = attrs.length;
	const targetLower = name.toLowerCase();
	let i = 0;
	while (i < len) {
		while (i < len && isAttrWs(attrs.charCodeAt(i))) i += 1;
		if (i >= len) break;
		const nameStart = i;
		while (
			i < len &&
			!isAttrWs(attrs.charCodeAt(i)) &&
			attrs.charCodeAt(i) !== 61 &&
			attrs.charCodeAt(i) !== 47 &&
			attrs.charCodeAt(i) !== 62
		) {
			i += 1;
		}
		const attrName = attrs.slice(nameStart, i);
		while (i < len && isAttrWs(attrs.charCodeAt(i))) i += 1;
		if (i < len && attrs.charCodeAt(i) === 61 /* = */) {
			i += 1;
			while (i < len && isAttrWs(attrs.charCodeAt(i))) i += 1;
			if (i >= len) break;
			let val: string;
			const q = attrs.charCodeAt(i);
			if (q === 34 || q === 39) {
				i += 1;
				const valStart = i;
				while (i < len && attrs.charCodeAt(i) !== q) i += 1;
				val = attrs.slice(valStart, i);
				if (i < len) i += 1;
			} else {
				const valStart = i;
				while (i < len) {
					const ch = attrs.charCodeAt(i);
					if (isAttrWs(ch) || ch === 34 || ch === 39 || ch === 61 || ch === 60 || ch === 62 || ch === 96) {
						break;
					}
					i += 1;
				}
				val = attrs.slice(valStart, i);
			}
			if (attrName && attrName.toLowerCase() === targetLower) return val;
		} else if (i < len && (attrs.charCodeAt(i) === 47 || attrs.charCodeAt(i) === 62)) {
			i += 1;
		}
	}
	return null;
}

function rewriteTagAttr(attrs: string, target: string, replacementName: string | null): string {
	const len = attrs.length;
	const targetLower = target.toLowerCase();
	let out = "";
	let i = 0;
	while (i < len) {
		const wsStart = i;
		while (i < len && isAttrWs(attrs.charCodeAt(i))) i += 1;
		if (i >= len) {
			out += attrs.slice(wsStart);
			break;
		}
		const nameStart = i;
		while (
			i < len &&
			!isAttrWs(attrs.charCodeAt(i)) &&
			attrs.charCodeAt(i) !== 61 &&
			attrs.charCodeAt(i) !== 47 &&
			attrs.charCodeAt(i) !== 62
		) {
			i += 1;
		}
		const attrName = attrs.slice(nameStart, i);
		const afterName = i;
		while (i < len && isAttrWs(attrs.charCodeAt(i))) i += 1;
		let tokenEnd: number;
		if (i < len && attrs.charCodeAt(i) === 61) {
			i += 1;
			while (i < len && isAttrWs(attrs.charCodeAt(i))) i += 1;
			if (i < len && (attrs.charCodeAt(i) === 34 || attrs.charCodeAt(i) === 39)) {
				const q = attrs.charCodeAt(i);
				i += 1;
				while (i < len && attrs.charCodeAt(i) !== q) i += 1;
				if (i < len) i += 1;
			} else {
				while (i < len) {
					const ch = attrs.charCodeAt(i);
					if (isAttrWs(ch) || ch === 34 || ch === 39 || ch === 61 || ch === 60 || ch === 62 || ch === 96) {
						break;
					}
					i += 1;
				}
			}
			tokenEnd = i;
		} else if (afterName === nameStart && i < len && (attrs.charCodeAt(i) === 47 || attrs.charCodeAt(i) === 62)) {
			i += 1;
			tokenEnd = i;
		} else {
			i = afterName;
			tokenEnd = afterName;
		}
		if (attrName && attrName.toLowerCase() === targetLower) {
			if (replacementName !== null) {
				out += attrs.slice(wsStart, nameStart) + replacementName + attrs.slice(afterName, tokenEnd);
			}
		} else {
			out += attrs.slice(wsStart, tokenEnd);
		}
	}
	return out;
}

function buildCanonicalStyleAndEmoji(attrs: string, allowLinkStyle: boolean): string {
	const styleVal = (readTagAttr(attrs, "style") ?? "").trim().toLowerCase();
	const styleAllowed =
		styleVal === "primary" ||
		styleVal === "success" ||
		styleVal === "danger" ||
		(styleVal === "link" && allowLinkStyle);
	const stylePart = styleAllowed ? ` style="${styleVal}"` : "";
	const rawEmoji = (
		readTagAttr(attrs, "icon-custom-emoji-id") ??
		readTagAttr(attrs, "icon_custom_emoji_id") ??
		""
	).trim();
	const emojiPart = EMOJI_ID_RE.test(rawEmoji) ? ` icon-custom-emoji-id="${rawEmoji}"` : "";
	return `${stylePart}${emojiPart}`;
}

function demoteTgButtonToDisabled(attrs: string): string {
	return `<tg-button type="disabled"${buildCanonicalStyleAndEmoji(attrs, false)}>`;
}

function isWordCharAt(str: string, idx: number): boolean {
	if (idx < 0 || idx >= str.length) return false;
	const code = str.charCodeAt(idx);
	if (code < 128) return isAsciiIdentCharCode(code);
	return UNICODE_WORD_CHAR_RE.test(str[idx] ?? "");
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
			while (pos + m < lineEnd && input.charCodeAt(pos + m) === 96) m += 1;
			if (m === tickCount) return pos + m;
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
			if (raw.charCodeAt(i) !== 32) return raw.slice(1, raw.length - 1);
		}
	}
	return raw;
}

interface HtmlProtectedSpan {
	readonly innerStart: number;
	readonly innerEnd: number;
	readonly fullEnd: number;
}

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
	if (after !== 62 && after !== 32 && after !== 9 && after !== 13 && after !== 10) return null;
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
	while (ws < lineEnd && ws - lineStart < 3 && input.charCodeAt(ws) === 32) ws += 1;
	if (ws + 2 >= lineEnd) return null;
	const ch = input.charCodeAt(ws);
	if (ch !== 96 /* ` */ && ch !== 126 /* ~ */) return null;
	let count = 0;
	while (ws + count < lineEnd && input.charCodeAt(ws + count) === ch) count += 1;
	return count >= 3 ? { ch, len: count, afterFence: ws + count } : null;
}

function findFenceBlockEnd(input: string, start: number): number {
	const len = input.length;
	const infoNl = input.indexOf("\n", start);
	const infoEnd = infoNl === -1 ? len : infoNl;
	const open = matchFenceAt(input, start, infoEnd);
	if (!open) return -1;
	if (open.ch === 96 && input.slice(open.afterFence, infoEnd).includes("`")) return -1;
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
			if (onlyWs) return lineNl === -1 ? len : lineNl + 1;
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
		while (numEnd < len && isAsciiDigitCode(text.charCodeAt(numEnd))) numEnd += 1;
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
	return replacedAny ? out + text.slice(cursor) : text;
}

function maskCodeSpansAndFences(
	input: string,
	includeHtmlCode: boolean = true,
	prefix: string = "RCODE",
): { masked: string; spans: string[] } {
	const hasTick = input.includes("`");
	const hasTilde = input.includes("~~~");
	const hasHtmlCode = includeHtmlCode && HAS_CODE_OR_PRE_RE.test(input);
	if (!hasTick && !hasTilde && !hasHtmlCode) return { masked: input, spans: [] };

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
				out += `${input.slice(lastCopy, i)}${PH_OPEN}${prefix}${spans.length}${PH_CLOSE}`;
				spans.push(input.slice(i, fenceEnd));
				i = fenceEnd;
				lastCopy = fenceEnd;
				continue;
			}
		}
		if (hasTick && input.charCodeAt(i) === 96) {
			let k = 0;
			while (i + k < len && input.charCodeAt(i + k) === 96) k += 1;
			const lineEnd = findLineEndCrLf(input, i + k);
			const closeEnd = scanInlineCodeClose(input, i + k, k, lineEnd);
			if (closeEnd > i + 2 * k) {
				out += `${input.slice(lastCopy, i)}${PH_OPEN}${prefix}${spans.length}${PH_CLOSE}`;
				spans.push(input.slice(i, closeEnd));
				i = closeEnd;
				lastCopy = closeEnd;
				continue;
			}
			i += k;
			continue;
		}
		if (hasHtmlCode && input.charCodeAt(i) === 60) {
			const matched =
				scanHtmlProtectedTag(input, i, "<code", "</code>") ??
				scanHtmlProtectedTag(input, i, "<pre", "</pre>");
			if (matched) {
				out += `${input.slice(lastCopy, i)}${PH_OPEN}${prefix}${spans.length}${PH_CLOSE}`;
				spans.push(input.slice(i, matched.fullEnd));
				i = matched.fullEnd;
				lastCopy = matched.fullEnd;
				continue;
			}
		}
		i += 1;
	}
	return spans.length === 0 ? { masked: input, spans } : { masked: out + input.slice(lastCopy), spans };
}

function transformOutsideCodeSpans(input: string, transform: (plain: string) => string): string {
	if (!input || (!input.includes("`") && !input.includes("~~~"))) return transform(input);
	const len = input.length;
	let out = "";
	let plainStart = 0;
	let i = 0;
	while (i < len) {
		const atLineStart = i === 0 || input.charCodeAt(i - 1) === 10;
		if (atLineStart) {
			let ws = i;
			while (ws < len && (input.charCodeAt(ws) === 32 || input.charCodeAt(ws) === 9)) ws += 1;
			if (ws < len && (input.charCodeAt(ws) === 96 || input.charCodeAt(ws) === 126)) {
				const ch = input.charCodeAt(ws);
				let fLen = 0;
				while (ws + fLen < len && input.charCodeAt(ws + fLen) === ch) fLen += 1;
				if (fLen >= 3) {
					const infoNl = input.indexOf("\n", ws + fLen);
					const infoEnd = infoNl === -1 ? len : infoNl;
					const validOpen = ch === 126 || !input.slice(ws + fLen, infoEnd).includes("`");
					if (validOpen) {
						if (plainStart < i) out += transform(input.slice(plainStart, i));
						let scan = infoNl === -1 ? len : infoNl + 1;
						let closeEnd = len;
						while (scan < len) {
							const lineNl = input.indexOf("\n", scan);
							const lineEnd = lineNl === -1 ? len : lineNl;
							let cws = scan;
							while (cws < lineEnd && (input.charCodeAt(cws) === 32 || input.charCodeAt(cws) === 9)) {
								cws += 1;
							}
							let cLen = 0;
							while (cws + cLen < lineEnd && input.charCodeAt(cws + cLen) === ch) cLen += 1;
							if (cLen >= fLen) {
								let onlyWs = true;
								for (let k = cws + cLen; k < lineEnd; k += 1) {
									const c = input.charCodeAt(k);
									if (c !== 32 && c !== 9 && c !== 13) {
										onlyWs = false;
										break;
									}
								}
								if (onlyWs) {
									closeEnd = lineNl === -1 ? len : lineNl + 1;
									break;
								}
							}
							scan = lineNl === -1 ? len : lineNl + 1;
						}
						out += input.slice(i, closeEnd);
						i = closeEnd;
						plainStart = closeEnd;
						continue;
					}
				}
			}
		}
		if (input.charCodeAt(i) === 96) {
			let k = 0;
			while (i + k < len && input.charCodeAt(i + k) === 96) k += 1;
			const nl = input.indexOf("\n", i + k);
			const lineEnd = nl === -1 ? len : nl;
			const closeEnd = scanInlineCodeClose(input, i + k, k, lineEnd);
			if (closeEnd !== -1) {
				if (plainStart < i) out += transform(input.slice(plainStart, i));
				out += input.slice(i, closeEnd);
				i = closeEnd;
				plainStart = closeEnd;
				continue;
			}
			i += k;
			continue;
		}
		i += 1;
	}
	if (plainStart < len) out += transform(input.slice(plainStart));
	return out;
}

function scanMarkdownLinkUrl(input: string, start: number): number {
	const len = input.length;
	let i = start;
	let parenDepth = 0;
	while (i < len) {
		const ch = input.charCodeAt(i);
		if (ch === 41 /* ) */) {
			if (parenDepth === 0) return i;
			parenDepth -= 1;
			i += 1;
		} else if (ch === 40 /* ( */) {
			if (parenDepth >= 4) return -1;
			parenDepth += 1;
			i += 1;
		} else if (ch === 10 || ch === 13) {
			return -1;
		} else if (isAttrWs(ch)) {
			if (parenDepth > 0) return -1;
			if (i + 1 < len && input.charCodeAt(i + 1) === 91 /* [ */) return -1;
			i += 1;
		} else {
			i += 1;
		}
	}
	return -1;
}

function transformMarkdownLinks(
	input: string,
	fn: (isImage: boolean, text: string, rawUrl: string) => string | null,
): string {
	const len = input.length;
	let out = "";
	let i = 0;
	while (i < len) {
		const isImage = input.charCodeAt(i) === 33 /* ! */ && i + 1 < len && input.charCodeAt(i + 1) === 91;
		const bracketStart = isImage ? i + 1 : input.charCodeAt(i) === 91 ? i : -1;
		if (bracketStart === -1) {
			out += input[i];
			i += 1;
			continue;
		}
		let scan = bracketStart + 1;
		let closeBracket = -1;
		let restartAt = -1;
		while (scan < len) {
			const c = input.charCodeAt(scan);
			if (c === 91) {
				restartAt = scan;
				break;
			}
			if (c === 93) {
				closeBracket = scan;
				break;
			}
			scan += 1;
		}
		if (restartAt !== -1) {
			out += input.slice(i, restartAt);
			i = restartAt;
			continue;
		}
		if (closeBracket === -1) {
			out += input.slice(i);
			break;
		}
		if (closeBracket + 1 < len && input.charCodeAt(closeBracket + 1) === 40 /* ( */) {
			const urlStart = closeBracket + 2;
			const urlEnd = scanMarkdownLinkUrl(input, urlStart);
			if (urlEnd !== -1) {
				const rep = fn(isImage, input.slice(bracketStart + 1, closeBracket), input.slice(urlStart, urlEnd));
				if (rep !== null) {
					out += rep;
					i = urlEnd + 1;
					continue;
				}
			}
		}
		out += input[i];
		i += 1;
	}
	return out;
}

function stripMarkdownLinkTitle(rawUrl: string): string {
	const trimmed = rawUrl.trim();
	const last = trimmed[trimmed.length - 1];
	if (last !== '"' && last !== "'") return trimmed;
	const inner = trimmed.slice(0, -1);
	const openIdx = inner.lastIndexOf(last);
	if (openIdx !== -1) {
		const before = inner.slice(0, openIdx);
		if (before.length > 0 && /\s$/.test(before)) {
			const urlPart = before.trimEnd();
			if (urlPart) return urlPart;
		}
	}
	return trimmed;
}

function startsWithMediaEmoji(text: string): boolean {
	const trimmed = text.trim();
	for (const p of ["🎵", "🎙️", "🔊", "🎥", "🎬", "📹", "📄", "📎", "📁"]) {
		if (trimmed.startsWith(p)) return true;
	}
	return false;
}

function stripRichButtonsFallback(markdown: string): string {
	if (!markdown) return "";
	if (!HAS_TG_BTN_RE.test(markdown)) return markdown.trim();
	const { masked, spans } = maskCodeSpansAndFences(markdown, false, "UCODE");
	if (!HAS_TG_BTN_RE.test(masked)) return markdown.trim();
	const stripped = masked
		.replace(TG_BUTTON_ROW_RE, "")
		.replace(TG_BUTTON_PAIR_RE, "")
		.replace(TG_BUTTON_DANGLING_RE, "")
		.replace(/\n{3,}/g, "\n\n");
	return restorePlaceholders(stripped, "UCODE", spans).trim();
}

function sanitizeMarkdownLinksFallback(markdown: string): string {
	if (!markdown) return "";
	const hasButtons = HAS_TG_BTN_RE.test(markdown);
	const hasLinks = markdown.includes("](");
	if (!hasButtons && !hasLinks) return markdown;
	const { masked, spans } = maskCodeSpansAndFences(markdown, false, "UCODE");
	const maskedHasButtons = hasButtons && HAS_TG_BTN_RE.test(masked);
	const maskedHasLinks = hasLinks && masked.includes("](");
	if (!maskedHasButtons && !maskedHasLinks) return markdown;

	let out = masked;
	if (maskedHasButtons) {
		out = out
			.replace(TG_BUTTON_SELF_CLOSING_RE, "")
			.replace(TG_BUTTON_EMPTY_RE, "")
			.replace(TG_BUTTON_OPEN_ATTRS_RE, (_m, attrs: string) => {
				const typeVal = (readTagAttr(attrs, "type") ?? "").trim().toLowerCase();
				const rawUrl =
					readTagAttr(attrs, "url") ??
					readTagAttr(attrs, "href") ??
					readTagAttr(attrs, "link");
				const copyText = readTagAttr(attrs, "text") ?? readTagAttr(attrs, "copy_text");
				const callbackData = readTagAttr(attrs, "data") ?? readTagAttr(attrs, "callback_data");
				const hasDisabledFlag = DISABLED_WORD_RE.test(attrs);

				if (
					typeVal === "disabled" ||
					(!typeVal && rawUrl === null && !copyText && !callbackData && hasDisabledFlag)
				) {
					return demoteTgButtonToDisabled(attrs);
				}
				if (typeVal === "callback_data" || (!typeVal && callbackData !== null)) {
					const cleanCb = decodeHtmlEntitiesLoop(callbackData ?? "").trim();
					if (!cleanCb || utf8ByteLength(cleanCb) > 64) return demoteTgButtonToDisabled(attrs);
					return `<tg-button type="callback_data" data="${escapeHtmlAttrFallback(cleanCb)}"${buildCanonicalStyleAndEmoji(attrs, true)}>`;
				}
				if (typeVal === "copy_text" || (!typeVal && copyText !== null)) {
					const cleanCopy = decodeHtmlEntitiesLoop(copyText ?? "").trim();
					if (!cleanCopy || charCount(cleanCopy) > MAX_TELEGRAM_COPY_TEXT_LENGTH) {
						return demoteTgButtonToDisabled(attrs);
					}
					return `<tg-button type="copy_text" text="${escapeHtmlAttrFallback(cleanCopy)}"${buildCanonicalStyleAndEmoji(attrs, false)}>`;
				}
				if (rawUrl !== null) {
					const safe = sanitizeButtonUrlFallback(rawUrl);
					if (!safe) return demoteTgButtonToDisabled(attrs);
					return `<tg-button type="url" url="${escapeHtmlAttrFallback(safe)}"${buildCanonicalStyleAndEmoji(attrs, false)}>`;
				}
				return demoteTgButtonToDisabled(attrs);
			})
			.replace(EMPTY_TG_BUTTON_ROW_RE, "");
	}

	if (maskedHasLinks) {
		out = transformMarkdownLinks(out, (isImage, text, rawUrl) => {
			const prefix = isImage ? "![" : "[";
			const trimmedUrl = stripMarkdownLinkTitle(rawUrl);
			if (/^tg:\/\//i.test(trimmedUrl)) {
				const sanitized = sanitizeUrlFallback(trimmedUrl);
				if (sanitized) {
					const normPrefix = TG_MEDIA_URI_RE.test(sanitized) ? "![" : prefix;
					return `${normPrefix}${text}](${sanitized})`;
				}
				return isImage ? (text.trim() ? `🖼️ ${text.trim()}` : "🖼️") : text;
			}
			if (trimmedUrl.startsWith("/") && (isImage || startsWithMediaEmoji(text))) {
				return `${prefix}${text}](${trimmedUrl})`;
			}
			const sanitized = sanitizeUrlFallback(trimmedUrl);
			if (sanitized) return `${prefix}${text}](${sanitized})`;
			return isImage ? (text.trim() ? `🖼️ ${text.trim()}` : "🖼️") : text;
		});
	}
	return restorePlaceholders(out, "UCODE", spans);
}

function stripMarkdownLinkUrlsFallback(markdown: string): string {
	if (!markdown) return "";
	const hasLinks = markdown.includes("](");
	const hasButtons = HAS_TG_BTN_RE.test(markdown);
	if (!hasLinks && !hasButtons) return markdown;
	const { masked, spans } = maskCodeSpansAndFences(markdown, false, "UCODE");
	const maskedHasLinks = hasLinks && masked.includes("](");
	const maskedHasButtons = hasButtons && HAS_TG_BTN_RE.test(masked);
	if (!maskedHasLinks && !maskedHasButtons) return markdown;

	let out = maskedHasLinks
		? transformMarkdownLinks(masked, (isImage, text) => {
				if (isImage) return text.trim() ? `🖼️ ${text.trim()}` : "🖼️";
				return text || null;
			})
		: masked;

	if (maskedHasButtons) {
		out = out.replace(TG_BUTTON_OPEN_ATTRS_RE, (_m, attrs: string) => {
			const typeVal = (readTagAttr(attrs, "type") ?? "").toLowerCase();
			const hasUrlAttr =
				readTagAttr(attrs, "url") !== null ||
				readTagAttr(attrs, "href") !== null ||
				readTagAttr(attrs, "link") !== null;
			if (hasUrlAttr || typeVal === "url") return demoteTgButtonToDisabled(attrs);
			const isCallback =
				typeVal === "callback_data" ||
				(typeVal === "" &&
					(readTagAttr(attrs, "data") !== null || readTagAttr(attrs, "callback_data") !== null));
			if (!isCallback && (readTagAttr(attrs, "style") ?? "").toLowerCase() === "link") {
				return `<tg-button${rewriteTagAttr(attrs, "style", null)}>`;
			}
			return `<tg-button${attrs}>`;
		});
	}
	return restorePlaceholders(out, "UCODE", spans);
}

function enforceMaxButtonsPerRow(input: string): string {
	if (!HAS_TG_BTN_ROW_RE.test(input)) return input;
	const { masked, spans } = maskCodeSpansAndFences(input);
	if (!HAS_TG_BTN_ROW_RE.test(masked)) return input;
	const replaced = masked.replace(TG_BUTTON_ROW_FULL_RE, (full, rowAttrs: string, inner: string) => {
		const buttons = inner.match(HTML_TG_BUTTON_RE);
		if (!buttons || buttons.length === 0) return "";
		if (buttons.length <= 8) return full;
		const rows: string[] = [];
		for (let i = 0; i < buttons.length; i += 8) {
			rows.push(`<tg-button-row${rowAttrs}>${buttons.slice(i, i + 8).join("")}</tg-button-row>`);
		}
		return rows.join("\n");
	});
	return restorePlaceholders(replaced, "RCODE", spans);
}

function sanitizeNativeCopyButtonsFallback(text: string): string {
	if (!HAS_TG_BTN_RE.test(text)) return text;
	const { masked, spans } = maskCodeSpansAndFences(text, false, "UCODE");
	if (!HAS_TG_BTN_RE.test(masked)) return text;
	const sanitized = masked.replace(HTML_TG_BUTTON_RE, (_m, attrs: string, label: string) => {
		const normalizedAttrs = rewriteTagAttr(attrs, "copy_text", "text");
		const rawCopy = readTagAttr(normalizedAttrs, "text");
		if (rawCopy !== null) {
			const trimmed = decodeHtmlEntitiesLoop(rawCopy).trim();
			if (!trimmed || charCount(trimmed) > MAX_TELEGRAM_COPY_TEXT_LENGTH) return "";
		}
		const rawCb = readTagAttr(normalizedAttrs, "data") ?? readTagAttr(normalizedAttrs, "callback_data");
		if (rawCb !== null) {
			const trimmed = decodeHtmlEntitiesLoop(rawCb).trim();
			if (!trimmed || utf8ByteLength(trimmed) > 64) return "";
		}
		return `<tg-button${normalizedAttrs}>${label}</tg-button>`;
	});
	const cleaned = sanitized.replace(EMPTY_TG_BUTTON_ROW_RE, "");
	return restorePlaceholders(enforceMaxButtonsPerRow(cleaned), "UCODE", spans);
}

function formatAsExpandableQuoteFallback(html: string): string {
	const trimmed = html.trim();
	if (!trimmed) return "";
	if (trimmed.startsWith("<blockquote expandable>") && trimmed.endsWith("</blockquote>")) {
		return trimmed;
	}
	return `<blockquote expandable>${trimmed}</blockquote>`;
}

function formatConditionalExpandableQuoteFallback(html: string, minLength: number): string {
	const trimmed = html.trim();
	if (!trimmed) return "";
	if (trimmed.startsWith("<blockquote expandable>") && trimmed.endsWith("</blockquote>")) {
		return trimmed;
	}
	const textContent = trimmed.replace(HTML_TAG_STRIP_RE, "").trim();
	const lineCount = textContent.split("\n").length - 1;
	if (charCount(textContent) < minLength && lineCount < 3) return trimmed;
	return `<blockquote expandable>${trimmed}</blockquote>`;
}

function isStructuralLine(line: string): boolean {
	const t = line.trim();
	if (!t) return true;
	switch (t[0]) {
		case "`":
		case "~":
			return FENCE_LINE_RE.test(t);
		case "_":
			return PLACEHOLDER_LINE_RE.test(t) || HR_LINE_RE.test(t);
		case "|":
			return PIPE_LINE_RE.test(t);
		case "#":
			return HEADING_LINE_RE.test(t);
		case "-":
		case "*":
			return HR_LINE_RE.test(t);
		case "<":
			return STRUCTURAL_TAG_LINE_RE.test(t);
		default:
			return false;
	}
}

function parseFenceMarker(line: string): { ch: number; len: number; trailingWsOnly: boolean } | null {
	let spaces = 0;
	while (spaces < line.length && spaces < 3 && line.charCodeAt(spaces) === 32) spaces += 1;
	if (spaces >= line.length) return null;
	const ch = line.charCodeAt(spaces);
	if (ch !== 96 && ch !== 126) return null;
	let fLen = 0;
	while (spaces + fLen < line.length && line.charCodeAt(spaces + fLen) === ch) fLen += 1;
	if (fLen < 3) return null;
	const rest = line.slice(spaces + fLen);
	const trailingWsOnly = /^[ \t]*$/.test(rest);
	if (ch === 96 && !trailingWsOnly && rest.includes("`")) return null;
	return { ch, len: fLen, trailingWsOnly };
}

function preserveRichMarkdownLineBreaksFallback(markdown: string): string {
	if (!markdown) return "";
	const lines = markdown.split("\n").map((l) => (l.endsWith("\r") ? l.slice(0, -1) : l));
	const out: string[] = [];
	let fence: { ch: number; len: number } | null = null;
	let autoQuoteContinuation = false;

	for (let idx = 0; idx < lines.length; idx += 1) {
		const line = lines[idx] ?? "";
		const trimmed = line.trim();
		const marker = parseFenceMarker(line);
		let toggledFence = false;
		if (marker) {
			if (!fence) {
				fence = { ch: marker.ch, len: marker.len };
				toggledFence = true;
			} else if (marker.ch === fence.ch && marker.len >= fence.len && marker.trailingWsOnly) {
				fence = null;
				toggledFence = true;
			}
		}
		if (toggledFence) {
			autoQuoteContinuation = false;
			out.push(line);
			continue;
		}
		if (fence) {
			out.push(line);
			continue;
		}
		if (!trimmed || isStructuralLine(line)) {
			autoQuoteContinuation = false;
			out.push(line);
			continue;
		}

		const next = lines[idx + 1];
		const nextIsBreakCandidate =
			next !== undefined &&
			next.trim().length > 0 &&
			!isStructuralLine(next) &&
			parseFenceMarker(next) === null;

		if (line.includes("[!")) {
			const cm = CALLOUT_MD_LINE_RE.exec(line);
			if (cm) {
				const rawPrefix = cm[1]?.trim();
				const prefix = rawPrefix?.startsWith("**>") ? "**> " : "> ";
				const badge = calloutBadgeMd((cm[2] ?? "").toUpperCase());
				const rest = (cm[3] ?? "").trim().replace(LEADING_EMPH_RE, "");
				autoQuoteContinuation = rawPrefix === undefined;
				let built = `${prefix}${badge}`;
				if (rest) built += `: ${rest}`;
				if (nextIsBreakCandidate) built += "  ";
				out.push(built);
				continue;
			}
		}

		if ((line.startsWith(" ") || line.startsWith("\t")) && line.includes(">")) {
			const qm = INDENTED_QUOTE_MD_RE.exec(line);
			if (qm) {
				autoQuoteContinuation = false;
				const qPrefix = (qm[1] ?? "").trim().startsWith("**>") ? "**> " : "> ";
				out.push(`${qPrefix}${(qm[2] ?? "").trimEnd()}${nextIsBreakCandidate ? "  " : ""}`);
				continue;
			}
		}

		const processed = line.includes("[!")
			? line.replace(INLINE_CALLOUT_MD_RE, (_m, kind: string) => `${calloutBadgeMd(kind.toUpperCase())}: `)
			: line;
		const pt = processed.trim();
		let built: string;
		if (
			autoQuoteContinuation &&
			!QUOTE_START_RE.test(pt) &&
			!BULLET_LIST_START_RE.test(pt) &&
			!ORDERED_LIST_START_RE.test(pt)
		) {
			built = `> ${processed.trimStart().trimEnd()}`;
		} else {
			if (QUOTE_START_RE.test(pt)) autoQuoteContinuation = false;
			built = processed.trimEnd();
		}
		if (nextIsBreakCandidate) built += "  ";
		out.push(built);
	}
	return out.join("\n");
}

function normalizeTgEmojiAttrs(input: string): string {
	if (!HAS_TG_EMOJI_RE.test(input)) return input;
	return transformOutsideCodeSpans(input, (plain) =>
		plain.replace(TG_EMOJI_OPEN_RE, (_m, attrs: string) => {
			return `<tg-emoji${attrs.replace(TG_EMOJI_ID_ATTR_RE, "$1emoji-id=$2")}>`;
		}),
	);
}

function stripTgThinkingOutsideCode(input: string): string {
	if (!HAS_TG_THINKING_RE.test(input) && !HAS_TG_THINKING_CLOSE_RE.test(input)) return input;
	return transformOutsideCodeSpans(input, (plain) => {
		if (!HAS_TG_THINKING_RE.test(plain) && !HAS_TG_THINKING_CLOSE_RE.test(plain)) return plain;
		let s = plain;
		if (HAS_TG_THINKING_CLOSE_RE.test(s)) s = s.replace(TG_THINKING_CLOSED_RE, "");
		if (HAS_TG_THINKING_RE.test(s)) s = s.replace(TG_THINKING_OPEN_RE, "");
		return s.replaceAll("</tg-thinking>", "");
	});
}

function normalizeFakeCheckboxesOutsideCode(input: string): string {
	if (!input.includes("☑") && !input.includes("☐")) return input;
	return transformOutsideCodeSpans(input, (plain) => {
		if (!plain.includes("☑") && !plain.includes("☐")) return plain;
		return plain.replace(FAKE_CHECKBOX_LINE_RE, (_m, indent: string, checked?: string) =>
			checked ? `${indent}- [x] ` : `${indent}- [ ] `,
		);
	});
}

function sanitizeMalformedRichTagsOutsideCode(input: string): string {
	if (!input.includes("<") || !HAS_RICH_TAG_RE.test(input)) return input;
	const step1 = transformOutsideCodeSpans(input, (plain) => {
		if (!plain.includes("(") || !plain.includes("<")) return plain;
		return plain.replace(INLINE_PAREN_RICH_TAG_RE, (_m, inner: string) => `(\`${inner.trim()}\`)`);
	});
	const { masked, spans } = maskCodeSpansAndFences(step1);
	interface TagOcc {
		readonly start: number;
		readonly end: number;
		paired: boolean;
	}
	const occs: TagOcc[] = [];
	const stacks = new Map<string, number[]>();
	RICH_PAIR_TAG_RE.lastIndex = 0;
	let m: RegExpExecArray | null;
	while ((m = RICH_PAIR_TAG_RE.exec(masked)) !== null) {
		const isClose = Boolean(m[1]);
		const name = (m[2] ?? "").toLowerCase();
		const idx = occs.length;
		occs.push({ start: m.index, end: m.index + m[0].length, paired: false });
		if (isClose) {
			const st = stacks.get(name);
			const openIdx = st?.pop();
			if (openIdx !== undefined) {
				occs[openIdx]!.paired = true;
				occs[idx]!.paired = true;
			}
		} else {
			let st = stacks.get(name);
			if (!st) {
				st = [];
				stacks.set(name, st);
			}
			st.push(idx);
		}
	}
	if (occs.every((o) => o.paired)) return step1;
	let out = "";
	let cursor = 0;
	for (const occ of occs) {
		if (!occ.paired) {
			out += `${masked.slice(cursor, occ.start)}\`${masked.slice(occ.start, occ.end)}\``;
			cursor = occ.end;
		}
	}
	out += masked.slice(cursor);
	return restorePlaceholders(out, "RCODE", spans);
}

function stripShellPromptsFallback(code: string): string {
	return code
		.split("\n")
		.map((line) => line.replace(SHELL_PROMPT_STRIP_RE, ""))
		.join("\n")
		.trim();
}

function isStandaloneShellCommandFallback(text: string): boolean {
	const trimmed = text.trim().replace(/^`+|`+$/g, "").trim();
	return Boolean(trimmed) && trimmed.length <= 600 && SHELL_CMD_PREFIX_RE.test(trimmed);
}

interface DetectedCodeInfo {
	readonly lang: string;
	readonly copyLabel: string;
	readonly cleanCopyText: string;
}

function detectCodeLanguageAndLabel(code: string, rawHint: string, isFa: boolean): DetectedCodeInfo {
	const raw = code.trim();
	const hintLower = rawHint.trim().toLowerCase();
	const hintKey = hintLower.startsWith("language-") ? hintLower.slice("language-".length) : hintLower;
	const build = (spec: LangSpec, canonicalOverride?: string): DetectedCodeInfo => ({
		lang: canonicalOverride ?? spec.canonical,
		copyLabel: isFa ? `◈ کپی کد ${spec.displayFa}` : `◈ Copy ${spec.displayEn}`,
		cleanCopyText: spec.isShell ? stripShellPromptsFallback(raw) : raw,
	});
	if (hintKey) {
		const spec = LANG_SPECS[hintKey];
		if (spec) return build(spec, hintKey === "c++" || hintKey === "c#" ? hintKey : undefined);
	}
	const firstLine = (raw.split("\n", 1)[0] ?? "").trim();
	if (firstLine.startsWith("#!")) {
		const fl = firstLine.toLowerCase();
		if (fl.includes("python")) return build(LANG_SPECS.python!);
		if (fl.includes("sh")) return build(LANG_SPECS.bash!);
		if (fl.includes("node") || fl.includes("bun") || fl.includes("deno")) return build(LANG_SPECS.javascript!);
		if (fl.includes("perl")) return build(LANG_SPECS.perl!);
		if (fl.includes("ruby")) return build(LANG_SPECS.ruby!);
		if (fl.includes("php")) return build(LANG_SPECS.php!);
	}
	if (
		raw.includes("fn main()") ||
		raw.includes("pub fn ") ||
		raw.includes("let mut ") ||
		raw.includes("println!(") ||
		raw.includes("#[derive(")
	) {
		return build(LANG_SPECS.rust!);
	}
	if (raw.includes("package main") || (raw.includes("func ") && raw.includes("fmt.Print"))) {
		return build(LANG_SPECS.go!);
	}
	if (raw.includes("public static void main") || raw.includes("System.out.print")) {
		return build(LANG_SPECS.java!);
	}
	if (raw.startsWith("<?php")) return build(LANG_SPECS.php!);
	if (
		(raw.includes("def ") && raw.includes(":")) ||
		raw.includes("if __name__ ==") ||
		(raw.includes("print(") && !raw.includes(";") && !raw.includes("{"))
	) {
		return build(LANG_SPECS.python!);
	}
	if (
		((raw.startsWith("{") && raw.endsWith("}")) || (raw.startsWith("[") && raw.endsWith("]"))) &&
		raw.includes('":')
	) {
		return build(LANG_SPECS.json!);
	}
	if (
		(raw.includes("interface ") && raw.includes("{")) ||
		raw.includes(": string") ||
		raw.includes(": number") ||
		raw.includes(": boolean")
	) {
		return build(LANG_SPECS.typescript!);
	}
	if (
		(raw.includes("const ") && raw.includes("=")) ||
		raw.includes("function ") ||
		raw.includes("console.log(")
	) {
		return build(LANG_SPECS.javascript!);
	}
	if (SHELL_CMD_PREFIX_RE.test(raw) || raw.includes(" && ") || raw.includes(" | grep")) {
		return build(LANG_SPECS.bash!);
	}
	return {
		lang: hintKey || "code",
		copyLabel: isFa
			? hintKey
				? `◈ کپی کد ${hintKey.toUpperCase()}`
				: "◈ کپی کد"
			: hintKey
				? `◈ Copy ${hintKey.toUpperCase()}`
				: "◈ Copy Code",
		cleanCopyText: raw,
	};
}

function extractShellCopyItems(rawText: string, isFa: boolean): DetectedCodeInfo[] {
	if (!rawText) return [];
	const items: DetectedCodeInfo[] = [];
	const seen = new Set<string>();
	const add = (info: DetectedCodeInfo) => {
		const clean = info.cleanCopyText.trim();
		if (charCount(clean) < 2) return;
		const key = [...clean].slice(0, 256).join("");
		if (!seen.has(key)) {
			seen.add(key);
			items.push(info);
		}
	};
	if (rawText.includes("`")) {
		INLINE_BACKTICK_SHELL_RE.lastIndex = 0;
		let m: RegExpExecArray | null;
		while ((m = INLINE_BACKTICK_SHELL_RE.exec(rawText)) !== null) {
			const candidate = (m[1] ?? "").trim();
			if (isStandaloneShellCommandFallback(candidate)) {
				add(detectCodeLanguageAndLabel(candidate, "bash", isFa));
			}
		}
	}
	for (const line of rawText.split("\n")) {
		const cleaned = line.trimStart().replace(/^>+/, "").trim();
		const len = charCount(cleaned);
		if (len >= 4 && len <= 256 && !cleaned.startsWith("<") && isStandaloneShellCommandFallback(cleaned)) {
			add(detectCodeLanguageAndLabel(cleaned, "bash", isFa));
		}
	}
	return items.slice(0, 6);
}

function transformFencedCodeBlocks(
	input: string,
	fn: (full: string, rawLang: string, codeBody: string, restAfter: string) => string,
): string {
	if (!input.includes("```") && !input.includes("~~~")) return input;
	const len = input.length;
	let out = "";
	let lineStart = 0;
	while (lineStart < len) {
		const lineEndNl = input.indexOf("\n", lineStart);
		const lineEnd = lineEndNl === -1 ? len : lineEndNl;
		const lineNoCr = lineEnd > lineStart && input.charCodeAt(lineEnd - 1) === 13 ? lineEnd - 1 : lineEnd;
		let spaces = 0;
		while (lineStart + spaces < lineNoCr && spaces < 3 && input.charCodeAt(lineStart + spaces) === 32) {
			spaces += 1;
		}
		const fencePos = lineStart + spaces;
		if (fencePos + 2 < lineNoCr && (input.charCodeAt(fencePos) === 96 || input.charCodeAt(fencePos) === 126)) {
			const fenceChar = input.charCodeAt(fencePos);
			let fenceLen = 0;
			while (fencePos + fenceLen < lineNoCr && input.charCodeAt(fencePos + fenceLen) === fenceChar) {
				fenceLen += 1;
			}
			if (fenceLen >= 3) {
				const infoStart = fencePos + fenceLen;
				const infoValid = fenceChar === 126 || !input.slice(infoStart, lineNoCr).includes("`");
				if (infoValid) {
					let langStart = infoStart;
					while (langStart < lineNoCr && input.charCodeAt(langStart) === 32) langStart += 1;
					let langEnd = langStart;
					while (langEnd < lineNoCr) {
						const c = input.charCodeAt(langEnd);
						if (isAsciiAlnumCode(c) || c === 95 || c === 43 || c === 35 || c === 46 || c === 45) {
							langEnd += 1;
						} else {
							break;
						}
					}
					const rawLang = input.slice(langStart, langEnd);
					const bodyStart = lineEnd < len ? lineEnd + 1 : lineEnd;
					let scan = bodyStart;
					let closeSpan: [number, number] | null = null;
					while (scan <= len) {
						const cEndNl = input.indexOf("\n", scan);
						const cEnd = cEndNl === -1 ? len : cEndNl;
						const cNoCr = cEnd > scan && input.charCodeAt(cEnd - 1) === 13 ? cEnd - 1 : cEnd;
						let cSpaces = 0;
						while (scan + cSpaces < cNoCr && cSpaces < 3 && input.charCodeAt(scan + cSpaces) === 32) {
							cSpaces += 1;
						}
						const cPos = scan + cSpaces;
						let cLen = 0;
						while (cPos + cLen < cNoCr && input.charCodeAt(cPos + cLen) === fenceChar) cLen += 1;
						if (cLen >= fenceLen && /^[ \t]*$/.test(input.slice(cPos + cLen, cNoCr))) {
							closeSpan = [scan, cPos + cLen];
							break;
						}
						if (cEnd === len) break;
						scan = cEnd + 1;
					}
					if (closeSpan) {
						const [bodyEnd, closeEnd] = closeSpan;
						out += fn(
							input.slice(lineStart, closeEnd),
							rawLang,
							input.slice(bodyStart, bodyEnd),
							input.slice(closeEnd),
						);
						lineStart = closeEnd;
						continue;
					}
				}
			}
		}
		const nextStart = lineEnd < len ? lineEnd + 1 : len;
		out += input.slice(lineStart, nextStart);
		lineStart = nextStart;
	}
	return out;
}

function injectRichCodeCopyButtonsFallback(markdown: string, isFa: boolean): string {
	if (!markdown) return "";
	return transformFencedCodeBlocks(markdown, (full, rawLang, codeBody, restAfter) => {
		if (restAfter.trimStart().startsWith("<tg-button-row")) return full;
		const trimmed = codeBody.trim();
		if (!trimmed) return full;
		const info = detectCodeLanguageAndLabel(trimmed, rawLang, isFa);
		const effectiveLang = rawLang || (info.lang !== "code" ? info.lang : "");
		const bodyNoNl = codeBody.endsWith("\n") ? codeBody.slice(0, -1) : codeBody;
		const cleanBlock = `\`\`\`${effectiveLang}\n${bodyNoNl}\n\`\`\``;
		if (!info.cleanCopyText || charCount(info.cleanCopyText) > MAX_TELEGRAM_COPY_TEXT_LENGTH) {
			return cleanBlock;
		}
		return `${cleanBlock}\n\n<tg-button-row><tg-button type="copy_text" text="${escapeHtmlAttrFallback(info.cleanCopyText)}">${escapeHtmlFallback(info.copyLabel)}</tg-button></tg-button-row>\n`;
	});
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
						if (j > contentStart && !(j + 1 < len && input.charCodeAt(j + 1) === 42)) {
							found = j;
						}
						break;
					}
					j += 1;
				}
				if (found !== -1) {
					out += `${input.slice(lastCopy, i)}${openTag}${input.slice(contentStart, found)}${closeTag}`;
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

function replaceUnderscoreDelim(
	input: string,
	delim: string,
	allowNewline: boolean,
	openTag: string,
	closeTag: string,
): string {
	const dLen = delim.length;
	const len = input.length;
	let out = "";
	let lastCopy = 0;
	let i = 0;
	while (i < len) {
		const atStartOrWs = i === 0 || /\s/.test(input[i - 1] ?? "");
		if (atStartOrWs && input.startsWith(delim, i)) {
			const contentStart = i + dLen;
			let j = contentStart;
			let valid = true;
			let found = -1;
			while (j < len) {
				if (!allowNewline && input.charCodeAt(j) === 10) {
					valid = false;
					break;
				}
				if (input.startsWith(delim, j)) {
					const afterPos = j + dLen;
					const boundaryOk =
						afterPos >= len || /[\s.,!?]/.test(input[afterPos] ?? " ");
					if (j > contentStart && boundaryOk) found = j;
					break;
				}
				if (input.charCodeAt(j) === 95) {
					valid = false;
					break;
				}
				j += 1;
			}
			if (valid && found !== -1) {
				out += `${input.slice(lastCopy, i)}${openTag}${input.slice(contentStart, found)}${closeTag}`;
				i = found + dLen;
				lastCopy = i;
				continue;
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
							if (
								j > contentStart &&
								prevEnd !== 95 &&
								prevEnd !== 32 &&
								prevEnd !== 13 &&
								prevEnd !== 10 &&
								!nextIsUs
							) {
								found = j;
							}
							break;
						}
						j += 1;
					}
					if (found !== -1) {
						out += `${input.slice(lastCopy, i)}${openTag}${input.slice(contentStart, found)}${closeTag}`;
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
					out += `${input.slice(lastCopy, i)}${openTag}${input.slice(contentStart, end)}${closeTag}`;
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

function stripHtmlExceptMark(input: string): string {
	const len = input.length;
	let out = "";
	let last = 0;
	let i = 0;
	while (i < len) {
		const start = input.indexOf("<", i);
		if (start === -1) break;
		const next = start + 1 < len ? input.charCodeAt(start + 1) : 0;
		if (isAsciiAlphaCode(next) || next === 47) {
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
			const safeUrl = sanitizeUrlFallback(rawUrl);
			if (!safeUrl) return full;
			return `${stash(`<a href="${escapeHtmlAttrFallback(safeUrl)}">`)}${label}</a>`;
		});
	}
	if (inner.includes("==")) inner = inner.replace(HIGHLIGHT_MD_RE, "<mark>$1</mark>");
	if (inner.includes("***")) inner = inner.replace(BOLD_ITALIC_STAR_RE, "<b><i>$1</i></b>");
	if (inner.includes("**")) inner = inner.replace(CELL_BOLD_RE, "<b>$1</b>");
	if (inner.includes("*")) inner = replaceStarItalicWith(inner, "<i>", "</i>");
	if (inner.includes("_")) inner = replaceUnderscoreItalicWith(inner, "<i>", "</i>");
	if (inner.includes("~~")) inner = replaceStrikethroughWith(inner, "<s>", "</s>");
	return restorePlaceholders(inner, "RBLK", stashed);
}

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
	if (inner.includes("<")) inner = stripHtmlExceptMark(inner);
	if (inner.includes("](")) inner = inner.replace(MD_LINK_ANY_RE, "$1");
	if (inner.includes("==")) inner = inner.replace(HIGHLIGHT_MD_RE, "<mark>$1</mark>");
	if (inner.includes("***")) inner = inner.replace(BOLD_ITALIC_STAR_RE, "$1");
	if (inner.includes("**")) inner = inner.replace(CELL_BOLD_RE, "$1");
	if (inner.includes("*")) inner = replaceStarItalicWith(inner, "", "");
	if (inner.includes("_")) inner = replaceUnderscoreItalicWith(inner, "", "");
	if (inner.includes("~~")) inner = replaceStrikethroughWith(inner, "", "");
	return restorePlaceholders(inner, "RFTR", stashed);
}

function normalizeAsideInlineMarkdown(md: string): string {
	if (!HAS_ASIDE_RE.test(md) && !HAS_FOOTER_RE.test(md)) return md;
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
				out += `${input.slice(lastCopy, i)}${PH_OPEN}RHCODE${htmlCode.length}${PH_CLOSE}`;
				htmlCode.push(input.slice(i, matched.fullEnd));
				i = matched.fullEnd;
				lastCopy = matched.fullEnd;
				continue;
			}
		}
		i += 1;
	}
	if (htmlCode.length === 0) return repairUnclosedMarkdownCore(input);
	return restorePlaceholders(repairUnclosedMarkdownCore(out + input.slice(lastCopy)), "RHCODE", htmlCode);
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
		if (isAsciiAlnumCode(c) || c === 95 || c === 45) i += 1;
		else break;
	}
	if (i === nameStart) return null;
	const nameEnd = i;
	let isSelfClosing = false;
	let tagEnd = -1;
	while (i < len) {
		if (text.charCodeAt(i) === 62) {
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
		if (/<(?:source|citation)/i.test(cleaned)) {
			const formatSource = (_m: string, url: string, title: string | undefined, inner: string) => {
				const linkText = title?.trim() || inner.trim() || formatDomainName(url);
				return ` [▸ ${linkText}](${url}) `;
			};
			cleaned = cleaned
				.replace(XML_SOURCE_HREF_RE, formatSource)
				.replace(XML_SOURCE_URL_RE, formatSource)
				.replace(XML_CITATION_URL_RE, (_m, url: string, inner: string) => {
					const linkText = inner.trim() || formatDomainName(url);
					return ` [▸ ${linkText}](${url}) `;
				});
		}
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
			if (isInlineParenWrapped(masked, offset, offset + full.length)) return `\`${full}\``;
			const cleanSum = (rawSum ?? "").trim();
			const content = (rawBody ?? "").trim();
			if (!cleanSum || ROBOTIC_SUMMARY_RE.test(cleanSum)) return content;
			return `<b>${cleanSum}</b>\n\n${content}`;
		},
	);
	return changed ? restorePlaceholders(replaced, "RCODE", spans) : raw;
}

function detailsFallbackHeader(isFa: boolean): string {
	return isFa ? "نمایش پاسخ کامل" : "Expand for full answer";
}

function extractMarkdownHeading(processed: string): string | null {
	const first = processed
		.split("\n")
		.find((l) => l.trim().length > 0)
		?.trim();
	if (!first) return null;
	const m = H1_3_LINE_RE.exec(first);
	if (!m?.[1]) return null;
	const collapsed = m[1].replace(/[*_`~]/g, "").trim().replace(/\s+/g, " ");
	return collapsed || null;
}

function formatSmartTelegramRichMarkdownFallback(
	text: string,
	isFa: boolean,
	noCollapse: boolean,
	minCollapse: number,
	injectCopy: boolean,
): string {
	const rawTrimmed = text.trim();
	if (!rawTrimmed) return "";
	if (rawTrimmed.length <= minCollapse && !HAS_PLAIN_MARKUP_TRIGGER_RE.test(rawTrimmed)) {
		return scrubLeakedInternals(rawTrimmed, isFa);
	}
	const neutralized = neutralizeInlineCodeTgButtons(text);
	const cleanedXml = cleanRawXmlTags(neutralized);
	const scrubbed = scrubLeakedInternals(cleanedXml, isFa);
	const noThinking = stripTgThinkingOutsideCode(scrubbed);
	const repaired = repairUnclosedMarkdownSafe(noThinking);
	const normalizedCb = normalizeFakeCheckboxesOutsideCode(repaired);
	const safeTags = sanitizeMalformedRichTagsOutsideCode(normalizedCb);
	const cleanedInput = sanitizeMarkdownLinksFallback(safeTags).trim();
	if (!cleanedInput) return "";

	if (hasRealDetailsBlock(cleanedInput)) {
		const { masked, spans } = maskCodeSpansAndFences(cleanedInput);
		const replaced = masked.replace(
			DETAILS_BLOCK_RE,
			(
				full,
				openAttr: string | undefined,
				rawSum: string | undefined,
				rawBody: string | undefined,
				offset: number,
			) => {
				if (isInlineParenWrapped(masked, offset, offset + full.length)) return `\`${full}\``;
				const open = openAttr ? " open" : "";
				const sum = (rawSum ?? "").trim() || (isFa ? "جزئیات" : "Details");
				const body = (rawBody ?? "").trim();
				return `<details${open}>\n<summary>${sum}</summary>\n\n${body}\n</details>`;
			},
		);
		let normalized = restorePlaceholders(replaced, "RCODE", spans);
		if (injectCopy) normalized = injectRichCodeCopyButtonsFallback(normalized, isFa);
		if (normalized.includes("++")) normalized = replaceRichUnderline(normalized);
		const finalized = normalizeAsideInlineMarkdown(preserveRichMarkdownLineBreaksFallback(normalized));
		return enforceMaxButtonsPerRow(normalizeTgEmojiAttrs(finalized));
	}

	const codeBlocks: Array<[string, string]> = [];
	let processed = transformFencedCodeBlocks(cleanedInput, (full, rawLang, codeBody, restAfter) => {
		if (restAfter.trimStart().startsWith("<tg-button-row")) return full;
		let finalBlock = full;
		const trimmedBody = codeBody.trim();
		const detected =
			trimmedBody && (!rawLang || injectCopy)
				? detectCodeLanguageAndLabel(trimmedBody, rawLang, isFa)
				: null;
		if (!rawLang && detected && detected.lang && detected.lang !== "code") {
			const bodyNoNl = codeBody.endsWith("\n") ? codeBody.slice(0, -1) : codeBody;
			const trimmedFull = full.replace(/^ +/, "");
			const fenceCh = trimmedFull[0] ?? "`";
			let fenceLen = 0;
			while (fenceLen < trimmedFull.length && trimmedFull[fenceLen] === fenceCh) fenceLen += 1;
			const fenceStr = fenceCh.repeat(Math.max(fenceLen, 3));
			finalBlock = `${fenceStr}${detected.lang}\n${bodyNoNl}\n${fenceStr}`;
		}
		if (
			injectCopy &&
			detected &&
			detected.cleanCopyText &&
			charCount(detected.cleanCopyText) <= MAX_TELEGRAM_COPY_TEXT_LENGTH
		) {
			finalBlock += `\n\n<tg-button-row><tg-button type="copy_text" text="${escapeHtmlAttrFallback(detected.cleanCopyText)}">${escapeHtmlFallback(detected.copyLabel)}</tg-button></tg-button-row>`;
		}
		const ph = `___CODE_BLOCK_${codeBlocks.length}___`;
		codeBlocks.push([ph, finalBlock]);
		return ph;
	});

	let standaloneShellButtonRow = "";
	if (injectCopy && codeBlocks.length === 0 && !HAS_TG_BTN_RE.test(processed)) {
		const btns = extractShellCopyItems(processed, isFa)
			.filter((it) => it.cleanCopyText && charCount(it.cleanCopyText) <= MAX_TELEGRAM_COPY_TEXT_LENGTH)
			.slice(0, 2)
			.map(
				(it) =>
					`<tg-button type="copy_text" text="${escapeHtmlAttrFallback(it.cleanCopyText)}">${escapeHtmlFallback(it.copyLabel)}</tg-button>`,
			)
			.join("");
		if (btns) standaloneShellButtonRow = `\n\n<tg-button-row>${btns}</tg-button-row>`;
	}

	if (processed.includes("++")) processed = replaceRichUnderline(processed);

	const tables: Array<[string, string]> = [];
	if (processed.includes("|")) {
		processed = processed.replace(RICH_TABLE_BLOCK_RE, (m) => {
			const ph = `___TABLE_BLOCK_${tables.length}___`;
			tables.push([ph, m.trim()]);
			return ph;
		});
	}

	processed = preserveRichMarkdownLineBreaksFallback(processed);

	const restoreAll = (s: string): string => {
		if ((codeBlocks.length === 0 && tables.length === 0) || !s.includes("___")) return s;
		return s.replace(/___(CODE|TABLE)_BLOCK_(\d+)___/g, (full, kind: string, num: string) => {
			const idx = Number(num);
			return (kind === "CODE" ? codeBlocks[idx]?.[1] : tables[idx]?.[1]) ?? full;
		});
	};

	if (noCollapse) {
		if (standaloneShellButtonRow) processed += standaloneShellButtonRow;
		return enforceMaxButtonsPerRow(normalizeTgEmojiAttrs(normalizeAsideInlineMarkdown(restoreAll(processed))));
	}

	let visibleLen = charCount(processed);
	for (const [ph, block] of codeBlocks) visibleLen += charCount(block) - ph.length;
	for (const [ph, block] of tables) visibleLen += charCount(block) - ph.length;
	if (visibleLen <= minCollapse) {
		if (standaloneShellButtonRow) processed += standaloneShellButtonRow;
		return enforceMaxButtonsPerRow(normalizeTgEmojiAttrs(normalizeAsideInlineMarkdown(restoreAll(processed))));
	}

	const headingTitle = extractMarkdownHeading(processed);
	const header = headingTitle ?? detailsFallbackHeader(isFa);
	const rawBody = headingTitle
		? processed.replace(LEADING_H1_3_STRIP_RE, "").trim()
		: processed.trim();
	const result = rawBody
		? `<details>\n<summary>${escapeHtmlFallback(header)}</summary>\n\n${rawBody}${standaloneShellButtonRow}\n</details>`
		: header && minCollapse === 0
			? `<details>\n<summary>${escapeHtmlFallback(detailsFallbackHeader(isFa))}</summary>\n\n### ${header}${standaloneShellButtonRow}\n</details>`
			: header
				? `### ${header}${standaloneShellButtonRow}`
				: `${rawBody}${standaloneShellButtonRow}`;

	return enforceMaxButtonsPerRow(normalizeTgEmojiAttrs(normalizeAsideInlineMarkdown(restoreAll(result))));
}

function prettifyLatexFallback(tex: string): string {
	if (!tex.includes("\\")) return tex.trim();
	let s = tex.replace(/\\([A-Za-z]+)/g, (full, cmd: string, offset: number) => {
		const after = tex[offset + full.length];
		if (after && /[\p{L}\p{N}_]/u.test(after)) return full;
		return LATEX_SYMBOLS[cmd] ?? full;
	});
	if (s.includes("\\sqrt{")) s = s.replace(SQRT_RE, "√($1)");
	if (s.includes("\\frac{")) s = s.replace(FRAC_RE, "($1)/($2)");
	return s.trim();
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
			if (prev !== 36 && prev !== 92 && next !== 36 && next !== 0) {
				let digitLen = 0;
				while (i + 1 + digitLen < len && isAsciiDigitCode(input.charCodeAt(i + 1 + digitLen))) {
					digitLen += 1;
				}
				const afterDigits = i + 1 + digitLen < len ? input.charCodeAt(i + 1 + digitLen) : 0;
				const isCurrency = digitLen > 0 && (afterDigits === 0 || !isAsciiIdentCharCode(afterDigits));
				if (!isCurrency) {
					let j = i + 1;
					let close = -1;
					while (j < len) {
						const ch = input.charCodeAt(j);
						if (ch === 10 || ch === 13) break;
						if (
							ch === 36 &&
							j > i + 1 &&
							!isWhitespaceCharCode(input.charCodeAt(j - 1)) &&
							(j + 1 >= len || input.charCodeAt(j + 1) !== 36)
						) {
							close = j;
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
			colWidths[c] = Math.max(colWidths[c] ?? 0, Math.min(charCount(r[c] ?? ""), 32));
		}
	}
	const lines: string[] = [];
	for (let rowIdx = 0; rowIdx < rows.length; rowIdx += 1) {
		const r = rows[rowIdx] ?? [];
		const padded: string[] = [];
		for (let c = 0; c < colCount; c += 1) {
			const cell = r[c] ?? "";
			const w = colWidths[c] ?? 0;
			const clen = charCount(cell);
			padded.push(clen < w ? `${cell}${" ".repeat(w - clen)}` : cell);
		}
		lines.push(padded.join(" │ ").trimEnd());
		if (rowIdx === 0 && rows.length > 1) {
			lines.push(colWidths.map((w) => "─".repeat(Math.max(w, 1))).join("─┼─"));
		}
	}
	return `<pre><code>${escapeHtmlFallback(lines.join("\n"))}</code></pre>`;
}

function isExistingHtmlEntity(s: string, start: number): number {
	if (s.charCodeAt(start) !== 38 /* & */) return 0;
	const limit = Math.min(s.length, start + 12);
	const semi = s.indexOf(";", start + 1);
	if (semi === -1 || semi >= limit) return 0;
	const body = s.slice(start + 1, semi);
	if (body === "amp" || body === "lt" || body === "gt" || body === "quot" || body === "apos") {
		return semi - start + 1;
	}
	if (/^#(?:\d+|[xX][0-9a-fA-F]+)$/.test(body)) return semi - start + 1;
	return 0;
}

function sanitizeStashedInnerHtml(inner: string): string {
	if (!inner.includes("<") && !inner.includes(">") && !inner.includes("&")) return inner;
	const len = inner.length;
	let out = "";
	const aStack: boolean[] = [];
	let i = 0;
	while (i < len) {
		const ch = inner[i]!;
		if (ch === "<") {
			const tagEnd = inner.indexOf(">", i + 1);
			if (tagEnd !== -1) {
				const rawInside = inner.slice(i + 1, tagEnd).trim();
				const isClosing = rawInside.startsWith("/");
				const nameSrc = (isClosing ? rawInside.slice(1) : rawInside).trimStart();
				const nameMatch = /^[a-zA-Z0-9-]*/.exec(nameSrc);
				const tagName = nameMatch?.[0] ?? "";
				const attrs = nameSrc.slice(tagName.length);
				const lower = tagName.toLowerCase();
				if (isClosing) {
					if (lower === "a") {
						const kept = aStack.pop();
						if (kept === undefined) {
							out += "&lt;";
							i += 1;
							continue;
						}
						if (kept) out += "</a>";
						i = tagEnd + 1;
						continue;
					}
					if (lower === "b" || lower === "strong") {
						out += "</b>";
						i = tagEnd + 1;
						continue;
					}
					if (lower === "i" || lower === "em") {
						out += "</i>";
						i = tagEnd + 1;
						continue;
					}
					if (lower === "u" || lower === "ins") {
						out += "</u>";
						i = tagEnd + 1;
						continue;
					}
					if (lower === "s" || lower === "strike" || lower === "del") {
						out += "</s>";
						i = tagEnd + 1;
						continue;
					}
					if (lower === "code" || lower === "tg-spoiler" || lower === "tg-emoji") {
						out += `</${lower}>`;
						i = tagEnd + 1;
						continue;
					}
				} else if (tagName) {
					if (lower === "a") {
						const rawHref = readTagAttr(attrs, "href");
						const safe = rawHref ? sanitizeUrlFallback(decodeHtmlEntitiesLoop(rawHref)) : null;
						if (safe) {
							out += `<a href="${escapeHtmlAttrFallback(safe)}">`;
							aStack.push(true);
						} else {
							aStack.push(false);
						}
						i = tagEnd + 1;
						continue;
					}
					if (lower === "tg-emoji") {
						const eid = readTagAttr(attrs, "emoji-id") ?? readTagAttr(attrs, "id");
						if (eid !== null) {
							out += `<tg-emoji emoji-id="${escapeHtmlAttrFallback(eid)}">`;
							i = tagEnd + 1;
							continue;
						}
					}
					if (!attrs.trim()) {
						if (lower === "b" || lower === "strong") {
							out += "<b>";
							i = tagEnd + 1;
							continue;
						}
						if (lower === "i" || lower === "em") {
							out += "<i>";
							i = tagEnd + 1;
							continue;
						}
						if (lower === "u" || lower === "ins") {
							out += "<u>";
							i = tagEnd + 1;
							continue;
						}
						if (lower === "s" || lower === "strike" || lower === "del") {
							out += "<s>";
							i = tagEnd + 1;
							continue;
						}
						if (lower === "code" || lower === "tg-spoiler") {
							out += `<${lower}>`;
							i = tagEnd + 1;
							continue;
						}
					}
				}
			}
			out += "&lt;";
			i += 1;
		} else if (ch === ">") {
			out += "&gt;";
			i += 1;
		} else if (ch === "&") {
			const entLen = isExistingHtmlEntity(inner, i);
			if (entLen > 0) {
				out += inner.slice(i, i + entLen);
				i += entLen;
			} else {
				out += "&amp;";
				i += 1;
			}
		} else {
			out += ch;
			i += 1;
		}
	}
	return out;
}

const ALLOWED_TG_HTML_TAGS = new Map<string, string>([
	["b", "b"],
	["strong", "b"],
	["i", "i"],
	["em", "i"],
	["u", "u"],
	["ins", "u"],
	["s", "s"],
	["strike", "s"],
	["del", "s"],
	["span", "span"],
	["tg-spoiler", "tg-spoiler"],
	["tg-emoji", "tg-emoji"],
	["a", "a"],
	["code", "code"],
	["pre", "pre"],
	["blockquote", "blockquote"],
]);

function repairTelegramHtmlFallback(html: string): string {
	if (!html || !html.includes("<")) return html;
	const len = html.length;
	const stack: string[] = [];
	let out = "";
	let modified = false;
	let lastIdx = 0;
	let i = 0;
	while (i < len) {
		if (html.charCodeAt(i) !== 60 /* < */) {
			i += 1;
			continue;
		}
		const tagStart = i;
		i += 1;
		const isClosing = i < len && html.charCodeAt(i) === 47;
		if (isClosing) i += 1;
		const nameStart = i;
		if (nameStart >= len || !isAsciiAlphaCode(html.charCodeAt(nameStart))) {
			i = tagStart + 1;
			continue;
		}
		while (i < len) {
			const c = html.charCodeAt(i);
			if (isAsciiAlnumCode(c) || c === 95 || c === 45) i += 1;
			else break;
		}
		const nameEnd = i;
		if (i >= len || (html.charCodeAt(i) !== 62 && html.charCodeAt(i) !== 47 && !isAttrWs(html.charCodeAt(i)))) {
			i = tagStart + 1;
			continue;
		}
		let isSelfClosing = false;
		let tagFound = false;
		while (i < len) {
			const c = html.charCodeAt(i);
			if (c === 60) break;
			if (c === 62) {
				let prev = i - 1;
				while (prev >= nameEnd && isAttrWs(html.charCodeAt(prev))) prev -= 1;
				if (html.charCodeAt(prev) === 47) isSelfClosing = true;
				tagFound = true;
				i += 1;
				break;
			}
			i += 1;
		}
		if (!tagFound) {
			i = tagStart + 1;
			continue;
		}
		const tagName = ALLOWED_TG_HTML_TAGS.get(html.slice(nameStart, nameEnd).toLowerCase());
		if (!tagName || isSelfClosing) {
			modified = true;
			out += html.slice(lastIdx, tagStart);
			lastIdx = i;
			continue;
		}
		if (isClosing) {
			const pos = stack.lastIndexOf(tagName);
			if (pos !== -1) {
				const exactTop =
					stack.length === pos + 1 &&
					i - tagStart === tagName.length + 3 &&
					html.slice(tagStart + 2, i - 1) === tagName;
				if (exactTop) {
					stack.pop();
				} else {
					modified = true;
					out += html.slice(lastIdx, tagStart);
					lastIdx = i;
					while (stack.length > pos + 1) out += `</${stack.pop()}>`;
					stack.pop();
					out += `</${tagName}>`;
				}
			} else {
				modified = true;
				out += html.slice(lastIdx, tagStart);
				lastIdx = i;
			}
		} else {
			stack.push(tagName);
		}
	}
	if (stack.length > 0) {
		modified = true;
		out += html.slice(lastIdx);
		while (stack.length > 0) out += `</${stack.pop()}>`;
		return out;
	}
	return modified ? out + html.slice(lastIdx) : html;
}

function replaceHtmlHeadings(input: string, fn: (level: string, text: string) => string): string {
	let out = input;
	for (const level of ["1", "2", "3", "4", "5", "6"]) {
		const openPrefix = `<h${level}`;
		const closeTag = `</h${level}>`;
		let searchFrom = 0;
		while (searchFrom < out.length) {
			const start = findAsciiCaseInsensitive(out, openPrefix, searchFrom);
			if (start === -1) break;
			const after = start + openPrefix.length;
			const nb = after < out.length ? out.charCodeAt(after) : 0;
			if (nb !== 62 && nb !== 32 && nb !== 9 && nb !== 13 && nb !== 10) {
				searchFrom = after;
				continue;
			}
			const gt = out.indexOf(">", after);
			if (gt === -1) {
				searchFrom = after;
				continue;
			}
			const contentStart = gt + 1;
			const closeIdx = findAsciiCaseInsensitive(out, closeTag, contentStart);
			if (closeIdx === -1) {
				searchFrom = contentStart;
				continue;
			}
			const tagEnd = closeIdx + closeTag.length;
			const rep = fn(level, out.slice(contentStart, closeIdx).trim());
			out = out.slice(0, start) + rep + out.slice(tagEnd);
			searchFrom = start + rep.length;
		}
	}
	return out;
}

function stashHtmlFormattingTags(
	input: string,
	isFa: boolean,
	stash: (html: string) => string,
): string {
	let out = input;
	if (/<pre/i.test(out)) {
		out = out.replace(HTML_PRE_RE, (_m, cls: string | undefined, rawInner: string) => {
			const inner = rawInner.replace(HTML_CODE_TAG_STRIP_RE, "");
			const langAttr = cls ? ` class="${escapeHtmlFallback(cls)}"` : "";
			return stash(`<pre><code${langAttr}>${escapeHtmlFallback(inner)}</code></pre>`);
		});
	}
	if (/<code/i.test(out)) {
		out = out.replace(HTML_CODE_RE, (_m, inner: string) => stash(`<code>${escapeHtmlFallback(inner)}</code>`));
	}
	if (HAS_TG_BTN_RE.test(out) && /<\/tg-button>/i.test(out)) {
		out = out.replace(HTML_TG_BUTTON_RE, (_m, attrs: string, label: string) => {
			const rawUrl = readTagAttr(attrs, "url") ?? readTagAttr(attrs, "href");
			if (!rawUrl) return "";
			const safeUrl = sanitizeUrlFallback(decodeHtmlEntitiesLoop(rawUrl));
			if (!safeUrl) return "";
			const cleanLabel = escapeHtmlFallback(label.replace(HTML_TAG_STRIP_RE, "").trim());
			return stash(`<a href="${escapeHtmlAttrFallback(safeUrl)}">▸ ${cleanLabel}</a>`);
		});
		out = out.replace(HTML_TG_BUTTON_ROW_TAG_RE, "");
	}

	out = scrubLeakedInternals(cleanRawXmlTags(out), isFa);

	if (HAS_TG_THINKING_RE.test(out)) {
		const label = isFa ? "تفکر مدل" : "Reasoning";
		out = out
			.replace(TG_THINKING_CLOSED_RE, (_m, body: string) => `<blockquote expandable>◈ <b>${label}</b>\n${body.trim()}</blockquote>`)
			.replace(TG_THINKING_OPEN_RE, (_m, body: string) => `<blockquote expandable>◈ <b>${label}</b>\n${body.trim()}</blockquote>`);
	}
	if (!out.includes("<")) return out;

	if (HAS_ASIDE_RE.test(out)) {
		out = out.replace(HTML_ASIDE_RE, (_m, rawInner: string) => {
			let normalized = normalizeInlineBlockMarkdown(rawInner);
			if (HAS_MARK_RE.test(normalized)) normalized = normalized.replace(HTML_MARK_RE, "<b><u>$1</u></b>");
			const inner = normalized.replace(HTML_CITE_RE, (_c, citeRaw: string) => {
				const t = citeRaw.trim();
				return t ? `\n— <i>${t}</i>` : "";
			});
			return `<blockquote>${inner.trim()}</blockquote>`;
		});
	}
	if (/<blockquote/i.test(out)) {
		out = out.replace(HTML_BLOCKQUOTE_RE, (_m, exp: string | undefined, inner: string) =>
			stash(`<blockquote${exp ? " expandable" : ""}>${sanitizeStashedInnerHtml(inner)}</blockquote>`),
		);
	}
	if (/<a/i.test(out)) {
		out = out.replace(HTML_ANCHOR_RE, (_m, href: string, inner: string) => {
			const text = sanitizeStashedInnerHtml(inner);
			const safeUrl = sanitizeUrlFallback(decodeHtmlEntitiesLoop(href));
			return safeUrl ? stash(`<a href="${escapeHtmlAttrFallback(safeUrl)}">${text}</a>`) : text;
		});
	}
	if (HAS_TG_EMOJI_RE.test(out)) {
		out = out.replace(HTML_TG_EMOJI_RE, (_m, eid: string, inner: string) =>
			stash(`<tg-emoji emoji-id="${escapeHtmlAttrFallback(eid)}">${sanitizeStashedInnerHtml(inner)}</tg-emoji>`),
		);
	}
	if (/<tg-spoiler/i.test(out)) {
		out = out.replace(HTML_SPOILER_RE, (_m, inner: string) =>
			stash(`<tg-spoiler>${sanitizeStashedInnerHtml(inner)}</tg-spoiler>`),
		);
	}

	const wraps: ReadonlyArray<readonly [RegExp, RegExp, string, string]> = [
		[/<b/i, HTML_B_RE, "<b>", "</b>"],
		[/<strong/i, HTML_STRONG_RE, "<b>", "</b>"],
		[/<i/i, HTML_I_RE, "<i>", "</i>"],
		[/<em/i, HTML_EM_RE, "<i>", "</i>"],
		[/<u/i, HTML_U_RE, "<u>", "</u>"],
		[/<ins/i, HTML_INS_RE, "<u>", "</u>"],
		[/<s/i, HTML_S_RE, "<s>", "</s>"],
		[/<strike/i, HTML_STRIKE_RE, "<s>", "</s>"],
		[/<del/i, HTML_DEL_RE, "<s>", "</s>"],
		[/<mark/i, HTML_MARK_RE, "<b><u>", "</u></b>"],
	];
	for (const [check, re, openTag, closeTag] of wraps) {
		if (check.test(out)) {
			out = out.replace(re, (_m, inner: string) => stash(`${openTag}${sanitizeStashedInnerHtml(inner)}${closeTag}`));
		}
	}
	if (/<kbd/i.test(out)) out = out.replace(HTML_KBD_RE, (_m, inner: string) => stash(`<code>[${escapeHtmlFallback(inner)}]</code>`));
	if (/<sup/i.test(out)) out = out.replace(HTML_SUP_RE, (_m, inner: string) => stash(`<code>^${escapeHtmlFallback(inner)}</code>`));
	if (/<sub/i.test(out)) out = out.replace(HTML_SUB_RE, (_m, inner: string) => stash(`<code>_${escapeHtmlFallback(inner)}</code>`));
	if (/<br/i.test(out)) out = out.replace(HTML_BR_RE, "\n");
	if (/<hr/i.test(out)) out = out.replace(HTML_HR_RE, "\n───────────────\n");
	if (/<h/i.test(out)) {
		out = replaceHtmlHeadings(out, (level, text) => {
			const badge = level === "1" ? "◆" : level === "2" ? "◇" : "•";
			return stash(`<b>${badge} ${sanitizeStashedInnerHtml(text)}</b>\n`);
		});
	}
	if (/<p/i.test(out)) out = out.replace(HTML_P_RE, "$1\n\n");
	if (/<http/i.test(out)) {
		out = out.replace(HTML_AUTOLINK_RE, (_m, url: string) => {
			const safe = sanitizeUrlFallback(url);
			return safe
				? stash(`<a href="${escapeHtmlAttrFallback(safe)}">${escapeHtmlFallback(safe)}</a>`)
				: escapeHtmlFallback(url);
		});
	}
	return out;
}

function formatQuoteLinesHtml(lines: readonly string[], expandable: boolean): string {
	if (lines.length === 0) return "";
	const tagOpen = expandable ? "<blockquote expandable>" : "<blockquote>";
	const am = QUOTE_ALERT_FIRST_LINE_RE.exec(lines[0] ?? "");
	if (am) {
		const badge = calloutBadgeHtml((am[1] ?? "").toUpperCase());
		const inlineText = (am[2] ?? "").trim().replace(LEADING_EMPH_RE, "");
		const bodyTrimmed = lines.slice(1).join("\n").trim();
		const content =
			inlineText && bodyTrimmed
				? `<b>${badge}: ${inlineText}</b>\n${bodyTrimmed}`
				: inlineText
					? `<b>${badge}:</b> ${inlineText}`
					: bodyTrimmed
						? `<b>${badge}</b>\n${bodyTrimmed}`
						: `<b>${badge}</b>`;
		return `\n${tagOpen}${content}</blockquote>\n`;
	}
	return `\n${tagOpen}${lines.join("\n")}</blockquote>\n`;
}

function restoreTgTokens(input: string, tokens: readonly string[]): string {
	if (tokens.length === 0) return input;
	let out = input;
	for (let pass = 0; pass < 5; pass += 1) {
		if (!out.includes("___TG_TOKEN_")) break;
		const next = out.replace(/___TG_TOKEN_(\d+)___/g, (_m, num: string) => tokens[Number(num)] ?? "");
		if (next === out) break;
		out = next;
	}
	return out;
}

function mdToTelegramHtmlFallback(md: string, isFa: boolean): string {
	if (!md) return "";
	const tokens: string[] = [];
	const stash = (val: string): string => {
		const idx = tokens.length;
		tokens.push(val);
		return `___TG_TOKEN_${idx}___`;
	};

	let out = repairUnclosedMarkdownSafe(md);

	// 2a. Fenced code blocks
	if (out.includes("```") || out.includes("~~~")) {
		out = transformFencedCodeBlocks(out, (_full, lang, code) => {
			const effectiveLang = lang || detectCodeLanguageAndLabel(code, "", isFa).lang;
			const langAttr =
				effectiveLang && effectiveLang !== "code"
					? ` class="language-${escapeHtmlFallback(effectiveLang)}"`
					: "";
			const body = code.endsWith("\n") ? code.slice(0, -1) : code;
			return stash(`<pre><code${langAttr}>${escapeHtmlFallback(body)}</code></pre>`);
		});
	}

	// 2a-bis. Pipe tables
	if (out.includes("|")) {
		out = out.replace(HTML_TABLE_BLOCK_RE, (m) => stash(formatMarkdownTableToMonospaceHtmlFallback(m)));
	}

	// 2b. Inline code (respecting HTML <code>/<pre>)
	if (out.includes("`")) {
		const hasHtmlCode = HAS_CODE_OR_PRE_RE.test(out);
		const len = out.length;
		let buf = "";
		let last = 0;
		let i = 0;
		while (i < len) {
			if (hasHtmlCode && out.charCodeAt(i) === 60) {
				const matched =
					scanHtmlProtectedTag(out, i, "<code", "</code>") ??
					scanHtmlProtectedTag(out, i, "<pre", "</pre>");
				if (matched) {
					i = matched.fullEnd;
					continue;
				}
			}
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
			i += 1;
		}
		if (last > 0) out = buf + out.slice(last);
	}

	// 2b-math. LaTeX display & inline math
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

	// 2c-5. HTML/XML tag stashing
	if (out.includes("<")) {
		out = stashHtmlFormattingTags(out, isFa, stash);
	} else {
		out = scrubLeakedInternals(out, isFa);
	}

	// 5a. Sanitize markdown links & images
	if (out.includes("](")) out = sanitizeMarkdownLinksFallback(out);

	// 5b. Stash markdown images
	if (out.includes("![")) {
		const defaultImgLabel = isFa ? "تصویر" : "Image";
		out = out
			.replace(MD_IMG_HTTP_RE, (_m, alt: string, url: string) => {
				const label = alt.trim() || defaultImgLabel;
				const safe = sanitizeUrlFallback(url);
				return safe
					? stash(`<a href="${escapeHtmlAttrFallback(safe)}">◈ ${escapeHtmlFallback(label)}</a>`)
					: stash(`◈ ${escapeHtmlFallback(label)}`);
			})
			.replace(MD_IMG_TG_PHOTO_RE, (_m, alt: string) =>
				stash(`◈ ${escapeHtmlFallback(alt.trim() || defaultImgLabel)}`),
			)
			.replace(MD_TG_MEDIA_LINK_RE, (_m, label: string) => stash(escapeHtmlFallback(label.trim())));
	}

	// 6. Reference-style & inline links
	if (out.includes("]:")) {
		const refMap = new Map<string, string>();
		out = out.replace(MD_REF_DEF_RE, (_m, id: string, url: string) => {
			refMap.set(id.trim().toLowerCase(), url.trim());
			return "";
		});
		if (refMap.size > 0) {
			out = out.replace(MD_REF_USE_RE, (full, text: string, id: string) => {
				const key = (id || text).trim().toLowerCase();
				const url = refMap.get(key);
				const safe = url ? sanitizeUrlFallback(url) : null;
				return safe ? stash(`<a href="${escapeHtmlAttrFallback(safe)}">${escapeHtmlFallback(text)}</a>`) : full;
			});
		}
	}
	if (out.includes("](")) {
		out = out.replace(MD_LINK_HTTP_RE, (_m, text: string, url: string) => {
			const safe = sanitizeUrlFallback(url);
			return safe
				? stash(`<a href="${escapeHtmlAttrFallback(safe)}">${escapeHtmlFallback(text)}</a>`)
				: escapeHtmlFallback(text);
		});
	}

	// 7. Escape remaining text
	out = escapeHtmlFallback(out);

	// 7b. Normalize callouts & indented quotes
	if (out.includes("[!") || out.includes("&gt;")) {
		const lines = out.split("\n").map((l) => (l.endsWith("\r") ? l.slice(0, -1) : l));
		let autoQuoteCont = false;
		for (let idx = 0; idx < lines.length; idx += 1) {
			const line = lines[idx]!;
			const t = line.trim();
			if (!t || TG_TOKEN_LINE_RE.test(t) || HEADING_LINE_RE.test(t) || HR_LINE_RE.test(t)) {
				autoQuoteCont = false;
				continue;
			}
			const cm = CALLOUT_HTML_LINE_RE.exec(line);
			if (cm) {
				const rawPref = cm[1]?.trim();
				const qPref = rawPref?.startsWith("**&gt;") ? "**&gt; " : "&gt; ";
				const kind = (cm[2] ?? "").toUpperCase();
				const rest = (cm[3] ?? "").trim().replace(LEADING_EMPH_RE, "");
				autoQuoteCont = rawPref === undefined;
				lines[idx] = rest ? `${qPref}[!${kind}] ${rest}` : `${qPref}[!${kind}]`;
				continue;
			}
			const qm = INDENTED_QUOTE_HTML_RE.exec(line);
			if (qm) {
				autoQuoteCont = false;
				const qPref = (qm[1] ?? "").trim().startsWith("**&gt;") ? "**&gt; " : "&gt; ";
				lines[idx] = `${qPref}${qm[2] ?? ""}`;
				continue;
			}
			if (
				autoQuoteCont &&
				!QUOTE_HTML_START_RE.test(t) &&
				!BULLET_LIST_START_RE.test(t) &&
				!ORDERED_LIST_START_RE.test(t)
			) {
				lines[idx] = `&gt; ${line.trimStart()}`;
			} else if (QUOTE_HTML_START_RE.test(t)) {
				autoQuoteCont = false;
			}
		}
		out = lines.join("\n");
	}

	// 8. Expandable & standard blockquotes
	if (out.includes("&gt;")) {
		const convertBlock = (raw: string, prefixRe: RegExp, expandable: boolean) => {
			const rawLines = raw.split("\n").map((l) => (l.endsWith("\r") ? l.slice(0, -1) : l).replace(prefixRe, ""));
			const total = rawLines.length;
			const lines = rawLines.filter((l, idx) => l.length > 0 || (idx > 0 && idx + 1 < total));
			return formatQuoteLinesHtml(lines, expandable);
		};
		out = out
			.replace(EXPANDABLE_QUOTE_BLOCK_RE, (m) => convertBlock(m, STRIP_EXP_QUOTE_PREFIX_RE, true))
			.replace(STANDARD_QUOTE_BLOCK_RE, (m) => convertBlock(m, STRIP_STD_QUOTE_PREFIX_RE, false));
	}

	if (out.includes("[!")) {
		out = out.replace(INLINE_CALLOUT_MD_RE, (_m, kind: string) => `<b>${calloutBadgeHtml(kind.toUpperCase())}:</b> `);
	}

	// 8b. Horizontal rules
	if (out.includes("---") || out.includes("***") || out.includes("___")) {
		out = out.replace(HR_MULTILINE_RE, "───────────────");
	}

	// 9. Bold-italic & bold
	if (out.includes("***")) out = out.replace(BOLD_ITALIC_STAR_RE, "<b><i>$1</i></b>");
	if (out.includes("___")) out = replaceUnderscoreDelim(out, "___", false, "<b><i>", "</i></b>");
	if (out.includes("**")) out = out.replace(BOLD_STAR_RE, "<b>$1</b>");
	if (out.includes("__")) out = replaceUnderscoreDelim(out, "__", true, "<b>", "</b>");

	// 10. Task lists & bullet lists
	if (out.includes("[")) {
		out = out.replace(TASK_LIST_RE, (_m, mark: string, body: string) =>
			`${mark.toLowerCase() === "x" ? "✓" : "○"} ${body.trim()}`,
		);
	}
	if (out.includes("-") || out.includes("*") || out.includes("+")) {
		out = out.replace(BULLET_LIST_RE, "• $1");
	}

	// 11-14. Italic, strike, spoiler, underline, highlight, headings
	if (out.includes("*")) out = replaceStarItalicWith(out, "<i>", "</i>");
	if (out.includes("_")) out = replaceUnderscoreItalicWith(out, "<i>", "</i>");
	if (out.includes("~~")) out = replaceStrikethroughWith(out, "<s>", "</s>");
	if (out.includes("||")) out = out.replace(SPOILER_MD_RE, "<tg-spoiler>$1</tg-spoiler>");
	if (out.includes("++")) out = replaceRichUnderline(out);
	if (out.includes("==")) out = out.replace(HIGHLIGHT_MD_RE, "<b><u>$1</u></b>");
	if (out.includes("#")) {
		out = out
			.replace(H1_MD_RE, "<b>◆ $1</b>")
			.replace(H2_MD_RE, "<b>◇ $1</b>")
			.replace(H3_6_MD_RE, "<b>• $1</b>");
	}

	out = restoreTgTokens(out, tokens);
	if (isFa) out = enforceRtlPersianLines(out, true);
	return normalizeTgEmojiAttrs(repairTelegramHtmlFallback(out));
}

function unwrapOuterExpandableBlockquote(s: string): string {
	const open = "<blockquote expandable>";
	const close = "</blockquote>";
	if (s.startsWith(open) && s.endsWith(close) && s.length >= open.length + close.length) {
		const inner = s.slice(open.length, s.length - close.length);
		if (!inner.includes(close) && !inner.includes("<blockquote")) return inner.trim();
	}
	return s;
}

function formatSmartTelegramMessageFallback(
	text: string,
	isFa: boolean,
	noCollapse: boolean,
	minCollapse: number,
): string {
	const trimmed = text.trim();
	if (!trimmed) return "";
	let raw = unwrapOuterExpandableBlockquote(expandDetailsForHtmlMessage(trimmed));
	raw = unwrapOuterExpandableBlockquote(mdToTelegramHtmlFallback(raw, isFa));

	let header = "";
	let rest = raw;
	if (!raw.trimStart().toLowerCase().startsWith("<blockquote")) {
		const hMatch = HEADER_HTML_RE.exec(raw);
		if (hMatch) {
			const candidateRest = raw.slice(hMatch[0].length).trim();
			if (candidateRest) {
				header = (hMatch[1] ?? "").trim();
				rest = candidateRest;
			}
		} else {
			const lines = raw.split("\n").filter((l) => l.trim().length > 0);
			const first = lines[0] ?? "";
			if (
				lines.length > 1 &&
				charCount(first) <= 120 &&
				!first.startsWith("<pre") &&
				!first.startsWith("<blockquote")
			) {
				header = first.trim();
				rest = lines.slice(1).join("\n\n").trim();
			}
		}
	}

	const segments: string[] = [];
	let last = 0;
	PRE_BLOCK_RE.lastIndex = 0;
	let m: RegExpExecArray | null;
	while ((m = PRE_BLOCK_RE.exec(rest)) !== null) {
		if (m.index > last) segments.push(rest.slice(last, m.index));
		segments.push(m[0]);
		last = m.index + m[0].length;
	}
	if (last < rest.length) segments.push(rest.slice(last));

	let totalBodyChars = 0;
	for (const seg of segments) {
		if (!seg.trimStart().toLowerCase().startsWith("<pre")) {
			totalBodyChars += charCount(seg.replace(HTML_TAG_STRIP_RE, "").trim());
		}
	}

	const shouldCollapse = !noCollapse && totalBodyChars > minCollapse;
	const processedSegments: string[] = [];
	for (const seg of segments) {
		const t = seg.trim();
		if (!t) continue;
		if (t.toLowerCase().startsWith("<pre")) {
			processedSegments.push(t);
		} else if (shouldCollapse) {
			const cleanSeg = t.replace(BLOCKQUOTE_TAG_STRIP_RE, "").trim();
			if (cleanSeg) processedSegments.push(`<blockquote expandable>${cleanSeg}</blockquote>`);
		} else {
			processedSegments.push(t);
		}
	}

	const parts: string[] = [];
	if (header) parts.push(header);
	parts.push(...processedSegments);
	return normalizeTgEmojiAttrs(repairTelegramHtmlFallback(parts.join("\n\n")));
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
	const injectCopy = options?.injectRichCopyButtons ?? false;
	if (!isNativeFormatterAvailable()) {
		return formatSmartTelegramRichMarkdownFallback(
			text,
			isFa,
			options?.noCollapse ?? false,
			options?.minCollapseLength ?? 200,
			injectCopy,
		);
	}
	const mergedOptions = {
		...options,
		injectRichCopyButtons: injectCopy,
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
			isFa,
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
		return mdToTelegramHtmlFallback(md, isFa);
	}
	return mdToTelegramHtmlNative(md, isFa);
}

export function sanitizeNativeCopyButtons(text: string): string {
	if (!text) return text;
	if (!isNativeFormatterAvailable()) {
		return transformOutsideCodeBlocks(text, (input) => sanitizeNativeCopyButtonsFallback(input));
	}
	return transformOutsideCodeBlocks(text, (input) => sanitizeNativeCopyButtonsNative(input));
}
