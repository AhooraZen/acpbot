import {
	renderCompactKeyValueNative,
	renderGroupedToolStatusMarkdownNative,
	renderModernStatusCardNative,
	resolvePhaseSpecNative,
} from "../../../utils/native-core";
import { redactRuntimeSecrets, redactSensitiveSecrets } from "../../../utils/secret-redactor";
import { toPersianDigits } from "./persian";
import { escapeHtml } from "./sanitizer";

export interface ToolPipelineItem {
	id: string;
	round: number;
	name: string;
	badge: string;
	title: string;
	preview: string;
	detail?: string;
	status: "running" | "done" | "error";
	startTime: number;
	endTime?: number;
	durationMs?: number;
	error?: string;
}

export interface PhaseSpec {
	readonly key: string;
	readonly icon: string;
	readonly activeEn: string;
	readonly doneEn: string;
	readonly activeFa: string;
	readonly doneFa: string;
	readonly unitEn: string;
	readonly unitFa: string;
}

const STRIP_HTML_TAGS_RE = /<[^>]+>/g;
const TG_THINKING_TAG_RE = /<tg-thinking\b[^>]*>[\s\S]*?<\/tg-thinking>|<\/?tg-thinking\b[^>]*>/gi;
const HTML_ENTITY_RE = /&(?:lt|gt|quot|#39|amp);/g;
const HTML_ENTITY_MAP: Readonly<Record<string, string>> = {
	"&lt;": "<",
	"&gt;": ">",
	"&quot;": '"',
	"&#39;": "'",
	"&amp;": "&",
};
const NEWLINES_RE = /[\r\n]+/g;
const MULTI_SPACE_RE = /\s{2,}/g;
const TABLE_CELL_ESCAPE_RE = /[|<>\r\n`]/g;
const MD_STRIP_RE = /[*_~`]+/g;
const TRIM_QUOTES_RE = /^[«»"'\s]+|[«»"'\s]+$/g;
const MAX_TOOL_TABLE_ROWS = 20;

function safeSliceUtf16(str: string, maxLen: number): string {
	if (str.length <= maxLen) return str;
	if (maxLen <= 1) return str.slice(0, Math.max(0, maxLen));
	let cut = maxLen - 1;
	const code = str.charCodeAt(cut - 1);
	if (code >= 0xd800 && code <= 0xdbff) {
		cut -= 1;
	}
	return `${str.slice(0, Math.max(0, cut))}…`;
}

function redactField(raw: string): string {
	if (raw.length < 8) return raw;
	return redactSensitiveSecrets(raw);
}

function redactItemRuntimeSecrets(item: ToolPipelineItem): ToolPipelineItem {
	const title = item.title ? redactRuntimeSecrets(item.title) : item.title;
	const preview = item.preview ? redactRuntimeSecrets(item.preview) : item.preview;
	const detail = item.detail ? redactRuntimeSecrets(item.detail) : item.detail;
	const error = item.error ? redactRuntimeSecrets(item.error) : item.error;
	if (
		title === item.title &&
		preview === item.preview &&
		detail === item.detail &&
		error === item.error
	) {
		return item;
	}
	return { ...item, title, preview, detail, error };
}

function redactItemsRuntimeSecrets(items: readonly ToolPipelineItem[]): ToolPipelineItem[] {
	let out: ToolPipelineItem[] | null = null;
	for (let i = 0; i < items.length; i++) {
		const item = items[i]!;
		const next = redactItemRuntimeSecrets(item);
		if (next !== item) {
			if (out === null) out = items.slice(0, i);
			out.push(next);
		} else if (out !== null) {
			out.push(item);
		}
	}
	return out ?? (items as ToolPipelineItem[]);
}

/**
 * Renders a clean modern card-based tool pipeline status message for Telegram.
 * Eliminates legacy ASCII cyberpunk box-drawing borders for responsive mobile layout.
 */
export function renderModernStatusCard(items: ToolPipelineItem[], isFa = false): string {
	if (!items || items.length === 0) return "";
	const safeItems = redactItemsRuntimeSecrets(items);
	return renderModernStatusCardNative(JSON.stringify(safeItems), isFa);
}

/**
 * Standard card formatter for structured responses and message summaries.
 */
export function renderCard(title: string, body: string, icon?: string): string {
	const iconPart = icon ? `${icon} ` : "";
	return `<b>${iconPart}${escapeHtml(title)}</b>\n${body}`;
}

/**
 * Formats a key-value list into compact bullet points.
 */
export function renderCompactKeyValue(
	pairs: Array<[string, string] | { key: string; value: string }>,
): string {
	if (!pairs || pairs.length === 0) return "";
	return renderCompactKeyValueNative(JSON.stringify(pairs));
}

export function stripHtmlAndNewlinesForStatus(raw: string): string {
	if (!raw) return "";
	let s = raw;
	if (s.includes("<")) {
		s = s.replace(TG_THINKING_TAG_RE, "");
		s = s.replace(STRIP_HTML_TAGS_RE, "");
	}
	if (s.includes("&")) s = s.replace(HTML_ENTITY_RE, (m) => HTML_ENTITY_MAP[m] ?? m);
	if (s.includes("\n") || s.includes("\r")) s = s.replace(NEWLINES_RE, " ");
	return s.trim();
}

export function escapePipeAndNewlines(text: string): string {
	if (!text) return "";
	let s = text;
	if (s.includes("|")) s = s.replaceAll("|", "\\|");
	if (s.includes("\n") || s.includes("\r")) s = s.replace(NEWLINES_RE, " ");
	return s.trim();
}

function escapeToolTableCell(raw: string, maxLen: number): string {
	if (!raw) return "";
	let s = redactField(raw);
	if (s.includes("<")) s = s.replace(TG_THINKING_TAG_RE, "");
	if (s.includes("|") || s.includes("<") || s.includes(">") || s.includes("\n") || s.includes("\r") || s.includes("`")) {
		s = s.replace(TABLE_CELL_ESCAPE_RE, (ch) => {
			if (ch === "|") return "\\|";
			if (ch === "<") return "&lt;";
			if (ch === ">") return "&gt;";
			if (ch === "`") return "'";
			return " ";
		});
	}
	if (s.includes("  ") || s.includes("\t")) s = s.replace(MULTI_SPACE_RE, " ");
	return safeSliceUtf16(s.trim(), maxLen);
}

function formatElapsedCompactSec(sec: number, isFa: boolean): string {
	const s = Math.max(1, Math.floor(Number.isFinite(sec) ? sec : 1));
	if (s < 60) {
		return isFa ? `${toPersianDigits(s)}s` : `${s}s`;
	}
	const m = Math.floor(s / 60);
	const rem = s % 60;
	if (m < 60) {
		const txt = rem > 0 ? `${m}m ${rem}s` : `${m}m`;
		return isFa ? toPersianDigits(txt) : txt;
	}
	const h = Math.floor(m / 60);
	const txt = `${h}h ${m % 60}m`;
	return isFa ? toPersianDigits(txt) : txt;
}

/**
 * Renders a compact 3-column Bot API 10.4 GitHub-Flavored Markdown (GFM) tool status table
 * (`Tool | Target | Time`) with monochrome status icons (`✓`, `✗`, `▸`) and safe cell escaping.
 */
export function renderToolStatusTable(
	items: readonly ToolPipelineItem[],
	isFa = false,
	options?: { chatId?: number; userId?: number; maxRows?: number },
): string {
	if (!items || items.length === 0) return "";

	const total = items.length;
	const maxRows =
		options?.maxRows !== undefined && options.maxRows > 0
			? Math.min(options.maxRows, MAX_TOOL_TABLE_ROWS)
			: MAX_TOOL_TABLE_ROWS;
	const startIdx = total > maxRows ? total - maxRows : 0;
	const now = Date.now();
	const lines: string[] = isFa
		? ["| ابزار | هدف | زمان |", "|:------|:----|-----:|"]
		: ["| Tool | Target | Time |", "|:-----|:-------|-----:|"];

	for (let i = startIdx; i < total; i++) {
		const item = items[i]!;
		const icon = item.status === "done" ? "✓" : item.status === "error" ? "✗" : "▸";
		const toolSource = item.name || item.badge || (isFa ? "ابزار" : "tool");
		const toolName = escapeToolTableCell(toolSource, 24) || (isFa ? "ابزار" : "tool");

		const rawTarget =
			item.preview || item.title || (item.status === "error" ? (item.error ?? "") : "");
		const cleanedTarget =
			rawTarget && rawTarget.trim().toLowerCase() !== toolSource.trim().toLowerCase()
				? escapeToolTableCell(rawTarget, 36)
				: "";
		const target = cleanedTarget || "—";

		let durText = "—";
		if (item.durationMs !== undefined && Number.isFinite(item.durationMs) && item.durationMs >= 0) {
			durText = formatDurationShort(item.durationMs, isFa);
		} else if (Number.isFinite(item.startTime) && item.startTime > 0) {
			durText = formatDurationShort(Math.max(0, now - item.startTime), isFa);
		}

		lines.push(`| ${icon} \`${toolName}\` | ${target} | ${durText} |`);
	}

	if (startIdx > 0) {
		lines.push(
			"",
			isFa ? `*… ${toPersianDigits(startIdx)} مورد قبلی*` : `*… ${startIdx} earlier*`,
		);
	}

	return lines.join("\n");
}

function findActiveToolState(items: readonly ToolPipelineItem[]): {
	active: ToolPipelineItem | undefined;
	runningCount: number;
	doneCount: number;
} {
	let active: ToolPipelineItem | undefined;
	let runningCount = 0;
	let doneCount = 0;
	for (let i = items.length - 1; i >= 0; i--) {
		const item = items[i]!;
		if (item.status === "running") {
			runningCount += 1;
			if (!active) active = item;
		} else {
			doneCount += 1;
		}
	}
	if (!active && items.length > 0) {
		active = items[items.length - 1];
	}
	return { active, runningCount, doneCount };
}

function extractActiveTitleAndPreview(
	active: ToolPipelineItem,
	isFa: boolean,
	stripMdFromTitle: boolean,
): { title: string; preview: string; showPreview: boolean } {
	const rawTitle =
		active.title || active.name || (isFa ? "در حال اجرای ابزار…" : "Executing tool…");
	let title = stripHtmlAndNewlinesForStatus(redactField(rawTitle));
	if (stripMdFromTitle && title) {
		title = title.replace(MD_STRIP_RE, "").trim();
	}
	title = safeSliceUtf16(title || (isFa ? "ابزار" : "Tool"), 48);

	const preview = active.preview
		? safeSliceUtf16(stripHtmlAndNewlinesForStatus(redactField(active.preview)), 44)
		: "";
	const normPreview = preview.toLowerCase().replace(TRIM_QUOTES_RE, "");
	const showPreview =
		normPreview.length > 0 && !title.toLowerCase().includes(normPreview);
	return { title, preview, showPreview };
}

function resolveElapsedSec(
	active: ToolPipelineItem | undefined,
	elapsedSec: number | undefined,
	nowMs: number,
): number {
	if (elapsedSec !== undefined && Number.isFinite(elapsedSec)) {
		return Math.max(1, Math.floor(elapsedSec));
	}
	const start = active && Number.isFinite(active.startTime) && active.startTime > 0 ? active.startTime : nowMs;
	return Math.max(1, Math.floor((nowMs - start) / 1000));
}

/**
 * Renders a sleek, single-line Markdown status for Group Chats via Bot API 10.x sendRichMessage.
 * Uses clean monochrome icons (`✓`, `▸`), inline code, and compact elapsed time.
 */
export function renderSingleLineToolMarkdown(
	items: readonly ToolPipelineItem[],
	isFa = false,
	elapsedSec?: number,
): string {
	if (!items || items.length === 0) {
		const elapsed = formatElapsedCompactSec(elapsedSec ?? 1, isFa);
		return isFa
			? `> ▸ **در حال تفکر…** · *${elapsed}*`
			: `> ▸ **Thinking…** · *${elapsed}*`;
	}

	const now = Date.now();
	const { active, runningCount, doneCount } = findActiveToolState(items);
	if (!active) return "";
	const elapsed = formatElapsedCompactSec(resolveElapsedSec(active, elapsedSec, now), isFa);
	const { title, preview, showPreview } = extractActiveTitleAndPreview(active, isFa, true);

	const previewPart = showPreview ? ` · \`${preview.replaceAll("`", "'")}\`` : "";
	const batchPart = items.length > 1 ? `\`[${doneCount}/${items.length}]\` ` : "";
	const extraPart = runningCount > 1 ? ` *(+${runningCount - 1})*` : "";
	const statusIcon = runningCount === 0 ? "✓" : "▸";

	return `> ${statusIcon} ${batchPart}**${title}**${previewPart}${extraPart} · *${elapsed}*`;
}

/**
 * Renders @mira-style status text for native `<tg-thinking>...</tg-thinking>` in sendRichMessageDraft (Private Chats).
 * Zero JSON serialization or FFI churn on repeated live draft ticks.
 */
export function renderMiraThinkingText(
	items: readonly ToolPipelineItem[],
	isFa = false,
	elapsedSec?: number,
): string {
	if (!items || items.length === 0) {
		const elapsed = formatElapsedCompactSec(elapsedSec ?? 1, isFa);
		return isFa ? `▸ در حال تفکر… ${elapsed}` : `▸ Thinking… ${elapsed}`;
	}

	const now = Date.now();
	const { active, runningCount } = findActiveToolState(items);
	if (!active) return "";
	const elapsed = formatElapsedCompactSec(resolveElapsedSec(active, elapsedSec, now), isFa);
	const { title, preview, showPreview } = extractActiveTitleAndPreview(active, isFa, false);

	const previewPart = showPreview ? ` (${preview})` : "";
	const extraPart = runningCount > 1 ? ` (+${runningCount - 1})` : "";
	return `${title}${previewPart}${extraPart} · ${elapsed}`;
}

export function resolvePhaseSpec(item: ToolPipelineItem, isFa: boolean): PhaseSpec {
	const safeItem = redactItemRuntimeSecrets(item);
	return resolvePhaseSpecNative(JSON.stringify(safeItem), isFa);
}

export function formatDurationShort(ms: number, isFa: boolean): string {
	const safeMs = Number.isFinite(ms) && ms > 0 ? ms : 0;
	const sec = Math.max(0.1, safeMs / 1000);
	if (sec < 10) {
		const formatted = sec.toFixed(1);
		return isFa ? `${toPersianDigits(formatted)} ثانیه` : `${formatted}s`;
	}
	const totalSec = Math.round(sec);
	if (totalSec < 60) {
		return isFa ? `${toPersianDigits(totalSec)} ثانیه` : `${totalSec}s`;
	}
	const mins = Math.floor(totalSec / 60);
	const remSec = totalSec % 60;
	if (mins < 60) {
		if (isFa) {
			return remSec > 0
				? `${toPersianDigits(mins)} دقیقه ${toPersianDigits(remSec)} ثانیه`
				: `${toPersianDigits(mins)} دقیقه`;
		}
		return remSec > 0 ? `${mins}m ${remSec}s` : `${mins}m`;
	}
	const hours = Math.floor(mins / 60);
	const remMin = mins % 60;
	if (isFa) {
		return remMin > 0
			? `${toPersianDigits(hours)} ساعت ${toPersianDigits(remMin)} دقیقه`
			: `${toPersianDigits(hours)} ساعت`;
	}
	return remMin > 0 ? `${hours}h ${remMin}m` : `${hours}h`;
}

/**
 * Renders a clean, grouped-phase RichMessage Markdown status card for Bot API 10.4+.
 * Collapses repeated tool calls into human-readable phases without ASCII bars or 4-column tables.
 */
export function renderGroupedToolStatusMarkdown(items: ToolPipelineItem[], isFa = false): string {
	if (!items || items.length === 0) return "";
	const safeItems = redactItemsRuntimeSecrets(items);
	return renderGroupedToolStatusMarkdownNative(JSON.stringify(safeItems), isFa, Date.now());
}
