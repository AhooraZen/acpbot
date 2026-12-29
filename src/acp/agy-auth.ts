import { existsSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { cleanErrorMessage } from "../utils/secret-redactor";
import { buildAgyChildEnv } from "./env";

export type AgyAuthTarget = "all" | "cli" | "desktop";

export class AgyAuthError extends Error {
	readonly code: string;
	readonly hint?: string;
	readonly exitCode?: number;
	readonly notInstalled?: boolean;

	constructor(
		message: string,
		opts?: { code?: string; hint?: string; exitCode?: number; notInstalled?: boolean },
	) {
		super(message);
		this.name = "AgyAuthError";
		this.code = opts?.code ?? "agy_auth_error";
		this.hint = opts?.hint;
		this.exitCode = opts?.exitCode;
		this.notInstalled = opts?.notInstalled;
	}
}

export interface AgyAuthUsageWindow {
	readonly remaining_percent: number;
	readonly resets_at?: string;
	readonly group?: string;
}

export interface AgyAuthAccountSummary {
	readonly number: number;
	readonly id: string;
	readonly active: boolean;
	readonly stored: boolean;
	readonly email: string;
	readonly alias?: string;
	readonly auth_method?: string;
	readonly plan?: string;
	readonly project_id?: string;
	readonly region?: string;
	readonly expires_at?: string;
	readonly expired?: boolean;
	readonly added_at?: string;
	readonly last_used_at?: string;
	readonly source?: string;
	readonly usage?: {
		readonly five_hour?: AgyAuthUsageWindow;
		readonly weekly?: AgyAuthUsageWindow;
		readonly updated_at?: string;
	};
}

export interface AgyAuthListResult {
	readonly accounts: AgyAuthAccountSummary[];
	readonly current?: AgyAuthAccountSummary;
}

export interface AgyAuthQuotaBucket {
	readonly id: string;
	readonly name: string;
	readonly description?: string;
	readonly window?: string;
	readonly remaining_fraction: number;
	readonly remaining_percent: number;
	readonly reset_time?: string;
}

export interface AgyAuthQuotaGroup {
	readonly name: string;
	readonly description?: string;
	readonly buckets: AgyAuthQuotaBucket[];
}

export interface AgyAuthAccountUsage {
	readonly number?: number;
	readonly id?: string;
	readonly active?: boolean;
	readonly alias?: string;
	readonly email?: string;
	readonly plan?: string;
	readonly description?: string;
	readonly groups: AgyAuthQuotaGroup[];
	readonly updated_at?: string;
	readonly error?: string;
}

export interface AgyAuthStatusResult {
	readonly accounts_dir?: string;
	readonly current?: {
		readonly account_id?: string;
		readonly auth_method?: string;
		readonly email?: string;
		readonly alias?: string;
		readonly expired?: boolean;
		readonly expires_at?: string;
		readonly expires_in?: string;
		readonly has_refresh?: boolean;
		readonly source?: string;
		readonly stored?: boolean;
	};
	readonly desktop_config?: string;
	readonly desktop_data?: string;
	readonly desktop_running?: boolean;
	readonly desktop_token_file?: string;
	readonly keyring_available?: boolean;
	readonly keyring_service?: string;
	readonly keyring_user?: string;
	readonly mirror?: string;
	readonly registry?: string;
	readonly registry_file?: string;
	readonly running_agy?: number;
	readonly session_flag?: string;
	readonly slot?: string;
	readonly stored_accounts?: number;
	readonly token_file?: string;
}

export interface AgyAuthPathResult {
	readonly accounts_dir?: string;
	readonly agy_token_file?: string;
	readonly desktop_config?: string;
	readonly desktop_data?: string;
	readonly desktop_token_file?: string;
	readonly encryption_key?: string;
	readonly keyring_available?: boolean;
	readonly keyring_service?: string;
	readonly keyring_user?: string;
	readonly registry?: string;
	readonly registry_file?: string;
	readonly session_flag?: string;
	readonly slot?: string;
}

export interface AgyAuthCleanResult {
	readonly backups: string[];
	readonly snapshots: string[];
	readonly dry_run: boolean;
	readonly preserved: boolean;
}

export interface AgyAuthConfigLiveResult {
	readonly live_interval_seconds: number;
}

export interface AgyAuthVersionResult {
	readonly version?: string;
	readonly current?: string;
	readonly latest?: string;
	readonly update_available?: boolean;
	readonly checked_at?: string;
}

export interface AgyAuthCommandResult {
	readonly command: string;
	readonly data: Record<string, unknown>;
	readonly rawText?: string;
}

export interface AgyAuthRunnerOptions {
	readonly agyAuthBin?: string;
	readonly agyBin?: string;
	readonly proxyUrl?: string;
	readonly timeoutMs?: number;
}

export interface AgyAuthLoginSession {
	readonly authUrl: string;
	readonly startedAt: number;
	submitCode(rawInput: string): Promise<AgyAuthCommandResult>;
	cancel(): void;
	isDone(): boolean;
}

const DEFAULT_TIMEOUT_MS = 30_000;
const LOGIN_START_TIMEOUT_MS = 15_000;
const LOGIN_SUBMIT_TIMEOUT_MS = 30_000;
const DEFAULT_LOGIN_SESSION_TIMEOUT_MS = 5 * 60_000;

const optionalNonEmptyString = z
	.string()
	.optional()
	.transform((v) => {
		const t = v?.trim();
		return t ? t : undefined;
	});

const AgyAuthUsageWindowSchema = z.object({
	remaining_percent: z.number(),
	resets_at: optionalNonEmptyString,
	group: optionalNonEmptyString,
});

const AgyAuthAccountSummarySchema = z.object({
	number: z.number().default(0),
	id: z.string().default(""),
	active: z.boolean().default(false),
	stored: z.boolean().default(false),
	email: z.string().default(""),
	alias: optionalNonEmptyString,
	auth_method: optionalNonEmptyString,
	plan: optionalNonEmptyString,
	project_id: optionalNonEmptyString,
	region: optionalNonEmptyString,
	expires_at: optionalNonEmptyString,
	expired: z.boolean().optional(),
	added_at: optionalNonEmptyString,
	last_used_at: optionalNonEmptyString,
	source: optionalNonEmptyString,
	usage: z
		.object({
			five_hour: AgyAuthUsageWindowSchema.optional(),
			weekly: AgyAuthUsageWindowSchema.optional(),
			updated_at: optionalNonEmptyString,
		})
		.optional(),
});

const AgyAuthListDataSchema = z.object({
	accounts: z.array(AgyAuthAccountSummarySchema).default([]),
	current: AgyAuthAccountSummarySchema.optional(),
});

const AgyAuthQuotaBucketSchema = z.object({
	id: z.string(),
	name: z.string(),
	description: optionalNonEmptyString,
	window: optionalNonEmptyString,
	remaining_fraction: z.number(),
	remaining_percent: z.number(),
	reset_time: optionalNonEmptyString,
});

const AgyAuthQuotaGroupSchema = z.object({
	name: z.string(),
	description: optionalNonEmptyString,
	buckets: z.array(AgyAuthQuotaBucketSchema).default([]),
});

const AgyAuthAccountUsageRawSchema = z.object({
	number: z.number().optional(),
	id: optionalNonEmptyString,
	active: z.boolean().optional(),
	alias: optionalNonEmptyString,
	email: optionalNonEmptyString,
	plan: optionalNonEmptyString,
	description: optionalNonEmptyString,
	groups: z.array(AgyAuthQuotaGroupSchema).default([]),
	updated_at: optionalNonEmptyString,
	error: optionalNonEmptyString,
	account: z
		.object({
			id: optionalNonEmptyString,
			email: optionalNonEmptyString,
			alias: optionalNonEmptyString,
			plan: optionalNonEmptyString,
		})
		.optional(),
});

const AgyAuthUsageAllSchema = z.object({
	accounts: z.array(AgyAuthAccountUsageRawSchema),
});

const AgyAuthStatusDataSchema = z.object({
	accounts_dir: optionalNonEmptyString,
	current: z
		.object({
			account_id: optionalNonEmptyString,
			auth_method: optionalNonEmptyString,
			email: optionalNonEmptyString,
			alias: optionalNonEmptyString,
			expired: z.boolean().optional(),
			expires_at: optionalNonEmptyString,
			expires_in: optionalNonEmptyString,
			has_refresh: z.boolean().optional(),
			source: optionalNonEmptyString,
			stored: z.boolean().optional(),
		})
		.optional(),
	desktop_config: optionalNonEmptyString,
	desktop_data: optionalNonEmptyString,
	desktop_running: z.boolean().optional(),
	desktop_token_file: optionalNonEmptyString,
	keyring_available: z.boolean().optional(),
	keyring_service: optionalNonEmptyString,
	keyring_user: optionalNonEmptyString,
	mirror: optionalNonEmptyString,
	registry: optionalNonEmptyString,
	registry_file: optionalNonEmptyString,
	running_agy: z.number().optional(),
	session_flag: optionalNonEmptyString,
	slot: optionalNonEmptyString,
	stored_accounts: z.number().optional(),
	token_file: optionalNonEmptyString,
});

const AgyAuthPathDataSchema = z.object({
	accounts_dir: optionalNonEmptyString,
	agy_token_file: optionalNonEmptyString,
	desktop_config: optionalNonEmptyString,
	desktop_data: optionalNonEmptyString,
	desktop_token_file: optionalNonEmptyString,
	encryption_key: optionalNonEmptyString,
	keyring_available: z.boolean().optional(),
	keyring_service: optionalNonEmptyString,
	keyring_user: optionalNonEmptyString,
	registry: optionalNonEmptyString,
	registry_file: optionalNonEmptyString,
	session_flag: optionalNonEmptyString,
	slot: optionalNonEmptyString,
});

const AgyAuthCleanDataSchema = z.object({
	backups: z.array(z.string()).default([]),
	snapshots: z.array(z.string()).default([]),
	dry_run: z.boolean().default(false),
	preserved: z.boolean().default(false),
});

const AgyAuthConfigLiveDataSchema = z.object({
	live_interval_seconds: z.number(),
});

const AgyAuthVersionDataSchema = z.object({
	version: optionalNonEmptyString,
	current: optionalNonEmptyString,
	latest: optionalNonEmptyString,
	update_available: z.boolean().optional(),
	checked_at: optionalNonEmptyString,
});

const AgyAuthErrorEnvelopeSchema = z.object({
	code: z.string().optional(),
	message: z.string().optional(),
	hint: z.string().optional(),
});

const OAUTH_URL_RE = /https:\/\/accounts\.google\.com\/o\/oauth2\/auth\?[^\s"'<>]+/;

function isRegularFile(path: string): boolean {
	try {
		return existsSync(path) && statSync(path).isFile();
	} catch {
		return false;
	}
}

function candidateNames(): readonly string[] {
	return process.platform === "win32"
		? ["agy-auth.exe", "agy-auth.cmd", "agy-auth"]
		: ["agy-auth"];
}

function resolveExplicitPath(candidate: string): string | null {
	if (isRegularFile(candidate)) return candidate;
	if (process.platform === "win32" && !/\.(exe|cmd|bat)$/i.test(candidate)) {
		for (const ext of [".exe", ".cmd"]) {
			if (isRegularFile(`${candidate}${ext}`)) return `${candidate}${ext}`;
		}
	}
	return null;
}

/** Resolve the `agy-auth` binary path from config, PATH, or standard install dirs. */
export function resolveAgyAuthBin(configured?: string): string | null {
	const trimmed = configured?.trim();
	if (trimmed) {
		const isPath = trimmed.includes("/") || trimmed.includes("\\");
		if (isPath) {
			return resolveExplicitPath(trimmed);
		}
		const found = Bun.which(trimmed);
		if (found) return found;
		if (trimmed !== "agy-auth") return null;
	}

	const onPath = Bun.which("agy-auth");
	if (onPath) return onPath;

	const home = homedir();
	const dirs = [
		join(home, ".bun", "bin"),
		join(home, ".local", "bin"),
		...(process.platform === "win32" ? [] : ["/usr/local/bin"]),
	];
	for (const dir of dirs) {
		for (const name of candidateNames()) {
			const candidate = join(dir, name);
			if (isRegularFile(candidate)) return candidate;
		}
	}
	return null;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function extractLastJsonObject(text: string): Record<string, unknown> | null {
	const trimmed = text.trim();
	if (!trimmed) return null;

	try {
		const parsed: unknown = JSON.parse(trimmed);
		if (isPlainRecord(parsed)) return parsed;
	} catch {}

	const lastClose = trimmed.lastIndexOf("}");
	if (lastClose < 0) return null;

	let searchEnd = trimmed.length;
	let fallback: Record<string, unknown> | null = null;
	while (searchEnd > 0) {
		const start = trimmed.lastIndexOf("{", searchEnd - 1);
		if (start < 0) break;
		if (start < lastClose) {
			try {
				const parsed: unknown = JSON.parse(trimmed.slice(start, lastClose + 1));
				if (isPlainRecord(parsed)) {
					if (
						"schema_version" in parsed ||
						"command" in parsed ||
						"data" in parsed ||
						"error" in parsed
					) {
						return parsed;
					}
					fallback ??= parsed;
				}
			} catch {}
		}
		searchEnd = start;
	}
	return fallback;
}

/** Parse a JSON envelope from `agy-auth --json` stdout (falling back to stderr). */
export function parseAgyAuthJsonEnvelope(
	rawStdout: string,
	rawStderr?: string,
): {
	command?: string;
	data?: unknown;
	error?: { code?: string; message?: string; hint?: string };
} {
	const obj =
		extractLastJsonObject(rawStdout) ??
		(rawStderr ? extractLastJsonObject(rawStderr) : null);
	if (!obj) return {};

	const command = typeof obj.command === "string" ? obj.command : undefined;
	const parsedErr = AgyAuthErrorEnvelopeSchema.safeParse(obj.error);
	const error = parsedErr.success ? parsedErr.data : undefined;
	return {
		command,
		data: "data" in obj ? obj.data : undefined,
		error,
	};
}

/** Extract Google OAuth authorization URL from interactive `agy-auth login` output. */
export function extractOAuthUrlFromOutput(text: string): string | null {
	const match = OAUTH_URL_RE.exec(text);
	if (!match) return null;
	return match[0].replace(/[.,;]+$/, "");
}

/** Extract OAuth `code` param from a pasted callback URL, or return trimmed input. */
export function normalizeOAuthCodeInput(raw: string): string {
	const trimmed = raw.trim();
	if (!trimmed) return "";

	if (/^https?:\/\//i.test(trimmed)) {
		try {
			const code = new URL(trimmed).searchParams.get("code")?.trim();
			if (code) return code;
		} catch {}
	}

	if (trimmed.includes("code=")) {
		try {
			const normalized = trimmed.startsWith("?") ? trimmed : `?${trimmed.replace(/^[^?]*\?/, "")}`;
			const code = new URL(normalized, "https://example.invalid").searchParams.get("code")?.trim();
			if (code) return code;
		} catch {}
	}

	return trimmed;
}

/** Resolve the `agy` CLI absolute executable path for `agy-auth` OAuth discovery (`--agy` / `AGY_AUTH_AGY_PATH`). */
export function resolveAgyBinPath(configured?: string): string | null {
	const trimmed = configured?.trim();
	if (trimmed) {
		const isPath = trimmed.includes("/") || trimmed.includes("\\");
		if (isPath) {
			return resolveExplicitPath(trimmed);
		}
		const found = Bun.which(trimmed);
		if (found) return found;
		if (trimmed !== "agy") return null;
	}

	const onPath = Bun.which("agy");
	if (onPath) return onPath;

	const home = homedir();
	const names = process.platform === "win32" ? ["agy.exe", "agy.cmd", "agy"] : ["agy"];
	const dirs = [
		join(home, ".local", "bin"),
		join(home, ".bun", "bin"),
		...(process.platform === "win32" ? [] : ["/usr/local/bin", "/usr/bin"]),
	];
	for (const dir of dirs) {
		for (const name of names) {
			const candidate = join(dir, name);
			if (isRegularFile(candidate)) return candidate;
		}
	}
	return null;
}

function buildAgyAuthEnv(proxyUrl?: string, agyBin?: string): Record<string, string | undefined> {
	const env = buildAgyChildEnv(proxyUrl);
	const home = homedir();
	const sep = process.platform === "win32" ? ";" : ":";
	const extraDirs = [join(home, ".local", "bin"), join(home, ".bun", "bin")];
	const currentPath = env.PATH ?? env.Path ?? "";
	const pathParts = currentPath ? currentPath.split(sep) : [];
	for (const dir of extraDirs) {
		if (!pathParts.includes(dir)) pathParts.unshift(dir);
	}
	env.PATH = pathParts.join(sep);

	if (!env.AGY_AUTH_AGY_PATH) {
		const resolvedAgy = resolveAgyBinPath(agyBin);
		if (resolvedAgy) {
			env.AGY_AUTH_AGY_PATH = resolvedAgy;
		}
	}
	env.AGY_AUTH_NO_UPDATE_CHECK = "1";
	env.NO_COLOR = "1";
	return env;
}

function requireAgyAuthBin(configured?: string): string {
	const bin = resolveAgyAuthBin(configured);
	if (!bin) {
		throw new AgyAuthError("agy-auth CLI is not installed", {
			code: "not_installed",
			hint: "Install with: bun add -g @fikrilal/agy-auth",
			notInstalled: true,
		});
	}
	return bin;
}

function envelopeErrorToAgyAuthError(
	err: { code?: string; message?: string; hint?: string },
	exitCode?: number,
): AgyAuthError {
	return new AgyAuthError(
		cleanErrorMessage(err.message || "agy-auth command failed", 400),
		{
			code: err.code || "command_failed",
			hint: err.hint ? cleanErrorMessage(err.hint, 300) : undefined,
			exitCode,
		},
	);
}

function toCommandResult(
	fallbackCommand: string,
	envelope: ReturnType<typeof parseAgyAuthJsonEnvelope>,
	rawText: string,
): AgyAuthCommandResult {
	return {
		command: envelope.command ?? fallbackCommand,
		data: isPlainRecord(envelope.data) ? envelope.data : {},
		rawText,
	};
}

async function runAgyAuthJson(
	args: readonly string[],
	opts?: AgyAuthRunnerOptions,
): Promise<{ envelope: ReturnType<typeof parseAgyAuthJsonEnvelope>; rawStdout: string }> {
	const bin = requireAgyAuthBin(opts?.agyAuthBin);
	const timeoutMs = opts?.timeoutMs ?? DEFAULT_TIMEOUT_MS;
	const fullArgs = args.includes("--json") ? [...args] : [...args, "--json"];

	const proc = Bun.spawn([bin, ...fullArgs], {
		stdin: "ignore",
		stdout: "pipe",
		stderr: "pipe",
		env: buildAgyAuthEnv(opts?.proxyUrl, opts?.agyBin),
	});

	let timedOut = false;
	const timer = setTimeout(() => {
		timedOut = true;
		try {
			proc.kill("SIGKILL");
		} catch {}
	}, timeoutMs);
	timer.unref?.();

	try {
		const [stdout, stderr, exitCode] = await Promise.all([
			new Response(proc.stdout).text(),
			new Response(proc.stderr).text(),
			proc.exited,
		]);
		if (timedOut) {
			throw new AgyAuthError(
				`agy-auth ${args[0] ?? ""} timed out after ${timeoutMs}ms`.trim(),
				{ code: "timeout" },
			);
		}
		const envelope = parseAgyAuthJsonEnvelope(stdout, stderr);
		if (envelope.error) {
			throw envelopeErrorToAgyAuthError(envelope.error, exitCode);
		}
		if (exitCode !== 0) {
			const detail = cleanErrorMessage((stderr || stdout).trim() || `agy-auth failed (${exitCode})`, 400);
			throw new AgyAuthError(detail, { code: "command_failed", exitCode });
		}
		return { envelope, rawStdout: stdout };
	} finally {
		clearTimeout(timer);
	}
}

function normalizeUsageEntry(
	raw: z.infer<typeof AgyAuthAccountUsageRawSchema>,
): AgyAuthAccountUsage {
	return {
		number: raw.number,
		id: raw.id ?? raw.account?.id,
		active: raw.active,
		alias: raw.alias ?? raw.account?.alias,
		email: raw.email ?? raw.account?.email,
		plan: raw.plan ?? raw.account?.plan,
		description: raw.description,
		groups: raw.groups,
		updated_at: raw.updated_at,
		error: raw.error,
	};
}

function parseOrThrow<T>(schema: z.ZodType<T>, data: unknown, command: string): T {
	const parsed = schema.safeParse(data);
	if (!parsed.success) {
		throw new AgyAuthError(
			`Unexpected agy-auth ${command} response: ${cleanErrorMessage(parsed.error.message, 250)}`,
			{ code: "invalid_response" },
		);
	}
	return parsed.data;
}

/** List stored accounts and the active live account. */
export async function agyAuthList(
	opts?: AgyAuthRunnerOptions & { noUsage?: boolean; noSync?: boolean; activeOnly?: boolean },
): Promise<AgyAuthListResult> {
	const args = ["list"];
	if (opts?.activeOnly) args.push("--active");
	if (opts?.noSync) args.push("--no-sync");
	if (opts?.noUsage) args.push("--no-usage");
	const { envelope } = await runAgyAuthJson(args, opts);
	return parseOrThrow(AgyAuthListDataSchema, envelope.data ?? {}, "list");
}

/** Fetch the currently active live `agy` account, or `null` if none. */
export async function agyAuthCurrent(
	opts?: AgyAuthRunnerOptions,
): Promise<AgyAuthAccountSummary | null> {
	const { envelope } = await runAgyAuthJson(["current"], opts);
	if (!isPlainRecord(envelope.data)) return null;
	if (!envelope.data.email && !envelope.data.id) return null;
	return parseOrThrow(AgyAuthAccountSummarySchema, envelope.data, "current");
}

/** Inspect credential storage health and mirror state. */
export async function agyAuthStatus(opts?: AgyAuthRunnerOptions): Promise<AgyAuthStatusResult> {
	const { envelope } = await runAgyAuthJson(["status"], opts);
	return parseOrThrow(AgyAuthStatusDataSchema, envelope.data ?? {}, "status");
}

/** Inspect registry, slot, token file, and keyring paths. */
export async function agyAuthPath(opts?: AgyAuthRunnerOptions): Promise<AgyAuthPathResult> {
	const { envelope } = await runAgyAuthJson(["path"], opts);
	return parseOrThrow(AgyAuthPathDataSchema, envelope.data ?? {}, "path");
}

/** Fetch quota groups for active account, a specific query, or all accounts. */
export async function agyAuthUsage(
	opts?: AgyAuthRunnerOptions & { query?: string; all?: boolean },
): Promise<AgyAuthAccountUsage[]> {
	const args = ["usage"];
	if (opts?.all) args.push("--all");
	else if (opts?.query) args.push(opts.query);
	const { envelope } = await runAgyAuthJson(args, opts);
	if (isPlainRecord(envelope.data) && Array.isArray(envelope.data.accounts)) {
		const parsed = parseOrThrow(AgyAuthUsageAllSchema, envelope.data, "usage");
		return parsed.accounts.map(normalizeUsageEntry);
	}
	const single = parseOrThrow(AgyAuthAccountUsageRawSchema, envelope.data ?? {}, "usage");
	return [normalizeUsageEntry(single)];
}

/** Switch the active `agy` account. */
export async function agyAuthSwitch(
	query: string,
	opts?: AgyAuthRunnerOptions & {
		target?: AgyAuthTarget;
		relaunch?: boolean;
		closeDesktop?: boolean;
	},
): Promise<AgyAuthCommandResult> {
	const args = ["switch", query];
	if (opts?.target) args.push("--target", opts.target);
	if (opts?.relaunch) args.push("--relaunch");
	if (opts?.closeDesktop) args.push("--close-desktop");
	const { envelope, rawStdout } = await runAgyAuthJson(args, opts);
	return toCommandResult("switch", envelope, rawStdout);
}

/** Rotate to an account with remaining 5-hour quota. */
export async function agyAuthRotate(
	opts?: AgyAuthRunnerOptions & {
		target?: AgyAuthTarget;
		force?: boolean;
		relaunch?: boolean;
		closeDesktop?: boolean;
	},
): Promise<AgyAuthCommandResult> {
	const args = ["rotate"];
	if (opts?.target) args.push("--target", opts.target);
	if (opts?.force) args.push("--force");
	if (opts?.relaunch) args.push("--relaunch");
	if (opts?.closeDesktop) args.push("--close-desktop");
	const { envelope, rawStdout } = await runAgyAuthJson(args, opts);
	return toCommandResult("rotate", envelope, rawStdout);
}

/** Capture the account currently signed in to `agy` into the registry. */
export async function agyAuthAdd(
	opts?: AgyAuthRunnerOptions & {
		alias?: string;
		target?: AgyAuthTarget;
		gcp?: boolean;
		project?: string;
		region?: string;
	},
): Promise<AgyAuthCommandResult> {
	const args = ["add"];
	if (opts?.alias) args.push("--alias", opts.alias);
	if (opts?.target) args.push("--target", opts.target);
	if (opts?.gcp) args.push("--gcp");
	if (opts?.project) args.push("--project", opts.project);
	if (opts?.region) args.push("--region", opts.region);
	const { envelope, rawStdout } = await runAgyAuthJson(args, opts);
	return toCommandResult("add", envelope, rawStdout);
}

/** Remove stored account snapshots (always passes `--yes` to avoid TTY prompts). */
export async function agyAuthRemove(
	queries: readonly string[],
	opts?: AgyAuthRunnerOptions & { all?: boolean; logout?: boolean },
): Promise<AgyAuthCommandResult> {
	const args = ["remove", "--yes"];
	if (opts?.all) args.push("--all");
	if (opts?.logout) args.push("--logout");
	args.push(...queries);
	const { envelope, rawStdout } = await runAgyAuthJson(args, opts);
	return toCommandResult("remove", envelope, rawStdout);
}

/** List stored accounts that currently have an alias configured. */
export async function agyAuthAliasList(
	opts?: AgyAuthRunnerOptions,
): Promise<AgyAuthAccountSummary[]> {
	const res = await agyAuthList({ ...opts, noUsage: true });
	return res.accounts.filter((account) => Boolean(account.alias));
}

/** Assign an alias to a stored account. */
export async function agyAuthAliasSet(
	query: string,
	alias: string,
	opts?: AgyAuthRunnerOptions,
): Promise<AgyAuthCommandResult> {
	const { envelope, rawStdout } = await runAgyAuthJson(["alias", "set", query, alias], opts);
	return toCommandResult("alias", envelope, rawStdout);
}

/** Remove the alias from a stored account. */
export async function agyAuthAliasClear(
	query: string,
	opts?: AgyAuthRunnerOptions,
): Promise<AgyAuthCommandResult> {
	const { envelope, rawStdout } = await runAgyAuthJson(["alias", "clear", query], opts);
	return toCommandResult("alias", envelope, rawStdout);
}

/** Prune expired backups and orphan snapshots. */
export async function agyAuthClean(
	opts?: AgyAuthRunnerOptions & { dryRun?: boolean },
): Promise<AgyAuthCleanResult> {
	const args = ["clean"];
	if (opts?.dryRun) args.push("--dry-run");
	const { envelope } = await runAgyAuthJson(args, opts);
	return parseOrThrow(AgyAuthCleanDataSchema, envelope.data ?? {}, "clean");
}

/** Read or update the `agy-auth` live refresh interval (5-3600s). */
export async function agyAuthConfigLive(
	opts?: AgyAuthRunnerOptions & { interval?: number },
): Promise<AgyAuthConfigLiveResult> {
	const args = ["config", "live"];
	if (opts?.interval !== undefined) args.push("--interval", String(opts.interval));
	const { envelope } = await runAgyAuthJson(args, opts);
	return parseOrThrow(AgyAuthConfigLiveDataSchema, envelope.data ?? {}, "config live");
}

/** Import credential JSON file/directory or rebuild registry with `--purge`. */
export async function agyAuthImport(
	opts: AgyAuthRunnerOptions & {
		path?: string;
		purge?: boolean;
		alias?: string;
		activate?: boolean;
		gcp?: boolean;
		project?: string;
		region?: string;
	},
): Promise<AgyAuthCommandResult> {
	if (!opts.purge && !opts.path) {
		throw new AgyAuthError("import requires either path or purge: true", {
			code: "invalid_args",
		});
	}
	const args = ["import"];
	if (opts.purge) args.push("--purge");
	else if (opts.path) args.push(opts.path);
	if (opts.alias) args.push("--alias", opts.alias);
	if (opts.activate) args.push("--activate");
	if (opts.gcp) args.push("--gcp");
	if (opts.project) args.push("--project", opts.project);
	if (opts.region) args.push("--region", opts.region);
	const { envelope, rawStdout } = await runAgyAuthJson(args, opts);
	return toCommandResult("import", envelope, rawStdout);
}

/** Export stored credential JSON files to a directory (0600 permissions). */
export async function agyAuthExport(
	opts?: AgyAuthRunnerOptions & { dir?: string; queries?: readonly string[] },
): Promise<AgyAuthCommandResult> {
	const args = ["export"];
	if (opts?.dir) args.push("--dir", opts.dir);
	if (opts?.queries?.length) args.push(...opts.queries);
	const { envelope, rawStdout } = await runAgyAuthJson(args, opts);
	return toCommandResult("export", envelope, rawStdout);
}

/** Read the installed `agy-auth` version (optionally checking npm for updates). */
export async function agyAuthVersion(
	opts?: AgyAuthRunnerOptions & { check?: boolean },
): Promise<AgyAuthVersionResult> {
	const args = ["version"];
	if (opts?.check) args.push("--check");
	const { envelope } = await runAgyAuthJson(args, opts);
	return parseOrThrow(AgyAuthVersionDataSchema, envelope.data ?? {}, "version");
}

/** Start an interactive `agy-auth login --no-browser --json` OAuth flow. */
export async function startAgyAuthLogin(
	opts?: AgyAuthRunnerOptions & {
		alias?: string;
		gcp?: boolean;
		project?: string;
		region?: string;
		agyBin?: string;
		relaunch?: boolean;
		closeDesktop?: boolean;
		sessionTimeoutMs?: number;
	},
): Promise<AgyAuthLoginSession> {
	const bin = requireAgyAuthBin(opts?.agyAuthBin);
	const args = ["login", "--no-browser", "--json"];
	if (opts?.alias) args.push("--alias", opts.alias);
	if (opts?.gcp) args.push("--gcp");
	if (opts?.project) args.push("--project", opts.project);
	if (opts?.region) args.push("--region", opts.region);
	const resolvedAgyPath = resolveAgyBinPath(opts?.agyBin);
	if (resolvedAgyPath) args.push("--agy", resolvedAgyPath);
	if (opts?.relaunch) args.push("--relaunch");
	if (opts?.closeDesktop) args.push("--close-desktop");

	const startedAt = Date.now();
	const proc = Bun.spawn([bin, ...args], {
		stdin: "pipe",
		stdout: "pipe",
		stderr: "pipe",
		env: buildAgyAuthEnv(opts?.proxyUrl, opts?.agyBin),
	});

	let stdoutBuf = "";
	let stderrBuf = "";
	let done = false;
	let submitting = false;
	let urlSettled = false;
	let resolveUrl!: (url: string) => void;
	let rejectUrl!: (err: AgyAuthError) => void;
	let sessionTimer: ReturnType<typeof setTimeout> | undefined;

	const urlPromise = new Promise<string>((resolve, reject) => {
		resolveUrl = resolve;
		rejectUrl = reject;
	});

	const killProc = (): void => {
		try {
			proc.stdin.end();
		} catch {}
		try {
			proc.kill("SIGKILL");
		} catch {}
	};

	const clearSessionTimer = (): void => {
		if (sessionTimer) {
			clearTimeout(sessionTimer);
			sessionTimer = undefined;
		}
	};

	const cancel = (): void => {
		if (done) return;
		done = true;
		clearSessionTimer();
		killProc();
		if (!urlSettled) {
			urlSettled = true;
			rejectUrl(new AgyAuthError("Login session cancelled", { code: "cancelled" }));
		}
	};

	const checkForUrl = (): void => {
		if (urlSettled) return;
		const url = extractOAuthUrlFromOutput(`${stdoutBuf}\n${stderrBuf}`);
		if (url) {
			urlSettled = true;
			resolveUrl(url);
		}
	};

	const pumpStream = async (
		stream: ReadableStream<Uint8Array>,
		onChunk: (text: string) => void,
	): Promise<void> => {
		const reader = stream.getReader();
		const decoder = new TextDecoder();
		try {
			while (true) {
				const { value, done: streamDone } = await reader.read();
				if (streamDone) break;
				onChunk(decoder.decode(value, { stream: true }));
				checkForUrl();
			}
			const tail = decoder.decode();
			if (tail) {
				onChunk(tail);
				checkForUrl();
			}
		} catch {}
	};

	const stdoutDone = pumpStream(proc.stdout, (t) => {
		stdoutBuf += t;
	});
	const stderrDone = pumpStream(proc.stderr, (t) => {
		stderrBuf += t;
	});

	void Promise.all([stdoutDone, stderrDone, proc.exited]).then(([, , exitCode]) => {
		if (!urlSettled) {
			urlSettled = true;
			done = true;
			clearSessionTimer();
			const envelope = parseAgyAuthJsonEnvelope(stdoutBuf, stderrBuf);
			if (envelope.error) {
				rejectUrl(envelopeErrorToAgyAuthError(envelope.error, exitCode));
			} else {
				const detail = cleanErrorMessage(
					(stderrBuf || stdoutBuf).trim() || `agy-auth login exited (${exitCode})`,
					400,
				);
				rejectUrl(new AgyAuthError(detail, { code: "login_failed", exitCode }));
			}
		} else if (!submitting) {
			done = true;
			clearSessionTimer();
		}
	});

	const startTimer = setTimeout(() => {
		if (!urlSettled) {
			urlSettled = true;
			done = true;
			killProc();
			rejectUrl(
				new AgyAuthError(`Timed out waiting for OAuth URL after ${LOGIN_START_TIMEOUT_MS}ms`, {
					code: "login_start_timeout",
				}),
			);
		}
	}, LOGIN_START_TIMEOUT_MS);
	startTimer.unref?.();

	let authUrl: string;
	try {
		authUrl = await urlPromise;
	} finally {
		clearTimeout(startTimer);
	}

	const sessionTimeoutMs = opts?.sessionTimeoutMs ?? DEFAULT_LOGIN_SESSION_TIMEOUT_MS;
	sessionTimer = setTimeout(cancel, sessionTimeoutMs);
	sessionTimer.unref?.();

	return {
		authUrl,
		startedAt,
		isDone: () => done,
		cancel,
		async submitCode(rawInput: string): Promise<AgyAuthCommandResult> {
			if (done) {
				throw new AgyAuthError("Login session has already ended", { code: "session_closed" });
			}
			if (submitting) {
				throw new AgyAuthError("Login code submission already in progress", {
					code: "submission_in_progress",
				});
			}
			const code = normalizeOAuthCodeInput(rawInput);
			if (!code) {
				throw new AgyAuthError("OAuth authorization code is empty", { code: "invalid_code" });
			}

			submitting = true;
			try {
				proc.stdin.write(`${code}\n`);
				await proc.stdin.flush();
				proc.stdin.end();
			} catch (err) {
				done = true;
				clearSessionTimer();
				killProc();
				throw new AgyAuthError(cleanErrorMessage(err, 300), { code: "stdin_write_failed" });
			}

			let timedOut = false;
			const submitTimer = setTimeout(() => {
				timedOut = true;
				killProc();
			}, LOGIN_SUBMIT_TIMEOUT_MS);
			submitTimer.unref?.();

			try {
				const [, , exitCode] = await Promise.all([stdoutDone, stderrDone, proc.exited]);
				if (timedOut) {
					throw new AgyAuthError(
						`agy-auth login timed out after ${LOGIN_SUBMIT_TIMEOUT_MS}ms`,
						{ code: "login_timeout" },
					);
				}
				const envelope = parseAgyAuthJsonEnvelope(stdoutBuf, stderrBuf);
				if (envelope.error) {
					throw envelopeErrorToAgyAuthError(envelope.error, exitCode);
				}
				if (exitCode !== 0) {
					const detail = cleanErrorMessage(
						(stderrBuf || stdoutBuf).trim() || `agy-auth login failed (${exitCode})`,
						400,
					);
					throw new AgyAuthError(detail, { code: "login_failed", exitCode });
				}
				return toCommandResult("login", envelope, stdoutBuf);
			} finally {
				clearTimeout(submitTimer);
				clearSessionTimer();
				done = true;
			}
		},
	};
}
