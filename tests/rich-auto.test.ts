import { describe, expect, test } from "bun:test";
import { TELEGRAM_SYSTEM_PROMPT_APPEND } from "../src/acp/telegram-prompt";
import { formatSmartTelegramMessage } from "../src/telegram/utils/formatter/rich-markdown";
import { enhanceReplyToRichMarkdown } from "../src/telegram/utils/rich-auto";
import { shouldUseRichMessage } from "../src/telegram/utils/rich-dispatch";
import { prepareRichMessageDispatchPayload } from "../src/telegram/utils/rich-media";

describe("R3 TELEGRAM_SYSTEM_PROMPT_APPEND guidance", () => {
	test("encourages native Bot API 10.4 rich blocks and clean monochrome accents", () => {
		expect(TELEGRAM_SYSTEM_PROMPT_APPEND).toContain("MANDATORY TELEGRAM FORMATTING RULES");
		expect(TELEGRAM_SYSTEM_PROMPT_APPEND).toContain("<aside>");
		expect(TELEGRAM_SYSTEM_PROMPT_APPEND).toContain("- [x] done");
		expect(TELEGRAM_SYSTEM_PROMPT_APPEND).toContain("⚠\uFE0E");
		expect(TELEGRAM_SYSTEM_PROMPT_APPEND).toContain("ℹ\uFE0E");
		expect(TELEGRAM_SYSTEM_PROMPT_APPEND).toContain("⚙\uFE0E");
		expect(TELEGRAM_SYSTEM_PROMPT_APPEND).toContain("✦");
		expect(TELEGRAM_SYSTEM_PROMPT_APPEND).toContain("◈");
		expect(TELEGRAM_SYSTEM_PROMPT_APPEND).toContain("⌘");
	});
});

describe("R3 enhanceReplyToRichMarkdown auto-conversion, styling, and libbot_core roundtrip", () => {
	const autoConvertCases: ReadonlyArray<{
		name: string;
		input: string;
		expectedSubstrings: readonly string[];
		checkFe0e?: boolean;
	}> = [
		{
			name: "3+ Key: Value lines as GFM pipe table",
			input: [
				"Status: Healthy",
				"Port: 8080",
				"Uptime: 14m",
			].join("\n"),
			expectedSubstrings: [
				"| Field | Value |",
				"| **Status** | Healthy |",
				"| **Port** | 8080 |",
				"| **Uptime** | 14m |",
			],
		},
		{
			name: "Callout prefixes Note/Warning/Tip as blockquotes and Summary as native aside",
			input: [
				"Note: Cache warmed successfully.",
				"Warning: Disk usage above 85%.",
				"Tip: Run cleanup weekly.",
				"Summary: All checks passed.",
			].join("\n"),
			expectedSubstrings: [
				"> ℹ\uFE0E **Note:** Cache warmed successfully.",
				"> ⚠\uFE0E **Warning:** Disk usage above 85%.",
				"> ✦ **Tip:** Run cleanup weekly.",
				"<aside>All checks passed.<cite>Summary</cite></aside>",
			],
			checkFe0e: true,
		},
		{
			name: "Section heading above list",
			input: [
				"Next steps:",
				"- Restart the daemon",
				"- Check logs",
			].join("\n"),
			expectedSubstrings: ["### Next steps", "- Restart the daemon", "- Check logs"],
		},
	];

	test("leaves ordinary conversational prose natural without injecting triangle/diamond prefixes", () => {
		const single = "Deployment completed on the staging cluster.";
		expect(enhanceReplyToRichMarkdown(single)).toBe(single);

		const multi = [
			"Build succeeded with zero warnings across all workspace packages and tests.",
			"",
			"Next step is restarting the daemon and checking live health.",
		].join("\n");
		expect(enhanceReplyToRichMarkdown(multi)).toBe(multi);
	});

	for (const tc of autoConvertCases) {
		test(`converts ${tc.name} into valid Telegram rich message and preserves idempotency`, () => {
			const enhanced = enhanceReplyToRichMarkdown(tc.input);
			for (const sub of tc.expectedSubstrings) {
				expect(enhanced).toContain(sub);
			}
			expect(shouldUseRichMessage(enhanced)).toBe(true);

			// Strict idempotency
			expect(enhanceReplyToRichMarkdown(enhanced)).toBe(enhanced);

			// Valid dispatch payload + libbot_core.so HTML rendering
			const dispatch = prepareRichMessageDispatchPayload(enhanced, { isFa: false });
			expect(typeof dispatch.richMessagePayload.markdown).toBe("string");
			expect((dispatch.richMessagePayload.markdown as string).length).toBeGreaterThan(0);

			const html = formatSmartTelegramMessage(enhanced);
			expect(html.length).toBeGreaterThan(0);
			if (tc.checkFe0e) {
				expect(dispatch.finalRichMarkdown).toContain("\uFE0E");
				expect(html).toContain("\uFE0E");
			}
		});
	}
});

