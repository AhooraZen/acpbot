import { chatKey } from "../../store";
import { setBounded } from "../../utils/bounded-cache";
import { BYPASS_MODE_ID } from "../permissions";
import {
	type ActiveSessionHandle,
	applyThoughtLevelWithFallback,
	type BotDeps,
	ensureChatSession,
	formatModelWithEffort,
} from "../turn";
import {
	escapeCell,
	MAX_MODEL_OPTION_CACHE,
	modelOptionCache,
	renderButtonRows,
	type RichBtnSpec,
	sanitizeFooterText,
} from "./shared";

export const DEFAULT_EFFORT_OPTIONS = [
	{ value: "low", name: "Low" },
	{ value: "medium", name: "Medium" },
	{ value: "high", name: "High" },
	{ value: "xhigh", name: "Extra" },
] as const;

export function getModelOptions(
	cache: ReturnType<BotDeps["acp"]["getSessionCache"]>,
): Array<{ value: string; label: string }> {
	const modelOpt = cache?.configOptions.find((o) => o.id === "model");
	return (
		modelOpt?.options.map((o) => ({ value: o.value, label: o.name })) ??
		cache?.models?.availableModels.map((m) => ({ value: m.modelId, label: m.name })) ??
		[]
	);
}

export function getEffortOptions(
	cache: ReturnType<BotDeps["acp"]["getSessionCache"]>,
): Array<{ value: string; name: string }> {
	const effortOpt = cache?.configOptions.find((o) => o.id === "thought_level");
	if (effortOpt) return effortOpt.options;
	if (cache?.configOptions && cache.configOptions.length > 0) return [];
	return [...DEFAULT_EFFORT_OPTIONS];
}

export function resolveCurrentModelInfo(
	cache: ReturnType<BotDeps["acp"]["getSessionCache"]>,
	fallbackModelId?: string | null,
): { value: string; label: string } {
	const modelOpt = cache?.configOptions.find((o) => o.id === "model");
	const value = modelOpt?.currentValue ?? cache?.models?.currentModelId ?? fallbackModelId ?? "";
	const options = getModelOptions(cache);
	const label = options.find((o) => o.value === value)?.label ?? (value || "unknown");
	return { value, label };
}

export function formatEffortDisplayName(raw: string): string {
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

export function modelCallbackData(value: string, idx: number): string {
	const directData = `model:set:${value}`;
	return Buffer.byteLength(directData, "utf8") <= 64 ? directData : `model:seti:${idx}`;
}

export async function applyModelSelection(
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

export async function buildModelView(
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

export async function buildModelQueryView(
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

export async function buildEffortView(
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

export async function buildEffortSetView(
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

export async function buildModeView(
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
