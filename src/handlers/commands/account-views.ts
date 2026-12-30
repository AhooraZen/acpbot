import { chmod, mkdtemp, readdir, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Context } from "grammy";
import {
	type AgyAuthAccountSummary,
	type AgyAuthAccountUsage,
	agyAuthAdd,
	agyAuthAliasClear,
	agyAuthAliasList,
	agyAuthAliasSet,
	agyAuthClean,
	type AgyAuthCleanResult,
	agyAuthConfigLive,
	AgyAuthError,
	agyAuthExport,
	agyAuthImport,
	agyAuthList,
	type AgyAuthListResult,
	type AgyAuthLoginSession,
	agyAuthPath,
	type AgyAuthPathResult,
	agyAuthRemove,
	agyAuthRotate,
	type AgyAuthRunnerOptions,
	agyAuthStatus,
	type AgyAuthStatusResult,
	agyAuthSwitch,
	type AgyAuthTarget,
	agyAuthUsage,
	agyAuthVersion,
	type AgyAuthVersionResult,
	startAgyAuthLogin,
} from "../../acp/agy-auth";
import { invalidateAgyUsageCache } from "../../acp/usage";
import { chatKey, normalizeThreadId } from "../../store";
import { dispatchRichEdit, dispatchRichReply } from "../../telegram/commands/rich-reply";
import { getActiveTurn } from "../../telegram/utils/active-turns";
import { renderProgressBar } from "../../telegram/utils/formatter/persian";
import { escapeHtml } from "../../telegram/utils/formatter/sanitizer";
import { expandHome, sendLocalFileToTelegram } from "../../telegram/utils/send-file";
import { setBounded } from "../../utils/bounded-cache";
import { cleanErrorMessage } from "../../utils/secret-redactor";
import type { BotDeps } from "../turn";
import {
	clipInlineText,
	escapeCell,
	formatIsoTimestampTag,
	getCommandArgs,
	getThreadId,
	renderButtonRows,
	renderInlineButtons,
	type RichBtnSpec,
	type RichButtonRowInput,
	sanitizeFooterText,
} from "./shared";

const ACCOUNTS_PER_PAGE = 6;
const MAX_ACCOUNT_VIEW_CACHE = 100;
const ACCOUNT_VIEW_CACHE_TTL_MS = 5 * 60_000;
const ACCOUNT_LIST_FRESH_MS = 60_000;
const ACCOUNT_LIST_STALE_MS = 10 * 60_000;
const ACCOUNT_USAGE_FRESH_MS = 60_000;
const ACCOUNT_USAGE_STALE_MS = 10 * 60_000;
const LIVE_INTERVAL_CACHE_MS = 5 * 60_000;
const MAX_CHAT_PREFS = 200;
const MAX_PENDING_INPUTS = 100;
const PENDING_INPUT_TTL_MS = 5 * 60_000;
const CONFIG_INTERVAL_PRESETS = [15, 30, 60, 120, 300] as const;

interface SwrCacheEntry<T> {
	readonly data: T;
	readonly freshUntil: number;
	readonly staleUntil: number;
}

const globalListCache = new Map<string, SwrCacheEntry<AgyAuthListResult>>();
const globalListInFlight = new Map<string, Promise<AgyAuthListResult>>();
const globalUsageCache = new Map<string, SwrCacheEntry<AgyAuthAccountUsage[]>>();
const globalUsageInFlight = new Map<string, Promise<AgyAuthAccountUsage[]>>();
const globalLiveIntervalCache = new Map<string, { readonly value: number; readonly expiresAt: number }>();

function runnerCacheKey(runner: AgyAuthRunnerOptions): string {
	return `${runner.agyAuthBin ?? "agy-auth"}\0${runner.proxyUrl ?? ""}`;
}

function invalidateAgyAuthCaches(): void {
	globalListCache.clear();
	globalUsageCache.clear();
	accountViewCache.clear();
}

function fetchAccountListFresh(runner: AgyAuthRunnerOptions): Promise<AgyAuthListResult> {
	const key = runnerCacheKey(runner);
	const existing = globalListInFlight.get(key);
	if (existing) return existing;
	const promise = agyAuthList(runner)
		.then((res) => {
			const now = Date.now();
			setBounded(
				globalListCache,
				key,
				{ data: res, freshUntil: now + ACCOUNT_LIST_FRESH_MS, staleUntil: now + ACCOUNT_LIST_STALE_MS },
				16,
			);
			return res;
		})
		.finally(() => {
			if (globalListInFlight.get(key) === promise) globalListInFlight.delete(key);
		});
	globalListInFlight.set(key, promise);
	return promise;
}

async function resolveAccountListFast(
	runner: AgyAuthRunnerOptions,
	opts?: { forceRefresh?: boolean; allowFastPartial?: boolean },
): Promise<{
	readonly list: AgyAuthListResult;
	readonly syncing: boolean;
	readonly refreshPromise?: Promise<AgyAuthListResult>;
}> {
	const key = runnerCacheKey(runner);
	const now = Date.now();
	if (!opts?.forceRefresh) {
		const cached = globalListCache.get(key);
		if (cached && cached.staleUntil > now) {
			if (cached.freshUntil > now) {
				return { list: cached.data, syncing: false };
			}
			return { list: cached.data, syncing: true, refreshPromise: fetchAccountListFresh(runner) };
		}
		if (opts?.allowFastPartial) {
			const fastList = await agyAuthList({ ...runner, noUsage: true, noSync: true });
			return { list: fastList, syncing: true, refreshPromise: fetchAccountListFresh(runner) };
		}
	}
	const fresh = await fetchAccountListFresh(runner);
	return { list: fresh, syncing: false };
}

function fetchAccountUsageFresh(
	runner: AgyAuthRunnerOptions,
	query?: string,
): Promise<AgyAuthAccountUsage[]> {
	const key = `${runnerCacheKey(runner)}\0${query ?? "__all__"}`;
	const existing = globalUsageInFlight.get(key);
	if (existing) return existing;
	const promise = agyAuthUsage({ ...runner, ...(query ? { query } : { all: true }) })
		.then((res) => {
			const now = Date.now();
			setBounded(
				globalUsageCache,
				key,
				{ data: res, freshUntil: now + ACCOUNT_USAGE_FRESH_MS, staleUntil: now + ACCOUNT_USAGE_STALE_MS },
				32,
			);
			return res;
		})
		.finally(() => {
			if (globalUsageInFlight.get(key) === promise) globalUsageInFlight.delete(key);
		});
	globalUsageInFlight.set(key, promise);
	return promise;
}

/** Non-blocking background prewarm for `/account` and `/account usage` caches. */
export function warmAgyAuthCaches(runner: AgyAuthRunnerOptions): void {
	void fetchAccountListFresh(runner).catch(() => {});
	void fetchAccountUsageFresh(runner).catch(() => {});
}

interface AccountViewCacheEntry {
	readonly accounts: readonly AgyAuthAccountSummary[];
	readonly epoch: number;
	readonly cachedAt: number;
}

type PendingInputEntry =
	| {
			readonly kind: "login";
			readonly session: AgyAuthLoginSession;
			readonly alias?: string;
			readonly promptMsgId?: number;
			readonly createdAt: number;
	  }
	| {
			readonly kind: "alias";
			readonly accountId: string;
			readonly accountLabel: string;
			readonly idx?: number;
			readonly epoch?: number;
			readonly promptMsgId?: number;
			readonly createdAt: number;
	  }
	| {
			readonly kind: "import";
			readonly promptMsgId?: number;
			readonly createdAt: number;
	  };

let accountCacheEpoch = 0;
const accountViewCache = new Map<string, AccountViewCacheEntry>();
const defaultTargetByChat = new Map<string, AgyAuthTarget>();
const lastActiveIdByChat = new Map<string, string>();
const pendingAccountInputs = new Map<string, PendingInputEntry>();

export type ParsedAccountSubcommand =
	| { readonly kind: "list" }
	| { readonly kind: "switch"; readonly query: string; readonly target?: AgyAuthTarget }
	| { readonly kind: "rotate"; readonly force?: boolean; readonly target?: AgyAuthTarget }
	| { readonly kind: "prev" }
	| { readonly kind: "usage"; readonly query?: string; readonly all?: boolean }
	| { readonly kind: "login"; readonly alias?: string }
	| { readonly kind: "add"; readonly alias?: string; readonly target?: AgyAuthTarget }
	| { readonly kind: "remove"; readonly query: string; readonly logout?: boolean }
	| { readonly kind: "alias_list" }
	| { readonly kind: "alias_set"; readonly query: string; readonly alias: string }
	| { readonly kind: "alias_clear"; readonly query: string }
	| { readonly kind: "status" }
	| { readonly kind: "path" }
	| { readonly kind: "clean"; readonly dryRun: boolean }
	| { readonly kind: "config_show" }
	| { readonly kind: "config_target"; readonly target: AgyAuthTarget }
	| { readonly kind: "config_live"; readonly interval?: number }
	| {
			readonly kind: "import";
			readonly path?: string;
			readonly purge?: boolean;
			readonly activate?: boolean;
			readonly alias?: string;
	  }
	| { readonly kind: "export"; readonly queries: readonly string[] }
	| { readonly kind: "version"; readonly check: boolean }
	| { readonly kind: "restart" }
	| { readonly kind: "help"; readonly error?: string };

function isAgyAuthTarget(value: string | undefined): value is AgyAuthTarget {
	return value === "all" || value === "cli" || value === "desktop";
}

function tokenizeArgs(raw: string): string[] {
	const tokens: string[] = [];
	const re = /"([^"]*)"|'([^']*)'|(\S+)/g;
	for (const match of raw.matchAll(re)) {
		tokens.push(match[1] ?? match[2] ?? match[3] ?? "");
	}
	return tokens;
}

