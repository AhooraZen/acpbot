import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Bot } from "grammy";
import type { Update } from "grammy/types";
import type { AcpClient } from "../src/acp/client";
import type {
	AcpConfigOption,
	AcpSessionCache,
	AcpSessionState,
	AcpSessionSummary,
	AcpSessionUpdate,
} from "../src/acp/types";
import type { AppConfig } from "../src/config";
import { registerCommandsAndCallbacks } from "../src/handlers/commands";
import type { PermissionBroker } from "../src/handlers/permissions";
import {
	applyPersistedSettings,
	type BotDeps,
	resumeChatSession,
	startFreshChatSession,
} from "../src/handlers/turn";
import type { TelegramMcpBridge } from "../src/mcp/telegram-bridge";
import { chatKey, normalizeThreadId, SessionStore } from "../src/store";

const tempDirs: string[] = [];
const stores: SessionStore[] = [];

function makeTempDir(prefix: string): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
}

afterAll(() => {
	for (const store of stores) {
		store.close();
	}
	for (const dir of tempDirs) {
		rmSync(dir, { recursive: true, force: true });
	}
});

const LONG_MODEL_ID =
	"accounts/vertex/publishers/google/models/gemini-3.5-pro-ultra-thinking-experimental-2026";
const SHORT_MODEL_ID = "claude-sonnet-4-6";
const NO_XHIGH_MODEL_ID = "gemini-flash-lite";

class FakeAcpClient {
	private seq = 0;
	private readonly caches = new Map<string, AcpSessionCache>();
	private readonly attached = new Set<string>();
	private readonly listeners = new Map<string, Set<(u: AcpSessionUpdate) => void>>();

	public calls: Array<{ method: string; args: unknown[] }> = [];
	public sessionsList: AcpSessionSummary[] = [];
	public resumeFailIds = new Set<string>();
	public scriptedPromptUpdates: AcpSessionUpdate[] = [];

	private makeCache(sessionId: string, modelId = SHORT_MODEL_ID, thoughtLevel = "high"): AcpSessionCache {
		const effortOptions =
			modelId === NO_XHIGH_MODEL_ID
				? [
						{ value: "none", name: "None" },
						{ value: "low", name: "Low" },
						{ value: "medium", name: "Medium" },
						{ value: "high", name: "High" },
					]
				: [
						{ value: "low", name: "Low" },
						{ value: "medium", name: "Medium" },
						{ value: "high", name: "High" },
						{ value: "xhigh", name: "Extra" },
					];

		const configOptions: AcpConfigOption[] = [
			{
				id: "model",
				name: "Model",
				type: "select",
				currentValue: modelId,
				options: [
					{ value: SHORT_MODEL_ID, name: "Claude Sonnet 4.6" },
					{ value: LONG_MODEL_ID, name: "Gemini Ultra Experimental" },
					{ value: NO_XHIGH_MODEL_ID, name: "Gemini Flash Lite" },
				],
			},
			{
				id: "thought_level",
				name: "Thought Level",
				type: "select",
				currentValue: thoughtLevel,
				options: effortOptions,
			},
		];

		return {
			sessionId,
			models: {
				currentModelId: modelId,
				availableModels: [
					{ modelId: SHORT_MODEL_ID, name: "Claude Sonnet 4.6" },
					{ modelId: LONG_MODEL_ID, name: "Gemini Ultra Experimental" },
					{ modelId: NO_XHIGH_MODEL_ID, name: "Gemini Flash Lite" },
				],
			},
			modes: {
				currentModeId: "code",
				availableModes: [
					{ id: "code", name: "Code" },
					{ id: "plan", name: "Plan" },
				],
			},
			configOptions,
			availableCommands: [],
		};
	}

	isSessionAttached(sessionId: string): boolean {
		return this.attached.has(sessionId);
	}

	getSessionCache(sessionId: string): AcpSessionCache | undefined {
		return this.caches.get(sessionId);
	}

