import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Bot } from "grammy";
import type { Update } from "grammy/types";
import type { AcpClient } from "../src/acp/client";
import {
	type NormalizedStepStatus,
	normalizeStepStatus,
	renderStepsMarkdown,
	renderTasksMarkdown,
	stepStatusIcon,
	TurnProgressTracker,
} from "../src/acp/turn-progress";
import type {
	AcpConfigOption,
	AcpSessionCache,
	AcpSessionState,
	AcpSessionUpdate,
} from "../src/acp/types";
import type { AppConfig } from "../src/config";
import type { PermissionBroker } from "../src/handlers/permissions";
import { type BotDeps, runTurn } from "../src/handlers/turn";
import type { TelegramMcpBridge } from "../src/mcp/telegram-bridge";
import { chatKey, SessionStore } from "../src/store";
import { renderMiraThinkingText } from "../src/telegram/utils/formatter";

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

describe("R4 normalizeStepStatus, stepStatusIcon, and renderStepsMarkdown", () => {
	const statusCases: ReadonlyArray<[unknown, NormalizedStepStatus, string]> = [
		["done", "done", "[x]"],
		["completed", "done", "[x]"],
		["succeeded", "done", "[x]"],
		["CORTEX_STEP_STATUS_COMPLETED", "done", "[x]"],
		["STEP_STATUS_DONE", "done", "[x]"],
		["in_progress", "in_progress", "[ ]"],
		["running", "in_progress", "[ ]"],
		["active", "in_progress", "[ ]"],
		["generating", "in_progress", "[ ]"],
		["started", "in_progress", "[ ]"],
		["VOICE_STEP_STATUS_RUNNING", "in_progress", "[ ]"],
		["failed", "failed", "[ ]"],
		["error", "failed", "[ ]"],
		["invalid", "failed", "[ ]"],
		["errored", "failed", "[ ]"],
		["STEP_STATUS_FAILED", "failed", "[ ]"],
		["skipped", "skipped", "[ ]"],
		["cancelled", "skipped", "[ ]"],
		["canceled", "skipped", "[ ]"],
		["interrupted", "skipped", "[ ]"],
		["cleared", "skipped", "[ ]"],
		["halted", "skipped", "[ ]"],
		["aborted", "skipped", "[ ]"],
		["CORTEX_STEP_STATUS_CANCELLED", "skipped", "[ ]"],
		["undone", "undone", "[ ]"],
		["pending", "undone", "[ ]"],
		["todo", "undone", "[ ]"],
		["queued", "undone", "[ ]"],
		["waiting", "undone", "[ ]"],
		["unspecified", "undone", "[ ]"],
		["not_started", "undone", "[ ]"],
		["open", "undone", "[ ]"],
		["CORTEX_STEP_STATUS_PENDING", "undone", "[ ]"],
		["unknown_future_state", "undone", "[ ]"],
		[null, "undone", "[ ]"],
	];

	test("maps all ACP/Cortex/Voice step statuses to distinct normalized states and native task checkboxes", () => {
		for (const [raw, expectedStatus, expectedIcon] of statusCases) {
			const norm = normalizeStepStatus(raw);
			expect(norm).toBe(expectedStatus);
			expect(stepStatusIcon(norm)).toBe(expectedIcon);
		}
	});

	test("renderStepsMarkdown formats native Bot API 10.4 checkboxes and bounds output cleanly", () => {
		const md = renderStepsMarkdown([
			{ label: "Inspect codebase", status: "done" },
			{ label: "Edit handler", status: "in_progress" },
			{ label: "Run migration", status: "failed" },
			{ label: "Legacy check", status: "skipped" },
			{ label: "Final deploy", status: "undone" },
		]);
		expect(md).toContain("**Steps** (`1/5`)\n\n");
		expect(md).toContain("- [x] Inspect codebase");
		expect(md).toContain("- [ ] **Edit handler** — *in progress*");
		expect(md).toContain("- [ ] ~~Run migration~~ — **failed**");
		expect(md).toContain("- [ ] ~~Legacy check~~ — *skipped*");
		expect(md).toContain("- [ ] Final deploy");

		const collapsibleOpen = renderStepsMarkdown(
			[
				{ label: "Step 1", status: "done" },
				{ label: "Step 2", status: "undone" },
			],
			{ collapsible: true },
		);
		expect(collapsibleOpen).toContain("<details open><summary>Steps (1/2)</summary>");
		expect(collapsibleOpen).toContain("- [x] Step 1");
		expect(collapsibleOpen).toContain("</details>");

		const collapsibleDone = renderStepsMarkdown(
			[{ label: "Step 1", status: "done" }],
			{ collapsible: true },
		);
		expect(collapsibleDone).toContain("<details><summary>Steps (1/1)</summary>");

		const clipped = renderStepsMarkdown(
			Array.from({ length: 10 }, (_, i) => ({ label: `Step number ${i + 1}`, status: "undone" as const })),
			{ maxItems: 3 },
		);
		expect(clipped).toContain("… +7 more");
	});
});

