import { afterEach, describe, expect, test } from "bun:test";
import type { Context } from "grammy";
import {
	type AgyAuthAccountSummary,
	type AgyAuthAccountUsage,
	type AgyAuthListResult,
	type AgyAuthPathResult,
	type AgyAuthStatusResult,
	agyAuthList,
	agyAuthPath,
	agyAuthStatus,
	agyAuthVersion,
	extractOAuthUrlFromOutput,
	normalizeOAuthCodeInput,
	parseAgyAuthJsonEnvelope,
	resolveAgyAuthBin,
} from "../src/acp/agy-auth";
import {
	buildAccountDashboardView,
	buildAccountDetailView,
	buildAccountHelpView,
	buildAccountLoginView,
	buildAccountManageView,
	buildAccountMissingView,
	buildAccountStatusView,
	buildAccountToolsView,
	buildAccountUsageView,
	cancelAllAccountInputs,
	handleAccountCallback,
	parseAccountSubcommand,
	tryCaptureAccountInput,
} from "../src/handlers/commands/account-views";
import { clipCopyText, renderButtonRows } from "../src/handlers/commands/shared";
import type { BotDeps } from "../src/handlers/turn";
import { prepareRichMessageDispatchPayload } from "../src/telegram/utils/rich-media";

afterEach(() => {
	cancelAllAccountInputs();
});

function makeMockDeps(overrides?: Partial<{ pid: number | null; agyAuthBin: string }>): BotDeps {
	return {
		config: {
			agyAuthBin: overrides?.agyAuthBin ?? "/nonexistent/agy-auth-test-bin",
			proxyUrl: undefined,
		},
		acp: {
			pid: overrides?.pid ?? 4242,
			hasInFlightRequests: () => false,
			restart: async () => ({}),
		},
	} as unknown as BotDeps;
}

function makeMockCallbackCtx(params: {
	chatId: number;
	threadId?: number;
	userId: number;
	msgId?: number;
}): Context {
	return {
		chat: { id: params.chatId, type: "supergroup", is_forum: true },
		from: { id: params.userId, is_bot: false, first_name: "Tester" },
		message: {
			message_id: params.msgId ?? 10,
			message_thread_id: params.threadId,
			is_topic_message: params.threadId !== undefined,
			chat: { id: params.chatId, type: "supergroup", is_forum: true },
		},
		callbackQuery: {
			id: "cb-test-1",
			data: "acc:imp",
			from: { id: params.userId, is_bot: false, first_name: "Tester" },
			message: {
				message_id: params.msgId ?? 10,
				message_thread_id: params.threadId,
				is_topic_message: params.threadId !== undefined,
				chat: { id: params.chatId, type: "supergroup", is_forum: true },
			},
		},
		answerCallbackQuery: async () => true,
		reply: async () => ({ message_id: 99, chat: { id: params.chatId, type: "supergroup" } }),
		api: {
			sendChatAction: async () => true,
			sendMessage: async () => ({ message_id: 99, chat: { id: params.chatId, type: "supergroup" } }),
			editMessageText: async () => true,
			raw: {
				sendRichMessage: async () => ({ message_id: 99 }),
				editRichMessage: async () => true,
			},
		},
	} as unknown as Context;
}

function makeMockMessageCtx(params: {
	chatId: number;
	threadId?: number;
	userId: number;
	text: string;
}): Context {
	return {
		chat: { id: params.chatId, type: "supergroup", is_forum: true },
		from: { id: params.userId, is_bot: false, first_name: "Tester" },
		message: {
			message_id: 55,
			message_thread_id: params.threadId,
			is_topic_message: params.threadId !== undefined,
			text: params.text,
			chat: { id: params.chatId, type: "supergroup", is_forum: true },
		},
		reply: async () => ({ message_id: 100, chat: { id: params.chatId, type: "supergroup" } }),
		api: {
			sendChatAction: async () => true,
			sendMessage: async () => ({ message_id: 100, chat: { id: params.chatId, type: "supergroup" } }),
			raw: {
				sendRichMessage: async () => ({ message_id: 100 }),
			},
		},
	} as unknown as Context;
}

