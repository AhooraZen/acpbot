/**
 * Idempotent assistant-reply enhancer that upgrades structural plain-text patterns
 * (summaries/verdicts, callouts, key-value blocks, section headings) into genuine
 * Telegram Bot API 10.4 Rich Markdown blocks (`<aside>`, `| Field | Value |` tables,
 * `>` blockquotes, `###` headings) without adding noisy symbol prefixes to ordinary prose.
 *
 * Preserves code blocks (including nested variable-length fences), inline code, URLs,
 * LaTeX math, blockquotes, JSON payloads, stack traces, existing Markdown/HTML, and RTL text.
 */

const PERSIAN_ARABIC_RE = /[\u0600-\u06FF\u0750-\u077F\uFB50-\uFDFF\uFE70-\uFEFF]/;

const MONOCHROME_PREFIX_RE =
	/^\s*(?:[•▪▫▸◆◇●○✓✗⚙★✦➤↻]|(?:⚠|ℹ)\uFE0E?)\s+\S/m;

const ALREADY_RICH_LINE_RE =
	/^\s*(?:#{1,6}\s+\S|>\s*\S|\*\*>\s*\S|[-*+]\s+\S|(?:\d+|[۰-۹]+)[.)]\s+\S|\|.+\||(?:---|\*\*\*|___)\s*$)/m;

const RICH_MARKDOWN_STRUCTURE_RE =
	/(?:\*\*[^*\r\n]+\*\*|__[^_\r\n]+__|~~\S[\s\S]*?\S~~|==[^=\r\n]+==|\|\|[^|\r\n]+\|\||`[^`\r\n]+`|<\/?(?:details|summary|aside|footer|blockquote|pre|code|u|ins|s|strike|del|mark|sup|sub|tg-[a-z-]+)\b)/i;

const KV_LINE_RE =
	/^([A-Za-z0-9\u0600-\u06FF][A-Za-z0-9\u0600-\u06FF _./-]{1,36}):\s+(.+)$/;

const SECTION_HEADER_LINE_RE =
	/^([A-Za-z0-9\u0600-\u06FF][A-Za-z0-9\u0600-\u06FF _./-]{1,48}):\s*$/;

const LIST_START_LINE_RE = /^\s*(?:[-*+]\s+(?:\[[ xX]\]\s+)?\S|(?:\d+|[۰-۹]+)[.)]\s+\S|\|.+\|)/;

const STACK_TRACE_START_RE =
	/^(?:(?:Uncaught\s+)?(?:[A-Z][A-Za-z0-9_]*Error|Error|Exception|Panic|Traceback(?:\s+\(most recent call last\))?)\s*:|at\s+\S+\s*\()/;

const STACK_FRAME_RE = /^\s+(?:at\s+\S+|File\s+"[^"]+",\s+line\s+\d+|Caused by:)/;

const ASIDE_LEAD_RE = /^(Summary|Overview|Verdict|Takeaway|TL;?DR|خلاصه|نتیجه)\s*:\s+(.+)$/i;

const CALLOUT_PATTERNS: ReadonlyArray<{
	re: RegExp;
	marker: string;
}> = [
	{
		re: /^(Note|Info|Notice|نکته|توجه|اطلاع)\s*:\s+(.+)$/i,
		marker: "ℹ\uFE0E",
	},
	{
		re: /^(Warning|Caution|Alert|Danger|Important|هشدار|اخطار)\s*:\s+(.+)$/i,
		marker: "⚠\uFE0E",
	},
	{
		re: /^(Tip|Hint|پیشنهاد)\s*:\s+(.+)$/i,
		marker: "✦",
	},
];

const MASK_TOKEN_ONLY_RE = /^\uE000RICHPROT_\d+\uE001$/;
const MASK_TOKEN_GLOBAL_RE = /\uE000RICHPROT_(\d+)\uE001/g;
const FENCE_OPEN_RE = /^[ \t]*(`{3,}|~{3,})([^\r\n]*)\r?$/;
const FENCE_CLOSE_RE = /^[ \t]*(`{3,}|~{3,})[ \t]*\r?$/;
const PY_TRACEBACK_START_RE = /^Traceback\s+\(most recent call last\):\s*\r?$/;
const PY_CHAIN_HEADER_RE =
	/^(?:During handling of the above exception, another exception occurred:|The above exception was the direct cause of the following exception:|Traceback\s+\(most recent call last\):)\s*\r?$/;
const PY_EXCEPTION_LINE_RE = /^[A-Za-z_][\w.]*(?::.*)?\r?$/;
const PY_INDENTED_LINE_RE = /^[ \t]+\S/;
const PY_FILE_LINE_RE = /^[ \t]+File\s+"/;
const RICH_BLOCK_TAG_RE =
	/<(details|aside|footer|blockquote|pre|code|tg-button-row|tg-collage|tg-slideshow)\b[^>]*>[\s\S]*?<\/\1>/gi;
const RICH_INLINE_TAG_RE =
	/<\/?(?:tg-[a-z-]+|details|summary|aside|footer|blockquote|pre|code|kbd|u|ins|s|strike|del|mark|sup|sub)\b[^>]*\/?>/gi;
const DISPLAY_DOLLAR_RE = /\$\$[\s\S]+?\$\$/g;
const DISPLAY_BRACKET_RE = /\\\[[\s\S]+?\\\]/g;
const INLINE_PAREN_RE = /\\\([\s\S]+?\\\)/g;
const INLINE_MATH_RE =
	/(^|[^\w$\\])(\$(?!\s)[^$\r\n]*?[\\^_{}=<>+\-*/][^$\r\n]*?(?<!\s)\$)(?!\d)/gm;
const INLINE_CODE_RE = /`[^`\r\n]+`/g;
const MD_LINK_RE = /!?\[[^\]]+\]\([^)\s]+\)/g;
const RAW_URL_RE = /\b(?:https?|tg|file):\/\/[^\s<>()]+/gi;
const JS_STACK_BLOCK_RE =
	/^(?:Uncaught\s+)?(?:[A-Z][A-Za-z0-9_]*Error|Error|Exception|Panic)\s*:[^\n]*(?:\n(?:[ \t]+(?:at\s+\S+|\.\.\.|Caused by:)[^\n]*))+$/gm;
