import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Bot } from "grammy";
import type { Update } from "grammy/types";
import type { AcpClient } from "../src/acp/client";
import type { AcpSessionState, AcpSessionUpdate } from "../src/acp/types";
import { createAcpBot, matchAndStripPrefixTrigger } from "../src/bot";
import type { AppConfig } from "../src/config";
import { SessionStore } from "../src/store";

const tempDirs: string[] = [];
const stores: SessionStore[] = [];
const bridgesToStop: Array<{ stop(): void }> = [];

function makeTempDir(prefix: string): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
}

afterAll(() => {
	for (const b of bridgesToStop) b.stop();
	for (const s of stores) s.close();
	for (const d of tempDirs) rmSync(d, { recursive: true, force: true });
});

function createGroupHarness() {
	const root = makeTempDir("acpbot-group-auth-");
	const defaultCwd = join(root, "proj");
	const dataDir = join(root, "data");
	mkdirSync(defaultCwd, { recursive: true });

	const store = new SessionStore(dataDir);
	stores.push(store);

	const prompts: string[] = [];
	const listeners = new Map<string, Set<(u: AcpSessionUpdate) => void>>();
	const fakeAcp = {
		pid: 1234,
		uptimeMs: 1000,
		agentInfo: { name: "fake-agy", version: "1.0" },
		onPermissionRequest() {
			return () => {};
		},
		isSessionAttached() {
			return true;
		},
		getSessionCache() {
			return undefined;
		},
		onSessionUpdate(sessionId: string, fn: (u: AcpSessionUpdate) => void) {
			let set = listeners.get(sessionId);
			if (!set) {
				set = new Set();
				listeners.set(sessionId, set);
			}
			set.add(fn);
			return () => set?.delete(fn);
		},
		async newSession(): Promise<AcpSessionState> {
			return {
				sessionId: "sess-group-1",
				configOptions: [],
			} as unknown as AcpSessionState;
		},
		async resumeSession(): Promise<AcpSessionState> {
			return { sessionId: "sess-group-1", configOptions: [] } as unknown as AcpSessionState;
		},
		async loadSession(): Promise<AcpSessionState> {
			return { sessionId: "sess-group-1", configOptions: [] } as unknown as AcpSessionState;
		},
		async prompt(sessionId: string, blocks: ReadonlyArray<{ type: string; text?: string }>) {
			prompts.push(blocks.map((b) => b.text ?? "").join(""));
			for (const fn of listeners.get(sessionId) ?? []) {
				fn({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "ok" } });
			}
			return { stopReason: "end_turn" };
		},
		cancel() {},
		async closeSession() {},
	};

	const config: AppConfig = {
		telegramBotToken: "123456:TEST_TOKEN",
		allowedUserIds: new Set([42]),
		telegramApiRoot: "https://api.telegram.org",
		defaultCwd,
		agyBin: "agy",
		acpSkipPermissions: true,
		acpSandbox: false,
		dataDir,
	};

	const { bot, mcpBridge } = createAcpBot(config, store, fakeAcp as unknown as AcpClient);
	bridgesToStop.push(mcpBridge);

	bot.botInfo = {
		id: 999,
		is_bot: true,
		first_name: "acpbot",
		username: "acpbot_test",
		can_join_groups: true,
		can_read_all_group_messages: true,
		supports_inline_queries: false,
		can_connect_to_business: false,
		has_main_web_app: false,
	} as unknown as Bot["botInfo"];

	const apiCalls: Array<{ method: string; payload: Record<string, unknown> }> = [];
	bot.api.config.use(async (_prev, method, payload) => {
		apiCalls.push({ method, payload: payload as Record<string, unknown> });
		if (method === "sendMessage" || method === "editMessageText" || method === "sendRichMessage") {
			return {
				ok: true,
				result: {
					message_id: 500 + apiCalls.length,
					date: Math.floor(Date.now() / 1000),
					chat: { id: -1003994824667, type: "supergroup", title: "Dev" },
					text: "ok",
				},
			} as never;
		}
		return { ok: true, result: true } as never;
	});

	let nextUpdate = 1;
	async function sendGroupMessage(params: {
		fromId: number;
		text: string;
		replyTo?: { message_id: number; fromId: number; isBot: boolean; text?: string };
		isTopicMessage?: boolean;
		threadId?: number;
		isForum?: boolean;
	}) {
		const id = nextUpdate++;
		const update: Update = {
			update_id: id,
			message: {
				message_id: 100 + id,
				date: Math.floor(Date.now() / 1000),
				chat: {
					id: -1003994824667,
					type: "supergroup",
					title: "Dev",
					...(params.isForum ? { is_forum: true } : {}),
				},
				from: { id: params.fromId, is_bot: false, first_name: `U${params.fromId}` },
				text: params.text,
				...(params.threadId !== undefined ? { message_thread_id: params.threadId } : {}),
				...(params.isTopicMessage !== undefined ? { is_topic_message: params.isTopicMessage } : {}),
				...(params.replyTo
					? {
							reply_to_message: {
								message_id: params.replyTo.message_id,
								date: Math.floor(Date.now() / 1000),
								chat: { id: -1003994824667, type: "supergroup", title: "Dev" },
								from: {
									id: params.replyTo.fromId,
									is_bot: params.replyTo.isBot,
									first_name: params.replyTo.isBot ? "acpbot" : "Other",
								},
								text: params.replyTo.text ?? "prev",
								reply_to_message: undefined,
							},
						}
					: {}),
			},
		};
		await bot.handleUpdate(update);
	}

	async function sendPrivateMessage(fromId: number, text: string) {
		const id = nextUpdate++;
		const update: Update = {
			update_id: id,
			message: {
				message_id: 200 + id,
				date: Math.floor(Date.now() / 1000),
				chat: { id: fromId, type: "private", first_name: "Owner" },
				from: { id: fromId, is_bot: false, first_name: "Owner" },
				text,
			},
		};
		await bot.handleUpdate(update);
	}

	return { prompts, apiCalls, store, sendGroupMessage, sendPrivateMessage };
}