describe("R4 & R5 TurnProgressTracker ingestion, lifecycle, and leak guard", () => {
	test("ingests plan + update_steps snapshots and preserves steps on partial updates without steps", () => {
		const tracker = new TurnProgressTracker();

		// 1. sessionUpdate: "plan"
		expect(
			tracker.ingestPlan({
				sessionUpdate: "plan",
				entries: [
					{ content: "Read config", status: "completed" },
					{ content: "Update tests", status: "pending" },
				],
			}),
		).toBe(true);
		expect(tracker.getSteps()).toEqual([
			{ label: "Read config", status: "done" },
			{ label: "Update tests", status: "undone" },
		]);

		// 2. tool_call update_steps replaces snapshot
		const d1 = tracker.ingestToolUpdate({
			sessionUpdate: "tool_call",
			toolCallId: "tc-steps-1",
			name: "update_steps",
			kind: "plan",
			status: "in_progress",
			args: {
				steps: [
					{ step: "Read config", status: "CORTEX_STEP_STATUS_COMPLETED" },
					{ step: "Update tests", status: "VOICE_STEP_STATUS_RUNNING" },
					{ step: "Skip lint", status: "skipped" },
				],
			},
		});
		expect(d1.isStepTool).toBe(true);
		expect(d1.stepsUpdated).toBe(true);
		expect(tracker.getSteps()).toEqual([
			{ label: "Read config", status: "done" },
			{ label: "Update tests", status: "in_progress" },
			{ label: "Skip lint", status: "skipped" },
		]);

		// 3. Follow-up tool_call_update without steps preserves existing steps
		const d2 = tracker.ingestToolUpdate({
			sessionUpdate: "tool_call_update",
			toolCallId: "tc-steps-1",
			status: "completed",
			rawOutput: "ok",
		});
		expect(d2.isStepTool).toBe(true);
		expect(d2.stepsUpdated).toBe(false);
		expect(tracker.getSteps()).toHaveLength(3);
	});

	test("tracks subagents & background tasks, filters read-only actions, and prevents internal progress leaks", () => {
		const tracker = new TurnProgressTracker(() => ({
			cache: {
				sessionId: "s1",
				configOptions: [
					{ id: "model", name: "Model", type: "select", currentValue: "claude-sonnet-4-6", options: [] },
					{ id: "thought_level", name: "Thought", type: "select", currentValue: "xhigh", options: [] },
				],
				availableCommands: [],
			},
			record: { modelId: "fallback-model", thoughtLevel: "high" },
		}));

		// Read-only manage_subagents / manage_task must create/mutate zero entries
		const listSub = tracker.ingestToolUpdate({
			sessionUpdate: "tool_call",
			toolCallId: "tc-list-1",
			name: "manage_subagents",
			status: "completed",
			args: { Action: "list" },
			rawOutput: "SECRET_INTERNAL_PEER_LOG",
		});
		const listTask = tracker.ingestToolUpdate({
			sessionUpdate: "tool_call",
			toolCallId: "tc-list-2",
			name: "manage_task",
			status: "completed",
			args: { Action: "status", TaskId: "bg-0" },
		});
		expect(listSub.tasksUpdated).toBe(false);
		expect(listTask.tasksUpdated).toBe(false);
		expect(tracker.getTasks()).toHaveLength(0);

		// Ordinary foreground run_command must NOT be tracked
		const fgCmd = tracker.ingestToolUpdate({
			sessionUpdate: "tool_call",
			toolCallId: "tc-fg-1",
			name: "run_command",
			status: "completed",
			args: { CommandLine: "bun test" },
			rawOutput: "all pass",
		});
		expect(fgCmd.isSubagentOrTaskTool).toBe(false);
		expect(tracker.getTasks()).toHaveLength(0);

		// invoke_subagent with Model: "inherit" and omitted Effort resolves from session context
		const subStart = tracker.ingestToolUpdate({
			sessionUpdate: "tool_call",
			toolCallId: "tc-sub-1",
			name: "invoke_subagent",
			status: "running",
			args: {
				Role: "Code Reviewer",
				Model: "inherit",
				Prompt: "SECRET_PROMPT_DETAILS",
			},
		});
		expect(subStart.tasksUpdated).toBe(true);
		expect(subStart.suppressPreview).toBe(true);
		expect(tracker.getTasks()).toEqual([
			{
				id: "tc-sub-1",
				kind: "subagent",
				name: "Code Reviewer",
				running: true,
				model: "claude-sonnet-4-6",
				effort: "Extra",
			},
		]);

		// invoke_subagent completes immediately when spawning asynchronously; MUST stay running until killed or finalizeTurn
		tracker.ingestToolUpdate({
			sessionUpdate: "tool_call_update",
			toolCallId: "tc-sub-1",
			status: "completed",
			rawOutput: {
				conversationId: "conv-sub-999",
				progress: "SECRET_CHILD_THOUGHT_XYZ nested tool: bash step 2/5",
			},
		});
		expect(tracker.getTasks().find((t) => t.name === "Code Reviewer")?.running).toBe(true);

		// Subagent without initial args gets real Role & Model when tool_call_update arrives later
		tracker.ingestToolUpdate({
			sessionUpdate: "tool_call",
			toolCallId: "tc-sub-2",
			name: "invoke_subagent",
			status: "in_progress",
		});
		tracker.ingestToolUpdate({
			sessionUpdate: "tool_call_update",
			toolCallId: "tc-sub-2",
			name: "invoke_subagent",
			status: "completed",
			args: {
				Role: "Fast Search",
				Model: "flash_lite",
				Effort: "low",
			},
		});
		const sub2 = tracker.getTasks().find((t) => t.id === "tc-sub-2");
		expect(sub2?.name).toBe("Fast Search");
		expect(sub2?.model).toBe("Flash Lite");
		expect(sub2?.effort).toBe("Low");
		expect(sub2?.running).toBe(true);

		// Kill conv-sub-999 via manage_subagents kill
		const killOne = tracker.ingestToolUpdate({
			sessionUpdate: "tool_call",
			toolCallId: "tc-kill-1",
			name: "manage_subagents",
			status: "completed",
			args: { Action: "kill", ConversationIds: ["conv-sub-999"] },
		});
		expect(killOne.tasksUpdated).toBe(true);
		expect(tracker.getTasks().find((t) => t.name === "Code Reviewer")?.running).toBe(false);
		expect(tracker.getTasks().find((t) => t.name === "Fast Search")?.running).toBe(true);

		// Daemon run_command + daemon schedule + one-shot schedule
		tracker.ingestToolUpdate({
			sessionUpdate: "tool_call",
			toolCallId: "tc-daemon-cmd",
			name: "run_command",
			status: "running",
			args: { CommandLine: "bun run dev", IsDaemon: true },
			rawOutput: { TaskId: "task-dev-1" },
		});
		tracker.ingestToolUpdate({
			sessionUpdate: "tool_call",
			toolCallId: "tc-cron-1",
			name: "schedule",
			status: "completed",
			args: { CronExpression: "*/5 * * * *", IsDaemon: true },
			rawOutput: { TaskId: "cron-daemon-1" },
		});
		tracker.ingestToolUpdate({
			sessionUpdate: "tool_call",
			toolCallId: "tc-timer-1",
			name: "schedule",
			status: "running",
			args: { DurationSeconds: 30, Prompt: "Check status" },
			rawOutput: { TaskId: "timer-oneshot-1" },
		});

		// finalizeTurn stops subagents and non-daemon tasks, keeps IsDaemon tasks running
		tracker.finalizeTurn();
		const afterFinalize = tracker.getTasks();
		expect(afterFinalize.find((t) => t.name === "Fast Search")?.running).toBe(false);
		expect(afterFinalize.find((t) => t.name === "bun run dev")?.running).toBe(true);
		expect(afterFinalize.find((t) => t.name === "cron (*/5 * * * *)")?.running).toBe(true);
		expect(afterFinalize.find((t) => t.name === "timer (30s)")?.running).toBe(false);

		// manage_task kill stops daemon task
		tracker.ingestToolUpdate({
			sessionUpdate: "tool_call",
			toolCallId: "tc-kill-task",
			name: "manage_task",
			status: "completed",
			args: { Action: "kill", TaskId: "cron-daemon-1" },
		});
		expect(tracker.getTasks().find((t) => t.name === "cron (*/5 * * * *)")?.running).toBe(false);

		const rendered = renderTasksMarkdown(tracker.getTasks());
		expect(rendered).toContain("| Subagent / Task | Status | Model | Effort |");
		expect(rendered).toContain("| **Code Reviewer** | ○ Not running | `claude-sonnet-4-6` | `Extra` |");
		expect(rendered).toContain("| **Fast Search** | ○ Not running | `Flash Lite` | `Low` |");
		expect(rendered).toContain("| **bun run dev** | ● Running | `claude-sonnet-4-6` | `Extra` |");
		expect(rendered).toContain("| **cron (*/5 * * * *)** | ○ Not running | `claude-sonnet-4-6` | `Extra` |");
		expect(rendered).not.toContain("SECRET_CHILD_THOUGHT_XYZ");
		expect(rendered).not.toContain("SECRET_PROMPT_DETAILS");
		expect(rendered).not.toContain("nested tool: bash");
		expect(rendered).not.toContain("SECRET_INTERNAL_PEER_LOG");
	});
});

