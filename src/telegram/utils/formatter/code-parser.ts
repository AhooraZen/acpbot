import {
	detectCodeLanguageNative,
	extractCodeAndCommandCopyItemsNative,
	extractRichButtonsNative,
	injectRichCodeCopyButtonsNative,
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

const FENCED_CODE_RE =
	/(^|\r?\n)[ \t]*(`{3,}|~{3,})[^\r\n]*\r?\n[\s\S]*?(?:\r?\n[ \t]*\2[ \t]*(?=\r?\n|$)|$)/g;
const HTML_PRE_RE = /<pre\b[^>]*>[\s\S]*?<\/pre>/gi;
const HTML_CODE_RE = /<code\b[^>]*>[\s\S]*?<\/code>/gi;
const INLINE_BACKTICK_RE = /(?<!`)(`+)([^\r\n]*?)(?<!`)\1(?!`)/g;
const INLINE_BACKTICK_NONEMPTY_RE = /(?<!`)(`+)(?!`)[^\r\n]*?(?<!`)\1(?!`)/g;
const TG_BUTTON_TAG_RE = /<tg-button[\s>]/i;
const TG_BUTTON_SUBSTR_RE = /<tg-button/i;

/**
 * Stash fenced, HTML pre/code, and inline code spans, run transform on the rest,
 * and restore original code spans verbatim.
 */
export function transformOutsideCodeBlocks(
	text: string,
	transform: (input: string) => string,
): string {
	if (!text) return text;
	const hasBacktick = text.includes("`");
	const hasTilde = text.includes("~~~");
	const hasLt = text.includes("<");
	if (!hasBacktick && !hasTilde && !hasLt) {
		return transform(text);
	}
	const nonce = Math.random().toString(36).slice(2, 10);
	const stashed: string[] = [];
	const stash = (match: string): string => {
		const token = `___CODE_STASH_${nonce}_${stashed.length}___`;
		stashed.push(match);
		return token;
	};
	let masked = text;
	if (hasBacktick || hasTilde) {
		masked = masked.replace(FENCED_CODE_RE, (m, leading: string) =>
			leading ? `${leading}${stash(m.slice(leading.length))}` : stash(m),
		);
	}
	if (hasLt) {
		masked = masked.replace(HTML_PRE_RE, stash).replace(HTML_CODE_RE, stash);
	}
	if (hasBacktick) {
		masked = masked.replace(INLINE_BACKTICK_RE, stash);
	}

	let restored = transform(masked);
	if (stashed.length === 0) return restored;
	const tokenRe = new RegExp(`___CODE_STASH_${nonce}_(\\d+)___`, "g");
	for (let pass = 0; pass < 10 && tokenRe.test(restored); pass++) {
		tokenRe.lastIndex = 0;
		restored = restored.replace(tokenRe, (_, idxStr: string) => {
			const idx = Number(idxStr);
			return stashed[idx] ?? "";
		});
		tokenRe.lastIndex = 0;
	}
	return restored;
}

export function hasRichButtonsOutsideCode(text: string): boolean {
	if (!text || !TG_BUTTON_TAG_RE.test(text)) return false;
	let found = false;
	transformOutsideCodeBlocks(text, (outside) => {
		if (TG_BUTTON_TAG_RE.test(outside)) found = true;
		return outside;
	});
	return found;
}

/**
 * Stash fenced (``` / ~~~) and inline (`...`) code spans so markup parsers
 * never hijack <tg-button-row> or <tg-button> examples shown inside code blocks.
 */
function stashCodeSpansForButtonParsing(text: string): string {
	const hasBacktick = text.includes("`");
	const hasTilde = text.includes("~~~");
	const hasLt = text.includes("<");
	if (!hasBacktick && !hasTilde && !hasLt) return text;
	let idx = 0;
	let out = text;
	if (hasBacktick || hasTilde) {
		out = out.replace(FENCED_CODE_RE, (_m, leading: string) => {
			idx += 1;
			return `${leading}___CODE_BLOCK_${idx}___`;
		});
	}
	if (hasLt) {
		out = out
			.replace(HTML_PRE_RE, () => {
				idx += 1;
				return `___HTML_PRE_${idx}___`;
			})
			.replace(HTML_CODE_RE, () => {
				idx += 1;
				return `___HTML_CODE_${idx}___`;
			});
	}
	if (hasBacktick) {
		out = out.replace(INLINE_BACKTICK_NONEMPTY_RE, () => {
			idx += 1;
			return `___INLINE_CODE_${idx}___`;
		});
	}
	return out;
}

export function sanitizeFallbackInlineKeyboard(
	rows: Array<Array<Record<string, unknown>>>,
): Array<Array<Record<string, unknown>>> {
	const sanitized: Array<Array<Record<string, unknown>>> = [];
	for (const row of rows) {
		if (!Array.isArray(row) || row.length === 0) continue;
		const cleanRow: Array<Record<string, unknown>> = [];
		for (const btn of row) {
			if (!btn || typeof btn !== "object") continue;
			// Strip RichMessageButton-only fields (`disabled`, `link`):
			// Telegram rejects them on standard sendMessage InlineKeyboardButton with HTTP 400.
			const { disabled: _disabled, link: _link, ...rest } = btn;
			const hasAction = VALID_INLINE_BUTTON_ACTION_KEYS.some(
				(k) => rest[k] !== undefined && rest[k] !== null && rest[k] !== "",
			);
			if (!hasAction) continue;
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

export function injectRichCodeCopyButtons(markdown: string, isFa: boolean = true): string {
	if (!markdown || !markdown.includes("```")) return markdown;
	return injectRichCodeCopyButtonsNative(markdown, isFa);
}

export function extractRichAndCopyButtonsAsInlineKeyboard(
	rawText: string,
	isFa: boolean = true,
): Array<Array<Record<string, unknown>>> {
	if (!rawText) return [];
	// Fast path: when there are no <tg-button tags, stashing code spans is unnecessary
	// and a single native call handles both fenced code blocks and shell commands.
	const hasTgButtons = TG_BUTTON_SUBSTR_RE.test(rawText);
	const inputForNative = hasTgButtons ? stashCodeSpansForButtonParsing(rawText) : rawText;
	const extractedRows = extractRichButtonsNative(inputForNative, isFa).inlineKeyboard;
	const rows = sanitizeFallbackInlineKeyboard(extractedRows);

	// Preserve automatic copy_text buttons for fenced code blocks masked by stashing
	if (hasTgButtons && rawText.includes("```")) {
		const existingCopyTexts = new Set<string>();
		for (const row of rows) {
			for (const btn of row) {
				const ct = btn.copy_text as { text?: string } | undefined;
				if (typeof ct?.text === "string") {
					existingCopyTexts.add(ct.text);
				}
			}
		}
		const codeItems = extractCodeAndCommandCopyItems(rawText, isFa);
		for (const item of codeItems) {
			const clean = item.cleanCopyText;
			if (!clean || clean.length > MAX_TELEGRAM_COPY_TEXT_LENGTH || existingCopyTexts.has(clean)) {
				continue;
			}
			existingCopyTexts.add(clean);
			rows.push([
				{
					text: item.copyLabel || (isFa ? "◈ کپی کد" : "◈ Copy Code"),
					copy_text: { text: clean },
					style: "primary",
				},
			]);
		}
	}

	return rows;
}
