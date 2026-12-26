import { readdir, realpath, stat } from "node:fs/promises";
import { join, relative, resolve, sep } from "node:path";
import type { Bot, Context } from "grammy";
import type { Message } from "grammy/types";
import type { AcpSessionSummary } from "../acp/types";
import {
	measureSessionContextUsage,
	readSessionPrompts,
	type SessionPromptEntry,
	truncateSessionToStep,
} from "../acp/sessions";
import { formatTokenCount, fetchAgyEnvironment, fetchAgyUsage, resolveContextUsage } from "../acp/usage";
import { dispatchRichEdit, dispatchRichReply } from "../telegram/commands/rich-reply";
import { chatKey, normalizeThreadId } from "../store";
import {
	abortActiveTurn,
	cleanupTurnArtifacts,
	getActiveTurn,
} from "../telegram/utils/active-turns";
import { renderProgressBar } from "../telegram/utils/formatter/persian";
import { escapeHtml } from "../telegram/utils/formatter/sanitizer";
import { sendRichMessage } from "../telegram/utils/rich-dispatch";
import { expandHome, sendLocalFileToTelegram } from "../telegram/utils/send-file";
import { setBounded } from "../utils/bounded-cache";
import { cleanErrorMessage } from "../utils/secret-redactor";
import { BYPASS_MODE_ID } from "./permissions";
import {
	type ActiveSessionHandle,
	applyPersistedSettings,
	applyThoughtLevelWithFallback,
	type BotDeps,
	ensureChatSession,
	formatModelWithEffort,
	resumeChatSession,
	runTurn,
	startFreshChatSession,
} from "./turn";

export const BOT_MENU_COMMANDS = [
	{ command: "start", description: "Dashboard & help" },
	{ command: "usage", description: "Account quota & reset timers" },
	{ command: "new", description: "New Antigravity session" },
	{ command: "sessions", description: "Browse, search & resume sessions" },
	{ command: "model", description: "Switch model" },
	{ command: "effort", description: "Switch thinking level" },
	{ command: "mode", description: "Switch execution mode" },
	{ command: "cwd", description: "Show or change workspace directory" },
	{ command: "ls", description: "Browse workspace files" },
	{ command: "send", description: "Send a local file to Telegram" },
	{ command: "fork", description: "Fork current session" },
	{ command: "undo", description: "Undo conversation to an earlier prompt" },
	{ command: "status", description: "Session & context status" },
	{ command: "context", description: "Re-measure live context tokens from DB" },
	{ command: "compact", description: "Compact session context" },
	{ command: "env", description: "MCP servers, plugins & runtime env" },
	{ command: "commands", description: "List Antigravity slash commands & skills" },
	{ command: "steer", description: "Redirect active turn mid-flight" },
	{ command: "stop", description: "Cancel active turn" },
] as const;

export const BUILTIN_BOT_COMMANDS = new Set<string>([
	"start",
	"help",
	"usage",
	"new",
	"sessions",
	"resume",
	"fork",
	"undo",
	"model",
	"effort",
	"mode",
	"cwd",
	"cd",
	"add_dir",
	"dirs",
	"ls",
	"send",
	"status",
	"context",
	"ctx",
	"compact",
	"env",
	"commands",
	"steer",
	"s",
	"stop",
]);

interface SessionPageCacheEntry {
	readonly sessions: readonly AcpSessionSummary[];
	readonly filterQuery?: string;
	readonly epoch: number;
	readonly cachedAt: number;
}

const SESSION_PAGE_CACHE_TTL_MS = 15_000;

const SESSIONS_PER_PAGE = 6;
const COMMANDS_PER_PAGE = 14;
const UNDO_PER_PAGE = 5;
const UNDO_CACHE_TTL_MS = 60_000;
interface UndoCacheEntry {
	readonly sessionId: string;
	readonly prompts: readonly SessionPromptEntry[];
	readonly cachedAt: number;
}
const MAX_SESSION_PAGE_CACHE = 200;
const MAX_UNDO_PROMPT_CACHE = 100;
const MAX_MODEL_OPTION_CACHE = 200;
const sessionPageCache = new Map<string, SessionPageCacheEntry>();
const undoPromptCache = new Map<string, UndoCacheEntry>();
const modelOptionCache = new Map<string, readonly string[]>();
let sessionCacheEpoch = 0;

function redactProxyUrl(raw: string): string {
	try {
		const u = new URL(raw);
		if (u.username || u.password) {
			u.username = "";
			u.password = "";
			return u.toString();
		}
		return raw;
	} catch {
		return raw.replace(/\/\/[^/@\s]+@/, "//");
	}
}

function getThreadId(ctx: Context): number | undefined {
	return normalizeThreadId(ctx.message) ?? normalizeThreadId(ctx.callbackQuery?.message);
}

function getCommandArgs(ctx: Context): string {
	const raw = (ctx.message?.text ?? "").trim();
	const spaceIdx = raw.search(/\s/);
	return spaceIdx === -1 ? "" : raw.slice(spaceIdx + 1).trim();
}

async function resolveExistingDirectory(rawPath: string, baseCwd: string): Promise<string | null> {
	const trimmed = expandHome(rawPath.trim());
	if (!trimmed) return null;
	const target = resolve(baseCwd, trimmed);
	try {
		return (await stat(target)).isDirectory() ? target : null;
	} catch {
		return null;
	}
}

function sanitizeFooterText(text: string): string {
	return text.replace(/[<>]/g, "").replace(/[\r\n]+/g, " ").trim();
}

function formatDurationUptime(ms: number): string {
	if (ms <= 0) return "not running";
	const sec = Math.floor(ms / 1000);
	const h = Math.floor(sec / 3600);
	const m = Math.floor((sec % 3600) / 60);
	const s = sec % 60;
	if (h > 0) return `${h}h ${m}m`;
	if (m > 0) return `${m}m ${s}s`;
	return `${s}s`;
}

interface RichBtnSpec {
	readonly text: string;
	readonly type?: "callback_data" | "copy_text" | "url";
	readonly data?: string;
	readonly copyText?: string;
	readonly url?: string;
	readonly style?: "primary" | "success" | "danger";
}

function escapeCell(s: string): string {
	return s.replace(/\|/g, "\\|").replace(/[\r\n]+/g, " ").trim();
}

function formatIsoTimestampTag(iso?: string): string {
	if (!iso) return "-";
	const ms = Date.parse(iso);
	if (!Number.isFinite(ms)) return "-";
	const unix = Math.floor(ms / 1000);
	const fallback = iso.slice(0, 16).replace("T", " ");
	return `<tg-time unix="${unix}" format="r">${fallback}</tg-time>`;
}

function formatBytesHuman(bytes: number): string {
	if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)}M`;
	if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)}K`;
	return `${bytes}B`;
}

async function resolveAllowedDirectory(
	rawPath: string,
	cwd: string,
	allowedRoots: readonly string[],
): Promise<string | null> {
	const candidate = resolve(cwd, expandHome(rawPath.trim()) || ".");
	try {
		const realTarget = await realpath(candidate);
		if (!(await stat(realTarget)).isDirectory()) return null;
		const resolvedRoots = await Promise.all(
			allowedRoots.map((root) => realpath(root).catch(() => null)),
		);
		const inBounds = resolvedRoots.some(
			(realRoot) =>
				realRoot !== null &&
				(realTarget === realRoot || realTarget.startsWith(`${realRoot}${sep}`)),
		);
		return inBounds ? realTarget : null;
	} catch {
		return null;
	}
}

function renderButtonRows(rows: ReadonlyArray<ReadonlyArray<RichBtnSpec>>): string {
	return rows
		.filter((r) => r.length > 0)
		.map((row) => {
			const btns = row
				.map((b) => {
					const styleAttr = b.style ? ` style="${b.style}"` : "";
					if (b.type === "copy_text") {
						return `<tg-button type="copy_text"${styleAttr} text="${escapeHtml(b.copyText ?? "")}">${escapeHtml(b.text)}</tg-button>`;
					}
					if (b.type === "url") {
						return `<tg-button type="url"${styleAttr} url="${escapeHtml(b.url ?? "")}">${escapeHtml(b.text)}</tg-button>`;
					}
					return `<tg-button type="callback_data"${styleAttr} data="${escapeHtml(b.data ?? "")}">${escapeHtml(b.text)}</tg-button>`;
				})
				.join("");
			return `<tg-button-row>${btns}</tg-button-row>`;
		})
		.join("\n");
}

async function buildDashboardView(
	deps: BotDeps,
	chatId: number,
	threadId?: number,
	extraSection?: string,
	userId?: number,
) {
	const key = chatKey(chatId, threadId);
	const rec = deps.store.getOrCreateChatSession(key, deps.config.defaultCwd);
	const activeTurn = getActiveTurn(chatId, userId);
	let cache = rec.sessionId ? deps.acp.getSessionCache(rec.sessionId) : undefined;
	if (!cache && rec.sessionId && !activeTurn) {
		const handle = await ensureChatSession(deps, chatId, threadId).catch(() => null);
		if (handle) cache = deps.acp.getSessionCache(handle.sessionId);
	}

	const modelOpt = cache?.configOptions.find((o) => o.id === "model");
	const effortOpt = cache?.configOptions.find((o) => o.id === "thought_level");
	const modelLabel =
		modelOpt?.options.find((o) => o.value === modelOpt.currentValue)?.name ??
		cache?.models?.currentModelId ??
		rec.modelId ??
		"default";
	const effortLabel =
		effortOpt?.options.find((o) => o.value === effortOpt.currentValue)?.name ??
		rec.thoughtLevel ??
		"default";
	const modeLabel = cache?.modes?.currentModeId ?? rec.modeId ?? "default";

	let liveUsage = cache?.usage;
	let measuredFromDb = false;
	let compactedPending = false;
	if (!liveUsage && rec.sessionId) {
		const measured = measureSessionContextUsage(rec.sessionId);
		if (measured) {
			if (measured.compactedAfterLastGen) {
				compactedPending = true;
			} else {
				liveUsage = { used: measured.used, size: measured.size };
				deps.acp.setCachedUsage(rec.sessionId, liveUsage);
				measuredFromDb = true;
			}
		}
	}
	const ctxUsage = liveUsage ? resolveContextUsage(liveUsage) : undefined;
	const bar = ctxUsage
		? renderProgressBar(ctxUsage.limit > 0 ? Math.min(1, ctxUsage.used / ctxUsage.limit) : 0, 10)
		: "";
	const contextCell = ctxUsage
		? `\`${bar}\` ${ctxUsage.ratioText} (${ctxUsage.pctText})${measuredFromDb ? " · DB" : ""}`
		: compactedPending
			? "_compacted (next call measures exact)_"
			: rec.sessionId
				? "_no token telemetry yet_"
				: "_0/512k (new session)_";

	const sidShort = rec.sessionId ? `\`${rec.sessionId.slice(0, 8)}\`` : "_auto on prompt_";
	const title = cache?.title ?? rec.title;
	const tier = cache?.tierName ? ` · ${cache.tierName}` : "";

	const turnRow: Array<[string, string]> = activeTurn
		? [
				[
					"Turn",
					`● Running since <tg-time unix="${Math.floor(activeTurn.startedAt / 1000)}" format="r">${formatDurationUptime(Date.now() - activeTurn.startedAt)}</tg-time>${activeTurn.statusNote ? ` — ${escapeCell(activeTurn.statusNote)}` : ""}`,
				],
			]
		: [];

	const tableRows: Array<[string, string]> = [
		...turnRow,
		["Session", title ? `${sidShort} — ${escapeCell(title)}` : sidShort],
		["Workspace", `\`${escapeCell(rec.cwd)}\``],
		...(rec.additionalDirs.length > 0
			? [["Extra dirs", rec.additionalDirs.map((d) => `\`${escapeCell(d)}\``).join(", ")] as [string, string]]
			: []),
		["Model", `\`${escapeCell(modelLabel)}\``],
		["Effort", `\`${escapeCell(effortLabel)}\``],
		["Mode", `\`${escapeCell(modeLabel)}\``],
		["Context", contextCell],
		[
			"ACP",
			deps.acp.pid ? `PID \`${deps.acp.pid}\` (${formatDurationUptime(deps.acp.uptimeMs)})` : "standby",
		],
	];

	const table = [
		"| Field | Value |",
		"|:------|:------|",
		...tableRows.map(([k, v]) => `| **${k}** | ${v} |`),
	].join("\n");

	const buttons: RichBtnSpec[][] = [
		...(activeTurn
			? [[{ text: "Stop Active Turn", data: "turn:stop", style: "danger" as const }]]
			: []),
		[
			{ text: "Model", data: "menu:model", style: "primary" },
			{ text: "Effort", data: "menu:effort" },
			{ text: "Mode", data: "menu:mode" },
		],
		[
			{ text: "Usage", data: "menu:usage" },
			{ text: "Context", data: "menu:context" },
			{ text: "Compact", data: "menu:compact" },
			{ text: "Sessions", data: "menu:sessions" },
			{ text: "New Session", data: "sess:new", style: "success" },
		],
		[
			{ text: "Env", data: "menu:env" },
			{ text: "Commands", data: "menu:commands" },
			{ text: "Refresh", data: "menu:status" },
		],
		...(rec.sessionId
			? [
					[
						{
							text: "Copy CLI Resume",
							type: "copy_text" as const,
							copyText: `agy -r ${rec.sessionId}`,
						},
						{ text: "Fork Session", data: "sess:fork" },
					],
				]
			: []),
	];

	const footerText = rec.sessionId
		? `Antigravity ACP · CLI resume ==agy -r ${sanitizeFooterText(rec.sessionId.slice(0, 8))}==`
		: "Antigravity ACP · ==CLI-shared sessions==";

	const md = [
		`## Antigravity ACP${tier}`,
		"",
		table,
		...(extraSection ? ["", extraSection] : []),
		"",
		`<footer>${footerText}</footer>`,
		"",
		renderButtonRows(buttons),
	].join("\n");
	return { md };
}

