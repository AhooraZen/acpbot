import { afterAll, afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Bot } from "grammy";
import type { Update } from "grammy/types";
import type { AcpClient } from "../src/acp/client";
import type { AcpPromptResult, AcpSessionState, AcpSessionUpdate } from "../src/acp/types";
import { createAcpBot } from "../src/bot";
import type { AppConfig } from "../src/config";
import { BOT_MENU_COMMANDS, BUILTIN_BOT_COMMANDS } from "../src/handlers/commands";
import { SessionStore } from "../src/store";
import { _resetActiveTurnsForTesting, hasActiveTurn } from "../src/telegram/utils/active-turns";

const tempDirs: string[] = [];
const stores: SessionStore[] = [];
const bridgesToStop: Array<{ stop(): void }> = [];

function makeTempDir(prefix: string): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
}

afterEach(() => {
	_resetActiveTurnsForTesting();
});

afterAll(() => {
	for (const b of bridgesToStop) b.stop();
	for (const s of stores) s.close();
	for (const d of tempDirs) rmSync(d, { recursive: true, force: true });
});

interface RecordedPrompt {
	readonly sessionId: string;
	readonly text: string;
}

interface ApiCall {
	readonly method: string;
	readonly payload: Record<string, unknown>;
}

function extractCallText(call: ApiCall): string {
	const rich = call.payload.rich_message as
		| { markdown?: string; html?: string }
		| undefined;
	if (rich?.markdown) return rich.markdown;
	if (rich?.html) return rich.html;
	if (typeof call.payload.text === "string") return call.payload.text;
	return "";
}

