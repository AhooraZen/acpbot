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
		.replace(/[\s-]+/g, "_")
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

function formatStepMarkdownLine(step: StepProgressItem): string {
	const label = sanitizeInlineLabel(step.label, 96);
	switch (step.status) {
		case "done":
			return `- [x] ${label}`;
		case "in_progress":
			return `- [ ] **${label}** — *in progress*`;
		case "failed":
			return `- [ ] ~~${label}~~ — **failed**`;
		case "skipped":
			return `- [ ] ~~${label}~~ — *skipped*`;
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

function resolveFriendlyEffortName(rawEffort: string, ctx: SessionModelEffortContext): string {
	const optMatch = ctx.cache?.configOptions
		.find((o) => o.id === "thought_level")
		?.options.find((o) => o.value === rawEffort)?.name;
	if (optMatch) return optMatch;
	return FRIENDLY_EFFORT_ALIASES[rawEffort.toLowerCase()] ?? rawEffort;
}

function resolveSessionModelAndEffort(ctx: SessionModelEffortContext): { model: string; effort: string } {
	const modelOpt = ctx.cache?.configOptions.find((o) => o.id === "model");
	const effortOpt = ctx.cache?.configOptions.find((o) => o.id === "thought_level");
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
	const clean = redactSensitiveSecrets(raw)
		.replace(/[\r\n`]+/g, " ")
		.replace(/\|/g, "/")
		.replace(/\s+/g, " ")
		.trim();
	if (clean.length <= maxLen) return clean;
	return `${clean.slice(0, Math.max(1, maxLen - 3))}...`;
}

/**
 * Render ACP steps using native Telegram Bot API 10.4 task-list checkboxes (`- [x]` / `- [ ]`).
 * Uses blank-line separation so CommonMark never collapses steps onto a single paragraph.
 */
export function renderStepsMarkdown(
	steps: readonly StepProgressItem[],
	options?: { maxItems?: number; maxChars?: number; collapsible?: boolean },
): string {
	if (steps.length === 0) return "";
	const doneCount = steps.filter((s) => s.status === "done").length;
	const hasUnfinished = steps.some((s) => s.status === "in_progress" || s.status === "failed" || s.status === "undone");
	const collapsible = options?.collapsible ?? false;
	const header = collapsible
		? `<details${hasUnfinished ? " open" : ""}><summary>Steps (${doneCount}/${steps.length})</summary>`
		: `**Steps** (\`${doneCount}/${steps.length}\`)`;
	const footer = collapsible ? "</details>" : "";

	const maxItems = options?.maxItems ?? steps.length;
	const maxChars = options?.maxChars ?? 3000;
	const reserveFooter = footer ? footer.length + 2 : 0;

	const lines: string[] = [header, ""];
	let usedChars = header.length + 1;
	let shown = 0;

	for (const step of steps) {
		if (shown >= maxItems) break;
		const line = formatStepMarkdownLine(step);
		const nextLen = usedChars + 1 + line.length;
		if (nextLen > maxChars - reserveFooter - 24 && shown > 0) break;
		lines.push(line);
		usedChars = nextLen;
		shown += 1;
	}

	const remaining = steps.length - shown;
	if (remaining > 0) {
		lines.push(`- [ ] *… +${remaining} more*`);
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
	if (tasks.length === 0) return "";
	const maxChars = options?.maxChars ?? 1200;
	const hasSwarm = Boolean(options?.swarmTitle) || tasks.some((t) => t.isSwarm);
	const lines: string[] = [];
	let usedChars = 0;

	if (hasSwarm) {
		const activeCount = tasks.filter((t) => t.running).length;
		const title = options?.swarmTitle ? sanitizeInlineLabel(options.swarmTitle, 48) : "Swarm";
		const heading = `**${title}** (\`${activeCount}/${tasks.length}\` active)`;
		lines.push(heading, "");
		usedChars = heading.length + 2;
	}

	const col1 = hasSwarm ? "Member / Task" : "Subagent / Task";
	const header = [`| ${col1} | Status | Model | Effort |`, "|:----------------|:-------|:------|:-------|"];
	lines.push(...header);
	usedChars += header.join("\n").length;

	for (const task of tasks) {
		const statusLabel = task.running
			? task.isSwarm
				? "● Active"
				: "● Running"
			: task.isSwarm
				? "○ Idle"
				: "○ Not running";
		const rawName = sanitizeInlineLabel(task.name, 40) || task.kind;
		const name = task.isSwarm && !rawName.startsWith("@") ? `@${rawName}` : rawName;
		const model = sanitizeInlineLabel(task.model, 36) || "default";
		const effort = sanitizeInlineLabel(task.effort, 20) || "default";
		const line = `| **${name}** | ${statusLabel} | \`${model}\` | \`${effort}\` |`;
		if (usedChars + 1 + line.length > maxChars && lines.length > header.length + (hasSwarm ? 2 : 0)) {
			break;
		}
		lines.push(line);
		usedChars += 1 + line.length;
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
	return [stepsBlock, tasksBlock].filter(Boolean).join("\n\n");
}

function formatCompactDur(ms: number): string {
	const sec = Math.max(0.1, ms / 1000);
	if (sec < 10) return `${sec.toFixed(1)}s`;
	const s = Math.round(sec);
	if (s < 60) return `${s}s`;
	const m = Math.floor(s / 60);
	const rem = s % 60;
	return rem > 0 ? `${m}m ${rem}s` : `${m}m`;
}

function renderMiniBar(done: number, total: number, width = 8): string {
	if (total <= 0) return "";
	const filled = Math.max(0, Math.min(width, Math.round((done / total) * width)));
	return `${"█".repeat(filled)}${"░".repeat(width - filled)}`;
}

function escapeMdTableCell(text: string): string {
	return text
		.replace(/\|/g, "\\|")
		.replace(/[\r\n]+/g, " ")
		.replace(/</g, "&lt;")
		.replace(/>/g, "&gt;")
		.trim();
}

/**
 * Render a native Bot API 10.4 Rich Message status card for group chats.
 * Never uses draft-only `<tg-thinking>`; uses `<aside>`, native task lists,
 * compact GFM pipe tables, plain+highlight `<footer>`, and a Stop button.
 */
export function renderGroupProgressRichMarkdown(params: {
	tools: readonly GroupToolDisplayItem[];
	steps: readonly StepProgressItem[];
	tasks: readonly TrackedTaskItem[];
	elapsedMs?: number;
	swarmTitle?: string;
	maxChars?: number;
	includeStopButton?: boolean;
}): string {
	const maxChars = params.maxChars ?? 3600;
	const now = Date.now();
	const elapsedLabel =
		params.elapsedMs !== undefined && params.elapsedMs >= 0
			? formatCompactDur(params.elapsedMs)
			: "";

	const hasSwarm = Boolean(params.swarmTitle) || params.tasks.some((t) => t.isSwarm);
	const runningTasks = params.tasks.filter((t) => t.running);
	let activeTool: GroupToolDisplayItem | undefined;
	for (let i = params.tools.length - 1; i >= 0; i--) {
		if (params.tools[i]!.status === "running") {
			activeTool = params.tools[i];
			break;
		}
	}

	const cite = elapsedLabel ? `<cite>${elapsedLabel}</cite>` : "";
	let header: string;
	if (hasSwarm) {
		const title = escapeMdTableCell(sanitizeInlineLabel(params.swarmTitle || "Swarm", 42));
		header = `<aside>**${title}** · ==${runningTasks.length}/${params.tasks.length} active==${cite}</aside>`;
	} else if (activeTool) {
		const toolName = escapeMdTableCell(sanitizeInlineLabel(activeTool.name, 28));
		const rawTarget = activeTool.preview || activeTool.title || "";
		const target =
			rawTarget && rawTarget !== activeTool.name
				? ` \`${escapeMdTableCell(sanitizeInlineLabel(rawTarget, 44)).replace(/`/g, "'")}\``
				: "";
		header = `<aside>**${toolName}**${target}${cite}</aside>`;
	} else if (runningTasks.length > 0) {
		const first = escapeMdTableCell(sanitizeInlineLabel(runningTasks[0]!.name, 32));
		const extra = runningTasks.length > 1 ? ` +${runningTasks.length - 1}` : "";
		header = `<aside>Waiting on **${first}${extra}**${cite}</aside>`;
	} else if (params.tools.length > 0) {
		const doneCount = params.tools.filter((t) => t.status === "done").length;
		header = `<aside>Working · ==${doneCount}/${params.tools.length} tools==${cite}</aside>`;
	} else {
		header = `<aside>Thinking…${cite}</aside>`;
	}

	const sections: string[] = [header];

	if (params.steps.length > 0) {
		const done = params.steps.filter((s) => s.status === "done").length;
		const bar = renderMiniBar(done, params.steps.length, 6);
		const stepLines = params.steps.slice(0, 5).map((step) => {
			const label = escapeMdTableCell(sanitizeInlineLabel(step.label, 48));
			if (step.status === "done") return `- [x] ${label}`;
			if (step.status === "in_progress") return `- [ ] **${label}** — *in progress*`;
			if (step.status === "failed") return `- [ ] ~~${label}~~ — **failed**`;
			if (step.status === "skipped") return `- [ ] ~~${label}~~ — *skipped*`;
			return `- [ ] ${label}`;
		});
		if (params.steps.length > 5) {
			stepLines.push(`- *… +${params.steps.length - 5} more*`);
		}
		sections.push(`**Steps ${done}/${params.steps.length}** \`${bar}\`\n\n${stepLines.join("\n")}`);
	}

	if (params.tools.length > 0) {
		const recent = params.tools.slice(-5);
		const rows = recent.map((t) => {
			const icon = t.status === "done" ? "✓" : t.status === "error" ? "✗" : "▸";
			const name = escapeMdTableCell(sanitizeInlineLabel(t.name, 22)).replace(/`/g, "'");
			const durMs = t.durationMs ?? Math.max(0, now - t.startTime);
			const dur = formatCompactDur(durMs);
			const rawDetail = t.preview || t.title || "";
			const detail =
				rawDetail && rawDetail !== t.name
					? escapeMdTableCell(sanitizeInlineLabel(rawDetail, 36))
					: "—";
			return `| ${icon} \`${name}\` | ${detail} | ${dur} |`;
		});
		const earlierNote =
			params.tools.length > recent.length
				? `\n*… ${params.tools.length - recent.length} earlier*`
				: "";
		sections.push(
			`| Tool | Target | Time |\n|:-----|:-------|-----:|\n${rows.join("\n")}${earlierNote}`,
		);
	}

	if (params.tasks.length > 0) {
		const taskRows = params.tasks.slice(0, 6).map((t) => {
			const state = t.running ? "● Active" : "○ Idle";
			const rawName = sanitizeInlineLabel(t.name, 28) || t.kind;
			const label = escapeMdTableCell(t.isSwarm && !rawName.startsWith("@") ? `@${rawName}` : rawName);
			const model =
				t.model && t.model !== "default"
					? `\`${escapeMdTableCell(sanitizeInlineLabel(t.model, 22)).replace(/`/g, "'")}\``
					: "—";
			return `| **${label}** | ${state} | ${model} |`;
		});
		const extraNote =
			params.tasks.length > 6 ? `\n*… +${params.tasks.length - 6} more*` : "";
		sections.push(
			`| Agent | State | Model |\n|:------|:------|:------|\n${taskRows.join("\n")}${extraNote}`,
		);
	}

	const footerParts: string[] = [];
	if (params.tools.length > 0) {
		const doneCount = params.tools.filter((t) => t.status === "done").length;
		footerParts.push(`${doneCount}/${params.tools.length} tools`);
	}
	if (params.steps.length > 0) {
		const doneSteps = params.steps.filter((s) => s.status === "done").length;
		footerParts.push(`Steps ${doneSteps}/${params.steps.length}`);
	}
	if (runningTasks.length > 0) {
		footerParts.push(`${runningTasks.length} running`);
	}
	if (elapsedLabel) {
		footerParts.push(`==${elapsedLabel}==`);
	}
	if (footerParts.length > 0) {
		sections.push(`<footer>${footerParts.join(" · ")}</footer>`);
	}

	if (params.includeStopButton !== false) {
		sections.push(
			`<tg-button-row><tg-button type="callback_data" style="danger" data="turn:stop">Stop</tg-button></tg-button-row>`,
		);
	}

	const combined = sections.join("\n\n");
	if (combined.length <= maxChars) return combined;
	return [header, ...sections.slice(-2)].join("\n\n").slice(0, maxChars);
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
		params.elapsedMs !== undefined && params.elapsedMs >= 0
			? ` · <i>${escapeHtml(formatCompactDur(params.elapsedMs))}</i>`
			: "";

	const hasSwarm = Boolean(params.swarmTitle) || params.tasks.some((t) => t.isSwarm);
	const runningTasks = params.tasks.filter((t) => t.running);
	let activeTool: GroupToolDisplayItem | undefined;
	for (let i = params.tools.length - 1; i >= 0; i--) {
		if (params.tools[i]!.status === "running") {
			activeTool = params.tools[i];
			break;
		}
	}

	let header: string;
	if (hasSwarm) {
		const title = escapeHtml(sanitizeInlineLabel(params.swarmTitle || "Swarm", 42));
		header = `<blockquote><b>${title}</b> · <code>${runningTasks.length}/${params.tasks.length} active</code>${elapsedText}</blockquote>`;
	} else if (activeTool) {
		const toolName = escapeHtml(sanitizeInlineLabel(activeTool.name, 28));
		const rawTarget = activeTool.preview || activeTool.title || "";
		const target =
			rawTarget && rawTarget !== activeTool.name
				? ` <code>${escapeHtml(sanitizeInlineLabel(rawTarget, 44))}</code>`
				: "";
		header = `<blockquote>⏳ <b>${toolName}</b>${target}${elapsedText}</blockquote>`;
	} else if (runningTasks.length > 0) {
		const first = sanitizeInlineLabel(runningTasks[0]!.name, 32);
		const extra = runningTasks.length > 1 ? ` +${runningTasks.length - 1}` : "";
		header = `<blockquote>⏳ <b>Waiting on</b> <code>${escapeHtml(first)}${extra}</code>${elapsedText}</blockquote>`;
	} else if (params.tools.length > 0) {
		const doneCount = params.tools.filter((t) => t.status === "done").length;
		header = `<blockquote><b>Working</b> · <code>${doneCount}/${params.tools.length} tools</code>${elapsedText}</blockquote>`;
	} else {
		header = `<blockquote><b>Thinking…</b>${elapsedText}</blockquote>`;
	}

	const sections: string[] = [header];

	if (params.steps.length > 0) {
		const done = params.steps.filter((s) => s.status === "done").length;
		const bar = renderMiniBar(done, params.steps.length, 6);
		const currentStep = params.steps.find((s) => s.status === "in_progress");
		const stepSuffix = currentStep
			? ` — ${escapeHtml(sanitizeInlineLabel(currentStep.label, 42))}`
			: "";
		sections.push(`<code>${bar}</code> <b>Steps ${done}/${params.steps.length}</b>${stepSuffix}`);
	}

	if (params.tools.length > 0) {
		const recent = params.tools.slice(-4);
		const toolLines = recent.map((t) => {
			const icon = t.status === "done" ? "✓" : t.status === "error" ? "✗" : "▸";
			const name = escapeHtml(sanitizeInlineLabel(t.name, 24));
			const durMs = t.durationMs ?? Math.max(0, now - t.startTime);
			const dur = escapeHtml(formatCompactDur(durMs));
			const rawDetail = t.preview || t.title || "";
			const detail =
				rawDetail && rawDetail !== t.name
					? ` · ${escapeHtml(sanitizeInlineLabel(rawDetail, 34))}`
					: "";
			return `${icon} <code>${name}</code>${detail} <i>(${dur})</i>`;
		});
		if (params.tools.length > recent.length) {
			toolLines.unshift(`<i>… ${params.tools.length - recent.length} earlier</i>`);
		}
		sections.push(toolLines.join("\n"));
	}

	if (params.tasks.length > 0) {
		const taskLines = params.tasks.slice(0, 6).map((t) => {
			const icon = t.running ? "●" : "○";
			const rawName = sanitizeInlineLabel(t.name, 30) || t.kind;
			const label = t.isSwarm && !rawName.startsWith("@") ? `@${rawName}` : rawName;
			const model = t.model && t.model !== "default" ? ` <code>${escapeHtml(sanitizeInlineLabel(t.model, 22))}</code>` : "";
			return `${icon} <b>${escapeHtml(label)}</b>${model}`;
		});
		if (params.tasks.length > 6) {
			taskLines.push(`<i>… +${params.tasks.length - 6} more</i>`);
		}
		sections.push(taskLines.join("\n"));
	}

	const combined = sections.join("\n");
	if (combined.length <= maxChars) return combined;
	return sections.slice(0, 2).join("\n").slice(0, maxChars);
}

export function renderGroupProgressLine(params: {
	toolSummary: string;
	steps: readonly StepProgressItem[];
	tasks: readonly TrackedTaskItem[];
}): string {
	const parts: string[] = [];
	if (params.toolSummary) parts.push(params.toolSummary);
	if (params.steps.length > 0) {
		const done = params.steps.filter((s) => s.status === "done").length;
		parts.push(`Steps ${done}/${params.steps.length}`);
	}
	if (params.tasks.length > 0) {
		const runningCount = params.tasks.filter((t) => t.running).length;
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
]);

export class TurnProgressTracker {
	private steps: StepProgressItem[] = [];
	private readonly tasks = new Map<string, InternalTaskEntry>();
	private readonly taskOrder: string[] = [];
	private readonly taskAlias = new Map<string, string>();
	private readonly stepToolCallIds = new Set<string>();
	private readonly toolNameByCallId = new Map<string, string>();
	private swarmTitle: string | undefined;

	constructor(private readonly getContext: () => SessionModelEffortContext = () => ({})) {}

	getSteps(): StepProgressItem[] {
		return this.steps.map((s) => ({ ...s }));
	}

	getTasks(): TrackedTaskItem[] {
		return this.taskOrder
			.map((k) => this.tasks.get(k)?.item)
			.filter((t): t is TrackedTaskItem => Boolean(t))
			.map((t) => ({ ...t }));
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
		return renderStepsMarkdown(this.steps, { maxChars, collapsible: false });
	}

	renderTasks(maxChars = 900): string {
		return renderTasksMarkdown(this.getTasks(), { maxChars, swarmTitle: this.swarmTitle });
	}

	renderFinal(maxChars = 2200): string {
		return renderTurnProgressMarkdown({
			steps: this.steps,
			tasks: this.getTasks(),
			maxChars,
			collapsibleSteps: true,
			swarmTitle: this.swarmTitle,
		});
	}

	ingestPlan(update: Extract<AcpSessionUpdate, { sessionUpdate: "plan" }>): boolean {
		const extracted = extractStepsFromContainer(update.entries);
		if (extracted.length === 0) return false;
		this.steps = extracted;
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

		const objs = collectObjects(rec);
		const inputObjs = [asRecord(tryParseJson(rec.args)), asRecord(tryParseJson(rec.rawInput))].filter(
			(x): x is Record<string, unknown> => Boolean(x),
		);
		const inputRec = inputObjs[0] ?? objs[0];
		const outputSources = [rec.rawOutput, rec.content, rec._meta];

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
			return {
				isStepTool: false,
				isSubagentOrTaskTool: true,
				suppressPreview: true,
				safePreview: action ? `manage_task (${action})` : "manage_task",
				stepsUpdated: false,
				tasksUpdated,
			};
		}

		if (normName === "invoke_subagent") {
			const convId = extractIdFromObjects(
				objs,
				outputSources,
				["conversationId", "conversation_id", "ConversationId"],
				/(?:conversationId|conversation_id)["']?\s*[:=]\s*["']?([A-Za-z0-9_-]{6,})/i,
			);
			const explicitName = readStringField(inputRec, ["Role", "role", "TypeName", "typeName", "name"]);
			const reqName =
				explicitName ||
				(update.title && !update.title.includes("{") && !/^Run invoke_subagent$/i.test(update.title)
					? update.title
					: undefined) ||
				"subagent";
			const reqModel = readStringField(inputRec, ["Model", "model"]);
			const reqEffort = readStringField(inputRec, ["Effort", "effort", "ThoughtLevel", "thoughtLevel"]);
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

		if (normName === "swarm") {
			const action = (readStringField(inputRec, ["action", "Action"]) ?? "").toLowerCase();
			if (action === "title") {
				const rawTitle = readStringField(inputRec, ["title", "Title"]);
				const cleanTitle = rawTitle ? sanitizeInlineLabel(rawTitle, 48) : undefined;
				const changed = Boolean(cleanTitle && cleanTitle !== this.swarmTitle);
				if (cleanTitle) this.swarmTitle = cleanTitle;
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
			const memberName = readStringField(inputRec, ["name", "Name"]);
			const reqModel = readStringField(inputRec, ["model", "Model"]);
			const reqEffort = readStringField(inputRec, ["effort", "Effort"]);
			const resolved = resolveRequestedModelEffort(reqModel, reqEffort, this.getContext());

			if (action === "kill" && memberName) {
				const key = this.taskAlias.get(memberName.toLowerCase()) ?? memberName;
				const entry = this.tasks.get(key);
				const changed = Boolean(entry && entry.item.running);
				if (entry) entry.item.running = false;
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

		if (normName === "run_command") {
			const rawIsDaemon = readBooleanField(inputRec, ["IsDaemon", "isDaemon", "is_daemon"]);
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
				/(?:Tool is running as a background task with task id|background\s+task\s+id)\s*[:=]\s*["']?([A-Za-z0-9_-]{3,})/i,
			);
			const rawOutText = outputSources.map(extractTextValue).join(" ");
			const hasExplicitBgText = /Tool is running as a background task with task id\s*:/i.test(
				rawOutText,
			);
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

			const explicitCmd = readStringField(inputRec, ["CommandLine", "commandLine", "command"]);
			const label = sanitizeInlineLabel(explicitCmd ?? "background_command", 36);
			const resolved = resolveSessionModelAndEffort(this.getContext());
			const finishedInline =
				!isDaemon &&
				!hasExplicitBgText &&
				/Command exited with code\s+\d+/i.test(rawOutText);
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
		const isDaemon = readBooleanField(inputRec, ["IsDaemon", "isDaemon", "is_daemon"]) === true;
		const taskId = extractIdFromObjects(
			objs,
			outputSources,
			["TaskId", "taskId", "task_id"],
			/(?:TaskId|taskId|task_id)["']?\s*[:=\s]+["']?([A-Za-z0-9_-]{3,})/i,
		);
		const cronExpr = readStringField(inputRec, ["CronExpression", "cronExpression"]);
		const durationSec = inputRec?.DurationSeconds;
		const prompt = readStringField(inputRec, ["Prompt", "prompt"]);
		const explicitSchedName = cronExpr
			? `cron (${cronExpr})`
			: typeof durationSec === "number"
				? `timer (${durationSec}s)`
				: prompt;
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
		for (const entry of this.tasks.values()) {
			if (!entry.isDaemon) {
				entry.item.running = false;
			}
		}
	}
}
