import { describe, expect, test } from "bun:test";
import type { Api, Context } from "grammy";
import type { AcpClient } from "../src/acp/client";
import type { AcpPermissionRequest } from "../src/acp/types";
import { BYPASS_MODE_ID, PermissionBroker } from "../src/handlers/permissions";
import { applyPersistedSettings } from "../src/handlers/turn";

describe("Bypass (No Ask) mode & permission auto-delete", () => {
	test("auto-approves without sending Telegram prompts when autoApprove is true", async () => {
		const responses: Array<{ rpcId: string | number; outcome: unknown }> = [];
		const sentMessages: unknown[] = [];
		const deletedMessages: Array<{ chatId: number; messageId: number }> = [];

		const acp = {
			respondPermission(rpcId: string | number, outcome: unknown) {
				responses.push({ rpcId, outcome });
			},
		} as unknown as AcpClient;

		const editedMessages: unknown[] = [];
		const api = {
			raw: {
				sendRichMessage: async (p: unknown) => {
					sentMessages.push(p);
					return { message_id: 777 };
				},
				editMessageText: async (p: unknown) => {
					editedMessages.push(p);
					return { message_id: 777 };
				},
			},
			deleteMessage: async (chatId: number, messageId: number) => {
				deletedMessages.push({ chatId, messageId });
				return true;
			},
		} as unknown as Api;

		const broker = new PermissionBroker(acp, api, new Set([42]), 25);
		broker.bindSession("sess-1", { chatId: 42, userId: 42, autoApprove: true });

		const req: AcpPermissionRequest = {
			rpcId: 1,
			sessionId: "sess-1",
			toolCall: { toolCallId: "t1", name: "run_command", kind: "execute", title: "rm -rf build" },
			options: [
				{ optionId: "deny", name: "Deny", kind: "reject_once" },
				{ optionId: "once", name: "Allow once", kind: "allow_once" },
				{ optionId: "always", name: "Always allow", kind: "allow_always" },
			],
		};
		await broker.handleRequest(req);
		expect(sentMessages.length).toBe(0);
		expect(responses).toEqual([
			{ rpcId: 1, outcome: { outcome: "selected", optionId: "always" } },
		]);

		// Disable autoApprove -> prompts normally, and tapping Allow deletes the prompt message
		broker.setAutoApprove("sess-1", false);
		await broker.handleRequest({ ...req, rpcId: 2 });
		expect(sentMessages.length).toBe(1);

		const sentPayload = sentMessages[0] as { rich_message?: { markdown?: string } };
		const md = sentPayload.rich_message?.markdown ?? "";
		const allowMatch = md.match(/data="(perm:[a-f0-9]+:1)"/);
		expect(allowMatch?.[1]).toBeDefined();

		const toasts: string[] = [];
		const cbCtx = {
			from: { id: 42 },
			chat: { id: 42 },
			callbackQuery: { data: allowMatch![1] },
			answerCallbackQuery: async (opts?: { text?: string }) => {
				if (opts?.text) toasts.push(opts.text);
			},
		} as unknown as Context;

		const handled = await broker.handleCallback(cbCtx);
		expect(handled).toBe(true);
		expect(responses[1]).toEqual({ rpcId: 2, outcome: { outcome: "selected", optionId: "once" } });
		expect(editedMessages.length).toBeGreaterThanOrEqual(1);
		expect(deletedMessages).toEqual([]);
		expect(toasts[0]).toContain("Allow once");
		await Bun.sleep(60);
		expect(deletedMessages).toEqual([{ chatId: 42, messageId: 777 }]);

		// cancelForSession also edits then deletes after delay
		await broker.handleRequest({ ...req, rpcId: 3 });
		broker.cancelForSession("sess-1");
		expect(deletedMessages.length).toBe(1);
		await Bun.sleep(60);
		expect(deletedMessages).toEqual([
			{ chatId: 42, messageId: 777 },
			{ chatId: 42, messageId: 777 },
		]);
	});

	test("applyPersistedSettings never sends virtual bypass mode directly to acp.setMode", async () => {
		const modeCalls: string[] = [];
		const acp = {
			getSessionCache: () => ({
				sessionId: "sess-2",
				modes: {
					currentModeId: "default",
					availableModes: [
						{ id: "default", name: "Default" },
						{ id: "auto", name: "Auto" },
					],
				},
				configOptions: [],
				availableCommands: [],
			}),
			setMode: async (_sid: string, modeId: string) => {
				modeCalls.push(modeId);
			},
		} as unknown as AcpClient;

		await applyPersistedSettings(acp, "sess-2", {
			chatKey: "42",
			sessionId: "sess-2",
			cwd: "/tmp",
			additionalDirs: [],
			modelId: null,
			modeId: BYPASS_MODE_ID,
			thoughtLevel: null,
			title: null,
			updatedAt: Date.now(),
		});

		expect(modeCalls).not.toContain(BYPASS_MODE_ID);
		expect(modeCalls).toEqual(["auto"]);
	});
});