const DEFAULT_EFFORT_OPTIONS = [
	{ value: "low", name: "Low" },
	{ value: "medium", name: "Medium" },
	{ value: "high", name: "High" },
	{ value: "xhigh", name: "Extra" },
] as const;

function getModelOptions(
	cache: ReturnType<BotDeps["acp"]["getSessionCache"]>,
): Array<{ value: string; label: string }> {
	const modelOpt = cache?.configOptions.find((o) => o.id === "model");
	return (
		modelOpt?.options.map((o) => ({ value: o.value, label: o.name })) ??
		cache?.models?.availableModels.map((m) => ({ value: m.modelId, label: m.name })) ??
		[]
	);
}

function getEffortOptions(
	cache: ReturnType<BotDeps["acp"]["getSessionCache"]>,
): Array<{ value: string; name: string }> {
	const effortOpt = cache?.configOptions.find((o) => o.id === "thought_level");
	if (effortOpt) return effortOpt.options;
	if (cache?.configOptions && cache.configOptions.length > 0) return [];
	return [...DEFAULT_EFFORT_OPTIONS];
}

function resolveCurrentModelInfo(
	cache: ReturnType<BotDeps["acp"]["getSessionCache"]>,
	fallbackModelId?: string | null,
): { value: string; label: string } {
	const modelOpt = cache?.configOptions.find((o) => o.id === "model");
	const value = modelOpt?.currentValue ?? cache?.models?.currentModelId ?? fallbackModelId ?? "";
	const options = getModelOptions(cache);
	const label = options.find((o) => o.value === value)?.label ?? (value || "unknown");
	return { value, label };
}

function formatEffortDisplayName(raw: string): string {
	const trimmed = raw.trim();
	const lower = trimmed.toLowerCase();
	if (lower === "xhigh") return "XHigh";
	if (lower === "low") return "Low";
	if (lower === "medium") return "Medium";
	if (lower === "high") return "High";
	if (lower === "none") return "None";
	if (lower === "off") return "Off";
	if (lower === "extra") return "Extra";
	return trimmed;
}

function modelCallbackData(value: string, idx: number): string {
	const directData = `model:set:${value}`;
	return Buffer.byteLength(directData, "utf8") <= 64 ? directData : `model:seti:${idx}`;
}

async function applyModelSelection(
	deps: BotDeps,
	key: string,
	session: ActiveSessionHandle,
	modelVal: string,
): Promise<{ requestedEffort: string | null; appliedEffort: string | null }> {
	const beforeCache = deps.acp.getSessionCache(session.sessionId);
	const hasModelConfig = beforeCache?.configOptions.some((o) => o.id === "model");
	const currentEffort =
		beforeCache?.configOptions.find((o) => o.id === "thought_level")?.currentValue ?? null;
	if (hasModelConfig) {
		await deps.acp.setConfigOption(session.sessionId, "model", modelVal);
	} else {
		await deps.acp.setModel(session.sessionId, modelVal);
	}
	deps.store.updateSettings(key, deps.config.defaultCwd, { modelId: modelVal });
	const savedEffort = deps.store.getChatSession(key)?.thoughtLevel ?? currentEffort;
	const appliedEffort = savedEffort
		? await applyThoughtLevelWithFallback(deps.acp, session.sessionId, savedEffort)
		: null;
	return { requestedEffort: savedEffort, appliedEffort };
}

async function buildModelView(
	deps: BotDeps,
	chatId: number,
	threadId?: number,
	existingSession?: ActiveSessionHandle,
) {
	const key = chatKey(chatId, threadId);
	const session = existingSession ?? (await ensureChatSession(deps, chatId, threadId));
	const cache = deps.acp.getSessionCache(session.sessionId);
	const options = getModelOptions(cache);
	const { value: current, label: modelLabel } = resolveCurrentModelInfo(
		cache,
		session.record.modelId,
	);

	setBounded(
		modelOptionCache,
		key,
		options.map((o) => o.value),
		MAX_MODEL_OPTION_CACHE,
	);

	const effortOpt = cache?.configOptions.find((o) => o.id === "thought_level");
	const effortOptions = getEffortOptions(cache);
	const currentEffort = effortOpt?.currentValue ?? session.record.thoughtLevel ?? "high";

	const rows: RichBtnSpec[][] = [];
	for (let i = 0; i < options.length; i += 2) {
		const pair = options.slice(i, i + 2);
		rows.push(
			pair.map((item, j) => {
				const idx = i + j;
				const active = item.value === current;
				return {
					text: active ? `✓ ${item.label}` : item.label,
					data: modelCallbackData(item.value, idx),
					...(active ? { style: "primary" as const } : {}),
				};
			}),
		);
	}
	if (effortOptions.length > 0) {
		rows.push(
			effortOptions.map((opt) => {
				const active = opt.value === currentEffort;
				return {
					text: active ? `✓ ${opt.name}` : opt.name,
					data: `model:effort:${opt.value}`,
					...(active ? { style: "success" as const } : {}),
				};
			}),
		);
	}
	rows.push([{ text: "← Back", data: "menu:status" }]);

	const effortLabel =
		effortOptions.find((o) => o.value === currentEffort)?.name ?? (currentEffort || "default");

	const md = [
		"### Model & Thinking Effort",
		"",
		"| Setting | Active |",
		"|:--------|:-------|",
		`| **Model** | \`${escapeCell(modelLabel)}\` |`,
		`| **Effort** | \`${escapeCell(effortLabel)}\` |`,
		"",
		"<footer>Changes apply immediately · ==persisted per chat==</footer>",
		"",
		renderButtonRows(rows),
	].join("\n");
	return { md };
}

async function buildModelQueryView(
	deps: BotDeps,
	chatId: number,
	query: string,
	threadId?: number,
) {
	const key = chatKey(chatId, threadId);
	const session = await ensureChatSession(deps, chatId, threadId);
	const cache = deps.acp.getSessionCache(session.sessionId);
	const options = getModelOptions(cache);
	setBounded(
		modelOptionCache,
		key,
		options.map((o) => o.value),
		MAX_MODEL_OPTION_CACHE,
	);

	const q = query.trim().toLowerCase();
	const exact = options.filter((o) => o.value.toLowerCase() === q || o.label.toLowerCase() === q);
	const tokens = q.split(/\s+/).filter(Boolean);
	const matches =
		exact.length === 1
			? exact
			: options.filter((o) => {
					const labelLow = o.label.toLowerCase();
					const valLow = o.value.toLowerCase();
					return tokens.every((t) => labelLow.includes(t) || valLow.includes(t));
				});

	if (matches.length === 0) {
		const md = [
			"### ✗ Model Not Found",
			"",
			`<aside>⚠\uFE0E No model matched \`${escapeCell(query)}\`.<cite>${options.length} available</cite></aside>`,
			"",
			"<footer>Use ==/model== to browse all available models</footer>",
			"",
			renderButtonRows([
				[
					{ text: "Browse Models", data: "menu:model", style: "primary" },
					{ text: "← Back", data: "menu:status" },
				],
			]),
		].join("\n");
		return { md };
	}

	const { value: current } = resolveCurrentModelInfo(cache, session.record.modelId);
	if (matches.length > 1) {
		const rows: RichBtnSpec[][] = [];
		for (let i = 0; i < matches.length; i += 2) {
			rows.push(
				matches.slice(i, i + 2).map((item) => {
					const idx = options.findIndex((o) => o.value === item.value);
					const active = item.value === current;
					return {
						text: active ? `✓ ${item.label}` : item.label,
						data: modelCallbackData(item.value, idx),
						...(active ? { style: "primary" as const } : {}),
					};
				}),
			);
		}
		rows.push([
			{ text: "All Models", data: "menu:model" },
			{ text: "← Back", data: "menu:status" },
		]);
		const md = [
			"### Multiple Models Matched",
			"",
			`<aside>Found **${matches.length}** models matching \`${escapeCell(query)}\`.<cite>Pick one below</cite></aside>`,
			"",
			"| Model | ID |",
			"|:------|:---|",
			...matches.map(
				(m) =>
					`| ${m.value === current ? `✓ **${escapeCell(m.label)}**` : escapeCell(m.label)} | \`${escapeCell(m.value)}\` |`,
			),
			"",
			"<footer>Tap a model to switch · ==current effort preserved==</footer>",
			"",
			renderButtonRows(rows),
		].join("\n");
		return { md };
	}

	const match = matches[0]!;
	const { requestedEffort, appliedEffort } = await applyModelSelection(deps, key, session, match.value);
	const updatedCache = deps.acp.getSessionCache(session.sessionId);
	const effortOptions = getEffortOptions(updatedCache);
	const activeEffortVal =
		updatedCache?.configOptions.find((o) => o.id === "thought_level")?.currentValue ??
		appliedEffort ??
		requestedEffort ??
		"";
	const activeEffortLabel =
		effortOptions.find((o) => o.value === activeEffortVal)?.name ??
		(activeEffortVal ? formatEffortDisplayName(activeEffortVal) : "default");
	const modelWithEffort =
		formatModelWithEffort(updatedCache, match.value) ?? `${match.label} ${activeEffortLabel}`;
	const fallbackNote =
		requestedEffort && appliedEffort && requestedEffort !== appliedEffort
			? ` · requested ${sanitizeFooterText(formatEffortDisplayName(requestedEffort))} unavailable, applied ${sanitizeFooterText(activeEffortLabel)}`
			: "";

	const rows: RichBtnSpec[][] = [];
	if (effortOptions.length > 0) {
		rows.push(
			effortOptions.map((opt) => {
				const active = opt.value === activeEffortVal;
				return {
					text: active ? `✓ ${opt.name}` : opt.name,
					data: `effort:set:${opt.value}`,
					...(active ? { style: "primary" as const } : {}),
				};
			}),
		);
	}
	rows.push([
		{ text: "All Models", data: "menu:model" },
		{ text: "← Back", data: "menu:status" },
	]);

	const md = [
		"### ✓ Model Switched",
		"",
		`<aside>**${escapeCell(modelWithEffort)}**<cite>${escapeCell(match.label)} — ${escapeCell(activeEffortLabel)}</cite></aside>`,
		"",
		"| Setting | Active |",
		"|:--------|:-------|",
		`| **Model** | **${escapeCell(match.label)}** (\`${escapeCell(match.value)}\`) |`,
		`| **Effort** | **${escapeCell(activeEffortLabel)}**${activeEffortVal ? ` (\`${escapeCell(activeEffortVal)}\`)` : ""} |`,
		"",
		`<footer>Persisted per chat${fallbackNote} · ==applies immediately==</footer>`,
		"",
		renderButtonRows(rows),
	].join("\n");
	return { md };
}

async function buildEffortView(
	deps: BotDeps,
	chatId: number,
	threadId?: number,
	existingSession?: ActiveSessionHandle,
) {
	const session = existingSession ?? (await ensureChatSession(deps, chatId, threadId));
	const cache = deps.acp.getSessionCache(session.sessionId);
	const effortOpt = cache?.configOptions.find((o) => o.id === "thought_level");
	const options = getEffortOptions(cache);
	const { label: modelLabel } = resolveCurrentModelInfo(cache, session.record.modelId);
	const current = effortOpt?.currentValue ?? session.record.thoughtLevel ?? "high";
	const currentLabel = options.find((o) => o.value === current)?.name ?? formatEffortDisplayName(current);
	const row: RichBtnSpec[] = options.map((opt) => ({
		text: opt.value === current ? `✓ ${opt.name}` : opt.name,
		data: `effort:set:${opt.value}`,
		...(opt.value === current ? { style: "primary" as const } : {}),
	}));
	const md = [
		"### Thinking Effort",
		"",
		"| Setting | Active |",
		"|:--------|:-------|",
		`| **Model** | \`${escapeCell(modelLabel)}\` |`,
		`| **Effort** | **${escapeCell(currentLabel)}** (\`${escapeCell(current)}\`) |`,
		"",
		"<footer>Higher effort deepens reasoning · ==persisted per chat==</footer>",
		"",
		renderButtonRows([
			...(row.length > 0 ? [row] : []),
			[
				{ text: "Model", data: "menu:model" },
				{ text: "← Back", data: "menu:status" },
			],
		]),
	].join("\n");
	return { md };
}

