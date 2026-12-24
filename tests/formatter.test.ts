import { describe, expect, test } from "bun:test";
import { renderMiraThinkingText, renderToolStatusTable } from "../src/telegram/utils/formatter/cards";
import { extractRichAndCopyButtonsAsInlineKeyboard } from "../src/telegram/utils/formatter/code-parser";
import {
	formatSmartTelegramRichMarkdown,
	mdToTelegramHtml,
	stripMarkdownLinkUrls,
} from "../src/telegram/utils/formatter/rich-markdown";
import { repairUnclosedMarkdown } from "../src/telegram/utils/formatter/splitter";
import { shouldUseRichMessage } from "../src/telegram/utils/rich-dispatch";
import { extractTelegramQuote } from "../src/telegram/utils/quote";
import { isNativeFfiAvailable } from "../src/utils/native-core";

describe("native formatter and rich dispatch helpers", () => {
	test("loads libbot_core.so via Bun FFI", () => {
		expect(isNativeFfiAvailable()).toBe(true);
	});

	test("formats smart rich markdown and extracts copy buttons", () => {
		const sample = "## Header\n\n```bash\necho hello_acp\n```";
		expect(shouldUseRichMessage(sample)).toBe(true);
		const formatted = formatSmartTelegramRichMarkdown(sample, { isFa: false, noCollapse: true });
		expect(formatted).toContain("echo hello_acp");
		const rows = extractRichAndCopyButtonsAsInlineKeyboard(sample, false);
		expect(Array.isArray(rows)).toBe(true);
	});

	test("renders thinking header and tool status table", () => {
		const now = Date.now();
		const items = [
			{
				id: "call_1",
				round: 1,
				name: "run_command",
				badge: "execute",
				title: "echo hello",
				preview: "echo hello",
				status: "done" as const,
				startTime: now - 500,
				endTime: now,
				durationMs: 500,
			},
		];
		const thinking = renderMiraThinkingText(items, false, 2);
		expect(thinking.length).toBeGreaterThan(0);
		const table = renderToolStatusTable(items, false);
		expect(table).toContain("echo hello");
	});

	test("extracts quote from Telegram message JSON", () => {
		const quoted = extractTelegramQuote({
			message_id: 10,
			date: 1_700_000_000,
			chat: { id: 1, type: "private", first_name: "Test" },
			quote: { text: "pinned snippet", position: 0 },
		});
		expect(quoted?.markdown).toBe("pinned snippet");
	});

	test("preserves Bot API 10.4 rich blocks, native buttons, math, and partial markdown repair", () => {
		const doc = [
			"## Report",
			"",
			"<aside>Key metric<cite>Live</cite></aside>",
			"",
			"$$E = mc^2$$",
			"",
			"<details><summary>Logs</summary>",
			"",
			"- item 1",
			"",
			"</details>",
			"",
			"<footer>Generated now</footer>",
			"",
			'<tg-button-row><tg-button type="copy_text" text="abc" style="primary">Copy</tg-button></tg-button-row>',
		].join("\n");
		expect(shouldUseRichMessage(doc)).toBe(true);
		const formatted = formatSmartTelegramRichMarkdown(doc, { isFa: false, noCollapse: true });
		expect(formatted).toContain("<aside>");
		expect(formatted).toContain("<footer>");
		expect(formatted).toContain("<tg-button-row>");
		expect(formatted).toContain("E = mc^2");
		const repaired = repairUnclosedMarkdown("```ts\nconst x = 1");
		expect(repaired).toContain("```");
	});

	test("preserves tg://time markdown and <tg-time> tags when stripping link URLs", () => {
		const md =
			"Reset: ![2026-12-23 05:14](tg://time?unix=1797990282&format=r) · [docs](https://example.com)";
		expect(stripMarkdownLinkUrls(md)).toBe(
			"Reset: ![2026-12-23 05:14](tg://time?unix=1797990282&format=r) · docs",
		);
		const tag = 'Reset: <tg-time unix="1797990282" format="r">2026-12-23 05:14</tg-time>';
		expect(stripMarkdownLinkUrls(tag)).toBe(tag);
		expect(shouldUseRichMessage(tag)).toBe(true);
	});

	test("formats ==highlight== in <aside> and inline markdown in <footer> and <cite>", () => {
		const aside =
			"<aside>Check ==highlighted== and **bold** and `==literal==`<cite>Author **Name** ==Tag==</cite></aside>";
		const asideRich = formatSmartTelegramRichMarkdown(aside, { isFa: false, noCollapse: true });
		expect(asideRich).toContain("<mark>highlighted</mark>");
		expect(asideRich).not.toContain("==highlighted==");
		expect(asideRich).toContain("<b>bold</b>");
		expect(asideRich).toContain("<code>==literal==</code>");
		expect(asideRich).toContain("<cite>Author <b>Name</b> <mark>Tag</mark></cite>");

		const emptyCite = formatSmartTelegramRichMarkdown("<aside>Only ==one==<cite></cite></aside>", {
			isFa: false,
			noCollapse: true,
		});
		expect(emptyCite).toContain("<mark>one</mark><cite></cite>");

		const footer =
			"<footer>**bold** *italic* `code` ==highlight== <u>under</u> ~~strike~~ [docs](https://example.com/a_b)</footer>";
		const footerRich = formatSmartTelegramRichMarkdown(footer, { isFa: false, noCollapse: true });
		expect(footerRich).toContain("<footer>");
		expect(footerRich).toContain("</footer>");
		expect(footerRich).toContain("<b>bold</b>");
		expect(footerRich).toContain("<i>italic</i>");
		expect(footerRich).toContain("<code>code</code>");
		expect(footerRich).toContain("<mark>highlight</mark>");
		expect(footerRich).toContain("<u>under</u>");
		expect(footerRich).toContain("<s>strike</s>");
		expect(footerRich).toContain('<a href="https://example.com/a_b">docs</a>');

		const asideHtml = mdToTelegramHtml(aside, false);
		expect(asideHtml).toContain("<b><u>highlighted</u></b>");
		expect(asideHtml).toContain("<code>==literal==</code>");
		expect(asideHtml).toContain("<i>Author <b>Name</b> <b><u>Tag</u></b></i>");
	});
});