	onSessionUpdate(sessionId: string, handler: (u: AcpSessionUpdate) => void): () => void {
		let set = this.listeners.get(sessionId);
		if (!set) {
			set = new Set();
			this.listeners.set(sessionId, set);
		}
		set.add(handler);
		return () => set?.delete(handler);
	}

	private toSessionState(cache: AcpSessionCache): AcpSessionState {
		return cache as unknown as AcpSessionState;
	}

	async newSession(params: { cwd: string }): Promise<AcpSessionState> {
		this.calls.push({ method: "newSession", args: [params] });
		const sessionId = `new-sess-${++this.seq}`;
		const cache = this.makeCache(sessionId, SHORT_MODEL_ID, "none");
		this.caches.set(sessionId, cache);
		this.attached.add(sessionId);
		return this.toSessionState(cache);
	}

	async resumeSession(params: { sessionId: string; cwd: string }): Promise<AcpSessionState> {
		this.calls.push({ method: "resumeSession", args: [params] });
		if (this.resumeFailIds.has(params.sessionId)) {
			throw new Error(`ACP session/resume error (-32603): Session ${params.sessionId} was closed while loading`);
		}
		const cache = this.caches.get(params.sessionId) ?? this.makeCache(params.sessionId);
		this.caches.set(params.sessionId, cache);
		this.attached.add(params.sessionId);
		return this.toSessionState(cache);
	}

	async loadSession(params: { sessionId: string; cwd: string }): Promise<AcpSessionState> {
		this.calls.push({ method: "loadSession", args: [params] });
		const cache = this.caches.get(params.sessionId) ?? this.makeCache(params.sessionId);
		this.caches.set(params.sessionId, cache);
		this.attached.add(params.sessionId);
		return this.toSessionState(cache);
	}

	async forkSession(params: { sessionId: string; cwd: string }): Promise<AcpSessionState> {
		this.calls.push({ method: "forkSession", args: [params] });
		const forkedId = `fork-sess-${++this.seq}`;
		const cache = this.makeCache(forkedId, SHORT_MODEL_ID, "none");
		this.caches.set(forkedId, cache);
		this.attached.add(forkedId);
		return this.toSessionState(cache);
	}

	async closeSession(sessionId: string): Promise<void> {
		this.calls.push({ method: "closeSession", args: [sessionId] });
		this.attached.delete(sessionId);
	}

	async listSessions(): Promise<readonly AcpSessionSummary[]> {
		this.calls.push({ method: "listSessions", args: [] });
		return this.sessionsList;
	}

	async setMode(sessionId: string, modeId: string): Promise<void> {
		this.calls.push({ method: "setMode", args: [sessionId, modeId] });
		const cache = this.caches.get(sessionId);
		if (cache?.modes) {
			cache.modes = { ...cache.modes, currentModeId: modeId };
		}
	}

	async setModel(sessionId: string, modelId: string): Promise<void> {
		this.calls.push({ method: "setModel", args: [sessionId, modelId] });
		const prev = this.caches.get(sessionId);
		const updated = this.makeCache(
			sessionId,
			modelId,
			prev?.configOptions.find((o) => o.id === "thought_level")?.currentValue ?? "high",
		);
		this.caches.set(sessionId, updated);
	}

	async setConfigOption(sessionId: string, configId: string, value: string): Promise<readonly AcpConfigOption[]> {
		this.calls.push({ method: "setConfigOption", args: [sessionId, configId, value] });
		const cache = this.caches.get(sessionId) ?? this.makeCache(sessionId);
		if (configId === "model") {
			const rebuilt = this.makeCache(
				sessionId,
				value,
				cache.configOptions.find((o) => o.id === "thought_level")?.currentValue ?? "high",
			);
			this.caches.set(sessionId, rebuilt);
			return rebuilt.configOptions;
		}
		cache.configOptions = cache.configOptions.map((o) =>
			o.id === configId ? { ...o, currentValue: value } : o,
		);
		this.caches.set(sessionId, cache);
		return cache.configOptions;
	}

	async prompt(sessionId: string): Promise<{ stopReason: string }> {
		this.calls.push({ method: "prompt", args: [sessionId] });
		const listeners = this.listeners.get(sessionId) ?? new Set();
		for (const u of this.scriptedPromptUpdates) {
			for (const fn of listeners) fn(u);
		}
		return { stopReason: "end_turn" };
	}

