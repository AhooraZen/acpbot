import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Api } from "grammy";
import {
	GROUP_TRIGGER_PHRASES,
	matchAndStripPrefixTrigger,
	normalizeTriggerPhrases,
} from "../src/bot";
import { TelegramMcpBridge } from "../src/mcp/telegram-bridge";
import { SessionStore } from "../src/store";

describe("Persistent custom group triggers", () => {
	const dirs: string[] = [];
	const makeDir = () => {
		const d = mkdtempSync(join(tmpdir(), "bot-trigger-test-"));
		dirs.push(d);
		return d;
	};

	afterAll(() => {
		for (const d of dirs) {
			rmSync(d, { recursive: true, force: true });
		}
	});

	test("normalizeTriggerPhrases trims, strips leading @//, dedupes, caps count and length", () => {
		expect(
			normalizeTriggerPhrases(["  نونو ", "@jarvis", "/Jarvis", "", "a".repeat(40), "t3", "t4", "t5", "t6"]),
		).toEqual(["نونو", "jarvis", "t3", "t4", "t5"]);
	});

	test("matchAndStripPrefixTrigger matches custom Persian & Latin triggers and falls back cleanly", () => {
		expect(matchAndStripPrefixTrigger("نونو سلام", ["نونو"])).toEqual({
			matched: true,
			stripped: "سلام",
		});
		expect(matchAndStripPrefixTrigger("نونو، خوبی؟", ["نونو"])).toEqual({
			matched: true,
			stripped: "خوبی؟",
		});
		expect(matchAndStripPrefixTrigger("نونو", ["نونو"])).toEqual({
			matched: true,
			stripped: "",
		});
		expect(matchAndStripPrefixTrigger("Jarvis: status", ["jarvis"])).toEqual({
			matched: true,
			stripped: "status",
		});
		// Old default does NOT match when custom trigger replaces it
		expect(matchAndStripPrefixTrigger(`${GROUP_TRIGGER_PHRASES[0]} hi`, ["نونو"]).matched).toBe(false);
	});

	test("persists per-group and global triggers in SQLite across restarts", () => {
		const dir = makeDir();
		let store = new SessionStore(dir);
		expect(store.getGroupTriggers(-1001)).toBeNull();

		store.setGroupTriggers("global", ["نونو"]);
		store.setGroupTriggers(-1002, ["jarvis"]);
		store.close();

		// Reopen fresh instance simulating daemon restart
		store = new SessionStore(dir);
		expect(store.getGroupTriggers(-1001)).toEqual(["نونو"]);
		expect(store.getGroupTriggers(-1002)).toEqual(["jarvis"]);
		expect(store.getGroupTriggers(42)).toEqual(["نونو"]);

		// Reset per-group falls back to global
		store.setGroupTriggers(-1002, null);
		expect(store.getGroupTriggers(-1002)).toEqual(["نونو"]);

		// Reset global returns null (uses default)
		store.setGroupTriggers("global", null);
		expect(store.getGroupTriggers(-1001)).toBeNull();
		store.close();
	});

	test("telegram_set_group_trigger MCP tool sets, reads, and resets triggers", async () => {
		const dir = makeDir();
		const store = new SessionStore(dir);
		const bridge = new TelegramMcpBridge({} as Api, "https://api.telegram.org", {
			onSetGroupTrigger: ({ chatId, triggers, scope, reset, getOnly }) => {
				const resolvedScope =
					scope === "global" || (scope === undefined && chatId > 0) ? "global" : "chat";
				const storeScope = resolvedScope === "global" ? "global" : chatId;
				if (getOnly) {
					const stored = store.getGroupTriggers(chatId);
					return {
						ok: true,
						scope: resolvedScope,
						triggers: stored ?? [...GROUP_TRIGGER_PHRASES],
						isDefault: stored === null,
					};
				}
				if (reset) {
					store.setGroupTriggers(storeScope, null);
					const effective = store.getGroupTriggers(chatId);
					return {
						ok: true,
						scope: resolvedScope,
						triggers: effective ?? [...GROUP_TRIGGER_PHRASES],
						isDefault: effective === null,
					};
				}
				const cleaned = normalizeTriggerPhrases(triggers ?? []);
				if (cleaned.length === 0) throw new Error("empty");
				store.setGroupTriggers(storeScope, cleaned);
				return { ok: true, scope: resolvedScope, triggers: cleaned, isDefault: false };
			},
		});
		const spec = bridge.getServerSpec("g:-555");
		bridge.registerTarget("g:-555", { chatId: -555, cwd: dir, additionalDirs: [] });

		const call = async (args: Record<string, unknown>) => {
			const res = await fetch(spec.url, {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({
					jsonrpc: "2.0",
					id: 1,
					method: "tools/call",
					params: { name: "telegram_set_group_trigger", arguments: args },
				}),
			});
			const json = (await res.json()) as { result: { isError?: boolean; content: Array<{ text: string }> } };
			expect(json.result.isError).toBeUndefined();
			return JSON.parse(json.result.content[0]!.text) as {
				ok: boolean;
				scope: string;
				triggers: string[];
				isDefault: boolean;
			};
		};

		try {
			const setRes = await call({ trigger: "نونو" });
			expect(setRes).toEqual({ ok: true, scope: "chat", triggers: ["نونو"], isDefault: false });
			expect(store.getGroupTriggers(-555)).toEqual(["نونو"]);

			const getRes = await call({ get_only: true });
			expect(getRes).toEqual({ ok: true, scope: "chat", triggers: ["نونو"], isDefault: false });

			const resetRes = await call({ trigger: "reset" });
			expect(resetRes).toEqual({
				ok: true,
				scope: "chat",
				triggers: [...GROUP_TRIGGER_PHRASES],
				isDefault: true,
			});
			expect(store.getGroupTriggers(-555)).toBeNull();
		} finally {
			bridge.stop();
			store.close();
		}
	});
});