async function buildEffortSetView(
	deps: BotDeps,
	chatId: number,
	requestedRaw: string,
	threadId?: number,
) {
	const key = chatKey(chatId, threadId);
	const session = await ensureChatSession(deps, chatId, threadId);
	const cache = deps.acp.getSessionCache(session.sessionId);
	const effortOpt = cache?.configOptions.find((o) => o.id === "thought_level");
	const options = getEffortOptions(cache);
	const { label: modelLabel } = resolveCurrentModelInfo(cache, session.record.modelId);
	const current = effortOpt?.currentValue ?? session.record.thoughtLevel ?? "high";
	const currentLabel = options.find((o) => o.value === current)?.name ?? formatEffortDisplayName(current);
	const requestedLabel = formatEffortDisplayName(requestedRaw);

	if (options.length === 0) {
		const md = [
			"### ✗ Effort Not Configurable",
			"",
			`<aside>⚠\uFE0E **${escapeCell(modelLabel)}** does not expose selectable thinking efforts.</aside>`,
			"",
			renderButtonRows([
				[
					{ text: "Switch Model", data: "menu:model", style: "primary" },
					{ text: "← Back", data: "menu:status" },
				],
			]),
		].join("\n");
		return { md };
	}

	const q = requestedRaw.trim().toLowerCase();
	const matched = options.find((o) => o.value.toLowerCase() === q || o.name.toLowerCase() === q);
	if (!matched) {
		const row: RichBtnSpec[] = options.map((opt) => ({
			text: opt.value === current ? `✓ ${opt.name}` : opt.name,
			data: `effort:set:${opt.value}`,
			...(opt.value === current ? { style: "primary" as const } : {}),
		}));
		const md = [
			"### ✗ Effort Not Available",
			"",
			`<aside>⚠\uFE0E **${escapeCell(modelLabel)}** does not have the **${escapeCell(requestedLabel)}** effort.<cite>Choose an available effort below</cite></aside>`,
			"",
			"| Setting | Value |",
			"|:--------|:------|",
			`| **Model** | \`${escapeCell(modelLabel)}\` |`,
			`| **Current Effort** | **${escapeCell(currentLabel)}** (\`${escapeCell(current)}\`) |`,
			`| **Available** | ${options.map((o) => `\`${escapeCell(o.name)}\``).join(" · ")} |`,
			"",
			"<footer>Tap an available effort for this model</footer>",
			"",
			renderButtonRows([
				row,
				[
					{ text: "Switch Model", data: "menu:model" },
					{ text: "← Back", data: "menu:status" },
				],
			]),
		].join("\n");
		return { md };
	}

	await deps.acp.setConfigOption(session.sessionId, "thought_level", matched.value);
	deps.store.updateSettings(key, deps.config.defaultCwd, { thoughtLevel: matched.value });
	const updatedCache = deps.acp.getSessionCache(session.sessionId);
	const activeLabel =
		updatedCache?.configOptions
			.find((o) => o.id === "thought_level")
			?.options.find((o) => o.value === matched.value)?.name ?? matched.name;
	const row: RichBtnSpec[] = options.map((opt) => ({
		text: opt.value === matched.value ? `✓ ${opt.name}` : opt.name,
		data: `effort:set:${opt.value}`,
		...(opt.value === matched.value ? { style: "primary" as const } : {}),
	}));
	const md = [
		"### ✓ Thinking Effort Updated",
		"",
		`<aside>**${escapeCell(modelLabel)} — ${escapeCell(activeLabel)}**<cite>Applied & persisted</cite></aside>`,
		"",
		"| Setting | Active |",
		"|:--------|:-------|",
		`| **Model** | \`${escapeCell(modelLabel)}\` |`,
		`| **Effort** | **${escapeCell(activeLabel)}** (\`${escapeCell(matched.value)}\`) |`,
		"",
		"<footer>Higher effort deepens reasoning · ==persisted per chat==</footer>",
		"",
		renderButtonRows([
			row,
			[
				{ text: "Model", data: "menu:model" },
				{ text: "← Back", data: "menu:status" },
			],
		]),
	].join("\n");
	return { md };
}

async function buildModeView(
	deps: BotDeps,
	chatId: number,
	threadId?: number,
	existingSession?: ActiveSessionHandle,
) {
	const session = existingSession ?? (await ensureChatSession(deps, chatId, threadId));
	const cache = deps.acp.getSessionCache(session.sessionId);
	const baseModes = cache?.modes?.availableModes ?? [
		{ id: "default", name: "Default", description: "Ask before edits and commands." },
		{ id: "accept-edits", name: "Accept edits", description: "Auto-approve workspace edits." },
		{ id: "auto", name: "Auto", description: "Auto-approve edits and safe commands." },
		{ id: "plan", name: "Plan", description: "Plan before executing." },
	];
	const modes = baseModes.some((m) => m.id === BYPASS_MODE_ID)
		? baseModes
		: [
				...baseModes,
				{
					id: BYPASS_MODE_ID,
					name: "Bypass (No Ask)",
					description: "Auto-approve every permission request without asking.",
				},
			];
	const current =
		session.record.modeId === BYPASS_MODE_ID
			? BYPASS_MODE_ID
			: (cache?.modes?.currentModeId ?? session.record.modeId ?? "default");
	const rows: RichBtnSpec[][] = [];
	for (let i = 0; i < modes.length; i += 2) {
		rows.push(
			modes.slice(i, i + 2).map((m) => ({
				text: m.id === current ? `✓ ${m.name}` : m.name,
				data: `mode:set:${m.id}`,
				...(m.id === current ? { style: "primary" as const } : {}),
			})),
		);
	}
	rows.push([{ text: "← Back", data: "menu:status" }]);

	const table = [
		"| Mode | Behavior |",
		"|:-----|:---------|",
		...modes.map((m) => `| **${escapeCell(m.name)}** (\`${m.id}\`) | ${escapeCell(m.description ?? "")} |`),
	].join("\n");
	const md = [
		"### Agent Execution Mode",
		"",
		`**Active:** \`${escapeCell(current)}\``,
		"",
		table,
		"",
		"<footer>Controls workspace edit and command approvals</footer>",
		"",
		renderButtonRows(rows),
	].join("\n");
	return { md };
}

async function buildUsageView(deps: BotDeps, forceRefresh = false) {
	const data = await fetchAgyUsage({
		agyBin: deps.config.agyBin,
		proxyUrl: deps.config.acpProxyUrl,
		forceRefresh,
	});

	const rows: string[] = [];
	const detailNotes: string[] = [];
	let lowestPct = 100;
	for (const group of data.groups) {
		if (group.description) {
			detailNotes.push(`- **${escapeCell(group.name)}**: ${group.description}`);
		}
		group.buckets.forEach((b, idx) => {
			const pct = Math.max(0, Math.min(100, Math.round(b.remaining_fraction * 100)));
			if (pct < lowestPct) lowestPct = pct;
			const bar = renderProgressBar(b.remaining_fraction, 8);
			const pctBadge = pct <= 0 ? "==0%==" : pct < 20 ? `**${pct}%** ⚠\uFE0E` : `**${pct}%**`;
			const poolCell = idx === 0 ? `**${escapeCell(group.name)}**` : "↳";
			const winCell =
				b.window === "5h" ? "5h" : b.window === "weekly" ? "Weekly" : escapeCell(b.window || b.name);
			const resetCell = formatIsoTimestampTag(b.reset_time);
			rows.push(`| ${poolCell} | ${winCell} | \`${bar}\` ${pctBadge} | ${resetCell} |`);
			if (b.description) {
				detailNotes.push(`  - *${escapeCell(b.name)}*: ${b.description}`);
			}
		});
	}

	const table =
		rows.length > 0
			? ["| Pool | Window | Remaining | Reset |", "|:-----|:------:|:----------|:------|", ...rows].join("\n")
			: "_No quota buckets returned._";

	const warningAside =
		rows.length > 0 && lowestPct <= 0
			? "<aside>⚠\uFE0E One or more quota pools are exhausted — switch model or wait for the reset window.</aside>"
			: rows.length > 0 && lowestPct < 20
				? "<aside>⚠\uFE0E Low remaining quota on at least one pool.</aside>"
				: "";

	const detailsBlock =
		detailNotes.length > 0
			? [
					"<details><summary>Models per pool & quota notes</summary>",
					"",
					...(data.description ? [data.description, ""] : []),
					...detailNotes,
					"",
					"</details>",
				].join("\n")
			: "";

	const buttons = renderButtonRows([
		[
			{ text: "Refresh", data: "menu:usage", style: "primary" },
			{ text: "Model", data: "menu:model" },
			{ text: "Env", data: "menu:env" },
			{ text: "← Back", data: "menu:status" },
		],
	]);

	const md = [
		"## Quota & Usage Limits",
		...(warningAside ? ["", warningAside] : []),
		"",
		table,
		...(detailsBlock ? ["", detailsBlock] : []),
		"",
		"<footer>Google Antigravity Quota · ==5-hour== and ==weekly== pools</footer>",
		"",
		buttons,
	].join("\n");
	return { md };
}

async function buildEnvView(deps: BotDeps, chatId: number, threadId?: number, forceRefresh = false) {
	const key = chatKey(chatId, threadId);
	const rec = deps.store.getOrCreateChatSession(key, deps.config.defaultCwd);
	const cache = rec.sessionId ? deps.acp.getSessionCache(rec.sessionId) : undefined;
	const envInfo = await fetchAgyEnvironment({
		agyBin: deps.config.agyBin,
		proxyUrl: deps.config.acpProxyUrl,
		forceRefresh,
	});

	const runtimeRows = [
		["Tier", cache?.tierName ? `**${escapeCell(cache.tierName)}**` : "_connect session to load_"],
		["Agent", deps.acp.agentInfo ? `\`${escapeCell(deps.acp.agentInfo.name)}\` ${deps.acp.agentInfo.version ?? ""}`.trim() : "_standby_"],
		["ACP", deps.acp.pid ? `PID \`${deps.acp.pid}\` (${formatDurationUptime(deps.acp.uptimeMs)})` : "standby"],
		["Workspace", `\`${escapeCell(rec.cwd)}\``],
		["Permissions", deps.config.acpSkipPermissions ? "skip-permissions" : "interactive"],
		["Sandbox", deps.config.acpSandbox ? "✓ enabled" : "✗ disabled"],
		["Proxy", deps.config.acpProxyUrl ? `\`${escapeCell(redactProxyUrl(deps.config.acpProxyUrl))}\`` : "direct"],
	];
	const runtimeTable = [
		"| Setting | Value |",
		"|:--------|:------|",
		...runtimeRows.map(([k, v]) => `| **${k}** | ${v} |`),
	].join("\n");

	const mcpRows = [
		`| **telegram** *(built-in)* | \`http\` | ✓ active (127.0.0.1:${deps.mcpBridge.port}) |`,
		...envInfo.mcpServers.map(
			(m) => `| \`${escapeCell(m.name)}\` | \`${escapeCell(m.type)}\` | ${m.status === "enabled" ? "✓ enabled" : "✗ disabled"} |`,
		),
	];
	const mcpTable = [
		"| Server | Type | Status |",
		"|:-------|:-----|:-------|",
		...mcpRows,
	].join("\n");

	const pluginSection =
		envInfo.plugins.length > 0
			? [
					`<details><summary>Installed Plugins (${envInfo.plugins.length})</summary>`,
					"",
					"| Plugin | Status | Skills |",
					"|:-------|:-------|:-------|",
					...envInfo.plugins.map((p) => {
						const skills = (p.skills ?? []).join(", ") || "-";
						return `| **${escapeCell(p.name)}**${p.version ? ` \`${p.version}\`` : ""} | ${p.enabled ? "✓ enabled" : "✗ disabled"} | ${escapeCell(skills)} |`;
					}),
					"",
					"</details>",
				].join("\n")
			: "_No plugins installed._";

	const buttons = renderButtonRows([
		[
			{ text: "Refresh", data: "menu:env", style: "primary" },
			{ text: "Commands", data: "menu:commands" },
			{ text: "Usage", data: "menu:usage" },
			{ text: "← Back", data: "menu:status" },
		],
	]);

	const md = [
		"## Antigravity Environment",
		"",
		runtimeTable,
		"",
		"### MCP Servers",
		mcpTable,
		"",
		pluginSection,
		"",
		`<footer>Runtime environment · ==${envInfo.mcpServers.length + 1} MCP servers== · ${envInfo.plugins.length} plugins</footer>`,
		"",
		buttons,
	].join("\n");
	return { md };
}

async function buildCommandsView(deps: BotDeps, chatId: number, threadId: number | undefined, page: number) {
	const session = await ensureChatSession(deps, chatId, threadId);
	const cache = deps.acp.getSessionCache(session.sessionId);
	const cmds = cache?.availableCommands ?? [];
	if (cmds.length === 0) {
		return {
			md: [
				"### Antigravity Commands & Skills",
				"",
				"<aside>ℹ\uFE0E No Antigravity slash commands advertised yet.</aside>",
				"",
				renderButtonRows([[{ text: "← Back", data: "menu:status" }]]),
			].join("\n"),
		};
	}
	const totalPages = Math.max(1, Math.ceil(cmds.length / COMMANDS_PER_PAGE));
	const safePage = Math.max(0, Math.min(page, totalPages - 1));
	const slice = cmds.slice(safePage * COMMANDS_PER_PAGE, (safePage + 1) * COMMANDS_PER_PAGE);

	const rows = slice.map((c) => {
		const desc = escapeCell(c.description || "-").slice(0, 96);
		return `| \`/${escapeCell(c.name)}\` | ${desc} |`;
	});
	const navRow: RichBtnSpec[] = [];
	if (safePage > 0) navRow.push({ text: "‹ Prev", data: `cmds:page:${safePage - 1}` });
	navRow.push({ text: "← Back", data: "menu:status" });
	if (safePage < totalPages - 1) navRow.push({ text: "Next ›", data: `cmds:page:${safePage + 1}` });

	const md = [
		`### Antigravity Commands & Skills (${safePage + 1}/${totalPages} · ${cmds.length} total)`,
		"",
		"| Command | Description |",
		"|:--------|:------------|",
		...rows,
		"",
		"<footer>Send any ==/command== directly in chat to run in Antigravity</footer>",
		"",
		renderButtonRows([navRow]),
	].join("\n");
	return { md };
}

function clipInlineText(text: string, maxLen: number): string {
	const clean = text.replace(/\s+/g, " ").trim();
	if (clean.length <= maxLen) return clean;
	return `${clean.slice(0, Math.max(1, maxLen - 1)).trimEnd()}…`;
}

