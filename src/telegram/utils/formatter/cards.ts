import {
	isNativeFormatterAvailable,
	renderCompactKeyValueNative,
	renderGroupedToolStatusMarkdownNative,
	renderModernStatusCardNative,
	resolvePhaseSpecNative,
} from "../../../utils/native-core";
import { redactRuntimeSecrets, redactSensitiveSecrets } from "../../../utils/secret-redactor";
import { renderProgressBar, toPersianDigits } from "./persian";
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

const PHASE_SPECS: Readonly<Record<string, PhaseSpec>> = {
	web: { key: "web", icon: "⌖", activeEn: "Searching the web", doneEn: "Searched the web", activeFa: "جستجو در وب", doneFa: "جستجو در وب", unitEn: "queries", unitFa: "مورد" },
	code: { key: "code", icon: "❖", activeEn: "Inspecting codebase", doneEn: "Inspected codebase", activeFa: "بررسی کد و فایل‌ها", doneFa: "بررسی کد و فایل‌ها", unitEn: "files", unitFa: "فایل" },
	shell: { key: "shell", icon: "⌘", activeEn: "Running commands", doneEn: "Ran commands", activeFa: "اجرای دستورات", doneFa: "اجرای دستورات", unitEn: "runs", unitFa: "دستور" },
	browser: { key: "browser", icon: "⌖", activeEn: "Browsing page", doneEn: "Browsed page", activeFa: "مرور صفحه وب", doneFa: "مرور صفحه وب", unitEn: "steps", unitFa: "مرحله" },
	music: { key: "music", icon: "❖", activeEn: "Preparing audio", doneEn: "Prepared audio", activeFa: "آماده‌سازی صوت", doneFa: "آماده‌سازی صوت", unitEn: "tracks", unitFa: "قطعه" },
	media: { key: "media", icon: "❖", activeEn: "Processing media", doneEn: "Processed media", activeFa: "پردازش رسانه", doneFa: "پردازش رسانه", unitEn: "items", unitFa: "مورد" },
	market: { key: "market", icon: "◈", activeEn: "Checking market rates", doneEn: "Checked market rates", activeFa: "استعلام نرخ بازار", doneFa: "استعلام نرخ بازار", unitEn: "checks", unitFa: "استعلام" },
	memory: { key: "memory", icon: "◈", activeEn: "Reading context", doneEn: "Read context", activeFa: "بررسی حافظه و زمینه", doneFa: "بررسی حافظه و زمینه", unitEn: "lookups", unitFa: "مورد" },
	social: { key: "social", icon: "⌘", activeEn: "Running action", doneEn: "Completed action", activeFa: "اجرای عملیات", doneFa: "اجرای عملیات", unitEn: "actions", unitFa: "عملیات" },
	load: { key: "load", icon: "⌬", activeEn: "Preparing tools", doneEn: "Prepared tools", activeFa: "آماده‌سازی ابزارها", doneFa: "ابزارها آماده شد", unitEn: "tools", unitFa: "ابزار" },
	use: { key: "use", icon: "✦", activeEn: "Running module", doneEn: "Completed module", activeFa: "اجرای ماژول", doneFa: "ماژول اجرا شد", unitEn: "calls", unitFa: "مورد" },
	audit: { key: "audit", icon: "⌖", activeEn: "Auditing telemetry", doneEn: "Audited telemetry", activeFa: "بررسی بلک‌باکس و گزارش", doneFa: "گزارش بلک‌باکس آماده شد", unitEn: "checks", unitFa: "بررسی" },
	synth: { key: "synth", icon: "▸", activeEn: "Writing response", doneEn: "Response ready", activeFa: "نگارش پاسخ نهایی", doneFa: "پاسخ آماده شد", unitEn: "steps", unitFa: "مرحله" },
};

