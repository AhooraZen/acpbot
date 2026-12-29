import type { Context } from "grammy";
import { measureSessionContextUsage } from "../../acp/sessions";
import { fetchAgyEnvironment, fetchAgyUsage, resolveContextUsage } from "../../acp/usage";
import { chatKey } from "../../store";
import { dispatchRichReply } from "../../telegram/commands/rich-reply";
import { getActiveTurn } from "../../telegram/utils/active-turns";
import { renderProgressBar } from "../../telegram/utils/formatter/persian";
import { cleanErrorMessage } from "../../utils/secret-redactor";
import { type BotDeps, ensureChatSession } from "../turn";
import {
	COMMANDS_PER_PAGE,
	escapeCell,
	formatDurationUptime,
	formatIsoTimestampTag,
	getThreadId,
	redactProxyUrl,
	renderButtonRows,
	renderInlineButtons,
	type RichBtnSpec,
	sanitizeFooterText,
} from "./shared";

export async function buildDashboardView(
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

	const stopRow = activeTurn
		? renderButtonRows([[{ text: "Stop Active Turn", data: "turn:stop", style: "danger" }]])
		: "";
	const actionChips = renderInlineButtons([
		{ text: "Model", data: "menu:model", style: "primary" },
		{ text: "Effort", data: "menu:effort" },
		{ text: "Mode", data: "menu:mode" },
		{ text: "Usage", data: "menu:usage" },
		{ text: "Context", data: "menu:context" },
		{ text: "Compact", data: "menu:compact" },
		{ text: "Sessions", data: "menu:sessions" },
		{ text: "New Session", data: "sess:new", style: "success" },
		{ text: "Accounts", data: "menu:account" },
		{ text: "Env", data: "menu:env" },
		{ text: "Commands", data: "menu:commands" },
		...(rec.sessionId
			? [
					{
						text: "Copy Resume",
						type: "copy_text" as const,
						copyText: `agy -r ${rec.sessionId}`,
					},
				]
			: []),
	]);
	const navLinks = renderButtonRows([
		{
			align: "center",
			buttons: [
				{ text: "↻ Refresh", data: "menu:status", style: "link" },
				...(rec.sessionId ? [{ text: "Fork Session", data: "sess:fork", style: "link" as const }] : []),
			],
		},
	]);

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
		...(stopRow ? ["", stopRow] : []),
		"",
		actionChips,
		"",
		navLinks,
	].join("\n");
	return { md };
}

export async function buildUsageView(deps: BotDeps, forceRefresh = false) {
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

	const buttons = [
		renderInlineButtons([
			{ text: "↻ Refresh", data: "menu:usage:refresh", style: "primary" },
			{ text: "Accounts", data: "menu:account" },
			{ text: "Model", data: "menu:model" },
			{ text: "Env", data: "menu:env" },
		]),
		"",
		renderButtonRows([
			{
				align: "center",
				buttons: [{ text: "← Back", data: "menu:status", style: "link" }],
			},
		]),
	].join("\n");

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

export async function buildEnvView(deps: BotDeps, chatId: number, threadId?: number, forceRefresh = false) {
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

	const buttons = [
		renderInlineButtons([
			{ text: "↻ Refresh", data: "menu:env:refresh", style: "primary" },
			{ text: "Commands", data: "menu:commands" },
			{ text: "Usage", data: "menu:usage" },
		]),
		"",
		renderButtonRows([
			{
				align: "center",
				buttons: [{ text: "← Back", data: "menu:status", style: "link" }],
			},
		]),
	].join("\n");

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

export async function buildCommandsView(deps: BotDeps, chatId: number, threadId: number | undefined, page: number) {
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

export function buildStartView(): { md: string } {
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
		"- `/account` — switch & manage Antigravity accounts (agy-auth)",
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
				{ text: "Accounts", data: "menu:account" },
				{ text: "New Session", data: "sess:new", style: "success" },
			],
		]),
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

export async function handleEnvCommand(ctx: Context, deps: BotDeps): Promise<void> {
	const chatId = ctx.chat?.id;
	if (!chatId) return;
	const view = await buildEnvView(deps, chatId, getThreadId(ctx), false);
	await dispatchRichReply(ctx, view.md, { noCollapse: true });
}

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