	cancel(): void {}
}

interface CapturedApiCall {
	method: string;
	payload: Record<string, unknown>;
}

function createHarness() {
	const root = makeTempDir("acpbot-m1-");
	const defaultCwd = join(root, "proj-default");
	const altCwd = join(root, "proj-alt");
	const extraDir = join(root, "extra-dir");
	const dataDir = join(root, "data");
	mkdirSync(defaultCwd, { recursive: true });
	mkdirSync(altCwd, { recursive: true });
	mkdirSync(extraDir, { recursive: true });

	const store = new SessionStore(dataDir);
	stores.push(store);
	const acp = new FakeAcpClient();
	const registeredTargets: Array<{ key: string; target: { cwd: string; additionalDirs: readonly string[] } }> = [];

	const mcpBridge = {
		registerTarget(key: string, target: { cwd: string; additionalDirs: readonly string[] }) {
			registeredTargets.push({ key, target });
		},
		getServerSpec() {
			return { type: "http" as const, name: "telegram", url: "http://127.0.0.1:0/mcp", headers: [] };
		},
	} as unknown as TelegramMcpBridge;

	const permissions = {
		bindSession() {},
		unbindSession() {},
		cancelForSession() {},
	} as unknown as PermissionBroker;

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

	const deps: BotDeps = {
		config,
		store,
		acp: acp as unknown as AcpClient,
		permissions,
		mcpBridge,
	};

	const apiCalls: CapturedApiCall[] = [];
	const bot = new Bot("123456:TEST_TOKEN");
	bot.botInfo = {
		id: 999,
		is_bot: true,
		first_name: "acpbot",
		username: "acpbot_test",
		can_join_groups: true,
		can_read_all_group_messages: false,
		supports_inline_queries: false,
		can_connect_to_business: false,
		has_main_web_app: false,
	} as unknown as Bot["botInfo"];
	bot.api.config.use(async (_prev, method, payload) => {
		apiCalls.push({ method, payload: payload as Record<string, unknown> });
		if (method === "sendMessage" || method === "editMessageText") {
			return {
				ok: true,
				result: {
					message_id: 101,
					date: Math.floor(Date.now() / 1000),
					chat: { id: 1001, type: "private", first_name: "Test" },
					text: "ok",
				},
			} as never;
		}
		return { ok: true, result: true } as never;
	});

	registerCommandsAndCallbacks(bot, deps);

	let updateId = 1;
	async function sendCommand(text: string, chatId = 1001) {
		const cmdToken = text.split(/\s+/)[0]!;
		const update: Update = {
			update_id: updateId++,
			message: {
				message_id: updateId,
				date: Math.floor(Date.now() / 1000),
				chat: { id: chatId, type: "private", first_name: "Test" },
				from: { id: 42, is_bot: false, first_name: "Test" },
				text,
				entities: [{ offset: 0, length: cmdToken.length, type: "bot_command" }],
			},
		};
		await bot.handleUpdate(update);
	}

	async function sendText(text: string, chatId = 1001) {
		const update: Update = {
			update_id: updateId++,
			message: {
				message_id: updateId,
				date: Math.floor(Date.now() / 1000),
				chat: { id: chatId, type: "private", first_name: "Test" },
				from: { id: 42, is_bot: false, first_name: "Test" },
				text,
			},
		};
		await bot.handleUpdate(update);
	}

	async function clickCallback(data: string, chatId = 1001, msgId = 101) {
		const update: Update = {
			update_id: updateId++,
			callback_query: {
				id: `cb-${updateId}`,
				from: { id: 42, is_bot: false, first_name: "Test" },
				chat_instance: "inst-1",
				data,
				message: {
					message_id: msgId,
					date: Math.floor(Date.now() / 1000),
					chat: { id: chatId, type: "private", first_name: "Test" },
					text: "menu",
				},
			},
		};
		await bot.handleUpdate(update);
	}

	function lastKeyboardCallbacks(): string[] {
		const lastMsg = [...apiCalls]
			.reverse()
			.find((c) => c.method === "sendMessage" || c.method === "editMessageText");
		const markup = lastMsg?.payload.reply_markup as
			| { inline_keyboard?: Array<Array<{ callback_data?: string; text: string }>> }
			| undefined;
		const fromMarkup = (markup?.inline_keyboard ?? [])
			.flat()
			.map((b) => b.callback_data)
			.filter((d): d is string => Boolean(d));
		if (fromMarkup.length > 0) return fromMarkup;

		const richMd = (lastMsg?.payload.rich_message as { markdown?: string } | undefined)?.markdown ?? "";
		const fromRich: string[] = [];
		for (const m of richMd.matchAll(/<tg-button\b[^>]*\bdata="([^"]+)"/gi)) {
			if (m[1]) fromRich.push(m[1]);
		}
		return fromRich;
	}

	function lastMessageText(): string {
		const lastMsg = [...apiCalls]
			.reverse()
			.find((c) => c.method === "sendMessage" || c.method === "editMessageText");
		const richMd = (lastMsg?.payload.rich_message as { markdown?: string } | undefined)?.markdown;
		return String(lastMsg?.payload.text ?? richMd ?? "");
	}

	return {
		root,
		defaultCwd,
		altCwd,
		extraDir,
		store,
		acp,
		deps,
		apiCalls,
		registeredTargets,
		sendCommand,
		sendText,
		clickCallback,
		lastKeyboardCallbacks,
		lastMessageText,
	};
}