function assertRichCardInvariants(name: string, md: string, forbiddenSecrets: readonly string[] = []): void {
	// No <tg-thinking> tags
	expect(md, `${name}: must not contain <tg-thinking>`).not.toMatch(/<\/?tg-thinking\b/i);

	// Every <footer> must contain NO **, `, or [link](
	const footers = [...md.matchAll(/<footer\b[^>]*>([\s\S]*?)<\/footer>/gi)];
	for (const match of footers) {
		const body = match[1] ?? "";
		expect(body, `${name}: footer must not contain **`).not.toContain("**");
		expect(body, `${name}: footer must not contain backtick`).not.toContain("`");
		expect(body, `${name}: footer must not contain markdown link`).not.toMatch(/\[[^\]]*\]\(/);
	}

	// Every <tg-button-row> must be outside <details>...</details> and have <= 8 buttons
	const detailsStripped = md.replace(/<details\b[^>]*>[\s\S]*?<\/details>/gi, "");
	const allRows = [...md.matchAll(/<tg-button-row\b[^>]*>([\s\S]*?)<\/tg-button-row>/gi)];
	const outsideRows = [...detailsStripped.matchAll(/<tg-button-row\b[^>]*>([\s\S]*?)<\/tg-button-row>/gi)];
	expect(outsideRows.length, `${name}: every <tg-button-row> must be outside </details>`).toBe(allRows.length);

	for (const rowMatch of allRows) {
		const rowBody = rowMatch[1] ?? "";
		const buttons = [...rowBody.matchAll(/<tg-button\b[^>]*>/gi)];
		expect(buttons.length, `${name}: button row must have <= 8 buttons`).toBeLessThanOrEqual(8);
	}

	// Every callback_data attribute must be <= 64 bytes
	for (const cbMatch of md.matchAll(/callback_data="([^"]*)"/gi)) {
		const cb = cbMatch[1] ?? "";
		expect(Buffer.byteLength(cb, "utf8"), `${name}: callback_data "${cb}" exceeds 64 bytes`).toBeLessThanOrEqual(64);
	}

	// Never leak sensitive tokens/keys
	for (const secret of forbiddenSecrets) {
		expect(md, `${name}: must not leak secret "${secret}"`).not.toContain(secret);
	}
}

const FIXTURE_ACCOUNTS: AgyAuthAccountSummary[] = [
	{
		number: 1,
		id: "acc-id-1",
		active: true,
		stored: true,
		email: "primary@example.com",
		alias: "work",
		plan: "Pro",
		expires_at: "2026-12-31T00:00:00Z",
		usage: {
			five_hour: { remaining_percent: 82, resets_at: "2026-12-29T12:00:00Z" },
			weekly: { remaining_percent: 64, resets_at: "2027-01-03T00:00:00Z" },
		},
	},
	{
		number: 2,
		id: "acc-id-2",
		active: false,
		stored: true,
		email: "backup@example.com",
		alias: "alt",
		plan: "Free",
		usage: {
			five_hour: { remaining_percent: 100 },
			weekly: { remaining_percent: 95 },
		},
	},
];

const FIXTURE_LIST: AgyAuthListResult = {
	accounts: FIXTURE_ACCOUNTS,
	current: FIXTURE_ACCOUNTS[0],
};

const FIXTURE_USAGE: AgyAuthAccountUsage[] = [
	{
		number: 1,
		id: "acc-id-1",
		active: true,
		alias: "work",
		email: "primary@example.com",
		plan: "Pro",
		groups: [
			{
				name: "Gemini Models",
				buckets: [
					{
						id: "gemini-5h",
						name: "Gemini 5h",
						window: "5h",
						remaining_fraction: 0.82,
						remaining_percent: 82,
						reset_time: "2026-12-29T12:00:00Z",
					},
					{
						id: "gemini-weekly",
						name: "Gemini Weekly",
						window: "weekly",
						remaining_fraction: 0,
						remaining_percent: 0,
						reset_time: "2027-01-03T00:00:00Z",
					},
				],
			},
		],
	},
];

const FIXTURE_STATUS: AgyAuthStatusResult = {
	accounts_dir: "/home/tester/.agy-auth/accounts",
	current: {
		account_id: "acc-id-1",
		email: "primary@example.com",
		alias: "work",
		expired: false,
		expires_in: "5h 12m",
		stored: true,
	},
	keyring_available: true,
	keyring_service: "agy-auth",
	slot: "default",
	mirror: "synced",
	stored_accounts: 2,
	running_agy: 1,
	desktop_running: false,
};

const SECRET_KEY_VALUE = "super-secret-encryption-key-material-xyz123";
const FIXTURE_PATHS: AgyAuthPathResult = {
	accounts_dir: "/home/tester/.agy-auth/accounts",
	registry_file: "/home/tester/.agy-auth/registry.json",
	agy_token_file: "/home/tester/.antigravity/token.json",
	encryption_key: SECRET_KEY_VALUE,
	keyring_user: "tester",
};

