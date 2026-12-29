import type { Bot } from "grammy";
import type { Message } from "grammy/types";
import { measureSessionContextUsage, truncateSessionToStep } from "../../acp/sessions";
import type { AcpSessionSummary } from "../../acp/types";
import { resolveContextUsage } from "../../acp/usage";
import { chatKey, normalizeThreadId } from "../../store";
import { dispatchRichEdit } from "../../telegram/commands/rich-reply";
import { getActiveTurn } from "../../telegram/utils/active-turns";
import { cleanErrorMessage } from "../../utils/secret-redactor";
import { BYPASS_MODE_ID } from "../permissions";
import {
	applyPersistedSettings,
	type BotDeps,
	ensureChatSession,
	resumeChatSession,
	runTurn,
	startFreshChatSession,
} from "../turn";
import { handleAccountCallback } from "./account-views";
import {
	buildCommandsView,
	buildDashboardView,
	buildEnvView,
	buildUsageView,
} from "./info-views";
import {
	applyModelSelection,
	buildEffortView,
	buildModeView,
	buildModelView,
} from "./model-views";
import {
	buildSessionsView,
	buildUndoConfirmView,
	buildUndoView,
	getUndoPrompts,
} from "./sessions-undo";
import {
	escapeCell,
	modelOptionCache,
	renderButtonRows,
	sessionPageCache,
	undoPromptCache,
} from "./shared";
import {
	buildContextView,
	handleCompactCommand,
	probeAndRewindContextUsage,
} from "./turn-actions";

export function registerCallbackQueries(bot: Bot, deps: BotDeps): void {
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
			if (data === "menu:account" || data.startsWith("acc:")) {
				await handleAccountCallback(ctx, deps, data, msgId);
				return;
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
			if (data === "menu:usage" || data === "menu:usage:refresh") {
				const force = data === "menu:usage:refresh";
				const ack = ctx.answerCallbackQuery(force ? { text: "Refreshing quota..." } : undefined).catch(() => {});
				const view = await buildUsageView(deps, force);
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
			if (data === "menu:env" || data === "menu:env:refresh") {
				const force = data === "menu:env:refresh";
				const ack = ctx.answerCallbackQuery(force ? { text: "Refreshing env..." } : undefined).catch(() => {});
				const view = await buildEnvView(deps, chatId, threadId, force);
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
}
