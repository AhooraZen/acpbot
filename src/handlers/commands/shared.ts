import { realpath, stat } from "node:fs/promises";
import { resolve, sep } from "node:path";
import type { Context } from "grammy";
import type { SessionPromptEntry } from "../../acp/sessions";
import type { AcpSessionSummary } from "../../acp/types";
import { normalizeThreadId } from "../../store";
import { escapeHtml } from "../../telegram/utils/formatter/sanitizer";
import { expandHome } from "../../telegram/utils/send-file";

export const BOT_MENU_COMMANDS = [
	{ command: "start", description: "Dashboard & help" },
	{ command: "usage", description: "Account quota & reset timers" },
	{ command: "account", description: "Manage & switch Antigravity accounts" },
	{ command: "new", description: "New Antigravity session" },
	{ command: "sessions", description: "Browse, search & resume sessions" },
	{ command: "model", description: "Switch model" },
	{ command: "effort", description: "Switch thinking level" },
	{ command: "mode", description: "Switch execution mode" },
	{ command: "cwd", description: "Show or change workspace directory" },
	{ command: "ls", description: "Browse workspace files" },
	{ command: "send", description: "Send a local file to Telegram" },
	{ command: "fork", description: "Fork current session" },
	{ command: "undo", description: "Undo conversation to an earlier prompt" },
	{ command: "status", description: "Session & context status" },
	{ command: "context", description: "Re-measure live context tokens from DB" },
	{ command: "compact", description: "Compact session context" },
	{ command: "env", description: "MCP servers, plugins & runtime env" },
	{ command: "commands", description: "List Antigravity slash commands & skills" },
	{ command: "steer", description: "Redirect active turn mid-flight" },
	{ command: "stop", description: "Cancel active turn" },
] as const;

export const BUILTIN_BOT_COMMANDS = new Set<string>([
	"start",
	"help",
	"usage",
	"account",
	"accounts",
	"acc",
	"new",
	"sessions",
	"resume",
	"fork",
	"undo",
	"model",
	"effort",
	"mode",
	"cwd",
	"cd",
	"add_dir",
	"dirs",
	"ls",
	"send",
	"status",
	"context",
	"ctx",
	"compact",
	"env",
	"commands",
	"steer",
	"s",
	"stop",
]);

export interface SessionPageCacheEntry {
	readonly sessions: readonly AcpSessionSummary[];
	readonly filterQuery?: string;
	readonly epoch: number;
	readonly cachedAt: number;
}

export const SESSION_PAGE_CACHE_TTL_MS = 15_000;

export const SESSIONS_PER_PAGE = 6;
export const COMMANDS_PER_PAGE = 14;
export const UNDO_PER_PAGE = 5;
export const UNDO_CACHE_TTL_MS = 60_000;

export interface UndoCacheEntry {
	readonly sessionId: string;
	readonly prompts: readonly SessionPromptEntry[];
	readonly cachedAt: number;
}

export const MAX_SESSION_PAGE_CACHE = 200;
export const MAX_UNDO_PROMPT_CACHE = 100;
export const MAX_MODEL_OPTION_CACHE = 200;
export const sessionPageCache = new Map<string, SessionPageCacheEntry>();
export const undoPromptCache = new Map<string, UndoCacheEntry>();
export const modelOptionCache = new Map<string, readonly string[]>();

export function redactProxyUrl(raw: string): string {
	try {
		const u = new URL(raw);
		if (u.username || u.password) {
			u.username = "";
			u.password = "";
			return u.toString();
		}
		return raw;
	} catch {
		return raw.replace(/\/\/[^/@\s]+@/, "//");
	}
}

export function getThreadId(ctx: Context): number | undefined {
	return normalizeThreadId(ctx.message) ?? normalizeThreadId(ctx.callbackQuery?.message);
}

export function getCommandArgs(ctx: Context): string {
	const raw = (ctx.message?.text ?? "").trim();
	const spaceIdx = raw.search(/\s/);
	return spaceIdx === -1 ? "" : raw.slice(spaceIdx + 1).trim();
}

