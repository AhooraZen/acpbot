import { describe, expect, test } from "bun:test";
import { normalizeStepStatus, renderStepsMarkdown, TurnProgressTracker } from "../src/acp/turn-progress";
import { createLiveDraftStreamer } from "../src/telegram/utils/draft-streamer";
import { enhanceReplyToRichMarkdown } from "../src/telegram/utils/rich-auto";

describe("Gate 2 regressions: R3 rich-auto protection", () => {
	test("preserves nested fenced code blocks (4-backtick outer fence around 3-backtick inner fence)", () => {
		const input = [
			"````markdown",
			"Example:",
			"```",
			"Note: inside inner fence",
			"Key1: val1",
			"Key2: val2",
			"Key3: val3",
			"```",
			"After inner fence:",
			"Note: still inside outer fence",
			"KeyA: 1",
			"KeyB: 2",
			"KeyC: 3",
			"````",
		].join("\n");

		expect(enhanceReplyToRichMarkdown(input)).toBe(input);
	});

	test("preserves nested tilde fences (4-tilde outer fence around 3-tilde inner fence)", () => {
		const input = [
			"~~~~text",
			"~~~",
			"hello",
			"~~~",
			"Note: still inside outer 4-tilde fence",
			"~~~~",
		].join("\n");

		expect(enhanceReplyToRichMarkdown(input)).toBe(input);
	});

	test("preserves Python traceback blocks following prose without injecting bullet markers", () => {
		const input = [
			"Run failed:",
			"Traceback (most recent call last):",
			'  File "app.py", line 10, in <module>',
			"    result = 1 / 0",
			"ZeroDivisionError: division by zero",
		].join("\n");

		const out = enhanceReplyToRichMarkdown(input);
		expect(out).not.toContain("▪     result");
		expect(out).not.toContain("▸ result = 1 / 0");
		expect(out).toContain("    result = 1 / 0");
	});
});

describe("Gate 2 regressions: R4/R5 TurnProgressTracker & draftStreamer", () => {
	test("normalizeStepStatus maps space-separated in-progress variants to in_progress", () => {
		expect(normalizeStepStatus("in progress")).toBe("in_progress");
		expect(normalizeStepStatus("CORTEX_STEP_STATUS_IN PROGRESS")).toBe("in_progress");
	});

	test("foreground run_command with IsDaemon: false is not misclassified as running background task when stdout mentions daemon", () => {
		const tracker = new TurnProgressTracker(() => ({
			cache: {
				sessionId: "s1",
				configOptions: [
					{ id: "model", name: "Model", currentValue: "claude-sonnet", options: [] },
					{ id: "thought_level", name: "Effort", currentValue: "high", options: [] },
				],
			} as never,
		}));

		const disp = tracker.ingestToolUpdate({
			sessionUpdate: "tool_call_update",
			toolCallId: "cmd-fg-1",
			name: "run_command",
			status: "completed",
			args: { CommandLine: "./acpbot.sh status", IsDaemon: false },
			rawOutput: "acpbot daemon is running in the background",
		} as never);

		expect(disp.isSubagentOrTaskTool).toBe(false);
		expect(tracker.getTasks()).toHaveLength(0);
	});

	test("draftStreamer buildProgressSection clipping preserves balanced Markdown markers", async () => {
		const manySteps = Array.from({ length: 100 }, (_, i) => ({
			label: `Step ${i + 1} with **bold** and \`code\` and some extra padding text to overflow 1800 chars`,
			status: (i % 2 === 0 ? "done" : "undone") as "done" | "undone",
		}));
		const stepsMd = renderStepsMarkdown(manySteps, { maxChars: 2400 });
		const draftPayloads: string[] = [];

		const streamer = createLiveDraftStreamer({
			api: {
				raw: {
					sendRichMessageDraft: async (p: { rich_message?: { markdown?: string } }) => {
						if (p.rich_message?.markdown) draftPayloads.push(p.rich_message.markdown);
						return true;
					},
				},
			} as never,
			chatId: 123,
			isPrivateChat: true,
			throttleMs: 0,
		});

		streamer.updateSteps(stepsMd);
		streamer.pushDelta("Hello **world** ".repeat(50));
		await streamer.waitForInFlight();
		streamer.stop();

		const lastDraft = draftPayloads[draftPayloads.length - 1] ?? "";
		const backtickCount = (lastDraft.match(/`/g) ?? []).length;
		const boldCount = (lastDraft.match(/\*\*/g) ?? []).length;
		expect(backtickCount % 2).toBe(0);
		expect(boldCount % 2).toBe(0);
	});
});
