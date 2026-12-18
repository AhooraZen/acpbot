import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Api } from "grammy";
import type { Message } from "grammy/types";
import type { AppConfig } from "../src/config";
import { buildPromptFromMessages } from "../src/handlers/media";

describe("multimodal media ingress", () => {
	const tmpDir = mkdtempSync(join(tmpdir(), "acpbot-media-test-"));
	const cwdDir = join(tmpDir, "workspace");
	const photoFile = join(tmpDir, "photo.jpg");
	const textFile = join(tmpDir, "snippet.ts");
	const binFile = join(tmpDir, "archive.bin");
	writeFileSync(photoFile, new Uint8Array([0xff, 0xd8, 0xff, 0xd9]));
	writeFileSync(textFile, "export const x = 42;\n");
	writeFileSync(binFile, new Uint8Array([1, 2, 3, 4]));

	const mockConfig: AppConfig = {
		telegramBotToken: "123:test",
		allowedUserIds: new Set([7142972906]),
		telegramApiRoot: "https://api.telegram.org",
		defaultCwd: cwdDir,
		agyBin: "agy",
		acpSkipPermissions: false,
		acpSandbox: false,
		dataDir: join(tmpDir, "data"),
	};

	const mockApi = {
		getFile: async (fileId: string) => {
			if (fileId === "photo_1") return { file_id: fileId, file_unique_id: "u1", file_path: photoFile };
			if (fileId === "doc_ts") return { file_id: fileId, file_unique_id: "u2", file_path: textFile };
			if (fileId === "doc_bin") return { file_id: fileId, file_unique_id: "u3", file_path: binFile };
			throw new Error("unknown file_id");
		},
	} as unknown as Api;

	afterAll(() => {
		rmSync(tmpDir, { recursive: true, force: true });
	});

	test("handles album + text resource + binary document + reply-to photo", async () => {
		const msg1 = {
			message_id: 1,
			date: 1_700_000_000,
			chat: { id: 7142972906, type: "private", first_name: "Ahoura" },
			caption: "Inspect these",
			photo: [{ file_id: "photo_1", file_unique_id: "u1", width: 100, height: 100 }],
		} as unknown as Message;

		const msg2 = {
			message_id: 2,
			date: 1_700_000_001,
			chat: { id: 7142972906, type: "private", first_name: "Ahoura" },
			document: { file_id: "doc_ts", file_unique_id: "u2", file_name: "snippet.ts", mime_type: "text/plain" },
		} as unknown as Message;

		const blocks = await buildPromptFromMessages({
			api: mockApi,
			config: mockConfig,
			messages: [msg1, msg2],
			cwd: cwdDir,
		});

		expect(blocks.some((b) => b.type === "image")).toBe(true);
		expect(blocks.some((b) => b.type === "resource")).toBe(true);
		const textBlock = blocks.find((b) => b.type === "text");
		expect(textBlock?.type === "text" && textBlock.text).toContain("Inspect these");
		expect(textBlock?.type === "text" && textBlock.text).toContain(".acpbot-uploads");
		expect(existsSync(join(cwdDir, ".acpbot-uploads"))).toBe(true);

		const replyPromptMsg = {
			message_id: 3,
			date: 1_700_000_002,
			chat: { id: 7142972906, type: "private", first_name: "Ahoura" },
			text: "What is in that replied image?",
			reply_to_message: msg1,
		} as unknown as Message;

		const replyBlocks = await buildPromptFromMessages({
			api: mockApi,
			config: mockConfig,
			messages: [replyPromptMsg],
			cwd: cwdDir,
		});
		expect(replyBlocks.some((b) => b.type === "image")).toBe(true);
		const replyText = replyBlocks.find((b) => b.type === "text");
		expect(replyText?.type === "text" && replyText.text).toContain("Replied message:");
	});
});
