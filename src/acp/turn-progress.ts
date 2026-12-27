import type { ChatSessionRecord } from "../store";
import { escapeHtml } from "../telegram/utils/formatter/sanitizer";
import { redactSensitiveSecrets } from "../utils/secret-redactor";
import type { AcpSessionCache, AcpSessionUpdate } from "./types";

export type NormalizedStepStatus = "done" | "in_progress" | "undone" | "failed" | "skipped";

export interface StepProgressItem {
	label: string;
	status: NormalizedStepStatus;
}

export interface TrackedTaskItem {
	id: string;
	kind: "subagent" | "background_task";
	name: string;
	running: boolean;
	model: string;
	effort: string;
	isSwarm?: boolean;
}

export interface GroupToolDisplayItem {
	name: string;
	title?: string;
	preview?: string;
	status: "running" | "done" | "error";
	startTime: number;
	durationMs?: number;
}

export interface SessionModelEffortContext {
	cache?: AcpSessionCache;
	record?: Pick<ChatSessionRecord, "modelId" | "thoughtLevel">;
}

interface InternalTaskEntry {
	key: string;
	item: TrackedTaskItem;
	isDaemon: boolean;
	isSwarm: boolean;
	aliases: Set<string>;
}

const STEP_STATUS_PREFIX_RE = /^(?:CORTEX_STEP_STATUS_|VOICE_STEP_STATUS_|STEP_STATUS_)+/i;
const STEP_STATUS_SEP_RE = /[\s-]+/g;
const INLINE_LABEL_DIRTY_RE = /[\r\n`|]/;
const INLINE_LABEL_REPLACE_RE = /[\r\n`|]+/g;
const MULTI_SPACE_RE = /\s{2,}/g;
const TG_THINKING_TAG_RE = /<tg-thinking\b[^>]*>[\s\S]*?<\/tg-thinking>|<\/?tg-thinking\b[^>]*>/gi;
const RICH_TEXT_ESCAPE_RE = /[<>]/g;
const TABLE_CELL_ESCAPE_RE = /[|<>\r\n]/g;
const FOOTER_UNSAFE_RE = /[*_~`<>|[\]]+|==/g;
const CONV_ID_RE = /(?:conversationId|conversation_id)["']?\s*[:=]\s*["']?([A-Za-z0-9_-]{6,})/i;
const BG_TASK_ID_RE =
	/(?:Tool is running as a background task with task id|background\s+task\s+id)\s*[:=]\s*["']?([A-Za-z0-9_-]{3,})/i;
const EXPLICIT_BG_TEXT_RE = /Tool is running as a background task with task id\s*:/i;
const CMD_EXITED_RE = /Command exited with code\s+\d+/i;
const SCHED_TASK_ID_RE = /(?:TaskId|taskId|task_id)["']?\s*[:=\s]+["']?([A-Za-z0-9_-]{3,})/i;
const RUN_INVOKE_SUBAGENT_RE = /^Run invoke_subagent$/i;

const FRIENDLY_MODEL_ALIASES: Record<string, string> = {
	flash_lite: "Flash Lite",
	flash: "Flash",
	pro: "Pro",
};

const FRIENDLY_EFFORT_ALIASES: Record<string, string> = {
	none: "None",
	off: "Off",
	low: "Low",
	medium: "Medium",
	high: "High",
	xhigh: "Extra",
	max: "Max",
};

export function normalizeStepStatus(raw: unknown): NormalizedStepStatus {
	if (typeof raw !== "string") return "undone";
	const stripped = raw
		.trim()
		.replace(STEP_STATUS_SEP_RE, "_")
		.replace(STEP_STATUS_PREFIX_RE, "")
		.toLowerCase();
	switch (stripped) {
		case "done":
		case "completed":
		case "succeeded":
			return "done";
		case "in_progress":
		case "running":
		case "active":
		case "generating":
		case "started":
			return "in_progress";
		case "failed":
		case "error":
		case "invalid":
		case "errored":
			return "failed";
		case "skipped":
		case "cancelled":
		case "canceled":
		case "interrupted":
		case "cleared":
		case "halted":
		case "aborted":
			return "skipped";
		case "undone":
		case "pending":
		case "todo":
		case "queued":
		case "waiting":
		case "unspecified":
		case "not_started":
		case "open":
		default:
			return "undone";
	}
}

export function stepStatusIcon(status: NormalizedStepStatus): string {
	switch (status) {
		case "done":
			return "[x]";
		case "in_progress":
		case "failed":
		case "skipped":
		case "undone":
		default:
			return "[ ]";
	}
}

function safeTruncate(str: string, maxLen: number): string {
	if (str.length <= maxLen) return str;
	if (maxLen <= 1) return str.slice(0, Math.max(0, maxLen));
	let cut = maxLen - 1;
	const code = str.charCodeAt(cut - 1);
	if (code >= 0xd800 && code <= 0xdbff) {
		cut -= 1;
	}
	return `${str.slice(0, Math.max(0, cut))}…`;
}

function escapeRichText(text: string): string {
	if (!text) return "";
	let s = text;
	if (s.includes("<")) {
		s = s.replace(TG_THINKING_TAG_RE, "");
	}
	if (s.includes("<") || s.includes(">")) {
		s = s.replace(RICH_TEXT_ESCAPE_RE, (ch) => (ch === "<" ? "&lt;" : "&gt;"));
	}
	return s;
}

function stripDoubleDelims(text: string, marker: "**" | "~~"): string {
	return text.includes(marker) ? text.replaceAll(marker, "") : text;
}

function escapeFooterText(text: string): string {
	if (!text) return "";
	let s = text;
	if (s.includes("<")) s = s.replace(TG_THINKING_TAG_RE, "");
	return s.replace(FOOTER_UNSAFE_RE, "").replace(MULTI_SPACE_RE, " ").trim();
}

function formatStepMarkdownLine(step: StepProgressItem, maxLabelLen = 96): string {
	const label = escapeRichText(sanitizeInlineLabel(step.label, maxLabelLen)) || "Step";
	switch (step.status) {
		case "done":
			return `- [x] ${label}`;
		case "in_progress":
			return `- [ ] **${stripDoubleDelims(label, "**")}** — *in progress*`;
		case "failed":
			return `- [ ] ~~${stripDoubleDelims(label, "~~")}~~ — **failed**`;
		case "skipped":
			return `- [ ] ~~${stripDoubleDelims(label, "~~")}~~ — *skipped*`;
		case "undone":
		default:
			return `- [ ] ${label}`;
	}
}

function asRecord(val: unknown): Record<string, unknown> | undefined {
	if (!val || typeof val !== "object" || Array.isArray(val)) return undefined;
	return val as Record<string, unknown>;
}

function tryParseJson(val: unknown): unknown {
	if (typeof val !== "string") return val;
	const trimmed = val.trim();
	if (!(trimmed.startsWith("{") || trimmed.startsWith("["))) return val;
	try {
		return JSON.parse(trimmed);
	} catch {
		return val;
	}
}

function extractTextValue(val: unknown): string {
	if (typeof val === "string") return val.trim();
	if (Array.isArray(val)) {
		return val.map(extractTextValue).filter(Boolean).join(" ").trim();
	}
	const rec = asRecord(val);
	if (rec) {
		if (typeof rec.text === "string") return rec.text.trim();
		if (typeof rec.content === "string") return rec.content.trim();
	}
	return "";
}

function parseStepEntry(raw: unknown): StepProgressItem | null {
	if (typeof raw === "string") {
		const label = raw.trim();
		return label ? { label, status: "undone" } : null;
	}
	const rec = asRecord(raw);
	if (!rec) return null;
	const label =
		extractTextValue(rec.content) ||
		extractTextValue(rec.title) ||
		extractTextValue(rec.step) ||
		extractTextValue(rec.description) ||
		extractTextValue(rec.name);
	if (!label) return null;
	const rawStatus = rec.status ?? rec.state;
	return {
		label,
		status: normalizeStepStatus(rawStatus),
	};
}

function extractStepsFromContainer(source: unknown, depth = 0): StepProgressItem[] {
	if (depth > 3 || source == null) return [];
	const parsed = tryParseJson(source);
	if (Array.isArray(parsed)) {
		const out: StepProgressItem[] = [];
		for (const item of parsed) {
			const parsedStep = parseStepEntry(item);
			if (parsedStep) {
				out.push(parsedStep);
			} else {
				const nested = extractStepsFromContainer(item, depth + 1);
				if (nested.length > 0) return nested;
			}
		}
		return out;
	}
	const rec = asRecord(parsed);
	if (!rec) return [];
	for (const key of ["steps", "entries", "plan", "items"]) {
		if (key in rec) {
			const extracted = extractStepsFromContainer(rec[key], depth + 1);
			if (extracted.length > 0) return extracted;
		}
	}
	if (typeof rec.text === "string") {
		return extractStepsFromContainer(rec.text, depth + 1);
	}
	return [];
}

function readStringField(rec: Record<string, unknown> | undefined, keys: readonly string[]): string | undefined {
	if (!rec) return undefined;
	for (const k of keys) {
		const v = rec[k];
		if (typeof v === "string" && v.trim()) return v.trim();
	}
	return undefined;
}

function readBooleanField(rec: Record<string, unknown> | undefined, keys: readonly string[]): boolean | undefined {
	if (!rec) return undefined;
	for (const k of keys) {
		const v = rec[k];
		if (typeof v === "boolean") return v;
	}
	return undefined;
}

function readStringArrayField(rec: Record<string, unknown> | undefined, keys: readonly string[]): string[] {
	if (!rec) return [];
	for (const k of keys) {
		const v = rec[k];
		if (Array.isArray(v)) {
			return v.filter((x): x is string => typeof x === "string" && x.trim().length > 0).map((x) => x.trim());
		}
	}
	return [];
}

function collectObjects(update: Record<string, unknown>): Record<string, unknown>[] {
	const out: Record<string, unknown>[] = [];
	for (const key of ["args", "rawInput", "rawOutput", "content", "_meta"]) {
		const parsed = tryParseJson(update[key]);
		const rec = asRecord(parsed);
		if (rec) out.push(rec);
		if (Array.isArray(parsed)) {
			for (const entry of parsed) {
				const eRec = asRecord(tryParseJson(entry));
				if (eRec) {
					out.push(eRec);
					if (typeof eRec.text === "string") {
						const inner = asRecord(tryParseJson(eRec.text));
						if (inner) out.push(inner);
					}
				}
			}
		}
	}
	return out;
}

function extractIdFromObjects(
	objs: readonly Record<string, unknown>[],
	rawTextSources: readonly unknown[],
	keys: readonly string[],
	textPattern: RegExp,
): string | undefined {
	for (const obj of objs) {
		const found = readStringField(obj, keys);
		if (found) return found;
	}
	for (const src of rawTextSources) {
		const txt = extractTextValue(src);
		if (!txt) continue;
		const m = txt.match(textPattern);
		if (m?.[1]) return m[1];
	}
	return undefined;
}

function isFailureToolStatus(status: string | undefined): boolean {
	if (!status) return false;
	const s = status.trim().toLowerCase();
	return s === "failed" || s === "error" || s === "cancelled" || s === "canceled" || s === "rejected";
}

function resolveFriendlyModelName(rawModel: string, ctx: SessionModelEffortContext): string {
	const optMatch = ctx.cache?.configOptions
		.find((o) => o.id === "model")
		?.options.find((o) => o.value === rawModel)?.name;
	if (optMatch) return optMatch;
	const availMatch = ctx.cache?.models?.availableModels.find((m) => m.modelId === rawModel)?.name;
	if (availMatch) return availMatch;
	return FRIENDLY_MODEL_ALIASES[rawModel.toLowerCase()] ?? rawModel;
}

function findEffortOption(ctx: SessionModelEffortContext) {
	const opts = ctx.cache?.configOptions;
	if (!opts) return undefined;
	return (
		opts.find((o) => o.id === "reasoning_effort") ??
		opts.find((o) => o.category === "thought_level") ??
		opts.find((o) => o.id === "thought_level") ??
		opts.find((o) => o.id === "effort")
	);
}

function resolveFriendlyEffortName(rawEffort: string, ctx: SessionModelEffortContext): string {
	const optMatch = findEffortOption(ctx)?.options.find((o) => o.value === rawEffort)?.name;
	if (optMatch) return optMatch;
	return FRIENDLY_EFFORT_ALIASES[rawEffort.toLowerCase()] ?? rawEffort;
}

function resolveSessionModelAndEffort(ctx: SessionModelEffortContext): { model: string; effort: string } {
	const modelOpt = ctx.cache?.configOptions.find((o) => o.id === "model");
	const effortOpt = findEffortOption(ctx);
	const rawModel =
		modelOpt?.currentValue ||
		ctx.cache?.models?.currentModelId ||
		ctx.record?.modelId ||
		"default";
	const rawEffort = effortOpt?.currentValue || ctx.record?.thoughtLevel || "default";
	return {
		model: resolveFriendlyModelName(rawModel, ctx),
		effort: resolveFriendlyEffortName(rawEffort, ctx),
	};
}

function resolveRequestedModelEffort(
	requestedModel: string | undefined,
	requestedEffort: string | undefined,
	ctx: SessionModelEffortContext,
): { model: string; effort: string } {
	const active = resolveSessionModelAndEffort(ctx);
	const model =
		!requestedModel || requestedModel.toLowerCase() === "inherit"
			? active.model
			: resolveFriendlyModelName(requestedModel, ctx);
	const effort =
		!requestedEffort || requestedEffort.toLowerCase() === "inherit"
			? active.effort
			: resolveFriendlyEffortName(requestedEffort, ctx);
	return { model, effort };
}

function sanitizeInlineLabel(raw: string, maxLen = 72): string {
	if (!raw) return "";
	let clean = raw.length >= 8 ? redactSensitiveSecrets(raw) : raw;
	if (clean.includes("<")) {
		clean = clean.replace(TG_THINKING_TAG_RE, "");
	}
	if (INLINE_LABEL_DIRTY_RE.test(clean)) {
		clean = clean.replace(INLINE_LABEL_REPLACE_RE, (m) => (m === "|" ? "/" : " "));
	}
	if (clean.includes("  ") || clean.includes("\t")) {
		clean = clean.replace(MULTI_SPACE_RE, " ");
	}
	clean = clean.trim();
	return safeTruncate(clean, maxLen);
}

/**
 * Render ACP steps using native Telegram Bot API 10.4 task-list checkboxes (`- [x]` / `- [ ]`).
 * Uses blank-line separation so CommonMark never collapses steps onto a single paragraph.
 */
export function renderStepsMarkdown(
	steps: readonly StepProgressItem[],
	options?: { maxItems?: number; maxChars?: number; collapsible?: boolean },
): string {
	const total = steps.length;
	if (total === 0) return "";

	let doneCount = 0;
	let hasUnfinished = false;
	let firstActiveIdx = -1;
	for (let i = 0; i < total; i++) {
		const st = steps[i]!.status;
		if (st === "done") {
			doneCount += 1;
		} else {
			if (st !== "skipped") hasUnfinished = true;
			if (firstActiveIdx === -1 && (st === "in_progress" || st === "failed")) {
				firstActiveIdx = i;
			}
		}
	}
	if (firstActiveIdx === -1) {
		for (let i = 0; i < total; i++) {
			if (steps[i]!.status === "undone") {
				firstActiveIdx = i;
				break;
			}
		}
	}

	const collapsible = options?.collapsible ?? false;
	const bar = collapsible ? "" : renderMiniBar(doneCount, total, 6);
	const header = collapsible
		? `<details${hasUnfinished ? " open" : ""}><summary>Steps (${doneCount}/${total})</summary>`
		: `**Steps** (\`${doneCount}/${total}\`) \`${bar}\``;
	const footer = collapsible ? "</details>" : "";

	const maxItems = options?.maxItems ?? (collapsible ? total : Math.min(total, 6));
	const maxChars = options?.maxChars ?? 3000;
	const reserveFooter = footer ? footer.length + 2 : 0;

	let winStart = 0;
	if (!collapsible && total > maxItems && firstActiveIdx >= maxItems) {
		winStart = Math.min(total - maxItems, Math.max(0, firstActiveIdx - 1));
	}

	const lines: string[] = [header, ""];
	let usedChars = header.length + 2;
	if (winStart > 0) {
		const earlierNote = `*… ${winStart} earlier*`;
		lines.push(earlierNote, "");
		usedChars += earlierNote.length + 2;
	}
	let shown = 0;

	for (let i = winStart; i < total && shown < maxItems; i++) {
		const line = formatStepMarkdownLine(steps[i]!);
		const nextLen = usedChars + 1 + line.length;
		if (nextLen > maxChars - reserveFooter - 24 && shown > 0) break;
		lines.push(line);
		usedChars = nextLen;
		shown += 1;
	}

	const remaining = total - (winStart + shown);
	if (remaining > 0) {
		lines.push("", `*… +${remaining} more*`);
	}
	if (footer) {
		lines.push("", footer);
	}
	return lines.join("\n");
}

/** Render spawned subagents, swarm roster, and background tasks as a clean GFM pipe table. */
export function renderTasksMarkdown(
	tasks: readonly TrackedTaskItem[],
	options?: { maxChars?: number; swarmTitle?: string },
): string {
	const total = tasks.length;
	if (total === 0) return "";
	const maxChars = options?.maxChars ?? 1200;

	let activeCount = 0;
	let hasSwarm = Boolean(options?.swarmTitle);
	for (let i = 0; i < total; i++) {
		const t = tasks[i]!;
		if (t.running) activeCount += 1;
		if (t.isSwarm) hasSwarm = true;
	}

	const lines: string[] = [];
	let usedChars = 0;

	if (hasSwarm) {
		const title = escapeRichText(
			stripDoubleDelims(
				options?.swarmTitle ? sanitizeInlineLabel(options.swarmTitle, 48) : "Swarm",
				"**",
			),
		);
		const heading = `**${title}** (\`${activeCount}/${total}\` active)`;
		lines.push(heading, "");
		usedChars = heading.length + 2;
	}

	const col1 = hasSwarm ? "Member / Task" : "Subagent / Task";
	const hdrLine = `| ${col1} | Status | Model | Effort |`;
	const sepLine = "|:----------------|:-------|:------|:-------|";
	lines.push(hdrLine, sepLine);
	usedChars += hdrLine.length + 1 + sepLine.length;

	const minRowsStart = lines.length;
	let shown = 0;
	for (let i = 0; i < total; i++) {
		const task = tasks[i]!;
		const statusLabel = task.running
			? task.isSwarm
				? "● Active"
				: "● Running"
			: task.isSwarm
				? "○ Idle"
				: "○ Not running";
		const rawName = sanitizeInlineLabel(task.name, 40) || task.kind;
		const prefixed = task.isSwarm && !rawName.startsWith("@") ? `@${rawName}` : rawName;
		const name = escapeMdTableCell(stripDoubleDelims(prefixed, "**"));
		const model = escapeMdTableCell(sanitizeInlineLabel(task.model, 36) || "default");
		const effort = escapeMdTableCell(sanitizeInlineLabel(task.effort, 20) || "default");
		const line = `| **${name}** | ${statusLabel} | \`${model}\` | \`${effort}\` |`;
		if (usedChars + 1 + line.length > maxChars - 20 && lines.length > minRowsStart) {
			break;
		}
		lines.push(line);
		usedChars += 1 + line.length;
		shown += 1;
	}

	const remaining = total - shown;
	if (remaining > 0) {
		const note = `*… +${remaining} more*`;
		if (usedChars + 2 + note.length <= maxChars) {
			lines.push("", note);
		}
	}
	return lines.join("\n");
}

export function renderTurnProgressMarkdown(params: {
	steps: readonly StepProgressItem[];
	tasks: readonly TrackedTaskItem[];
	maxChars?: number;
	collapsibleSteps?: boolean;
	swarmTitle?: string;
}): string {
	const maxChars = params.maxChars ?? 1800;
	const hasSteps = params.steps.length > 0;
	const hasTasks = params.tasks.length > 0;
	if (!hasSteps && !hasTasks) return "";

	if (hasSteps && !hasTasks) {
		return renderStepsMarkdown(params.steps, {
			maxChars,
			collapsible: params.collapsibleSteps ?? false,
		});
	}
	if (!hasSteps && hasTasks) {
		return renderTasksMarkdown(params.tasks, { maxChars, swarmTitle: params.swarmTitle });
	}

	const tasksBlock = renderTasksMarkdown(params.tasks, {
		maxChars: Math.floor(maxChars * 0.45),
		swarmTitle: params.swarmTitle,
	});
	const stepsBudget = Math.max(260, maxChars - tasksBlock.length - 2);
	const stepsBlock = renderStepsMarkdown(params.steps, {
		maxChars: stepsBudget,
		collapsible: params.collapsibleSteps ?? false,
	});
	return stepsBlock && tasksBlock ? `${stepsBlock}\n\n${tasksBlock}` : stepsBlock || tasksBlock;
}

function formatCompactDur(ms: number): string {
	const safeMs = Number.isFinite(ms) && ms > 0 ? ms : 0;
	const sec = Math.max(0.1, safeMs / 1000);
	if (sec < 10) return `${sec.toFixed(1)}s`;
	const s = Math.round(sec);
	if (s < 60) return `${s}s`;
	const m = Math.floor(s / 60);
	const rem = s % 60;
	if (m < 60) return rem > 0 ? `${m}m ${rem}s` : `${m}m`;
	const h = Math.floor(m / 60);
	const remM = m % 60;
	return remM > 0 ? `${h}h ${remM}m` : `${h}h`;
}

function renderMiniBar(done: number, total: number, width = 8): string {
	if (total <= 0) return "";
	const filled = Math.max(0, Math.min(width, Math.round((done / total) * width)));
	return `${"█".repeat(filled)}${"░".repeat(width - filled)}`;
}

function escapeMdTableCell(text: string): string {
	if (!text) return "";
	let s = text;
	if (s.includes("<")) s = s.replace(TG_THINKING_TAG_RE, "");
	if (s.includes("|") || s.includes("<") || s.includes(">") || s.includes("\n") || s.includes("\r")) {
		s = s.replace(TABLE_CELL_ESCAPE_RE, (ch) => {
			if (ch === "|") return "\\|";
			if (ch === "<") return "&lt;";
			if (ch === ">") return "&gt;";
			return " ";
		});
	}
	return s.trim();
}

const GROUP_STOP_BUTTON =
	'<tg-button-row><tg-button type="callback_data" style="danger" data="turn:stop">Stop</tg-button></tg-button-row>';
const BUTTON_ROW_RE = /<tg-button-row\b[^>]*>[\s\S]*?<\/tg-button-row>/gi;
const ASIDE_BLOCK_RE = /<aside\b[^>]*>([\s\S]*?)<\/aside>/gi;
const CITE_TAG_RE = /<cite\b[^>]*>([\s\S]*?)<\/cite>/gi;
const FOOTER_TAG_RE = /<footer\b[^>]*>([\s\S]*?)<\/footer>/gi;
const INCOMPLETE_ENTITY_TAIL_RE = /&[A-Za-z0-9#]{0,6}$/;
const DEFAULT_GROUP_FINAL_MAX_CHARS = 30_000;

function stripTgThinkingTags(text: string): string {
	return text && text.includes("<") ? text.replace(TG_THINKING_TAG_RE, "") : text;
}

function sanitizeDetailsContent(raw: string): string {
	if (!raw) return "";
	const redacted = raw.length >= 8 ? redactSensitiveSecrets(raw) : raw;
	return escapeRichText(redacted).trim();
}

function sanitizePreviousOutput(raw: string): string {
	if (!raw) return "";
	let out = raw.length >= 8 ? redactSensitiveSecrets(raw) : raw;
	out = stripTgThinkingTags(out);
	if (out.includes("<")) {
		out = out.replace(BUTTON_ROW_RE, "");
		out = out.replace(ASIDE_BLOCK_RE, (_m, inner: string) => {
			let cite = "";
			const body = inner
				.replace(CITE_TAG_RE, (_cm, c: string) => {
					const trimmedCite = c.trim();
					if (trimmedCite) cite = cite ? `${cite} · ${trimmedCite}` : trimmedCite;
					return "";
				})
				.trim();
			const quoteLines = body
				? body
						.split("\n")
						.map((line) => (line.trim() ? `> ${line}` : ">"))
						.join("\n")
				: "";
			if (quoteLines && cite) return `${quoteLines}\n> — *${cite}*`;
			if (quoteLines) return quoteLines;
			if (cite) return `> — *${cite}*`;
			return "";
		});
		out = out.replace(CITE_TAG_RE, (_m, c: string) => {
			const trimmed = c.trim();
			return trimmed ? ` — *${trimmed}*` : "";
		});
		out = out.replace(FOOTER_TAG_RE, (_m, f: string) => {
			const trimmed = f.trim();
			return trimmed ? `*${trimmed}*` : "";
		});
		out = neutralizeNestedDetailsTags(out);
	}
	return out.trim();
}

/** Clip text cleanly within maxLen without splitting surrogate pairs or HTML entities. */
function clipTextCleanly(text: string, maxLen: number): string {
	if (text.length <= maxLen) return text;
	if (maxLen <= 1) return "";
	let cut = maxLen - 1;
	if (cut > 0) {
		const prevCode = text.charCodeAt(cut - 1);
		if (prevCode >= 0xd800 && prevCode <= 0xdbff) {
			cut -= 1;
		}
	}
	const nl = text.lastIndexOf("\n", cut - 1);
	if (nl >= Math.floor(cut * 0.5)) {
		cut = nl;
	}
	const head = text.slice(0, Math.max(0, cut));
	const entityMatch = head.match(INCOMPLETE_ENTITY_TAIL_RE);
	const safeHead = entityMatch ? head.slice(0, head.length - entityMatch[0].length) : head;
	const trimmed = safeHead.trimEnd();
	return trimmed ? `${trimmed}…` : "";
}

/** Build ONE collapsed Bot API 10.4 `<details>` block that always closes cleanly within budget. */
function buildCollapsedDetailsBlock(
	summary: string,
	sections: readonly string[],
	budget: number,
): string {
	const nonEmpty: string[] = [];
	for (let i = 0; i < sections.length; i++) {
		const s = sections[i]!.trim();
		if (s) nonEmpty.push(s);
	}
	if (nonEmpty.length === 0) return "";

	const cleanSummary = escapeRichText(sanitizeInlineLabel(summary, 96)) || "Details";
	const openTag = `<details><summary>${cleanSummary}</summary>\n\n`;
	const closeTag = "\n\n</details>";
	const wrapperLen = openTag.length + closeTag.length;
	if (budget <= wrapperLen) return "";

	const innerBudget = budget - wrapperLen;
	const kept: string[] = [];
	let used = 0;

	for (let i = 0; i < nonEmpty.length; i++) {
		const sec = nonEmpty[i]!;
		const sep = kept.length > 0 ? 2 : 0;
		if (used + sep + sec.length <= innerBudget) {
			kept.push(sec);
			used += sep + sec.length;
			continue;
		}
		const remaining = innerBudget - used - sep;
		if (remaining >= 24) {
			const clipped = clipTextCleanly(sec, remaining);
			if (clipped) {
				kept.push(clipped);
			}
		}
		break;
	}

	if (kept.length === 0) return "";
	return `${openTag}${kept.join("\n\n")}${closeTag}`;
}

/**
 * Extract `<tg-button-row>...</tg-button-row>` outside fenced/inline code spans
 * so action buttons stay outside `</details>` without touching code examples.
 */
function extractButtonRowsOutsideCode(markdown: string): {
	body: string;
	buttons: string[];
} {
	if (!markdown.includes("<tg-button-row")) {
		return { body: markdown, buttons: [] };
	}

	const buttons: string[] = [];
	let out = "";
	let i = 0;
	let inFence = false;
	let fenceChar = "";
	let fenceLen = 0;
	let atLineStart = true;

	while (i < markdown.length) {
		if (atLineStart) {
			let p = i;
			while (p < markdown.length && markdown[p] === " " && p - i < 3) p += 1;
			const ch = markdown[p];
			if (ch === "`" || ch === "~") {
				let end = p;
				while (end < markdown.length && markdown[end] === ch) end += 1;
				const runLen = end - p;
				if (runLen >= 3) {
					const lineEnd = markdown.indexOf("\n", end);
					const sliceEnd = lineEnd === -1 ? markdown.length : lineEnd + 1;
					if (!inFence) {
						inFence = true;
						fenceChar = ch;
						fenceLen = runLen;
					} else if (ch === fenceChar && runLen >= fenceLen) {
						const rest = markdown.slice(end, lineEnd === -1 ? markdown.length : lineEnd);
						if (!rest.trim()) {
							inFence = false;
							fenceChar = "";
							fenceLen = 0;
						}
					}
					out += markdown.slice(i, sliceEnd);
					i = sliceEnd;
					atLineStart = true;
					continue;
				}
			}
		}

		if (inFence) {
			const nl = markdown.indexOf("\n", i);
			const end = nl === -1 ? markdown.length : nl + 1;
			out += markdown.slice(i, end);
			i = end;
			atLineStart = true;
			continue;
		}

		// Skip inline backtick code spans
		if (markdown[i] === "`") {
			let tickEnd = i;
			while (tickEnd < markdown.length && markdown[tickEnd] === "`") tickEnd += 1;
			const ticks = markdown.slice(i, tickEnd);
			const closeIdx = markdown.indexOf(ticks, tickEnd);
			if (closeIdx !== -1) {
				const nlBetween = markdown.indexOf("\n", tickEnd);
				if (nlBetween === -1 || nlBetween > closeIdx) {
					const spanEnd = closeIdx + ticks.length;
					out += markdown.slice(i, spanEnd);
					i = spanEnd;
					atLineStart = false;
					continue;
				}
			}
			out += ticks;
			i = tickEnd;
			atLineStart = false;
			continue;
		}

		if (markdown.startsWith("<tg-button-row", i)) {
			BUTTON_ROW_RE.lastIndex = i;
			const match = BUTTON_ROW_RE.exec(markdown);
			if (match && match.index === i) {
				buttons.push(stripTgThinkingTags(match[0]));
				i += match[0].length;
				atLineStart = false;
				continue;
			}
		}

		const ch = markdown[i]!;
		out += ch;
		atLineStart = ch === "\n";
		i += 1;
	}

	return {
		body: buttons.length > 0 ? out.replace(/\n{3,}/g, "\n\n").trim() : markdown,
		buttons,
	};
}

const NESTED_DETAILS_TAG_RE = /<(\/?)(details|summary)(\s[^>]*)?>/gi;

function neutralizeNestedDetailsTags(text: string): string {
	if (!text) return "";
	return stripTgThinkingTags(text)
		.replace(NESTED_DETAILS_TAG_RE, (full, slash: string, tag: string) => {
			const lower = tag.toLowerCase();
			if (lower === "summary") {
				return slash ? "**\n\n" : "\n\n**";
			}
			return "";
		})
		.replace(/\n{3,}/g, "\n\n")
		.trim();
}

/**
 * Wrap group-chat final/flushed/stopped/steered/question output so the ENTIRE reply
 * (body, thinking, previous/intermediate output, progress, tools, and footer) lives inside
 * ONE giant collapsed `<details>` block. Only optional notices and `<tg-button-row>` stay outside.
 * Never emits `<tg-thinking>`.
 */
export function wrapGroupCollapsedOutput(params: {
	body: string;
	thoughtText?: string;
	intermediateOutput?: string;
	progressMarkdown?: string;
	toolsMarkdown?: string;
	summary?: string;
	notice?: string;
	footer?: string;
	buttons?: string;
	maxChars?: number;
}): string {
	const maxChars = params.maxChars ?? DEFAULT_GROUP_FINAL_MAX_CHARS;
	const cleanBodyRaw = stripTgThinkingTags(params.body).trim();
	const extracted = extractButtonRowsOutsideCode(cleanBodyRaw);
	const bodyText = extracted.body ? neutralizeNestedDetailsTags(extracted.body) : "";

	const detailSections: string[] = [];
	const summaryParts: string[] = [];

	if (bodyText) {
		detailSections.push(bodyText);
		summaryParts.push("Response");
	}

	const cleanIntermediate = params.intermediateOutput
		? sanitizePreviousOutput(params.intermediateOutput)
		: "";
	if (cleanIntermediate) {
		detailSections.push(`**Previous output**\n\n${cleanIntermediate}`);
		summaryParts.push("Previous output");
	}

	const cleanProgress = params.progressMarkdown
		? neutralizeNestedDetailsTags(params.progressMarkdown)
		: "";
	if (cleanProgress) {
		detailSections.push(cleanProgress);
		summaryParts.push("Progress");
	}

	// Nest Thinking + Tools inside an inner collapsed <details> block inside the outer <details>
	const innerSections: string[] = [];
	const innerSummaryParts: string[] = [];
	const cleanThought = params.thoughtText ? sanitizeDetailsContent(params.thoughtText) : "";
	if (cleanThought) {
		innerSections.push(`**Thinking**\n\n${cleanThought}`);
		innerSummaryParts.push("Thinking");
	}
	const cleanTools = params.toolsMarkdown ? neutralizeNestedDetailsTags(params.toolsMarkdown) : "";
	if (cleanTools) {
		innerSections.push(cleanTools);
		innerSummaryParts.push("Tools");
	}
	if (innerSections.length > 0) {
		const innerSummary = innerSummaryParts.join(" · ");
		detailSections.push(
			`<details><summary>${innerSummary}</summary>\n\n${innerSections.join("\n\n")}\n\n</details>`,
		);
		summaryParts.push(...innerSummaryParts);
	}

	const cleanFooter = params.footer ? stripTgThinkingTags(params.footer).trim() : "";
	if (cleanFooter) {
		detailSections.push(cleanFooter);
	}

	const tailBlocks: string[] = [];
	const cleanNotice = params.notice ? stripTgThinkingTags(params.notice).trim() : "";
	if (cleanNotice) tailBlocks.push(cleanNotice);

	const buttonBlocks = [...extracted.buttons];
	const extraButtons = params.buttons ? stripTgThinkingTags(params.buttons).trim() : "";
	if (extraButtons) buttonBlocks.push(extraButtons);
	if (buttonBlocks.length > 0) tailBlocks.push(buttonBlocks.join("\n\n"));

	let tailLen = 0;
	for (let i = 0; i < tailBlocks.length; i++) {
		tailLen += 2 + tailBlocks[i]!.length;
	}

	const parts: string[] = [];
	if (detailSections.length > 0) {
		const summaryLabel =
			params.summary?.trim() ||
			(summaryParts.length > 0 ? summaryParts.join(" · ") : "Details");
		const detailsBudget = maxChars - tailLen;
		const detailsBlock = buildCollapsedDetailsBlock(
			summaryLabel,
			detailSections,
			detailsBudget,
		);
		if (detailsBlock) {
			parts.push(detailsBlock);
		}
	}

	for (let i = 0; i < tailBlocks.length; i++) {
		parts.push(tailBlocks[i]!);
	}
	return parts.join("\n\n");
}

/**
 * Render a native Bot API 10.4 Rich Message status card for group chats.
 * Never uses draft-only `<tg-thinking>`; keeps `<aside>`, `<footer>`, and `<tg-button-row>`
 * outside and wraps thinking + previous output + steps + tools + tasks inside ONE collapsed `<details>`.
 */
export function renderGroupProgressRichMarkdown(params: {
	tools: readonly GroupToolDisplayItem[];
	steps: readonly StepProgressItem[];
	tasks: readonly TrackedTaskItem[];
	thoughtText?: string;
	previousOutput?: string;
	detailsSummary?: string;
	elapsedMs?: number;
	swarmTitle?: string;
	maxChars?: number;
	includeStopButton?: boolean;
}): string {
	const maxChars = params.maxChars ?? 3600;
	const now = Date.now();
	const elapsedLabel =
		params.elapsedMs !== undefined && Number.isFinite(params.elapsedMs) && params.elapsedMs >= 0
			? formatCompactDur(params.elapsedMs)
			: "";

	// Single pass over tasks
	let hasSwarm = Boolean(params.swarmTitle);
	let runningTaskCount = 0;
	let firstRunningTaskName = "";
	for (let i = 0; i < params.tasks.length; i++) {
		const t = params.tasks[i]!;
		if (t.isSwarm) hasSwarm = true;
		if (t.running) {
			runningTaskCount += 1;
			if (!firstRunningTaskName) {
				firstRunningTaskName =
					t.isSwarm && !t.name.startsWith("@") ? `@${t.name}` : t.name;
			}
		}
	}

	// Single pass over tools
	let doneTools = 0;
	let errorTools = 0;
	let activeTool: GroupToolDisplayItem | undefined;
	for (let i = 0; i < params.tools.length; i++) {
		const t = params.tools[i]!;
		if (t.status === "done") doneTools += 1;
		else if (t.status === "error") errorTools += 1;
		else activeTool = t;
	}

	// Single pass over steps
	let doneSteps = 0;
	let firstActiveStepIdx = -1;
	for (let i = 0; i < params.steps.length; i++) {
		const st = params.steps[i]!.status;
		if (st === "done") doneSteps += 1;
		else if (firstActiveStepIdx === -1 && (st === "in_progress" || st === "undone" || st === "failed")) {
			firstActiveStepIdx = i;
		}
	}

	const cite = elapsedLabel ? `<cite>${elapsedLabel}</cite>` : "";
	let header: string;
	if (hasSwarm) {
		const title = escapeRichText(
			stripDoubleDelims(sanitizeInlineLabel(params.swarmTitle || "Swarm", 42), "**"),
		);
		header = `<aside>**${title}** · ==${runningTaskCount}/${params.tasks.length} active==${cite}</aside>`;
	} else if (activeTool) {
		const toolName = escapeRichText(
			stripDoubleDelims(sanitizeInlineLabel(activeTool.name, 28), "**"),
		);
		const rawTarget = activeTool.preview || activeTool.title || "";
		const target =
			rawTarget && rawTarget !== activeTool.name
				? ` \`${escapeRichText(sanitizeInlineLabel(rawTarget, 44)).replaceAll("`", "'")}\``
				: "";
		header = `<aside>▸ **${toolName}**${target}${cite}</aside>`;
	} else if (runningTaskCount > 0) {
		const first = escapeRichText(
			stripDoubleDelims(sanitizeInlineLabel(firstRunningTaskName, 32), "**"),
		);
		const extra = runningTaskCount > 1 ? ` +${runningTaskCount - 1}` : "";
		header = `<aside>● Waiting on **${first}${extra}**${cite}</aside>`;
	} else if (params.tools.length > 0) {
		header = `<aside>Working · ==${doneTools}/${params.tools.length} tools==${cite}</aside>`;
	} else {
		header = `<aside>Thinking…${cite}</aside>`;
	}

	const hasStructuredBody =
		params.steps.length > 0 || params.tools.length > 0 || params.tasks.length > 0;
	const detailSections: string[] = [];
	const summaryParts: string[] = [];

	const rawThought = params.thoughtText ? sanitizeDetailsContent(params.thoughtText) : "";
	if (rawThought) {
		const thoughtCap = hasStructuredBody ? Math.min(1200, Math.floor(maxChars * 0.4)) : maxChars;
		const clippedThought = clipTextCleanly(rawThought, Math.max(120, thoughtCap));
		if (clippedThought) {
			detailSections.push(`**Thinking**\n\n${clippedThought}`);
			summaryParts.push("Thinking");
		}
	}

	const rawPrev = params.previousOutput ? sanitizePreviousOutput(params.previousOutput) : "";
	if (rawPrev) {
		const prevCap = hasStructuredBody ? Math.min(1000, Math.floor(maxChars * 0.35)) : maxChars;
		const clippedPrev = clipTextCleanly(rawPrev, Math.max(120, prevCap));
		if (clippedPrev) {
			detailSections.push(`**Previous output**\n\n${clippedPrev}`);
			summaryParts.push("Previous output");
		}
	}

	if (params.steps.length > 0) {
		const totalSteps = params.steps.length;
		const maxVisible = 5;
		const bar = renderMiniBar(doneSteps, totalSteps, 6);
		let winStart = 0;
		if (totalSteps > maxVisible && firstActiveStepIdx >= maxVisible) {
			winStart = Math.min(totalSteps - maxVisible, Math.max(0, firstActiveStepIdx - 1));
		}
		const winEnd = Math.min(totalSteps, winStart + maxVisible);
		const stepLines: string[] = [];
		for (let i = winStart; i < winEnd; i++) {
			stepLines.push(formatStepMarkdownLine(params.steps[i]!, 48));
		}
		const stepParts = [`**Steps ${doneSteps}/${totalSteps}** \`${bar}\``];
		if (winStart > 0) stepParts.push(`*… ${winStart} earlier*`);
		stepParts.push(stepLines.join("\n"));
		if (winEnd < totalSteps) stepParts.push(`*… +${totalSteps - winEnd} more*`);
		detailSections.push(stepParts.join("\n\n"));
		summaryParts.push(`Steps ${doneSteps}/${totalSteps}`);
	}

	if (params.tools.length > 0) {
		const totalTools = params.tools.length;
		const startIdx = totalTools > 5 ? totalTools - 5 : 0;
		const rows: string[] = ["| Tool | Target | Time |", "|:-----|:-------|-----:|"];
		for (let i = startIdx; i < totalTools; i++) {
			const t = params.tools[i]!;
			const icon = t.status === "done" ? "✓" : t.status === "error" ? "✗" : "▸";
			const name = escapeMdTableCell(sanitizeInlineLabel(t.name, 22)).replaceAll("`", "'");
			const durMs = t.durationMs ?? Math.max(0, now - t.startTime);
			const dur = formatCompactDur(durMs);
			const rawDetail = t.preview || t.title || "";
			const detail =
				rawDetail && rawDetail !== t.name
					? escapeMdTableCell(sanitizeInlineLabel(rawDetail, 36))
					: "—";
			rows.push(`| ${icon} \`${name}\` | ${detail} | ${dur} |`);
		}
		const table = rows.join("\n");
		detailSections.push(startIdx > 0 ? `${table}\n\n*… ${startIdx} earlier*` : table);
		summaryParts.push(`${doneTools}/${totalTools} tools`);
	}

	if (params.tasks.length > 0) {
		const totalTasks = params.tasks.length;
		const limit = Math.min(totalTasks, 6);
		const taskRows: string[] = ["| Agent | State | Model |", "|:------|:------|:------|"];
		for (let i = 0; i < limit; i++) {
			const t = params.tasks[i]!;
			const state = t.running ? "● Active" : "○ Idle";
			const rawName = sanitizeInlineLabel(t.name, 28) || t.kind;
			const prefixed = t.isSwarm && !rawName.startsWith("@") ? `@${rawName}` : rawName;
			const label = escapeMdTableCell(stripDoubleDelims(prefixed, "**"));
			const model =
				t.model && t.model !== "default"
					? `\`${escapeMdTableCell(sanitizeInlineLabel(t.model, 22)).replaceAll("`", "'")}\``
					: "—";
			taskRows.push(`| **${label}** | ${state} | ${model} |`);
		}
		const table = taskRows.join("\n");
		detailSections.push(
			totalTasks > limit ? `${table}\n\n*… +${totalTasks - limit} more*` : table,
		);
		summaryParts.push(`${totalTasks} task${totalTasks === 1 ? "" : "s"}`);
	}

	// Strictly plain text + ==highlight== ONLY inside <footer>
	const footerParts: string[] = [];
	if (params.tools.length > 0) {
		footerParts.push(
			errorTools > 0
				? `${doneTools}/${params.tools.length} tools (${errorTools} failed)`
				: `${doneTools}/${params.tools.length} tools`,
		);
	}
	if (params.steps.length > 0) {
		footerParts.push(`Steps ${doneSteps}/${params.steps.length}`);
	}
	if (runningTaskCount > 0) {
		footerParts.push(`${runningTaskCount} running`);
	}
	if (elapsedLabel) {
		footerParts.push(`==${escapeFooterText(elapsedLabel)}==`);
	}
	const footerBlock = footerParts.length > 0 ? `<footer>${footerParts.join(" · ")}</footer>` : "";
	const stopBlock = params.includeStopButton !== false ? GROUP_STOP_BUTTON : "";

	// Fit ONE collapsed <details> block cleanly within maxChars without ever slicing through tags
	const tailBlocks: string[] = [];
	if (footerBlock) tailBlocks.push(footerBlock);
	if (stopBlock) tailBlocks.push(stopBlock);

	let tailLen = 0;
	for (let i = 0; i < tailBlocks.length; i++) {
		tailLen += 2 + tailBlocks[i]!.length;
	}

	const kept: string[] = [header];
	if (detailSections.length > 0) {
		const summaryLabel =
			params.detailsSummary?.trim() || `Details · ${summaryParts.join(" · ")}`;
		const detailsBudget = maxChars - header.length - tailLen - 2;
		const detailsBlock = buildCollapsedDetailsBlock(
			summaryLabel,
			detailSections,
			detailsBudget,
		);
		if (detailsBlock) {
			kept.push(detailsBlock);
		}
	}
	for (let i = 0; i < tailBlocks.length; i++) {
		kept.push(tailBlocks[i]!);
	}
	return kept.join("\n\n");
}

/**
 * Render a clean, compact, scannable Telegram HTML status card for group chats.
 * Safe for repeated editMessageText updates without raw markdown leakage.
 */
export function renderGroupProgressHtml(params: {
	tools: readonly GroupToolDisplayItem[];
	steps: readonly StepProgressItem[];
	tasks: readonly TrackedTaskItem[];
	elapsedMs?: number;
	swarmTitle?: string;
	maxChars?: number;
}): string {
	const maxChars = params.maxChars ?? 3600;
	const now = Date.now();
	const elapsedText =
		params.elapsedMs !== undefined && Number.isFinite(params.elapsedMs) && params.elapsedMs >= 0
			? ` · <i>${escapeHtml(formatCompactDur(params.elapsedMs))}</i>`
			: "";

	let hasSwarm = Boolean(params.swarmTitle);
	let runningTaskCount = 0;
	let firstRunningName = "";
	for (let i = 0; i < params.tasks.length; i++) {
		const t = params.tasks[i]!;
		if (t.isSwarm) hasSwarm = true;
		if (t.running) {
			runningTaskCount += 1;
			if (!firstRunningName) {
				firstRunningName = t.isSwarm && !t.name.startsWith("@") ? `@${t.name}` : t.name;
			}
		}
	}

	let doneTools = 0;
	let activeTool: GroupToolDisplayItem | undefined;
	for (let i = 0; i < params.tools.length; i++) {
		const t = params.tools[i]!;
		if (t.status === "done") doneTools += 1;
		else if (t.status === "running") activeTool = t;
	}

	let header: string;
	if (hasSwarm) {
		const title = escapeHtml(sanitizeInlineLabel(params.swarmTitle || "Swarm", 42));
		header = `<blockquote><b>${title}</b> · <code>${runningTaskCount}/${params.tasks.length} active</code>${elapsedText}</blockquote>`;
	} else if (activeTool) {
		const toolName = escapeHtml(sanitizeInlineLabel(activeTool.name, 28));
		const rawTarget = activeTool.preview || activeTool.title || "";
		const target =
			rawTarget && rawTarget !== activeTool.name
				? ` <code>${escapeHtml(sanitizeInlineLabel(rawTarget, 44))}</code>`
				: "";
		header = `<blockquote>▸ <b>${toolName}</b>${target}${elapsedText}</blockquote>`;
	} else if (runningTaskCount > 0) {
		const first = sanitizeInlineLabel(firstRunningName, 32);
		const extra = runningTaskCount > 1 ? ` +${runningTaskCount - 1}` : "";
		header = `<blockquote>● <b>Waiting on</b> <code>${escapeHtml(first)}${extra}</code>${elapsedText}</blockquote>`;
	} else if (params.tools.length > 0) {
		header = `<blockquote><b>Working</b> · <code>${doneTools}/${params.tools.length} tools</code>${elapsedText}</blockquote>`;
	} else {
		header = `<blockquote><b>Thinking…</b>${elapsedText}</blockquote>`;
	}

	const sections: string[] = [header];

	if (params.steps.length > 0) {
		let done = 0;
		let currentStep: StepProgressItem | undefined;
		for (let i = 0; i < params.steps.length; i++) {
			const s = params.steps[i]!;
			if (s.status === "done") done += 1;
			else if (!currentStep && s.status === "in_progress") currentStep = s;
		}
		const bar = renderMiniBar(done, params.steps.length, 6);
		const stepSuffix = currentStep
			? ` — ${escapeHtml(sanitizeInlineLabel(currentStep.label, 42))}`
			: "";
		sections.push(`<code>${bar}</code> <b>Steps ${done}/${params.steps.length}</b>${stepSuffix}`);
	}

	if (params.tools.length > 0) {
		const totalTools = params.tools.length;
		const startIdx = totalTools > 4 ? totalTools - 4 : 0;
		const toolLines: string[] = [];
		if (startIdx > 0) {
			toolLines.push(`<i>… ${startIdx} earlier</i>`);
		}
		for (let i = startIdx; i < totalTools; i++) {
			const t = params.tools[i]!;
			const icon = t.status === "done" ? "✓" : t.status === "error" ? "✗" : "▸";
			const name = escapeHtml(sanitizeInlineLabel(t.name, 24));
			const durMs = t.durationMs ?? Math.max(0, now - t.startTime);
			const dur = escapeHtml(formatCompactDur(durMs));
			const rawDetail = t.preview || t.title || "";
			const detail =
				rawDetail && rawDetail !== t.name
					? ` · ${escapeHtml(sanitizeInlineLabel(rawDetail, 34))}`
					: "";
			toolLines.push(`${icon} <code>${name}</code>${detail} <i>(${dur})</i>`);
		}
		sections.push(toolLines.join("\n"));
	}

	if (params.tasks.length > 0) {
		const limit = Math.min(params.tasks.length, 6);
		const taskLines: string[] = [];
		for (let i = 0; i < limit; i++) {
			const t = params.tasks[i]!;
			const icon = t.running ? "●" : "○";
			const rawName = sanitizeInlineLabel(t.name, 30) || t.kind;
			const label = t.isSwarm && !rawName.startsWith("@") ? `@${rawName}` : rawName;
			const model =
				t.model && t.model !== "default"
					? ` <code>${escapeHtml(sanitizeInlineLabel(t.model, 22))}</code>`
					: "";
			taskLines.push(`${icon} <b>${escapeHtml(label)}</b>${model}`);
		}
		if (params.tasks.length > limit) {
			taskLines.push(`<i>… +${params.tasks.length - limit} more</i>`);
		}
		sections.push(taskLines.join("\n"));
	}

	const kept: string[] = [sections[0]!];
	let used = kept[0]!.length;
	for (let i = 1; i < sections.length; i++) {
		const sec = sections[i]!;
		if (used + 1 + sec.length <= maxChars) {
			kept.push(sec);
			used += 1 + sec.length;
		}
	}
	return kept.join("\n");
}

export function renderGroupProgressLine(params: {
	toolSummary: string;
	steps: readonly StepProgressItem[];
	tasks: readonly TrackedTaskItem[];
}): string {
	const parts: string[] = [];
	if (params.toolSummary) parts.push(params.toolSummary);
	if (params.steps.length > 0) {
		let done = 0;
		for (let i = 0; i < params.steps.length; i++) {
			if (params.steps[i]!.status === "done") done += 1;
		}
		parts.push(`Steps ${done}/${params.steps.length}`);
	}
	if (params.tasks.length > 0) {
		let runningCount = 0;
		for (let i = 0; i < params.tasks.length; i++) {
			if (params.tasks[i]!.running) runningCount += 1;
		}
		parts.push(runningCount > 0 ? `● ${runningCount} running` : `○ ${params.tasks.length} stopped`);
	}
	return parts.join(" · ");
}

export interface ToolUpdateDisposition {
	isStepTool: boolean;
	isSubagentOrTaskTool: boolean;
	suppressPreview: boolean;
	hideFromToolList?: boolean;
	safePreview?: string;
	stepsUpdated: boolean;
	tasksUpdated: boolean;
}

const TRACKED_TOOL_NAMES = new Set([
	"invoke_subagent",
	"manage_subagents",
	"run_command",
	"schedule",
	"manage_task",
	"swarm",
	"post_message",
	"read_board",
	"swarm_wait",
]);

export class TurnProgressTracker {
	private steps: StepProgressItem[] = [];
	private readonly tasks = new Map<string, InternalTaskEntry>();
	private readonly taskOrder: string[] = [];
	private readonly taskAlias = new Map<string, string>();
	private readonly stepToolCallIds = new Set<string>();
	private readonly toolNameByCallId = new Map<string, string>();
	private swarmTitle: string | undefined;
	private stepsVersion = 0;
	private tasksVersion = 0;
	private cachedStepsRender: { version: number; maxChars: number; value: string } | null = null;
	private cachedTasksRender: { version: number; maxChars: number; value: string } | null = null;
	private cachedFinalRender: {
		stepsVersion: number;
		tasksVersion: number;
		maxChars: number;
		value: string;
	} | null = null;

	constructor(private readonly getContext: () => SessionModelEffortContext = () => ({})) {}

	private getTasksView(): TrackedTaskItem[] {
		const out: TrackedTaskItem[] = [];
		for (let i = 0; i < this.taskOrder.length; i++) {
			const item = this.tasks.get(this.taskOrder[i]!)?.item;
			if (item) out.push(item);
		}
		return out;
	}

	getSteps(): StepProgressItem[] {
		return this.steps.map((s) => ({ ...s }));
	}

	getTasks(): TrackedTaskItem[] {
		const out: TrackedTaskItem[] = [];
		for (let i = 0; i < this.taskOrder.length; i++) {
			const item = this.tasks.get(this.taskOrder[i]!)?.item;
			if (item) out.push({ ...item });
		}
		return out;
	}

	hasSteps(): boolean {
		return this.steps.length > 0;
	}

	hasTasks(): boolean {
		return this.taskOrder.length > 0;
	}

	hasSwarm(): boolean {
		if (this.swarmTitle) return true;
		for (const entry of this.tasks.values()) {
			if (entry.isSwarm) return true;
		}
		return false;
	}

	getSwarmTitle(): string | undefined {
		return this.swarmTitle;
	}

	hasRunningTasks(): boolean {
		for (const entry of this.tasks.values()) {
			if (entry.item.running) return true;
		}
		return false;
	}

	hasRunningBackgroundCommands(): boolean {
		for (const entry of this.tasks.values()) {
			if (entry.item.running && entry.item.kind === "background_task") return true;
		}
		return false;
	}

	hasRunningSubagentsOrSwarms(): boolean {
		for (const entry of this.tasks.values()) {
			if (entry.item.running && (entry.item.kind === "subagent" || entry.isSwarm)) return true;
		}
		return false;
	}

	getRunningTaskNames(): string[] {
		const names: string[] = [];
		for (const k of this.taskOrder) {
			const entry = this.tasks.get(k);
			if (entry?.item.running) {
				names.push(
					entry.isSwarm && !entry.item.name.startsWith("@")
						? `@${entry.item.name}`
						: entry.item.name,
				);
			}
		}
		return names;
	}

	renderSteps(maxChars = 1400): string {
		if (
			this.cachedStepsRender &&
			this.cachedStepsRender.version === this.stepsVersion &&
			this.cachedStepsRender.maxChars === maxChars
		) {
			return this.cachedStepsRender.value;
		}
		const value = renderStepsMarkdown(this.steps, { maxChars, collapsible: false });
		this.cachedStepsRender = { version: this.stepsVersion, maxChars, value };
		return value;
	}

	renderTasks(maxChars = 900): string {
		if (
			this.cachedTasksRender &&
			this.cachedTasksRender.version === this.tasksVersion &&
			this.cachedTasksRender.maxChars === maxChars
		) {
			return this.cachedTasksRender.value;
		}
		const value = renderTasksMarkdown(this.getTasksView(), {
			maxChars,
			swarmTitle: this.swarmTitle,
		});
		this.cachedTasksRender = { version: this.tasksVersion, maxChars, value };
		return value;
	}

	renderFinal(maxChars = 2200): string {
		if (
			this.cachedFinalRender &&
			this.cachedFinalRender.stepsVersion === this.stepsVersion &&
			this.cachedFinalRender.tasksVersion === this.tasksVersion &&
			this.cachedFinalRender.maxChars === maxChars
		) {
			return this.cachedFinalRender.value;
		}
		const value = renderTurnProgressMarkdown({
			steps: this.steps,
			tasks: this.getTasksView(),
			maxChars,
			collapsibleSteps: true,
			swarmTitle: this.swarmTitle,
		});
		this.cachedFinalRender = {
			stepsVersion: this.stepsVersion,
			tasksVersion: this.tasksVersion,
			maxChars,
			value,
		};
		return value;
	}

	ingestPlan(update: Extract<AcpSessionUpdate, { sessionUpdate: "plan" }>): boolean {
		const extracted = extractStepsFromContainer(update.entries);
		if (extracted.length === 0) return false;
		this.steps = extracted;
		this.stepsVersion += 1;
		return true;
	}

	private upsertTaskEntry(params: {
		callId: string;
		externalId?: string;
		kind: "subagent" | "background_task";
		name?: string;
		explicitName?: boolean;
		model?: string;
		effort?: string;
		running: boolean;
		isDaemon: boolean;
		isSwarm?: boolean;
	}): boolean {
		const existingKey =
			this.taskAlias.get(params.callId) ??
			(params.externalId ? this.taskAlias.get(params.externalId) : undefined);
		const isSwarm = params.isSwarm === true;

		if (!existingKey) {
			const entryKey = params.callId;
			const entry: InternalTaskEntry = {
				key: entryKey,
				isDaemon: params.isDaemon,
				isSwarm,
				aliases: new Set([params.callId, ...(params.externalId ? [params.externalId] : [])]),
				item: {
					id: params.externalId ?? params.callId,
					kind: params.kind,
					name: sanitizeInlineLabel(params.name || params.kind, 40),
					running: params.running,
					model: params.model || "default",
					effort: params.effort || "default",
					...(isSwarm ? { isSwarm: true } : {}),
				},
			};
			this.tasks.set(entryKey, entry);
			this.taskOrder.push(entryKey);
			this.taskAlias.set(params.callId, entryKey);
			if (params.externalId) this.taskAlias.set(params.externalId, entryKey);
			if (params.explicitName && entry.item.name) {
				this.taskAlias.set(entry.item.name.toLowerCase(), entryKey);
			}
			this.tasksVersion += 1;
			return true;
		}

		const entry = this.tasks.get(existingKey);
		if (!entry) return false;
		let changed = false;

		if (isSwarm && !entry.isSwarm) {
			entry.isSwarm = true;
			entry.item.isSwarm = true;
			changed = true;
		}

		if (params.externalId && !entry.aliases.has(params.externalId)) {
			entry.aliases.add(params.externalId);
			this.taskAlias.set(params.externalId, existingKey);
			entry.item.id = params.externalId;
			changed = true;
		}
		if (params.explicitName && params.name) {
			const cleanName = sanitizeInlineLabel(params.name, 40);
			if (cleanName && cleanName !== entry.item.name) {
				entry.item.name = cleanName;
				this.taskAlias.set(cleanName.toLowerCase(), existingKey);
				changed = true;
			}
		}
		if (params.model && params.model !== entry.item.model) {
			entry.item.model = params.model;
			changed = true;
		}
		if (params.effort && params.effort !== entry.item.effort) {
			entry.item.effort = params.effort;
			changed = true;
		}
		if (params.isDaemon && !entry.isDaemon) {
			entry.isDaemon = true;
			changed = true;
		}
		if (!params.running && entry.item.running) {
			entry.item.running = false;
			changed = true;
		}
		if (changed) this.tasksVersion += 1;
		return changed;
	}

	ingestToolUpdate(
		update: Extract<AcpSessionUpdate, { sessionUpdate: "tool_call" | "tool_call_update" }>,
	): ToolUpdateDisposition {
		const rec = update as Record<string, unknown>;
		const callId = update.toolCallId;
		const rawName = (update.name ?? this.toolNameByCallId.get(callId) ?? "").trim();
		const normName = rawName.toLowerCase();
		if (rawName) {
			this.toolNameByCallId.set(callId, rawName);
		}

		// R4: update_steps / plan tool calls
		if (
			normName === "update_steps" ||
			update.kind?.toLowerCase() === "plan" ||
			this.stepToolCallIds.has(callId)
		) {
			this.stepToolCallIds.add(callId);
			const candidates = [rec.args, rec.rawInput, rec.rawOutput, rec.content];
			let stepsFound: StepProgressItem[] = [];
			for (const src of candidates) {
				const extracted = extractStepsFromContainer(src);
				if (extracted.length > 0) {
					stepsFound = extracted;
					break;
				}
			}

			let stepsUpdated = false;
			if (stepsFound.length > 0) {
				this.steps = stepsFound;
				this.stepsVersion += 1;
				stepsUpdated = true;
			}
			return {
				isStepTool: true,
				isSubagentOrTaskTool: false,
				suppressPreview: true,
				hideFromToolList: true,
				stepsUpdated,
				tasksUpdated: false,
			};
		}

		if (!TRACKED_TOOL_NAMES.has(normName)) {
			return {
				isStepTool: false,
				isSubagentOrTaskTool: false,
				suppressPreview: false,
				stepsUpdated: false,
				tasksUpdated: false,
			};
		}

		// Internal swarm board coordination tools: never leak message board text or clutter tool lists
		if (normName === "post_message" || normName === "read_board" || normName === "swarm_wait") {
			return {
				isStepTool: false,
				isSubagentOrTaskTool: true,
				suppressPreview: true,
				hideFromToolList: true,
				safePreview: normName === "post_message" ? "swarm message" : normName,
				stepsUpdated: false,
				tasksUpdated: false,
			};
		}

		const inputRec = asRecord(tryParseJson(rec.args)) ?? asRecord(tryParseJson(rec.rawInput));

		if (normName === "manage_subagents") {
			const action = (readStringField(inputRec, ["Action", "action"]) ?? "").toLowerCase();
			if (action === "list" || action === "list_peers") {
				return {
					isStepTool: false,
					isSubagentOrTaskTool: true,
					suppressPreview: true,
					hideFromToolList: true,
					safePreview: `manage_subagents (${action})`,
					stepsUpdated: false,
					tasksUpdated: false,
				};
			}

			let tasksUpdated = false;
			if (action === "kill_all") {
				for (const entry of this.tasks.values()) {
					if (entry.item.kind === "subagent" && entry.item.running) {
						entry.item.running = false;
						tasksUpdated = true;
					}
				}
			} else if (action === "kill") {
				const ids = readStringArrayField(inputRec, [
					"ConversationIds",
					"conversationIds",
					"conversation_ids",
				]);
				for (const id of ids) {
					const key = this.taskAlias.get(id) ?? this.taskAlias.get(id.toLowerCase()) ?? id;
					const entry = this.tasks.get(key);
					if (entry && entry.item.running) {
						entry.item.running = false;
						tasksUpdated = true;
					}
				}
			}
			if (tasksUpdated) this.tasksVersion += 1;
			return {
				isStepTool: false,
				isSubagentOrTaskTool: true,
				suppressPreview: true,
				safePreview: action ? `manage_subagents (${action})` : "manage_subagents",
				stepsUpdated: false,
				tasksUpdated,
			};
		}

		if (normName === "manage_task") {
			const action = (readStringField(inputRec, ["Action", "action"]) ?? "").toLowerCase();
			if (action === "list" || action === "status") {
				return {
					isStepTool: false,
					isSubagentOrTaskTool: true,
					suppressPreview: true,
					hideFromToolList: true,
					safePreview: `manage_task (${action})`,
					stepsUpdated: false,
					tasksUpdated: false,
				};
			}

			let tasksUpdated = false;
			if (action === "kill") {
				const taskId = readStringField(inputRec, ["TaskId", "taskId", "task_id"]);
				if (taskId) {
					const key = this.taskAlias.get(taskId) ?? this.taskAlias.get(taskId.toLowerCase()) ?? taskId;
					const entry = this.tasks.get(key);
					if (entry && entry.item.running) {
						entry.item.running = false;
						tasksUpdated = true;
					}
				}
			}
			if (tasksUpdated) this.tasksVersion += 1;
			return {
				isStepTool: false,
				isSubagentOrTaskTool: true,
				suppressPreview: true,
				safePreview: action ? `manage_task (${action})` : "manage_task",
				stepsUpdated: false,
				tasksUpdated,
			};
		}

		if (normName === "swarm") {
			const action = (readStringField(inputRec, ["action", "Action"]) ?? "").toLowerCase();
			if (action === "title") {
				const rawTitle = readStringField(inputRec, ["title", "Title"]);
				const cleanTitle = rawTitle ? sanitizeInlineLabel(rawTitle, 48) : undefined;
				const changed = Boolean(cleanTitle && cleanTitle !== this.swarmTitle);
				if (cleanTitle) {
					this.swarmTitle = cleanTitle;
					if (changed) this.tasksVersion += 1;
				}
				return {
					isStepTool: false,
					isSubagentOrTaskTool: true,
					suppressPreview: true,
					hideFromToolList: true,
					safePreview: cleanTitle ? `swarm: ${cleanTitle}` : "swarm (title)",
					stepsUpdated: false,
					tasksUpdated: changed,
				};
			}
			if (action === "status" || action === "models") {
				return {
					isStepTool: false,
					isSubagentOrTaskTool: true,
					suppressPreview: true,
					hideFromToolList: true,
					safePreview: `swarm (${action})`,
					stepsUpdated: false,
					tasksUpdated: false,
				};
			}
			const rawMemberName = readStringField(inputRec, ["name", "Name"]);
			const memberName = rawMemberName ? sanitizeInlineLabel(rawMemberName, 36) : undefined;
			const reqModel = readStringField(inputRec, ["model", "Model"]);
			const reqEffort = readStringField(inputRec, ["effort", "Effort"]);
			const resolved = resolveRequestedModelEffort(reqModel, reqEffort, this.getContext());

			if (action === "kill" && memberName) {
				const key = this.taskAlias.get(memberName.toLowerCase()) ?? memberName;
				const entry = this.tasks.get(key);
				const changed = Boolean(entry && entry.item.running);
				if (entry && entry.item.running) {
					entry.item.running = false;
					this.tasksVersion += 1;
				}
				return {
					isStepTool: false,
					isSubagentOrTaskTool: true,
					suppressPreview: true,
					safePreview: `swarm kill @${memberName}`,
					stepsUpdated: false,
					tasksUpdated: changed,
				};
			}
			if (action === "add" && memberName) {
				const running = !isFailureToolStatus(update.status);
				const tasksArr = readStringArrayField(inputRec, ["tasks", "Tasks"]);
				const rawCount = typeof inputRec?.n === "number" ? Math.floor(inputRec.n) : 1;
				const spawnCount = tasksArr.length > 0 ? tasksArr.length : Math.max(1, Math.min(rawCount, 12));
				let tasksUpdated = false;
				if (spawnCount > 1) {
					for (let i = 1; i <= spawnCount; i++) {
						const shardName = `${memberName}-${i}`;
						const updated = this.upsertTaskEntry({
							callId: `${callId}:${i}`,
							externalId: shardName.toLowerCase(),
							kind: "subagent",
							name: shardName,
							explicitName: true,
							model: resolved.model,
							effort: resolved.effort,
							running,
							isDaemon: false,
							isSwarm: true,
						});
						if (updated) tasksUpdated = true;
					}
				} else {
					tasksUpdated = this.upsertTaskEntry({
						callId,
						externalId: memberName.toLowerCase(),
						kind: "subagent",
						name: memberName,
						explicitName: true,
						model: resolved.model,
						effort: resolved.effort,
						running,
						isDaemon: false,
						isSwarm: true,
					});
				}
				return {
					isStepTool: false,
					isSubagentOrTaskTool: true,
					suppressPreview: true,
					safePreview: spawnCount > 1 ? `@${memberName} x${spawnCount} (add)` : `@${memberName} (add)`,
					stepsUpdated: false,
					tasksUpdated,
				};
			}
			if (action === "model" && memberName) {
				const running = !isFailureToolStatus(update.status);
				const tasksUpdated = this.upsertTaskEntry({
					callId: this.taskAlias.get(memberName.toLowerCase()) ?? callId,
					externalId: memberName.toLowerCase(),
					kind: "subagent",
					name: memberName,
					explicitName: true,
					model: resolved.model,
					effort: resolved.effort,
					running,
					isDaemon: false,
					isSwarm: true,
				});
				return {
					isStepTool: false,
					isSubagentOrTaskTool: true,
					suppressPreview: true,
					safePreview: `@${memberName} (model)`,
					stepsUpdated: false,
					tasksUpdated,
				};
			}
			return {
				isStepTool: false,
				isSubagentOrTaskTool: true,
				suppressPreview: true,
				safePreview: action ? `swarm (${action})` : "swarm",
				stepsUpdated: false,
				tasksUpdated: false,
			};
		}

		const objs = collectObjects(rec);
		const resolvedInputRec = inputRec ?? objs[0];
		const outputSources = [rec.rawOutput, rec.content, rec._meta];

		if (normName === "invoke_subagent") {
			const convId = extractIdFromObjects(
				objs,
				outputSources,
				["conversationId", "conversation_id", "ConversationId"],
				CONV_ID_RE,
			);
			const explicitName = readStringField(resolvedInputRec, [
				"Role",
				"role",
				"TypeName",
				"typeName",
				"name",
			]);
			const reqName =
				explicitName ||
				(update.title && !update.title.includes("{") && !RUN_INVOKE_SUBAGENT_RE.test(update.title)
					? update.title
					: undefined) ||
				"subagent";
			const reqModel = readStringField(resolvedInputRec, ["Model", "model"]);
			const reqEffort = readStringField(resolvedInputRec, [
				"Effort",
				"effort",
				"ThoughtLevel",
				"thoughtLevel",
			]);
			const resolved = resolveRequestedModelEffort(reqModel, reqEffort, this.getContext());

			// invoke_subagent completes immediately when launched asynchronously; it remains running until killed or turn end.
			const running = !isFailureToolStatus(update.status);
			const tasksUpdated = this.upsertTaskEntry({
				callId,
				externalId: convId,
				kind: "subagent",
				name: reqName,
				explicitName: Boolean(explicitName),
				model: resolved.model,
				effort: resolved.effort,
				running,
				isDaemon: false,
			});

			return {
				isStepTool: false,
				isSubagentOrTaskTool: true,
				suppressPreview: true,
				safePreview: sanitizeInlineLabel(reqName, 40),
				stepsUpdated: false,
				tasksUpdated,
			};
		}

		if (normName === "run_command") {
			const rawIsDaemon = readBooleanField(resolvedInputRec, ["IsDaemon", "isDaemon", "is_daemon"]);
			const isDaemon = rawIsDaemon === true;
			const outputObjs = [
				asRecord(tryParseJson(rec.rawOutput)),
				asRecord(tryParseJson(rec.content)),
				asRecord(tryParseJson(rec._meta)),
			].filter((x): x is Record<string, unknown> => Boolean(x));
			const explicitBgFlag = outputObjs.some(
				(o) => readBooleanField(o, ["backgrounded", "isBackground", "is_background"]) === true,
			);
			const taskId = extractIdFromObjects(
				outputObjs,
				outputSources,
				["TaskId", "taskId", "task_id", "backgroundTaskId"],
				BG_TASK_ID_RE,
			);
			const rawOutText = outputSources.map(extractTextValue).join(" ");
			const hasExplicitBgText = EXPLICIT_BG_TEXT_RE.test(rawOutText);
			const isBackgrounded =
				rawIsDaemon === false
					? false
					: isDaemon || explicitBgFlag || Boolean(taskId) || hasExplicitBgText;

			const existingKey = this.taskAlias.get(callId) ?? (taskId ? this.taskAlias.get(taskId) : undefined);
			if (!isBackgrounded && !existingKey) {
				return {
					isStepTool: false,
					isSubagentOrTaskTool: false,
					suppressPreview: false,
					stepsUpdated: false,
					tasksUpdated: false,
				};
			}

			const explicitCmd = readStringField(resolvedInputRec, ["CommandLine", "commandLine", "command"]);
			const label = sanitizeInlineLabel(explicitCmd ?? "background_command", 36);
			const resolved = resolveSessionModelAndEffort(this.getContext());
			const finishedInline =
				!isDaemon && !hasExplicitBgText && CMD_EXITED_RE.test(rawOutText);
			const running = !isFailureToolStatus(update.status) && !finishedInline;

			const tasksUpdated = this.upsertTaskEntry({
				callId,
				externalId: taskId,
				kind: "background_task",
				name: label,
				explicitName: Boolean(explicitCmd),
				model: resolved.model,
				effort: resolved.effort,
				running,
				isDaemon,
			});

			return {
				isStepTool: false,
				isSubagentOrTaskTool: true,
				suppressPreview: true,
				safePreview: label,
				stepsUpdated: false,
				tasksUpdated,
			};
		}

		// normName === "schedule"
		const isDaemon = readBooleanField(resolvedInputRec, ["IsDaemon", "isDaemon", "is_daemon"]) === true;
		const taskId = extractIdFromObjects(
			objs,
			outputSources,
			["TaskId", "taskId", "task_id"],
			SCHED_TASK_ID_RE,
		);
		const cronExpr = readStringField(resolvedInputRec, ["CronExpression", "cronExpression"]);
		const durationSec = resolvedInputRec?.DurationSeconds;
		const explicitSchedName = cronExpr
			? `cron (${cronExpr})`
			: typeof durationSec === "number"
				? `timer (${durationSec}s)`
				: undefined;
		const label = sanitizeInlineLabel(explicitSchedName ?? "schedule", 36);
		const resolved = resolveSessionModelAndEffort(this.getContext());
		// schedule returns immediately after arming a timer/cron in the background.
		const running = !isFailureToolStatus(update.status);

		const tasksUpdated = this.upsertTaskEntry({
			callId,
			externalId: taskId,
			kind: "background_task",
			name: label,
			explicitName: Boolean(explicitSchedName),
			model: resolved.model,
			effort: resolved.effort,
			running,
			isDaemon,
		});

		return {
			isStepTool: false,
			isSubagentOrTaskTool: true,
			suppressPreview: true,
			safePreview: label,
			stepsUpdated: false,
			tasksUpdated,
		};
	}

	finalizeTurn(): void {
		let changed = false;
		for (const entry of this.tasks.values()) {
			if (!entry.isDaemon && entry.item.running) {
				entry.item.running = false;
				changed = true;
			}
		}
		if (changed) this.tasksVersion += 1;
	}
}
