import { readdir, stat } from "node:fs/promises";
import { join, relative } from "node:path";
import type { Bot } from "grammy";
import { chatKey } from "../store";
import { dispatchRichReply } from "../telegram/commands/rich-reply";
import { sendLocalFileToTelegram } from "../telegram/utils/send-file";
import { cleanErrorMessage } from "../utils/secret-redactor";
import {
	cancelAllAccountInputs,
	handleAccountCommand,
	hasPendingAccountInput,
	tryCaptureAccountInput,
	warmAgyAuthCaches,
} from "./commands/account-views";
import { registerCallbackQueries } from "./commands/callbacks";
import {
	buildCommandsView,
	buildEnvView,
	buildStartView,
	handleEnvCommand,
	handleStatusCommand,
	handleUsageCommand,
} from "./commands/info-views";
import {
	buildEffortSetView,
	buildEffortView,
	buildModeView,
	buildModelQueryView,
	buildModelView,
} from "./commands/model-views";
import { buildSessionsView, buildUndoView } from "./commands/sessions-undo";
import {
	BOT_MENU_COMMANDS,
	BUILTIN_BOT_COMMANDS,
	escapeCell,
	formatBytesHuman,
	getCommandArgs,
	getThreadId,
	renderButtonRows,
	resolveAllowedDirectory,
	resolveExistingDirectory,
	sessionPageCache,
} from "./commands/shared";
import {
	buildContextView,
	handleCompactCommand,
	handleContextCommand,
	handleSteerCommand,
	handleStopCommand,
} from "./commands/turn-actions";
import {
	applyPersistedSettings,
	type BotDeps,
	ensureChatSession,
	resumeChatSession,
	runTurn,
	startFreshChatSession,
} from "./turn";

export {
	BOT_MENU_COMMANDS,
	BUILTIN_BOT_COMMANDS,
	buildContextView,
	cancelAllAccountInputs,
	handleAccountCommand,
	handleCompactCommand,
	handleContextCommand,
	handleEnvCommand,
	handleStatusCommand,
	handleSteerCommand,
	handleStopCommand,
	handleUsageCommand,
	hasPendingAccountInput,
	warmAgyAuthCaches,
};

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

	bot.command(["account", "accounts", "acc"], async (ctx) => {
		await handleAccountCommand(ctx, deps);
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

	registerCallbackQueries(bot, deps);

	// All text, slash pass-throughs (e.g. /compact, /plan, /goal, skills), and attachments
	bot.on("message", async (ctx) => {
		const rawText = ctx.message.text?.trim() ?? "";
		if (rawText && /^\/cancel(?:@\S+)?$/i.test(rawText)) {
			if (await tryCaptureAccountInput(ctx, deps, rawText)) {
				return;
			}
		}
		if (rawText.startsWith("/")) {
			const cmdToken = rawText.slice(1).split(/[\s@]/)[0]?.toLowerCase() ?? "";
			if (BUILTIN_BOT_COMMANDS.has(cmdToken)) {
				return;
			}
		} else if (rawText) {
			if (await tryCaptureAccountInput(ctx, deps, rawText)) {
				return;
			}
			if (deps.questions) {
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
		}
		await runTurn(ctx, deps, { overrideText: rawText || undefined });
	});
}
