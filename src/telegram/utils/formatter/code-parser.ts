import {
	detectCodeLanguageNative,
	extractCodeAndCommandCopyItemsNative,
	extractRichButtonsNative,
	fastRepairMarkdown,
	isNativeFormatterAvailable,
	isStandaloneShellCommandNative,
	sanitizeButtonUrlNative,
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
	return raw.replace(/&(amp|lt|gt|quot|apos|#39|#x27|#10|#x0?a|#13|#x0?d);/gi, (_, ent: string) => {
		switch (ent.toLowerCase()) {
			case "amp":
				return "&";
			case "lt":
				return "<";
			case "gt":
				return ">";
			case "quot":
				return '"';
			case "apos":
			case "#39":
			case "#x27":
				return "'";
			case "#10":
			case "#xa":
			case "#x0a":
				return "\n";
			case "#13":
			case "#xd":
			case "#x0d":
				return "\r";
			default:
				return `&${ent};`;
		}
	});
}

function parseTagAttrs(attrs: string): Array<{ name: string; value: string | null }> {
	const out: Array<{ name: string; value: string | null }> = [];
	let i = 0;
	const len = attrs.length;
	while (i < len) {
		while (i < len && attrs.charCodeAt(i) <= 32) i += 1;
		if (i >= len || attrs.charCodeAt(i) === 47 || attrs.charCodeAt(i) === 62) break;
		const nameStart = i;
		while (i < len) {
			const c = attrs.charCodeAt(i);
			if (c <= 32 || c === 61 || c === 47 || c === 62) break;
			i += 1;
		}
		const name = attrs.slice(nameStart, i);
		if (!name) {
			i += 1;
			continue;
		}
		while (i < len && attrs.charCodeAt(i) <= 32) i += 1;
		if (i < len && attrs.charCodeAt(i) === 61) {
			i += 1;
			while (i < len && attrs.charCodeAt(i) <= 32) i += 1;
			if (i < len && (attrs.charCodeAt(i) === 34 || attrs.charCodeAt(i) === 39)) {
				const quote = attrs.charCodeAt(i);
				i += 1;
				const valStart = i;
				while (i < len && attrs.charCodeAt(i) !== quote) i += 1;
				const value = attrs.slice(valStart, i);
				if (i < len && attrs.charCodeAt(i) === quote) i += 1;
				out.push({ name, value });
			} else {
				const valStart = i;
				while (i < len) {
					const c = attrs.charCodeAt(i);
					if (c <= 32 || c === 34 || c === 39 || c === 61 || c === 60 || c === 62 || c === 96) {
						break;
					}
					i += 1;
				}
				out.push({ name, value: attrs.slice(valStart, i) });
			}
		} else {
			out.push({ name, value: null });
		}
	}
	return out;
}

function readTagAttr(attrs: string, name: string): string | null {
	const lower = name.toLowerCase();
	const found = parseTagAttrs(attrs).find((a) => a.name.toLowerCase() === lower);
	return found ? found.value : null;
}

function hasDisabledAttr(attrs: string): boolean {
	return parseTagAttrs(attrs).some((a) => {
		if (a.name.toLowerCase() !== "disabled") return false;
		return a.value === null || a.value === "" || a.value.toLowerCase() === "true";
	});
}

