import { beforeAll, describe, expect, test } from "bun:test";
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
		| "rtl"
		| "scrub"
		| "stripSpeaker"
		| "cleanXml"
		| "splitLen";
	input: string;
	isFa?: boolean;
	noCollapse?: boolean;
}

interface RunnerResponse {
	nativeAvailable: boolean;
	results: Record<string, unknown>;
}

const CWD = resolve(import.meta.dir, "..");

const RUNNER_SCRIPT = `
import { isNativeFfiAvailable } from "./src/utils/native-core";
import {
	extractRichAndCopyButtonsAsInlineKeyboard,
	hasRichButtonsOutsideCode,
} from "./src/telegram/utils/formatter/code-parser";
import { enforceRtlPersianLines } from "./src/telegram/utils/formatter/persian";
import {
	formatSmartTelegramMessage,
	formatSmartTelegramRichMarkdown,
	mdToTelegramHtml,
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

const FOOTER_INPUT =
	"<footer>**bold** *italic* `code` `==raw==` <u>under</u> ~~strike~~ [docs](https://example.com/a_b) ==highlight== snake_case_var &lt;tag&gt; &amp; ok</footer>";

const ASIDE_INPUT =
	"<aside>Check ==highlight== and **bold** and *italic* and `code` and [docs](https://example.com/path)<cite>By **Editor** ==Live==</cite></aside>";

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
	"echo \"hello_world\"",
	"~~~",
	"",
	"</details>",
].join("\n");

const TILDE_PERSIAN_MATH_INPUT = [
	"## گزارش تحلیل",
	"",
	"این یک متن فارسی با فرمول $E = mc^2$ است.",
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
	"Keep `</source>` and `<note>literal</note>` inside code.\n\n<note>Real alert body</note>";

const SURROGATE_LONG_INPUT = `${"😀".repeat(2000)} ${"سلام دنیا ".repeat(200)}`;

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
	{ id: "details_code_rich", fn: "rich", input: DETAILS_WITH_CODE_INPUT },
	{ id: "details_code_html", fn: "html", input: DETAILS_WITH_CODE_INPUT },
	{ id: "tilde_fa_math_rich", fn: "rich", input: TILDE_PERSIAN_MATH_INPUT, isFa: true },
	{ id: "tilde_fa_math_html", fn: "html", input: TILDE_PERSIAN_MATH_INPUT, isFa: true },
	{ id: "tilde_fa_math_message", fn: "message", input: TILDE_PERSIAN_MATH_INPUT, isFa: true },
	{ id: "rtl_persian", fn: "rtl", input: "سلام دنیا\n\n```\ncode_line\n```\n\nنتیجه نهایی", isFa: true },
	{ id: "scrub_url", fn: "scrub", input: SCRUB_WITH_URL_INPUT },
	{ id: "strip_speaker", fn: "stripSpeaker", input: SCRUB_WITH_URL_INPUT },
	{ id: "clean_xml", fn: "cleanXml", input: CLEAN_XML_INPUT },
	{ id: "split_surrogate", fn: "splitLen", input: SURROGATE_LONG_INPUT },
];

describe("TS fallback vs Rust libbot_core.so formatter parity", () => {
	let rustResp: RunnerResponse;
	let tsResp: RunnerResponse;

	beforeAll(() => {
		rustResp = runBatch(PARITY_CASES);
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
		expect(tsRich).not.toContain("<b>");
		expect(tsRich).not.toContain("<i>");
		expect(tsRich).not.toContain("<u>");
		expect(tsRich).not.toContain("<s>");
		expect(tsRich).not.toContain("<code>");
		expect(tsRich).not.toContain("<a ");
		expect(tsResp.results.footer_html).toBe(rustResp.results.footer_html);
	});

	test("2. <aside> and <cite> format highlight, bold, italic, code, and links identically", () => {
		const tsRich = String(tsResp.results.aside_rich);
		const rustRich = String(rustResp.results.aside_rich);
		expect(tsRich).toBe(rustRich);
		expect(tsRich).toContain("<mark>highlight</mark>");
		expect(tsRich).toContain("<b>bold</b>");
		expect(tsRich).toContain("<i>italic</i>");
		expect(tsRich).toContain("<code>code</code>");
		expect(tsRich).toContain('<a href="https://example.com/path">docs</a>');
		expect(tsRich).toContain("<cite>By <b>Editor</b> <mark>Live</mark></cite>");
		expect(tsResp.results.aside_html).toBe(rustResp.results.aside_html);
	});

	test("3. backticked `<aside>` in heading with `</aside>` in table does not swallow prose", () => {
		const tsRich = String(tsResp.results.backtick_aside_rich);
		const rustRich = String(rustResp.results.backtick_aside_rich);
		expect(tsRich).toBe(rustRich);
		expect(tsRich).toContain("Important middle prose MUST remain visible.");
		expect(tsRich).toContain("`<aside>`");
		expect(tsRich).toContain("</aside>");
		expect(tsResp.results.backtick_aside_html).toBe(rustResp.results.backtick_aside_html);
		expect(String(tsResp.results.backtick_aside_html)).toContain(
			"Important middle prose MUST remain visible.",
		);
	});

	test("4. unpaired </code> and multi-backtick spans never desync or append trailing backtick", () => {
		expect(tsResp.results.unpaired_code_rich).toBe(rustResp.results.unpaired_code_rich);
		expect(tsResp.results.unpaired_code_html).toBe(rustResp.results.unpaired_code_html);
		expect(tsResp.results.unpaired_code_message).toBe(rustResp.results.unpaired_code_message);
		const rich = String(tsResp.results.unpaired_code_rich);
		expect(rich).toContain("`` `<code>` ``");
		expect(rich).toContain("<code>x ` y</code>");
		expect(rich.trimEnd().endsWith("`")).toBe(false);
	});

	test("5. inline and fenced <tg-button> tags are never extracted or stripped", () => {
		expect(tsResp.results.inline_btn_extract).toEqual([]);
		expect(rustResp.results.inline_btn_extract).toEqual([]);
		expect(tsResp.results.inline_btn_has).toBe(false);
		expect(rustResp.results.inline_btn_has).toBe(false);
		expect(tsResp.results.inline_btn_strip).toBe(INLINE_TG_BUTTON_ONLY);
		expect(rustResp.results.inline_btn_strip).toBe(INLINE_TG_BUTTON_ONLY);

		expect(tsResp.results.fenced_btn_extract).toEqual([]);
		expect(rustResp.results.fenced_btn_extract).toEqual([]);
		expect(tsResp.results.fenced_btn_has).toBe(false);
		expect(rustResp.results.fenced_btn_has).toBe(false);
		expect(tsResp.results.fenced_btn_strip).toBe(FENCED_TG_BUTTON_ONLY);
		expect(rustResp.results.fenced_btn_strip).toBe(FENCED_TG_BUTTON_ONLY);

		expect(tsResp.results.mixed_btn_extract).toEqual(rustResp.results.mixed_btn_extract);
		expect(tsResp.results.mixed_btn_strip).toBe(rustResp.results.mixed_btn_strip);
		expect(String(tsResp.results.mixed_btn_strip)).toContain(
			'`<tg-button type="copy_text" text="doc_only">Doc</tg-button>`',
		);
		expect(String(tsResp.results.mixed_btn_strip)).not.toContain("real_copy");
	});

	test("6. <details> containing fenced and inline code blocks is preserved cleanly", () => {
		expect(tsResp.results.details_code_rich).toBe(rustResp.results.details_code_rich);
		expect(tsResp.results.details_code_html).toBe(rustResp.results.details_code_html);
		const rich = String(tsResp.results.details_code_rich);
		expect(rich).toContain("<details>");
		expect(rich).toContain("</details>");
		expect(rich).toContain("`foo_bar ==raw==`");
		expect(rich).toContain("const x = '<aside>inside</aside>';");
		expect(rich).toContain('echo "hello_world"');
	});

	test("7. ~~~ tilde fences, Persian/RTL prose, and LaTeX math match Rust", () => {
		expect(tsResp.results.tilde_fa_math_rich).toBe(rustResp.results.tilde_fa_math_rich);
		expect(tsResp.results.tilde_fa_math_html).toBe(rustResp.results.tilde_fa_math_html);
		expect(tsResp.results.tilde_fa_math_message).toBe(rustResp.results.tilde_fa_math_message);
		const rich = String(tsResp.results.tilde_fa_math_rich);
		expect(rich).toContain("~~~python");
		expect(rich).toContain("return a_b + c_d  # `not inline` **not bold**");
		expect(rich).toContain("متن فارسی");
		expect(tsResp.results.rtl_persian).toBe(rustResp.results.rtl_persian);
	});

	test("8. sanitizer URL preservation, XML cleaning, and surrogate-safe split match Rust", () => {
		expect(tsResp.results.scrub_url).toBe(rustResp.results.scrub_url);
		expect(String(tsResp.results.scrub_url)).toContain("https://example.com/a_b?x=1&y=2");
		expect(tsResp.results.strip_speaker).toBe(rustResp.results.strip_speaker);
		expect(tsResp.results.clean_xml).toBe(rustResp.results.clean_xml);
		expect(String(tsResp.results.clean_xml)).toContain("`</source>`");
		expect(String(tsResp.results.clean_xml)).toContain("`<note>literal</note>`");

		const tsSplit = tsResp.results.split_surrogate as {
			count: number;
			maxLen: number;
			brokenSurrogate: boolean;
			rejoined: number;
		};
		expect(tsSplit).toEqual(
			rustResp.results.split_surrogate as {
				count: number;
				maxLen: number;
				brokenSurrogate: boolean;
				rejoined: number;
			},
		);
		expect(tsSplit.count).toBeGreaterThan(1);
		expect(tsSplit.maxLen).toBeLessThanOrEqual(4000);
		expect(tsSplit.brokenSurrogate).toBe(false);
	});
});
