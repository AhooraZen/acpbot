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
	renderGroupProgressHtml,
	renderGroupProgressRichMarkdown,
	renderStepsMarkdown,
	renderTasksMarkdown,
	stepStatusIcon,
	TurnProgressTracker,
	wrapGroupCollapsedOutput,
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
import { abortActiveTurn } from "../src/telegram/utils/active-turns";
import {
	formatDurationShort,
	renderMiraThinkingText,
	renderSingleLineToolMarkdown,
	renderToolStatusTable,
	type ToolPipelineItem,
} from "../src/telegram/utils/formatter/cards";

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
		expect(md).toContain("**Steps** (`1/5`) `█░░░░░`\n\n");
		expect(md).toContain("- [x] Inspect codebase");
		expect(md).toContain("- [ ] **Edit handler** — *in progress*");
		expect(md).toContain("- [ ] ~~Run migration~~ — **failed**");
		expect(md).toContain("- [ ] ~~Legacy check~~ — *skipped*");
		expect(md).toContain("- [ ] Final deploy");

		const windowed = renderStepsMarkdown([
			...Array.from({ length: 7 }, (_, i) => ({
				label: `Done ${i + 1}`,
				status: "done" as const,
			})),
			{ label: "Active 8", status: "in_progress" },
			{ label: "Pending 9", status: "undone" },
			{ label: "Pending 10", status: "undone" },
		]);
		expect(windowed).toContain("**Steps** (`7/10`)");
		expect(windowed).toContain("… 4 earlier");
		expect(windowed).toContain("- [ ] **Active 8** — *in progress*");
		expect(windowed).toContain("- [ ] Pending 10");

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
		const editPayload = edits[0]?.payload ?? {};
		const editRichMd = String(
			(editPayload.rich_message as { markdown?: string } | undefined)?.markdown ??
				editPayload.text ??
				"",
		);
		expect(editRichMd).toContain("Steps 1/2");
		expect(editRichMd).toContain("<aside>");
		expect(editRichMd).not.toContain("<tg-thinking>");
		expect(editRichMd).toContain('data="turn:stop"');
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