describe("M4 executeTurn integration (R3 + R4 + R5 + draftStreamer + group status)", () => {
	function setupTurnHarness(scripted: {
		updates?: AcpSessionUpdate[];
		promptError?: Error;
		cacheUsage?: { used: number; size: number };
		promptUsage?: {
			inputTokens?: number;
			outputTokens?: number;
			thoughtTokens?: number;
			totalTokens?: number;
		};
		modelLabel?: string;
	}) {
		const root = makeTempDir("acpbot-m4-");
		const dataDir = join(root, "data");
		const cwd = join(root, "proj");
		mkdirSync(dataDir, { recursive: true });
		mkdirSync(cwd, { recursive: true });

		const store = new SessionStore(dataDir);
		stores.push(store);
		const listeners = new Map<string, Set<(u: AcpSessionUpdate) => void>>();

		const cache: AcpSessionCache = {
			sessionId: "sess-m4-1",
			configOptions: [
				{
					id: "model",
					name: "Model",
					type: "select",
					currentValue: "claude-sonnet-4-6",
					options: scripted.modelLabel
						? [{ value: "claude-sonnet-4-6", name: scripted.modelLabel }]
						: [],
				},
				{ id: "thought_level", name: "Thought", type: "select", currentValue: "high", options: [] },
			] as AcpConfigOption[],
			availableCommands: [],
			usage: scripted.cacheUsage,
		};

		const acp = {
			isSessionAttached: () => true,
			getSessionCache: () => cache,
			onSessionUpdate: (sid: string, fn: (u: AcpSessionUpdate) => void) => {
				let set = listeners.get(sid);
				if (!set) {
					set = new Set();
					listeners.set(sid, set);
				}
				set.add(fn);
				return () => set?.delete(fn);
			},
			newSession: async () => ({ sessionId: "sess-m4-1" } as AcpSessionState),
			resumeSession: async () => ({ sessionId: "sess-m4-1" } as AcpSessionState),
			loadSession: async () => ({ sessionId: "sess-m4-1" } as AcpSessionState),
			setMode: async () => {},
			setModel: async () => {},
			setConfigOption: async () => cache.configOptions,
			prompt: async (sid: string) => {
				if (scripted.promptError) {
					throw scripted.promptError;
				}
				const set = listeners.get(sid) ?? new Set();
				for (const u of scripted.updates ?? []) {
					await new Promise((r) => setTimeout(r, 5));
					for (const fn of set) fn(u);
				}
				await new Promise((r) => setTimeout(r, 5));
				return { stopReason: "end_turn", usage: scripted.promptUsage };
			},
			cancel: () => {},
		} as unknown as AcpClient;

		store.upsertChatSession(chatKey(1001), { sessionId: "sess-m4-1", cwd });
		store.upsertChatSession(chatKey(-2002), { sessionId: "sess-m4-1", cwd });

		const config: AppConfig = {
			telegramBotToken: "123:TEST",
			allowedUserIds: new Set([42]),
			telegramApiRoot: "https://api.telegram.org",
			defaultCwd: cwd,
			agyBin: "agy",
			acpSkipPermissions: true,
			acpSandbox: false,
			dataDir,
		};
		const deps: BotDeps = {
			config,
			store,
			acp,
			permissions: {
				bindSession() {},
				unbindSession() {},
				cancelForSession() {},
			} as unknown as PermissionBroker,
			mcpBridge: {
				registerTarget() {},
				getServerSpec: () => ({ type: "http", name: "telegram", url: "http://127.0.0.1:0", headers: [] }),
			} as unknown as TelegramMcpBridge,
		};

		const bot = new Bot("123:TEST");
		const apiCalls: Array<{ method: string; payload: Record<string, unknown> }> = [];
		const draftCalls: Array<Record<string, unknown>> = [];

		bot.api.config.use(async (_prev, method, payload) => {
			apiCalls.push({ method, payload: payload as Record<string, unknown> });
			if (method === "sendMessage" || method === "sendRichMessage" || method === "editMessageText") {
				return {
					ok: true,
					result: {
						message_id: 500 + apiCalls.length,
						date: Math.floor(Date.now() / 1000),
						chat: { id: Number((payload as Record<string, unknown>).chat_id ?? 1001), type: "private" },
						text: "ok",
					},
				} as never;
			}
			return { ok: true, result: true } as never;
		});

		const fakeRaw = new Proxy(bot.api.raw as unknown as Record<string, unknown>, {
			get(target, prop, receiver) {
				if (prop === "sendRichMessageDraft") {
					return async (payload: Record<string, unknown>) => {
						draftCalls.push(payload);
						return true;
					};
				}
				return Reflect.get(target, prop, receiver);
			},
		});
		const fakeApi = new Proxy(bot.api, {
			get(target, prop, receiver) {
				if (prop === "raw") return fakeRaw;
				return Reflect.get(target, prop, receiver);
			},
		});

		const makeCtx = (chatId: number) =>
			({
				chat: { id: chatId, type: chatId > 0 ? "private" : "supergroup" },
				from: { id: 42, is_bot: false, first_name: "Test" },
				message: {
					message_id: 77,
					date: Math.floor(Date.now() / 1000),
					chat: { id: chatId, type: chatId > 0 ? "private" : "supergroup" },
					text: "run check",
				},
				api: fakeApi,
			}) as unknown as Parameters<typeof runTurn>[0];

		return { deps, apiCalls, draftCalls, makeCtx };
	}

	test("private turn deduplicates update_steps from Tools, streams steps/tasks to draftStreamer, enhances reply, and blocks subagent leaks", async () => {
		expect(
			renderMiraThinkingText([
				{
					id: "t1",
					round: 1,
					name: "read_file",
					badge: "read",
					title: "Planning",
					preview: "Planning",
					status: "running",
					startTime: Date.now() - 5000,
				},
			]),
		).toContain("Planning");

		const h = setupTurnHarness({
			updates: [
				{
					sessionUpdate: "tool_call",
					toolCallId: "call-steps",
					name: "update_steps",
					kind: "plan",
					status: "in_progress",
					args: {
						steps: [
							{ content: "Analyze logs", status: "done" },
							{ content: "Verify fix", status: "in_progress" },
						],
					},
				},
				{
					sessionUpdate: "tool_call",
					toolCallId: "call-read",
					name: "read_file",
					kind: "read",
					status: "completed",
					args: { Path: "/tmp/app.ts" },
				},
				{
					sessionUpdate: "tool_call",
					toolCallId: "call-sub",
					name: "invoke_subagent",
					status: "running",
					args: {
						Role: "Auditor",
						Model: "inherit",
						Prompt: "LEAK_GUARD_SUBAGENT_PROMPT",
					},
					rawOutput: "LEAK_GUARD_SUBAGENT_RAW_OUTPUT_TOKEN",
				},
				{
					sessionUpdate: "agent_message_chunk",
					content: {
						type: "text",
						text: "Service: Healthy\nLatency: 12ms\nRegion: eu-west",
					},
				},
			],
		});

		await runTurn(h.makeCtx(1001), h.deps, { overrideText: "check status" });

		// Draft streamer received native checkboxes + subagent table in sendRichMessageDraft
		const draftMarkdowns = h.draftCalls
			.map((d) => (d.rich_message as { markdown?: string } | undefined)?.markdown ?? "")
			.join("\n");
		expect(draftMarkdowns).toContain("**Steps** (`1/2`)");
		expect(draftMarkdowns).toContain("- [x] Analyze logs");
		expect(draftMarkdowns).toContain("| Subagent / Task | Status | Model | Effort |");
		expect(draftMarkdowns).toContain("Auditor");
		expect(draftMarkdowns).toContain("Waiting on Auditor");
		expect(draftMarkdowns).not.toContain("LEAK_GUARD_SUBAGENT");

		// Final sent message has enhanced R3 reply + native R4 steps + R5 tasks + tools
		const finalSend = [...h.apiCalls]
			.reverse()
			.find((c) => c.method === "sendRichMessage" || c.method === "sendMessage");
		const finalPayload = finalSend?.payload ?? {};
		const finalText = String(
			finalPayload.text ??
				(finalPayload.rich_message as { markdown?: string } | undefined)?.markdown ??
				"",
		);

		expect(finalText).toContain("| **Service** | Healthy |");
		expect(finalText).toContain("| **Latency** | 12ms |");
		expect(finalText).toContain("- [x] Analyze logs");
		expect(finalText).toContain("- [ ] **Verify fix** — *in progress*");
		expect(finalText).toContain("<details open>");
		expect(finalText).toContain("<summary>Steps (1/2)</summary>");
		expect(finalText).toContain("| **Auditor** | ○ Not running | `claude-sonnet-4-6` | `High` |");
		expect(finalText).toContain("Tools (2)"); // read_file + invoke_subagent (update_steps excluded)
		expect(finalText).not.toContain("update_steps");
		expect(finalText).not.toContain("LEAK_GUARD_SUBAGENT");
	});

	test("group turn updates compact group status with step/task summary and deletes status message cleanly", async () => {
		const h = setupTurnHarness({
			updates: [
				{
					sessionUpdate: "plan",
					entries: [
						{ content: "Step A", status: "done" },
						{ content: "Step B", status: "failed" },
					],
				},
				{
					sessionUpdate: "agent_message_chunk",
					content: { type: "text", text: "Note: Group check finished." },
				},
			],
		});

		await runTurn(h.makeCtx(-2002), h.deps, { overrideText: "group check" });

		const edits = h.apiCalls.filter((c) => c.method === "editMessageText");
		expect(edits.length).toBeGreaterThan(0);
		expect(String(edits[0]?.payload.text ?? "")).toContain("Steps 1/2");
		expect(h.apiCalls.some((c) => c.method === "deleteMessage")).toBe(true);

		const finalSend = [...h.apiCalls]
			.reverse()
			.find((c) => c.method === "sendRichMessage" || c.method === "sendMessage");
		const finalText = String(
			finalSend?.payload.text ??
				(finalSend?.payload.rich_message as { markdown?: string } | undefined)?.markdown ??
				"",
		);
		expect(finalText).toContain("> ℹ\uFE0E");
		expect(finalText).toMatch(/(?:\*\*Note:\*\*|<b>Note:<\/b>) Group check finished\./);
		expect(finalText).toContain("- [ ] ~~Step B~~ — **failed**");
	});

	test("error catch alert in executeTurn is sent unmutated without R3 auto-decoration", async () => {
		const h = setupTurnHarness({
			promptError: new Error("ACP connection dropped"),
		});

		await runTurn(h.makeCtx(1001), h.deps, { overrideText: "trigger error" });

		const finalSend = [...h.apiCalls]
			.reverse()
			.find((c) => c.method === "sendRichMessage" || c.method === "sendMessage");
		const finalText = String(
			finalSend?.payload.text ??
				(finalSend?.payload.rich_message as { markdown?: string } | undefined)?.markdown ??
				"",
		);
		expect(finalText).toContain("Error:");
		expect(finalText).toContain("ACP connection dropped");
		expect(finalText).not.toContain("▸ **Error:");
	});

	test("appends plain-text <footer> with model, tokens, and 512k context usage on plain replies", async () => {
		const h = setupTurnHarness({
			modelLabel: "Gemini 4 Hydrogen",
			cacheUsage: { used: 52_200, size: 1_048_576 },
			promptUsage: { totalTokens: 12_400 },
			updates: [
				{
					sessionUpdate: "agent_message_chunk",
					content: { type: "text", text: "All good." },
				},
			],
		});

		await runTurn(h.makeCtx(1001), h.deps, { overrideText: "ping" });

		const finalSend = [...h.apiCalls]
			.reverse()
			.find((c) => c.method === "sendRichMessage" || c.method === "sendMessage");
		const finalText = String(
			finalSend?.payload.text ??
				(finalSend?.payload.rich_message as { markdown?: string } | undefined)?.markdown ??
				"",
		);
		expect(finalText).toContain("<footer>Gemini 4 Hydrogen · 12.4k tok · 52.2k/512k (10.2%)</footer>");
	});

	test("always appends metrics <footer> as the final line below agent footer and buttons", async () => {
		const dup = setupTurnHarness({
			modelLabel: "Gemini 4 Hydrogen",
			cacheUsage: { used: 52_200, size: 1_000_000 },
			promptUsage: { totalTokens: 8_100 },
			updates: [
				{
					sessionUpdate: "agent_message_chunk",
					content: { type: "text", text: "Custom reply\n\n<footer>Already here</footer>" },
				},
			],
		});
		await runTurn(dup.makeCtx(1001), dup.deps, { overrideText: "dup" });
		const dupSend = [...dup.apiCalls]
			.reverse()
			.find((c) => c.method === "sendRichMessage" || c.method === "sendMessage");
		const dupText = String(
			dupSend?.payload.text ??
				(dupSend?.payload.rich_message as { markdown?: string } | undefined)?.markdown ??
				"",
		);
		expect(dupText.match(/<footer/gi)?.length).toBe(2);
		expect(dupText).toContain("<footer>Already here</footer>");
		expect(dupText.endsWith("<footer>Gemini 4 Hydrogen · 8.1k tok · 52.2k/512k (10.2%)</footer>")).toBe(
			true,
		);

		const fenced = setupTurnHarness({
			modelLabel: "Model <A&B>",
			cacheUsage: { used: 420_000, size: 1_048_576 },
			promptUsage: { inputTokens: 2000, outputTokens: 500 },
			updates: [
				{
					sessionUpdate: "agent_message_chunk",
					content: {
						type: "text",
						text: "Example:\n```html\n<footer>sample</footer>\n```\n\n<tg-button-row><tg-button type=\"url\" url=\"https://example.com\">Open</tg-button></tg-button-row>",
					},
				},
			],
		});
		await runTurn(fenced.makeCtx(1001), fenced.deps, { overrideText: "fence" });
		const fencedSend = [...fenced.apiCalls]
			.reverse()
			.find((c) => c.method === "sendRichMessage" || c.method === "sendMessage");
		const fencedText = String(
			fencedSend?.payload.text ??
				(fencedSend?.payload.rich_message as { markdown?: string } | undefined)?.markdown ??
				"",
		);
		const realFooter = "<footer>Model &lt;A&amp;B&gt; · 2.5k tok · 420k/512k (82%) · /compact</footer>";
		expect(fencedText.endsWith(realFooter)).toBe(true);
		expect(fencedText.indexOf(realFooter)).toBeGreaterThan(fencedText.indexOf('<tg-button type="url"'));
	});
});