/** Parse `/account` subcommands and flags into a typed action descriptor. */
export function parseAccountSubcommand(rawArgs: string): ParsedAccountSubcommand {
	const tokens = tokenizeArgs(rawArgs.trim());
	if (tokens.length === 0) return { kind: "list" };

	const head = (tokens[0] ?? "").toLowerCase();
	const rest = tokens.slice(1);

	const pullFlagValue = (args: string[], flag: string): string | undefined => {
		const idx = args.indexOf(flag);
		if (idx < 0) return undefined;
		const val = args[idx + 1];
		args.splice(idx, val !== undefined ? 2 : 1);
		return val;
	};
	const pullFlagBool = (args: string[], flag: string): boolean => {
		const idx = args.indexOf(flag);
		if (idx < 0) return false;
		args.splice(idx, 1);
		return true;
	};

	switch (head) {
		case "list":
		case "ls":
			return { kind: "list" };
		case "switch":
		case "use": {
			const args = [...rest];
			const targetRaw = pullFlagValue(args, "--target")?.toLowerCase();
			if (targetRaw !== undefined && !isAgyAuthTarget(targetRaw)) {
				return { kind: "help", error: `Invalid target "${targetRaw}" (use all, cli, or desktop)` };
			}
			const target: AgyAuthTarget | undefined = targetRaw;
			const query = args.join(" ").trim();
			if (!query) return { kind: "help", error: "Usage: /account switch <#|email|alias>" };
			return { kind: "switch", query, ...(target ? { target } : {}) };
		}
		case "rotate":
		case "rot": {
			const args = [...rest];
			const force = pullFlagBool(args, "--force");
			const targetRaw = pullFlagValue(args, "--target")?.toLowerCase();
			if (targetRaw !== undefined && !isAgyAuthTarget(targetRaw)) {
				return { kind: "help", error: `Invalid target "${targetRaw}" (use all, cli, or desktop)` };
			}
			const target: AgyAuthTarget | undefined = targetRaw;
			return { kind: "rotate", force, ...(target ? { target } : {}) };
		}
		case "prev":
			return { kind: "prev" };
		case "usage":
		case "quota": {
			const args = [...rest];
			const all = pullFlagBool(args, "--all");
			const query = args.join(" ").trim() || undefined;
			return { kind: "usage", ...(query ? { query } : {}), ...(all || !query ? { all: !query || all } : {}) };
		}
		case "login": {
			const args = [...rest];
			const alias = pullFlagValue(args, "--alias") ?? (args.join(" ").trim() || undefined);
			return { kind: "login", ...(alias ? { alias } : {}) };
		}
		case "add": {
			const args = [...rest];
			const targetRaw = pullFlagValue(args, "--target")?.toLowerCase();
			if (targetRaw !== undefined && !isAgyAuthTarget(targetRaw)) {
				return { kind: "help", error: `Invalid target "${targetRaw}" (use all, cli, or desktop)` };
			}
			const target: AgyAuthTarget | undefined = targetRaw;
			const alias = pullFlagValue(args, "--alias") ?? (args.join(" ").trim() || undefined);
			return {
				kind: "add",
				...(alias ? { alias } : {}),
				...(target ? { target } : {}),
			};
		}
		case "remove":
		case "rm": {
			const args = [...rest];
			const logout = pullFlagBool(args, "--logout");
			const query = args.join(" ").trim();
			if (!query) return { kind: "help", error: "Usage: /account remove <#|email|alias> [--logout]" };
			return { kind: "remove", query, logout };
		}
		case "alias": {
			const sub = (rest[0] ?? "list").toLowerCase();
			if (sub === "list" || sub === "ls") return { kind: "alias_list" };
			if (sub === "set") {
				const query = rest[1]?.trim();
				const alias = rest.slice(2).join(" ").trim();
				if (!query || !alias) return { kind: "help", error: "Usage: /account alias set <query> <alias>" };
				return { kind: "alias_set", query, alias };
			}
			if (sub === "clear" || sub === "rm" || sub === "unset") {
				const query = rest.slice(1).join(" ").trim();
				if (!query) return { kind: "help", error: "Usage: /account alias clear <query>" };
				return { kind: "alias_clear", query };
			}
			return { kind: "help", error: "Usage: /account alias <list|set|clear>" };
		}
		case "status":
			return { kind: "status" };
		case "path":
		case "paths":
			return { kind: "path" };
		case "clean": {
			const args = [...rest];
			const run = pullFlagBool(args, "--run") || pullFlagBool(args, "--yes");
			const dryRunFlag = pullFlagBool(args, "--dry-run");
			return { kind: "clean", dryRun: dryRunFlag || !run };
		}
		case "config":
		case "cfg": {
			const sub = (rest[0] ?? "").toLowerCase();
			if (!sub) return { kind: "config_show" };
			if (sub === "target") {
				const val = rest[1]?.toLowerCase();
				if (!isAgyAuthTarget(val)) {
					return { kind: "help", error: "Usage: /account config target <all|cli|desktop>" };
				}
				return { kind: "config_target", target: val };
			}
			if (sub === "live") {
				const raw = rest[1];
				if (!raw) return { kind: "config_live" };
				const sec = Number(raw);
				if (!Number.isInteger(sec) || sec < 5 || sec > 3600) {
					return { kind: "help", error: "Live interval must be an integer between 5 and 3600 seconds" };
				}
				return { kind: "config_live", interval: sec };
			}
			return { kind: "help", error: "Usage: /account config [target <all|cli|desktop> | live [seconds]]" };
		}
		case "import": {
			const args = [...rest];
			const purge = pullFlagBool(args, "--purge");
			const activate = pullFlagBool(args, "--activate");
			const alias = pullFlagValue(args, "--alias");
			const path = args.join(" ").trim() || undefined;
			if (!purge && !path) {
				return { kind: "help", error: "Usage: /account import <path> [--alias name] [--activate] | --purge" };
			}
			return {
				kind: "import",
				...(path ? { path } : {}),
				purge,
				activate,
				...(alias ? { alias } : {}),
			};
		}
		case "export":
			return { kind: "export", queries: rest };
		case "version":
		case "ver":
			return { kind: "version", check: rest.includes("--check") || rest.includes("check") };
		case "restart":
			return { kind: "restart" };
		case "help":
		case "?":
		case "-h":
		case "--help":
			return { kind: "help" };
		default:
			return { kind: "help", error: `Unknown subcommand: ${head}` };
	}
}

function getRunnerOpts(deps: BotDeps): AgyAuthRunnerOptions {
	return {
		agyAuthBin: deps.config.agyAuthBin,
		agyBin: deps.config.agyBin,
		proxyUrl: deps.config.acpProxyUrl,
	};
}

function getChatTarget(key: string): AgyAuthTarget {
	return defaultTargetByChat.get(key) ?? "all";
}

function setChatTarget(key: string, target: AgyAuthTarget): void {
	setBounded(defaultTargetByChat, key, target, MAX_CHAT_PREFS);
}

function rememberLastActive(key: string, id: string | undefined): void {
	if (id) setBounded(lastActiveIdByChat, key, id, MAX_CHAT_PREFS);
}

function getInputKey(chatId: number, threadId: number | undefined, userId: number): string {
	return `${chatId}:${threadId ?? "main"}:${userId}`;
}

function clearPendingInput(inputKey: string): void {
	const existing = pendingAccountInputs.get(inputKey);
	if (!existing) return;
	pendingAccountInputs.delete(inputKey);
	if (existing.kind === "login") {
		existing.session.cancel();
	}
}

function setPendingInput(inputKey: string, entry: PendingInputEntry): void {
	clearPendingInput(inputKey);
	setBounded(pendingAccountInputs, inputKey, entry, MAX_PENDING_INPUTS);
}

/** Check whether `(chatId, threadId, userId)` has a live pending account input prompt. */
export function hasPendingAccountInput(
	chatId: number,
	threadId: number | undefined,
	userId: number | undefined,
): boolean {
	if (!userId) return false;
	const inputKey = getInputKey(chatId, threadId, userId);
	const entry = pendingAccountInputs.get(inputKey);
	if (!entry) return false;
	if (Date.now() - entry.createdAt > PENDING_INPUT_TTL_MS) {
		clearPendingInput(inputKey);
		return false;
	}
	return true;
}

/** Cancel all live OAuth login processes and clear pending interactive prompts. */
export function cancelAllAccountInputs(): void {
	for (const entry of pendingAccountInputs.values()) {
		if (entry.kind === "login") {
			entry.session.cancel();
		}
	}
	pendingAccountInputs.clear();
}

function cacheAccounts(key: string, accounts: readonly AgyAuthAccountSummary[]): number {
	const epoch = ++accountCacheEpoch;
	setBounded(
		accountViewCache,
		key,
		{ accounts, epoch, cachedAt: Date.now() },
		MAX_ACCOUNT_VIEW_CACHE,
	);
	return epoch;
}

function resolveCachedAccount(
	key: string,
	idxStr: string,
	epochStr: string,
): { account: AgyAuthAccountSummary; idx: number; epoch: number } | null {
	const entry = accountViewCache.get(key);
	if (!entry) return null;
	if (Date.now() - entry.cachedAt > ACCOUNT_VIEW_CACHE_TTL_MS) {
		accountViewCache.delete(key);
		return null;
	}
	const epoch = Number(epochStr);
	const idx = Number(idxStr);
	if (!Number.isInteger(epoch) || epoch !== entry.epoch) return null;
	if (!Number.isInteger(idx) || idx < 0 || idx >= entry.accounts.length) return null;
	const account = entry.accounts[idx];
	return account ? { account, idx, epoch } : null;
}

function accountLabel(acc: Pick<AgyAuthAccountSummary, "alias" | "email" | "id">): string {
	return acc.alias || acc.email || acc.id.slice(0, 8) || "unknown";
}

function formatPctBadge(pct: number): string {
	const rounded = Math.max(0, Math.min(100, Math.round(pct)));
	if (rounded <= 0) return "==0%==";
	if (rounded < 20) return `**${rounded}%** ⚠\uFE0E`;
	return `**${rounded}%**`;
}

function formatUsageCell(pct: number | undefined): string {
	if (pct === undefined || !Number.isFinite(pct)) return "-";
	const clamped = Math.max(0, Math.min(100, Math.round(pct)));
	return `\`${renderProgressBar(clamped / 100, 8)}\` ${formatPctBadge(clamped)}`;
}

function formatTokenStatusHtml(
	expired?: boolean,
	expiresAt?: string,
	expiresIn?: string,
	opts?: { stored?: boolean; hasRefresh?: boolean; active?: boolean },
): string {
	const hasRefresh = opts?.hasRefresh ?? Boolean(opts?.stored);
	if (expired) {
		if (hasRefresh) {
			return opts?.active
				? "↻ auto-refreshes"
				: "↻ refreshes on switch";
		}
		return "needs sign-in ⚠\uFE0E";
	}
	if (expiresIn) return `● valid (${escapeHtml(expiresIn)})`;
	if (expiresAt) return `● valid · refreshes ${formatIsoTimestampTag(expiresAt)}`;
	return "● active";
}

function formatTokenStatusMd(
	expired?: boolean,
	expiresAt?: string,
	opts?: { stored?: boolean; active?: boolean },
): string {
	if (expired) {
		if (opts?.stored) {
			return opts.active ? "↻ auto-refreshes" : "↻ refreshes on switch";
		}
		return "needs sign-in ⚠\uFE0E";
	}
	if (expiresAt) return `● valid · ${formatIsoTimestampTag(expiresAt)}`;
	return "● active";
}

function makeBannerAside(text: string): string {
	return `<aside>${escapeHtml(text)}</aside>`;
}

function formatAgyAuthErrorCard(err: unknown): { md: string } {
	if (err instanceof AgyAuthError && err.notInstalled) {
		return buildAccountMissingView();
	}
	const msg = cleanErrorMessage(err, 360);
	const hint = err instanceof AgyAuthError && err.hint ? cleanErrorMessage(err.hint, 220) : "";
	const body = hint
		? `<aside>⚠\uFE0E ${escapeHtml(msg)}<br><i>${escapeHtml(hint)}</i></aside>`
		: `<aside>⚠\uFE0E ${escapeHtml(msg)}</aside>`;
	const md = [
		"### ✗ Accounts Action Failed",
		"",
		body,
		"",
		"<footer>Use ==/account help== for syntax · ==agy-auth== required</footer>",
		"",
		renderButtonRows([
			[
				{ text: "← Accounts", data: "acc:home", style: "primary" },
				{ text: "← Dashboard", data: "menu:status" },
			],
		]),
	].join("\n");
	return { md };
}

async function maybeRestartAcpAfterAuthChange(
	deps: BotDeps,
	chatId: number,
	userId?: number,
): Promise<{ restarted: boolean; busy: boolean; message: string }> {
	invalidateAgyUsageCache();
	invalidateAgyAuthCaches();
	if (deps.acp.hasInFlightRequests() || Boolean(getActiveTurn(chatId, userId))) {
		return {
			restarted: false,
			busy: true,
			message: "⚠\uFE0E Active turn in progress — click Restart ACP once finished",
		};
	}
	try {
		await deps.acp.restart();
		const pidNote = deps.acp.pid ? ` (PID ${deps.acp.pid})` : "";
		return {
			restarted: true,
			busy: false,
			message: `✓ ACP restarted on new account${pidNote}`,
		};
	} catch (err) {
		return {
			restarted: false,
			busy: false,
			message: `⚠\uFE0E Account changed, ACP restart failed: ${cleanErrorMessage(err, 160)}`,
		};
	}
}