describe("Swarm mode, group HTML tool display, background flush, and stop snapshot", () => {
	test("tracks swarm title, sharded workers, kill, status, and morphs roster markdown", () => {
		const tracker = new TurnProgressTracker(() => ({
			cache: {
				sessionId: "s-swarm",
				configOptions: [
					{ id: "model", name: "Model", type: "select", currentValue: "gemini-4", options: [] },
					{ id: "thought_level", name: "Thought", type: "select", currentValue: "high", options: [] },
				],
				availableCommands: [],
			},
		}));

		const titleDisp = tracker.ingestToolUpdate({
			sessionUpdate: "tool_call",
			toolCallId: "sw-title",
			name: "swarm",
			status: "completed",
			args: { action: "title", title: "Fix acpbot" },
		});
		expect(titleDisp.hideFromToolList).toBe(true);
		expect(tracker.hasSwarm()).toBe(true);
		expect(tracker.getSwarmTitle()).toBe("Fix acpbot");

		const addDisp = tracker.ingestToolUpdate({
			sessionUpdate: "tool_call",
			toolCallId: "sw-add-1",
			name: "swarm",
			status: "completed",
			args: { action: "add", name: "worker", tasks: ["slice-a", "slice-b"], model: "flash" },
		});
		expect(addDisp.tasksUpdated).toBe(true);
		expect(tracker.getTasks()).toHaveLength(2);
		expect(tracker.hasRunningSubagentsOrSwarms()).toBe(true);
		expect(tracker.getRunningTaskNames()).toEqual(["@worker-1", "@worker-2"]);

		const statusDisp = tracker.ingestToolUpdate({
			sessionUpdate: "tool_call",
			toolCallId: "sw-stat",
			name: "swarm",
			status: "completed",
			args: { action: "status" },
		});
		expect(statusDisp.hideFromToolList).toBe(true);
		expect(statusDisp.tasksUpdated).toBe(false);

		const killDisp = tracker.ingestToolUpdate({
			sessionUpdate: "tool_call",
			toolCallId: "sw-kill-1",
			name: "swarm",
			status: "completed",
			args: { action: "kill", name: "worker-1" },
		});
		expect(killDisp.tasksUpdated).toBe(true);

		const md = tracker.renderTasks();
		expect(md).toContain("**Fix acpbot** (`1/2` active)");
		expect(md).toContain("| Member / Task | Status | Model | Effort |");
		expect(md).toContain("| **@worker-1** | ○ Idle | `Flash` | `High` |");
		expect(md).toContain("| **@worker-2** | ● Active | `Flash` | `High` |");

		tracker.finalizeTurn();
		expect(tracker.hasRunningTasks()).toBe(false);
	});

	test("renderGroupProgressHtml renders clean escaped HTML with no raw markdown leakage", () => {
		const html = renderGroupProgressHtml({
			tools: [
				{
					name: "read_file",
					preview: "src/<app>.ts",
					status: "done",
					startTime: Date.now() - 400,
					durationMs: 400,
				},
				{
					name: "run_command",
					preview: "bun test && lint",
					status: "running",
					startTime: Date.now() - 3200,
				},
			],
			steps: [
				{ label: "Inspect <files>", status: "done" },
				{ label: "Run tests", status: "in_progress" },
			],
			tasks: [
				{
					id: "w1",
					kind: "subagent",
					name: "turn-lifecycle",
					running: true,
					model: "Gemini 4",
					effort: "High",
					isSwarm: true,
				},
			],
			elapsedMs: 12_300,
			swarmTitle: "Polish & Fix",
		});

		expect(html).toContain("<blockquote><b>Polish &amp; Fix</b> · <code>1/1 active</code>");
		expect(html).toContain("<b>Steps 1/2</b> — Run tests");
		expect(html).toContain("✓ <code>read_file</code> · src/&lt;app&gt;.ts");
		expect(html).toContain("● <b>@turn-lifecycle</b> <code>Gemini 4</code>");
		expect(html).not.toContain("**");
	});

	test("renderGroupProgressRichMarkdown emits Bot API 10.4 rich blocks without draft-only thinking", () => {
		const md = renderGroupProgressRichMarkdown({
			tools: [
				{
					name: "read_file",
					preview: "src/<app>.ts",
					status: "done",
					startTime: Date.now() - 400,
					durationMs: 400,
				},
				{
					name: "run_command",
					preview: "bun test && lint",
					status: "running",
					startTime: Date.now() - 3200,
				},
			],
			steps: [
				{ label: "Inspect <files>", status: "done" },
				{ label: "Run tests", status: "in_progress" },
			],
			tasks: [
				{
					id: "w1",
					kind: "subagent",
					name: "turn-lifecycle",
					running: true,
					model: "Gemini 4",
					effort: "High",
					isSwarm: true,
				},
			],
			elapsedMs: 12_300,
			swarmTitle: "Polish & Fix",
		});

		expect(md).not.toContain("<tg-thinking>");
		expect(md).toContain("<aside>**Polish & Fix** · ==1/1 active==<cite>12s</cite></aside>");
		expect(md).toContain("- [x] Inspect &lt;files&gt;");
		expect(md).toContain("- [ ] **Run tests** — *in progress*");
		expect(md).toContain("| Tool | Target | Time |");
		expect(md).toContain("| ✓ `read_file` | src/&lt;app&gt;.ts | 0.4s |");
		expect(md).toContain("| **@turn-lifecycle** | ● Active | `Gemini 4` |");
		expect(md).toContain("<footer>1/2 tools · Steps 1/2 · 1 running · ==12s==</footer>");
		expect(md).toContain('<tg-button type="callback_data" style="danger" data="turn:stop">Stop</tg-button>');
	});

	test("flushes response while background task runs, edits on new output, and sends completion message", async () => {
		const root = makeTempDir("acpbot-bg-");
		const dataDir = join(root, "data");
		const cwd = join(root, "proj");
		mkdirSync(dataDir, { recursive: true });
		mkdirSync(cwd, { recursive: true });

		const store = new SessionStore(dataDir);
		stores.push(store);
		store.upsertChatSession(chatKey(3001), { sessionId: "sess-bg-1", cwd });
		const listeners = new Map<string, Set<(u: AcpSessionUpdate) => void>>();

		let finishPrompt!: () => void;
		const promptGate = new Promise<void>((r) => {
			finishPrompt = r;
		});

		const acp = {
			isSessionAttached: () => true,
			getSessionCache: () => ({
				sessionId: "sess-bg-1",
				configOptions: [
					{ id: "model", name: "Model", type: "select", currentValue: "gemini-4", options: [] },
				],
				availableCommands: [],
			}),
			onSessionUpdate: (sid: string, fn: (u: AcpSessionUpdate) => void) => {
				let set = listeners.get(sid);
				if (!set) {
					set = new Set();
					listeners.set(sid, set);
				}
				set.add(fn);
				return () => set?.delete(fn);
			},
			prompt: async (sid: string) => {
				const emit = (u: AcpSessionUpdate) => {
					for (const fn of listeners.get(sid) ?? []) fn(u);
				};
				emit({
					sessionUpdate: "tool_call",
					toolCallId: "bg-1",
					name: "run_command",
					status: "running",
					args: { CommandLine: "bun run build", IsDaemon: true },
					rawOutput: { TaskId: "task-bg-1" },
				});
				emit({
					sessionUpdate: "agent_message_chunk",
					content: { type: "text", text: "Build started in background." },
				});
				await promptGate;
				emit({
					sessionUpdate: "agent_message_chunk",
					content: { type: "text", text: " Done!" },
				});
				return { stopReason: "end_turn", usage: { totalTokens: 1200 } };
			},
			cancel: () => {},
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
			} as unknown as PermissionBroker,
			mcpBridge: {
				registerTarget() {},
				getServerSpec: () => ({ type: "http", name: "telegram", url: "http://127.0.0.1:0", headers: [] }),
			} as unknown as TelegramMcpBridge,
		};

		const bot = new Bot("123:TEST");
		const apiCalls: Array<{ method: string; payload: Record<string, unknown> }> = [];
		bot.api.config.use(async (_prev, method, payload) => {
			apiCalls.push({ method, payload: payload as Record<string, unknown> });
			return {
				ok: true,
				result: {
					message_id: 700 + apiCalls.length,
					date: Math.floor(Date.now() / 1000),
					chat: { id: 3001, type: "private" },
					text: "ok",
				},
			} as never;
		});

		const ctx = {
			chat: { id: 3001, type: "private" },
			from: { id: 42, is_bot: false, first_name: "Test" },
			message: {
				message_id: 11,
				date: Math.floor(Date.now() / 1000),
				chat: { id: 3001, type: "private" },
				text: "build it",
			},
			api: bot.api,
		} as unknown as Parameters<typeof runTurn>[0];

		const turnPromise = runTurn(ctx, deps, {
			overrideText: "build it",
			bgCommandIdleMs: 40,
			longRunningFlushMs: 500,
			partialEditThrottleMs: 20,
		});

		await new Promise((r) => setTimeout(r, 120));
		const sendsBeforeDone = apiCalls.filter((c) => c.method === "sendRichMessage" || c.method === "sendMessage");
		expect(sendsBeforeDone.length).toBeGreaterThanOrEqual(1);
		const flushedText = String(
			sendsBeforeDone[0]?.payload.text ??
				(sendsBeforeDone[0]?.payload.rich_message as { markdown?: string } | undefined)?.markdown ??
				"",
		);
		expect(flushedText).toContain("Build started in background.");
		expect(flushedText).toContain("Still running:");

		finishPrompt();
		await turnPromise;

		const edits = apiCalls.filter((c) => c.method === "editMessageText");
		expect(edits.length).toBeGreaterThanOrEqual(1);
		const allSentTexts = apiCalls
			.filter((c) => c.method === "sendRichMessage" || c.method === "sendMessage")
			.map((c) =>
				String(
					c.payload.text ??
						(c.payload.rich_message as { markdown?: string } | undefined)?.markdown ??
						"",
				),
			);
		expect(allSentTexts.some((t) => t.includes("The agent completed"))).toBe(true);
	});

	test("user_stop delivers already-generated response, tools called, and token usage", async () => {
		const root = makeTempDir("acpbot-stop-");
		const dataDir = join(root, "data");
		const cwd = join(root, "proj");
		mkdirSync(dataDir, { recursive: true });
		mkdirSync(cwd, { recursive: true });

		const store = new SessionStore(dataDir);
		stores.push(store);
		store.upsertChatSession(chatKey(4001), { sessionId: "sess-stop-1", cwd });
		const listeners = new Map<string, Set<(u: AcpSessionUpdate) => void>>();

		let abortSeen!: () => void;
		const cancelledGate = new Promise<void>((r) => {
			abortSeen = r;
		});

		const acp = {
			isSessionAttached: () => true,
			getSessionCache: () => ({
				sessionId: "sess-stop-1",
				configOptions: [
					{ id: "model", name: "Model", type: "select", currentValue: "gemini-4", options: [] },
				],
				availableCommands: [],
			}),
			onSessionUpdate: (sid: string, fn: (u: AcpSessionUpdate) => void) => {
				let set = listeners.get(sid);
				if (!set) {
					set = new Set();
					listeners.set(sid, set);
				}
				set.add(fn);
				return () => set?.delete(fn);
			},
			prompt: async (sid: string, _blocks: unknown, signal?: AbortSignal) => {
				const emit = (u: AcpSessionUpdate) => {
					for (const fn of listeners.get(sid) ?? []) fn(u);
				};
				emit({
					sessionUpdate: "tool_call",
					toolCallId: "t-stop-1",
					name: "read_file",
					status: "completed",
					args: { Path: "src/index.ts" },
				});
				emit({
					sessionUpdate: "agent_message_chunk",
					content: { type: "text", text: "Partial answer before stop." },
				});
				signal?.addEventListener("abort", () => abortSeen(), { once: true });
				await cancelledGate;
				return { stopReason: "cancelled", usage: { totalTokens: 3400 } };
			},
			cancel: () => {},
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
			} as unknown as PermissionBroker,
			mcpBridge: {
				registerTarget() {},
				getServerSpec: () => ({ type: "http", name: "telegram", url: "http://127.0.0.1:0", headers: [] }),
			} as unknown as TelegramMcpBridge,
		};

		const bot = new Bot("123:TEST");
		const apiCalls: Array<{ method: string; payload: Record<string, unknown> }> = [];
		bot.api.config.use(async (_prev, method, payload) => {
			apiCalls.push({ method, payload: payload as Record<string, unknown> });
			return {
				ok: true,
				result: {
					message_id: 800 + apiCalls.length,
					date: Math.floor(Date.now() / 1000),
					chat: { id: 4001, type: "private" },
					text: "ok",
				},
			} as never;
		});

		const ctx = {
			chat: { id: 4001, type: "private" },
			from: { id: 42, is_bot: false, first_name: "Test" },
			message: {
				message_id: 19,
				date: Math.floor(Date.now() / 1000),
				chat: { id: 4001, type: "private" },
				text: "analyze",
			},
			api: bot.api,
		} as unknown as Parameters<typeof runTurn>[0];

		const turnPromise = runTurn(ctx, deps, { overrideText: "analyze" });
		await new Promise((r) => setTimeout(r, 30));
		expect(abortActiveTurn(4001, "user_stop", 42)).toBe(true);
		await turnPromise;

		const finalSend = [...apiCalls]
			.reverse()
			.find((c) => c.method === "sendRichMessage" || c.method === "sendMessage");
		const text = String(
			finalSend?.payload.text ??
				(finalSend?.payload.rich_message as { markdown?: string } | undefined)?.markdown ??
				"",
		);
		expect(text).toContain("Partial answer before stop.");
		expect(text).toContain("Tools (1)");
		expect(text).toContain("3.4k tok");
		expect(text).toContain("Stopped");
	});
});

