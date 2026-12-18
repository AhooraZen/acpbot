import { describe, expect, test } from "bun:test";
import type { Api, Context } from "grammy";
import {
	extractQuestionsFromToolUpdate,
	QuestionBroker,
	stripFallbackQuestionText,
} from "../src/handlers/questions";

function createMockApi() {
	const calls: Array<{ method: string; payload: Record<string, unknown> }> = [];
	const api = {
		raw: {
			sendRichMessage: async (payload: Record<string, unknown>) => {
				calls.push({ method: "sendRichMessage", payload });
				return { message_id: 700 + calls.length };
			},
			editMessageText: async (payload: Record<string, unknown>) => {
				calls.push({ method: "editMessageText", payload });
				return true;
			},
		},
		sendMessage: async (_chatId: number, text: string) => {
			calls.push({ method: "sendMessage", payload: { text } });
			return { message_id: 800 + calls.length };
		},
		editMessageText: async (_chatId: number, _msgId: number, text: string) => {
			calls.push({ method: "editMessageTextHtml", payload: { text } });
			return true;
		},
	} as unknown as Api;
	return { api, calls };
}

function makeCallbackCtx(data: string, userId = 42, messageId = 701) {
	const answers: Array<unknown> = [];
	const ctx = {
		from: { id: userId },
		chat: { id: 1001 },
		callbackQuery: {
			data,
			message: { message_id: messageId, chat: { id: 1001 }, date: 1_700_000_000 },
		},
		answerCallbackQuery: async (opts?: unknown) => {
			answers.push(opts);
			return true;
		},
	} as unknown as Context;
	return { ctx, answers };
}

