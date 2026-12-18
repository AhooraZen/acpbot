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

interface MaskState {
	tokens: string[];
}

function maskSpan(state: MaskState, raw: string): string {
	const idx = state.tokens.length;
	state.tokens.push(raw);
	return `\uE000RICHPROT_${idx}\uE001`;
}

function unmaskAll(text: string, state: MaskState): string {
	let out = text;
	for (let i = state.tokens.length - 1; i >= 0; i--) {
		out = out.replaceAll(`\uE000RICHPROT_${i}\uE001`, state.tokens[i]!);
	}
	return out;
}

function isOnlyMaskToken(trimmed: string): boolean {
	return /^\uE000RICHPROT_\d+\uE001$/.test(trimmed);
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
		const openMatch = line.match(/^[ \t]*(`{3,}|~{3,})([^\r\n]*)\r?$/);
		if (openMatch) {
			const openFence = openMatch[1]!;
			const openChar = openFence[0]!;
			const info = openMatch[2] ?? "";
			if (!(openChar === "`" && info.includes("`"))) {
				let end = i + 1;
				while (end < lines.length) {
					const closeMatch = lines[end]!.match(/^[ \t]*(`{3,}|~{3,})[ \t]*\r?$/);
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

	const isChainHeader = (l: string) =>
		/^(?:During handling of the above exception, another exception occurred:|The above exception was the direct cause of the following exception:|Traceback\s+\(most recent call last\):)\s*\r?$/.test(
			l,
		);
	const isExceptionLine = (l: string) => /^[A-Za-z_][\w.]*(?::.*)?\r?$/.test(l);

	while (i < lines.length) {
		if (/^Traceback\s+\(most recent call last\):\s*\r?$/.test(lines[i]!)) {
			let j = i + 1;
			while (j < lines.length) {
				const cur = lines[j]!;
				if (/^[ \t]+\S/.test(cur) || isChainHeader(cur)) {
					j++;
					continue;
				}
				if (isExceptionLine(cur)) {
					j++;
					let peek = j;
					while (peek < lines.length && lines[peek]!.trim() === "") peek++;
					if (peek < lines.length && isChainHeader(lines[peek]!)) {
						j = peek;
						continue;
					}
					break;
				}
				if (cur.trim() === "") {
					let peek = j + 1;
					while (peek < lines.length && lines[peek]!.trim() === "") peek++;
					if (peek < lines.length && (isChainHeader(lines[peek]!) || /^[ \t]+File\s+"/.test(lines[peek]!))) {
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

	text = maskFencedCodeBlocks(text, state);

	text = text.replace(
		/<(details|aside|footer|blockquote|pre|code|tg-button-row|tg-collage|tg-slideshow)\b[^>]*>[\s\S]*?<\/\1>/gi,
		(m) => maskSpan(state, m),
	);

	text = text.replace(
		/<\/?(?:tg-[a-z-]+|details|summary|aside|footer|blockquote|pre|code|kbd|u|ins|s|strike|del|mark|sup|sub)\b[^>]*\/?>/gi,
		(m) => maskSpan(state, m),
	);

	text = text.replace(/\$\$[\s\S]+?\$\$/g, (m) => maskSpan(state, m));
	text = text.replace(/\\\[[\s\S]+?\\\]/g, (m) => maskSpan(state, m));
	text = text.replace(/\\\([\s\S]+?\\\)/g, (m) => maskSpan(state, m));
	text = text.replace(
		/(^|[^\w$\\])(\$(?!\s)[^$\r\n]*?[\\^_{}=<>+\-*/][^$\r\n]*?(?<!\s)\$)(?!\d)/gm,
		(_m, pre: string, math: string) => `${pre}${maskSpan(state, math)}`,
	);

	text = text.replace(/`[^`\r\n]+`/g, (m) => maskSpan(state, m));

	text = text.replace(/!?\[[^\]]+\]\([^)\s]+\)/g, (m) => maskSpan(state, m));
	text = text.replace(/\b(?:https?|tg|file):\/\/[^\s<>()]+/gi, (m) => maskSpan(state, m));

	text = maskPythonTracebacks(text, state);
	text = text.replace(
		/^(?:Uncaught\s+)?(?:[A-Z][A-Za-z0-9_]*Error|Error|Exception|Panic)\s*:[^\n]*(?:\n(?:[ \t]+(?:at\s+\S+|\.\.\.|Caused by:)[^\n]*))+$/gm,
		(m) => maskSpan(state, m),
	);

	text = text.replace(/^[ \t]*[\[{][^\n]*\n[\s\S]*?\n[ \t]*[\]}][ \t]*$/gm, (m) => {
		try {
			JSON.parse(m.trim());
			return maskSpan(state, m);
		} catch {
			return m;
		}
	});

	return text;
}

function isProtectedOrRichLine(line: string): boolean {
	const trimmed = line.trim();
	if (!trimmed) return true;
	if (isOnlyMaskToken(trimmed)) return true;
	if (MONOCHROME_PREFIX_RE.test(trimmed)) return true;
	if (ALREADY_RICH_LINE_RE.test(trimmed)) return true;
	if (STACK_TRACE_START_RE.test(trimmed) || STACK_FRAME_RE.test(line)) return true;
	if (isPureJsonPayload(trimmed) || /^[{}\[\]]/.test(trimmed)) return true;
	return false;
}

function isPlainKvCandidate(line: string): { key: string; value: string } | null {
	const trimmed = line.trim();
	if (!trimmed || isProtectedOrRichLine(line)) return null;
	if (RICH_MARKDOWN_STRUCTURE_RE.test(trimmed)) return null;
	if (ASIDE_LEAD_RE.test(trimmed)) return null;
	for (const { re } of CALLOUT_PATTERNS) {
		if (re.test(trimmed)) return null;
	}
	const match = trimmed.match(KV_LINE_RE);
	if (!match) return null;
	const key = match[1]!.trim();
	const value = match[2]!.trim();
	if (/^(?:https?|ftp|file|tg|mailto)$/i.test(key)) return null;
	if (/^\d{1,2}$/.test(key) && /^\d{2}/.test(value)) return null;
	if (!value) return null;
	return { key, value };
}

function escapeTableCell(s: string): string {
	return s.replace(/\|/g, "\\|").trim();
}

function transformCalloutLine(line: string): string | null {
	const trimmed = line.trim();
	if (!trimmed || isProtectedOrRichLine(line)) return null;
	if (STACK_TRACE_START_RE.test(trimmed)) return null;
	const asideMatch = trimmed.match(ASIDE_LEAD_RE);
	if (asideMatch) {
		const label = asideMatch[1]!.trim();
		const body = asideMatch[2]!.trim();
		const indent = line.match(/^\s*/)?.[0] ?? "";
		return `${indent}<aside>${body}<cite>${label}</cite></aside>`;
	}
	for (const { re, marker } of CALLOUT_PATTERNS) {
		const m = trimmed.match(re);
		if (m) {
			const label = m[1]!;
			const body = m[2]!;
			const indent = line.match(/^\s*/)?.[0] ?? "";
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
	if (!rawText || !rawText.trim()) return rawText;

	const leadingWs = rawText.match(/^\s*/)?.[0] ?? "";
	const trailingWs = rawText.match(/\s*$/)?.[0] ?? "";
	const trimmedCore = rawText.trim();

	if (isPureJsonPayload(trimmedCore)) return rawText;
	if (STACK_TRACE_START_RE.test(trimmedCore) && /\n[ \t]+(?:at\s+\S|File\s+")/.test(trimmedCore)) {
		return rawText;
	}

	let directivePrefix = "";
	let working = trimmedCore;
	const directiveMatch = working.match(/^<!--rich:no-collapse-->\s*/);
	if (directiveMatch) {
		directivePrefix = directiveMatch[0];
		working = working.slice(directivePrefix.length);
		if (!working.trim()) return rawText;
	}

	const isFa = options?.isFa ?? PERSIAN_ARABIC_RE.test(working);
	const state: MaskState = { tokens: [] };
	const masked = protectSensitiveSpans(working, state);

	const srcLines = masked.split(/\r?\n/);
	let changed = false;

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
				const hKey = isFa ? "مورد" : "Field";
				const hVal = isFa ? "مقدار" : "Value";
				lines.push(`| ${hKey} | ${hVal} |`);
				lines.push("|:------|:------|");
				for (const r of run) {
					lines.push(`| **${escapeTableCell(r.key)}** | ${escapeTableCell(r.value)} |`);
				}
			} else {
				for (const r of run) {
					const indent = r.raw.match(/^\s*/)?.[0] ?? "";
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
		const trimmed = lines[k]!.trim();
		if (!trimmed || isProtectedOrRichLine(lines[k]!) || RICH_MARKDOWN_STRUCTURE_RE.test(trimmed)) {
			continue;
		}
		const hdrMatch = trimmed.match(SECTION_HEADER_LINE_RE);
		if (!hdrMatch) continue;
		const title = hdrMatch[1]!.trim();
		if (/^(?:https?|ftp|file|tg|mailto|error|warning|note|tip)$/i.test(title)) continue;
		let nextNonEmpty = k + 1;
		while (nextNonEmpty < lines.length && lines[nextNonEmpty]!.trim() === "") nextNonEmpty++;
		if (nextNonEmpty < lines.length && LIST_START_LINE_RE.test(lines[nextNonEmpty]!)) {
			lines[k] = `### ${title}`;
			changed = true;
		}
	}

	if (!changed) return rawText;
	const restored = unmaskAll(lines.join("\n"), state);
	return `${leadingWs}${directivePrefix}${restored}${trailingWs}`;
}