async function getUndoPrompts(
	deps: BotDeps,
	key: string,
	sessionId: string,
	reuseCache: boolean,
): Promise<readonly SessionPromptEntry[]> {
	const existing = undoPromptCache.get(key);
	if (
		reuseCache &&
		existing &&
		existing.sessionId === sessionId &&
		Date.now() - existing.cachedAt < UNDO_CACHE_TTL_MS
	) {
		return existing.prompts;
	}
	const prompts = readSessionPrompts(sessionId);
	setBounded(
		undoPromptCache,
		key,
		{ sessionId, prompts, cachedAt: Date.now() },
		MAX_UNDO_PROMPT_CACHE,
	);
	return prompts;
}

async function buildUndoView(
	deps: BotDeps,
	chatId: number,
	threadId: number | undefined,
	page: number,
	reuseCache = false,
): Promise<{ md: string }> {
	const key = chatKey(chatId, threadId);
	const session = await ensureChatSession(deps, chatId, threadId);
	const prompts = await getUndoPrompts(deps, key, session.sessionId, reuseCache);

	if (prompts.length === 0) {
		const md = [
			"### ↩ Undo History",
			"",
			"<aside>ℹ︎ No user prompts found in this session transcript yet.<cite>acpbot</cite></aside>",
			"",
			"<footer>Send a prompt first, or check ==/sessions==</footer>",
			"",
			renderButtonRows([[{ text: "← Back", data: "menu:status" }]]),
		].join("\n");
		return { md };
	}

	const totalPages = Math.max(1, Math.ceil(prompts.length / UNDO_PER_PAGE));
	const safePage = Math.max(0, Math.min(page, totalPages - 1));
	const start = safePage * UNDO_PER_PAGE;
	const slice = prompts.slice(start, start + UNDO_PER_PAGE);

	const tableRows = slice.map((p, idx) => {
		const num = start + idx + 1;
		const badge = num === 1 ? `==● ${num}==` : `**${num}**`;
		const snippet = escapeCell(clipInlineText(p.text, 44));
		const when = formatIsoTimestampTag(p.createdAt);
		return `| ${badge} | ${snippet} | ${when} |`;
	});

	// One button per row stacked vertically, each with a short prompt preview
	const btnRows: RichBtnSpec[][] = slice.map((p, idx) => {
		const globalIdx = start + idx;
		const num = globalIdx + 1;
		const label = `${num === 1 ? "●" : "↩"} ${num}. ${clipInlineText(p.text, 28)}`;
		return [
			{
				text: label,
				data: `undo:pick:${globalIdx}`,
				...(num === 1 ? { style: "primary" as const } : {}),
			},
		];
	});

	if (totalPages > 1) {
		const nav: RichBtnSpec[] = [];
		if (safePage > 0) {
			nav.push({ text: "← Prev", data: `undo:page:${safePage - 1}` });
		}
		nav.push({ text: `${safePage + 1}/${totalPages}`, data: "undo:noop" });
		if (safePage < totalPages - 1) {
			nav.push({ text: "Next →", data: `undo:page:${safePage + 1}` });
		}
		btnRows.push(nav);
	}
	btnRows.push([
		{ text: "↻ Refresh", data: `undo:refresh:${safePage}`, style: "success" },
		{ text: "← Back", data: "menu:status" },
	]);

	const md = [
		"## ↩ Undo Conversation",
		"",
		`<aside>◈ Pick a prompt to roll back to · **${prompts.length}** prompts total · showing **${start + 1}–${start + slice.length}**<cite>${escapeCell(session.sessionId.slice(0, 8))}</cite></aside>`,
		"",
		"| # | Prompt | When |",
		"|--:|:-------|:-----|",
		...tableRows,
		"",
		`<footer>Page ${safePage + 1} of ${totalPages} · newest first · ==1 tap to preview before undoing==</footer>`,
		"",
		renderButtonRows(btnRows),
	].join("\n");
	return { md };
}

function buildUndoConfirmView(
	prompts: readonly SessionPromptEntry[],
	globalIdx: number,
): { md: string } {
	const entry = prompts[globalIdx];
	if (!entry) {
		return {
			md: [
				"### ⚠︎ Prompt Expired",
				"",
				"<aside>Refresh `/undo` to reload the prompt list.</aside>",
				"",
				renderButtonRows([[{ text: "↻ Refresh", data: "undo:refresh:0", style: "primary" }]]),
			].join("\n"),
		};
	}
	const page = Math.floor(globalIdx / UNDO_PER_PAGE);
	const rollbackCount = globalIdx + 1;
	const keptCount = Math.max(0, prompts.length - rollbackCount);
	const preview = escapeCell(clipInlineText(entry.text, 280));
	const copyVal = entry.text.length <= 250 ? entry.text : entry.text.slice(0, 250);
	const when = formatIsoTimestampTag(entry.createdAt);

	const md = [
		"### ↩ Confirm Undo",
		"",
		`<aside>⚠︎ Wipes **#${rollbackCount}** and everything after it (**${rollbackCount}** prompt${rollbackCount === 1 ? "" : "s"} removed · **${keptCount}** earlier kept).<cite>${when}</cite></aside>`,
		"",
		`> ${preview}`,
		"",
		"<footer>Rewinds the conversation in place · copy button included for ==instant edit & resend==</footer>",
		"",
		renderButtonRows([
			[{ text: `↩ Undo from #${rollbackCount}`, data: `undo:confirm:${globalIdx}`, style: "danger" }],
			[
				{ text: "⌘ Copy Prompt", type: "copy_text", copyText: copyVal, style: "success" },
				{ text: "← Cancel", data: `undo:page:${page}` },
			],
		]),
	].join("\n");
	return { md };
}

async function buildSessionsView(
	deps: BotDeps,
	chatId: number,
	threadId: number | undefined,
	page: number,
	filterQuery?: string,
	reuseCache = false,
) {
	const key = chatKey(chatId, threadId);
	const existing = sessionPageCache.get(key);
	const needle = filterQuery?.trim().toLowerCase() ?? "";
	const canReuse =
		reuseCache &&
		existing !== undefined &&
		(existing.filterQuery?.trim().toLowerCase() ?? "") === needle &&
		Date.now() - existing.cachedAt < SESSION_PAGE_CACHE_TTL_MS;

	let sessions: readonly AcpSessionSummary[];
	let epoch: number;
	if (canReuse) {
		sessions = existing.sessions;
		epoch = existing.epoch;
	} else {
		const allSessions = await deps.acp.listSessions();
		sessions = needle
			? allSessions.filter(
					(s) =>
						s.sessionId.toLowerCase().includes(needle) ||
						(s.title ?? "").toLowerCase().includes(needle) ||
						s.cwd.toLowerCase().includes(needle),
				)
			: allSessions;
		epoch = ++sessionCacheEpoch;
		setBounded(
			sessionPageCache,
			key,
			{ sessions, filterQuery, epoch, cachedAt: Date.now() },
			MAX_SESSION_PAGE_CACHE,
		);
	}

	const totalPages = Math.max(1, Math.ceil(sessions.length / SESSIONS_PER_PAGE));
	const safePage = Math.max(0, Math.min(page, totalPages - 1));
	const start = safePage * SESSIONS_PER_PAGE;
	const slice = sessions.slice(start, start + SESSIONS_PER_PAGE);

	const currentSid = deps.store.getChatSession(key)?.sessionId;
	const tableRows = slice.map((s, idx) => {
		const globalIdx = start + idx;
		const mark = s.sessionId === currentSid ? "✓ " : "";
		const title = escapeCell(s.title?.trim() || "Untitled").slice(0, 32);
		const updated = formatIsoTimestampTag(s.updatedAt);
		const workspace = escapeCell(s.cwd || "-");
		return `| ${globalIdx + 1} | ${mark}**${title}** | ${updated} | \`${workspace}\` | \`${s.sessionId.slice(0, 8)}\` |`;
	});

	const rows: RichBtnSpec[][] = [];
	for (let i = 0; i < slice.length; i += 2) {
		const pair = slice.slice(i, i + 2);
		rows.push(
			pair.map((s, j) => {
				const globalIdx = start + i + j;
				const label = (s.title?.trim() || "Untitled").slice(0, 20);
				const directData = `sess:resume:${s.sessionId}`;
				const data =
					Buffer.byteLength(directData, "utf8") <= 64
						? directData
						: `sess:rtok:${globalIdx}:${epoch}`;
				return {
					text: `${globalIdx + 1}. ${label}`,
					data,
					...(s.sessionId === currentSid ? { style: "primary" as const } : {}),
				};
			}),
		);
	}

	const navRow: RichBtnSpec[] = [];
	if (safePage > 0) navRow.push({ text: "‹ Prev", data: `sess:page:${safePage - 1}` });
	navRow.push({ text: "New Session", data: "sess:new", style: "success" });
	if (safePage < totalPages - 1) navRow.push({ text: "Next ›", data: `sess:page:${safePage + 1}` });
	rows.push(navRow);
	rows.push([
		...(currentSid ? [{ text: "Fork Current", data: "sess:fork" }] : []),
		{ text: "Refresh", data: "menu:sessions" },
		{ text: "← Back", data: "menu:status" },
	]);

	const body =
		sessions.length === 0
			? needle
				? `_No saved sessions matching \`${escapeCell(needle)}\`._`
				: "_No saved Antigravity sessions found._"
			: [
					"| # | Title | Updated | Workspace | ID |",
					"|--:|:------|:--------|:----------|:---|",
					...tableRows,
				].join("\n");

	const filterLabel = needle ? ` · filter \`${escapeCell(needle)}\`` : "";
	const md = [
		`### Saved Sessions (${safePage + 1}/${totalPages} · ${sessions.length} total${filterLabel})`,
		"",
		body,
		"",
		"<footer>Shared with Antigravity CLI · Tip: ==/sessions query==</footer>",
		"",
		renderButtonRows(rows),
	].join("\n");
	return { md };
}

/** Handle `/status` immediately without blocking behind an active turn. */
export async function handleStatusCommand(ctx: Context, deps: BotDeps): Promise<void> {
	const chatId = ctx.chat?.id;
	if (!chatId) return;
	const dash = await buildDashboardView(deps, chatId, getThreadId(ctx), undefined, ctx.from?.id);
	await dispatchRichReply(ctx, dash.md, { noCollapse: true });
}

async function probeAndRewindContextUsage(params: {
	deps: BotDeps;
	chatId: number;
	threadId?: number;
	sessionId: string;
	cwd: string;
	title?: string | null;
}): Promise<{ usage: { used: number; size: number }; wipedSteps: number } | undefined> {
	const { deps, chatId, threadId, sessionId, cwd, title } = params;
	const beforeDb = measureSessionContextUsage(sessionId);
	const probeCutStep = beforeDb && beforeDb.maxStepIdx >= 0 ? beforeDb.maxStepIdx + 1 : -1;

	let probeUsage: { used: number; size: number } | undefined;
	let cancelled = false;
	const abortController = new AbortController();
	const cancelProbe = () => {
		if (!cancelled) {
			cancelled = true;
			deps.acp.cancel(sessionId);
		}
		if (!abortController.signal.aborted) {
			abortController.abort();
		}
	};
	const timeoutId = setTimeout(cancelProbe, 15_000);
	const unsub = deps.acp.onSessionUpdate(sessionId, (update) => {
		if (update.sessionUpdate === "usage_update" && update.used > 0) {
			probeUsage = { used: update.used, size: update.size };
			cancelProbe();
		}
	});

	try {
		await Promise.race([
			deps.acp.prompt(sessionId, [{ type: "text", text: "." }]),
			new Promise<never>((_, reject) => {
				abortController.signal.addEventListener(
					"abort",
					() => reject(new Error("Context probe cancelled or timed out")),
					{ once: true },
				);
			}),
		]);
	} catch {
		// Expected if cancel or timeout interrupts the probe stream.
	} finally {
		clearTimeout(timeoutId);
		unsub();
	}

	const afterDb = measureSessionContextUsage(sessionId);
	const resolved =
		probeUsage ??
		(afterDb && !afterDb.compactedAfterLastGen
			? { used: afterDb.used, size: afterDb.size }
			: undefined);

	let wipedSteps = 0;
	if (probeCutStep > 0) {
		await deps.acp.closeSession(sessionId).catch(() => {});
		const truncated = truncateSessionToStep(sessionId, probeCutStep);
		if (truncated.ok) {
			wipedSteps = truncated.deletedSteps;
		} else {
			console.warn(
				`[context-probe] failed to rewind ${sessionId.slice(0, 8)} to step ${probeCutStep}: ${truncated.error ?? "unknown"}`,
			);
		}
		await resumeChatSession({
			deps,
			chatId,
			threadId,
			sessionId,
			cwd,
			title,
		});
	}

	if (!resolved) {
		deps.acp.setCachedUsage(sessionId, undefined);
		return undefined;
	}
	deps.acp.setCachedUsage(sessionId, resolved);
	return { usage: resolved, wipedSteps };
}