describe("group auth reply-chain and trigger word gating", () => {
	test("matchAndStripPrefixTrigger matches acp case-insensitively with word boundaries", () => {
		expect(matchAndStripPrefixTrigger("acp fix this")).toEqual({ matched: true, stripped: "fix this" });
		expect(matchAndStripPrefixTrigger("ACP: status")).toEqual({ matched: true, stripped: "status" });
		expect(matchAndStripPrefixTrigger("Acp, run tests")).toEqual({ matched: true, stripped: "run tests" });
		expect(matchAndStripPrefixTrigger("acp")).toEqual({ matched: true, stripped: "" });
		expect(matchAndStripPrefixTrigger("acpbot hello")).toEqual({ matched: false, stripped: "acpbot hello" });
		expect(matchAndStripPrefixTrigger("hello acp")).toEqual({ matched: false, stripped: "hello acp" });
	});

	test("blocks unauthorized reply chain and only activates on direct valid triggers", async () => {
		const h = createGroupHarness();

		// 1. Unauthorized user replies to bot message -> ignored
		await h.sendGroupMessage({
			fromId: 777,
			text: "hi bot",
			replyTo: { message_id: 10, fromId: 999, isBot: true },
		});
		expect(h.prompts).toHaveLength(0);

		// 2. Authorized user replies to unauthorized user's message -> IGNORED (bug fix)
		await h.sendGroupMessage({
			fromId: 42,
			text: "what do you think?",
			replyTo: { message_id: 11, fromId: 777, isBot: false },
		});
		expect(h.prompts).toHaveLength(0);
		expect(h.apiCalls).toHaveLength(0);

		// 3. Plain group chat message from authorized user -> ignored
		await h.sendGroupMessage({ fromId: 42, text: "normal chat" });
		expect(h.prompts).toHaveLength(0);

		// 4. Non-boundary word starting with acp -> ignored
		await h.sendGroupMessage({ fromId: 42, text: "acpbot is cool" });
		expect(h.prompts).toHaveLength(0);

		// 5. Command targeting another bot -> ignored
		await h.sendGroupMessage({ fromId: 42, text: "/status@other_bot" });
		expect(h.prompts).toHaveLength(0);

		// 6. Bare trigger without reply -> sends rich hint, does NOT run turn
		await h.sendGroupMessage({ fromId: 42, text: "acp" });
		expect(h.prompts).toHaveLength(0);
		expect(
			h.apiCalls.some((c) => c.method === "sendRichMessage" || c.method === "sendMessage"),
		).toBe(true);

		// 7. Direct reply to bot -> allowed
		await h.sendGroupMessage({
			fromId: 42,
			text: "follow up",
			replyTo: { message_id: 10, fromId: 999, isBot: true },
		});
		expect(h.prompts).toHaveLength(1);
		expect(h.prompts[0]).toContain("follow up");

		// 8. Trigger word (case-insensitive) -> allowed and stripped
		await h.sendGroupMessage({ fromId: 42, text: "ACP: check logs" });
		expect(h.prompts).toHaveLength(2);
		expect(h.prompts[1]).toBe("check logs");

		// 9. Bot @mention -> allowed and stripped
		await h.sendGroupMessage({ fromId: 42, text: "@acpbot_test run build" });
		expect(h.prompts).toHaveLength(3);
		expect(h.prompts[2]).toBe("run build");

		// 10. Authorized user replying to unauthorized user WITH explicit `acp` trigger -> allowed
		await h.sendGroupMessage({
			fromId: 42,
			text: "acp summarize this",
			replyTo: { message_id: 11, fromId: 777, isBot: false, text: "raw note" },
		});
		expect(h.prompts).toHaveLength(4);
		expect(h.prompts[3]).toContain("summarize this");
		expect(h.prompts[3]).not.toMatch(/^acp\b/im);

		// 11. Private chat without trigger -> allowed
		await h.sendPrivateMessage(42, "direct private message");
		expect(h.prompts).toHaveLength(5);
		expect(h.prompts[4]).toBe("direct private message");
	});
});