describe("agy-auth parsers and binary resolution", () => {
	test("parseAgyAuthJsonEnvelope parses valid envelopes and prefixed prompt output", () => {
		const listEnv = parseAgyAuthJsonEnvelope(
			JSON.stringify({ command: "list", data: { accounts: FIXTURE_ACCOUNTS } }),
		);
		expect(listEnv.command).toBe("list");
		expect((listEnv.data as { accounts: unknown[] }).accounts.length).toBe(2);
		expect(listEnv.error).toBeUndefined();

		const statusEnv = parseAgyAuthJsonEnvelope(JSON.stringify({ command: "status", data: FIXTURE_STATUS }));
		expect(statusEnv.command).toBe("status");
		expect((statusEnv.data as { stored_accounts: number }).stored_accounts).toBe(2);

		const usageEnv = parseAgyAuthJsonEnvelope(
			JSON.stringify({ command: "usage", data: { accounts: FIXTURE_USAGE } }),
		);
		expect(usageEnv.command).toBe("usage");
		expect((usageEnv.data as { accounts: unknown[] }).accounts.length).toBe(1);

		const cleanEnv = parseAgyAuthJsonEnvelope(
			JSON.stringify({
				command: "clean",
				data: { backups: ["b1"], snapshots: [], dry_run: true, preserved: true },
			}),
		);
		expect(cleanEnv.command).toBe("clean");
		expect((cleanEnv.data as { dry_run: boolean }).dry_run).toBe(true);

		const versionEnv = parseAgyAuthJsonEnvelope(
			JSON.stringify({
				command: "version",
				data: { version: "0.5.6", latest: "0.5.6", update_available: false },
			}),
		);
		expect(versionEnv.command).toBe("version");
		expect((versionEnv.data as { version: string }).version).toBe("0.5.6");

		const errEnv = parseAgyAuthJsonEnvelope(
			JSON.stringify({
				command: "switch",
				error: { code: "not_found", message: "Account not found", hint: "Run agy-auth list" },
			}),
		);
		expect(errEnv.error).toEqual({
			code: "not_found",
			message: "Account not found",
			hint: "Run agy-auth list",
		});

		const prefixed = [
			"Open this URL in your browser:",
			"https://accounts.google.com/o/oauth2/auth?client_id=abc&scope=email",
			"Paste the authorization code below:",
			JSON.stringify({ command: "login", data: { status: "ok", email: "new@example.com" } }),
		].join("\n");
		const prefixedEnv = parseAgyAuthJsonEnvelope(prefixed);
		expect(prefixedEnv.command).toBe("login");
		expect((prefixedEnv.data as { email: string }).email).toBe("new@example.com");
	});

	test("extractOAuthUrlFromOutput extracts Google OAuth URLs and returns null when absent", () => {
		const url = "https://accounts.google.com/o/oauth2/auth?client_id=1234&redirect_uri=https%3A%2F%2Fantigravity.google%2Foauth-callback";
		expect(extractOAuthUrlFromOutput(`Please visit:\n${url}\nThen paste code.`)).toBe(url);
		expect(extractOAuthUrlFromOutput("No URL here at all.")).toBeNull();
		expect(extractOAuthUrlFromOutput("https://example.com/not-google")).toBeNull();
	});

	test("normalizeOAuthCodeInput extracts code param from callback URL and trims raw codes", () => {
		expect(
			normalizeOAuthCodeInput("https://antigravity.google/oauth-callback?code=abc123&state=xyz"),
		).toBe("abc123");
		expect(normalizeOAuthCodeInput("  4/0raw-code-value  \n")).toBe("4/0raw-code-value");
		expect(normalizeOAuthCodeInput("   ")).toBe("");
	});

	test("resolveAgyAuthBin returns null cleanly for missing explicit binary path", () => {
		expect(resolveAgyAuthBin("/nonexistent/path/to/agy-auth-does-not-exist")).toBeNull();
	});
});