/** Build an on-demand context token measurement card from Antigravity's SQLite DB. */
export async function buildContextView(deps: BotDeps, chatId: number, threadId?: number) {
	const key = chatKey(chatId, threadId);
	const rec = deps.store.getOrCreateChatSession(key, deps.config.defaultCwd);
	const buttons: RichBtnSpec[][] = [
		[
			{ text: "Re-measure", data: "menu:context", style: "primary" },
			{ text: "Compact", data: "menu:compact" },
			{ text: "Status", data: "menu:status" },
		],
	];

	if (!rec.sessionId) {
		return {
			md: [
				"## ◈ Context Usage",
				"",
				"<aside>○ No active session yet — context starts at 0/512k on first prompt.<cite>acpbot</cite></aside>",
				"",
				renderButtonRows(buttons),
			].join("\n"),
		};
	}

	const sidShort = rec.sessionId.slice(0, 8);
	const measured = measureSessionContextUsage(rec.sessionId);
	const cached = deps.acp.getSessionCache(rec.sessionId)?.usage;

	if (!measured) {
		const fallback = cached ? resolveContextUsage(cached) : undefined;
		const lines = [
			"## ◈ Context Usage",
			"",
			fallback
				? `<aside>● Cached live telemetry: **${fallback.ratioText}** (${fallback.pctText}).<cite>${escapeCell(sidShort)}</cite></aside>`
				: `<aside>ℹ︎ No generation telemetry recorded in DB yet for \`${escapeCell(sidShort)}\`.<cite>acpbot</cite></aside>`,
			"",
			renderButtonRows(buttons),
		];
		return { md: lines.join("\n") };
	}

	const summary = resolveContextUsage({ used: measured.used, size: measured.size });
	const bar = renderProgressBar(summary.limit > 0 ? Math.min(1, summary.used / summary.limit) : 0, 12);

	if (!measured.compactedAfterLastGen) {
		deps.acp.setCachedUsage(rec.sessionId, { used: measured.used, size: measured.size });
	} else if (cached && cached.used > 0) {
		const probedSum = resolveContextUsage(cached);
		const probedBar = renderProgressBar(probedSum.limit > 0 ? Math.min(1, probedSum.used / probedSum.limit) : 0, 12);
		const md = [
			"## ◈ Context Usage",
			"",
			`<aside>✓ Post-compact probed exact: **${probedSum.ratioText}** (${probedSum.pctText}) — probe auto-rewound.<cite>${escapeCell(sidShort)}</cite></aside>`,
			"",
			"| Metric | Value |",
			"|:-------|:------|",
			`| **Session** | \`${escapeCell(sidShort)}\` |`,
			`| **Context** | \`${probedBar}\` **${probedSum.ratioText}** (${probedSum.pctText}) |`,
			`| **Pre-compact** | ${summary.ratioText} (${summary.pctText}) |`,
			`| **Saved** | ${formatTokenCount(Math.max(0, summary.used - probedSum.used))} tok |`,
			"| **Source** | exact probe (rewound) |",
			"",
			`<footer>Session ==${sanitizeFooterText(sidShort)}== · checkpoint #${measured.checkpointStepIdx}</footer>`,
			"",
			renderButtonRows(buttons),
		].join("\n");
		return { md };
	}

	const asideLine = measured.compactedAfterLastGen
		? `<aside>◐ Checkpoint step \`${measured.checkpointStepIdx}\` ran after last gen (pre-compact: **${summary.ratioText}**, ${summary.pctText}). Tap **Exact Probe** to measure and auto-rewind.<cite>${escapeCell(sidShort)}</cite></aside>`
		: `<aside>✓ Measured directly from SQLite: **${summary.ratioText}** (${summary.pctText}) — zero turns spent.<cite>${escapeCell(sidShort)}</cite></aside>`;

	if (measured.compactedAfterLastGen) {
		buttons[0]?.unshift({ text: "Exact Probe", data: "ctx:probe", style: "success" });
	}

	const rows = [
		["Session", `\`${escapeCell(sidShort)}\``],
		[
			measured.compactedAfterLastGen ? "Pre-compact" : "Context",
			`\`${bar}\` **${summary.ratioText}** (${summary.pctText})`,
		],
		["Uncached input", `${formatTokenCount(measured.inputTokens)} tok`],
		["Cache read", `${formatTokenCount(measured.cacheReadTokens)} tok`],
		["Last output", `${formatTokenCount(measured.outputTokens)} tok`],
		[
			"Measured step",
			measured.lastStepIndex >= 0
				? `\`${measured.lastStepIndex}\` / \`${measured.maxStepIdx}\``
				: `gen \`#${measured.genIdx}\``,
		],
		["Source", "`gen_metadata` (read-only SQLite)"],
	];

	const md = [
		"## ◈ Context Usage",
		"",
		asideLine,
		"",
		"| Metric | Value |",
		"|:-------|:------|",
		...rows.map(([k, v]) => `| **${k}** | ${v} |`),
		"",
		`<footer>Session ==${sanitizeFooterText(sidShort)}== · re-measured without new turn</footer>`,
		"",
		renderButtonRows(buttons),
	].join("\n");

	return { md };
}

/** Handle `/context` (`/ctx`) immediately without blocking behind an active turn. */
export async function handleContextCommand(ctx: Context, deps: BotDeps): Promise<void> {
	const chatId = ctx.chat?.id;
	if (!chatId) return;
	const view = await buildContextView(deps, chatId, getThreadId(ctx));
	await dispatchRichReply(ctx, view.md, { noCollapse: true });
}

/** Handle `/usage` immediately without blocking behind an active turn. */
export async function handleUsageCommand(ctx: Context, deps: BotDeps): Promise<void> {
	try {
		const view = await buildUsageView(deps);
		await dispatchRichReply(ctx, view.md, { noCollapse: true });
	} catch (err) {
		await dispatchRichReply(
			ctx,
			`### ✗ Usage Lookup Failed\n\n<aside>⚠\uFE0E ${escapeCell(cleanErrorMessage(err))}</aside>`,
			{
				noCollapse: true,
				replyToCaller: true,
			},
		);
	}
}

const STEER_USAGE_MD = [
	"### Steer Active Turn",
	"",
	"Usage: `/steer <new instruction>` (or `/s <new instruction>`)",
	"",
	"<aside>Redirects a running turn in the same session without manually clicking Stop first. If nothing is running, runs immediately.<cite>acpbot</cite></aside>",
].join("\n");

const STEER_NOTICE_MD = "<aside>Steering active turn…<cite>acpbot</cite></aside>";

function hasDirectMessageMedia(msg: Message): boolean {
	return Boolean(
		msg.photo?.length ||
			msg.document ||
			msg.audio ||
			msg.voice ||
			msg.video ||
			msg.video_note ||
			msg.animation ||
			msg.sticker,
	);
}

function getSteerInstruction(ctx: Context): { hasInput: boolean; overrideText: string } {
	const msg = ctx.message;
	if (!msg) return { hasInput: false, overrideText: "" };
	const raw = (msg.text ?? msg.caption ?? "").trim();
	const spaceIdx = raw.search(/\s/);
	const instruction = spaceIdx === -1 ? "" : raw.slice(spaceIdx + 1).trim();
	if (instruction) {
		return { hasInput: true, overrideText: instruction };
	}
	if (hasDirectMessageMedia(msg)) {
		return { hasInput: true, overrideText: "" };
	}
	const reply = msg.reply_to_message;
	const threadId = getThreadId(ctx);
	const isForumTopicRoot = Boolean(
		reply &&
			(("forum_topic_created" in reply && reply.forum_topic_created) ||
				(threadId !== undefined && reply.message_id === threadId)),
	);
	if (reply && !isForumTopicRoot && (reply.text || reply.caption || hasDirectMessageMedia(reply))) {
		return { hasInput: true, overrideText: "" };
	}
	return { hasInput: false, overrideText: "" };
}

/** Handle `/steer <instruction>` (`/s`) immediately outside sequentialize. */
export async function handleSteerCommand(ctx: Context, deps: BotDeps): Promise<void> {
	const chatId = ctx.chat?.id;
	if (!chatId) return;
	const { hasInput, overrideText } = getSteerInstruction(ctx);
	if (!hasInput) {
		await dispatchRichReply(ctx, STEER_USAGE_MD, {
			noCollapse: true,
			replyToCaller: true,
		});
		return;
	}

	const threadId = getThreadId(ctx);
	const userId = ctx.from?.id;
	const key = chatKey(chatId, threadId);
	const active = getActiveTurn(chatId, userId, threadId);
	const aborted = abortActiveTurn(chatId, "user_steer", userId, threadId);
	if (aborted || active) {
		const rec = deps.store.getChatSession(key);
		if (rec?.sessionId) {
			deps.acp.cancel(rec.sessionId);
			deps.permissions.cancelForSession(rec.sessionId);
		}
		await dispatchRichReply(ctx, STEER_NOTICE_MD, {
			noCollapse: true,
			replyToCaller: true,
		}).catch(() => {});
	}

	await runTurn(ctx, deps, { overrideText });
}

/** Handle `/stop` cancellation immediately outside sequentialize. */
export async function handleStopCommand(ctx: Context, deps: BotDeps): Promise<void> {
	const chatId = ctx.chat?.id;
	if (!chatId) return;
	const threadId = getThreadId(ctx);
	const userId = ctx.from?.id;
	const key = chatKey(chatId, threadId);
	const rec = deps.store.getChatSession(key);

	const active = getActiveTurn(chatId, userId, threadId);
	const aborted = abortActiveTurn(chatId, "user_stop", userId, threadId);
	if (rec?.sessionId) {
		deps.acp.cancel(rec.sessionId);
		deps.permissions.cancelForSession(rec.sessionId);
	}
	await cleanupTurnArtifacts(ctx.api as never, chatId, userId);

	if (!aborted && !active) {
		await dispatchRichReply(ctx, "<aside>ℹ\uFE0E Nothing is currently running.</aside>", {
			noCollapse: true,
			replyToCaller: true,
		});
	}
}

function buildStartView(): { md: string } {
	const md = [
		"## Antigravity ACP",
		"",
		"<aside>Telegram bridge for Antigravity with live draft streaming, native Rich Messages, and interactive approvals.</aside>",
		"",
		"<details open><summary>Commands & Capabilities</summary>",
		"",
		"- `/status` — live session, model, effort & 512k context usage",
		"- `/compact` — compact active session context",
		"- `/usage` — account quota limits & reset timers",
		"- `/new [cwd]` — new session (optional directory)",
		"- `/sessions [page|query]` — browse, search & resume sessions",
		"- `/resume <id-prefix>` · `/fork` — resume or fork session",
		"- `/model` · `/effort` · `/mode` — switch model, thinking, mode",
		"- `/cwd [path]` (`cd`) · `/add_dir <path>` · `/dirs [clear]` — workspace dirs",
		"- `/ls [subpath]` · `/send <path> [caption]` — browse & send local files",
		"- `/env` · `/commands` — MCPs, plugins & Antigravity slash commands",
		"- `/steer <msg>` (`/s`) — redirect active turn immediately",
		"- `/stop` — cancel active turn",
		"- Send photos, voice, audio, video, docs, or albums directly; any other `/slash` forwards to Antigravity.",
		"",
		"</details>",
		"",
		"<footer>Send any prompt or file · ==/status== for live dashboard</footer>",
		"",
		renderButtonRows([
			[
				{ text: "Status", data: "menu:status", style: "primary" },
				{ text: "Usage", data: "menu:usage" },
				{ text: "Sessions", data: "menu:sessions" },
			],
			[
				{ text: "Model", data: "menu:model" },
				{ text: "New Session", data: "sess:new", style: "success" },
			],
		]),
	].join("\n");
	return { md };
}