describe("R3 protection rules and RTL preservation", () => {
	const protectedInputs: ReadonlyArray<{ name: string; input: string }> = [
		{
			name: "Fenced code block",
			input: "```ts\nNote: inside code\nStatus: untouched\nPort: 3000\nUptime: 1s\n```",
		},
		{
			name: "Inline code",
			input: "Use `Note: keep inline code intact` here.",
		},
		{
			name: "URL preservation",
			input: "https://example.com/status?mode=full&port=8080",
		},
		{
			name: "Inline and display LaTeX math",
			input: "Compute $x^2 + y^2 = z^2$ or:\n$$\nE = mc^2\n$$\nand \\[a + b = c\\] plus \\(f(x) = x\\).",
		},
		{
			name: "Blockquote",
			input: "> Quoted line stays as blockquote\n> Second quoted line",
		},
		{
			name: "Standalone JSON block",
			input: JSON.stringify({ status: "ok", count: 3, nested: { ready: true } }, null, 2),
		},
		{
			name: "Stack trace",
			input: [
				"TypeError: Cannot read properties of undefined (reading 'id')",
				"    at handleTurn (/home/ahoura/Projects/acpbot/src/handlers/turn.ts:42:11)",
				"    at processTicksAndRejections (node:internal/process/task_queues:95:5)",
			].join("\n"),
		},
		{
			name: "Existing pipe table",
			input: "| Service | State |\n| --- | --- |\n| acpbot | running |",
		},
		{
			name: "Existing list",
			input: "- First item\n- Second item\n- Third item",
		},
		{
			name: "Existing rich HTML and Telegram tags",
			input: "<details><summary>Build logs</summary>\nNote: raw inside details\n</details>",
		},
	];

	for (const tc of protectedInputs) {
		test(`preserves ${tc.name} and stays idempotent`, () => {
			const once = enhanceReplyToRichMarkdown(tc.input);
			const twice = enhanceReplyToRichMarkdown(once);
			expect(twice).toBe(once);

			// Protected spans must remain verbatim in output
			if (
				tc.name === "Fenced code block" ||
				tc.name === "Standalone JSON block" ||
				tc.name === "Stack trace" ||
				tc.name === "Existing pipe table" ||
				tc.name === "Existing list" ||
				tc.name === "Existing rich HTML and Telegram tags" ||
				tc.name === "Blockquote"
			) {
				expect(once).toBe(tc.input);
			}
			if (tc.name === "Inline code") {
				expect(once).toContain("`Note: keep inline code intact`");
			}
			if (tc.name === "URL preservation") {
				expect(once).toContain("https://example.com/status?mode=full&port=8080");
			}
			if (tc.name === "Inline and display LaTeX math") {
				expect(once).toContain("$x^2 + y^2 = z^2$");
				expect(once).toContain("E = mc^2");
				expect(once).toContain("\\[a + b = c\\]");
				expect(once).toContain("\\(f(x) = x\\)");
			}
		});
	}

	test("protects Persian/RTL prose and callouts cleanly with is_rtl payload", () => {
		const rtlInput = [
			"نکته: سرویس با موفقیت راه‌اندازی شد.",
			"وضعیت: فعال",
			"پورت: 8080",
			"زمان: 12 دقیقه",
		].join("\n");

		const enhanced = enhanceReplyToRichMarkdown(rtlInput, { isFa: true });
		expect(enhanced).toContain("> ℹ\uFE0E **نکته:** سرویس با موفقیت راه‌اندازی شد.");
		expect(enhanced).toContain("| مورد | مقدار |");
		expect(enhanced).toContain("| **وضعیت** | فعال |");
		expect(enhanced).toContain("| **پورت** | 8080 |");
		expect(enhanced).toContain("| **زمان** | 12 دقیقه |");
		expect(shouldUseRichMessage(enhanced)).toBe(true);
		expect(enhanceReplyToRichMarkdown(enhanced, { isFa: true })).toBe(enhanced);

		const dispatch = prepareRichMessageDispatchPayload(enhanced, { isFa: true });
		expect(dispatch.richMessagePayload.is_rtl).toBe(true);
		expect(dispatch.finalRichMarkdown).toContain("\uFE0E");
	});

	test("preserves <footer> metadata verbatim without duplicating or mutating it", () => {
		const input = "Done.\n\n<footer>Gemini 4 Hydrogen · 12.4k tok · 10.2% (52.2k/512k)</footer>";
		expect(enhanceReplyToRichMarkdown(input)).toBe(input);
		const dispatch = prepareRichMessageDispatchPayload(input, { isFa: false });
		expect(dispatch.finalRichMarkdown.match(/<footer/gi)?.length).toBe(1);
		expect(dispatch.finalRichMarkdown).toContain("52.2k/512k");
	});
});