async function resolveAccountRef(
	deps: BotDeps,
	query: string,
): Promise<{ account: AgyAuthAccountSummary; list: AgyAuthListResult; idx: number } | null> {
	const list = await agyAuthList({ ...getRunnerOpts(deps), noUsage: false });
	const needle = query.trim().toLowerCase();
	const idx = list.accounts.findIndex(
		(a) =>
			String(a.number) === needle ||
			a.id.toLowerCase() === needle ||
			a.id.toLowerCase().startsWith(needle) ||
			a.email.toLowerCase() === needle ||
			(a.alias?.toLowerCase() ?? "") === needle,
	);
	if (idx < 0) return null;
	const account = list.accounts[idx];
	return account ? { account, list, idx } : null;
}

/** Render install guidance when `agy-auth` is missing from host. */
export function buildAccountMissingView(): { md: string } {
	const md = [
		"## ✦ Antigravity Accounts",
		"",
		"<aside>ℹ\uFE0E <b>agy-auth</b> CLI is not installed on this host. Install it to switch Google accounts, compare quotas, and rotate pools from Telegram.</aside>",
		"",
		"```bash",
		"bun add -g @fikrilal/agy-auth",
		"# or",
		"npm i -g @fikrilal/agy-auth",
		"```",
		"",
		"<footer>Optional CLI · set ==AGY_AUTH_BIN== if installed in a custom path</footer>",
		"",
		renderButtonRows([
			[
				{ text: "⌘ Copy bun install", type: "copy_text", copyText: "bun add -g @fikrilal/agy-auth", style: "primary" },
				{ text: "⌘ Copy npm install", type: "copy_text", copyText: "npm i -g @fikrilal/agy-auth" },
			],
			[{ text: "← Dashboard", data: "menu:status" }],
		]),
	].join("\n");
	return { md };
}

/** Render interactive Google OAuth login card with URL + copy + cancel controls. */
export function buildAccountLoginView(authUrl: string, alias?: string): { md: string } {
	const aliasNote = alias ? ` (alias: <code>${escapeHtml(alias)}</code>)` : "";
	const canCopyButton = authUrl.length > 0 && [...authUrl].length <= 250;
	const buttons: RichBtnSpec[][] = canCopyButton
		? [
				[{ text: "Open Google Sign-In", type: "url", url: authUrl, style: "primary" }],
				[
					{ text: "⌘ Copy URL", type: "copy_text", copyText: authUrl },
					{ text: "✗ Cancel", data: "acc:cancel_input", style: "danger" },
				],
			]
		: [
				[
					{ text: "Open Google Sign-In", type: "url", url: authUrl, style: "primary" },
					{ text: "✗ Cancel", data: "acc:cancel_input", style: "danger" },
				],
			];
	const md = [
		"## ✦ Google OAuth Login",
		"",
		`<aside>ℹ\uFE0E Sign in via browser${aliasNote}, approve access, then send the authorization code (or full <code>antigravity.google/oauth-callback?code=...</code> URL) as your next message.</aside>`,
		"",
		"- Scoped strictly to your Telegram user in this chat/topic.",
		"- Session expires automatically after **5 minutes**.",
		"- Send `/cancel` or tap **Cancel** to abort.",
		...(!canCopyButton
			? [
					"",
					"<details><summary>⌘ Copy Sign-In URL (tap code to copy)</summary>",
					"",
					"```text",
					authUrl,
					"```",
					"",
					"</details>",
				]
			: []),
		"",
		"<footer>Paste only the ==code== or callback URL · never share OAuth codes publicly</footer>",
		"",
		renderButtonRows(buttons),
	].join("\n");
	return { md };
}

export function buildAccountHelpView(error?: string): { md: string } {
	const md = [
		"## ✦ /account Commands",
		...(error ? ["", makeBannerAside(`⚠\uFE0E ${error}`)] : []),
		"",
		"<details open><summary>≡ CLI Quick-Reference</summary>",
		"",
		"- `/account` or `/account list` — interactive account hub",
		"- `/account switch <#|email|alias> [--target all|cli|desktop]` — switch active account",
		"- `/account rotate [--force] [--target ...]` — rotate to pool with 5h quota",
		"- `/account prev` — switch back to previous account",
		"- `/account usage [--all | query]` — quota breakdown across pools",
		"- `/account login [--alias name]` — interactive Google OAuth login",
		"- `/account add [--alias name]` — save currently active `agy` account",
		"- `/account remove <query> [--logout]` — remove stored snapshot",
		"- `/account alias <list|set <q> <name>|clear <q>>` — manage aliases",
		"- `/account status` · `/account path` — health & storage paths",
		"- `/account clean [--dry-run|--run]` — prune stale backups/snapshots",
		"- `/account config [target <all|cli|desktop>|live [sec]]` — settings",
		"- `/account import <path> [--activate] [--alias name]` · `--purge`",
		"- `/account export [queries...]` — send credential JSON & auto-clean temp dir",
		"- `/account version [--check]` · `/account restart`",
		"",
		"</details>",
		"",
		"<footer>Aliases: ==/accounts== and ==/acc== · interactive buttons on hub</footer>",
		"",
		renderButtonRows([
			[
				{ text: "← Accounts", data: "acc:home", style: "primary" },
				{ text: "← Dashboard", data: "menu:status" },
			],
		]),
	].join("\n");
	return { md };
}

/** Build main `/account` Rich Message hub. */
export async function buildAccountDashboardView(
	deps: BotDeps,
	chatId: number,
	threadId?: number,
	opts?: {
		page?: number;
		banner?: string;
		showRestartBtn?: boolean;
		showForceRotateBtn?: boolean;
		listResult?: AgyAuthListResult;
		reuseCache?: boolean;
		forceRefresh?: boolean;
		syncing?: boolean;
	},
): Promise<{ md: string }> {
	const key = chatKey(chatId, threadId);
	const target = getChatTarget(key);

	let list: AgyAuthListResult;
	let accounts: readonly AgyAuthAccountSummary[];
	let epoch: number;

	if (opts?.listResult) {
		list = opts.listResult;
		accounts = list.accounts;
		epoch = cacheAccounts(key, accounts);
	} else if (opts?.reuseCache) {
		const cached = accountViewCache.get(key);
		if (cached && Date.now() - cached.cachedAt < ACCOUNT_VIEW_CACHE_TTL_MS) {
			accounts = cached.accounts;
			epoch = cached.epoch;
			list = {
				accounts: [...accounts],
				current: accounts.find((a) => a.active),
			};
		} else {
			const res = await resolveAccountListFast(getRunnerOpts(deps), { forceRefresh: opts?.forceRefresh });
			list = res.list;
			accounts = list.accounts;
			epoch = cacheAccounts(key, accounts);
		}
	} else {
		const res = await resolveAccountListFast(getRunnerOpts(deps), { forceRefresh: opts?.forceRefresh });
		list = res.list;
		accounts = list.accounts;
		epoch = cacheAccounts(key, accounts);
	}

	const active = list.current ?? accounts.find((a) => a.active);
	if (active) rememberLastActive(key, active.id);

	const totalPages = Math.max(1, Math.ceil(accounts.length / ACCOUNTS_PER_PAGE));
	const safePage = Math.max(0, Math.min(opts?.page ?? 0, totalPages - 1));
	const start = safePage * ACCOUNTS_PER_PAGE;
	const slice = accounts.slice(start, start + ACCOUNTS_PER_PAGE);

	const activeLabel = active ? escapeHtml(accountLabel(active)) : "none";
	const activePlan = active?.plan ? ` · ${escapeHtml(active.plan)}` : "";
	const storedCount = accounts.filter((a) => a.stored).length;
	const acpStatus = deps.acp.pid ? `PID ${deps.acp.pid}` : "standby";

	const activeReset = formatIsoTimestampTag(
		active?.usage?.five_hour?.resets_at ?? active?.usage?.weekly?.resets_at,
	);
	const needsRelogin = Boolean(active && active.expired && !active.stored);
	const asideText = [
		`● <b>${activeLabel}</b>${activePlan}`,
		...(needsRelogin ? ["needs sign-in ⚠\uFE0E"] : []),
		...(activeReset !== "-" ? [`Resets ${activeReset}`] : []),
		`${storedCount} saved`,
		`ACP: <code>${escapeHtml(acpStatus)}</code>`,
		`Target: <code>${escapeHtml(target)}</code>`,
	].join(" · ");

	const formatCompactQuotaHtml = (pct: number | undefined): string => {
		if (pct === undefined || !Number.isFinite(pct)) return "<i>-</i>";
		const clamped = Math.max(0, Math.min(100, Math.round(pct)));
		const bar = renderProgressBar(clamped / 100, 5);
		const num = clamped <= 0 ? "<mark>0%</mark>" : `<b>${clamped}%</b>`;
		return `<code>${bar}</code> ${num}`;
	};

	const formatCompactAccountHtml = (a: AgyAuthAccountSummary): string => {
		const glyph = a.active ? "●" : "○";
		const primary = a.alias
			? escapeHtml(clipInlineText(a.alias, 18))
			: escapeHtml(clipInlineText(a.email || a.id.slice(0, 12) || "unknown", 22));
		const meta: string[] = [];
		if (a.alias && a.email) {
			const local = a.email.split("@")[0] ?? a.email;
			meta.push(escapeHtml(clipInlineText(local, 14)));
		}
		if (a.plan) meta.push(escapeHtml(a.plan));
		return `${glyph} <b>${primary}</b>${meta.length > 0 ? ` <i>(${meta.join(" · ")})</i>` : ""}`;
	};

	const tableRowsHtml = slice.map((a) => {
		const num = a.number || "-";
		const accCell = formatCompactAccountHtml(a);
		const fiveH = formatCompactQuotaHtml(a.usage?.five_hour?.remaining_percent);
		const weekly = formatCompactQuotaHtml(a.usage?.weekly?.remaining_percent);
		return `<tr><td align="right">${num}</td><td>${accCell}</td><td>${fiveH}</td><td>${weekly}</td></tr>`;
	});

	const table =
		slice.length > 0
			? `<table bordered striped compact><tr><th align="right">#</th><th align="left">Account</th><th align="left">5h</th><th align="left">Wk</th></tr>${tableRowsHtml.join("")}</table>`
			: "_No accounts stored yet. Tap **+ Login** or **+ Add Current**._";

	// Bot API 10.3–10.5 layout: flowing RichTextButton chips auto-wrap to exact bubble width
	// (no clipping, no tall 2-col stacks), plus compact borderless style="link" nav row.
	const switchChips: RichBtnSpec[] = slice.map((a, i) => {
		const idx = start + i;
		const num = a.number || idx + 1;
		const prefix = a.active ? `✓ #${num}` : `⇄ #${num}`;
		const shortName = a.alias || (a.email ? a.email.split("@")[0] || a.email : accountLabel(a));
		return {
			text: `${prefix} ${clipInlineText(shortName, 12)}`,
			data: `acc:sw:${idx}:${epoch}`,
		};
	});

	const actionChips: RichBtnSpec[] = [
		{ text: "+ Sign In", data: "acc:login", style: "primary" },
		{ text: "Save Active", data: "acc:add" },
		{ text: "↻ Best Quota", data: "acc:rot" },
		{ text: "⇄ Last Used", data: "acc:prev" },
		{ text: "All Quotas", data: "acc:usage" },
		{ text: "Edit / Remove", data: "acc:manage:0" },
		{ text: "Health & Paths", data: "acc:status" },
		{ text: "Settings", data: "acc:tools" },
	];

	const specialRows: RichButtonRowInput[] = [];
	if (totalPages > 1) {
		const nav: RichBtnSpec[] = [];
		if (safePage > 0) nav.push({ text: "‹ Prev", data: `acc:pg:${safePage - 1}` });
		nav.push({ text: `${safePage + 1}/${totalPages}`, type: "disabled" });
		if (safePage < totalPages - 1) nav.push({ text: "Next ›", data: `acc:pg:${safePage + 1}` });
		specialRows.push({ buttons: nav, preserve: true });
	}
	if (opts?.showRestartBtn) {
		specialRows.push([{ text: "↻ Restart ACP", data: "acc:rst", style: "success" }]);
	}
	if (opts?.showForceRotateBtn) {
		specialRows.push([{ text: "↻ Force Rotate", data: "acc:rotf", style: "success" }]);
	}

	const navLinks = renderButtonRows([
		{
			align: "center",
			buttons: [
				{ text: "↻ Refresh", data: "acc:refresh", style: "link" },
				{ text: "← Main Menu", data: "menu:status", style: "link" },
			],
		},
	]);

	const footerText = sanitizeFooterText(
		opts?.syncing
			? `Syncing live quotas… · target ==${target}== · ==${accounts.length}== saved`
			: `Tap # to switch · target ==${target}== · ==${accounts.length}== saved`,
	);

	const md = [
		"## ✦ Antigravity Accounts",
		...(opts?.banner ? ["", makeBannerAside(opts.banner)] : []),
		"",
		`<aside>${asideText}</aside>`,
		"",
		table,
		"",
		`<footer>${footerText}</footer>`,
		...(switchChips.length > 0 ? ["", renderInlineButtons(switchChips)] : []),
		...(specialRows.length > 0 ? ["", renderButtonRows(specialRows)] : []),
		"",
		renderInlineButtons(actionChips),
		"",
		navLinks,
	].join("\n");
	return { md };
}