describe("Antigravity ask_question interactive broker", () => {
	test("extracts questions from ACP tool_call and strips plain-text fallback cleanly", () => {
		const questions = extractQuestionsFromToolUpdate({
			sessionUpdate: "tool_call",
			toolCallId: "call_1",
			name: "ask_question",
			status: "in_progress",
			args: {
				questions: [
					{
						question: "Which database should we use?",
						options: ["(Recommended) SQLite", "PostgreSQL"],
						is_multi_select: false,
					},
				],
			},
		});
		expect(questions).toEqual([
			{
				question: "Which database should we use?",
				options: ["(Recommended) SQLite", "PostgreSQL"],
				isMultiSelect: false,
			},
		]);

		const stripped = stripFallbackQuestionText(
			"Before I proceed:\n\nWhich database should we use?\n- [1] (Recommended) SQLite\n- [2] PostgreSQL\n",
			questions!,
		);
		expect(stripped).toBe("Before I proceed:");
	});

	test("single-select single-question submits immediately on tap and edits card", async () => {
		const { api, calls } = createMockApi();
		const broker = new QuestionBroker(api, new Set([42]));
		const token = await broker.sendQuestionCard({
			chatId: 1001,
			questions: [
				{
					question: "Pick a color",
					options: ["(Recommended) Blue", "Red"],
					isMultiSelect: false,
				},
			],
		});
		expect(token).toBeTruthy();
		const sentMd = String((calls[0]?.payload.rich_message as { markdown?: string })?.markdown ?? "");
		expect(sentMd).toContain("Pick a color");
		expect(sentMd).toContain(`data="q:${token}:0:0"`);
		expect(sentMd).toContain('style="primary"');

		const submitted: string[] = [];
		const { ctx } = makeCallbackCtx(`q:${token}:0:1`, 42);
		const handled = await broker.handleCallback(ctx, async (_c, ans) => {
			submitted.push(ans);
		});
		expect(handled).toBe(true);
		expect(submitted).toEqual(["A1: Red"]);

		const edited = calls.find((c) => c.method === "editMessageText");
		const editMd = String((edited?.payload.rich_message as { markdown?: string })?.markdown ?? "");
		expect(editMd).toContain("Question Answered");
		expect(editMd).toContain("Red");
	});

	test("multi-select & multi-question wizard toggles, navigates, and submits combined answers", async () => {
		const { api, calls } = createMockApi();
		const broker = new QuestionBroker(api, new Set([42]));
		const token = await broker.sendQuestionCard({
			chatId: 1001,
			questions: [
				{
					question: "Select targets",
					options: ["Linux", "macOS", "Windows"],
					isMultiSelect: true,
				},
				{
					question: "Deploy now?",
					options: ["Yes", "No"],
					isMultiSelect: false,
				},
			],
		});
		expect(token).toBeTruthy();

		const submitted: string[] = [];
		const onSubmit = async (_c: Context, ans: string) => {
			submitted.push(ans);
		};

		// Toggle Linux + Windows on Q1
		await broker.handleCallback(makeCallbackCtx(`q:${token}:0:0`).ctx, onSubmit);
		await broker.handleCallback(makeCallbackCtx(`q:${token}:0:2`).ctx, onSubmit);
		expect(submitted).toHaveLength(0);

		// Navigate to Q2 and choose Yes
		await broker.handleCallback(makeCallbackCtx(`q:${token}:nav:1`).ctx, onSubmit);
		await broker.handleCallback(makeCallbackCtx(`q:${token}:1:0`).ctx, onSubmit);
		expect(submitted).toHaveLength(0);

		// Submit all
		await broker.handleCallback(makeCallbackCtx(`q:${token}:submit`).ctx, onSubmit);
		expect(submitted).toEqual(["A1: Linux, Windows\nA2: Yes"]);

		const lastEdit = [...calls].reverse().find((c) => c.method === "editMessageText");
		const editMd = String((lastEdit?.payload.rich_message as { markdown?: string })?.markdown ?? "");
		expect(editMd).toContain("Questions Answered");
		expect(editMd).toContain("Linux, Windows");
		expect(editMd).toContain("Yes");
	});

	test("rejects unauthorized users and supports clearForChat on typed reply", async () => {
		const { api } = createMockApi();
		const broker = new QuestionBroker(api, new Set([42]));
		const token = await broker.sendQuestionCard({
			chatId: 1001,
			questions: [{ question: "Continue?", options: ["Yes", "No"], isMultiSelect: false }],
		});
		const submitted: string[] = [];
		const unauth = makeCallbackCtx(`q:${token}:0:0`, 999);
		await broker.handleCallback(unauth.ctx, async (_c, ans) => {
			submitted.push(ans);
		});
		expect(submitted).toHaveLength(0);

		broker.clearForChat(1001);
		const afterClear = makeCallbackCtx(`q:${token}:0:0`, 42);
		await broker.handleCallback(afterClear.ctx, async (_c, ans) => {
			submitted.push(ans);
		});
		expect(submitted).toHaveLength(0);
	});

	test("supports per-question Custom (type) mixed with button selections in multi-question wizard", async () => {
		const { api, calls } = createMockApi();
		const broker = new QuestionBroker(api, new Set([42]));
		const token = await broker.sendQuestionCard({
			chatId: 1001,
			questions: [
				{ question: "Pick OS", options: ["Linux", "macOS"], isMultiSelect: false },
				{ question: "Pick region", options: ["US", "EU"], isMultiSelect: false },
			],
		});
		const submitted: string[] = [];
		const onSubmit = async (_c: Context, ans: string) => {
			submitted.push(ans);
		};

		// Pick Linux on Q1 -> advances to Q2
		await broker.handleCallback(makeCallbackCtx(`q:${token}:0:0`).ctx, onSubmit);
		// Tap Custom on Q2
		await broker.handleCallback(makeCallbackCtx(`q:${token}:custom:1`).ctx, onSubmit);
		const promptEdit = [...calls].reverse().find((c) => c.method === "editMessageText");
		expect(String((promptEdit?.payload.rich_message as { markdown?: string })?.markdown ?? "")).toContain(
			"Type and send your custom answer for Q2",
		);

		// User types custom answer for Q2
		const cap = await broker.tryCaptureCustomAnswer(1001, undefined, "ap-southeast-1");
		expect(cap).toEqual({ captured: true });
		expect(submitted).toHaveLength(0);

		// Submit combined button + custom answers
		await broker.handleCallback(makeCallbackCtx(`q:${token}:submit`).ctx, onSubmit);
		expect(submitted).toEqual(["A1: Linux\nA2: ap-southeast-1"]);
	});

	test("single-question Custom (type) captures typed reply and returns immediate submitText", async () => {
		const { api } = createMockApi();
		const broker = new QuestionBroker(api, new Set([42]));
		const token = await broker.sendQuestionCard({
			chatId: 1001,
			questions: [{ question: "Favorite color?", options: ["Red", "Blue"], isMultiSelect: false }],
		});

		await broker.handleCallback(makeCallbackCtx(`q:${token}:custom:0`).ctx, async () => {});
		const cap = await broker.tryCaptureCustomAnswer(1001, undefined, "Emerald Green");
		expect(cap).toEqual({ captured: true, submitText: "A1: Emerald Green" });
	});

	test("does not duplicate or re-send an answered question card on same toolCallId or replay", async () => {
		const { api, calls } = createMockApi();
		const broker = new QuestionBroker(api, new Set([42]));
		const q = [
			{
				question: "Which database should we use?",
				options: ["(Recommended) SQLite", "PostgreSQL"],
				isMultiSelect: false,
			},
		];

		expect(
			broker.isQuestionHandled({
				chatId: 1001,
				sessionId: "sess-1",
				toolCallId: "call_1",
				questions: q,
			}),
		).toBe(false);

		const token = await broker.sendQuestionCard({
			chatId: 1001,
			sessionId: "sess-1",
			toolCallId: "call_1",
			questions: q,
		});
		expect(token).toBeTruthy();
		expect(
			broker.isQuestionHandled({
				chatId: 1001,
				sessionId: "sess-1",
				toolCallId: "call_1",
				questions: q,
			}),
		).toBe(true);

		// Answer via button tap (starts next turn which calls clearForChat)
		await broker.handleCallback(makeCallbackCtx(`q:${token}:0:0`).ctx, async () => {
			broker.clearForChat(1001);
		});

		// Replayed same toolCallId (even with reworded question) must be skipped
		const dupSameId = await broker.sendQuestionCard({
			chatId: 1001,
			sessionId: "sess-1",
			toolCallId: "call_1",
			questions: [{ question: "Reworded?", options: ["A", "B"], isMultiSelect: false }],
		});
		expect(dupSameId).toBeNull();

		// Replayed same question content with a new toolCallId must be skipped
		const dupSameContent = await broker.sendQuestionCard({
			chatId: 1001,
			sessionId: "sess-1",
			toolCallId: "call_2",
			questions: q,
		});
		expect(dupSameContent).toBeNull();

		// Replayed without toolCallId must also be skipped
		const dupNoId = await broker.sendQuestionCard({
			chatId: 1001,
			sessionId: "sess-1",
			questions: q,
		});
		expect(dupNoId).toBeNull();

		const sendCount = calls.filter((c) => c.method === "sendRichMessage").length;
		expect(sendCount).toBe(1);

		// A genuinely new question in the same session still sends
		const nextToken = await broker.sendQuestionCard({
			chatId: 1001,
			sessionId: "sess-1",
			toolCallId: "call_3",
			questions: [{ question: "Run migrations?", options: ["Yes", "No"], isMultiSelect: false }],
		});
		expect(nextToken).toBeTruthy();

		// A fresh session (/new) is isolated from prior session dedup
		const freshSessionToken = await broker.sendQuestionCard({
			chatId: 1001,
			sessionId: "sess-2",
			toolCallId: "call_1",
			questions: q,
		});
		expect(freshSessionToken).toBeTruthy();
	});

	test("suppresses re-send after multi-select submit, custom answer, cancel, and clearForChat", async () => {
		const { api, calls } = createMockApi();
		const broker = new QuestionBroker(api, new Set([42]));

		// Custom answer
		const qCustom = [{ question: "Pick name?", options: ["Alpha", "Beta"], isMultiSelect: false }];
		const t1 = await broker.sendQuestionCard({ chatId: 1001, toolCallId: "c1", questions: qCustom });
		await broker.handleCallback(makeCallbackCtx(`q:${t1}:custom:0`).ctx, async () => {});
		await broker.tryCaptureCustomAnswer(1001, undefined, "Gamma");
		expect(await broker.sendQuestionCard({ chatId: 1001, toolCallId: "c1", questions: qCustom })).toBeNull();

		// Multi-select submit
		const qMulti = [{ question: "Pick OS?", options: ["Linux", "macOS"], isMultiSelect: true }];
		const t2 = await broker.sendQuestionCard({ chatId: 1001, toolCallId: "c2", questions: qMulti });
		await broker.handleCallback(makeCallbackCtx(`q:${t2}:0:0`).ctx, async () => {});
		await broker.handleCallback(makeCallbackCtx(`q:${t2}:submit`).ctx, async () => {});
		expect(await broker.sendQuestionCard({ chatId: 1001, toolCallId: "c2", questions: qMulti })).toBeNull();

		// Cancel
		const qCancel = [{ question: "Delete logs?", options: ["Yes", "No"], isMultiSelect: false }];
		const t3 = await broker.sendQuestionCard({ chatId: 1001, toolCallId: "c3", questions: qCancel });
		await broker.handleCallback(makeCallbackCtx(`q:${t3}:cancel`).ctx, async () => {});
		expect(await broker.sendQuestionCard({ chatId: 1001, toolCallId: "c3", questions: qCancel })).toBeNull();

		// Typed reply (clearForChat)
		const qTyped = [{ question: "Which branch?", options: ["main", "dev"], isMultiSelect: false }];
		await broker.sendQuestionCard({ chatId: 1001, toolCallId: "c4", questions: qTyped });
		broker.clearForChat(1001);
		expect(await broker.sendQuestionCard({ chatId: 1001, toolCallId: "c4", questions: qTyped })).toBeNull();

		expect(calls.filter((c) => c.method === "sendRichMessage")).toHaveLength(4);
	});

	test("deduplicates concurrent in-flight sends and allows retry after send error", async () => {
		let attempts = 0;
		let resolveSend!: (v: { message_id: number }) => void;
		const api = {
			raw: {
				sendRichMessage: async () => {
					attempts += 1;
					if (attempts === 1) throw new Error("transient network error");
					return await new Promise<{ message_id: number }>((res) => {
						resolveSend = res;
					});
				},
			},
		} as unknown as Api;

		const broker = new QuestionBroker(api, new Set([42]));
		const q = [{ question: "Retry me?", options: ["Yes", "No"], isMultiSelect: false }];

		await expect(
			broker.sendQuestionCard({ chatId: 1001, toolCallId: "retry_1", questions: q }),
		).rejects.toThrow("transient network error");

		const p1 = broker.sendQuestionCard({ chatId: 1001, toolCallId: "retry_1", questions: q });
		const p2 = broker.sendQuestionCard({ chatId: 1001, toolCallId: "retry_1", questions: q });
		resolveSend({ message_id: 901 });
		const [t1, t2] = await Promise.all([p1, p2]);
		expect(t1).toBeTruthy();
		expect(t2).toBeNull();
		expect(attempts).toBe(2);
	});

	test("ignores failed/cancelled ask_question tool updates while keeping in_progress/completed", () => {
		const args = {
			questions: [{ question: "Proceed?", options: ["Yes", "No"], is_multi_select: false }],
		};
		expect(
			extractQuestionsFromToolUpdate({
				sessionUpdate: "tool_call_update",
				toolCallId: "err_1",
				name: "ask_question",
				status: "failed",
				args,
			}),
		).toBeNull();
		expect(
			extractQuestionsFromToolUpdate({
				sessionUpdate: "tool_call_update",
				toolCallId: "cancel_1",
				name: "ask_question",
				status: "cancelled",
				args,
			}),
		).toBeNull();
		expect(
			extractQuestionsFromToolUpdate({
				sessionUpdate: "tool_call_update",
				toolCallId: "ok_1",
				name: "ask_question",
				status: "completed",
				args,
			}),
		).toHaveLength(1);
	});
});