describe("R1 /model unified menu, 64-byte guard, effort persistence, and fallback ladder", () => {
	test("/model renders model + inline effort buttons with <=64B callback_data and no /twk", async () => {
		const h = createHarness();
		await h.sendCommand("/model");

		const callbacks = h.lastKeyboardCallbacks();
		const text = h.lastMessageText();
		expect(text.toLowerCase()).not.toContain("/twk");
		expect(callbacks).toContain(`model:set:${SHORT_MODEL_ID}`);
		expect(callbacks).toContain("model:seti:1"); // LONG_MODEL_ID > 54B uses indexed callback
		expect(callbacks).not.toContain(`model:set:${LONG_MODEL_ID}`);
		expect(callbacks).toContain("model:effort:low");
		expect(callbacks).toContain("model:effort:medium");
		expect(callbacks).toContain("model:effort:high");
		expect(callbacks).toContain("model:effort:xhigh");

		for (const cb of callbacks) {
			expect(Buffer.byteLength(cb, "utf8")).toBeLessThanOrEqual(64);
		}

		// Selecting model:effort:xhigh updates ACP and persists in SessionStore
		await h.clickCallback("model:effort:xhigh");
		const key = chatKey(1001);
		expect(h.store.getChatSession(key)?.thoughtLevel).toBe("xhigh");
		expect(h.acp.calls).toContainEqual({
			method: "setConfigOption",
			args: [h.store.getChatSession(key)!.sessionId, "thought_level", "xhigh"],
		});
		expect(h.lastMessageText()).toContain("xhigh");

		// Selecting indexed long model resolves and re-applies persisted effort
		await h.clickCallback("model:seti:1");
		expect(h.store.getChatSession(key)?.modelId).toBe(LONG_MODEL_ID);
		expect(h.store.getChatSession(key)?.thoughtLevel).toBe("xhigh");

		// Switching to model without xhigh falls back to high without clobbering saved xhigh
		await h.clickCallback(`model:set:${NO_XHIGH_MODEL_ID}`);
		const sid = h.store.getChatSession(key)!.sessionId!;
		const appliedFallback = [...h.acp.calls]
			.reverse()
			.find(
				(c) =>
					c.method === "setConfigOption" &&
					c.args[0] === sid &&
					c.args[1] === "thought_level",
			);
		expect(appliedFallback?.args[2]).toBe("high");
		expect(h.store.getChatSession(key)?.thoughtLevel).toBe("xhigh");
	});

	test("persists effort across consecutive /new, /cwd, sess:new, /fork, sess:fork, and guards config_option_update", async () => {
		const h = createHarness();
		const key = chatKey(1001);
		h.store.updateSettings(key, h.defaultCwd, {
			modelId: LONG_MODEL_ID,
			modeId: "plan",
			thoughtLevel: "xhigh",
		});

		// startFreshChatSession defaults applySavedSettings = true
		const first = await startFreshChatSession({
			deps: h.deps,
			chatId: 1001,
			cwd: h.defaultCwd,
		});
		const firstCalls = h.acp.calls.filter((c) => c.args[0] === first.sessionId);
		const modelIdx = firstCalls.findIndex((c) => c.args[1] === "model");
		const effortIdx = firstCalls.findIndex((c) => c.args[1] === "thought_level" && c.args[2] === "xhigh");
		expect(modelIdx).toBeGreaterThanOrEqual(0);
		expect(effortIdx).toBeGreaterThan(modelIdx);

		// /new, /cwd, sess:new, /fork, sess:fork all preserve xhigh
		await h.sendCommand("/new");
		expect(h.store.getChatSession(key)?.thoughtLevel).toBe("xhigh");
		const afterNewSid = h.store.getChatSession(key)!.sessionId!;
		expect(h.acp.calls).toContainEqual({
			method: "setConfigOption",
			args: [afterNewSid, "thought_level", "xhigh"],
		});

		await h.sendCommand(`/cwd ${h.altCwd}`);
		expect(h.store.getChatSession(key)?.thoughtLevel).toBe("xhigh");
		const afterCwdSid = h.store.getChatSession(key)!.sessionId!;
		expect(h.acp.calls).toContainEqual({
			method: "setConfigOption",
			args: [afterCwdSid, "thought_level", "xhigh"],
		});

		await h.clickCallback("sess:new");
		expect(h.store.getChatSession(key)?.thoughtLevel).toBe("xhigh");

		await h.sendCommand("/fork");
		const forkedSid1 = h.store.getChatSession(key)!.sessionId!;
		expect(h.store.getChatSession(key)?.thoughtLevel).toBe("xhigh");
		expect(h.acp.calls).toContainEqual({
			method: "setConfigOption",
			args: [forkedSid1, "thought_level", "xhigh"],
		});

		await h.clickCallback("sess:fork");
		const forkedSid2 = h.store.getChatSession(key)!.sessionId!;
		expect(h.store.getChatSession(key)?.thoughtLevel).toBe("xhigh");
		expect(h.acp.calls).toContainEqual({
			method: "setConfigOption",
			args: [forkedSid2, "thought_level", "xhigh"],
		});

		// Incoming config_option_update with none/default must NOT clobber persisted xhigh
		h.acp.scriptedPromptUpdates = [
			{
				sessionUpdate: "config_option_update",
				configOptions: [
					{
						id: "thought_level",
						name: "Thought Level",
						type: "select",
						currentValue: "none",
						options: [{ value: "none", name: "None" }],
					},
				],
			},
			{
				sessionUpdate: "config_option_update",
				configOptions: [
					{
						id: "thought_level",
						name: "Thought Level",
						type: "select",
						currentValue: "default",
						options: [{ value: "default", name: "Default" }],
					},
				],
			},
			{
				sessionUpdate: "agent_message_chunk",
				content: { type: "text", text: "Done." },
			},
		];
		await h.sendText("hello");
		expect(h.store.getChatSession(key)?.thoughtLevel).toBe("xhigh");

		// applyPersistedSettings handles fallback ladder cleanly when xhigh is unsupported
		h.acp.calls.length = 0;
		const noXhigh = await h.acp.newSession({ cwd: h.defaultCwd });
		await h.acp.setConfigOption(noXhigh.sessionId, "model", NO_XHIGH_MODEL_ID);
		await applyPersistedSettings(h.deps.acp, noXhigh.sessionId, {
			...h.store.getChatSession(key)!,
			modelId: NO_XHIGH_MODEL_ID,
		});
		expect(h.acp.calls).toContainEqual({
			method: "setConfigOption",
			args: [noXhigh.sessionId, "thought_level", "high"],
		});
	});
});

