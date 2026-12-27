import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Api } from "grammy";
import { TELEGRAM_SYSTEM_PROMPT_APPEND } from "../src/acp/telegram-prompt";
import {
	type GroupToolDisplayItem,
	renderGroupProgressRichMarkdown,
	type StepProgressItem,
	type TrackedTaskItem,
} from "../src/acp/turn-progress";
import { SessionStore } from "../src/store";
import { createLiveDraftStreamer } from "../src/telegram/utils/draft-streamer";
import { handleCompactCommand } from "../src/handlers/commands";
import { type BotDeps, runTurn } from "../src/handlers/turn";
import {
	formatSmartTelegramRichMarkdown,
	renderToolStatusTable,
	type ToolPipelineItem,
} from "../src/telegram/utils/formatter";
import {
	editRichMessage,
	sendRichMessage,
	shouldUseRichMessage,
} from "../src/telegram/utils/rich-dispatch";
import {
	countUnicodeCodePoints,
	type ExtractedInlineMedia,
	exceedsRichMessageCharLimit,
	MAX_RICH_MEDIA_ATTACHMENTS,
	MAX_RICH_MESSAGE_UTF8_CHARS,
	prepareRichMessageDispatchPayload,
	validateRichMediaBindings,
} from "../src/telegram/utils/rich-media";
import { redactSensitiveSecrets } from "../src/utils/secret-redactor";

interface DraftCall {
	readonly method: "sendRichMessageDraft" | "sendMessageDraft";
	readonly payload: Record<string, unknown>;
}

interface RichDispatchCall {
	readonly method: "sendRichMessage" | "editMessageText" | "sendMessage";
	readonly payload: Record<string, unknown>;
}

function createMockDraftApi(
	onRichDraft?: (payload: Record<string, unknown>, callIndex: number) => Promise<unknown> | unknown,
	onPlainDraft?: (payload: Record<string, unknown>, callIndex: number) => Promise<unknown> | unknown,
): { api: Api; calls: DraftCall[] } {
	const calls: DraftCall[] = [];
	let richIdx = 0;
	let plainIdx = 0;
	const mock = {
		raw: {
			sendRichMessageDraft: async (payload: Record<string, unknown>) => {
				const idx = richIdx++;
				calls.push({ method: "sendRichMessageDraft", payload });
				if (onRichDraft) return await onRichDraft(payload, idx);
				return true;
			},
			sendMessageDraft: async (payload: Record<string, unknown>) => {
				const idx = plainIdx++;
				calls.push({ method: "sendMessageDraft", payload });
				if (onPlainDraft) return await onPlainDraft(payload, idx);
				return true;
			},
		},
	};
	return { api: mock as unknown as Api, calls };
}

function createMockDispatchApi(handlers?: {
	sendRichMessage?: (payload: Record<string, unknown>, idx: number) => Promise<unknown> | unknown;
	editMessageText?: (payload: Record<string, unknown>, idx: number) => Promise<unknown> | unknown;
	sendMessage?: (chatId: number, text: string, other?: Record<string, unknown>) => Promise<unknown> | unknown;
}): { api: Api; calls: RichDispatchCall[] } {
	const calls: RichDispatchCall[] = [];
	let sendRichIdx = 0;
	let editIdx = 0;
	const mock = {
		raw: {
			sendRichMessage: async (payload: Record<string, unknown>) => {
				const idx = sendRichIdx++;
				calls.push({ method: "sendRichMessage", payload });
				if (handlers?.sendRichMessage) return await handlers.sendRichMessage(payload, idx);
				return { message_id: 100 + idx };
			},
			editMessageText: async (payload: Record<string, unknown>) => {
				const idx = editIdx++;
				calls.push({ method: "editMessageText", payload });
				if (handlers?.editMessageText) return await handlers.editMessageText(payload, idx);
				return { message_id: Number(payload.message_id ?? 100) };
			},
		},
		sendMessage: async (chatId: number, text: string, other?: Record<string, unknown>) => {
			calls.push({ method: "sendMessage", payload: { chat_id: chatId, text, ...other } });
			if (handlers?.sendMessage) return await handlers.sendMessage(chatId, text, other);
			return { message_id: 200 };
		},
		editMessageText: async (
			chatId: number,
			messageId: number,
			text: string,
			other?: Record<string, unknown>,
		) => {
			calls.push({
				method: "editMessageText",
				payload: { chat_id: chatId, message_id: messageId, text, ...other },
			});
			return { message_id: messageId };
		},
	};
	return { api: mock as unknown as Api, calls };
}

function getDraftRichContent(payload: Record<string, unknown>): string {
	const rm = payload.rich_message as { markdown?: string; html?: string } | undefined;
	return rm?.markdown ?? rm?.html ?? "";
}

