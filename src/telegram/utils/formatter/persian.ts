import {
	enforceRtlPersianLinesNative,
	isNativeFormatterAvailable,
} from "../../../utils/native-core";

const PERSIAN_DIGITS = "۰۱۲۳۴۵۶۷۸۹";
const STRONG_RTL_LETTER_RE =
	/[\u0620-\u064A\u066E-\u06D3\u06D5\u06EE-\u06EF\u06FA-\u06FF\uFB50-\uFDFF\uFE70-\uFEFC]/;
const RTL_PROTECTED_TAGS = new Set(["pre", "blockquote", "details", "aside", "table", "tg-thinking"]);

function buildUniqueSentinel(text: string): string {
	let sentinel = "\uE000";
	while (text.includes(sentinel)) {
		sentinel += "\uE000";
	}
	return sentinel;
}

function parseHtmlTagAt(
	text: string,
	open: number,
): { name: string; isClosing: boolean; isSelfClosing: boolean; end: number } | null {
	const close = text.indexOf(">", open);
	if (close === -1) return null;
	let nameStart = open + 1;
	const isClosing = text.charCodeAt(nameStart) === 47; // '/'
	if (isClosing) nameStart += 1;
	let nameEnd = nameStart;
	while (nameEnd < close) {
		const b = text.charCodeAt(nameEnd);
		if (
			(b >= 48 && b <= 57) ||
			(b >= 65 && b <= 90) ||
			(b >= 97 && b <= 122) ||
			b === 95 ||
			b === 45
		) {
			nameEnd += 1;
		} else {
			break;
		}
	}
	if (nameEnd === nameStart) return null;
	const isSelfClosing = !isClosing && close > open + 1 && text.charCodeAt(close - 1) === 47;
	return {
		name: text.slice(nameStart, nameEnd),
		isClosing,
		isSelfClosing,
		end: close + 1,
	};
}

function stashRtlBlocks(
	text: string,
	sentinel: string,
): { stashed: string; blocks: string[] } {
	if (!text.includes("<")) return { stashed: text, blocks: [] };
	let out = "";
	const blocks: string[] = [];
	const stack: string[] = [];
	let blockStart = 0;
	let lastCopied = 0;
	let cursor = 0;

	while (cursor < text.length) {
		const open = text.indexOf("<", cursor);
		if (open === -1) break;
		const parsed = parseHtmlTagAt(text, open);
		if (!parsed) {
			cursor = open + 1;
			continue;
		}
		cursor = parsed.end;
		const lower = parsed.name.toLowerCase();
		if (!RTL_PROTECTED_TAGS.has(lower)) continue;

		if (parsed.isClosing) {
			const pos = stack.lastIndexOf(lower);
			if (pos !== -1) {
				stack.length = pos;
				if (stack.length === 0) {
					out += text.slice(lastCopied, blockStart);
					out += `${sentinel}${blocks.length}${sentinel}`;
					blocks.push(text.slice(blockStart, parsed.end));
					lastCopied = parsed.end;
				}
			}
		} else if (!parsed.isSelfClosing) {
			if (stack.length === 0) blockStart = open;
			stack.push(lower);
		}
	}

	if (stack.length > 0) {
		out += text.slice(lastCopied, blockStart);
		out += `${sentinel}${blocks.length}${sentinel}`;
		blocks.push(text.slice(blockStart));
		lastCopied = text.length;
	}
	if (blocks.length === 0) return { stashed: text, blocks };
	out += text.slice(lastCopied);
	return { stashed: out, blocks };
}

function restoreRtlBlocks(text: string, sentinel: string, blocks: string[]): string {
	if (blocks.length === 0) return text;
	let out = "";
	let cursor = 0;
	while (cursor < text.length) {
		const start = text.indexOf(sentinel, cursor);
		if (start === -1) break;
		const idxStart = start + sentinel.length;
		const idxEnd = text.indexOf(sentinel, idxStart);
		if (idxEnd !== -1) {
			const rawIdx = text.slice(idxStart, idxEnd);
			if (rawIdx.length > 0 && /^\d+$/.test(rawIdx)) {
				const block = blocks[Number(rawIdx)];
				if (block !== undefined) {
					out += text.slice(cursor, start) + block;
					cursor = idxEnd + sentinel.length;
					continue;
				}
			}
		}
		out += text.slice(cursor, idxStart);
		cursor = idxStart;
	}
	return out + text.slice(cursor);
}

function firstVisibleCharAfterInlineTags(trimmed: string): string | null {
	let rest = trimmed;
	while (rest.startsWith("<")) {
		const close = rest.indexOf(">");
		if (close === -1) return null;
		rest = rest.slice(close + 1).trimStart();
	}
	return rest.length > 0 ? String.fromCodePoint(rest.codePointAt(0) ?? 0) : null;
}

function enforceRtlPersianLinesFallback(text: string): string {
	const sentinel = buildUniqueSentinel(text);
	const { stashed, blocks } = stashRtlBlocks(text, sentinel);
	const lines = stashed.split("\n");
	for (let i = 0; i < lines.length; i++) {
		const line = lines[i]!;
		const trimmed = line.trimStart();
		if (trimmed.startsWith("\u200F") || !STRONG_RTL_LETTER_RE.test(line)) continue;
		const first = firstVisibleCharAfterInlineTags(trimmed);
		if (first && !STRONG_RTL_LETTER_RE.test(first)) {
			lines[i] = `\u200F${line}`;
		}
	}
	return restoreRtlBlocks(lines.join("\n"), sentinel, blocks);
}

export function enforceRtlPersianLines(text: string, isFa: boolean = true): string {
	if (!isFa || !text || !STRONG_RTL_LETTER_RE.test(text)) return text;
	if (isNativeFormatterAvailable()) {
		return enforceRtlPersianLinesNative(text, isFa);
	}
	return enforceRtlPersianLinesFallback(text);
}

export function toPersianDigits(n: number | string): string {
	return String(n).replace(/[0-9]/g, (d) => PERSIAN_DIGITS[d.charCodeAt(0) - 48] ?? d);
}

export function toEnglishDigits(str: string | number): string {
	return String(str).replace(/[\u06F0-\u06F9\u0660-\u0669]/g, (ch) => {
		const code = ch.charCodeAt(0);
		return String.fromCharCode(48 + (code >= 0x06f0 ? code - 0x06f0 : code - 0x0660));
	});
}

export function renderProgressBar(
	ratio: number,
	length = 8,
	filledChar = "█",
	emptyChar = "░",
): string {
	if (Number.isNaN(ratio) || Number.isNaN(length)) return "";
	const clamped = Math.min(1, Math.max(0, ratio));
	const prod = clamped * length;
	if (!(prod >= 0)) return "";
	const filledF = Math.round(prod);
	if (!Number.isFinite(filledF) || filledF < 0) return "";
	const emptyF = Math.max(0, length - filledF);
	const filled = Math.min(10_000, Math.trunc(filledF));
	const empty = Math.min(10_000, Math.trunc(emptyF));
	return filledChar.repeat(filled) + emptyChar.repeat(empty);
}