function createSteerHarness(options?: {
	chunkBeforeBlock?: string;
	blockFirstPrompt?: boolean;
}) {
	const root = makeTempDir("acpbot-steer-");
	const defaultCwd = join(root, "proj");
	const dataDir = join(root, "data");
	mkdirSync(defaultCwd, { recursive: true });

	const store = new SessionStore(dataDir);
	stores.push(store);

	const prompts: RecordedPrompt[] = [];
	const cancels: string[] = [];
	const listeners = new Map<string, Set<(u: AcpSessionUpdate) => void>>();
	let firstPromptStartedResolve: (() => void) | null = null;
	const firstPromptStarted = new Promise<void>((resolve) => {
		firstPromptStartedResolve = resolve;
	});
	let abortObservedOnFirstPrompt: unknown;

	const emitUpdate = (sessionId: string, update: AcpSessionUpdate) => {
		for (const fn of listeners.get(sessionId) ?? []) {
			fn(update);
		}
	};

	const fakeAcp = {
		pid: 4321,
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
				sessionId: "sess-steer-1",
				configOptions: [],
			} as unknown as AcpSessionState;
		},
		async resumeSession(): Promise<AcpSessionState> {
			return { sessionId: "sess-steer-1", configOptions: [] } as unknown as AcpSessionState;
		},
		async loadSession(): Promise<AcpSessionState> {
			return { sessionId: "sess-steer-1", configOptions: [] } as unknown as AcpSessionState;
		},
		async prompt(
			sessionId: string,
			blocks: ReadonlyArray<{ type: string; text?: string }>,
			signal?: AbortSignal,
		): Promise<AcpPromptResult> {
			const promptIndex = prompts.length;
			const text = blocks.map((b) => b.text ?? "").join("");
			prompts.push({ sessionId, text });

			if (promptIndex === 0 && options?.blockFirstPrompt) {
				if (options.chunkBeforeBlock) {
					emitUpdate(sessionId, {
						sessionUpdate: "agent_message_chunk",
						content: { type: "text", text: options.chunkBeforeBlock },
					});
				}
				firstPromptStartedResolve?.();
				return new Promise<AcpPromptResult>((resolve, reject) => {
					const onAbort = () => {
						abortObservedOnFirstPrompt = signal?.reason;
						reject(new Error("Prompt cancelled"));
					};
					if (signal?.aborted) {
						onAbort();
						return;
					}
					signal?.addEventListener("abort", onAbort, { once: true });
					// Keep alive only if not aborted (safety timeout so tests never hang)
					const safety = setTimeout(() => {
						signal?.removeEventListener("abort", onAbort);
						resolve({ stopReason: "end_turn" });
					}, 3000);
					safety.unref?.();
				});
			}

			emitUpdate(sessionId, {
				sessionUpdate: "agent_message_chunk",
				content: { type: "text", text: `Done: ${text}` },
			});
			return { stopReason: "end_turn" };
		},
		cancel(sessionId: string) {
			cancels.push(sessionId);
		},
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

	const { bot, mcpBridge, permissions } = createAcpBot(
		config,
		store,
		fakeAcp as unknown as AcpClient,
	);
	bridgesToStop.push(mcpBridge);

	const cancelledPermissionSessions: string[] = [];
	const origCancelForSession = permissions.cancelForSession.bind(permissions);
	permissions.cancelForSession = (sessionId: string) => {
		cancelledPermissionSessions.push(sessionId);
		origCancelForSession(sessionId);
	};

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

	const apiCalls: ApiCall[] = [];
	bot.api.config.use(async (_prev, method, payload) => {
		apiCalls.push({ method, payload: payload as Record<string, unknown> });
		if (
			method === "sendMessage" ||
			method === "editMessageText" ||
			method === "sendRichMessage"
		) {
			const chatId = (payload as { chat_id?: number }).chat_id ?? 42;
			return {
				ok: true,
				result: {
					message_id: 500 + apiCalls.length,
					date: Math.floor(Date.now() / 1000),
					chat: { id: chatId, type: chatId > 0 ? "private" : "supergroup" },
					text: "ok",
				},
			} as never;
		}
		return { ok: true, result: true } as never;
	});

	let nextUpdate = 1;
	async function sendPrivateMessage(
		text: string,
		opts?: { replyToText?: string; fromId?: number },
	) {
		const id = nextUpdate++;
		const fromId = opts?.fromId ?? 42;
		const update: Update = {
			update_id: id,
			message: {
				message_id: 200 + id,
				date: Math.floor(Date.now() / 1000),
				chat: { id: fromId, type: "private", first_name: "Owner" },
				from: { id: fromId, is_bot: false, first_name: "Owner" },
				text,
				...(opts?.replyToText
					? {
							reply_to_message: {
								message_id: 100 + id,
								date: Math.floor(Date.now() / 1000),
								chat: { id: fromId, type: "private", first_name: "Owner" },
								from: { id: fromId, is_bot: false, first_name: "Owner" },
								text: opts.replyToText,
								reply_to_message: undefined,
							},
						}
					: {}),
			},
		};
		await bot.handleUpdate(update);
	}

	async function sendGroupMessage(params: {
		text: string;
		fromId?: number;
		threadId?: number;
		replyTo?: {
			message_id: number;
			text?: string;
			isForumTopicCreated?: boolean;
		};
	}) {
		const id = nextUpdate++;
		const fromId = params.fromId ?? 42;
		const groupId = -1003994824667;
		const update: Update = {
			update_id: id,
			message: {
				message_id: 300 + id,
				date: Math.floor(Date.now() / 1000),
				chat: {
					id: groupId,
					type: "supergroup",
					title: "Dev",
					...(params.threadId !== undefined ? { is_forum: true } : {}),
				},
				from: { id: fromId, is_bot: false, first_name: "Owner" },
				text: params.text,
				...(params.threadId !== undefined ? { message_thread_id: params.threadId } : {}),
				...(params.replyTo
					? {
							reply_to_message: {
								message_id: params.replyTo.message_id,
								date: Math.floor(Date.now() / 1000),
								chat: { id: groupId, type: "supergroup", title: "Dev" },
								from: { id: 777, is_bot: false, first_name: "Other" },
								...(params.replyTo.isForumTopicCreated
									? {
											forum_topic_created: {
												name: "Topic",
												icon_color: 7322096,
											},
											reply_to_message: undefined,
										}
									: { text: params.replyTo.text ?? "quoted", reply_to_message: undefined }),
							},
						}
					: {}),
			},
		};
		await bot.handleUpdate(update);
	}

	return {
		prompts,
		cancels,
		cancelledPermissionSessions,
		apiCalls,
		firstPromptStarted,
		getAbortObservedOnFirstPrompt: () => abortObservedOnFirstPrompt,
		sendPrivateMessage,
		sendGroupMessage,
	};
}

