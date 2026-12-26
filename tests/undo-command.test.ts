import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Bot } from "grammy";
import type { AcpClient } from "../src/acp/client";
import { readSessionPrompts, truncateSessionToStep } from "../src/acp/sessions";
import { registerCommandsAndCallbacks } from "../src/handlers/commands";
import type { PermissionBroker } from "../src/handlers/permissions";
import type { BotDeps } from "../src/handlers/turn";
import type { TelegramMcpBridge } from "../src/mcp/telegram-bridge";
import { chatKey, SessionStore } from "../src/store";

function seedFakeConversation(root: string, sid: string, promptCount: number): void {
	const convDir = join(root, "conversations");
	const logDir = join(root, "brain", sid, ".system_generated", "logs");
	mkdirSync(convDir, { recursive: true });
	mkdirSync(logDir, { recursive: true });

	const convDb = new Database(join(convDir, `${sid}.db`));
	convDb.exec(
		"CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER NOT NULL DEFAULT 0, status INTEGER NOT NULL DEFAULT 0);",
	);
	const lines: string[] = [];
	for (let i = 0; i < promptCount; i++) {
		const userIdx = i * 2;
		const replyIdx = userIdx + 1;
		convDb.run("INSERT INTO steps (idx, step_type, status) VALUES (?, 14, 3)", [userIdx]);
		convDb.run("INSERT INTO steps (idx, step_type, status) VALUES (?, 15, 3)", [replyIdx]);
		lines.push(
			JSON.stringify({
				step_index: userIdx,
				source: "USER_EXPLICIT",
				type: "USER_INPUT",
				created_at: `2026-12-25T10:0${i}:00Z`,
				content: `<USER_REQUEST>\nPrompt number ${i + 1} for testing\n</USER_REQUEST>`,
			}),
		);
		lines.push(
			JSON.stringify({
				step_index: replyIdx,
				source: "MODEL",
				type: "PLANNER_RESPONSE",
				content: `Reply ${i + 1}`,
			}),
		);
	}
	convDb.close();
	writeFileSync(join(logDir, "transcript.jsonl"), `${lines.join("\n")}\n`, "utf8");
	writeFileSync(join(logDir, "transcript_full.jsonl"), `${lines.join("\n")}\n`, "utf8");

	const sumDb = new Database(join(root, "conversation_summaries.db"));
	sumDb.exec(
		"CREATE TABLE IF NOT EXISTS conversation_summaries (conversation_id TEXT PRIMARY KEY, step_count INTEGER NOT NULL DEFAULT 0, last_user_input_step_index INTEGER NOT NULL DEFAULT -1);",
	);
	sumDb.run(
		"INSERT OR REPLACE INTO conversation_summaries (conversation_id, step_count, last_user_input_step_index) VALUES (?, ?, ?)",
		[sid, promptCount * 2, (promptCount - 1) * 2],
	);
	sumDb.close();
}

