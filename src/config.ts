import { statSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { z } from "zod";

function getDefaultProjectsCwd(): string {
	const candidate = join(homedir(), "Projects");
	return statSync(candidate, { throwIfNoEntry: false })?.isDirectory() ? candidate : homedir();
}

const RawEnvSchema = z.object({
	TELEGRAM_BOT_TOKEN: z.string().trim().min(1, "TELEGRAM_BOT_TOKEN is required"),
	ALLOWED_USER_IDS: z.string().trim().min(1, "ALLOWED_USER_IDS is required (comma-separated user IDs)"),
	TELEGRAM_API_ROOT: z.string().trim().default("https://api.telegram.org"),
	DEFAULT_CWD: z.string().trim().optional(),
	AGY_BIN: z.string().trim().default("agy"),
	AGY_AUTH_BIN: z.string().trim().default("agy-auth"),
	ACP_SKIP_PERMISSIONS: z.string().trim().default("false"),
	ACP_SANDBOX: z.string().trim().default("false"),
	ACP_LOG_FILE: z.string().trim().optional(),
	ACP_PROXY_URL: z.string().trim().optional(),
	DATA_DIR: z.string().trim().default("./data"),
});

export interface AppConfig {
	readonly telegramBotToken: string;
	readonly allowedUserIds: ReadonlySet<number>;
	readonly telegramApiRoot: string;
	readonly defaultCwd: string;
	readonly agyBin: string;
	readonly agyAuthBin?: string;
	readonly acpSkipPermissions: boolean;
	readonly acpSandbox: boolean;
	readonly acpLogFile?: string;
	readonly acpProxyUrl?: string;
	readonly dataDir: string;
}

function parseAllowedUserIds(raw: string): ReadonlySet<number> {
	const ids = new Set<number>();
	for (const part of raw.split(",")) {
		const trimmed = part.trim();
		if (!trimmed) continue;
		if (!/^\d+$/.test(trimmed)) {
			throw new Error(`Invalid user ID in ALLOWED_USER_IDS: "${trimmed}"`);
		}
		const n = Number(trimmed);
		if (!Number.isSafeInteger(n) || n <= 0) {
			throw new Error(`Invalid numeric user ID in ALLOWED_USER_IDS: "${trimmed}"`);
		}
		ids.add(n);
	}
	if (ids.size === 0) {
		throw new Error("ALLOWED_USER_IDS must contain at least one valid Telegram user ID");
	}
	return ids;
}

/** Validate and load application configuration from environment variables. */
export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
	const parsed = RawEnvSchema.parse(env);
	const apiRoot = (parsed.TELEGRAM_API_ROOT || "https://api.telegram.org").replace(/\/+$/, "");
	new URL(apiRoot);

	const defaultCwd = resolve(parsed.DEFAULT_CWD || getDefaultProjectsCwd());
	if (!statSync(defaultCwd, { throwIfNoEntry: false })?.isDirectory()) {
		throw new Error(`DEFAULT_CWD is not an existing directory: ${defaultCwd}`);
	}

	return {
		telegramBotToken: parsed.TELEGRAM_BOT_TOKEN,
		allowedUserIds: parseAllowedUserIds(parsed.ALLOWED_USER_IDS),
		telegramApiRoot: apiRoot,
		defaultCwd,
		agyBin: parsed.AGY_BIN || "agy",
		agyAuthBin: parsed.AGY_AUTH_BIN || "agy-auth",
		acpSkipPermissions: parsed.ACP_SKIP_PERMISSIONS.toLowerCase() === "true",
		acpSandbox: parsed.ACP_SANDBOX.toLowerCase() === "true",
		acpLogFile: parsed.ACP_LOG_FILE ? parsed.ACP_LOG_FILE : undefined,
		acpProxyUrl: parsed.ACP_PROXY_URL ? parsed.ACP_PROXY_URL : undefined,
		dataDir: resolve(parsed.DATA_DIR || "./data"),
	};
}