/** Run Antigravity `/compact` with a native thinking indicator and report context change. */
export async function handleCompactCommand(ctx: Context, deps: BotDeps): Promise<void> {
	const chatId = ctx.chat?.id;
	if (!chatId) return;
	const threadId = getThreadId(ctx);
	const userId = ctx.from?.id;

	if (getActiveTurn(chatId, userId)) {
		await dispatchRichReply(
			ctx,
			"<aside>⚠\uFE0E A turn is currently running. Wait for it to finish or send /stop first.</aside>",
			{
				noCollapse: true,
				replyToCaller: true,
			},
		);
		return;
	}

	const session = await ensureChatSession(deps, chatId, threadId);
	const beforeRaw = deps.acp.getSessionCache(session.sessionId)?.usage;
	const beforeCtx = beforeRaw ? resolveContextUsage(beforeRaw) : undefined;

	const isPrivate = ctx.chat?.type === "private";
	const draftId = isPrivate ? (Date.now() & 0x7fffffff) || 1 : 0;
	let compactDraftSent = false;
	let statusMsgId: number | undefined;
	if (isPrivate) {
		const raw = (
			ctx.api as unknown as {
				raw?: { sendRichMessageDraft?: (p: Record<string, unknown>) => Promise<unknown> };
			}
		).raw;
		if (typeof raw?.sendRichMessageDraft === "function") {
			try {
				await raw.sendRichMessageDraft({
					chat_id: chatId,
					draft_id: draftId,
					...(threadId !== undefined ? { message_thread_id: threadId } : {}),
					rich_message: { markdown: "<tg-thinking>Compacting session context…</tg-thinking>" },
					can_stop: false,
					keep_on_stop: false,
				});
				compactDraftSent = true;
			} catch {
				// Fall back to regular rich status card below.
			}
		}
	}
	if (!compactDraftSent) {
		const sent = await sendRichMessage(
			ctx.api,
			chatId,
			"<aside>Compacting session context…<cite>acpbot</cite></aside>",
			{
				threadId,
				noCollapse: true,
			},
		).catch(() => undefined);
		statusMsgId = sent?.message_id;
	}

	let latestUsage = beforeRaw;
	let replyText = "";
	const unsubscribe = deps.acp.onSessionUpdate(session.sessionId, (update) => {
		if (update.sessionUpdate === "usage_update") {
			latestUsage = { used: update.used, size: update.size };
		} else if (update.sessionUpdate === "agent_message_chunk" && update.content?.type === "text" && update.content.text) {
			replyText += update.content.text;
		}
	});

	let promptUsageTotal = 0;
	try {
		const res = await deps.acp.prompt(session.sessionId, [{ type: "text", text: "/compact" }]);
		promptUsageTotal = res.usage?.totalTokens ?? 0;
	} catch (err) {
		if (statusMsgId) {
			await ctx.api.deleteMessage(chatId, statusMsgId).catch(() => {});
		}
		await dispatchRichReply(
			ctx,
			`### ✗ Compact Failed\n\n<aside>⚠\uFE0E ${escapeCell(cleanErrorMessage(err))}</aside>`,
			{
				noCollapse: true,
				replyToCaller: true,
				...(compactDraftSent ? { other: { draft_id: draftId } } : {}),
			},
		);
		return;
	} finally {
		unsubscribe();
		if (statusMsgId) {
			await ctx.api.deleteMessage(chatId, statusMsgId).catch(() => {});
		}
	}

	let dbAfter = measureSessionContextUsage(session.sessionId);
	let probeWipedSteps = 0;
	if (dbAfter?.compactedAfterLastGen) {
		const probed = await probeAndRewindContextUsage({
			deps,
			chatId,
			threadId,
			sessionId: session.sessionId,
			cwd: session.cwd,
			title: deps.store.getOrCreateChatSession(chatKey(chatId, threadId), deps.config.defaultCwd).title,
		});
		if (probed) {
			latestUsage = probed.usage;
			probeWipedSteps = probed.wipedSteps;
			dbAfter = measureSessionContextUsage(session.sessionId);
		}
	}
	const afterRaw =
		deps.acp.getSessionCache(session.sessionId)?.usage ??
		latestUsage ??
		(dbAfter && !dbAfter.compactedAfterLastGen
			? { used: dbAfter.used, size: dbAfter.size }
			: undefined);
	if (probeWipedSteps === 0 && dbAfter?.compactedAfterLastGen) {
		deps.acp.setCachedUsage(session.sessionId, undefined);
	}
	const afterCtx = afterRaw ? resolveContextUsage(afterRaw) : undefined;
	const cleanReply = replyText.trim();
	const meaningfulReply =
		cleanReply && !/command produced no output|no output/i.test(cleanReply) ? cleanReply : "";

	const shrunk = Boolean(beforeCtx && afterCtx && afterCtx.used < beforeCtx.used);
	const rows: string[] = [];
	if (beforeCtx) rows.push(`| **Before** | ${beforeCtx.ratioText} (${beforeCtx.pctText}) |`);
	let takeawayAside = "";
	if (shrunk && beforeCtx && afterCtx) {
		const saved = beforeCtx.used - afterCtx.used;
		rows.push(`| **After** | ${afterCtx.ratioText} (${afterCtx.pctText}) |`);
		rows.push(`| **Saved** | ${formatTokenCount(saved)} tok |`);
		if (probeWipedSteps > 0) {
			rows.push(`| **Probe** | exact · auto-rewound \`${probeWipedSteps}\` steps |`);
		}
		takeawayAside = `<aside>✓ Freed **${formatTokenCount(saved)}** tokens — context now at ${afterCtx.pctText}.</aside>`;
	} else if (beforeCtx && (probeWipedSteps > 0 || (afterCtx && !dbAfter?.compactedAfterLastGen))) {
		rows.push(`| **After** | ${afterCtx!.ratioText} (${afterCtx!.pctText}) |`);
		if (probeWipedSteps > 0) {
			rows.push(`| **Probe** | exact · auto-rewound \`${probeWipedSteps}\` steps |`);
		}
		takeawayAside = `<aside>ℹ︎ Context at ${afterCtx!.pctText} (${afterCtx!.ratioText}) — no further reduction.</aside>`;
	} else if (beforeCtx) {
		rows.push("| **After** | _checkpoint written (next call measures exact)_ |");
		takeawayAside =
			"<aside>ℹ︎ Checkpoint saved in DB. Antigravity writes post-compact `gen_metadata` on the next model call; use `/context` anytime to re-measure.</aside>";
	} else if (afterCtx) {
		rows.push(`| **After** | ${afterCtx.ratioText} (${afterCtx.pctText}) |`);
	} else if (promptUsageTotal > 0) {
		rows.push(`| **Reported** | ${formatTokenCount(promptUsageTotal)} tok |`);
	}

	const body =
		rows.length > 0
			? ["| Metric | Value |", "|:-------|:------|", ...rows].join("\n")
			: "_Context compaction completed. Live context count will sync on the next turn._";

	const md = [
		"### ✓ Context Compacted",
		...(takeawayAside ? ["", takeawayAside] : []),
		"",
		body,
		...(meaningfulReply ? ["", meaningfulReply] : []),
		"",
		`<footer>Session ==${sanitizeFooterText(session.sessionId.slice(0, 8))}== · Context compacted</footer>`,
		"",
		renderButtonRows([
			[
				{ text: "Status", data: "menu:status", style: "primary" },
				{ text: "Usage", data: "menu:usage" },
			],
		]),
	].join("\n");

	await dispatchRichReply(ctx, md, {
		noCollapse: true,
		...(compactDraftSent ? { other: { draft_id: draftId } } : {}),
	});
}