describe("R2 cross-project resumeChatSession and /sessions filter/ID callbacks", () => {
	test("resumeChatSession falls back to loadSession, resets additionalDirs across projects, and handles missing cwd", async () => {
		const h = createHarness();
		const key = chatKey(1001);
		h.store.upsertChatSession(key, {
			sessionId: "prev-sess",
			cwd: h.defaultCwd,
			additionalDirs: [h.extraDir],
			title: "Prev",
		});

		h.acp.resumeFailIds.add("cli-sess-closed");
		const resumed = await resumeChatSession({
			deps: h.deps,
			chatId: 1001,
			sessionId: "cli-sess-closed",
			cwd: h.altCwd,
			title: "CLI Session",
		});

		expect(resumed.sessionId).toBe("cli-sess-closed");
		expect(resumed.cwd).toBe(h.altCwd);
		expect(resumed.record.additionalDirs).toEqual([]);
		expect(h.acp.calls.some((c) => c.method === "loadSession")).toBe(true);
		const lastReg = h.registeredTargets[h.registeredTargets.length - 1];
		expect(lastReg?.target.cwd).toBe(h.altCwd);
		expect(lastReg?.target.additionalDirs).toEqual([]);

		// Missing cwd falls back to rec.cwd cleanly
		const missingResumed = await resumeChatSession({
			deps: h.deps,
			chatId: 1001,
			sessionId: "cli-sess-missing-cwd",
			cwd: "/nonexistent/deleted/workspace-xyz",
		});
		expect(missingResumed.cwd).toBe(h.altCwd);
	});

	test("/sessions displays Untitled/workspace, preserves filterQuery across sess:page, and resumes by sessionId", async () => {
		const h = createHarness();
		const longId = "session-very-long-identifier-exceeding-telegram-64-byte-callback-data-limit-0123456789";

		const alphaSessions: AcpSessionSummary[] = [
			{ sessionId: "alpha-0", cwd: h.defaultCwd, title: "", updatedAt: "2026-12-15T12:10:00Z" },
			{ sessionId: "alpha-1", cwd: h.altCwd, title: "Alpha 1", updatedAt: "2026-12-15T12:09:00Z" },
			{ sessionId: "alpha-2", cwd: h.altCwd, title: "Alpha 2", updatedAt: "2026-12-15T12:08:00Z" },
			{ sessionId: "alpha-3", cwd: h.altCwd, title: "Alpha 3", updatedAt: "2026-12-15T12:07:00Z" },
			{ sessionId: "alpha-4", cwd: h.altCwd, title: "Alpha 4", updatedAt: "2026-12-15T12:06:00Z" },
			{ sessionId: "alpha-5", cwd: h.altCwd, title: "Alpha 5", updatedAt: "2026-12-15T12:05:00Z" },
			{ sessionId: "alpha-6-target", cwd: h.altCwd, title: "Alpha 6 Target", updatedAt: "2026-12-15T12:04:00Z" },
			{ sessionId: longId, cwd: h.altCwd, title: "Alpha Long ID", updatedAt: "2026-12-15T12:03:00Z" },
		];
		const betaSessions: AcpSessionSummary[] = [
			{ sessionId: "beta-1", cwd: "/tmp/beta", title: "Beta Only", updatedAt: "2026-12-15T12:11:00Z" },
		];
		h.acp.sessionsList = [...betaSessions, ...alphaSessions];

		await h.sendCommand("/sessions alpha");
		const page0Text = h.lastMessageText();
		const page0Cbs = h.lastKeyboardCallbacks();
		expect(page0Text).toContain("Untitled");
		expect(page0Text).toContain(h.defaultCwd);
		expect(page0Text).not.toContain("Beta Only");
		expect(page0Cbs).toContain("sess:page:1");
		expect(page0Cbs).toContain("sess:resume:alpha-0");

		// Page 1 must preserve "alpha" filterQuery (still no Beta Only) and encode longId via sess:rtok:*
		await h.clickCallback("sess:page:1");
		const page1Text = h.lastMessageText();
		const page1Cbs = h.lastKeyboardCallbacks();
		expect(page1Text).not.toContain("Beta Only");
		expect(page1Text).toContain("Alpha 6 Target");
		expect(page1Cbs).toContain("sess:resume:alpha-6-target");
		const rtok = page1Cbs.find((c) => c.startsWith("sess:rtok:"));
		expect(rtok).toBeDefined();
		for (const cb of page1Cbs) {
			expect(Buffer.byteLength(cb, "utf8")).toBeLessThanOrEqual(64);
		}

		// Reorder sessionsList before clicking sess:resume:<sessionId> to prove ID-based resolution
		h.acp.sessionsList = [...alphaSessions.slice().reverse(), ...betaSessions];
		await h.clickCallback("sess:resume:alpha-6-target");
		expect(h.store.getChatSession(chatKey(1001))?.sessionId).toBe("alpha-6-target");

		// Re-open page 0 (after reverse, longId is at index 0) and resume longId via sess:rtok:<idx>:<epoch>
		await h.sendCommand("/sessions alpha");
		const refreshedRtok = h.lastKeyboardCallbacks().find((c) => c.startsWith("sess:rtok:"));
		expect(refreshedRtok).toBeDefined();
		await h.clickCallback(refreshedRtok!);
		expect(h.store.getChatSession(chatKey(1001))?.sessionId).toBe(longId);
	});

	test("normalizeThreadId ignores non-forum reply-chain IDs and preserves real forum topics", () => {
		expect(
			normalizeThreadId({ message_thread_id: 237762, chat: { is_forum: false } }),
		).toBeUndefined();
		expect(
			normalizeThreadId({ message_thread_id: 237762, is_topic_message: false }),
		).toBeUndefined();
		expect(normalizeThreadId({ message_thread_id: 237762 })).toBeUndefined();
		expect(
			normalizeThreadId({ message_thread_id: 42, is_topic_message: true }),
		).toBe(42);
		expect(
			normalizeThreadId({ message_thread_id: 42, chat: { is_forum: true } }),
		).toBe(42);
		expect(
			normalizeThreadId({ message_thread_id: 0, is_topic_message: true }),
		).toBeUndefined();
		expect(
			chatKey(-1003994824667, normalizeThreadId({ message_thread_id: 237762 })),
		).toBe("-1003994824667");
		expect(
			chatKey(-1003994824667, normalizeThreadId({ message_thread_id: 42, is_topic_message: true })),
		).toBe("-1003994824667:42");
	});
});

