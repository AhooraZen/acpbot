import type { Context } from "grammy";
import type { Message } from "grammy/types";
import { measureSessionContextUsage, truncateSessionToStep } from "../../acp/sessions";
import { formatTokenCount, resolveContextUsage } from "../../acp/usage";
import { chatKey } from "../../store";
import { dispatchRichReply } from "../../telegram/commands/rich-reply";
import {
	abortActiveTurn,
	cleanupTurnArtifacts,
	getActiveTurn,
} from "../../telegram/utils/active-turns";
import { renderProgressBar } from "../../telegram/utils/formatter/persian";
import { sendRichMessage } from "../../telegram/utils/rich-dispatch";
import { cleanErrorMessage } from "../../utils/secret-redactor";
import { type BotDeps, ensureChatSession, resumeChatSession, runTurn } from "../turn";
import {
	escapeCell,
	getThreadId,
	renderButtonRows,
	type RichBtnSpec,
	sanitizeFooterText,
} from "./shared";

export async function probeAndRewindContextUsage(params: {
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
		buttons.splice(
			0,
			buttons.length,
			[
				{ text: "Exact Probe", data: "ctx:probe", style: "success" },
				{ text: "Re-measure", data: "menu:context", style: "primary" },
			],
			[
				{ text: "Compact", data: "menu:compact" },
				{ text: "Status", data: "menu:status" },
			],
		);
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

export const STEER_USAGE_MD = [
	"### Steer Active Turn",
	"",
	"Usage: `/steer <new instruction>` (or `/s <new instruction>`)",
	"",
	"<aside>Redirects a running turn in the same session without manually clicking Stop first. If nothing is running, runs immediately.<cite>acpbot</cite></aside>",
].join("\n");

export const STEER_NOTICE_MD = "<aside>Steering active turn…<cite>acpbot</cite></aside>";

export function hasDirectMessageMedia(msg: Message): boolean {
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

export function getSteerInstruction(ctx: Context): { hasInput: boolean; overrideText: string } {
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