/** Build all-account or single-account quota comparison view. */
export async function buildAccountUsageView(
	deps: BotDeps,
	_chatId: number,
	_threadId?: number,
	query?: string,
	opts?: { usage?: readonly AgyAuthAccountUsage[]; banner?: string; forceRefresh?: boolean },
): Promise<{ md: string }> {
	let entries: readonly AgyAuthAccountUsage[];
	if (opts?.usage) {
		entries = opts.usage;
	} else {
		const runner = getRunnerOpts(deps);
		const cacheKey = `${runnerCacheKey(runner)}\0${query ?? "__all__"}`;
		const now = Date.now();
		const cached = !opts?.forceRefresh ? globalUsageCache.get(cacheKey) : undefined;
		if (cached && cached.staleUntil > now) {
			entries = cached.data;
			if (cached.freshUntil <= now) {
				void fetchAccountUsageFresh(runner, query).catch(() => {});
			}
		} else {
			entries = await fetchAccountUsageFresh(runner, query);
		}
	}

	const sections: string[] = [];
	const modelNotes: string[] = [];
	let lowestPct = 100;

	for (const entry of entries) {
		const label = entry.alias || entry.email || entry.id?.slice(0, 8) || "account";
		const headingBadge = entry.active ? "●" : "○";
		const planTag = entry.plan ? ` · ${escapeCell(entry.plan)}` : "";
		sections.push(`### ${headingBadge} ${escapeCell(label)}${planTag}`);

		if (entry.error) {
			sections.push(`<aside>⚠\uFE0E ${escapeHtml(cleanErrorMessage(entry.error, 200))}</aside>`);
			continue;
		}

		const rows: string[] = [];
		for (const group of entry.groups) {
			if (group.description) {
				modelNotes.push(`- **${escapeCell(label)} / ${escapeCell(group.name)}**: ${escapeCell(group.description)}`);
			}
			group.buckets.forEach((b, idx) => {
				const pct = Math.max(0, Math.min(100, Math.round(b.remaining_percent)));
				if (pct < lowestPct) lowestPct = pct;
				const poolCell = idx === 0 ? `**${escapeCell(group.name)}**` : "↳";
				const winCell =
					b.window === "5h" ? "5h" : b.window === "weekly" ? "Weekly" : escapeCell(b.window || b.name);
				const bar = `\`${renderProgressBar(pct / 100, 8)}\` ${formatPctBadge(pct)}`;
				const reset = formatIsoTimestampTag(b.reset_time);
				rows.push(`| ${poolCell} | ${winCell} | ${bar} | ${reset} |`);
				if (b.description) {
					modelNotes.push(`  - *${escapeCell(b.name)}*: ${escapeCell(b.description)}`);
				}
			});
		}

		sections.push(
			rows.length > 0
				? ["| Pool | Window | Remaining | Reset |", "|:-----|:------:|:----------|:------|", ...rows].join("\n")
				: "_No quota buckets returned._",
		);
	}

	const warnAside =
		entries.length > 0 && lowestPct <= 0
			? "<aside>⚠\uFE0E At least one pool is exhausted — tap <b>Rotate Best</b> or switch accounts.</aside>"
			: entries.length > 0 && lowestPct < 20
				? "<aside>⚠\uFE0E Low quota remaining on at least one pool.</aside>"
				: "";

	const detailsBlock =
		modelNotes.length > 0
			? ["<details><summary>≡ Models per pool</summary>", "", ...modelNotes, "", "</details>"].join("\n")
			: "";

	const refreshData = query ? "acc:home" : "acc:usage:refresh";
	const title = query ? `## ◈ Quota · ${escapeCell(query)}` : "## ◈ All-Account Quota";

	const md = [
		title,
		...(opts?.banner ? ["", makeBannerAside(opts.banner)] : []),
		...(warnAside ? ["", warnAside] : []),
		...(sections.length > 0 ? ["", sections.join("\n\n")] : ["", "_No quota data available._"]),
		...(detailsBlock ? ["", detailsBlock] : []),
		"",
		`<footer>${sanitizeFooterText(`agy-auth quota · ${entries.length} account${entries.length === 1 ? "" : "s"} · ==5h== and ==weekly== pools`)}</footer>`,
		"",
		renderInlineButtons([
			{ text: "↻ Best Quota", data: "acc:rot", style: "primary" },
			{ text: "↻ Refresh", data: refreshData },
		]),
		"",
		renderButtonRows([
			{
				align: "center",
				buttons: [{ text: "← Accounts", data: "acc:home", style: "link" }],
			},
		]),
	].join("\n");
	return { md };
}

/** Build paginated account management list to inspect, alias, export, or remove accounts. */
export async function buildAccountManageView(
	deps: BotDeps,
	chatId: number,
	threadId?: number,
	page = 0,
	opts?: { listResult?: AgyAuthListResult; banner?: string },
): Promise<{ md: string }> {
	const key = chatKey(chatId, threadId);
	const cached = !opts?.listResult ? globalListCache.get(runnerCacheKey(getRunnerOpts(deps))) : undefined;
	const list =
		opts?.listResult ??
		(cached && cached.staleUntil > Date.now()
			? cached.data
			: await agyAuthList({ ...getRunnerOpts(deps), noUsage: true, noSync: true }));
	const accounts = list.accounts;
	const epoch = cacheAccounts(key, accounts);

	const totalPages = Math.max(1, Math.ceil(accounts.length / ACCOUNTS_PER_PAGE));
	const safePage = Math.max(0, Math.min(page, totalPages - 1));
	const start = safePage * ACCOUNTS_PER_PAGE;
	const slice = accounts.slice(start, start + ACCOUNTS_PER_PAGE);

	const rows = slice.map((a) => {
		const glyph = a.active ? "●" : "○";
		const label = escapeCell(accountLabel(a));
		const plan = escapeCell(a.plan ?? "-");
		const state = a.active
			? a.expired && !a.stored
				? "needs sign-in ⚠\uFE0E"
				: "● Active"
			: a.stored
				? "↻ Standby"
				: "○ Live only";
		return `| ${a.number || "-"} | ${glyph} **${label}** | ${plan} | ${state} |`;
	});

	const accountChips: RichBtnSpec[] = slice.map((a, i) => {
		const idx = start + i;
		const shortName = a.alias || (a.email ? a.email.split("@")[0] || a.email : accountLabel(a));
		return {
			text: `${a.active ? "✓" : "○"} #${a.number || idx + 1} ${clipInlineText(shortName, 12)}`,
			data: `acc:dt:${idx}:${epoch}`,
			...(a.active ? { style: "primary" as const } : {}),
		};
	});

	const navRows: RichButtonRowInput[] = [];
	if (totalPages > 1) {
		const nav: RichBtnSpec[] = [];
		if (safePage > 0) nav.push({ text: "‹ Prev", data: `acc:manage:${safePage - 1}` });
		nav.push({ text: `${safePage + 1}/${totalPages}`, type: "disabled" });
		if (safePage < totalPages - 1) nav.push({ text: "Next ›", data: `acc:manage:${safePage + 1}` });
		navRows.push({ buttons: nav, preserve: true });
	}
	navRows.push({
		align: "center",
		buttons: [
			{ text: "+ Sign In", data: "acc:login", style: "link" },
			{ text: "← Accounts", data: "acc:home", style: "link" },
		],
	});

	const table =
		rows.length > 0
			? ["| # | Account | Plan | State |", "|--:|:--------|:-----|:------|", ...rows].join("\n")
			: "_No stored accounts._";

	const md = [
		"## ✎ Edit & Remove Accounts",
		...(opts?.banner ? ["", makeBannerAside(opts.banner)] : []),
		"",
		"<aside>Pick an account to view details, rename its alias, export a backup JSON, or delete it.</aside>",
		"",
		table,
		"",
		`<footer>Page ${safePage + 1} of ${totalPages} · ==${accounts.length} total==</footer>`,
		...(accountChips.length > 0 ? ["", renderInlineButtons(accountChips)] : []),
		"",
		renderButtonRows(navRows),
	].join("\n");
	return { md };
}

/** Build detailed account card with switch, quota, alias, export, and remove actions. */
export async function buildAccountDetailView(
	deps: BotDeps,
	chatId: number,
	threadId: number | undefined,
	accountIdOrIdx: string | number,
	opts?: { listResult?: AgyAuthListResult; banner?: string },
): Promise<{ md: string }> {
	const key = chatKey(chatId, threadId);
	const list = opts?.listResult ?? (await agyAuthList(getRunnerOpts(deps)));
	const accounts = list.accounts;
	const epoch = cacheAccounts(key, accounts);

	let idx = -1;
	if (typeof accountIdOrIdx === "number") {
		idx = accountIdOrIdx >= 0 && accountIdOrIdx < accounts.length ? accountIdOrIdx : -1;
	} else {
		const needle = accountIdOrIdx.trim().toLowerCase();
		idx = accounts.findIndex(
			(a) =>
				a.id.toLowerCase() === needle ||
				a.id.toLowerCase().startsWith(needle) ||
				String(a.number) === needle ||
				a.email.toLowerCase() === needle ||
				(a.alias?.toLowerCase() ?? "") === needle,
		);
	}
	const acc = idx >= 0 ? accounts[idx] : undefined;
	if (!acc) {
		return {
			md: [
				"### ⚠\uFE0E Account Not Found",
				"",
				"<aside>Account may have been removed or list changed. Refresh to continue.</aside>",
				"",
				renderButtonRows([
					[
						{ text: "✎ Manage", data: "acc:manage:0", style: "primary" },
						{ text: "← Accounts", data: "acc:home" },
					],
				]),
			].join("\n"),
		};
	}

	const tableRows: Array<[string, string]> = [
		["ID", `\`${escapeCell(acc.id || "-")}\``],
		["Email", `\`${escapeCell(acc.email || "-")}\``],
		["Alias", acc.alias ? `\`${escapeCell(acc.alias)}\`` : "_none_"],
		["Plan", escapeCell(acc.plan ?? "-")],
		["Status", acc.active ? "● Active" : acc.stored ? "○ Stored" : "○ Live only"],
		["Auth Method", escapeCell(acc.auth_method ?? "-")],
		...(acc.project_id ? [["Project", `\`${escapeCell(acc.project_id)}\``] as [string, string]] : []),
		...(acc.region ? [["Region", `\`${escapeCell(acc.region)}\``] as [string, string]] : []),
		["Access Token", formatTokenStatusMd(acc.expired, acc.expires_at, { stored: acc.stored, active: acc.active })],
		["Added", formatIsoTimestampTag(acc.added_at)],
		["Last Used", formatIsoTimestampTag(acc.last_used_at)],
		["5h Quota", formatUsageCell(acc.usage?.five_hour?.remaining_percent)],
		["Weekly Quota", formatUsageCell(acc.usage?.weekly?.remaining_percent)],
	];

	const actionChips: RichBtnSpec[] = [
		{ text: "⇄ Switch Here", data: `acc:sw:${idx}:${epoch}`, style: "primary" },
		{ text: "View Quotas", data: `acc:u:${idx}:${epoch}` },
		{ text: acc.alias ? "Rename Alias" : "Set Alias", data: `acc:als:${idx}:${epoch}` },
		...(acc.alias ? [{ text: "Remove Alias", data: `acc:alc:${idx}:${epoch}` }] : []),
		{ text: "Export JSON", data: `acc:exp:${idx}:${epoch}` },
		{ text: "Delete Account", data: `acc:rmc:${idx}:${epoch}`, style: "danger" },
	];

	const md = [
		`## ${acc.active ? "●" : "○"} ${escapeCell(accountLabel(acc))}`,
		...(opts?.banner ? ["", makeBannerAside(opts.banner)] : []),
		"",
		"| Field | Value |",
		"|:------|:------|",
		...tableRows.map(([k, v]) => `| **${k}** | ${v} |`),
		"",
		`<footer>${sanitizeFooterText(`Account #${acc.number || idx + 1} · switch target ==${getChatTarget(key)}==`)}</footer>`,
		"",
		renderInlineButtons(actionChips),
		"",
		renderButtonRows([
			{
				align: "center",
				buttons: [
					{ text: "← Edit List", data: "acc:manage:0", style: "link" },
					{ text: "← Accounts", data: "acc:home", style: "link" },
				],
			},
		]),
	].join("\n");
	return { md };
}