function sanitizeFallbackButtonUrl(rawUrl: string): string | null {
	return sanitizeButtonUrlNative(rawUrl);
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
	const isDisabled = btnType === "disabled" || hasDisabledAttr(attrs);
	if (isDisabled) return null;

	const rawEmojiId = (
		getAttr("icon-custom-emoji-id") ??
		getAttr("icon_custom_emoji_id") ??
		getAttr("emoji_id") ??
		""
	).trim();
	const iconCustomEmojiId = SAFE_EMOJI_ID_RE.test(rawEmojiId) ? rawEmojiId : undefined;

	const buildBtn = (action: Record<string, unknown>): Record<string, unknown> => {
		const btn: Record<string, unknown> = { text: label, ...action };
		if (style) btn.style = style;
		if (iconCustomEmojiId) btn.icon_custom_emoji_id = iconCustomEmojiId;
		return btn;
	};

	if (btnType === "url" || rawUrl !== null) {
		const url = rawUrl !== null ? sanitizeFallbackButtonUrl(rawUrl) : null;
		if (!url) return null;
		return buildBtn({ url });
	}

	if (btnType === "copy_text" || copyText !== null) {
		if (!copyText || [...copyText].length > MAX_TELEGRAM_COPY_TEXT_LENGTH) return null;
		if (seenCopyTexts.has(copyText)) return null;
		seenCopyTexts.add(copyText);
		return buildBtn({ copy_text: { text: copyText } });
	}

	if (btnType === "callback_data" || callbackData !== null) {
		if (!callbackData || Buffer.byteLength(callbackData, "utf8") > MAX_CALLBACK_DATA_BYTES) {
			return null;
		}
		return buildBtn({ callback_data: callbackData });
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

const SHELL_WORD_BOUNDARY_CMDS = new Set([
	"id", "groups", "last", "w", "uptime", "dmesg", "lsmod", "lspci", "lsusb", "make", "ipconfig", "tasklist",
]);
const SHELL_PREFIX_CMDS = new Set([
	"sudo", "doas", "su", "pkg", "adb", "fastboot", "pacman", "yay", "paru", "apt", "apt-get",
	"apt-cache", "dnf", "yum", "apk", "zypper", "brew", "flatpak", "snap", "nix", "nix-env",
	"nix-shell", "choco", "winget", "scoop", "systemctl", "journalctl", "service", "docker",
	"docker-compose", "podman", "kubectl", "helm", "terraform", "ansible", "ansible-playbook",
	"vagrant", "pm2", "ufw", "iptables", "nft", "firewall-cmd", "wg", "wg-quick", "tailscale",
	"cloudflared", "xray", "sing-box", "v2ray", "git", "gh", "glab", "curl", "wget", "ssh",
	"ssh-keygen", "ssh-copy-id", "scp", "rsync", "ping", "traceroute", "mtr", "dig", "nslookup",
	"host", "nmap", "nc", "netcat", "socat", "tcpdump", "tshark", "ip", "ifconfig", "netstat",
	"ss", "lsof", "tar", "unzip", "zip", "gzip", "gunzip", "7z", "xz", "zstd", "chmod", "chown",
	"chgrp", "mkdir", "rm", "rmdir", "cp", "mv", "dir", "cat", "tac", "nl", "grep", "egrep",
	"fgrep", "rg", "awk", "sed", "cut", "tr", "find", "fd", "locate", "which", "whereis", "xargs",
	"head", "tail", "less", "more", "wc", "sort", "uniq", "tee", "du", "df", "free", "top", "htop",
	"btop", "iotop", "vmstat", "iostat", "ps", "pgrep", "kill", "killall", "pkill", "nohup",
	"tmux", "screen", "ln", "mount", "umount", "dd", "fdisk", "parted", "lsblk", "blkid", "uname",
	"hostname", "timedatectl", "localectl", "whoami", "sysctl", "modprobe", "env", "export",
	"alias", "unalias", "source", "echo", "printf", "read", "cd", "crontab", "at", "watch", "time",
	"strace", "ltrace", "gdb", "valgrind", "bun", "bunx", "npm", "npx", "pnpm", "yarn", "node",
	"deno", "tsx", "ts-node", "python", "python3", "pip", "pip3", "uv", "poetry", "pipenv",
	"conda", "mamba", "pytest", "uvicorn", "gunicorn", "alembic", "cargo", "rustc", "rustup",
	"gcc", "g++", "clang", "clang++", "cmake", "ninja", "meson", "mvn", "gradle", "dotnet", "php",
	"composer", "artisan", "ruby", "gem", "bundle", "rails", "flutter", "dart", "swift",
	"xcodebuild", "ffmpeg", "ffprobe", "yt-dlp", "imagemagick", "convert", "magick", "jq", "yq",
	"openssl", "gpg", "sqlite3", "psql", "mysql", "mysqldump", "redis-cli", "mongo", "mongosh",
	"prisma", "drizzle-kit", "vercel", "wrangler", "flyctl", "supabase", "wsl", "netsh",
	"taskkill", "Invoke-WebRequest", "iwr", "irm",
]);
const LANG_ALIASES: Readonly<Record<string, readonly [string, string, string, boolean]>> = {
	sh: ["bash", "Shell", "Shell", true],
	bash: ["bash", "Shell", "Shell", true],
	zsh: ["bash", "Shell", "Shell", true],
	shell: ["bash", "Shell", "Shell", true],
	console: ["bash", "Shell", "Shell", true],
	terminal: ["bash", "Shell", "Shell", true],
	fish: ["bash", "Shell", "Shell", true],
	cmd: ["cmd", "CMD", "CMD", true],
	batch: ["cmd", "CMD", "CMD", true],
	bat: ["cmd", "Batch/CMD", "Batch", true],
	ps1: ["powershell", "PowerShell", "PowerShell", true],
	pwsh: ["powershell", "PowerShell", "PowerShell", true],
	powershell: ["powershell", "PowerShell", "PowerShell", true],
	py: ["python", "Python (پایتون)", "Python", false],
	python: ["python", "Python (پایتون)", "Python", false],
	python3: ["python", "Python (پایتون)", "Python", false],
	c: ["c", "C (سی)", "C", false],
	h: ["c", "C (سی)", "C", false],
	cpp: ["cpp", "C++", "C++", false],
	cc: ["cpp", "C++", "C++", false],
	cxx: ["cpp", "C++", "C++", false],
	hpp: ["cpp", "C++", "C++", false],
	"c++": ["c++", "C++", "C++", false],
	cs: ["csharp", "C# (سی‌شارپ)", "C#", false],
	csharp: ["csharp", "C# (سی‌شارپ)", "C#", false],
	"c#": ["c#", "C# (سی‌شارپ)", "C#", false],
	js: ["javascript", "JavaScript", "JavaScript", false],
	javascript: ["javascript", "JavaScript", "JavaScript", false],
	mjs: ["javascript", "JavaScript", "JavaScript", false],
	cjs: ["javascript", "JavaScript", "JavaScript", false],
	jsx: ["jsx", "JSX", "JSX", false],
	ts: ["typescript", "TypeScript", "TypeScript", false],
	typescript: ["typescript", "TypeScript", "TypeScript", false],
	tsx: ["tsx", "TSX", "TSX", false],
	rs: ["rust", "Rust (راست)", "Rust", false],
	rust: ["rust", "Rust (راست)", "Rust", false],
	go: ["go", "Go (گو)", "Go", false],
	golang: ["go", "Go (گو)", "Go", false],
	java: ["java", "Java (جاوا)", "Java", false],
	kt: ["kotlin", "Kotlin (کاتلین)", "Kotlin", false],
	kotlin: ["kotlin", "Kotlin (کاتلین)", "Kotlin", false],
	php: ["php", "PHP", "PHP", false],
	rb: ["ruby", "Ruby", "Ruby", false],
	ruby: ["ruby", "Ruby", "Ruby", false],
	sql: ["sql", "SQL", "SQL", false],
	sqlite: ["sql", "SQL", "SQL", false],
	postgres: ["sql", "SQL", "SQL", false],
	mysql: ["sql", "SQL", "SQL", false],
	html: ["html", "HTML", "HTML", false],
	htm: ["html", "HTML", "HTML", false],
	xml: ["xml", "XML", "XML", false],
	css: ["css", "CSS", "CSS", false],
	json: ["json", "JSON", "JSON", false],
	jsonc: ["json", "JSON", "JSON", false],
	jsonl: ["json", "JSON", "JSON", false],
	yaml: ["yaml", "YAML", "YAML", false],
	yml: ["yaml", "YAML", "YAML", false],
	toml: ["toml", "TOML", "TOML", false],
	dockerfile: ["dockerfile", "Dockerfile", "Dockerfile", false],
	docker: ["dockerfile", "Dockerfile", "Dockerfile", false],
	perl: ["perl", "Perl", "Perl", false],
	pl: ["perl", "Perl", "Perl", false],
};

function lineMatchesShellPrefix(line: string): boolean {
	if (!line) return false;
	if (/^[$❯]\s/.test(line) || /^#\s+[a-z]/.test(line)) return true;
	if (line === "pwd" || line === "clear" || line === "history") return true;
	if (/^(?:Get|Set|New|Remove)-[A-Z]\w/.test(line) || /^termux-[a-z0-9-]+\b/.test(line)) return true;
	if (/^ls(?:\s|-|$)/.test(line)) return true;
	const firstMatch = /^([^\s]+)/.exec(line);
	if (!firstMatch) return false;
	const cmd = firstMatch[1]!;
	if (SHELL_WORD_BOUNDARY_CMDS.has(cmd)) return true;
	if (!/\s/.test(line)) return false;
	if (cmd === "go") {
		const rest = line.slice(cmd.length).trimStart();
		return /^(?:run|build|test|install|mod|get|vet|fmt)\b/.test(rest);
	}
	return SHELL_PREFIX_CMDS.has(cmd);
}

function isStandaloneShellCommandFallback(text: string): boolean {
	const trimmed = text.trim().replace(/^`+|`+$/g, "").trim();
	if (!trimmed || [...trimmed].length > 600) return false;
	return trimmed.split("\n").some(lineMatchesShellPrefix);
}

function stripShellPromptsFallback(code: string): string {
	return code
		.split("\n")
		.map((raw) => {
			const line = raw.endsWith("\r") ? raw.slice(0, -1) : raw;
			const trimmed = line.trimStart();
			const after = trimmed.startsWith(">>>")
				? trimmed.slice(3)
				: trimmed.startsWith("$") || trimmed.startsWith("❯")
					? trimmed.slice(1)
					: null;
			return after !== null && after.length > 0 && /\s/.test(after[0]!)
				? after.trimStart()
				: line;
		})
		.join("\n")
		.trim();
}

function buildCodeInfo(
	spec: readonly [string, string, string, boolean],
	raw: string,
	isFa: boolean,
): DetectedCodeInfo {
	const [lang, displayFa, displayEn, isShell] = spec;
	const copyLabelFa = `◈ کپی کد ${displayFa}`;
	const copyLabelEn = `◈ Copy ${displayEn}`;
	return {
		lang,
		displayFa,
		displayEn,
		copyLabelFa,
		copyLabelEn,
		copyLabel: isFa ? copyLabelFa : copyLabelEn,
		isShell,
		cleanCopyText: isShell ? stripShellPromptsFallback(raw) : raw,
	};
}

function detectCodeLanguageFallback(
	code: string,
	rawHint?: string,
	isFa = true,
): DetectedCodeInfo {
	const raw = (code || "").trim();
	const hintLower = (rawHint ?? "").trim().toLowerCase();
	const hintKey = hintLower.startsWith("language-") ? hintLower.slice(9) : hintLower;
	if (hintKey && LANG_ALIASES[hintKey]) return buildCodeInfo(LANG_ALIASES[hintKey]!, raw, isFa);

	const firstLine = (raw.split("\n", 1)[0] ?? "").replace(/\r$/, "").trim();
	if (firstLine.startsWith("#!")) {
		const lower = firstLine.toLowerCase();
		if (lower.includes("python")) return buildCodeInfo(LANG_ALIASES.python!, raw, isFa);
		if (/(?:ba|z|fi|da|k)?sh\b/i.test(firstLine)) return buildCodeInfo(LANG_ALIASES.bash!, raw, isFa);
		if (/(?:node|bun|deno)/i.test(firstLine)) return buildCodeInfo(LANG_ALIASES.js!, raw, isFa);
		if (lower.includes("perl")) return buildCodeInfo(LANG_ALIASES.perl!, raw, isFa);
		if (lower.includes("ruby")) return buildCodeInfo(LANG_ALIASES.ruby!, raw, isFa);
		if (lower.includes("php")) return buildCodeInfo(LANG_ALIASES.php!, raw, isFa);
	}
	if (/^(?:FROM|RUN|COPY|WORKDIR|ENTRYPOINT|CMD|ENV|EXPOSE)\s+/m.test(raw) && /^FROM\s+\S+/m.test(raw)) {
		return buildCodeInfo(LANG_ALIASES.dockerfile!, raw, isFa);
	}
	if (/^\s*#include\s*[<"][^>"]+[>"]/m.test(raw)) {
		return buildCodeInfo(
			/#include\s*<(?:iostream|vector|string|map|unordered_map|algorithm|memory|optional|sstream)>|\b(?:std::|cout\s*<<|cin\s*>>|namespace\s+\w+|template\s*<|nullptr\b|class\s+\w+\s*[:{])/i.test(raw)
				? LANG_ALIASES.cpp!
				: LANG_ALIASES.c!,
			raw,
			isFa,
		);
	}
	if (/\b(?:int\s+main\s*\(|printf\s*\(|scanf\s*\(|malloc\s*\(|sizeof\s*\()/.test(raw) && /[;{}]/.test(raw)) {
		return buildCodeInfo(/\b(?:std::|cout\s*<<|nullptr\b)/.test(raw) ? LANG_ALIASES.cpp! : LANG_ALIASES.c!, raw, isFa);
	}
	if (/\busing\s+System\b|\bConsole\.Write(?:Line)?\s*\(/.test(raw)) return buildCodeInfo(LANG_ALIASES.cs!, raw, isFa);
	if (/\b(?:fn\s+main\s*\(\)|pub\s+fn\s+|let\s+mut\s+|impl(?:<[^>]+>)?\s+\w+|println!\s*\(|#\[derive\()/.test(raw)) {
		return buildCodeInfo(LANG_ALIASES.rs!, raw, isFa);
	}
	if (/\b(?:package\s+main\b|func\s+\w+\s*\(|fmt\.Print(?:ln|f)?\s*\(|go\s+func\s*\()/.test(raw)) {
		return buildCodeInfo(LANG_ALIASES.go!, raw, isFa);
	}
	if (/\b(?:public\s+static\s+void\s+main|System\.out\.print(?:ln)?\s*\(|import\s+java\.)/.test(raw)) {
		return buildCodeInfo(LANG_ALIASES.java!, raw, isFa);
	}
	if (/^<\?php\b|\$_(?:GET|POST|SERVER|SESSION)\b|\$[a-zA-Z_]\w*\s*->/.test(raw)) {
		return buildCodeInfo(LANG_ALIASES.php!, raw, isFa);
	}
	if (
		/^(?:def|async\s+def|class)\s+\w+\s*(?:\([^)]*\))?\s*:/m.test(raw) ||
		/^(?:from\s+[\w.]+\s+import\s+|import\s+[\w.]+(?:\s+as\s+\w+)?\s*$)/m.test(raw) ||
		/if\s+__name__\s*==\s*["']__main__["']\s*:/.test(raw) ||
		(/\bprint\s*\(/.test(raw) && !/[;{}]/.test(raw))
	) {
		return buildCodeInfo(LANG_ALIASES.py!, raw, isFa);
	}
	if (/^\s*(?:SELECT\s+[\s\S]+?\s+FROM\s+|INSERT\s+INTO\s+|UPDATE\s+\w+\s+SET\s+|DELETE\s+FROM\s+|CREATE\s+(?:TABLE|INDEX|VIEW|DATABASE)\s+|ALTER\s+TABLE\s+|DROP\s+TABLE\s+|PRAGMA\s+\w+)/im.test(raw)) {
		return buildCodeInfo(LANG_ALIASES.sql!, raw, isFa);
	}
	if (((raw.startsWith("{") && raw.endsWith("}")) || (raw.startsWith("[") && raw.endsWith("]"))) && /"[^"]+"\s*:/.test(raw)) {
		return buildCodeInfo(LANG_ALIASES.json!, raw, isFa);
	}
	if (/^\s*(?:<!DOCTYPE\s+html>|<html\b|<div\b|<script\b|<style\b|<table\b|<svg\b)/im.test(raw)) {
		return buildCodeInfo(LANG_ALIASES.html!, raw, isFa);
	}
	if (/(?:^|\n)\s*[.#]?[a-zA-Z0-9_-]+\s*\{[^}]*\b(?:display|color|background|margin|padding|font-size|flex|grid)\s*:/m.test(raw)) {
		return buildCodeInfo(LANG_ALIASES.css!, raw, isFa);
	}
	if (/\b(?:interface\s+\w+\s*\{|type\s+\w+\s*=|export\s+(?:interface|type)\s+|:\s*(?:string|number|boolean|unknown|any|Record<|Array<|Promise<))/.test(raw)) {
		return buildCodeInfo(LANG_ALIASES.ts!, raw, isFa);
	}
	if (/\b(?:const|let|var)\s+\w+\s*=|\bfunction\s+\w+\s*\(|\bconsole\.(?:log|error|warn)\s*\(|=>\s*[{(]|\bmodule\.exports\b|\bexport\s+(?:default|const|function|async)\b/.test(raw)) {
		return buildCodeInfo(LANG_ALIASES.js!, raw, isFa);
	}
	if (raw.split("\n").some(lineMatchesShellPrefix) || /(?:\s+\|\s+(?:grep|awk|sed|jq|xargs|sort|uniq|head|tail|wc)\b|\s+&&\s+|\s+--[a-z0-9-]+(?:=|\s|$))/i.test(raw)) {
		return buildCodeInfo(LANG_ALIASES.bash!, raw, isFa);
	}
	if (!/[{};]/.test(raw) && /^[a-zA-Z0-9_-]+:[ \t]*[^\r\n]*\r?\n[a-zA-Z0-9_-]+:[ \t]*[^\r\n]*/m.test(raw)) {
		return buildCodeInfo(LANG_ALIASES.yaml!, raw, isFa);
	}
	const upper = hintKey.toUpperCase();
	const copyLabelFa = hintKey ? `◈ کپی کد ${upper}` : "◈ کپی کد";
	const copyLabelEn = hintKey ? `◈ Copy ${upper}` : "◈ Copy Code";
	return {
		lang: hintKey || "code",
		displayFa: upper || "کد",
		displayEn: upper || "Code",
		copyLabelFa,
		copyLabelEn,
		copyLabel: isFa ? copyLabelFa : copyLabelEn,
		isShell: false,
		cleanCopyText: raw,
	};
}

function extractCodeAndCommandCopyItemsFallback(rawText: string, isFa: boolean): DetectedCodeInfo[] {
	if (!rawText) return [];
	const items: DetectedCodeInfo[] = [];
	const seen = new Set<string>();
	const addCandidate = (info: DetectedCodeInfo) => {
		const clean = info.cleanCopyText.trim();
		if ([...clean].length < 2) return;
		const key = [...clean].slice(0, 256).join("");
		if (!seen.has(key)) {
			seen.add(key);
			items.push(info);
		}
	};

	const repaired = fastRepairMarkdown(rawText);
	const { masked, blocks, prefix, suffix } = maskFencedAndInlineCode(repaired, false);
	let withoutFences = masked;
	const inlineCandidates: string[] = [];
	for (const block of blocks) {
		const fenceMatch = /^[ ]{0,3}(`{3,}|~{3,})[ \t]*([A-Za-z0-9_+#.-]*)(?:[^\n]*)\r?\n([\s\S]*)$/.exec(block);
		if (fenceMatch) {
			const openFence = fenceMatch[1]!;
			const lines = (fenceMatch[3] ?? "").split("\n");
			// Drop trailing empty line from closeEnd=nl+1 and closing fence line >= openFence.length
			while (lines.length > 0 && lines[lines.length - 1]!.replace(/\r$/, "") === "") {
				lines.pop();
			}
			if (lines.length > 0) {
				const lastLine = lines[lines.length - 1]!.replace(/\r$/, "");
				const closeRe = new RegExp(`^[ ]{0,3}${openFence[0]}{${openFence.length},}[ \\t]*$`);
				if (closeRe.test(lastLine)) lines.pop();
			}
			const codeBody = lines.join("\n").trim();
			if (codeBody) addCandidate(detectCodeLanguageFallback(codeBody, fenceMatch[2], isFa));
			continue;
		}
		if (block.startsWith("`") && block.endsWith("`")) {
			inlineCandidates.push(block.slice(1, -1).trim());
		}
	}
	if (prefix) {
		withoutFences = withoutFences.split(prefix).join("").split(suffix).join("");
	}

	if (containsAsciiCi(withoutFences, "<pre")) {
		withoutFences = withoutFences.replace(
			/<pre(?:\s+class="([^"]*)")?>([\s\S]*?)<\/pre>/gi,
			(_, cls: string | undefined, inner: string) => {
				const langMatch = /<code\s+class="language-([^"]+)"/i.exec(inner);
				const plain = unescapeHtmlEntities(inner.replace(/<\/?code[^>]*>/gi, "")).trim();
				if (plain && !/^\s*\|.+\|\s*$/m.test(plain)) {
					addCandidate(detectCodeLanguageFallback(plain, langMatch?.[1] ?? cls ?? "", isFa));
				}
				return "";
			},
		);
	}

	for (const cand of inlineCandidates) {
		if (cand.length >= 3 && cand.length <= 256 && isStandaloneShellCommandFallback(cand)) {
			addCandidate(detectCodeLanguageFallback(cand, "bash", isFa));
		}
	}
	for (const rawLine of withoutFences.split("\n")) {
		const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
		const cleaned = line.trimStart().replace(/^>\s*/, "").trim();
		const charLen = [...cleaned].length;
		if (
			charLen >= 4 &&
			charLen <= 256 &&
			!cleaned.startsWith("<") &&
			!cleaned.startsWith("|") &&
			isStandaloneShellCommandFallback(cleaned)
		) {
			addCandidate(detectCodeLanguageFallback(cleaned, "bash", isFa));
		}
	}
	return items.slice(0, 6);
}

export function isStandaloneShellCommand(text: string): boolean {
	if (!text) return false;
	return isNativeFormatterAvailable()
		? isStandaloneShellCommandNative(text)
		: isStandaloneShellCommandFallback(text);
}

export function stripShellPrompts(code: string): string {
	if (!code) return "";
	return isNativeFormatterAvailable()
		? stripShellPromptsNative(code)
		: stripShellPromptsFallback(code);
}

export function detectCodeLanguageAndLabel(
	code: string,
	rawHint?: string,
	isFa: boolean = true,
): DetectedCodeInfo {
	if (!isNativeFormatterAvailable()) {
		return detectCodeLanguageFallback(code || "", rawHint, isFa);
	}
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
	if (!isNativeFormatterAvailable()) {
		return extractCodeAndCommandCopyItemsFallback(rawText, isFa);
	}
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
	if (!isNativeFormatterAvailable()) {
		return sanitizeFallbackInlineKeyboard(parseFallbackRichButtons(inputForParser));
	}
	return sanitizeFallbackInlineKeyboard(extractRichButtonsNative(inputForParser, isFa).inlineKeyboard);
}
