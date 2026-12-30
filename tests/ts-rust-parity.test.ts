import { beforeAll, describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { resolve } from "node:path";

interface ParityCase {
	id: string;
	fn:
		| "rich"
		| "message"
		| "html"
		| "extractButtons"
		| "hasButtons"
		| "stripButtons"
		| "sanitizeNativeCopyButtons"
		| "enforceMaxButtons"
		| "rtl"
		| "scrub"
		| "stripSpeaker"
		| "cleanXml"
		| "fastCleanXml"
		| "repairMarkdown"
		| "repairHtml"
		| "countTokens"
		| "isValidHost"
		| "isLikelyImage"
		| "sanitizeUrl"
		| "sanitizeButtonUrl"
		| "sanitizeMdLinks"
		| "stripMdLinks"
		| "isShellCmd"
		| "stripShell"
		| "detectCode"
		| "extractCodeCopy"
		| "statusCard"
		| "compactKv"
		| "resolvePhase"
		| "groupedStatus"
		| "splitLen"
		| "splitHtml"
		| "extractQuote";
	input: unknown;
	isFa?: boolean;
	noCollapse?: boolean;
	extra?: number | string;
}

interface RunnerResponse {
	nativeAvailable: boolean;
	results: Record<string, unknown>;
}

const CWD = resolve(import.meta.dir, "..");
const LOCAL_RELEASE_LIB = resolve(CWD, "target/release/libbot_core.so");
const RUST_LIB = existsSync(LOCAL_RELEASE_LIB) ? LOCAL_RELEASE_LIB : undefined;

const RUNNER_SCRIPT = `
import {
	enforceMaxButtonsPerRowNative,
	extractQuoteFromMessageNative,
	fastCleanXmlTags,
	fastCountTokens,
	fastRepairHtml,
	fastRepairMarkdown,
	isNativeFfiAvailable,
	splitTelegramHtmlNative,
} from "./src/utils/native-core";
import {
	detectCodeLanguageAndLabel,
	extractCodeAndCommandCopyItems,
	extractRichAndCopyButtonsAsInlineKeyboard,
	hasRichButtonsOutsideCode,
	isStandaloneShellCommand,
	stripShellPrompts,
} from "./src/telegram/utils/formatter/code-parser";
import {
	renderCompactKeyValue,
	renderGroupedToolStatusMarkdown,
	renderModernStatusCard,
	resolvePhaseSpec,
} from "./src/telegram/utils/formatter/cards";
import { enforceRtlPersianLines } from "./src/telegram/utils/formatter/persian";
import {
	formatSmartTelegramMessage,
	formatSmartTelegramRichMarkdown,
	isLikelyImageUrl,
	isValidPublicHttpHostname,
	mdToTelegramHtml,
	sanitizeButtonUrl,
	sanitizeMarkdownLinks,
	sanitizeNativeCopyButtons,
	sanitizeUrl,
	stripMarkdownLinkUrls,
	stripRichButtons,
} from "./src/telegram/utils/formatter/rich-markdown";
import {
	cleanRawXmlTags,
	scrubLeakedInternals,
	stripSpeakerPrefixes,
} from "./src/telegram/utils/formatter/sanitizer";
import { splitMessage } from "./src/telegram/utils/formatter/splitter";

const cases = JSON.parse(await Bun.stdin.text());
const results = {};
for (const c of cases) {
	switch (c.fn) {
		case "rich":
			results[c.id] = formatSmartTelegramRichMarkdown(c.input, {
				isFa: c.isFa ?? false,
				noCollapse: c.noCollapse ?? true,
			});
			break;
		case "message":
			results[c.id] = formatSmartTelegramMessage(c.input, {
				isFa: c.isFa ?? false,
				noCollapse: c.noCollapse ?? true,
			});
			break;
		case "html":
			results[c.id] = mdToTelegramHtml(c.input, c.isFa ?? false);
			break;
		case "extractButtons":
			results[c.id] = extractRichAndCopyButtonsAsInlineKeyboard(c.input, c.isFa ?? false);
			break;
		case "hasButtons":
			results[c.id] = hasRichButtonsOutsideCode(c.input);
			break;
		case "stripButtons":
			results[c.id] = stripRichButtons(c.input);
			break;
		case "sanitizeNativeCopyButtons":
			results[c.id] = sanitizeNativeCopyButtons(c.input);
			break;
		case "enforceMaxButtons":
			results[c.id] = enforceMaxButtonsPerRowNative(c.input);
			break;
		case "rtl":
			results[c.id] = enforceRtlPersianLines(c.input, c.isFa ?? true);
			break;
		case "scrub":
			results[c.id] = scrubLeakedInternals(c.input, c.isFa ?? false);
			break;
		case "stripSpeaker":
			results[c.id] = stripSpeakerPrefixes(c.input, c.isFa ?? false);
			break;
		case "cleanXml":
			results[c.id] = cleanRawXmlTags(c.input);
			break;
		case "fastCleanXml":
			results[c.id] = fastCleanXmlTags(c.input);
			break;
		case "repairMarkdown":
			results[c.id] = fastRepairMarkdown(c.input);
			break;
		case "repairHtml":
			results[c.id] = fastRepairHtml(c.input);
			break;
		case "countTokens":
			results[c.id] = fastCountTokens(c.input, typeof c.extra === "string" ? c.extra : "gpt-4o");
			break;
		case "isValidHost":
			results[c.id] = isValidPublicHttpHostname(c.input);
			break;
		case "isLikelyImage":
			results[c.id] = isLikelyImageUrl(c.input);
			break;
		case "sanitizeUrl":
			results[c.id] = sanitizeUrl(c.input);
			break;
		case "sanitizeButtonUrl":
			results[c.id] = sanitizeButtonUrl(c.input);
			break;
		case "sanitizeMdLinks":
			results[c.id] = sanitizeMarkdownLinks(c.input);
			break;
		case "stripMdLinks":
			results[c.id] = stripMarkdownLinkUrls(c.input);
			break;
		case "isShellCmd":
			results[c.id] = isStandaloneShellCommand(c.input);
			break;
		case "stripShell":
			results[c.id] = stripShellPrompts(c.input);
			break;
		case "detectCode":
			results[c.id] = detectCodeLanguageAndLabel(c.input, typeof c.extra === "string" ? c.extra : "", c.isFa ?? false);
			break;
		case "extractCodeCopy":
			results[c.id] = extractCodeAndCommandCopyItems(c.input, c.isFa ?? false);
			break;
		case "statusCard":
			results[c.id] = renderModernStatusCard(c.input, c.isFa ?? false);
			break;
		case "compactKv":
			results[c.id] = renderCompactKeyValue(c.input);
			break;
		case "resolvePhase":
			results[c.id] = resolvePhaseSpec(c.input, c.isFa ?? false);
			break;
		case "groupedStatus":
			results[c.id] = renderGroupedToolStatusMarkdown(c.input, c.isFa ?? false);
			break;
		case "splitLen": {
			const chunks = splitMessage(c.input);
			const brokenSurrogate = chunks.some((chunk) => {
				if (chunk.length === 0) return false;
				const first = chunk.charCodeAt(0);
				const last = chunk.charCodeAt(chunk.length - 1);
				return (last >= 0xd800 && last <= 0xdbff) || (first >= 0xdc00 && first <= 0xdfff);
			});
			results[c.id] = {
				count: chunks.length,
				maxLen: chunks.reduce((m, s) => Math.max(m, s.length), 0),
				brokenSurrogate,
				rejoined: chunks.join("").length,
			};
			break;
		}
		case "splitHtml":
			results[c.id] = splitTelegramHtmlNative(c.input, typeof c.extra === "number" ? c.extra : 120);
			break;
		case "extractQuote":
			results[c.id] = extractQuoteFromMessageNative(c.input);
			break;
	}
}
console.log(JSON.stringify({ nativeAvailable: isNativeFfiAvailable(), results }));
`;

function runBatch(cases: ParityCase[], botCoreLib?: string): RunnerResponse {
	const env: Record<string, string | undefined> = { ...process.env };
	if (botCoreLib === undefined) {
		delete env.BOT_CORE_LIB;
	} else {
		env.BOT_CORE_LIB = botCoreLib;
	}
	const proc = Bun.spawnSync(["bun", "-e", RUNNER_SCRIPT], {
		cwd: CWD,
		env,
		stdin: new TextEncoder().encode(JSON.stringify(cases)),
		stdout: "pipe",
		stderr: "pipe",
	});
	if (proc.exitCode !== 0) {
		throw new Error(
			`Runner failed (exit ${proc.exitCode}, BOT_CORE_LIB=${botCoreLib ?? "<default>"}): ${new TextDecoder().decode(proc.stderr)}`,
		);
	}
	return JSON.parse(new TextDecoder().decode(proc.stdout)) as RunnerResponse;
}

function normalizeQuoteFields(q: Record<string, unknown> | null): Record<string, unknown> | null {
	if (!q) return null;
	return {
		text: q.text ?? null,
		formatted_text: q.formatted_text ?? q.formattedText ?? null,
		is_manual: q.is_manual ?? q.isManual ?? null,
		position: q.position ?? null,
		is_rich_message: q.is_rich_message ?? q.isRichMessage ?? null,
		is_external: q.is_external ?? q.isExternal ?? null,
		external_origin: q.external_origin ?? q.externalOrigin ?? null,
		external_message_id: q.external_message_id ?? q.externalMessageId ?? null,
	};
}

const FOOTER_INPUT =
	"<footer>**bold** *italic* `code` `==raw==` <u>under</u> ~~strike~~ [docs](https://example.com/a_b) ==highlight== snake_case_var &lt;tag&gt; &amp; ok</footer>";

const ASIDE_INPUT =
	"<aside>Check ==highlight== and ==EXIT=0== and **bold** and *italic* and `code` and [docs](https://example.com/path)<cite>By **Editor** ==Live==</cite></aside>";

const BACKTICK_ASIDE_HEADING_INPUT = [
	"## Using `<aside>` safely",
	"",
	"Important middle prose MUST remain visible.",
	"",
	"| Tag | Close |",
	"| --- | --- |",
	"| example | </aside> |",
].join("\n");

const UNPAIRED_CODE_INPUT = [
	"Unpaired </code> stays calm.",
	"",
	"Multi-backtick: `` `<code>` `` stays intact.",
	"",
	"HTML code with tick: <code>x ` y</code> keeps both.",
].join("\n");

const INLINE_TG_BUTTON_ONLY =
	'Use `<tg-button type="copy_text" text="x">Copy</tg-button>` to render a copy button.';

const FENCED_TG_BUTTON_ONLY = [
	"Example:",
	"",
	"~~~xml",
	'<tg-button-row><tg-button type="copy_text" text="secret">Copy</tg-button></tg-button-row>',
	"~~~",
].join("\n");

const MIXED_TG_BUTTONS = [
	'Docs: `<tg-button type="copy_text" text="doc_only">Doc</tg-button>`',
	"",
	'<tg-button-row><tg-button type="copy_text" text="real_copy" style="primary">Copy</tg-button><tg-button type="copy_text" text="real_copy">Dup</tg-button></tg-button-row>',
].join("\n");

const RICH_TEXT_BUTTONS_10_5 = [
	"<p>Actions: " +
		'<tg-button type="callback_data" data="ok" style="primary">OK</tg-button> ' +
		'<tg-button type="callback_data" data="lnk" style="link">Link</tg-button> ' +
		'<tg-button type="url" url="https://example.com/a?disabled=1" style="link">Docs</tg-button> ' +
		'<tg-button type="callback_data" data="d" disabled="false">Active</tg-button> ' +
		'<tg-button type="disabled">Locked</tg-button>' +
		"</p>",
].join("\n");

const EMOJI_256 = "😀".repeat(256);
const EMOJI_257 = "😀".repeat(257);
const PERSIAN_CB_OK = "سلام".repeat(8); // 64 UTF-8 bytes
const PERSIAN_CB_TOO_LONG = `${"سلام".repeat(8)}!`; // 65 UTF-8 bytes

const COPY_TEXT_LIMITS_INPUT = [
	"<tg-button-row>",
	`<tg-button type="copy_text" text="${EMOJI_256}">E256</tg-button>`,
	`<tg-button type="copy_text" text="${EMOJI_257}">E257</tg-button>`,
	'<tg-button type="copy_text" copy_text="line1&#10;&quot;quoted&quot;&apos;x&apos;">Multi</tg-button>',
	`<tg-button type="callback_data" data="${PERSIAN_CB_OK}">CB64</tg-button>`,
	`<tg-button type="callback_data" data="${PERSIAN_CB_TOO_LONG}">CB65</tg-button>`,
	"</tg-button-row>",
].join("");

const TEN_BUTTONS_ROW = `<tg-button-row>${Array.from({ length: 10 }, (_, i) => `<tg-button type="callback_data" data="b${i}">B${i}</tg-button>`).join("")}</tg-button-row>`;

const DETAILS_WITH_CODE_INPUT = [
	"<details><summary>Diagnostics</summary>",
	"",
	"Inline `foo_bar ==raw==` and `<aside>` stay untouched.",
	"",
	"```ts",
	"const x = '<aside>inside</aside>';",
	"```",
	"",
	"~~~bash",
	'echo "hello_world"',
	"~~~",
	"",
	"</details>",
].join("\n");

const TABLE_AND_TASKS_INPUT = [
	"## Status",
	"",
	'<table bordered striped compact><tr><th>Item</th><th>State</th></tr><tr><td>API</td><td>OK</td></tr></table>',
	"",
	"| Name | Score |",
	"| --- | --- |",
	"| Alpha | 10 |",
	"| Beta | 20 |",
	"",
	"☑ Done via checkbox",
	"☐ Pending via checkbox",
	"- [x] Done markdown",
	"- [ ] Todo markdown",
	"",
	"<tg-time unix=\"1700000000\" format=\"d\">date</tg-time> <tg-math>x^2</tg-math> Price: $100",
].join("\n");

const HTML_REPAIR_INPUT =
	"<div><b>Unclosed <i>nested</b><table><tr><th>A</th><th>B</th></tr><tr><td>1</td><td>2</td></tr></table>" +
	'<tg-checklist><li checkbox="checked">Done</li><li checkbox="unchecked">Todo</li></tg-checklist><script>alert(1)</script>';

const TILDE_PERSIAN_MATH_INPUT = [
	"## گزارش تحلیل",
	"",
	"این یک متن فارسی با نیم‌فاصله\u200cدار و فرمول $E = mc^2$ است.",
	"",
	"$$\\sum_{i=1}^{n} i = \\frac{n(n+1)}{2}$$",
	"",
	"~~~python",
	"def compute_total(a_b, c_d):",
	"    return a_b + c_d  # `not inline` **not bold**",
	"~~~",
].join("\n");

const SCRUB_WITH_URL_INPUT =
	"[Assistant]: Check https://example.com/a_b?x=1&y=2 and keep this link intact.";

const CLEAN_XML_INPUT =
	"Keep `</source>` and `<note>literal</note>` inside code.\n\n<note>Real alert body</note>\n\n<source url=\"https://example.com\">Docs</source>";

const REASONING_XML_INPUT =
	"<thinking>secret <thought>nested</thought></thinking><reasoning/>Visible answer.";

const SURROGATE_LONG_INPUT = `${"😀".repeat(2000)} ${"سلام دنیا ".repeat(200)}`;

const HTML_SPLIT_INPUT =
	`<pre><code class="language-ts">  const a = 1;\n  const b = 2;\n  const c = 3;\n</code></pre><p>${"سلام &amp; دنیا ".repeat(20)}</p>`;

const SAMPLE_PIPELINE_ITEMS = [
	{ name: "read_file", status: "done", durationMs: 1200, detail: "src/app.ts" },
	{ name: "load_tools", status: "running", detail: "search" },
	{ name: "use_tool", status: "pending", detail: "run_tests" },
	{ name: "system_blackbox_audit", status: "error", durationMs: 450, detail: "denied" },
];

const SAMPLE_QUOTE_MSG = {
	quote: {
		text: "Quoted hello",
		entities: [{ type: "bold", offset: 0, length: 6 }],
		is_manual: true,
		position: 3,
	},
	external_reply: {
		origin: { type: "channel", chat: { title: "News" } },
		message_id: 99,
	},
};

const PARITY_CASES: ParityCase[] = [
	{ id: "footer_rich", fn: "rich", input: FOOTER_INPUT },
	{ id: "footer_html", fn: "html", input: FOOTER_INPUT },
	{ id: "aside_rich", fn: "rich", input: ASIDE_INPUT },
	{ id: "aside_html", fn: "html", input: ASIDE_INPUT },
	{ id: "backtick_aside_rich", fn: "rich", input: BACKTICK_ASIDE_HEADING_INPUT },
	{ id: "backtick_aside_html", fn: "html", input: BACKTICK_ASIDE_HEADING_INPUT },
	{ id: "unpaired_code_rich", fn: "rich", input: UNPAIRED_CODE_INPUT },
	{ id: "unpaired_code_html", fn: "html", input: UNPAIRED_CODE_INPUT },
	{ id: "unpaired_code_message", fn: "message", input: UNPAIRED_CODE_INPUT },
	{ id: "inline_btn_extract", fn: "extractButtons", input: INLINE_TG_BUTTON_ONLY },
	{ id: "inline_btn_has", fn: "hasButtons", input: INLINE_TG_BUTTON_ONLY },
	{ id: "inline_btn_strip", fn: "stripButtons", input: INLINE_TG_BUTTON_ONLY },
	{ id: "fenced_btn_extract", fn: "extractButtons", input: FENCED_TG_BUTTON_ONLY },
	{ id: "fenced_btn_has", fn: "hasButtons", input: FENCED_TG_BUTTON_ONLY },
	{ id: "fenced_btn_strip", fn: "stripButtons", input: FENCED_TG_BUTTON_ONLY },
	{ id: "mixed_btn_extract", fn: "extractButtons", input: MIXED_TG_BUTTONS },
	{ id: "mixed_btn_strip", fn: "stripButtons", input: MIXED_TG_BUTTONS },
	{ id: "rtb_10_5_extract", fn: "extractButtons", input: RICH_TEXT_BUTTONS_10_5 },
	{ id: "rtb_10_5_rich", fn: "rich", input: RICH_TEXT_BUTTONS_10_5 },
	{ id: "rtb_10_5_html", fn: "html", input: RICH_TEXT_BUTTONS_10_5 },
	{ id: "copy_limits_sanitize", fn: "sanitizeNativeCopyButtons", input: COPY_TEXT_LIMITS_INPUT },
	{ id: "copy_limits_extract", fn: "extractButtons", input: COPY_TEXT_LIMITS_INPUT },
	{ id: "copy_limits_rich", fn: "rich", input: COPY_TEXT_LIMITS_INPUT },
	{ id: "ten_btns_enforce", fn: "enforceMaxButtons", input: TEN_BUTTONS_ROW },
	{ id: "details_code_rich", fn: "rich", input: DETAILS_WITH_CODE_INPUT },
	{ id: "details_code_html", fn: "html", input: DETAILS_WITH_CODE_INPUT },
	{ id: "table_tasks_rich", fn: "rich", input: TABLE_AND_TASKS_INPUT },
	{ id: "table_tasks_html", fn: "html", input: TABLE_AND_TASKS_INPUT },
	{ id: "tilde_fa_math_rich", fn: "rich", input: TILDE_PERSIAN_MATH_INPUT, isFa: true },
	{ id: "tilde_fa_math_html", fn: "html", input: TILDE_PERSIAN_MATH_INPUT, isFa: true },
	{ id: "tilde_fa_math_message", fn: "message", input: TILDE_PERSIAN_MATH_INPUT, isFa: true },
	{ id: "rtl_persian", fn: "rtl", input: "سلام دنیا\n\n```\ncode_line\n```\n\nنتیجه نهایی", isFa: true },
	{ id: "scrub_url", fn: "scrub", input: SCRUB_WITH_URL_INPUT },
	{ id: "strip_speaker", fn: "stripSpeaker", input: SCRUB_WITH_URL_INPUT },
	{ id: "clean_xml", fn: "cleanXml", input: CLEAN_XML_INPUT },
	{ id: "fast_clean_reasoning", fn: "fastCleanXml", input: REASONING_XML_INPUT },
	{ id: "repair_md_fence", fn: "repairMarkdown", input: "~~~py\nprint('hi')\ninline `oops" },
	{ id: "repair_html_tbl_chk", fn: "repairHtml", input: HTML_REPAIR_INPUT },
	{ id: "count_tokens_fa", fn: "countTokens", input: "سلام دنیا! Hello world 🚀", extra: "gpt-4o" },
	{ id: "host_public", fn: "isValidHost", input: "example.com" },
	{ id: "host_local", fn: "isValidHost", input: "svc.internal" },
	{ id: "host_octal_ip", fn: "isValidHost", input: "0177.0.0.1" },
	{ id: "host_ipv6", fn: "isValidHost", input: "::1" },
	{ id: "img_proto_rel", fn: "isLikelyImage", input: "//cdn.example.com/a.png" },
	{ id: "img_local", fn: "isLikelyImage", input: "/tmp/chart.png" },
	{ id: "img_html", fn: "isLikelyImage", input: "https://example.com/page.html" },
	{ id: "url_zwnj", fn: "sanitizeUrl", input: "https://example.com/a\u200cb?x=1" },
	{ id: "url_ton_block", fn: "sanitizeUrl", input: "ton://transfer/abc" },
	{ id: "url_userinfo_block", fn: "sanitizeButtonUrl", input: "https://user:pass@example.com/" },
	{ id: "url_tg_ok", fn: "sanitizeButtonUrl", input: "tg://user?id=777000" },
	{ id: "url_entity_decode", fn: "sanitizeUrl", input: "https://example.com/?a=1&amp;b=2" },
	{ id: "md_links_sanitize", fn: "sanitizeMdLinks", input: '[ok](https://example.com/a(b) "t") [bad](javascript:x)' },
	{ id: "md_links_strip", fn: "stripMdLinks", input: "[docs](https://example.com/guide)" },
	{ id: "shell_cmd_true", fn: "isShellCmd", input: "git status --short" },
	{ id: "shell_cmd_false", fn: "isShellCmd", input: "This is a normal English sentence." },
	{ id: "strip_shell", fn: "stripShell", input: "$ echo hi\n> ls -la" },
	{ id: "detect_code_ts", fn: "detectCode", input: "const x: number = 1;\nexport { x };", extra: "ts" },
	{ id: "extract_code_copy", fn: "extractCodeCopy", input: "```bash\nnpm test\n```\n\n```ts\nconst a = 1;\n```" },
	{ id: "status_card_en", fn: "statusCard", input: SAMPLE_PIPELINE_ITEMS, isFa: false },
	{ id: "status_card_fa", fn: "statusCard", input: SAMPLE_PIPELINE_ITEMS, isFa: true },
	{ id: "compact_kv", fn: "compactKv", input: [{ key: "Model", value: "gpt-4o" }, { key: "Tokens", value: "1.2k" }] },
	{ id: "resolve_phase_load", fn: "resolvePhase", input: SAMPLE_PIPELINE_ITEMS[1], isFa: false },
	{ id: "resolve_phase_audit", fn: "resolvePhase", input: SAMPLE_PIPELINE_ITEMS[3], isFa: true },
	{ id: "grouped_status_en", fn: "groupedStatus", input: SAMPLE_PIPELINE_ITEMS, isFa: false },
	{ id: "split_surrogate", fn: "splitLen", input: SURROGATE_LONG_INPUT },
	{ id: "split_html_pre", fn: "splitHtml", input: HTML_SPLIT_INPUT, extra: 120 },
	{ id: "extract_quote", fn: "extractQuote", input: SAMPLE_QUOTE_MSG },
];

describe("TS fallback vs Rust libbot_core.so formatter parity", () => {
	let rustResp: RunnerResponse;
	let tsResp: RunnerResponse;

	beforeAll(() => {
		rustResp = runBatch(PARITY_CASES, RUST_LIB);
		tsResp = runBatch(PARITY_CASES, "/nonexistent");
	});

	test("native mode loads libbot_core.so and fallback mode disables it", () => {
		expect(rustResp.nativeAvailable).toBe(true);
		expect(tsResp.nativeAvailable).toBe(false);
	});

	test("1. <footer> normalizes to plain text + <mark>highlight</mark> only and matches Rust", () => {
		const tsRich = String(tsResp.results.footer_rich);
		const rustRich = String(rustResp.results.footer_rich);
		expect(tsRich).toBe(rustRich);
		expect(tsRich).toBe(
			"<footer>bold italic code ==raw== under strike docs <mark>highlight</mark> snake_case_var &lt;tag&gt; &amp; ok</footer>",
		);
		expect(tsResp.results.footer_html).toBe(rustResp.results.footer_html);
	});

	test("2. <aside> and <cite> format highlight, bold, italic, code, and links identically", () => {
		const tsRich = String(tsResp.results.aside_rich);
		const rustRich = String(rustResp.results.aside_rich);
		expect(tsRich).toBe(rustRich);
		expect(tsRich).toContain("<mark>highlight</mark>");
		expect(tsRich).toContain("<mark>EXIT=0</mark>");
		expect(tsRich).toContain("<b>bold</b>");
		expect(tsRich).toContain("<i>italic</i>");
		expect(tsRich).toContain("<code>code</code>");
		expect(tsRich).toContain('<a href="https://example.com/path">docs</a>');
		expect(tsRich).toContain("<cite>By <b>Editor</b> <mark>Live</mark></cite>");
		expect(tsResp.results.aside_html).toBe(rustResp.results.aside_html);
	});

	test("3. backticked `<aside>` in heading with `</aside>` in table does not swallow prose", () => {
		const tsRich = String(tsResp.results.backtick_aside_rich);
		expect(tsRich).toBe(String(rustResp.results.backtick_aside_rich));
		expect(tsRich).toContain("Important middle prose MUST remain visible.");
		expect(tsResp.results.backtick_aside_html).toBe(rustResp.results.backtick_aside_html);
	});

	test("4. unpaired </code> and multi-backtick spans never desync or append trailing backtick", () => {
		expect(tsResp.results.unpaired_code_rich).toBe(rustResp.results.unpaired_code_rich);
		expect(tsResp.results.unpaired_code_html).toBe(rustResp.results.unpaired_code_html);
		expect(tsResp.results.unpaired_code_message).toBe(rustResp.results.unpaired_code_message);
		expect(String(tsResp.results.unpaired_code_rich).trimEnd().endsWith("`")).toBe(false);
	});

	test("5. inline/fenced <tg-button> tags ignored; mixed real + doc buttons match Rust", () => {
		expect(tsResp.results.inline_btn_extract).toEqual([]);
		expect(rustResp.results.inline_btn_extract).toEqual([]);
		expect(tsResp.results.inline_btn_has).toBe(false);
		expect(tsResp.results.inline_btn_strip).toBe(INLINE_TG_BUTTON_ONLY);
		expect(rustResp.results.inline_btn_strip).toBe(INLINE_TG_BUTTON_ONLY);
		expect(tsResp.results.fenced_btn_extract).toEqual([]);
		expect(rustResp.results.fenced_btn_extract).toEqual([]);
		expect(tsResp.results.fenced_btn_has).toBe(false);
		expect(tsResp.results.fenced_btn_strip).toBe(FENCED_TG_BUTTON_ONLY);
		expect(rustResp.results.fenced_btn_strip).toBe(FENCED_TG_BUTTON_ONLY);
		expect(tsResp.results.mixed_btn_extract).toEqual(rustResp.results.mixed_btn_extract);
		expect(tsResp.results.mixed_btn_strip).toBe(rustResp.results.mixed_btn_strip);
	});

	test("6. Bot API 10.5 RichTextButton, copy_text 1-256/escaping, callback_data 64B, disabled & style=link match Rust", () => {
		// Note: official Bot API allows style="link" only for callback buttons;
		// both Rust url.rs (current source) and TS fallback are intentionally pinned 1:1.
		expect(tsResp.results.rtb_10_5_extract).toEqual(rustResp.results.rtb_10_5_extract);
		expect(tsResp.results.rtb_10_5_rich).toBe(rustResp.results.rtb_10_5_rich);
		expect(tsResp.results.rtb_10_5_html).toBe(rustResp.results.rtb_10_5_html);
		expect(tsResp.results.copy_limits_sanitize).toBe(rustResp.results.copy_limits_sanitize);
		expect(tsResp.results.copy_limits_extract).toEqual(rustResp.results.copy_limits_extract);
		expect(tsResp.results.copy_limits_rich).toBe(rustResp.results.copy_limits_rich);
		expect(tsResp.results.ten_btns_enforce).toBe(rustResp.results.ten_btns_enforce);
	});

	test("7. <details>, tables, task lists, <tg-time>, <tg-math>, and $100 currency match Rust", () => {
		expect(tsResp.results.details_code_rich).toBe(rustResp.results.details_code_rich);
		expect(tsResp.results.details_code_html).toBe(rustResp.results.details_code_html);
		expect(tsResp.results.table_tasks_rich).toBe(rustResp.results.table_tasks_rich);
		expect(tsResp.results.table_tasks_html).toBe(rustResp.results.table_tasks_html);
	});

	test("8. ~~~ tilde fences, Persian/RTL, ZWNJ, LaTeX math, and token counter match Rust", () => {
		expect(tsResp.results.tilde_fa_math_rich).toBe(rustResp.results.tilde_fa_math_rich);
		expect(tsResp.results.tilde_fa_math_html).toBe(rustResp.results.tilde_fa_math_html);
		expect(tsResp.results.tilde_fa_math_message).toBe(rustResp.results.tilde_fa_math_message);
		expect(tsResp.results.rtl_persian).toBe(rustResp.results.rtl_persian);
		expect(tsResp.results.count_tokens_fa).toBe(rustResp.results.count_tokens_fa);
	});

	test("9. sanitizer, reasoning XML strip, markdown/HTML repair match Rust", () => {
		expect(tsResp.results.scrub_url).toBe(rustResp.results.scrub_url);
		expect(tsResp.results.strip_speaker).toBe(rustResp.results.strip_speaker);
		expect(tsResp.results.clean_xml).toBe(rustResp.results.clean_xml);
		expect(tsResp.results.fast_clean_reasoning).toBe(rustResp.results.fast_clean_reasoning);
		expect(tsResp.results.repair_md_fence).toBe(rustResp.results.repair_md_fence);
		expect(tsResp.results.repair_html_tbl_chk).toBe(rustResp.results.repair_html_tbl_chk);
	});

	test("10. URL validators, sanitizers, and markdown link helpers match Rust", () => {
		expect(tsResp.results.host_public).toBe(rustResp.results.host_public);
		expect(tsResp.results.host_local).toBe(rustResp.results.host_local);
		expect(tsResp.results.host_octal_ip).toBe(rustResp.results.host_octal_ip);
		expect(tsResp.results.host_ipv6).toBe(rustResp.results.host_ipv6);
		expect(tsResp.results.img_proto_rel).toBe(rustResp.results.img_proto_rel);
		expect(tsResp.results.img_local).toBe(rustResp.results.img_local);
		expect(tsResp.results.img_html).toBe(rustResp.results.img_html);
		expect(tsResp.results.url_zwnj).toBe(rustResp.results.url_zwnj);
		expect(tsResp.results.url_ton_block).toBe(rustResp.results.url_ton_block);
		expect(tsResp.results.url_userinfo_block).toBe(rustResp.results.url_userinfo_block);
		expect(tsResp.results.url_tg_ok).toBe(rustResp.results.url_tg_ok);
		expect(tsResp.results.url_entity_decode).toBe(rustResp.results.url_entity_decode);
		expect(tsResp.results.md_links_sanitize).toBe(rustResp.results.md_links_sanitize);
		expect(tsResp.results.md_links_strip).toBe(rustResp.results.md_links_strip);
	});

	test("11. code-parser helpers and card renderers match Rust", () => {
		expect(tsResp.results.shell_cmd_true).toBe(rustResp.results.shell_cmd_true);
		expect(tsResp.results.shell_cmd_false).toBe(rustResp.results.shell_cmd_false);
		expect(tsResp.results.strip_shell).toBe(rustResp.results.strip_shell);
		expect(tsResp.results.detect_code_ts).toEqual(rustResp.results.detect_code_ts);
		expect(tsResp.results.extract_code_copy).toEqual(rustResp.results.extract_code_copy);
		expect(tsResp.results.status_card_en).toBe(rustResp.results.status_card_en);
		expect(tsResp.results.status_card_fa).toBe(rustResp.results.status_card_fa);
		expect(tsResp.results.compact_kv).toBe(rustResp.results.compact_kv);
		expect(tsResp.results.resolve_phase_load).toEqual(rustResp.results.resolve_phase_load);
		expect(tsResp.results.resolve_phase_audit).toEqual(rustResp.results.resolve_phase_audit);
		expect(tsResp.results.grouped_status_en).toBe(rustResp.results.grouped_status_en);
	});

	test("12. surrogate-safe splitter, HTML splitter, and quote parser match Rust", () => {
		const tsSplit = tsResp.results.split_surrogate as {
			count: number;
			maxLen: number;
			brokenSurrogate: boolean;
			rejoined: number;
		};
		expect(tsSplit).toEqual(rustResp.results.split_surrogate as typeof tsSplit);
		expect(tsSplit.count).toBeGreaterThan(1);
		expect(tsSplit.maxLen).toBeLessThanOrEqual(4000);
		expect(tsSplit.brokenSurrogate).toBe(false);
		expect(tsResp.results.split_html_pre).toEqual(rustResp.results.split_html_pre);
		expect(normalizeQuoteFields(tsResp.results.extract_quote as Record<string, unknown> | null)).toEqual(
			normalizeQuoteFields(rustResp.results.extract_quote as Record<string, unknown> | null),
		);
	});
});