function buildAccountRemoveConfirmView(
	acc: AgyAuthAccountSummary,
	idx: number,
	epoch: number,
): { md: string } {
	const label = escapeHtml(accountLabel(acc));
	const activeNote = acc.active
		? " Because this is the <b>active</b> account, <b>Remove + Logout</b> will also sign out the live CLI/desktop session."
		: "";
	const btnRow1: RichBtnSpec[] = [
		{ text: "Delete Saved", data: `acc:rm:${idx}:${epoch}`, style: "danger" },
		...(acc.active
			? [{ text: "Delete + Sign Out", data: `acc:rml:${idx}:${epoch}`, style: "danger" as const }]
			: []),
	];

	const md = [
		"### ⚠\uFE0E Confirm Account Deletion",
		"",
		`<aside>Delete saved snapshot for <b>${label}</b>?${activeNote}</aside>`,
		"",
		"- **Delete Saved**: removes only the saved copy in `agy-auth`.",
		...(acc.active ? ["- **Delete + Sign Out**: also signs out the active live `agy` session."] : []),
		"",
		"<footer>Destructive action · ==cannot be undone==</footer>",
		"",
		renderButtonRows([
			btnRow1,
			[{ text: "Cancel", data: `acc:dt:${idx}:${epoch}` }],
		]),
	].join("\n");
	return { md };
}

/** Build health, runtime, and redacted storage path diagnostics card. */
export async function buildAccountStatusView(
	deps: BotDeps,
	_chatId: number,
	_threadId?: number,
	opts?: { status?: AgyAuthStatusResult; paths?: AgyAuthPathResult; banner?: string },
): Promise<{ md: string }> {
	const runner = getRunnerOpts(deps);
	const [status, paths] =
		opts?.status && opts?.paths
			? [opts.status, opts.paths]
			: await Promise.all([
					opts?.status ?? agyAuthStatus(runner),
					opts?.paths ?? agyAuthPath(runner),
				]);

	const cur = status.current;
	const liveLabel = cur?.alias
		? `${cur.alias} (${cur.email ?? ""})`
		: cur?.email || cur?.account_id || "none";
	const expiry = formatTokenStatusHtml(cur?.expired, cur?.expires_at, cur?.expires_in, {
		stored: cur?.stored,
		hasRefresh: cur?.has_refresh,
		active: true,
	});
	const keyringState =
		status.keyring_available === undefined
			? "-"
			: status.keyring_available
				? `✓ available${status.keyring_service ? ` (${escapeCell(status.keyring_service)})` : ""}`
				: "✗ unavailable";

	const healthRows: Array<[string, string]> = [
		["Live Account", `\`${escapeCell(liveLabel)}\``],
		["Slot", `\`${escapeCell(status.slot ?? paths.slot ?? "-")}\``],
		["Mirror", `\`${escapeCell(status.mirror ?? "-")}\``],
		["Keyring", keyringState],
		["Access Token", expiry],
		["Stored Count", String(status.stored_accounts ?? 0)],
		["Running agy", String(status.running_agy ?? 0)],
		["Desktop Running", status.desktop_running ? "● yes" : "○ no"],
		["ACP Process", deps.acp.pid ? `PID \`${deps.acp.pid}\`` : "standby"],
	];

	// Never expose encryption key values or key paths.
	const pathItems: string[] = [];
	const pushPath = (label: string, value: string | undefined) => {
		if (value) pathItems.push(`- **${label}**: \`${escapeCell(value)}\``);
	};
	pushPath("Accounts dir", paths.accounts_dir ?? status.accounts_dir);
	pushPath("Registry", paths.registry_file ?? status.registry_file ?? paths.registry ?? status.registry);
	pushPath("CLI token", paths.agy_token_file ?? status.token_file);
	pushPath("Desktop config", paths.desktop_config ?? status.desktop_config);
	pushPath("Desktop data", paths.desktop_data ?? status.desktop_data);
	pushPath("Desktop token", paths.desktop_token_file ?? status.desktop_token_file);
	if (paths.session_flag ?? status.session_flag) {
		pathItems.push(`- **Session flag**: \`${escapeCell(paths.session_flag ?? status.session_flag ?? "")}\``);
	}
	if (paths.keyring_user ?? status.keyring_user) {
		pathItems.push(`- **Keyring user**: \`${escapeCell(paths.keyring_user ?? status.keyring_user ?? "")}\``);
	}
	if (paths.encryption_key) {
		pathItems.push("- **Encryption key**: _configured (hidden)_");
	}

	const detailsBlock =
		pathItems.length > 0
			? ["<details><summary>≡ Storage Paths</summary>", "", ...pathItems, "", "</details>"].join("\n")
			: "";

	const md = [
		"## ℹ\uFE0E Account Health & Status",
		...(opts?.banner ? ["", makeBannerAside(opts.banner)] : []),
		"",
		"| Check | State |",
		"|:------|:------|",
		...healthRows.map(([k, v]) => `| **${k}** | ${v} |`),
		...(detailsBlock ? ["", detailsBlock] : []),
		"",
		"<footer>Sensitive key contents and paths are ==never displayed==</footer>",
		"",
		renderInlineButtons([
			{ text: "Check Update", data: "acc:ver", style: "primary" },
			{ text: "↻ Restart ACP", data: "acc:rst" },
		]),
		"",
		renderButtonRows([
			{
				align: "center",
				buttons: [{ text: "← Accounts", data: "acc:home", style: "link" }],
			},
		]),
	].join("\n");
	return { md };
}

/** Build target selector, live refresh interval presets, and maintenance tools card. */
export async function buildAccountToolsView(
	deps: BotDeps,
	chatId: number,
	threadId?: number,
	opts?: { liveIntervalSeconds?: number; banner?: string },
): Promise<{ md: string }> {
	const key = chatKey(chatId, threadId);
	const target = getChatTarget(key);

	let liveInterval = opts?.liveIntervalSeconds;
	const intervalKey = runnerCacheKey(getRunnerOpts(deps));
	if (liveInterval !== undefined) {
		setBounded(globalLiveIntervalCache, intervalKey, { value: liveInterval, expiresAt: Date.now() + LIVE_INTERVAL_CACHE_MS }, 16);
	} else {
		const cachedInterval = globalLiveIntervalCache.get(intervalKey);
		if (cachedInterval && cachedInterval.expiresAt > Date.now()) {
			liveInterval = cachedInterval.value;
		} else {
			try {
				const cfg = await agyAuthConfigLive(getRunnerOpts(deps));
				liveInterval = cfg.live_interval_seconds;
				setBounded(globalLiveIntervalCache, intervalKey, { value: liveInterval, expiresAt: Date.now() + LIVE_INTERVAL_CACHE_MS }, 16);
			} catch (err) {
				if (err instanceof AgyAuthError && err.notInstalled) return buildAccountMissingView();
			}
		}
	}

	const targets: readonly AgyAuthTarget[] = ["all", "cli", "desktop"];
	const targetRow: RichBtnSpec[] = targets.map((t) => ({
		text: t === target ? `● ${t}` : t,
		data: `acc:tgt:${t}`,
		...(t === target ? { style: "primary" as const } : {}),
	}));

	const intervalRow: RichBtnSpec[] = CONFIG_INTERVAL_PRESETS.map((sec) => ({
		text: liveInterval === sec ? `● ${sec}s` : `${sec}s`,
		data: `acc:cfg:${sec}`,
	}));

	const md = [
		"## ⌘ Account Tools & Settings",
		...(opts?.banner ? ["", makeBannerAside(opts.banner)] : []),
		"",
		`<aside>Switch target: <code>${escapeHtml(target)}</code> · Live refresh: <b>${liveInterval !== undefined ? `${liveInterval}s` : "unknown"}</b></aside>`,
		"",
		"- **Switch Target**: controls whether switches update `all`, `cli`, or `desktop`.",
		"- **Live Interval**: refresh cadence for `agy-auth` live view (`5–3600s`).",
		"- **Export**: sends credential JSON via temp `0700` dir, deleted immediately after upload.",
		"",
		"<footer>Use ==Clean Dry-Run== first before pruning backups or rebuilding registry</footer>",
		"",
		renderButtonRows([{ buttons: targetRow, preserve: true }]),
		"",
		renderInlineButtons(intervalRow),
		"",
		renderInlineButtons([
			{ text: "Clean Backups", data: "acc:clnd" },
			{ text: "Rebuild Index", data: "acc:prgc", style: "danger" },
			{ text: "Import JSON", data: "acc:imp" },
			{ text: "Export All", data: "acc:exp_all" },
			{ text: "Check Update", data: "acc:ver" },
			{ text: "↻ Restart ACP", data: "acc:rst" },
		]),
		"",
		renderButtonRows([
			{
				align: "center",
				buttons: [{ text: "← Accounts", data: "acc:home", style: "link" }],
			},
		]),
	].join("\n");
	return { md };
}