/** Register all bot commands, inline menu callbacks, and Antigravity slash pass-through. */
export function registerCommandsAndCallbacks(bot: Bot, deps: BotDeps): void {
	bot.command(["start", "help"], async (ctx) => {
		const view = buildStartView();
		await dispatchRichReply(ctx, view.md, { noCollapse: true });
	});

	bot.command("compact", async (ctx) => {
		await handleCompactCommand(ctx, deps);
	});

	bot.command("status", async (ctx) => {
		await handleStatusCommand(ctx, deps);
	});

	bot.command(["context", "ctx"], async (ctx) => {
		await handleContextCommand(ctx, deps);
	});

	bot.command("usage", async (ctx) => {
		await handleUsageCommand(ctx, deps);
	});

	bot.command("env", async (ctx) => {
		const view = await buildEnvView(deps, ctx.chat.id, getThreadId(ctx));
		await dispatchRichReply(ctx, view.md, { noCollapse: true });
	});

	bot.command("new", async (ctx) => {
		const chatId = ctx.chat.id;
		const threadId = getThreadId(ctx);
		const key = chatKey(chatId, threadId);
		const rec = deps.store.getOrCreateChatSession(key, deps.config.defaultCwd);
		const arg = getCommandArgs(ctx);
		let nextCwd = rec.cwd;
		if (arg) {
			const resolved = await resolveExistingDirectory(arg, rec.cwd);
			if (!resolved) {
				await dispatchRichReply(
					ctx,
					`<aside>⚠\uFE0E Invalid directory: \`${escapeCell(arg)}\`</aside>`,
					{ noCollapse: true, replyToCaller: true },
				);
				return;
			}
			nextCwd = resolved;
		}
		if (rec.sessionId) {
			await deps.acp.closeSession(rec.sessionId).catch(() => {});
		}
		const handle = await startFreshChatSession({
			deps,
			chatId,
			threadId,
			cwd: nextCwd,
			additionalDirs: rec.additionalDirs,
		});
		sessionPageCache.delete(key);
		const md = [
			"### ✓ New Session Started",
			"",
			"| Field | Value |",
			"|:------|:------|",
			`| **Session** | \`${escapeCell(handle.sessionId)}\` |`,
			`| **Workspace** | \`${escapeCell(nextCwd)}\` |`,
			"",
			"<footer>Persisted model and effort applied · ready for prompts</footer>",
			"",
			renderButtonRows([
				[
					{ text: "Status", data: "menu:status", style: "primary" },
					{ text: "Model", data: "menu:model" },
					{ text: "Sessions", data: "menu:sessions" },
				],
			]),
		].join("\n");
		await dispatchRichReply(ctx, md, { noCollapse: true });
	});

	bot.command(["cwd", "cd"], async (ctx) => {
		const chatId = ctx.chat.id;
		const threadId = getThreadId(ctx);
		const key = chatKey(chatId, threadId);
		const rec = deps.store.getOrCreateChatSession(key, deps.config.defaultCwd);
		const arg = getCommandArgs(ctx);
		if (!arg) {
			const md = [
				"### Workspace",
				"",
				"| Field | Value |",
				"|:------|:------|",
				`| **Primary** | \`${escapeCell(rec.cwd)}\` |`,
				...(rec.additionalDirs.length > 0
					? [`| **Extra dirs** | ${rec.additionalDirs.map((d) => `\`${escapeCell(d)}\``).join(", ")} |`]
					: []),
				"",
				"<footer>Use ==/cwd path== to switch workspace</footer>",
				"",
				renderButtonRows([[{ text: "Status", data: "menu:status", style: "primary" }]]),
			].join("\n");
			await dispatchRichReply(ctx, md, { noCollapse: true });
			return;
		}
		const resolved = await resolveExistingDirectory(arg, rec.cwd);
		if (!resolved) {
			await dispatchRichReply(
				ctx,
				`<aside>⚠\uFE0E Directory does not exist: \`${escapeCell(arg)}\`</aside>`,
				{ noCollapse: true, replyToCaller: true },
			);
			return;
		}
		if (rec.sessionId) {
			await deps.acp.closeSession(rec.sessionId).catch(() => {});
		}
		deps.store.setCwd(key, resolved);
		const handle = await startFreshChatSession({
			deps,
			chatId,
			threadId,
			cwd: resolved,
			additionalDirs: rec.additionalDirs,
		});
		sessionPageCache.delete(key);
		const md = [
			"### ✓ Workspace Updated",
			"",
			"| Field | Value |",
			"|:------|:------|",
			`| **Workspace** | \`${escapeCell(resolved)}\` |`,
			`| **Session** | \`${escapeCell(handle.sessionId.slice(0, 8))}\` |`,
			"",
			"<footer>Fresh session started in updated workspace</footer>",
			"",
			renderButtonRows([
				[
					{ text: "Status", data: "menu:status", style: "primary" },
					{ text: "Model", data: "menu:model" },
				],
			]),
		].join("\n");
		await dispatchRichReply(ctx, md, { noCollapse: true });
	});

	bot.command("add_dir", async (ctx) => {
		const chatId = ctx.chat.id;
		const threadId = getThreadId(ctx);
		const key = chatKey(chatId, threadId);
		const rec = deps.store.getOrCreateChatSession(key, deps.config.defaultCwd);
		const arg = getCommandArgs(ctx);
		if (!arg) {
			await dispatchRichReply(ctx, "Usage: `/add_dir <path>`", { noCollapse: true });
			return;
		}
		const resolved = await resolveExistingDirectory(arg, rec.cwd);
		if (!resolved) {
			await dispatchRichReply(
				ctx,
				`<aside>⚠\uFE0E Directory does not exist: \`${escapeCell(arg)}\`</aside>`,
				{ noCollapse: true, replyToCaller: true },
			);
			return;
		}
		const dirs = deps.store.addAdditionalDir(key, deps.config.defaultCwd, resolved);
		await dispatchRichReply(
			ctx,
			`### ✓ Directory Added\n\nAdded \`${escapeCell(resolved)}\`. Extra directories (${dirs.length}) apply on next \`/new\`:\n${dirs.map((d) => `- \`${escapeCell(d)}\``).join("\n")}`,
			{ noCollapse: true },
		);
	});

	bot.command("dirs", async (ctx) => {
		const chatId = ctx.chat.id;
		const threadId = getThreadId(ctx);
		const key = chatKey(chatId, threadId);
		const rec = deps.store.getOrCreateChatSession(key, deps.config.defaultCwd);
		if (getCommandArgs(ctx).toLowerCase() === "clear") {
			deps.store.clearAdditionalDirs(key);
			await dispatchRichReply(ctx, "<aside>✓ Cleared extra workspace directories.</aside>", {
				noCollapse: true,
			});
			return;
		}
		const list = rec.additionalDirs.length
			? rec.additionalDirs.map((d) => `- \`${escapeCell(d)}\``).join("\n")
			: "_None_";
		await dispatchRichReply(
			ctx,
			`### Workspace Directories\n- **Primary:** \`${escapeCell(rec.cwd)}\`\n\n**Additional:**\n${list}`,
			{ noCollapse: true },
		);
	});

	bot.command("fork", async (ctx) => {
		const chatId = ctx.chat.id;
		const threadId = getThreadId(ctx);
		const key = chatKey(chatId, threadId);
		const current = await ensureChatSession(deps, chatId, threadId);
		const forked = await deps.acp.forkSession({
			sessionId: current.sessionId,
			cwd: current.cwd,
		});
		deps.store.updateSettings(key, deps.config.defaultCwd, {
			sessionId: forked.sessionId,
			title: current.record.title ? `${current.record.title} (fork)` : null,
		});
		const updatedRec = deps.store.getOrCreateChatSession(key, deps.config.defaultCwd);
		await applyPersistedSettings(deps.acp, forked.sessionId, updatedRec);
		sessionPageCache.delete(key);
		const md = [
			"### ✓ Session Forked",
			"",
			"| Field | Value |",
			"|:------|:------|",
			`| **From** | \`${escapeCell(current.sessionId.slice(0, 8))}\` |`,
			`| **New** | \`${escapeCell(forked.sessionId.slice(0, 8))}\` |`,
			`| **Workspace** | \`${escapeCell(current.cwd)}\` |`,
			"",
			"<footer>Persisted model and effort carried over</footer>",
			"",
			renderButtonRows([
				[
					{ text: "Status", data: "menu:status", style: "primary" },
					{ text: "Sessions", data: "menu:sessions" },
				],
			]),
		].join("\n");
		await dispatchRichReply(ctx, md, { noCollapse: true });
	});

	bot.command("ls", async (ctx) => {
		const chatId = ctx.chat.id;
		const threadId = getThreadId(ctx);
		const rec = deps.store.getOrCreateChatSession(chatKey(chatId, threadId), deps.config.defaultCwd);
		const arg = getCommandArgs(ctx);
		const targetDir = await resolveAllowedDirectory(arg, rec.cwd, [rec.cwd, ...rec.additionalDirs]);
		if (!targetDir) {
			await dispatchRichReply(
				ctx,
				`<aside>⚠\uFE0E Invalid or out-of-workspace directory: \`${escapeCell(arg || ".")}\`</aside>`,
				{ noCollapse: true, replyToCaller: true },
			);
			return;
		}
		const entries = (await readdir(targetDir, { withFileTypes: true })).sort((a, b) => {
			if (a.isDirectory() !== b.isDirectory()) return a.isDirectory() ? -1 : 1;
			return a.name.localeCompare(b.name);
		});
		const maxShown = 50;
		const shown = entries.slice(0, maxShown);
		const rows = await Promise.all(
			shown.map(async (entry) => {
				if (entry.isDirectory()) {
					return `| ▸ \`${escapeCell(entry.name)}/\` | dir |`;
				}
				let sizeText = "-";
				try {
					sizeText = formatBytesHuman((await stat(join(targetDir, entry.name))).size);
				} catch {}
				return `| · \`${escapeCell(entry.name)}\` | ${sizeText} |`;
			}),
		);
		const rel = relative(rec.cwd, targetDir);
		const headerPath = rel && !rel.startsWith("..") ? rel : targetDir;
		const table =
			rows.length > 0
				? ["| Name | Size |", "|:-----|-----:|", ...rows].join("\n")
				: "_Empty directory._";
		const overflowNote =
			entries.length > maxShown
				? `\n\n<footer>Showing ${maxShown} of ${entries.length} entries · Tip: ==/send path==</footer>`
				: `\n\n<footer>${entries.length} entries · Tip: ==/send path==</footer>`;
		await dispatchRichReply(
			ctx,
			`### Files: \`${escapeCell(headerPath || ".")}\`\n\n${table}${overflowNote}`,
			{ noCollapse: true },
		);
	});

	bot.command("undo", async (ctx) => {
		const rawArg = getCommandArgs(ctx).trim();
		const pageArg = /^\d+$/.test(rawArg) ? Number.parseInt(rawArg, 10) : 1;
		const page = Number.isInteger(pageArg) && pageArg > 0 ? pageArg - 1 : 0;
		const view = await buildUndoView(deps, ctx.chat.id, getThreadId(ctx), page, false);
		await dispatchRichReply(ctx, view.md, { noCollapse: true });
	});

	bot.command("sessions", async (ctx) => {
		const rawArg = getCommandArgs(ctx).trim();
		const isNumeric = /^\d+$/.test(rawArg);
		const pageArg = isNumeric ? Number.parseInt(rawArg, 10) : 1;
		const page = Number.isInteger(pageArg) && pageArg > 0 ? pageArg - 1 : 0;
		const filterQuery = isNumeric || !rawArg ? undefined : rawArg;
		const view = await buildSessionsView(deps, ctx.chat.id, getThreadId(ctx), page, filterQuery);
		await dispatchRichReply(ctx, view.md, { noCollapse: true });
	});

	bot.command("resume", async (ctx) => {
		const prefix = getCommandArgs(ctx).trim();
		if (!prefix) {
			await dispatchRichReply(ctx, "Usage: `/resume <session-id-prefix>` or `/sessions`", {
				noCollapse: true,
			});
			return;
		}
		const sessions = await deps.acp.listSessions();
		const match = sessions.find((s) => s.sessionId.startsWith(prefix));
		if (!match) {
			await dispatchRichReply(
				ctx,
				`<aside>⚠\uFE0E No session found starting with \`${escapeCell(prefix)}\`.</aside>`,
				{ noCollapse: true },
			);
			return;
		}
		const threadId = getThreadId(ctx);
		await resumeChatSession({
			deps,
			chatId: ctx.chat.id,
			threadId,
			sessionId: match.sessionId,
			cwd: match.cwd,
			title: match.title ?? null,
		});
		const md = [
			"### ✓ Session Resumed",
			"",
			"| Field | Value |",
			"|:------|:------|",
			`| **Session** | \`${escapeCell(match.sessionId)}\` |`,
			`| **Title** | ${escapeCell(match.title ?? "Untitled")} |`,
			`| **Workspace** | \`${escapeCell(match.cwd)}\` |`,
			"",
			renderButtonRows([
				[
					{ text: "Status", data: "menu:status", style: "primary" },
					{ text: "Model", data: "menu:model" },
				],
			]),
		].join("\n");
		await dispatchRichReply(ctx, md, { noCollapse: true });
	});

	bot.command("send", async (ctx) => {
		const raw = getCommandArgs(ctx);
		if (!raw) {
			await dispatchRichReply(ctx, "Usage: `/send <path> [caption]`", { noCollapse: true });
			return;
		}
		const match = raw.match(/^(?:"([^"]+)"|'([^']+)'|(\S+))(?:\s+([\s\S]+))?$/);
		const filePath = match?.[1] ?? match?.[2] ?? match?.[3] ?? raw;
		const caption = match?.[4]?.trim();
		const chatId = ctx.chat.id;
		const threadId = getThreadId(ctx);
		const rec = deps.store.getOrCreateChatSession(chatKey(chatId, threadId), deps.config.defaultCwd);
		try {
			await sendLocalFileToTelegram(ctx.api, {
				chatId,
				threadId,
				replyMsgId: ctx.message?.message_id,
				cwd: rec.cwd,
				path: filePath,
				caption,
				apiRoot: deps.config.telegramApiRoot,
			});
		} catch (err) {
			await dispatchRichReply(
				ctx,
				`### ✗ Send Failed\n\n<aside>⚠\uFE0E ${escapeCell(cleanErrorMessage(err))}</aside>`,
				{
					noCollapse: true,
					replyToCaller: true,
				},
			);
		}
	});

	bot.command("model", async (ctx) => {
		const arg = getCommandArgs(ctx);
		const threadId = getThreadId(ctx);
		const view = arg
			? await buildModelQueryView(deps, ctx.chat.id, arg, threadId)
			: await buildModelView(deps, ctx.chat.id, threadId);
		await dispatchRichReply(ctx, view.md, { noCollapse: true });
	});

	bot.command("effort", async (ctx) => {
		const arg = getCommandArgs(ctx);
		const threadId = getThreadId(ctx);
		const view = arg
			? await buildEffortSetView(deps, ctx.chat.id, arg, threadId)
			: await buildEffortView(deps, ctx.chat.id, threadId);
		await dispatchRichReply(ctx, view.md, { noCollapse: true });
	});

	bot.command("mode", async (ctx) => {
		const view = await buildModeView(deps, ctx.chat.id, getThreadId(ctx));
		await dispatchRichReply(ctx, view.md, { noCollapse: true });
	});

	bot.command("commands", async (ctx) => {
		const pageArg = Number.parseInt(getCommandArgs(ctx), 10);
		const page = Number.isInteger(pageArg) && pageArg > 0 ? pageArg - 1 : 0;
		const view = await buildCommandsView(deps, ctx.chat.id, getThreadId(ctx), page);
		await dispatchRichReply(ctx, view.md, { noCollapse: true });
	});

	bot.on("callback_query:data", async (ctx) => {
		const data = ctx.callbackQuery.data;
		const chatId = ctx.chat?.id ?? ctx.callbackQuery.message?.chat.id;
		const msgId = ctx.callbackQuery.message?.message_id;
		const threadId = normalizeThreadId(ctx.callbackQuery.message);
		if (!chatId || !msgId) return;
		const key = chatKey(chatId, threadId);

		try {
			if (data.startsWith("q:") && deps.questions) {
				const handled = await deps.questions.handleCallback(ctx, async (cbCtx, answerText) => {
					const cbMsg = cbCtx.callbackQuery?.message;
					if (!cbMsg) return;
					await runTurn(cbCtx, deps, {
						overrideText: answerText,
						messages: [cbMsg as Message],
					});
				});
				if (handled) return;
			}
			if (data === "menu:status") {
				const ack = ctx.answerCallbackQuery().catch(() => {});
				const dash = await buildDashboardView(deps, chatId, threadId, undefined, ctx.from?.id);
				await Promise.all([ack, dispatchRichEdit(ctx, msgId, dash.md, { noCollapse: true })]);
				return;
			}
			if (data === "menu:context") {
				const ack = ctx.answerCallbackQuery().catch(() => {});
				const view = await buildContextView(deps, chatId, threadId);
				await Promise.all([ack, dispatchRichEdit(ctx, msgId, view.md, { noCollapse: true })]);
				return;
			}
			if (data === "ctx:probe") {
				const key = chatKey(chatId, threadId);
				const rec = deps.store.getOrCreateChatSession(key, deps.config.defaultCwd);
				if (!rec.sessionId) {
					await ctx.answerCallbackQuery({ text: "No active session" }).catch(() => {});
					return;
				}
				if (getActiveTurn(chatId, ctx.from?.id)) {
					await ctx.answerCallbackQuery({ text: "Wait for active turn first", show_alert: true }).catch(() => {});
					return;
				}
				await ctx.answerCallbackQuery({ text: "Probing exact context..." }).catch(() => {});
				await probeAndRewindContextUsage({
					deps,
					chatId,
					threadId,
					sessionId: rec.sessionId,
					cwd: rec.cwd,
					title: rec.title,
				});
				const view = await buildContextView(deps, chatId, threadId);
				await dispatchRichEdit(ctx, msgId, view.md, { noCollapse: true });
				return;
			}
			if (data === "menu:usage") {
				const ack = ctx.answerCallbackQuery().catch(() => {});
				const view = await buildUsageView(deps, true);
				await Promise.all([ack, dispatchRichEdit(ctx, msgId, view.md, { noCollapse: true })]);
				return;
			}
			if (data === "menu:compact") {
				await Promise.all([
					ctx.answerCallbackQuery({ text: "Compacting context..." }).catch(() => {}),
					handleCompactCommand(ctx, deps),
				]);
				return;
			}
			if (data === "menu:env") {
				const ack = ctx.answerCallbackQuery().catch(() => {});
				const view = await buildEnvView(deps, chatId, threadId, true);
				await Promise.all([ack, dispatchRichEdit(ctx, msgId, view.md, { noCollapse: true })]);
				return;
			}
			if (data === "menu:commands") {
				const ack = ctx.answerCallbackQuery().catch(() => {});
				const view = await buildCommandsView(deps, chatId, threadId, 0);
				await Promise.all([ack, dispatchRichEdit(ctx, msgId, view.md, { noCollapse: true })]);
				return;
			}
			if (data.startsWith("cmds:page:")) {
				const page = Number.parseInt(data.slice("cmds:page:".length), 10) || 0;
				const ack = ctx.answerCallbackQuery().catch(() => {});
				const view = await buildCommandsView(deps, chatId, threadId, page);
				await Promise.all([ack, dispatchRichEdit(ctx, msgId, view.md, { noCollapse: true })]);
				return;
			}
			if (data === "menu:model") {
				const ack = ctx.answerCallbackQuery().catch(() => {});
				const view = await buildModelView(deps, chatId, threadId);
				await Promise.all([ack, dispatchRichEdit(ctx, msgId, view.md, { noCollapse: true })]);
				return;
			}
			if (data === "menu:effort") {
				const ack = ctx.answerCallbackQuery().catch(() => {});
				const view = await buildEffortView(deps, chatId, threadId);
				await Promise.all([ack, dispatchRichEdit(ctx, msgId, view.md, { noCollapse: true })]);
				return;
			}
			if (data === "menu:mode") {
				const ack = ctx.answerCallbackQuery().catch(() => {});
				const view = await buildModeView(deps, chatId, threadId);
				await Promise.all([ack, dispatchRichEdit(ctx, msgId, view.md, { noCollapse: true })]);
				return;
			}
			if (data === "menu:undo") {
				const ack = ctx.answerCallbackQuery().catch(() => {});
				const view = await buildUndoView(deps, chatId, threadId, 0, false);
				await Promise.all([ack, dispatchRichEdit(ctx, msgId, view.md, { noCollapse: true })]);
				return;
			}
			if (data === "undo:noop") {
				await ctx.answerCallbackQuery().catch(() => {});
				return;
			}
			if (data.startsWith("undo:page:") || data.startsWith("undo:refresh:")) {
				const isRefresh = data.startsWith("undo:refresh:");
				const page = Number.parseInt(data.slice(isRefresh ? "undo:refresh:".length : "undo:page:".length), 10) || 0;
				const ack = ctx.answerCallbackQuery().catch(() => {});
				const view = await buildUndoView(deps, chatId, threadId, page, !isRefresh);
				await Promise.all([ack, dispatchRichEdit(ctx, msgId, view.md, { noCollapse: true })]);
				return;
			}
			if (data.startsWith("undo:pick:")) {
				const globalIdx = Number.parseInt(data.slice("undo:pick:".length), 10);
				const session = await ensureChatSession(deps, chatId, threadId);
				const prompts = await getUndoPrompts(deps, key, session.sessionId, true);
				const confirm = buildUndoConfirmView(prompts, globalIdx);
				await Promise.all([
					ctx.answerCallbackQuery().catch(() => {}),
					dispatchRichEdit(ctx, msgId, confirm.md, { noCollapse: true }),
				]);
				return;
			}
			if (data.startsWith("undo:confirm:")) {
				if (getActiveTurn(chatId, ctx.from?.id)) {
					await ctx
						.answerCallbackQuery({
							text: "Wait for the active turn to finish or send /stop first",
							show_alert: true,
						})
						.catch(() => {});
					return;
				}
				const globalIdx = Number.parseInt(data.slice("undo:confirm:".length), 10);
				const rec = deps.store.getOrCreateChatSession(key, deps.config.defaultCwd);
				const oldSid = rec.sessionId;
				const prompts = oldSid ? await getUndoPrompts(deps, key, oldSid, true) : [];
				const target = prompts[globalIdx];
				if (!target || !oldSid) {
					await ctx.answerCallbackQuery({ text: "Prompt list expired, refresh /undo" }).catch(() => {});
					return;
				}
				const rollbackCount = globalIdx + 1;
				const keptCount = Math.max(0, prompts.length - rollbackCount);

				await deps.acp.closeSession(oldSid).catch(() => {});
				const truncated = truncateSessionToStep(oldSid, target.stepIndex);
				sessionPageCache.delete(key);
				undoPromptCache.delete(key);

				let activeSid = oldSid;
				let rewoundInPlace = false;
				let resumeError: string | undefined;
				let rewoundCtxLine = "";
				if (truncated.ok && truncated.remainingSteps > 0) {
					try {
						await resumeChatSession({
							deps,
							chatId,
							threadId,
							sessionId: oldSid,
							cwd: rec.cwd,
							title: rec.title,
						});
						rewoundInPlace = true;
					} catch (err) {
						resumeError = cleanErrorMessage(err);
						const fresh = await startFreshChatSession({
							deps,
							chatId,
							threadId,
							cwd: rec.cwd,
							additionalDirs: rec.additionalDirs,
						});
						activeSid = fresh.sessionId;
					}
					if (rewoundInPlace) {
						const measured = measureSessionContextUsage(oldSid);
						if (measured && !measured.compactedAfterLastGen) {
							deps.acp.setCachedUsage?.(oldSid, { used: measured.used, size: measured.size });
							const ctxSum = resolveContextUsage({ used: measured.used, size: measured.size });
							rewoundCtxLine = `| **Context** | \`${ctxSum.ratioText}\` (${ctxSum.pctText}) |`;
						} else {
							deps.acp.setCachedUsage?.(oldSid, undefined);
						}
					}
				} else {
					const fresh = await startFreshChatSession({
						deps,
						chatId,
						threadId,
						cwd: rec.cwd,
						additionalDirs: rec.additionalDirs,
					});
					activeSid = fresh.sessionId;
				}

				const copyVal = target.text.length <= 250 ? target.text : target.text.slice(0, 250);
				const asideText = rewoundInPlace
					? `◈ Rewound in place — kept **${keptCount}** earlier prompt${keptCount === 1 ? "" : "s"}, wiped **${truncated.deletedSteps}** step${truncated.deletedSteps === 1 ? "" : "s"} from step \`${target.stepIndex}\`.`
					: resumeError
						? `⚠︎ Rewound DB but could not resume session (${escapeCell(resumeError)}) — started fresh session \`${escapeCell(activeSid.slice(0, 8))}\`.`
						: truncated.ok
							? `◈ Undid the first prompt — conversation cleared and fresh session \`${escapeCell(activeSid.slice(0, 8))}\` started.`
							: `⚠︎ Could not truncate DB (${escapeCell(truncated.error ?? "unknown")}) — started fresh session \`${escapeCell(activeSid.slice(0, 8))}\`.`;

				const md = [
					"### ✓ Conversation Rewound",
					"",
					`<aside>${asideText}<cite>${escapeCell(activeSid.slice(0, 8))}</cite></aside>`,
					"",
					"| Field | Value |",
					"|:------|:------|",
					`| **Session** | \`${escapeCell(activeSid.slice(0, 8))}\` |`,
					`| **Prompts removed** | **${rollbackCount}** |`,
					`| **Prompts kept** | **${rewoundInPlace ? keptCount : 0}** |`,
					...(truncated.ok ? [`| **Steps remaining** | \`${truncated.remainingSteps}\` |`] : []),
					...(rewoundCtxLine ? [rewoundCtxLine] : []),
					"",
					`<details><summary>≡ Undone prompt (#${rollbackCount})</summary>`,
					"",
					target.text,
					"",
					"</details>",
					"",
					"<footer>Tap Copy Prompt to edit & resend · ==earlier context preserved==</footer>",
					"",
					renderButtonRows([
						[{ text: "⌘ Copy Prompt", type: "copy_text", copyText: copyVal, style: "primary" }],
						[
							{ text: "↩ Undo More", data: "menu:undo" },
							{ text: "Status", data: "menu:status", style: "success" },
						],
					]),
				].join("\n");
				await Promise.all([
					ctx.answerCallbackQuery({ text: rewoundInPlace ? `Rewound to step ${target.stepIndex}` : `Undone #${rollbackCount}` }).catch(() => {}),
					dispatchRichEdit(ctx, msgId, md, { noCollapse: true }),
				]);
				return;
			}
			if (data === "menu:sessions") {
				const ack = ctx.answerCallbackQuery().catch(() => {});
				const view = await buildSessionsView(deps, chatId, threadId, 0, undefined, false);
				await Promise.all([ack, dispatchRichEdit(ctx, msgId, view.md, { noCollapse: true })]);
				return;
			}
			if (data.startsWith("model:set:") || data.startsWith("model:seti:")) {
				let modelVal: string | undefined;
				if (data.startsWith("model:set:")) {
					modelVal = data.slice("model:set:".length);
				} else {
					const idx = Number.parseInt(data.slice("model:seti:".length), 10);
					modelVal = Number.isInteger(idx) ? modelOptionCache.get(key)?.[idx] : undefined;
				}
				if (!modelVal) {
					await ctx
						.answerCallbackQuery({ text: "Model list expired, refresh /model" })
						.catch(() => {});
					return;
				}
				const session = await ensureChatSession(deps, chatId, threadId);
				await applyModelSelection(deps, key, session, modelVal);
				const view = await buildModelView(deps, chatId, threadId, session);
				await Promise.all([
					ctx.answerCallbackQuery({ text: `Model: ${modelVal}` }).catch(() => {}),
					dispatchRichEdit(ctx, msgId, view.md, { noCollapse: true }),
				]);
				return;
			}
			if (data.startsWith("model:effort:")) {
				const level = data.slice("model:effort:".length);
				const session = await ensureChatSession(deps, chatId, threadId);
				const effortOpt = deps.acp
					.getSessionCache(session.sessionId)
					?.configOptions.find((o) => o.id === "thought_level");
				if (!effortOpt) {
					await ctx
						.answerCallbackQuery({
							text: "Effort not configurable for this model",
							show_alert: true,
						})
						.catch(() => {});
					return;
				}
				await deps.acp.setConfigOption(session.sessionId, effortOpt.id, level);
				deps.store.updateSettings(key, deps.config.defaultCwd, { thoughtLevel: level });
				const view = await buildModelView(deps, chatId, threadId, session);
				await Promise.all([
					ctx.answerCallbackQuery({ text: `Effort: ${level}` }).catch(() => {}),
					dispatchRichEdit(ctx, msgId, view.md, { noCollapse: true }),
				]);
				return;
			}
			if (data.startsWith("effort:set:")) {
				const level = data.slice("effort:set:".length);
				const session = await ensureChatSession(deps, chatId, threadId);
				const effortOpt = deps.acp
					.getSessionCache(session.sessionId)
					?.configOptions.find((o) => o.id === "thought_level");
				if (!effortOpt) {
					await ctx
						.answerCallbackQuery({
							text: "Effort not configurable for this model",
							show_alert: true,
						})
						.catch(() => {});
					return;
				}
				await deps.acp.setConfigOption(session.sessionId, effortOpt.id, level);
				deps.store.updateSettings(key, deps.config.defaultCwd, { thoughtLevel: level });
				const view = await buildEffortView(deps, chatId, threadId, session);
				await Promise.all([
					ctx.answerCallbackQuery({ text: `Effort: ${level}` }).catch(() => {}),
					dispatchRichEdit(ctx, msgId, view.md, { noCollapse: true }),
				]);
				return;
			}
			if (data.startsWith("mode:set:")) {
				const modeId = data.slice("mode:set:".length);
				const session = await ensureChatSession(deps, chatId, threadId);
				if (modeId === BYPASS_MODE_ID) {
					const cache = deps.acp.getSessionCache(session.sessionId);
					if (cache?.modes?.availableModes.some((m) => m.id === "auto")) {
						await deps.acp.setMode(session.sessionId, "auto").catch(() => {});
					}
					deps.permissions.setAutoApprove(session.sessionId, true);
				} else {
					await deps.acp.setMode(session.sessionId, modeId);
					deps.permissions.setAutoApprove(session.sessionId, false);
				}
				deps.store.updateSettings(key, deps.config.defaultCwd, { modeId });
				const updatedRecord = deps.store.getOrCreateChatSession(key, deps.config.defaultCwd);
				const view = await buildModeView(deps, chatId, threadId, {
					...session,
					record: updatedRecord,
				});
				await Promise.all([
					ctx.answerCallbackQuery({ text: `Mode: ${modeId}` }).catch(() => {}),
					dispatchRichEdit(ctx, msgId, view.md, { noCollapse: true }),
				]);
				return;
			}
			if (data === "sess:new") {
				const rec = deps.store.getOrCreateChatSession(key, deps.config.defaultCwd);
				if (rec.sessionId) {
					await deps.acp.closeSession(rec.sessionId).catch(() => {});
				}
				await startFreshChatSession({
					deps,
					chatId,
					threadId,
					cwd: rec.cwd,
					additionalDirs: rec.additionalDirs,
				});
				sessionPageCache.delete(key);
				const dash = await buildDashboardView(deps, chatId, threadId, undefined, ctx.from?.id);
				await Promise.all([
					ctx.answerCallbackQuery({ text: "Started new session" }).catch(() => {}),
					dispatchRichEdit(ctx, msgId, dash.md, { noCollapse: true }),
				]);
				return;
			}
			if (data === "sess:fork") {
				const current = await ensureChatSession(deps, chatId, threadId);
				const forked = await deps.acp.forkSession({
					sessionId: current.sessionId,
					cwd: current.cwd,
				});
				deps.store.updateSettings(key, deps.config.defaultCwd, {
					sessionId: forked.sessionId,
					title: current.record.title ? `${current.record.title} (fork)` : null,
				});
				const updatedRec = deps.store.getOrCreateChatSession(key, deps.config.defaultCwd);
				await applyPersistedSettings(deps.acp, forked.sessionId, updatedRec);
				sessionPageCache.delete(key);
				const dash = await buildDashboardView(deps, chatId, threadId, undefined, ctx.from?.id);
				await Promise.all([
					ctx.answerCallbackQuery({ text: `Forked: ${forked.sessionId.slice(0, 8)}` }).catch(() => {}),
					dispatchRichEdit(ctx, msgId, dash.md, { noCollapse: true }),
				]);
				return;
			}
			if (data.startsWith("sess:page:")) {
				const page = Number.parseInt(data.slice("sess:page:".length), 10) || 0;
				const cachedFilter = sessionPageCache.get(key)?.filterQuery;
				const ack = ctx.answerCallbackQuery().catch(() => {});
				const view = await buildSessionsView(deps, chatId, threadId, page, cachedFilter, true);
				await Promise.all([ack, dispatchRichEdit(ctx, msgId, view.md, { noCollapse: true })]);
				return;
			}
			if (data.startsWith("sess:resume:") || data.startsWith("sess:rtok:")) {
				const cached = sessionPageCache.get(key);
				let target: AcpSessionSummary | undefined;
				if (data.startsWith("sess:resume:")) {
					const sidOrIdx = data.slice("sess:resume:".length);
					target = cached?.sessions.find((s) => s.sessionId === sidOrIdx);
					if (!target) {
						const fresh = await deps.acp.listSessions();
						target = fresh.find((s) => s.sessionId === sidOrIdx);
						if (!target && /^\d+$/.test(sidOrIdx)) {
							const idx = Number.parseInt(sidOrIdx, 10);
							target = (cached?.sessions ?? fresh)[idx];
						}
					}
				} else {
					const [, , idxStr, epochStr] = data.split(":");
					const idx = Number.parseInt(idxStr ?? "", 10);
					const epoch = Number.parseInt(epochStr ?? "", 10);
					if (cached && cached.epoch === epoch && Number.isInteger(idx)) {
						target = cached.sessions[idx];
					}
				}
				if (!target) {
					await ctx.answerCallbackQuery({ text: "Session list expired, refresh /sessions" }).catch(() => {});
					return;
				}
				await resumeChatSession({
					deps,
					chatId,
					threadId,
					sessionId: target.sessionId,
					cwd: target.cwd,
					title: target.title ?? null,
				});
				const dash = await buildDashboardView(deps, chatId, threadId, undefined, ctx.from?.id);
				await Promise.all([
					ctx.answerCallbackQuery({ text: "Session resumed" }).catch(() => {}),
					dispatchRichEdit(ctx, msgId, dash.md, { noCollapse: true }),
				]);
				return;
			}
			await ctx.answerCallbackQuery().catch(() => {});
		} catch (err) {
			await ctx
				.answerCallbackQuery({ text: cleanErrorMessage(err, 80), show_alert: true })
				.catch(() => {});
		}
	});

	// All text, slash pass-throughs (e.g. /compact, /plan, /goal, skills), and attachments
	bot.on("message", async (ctx) => {
		const rawText = ctx.message.text?.trim() ?? "";
		if (rawText.startsWith("/")) {
			const cmdToken = rawText.slice(1).split(/[\s@]/)[0]?.toLowerCase() ?? "";
			if (BUILTIN_BOT_COMMANDS.has(cmdToken)) {
				return;
			}
		} else if (rawText && deps.questions) {
			const custom = await deps.questions.tryCaptureCustomAnswer(
				ctx.chat.id,
				getThreadId(ctx),
				rawText,
			);
			if (custom.captured) {
				if (custom.submitText) {
					await runTurn(ctx, deps, { overrideText: custom.submitText });
				}
				return;
			}
		}
		await runTurn(ctx, deps, { overrideText: rawText || undefined });
	});
}