const STATIC_PHASE_MAP: Readonly<Record<string, PhaseSpec>> = {
	web_search: PHASE_SPECS.web!, weather_info: PHASE_SPECS.web!, digikala: PHASE_SPECS.web!, search_digikala: PHASE_SPECS.web!, digikala_product_details: PHASE_SPECS.web!,
	code_search: PHASE_SPECS.code!, code_read_file: PHASE_SPECS.code!, code_outline_file: PHASE_SPECS.code!, code_search_symbols: PHASE_SPECS.code!, code_find_files: PHASE_SPECS.code!, code_patch_file: PHASE_SPECS.code!, code_verify: PHASE_SPECS.code!, code_rollback: PHASE_SPECS.code!, file_read: PHASE_SPECS.code!, file_write: PHASE_SPECS.code!, file_edit: PHASE_SPECS.code!,
	bash: PHASE_SPECS.shell!, bashout: PHASE_SPECS.shell!, python_eval: PHASE_SPECS.shell!, bot_lifecycle_restart: PHASE_SPECS.shell!,
	browser_action: PHASE_SPECS.browser!,
	download_and_send_music: PHASE_SPECS.music!, play_music: PHASE_SPECS.music!, music_lyrics: PHASE_SPECS.music!, music_playlist: PHASE_SPECS.music!, music_search: PHASE_SPECS.music!, download_youtube_audio: PHASE_SPECS.music!, send_voice_note: PHASE_SPECS.music!,
	download_social_video: PHASE_SPECS.media!, youtube_download: PHASE_SPECS.media!, generate_image: PHASE_SPECS.media!, create_gif: PHASE_SPECS.media!, read_media: PHASE_SPECS.media!, telegram_send_media: PHASE_SPECS.media!, create_document: PHASE_SPECS.media!, convert_document: PHASE_SPECS.media!, telegram_publish_article: PHASE_SPECS.media!,
	market_prices: PHASE_SPECS.market!, iran_market_prices: PHASE_SPECS.market!, crypto_rates: PHASE_SPECS.market!, get_crypto_price: PHASE_SPECS.market!, star_price: PHASE_SPECS.market!,
	memory_manage: PHASE_SPECS.memory!, user_memory_manage: PHASE_SPECS.memory!, bot_manage_group_memory: PHASE_SPECS.memory!, global_memory_manage: PHASE_SPECS.memory!, generate_group_digest: PHASE_SPECS.memory!, read_group_context: PHASE_SPECS.memory!,
	load_tools: PHASE_SPECS.load!, use_tool: PHASE_SPECS.use!,
	system_blackbox_audit: PHASE_SPECS.audit!, bot_database_query: PHASE_SPECS.audit!,
	bot_manage_user: PHASE_SPECS.social!, bot_manage_models: PHASE_SPECS.social!, bot_manage_quota_packs: PHASE_SPECS.social!, bot_manage_force_join: PHASE_SPECS.social!, bot_manage_cron: PHASE_SPECS.social!, bot_broadcast: PHASE_SPECS.social!, bot_group_blacklist: PHASE_SPECS.social!, vault_manage: PHASE_SPECS.social!, set_model_effort: PHASE_SPECS.social!, github_action: PHASE_SPECS.social!, github_raw_api: PHASE_SPECS.social!, telegram_action: PHASE_SPECS.social!, telegram_raw_api: PHASE_SPECS.social!, ask_user_questions: PHASE_SPECS.social!, reminders: PHASE_SPECS.social!, set_reminder: PHASE_SPECS.social!, list_reminders: PHASE_SPECS.social!, cancel_reminder: PHASE_SPECS.social!, ai_transfer_quota: PHASE_SPECS.social!, create_purchase_invoice: PHASE_SPECS.social!, bot_commands: PHASE_SPECS.social!,
	synth: PHASE_SPECS.synth!,
};