describe("account-views Rich Message cards and subcommand parser", () => {
	test("parseAccountSubcommand parses all supported subcommands and flags", () => {
		expect(parseAccountSubcommand("")).toEqual({ kind: "list" });
		expect(parseAccountSubcommand("list")).toEqual({ kind: "list" });
		expect(parseAccountSubcommand("ls")).toEqual({ kind: "list" });
		expect(parseAccountSubcommand("switch 2 --target cli")).toEqual({
			kind: "switch",
			query: "2",
			target: "cli",
		});
		expect(parseAccountSubcommand("use work")).toEqual({ kind: "switch", query: "work" });
		expect(parseAccountSubcommand("rotate --force --target desktop")).toEqual({
			kind: "rotate",
			force: true,
			target: "desktop",
		});
		expect(parseAccountSubcommand("prev")).toEqual({ kind: "prev" });
		expect(parseAccountSubcommand("usage")).toEqual({ kind: "usage", all: true });
		expect(parseAccountSubcommand("usage work")).toEqual({ kind: "usage", query: "work" });
		expect(parseAccountSubcommand("login --alias personal")).toEqual({
			kind: "login",
			alias: "personal",
		});
		expect(parseAccountSubcommand("add main --target all")).toEqual({
			kind: "add",
			alias: "main",
			target: "all",
		});
		expect(parseAccountSubcommand("remove 2 --logout")).toEqual({
			kind: "remove",
			query: "2",
			logout: true,
		});
		expect(parseAccountSubcommand("rm backup")).toEqual({ kind: "remove", query: "backup", logout: false });
		expect(parseAccountSubcommand("alias list")).toEqual({ kind: "alias_list" });
		expect(parseAccountSubcommand("alias set 1 primary")).toEqual({
			kind: "alias_set",
			query: "1",
			alias: "primary",
		});
		expect(parseAccountSubcommand("alias clear 1")).toEqual({ kind: "alias_clear", query: "1" });
		expect(parseAccountSubcommand("status")).toEqual({ kind: "status" });
		expect(parseAccountSubcommand("path")).toEqual({ kind: "path" });
		expect(parseAccountSubcommand("clean")).toEqual({ kind: "clean", dryRun: true });
		expect(parseAccountSubcommand("config")).toEqual({ kind: "config_show" });
		expect(parseAccountSubcommand("config target cli")).toEqual({
			kind: "config_target",
			target: "cli",
		});
		expect(parseAccountSubcommand("config live 60")).toEqual({ kind: "config_live", interval: 60 });
		expect(parseAccountSubcommand("import /tmp/acc.json --activate")).toEqual({
			kind: "import",
			path: "/tmp/acc.json",
			purge: false,
			activate: true,
		});
		expect(parseAccountSubcommand("import --purge")).toEqual({
			kind: "import",
			purge: true,
			activate: false,
		});
		expect(parseAccountSubcommand("export 1 2")).toEqual({ kind: "export", queries: ["1", "2"] });
		expect(parseAccountSubcommand("version")).toEqual({ kind: "version", check: false });
		expect(parseAccountSubcommand("version --check")).toEqual({ kind: "version", check: true });
		expect(parseAccountSubcommand("restart")).toEqual({ kind: "restart" });
		expect(parseAccountSubcommand("help")).toEqual({ kind: "help" });
		expect(parseAccountSubcommand("switch 1 --target bogus").kind).toBe("help");
	});

	test("all rendered Rich Message cards satisfy Bot API 10.4 invariants and hide secrets", async () => {
		const deps = makeMockDeps();
		const chatId = 123456;

		const dash = await buildAccountDashboardView(deps, chatId, undefined, {
			listResult: FIXTURE_LIST,
			banner: "✓ Ready",
			showRestartBtn: true,
		});
		assertRichCardInvariants("dashboard", dash.md, [SECRET_KEY_VALUE]);

		const usage = await buildAccountUsageView(deps, chatId, undefined, undefined, {
			usage: FIXTURE_USAGE,
		});
		assertRichCardInvariants("usage", usage.md, [SECRET_KEY_VALUE]);

		const manage = await buildAccountManageView(deps, chatId, undefined, 0, {
			listResult: FIXTURE_LIST,
		});
		assertRichCardInvariants("manage", manage.md, [SECRET_KEY_VALUE]);

		const detail = await buildAccountDetailView(deps, chatId, undefined, "acc-id-1", {
			listResult: FIXTURE_LIST,
		});
		assertRichCardInvariants("detail", detail.md, [SECRET_KEY_VALUE]);

		const status = await buildAccountStatusView(deps, chatId, undefined, {
			status: FIXTURE_STATUS,
			paths: FIXTURE_PATHS,
		});
		assertRichCardInvariants("status", status.md, [SECRET_KEY_VALUE]);
		expect(status.md).toContain("_configured (hidden)_");

		const tools = await buildAccountToolsView(deps, chatId, undefined, {
			liveIntervalSeconds: 60,
		});
		assertRichCardInvariants("tools", tools.md, [SECRET_KEY_VALUE]);

		const login = buildAccountLoginView(
			"https://accounts.google.com/o/oauth2/auth?client_id=abc&state=123",
			"work",
		);
		assertRichCardInvariants("login", login.md, [SECRET_KEY_VALUE]);
		expect(login.md).toContain('type="copy_text"');

		const longAuthUrl = `https://accounts.google.com/o/oauth2/auth?client_id=123&scope=${"openid%20".repeat(80)}&state=xyz`;
		expect(longAuthUrl.length).toBeGreaterThan(256);
		const longLogin = buildAccountLoginView(longAuthUrl, "work");
		assertRichCardInvariants("login-long", longLogin.md, [SECRET_KEY_VALUE]);
		expect(longLogin.md).not.toContain('type="copy_text"');
		expect(longLogin.md).not.toContain('type="disabled"');
		expect(longLogin.md).toContain(longAuthUrl);
		const preparedLongLogin = prepareRichMessageDispatchPayload(longLogin.md, {
			noCollapse: true,
			isFa: false,
		}).finalRichMarkdown;
		expect(preparedLongLogin).not.toContain('type="disabled"');
		expect(preparedLongLogin).toContain('type="url"');
		expect(preparedLongLogin).toContain(longAuthUrl);

		const quotedBtnMd = renderButtonRows([
			[{ text: "⌘ Copy", type: "copy_text", copyText: 'echo "hello" && <ok>' }],
		]);
		const preparedQuotedBtn = prepareRichMessageDispatchPayload(quotedBtnMd, {
			noCollapse: true,
			isFa: false,
		}).finalRichMarkdown;
		expect(preparedQuotedBtn).toContain('type="copy_text"');
		expect(preparedQuotedBtn).toContain("echo &quot;hello&quot; &amp;&amp; &lt;ok&gt;");
		expect(preparedQuotedBtn).not.toContain('type="disabled"');

		const emojiStr = `🔥`.repeat(260);
		const clipped = clipCopyText(emojiStr, 250);
		expect([...clipped].length).toBe(250);

		const missing = buildAccountMissingView();
		assertRichCardInvariants("missing", missing.md, [SECRET_KEY_VALUE]);

		const help = buildAccountHelpView("Invalid option");
		assertRichCardInvariants("help", help.md, [SECRET_KEY_VALUE]);
	});
});