function sleep(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

describe("PV live draft streaming", () => {
	test("renders instant <tg-thinking> header with steps/swarm, drops on pure text, and clears stale mid-stream header", async () => {
		const { api, calls } = createMockDraftApi();
		const streamer = createLiveDraftStreamer({
			api,
			chatId: 42_001,
			throttleMs: 20,
			keepAliveMs: 5_000,
		});

		expect(streamer.isSupported()).toBe(true);
		expect(streamer.isRichThinkingSupported()).toBe(true);
		expect(streamer.draftId).toBeGreaterThan(0);

		// 1. Instant thinking header
		streamer.startThinking(false);
		await streamer.waitForInFlight();
		expect(calls.length).toBe(1);
		expect(calls[0]?.payload.draft_id).toBe(streamer.draftId);
		expect(calls[0]?.payload.can_stop).toBe(true);
		expect(getDraftRichContent(calls[0]!.payload)).toContain("<tg-thinking>");

		// 2. Step + Swarm indicator updates thinking header
		streamer.updateSteps("**Steps** (`1/3`)\n- [x] Init\n- [ ] **Run tests** — *in progress*");
		await streamer.waitForInFlight();
		streamer.updateTasks(
			"| Member | State |\n|---|---|\n| @qa | Active |",
			true,
			"@qa",
			"Release Swarm",
		);
		await streamer.waitForInFlight();
		const swarmContent = getDraftRichContent(calls[calls.length - 1]!.payload);
		expect(swarmContent).toContain("<tg-thinking>");
		expect(swarmContent).toContain("Release Swarm");
		expect(swarmContent).toContain("@qa");

		// 3. Drop <tg-thinking> once swarm finishes and pure text streams
		streamer.updateTasks("", false);
		await streamer.waitForInFlight();
		streamer.pushDelta("Hello **Bot API 10.4** world");
		await streamer.waitForInFlight();
		const pureTextContent = getDraftRichContent(calls[calls.length - 1]!.payload);
		expect(pureTextContent).toContain("Hello **Bot API 10.4** world");
		expect(pureTextContent).not.toContain("<tg-thinking>");

		// 4. Mid-stream running tool re-attaches <tg-thinking>, completing tool clears it immediately
		const now = Date.now();
		const runningTool: ToolPipelineItem = {
			id: "t1",
			round: 1,
			name: "run_command",
			badge: "execute",
			title: "bun test",
			preview: "bun test",
			status: "running",
			startTime: now - 200,
		};
		streamer.updateTools([runningTool], false);
		await streamer.waitForInFlight();
		expect(getDraftRichContent(calls[calls.length - 1]!.payload)).toContain("<tg-thinking>");

		streamer.updateTools([{ ...runningTool, status: "done", endTime: now, durationMs: 200 }], false);
		await streamer.waitForInFlight();
		const clearedContent = getDraftRichContent(calls[calls.length - 1]!.payload);
		expect(clearedContent).toContain("Hello **Bot API 10.4** world");
		expect(clearedContent).not.toContain("<tg-thinking>");

		streamer.finalize();
	});

	test("disables drafts for group chats (negative chatId)", () => {
		const { api, calls } = createMockDraftApi();
		const streamer = createLiveDraftStreamer({ api, chatId: -1001234567890 });
		expect(streamer.isSupported()).toBe(false);
		expect(streamer.isRichThinkingSupported()).toBe(false);
		streamer.startThinking(false);
		streamer.pushDelta("ignored");
		expect(calls.length).toBe(0);
		streamer.finalize();
	});

	test("applies adaptive throttle, deduplicates identical text, and recovers from 429 retry_after", async () => {
		let failOnce = true;
		const { api, calls } = createMockDraftApi(async (_payload, idx) => {
			if (idx === 1 && failOnce) {
				failOnce = false;
				const err = new Error("Too Many Requests: retry after 1") as Error & {
					parameters?: { retry_after?: number };
				};
				err.parameters = { retry_after: 0.04 };
				throw err;
			}
			return true;
		});

		const streamer = createLiveDraftStreamer({
			api,
			chatId: 42_002,
			throttleMs: 30,
			keepAliveMs: 5_000,
		});

		// First chunk flushes immediately (0ms)
		streamer.pushDelta("Chunk 1");
		await streamer.waitForInFlight();
		expect(calls.length).toBe(1);

		// Duplicate delta produces zero extra calls
		streamer.pushDelta("Chunk 1");
		await sleep(15);
		expect(calls.length).toBe(1);

		// Rapid burst coalesces and recovers after 429 backoff
		streamer.pushDelta("Chunk 1 + 2");
		streamer.pushDelta("Chunk 1 + 2 + 3");
		streamer.pushDelta("Chunk 1 + 2 + 3 + 4");
		await sleep(140);
		await streamer.waitForInFlight();

		// Should have coalesced (far fewer than 4 extra sends) and delivered the final text after 429 recovery
		expect(calls.length).toBeGreaterThanOrEqual(2);
		expect(calls.length).toBeLessThanOrEqual(4);
		expect(getDraftRichContent(calls[calls.length - 1]!.payload)).toContain("Chunk 1 + 2 + 3 + 4");

		streamer.finalize();
	});

	test("fires proactive keep-alive before 30s draft expiry and stops cleanly on finalize/abort", async () => {
		const { api, calls } = createMockDraftApi();
		const streamer = createLiveDraftStreamer({
			api,
			chatId: 42_003,
			throttleMs: 15,
			keepAliveMs: 35,
		});

		streamer.pushDelta("Steady text awaiting slow tool");
		await streamer.waitForInFlight();
		expect(calls.length).toBe(1);

		// Wait long enough for keep-alive to fire at least once on idle unchanged stream
		await sleep(95);
		await streamer.waitForInFlight();
		expect(calls.length).toBeGreaterThanOrEqual(2);
		expect(calls[calls.length - 1]?.payload.draft_id).toBe(streamer.draftId);
		expect(getDraftRichContent(calls[calls.length - 1]!.payload)).toContain(
			"Steady text awaiting slow tool",
		);

		// Finalize must cancel keep-alive timer with zero leaked calls afterward
		streamer.finalize();
		const countAfterFinalize = calls.length;
		await sleep(80);
		expect(calls.length).toBe(countAfterFinalize);

		// Abort never sends empty text "" and awaits in-flight promise cleanly
		let releaseInFlight: (() => void) | undefined;
		const abortCtrl = new AbortController();
		const abortMock = createMockDraftApi(
			() =>
				new Promise<boolean>((resolve) => {
					releaseInFlight = () => resolve(true);
				}),
		);
		const abortStreamer = createLiveDraftStreamer({
			api: abortMock.api,
			chatId: 42_004,
			signal: abortCtrl.signal,
			keepAliveMs: 30,
		});
		abortStreamer.pushDelta("In-flight draft");
		abortCtrl.abort();
		const clearPromise = abortStreamer.clearOnAbort();
		releaseInFlight?.();
		await clearPromise;
		const postAbortCount = abortMock.calls.length;
		abortStreamer.pushDelta("Should never send");
		await sleep(60);
		expect(abortMock.calls.length).toBe(postAbortCount);
		for (const call of abortMock.calls) {
			expect(call.payload.text).not.toBe("");
		}
	});

	test("renders live PV tools as a 3-column GFM pipe table with earlier count and <tg-thinking> stripped", async () => {
		const { api, calls } = createMockDraftApi();
		const streamer = createLiveDraftStreamer({
			api,
			chatId: 42_005,
			throttleMs: 0,
			keepAliveMs: 5_000,
		});
		const now = Date.now();
		const items: ToolPipelineItem[] = Array.from({ length: 8 }, (_, i) => ({
			id: `t${i + 1}`,
			round: i + 1,
			name: i === 7 ? "run_command" : "read_file",
			badge: "tool",
			title: i === 7 ? "<tg-thinking>leak</tg-thinking>bun test" : `src/f${i + 1}.ts`,
			preview: i === 7 ? "<tg-thinking>leak</tg-thinking>bun test" : `src/f${i + 1}.ts`,
			status: i === 7 ? "running" : "done",
			startTime: now - (8 - i) * 200,
			...(i === 7 ? {} : { endTime: now - (7 - i) * 200, durationMs: 200 }),
		}));

		streamer.updateTools(items, false);
		await streamer.waitForInFlight();
		const content = getDraftRichContent(calls[calls.length - 1]!.payload);
		expect(content).toContain("| Tool | Target | Time |");
		expect(content).toContain("| ▸ `run_command` | bun test |");
		expect(content).toContain("*… 2 earlier*");
		expect(content).not.toContain("leak");
		streamer.finalize();
	});

	test("PV /compact sends can_stop:false draft, hands off draft_id, and falls back to deletable status card", async () => {
		const tempDir = mkdtempSync(join(tmpdir(), "acpbot-compact-pv-"));
		const store = new SessionStore(tempDir);
		try {
			store.upsertChatSession("42006", { sessionId: "sess-compact-1", cwd: tempDir });
			const draftPayloads: Array<Record<string, unknown>> = [];
			const sendRichPayloads: Array<Record<string, unknown>> = [];
			const deletedIds: number[] = [];

			const makeDeps = () =>
				({
					config: { defaultCwd: tempDir },
					store,
					acp: {
						isSessionAttached: () => true,
						getSessionCache: () => ({
							sessionId: "sess-compact-1",
							configOptions: [],
							usage: { used: 2000, size: 10000 },
						}),
						onSessionUpdate: () => () => {},
						prompt: async () => ({ stopReason: "end_turn", usage: { totalTokens: 100 } }),
					},
					permissions: { bindSession: () => {}, cancelForSession: () => {} },
					mcpBridge: {
						registerTarget: () => {},
						getServerSpec: () => ({ type: "http", name: "telegram", url: "http://127.0.0.1:0", headers: [] }),
					},
				}) as unknown as BotDeps;

			const okCtx = {
				chat: { id: 42006, type: "private" },
				from: { id: 42, is_bot: false, first_name: "Test" },
				message: { message_id: 1, chat: { id: 42006, type: "private" }, text: "/compact" },
				api: {
					raw: {
						sendRichMessageDraft: async (p: Record<string, unknown>) => {
							draftPayloads.push(p);
							return true;
						},
						sendRichMessage: async (p: Record<string, unknown>) => {
							sendRichPayloads.push(p);
							return { message_id: 901 };
						},
					},
					deleteMessage: async (_cid: number, mid: number) => {
						deletedIds.push(mid);
						return true;
					},
				},
			} as unknown as Parameters<typeof handleCompactCommand>[0];

			await handleCompactCommand(okCtx, makeDeps());
			expect(draftPayloads.length).toBe(1);
			expect(draftPayloads[0]?.can_stop).toBe(false);
			expect(sendRichPayloads.length).toBe(1);
			expect(sendRichPayloads[0]?.draft_id).toBe(draftPayloads[0]?.draft_id);
			expect(deletedIds.length).toBe(0);

			// Fallback when draft throws: sends <aside> status card and deletes it in finally
			sendRichPayloads.length = 0;
			const fbCtx = {
				chat: { id: 42006, type: "private" },
				from: { id: 42, is_bot: false, first_name: "Test" },
				message: { message_id: 2, chat: { id: 42006, type: "private" }, text: "/compact" },
				api: {
					raw: {
						sendRichMessageDraft: async () => {
							throw new Error("draft unsupported");
						},
						sendRichMessage: async (p: Record<string, unknown>) => {
							sendRichPayloads.push(p);
							return { message_id: 902 };
						},
					},
					deleteMessage: async (_cid: number, mid: number) => {
						deletedIds.push(mid);
						return true;
					},
				},
			} as unknown as Parameters<typeof handleCompactCommand>[0];

			await handleCompactCommand(fbCtx, makeDeps());
			expect(sendRichPayloads.length).toBe(2);
			expect((sendRichPayloads[0]?.rich_message as { markdown?: string })?.markdown).toContain(
				"Compacting session context",
			);
			expect(deletedIds).toEqual([902]);
			expect(sendRichPayloads[1]?.draft_id).toBeUndefined();
		} finally {
			store.close();
			rmSync(tempDir, { recursive: true, force: true });
		}
	});

	test("PV turn falls back to rich status card with Stop button when drafts are unsupported", async () => {
		const tempDir = mkdtempSync(join(tmpdir(), "acpbot-pv-nodraft-"));
		const store = new SessionStore(tempDir);
		try {
			store.upsertChatSession("42007", { sessionId: "sess-nodraft-1", cwd: tempDir });
			const sentCards: Array<Record<string, unknown>> = [];
			const deletedIds: number[] = [];
			const deps = {
				config: { defaultCwd: tempDir },
				store,
				acp: {
					isSessionAttached: () => true,
					getSessionCache: () => ({ sessionId: "sess-nodraft-1", configOptions: [] }),
					onSessionUpdate: () => () => {},
					prompt: async () => ({ stopReason: "end_turn", usage: { totalTokens: 10 } }),
				},
				permissions: { bindSession: () => {}, cancelForSession: () => {} },
				mcpBridge: {
					registerTarget: () => {},
					getServerSpec: () => ({ type: "http", name: "telegram", url: "http://127.0.0.1:0", headers: [] }),
				},
			} as unknown as BotDeps;

			const ctx = {
				chat: { id: 42007, type: "private" },
				from: { id: 42, is_bot: false, first_name: "Test" },
				message: { message_id: 5, chat: { id: 42007, type: "private" }, text: "hi" },
				api: {
					raw: {
						sendRichMessage: async (p: Record<string, unknown>) => {
							sentCards.push(p);
							return { message_id: 700 + sentCards.length };
						},
					},
					sendChatAction: async () => true,
					deleteMessage: async (_cid: number, mid: number) => {
						deletedIds.push(mid);
						return true;
					},
				},
			} as unknown as Parameters<typeof runTurn>[0];

			await runTurn(ctx, deps, { overrideText: "hi" });
			expect(sentCards.length).toBe(2);
			expect((sentCards[0]?.rich_message as { markdown?: string })?.markdown).toContain('data="turn:stop"');
			expect(deletedIds).toEqual([701]);
		} finally {
			store.close();
			rmSync(tempDir, { recursive: true, force: true });
		}
	});
});

describe("Rich message dispatch & Bot API 10.4 compliance", () => {
	test("shouldUseRichMessage detects Bot API 10.4 tags/syntax and skips plain conversational prose", () => {
		const richSamples = [
			"<aside>Key verdict<cite>Summary</cite></aside>",
			"<footer>Status ==ok==</footer>",
			"<details><summary>Logs</summary>\n\nline\n\n</details>",
			'<tg-time unix="1700000000" format="r">now</tg-time>',
			'<tg-map lat="48.8566" long="2.3522" zoom="14"/>',
			"<tg-collage>\n![](https://example.com/a.jpg)\n</tg-collage>",
			"<tg-slideshow>\n![](https://example.com/a.jpg)\n</tg-slideshow>",
			"<tg-math>x^2</tg-math>",
			"<tg-math-block>E = mc^2</tg-math-block>",
			'<tg-button-row><tg-button type="copy_text" text="abc">Copy</tg-button></tg-button-row>',
			"<h2>Section</h2>",
			"<ul><li>one</li></ul>",
			"| Key | Val |\n|---|---|\n| a | 1 |",
			"Status is ==healthy==",
			"Secret ||hidden|| text",
			"- [x] completed task",
		];
		for (const sample of richSamples) {
			expect(shouldUseRichMessage(sample)).toBe(true);
		}

		const plainSamples = [
			"Sure, I can help with that right now.",
			"Deployment finished on the staging server without any warnings.",
			"سلام! چطور می‌تونم کمکت کنم؟",
			"",
			"   ",
		];
		for (const sample of plainSamples) {
			expect(shouldUseRichMessage(sample)).toBe(false);
		}
	});

	test("validateRichMediaBindings enforces Bot API 10.4 preflight rules and ignores code blocks", () => {
		const validMedia: ExtractedInlineMedia[] = [
			{ id: "cover_1", media: { type: "photo", media: "AgAC12345678901234567890" } },
			{ id: "clip-1", media: { type: "animation", media: "https://example.com/a.gif" } },
			{ id: "voice_1", media: { type: "voice_note", media: "https://example.com/v.ogg" } },
		];
		const validMarkup = [
			"![](tg://photo?id=cover_1)",
			"![](tg://video?id=clip-1)",
			"![](tg://audio?id=voice_1)",
			"```md\n![](tg://photo?id=ignored_in_code)\n```",
			"Inline `![](tg://video?id=also_ignored)` example.",
		].join("\n\n");
		const okRes = validateRichMediaBindings(validMarkup, validMedia);
		expect(okRes.ok).toBe(true);
		expect(okRes.issues).toEqual([]);

		// Missing binding
		const missingRes = validateRichMediaBindings("![](tg://photo?id=missing_cover)", []);
		expect(missingRes.ok).toBe(false);
		expect(missingRes.missing).toEqual(["missing_cover"]);

		// Unused binding
		const unusedRes = validateRichMediaBindings("## Only text", [
			{ id: "orphan_id", media: { type: "photo", media: "https://example.com/a.jpg" } },
		]);
		expect(unusedRes.ok).toBe(false);
		expect(unusedRes.unused).toEqual(["orphan_id"]);

		// Scheme vs bound type mismatch
		const mismatchRes = validateRichMediaBindings(
			"![](tg://video?id=v1)\n\n![](tg://photo?id=p1)",
			[
				{ id: "v1", media: { type: "voice_note", media: "https://example.com/v.ogg" } },
				{ id: "p1", media: { type: "video", media: "https://example.com/v.mp4" } },
			],
		);
		expect(mismatchRes.ok).toBe(false);
		expect(mismatchRes.mismatched.length).toBe(2);

		// Invalid ID (>64 chars / invalid chars) + duplicate ID
		const longId = "a".repeat(65);
		const badIdRes = validateRichMediaBindings(`![](tg://photo?id=${longId})`, [
			{ id: longId, media: { type: "photo", media: "https://example.com/a.jpg" } },
			{ id: "dup", media: { type: "photo", media: "https://example.com/b.jpg" } },
			{ id: "dup", media: { type: "photo", media: "https://example.com/c.jpg" } },
		]);
		expect(badIdRes.ok).toBe(false);
		expect(badIdRes.invalidIds).toContain(longId);
		expect(badIdRes.duplicateIds).toContain("dup");

		// Over 50 attachments cap
		const overLimitMedia: ExtractedInlineMedia[] = Array.from(
			{ length: MAX_RICH_MEDIA_ATTACHMENTS + 1 },
			(_, i) => ({
				id: `m_${i}`,
				media: { type: "photo", media: `https://example.com/${i}.jpg` },
			}),
		);
		const overLimitMarkup = overLimitMedia.map((m) => `![](tg://photo?id=${m.id})`).join("\n");
		const overRes = validateRichMediaBindings(overLimitMarkup, overLimitMedia);
		expect(overRes.ok).toBe(false);
		expect(overRes.issues.some((iss) => iss.kind === "too_many")).toBe(true);

		// Missing attach:// part
		const attachRes = validateRichMediaBindings(
			"![](tg://photo?id=att1)",
			[{ id: "att1", media: { type: "photo", media: "attach://cover_part" } }],
			{ attachments: ["other_part"] },
		);
		expect(attachRes.ok).toBe(false);
		expect(attachRes.missingAttachments).toEqual(["cover_part"]);
	});

	test("sendRichMessage enforces strictMediaPreflight, prevents duplicate buttons, propagates forum threadId, and never blind-retries unknown delivery", async () => {
		// 1. strictMediaPreflight rejects invalid/duplicate/HTML-missing bindings before network call
		const strictMock = createMockDispatchApi();
		await expect(
			sendRichMessage(strictMock.api, 12345, '## Gallery\n\n<img src="tg://photo?id=missing_one"/>', {
				strictMediaPreflight: true,
			}),
		).rejects.toThrow("Media binding preflight failed");
		expect(strictMock.calls.length).toBe(0);

		await expect(
			sendRichMessage(strictMock.api, 12345, "## Bad ID", {
				strictMediaPreflight: true,
				media: [{ id: "bad id!", media: { type: "photo", media: "https://example.com/a.jpg" } }],
			}),
		).rejects.toThrow("Media binding preflight failed");
		expect(strictMock.calls.length).toBe(0);

		// 2. Zero duplicate buttons: native <tg-button-row> strips redundant reply_markup
		const btnMock = createMockDispatchApi();
		const btnDoc = [
			"## Action",
			"",
			'<tg-button-row><tg-button type="callback" data="ok" style="primary">Confirm</tg-button></tg-button-row>',
		].join("\n");
		await sendRichMessage(btnMock.api, 12345, btnDoc, {
			other: {
				reply_markup: { inline_keyboard: [[{ text: "Dup", callback_data: "ok" }]] },
			},
		});
		expect(btnMock.calls.length).toBe(1);
		expect(btnMock.calls[0]?.method).toBe("sendRichMessage");
		expect(btnMock.calls[0]?.payload.reply_markup).toBeUndefined();

		// 2b. <tg-button> inside code block is NOT treated as native button; caller reply_markup preserved
		const codeBtnMock = createMockDispatchApi();
		await sendRichMessage(
			codeBtnMock.api,
			12345,
			'Example: `<tg-button type="callback" data="x">X</tg-button>`',
			{
				other: {
					reply_markup: { inline_keyboard: [[{ text: "Keep", callback_data: "keep" }]] },
				},
			},
		);
		expect(codeBtnMock.calls.length).toBe(1);
		expect(codeBtnMock.calls[0]?.payload.reply_markup).toEqual({
			inline_keyboard: [[{ text: "Keep", callback_data: "keep" }]],
		});

		// 3. Forum threadId propagation + allow_sending_without_reply + 400 thread fallback
		const forumMock = createMockDispatchApi({
			sendRichMessage: (_payload, idx) => {
				if (idx === 0) {
					const err = new Error("Bad Request: message thread not found") as Error & {
						error_code?: number;
					};
					err.error_code = 400;
					throw err;
				}
				return { message_id: 501 };
			},
		});
		const forumRes = await sendRichMessage(forumMock.api, -10099999, "## Forum Topic", {
			threadId: 77,
			replyMsgId: 33,
		});
		expect(forumRes?.message_id).toBe(501);
		expect(forumMock.calls.length).toBe(2);
		expect(forumMock.calls[0]?.payload.message_thread_id).toBe(77);
		expect(forumMock.calls[0]?.payload.reply_parameters).toEqual({
			message_id: 33,
			allow_sending_without_reply: true,
		});
		expect(forumMock.calls[1]?.payload.message_thread_id).toBeUndefined();

		// 3b. Non-positive threadId is omitted
		const nonForumMock = createMockDispatchApi();
		await sendRichMessage(nonForumMock.api, -10099999, "## Normal Group", { threadId: 0 });
		expect(nonForumMock.calls[0]?.payload.message_thread_id).toBeUndefined();

		// 4. editRichMessage strips mutually exclusive text/parse_mode/entities
		const editMock = createMockDispatchApi();
		await editRichMessage(editMock.api, -10099999, 501, "## Updated", {
			threadId: 77,
			other: {
				text: "stale text",
				parse_mode: "HTML",
				entities: [],
			},
		});
		expect(editMock.calls.length).toBe(1);
		expect(editMock.calls[0]?.method).toBe("editMessageText");
		expect(editMock.calls[0]?.payload.rich_message).toBeDefined();
		expect(editMock.calls[0]?.payload.text).toBeUndefined();
		expect(editMock.calls[0]?.payload.parse_mode).toBeUndefined();
		expect(editMock.calls[0]?.payload.entities).toBeUndefined();

		// 5. Unknown delivery (502 / TimeoutError / 429) must NOT blind-retry or duplicate via sendMessage
		for (const unknownErr of [
			Object.assign(new Error("502 Bad Gateway"), { error_code: 502 }),
			Object.assign(new Error("Request timed out"), { name: "TimeoutError" }),
			Object.assign(new Error("Too Many Requests: retry after 5"), {
				error_code: 429,
				parameters: { retry_after: 5 },
			}),
		]) {
			const unkMock = createMockDispatchApi({
				sendRichMessage: () => {
					throw unknownErr;
				},
			});
			await expect(sendRichMessage(unkMock.api, 12345, "## Critical Update")).rejects.toThrow();
			expect(unkMock.calls.length).toBe(1);
			expect(unkMock.calls[0]?.method).toBe("sendRichMessage");
		}
	});

	test("Bot API 10.4 compliance: no <tg-thinking> in finals, <footer> highlight, inline code tag safety, 32768 code-point limit", () => {
		// 1. Draft-only <tg-thinking> stripped outside code, preserved in code
		const withThinking = [
			"<tg-thinking>Internal draft header</tg-thinking>",
			"",
			"## Final Answer",
			"",
			"Mention `<tg-thinking>` inside inline code safely.",
		].join("\n");
		const prepared = prepareRichMessageDispatchPayload(withThinking, { isFa: false, noCollapse: true });
		expect(prepared.finalRichMarkdown).not.toContain("Internal draft header");
		expect(prepared.finalRichMarkdown).toContain("Final Answer");
		expect(prepared.finalRichMarkdown).toContain("`<tg-thinking>`");

		// Prompt rule explicitly forbids <tg-thinking> in final replies and constrains <footer>
		expect(TELEGRAM_SYSTEM_PROMPT_APPEND).toContain("<tg-thinking>");
		expect(TELEGRAM_SYSTEM_PROMPT_APPEND).toContain("<footer>");
		expect(TELEGRAM_SYSTEM_PROMPT_APPEND).toContain("==highlight==");

		// 2. Group progress card & tool table strip <tg-thinking> and keep <footer> plain + ==highlight== only
		const now = Date.now();
		const tools: GroupToolDisplayItem[] = [
			{
				name: "run_command",
				title: "<tg-thinking>leaked</tg-thinking> bun test",
				preview: "<tg-thinking>secret</tg-thinking> bun test",
				status: "done",
				startTime: now - 1200,
				durationMs: 1200,
			},
			{
				name: "read_file",
				title: "src/index.ts",
				status: "error",
				startTime: now - 300,
				durationMs: 300,
			},
		];
		const groupCard = renderGroupProgressRichMarkdown({
			tools,
			steps: [
				{ label: "Audit code", status: "done" },
				{ label: "<tg-thinking>draft</tg-thinking> Run QA", status: "in_progress" },
			],
			tasks: [],
			elapsedMs: 4200,
		});
		expect(groupCard).not.toContain("<tg-thinking>");
		const footerMatch = groupCard.match(/<footer>([\s\S]*?)<\/footer>/);
		expect(footerMatch).not.toBeNull();
		const footerBody = footerMatch?.[1] ?? "";
		expect(footerBody).toContain("==");
		expect(footerBody).not.toMatch(/(\*\*|`|<(?:b|i|s|code|a)\b)/i);

		const toolTable = renderToolStatusTable(
			[
				{
					id: "1",
					round: 1,
					name: "run_command",
					badge: "execute",
					title: "<tg-thinking>bad</tg-thinking> echo hi",
					preview: "<tg-thinking>bad</tg-thinking> echo hi",
					status: "done",
					startTime: now - 500,
					endTime: now,
					durationMs: 500,
				},
			],
			false,
		);
		expect(toolTable).not.toContain("<tg-thinking>");

		// 3. <footer> Bot API 10.4 compliance: plain text + ==highlight== (<mark>) only, no unsupported HTML tags
		const footerFormatted = formatSmartTelegramRichMarkdown(
			"<footer>**Build** `snake_case` ==passed== · *12 tests* · [logs](https://example.com)</footer>",
			{ isFa: false, noCollapse: true },
		);
		expect(footerFormatted).toBe("<footer>Build snake_case <mark>passed</mark> · 12 tests · logs</footer>");

		// 4. Inline code <aside> / <details> / <tg-button> safety & unpaired <code>/backtick regression
		const inlineTagSafety = formatSmartTelegramRichMarkdown(
			"Use `<aside>note</aside>`, `<details><summary>x</summary></details>`, and `<tg-button type=\"copy_text\" text=\"1\">Copy</tg-button>` in docs.",
			{ isFa: false, noCollapse: true },
		);
		expect(inlineTagSafety).toContain("`<aside>note</aside>`");
		expect(inlineTagSafety).toContain("`<details><summary>x</summary></details>`");
		// <tg-button> inside inline code is ZWSP-neutralized so Telegram won't parse it as a real button
		expect(inlineTagSafety).not.toContain('<tg-button type="copy_text"');
		expect(inlineTagSafety).toContain("in docs.");

		const codeDesync = formatSmartTelegramRichMarkdown(
			"Compare <code>prev</code> with `acpbot@72016f7` and `` `<code>` `` safely.",
			{ isFa: false, noCollapse: true },
		);
		expect(codeDesync).not.toContain("</code>acpbot@72016f7`");
		expect(codeDesync).toContain("acpbot@72016f7");
		expect(codeDesync).toContain("safely.");

		// 5. Exact 32,768 UTF-8 code-point limit (surrogate pairs count as 1 char, not 2 UTF-16 code units)
		const astralAtLimit = "😀".repeat(MAX_RICH_MESSAGE_UTF8_CHARS);
		expect(astralAtLimit.length).toBe(MAX_RICH_MESSAGE_UTF8_CHARS * 2);
		expect(countUnicodeCodePoints(astralAtLimit)).toBe(MAX_RICH_MESSAGE_UTF8_CHARS);
		expect(exceedsRichMessageCharLimit(astralAtLimit)).toBe(false);
		expect(exceedsRichMessageCharLimit(`${astralAtLimit}😀`)).toBe(true);
	});
});

describe("Fast-path microbenchmarks & correctness", () => {
	test("secret redactor preserves detection accuracy and runs fast on clean text", () => {
		// Accuracy checks on real secret formats
		expect(redactSensitiveSecrets("token: ghp_ABCDEFGHIJKLMNOPQRSTUVWXYZ123456")).toContain(
			"[REDACTED_GITHUB_TOKEN]",
		);
		expect(redactSensitiveSecrets("key: sk-ant-api03-ABCDEFGHIJKLMNOPQRSTUVWXYZ1234")).toContain(
			"[REDACTED_AI_API_KEY]",
		);
		expect(
			redactSensitiveSecrets("https://api.telegram.org/bot123456789:AAH1234567890abcdefghijklmnopqrstuv/getMe"),
		).toContain("[REDACTED_TELEGRAM_BOT_TOKEN]");
		expect(redactSensitiveSecrets("AIzaSyDaGmWKa4JsXZ-HjGw7ISLn_3namBGewQe")).toContain(
			"[REDACTED_GEMINI_API_KEY]",
		);
		expect(
			redactSensitiveSecrets("-----BEGIN PRIVATE KEY-----\nMIIEvQIBADANBgkqhkiG9w0\n-----END PRIVATE KEY-----"),
		).toContain("[REDACTED_PRIVATE_KEY]");
		expect(redactSensitiveSecrets("GITHUB_TOKEN=super_secret_value_123")).toContain(
			"[REDACTED_CONFIG_SECRET]",
		);

		// Clean ~1KB markdown with colons, equals, and normal words
		const cleanMarkdown = [
			"## Service Report: Production",
			"Status: healthy (mode=normal, ratio=99.9%)",
			"Latency: p50=12ms, p95=44ms, p99=81ms",
			"Notes: throughput remained stable across all regions with high cache hit rates.",
		]
			.join("\n")
			.repeat(4);

		// Warmup
		for (let i = 0; i < 100; i++) redactSensitiveSecrets(cleanMarkdown);

		const iters = 5_000;
		const t0 = performance.now();
		let unchanged = 0;
		for (let i = 0; i < iters; i++) {
			if (redactSensitiveSecrets(cleanMarkdown) === cleanMarkdown) unchanged++;
		}
		const elapsedMs = performance.now() - t0;
		expect(unchanged).toBe(iters);
		expect(elapsedMs).toBeLessThan(500);
	});

	test("shouldUseRichMessage fast path handles rich and plain inputs at high throughput", () => {
		const richInput = "## Summary\n\n| Key | Value |\n|---|---|\n| Status | ==OK== |";
		const plainInput =
			"Everything looks good after the latest restart and all services are responding normally.";

		for (let i = 0; i < 200; i++) {
			shouldUseRichMessage(richInput);
			shouldUseRichMessage(plainInput);
		}

		const iters = 10_000;
		const t0 = performance.now();
		let richCount = 0;
		let plainCount = 0;
		for (let i = 0; i < iters; i++) {
			if (shouldUseRichMessage(richInput)) richCount++;
			if (!shouldUseRichMessage(plainInput)) plainCount++;
		}
		const elapsedMs = performance.now() - t0;
		expect(richCount).toBe(iters);
		expect(plainCount).toBe(iters);
		expect(elapsedMs).toBeLessThan(500);
	});

	test("SessionStore enables SQLite WAL and sustains fast prepared-statement ops", () => {
		const tempDir = mkdtempSync(join(tmpdir(), "acpbot-qa-store-"));
		try {
			const store = new SessionStore(tempDir);
			const checkDb = new Database(join(tempDir, "acpbot.db"), { readonly: true });
			const modeRow = checkDb.query("PRAGMA journal_mode").get() as { journal_mode?: string } | null;
			checkDb.close();
			expect(modeRow?.journal_mode?.toLowerCase()).toBe("wal");

			const ops = 400;
			const t0 = performance.now();
			for (let i = 0; i < ops; i++) {
				const key = `-100999:${i % 20}`;
				store.getOrCreateChatSession(key, "/tmp/work");
				store.updateSettings(key, "/tmp/work", {
					modelId: "gemini-4-neon-high",
					thoughtLevel: "high",
				});
				const rec = store.getChatSession(key);
				if (rec?.modelId !== "gemini-4-neon-high") {
					throw new Error("Expected persisted modelId");
				}
			}
			const elapsedMs = performance.now() - t0;
			store.close();
			expect(elapsedMs).toBeLessThan(1500);
		} finally {
			rmSync(tempDir, { recursive: true, force: true });
		}
	});

	test("renderGroupProgressRichMarkdown renders realistic swarm/tool/step cards rapidly", () => {
		const now = Date.now();
		const tools: GroupToolDisplayItem[] = Array.from({ length: 10 }, (_, i) => ({
			name: i % 2 === 0 ? "read_file" : "run_command",
			title: `src/module_${i}.ts`,
			preview: `src/module_${i}.ts`,
			status: i === 9 ? "running" : "done",
			startTime: now - (10 - i) * 300,
			durationMs: i === 9 ? undefined : 240,
		}));
		const steps: StepProgressItem[] = [
			{ label: "Inspect codebase", status: "done" },
			{ label: "Apply optimizations", status: "done" },
			{ label: "Run QA benchmarks", status: "in_progress" },
			{ label: "Publish summary", status: "undone" },
		];
		const tasks: TrackedTaskItem[] = [
			{ id: "w1", kind: "subagent", name: "rich-engine", running: false, model: "neon", effort: "high", isSwarm: true },
			{ id: "w2", kind: "subagent", name: "qa-verifier", running: true, model: "neon", effort: "high", isSwarm: true },
		];

		for (let i = 0; i < 100; i++) {
			renderGroupProgressRichMarkdown({ tools, steps, tasks, elapsedMs: 12_400, swarmTitle: "Overhaul" });
		}

		const iters = 2_000;
		const t0 = performance.now();
		let lastOut = "";
		for (let i = 0; i < iters; i++) {
			lastOut = renderGroupProgressRichMarkdown({
				tools,
				steps,
				tasks,
				elapsedMs: 12_400 + i,
				swarmTitle: "Overhaul",
			});
		}
		const elapsedMs = performance.now() - t0;
		expect(lastOut).toContain("<aside>");
		expect(lastOut).toContain("<footer>");
		expect(lastOut).not.toContain("<tg-thinking>");
		expect(elapsedMs).toBeLessThan(500);
	});
});