describe("R3 /model <query> and /effort <level> selection, fallback, and UI", () => {
	test("/model ultra (single match) selects model and preserves xhigh effort", async () => {
		const h = createHarness();
		const key = chatKey(1001);
		await h.sendCommand("/model");
		await h.clickCallback("model:effort:xhigh");
		expect(h.store.getChatSession(key)?.thoughtLevel).toBe("xhigh");

		h.acp.calls.length = 0;
		await h.sendCommand("/model ultra");
		const sid = h.store.getChatSession(key)!.sessionId!;
		expect(h.store.getChatSession(key)?.modelId).toBe(LONG_MODEL_ID);
		expect(h.store.getChatSession(key)?.thoughtLevel).toBe("xhigh");
		expect(h.acp.calls).toContainEqual({
			method: "setConfigOption",
			args: [sid, "model", LONG_MODEL_ID],
		});
		expect(h.acp.calls).toContainEqual({
			method: "setConfigOption",
			args: [sid, "thought_level", "xhigh"],
		});
		expect(h.lastMessageText()).toContain("Gemini Ultra Experimental");
		expect(h.lastMessageText()).toContain("xhigh");
	});

	test("/model lite (single match without xhigh) falls back to high without clobbering xhigh", async () => {
		const h = createHarness();
		const key = chatKey(1001);
		await h.sendCommand("/model");
		await h.clickCallback("model:effort:xhigh");
		expect(h.store.getChatSession(key)?.thoughtLevel).toBe("xhigh");

		h.acp.calls.length = 0;
		await h.sendCommand("/model lite");
		const sid = h.store.getChatSession(key)!.sessionId!;
		expect(h.store.getChatSession(key)?.modelId).toBe(NO_XHIGH_MODEL_ID);
		expect(h.store.getChatSession(key)?.thoughtLevel).toBe("xhigh");
		expect(h.acp.calls).toContainEqual({
			method: "setConfigOption",
			args: [sid, "thought_level", "high"],
		});
		const text = h.lastMessageText();
		expect(text).toContain("Gemini Flash Lite");
		expect(text).toMatch(/XHigh.*unavailable.*High/i);
	});

	test("/model gemini (2 matches) offers <=64B buttons that resolve both model:seti:1 and model:set:<id>", async () => {
		const h = createHarness();
		const key = chatKey(1001);
		await h.sendCommand("/model gemini");

		const callbacks = h.lastKeyboardCallbacks();
		expect(callbacks).toContain("model:seti:1");
		expect(callbacks).toContain(`model:set:${NO_XHIGH_MODEL_ID}`);
		expect(callbacks).not.toContain(`model:set:${SHORT_MODEL_ID}`);
		for (const cb of callbacks) {
			expect(Buffer.byteLength(cb, "utf8")).toBeLessThanOrEqual(64);
		}
		expect(h.lastMessageText()).toContain("Multiple Models Matched");

		await h.clickCallback("model:seti:1");
		expect(h.store.getChatSession(key)?.modelId).toBe(LONG_MODEL_ID);

		await h.clickCallback(`model:set:${NO_XHIGH_MODEL_ID}`);
		expect(h.store.getChatSession(key)?.modelId).toBe(NO_XHIGH_MODEL_ID);
	});

	test("/model neon (0 matches) reports not found and offers Browse Models button", async () => {
		const h = createHarness();
		await h.sendCommand("/model neon");

		const text = h.lastMessageText();
		const callbacks = h.lastKeyboardCallbacks();
		expect(text).toContain("Model Not Found");
		expect(text).toContain("neon");
		expect(callbacks).toContain("menu:model");
	});

	test("/effort xhigh on model without xhigh reports unavailable and lists only available effort buttons", async () => {
		const h = createHarness();
		const key = chatKey(1001);
		await h.sendCommand("/model lite");
		expect(h.store.getChatSession(key)?.modelId).toBe(NO_XHIGH_MODEL_ID);

		h.acp.calls.length = 0;
		await h.sendCommand("/effort xhigh");
		const text = h.lastMessageText();
		const callbacks = h.lastKeyboardCallbacks();

		expect(text).toContain("Gemini Flash Lite");
		expect(text).toContain("does not have the");
		expect(text).toContain("XHigh");
		expect(callbacks).toContain("effort:set:none");
		expect(callbacks).toContain("effort:set:low");
		expect(callbacks).toContain("effort:set:medium");
		expect(callbacks).toContain("effort:set:high");
		expect(callbacks).not.toContain("effort:set:xhigh");
		expect(h.acp.calls.some((c) => c.method === "setConfigOption" && c.args[1] === "thought_level")).toBe(
			false,
		);
	});

	test("/effort medium updates ACP + store and shows Model — Medium output", async () => {
		const h = createHarness();
		const key = chatKey(1001);
		await h.sendCommand("/model lite");

		h.acp.calls.length = 0;
		await h.sendCommand("/effort medium");
		const sid = h.store.getChatSession(key)!.sessionId!;
		expect(h.store.getChatSession(key)?.thoughtLevel).toBe("medium");
		expect(h.acp.calls).toContainEqual({
			method: "setConfigOption",
			args: [sid, "thought_level", "medium"],
		});
		expect(h.lastMessageText()).toContain("Gemini Flash Lite — Medium");
	});

	test("bare /effort displays both active Model and Effort", async () => {
		const h = createHarness();
		await h.sendCommand("/model lite");
		await h.sendCommand("/effort medium");
		await h.sendCommand("/effort");

		const text = h.lastMessageText();
		expect(text).toContain("Gemini Flash Lite");
		expect(text).toContain("Medium");
		expect(text).toContain("medium");
	});
});