describe("tryCaptureAccountInput isolation", () => {
	test("strictly scopes pending input to (chatId, threadId, userId)", async () => {
		const deps = makeMockDeps();
		const chatId = -100555111;
		const threadId = 7;
		const ownerUserId = 1001;
		const otherUserId = 2002;

		// Seed a pending "import" prompt via callback for (chatId, threadId, ownerUserId)
		const cbCtx = makeMockCallbackCtx({ chatId, threadId, userId: ownerUserId, msgId: 42 });
		await handleAccountCallback(cbCtx, deps, "acc:imp", 42);

		// Different user in same chat + thread must NOT hijack pending input
		const otherUserCtx = makeMockMessageCtx({
			chatId,
			threadId,
			userId: otherUserId,
			text: "/tmp/hijack.json",
		});
		expect(await tryCaptureAccountInput(otherUserCtx, deps, "/tmp/hijack.json")).toBe(false);

		// Same user in different thread must NOT hijack pending input
		const otherThreadCtx = makeMockMessageCtx({
			chatId,
			threadId: threadId + 1,
			userId: ownerUserId,
			text: "/tmp/other-thread.json",
		});
		expect(await tryCaptureAccountInput(otherThreadCtx, deps, "/tmp/other-thread.json")).toBe(false);

		// Same user + thread in different chat must NOT hijack pending input
		const otherChatCtx = makeMockMessageCtx({
			chatId: -100999888,
			threadId,
			userId: ownerUserId,
			text: "/tmp/other-chat.json",
		});
		expect(await tryCaptureAccountInput(otherChatCtx, deps, "/tmp/other-chat.json")).toBe(false);

		// Exact owner with /cancel DOES capture and clear pending input
		const cancelCtx = makeMockMessageCtx({
			chatId,
			threadId,
			userId: ownerUserId,
			text: "/cancel",
		});
		expect(await tryCaptureAccountInput(cancelCtx, deps, "/cancel")).toBe(true);

		// Subsequent message after cancel returns false
		expect(await tryCaptureAccountInput(cancelCtx, deps, "/tmp/after-cancel.json")).toBe(false);
	});
});

describe("agy-auth live read-only smoke test", () => {
	test("list, status, path, and version return structured responses when installed", async () => {
		if (!resolveAgyAuthBin()) return;

		const [list, status, paths, version] = await Promise.all([
			agyAuthList({ noUsage: true, noSync: true }),
			agyAuthStatus(),
			agyAuthPath(),
			agyAuthVersion(),
		]);

		expect(Array.isArray(list.accounts)).toBe(true);
		expect(typeof status).toBe("object");
		expect(typeof paths).toBe("object");
		expect(typeof version).toBe("object");
	});
});