export async function resolveExistingDirectory(rawPath: string, baseCwd: string): Promise<string | null> {
	const trimmed = expandHome(rawPath.trim());
	if (!trimmed) return null;
	const target = resolve(baseCwd, trimmed);
	try {
		return (await stat(target)).isDirectory() ? target : null;
	} catch {
		return null;
	}
}

export function sanitizeFooterText(text: string): string {
	return text.replace(/[<>]/g, "").replace(/[\r\n]+/g, " ").trim();
}

export function formatDurationUptime(ms: number): string {
	if (ms <= 0) return "not running";
	const sec = Math.floor(ms / 1000);
	const h = Math.floor(sec / 3600);
	const m = Math.floor((sec % 3600) / 60);
	const s = sec % 60;
	if (h > 0) return `${h}h ${m}m`;
	if (m > 0) return `${m}m ${s}s`;
	return `${s}s`;
}

export interface RichBtnSpec {
	readonly text: string;
	readonly type?: "callback_data" | "copy_text" | "url";
	readonly data?: string;
	readonly copyText?: string;
	readonly url?: string;
	readonly style?: "primary" | "success" | "danger";
}

export function escapeCell(s: string): string {
	return s.replace(/\|/g, "\\|").replace(/[\r\n]+/g, " ").trim();
}

export function formatIsoTimestampTag(iso?: string): string {
	if (!iso) return "-";
	const ms = Date.parse(iso);
	if (!Number.isFinite(ms)) return "-";
	const unix = Math.floor(ms / 1000);
	const fallback = iso.slice(0, 16).replace("T", " ");
	return `<tg-time unix="${unix}" format="r">${fallback}</tg-time>`;
}

export function formatBytesHuman(bytes: number): string {
	if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)}M`;
	if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)}K`;
	return `${bytes}B`;
}

export async function resolveAllowedDirectory(
	rawPath: string,
	cwd: string,
	allowedRoots: readonly string[],
): Promise<string | null> {
	const candidate = resolve(cwd, expandHome(rawPath.trim()) || ".");
	try {
		const realTarget = await realpath(candidate);
		if (!(await stat(realTarget)).isDirectory()) return null;
		const resolvedRoots = await Promise.all(
			allowedRoots.map((root) => realpath(root).catch(() => null)),
		);
		const inBounds = resolvedRoots.some(
			(realRoot) =>
				realRoot !== null &&
				(realTarget === realRoot || realTarget.startsWith(`${realRoot}${sep}`)),
		);
		return inBounds ? realTarget : null;
	} catch {
		return null;
	}
}

export function renderButtonRows(rows: ReadonlyArray<ReadonlyArray<RichBtnSpec>>): string {
	return rows
		.filter((r) => r.length > 0)
		.map((row) => {
			const btns = row
				.map((b) => {
					const styleAttr = b.style ? ` style="${b.style}"` : "";
					if (b.type === "copy_text") {
						return `<tg-button type="copy_text"${styleAttr} text="${escapeHtml(b.copyText ?? "")}">${escapeHtml(b.text)}</tg-button>`;
					}
					if (b.type === "url") {
						return `<tg-button type="url"${styleAttr} url="${escapeHtml(b.url ?? "")}">${escapeHtml(b.text)}</tg-button>`;
					}
					return `<tg-button type="callback_data"${styleAttr} data="${escapeHtml(b.data ?? "")}">${escapeHtml(b.text)}</tg-button>`;
				})
				.join("");
			return `<tg-button-row>${btns}</tg-button-row>`;
		})
		.join("\n");
}

export function clipInlineText(text: string, maxLen: number): string {
	const clean = text.replace(/\s+/g, " ").trim();
	if (clean.length <= maxLen) return clean;
	return `${clean.slice(0, Math.max(1, maxLen - 1)).trimEnd()}…`;
}