function buildAccountCleanView(result: AgyAuthCleanResult): { md: string } {
	const total = result.backups.length + result.snapshots.length;
	const actionWord = result.dry_run ? "would be pruned" : "pruned";
	const details: string[] = [];
	if (result.backups.length > 0) {
		details.push(`- **Backups (${result.backups.length})**: ${result.backups.slice(0, 10).map((p) => `\`${escapeCell(p)}\``).join(", ")}`);
	}
	if (result.snapshots.length > 0) {
		details.push(`- **Snapshots (${result.snapshots.length})**: ${result.snapshots.slice(0, 10).map((p) => `\`${escapeCell(p)}\``).join(", ")}`);
	}

	const btnRows: RichBtnSpec[][] = [
		[
			...(result.dry_run && total > 0
				? [{ text: "Delete Stale", data: "acc:clnr", style: "danger" as const }]
				: []),
			{ text: "← Settings", data: "acc:tools" },
			{ text: "← Accounts", data: "acc:home" },
		],
	];

	const md = [
		result.dry_run ? "### ⌘ Clean Preview (Dry-Run)" : "### ✓ Clean Complete",
		"",
		`<aside><b>${result.backups.length}</b> backup(s) and <b>${result.snapshots.length}</b> orphan snapshot(s) ${actionWord}.</aside>`,
		...(details.length > 0
			? ["", "<details><summary>≡ Paths</summary>", "", ...details, "", "</details>"]
			: []),
		"",
		`<footer>${result.preserved ? "Active credentials preserved" : "Cleanup finished"} · ==${total} item${total === 1 ? "" : "s"}==</footer>`,
		"",
		renderButtonRows(btnRows),
	].join("\n");
	return { md };
}

function buildPurgeConfirmView(): { md: string } {
	const md = [
		"### ⚠\uFE0E Confirm Registry Rebuild",
		"",
		"<aside>Running <b>import --purge</b> rebuilds the <code>agy-auth</code> registry from stored credential snapshots and removes stale entries.</aside>",
		"",
		"<footer>Destructive rebuild · ==review backup status first==</footer>",
		"",
		renderButtonRows([
			[
				{ text: "Confirm Rebuild", data: "acc:prgr", style: "danger" },
				{ text: "Cancel", data: "acc:tools" },
			],
		]),
	].join("\n");
	return { md };
}

function buildVersionView(ver: AgyAuthVersionResult): { md: string } {
	const current = ver.current ?? ver.version ?? "unknown";
	const latest = ver.latest ?? "unknown";
	const state =
		ver.update_available === true
			? `⚠\uFE0E Update available (${escapeHtml(latest)})`
			: ver.update_available === false
				? "✓ Up to date"
				: "Installed";
	const md = [
		"### ℹ\uFE0E agy-auth Version",
		"",
		`<aside>${state} · Current: <code>${escapeHtml(current)}</code> · Latest: <code>${escapeHtml(latest)}</code></aside>`,
		...(ver.update_available
			? ["", "```bash", "bun add -g @fikrilal/agy-auth@latest", "```"]
			: []),
		"",
		`<footer>Checked ==${sanitizeFooterText(ver.checked_at ?? "now")}==</footer>`,
		"",
		renderButtonRows([
			...(ver.update_available
				? [[{ text: "⌘ Copy Update", type: "copy_text" as const, copyText: "bun add -g @fikrilal/agy-auth@latest", style: "primary" as const }]]
				: []),
			[
				{ text: "← Status", data: "acc:status" },
				{ text: "← Accounts", data: "acc:home" },
			],
		]),
	].join("\n");
	return { md };
}

async function sendPromptCard(
	ctx: Context,
	md: string,
	editMsgId?: number,
): Promise<number | undefined> {
	if (editMsgId) {
		await dispatchRichEdit(ctx, editMsgId, md, { noCollapse: true });
		return editMsgId;
	}
	const sent = await dispatchRichReply(ctx, md, { noCollapse: true });
	return sent?.message_id;
}

async function exportAccountsToTelegram(
	ctx: Context,
	deps: BotDeps,
	chatId: number,
	threadId: number | undefined,
	queries?: readonly string[],
): Promise<number> {
	const tmpDir = await mkdtemp(join(tmpdir(), "agy-auth-export-"));
	await chmod(tmpDir, 0o700);
	try {
		await agyAuthExport({ ...getRunnerOpts(deps), dir: tmpDir, queries });
		const entries = (await readdir(tmpDir)).sort();
		let sentCount = 0;
		for (const entry of entries) {
			const full = join(tmpDir, entry);
			const st = await stat(full);
			if (!st.isFile()) continue;
			await sendLocalFileToTelegram(ctx.api, {
				chatId,
				threadId,
				cwd: tmpDir,
				path: full,
				kind: "document",
				fileName: entry,
				caption: "⚠\uFE0E Plaintext credentials export — delete this message and file after use.",
				apiRoot: deps.config.telegramApiRoot,
			});
			sentCount++;
		}
		return sentCount;
	} finally {
		await rm(tmpDir, { recursive: true, force: true }).catch(() => {});
	}
}

async function switchToPreviousAccount(
	deps: BotDeps,
	chatId: number,
	threadId: number | undefined,
	userId?: number,
): Promise<{ banner: string; showRestartBtn: boolean }> {
	const key = chatKey(chatId, threadId);
	const list = await agyAuthList({ ...getRunnerOpts(deps), noUsage: true });
	const active = list.current ?? list.accounts.find((a) => a.active);
	const preferredId = lastActiveIdByChat.get(key);
	let targetAcc =
		preferredId && preferredId !== active?.id
			? list.accounts.find((a) => a.id === preferredId && !a.active)
			: undefined;
	if (!targetAcc) {
		targetAcc = [...list.accounts]
			.filter((a) => !a.active && a.stored)
			.sort((a, b) => Date.parse(b.last_used_at ?? "0") - Date.parse(a.last_used_at ?? "0"))[0];
	}
	if (!targetAcc) {
		return { banner: "ℹ\uFE0E No other stored account available to switch back to.", showRestartBtn: false };
	}
	const prevActiveId = active?.id;
	await agyAuthSwitch(targetAcc.id, { ...getRunnerOpts(deps), target: getChatTarget(key) });
	rememberLastActive(key, prevActiveId);
	const restart = await maybeRestartAcpAfterAuthChange(deps, chatId, userId);
	return {
		banner: `✓ Switched to ${accountLabel(targetAcc)} · ${restart.message}`,
		showRestartBtn: restart.busy,
	};
}

async function startInteractiveLoginFlow(
	ctx: Context,
	deps: BotDeps,
	chatId: number,
	threadId: number | undefined,
	userId: number,
	alias?: string,
	editMsgId?: number,
): Promise<void> {
	const inputKey = getInputKey(chatId, threadId, userId);
	clearPendingInput(inputKey);
	const session = await startAgyAuthLogin({
		...getRunnerOpts(deps),
		alias,
		agyBin: deps.config.agyBin,
	});
	const view = buildAccountLoginView(session.authUrl, alias);
	const promptMsgId = await sendPromptCard(ctx, view.md, editMsgId);
	setPendingInput(inputKey, {
		kind: "login",
		session,
		alias,
		promptMsgId,
		createdAt: Date.now(),
	});
}

function buildAliasPromptView(label: string): { md: string } {
	return {
		md: [
			"### ✎ Set Account Alias",
			"",
			`<aside>Send the new alias for <b>${escapeHtml(label)}</b> as your next message (single line, max 40 chars).</aside>`,
			"",
			"<footer>Scoped strictly to your user · send ==/cancel== to abort</footer>",
			"",
			renderButtonRows([[{ text: "✗ Cancel", data: "acc:cancel_input", style: "danger" }]]),
		].join("\n"),
	};
}

function buildImportPromptView(): { md: string } {
	return {
		md: [
			"### ⌘ Import Credentials",
			"",
			"<aside>Send the path to a credential JSON file or directory as your next message (<code>~</code> supported).</aside>",
			"",
			"<footer>Scoped strictly to your user · send ==/cancel== to abort</footer>",
			"",
			renderButtonRows([[{ text: "✗ Cancel", data: "acc:cancel_input", style: "danger" }]]),
		].join("\n"),
	};
}

/**
 * Intercept the next text message from the exact `(chatId, threadId, userId)`
 * if they have an active OAuth login, alias edit, or import path prompt.
 */
export async function tryCaptureAccountInput(
	ctx: Context,
	deps: BotDeps,
	rawText: string,
): Promise<boolean> {
	const chatId = ctx.chat?.id;
	const userId = ctx.from?.id;
	if (!chatId || !userId) return false;
	const threadId = getThreadId(ctx);
	const inputKey = getInputKey(chatId, threadId, userId);
	const pending = pendingAccountInputs.get(inputKey);
	if (!pending) return false;

	if (Date.now() - pending.createdAt > PENDING_INPUT_TTL_MS) {
		clearPendingInput(inputKey);
		return false;
	}

	const text = rawText.trim();
	if (!text) return false;

	if (/^\/cancel(?:@\S+)?$/i.test(text)) {
		clearPendingInput(inputKey);
		try {
			const dash = await buildAccountDashboardView(deps, chatId, threadId, {
				banner: "ℹ\uFE0E Pending account action cancelled.",
			});
			await dispatchRichReply(ctx, dash.md, { noCollapse: true, replyToCaller: true });
		} catch (err) {
			await dispatchRichReply(ctx, formatAgyAuthErrorCard(err).md, { noCollapse: true, replyToCaller: true });
		}
		return true;
	}

	// Remove before awaiting so rapid duplicate messages cannot double-submit.
	pendingAccountInputs.delete(inputKey);

	try {
		if (pending.kind === "login") {
			await pending.session.submitCode(text);
			const restart = await maybeRestartAcpAfterAuthChange(deps, chatId, userId);
			const dash = await buildAccountDashboardView(deps, chatId, threadId, {
				banner: `✓ Google account added${pending.alias ? ` (${pending.alias})` : ""} · ${restart.message}`,
				showRestartBtn: restart.busy,
			});
			await dispatchRichReply(ctx, dash.md, { noCollapse: true, replyToCaller: true });
			return true;
		}
		if (pending.kind === "alias") {
			const alias = text.replace(/[\r\n]+/g, " ").trim().slice(0, 40);
			if (!alias) {
				await dispatchRichReply(ctx, makeBannerAside("⚠\uFE0E Alias cannot be empty."), { noCollapse: true });
				return true;
			}
			await agyAuthAliasSet(pending.accountId, alias, getRunnerOpts(deps));
			invalidateAgyAuthCaches();
			const view = await buildAccountDetailView(deps, chatId, threadId, pending.accountId, {
				banner: `✓ Alias updated to "${alias}"`,
			});
			await dispatchRichReply(ctx, view.md, { noCollapse: true, replyToCaller: true });
			return true;
		}
		if (pending.kind === "import") {
			const targetPath = expandHome(text);
			await agyAuthImport({ ...getRunnerOpts(deps), path: targetPath });
			invalidateAgyAuthCaches();
			const dash = await buildAccountDashboardView(deps, chatId, threadId, {
				banner: `✓ Imported credentials from ${targetPath}`,
			});
			await dispatchRichReply(ctx, dash.md, { noCollapse: true, replyToCaller: true });
			return true;
		}
	} catch (err) {
		if (pending.kind === "login") {
			pending.session.cancel();
		}
		await dispatchRichReply(ctx, formatAgyAuthErrorCard(err).md, { noCollapse: true, replyToCaller: true });
		return true;
	}
	return false;
}

/** Handle `/account` (`/accounts`, `/acc`) command and all subcommands. */
export async function handleAccountCommand(ctx: Context, deps: BotDeps): Promise<void> {
	const chatId = ctx.chat?.id;
	const userId = ctx.from?.id;
	if (!chatId || !userId) return;
	const threadId = getThreadId(ctx);
	const key = chatKey(chatId, threadId);
	const parsed = parseAccountSubcommand(getCommandArgs(ctx));

	try {
		switch (parsed.kind) {
			case "list": {
				const fast = await resolveAccountListFast(getRunnerOpts(deps), { allowFastPartial: true });
				const dash = await buildAccountDashboardView(deps, chatId, threadId, {
					listResult: fast.list,
					syncing: fast.syncing,
				});
				const sent = await dispatchRichReply(ctx, dash.md, { noCollapse: true });
				if (fast.syncing && fast.refreshPromise && sent?.message_id) {
					const sentMsgId = sent.message_id;
					void fast.refreshPromise
						.then(async (freshList) => {
							const updated = await buildAccountDashboardView(deps, chatId, threadId, {
								listResult: freshList,
							});
							if (updated.md !== dash.md) {
								await dispatchRichEdit(ctx, sentMsgId, updated.md, { noCollapse: true }).catch(() => {});
							}
						})
						.catch(() => {});
				}
				return;
			}
			case "help": {
				await dispatchRichReply(ctx, buildAccountHelpView(parsed.error).md, { noCollapse: true });
				return;
			}
			case "switch": {
				const listBefore = await agyAuthList({ ...getRunnerOpts(deps), noUsage: true });
				const prevActiveId = (listBefore.current ?? listBefore.accounts.find((a) => a.active))?.id;
				await agyAuthSwitch(parsed.query, {
					...getRunnerOpts(deps),
					target: parsed.target ?? getChatTarget(key),
				});
				rememberLastActive(key, prevActiveId);
				const restart = await maybeRestartAcpAfterAuthChange(deps, chatId, userId);
				const dash = await buildAccountDashboardView(deps, chatId, threadId, {
					banner: `✓ Switched to ${parsed.query} · ${restart.message}`,
					showRestartBtn: restart.busy,
				});
				await dispatchRichReply(ctx, dash.md, { noCollapse: true });
				return;
			}
			case "rotate": {
				const listBefore = await agyAuthList({ ...getRunnerOpts(deps), noUsage: true });
				const prevActiveId = (listBefore.current ?? listBefore.accounts.find((a) => a.active))?.id;
				const rotRes = await agyAuthRotate({
					...getRunnerOpts(deps),
					force: parsed.force,
					target: parsed.target ?? getChatTarget(key),
				});
				if (rotRes.data.rotated === false) {
					const dash = await buildAccountDashboardView(deps, chatId, threadId, {
						banner: "ℹ\uFE0E Active account still has healthy 5h quota — tap Force Rotate to switch anyway.",
						showForceRotateBtn: true,
					});
					await dispatchRichReply(ctx, dash.md, { noCollapse: true });
					return;
				}
				rememberLastActive(key, prevActiveId);
				const restart = await maybeRestartAcpAfterAuthChange(deps, chatId, userId);
				const dash = await buildAccountDashboardView(deps, chatId, threadId, {
					banner: `✓ Rotated account · ${restart.message}`,
					showRestartBtn: restart.busy,
				});
				await dispatchRichReply(ctx, dash.md, { noCollapse: true });
				return;
			}
			case "prev": {
				const res = await switchToPreviousAccount(deps, chatId, threadId, userId);
				const dash = await buildAccountDashboardView(deps, chatId, threadId, {
					banner: res.banner,
					showRestartBtn: res.showRestartBtn,
				});
				await dispatchRichReply(ctx, dash.md, { noCollapse: true });
				return;
			}
			case "usage": {
				const view = await buildAccountUsageView(deps, chatId, threadId, parsed.query);
				await dispatchRichReply(ctx, view.md, { noCollapse: true });
				return;
			}
			case "login": {
				await startInteractiveLoginFlow(ctx, deps, chatId, threadId, userId, parsed.alias);
				return;
			}
			case "add": {
				const addRes = await agyAuthAdd({
					...getRunnerOpts(deps),
					alias: parsed.alias,
					target: parsed.target ?? getChatTarget(key),
				});
				invalidateAgyAuthCaches();
				const addedAcct =
					addRes.data.account && typeof addRes.data.account === "object"
						? (addRes.data.account as Record<string, unknown>)
						: undefined;
				const addedEmail = typeof addedAcct?.email === "string" ? addedAcct.email : "active account";
				const created = addRes.data.created !== false;
				const dash = await buildAccountDashboardView(deps, chatId, threadId, {
					banner: created
						? `✓ Saved ${addedEmail}${parsed.alias ? ` as "${parsed.alias}"` : ""}`
						: `✓ Refreshed saved snapshot for ${addedEmail} (already saved)`,
				});
				await dispatchRichReply(ctx, dash.md, { noCollapse: true });
				return;
			}
			case "remove": {
				const res = await resolveAccountRef(deps, parsed.query);
				const targetQuery = res?.account.id || parsed.query;
				await agyAuthRemove([targetQuery], { ...getRunnerOpts(deps), logout: parsed.logout });
				invalidateAgyAuthCaches();
				let banner = `✓ Removed ${res ? accountLabel(res.account) : parsed.query}`;
				let showRestartBtn = false;
				if (parsed.logout) {
					const restart = await maybeRestartAcpAfterAuthChange(deps, chatId, userId);
					banner += ` (logged out) · ${restart.message}`;
					showRestartBtn = restart.busy;
				}
				const dash = await buildAccountDashboardView(deps, chatId, threadId, {
					banner,
					showRestartBtn,
				});
				await dispatchRichReply(ctx, dash.md, { noCollapse: true });
				return;
			}
			case "alias_list": {
				const aliases = await agyAuthAliasList(getRunnerOpts(deps));
				const rows = aliases.map(
					(a) => `| ${a.number} | \`${escapeCell(a.alias ?? "")}\` | \`${escapeCell(a.email)}\` |`,
				);
				const body =
					rows.length > 0
						? ["| # | Alias | Email |", "|--:|:------|:------|", ...rows].join("\n")
						: "_No aliases configured yet._";
				await dispatchRichReply(
					ctx,
					[
						"### ✎ Account Aliases",
						"",
						body,
						"",
						"<footer>Set via ==/account alias set &lt;query&gt; &lt;name&gt;==</footer>",
						"",
						renderButtonRows([[{ text: "← Accounts", data: "acc:home", style: "primary" }]]),
					].join("\n"),
					{ noCollapse: true },
				);
				return;
			}
			case "alias_set": {
				await agyAuthAliasSet(parsed.query, parsed.alias, getRunnerOpts(deps));
				invalidateAgyAuthCaches();
				const view = await buildAccountDetailView(deps, chatId, threadId, parsed.query, {
					banner: `✓ Alias set to "${parsed.alias}"`,
				});
				await dispatchRichReply(ctx, view.md, { noCollapse: true });
				return;
			}
			case "alias_clear": {
				await agyAuthAliasClear(parsed.query, getRunnerOpts(deps));
				invalidateAgyAuthCaches();
				const view = await buildAccountDetailView(deps, chatId, threadId, parsed.query, {
					banner: "✓ Alias cleared",
				});
				await dispatchRichReply(ctx, view.md, { noCollapse: true });
				return;
			}
			case "status":
			case "path": {
				const view = await buildAccountStatusView(deps, chatId, threadId);
				await dispatchRichReply(ctx, view.md, { noCollapse: true });
				return;
			}
			case "clean": {
				const res = await agyAuthClean({ ...getRunnerOpts(deps), dryRun: parsed.dryRun });
				await dispatchRichReply(ctx, buildAccountCleanView(res).md, { noCollapse: true });
				return;
			}
			case "config_show": {
				const view = await buildAccountToolsView(deps, chatId, threadId);
				await dispatchRichReply(ctx, view.md, { noCollapse: true });
				return;
			}
			case "config_target": {
				setChatTarget(key, parsed.target);
				const view = await buildAccountToolsView(deps, chatId, threadId, {
					banner: `✓ Default switch target set to ${parsed.target}`,
				});
				await dispatchRichReply(ctx, view.md, { noCollapse: true });
				return;
			}
			case "config_live": {
				const cfg = await agyAuthConfigLive({
					...getRunnerOpts(deps),
					...(parsed.interval !== undefined ? { interval: parsed.interval } : {}),
				});
				const view = await buildAccountToolsView(deps, chatId, threadId, {
					liveIntervalSeconds: cfg.live_interval_seconds,
					banner:
						parsed.interval !== undefined
							? `✓ Live refresh interval set to ${cfg.live_interval_seconds}s`
							: undefined,
				});
				await dispatchRichReply(ctx, view.md, { noCollapse: true });
				return;
			}
			case "import": {
				await agyAuthImport({
					...getRunnerOpts(deps),
					...(parsed.path ? { path: expandHome(parsed.path) } : {}),
					purge: parsed.purge,
					activate: parsed.activate,
					alias: parsed.alias,
				});
				let banner = parsed.purge
					? "✓ Rebuilt account registry (--purge)"
					: `✓ Imported credentials from ${parsed.path}`;
				let showRestartBtn = false;
				if (parsed.activate) {
					const restart = await maybeRestartAcpAfterAuthChange(deps, chatId, userId);
					banner += ` · ${restart.message}`;
					showRestartBtn = restart.busy;
				}
				const dash = await buildAccountDashboardView(deps, chatId, threadId, {
					banner,
					showRestartBtn,
				});
				await dispatchRichReply(ctx, dash.md, { noCollapse: true });
				return;
			}
			case "export": {
				const count = await exportAccountsToTelegram(
					ctx,
					deps,
					chatId,
					threadId,
					parsed.queries.length > 0 ? parsed.queries : undefined,
				);
				await dispatchRichReply(
					ctx,
					[
						"### ✓ Credentials Exported",
						"",
						`<aside>Sent <b>${count}</b> JSON file(s). Temporary export directory was wiped immediately. Delete these files and messages after use.</aside>`,
						"",
						renderButtonRows([[{ text: "← Accounts", data: "acc:home", style: "primary" }]]),
					].join("\n"),
					{ noCollapse: true },
				);
				return;
			}
			case "version": {
				const ver = await agyAuthVersion({ ...getRunnerOpts(deps), check: parsed.check });
				await dispatchRichReply(ctx, buildVersionView(ver).md, { noCollapse: true });
				return;
			}
			case "restart": {
				const restart = await maybeRestartAcpAfterAuthChange(deps, chatId, userId);
				const dash = await buildAccountDashboardView(deps, chatId, threadId, {
					banner: restart.message,
					showRestartBtn: restart.busy,
				});
				await dispatchRichReply(ctx, dash.md, { noCollapse: true });
				return;
			}
		}
	} catch (err) {
		await dispatchRichReply(ctx, formatAgyAuthErrorCard(err).md, {
			noCollapse: true,
			replyToCaller: true,
		});
	}
}

