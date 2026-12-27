import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Api } from "grammy";
import { TelegramMcpBridge } from "../src/mcp/telegram-bridge";
import { inferTelegramMediaKind } from "../src/telegram/utils/send-file";

describe("TelegramMcpBridge and send-file", () => {
	const tmpDir = mkdtempSync(join(tmpdir(), "acpbot-bridge-test-"));
	const sentCalls: Array<{ method: string; chatId: number; extra?: unknown }> = [];

	const mockApi = {
		sendChatAction: async () => true,
		sendPhoto: async (chatId: number, _file: unknown, extra?: unknown) => {
			sentCalls.push({ method: "sendPhoto", chatId, extra });
			return { message_id: 101 };
		},
		sendDocument: async (chatId: number, _file: unknown, extra?: unknown) => {
			sentCalls.push({ method: "sendDocument", chatId, extra });
			return { message_id: 102 };
		},
		sendMediaGroup: async (chatId: number, media: unknown[]) => {
			sentCalls.push({ method: "sendMediaGroup", chatId, extra: media.length });
			return media.map((_, idx) => ({ message_id: 200 + idx }));
		},
		raw: {
			sendRichMessage: async (payload: Record<string, unknown>) => {
				sentCalls.push({ method: "sendRichMessage", chatId: Number(payload.chat_id), extra: payload });
				return { message_id: 303 };
			},
		},
	} as unknown as Api;

	const bridge = new TelegramMcpBridge(mockApi);
	const spec = bridge.getServerSpec("7142972906");

	afterAll(() => {
		bridge.stop();
		rmSync(tmpDir, { recursive: true, force: true });
	});

	test("infers Telegram media kinds cleanly", () => {
		expect(inferTelegramMediaKind("shot.png", 1024)).toBe("photo");
		expect(inferTelegramMediaKind("huge.png", 12 * 1024 * 1024)).toBe("document");
		expect(inferTelegramMediaKind("voice.ogg", 2048)).toBe("voice");
		expect(inferTelegramMediaKind("track.mp3", 4096)).toBe("audio");
		expect(inferTelegramMediaKind("clip.mp4", 4096)).toBe("video");
		expect(inferTelegramMediaKind("anim.gif", 4096)).toBe("animation");
		expect(inferTelegramMediaKind("archive.tar.gz", 4096)).toBe("document");
	});

	test("rejects bad secret and executes initialize, tools/list, and tools/call", async () => {
		const badUrl = spec.url.replace(/\/mcp\/[^/]+\//, "/mcp/wrongsecret/");
		const badResp = await fetch(badUrl, { method: "POST", body: "{}" });
		expect(badResp.status).toBe(403);

		const initResp = await fetch(spec.url, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }),
		});
		const initJson = (await initResp.json()) as { result: { serverInfo: { name: string } } };
		expect(initJson.result.serverInfo.name).toBe("acpbot-telegram");

		const listResp = await fetch(spec.url, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }),
		});
		const listJson = (await listResp.json()) as { result: { tools: Array<{ name: string }> } };
		expect(listJson.result.tools.map((t) => t.name)).toEqual([
			"telegram_send_file",
			"telegram_send_media_group",
			"telegram_send_rich_message",
			"antigravity_get_usage",
			"telegram_set_group_trigger",
		]);

		const imgPath = join(tmpDir, "chart.png");
		const txtPath = join(tmpDir, "notes.txt");
		writeFileSync(imgPath, new Uint8Array([137, 80, 78, 71]));
		writeFileSync(txtPath, "hello");

		bridge.registerTarget("7142972906", { chatId: 7142972906, cwd: tmpDir, replyMsgId: 55 });

		const callResp = await fetch(spec.url, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({
				jsonrpc: "2.0",
				id: 3,
				method: "tools/call",
				params: {
					name: "telegram_send_file",
					arguments: { path: "chart.png", caption: "Chart ready" },
				},
			}),
		});
		const callJson = (await callResp.json()) as {
			result: { isError?: boolean; content: Array<{ text: string }> };
		};
		expect(callJson.result.isError).toBeUndefined();
		expect(JSON.parse(callJson.result.content[0]?.text ?? "{}").kind).toBe("photo");

		const groupResp = await fetch(spec.url, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({
				jsonrpc: "2.0",
				id: 4,
				method: "tools/call",
				params: {
					name: "telegram_send_media_group",
					arguments: {
						files: [{ path: "chart.png" }, { path: "notes.txt" }],
					},
				},
			}),
		});
		const groupJson = (await groupResp.json()) as {
			result: { isError?: boolean; content: Array<{ text: string }> };
		};
		expect(groupJson.result.isError).toBeUndefined();
		expect(JSON.parse(groupJson.result.content[0]?.text ?? "{}").count).toBe(2);

		const richResp = await fetch(spec.url, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({
				jsonrpc: "2.0",
				id: 5,
				method: "tools/call",
				params: {
					name: "telegram_send_rich_message",
					arguments: {
						blocks: [{ type: "heading", size: 2, text: "Alert" }],
					},
				},
			}),
		});
		const richJson = (await richResp.json()) as {
			result: { isError?: boolean; content: Array<{ text: string }> };
		};
		expect(richJson.result.isError).toBeUndefined();
		expect(JSON.parse(richJson.result.content[0]?.text ?? "{}").messageId).toBe(303);

		expect(sentCalls.map((c) => c.method)).toEqual([
			"sendPhoto",
			"sendMediaGroup",
			"sendRichMessage",
		]);
	});

	test("supports group chat IDs, forum threadId, allow_sending_without_reply, and strict validation", async () => {
		sentCalls.length = 0;
		const groupKey = "-1003994824667:42";
		const groupSpec = bridge.getServerSpec(groupKey);
		bridge.registerTarget(groupKey, {
			chatId: -1003994824667,
			threadId: 42,
			cwd: tmpDir,
			replyMsgId: 777,
		});

		const imgPath = join(tmpDir, "group.png");
		writeFileSync(imgPath, new Uint8Array([137, 80, 78, 71]));

		const fileResp = await fetch(groupSpec.url, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({
				jsonrpc: "2.0",
				id: 10,
				method: "tools/call",
				params: { name: "telegram_send_file", arguments: { path: "group.png" } },
			}),
		});
		const fileJson = (await fileResp.json()) as { result: { isError?: boolean } };
		expect(fileJson.result.isError).toBeUndefined();
		const fileCall = sentCalls.find((c) => c.method === "sendPhoto");
		expect(fileCall?.chatId).toBe(-1003994824667);
		expect((fileCall?.extra as Record<string, unknown>)?.message_thread_id).toBe(42);

		const richResp = await fetch(groupSpec.url, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({
				jsonrpc: "2.0",
				id: 11,
				method: "tools/call",
				params: {
					name: "telegram_send_rich_message",
					arguments: { html: "<b>Group alert</b>" },
				},
			}),
		});
		const richJson = (await richResp.json()) as { result: { isError?: boolean } };
		expect(richJson.result.isError).toBeUndefined();
		const richCall = sentCalls.find((c) => c.method === "sendRichMessage");
		expect(richCall?.chatId).toBe(-1003994824667);
		expect((richCall?.extra as Record<string, unknown>)?.message_thread_id).toBe(42);
		expect((richCall?.extra as Record<string, unknown>)?.reply_parameters).toEqual({
			message_id: 777,
			allow_sending_without_reply: true,
		});

		// Reject both markdown and html together
		const bothResp = await fetch(groupSpec.url, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({
				jsonrpc: "2.0",
				id: 12,
				method: "tools/call",
				params: {
					name: "telegram_send_rich_message",
					arguments: { markdown: "hi", html: "<b>hi</b>" },
				},
			}),
		});
		const bothJson = (await bothResp.json()) as { result: { isError?: boolean } };
		expect(bothJson.result.isError).toBe(true);

		// Reject malformed percent-encoded chat key with HTTP 400
		const badKeyUrl = groupSpec.url.replace(encodeURIComponent(groupKey), "%E0%A4%A");
		const badKeyResp = await fetch(badKeyUrl, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ jsonrpc: "2.0", id: 13, method: "tools/list" }),
		});
		expect(badKeyResp.status).toBe(400);

		// Normalize non-positive threadId to undefined
		const noTopicKey = "-1003994824667";
		const noTopicSpec = bridge.getServerSpec(noTopicKey);
		bridge.registerTarget(noTopicKey, {
			chatId: -1003994824667,
			threadId: 0,
			cwd: tmpDir,
		});
		const noTopicResp = await fetch(noTopicSpec.url, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({
				jsonrpc: "2.0",
				id: 14,
				method: "tools/call",
				params: {
					name: "telegram_send_rich_message",
					arguments: { html: "<b>General</b>" },
				},
			}),
		});
		const noTopicJson = (await noTopicResp.json()) as { result: { isError?: boolean } };
		expect(noTopicJson.result.isError).toBeUndefined();
		const lastRich = [...sentCalls].reverse().find((c) => c.method === "sendRichMessage");
		expect((lastRich?.extra as Record<string, unknown>)?.message_thread_id).toBeUndefined();
	});
});