describe("/undo prompt history reader, SQLite rewind, and menu", () => {
	test("readSessionPrompts extracts USER_REQUEST prompts newest-first and blocks traversal", () => {
		const root = mkdtempSync(join(tmpdir(), "acpbot-undo-"));
		try {
			const sid = "sess-undo-123";
			seedFakeConversation(root, sid, 2);

			const prompts = readSessionPrompts(sid, root);
			expect(prompts.length).toBe(2);
			expect(prompts[0]?.text).toBe("Prompt number 2 for testing");
			expect(prompts[0]?.stepIndex).toBe(2);
			expect(prompts[1]?.text).toBe("Prompt number 1 for testing");
			expect(prompts[1]?.stepIndex).toBe(0);

			// Path traversal rejected
			expect(readSessionPrompts("../evil", root)).toEqual([]);
			expect(truncateSessionToStep("../evil", 0, root).ok).toBe(false);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	test("truncateSessionToStep deletes steps >= cutIdx and syncs transcripts + summary DB", () => {
		const root = mkdtempSync(join(tmpdir(), "acpbot-undo-trunc-"));
		try {
			const sid = "sess-trunc-1";
			seedFakeConversation(root, sid, 3);

			// Cut at prompt #2 (step 2) -> keeps prompt #1 (steps 0, 1) and wipes steps 2..5
			const res = truncateSessionToStep(sid, 2, root);
			expect(res.ok).toBe(true);
			expect(res.deletedSteps).toBe(4);
			expect(res.remainingSteps).toBe(2);
			expect(res.transcriptLinesKept).toBe(2);

			const promptsAfter = readSessionPrompts(sid, root);
			expect(promptsAfter.length).toBe(1);
			expect(promptsAfter[0]?.text).toBe("Prompt number 1 for testing");

			const fullPath = join(root, "brain", sid, ".system_generated", "logs", "transcript_full.jsonl");
			const fullLines = readFileSync(fullPath, "utf8").trim().split("\n");
			expect(fullLines.length).toBe(2);

			const sumDb = new Database(join(root, "conversation_summaries.db"));
			const row = sumDb
				.query("SELECT step_count, last_user_input_step_index FROM conversation_summaries WHERE conversation_id = ?")
				.get(sid) as { step_count: number; last_user_input_step_index: number };
			sumDb.close();
			expect(row).toEqual({ step_count: 2, last_user_input_step_index: 0 });
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	test("/undo renders 5 prompts per page, rewinds conversation DB in place, and resumes same session", async () => {
		const root = mkdtempSync(join(tmpdir(), "acpbot-undo-ui-"));
		const dataDir = join(root, "data");
		const cwd = join(root, "proj");
		const sid = "sess-undo-ui";
		mkdirSync(dataDir, { recursive: true });
		mkdirSync(cwd, { recursive: true });
		seedFakeConversation(root, sid, 7);

		const store = new SessionStore(dataDir);
		const prevAppData = process.env.AGY_APP_DATA_DIR;
		try {
			process.env.AGY_APP_DATA_DIR = root;
			store.upsertChatSession(chatKey(1001), { sessionId: sid, cwd });
			const calls: Array<{ method: string; payload: Record<string, unknown> }> = [];
			const acpCalls: string[] = [];
			const bot = new Bot("123:TEST", {
				botInfo: {
					id: 1,
					is_bot: true,
					first_name: "acpbot",
					username: "acpbot",
					can_join_groups: true,
					can_read_all_group_messages: true,
					supports_inline_queries: false,
				} as never,
			});
			bot.api.config.use(async (_prev, method, payload) => {
				calls.push({ method, payload: payload as Record<string, unknown> });
				return {
					ok: true,
					result: {
						message_id: 500 + calls.length,
						date: Math.floor(Date.now() / 1000),
						chat: { id: 1001, type: "private", first_name: "A" },
						text: "ok",
					},
				} as never;
			});

			const acp = {
				isSessionAttached: () => true,
				getSessionCache: () => ({
					sessionId: sid,
					configOptions: [],
					availableCommands: [],
				}),
				closeSession: async (id: string) => {
					acpCalls.push(`close:${id}`);
				},
				resumeSession: async (params: { sessionId: string }) => {
					acpCalls.push(`resume:${params.sessionId}`);
					return { sessionId: params.sessionId, configOptions: [], availableCommands: [] };
				},
				newSession: async () => {
					acpCalls.push("new");
					return { sessionId: "sess-fresh-99", configOptions: [], availableCommands: [] };
				},
			} as unknown as AcpClient;

			const deps: BotDeps = {
				config: {
					telegramBotToken: "123:TEST",
					allowedUserIds: new Set([42]),
					telegramApiRoot: "https://api.telegram.org",
					defaultCwd: cwd,
					agyBin: "agy",
					acpSkipPermissions: true,
					acpSandbox: false,
					dataDir,
				},
				store,
				acp,
				permissions: {
					bindSession() {},
					unbindSession() {},
					cancelForSession() {},
					setAutoApprove() {},
				} as unknown as PermissionBroker,
				mcpBridge: {
					registerTarget() {},
					getServerSpec: () => ({ type: "http", name: "telegram", url: "http://127.0.0.1:0", headers: [] }),
				} as unknown as TelegramMcpBridge,
			};

			registerCommandsAndCallbacks(bot, deps);
			const now = Math.floor(Date.now() / 1000);
			await bot.handleUpdate({
				update_id: 1,
				message: {
					message_id: 1,
					date: now,
					chat: { id: 1001, type: "private", first_name: "A" },
					from: { id: 42, is_bot: false, first_name: "A" },
					text: "/undo",
					entities: [{ offset: 0, length: 5, type: "bot_command" }],
				},
			});

			const firstMd = String(
				(calls.at(-1)?.payload.rich_message as { markdown?: string } | undefined)?.markdown ?? "",
			);
			expect(firstMd).toContain("| # | Prompt | When |");
			expect(firstMd).toContain("Prompt number 7");
			expect(firstMd).toContain("Prompt number 3");
			expect(firstMd).not.toContain("Prompt number 2");
			const pickRows =
				firstMd.match(/<tg-button-row><tg-button[^>]*data="undo:pick:\d+"[^>]*>[^<]+<\/tg-button><\/tg-button-row>/g) ?? [];
			expect(pickRows.length).toBe(5);
			expect(firstMd).toContain('data="undo:page:1"');

			// Go to page 2 -> shows prompts 2 & 1
			await bot.handleUpdate({
				update_id: 2,
				callback_query: {
					id: "cb1",
					from: { id: 42, is_bot: false, first_name: "A" },
					chat_instance: "x",
					data: "undo:page:1",
					message: {
						message_id: 501,
						date: now,
						chat: { id: 1001, type: "private", first_name: "A" },
						text: "menu",
					},
				},
			});
			const page2Md = String(
				(calls.at(-1)?.payload.rich_message as { markdown?: string } | undefined)?.markdown ?? "",
			);
			expect(page2Md).toContain("Prompt number 2");
			expect(page2Md).toContain("Prompt number 1");
			expect(page2Md).toContain("2/2");

			// Pick prompt #6 (globalIdx=1, newest-first -> wipes prompts 7 & 6, keeps 1..5!)
			await bot.handleUpdate({
				update_id: 3,
				callback_query: {
					id: "cb2",
					from: { id: 42, is_bot: false, first_name: "A" },
					chat_instance: "x",
					data: "undo:pick:1",
					message: {
						message_id: 501,
						date: now,
						chat: { id: 1001, type: "private", first_name: "A" },
						text: "menu",
					},
				},
			});
			const confirmMd = String(
				(calls.at(-1)?.payload.rich_message as { markdown?: string } | undefined)?.markdown ?? "",
			);
			expect(confirmMd).toContain("Confirm Undo");
			expect(confirmMd).toMatch(/(?:\*\*5\*\*|<b>5<\/b>) earlier kept/);
			expect(confirmMd).toContain('data="undo:confirm:1"');
			expect(confirmMd).toContain('type="copy_text"');

			// Confirm undo -> closes session, truncates DB in place, resumes SAME session ID!
			await bot.handleUpdate({
				update_id: 4,
				callback_query: {
					id: "cb3",
					from: { id: 42, is_bot: false, first_name: "A" },
					chat_instance: "x",
					data: "undo:confirm:1",
					message: {
						message_id: 501,
						date: now,
						chat: { id: 1001, type: "private", first_name: "A" },
						text: "menu",
					},
				},
			});
			expect(acpCalls).toContain(`close:${sid}`);
			expect(acpCalls).toContain(`resume:${sid}`);
			expect(acpCalls).not.toContain("new");
			expect(store.getChatSession(chatKey(1001))?.sessionId).toBe(sid);
			const remainingPrompts = readSessionPrompts(sid, root);
			expect(remainingPrompts.length).toBe(5);
			expect(remainingPrompts[0]?.text).toBe("Prompt number 5 for testing");
		} finally {
			if (prevAppData === undefined) delete process.env.AGY_APP_DATA_DIR;
			else process.env.AGY_APP_DATA_DIR = prevAppData;
			store.close();
			rmSync(root, { recursive: true, force: true });
		}
	});
});
