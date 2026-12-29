import {
	detectCodeLanguageNative,
	extractCodeAndCommandCopyItemsNative,
	extractRichButtonsNative,
	isNativeFormatterAvailable,
	isStandaloneShellCommandNative,
	stripShellPromptsNative,
} from "../../../utils/native-core";

export interface DetectedCodeInfo {
	lang: string;
	displayFa: string;
	displayEn: string;
	copyLabelFa: string;
	copyLabelEn: string;
	copyLabel: string;
	isShell: boolean;
	cleanCopyText: string;
}

export const MAX_TELEGRAM_COPY_TEXT_LENGTH = 250;
export const MAX_TELEGRAM_BUTTONS_PER_ROW = 8;

const VALID_INLINE_BUTTON_ACTION_KEYS = [
	"url",
	"callback_data",
	"copy_text",
	"web_app",
	"login_url",
	"switch_inline_query",
	"switch_inline_query_current_chat",
	"switch_inline_query_chosen_chat",
	"callback_game",
	"pay",
] as const;

const TG_BUTTON_TAG_RE = /<tg-button[\s>]/i;
const HTML_TAG_STRIP_RE = /<[^>]*>/g;
const DISABLED_WORD_RE = /(?:^|[\s"'`])disabled(?:\s|=|$)/i;
const ALLOWED_BUTTON_STYLES = new Set(["primary", "success", "danger"]);
const SAFE_EMOJI_ID_RE = /^\d{5,25}$/;
const MAX_CALLBACK_DATA_BYTES = 64;

/** Zero-allocation case-insensitive ASCII substring search. */
export function containsAsciiCi(haystack: string, needle: string): boolean {
	const nLen = needle.length;
	if (nLen === 0) return true;
	const hLen = haystack.length;
	if (hLen < nLen) return false;
	const c0 = needle.charCodeAt(0);
	const n0 = c0 >= 65 && c0 <= 90 ? c0 + 32 : c0;
	for (let i = 0; i <= hLen - nLen; i++) {
		const ch = haystack.charCodeAt(i);
		const lc = ch >= 65 && ch <= 90 ? ch + 32 : ch;
		if (lc !== n0) continue;
		let matched = true;
		for (let j = 1; j < nLen; j++) {
			const hc = haystack.charCodeAt(i + j);
			const nc = needle.charCodeAt(j);
			const hlc = hc >= 65 && hc <= 90 ? hc + 32 : hc;
			const nlc = nc >= 65 && nc <= 90 ? nc + 32 : nc;
			if (hlc !== nlc) {
				matched = false;
				break;
			}
		}
		if (matched) return true;
	}
	return false;
}

interface TagElement {
	readonly start: number;
	readonly end: number;
	readonly attrs: string;
	readonly inner: string;
	readonly selfClosing: boolean;
}

function isTagNameChar(code: number): boolean {
	return (
		(code >= 48 && code <= 57) ||
		(code >= 65 && code <= 90) ||
		(code >= 97 && code <= 122) ||
		code === 95 ||
		code === 45
	);
}

/** Finds closing `>` of a tag starting at `open`, skipping quoted attribute values. */
function findTagClose(text: string, open: number): number {
	let quote = 0;
	for (let i = open + 1; i < text.length; i++) {
		const ch = text.charCodeAt(i);
		if (quote !== 0) {
			if (ch === quote) quote = 0;
		} else if (ch === 34 || ch === 39) {
			quote = ch;
		} else if (ch === 62) {
			return i;
		}
	}
	return -1;
}

function matchTagNameAt(text: string, start: number, lowerTag: string): boolean {
	const tLen = lowerTag.length;
	if (start + tLen > text.length) return false;
	for (let i = 0; i < tLen; i++) {
		const ch = text.charCodeAt(start + i);
		const lc = ch >= 65 && ch <= 90 ? ch + 32 : ch;
		if (lc !== lowerTag.charCodeAt(i)) return false;
	}
	if (start + tLen < text.length && isTagNameChar(text.charCodeAt(start + tLen))) {
		return false;
	}
	return true;
}

function findNextTagElement(text: string, tagName: string, fromPos: number): TagElement | null {
	const lowerTag = tagName.toLowerCase();
	let cursor = fromPos;
	while (cursor < text.length) {
		const open = text.indexOf("<", cursor);
		if (open === -1) return null;
		const nameStart = open + 1;
		if (!matchTagNameAt(text, nameStart, lowerTag)) {
			cursor = open + 1;
			continue;
		}
		const afterName = nameStart + lowerTag.length;
		if (afterName < text.length) {
			const nextCh = text.charCodeAt(afterName);
			if (nextCh !== 62 && nextCh !== 47 && nextCh !== 32 && nextCh !== 9 && nextCh !== 10 && nextCh !== 13) {
				cursor = open + 1;
				continue;
			}
		}
		const openClose = findTagClose(text, open);
		if (openClose === -1) return null;
		let attrsEnd = openClose;
		while (attrsEnd > afterName && text.charCodeAt(attrsEnd - 1) <= 32) {
			attrsEnd -= 1;
		}
		const selfClosing = attrsEnd > afterName && text.charCodeAt(attrsEnd - 1) === 47;
		if (selfClosing) {
			return {
				start: open,
				end: openClose + 1,
				attrs: text.slice(afterName, attrsEnd - 1),
				inner: "",
				selfClosing: true,
			};
		}
		const innerStart = openClose + 1;
		let depth = 1;
		let scan = innerStart;
		while (scan < text.length && depth > 0) {
			const lt = text.indexOf("<", scan);
			if (lt === -1) break;
			if (text.charCodeAt(lt + 1) === 47 && matchTagNameAt(text, lt + 2, lowerTag)) {
				const closeEnd = findTagClose(text, lt);
				if (closeEnd === -1) break;
				depth -= 1;
				if (depth === 0) {
					return {
						start: open,
						end: closeEnd + 1,
						attrs: text.slice(afterName, openClose),
						inner: text.slice(innerStart, lt),
						selfClosing: false,
					};
				}
				scan = closeEnd + 1;
				continue;
			}
			if (matchTagNameAt(text, lt + 1, lowerTag)) {
				const nestedClose = findTagClose(text, lt);
				if (nestedClose !== -1) {
					let nEnd = nestedClose;
					while (nEnd > lt + 1 + lowerTag.length && text.charCodeAt(nEnd - 1) <= 32) {
						nEnd -= 1;
					}
					if (text.charCodeAt(nEnd - 1) !== 47) {
						depth += 1;
					}
					scan = nestedClose + 1;
					continue;
				}
			}
			scan = lt + 1;
		}
		cursor = openClose + 1;
	}
	return null;
}

function buildCodeSentinels(text: string): { prefix: string; suffix: string } {
	let open = "\uE000";
	while (text.includes(open)) open += "\uE000";
	let suffix = "\uE001";
	while (text.includes(suffix)) suffix += "\uE001";
	return { prefix: `${open}CPCODE`, suffix };
}

function maskHtmlTagBlocks(
	text: string,
	tagName: string,
	blocks: string[],
	prefix: string,
	suffix: string,
): string | null {
	let out = "";
	let pos = 0;
	let lastCopy = 0;
	while (pos < text.length) {
		const el = findNextTagElement(text, tagName, pos);
		if (!el) break;
		out += text.slice(lastCopy, el.start);
		out += `${prefix}${blocks.length}${suffix}`;
		blocks.push(text.slice(el.start, el.end));
		pos = el.end;
		lastCopy = el.end;
	}
	if (lastCopy === 0) return null;
	return out + text.slice(lastCopy);
}

/**
 * Masks CommonMark fenced code blocks (`` ``` ``+ and `~~~`+, unclosed to EOF),
 * multi-backtick inline code spans, and optionally balanced HTML `<pre>`/`<code>` blocks
 * in linear O(n) time so downstream parsers never touch code examples.
 */
function maskFencedAndInlineCode(
	text: string,
	includeHtmlBlocks: boolean,
): { masked: string; blocks: string[]; prefix: string; suffix: string } {
	const hasTick = text.includes("`");
	const hasTilde = text.includes("~~~");
	const hasPre = includeHtmlBlocks && containsAsciiCi(text, "<pre");
	const hasCode = includeHtmlBlocks && containsAsciiCi(text, "<code");
	if (!hasTick && !hasTilde && !hasPre && !hasCode) {
		return { masked: text, blocks: [], prefix: "", suffix: "" };
	}

	const { prefix, suffix } = buildCodeSentinels(text);
	const blocks: string[] = [];
	const len = text.length;

	// 1. Stash CommonMark fenced code blocks (```+ / ~~~+), consuming unclosed fences to EOF.
	let stashed = text;
	if (hasTick || hasTilde) {
		let out = "";
		let lastCopy = 0;
		let i = 0;
		while (i < len) {
			const atLineStart = i === 0 || text.charCodeAt(i - 1) === 10;
			if (atLineStart) {
				let ws = i;
				while (ws < len && ws - i < 3 && text.charCodeAt(ws) === 32) ws += 1;
				const fenceCh = ws < len ? text.charCodeAt(ws) : 0;
				if (ws + 2 < len && (fenceCh === 96 || fenceCh === 126)) {
					let fenceLen = 0;
					while (ws + fenceLen < len && text.charCodeAt(ws + fenceLen) === fenceCh) {
						fenceLen += 1;
					}
					if (fenceLen >= 3) {
						let infoEnd = text.indexOf("\n", ws + fenceLen);
						if (infoEnd === -1) infoEnd = len;
						const nextTickInInfo = fenceCh === 96 ? text.indexOf("`", ws + fenceLen) : -1;
						const validOpen = fenceCh === 126 || nextTickInInfo === -1 || nextTickInInfo >= infoEnd;
						if (validOpen) {
							let scan = infoEnd < len ? infoEnd + 1 : len;
							let closeEnd = len;
							while (scan < len) {
								let lineNl = text.indexOf("\n", scan);
								if (lineNl === -1) lineNl = len;
								let cws = scan;
								while (cws < lineNl && cws - scan < 3 && text.charCodeAt(cws) === 32) {
									cws += 1;
								}
								let clen = 0;
								while (cws + clen < lineNl && text.charCodeAt(cws + clen) === fenceCh) {
									clen += 1;
								}
								if (clen >= fenceLen) {
									let trailingOnlyWs = true;
									for (let t = cws + clen; t < lineNl; t++) {
										const tc = text.charCodeAt(t);
										if (tc !== 32 && tc !== 9 && tc !== 13) {
											trailingOnlyWs = false;
											break;
										}
									}
									if (trailingOnlyWs) {
										closeEnd = lineNl < len ? lineNl + 1 : len;
										break;
									}
								}
								scan = lineNl < len ? lineNl + 1 : len;
							}
							out += text.slice(lastCopy, i);
							out += `${prefix}${blocks.length}${suffix}`;
							blocks.push(text.slice(i, closeEnd));
							i = closeEnd;
							lastCopy = closeEnd;
							continue;
						}
					}
				}
			}
			const nextNl = text.indexOf("\n", i);
			i = nextNl === -1 ? len : nextNl + 1;
		}
		if (lastCopy > 0) {
			stashed = out + text.slice(lastCopy);
		}
	}

	// 2. Stash CommonMark multi-backtick inline code spans BEFORE HTML <pre>/<code>
	// so inline `` `<pre>` `` / `` `<code>` `` examples never pair across prose.
	if (hasTick && stashed.includes("`")) {
		const sLen = stashed.length;
		let out = "";
		let lastCopy = 0;
		let i = 0;
		while (i < sLen) {
			if (stashed.charCodeAt(i) === 96) {
				let k = 0;
				while (i + k < sLen && stashed.charCodeAt(i + k) === 96) k += 1;
				let lineEnd = sLen;
				for (let p = i + k; p < sLen; p++) {
					const ch = stashed.charCodeAt(p);
					if (ch === 10 || ch === 13) {
						lineEnd = p;
						break;
					}
				}
				let pos = i + k;
				let closeEnd = -1;
				while (pos < lineEnd) {
					if (stashed.charCodeAt(pos) === 96) {
						let m = 0;
						while (pos + m < lineEnd && stashed.charCodeAt(pos + m) === 96) m += 1;
						if (m === k) {
							closeEnd = pos + m;
							break;
						}
						pos += m;
					} else {
						pos += 1;
					}
				}
				if (closeEnd > i + 2 * k) {
					out += stashed.slice(lastCopy, i);
					out += `${prefix}${blocks.length}${suffix}`;
					blocks.push(stashed.slice(i, closeEnd));
					i = closeEnd;
					lastCopy = closeEnd;
					continue;
				}
				i += k;
				continue;
			}
			i += 1;
		}
		if (lastCopy > 0) {
			stashed = out + stashed.slice(lastCopy);
		}
	}

	// 3. Stash balanced HTML <pre>...</pre> and <code>...</code> blocks outside code.
	if (hasPre && containsAsciiCi(stashed, "<pre")) {
		const maskedPre = maskHtmlTagBlocks(stashed, "pre", blocks, prefix, suffix);
		if (maskedPre !== null) stashed = maskedPre;
	}
	if (hasCode && containsAsciiCi(stashed, "<code")) {
		const maskedCode = maskHtmlTagBlocks(stashed, "code", blocks, prefix, suffix);
		if (maskedCode !== null) stashed = maskedCode;
	}

	return { masked: stashed, blocks, prefix, suffix };
}

function restoreMaskedCodePass(
	text: string,
	blocks: readonly string[],
	prefix: string,
	suffix: string,
): { restored: string; nested: boolean } {
	let out = "";
	let cursor = 0;
	let nested = false;
	while (cursor < text.length) {
		const start = text.indexOf(prefix, cursor);
		if (start === -1) break;
		const digitsStart = start + prefix.length;
		const digitsEnd = text.indexOf(suffix, digitsStart);
		if (digitsEnd !== -1) {
			const digits = text.slice(digitsStart, digitsEnd);
			if (digits.length > 0 && /^\d+$/.test(digits)) {
				const block = blocks[Number(digits)];
				if (block !== undefined) {
					out += text.slice(cursor, start);
					if (block.includes(prefix)) nested = true;
					out += block;
					cursor = digitsEnd + suffix.length;
					continue;
				}
			}
		}
		const next = start + prefix.length;
		out += text.slice(cursor, next);
		cursor = next;
	}
	return { restored: out + text.slice(cursor), nested };
}

function restoreMaskedCode(
	text: string,
	blocks: readonly string[],
	prefix: string,
	suffix: string,
): string {
	if (blocks.length === 0 || !prefix || !text.includes(prefix)) return text;
	let current = text;
	for (let pass = 0; pass < 3; pass++) {
		const { restored, nested } = restoreMaskedCodePass(current, blocks, prefix, suffix);
		current = restored;
		if (!nested) break;
	}
	return current;
}

/**
 * Stash fenced (` ``` ` / `~~~`), inline multi-backtick, and balanced HTML pre/code spans,
 * run transform on the rest, and restore original code spans verbatim.
 */
export function transformOutsideCodeBlocks(
	text: string,
	transform: (input: string) => string,
): string {
	if (!text) return text;
	const { masked, blocks, prefix, suffix } = maskFencedAndInlineCode(text, true);
	const transformed = transform(masked);
	return restoreMaskedCode(transformed, blocks, prefix, suffix);
}

export function hasRichButtonsOutsideCode(text: string): boolean {
	if (!text || !containsAsciiCi(text, "<tg-button")) return false;
	const { masked } = maskFencedAndInlineCode(text, true);
	return TG_BUTTON_TAG_RE.test(masked);
}

/**
 * Stash fenced (` ``` ` / `~~~`), inline multi-backtick, and balanced HTML pre/code spans
 * so markup parsers never hijack `<tg-button-row>` or `<tg-button>` examples inside code.
 */
function stashCodeSpansForButtonParsing(text: string): string {
	return maskFencedAndInlineCode(text, true).masked;
}

function unescapeHtmlEntities(raw: string): string {
	if (!raw.includes("&")) return raw;
	return raw
		.replace(/&quot;/gi, '"')
		.replace(/&#(?:39|x27);/gi, "'")
		.replace(/&lt;/gi, "<")
		.replace(/&gt;/gi, ">")
		.replace(/&amp;/gi, "&");
}

function readTagAttr(attrs: string, name: string): string | null {
	const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
	const re = new RegExp(`(?:^|\\s)${escaped}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`, "i");
	const match = re.exec(attrs);
	if (!match) return null;
	return match[1] ?? match[2] ?? match[3] ?? null;
}

function sanitizeFallbackButtonUrl(rawUrl: string): string | null {
	const trimmed = rawUrl.trim();
	if (!trimmed || /[\s\u0000-\u001f]/.test(trimmed)) return null;
	if (/^(?:https?|tg):\/\//i.test(trimmed)) return trimmed;
	return null;
}

function parseSingleTgButtonFallback(
	attrs: string,
	labelRaw: string,
	seenCopyTexts: Set<string>,
): Record<string, unknown> | null {
	const label = unescapeHtmlEntities(labelRaw.replace(HTML_TAG_STRIP_RE, "")).trim();
	if (!label) return null;

	const getAttr = (name: string): string | null => {
		const val = readTagAttr(attrs, name);
		return val === null ? null : unescapeHtmlEntities(val);
	};

	const btnType = (getAttr("type") ?? "").toLowerCase();
	const rawStyle = (getAttr("style") ?? "").toLowerCase();
	const style = ALLOWED_BUTTON_STYLES.has(rawStyle) ? rawStyle : undefined;
	const rawUrl = getAttr("url") ?? getAttr("href");
	const copyText = getAttr("text") ?? getAttr("copy_text");
	const callbackData = getAttr("data") ?? getAttr("callback_data");
	const isDisabled = btnType === "disabled" || DISABLED_WORD_RE.test(attrs);
	if (isDisabled) return null;

	const rawEmojiId = (
		getAttr("icon-custom-emoji-id") ??
		getAttr("icon_custom_emoji_id") ??
		getAttr("emoji_id") ??
		""
	).trim();
	const iconCustomEmojiId = SAFE_EMOJI_ID_RE.test(rawEmojiId) ? rawEmojiId : undefined;

	const buildBase = (): Record<string, unknown> => {
		const btn: Record<string, unknown> = { text: label };
		if (style) btn.style = style;
		if (iconCustomEmojiId) btn.icon_custom_emoji_id = iconCustomEmojiId;
		return btn;
	};

	if (btnType === "url" || rawUrl !== null) {
		const url = rawUrl !== null ? sanitizeFallbackButtonUrl(rawUrl) : null;
		if (!url) return null;
		return { ...buildBase(), url };
	}

	if (btnType === "copy_text" || copyText !== null) {
		if (!copyText || [...copyText].length > MAX_TELEGRAM_COPY_TEXT_LENGTH) return null;
		if (seenCopyTexts.has(copyText)) return null;
		seenCopyTexts.add(copyText);
		return { ...buildBase(), copy_text: { text: copyText } };
	}

	if (btnType === "callback_data" || callbackData !== null) {
		if (!callbackData || Buffer.byteLength(callbackData, "utf8") > MAX_CALLBACK_DATA_BYTES) {
			return null;
		}
		return { ...buildBase(), callback_data: callbackData };
	}

	return null;
}

function parseFallbackRichButtons(masked: string): Array<Array<Record<string, unknown>>> {
	const rows: Array<Array<Record<string, unknown>>> = [];
	const seenCopyTexts = new Set<string>();
	let withoutRows = "";
	let pos = 0;

	while (pos < masked.length) {
		const rowEl = findNextTagElement(masked, "tg-button-row", pos);
		if (!rowEl) break;
		withoutRows += masked.slice(pos, rowEl.start);
		const currentRow: Array<Record<string, unknown>> = [];
		let btnPos = 0;
		while (btnPos < rowEl.inner.length) {
			const btnEl = findNextTagElement(rowEl.inner, "tg-button", btnPos);
			if (!btnEl) break;
			const parsed = parseSingleTgButtonFallback(btnEl.attrs, btnEl.inner, seenCopyTexts);
			if (parsed) currentRow.push(parsed);
			btnPos = btnEl.end;
		}
		if (currentRow.length > 0) {
			rows.push(currentRow.slice(0, MAX_TELEGRAM_BUTTONS_PER_ROW));
		}
		pos = rowEl.end;
	}
	withoutRows += masked.slice(pos);

	if (containsAsciiCi(withoutRows, "<tg-button")) {
		const standaloneRow: Array<Record<string, unknown>> = [];
		let btnPos = 0;
		while (btnPos < withoutRows.length) {
			const btnEl = findNextTagElement(withoutRows, "tg-button", btnPos);
			if (!btnEl) break;
			const parsed = parseSingleTgButtonFallback(btnEl.attrs, btnEl.inner, seenCopyTexts);
			if (parsed) standaloneRow.push(parsed);
			btnPos = btnEl.end;
		}
		if (standaloneRow.length > 0) {
			rows.push(standaloneRow.slice(0, MAX_TELEGRAM_BUTTONS_PER_ROW));
		}
	}
	return rows;
}

export function sanitizeFallbackInlineKeyboard(
	rows: Array<Array<Record<string, unknown>>>,
): Array<Array<Record<string, unknown>>> {
	const sanitized: Array<Array<Record<string, unknown>>> = [];
	const seenCopyTexts = new Set<string>();
	for (const row of rows) {
		if (!Array.isArray(row) || row.length === 0) continue;
		const cleanRow: Array<Record<string, unknown>> = [];
		for (const btn of row) {
			if (!btn || typeof btn !== "object") continue;
			// Strip RichMessageButton-only fields (`disabled`, `link`, and `style: "link"`):
			// Telegram rejects them on standard sendMessage InlineKeyboardButton with HTTP 400.
			const { disabled: _disabled, link: _link, ...rest } = btn;
			if (rest.style === "link") {
				delete rest.style;
			}
			const hasAction = VALID_INLINE_BUTTON_ACTION_KEYS.some(
				(k) => rest[k] !== undefined && rest[k] !== null && rest[k] !== "",
			);
			if (!hasAction) continue;
			if (rest.copy_text && typeof rest.copy_text === "object") {
				const ct = (rest.copy_text as Record<string, unknown>).text;
				if (typeof ct !== "string" || ct.length === 0 || [...ct].length > MAX_TELEGRAM_COPY_TEXT_LENGTH) {
					continue;
				}
				if (seenCopyTexts.has(ct)) continue;
				seenCopyTexts.add(ct);
			}
			if (typeof rest.callback_data === "string") {
				if (
					rest.callback_data.length === 0 ||
					Buffer.byteLength(rest.callback_data, "utf8") > MAX_CALLBACK_DATA_BYTES
				) {
					continue;
				}
			}
			cleanRow.push(rest);
		}
		for (let i = 0; i < cleanRow.length; i += MAX_TELEGRAM_BUTTONS_PER_ROW) {
			sanitized.push(cleanRow.slice(i, i + MAX_TELEGRAM_BUTTONS_PER_ROW));
		}
	}
	return sanitized;
}

export function isStandaloneShellCommand(text: string): boolean {
	if (!text) return false;
	return isStandaloneShellCommandNative(text);
}

export function stripShellPrompts(code: string): string {
	if (!code) return "";
	return stripShellPromptsNative(code);
}

export function detectCodeLanguageAndLabel(
	code: string,
	rawHint?: string,
	isFa: boolean = true,
): DetectedCodeInfo {
	const nativeInfo = detectCodeLanguageNative(code || "", rawHint, isFa);
	const copyLabelFa = String(nativeInfo.copyLabelFa ?? "");
	const copyLabelEn = String(nativeInfo.copyLabelEn ?? "");
	return {
		lang: String(nativeInfo.canonicalLang ?? "text"),
		displayFa: String(nativeInfo.displayFa ?? ""),
		displayEn: String(nativeInfo.displayEn ?? ""),
		copyLabelFa,
		copyLabelEn,
		copyLabel: String(nativeInfo.label ?? (isFa ? copyLabelFa : copyLabelEn)),
		isShell: Boolean(nativeInfo.isShell),
		cleanCopyText: String(nativeInfo.copyText ?? ""),
	};
}

export function extractCodeAndCommandCopyItems(
	rawText: string,
	isFa: boolean = true,
): DetectedCodeInfo[] {
	if (!rawText) return [];
	const items = extractCodeAndCommandCopyItemsNative(rawText, isFa);
	return items.map((item) => {
		const copyLabelFa = String(item.copyLabelFa ?? "");
		const copyLabelEn = String(item.copyLabelEn ?? "");
		return {
			lang: String(item.lang ?? "text"),
			displayFa: String(item.displayFa ?? ""),
			displayEn: String(item.displayEn ?? ""),
			copyLabelFa,
			copyLabelEn,
			copyLabel: String(item.copyLabel ?? (isFa ? copyLabelFa : copyLabelEn)),
			isShell: Boolean(item.isShell),
			cleanCopyText: String(item.cleanCopyText ?? item.copyText ?? ""),
		};
	});
}

export function injectRichCodeCopyButtons(markdown: string, _isFa: boolean = true): string {
	return markdown;
}

export function extractRichAndCopyButtonsAsInlineKeyboard(
	rawText: string,
	isFa: boolean = true,
): Array<Array<Record<string, unknown>>> {
	if (!rawText || !containsAsciiCi(rawText, "<tg-button")) return [];
	const inputForParser = stashCodeSpansForButtonParsing(rawText);
	if (!containsAsciiCi(inputForParser, "<tg-button")) return [];
	const extractedRows = isNativeFormatterAvailable()
		? extractRichButtonsNative(inputForParser, isFa).inlineKeyboard
		: parseFallbackRichButtons(inputForParser);
	return sanitizeFallbackInlineKeyboard(extractedRows);
}