/** Handle `menu:account` and all `acc:*` inline callback buttons. */
export async function handleAccountCallback(
	ctx: Context,
	deps: BotDeps,
	data: string,
	msgId: number,
): Promise<void> {
	const chatId = ctx.chat?.id ?? ctx.callbackQuery?.message?.chat.id;
	const userId = ctx.from?.id;
	if (!chatId) return;
	const threadId = normalizeThreadId(ctx.callbackQuery?.message);
	const key = chatKey(chatId, threadId);

	const ack = (text?: string, showAlert = false) =>
		ctx.answerCallbackQuery(text ? { text, show_alert: showAlert } : undefined).catch(() => {});

	const editView = (md: string) => dispatchRichEdit(ctx, msgId, md, { noCollapse: true });

	try {
		if (data === "acc:noop") {
			await ack();
			return;
		}
		if (data === "menu:account" || data === "acc:home" || data === "acc:refresh") {
			const isExplicitRefresh = data === "acc:refresh";
			const ackP = ack(isExplicitRefresh ? "Refreshing accounts..." : undefined);
			const fast = await resolveAccountListFast(getRunnerOpts(deps), {
				forceRefresh: isExplicitRefresh,
				allowFastPartial: !isExplicitRefresh,
			});
			const view = await buildAccountDashboardView(deps, chatId, threadId, {
				listResult: fast.list,
				syncing: fast.syncing,
			});
			await Promise.all([ackP, editView(view.md)]);
			if (fast.syncing && fast.refreshPromise) {
				void fast.refreshPromise
					.then(async (freshList) => {
						const updated = await buildAccountDashboardView(deps, chatId, threadId, {
							listResult: freshList,
						});
						if (updated.md !== view.md) {
							await editView(updated.md).catch(() => {});
						}
					})
					.catch(() => {});
			}
			return;
		}
		if (data.startsWith("acc:pg:")) {
			const page = Number(data.slice("acc:pg:".length)) || 0;
			const ackP = ack();
			const view = await buildAccountDashboardView(deps, chatId, threadId, { page, reuseCache: true });
			await Promise.all([ackP, editView(view.md)]);
			return;
		}
		if (data === "acc:rot" || data === "acc:rotf") {
			const force = data === "acc:rotf";
			await ack(force ? "Force rotating account..." : "Checking quotas...");
			const listBefore = await agyAuthList({ ...getRunnerOpts(deps), noUsage: true });
			const prevActiveId = (listBefore.current ?? listBefore.accounts.find((a) => a.active))?.id;
			const rotRes = await agyAuthRotate({
				...getRunnerOpts(deps),
				target: getChatTarget(key),
				force,
			});
			if (rotRes.data.rotated === false) {
				const view = await buildAccountDashboardView(deps, chatId, threadId, {
					banner: "ℹ\uFE0E Active account still has healthy 5h quota — tap Force Rotate to switch anyway.",
					showForceRotateBtn: true,
				});
				await editView(view.md);
				return;
			}
			rememberLastActive(key, prevActiveId);
			const restart = await maybeRestartAcpAfterAuthChange(deps, chatId, userId);
			const view = await buildAccountDashboardView(deps, chatId, threadId, {
				banner: `✓ Rotated to next available pool · ${restart.message}`,
				showRestartBtn: restart.busy,
			});
			await editView(view.md);
			return;
		}
		if (data === "acc:prev") {
			await ack("Switching to previous...");
			const res = await switchToPreviousAccount(deps, chatId, threadId, userId);
			const view = await buildAccountDashboardView(deps, chatId, threadId, {
				banner: res.banner,
				showRestartBtn: res.showRestartBtn,
			});
			await editView(view.md);
			return;
		}
		if (data === "acc:usage" || data === "acc:usage:refresh") {
			const force = data === "acc:usage:refresh";
			const ackP = ack(force ? "Refreshing quotas..." : undefined);
			const view = await buildAccountUsageView(deps, chatId, threadId, undefined, { forceRefresh: force });
			await Promise.all([ackP, editView(view.md)]);
			return;
		}
		if (data === "acc:login") {
			if (!userId) {
				await ack("Cannot identify user", true);
				return;
			}
			await ack("Starting Google OAuth...");
			await startInteractiveLoginFlow(ctx, deps, chatId, threadId, userId, undefined, msgId);
			return;
		}
		if (data === "acc:add") {
			await ack("Saving active account...");
			const addRes = await agyAuthAdd({ ...getRunnerOpts(deps), target: getChatTarget(key) });
			invalidateAgyAuthCaches();
			const addedAcct =
				addRes.data.account && typeof addRes.data.account === "object"
					? (addRes.data.account as Record<string, unknown>)
					: undefined;
			const addedEmail = typeof addedAcct?.email === "string" ? addedAcct.email : "active account";
			const created = addRes.data.created !== false;
			const view = await buildAccountDashboardView(deps, chatId, threadId, {
				banner: created
					? `✓ Saved ${addedEmail} to accounts`
					: `✓ Refreshed saved snapshot for ${addedEmail} (already saved)`,
			});
			await editView(view.md);
			return;
		}
		if (data.startsWith("acc:manage:")) {
			const page = Number(data.slice("acc:manage:".length)) || 0;
			const ackP = ack();
			const view = await buildAccountManageView(deps, chatId, threadId, page);
			await Promise.all([ackP, editView(view.md)]);
			return;
		}
		if (data === "acc:status") {
			const ackP = ack();
			const view = await buildAccountStatusView(deps, chatId, threadId);
			await Promise.all([ackP, editView(view.md)]);
			return;
		}
		if (data === "acc:tools") {
			const ackP = ack();
			const view = await buildAccountToolsView(deps, chatId, threadId);
			await Promise.all([ackP, editView(view.md)]);
			return;
		}
		if (data.startsWith("acc:tgt:")) {
			const target = data.slice("acc:tgt:".length);
			if (!isAgyAuthTarget(target)) {
				await ack("Invalid target", true);
				return;
			}
			setChatTarget(key, target);
			const ackP = ack(`Target: ${target}`);
			const view = await buildAccountToolsView(deps, chatId, threadId, {
				banner: `✓ Default switch target set to ${target}`,
			});
			await Promise.all([ackP, editView(view.md)]);
			return;
		}
		if (data.startsWith("acc:cfg:")) {
			const sec = Number(data.slice("acc:cfg:".length));
			if (!Number.isInteger(sec) || sec < 5 || sec > 3600) {
				await ack("Invalid interval", true);
				return;
			}
			await ack(`Setting live interval to ${sec}s...`);
			const cfg = await agyAuthConfigLive({ ...getRunnerOpts(deps), interval: sec });
			const view = await buildAccountToolsView(deps, chatId, threadId, {
				liveIntervalSeconds: cfg.live_interval_seconds,
				banner: `✓ Live refresh interval updated to ${cfg.live_interval_seconds}s`,
			});
			await editView(view.md);
			return;
		}
		if (data === "acc:clnd") {
			const ackP = ack("Scanning...");
			const res = await agyAuthClean({ ...getRunnerOpts(deps), dryRun: true });
			await Promise.all([ackP, editView(buildAccountCleanView(res).md)]);
			return;
		}
		if (data === "acc:clnr") {
			await ack("Cleaning...");
			const res = await agyAuthClean({ ...getRunnerOpts(deps), dryRun: false });
			await editView(buildAccountCleanView(res).md);
			return;
		}
		if (data === "acc:prgc") {
			await Promise.all([ack(), editView(buildPurgeConfirmView().md)]);
			return;
		}
		if (data === "acc:prgr") {
			await ack("Rebuilding registry...");
			await agyAuthImport({ ...getRunnerOpts(deps), purge: true });
			invalidateAgyAuthCaches();
			const view = await buildAccountDashboardView(deps, chatId, threadId, {
				banner: "✓ Registry rebuilt (--purge)",
			});
			await editView(view.md);
			return;
		}
		if (data === "acc:imp") {
			if (!userId) {
				await ack("Cannot identify user", true);
				return;
			}
			const inputKey = getInputKey(chatId, threadId, userId);
			setPendingInput(inputKey, { kind: "import", promptMsgId: msgId, createdAt: Date.now() });
			await Promise.all([ack(), editView(buildImportPromptView().md)]);
			return;
		}
		if (data === "acc:exp_all") {
			await ack("Exporting credentials...");
			const count = await exportAccountsToTelegram(ctx, deps, chatId, threadId);
			const view = await buildAccountToolsView(deps, chatId, threadId, {
				banner: `✓ Exported ${count} file(s) & wiped temp dir — delete after use`,
			});
			await editView(view.md);
			return;
		}
		if (data === "acc:ver") {
			await ack("Checking version...");
			const ver = await agyAuthVersion({ ...getRunnerOpts(deps), check: true });
			await editView(buildVersionView(ver).md);
			return;
		}
		if (data === "acc:rst") {
			await ack("Restarting ACP...");
			const restart = await maybeRestartAcpAfterAuthChange(deps, chatId, userId);
			const view = await buildAccountDashboardView(deps, chatId, threadId, {
				banner: restart.message,
				showRestartBtn: restart.busy,
			});
			await editView(view.md);
			return;
		}
		if (data === "acc:cancel_input") {
			if (userId) {
				clearPendingInput(getInputKey(chatId, threadId, userId));
			}
			const ackP = ack("Cancelled");
			const view = await buildAccountDashboardView(deps, chatId, threadId, {
				banner: "ℹ\uFE0E Pending input cancelled.",
			});
			await Promise.all([ackP, editView(view.md)]);
			return;
		}

		// Indexed account callbacks: acc:<op>:<idx>:<epoch>
		const parts = data.split(":");
		if (parts.length === 4) {
			const [, op, idxStr, epochStr] = parts;
			const resolved = resolveCachedAccount(key, idxStr ?? "", epochStr ?? "");
			if (!resolved) {
				await ack("List expired — refreshing");
				const view = await buildAccountDashboardView(deps, chatId, threadId, {
					banner: "ℹ\uFE0E Account list refreshed — please tap again.",
				});
				await editView(view.md);
				return;
			}
			const { account, idx, epoch } = resolved;

			if (op === "sw") {
				if (account.active) {
					await ack("Already active");
					const view = await buildAccountDashboardView(deps, chatId, threadId, {
						banner: `✓ ${accountLabel(account)} is already active.`,
						reuseCache: true,
					});
					await editView(view.md);
					return;
				}
				await ack(`Switching to ${clipInlineText(accountLabel(account), 20)}...`);
				const listBefore = await agyAuthList({ ...getRunnerOpts(deps), noUsage: true });
				const prevActiveId = (listBefore.current ?? listBefore.accounts.find((a) => a.active))?.id;
				await agyAuthSwitch(account.id, { ...getRunnerOpts(deps), target: getChatTarget(key) });
				rememberLastActive(key, prevActiveId);
				const restart = await maybeRestartAcpAfterAuthChange(deps, chatId, userId);
				const view = await buildAccountDashboardView(deps, chatId, threadId, {
					banner: `✓ Switched to ${accountLabel(account)} · ${restart.message}`,
					showRestartBtn: restart.busy,
				});
				await editView(view.md);
				return;
			}
			if (op === "dt") {
				const ackP = ack();
				const cachedEntry = accountViewCache.get(key);
				const listResult = cachedEntry
					? {
							accounts: [...cachedEntry.accounts],
							current: cachedEntry.accounts.find((a) => a.active),
						}
					: undefined;
				const view = await buildAccountDetailView(deps, chatId, threadId, account.id, { listResult });
				await Promise.all([ackP, editView(view.md)]);
				return;
			}
			if (op === "u") {
				const ackP = ack("Fetching quota...");
				const view = await buildAccountUsageView(deps, chatId, threadId, account.id);
				await Promise.all([ackP, editView(view.md)]);
				return;
			}
			if (op === "rmc") {
				await Promise.all([ack(), editView(buildAccountRemoveConfirmView(account, idx, epoch).md)]);
				return;
			}
			if (op === "rm" || op === "rml") {
				const logout = op === "rml";
				await ack(logout ? "Removing & logging out..." : "Removing snapshot...");
				await agyAuthRemove([account.id], { ...getRunnerOpts(deps), logout });
				invalidateAgyAuthCaches();
				let banner = `✓ Removed ${accountLabel(account)}`;
				let showRestartBtn = false;
				if (logout) {
					const restart = await maybeRestartAcpAfterAuthChange(deps, chatId, userId);
					banner += ` (logged out) · ${restart.message}`;
					showRestartBtn = restart.busy;
				}
				const view = await buildAccountDashboardView(deps, chatId, threadId, {
					banner,
					showRestartBtn,
				});
				await editView(view.md);
				return;
			}
			if (op === "als") {
				if (!userId) {
					await ack("Cannot identify user", true);
					return;
				}
				const inputKey = getInputKey(chatId, threadId, userId);
				setPendingInput(inputKey, {
					kind: "alias",
					accountId: account.id,
					accountLabel: accountLabel(account),
					idx,
					epoch,
					promptMsgId: msgId,
					createdAt: Date.now(),
				});
				await Promise.all([ack(), editView(buildAliasPromptView(accountLabel(account)).md)]);
				return;
			}
			if (op === "alc") {
				await ack("Clearing alias...");
				await agyAuthAliasClear(account.id, getRunnerOpts(deps));
				invalidateAgyAuthCaches();
				const view = await buildAccountDetailView(deps, chatId, threadId, account.id, {
					banner: "✓ Alias cleared",
				});
				await editView(view.md);
				return;
			}
			if (op === "exp") {
				await ack("Exporting JSON...");
				const count = await exportAccountsToTelegram(ctx, deps, chatId, threadId, [account.id]);
				const view = await buildAccountDetailView(deps, chatId, threadId, account.id, {
					banner: `✓ Exported ${count} file(s) & wiped temp dir — delete after use`,
				});
				await editView(view.md);
				return;
			}
		}

		await ack("Unknown action");
	} catch (err) {
		await ack();
		await editView(formatAgyAuthErrorCard(err).md);
	}
}