describe("/steer and /s command", () => {
	test("registers steer in menu commands and steer + s in builtin group commands", () => {
		expect(BOT_MENU_COMMANDS.some((c) => c.command === "steer")).toBe(true);
		expect(BUILTIN_BOT_COMMANDS.has("steer")).toBe(true);
		expect(BUILTIN_BOT_COMMANDS.has("s")).toBe(true);
	});

	test("/steer <text> while active aborts turn with user_steer and runs new prompt in same session", async () => {
		const h = createSteerHarness({ blockFirstPrompt: true, chunkBeforeBlock: "Working..." });

		const firstTurn = h.sendPrivateMessage("first long task");
		await h.firstPromptStarted;

		await h.sendPrivateMessage("/steer focus on unit tests only");
		await firstTurn;

		expect(h.getAbortObservedOnFirstPrompt()).toBe("user_steer");
		expect(hasActiveTurn(42, 42)).toBe(false);
		expect(h.cancels).toEqual(["sess-steer-1"]);
		expect(h.cancelledPermissionSessions).toContain("sess-steer-1");
		expect(h.prompts).toEqual([
			{ sessionId: "sess-steer-1", text: "first long task" },
			{ sessionId: "sess-steer-1", text: "focus on unit tests only" },
		]);

		const sentTexts = h.apiCalls
			.filter((c) => c.method === "sendRichMessage" || c.method === "sendMessage")
			.map(extractCallText);
		expect(sentTexts.some((t) => t.includes("Steering active turn"))).toBe(true);
		expect(sentTexts.some((t) => t.includes("Stopped before generating output"))).toBe(false);
		expect(sentTexts.some((t) => t.includes("Done: focus on unit tests only"))).toBe(true);
	});

	test("/steer delivers partial snapshot with Steered footer when substantial output exists", async () => {
		const substantialOutput =
			"Here is the detailed analysis of the first part of the request that exceeds eighty characters cleanly.";
		const h = createSteerHarness({
			blockFirstPrompt: true,
			chunkBeforeBlock: substantialOutput,
		});

		const firstTurn = h.sendPrivateMessage("analyze everything");
		await h.firstPromptStarted;

		await h.sendPrivateMessage("/steer summarize only");
		await firstTurn;

		const sentTexts = h.apiCalls
			.filter((c) => c.method === "sendRichMessage" || c.method === "sendMessage")
			.map(extractCallText);
		expect(
			sentTexts.some(
				(t) =>
					t.includes("detailed analysis") &&
					(t.includes("==Steered==") || t.includes("Steered")),
			),
		).toBe(true);
		expect(sentTexts.some((t) => t.includes("Done: summarize only"))).toBe(true);
	});

	test("/steer <text> when idle executes immediately as normal turn without steering notice", async () => {
		const h = createSteerHarness();

		await h.sendPrivateMessage("/steer run quick check");

		expect(h.cancels).toHaveLength(0);
		expect(h.prompts).toEqual([{ sessionId: "sess-steer-1", text: "run quick check" }]);

		const sentTexts = h.apiCalls
			.filter((c) => c.method === "sendRichMessage" || c.method === "sendMessage")
			.map(extractCallText);
		expect(sentTexts.some((t) => t.includes("Steering active turn"))).toBe(false);
		expect(sentTexts.some((t) => t.includes("Done: run quick check"))).toBe(true);
	});

	test("bare /steer and /s show usage card without running a turn", async () => {
		const h = createSteerHarness();

		await h.sendPrivateMessage("/steer");
		await h.sendPrivateMessage("/s");

		expect(h.prompts).toHaveLength(0);
		const sentTexts = h.apiCalls
			.filter((c) => c.method === "sendRichMessage" || c.method === "sendMessage")
			.map(extractCallText);
		expect(sentTexts.length).toBeGreaterThanOrEqual(2);
		for (const t of sentTexts) {
			expect(t).toContain("/steer");
		}
	});

	test("bare /steer does not abort an active turn", async () => {
		const h = createSteerHarness({ blockFirstPrompt: true });

		const firstTurn = h.sendPrivateMessage("keep running");
		await h.firstPromptStarted;

		await h.sendPrivateMessage("/steer");
		expect(h.cancels).toHaveLength(0);
		expect(h.getAbortObservedOnFirstPrompt()).toBeUndefined();

		// Cleanly steer afterwards so firstTurn finishes immediately
		await h.sendPrivateMessage("/s pivot now");
		await firstTurn;

		expect(h.prompts).toEqual([
			{ sessionId: "sess-steer-1", text: "keep running" },
			{ sessionId: "sess-steer-1", text: "pivot now" },
		]);
	});

	test("/steer and /s pass group trigger gate and handle reply-to quote vs forum topic root", async () => {
		const h = createSteerHarness();

		// Works in group without @mention or trigger word
		await h.sendGroupMessage({ text: "/steer check CI" });
		expect(h.prompts).toHaveLength(1);
		expect(h.prompts[0]?.text).toBe("check CI");

		// /s alias works in group mid-flight too
		await h.sendGroupMessage({ text: "/s check lint" });
		expect(h.prompts).toHaveLength(2);
		expect(h.prompts[1]?.text).toBe("check lint");

		// Bare /steer replying to forum topic root shows usage help (no turn)
		await h.sendGroupMessage({
			text: "/steer",
			threadId: 55,
			replyTo: { message_id: 55, isForumTopicCreated: true },
		});
		expect(h.prompts).toHaveLength(2);

		// Bare /steer replying to a real text message includes quoted content
		await h.sendGroupMessage({
			text: "/steer",
			replyTo: { message_id: 77, text: "fix this error please" },
		});
		expect(h.prompts).toHaveLength(3);
		expect(h.prompts[2]?.text).toContain("fix this error please");
	});
});