const MULTILINE_JSON_RE = /^[ \t]*[\[{][^\n]*\n[\s\S]*?\n[ \t]*[\]}][ \t]*$/gm;
const KV_SCHEME_KEY_RE = /^(?:https?|ftp|file|tg|mailto)$/i;
const KV_HOUR_KEY_RE = /^\d{1,2}$/;
const KV_MIN_VAL_RE = /^\d{2}/;
const HEADER_EXCLUDED_RE = /^(?:https?|ftp|file|tg|mailto|error|warning|note|tip)$/i;
const LEADING_INDENT_RE = /^\s*/;
const STACK_TRACE_BODY_RE = /\n[ \t]+(?:at\s+\S|File\s+")/;
const DIRECTIVE_PREFIX_RE = /^<!--rich:no-collapse-->\s*/;
const LINE_SPLIT_RE = /\r?\n/;

interface MaskState {
	tokens: string[];
}

function maskSpan(state: MaskState, raw: string): string {
	const idx = state.tokens.length;
	state.tokens.push(raw);
	return `\uE000RICHPROT_${idx}\uE001`;
}

function unmaskAll(text: string, state: MaskState): string {
	if (state.tokens.length === 0) return text;
	let out = text;
	for (let pass = 0; pass < 4 && out.includes("\uE000RICHPROT_"); pass++) {
		out = out.replace(MASK_TOKEN_GLOBAL_RE, (_m, idxStr: string) => state.tokens[Number(idxStr)] ?? "");
	}
	return out;
}

function isOnlyMaskToken(trimmed: string): boolean {
	return (
		trimmed.charCodeAt(0) === 0xe000 &&
		trimmed.charCodeAt(trimmed.length - 1) === 0xe001 &&
		MASK_TOKEN_ONLY_RE.test(trimmed)
	);
}

function isPureJsonPayload(trimmed: string): boolean {
	if (
		!(
			(trimmed.startsWith("{") && trimmed.endsWith("}")) ||
			(trimmed.startsWith("[") && trimmed.endsWith("]"))
		)
	) {
		return false;
	}
	try {
		JSON.parse(trimmed);
		return true;
	} catch {
		return false;
	}
}

function maskFencedCodeBlocks(input: string, state: MaskState): string {
	const lines = input.split("\n");
	const out: string[] = [];
	let i = 0;

	while (i < lines.length) {
		const line = lines[i]!;
		const openMatch = (line.includes("```") || line.includes("~~~")) ? line.match(FENCE_OPEN_RE) : null;
		if (openMatch) {
			const openFence = openMatch[1]!;
			const openChar = openFence[0]!;
			const info = openMatch[2] ?? "";
			if (!(openChar === "`" && info.includes("`"))) {
				let end = i + 1;
				while (end < lines.length) {
					const closeLine = lines[end]!;
					const closeMatch = closeLine.includes(openChar) ? closeLine.match(FENCE_CLOSE_RE) : null;
					if (
						closeMatch &&
						closeMatch[1]![0] === openChar &&
						closeMatch[1]!.length >= openFence.length
					) {
						end++;
						break;
					}
					end++;
				}
				out.push(maskSpan(state, lines.slice(i, end).join("\n")));
				i = end;
				continue;
			}
		}
		out.push(line);
		i++;
	}

	return out.join("\n");
}

function maskPythonTracebacks(input: string, state: MaskState): string {
	const lines = input.split("\n");
	const out: string[] = [];
	let i = 0;

	while (i < lines.length) {
		if (PY_TRACEBACK_START_RE.test(lines[i]!)) {
			let j = i + 1;
			while (j < lines.length) {
				const cur = lines[j]!;
				if (PY_INDENTED_LINE_RE.test(cur) || PY_CHAIN_HEADER_RE.test(cur)) {
					j++;
					continue;
				}
				if (PY_EXCEPTION_LINE_RE.test(cur)) {
					j++;
					let peek = j;
					while (peek < lines.length && lines[peek]!.trim() === "") peek++;
					if (peek < lines.length && PY_CHAIN_HEADER_RE.test(lines[peek]!)) {
						j = peek;
						continue;
					}
					break;
				}
				if (cur.trim() === "") {
					let peek = j + 1;
					while (peek < lines.length && lines[peek]!.trim() === "") peek++;
					if (
						peek < lines.length &&
						(PY_CHAIN_HEADER_RE.test(lines[peek]!) || PY_FILE_LINE_RE.test(lines[peek]!))
					) {
						j = peek;
						continue;
					}
				}
				break;
			}
			out.push(maskSpan(state, lines.slice(i, j).join("\n")));
			i = j;
			continue;
		}
		out.push(lines[i]!);
		i++;
	}

	return out.join("\n");
}

function protectSensitiveSpans(input: string, state: MaskState): string {
	let text = input;

	if (text.includes("```") || text.includes("~~~")) {
		text = maskFencedCodeBlocks(text, state);
	}

	if (text.includes("<")) {
		text = text.replace(RICH_BLOCK_TAG_RE, (m) => maskSpan(state, m));
		text = text.replace(RICH_INLINE_TAG_RE, (m) => maskSpan(state, m));
	}

	if (text.includes("$")) {
		if (text.includes("$$")) {
			text = text.replace(DISPLAY_DOLLAR_RE, (m) => maskSpan(state, m));
		}
		text = text.replace(INLINE_MATH_RE, (_m, pre: string, math: string) => `${pre}${maskSpan(state, math)}`);
	}
	if (text.includes("\\")) {
		text = text.replace(DISPLAY_BRACKET_RE, (m) => maskSpan(state, m));
		text = text.replace(INLINE_PAREN_RE, (m) => maskSpan(state, m));
	}

	if (text.includes("`")) {
		text = text.replace(INLINE_CODE_RE, (m) => maskSpan(state, m));
	}

	if (text.includes("](")) {
		text = text.replace(MD_LINK_RE, (m) => maskSpan(state, m));
	}
	if (text.includes("://")) {
		text = text.replace(RAW_URL_RE, (m) => maskSpan(state, m));
	}

	if (text.includes("Traceback")) {
		text = maskPythonTracebacks(text, state);
	}
	if (
		text.includes("\n") &&
		(text.includes("Error") || text.includes("Exception") || text.includes("Panic"))
	) {
		text = text.replace(JS_STACK_BLOCK_RE, (m) => maskSpan(state, m));
	}

	if (text.includes("\n") && (text.includes("{") || text.includes("["))) {
		text = text.replace(MULTILINE_JSON_RE, (m) => {
			try {
				JSON.parse(m.trim());
				return maskSpan(state, m);
			} catch {
				return m;
			}
		});
	}

	return text;
}

function isProtectedOrRichLine(line: string, trimmed: string): boolean {
	if (!trimmed) return true;
	const first = trimmed.charCodeAt(0);
	// Pure JSON / bracket-led lines (`{`, `}`, `[`, `]`)
	if (first === 123 || first === 125 || first === 91 || first === 93) return true;
	if (isOnlyMaskToken(trimmed)) return true;
	if (MONOCHROME_PREFIX_RE.test(trimmed)) return true;
	if (ALREADY_RICH_LINE_RE.test(trimmed)) return true;
	if (STACK_TRACE_START_RE.test(trimmed) || STACK_FRAME_RE.test(line)) return true;
	return false;
}

function isPlainKvCandidate(line: string): { key: string; value: string } | null {
	if (!line.includes(":")) return null;
	const trimmed = line.trim();
	if (!trimmed || isProtectedOrRichLine(line, trimmed)) return null;
	if (RICH_MARKDOWN_STRUCTURE_RE.test(trimmed)) return null;
	if (ASIDE_LEAD_RE.test(trimmed)) return null;
	for (const { re } of CALLOUT_PATTERNS) {
		if (re.test(trimmed)) return null;
	}
	const match = trimmed.match(KV_LINE_RE);
	if (!match) return null;
	const key = match[1]!.trim();
	const value = match[2]!.trim();
	if (KV_SCHEME_KEY_RE.test(key)) return null;
	if (KV_HOUR_KEY_RE.test(key) && KV_MIN_VAL_RE.test(value)) return null;
	if (!value) return null;
	return { key, value };
}

function escapeTableCell(s: string): string {
	return s.includes("|") ? s.replaceAll("|", "\\|").trim() : s.trim();
}

function transformCalloutLine(line: string): string | null {
	if (!line.includes(":")) return null;
	const trimmed = line.trim();
	if (!trimmed || isProtectedOrRichLine(line, trimmed)) return null;
	const asideMatch = trimmed.match(ASIDE_LEAD_RE);
	if (asideMatch) {
		const label = asideMatch[1]!.trim();
		const body = asideMatch[2]!.trim();
		const indent = line.match(LEADING_INDENT_RE)?.[0] ?? "";
		return `${indent}<aside>${body}<cite>${label}</cite></aside>`;
	}
	for (const { re, marker } of CALLOUT_PATTERNS) {
		const m = trimmed.match(re);
		if (m) {
			const label = m[1]!;
			const body = m[2]!;
			const indent = line.match(LEADING_INDENT_RE)?.[0] ?? "";
			return `${indent}> ${marker} **${label}:** ${body}`;
		}
	}
	return null;
}

/**
 * Upgrade structural plain-text patterns into native Bot API 10.4 Rich Markdown:
 * - Summary/Verdict/TL;DR lead-ins -> native `<aside>...<cite>...</cite></aside>` pull-quote cards
 * - Callout prefixes (`Note:`, `Warning:`, `Tip:`, etc.) -> blockquotes (`> ℹ︎ **Note:** ...`)
 * - 3+ consecutive concise `Key: Value` lines -> native GFM pipe table (`| Field | Value |`)
 * - Plain `Title:` headings directly above lists/tables -> `### Title` headings
 * Ordinary conversational prose stays clean and natural without injected dingbat prefixes.
 */
export function enhanceReplyToRichMarkdown(
	rawText: string,
	options?: { isFa?: boolean },
): string {
	if (!rawText) return rawText;
	// Every transformation pass (callouts/asides, Key: Value tables, Title: headings) requires `:`.
	if (!rawText.includes(":")) return rawText;
	const trimmedCore = rawText.trim();
	if (!trimmedCore) return rawText;

	if (isPureJsonPayload(trimmedCore)) return rawText;
	if (
		trimmedCore.includes("\n") &&
		STACK_TRACE_START_RE.test(trimmedCore) &&
		STACK_TRACE_BODY_RE.test(trimmedCore)
	) {
		return rawText;
	}

	let directivePrefix = "";
	let working = trimmedCore;
	if (working.startsWith("<!--rich:no-collapse-->")) {
		const directiveMatch = working.match(DIRECTIVE_PREFIX_RE);
		if (directiveMatch) {
			directivePrefix = directiveMatch[0];
			working = working.slice(directivePrefix.length);
			if (!working.trim() || !working.includes(":")) return rawText;
		}
	}

	const state: MaskState = { tokens: [] };
	const masked = protectSensitiveSpans(working, state);
	if (!masked.includes(":")) return rawText;

	const srcLines = masked.split(LINE_SPLIT_RE);
	let changed = false;
	let resolvedIsFa: boolean | undefined = options?.isFa;

	// Pass 1: Callouts & Summary/Verdict aside cards
	for (let i = 0; i < srcLines.length; i++) {
		const converted = transformCalloutLine(srcLines[i]!);
		if (converted !== null) {
			srcLines[i] = converted;
			changed = true;
		}
	}

	// Pass 2: Runs of 3+ consecutive plain `Key: Value` lines -> native GFM pipe table
	const lines: string[] = [];
	let i = 0;
	while (i < srcLines.length) {
		const firstKv = isPlainKvCandidate(srcLines[i]!);
		if (!firstKv) {
			lines.push(srcLines[i]!);
			i++;
			continue;
		}
		const run: Array<{ key: string; value: string; raw: string }> = [
			{ ...firstKv, raw: srcLines[i]! },
		];
		let j = i + 1;
		while (j < srcLines.length) {
			const nextKv = isPlainKvCandidate(srcLines[j]!);
			if (!nextKv) break;
			run.push({ ...nextKv, raw: srcLines[j]! });
			j++;
		}
		if (run.length >= 3) {
			const allCompact = run.every((r) => r.key.length <= 28 && r.value.length <= 120);
			if (lines.length > 0 && lines[lines.length - 1]!.trim() !== "") {
				lines.push("");
			}
			if (allCompact) {
				if (resolvedIsFa === undefined) {
					resolvedIsFa = PERSIAN_ARABIC_RE.test(working);
				}
				const hKey = resolvedIsFa ? "مورد" : "Field";
				const hVal = resolvedIsFa ? "مقدار" : "Value";
				lines.push(`| ${hKey} | ${hVal} |`);
				lines.push("|:------|:------|");
				for (const r of run) {
					lines.push(`| **${escapeTableCell(r.key)}** | ${escapeTableCell(r.value)} |`);
				}
			} else {
				for (const r of run) {
					const indent = r.raw.match(LEADING_INDENT_RE)?.[0] ?? "";
					lines.push(`${indent}- **${r.key}:** ${r.value}`);
				}
			}
			if (j < srcLines.length && srcLines[j]!.trim() !== "") {
				lines.push("");
			}
			changed = true;
		} else {
			for (const r of run) lines.push(r.raw);
		}
		i = j;
	}

	// Pass 3: Plain `Title:` header directly above a list/table -> native `### Title`
	for (let k = 0; k + 1 < lines.length; k++) {
		const rawLine = lines[k]!;
		if (!rawLine.includes(":")) continue;
		const trimmed = rawLine.trim();
		if (!trimmed || isProtectedOrRichLine(rawLine, trimmed) || RICH_MARKDOWN_STRUCTURE_RE.test(trimmed)) {
			continue;
		}
		const hdrMatch = trimmed.match(SECTION_HEADER_LINE_RE);
		if (!hdrMatch) continue;
		const title = hdrMatch[1]!.trim();
		if (HEADER_EXCLUDED_RE.test(title)) continue;
		let nextNonEmpty = k + 1;
		while (nextNonEmpty < lines.length && lines[nextNonEmpty]!.trim() === "") nextNonEmpty++;
		if (nextNonEmpty < lines.length && LIST_START_LINE_RE.test(lines[nextNonEmpty]!)) {
			lines[k] = `### ${title}`;
			changed = true;
		}
	}

	if (!changed) return rawText;
	const coreStart = rawText.indexOf(trimmedCore);
	const leadingWs = coreStart > 0 ? rawText.slice(0, coreStart) : "";
	const trailingStart = coreStart + trimmedCore.length;
	const trailingWs = trailingStart < rawText.length ? rawText.slice(trailingStart) : "";
	const restored = unmaskAll(lines.join("\n"), state);
	return `${leadingWs}${directivePrefix}${restored}${trailingWs}`;
}
