import { readSessionPrompts, type SessionPromptEntry } from "../../acp/sessions";
import type { AcpSessionSummary } from "../../acp/types";
import { chatKey } from "../../store";
import { setBounded } from "../../utils/bounded-cache";
import { type BotDeps, ensureChatSession } from "../turn";
import {
	clipInlineText,
	escapeCell,
	formatIsoTimestampTag,
	MAX_SESSION_PAGE_CACHE,
	MAX_UNDO_PROMPT_CACHE,
	renderButtonRows,
	type RichBtnSpec,
	type RichButtonRowInput,
	SESSION_PAGE_CACHE_TTL_MS,
	sessionPageCache,
	SESSIONS_PER_PAGE,
	UNDO_CACHE_TTL_MS,
	UNDO_PER_PAGE,
	undoPromptCache,
} from "./shared";

let sessionCacheEpoch = 0;

export async function getUndoPrompts(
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

export async function buildUndoView(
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
	const btnRows: RichButtonRowInput[] = slice.map((p, idx) => {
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
			nav.push({ text: "‹ Prev", data: `undo:page:${safePage - 1}` });
		}
		nav.push({ text: `${safePage + 1}/${totalPages}`, type: "disabled" });
		if (safePage < totalPages - 1) {
			nav.push({ text: "Next ›", data: `undo:page:${safePage + 1}` });
		}
		btnRows.push({ buttons: nav, preserve: true });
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

export function buildUndoConfirmView(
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

export async function buildSessionsView(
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
