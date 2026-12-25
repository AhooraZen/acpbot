import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Bot } from "grammy";
import type { AcpClient } from "../src/acp/client";
import { readSessionPrompts } from "../src/acp/sessions";
import { registerCommandsAndCallbacks } from "../src/handlers/commands";
import type { PermissionBroker } from "../src/handlers/permissions";
import type { BotDeps } from "../src/handlers/turn";
import type { TelegramMcpBridge } from "../src/mcp/telegram-bridge";
import { chatKey, SessionStore } from "../src/store";

describe("/undo prompt history reader and menu", () => {
	test("readSessionPrompts extracts USER_REQUEST prompts newest-first and blocks traversal", () => {
		const root = mkdtempSync(join(tmpdir(), "acpbot-undo-"));
		try {
			const sid = "sess-undo-123";
			const logDir = join(root, "brain", sid, ".system_generated", "logs");
			mkdirSync(logDir, { recursive: true });
			const lines = [
				JSON.stringify({
					step_index: 0,
					source: "USER_EXPLICIT",
					type: "USER_INPUT",
					created_at: "2026-12-25T10:00:00Z",
					content: "<USER_REQUEST>\nFirst prompt\n</USER_REQUEST>\n<ADDITIONAL_METADATA>ignored</ADDITIONAL_METADATA>",
				}),
				JSON.stringify({ step_index: 1, type: "PLANNER_RESPONSE", content: "hi" }),
				JSON.stringify({
					step_index: 2,
					source: "USER_EXPLICIT",
					type: "USER_INPUT",
					created_at: "2026-12-25T10:05:00Z",
					content: "<USER_REQUEST>\nSecond prompt with details\n</USER_REQUEST>",
				}),
			];
			writeFileSync(join(logDir, "transcript.jsonl"), lines.join("\n"), "utf8");

			const prompts = readSessionPrompts(sid, root);
			expect(prompts.length).toBe(2);
			expect(prompts[0]?.text).toBe("Second prompt with details");
			expect(prompts[0]?.stepIndex).toBe(2);
			expect(prompts[1]?.text).toBe("First prompt");
			expect(prompts[1]?.stepIndex).toBe(0);

			// Path traversal rejected
			expect(readSessionPrompts("../evil", root)).toEqual([]);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	test("/undo renders 5 prompts per page in GFM table with 1 button per row and confirms undo", async () => {
		const root = mkdtempSync(join(tmpdir(), "acpbot-undo-ui-"));
		const dataDir = join(root, "data");
		const cwd = join(root, "proj");
		const sid = "sess-undo-ui";
		mkdirSync(dataDir, { recursive: true });
		mkdirSync(cwd, { recursive: true });
		const logDir = join(root, "brain", sid, ".system_generated", "logs");
		mkdirSync(logDir, { recursive: true });

		const entries = Array.from({ length: 7 }, (_, i) =>
			JSON.stringify({
				step_index: i * 2,
				source: "USER_EXPLICIT",
				type: "USER_INPUT",
				created_at: `2026-12-25T10:0${i}:00Z`,
				content: `<USER_REQUEST>\nPrompt number ${i + 1} for testing\n</USER_REQUEST>`,
			}),
		);
		writeFileSync(join(logDir, "transcript.jsonl"), entries.join("\n"), "utf8");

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
			// 5 prompt buttons, one per row
			const pickRows = firstMd.match(/<tg-button-row><tg-button[^>]*data="undo:pick:\d+"[^>]*>[^<]+<\/tg-button><\/tg-button-row>/g) ?? [];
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

			// Pick prompt #2 -> confirm card with danger Undo + copy_text button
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
			expect(confirmMd).toContain('data="undo:confirm:1"');
			expect(confirmMd).toContain('type="copy_text"');

			// Confirm undo -> closes old session, starts fresh session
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
			expect(acpCalls).toContain("new");
			expect(store.getChatSession(chatKey(1001))?.sessionId).toBe("sess-fresh-99");
		} finally {
			if (prevAppData === undefined) delete process.env.AGY_APP_DATA_DIR;
			else process.env.AGY_APP_DATA_DIR = prevAppData;
			store.close();
			rmSync(root, { recursive: true, force: true });
		}
	});
});