describe("Bot API 10.4 mobile polish, escaping, leak guards, and hot-renderer performance", () => {
	test("renderToolStatusTable renders mobile 3-column GFM table with monochrome icons, safe escaping, and row cap", () => {
		const now = Date.now();
		const items: ToolPipelineItem[] = [
			{
				id: "t1",
				round: 1,
				name: "read_file",
				badge: "read",
				title: "Read file",
				preview: "src/<app>|a`b\nline2.ts",
				status: "done",
				startTime: now - 400,
				durationMs: 400,
			},
			{
				id: "t2",
				round: 2,
				name: "run_command",
				badge: "exec",
				title: "run_command",
				preview: "run_command",
				status: "running",
				startTime: now - 125_000,
				durationMs: 125_000,
			},
			{
				id: "t3",
				round: 3,
				name: "edit_file",
				badge: "edit",
				title: "<tg-thinking>draft leak</tg-thinking>ghp_123456789012345678901234567890",
				preview: "",
				status: "error",
				startTime: now - 1500,
				durationMs: 1500,
			},
		];

		const en = renderToolStatusTable(items, false);
		expect(en).toContain("| Tool | Target | Time |");
		expect(en).toContain("| ✓ `read_file` | src/&lt;app&gt;\\|a'b line2.ts | 0.4s |");
		expect(en).toContain("| ▸ `run_command` | — | 2m 5s |");
		expect(en).toContain("| ✗ `edit_file` | [REDACTED_GITHUB_TOKEN] | 1.5s |");
		expect(en).not.toContain("<tg-thinking>");
		expect(en).not.toContain("draft leak");
		expect(en).not.toContain("ghp_1234567890");

		const fa = renderToolStatusTable(items.slice(0, 1), true);
		expect(fa).toContain("| ابزار | هدف | زمان |");
		expect(fa).toContain("۰.۴ ثانیه");

		const many: ToolPipelineItem[] = Array.from({ length: 24 }, (_, i) => ({
			id: `c-${i}`,
			round: i + 1,
			name: "read_file",
			badge: "read",
			title: `file-${i}.ts`,
			preview: `file-${i}.ts`,
			status: "done",
			startTime: now - 200,
			durationMs: 200,
		}));
		const capped = renderToolStatusTable(many, false);
		expect(capped).toContain("file-23.ts");
		expect(capped).not.toContain("file-0.ts");
		expect(capped).toContain("\n\n*… 4 earlier*");
	});

	test("formatDurationShort, renderMiraThinkingText, and renderSingleLineToolMarkdown format durations cleanly", () => {
		expect(formatDurationShort(0, false)).toBe("0.1s");
		expect(formatDurationShort(420, false)).toBe("0.4s");
		expect(formatDurationShort(12_400, false)).toBe("12s");
		expect(formatDurationShort(120_000, false)).toBe("2m");
		expect(formatDurationShort(125_000, false)).toBe("2m 5s");
		expect(formatDurationShort(3_660_000, false)).toBe("1h 1m");
		expect(formatDurationShort(125_000, true)).toBe("۲ دقیقه ۵ ثانیه");
		expect(formatDurationShort(Number.NaN, false)).toBe("0.1s");

		expect(renderMiraThinkingText([], false, 75)).toBe("▸ Thinking… 1m 15s");
		const now = Date.now();
		const runningTools: ToolPipelineItem[] = [
			{
				id: "a",
				round: 1,
				name: "read_file",
				badge: "read",
				title: "Read config",
				preview: "src/config.ts",
				status: "running",
				startTime: now - 3000,
			},
			{
				id: "b",
				round: 2,
				name: "run_command",
				badge: "exec",
				title: "Running tests",
				preview: "bun test",
				status: "running",
				startTime: now - 2000,
			},
		];
		const thinking = renderMiraThinkingText(runningTools, false, 9);
		expect(thinking).toBe("Running tests (bun test) (+1) · 9s");

		const singleLine = renderSingleLineToolMarkdown(runningTools, false, 9);
		expect(singleLine).toContain("> ▸ `[0/2]` **Running tests** · `bun test` *(+1)* · *9s*");
	});

	test("escapes markdown/HTML safely, strips <tg-thinking>, enforces plain+highlight footer, and preserves tags under tight maxChars", () => {
		const stepsMd = renderStepsMarkdown([
			{ label: "<tg-thinking>secret</tg-thinking>Fix **bold** <aside>", status: "in_progress" },
			{ label: "Skip ~~strike~~ <details>", status: "failed" },
		]);
		expect(stepsMd).not.toContain("<tg-thinking>");
		expect(stepsMd).not.toContain("secret");
		expect(stepsMd).toContain("- [ ] **Fix bold &lt;aside&gt;** — *in progress*");
		expect(stepsMd).toContain("- [ ] ~~Skip strike &lt;details&gt;~~ — **failed**");

		const manySteps = Array.from({ length: 8 }, (_, i) => ({
			label: `Step ${i + 1}`,
			status: (i < 6 ? "done" : i === 6 ? "in_progress" : "undone") as NormalizedStepStatus,
		}));
		const groupMd = renderGroupProgressRichMarkdown({
			tools: [
				{
					name: "edit_file",
					preview: "src/a.ts",
					status: "error",
					startTime: Date.now() - 800,
					durationMs: 800,
				},
			],
			steps: manySteps,
			tasks: [],
			elapsedMs: 65_000,
		});
		expect(groupMd).toContain("*… 3 earlier*");
		expect(groupMd).toContain("- [x] Step 4");
		expect(groupMd).toContain("- [ ] **Step 7** — *in progress*");
		expect(groupMd).toContain("- [ ] Step 8");
		expect(groupMd).toContain("<footer>0/1 tools (1 failed) · Steps 6/8 · ==1m 5s==</footer>");
		// Verify footer strictly contains only plain text + ==highlight== (no bold/italic/code/links)
		const footerMatch = groupMd.match(/<footer>([\s\S]*?)<\/footer>/);
		expect(footerMatch?.[1]).toBeDefined();
		expect(footerMatch?.[1]).not.toMatch(/[*_`[\]]/);

		// Tight maxChars must never chop through <aside>, <footer>, or <tg-button-row>
		const tight = renderGroupProgressRichMarkdown({
			tools: [
				{
					name: "run_command",
					preview: "bun test",
					status: "running",
					startTime: Date.now() - 1000,
				},
			],
			steps: manySteps,
			tasks: [],
			elapsedMs: 12_000,
			maxChars: 240,
		});
		expect(tight).toContain("<aside>");
		expect(tight).toContain("</aside>");
		expect(tight).toContain("<footer>");
		expect(tight).toContain("</footer>");
		expect(tight).toContain("</tg-button-row>");
	});

	test("blocks swarm board coordination leaks, schedule prompt leaks, and memoizes tracker renders", () => {
		const tracker = new TurnProgressTracker();

		const boardPost = tracker.ingestToolUpdate({
			sessionUpdate: "tool_call",
			toolCallId: "pm-1",
			name: "post_message",
			status: "completed",
			args: { text: "INTERNAL_SWARM_BOARD_SECRET_CHAT" },
		});
		const boardRead = tracker.ingestToolUpdate({
			sessionUpdate: "tool_call",
			toolCallId: "rb-1",
			name: "read_board",
			status: "completed",
			rawOutput: "INTERNAL_SWARM_BOARD_HISTORY",
		});
		const boardWait = tracker.ingestToolUpdate({
			sessionUpdate: "tool_call",
			toolCallId: "sw-1",
			name: "swarm_wait",
			status: "running",
		});
		expect(boardPost.suppressPreview).toBe(true);
		expect(boardPost.hideFromToolList).toBe(true);
		expect(boardPost.safePreview).not.toContain("INTERNAL_SWARM_BOARD");
		expect(boardRead.hideFromToolList).toBe(true);
		expect(boardWait.hideFromToolList).toBe(true);

		// schedule without cron/duration must not leak Prompt into task name
		const sched = tracker.ingestToolUpdate({
			sessionUpdate: "tool_call",
			toolCallId: "sc-1",
			name: "schedule",
			status: "running",
			args: { Prompt: "SECRET_INTERNAL_SCHEDULE_PROMPT" },
		});
		expect(sched.tasksUpdated).toBe(true);
		expect(tracker.renderTasks()).not.toContain("SECRET_INTERNAL_SCHEDULE_PROMPT");

		// Memoization returns identical output and invalidates cleanly on mutation
		const tasksSnap1 = tracker.renderTasks();
		const tasksSnap2 = tracker.renderTasks();
		expect(tasksSnap1).toBe(tasksSnap2);
		expect(tasksSnap1).toContain("● Running");

		tracker.finalizeTurn();
		const tasksSnap3 = tracker.renderTasks();
		expect(tasksSnap3).toContain("○ Not running");
		expect(tasksSnap3).not.toBe(tasksSnap1);
	});
});

describe("Group chat single collapsed <details> wrapper (PV untouched)", () => {
	test("renderGroupProgressRichMarkdown wraps thinking, previous output, steps, tools, and tasks in one collapsed <details> with tag-safe maxChars", () => {
		const md = renderGroupProgressRichMarkdown({
			thoughtText: "<tg-thinking>leak</tg-thinking>Inspecting config </details> safely.",
			previousOutput: "Checking logs before editing…",
			tools: [
				{
					name: "read_file",
					preview: "src/config.ts",
					status: "done",
					startTime: Date.now() - 500,
					durationMs: 500,
				},
			],
			steps: [
				{ label: "Read config", status: "done" },
				{ label: "Apply fix", status: "in_progress" },
			],
			tasks: [
				{
					id: "w1",
					kind: "subagent",
					name: "helper",
					running: true,
					model: "Gemini 4",
					effort: "High",
				},
			],
			elapsedMs: 9_000,
		});

		expect(md.match(/<details\b/g)?.length).toBe(1);
		expect(md.match(/<\/details>/g)?.length).toBe(1);
		expect(md).not.toContain("<details open");
		expect(md).not.toContain("<tg-thinking>");
		expect(md).not.toContain("leak");
		expect(md).toContain("<aside>");
		expect(md).toContain("Inspecting config &lt;/details&gt; safely.");
		expect(md).toContain("Checking logs before editing…");
		expect(md).toContain("<footer>1/1 tools · Steps 1/2 · 1 running · ==9.0s==</footer>");
		const detailsClose = md.indexOf("</details>");
		expect(md.indexOf("<aside>")).toBeLessThan(md.indexOf("<details>"));
		expect(md.indexOf("<footer>")).toBeGreaterThan(detailsClose);
		expect(md.indexOf("<tg-button-row>")).toBeGreaterThan(detailsClose);

		// Tight budget clips cleanly inside <details> and keeps </details>, <footer>, and button row intact
		const clipped = renderGroupProgressRichMarkdown({
			thoughtText: "Reasoning line\n".repeat(40),
			previousOutput: "Old progress output\n".repeat(30),
			tools: [],
			steps: [],
			tasks: [],
			elapsedMs: 4_000,
			maxChars: 380,
		});
		expect(clipped.length).toBeLessThanOrEqual(380);
		expect(clipped.match(/<details\b/g)?.length).toBe(1);
		expect(clipped.match(/<\/details>/g)?.length).toBe(1);
		expect(clipped).toContain("<footer>==4.0s==</footer>");
		expect(clipped).toContain("</tg-button-row>");
	});

	test("wrapGroupCollapsedOutput nests Thinking + Tools in an inner collapsed <details> inside the outer collapsed <details>", () => {
		const wrapped = wrapGroupCollapsedOutput({
			body: 'Done! Example: `<tg-button-row></tg-button-row>`\n\n<tg-button-row><tg-button type="url" url="https://example.com">Docs</tg-button></tg-button-row>',
			thoughtText: "<tg-thinking>hidden</tg-thinking>Checked edge cases </details>.",
			intermediateOutput: "Preliminary scan finished.",
			progressMarkdown: "**Steps** (`1/1`)\n\n- [x] Verify",
			toolsMarkdown: "**Tools (1)**\n\n| Tool | Target | Time |\n|:-----|:-------|-----:|\n| ✓ `read_file` | a.ts | 0.2s |",
			footer: "<footer>==Done== · Gemini 4</footer>",
		});

		expect(wrapped.match(/<details\b/g)?.length).toBe(2);
		expect(wrapped.match(/<\/details>/g)?.length).toBe(2);
		expect(wrapped).not.toContain("<details open");
		expect(wrapped).not.toContain("<tg-thinking>");
		expect(wrapped).not.toContain("hidden");
		expect(wrapped).toContain("`<tg-button-row></tg-button-row>`");
		const outerStart = wrapped.indexOf("<details>");
		const innerStart = wrapped.indexOf("<details><summary>Thinking · Tools</summary>");
		const innerEnd = wrapped.indexOf("</details>", innerStart);
		const outerEnd = wrapped.lastIndexOf("</details>");
		expect(innerStart).toBeGreaterThan(outerStart);
		expect(outerEnd).toBeGreaterThan(innerEnd);
		expect(wrapped.indexOf("Done!")).toBeGreaterThan(outerStart);
		expect(wrapped.indexOf("Done!")).toBeLessThan(innerStart);
		expect(wrapped.indexOf("Preliminary scan finished.")).toBeGreaterThan(outerStart);
		expect(wrapped.indexOf("Preliminary scan finished.")).toBeLessThan(innerStart);
		expect(wrapped.indexOf("Checked edge cases &lt;/details&gt;.")).toBeGreaterThan(innerStart);
		expect(wrapped.indexOf("Checked edge cases &lt;/details&gt;.")).toBeLessThan(innerEnd);
		expect(wrapped.indexOf("read_file")).toBeGreaterThan(innerStart);
		expect(wrapped.indexOf("read_file")).toBeLessThan(innerEnd);
		expect(wrapped.indexOf("<footer>==Done== · Gemini 4</footer>")).toBeGreaterThan(innerEnd);
		expect(wrapped.indexOf("<footer>==Done== · Gemini 4</footer>")).toBeLessThan(outerEnd);
		expect(wrapped.indexOf('<tg-button type="url"')).toBeGreaterThan(outerEnd);
	});

	test("group runTurn wraps thinking + pre-tool intermediate output + steps + tools in one collapsed <details>; PV stays untouched", async () => {
		const updates: AcpSessionUpdate[] = [
			{
				sessionUpdate: "agent_thought_chunk",
				content: { type: "text", text: "<tg-thinking>drop</tg-thinking>Checking app state first." },
			},
			{
				sessionUpdate: "agent_message_chunk",
				content: { type: "text", text: "Let me inspect the config..." },
			},
			{
				sessionUpdate: "plan",
				entries: [
					{ content: "Read config", status: "done" },
					{ content: "Report result", status: "in_progress" },
				],
			},
			{
				sessionUpdate: "tool_call",
				toolCallId: "tc-grp-1",
				name: "read_file",
				kind: "read",
				status: "completed",
				args: { Path: "src/config.ts" },
			},
			{
				sessionUpdate: "agent_message_chunk",
				content: {
					type: "text",
					text: 'Final answer: healthy.\n\n<tg-button-row><tg-button type="url" url="https://example.com">Open</tg-button></tg-button-row>',
				},
			},
		];

		// Group chat (chatId < 0)
		const root = makeTempDir("acpbot-grp-details-");
		const dataDir = join(root, "data");
		const cwd = join(root, "proj");
		mkdirSync(dataDir, { recursive: true });
		mkdirSync(cwd, { recursive: true });
		const store = new SessionStore(dataDir);
		stores.push(store);
		store.upsertChatSession(chatKey(-5555), { sessionId: "sess-grp-1", cwd });
		store.upsertChatSession(chatKey(5555), { sessionId: "sess-grp-1", cwd });

		const listeners = new Map<string, Set<(u: AcpSessionUpdate) => void>>();
		const acp = {
			isSessionAttached: () => true,
			getSessionCache: () => ({
				sessionId: "sess-grp-1",
				configOptions: [
					{ id: "model", name: "Model", type: "select", currentValue: "gemini-4", options: [] },
				],
				availableCommands: [],
			}),
			onSessionUpdate: (sid: string, fn: (u: AcpSessionUpdate) => void) => {
				let set = listeners.get(sid);
				if (!set) {
					set = new Set();
					listeners.set(sid, set);
				}
				set.add(fn);
				return () => set?.delete(fn);
			},
			prompt: async (sid: string) => {
				for (const u of updates) {
					await new Promise((r) => setTimeout(r, 5));
					for (const fn of listeners.get(sid) ?? []) fn(u);
				}
				await new Promise((r) => setTimeout(r, 5));
				return { stopReason: "end_turn", usage: { totalTokens: 900 } };
			},
			cancel: () => {},
		} as unknown as AcpClient;

		const runForChat = async (chatId: number) => {
			const apiCalls: Array<{ method: string; payload: Record<string, unknown> }> = [];
			const bot = new Bot("123:TEST");
			bot.api.config.use(async (_prev, method, payload) => {
				apiCalls.push({ method, payload: payload as Record<string, unknown> });
				return {
					ok: true,
					result: {
						message_id: 900 + apiCalls.length,
						date: Math.floor(Date.now() / 1000),
						chat: { id: chatId, type: chatId > 0 ? "private" : "supergroup" },
						text: "ok",
					},
				} as never;
			});
			const ctx = {
				chat: { id: chatId, type: chatId > 0 ? "private" : "supergroup" },
				from: { id: 42, is_bot: false, first_name: "Test" },
				message: {
					message_id: 88,
					date: Math.floor(Date.now() / 1000),
					chat: { id: chatId, type: chatId > 0 ? "private" : "supergroup" },
					text: "check",
				},
				api: bot.api,
			} as unknown as Parameters<typeof runTurn>[0];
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
				} as unknown as PermissionBroker,
				mcpBridge: {
					registerTarget() {},
					getServerSpec: () => ({ type: "http", name: "telegram", url: "http://127.0.0.1:0", headers: [] }),
				} as unknown as TelegramMcpBridge,
			};
			await runTurn(ctx, deps, { overrideText: "check" });
			const finalSend = [...apiCalls]
				.reverse()
				.find((c) => c.method === "sendRichMessage" || c.method === "sendMessage");
			return String(
				finalSend?.payload.text ??
					(finalSend?.payload.rich_message as { markdown?: string } | undefined)?.markdown ??
					"",
			);
		};

		const groupFinal = await runForChat(-5555);
		expect(groupFinal.match(/<details\b/g)?.length).toBe(2);
		expect(groupFinal.match(/<\/details>/g)?.length).toBe(2);
		expect(groupFinal).not.toContain("<details open");
		expect(groupFinal).not.toContain("<tg-thinking>");
		expect(groupFinal).not.toContain("drop");
		const gStart = groupFinal.indexOf("<details>");
		const gInnerStart = groupFinal.indexOf("<details><summary>Thinking · Tools</summary>");
		const gInnerEnd = groupFinal.indexOf("</details>", gInnerStart);
		const gEnd = groupFinal.lastIndexOf("</details>");
		expect(gInnerStart).toBeGreaterThan(gStart);
		expect(gEnd).toBeGreaterThan(gInnerEnd);
		expect(groupFinal.indexOf("Final answer: healthy.")).toBeGreaterThan(gStart);
		expect(groupFinal.indexOf("Final answer: healthy.")).toBeLessThan(gInnerStart);
		expect(groupFinal).not.toContain("Previous output");
		expect(groupFinal).not.toContain("Let me inspect the config...");
		expect(groupFinal.indexOf("Read config")).toBeGreaterThan(gStart);
		expect(groupFinal.indexOf("Read config")).toBeLessThan(gInnerStart);
		expect(groupFinal.indexOf("Checking app state first.")).toBeGreaterThan(gInnerStart);
		expect(groupFinal.indexOf("Checking app state first.")).toBeLessThan(gInnerEnd);
		expect(groupFinal.indexOf("read_file")).toBeGreaterThan(gInnerStart);
		expect(groupFinal.indexOf("read_file")).toBeLessThan(gInnerEnd);
		expect(groupFinal.indexOf("<footer>")).toBeGreaterThan(gInnerEnd);
		expect(groupFinal.indexOf("<footer>")).toBeLessThan(gEnd);
		expect(groupFinal.indexOf('<tg-button type="url"')).toBeGreaterThan(gEnd);

		// PV (chatId > 0) stays completely untouched (separate <details open> Steps + <details> Tools, no thinking dump)
		const pvFinal = await runForChat(5555);
		expect(pvFinal).toContain("<details open>");
		expect(pvFinal).toContain("<summary>Steps (1/2)</summary>");
		expect(pvFinal).toContain("Tools (1)");
		expect(pvFinal.match(/<details\b/g)?.length).toBe(2);
		expect(pvFinal).not.toContain("Checking app state first.");
		expect(pvFinal).toContain("Let me inspect the config...");
	});

	test("Previous output sanitizes <aside>, <cite>, <footer>, and button rows without leaking raw tags", () => {
		const prev =
			'<aside>Running...<cite>repo · branch</cite></aside>\n' +
			'<tg-button-row><tg-button type="callback_data" data="x">Btn</tg-button></tg-button-row>\n' +
			"Note<footer>footer line</footer>";

		const progressMd = renderGroupProgressRichMarkdown({
			steps: [],
			tools: [],
			tasks: [],
			previousOutput: prev,
			includeStopButton: false,
		});
		expect(progressMd).toContain("**Previous output**");
		expect(progressMd).toContain("> Running...\n> — *repo · branch*");
		expect(progressMd).toContain("*footer line*");
		expect(progressMd).not.toContain("Btn");
		expect(progressMd).not.toContain("<tg-button-row>");
		expect(progressMd).not.toContain("&lt;aside&gt;");
		expect(progressMd).not.toContain("&lt;cite&gt;");
		expect(progressMd).not.toContain("<cite>");
		expect(progressMd).not.toContain("<footer>");

		const wrapped = wrapGroupCollapsedOutput({
			body: "Working…",
			intermediateOutput: prev,
		});
		expect(wrapped).toContain("**Previous output**");
		expect(wrapped).toContain("> Running...\n> — *repo · branch*");
		expect(wrapped).toContain("*footer line*");
		expect(wrapped).not.toContain("<tg-button-row>");
		expect(wrapped).not.toContain("<aside>");
		expect(wrapped).not.toContain("&lt;aside&gt;");
		expect(wrapped).not.toContain("<cite>");
		expect(wrapped).not.toContain("&lt;cite&gt;");
		expect(wrapped).not.toContain("<footer>");
	});
});
