import { afterEach, describe, expect, test } from "bun:test";
import type { Api } from "grammy";
import {
	clearChatRateLimit,
	editRichMessage,
	getChatRateLimitRemainingMs,
	isRateLimitError,
	parseRetryAfterMs,
	recordChatRateLimit,
	sendRichMessage,
} from "../src/telegram/utils/rich-dispatch";

const TEST_CHAT_ID = -1000000001;

afterEach(() => {
	clearChatRateLimit(TEST_CHAT_ID);
});

function make429Error(retryAfterSec: number): Error & {
	error_code: number;
	parameters: { retry_after: number };
} {
	return Object.assign(new Error(`Too Many Requests: retry after ${retryAfterSec}`), {
		error_code: 429,
		parameters: { retry_after: retryAfterSec },
	});
}

describe("rich-dispatch 429 rate-limit handling", () => {
	test("parseRetryAfterMs and isRateLimitError extract retry_after from parameters and text", () => {
		const errParam = make429Error(2);
		expect(isRateLimitError(errParam)).toBe(true);
		expect(parseRetryAfterMs(errParam)).toBe(2000);

		const errText = new Error("HTTP 429: retry after 1.5");
		expect(isRateLimitError(errText)).toBe(true);
		expect(parseRetryAfterMs(errText)).toBe(1500);

		const otherErr = new Error("Bad Request: message text is empty");
		expect(isRateLimitError(otherErr)).toBe(false);
		expect(parseRetryAfterMs(otherErr)).toBeUndefined();
	});

	test("default sendRichMessage throws immediately on 429 and records per-chat cooldown", async () => {
		let calls = 0;
		const api = {
			raw: {
				sendRichMessage: async () => {
					calls++;
					throw make429Error(3);
				},
			},
			sendMessage: async () => {
				throw new Error("must not fall back to sendMessage on 429");
			},
		} as unknown as Api;

		await expect(sendRichMessage(api, TEST_CHAT_ID, "## Hello")).rejects.toThrow(/429|Too Many Requests/);
		expect(calls).toBe(1);
		expect(getChatRateLimitRemainingMs(TEST_CHAT_ID)).toBeGreaterThan(0);
	});

	test("sendRichMessage with retryOnRateLimit waits and delivers after transient 429", async () => {
		let calls = 0;
		const api = {
			raw: {
				sendRichMessage: async () => {
					calls++;
					if (calls === 1) {
						throw make429Error(0.05);
					}
					return { message_id: 42 };
				},
			},
			sendMessage: async () => {
				throw new Error("must not fall back to sendMessage on 429");
			},
		} as unknown as Api;

		const res = await sendRichMessage(api, TEST_CHAT_ID, "## Final Answer", {
			retryOnRateLimit: true,
		});
		expect(calls).toBe(2);
		expect(res?.message_id).toBe(42);
	});

	test("editRichMessage skips call when skipIfRateLimited is set during cooldown", async () => {
		let calls = 0;
		const api = {
			raw: {
				editMessageText: async () => {
					calls++;
					return { message_id: 99 };
				},
			},
		} as unknown as Api;

		recordChatRateLimit(TEST_CHAT_ID, 2000);
		const res = await editRichMessage(api, TEST_CHAT_ID, 99, "## Status", {
			skipIfRateLimited: true,
		});
		expect(res).toBeUndefined();
		expect(calls).toBe(0);
	});

	test("editRichMessage with retryOnRateLimit recovers from transient 429", async () => {
		let calls = 0;
		const api = {
			raw: {
				editMessageText: async () => {
					calls++;
					if (calls === 1) {
						throw make429Error(0.05);
					}
					return { message_id: 100 };
				},
			},
		} as unknown as Api;

		const res = await editRichMessage(api, TEST_CHAT_ID, 100, "## Updated Final", {
			retryOnRateLimit: true,
		});
		expect(calls).toBe(2);
		expect(res && typeof res === "object" && "message_id" in res ? res.message_id : undefined).toBe(
			100,
		);
	});
});