function resolvePhaseSpecFallback(item: ToolPipelineItem, isFa: boolean): PhaseSpec {
	const norm = (item.name || "").trim().toLowerCase();
	if (STATIC_PHASE_MAP[norm]) return STATIC_PHASE_MAP[norm]!;
	if (norm.startsWith("music_") || norm.includes("music") || norm.includes("audio")) return PHASE_SPECS.music!;
	if (norm.includes("video") || norm.includes("image") || norm.includes("photo")) return PHASE_SPECS.media!;
	if (norm.includes("crypto") || norm.includes("market")) return PHASE_SPECS.market!;
	if (norm.startsWith("code_") || norm.startsWith("file_")) return PHASE_SPECS.code!;
	if (norm.startsWith("bot_") || norm.startsWith("telegram_") || norm.startsWith("github_")) return PHASE_SPECS.social!;
	const labelSource = item.title || norm || "Tool";
	const stripped = stripHtmlAndNewlinesForStatus(redactField(labelSource)).replace(MD_STRIP_RE, "").trim();
	const cleanLabel = stripped || (isFa ? "اجرای ابزار" : "Running tool");
	return {
		key: `tool:${norm || cleanLabel}`,
		icon: "⌘",
		activeEn: cleanLabel,
		doneEn: cleanLabel,
		activeFa: cleanLabel,
		doneFa: cleanLabel,
		unitEn: "runs",
		unitFa: "مورد",
	};
}

function renderModernStatusCardFallback(items: readonly ToolPipelineItem[], isFa: boolean): string {
	const doneCount = items.filter((it) => it.status === "done" || it.status === "error").length;
	const ratio = items.length > 0 ? doneCount / items.length : 0;
	const percent = Math.round(ratio * 100);
	const percentStr = isFa ? toPersianDigits(percent) : String(percent);
	const bar = renderProgressBar(ratio, 8, "█", "░");
	const lines: string[] = [isFa ? "✦ <b>در حال اجرای ابزارها...</b>" : "✦ <b>Executing Tools...</b>"];
	for (const item of items) {
		const badge = escapeHtml(item.badge ? redactField(item.badge) : "TOOL");
		const title = escapeHtml(redactField(item.title || item.name || "Tool"));
		if (item.status === "running") {
			const preview = item.preview?.trim() ? ` — ${escapeHtml(redactField(item.preview.trim()))}` : "";
			lines.push(`◐ <code>[${badge}]</code> <b>${title}</b>${preview}`);
		} else if (item.status === "done") {
			lines.push(`✓ <code>[${badge}]</code> ${title}`);
		} else if (item.status === "error") {
			const err = escapeHtml(redactField(item.error || (isFa ? "خطا" : "Error")));
			lines.push(`✕ <code>[${badge}]</code> ${title} (<i>${err}</i>)`);
		}
		const detail = item.detail?.trim();
		if (detail) {
			const safeDetail = escapeHtml(redactField(detail).slice(0, 500));
			lines.push(`<blockquote expandable>${safeDetail}</blockquote>`);
		}
	}
	lines.push(isFa ? `<code>[${bar}] ${percentStr}٪</code>` : `<code>[${bar}] ${percentStr}%</code>`);
	return lines.join("\n");
}

function formatDurationSecShortFallback(ms: number, isFa: boolean): string {
	const sec = Math.max(0.1, (Number.isFinite(ms) ? ms : 0) / 1000);
	const formatted = sec >= 10 ? String(Math.round(sec)) : sec.toFixed(1);
	return isFa ? `${toPersianDigits(formatted)} ثانیه` : `${formatted}s`;
}

