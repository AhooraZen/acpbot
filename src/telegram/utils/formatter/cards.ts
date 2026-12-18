import {
	renderCompactKeyValueNative,
	renderGroupedToolStatusMarkdownNative,
	renderMiraThinkingTextNative,
	renderModernStatusCardNative,
	renderSingleLineToolMarkdownNative,
	renderToolStatusTableNative,
	resolvePhaseSpecNative,
} from "../../../utils/native-core";
import { redactRuntimeSecrets } from "../../../utils/secret-redactor";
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

function redactItemsRuntimeSecrets(items: ToolPipelineItem[]): ToolPipelineItem[] {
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
	return out ?? items;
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

const STRIP_HTML_TAGS_RE = /<[^>]+>/g;
const NEWLINES_RE = /[\r\n]+/g;

export function stripHtmlAndNewlinesForStatus(raw: string): string {
	return raw
		.replace(STRIP_HTML_TAGS_RE, "")
		.replace(/&lt;/g, "<")
		.replace(/&gt;/g, ">")
		.replace(/&quot;/g, '"')
		.replace(/&#39;/g, "'")
		.replace(/&amp;/g, "&")
		.replace(NEWLINES_RE, " ")
		.trim();
}

export function escapePipeAndNewlines(text: string): string {
	return text.replace(/\|/g, "\\|").replace(NEWLINES_RE, " ").trim();
}

/**
 * Renders a pure native GitHub-Flavored Markdown (GFM) status table with columns:
 * (ابزار | هدف | وضعیت | تاخیر)
 * Kept as pure markdown without inline <tg-button> tags so Telegram Bot API allows
 * repeated in-place edits via editMessageText without 400 Bad Request locking.
 */
export function renderToolStatusTable(
	items: ToolPipelineItem[],
	isFa = false,
	_options?: { chatId?: number; userId?: number },
): string {
	if (!items || items.length === 0) return "";
	const safeItems = redactItemsRuntimeSecrets(items);
	return redactRuntimeSecrets(
		renderToolStatusTableNative(JSON.stringify(safeItems), isFa, Date.now()),
	);
}

/**
 * Renders a sleek, single-line Markdown status for Group Chats via Bot API 10.x sendRichMessage.
 * Makes maximum use of Markdown formatting (blockquote, bold, inline code, italic live seconds timer).
 */
export function renderSingleLineToolMarkdown(
	items: ToolPipelineItem[],
	isFa = false,
	elapsedSec?: number,
): string {
	const safeItems = items && items.length > 0 ? redactItemsRuntimeSecrets(items) : [];
	return redactRuntimeSecrets(
		renderSingleLineToolMarkdownNative(JSON.stringify(safeItems), isFa, elapsedSec, Date.now()),
	);
}

/**
 * Renders @mira-style status text for native <tg-thinking>...</tg-thinking> in sendRichMessageDraft (Private Chats).
 */
export function renderMiraThinkingText(
	items: ToolPipelineItem[],
	isFa = false,
	elapsedSec?: number,
): string {
	const safeItems = items && items.length > 0 ? redactItemsRuntimeSecrets(items) : [];
	return redactRuntimeSecrets(
		renderMiraThinkingTextNative(JSON.stringify(safeItems), isFa, elapsedSec, Date.now()),
	);
}

export function resolvePhaseSpec(item: ToolPipelineItem, isFa: boolean): PhaseSpec {
	const safeItem = redactItemRuntimeSecrets(item);
	return resolvePhaseSpecNative(JSON.stringify(safeItem), isFa);
}

export function formatDurationShort(ms: number, isFa: boolean): string {
	const sec = Math.max(0.1, ms / 1000);
	const formatted = sec >= 10 ? String(Math.round(sec)) : sec.toFixed(1);
	return isFa ? `${toPersianDigits(formatted)} ثانیه` : `${formatted}s`;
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