function renderGroupedToolStatusMarkdownFallback(
	items: readonly ToolPipelineItem[],
	isFa: boolean,
	nowMs: number,
): string {
	const groups: Array<{ spec: PhaseSpec; items: ToolPipelineItem[] }> = [];
	let earliestStart = nowMs;
	for (const item of items) {
		if (Number.isFinite(item.startTime) && item.startTime > 0 && item.startTime < earliestStart) {
			earliestStart = item.startTime;
		}
		const spec = resolvePhaseSpecFallback(item, isFa);
		const existing = groups.find((g) => g.spec.key === spec.key);
		if (existing) existing.items.push(item);
		else groups.push({ spec, items: [item] });
	}
	const anyRunning = items.some((it) => it.status === "running");
	const totalElapsedMs = Math.max(100, nowMs - earliestStart);
	const lines: string[] = [];
	if (groups.length > 1) {
		const headerTitle = anyRunning ? (isFa ? "در حال انجام..." : "Working...") : isFa ? "انجام شد" : "Completed";
		lines.push(`> ${anyRunning ? "✦" : "✓"} **${headerTitle}** · *${formatDurationSecShortFallback(totalElapsedMs, isFa)}*`, "");
	}
	for (const grp of groups) {
		const running = grp.items.filter((it) => it.status === "running");
		const errorCount = grp.items.filter((it) => it.status === "error").length;
		let groupDurMs = 0;
		for (const it of grp.items) {
			if (it.durationMs !== undefined && Number.isFinite(it.durationMs) && it.durationMs >= 0) {
				groupDurMs = Math.max(groupDurMs, it.durationMs);
			} else if (Number.isFinite(it.startTime) && it.startTime > 0) {
				groupDurMs = Math.max(groupDurMs, nowMs - it.startTime);
			}
		}
		const count = grp.items.length;
		const countTag =
			count > 1
				? ` (${isFa ? toPersianDigits(count) : count} ${isFa ? grp.spec.unitFa : grp.spec.unitEn})`
				: "";
		const timePart = groupDurMs > 0 ? ` · *${formatDurationSecShortFallback(groupDurMs, isFa)}*` : "";
		if (running.length > 0) {
			const active = running[running.length - 1]!;
			const label = isFa ? grp.spec.activeFa : grp.spec.activeEn;
			const cleanPreview = active.preview
				? safeSliceUtf16(stripHtmlAndNewlinesForStatus(redactField(active.preview)).replace(MD_STRIP_RE, ""), 44).trim()
				: "";
			const showPreview =
				cleanPreview.length > 0 &&
				cleanPreview.toLowerCase() !== label.toLowerCase() &&
				grp.spec.key !== "synth";
			lines.push(`${grp.spec.icon} **${label}**${countTag}${showPreview ? ` — \`${cleanPreview}\`` : ""}${timePart}`);
		} else if (errorCount > 0 && errorCount === count) {
			const label = isFa ? grp.spec.doneFa : grp.spec.doneEn;
			lines.push(`⛨ ${label}${countTag} (${isFa ? "ناموفق" : "failed"})${timePart}`);
		} else {
			const label = isFa ? grp.spec.doneFa : grp.spec.doneEn;
			lines.push(`✓ ${label}${countTag}${timePart}`);
		}
	}
	return lines.join("\n");
}

/**
 * Renders a clean modern card-based tool pipeline status message for Telegram.
 * Eliminates legacy ASCII cyberpunk box-drawing borders for responsive mobile layout.
 */
export function renderModernStatusCard(items: ToolPipelineItem[], isFa = false): string {
	if (!items || items.length === 0) return "";
	const safeItems = redactItemsRuntimeSecrets(items);
	return isNativeFormatterAvailable()
		? renderModernStatusCardNative(JSON.stringify(safeItems), isFa)
		: renderModernStatusCardFallback(safeItems, isFa);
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
	if (isNativeFormatterAvailable()) {
		return renderCompactKeyValueNative(JSON.stringify(pairs));
	}
	return pairs
		.map((p) => {
			const [k, v] = Array.isArray(p) ? p : [p.key, p.value];
			return `• <b>${escapeHtml(k)}:</b> <code>${escapeHtml(v)}</code>`;
		})
		.join("\n");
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
	return isNativeFormatterAvailable()
		? resolvePhaseSpecNative(JSON.stringify(safeItem), isFa)
		: resolvePhaseSpecFallback(safeItem, isFa);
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
	return isNativeFormatterAvailable()
		? renderGroupedToolStatusMarkdownNative(JSON.stringify(safeItems), isFa, Date.now())
		: renderGroupedToolStatusMarkdownFallback(safeItems, isFa, Date.now());
}
