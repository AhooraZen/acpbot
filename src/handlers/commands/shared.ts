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

export type RichBtnStyle = "primary" | "success" | "danger" | "link";
export type RichBtnAlign = "left" | "center" | "right";

export interface RichBtnSpec {
	readonly text: string;
	readonly type?: "callback_data" | "copy_text" | "url" | "disabled";
	readonly data?: string;
	readonly copyText?: string;
	readonly url?: string;
	readonly style?: RichBtnStyle;
	readonly iconCustomEmojiId?: string;
}

export interface RichButtonRowSpec {
	readonly buttons: ReadonlyArray<RichBtnSpec>;
	readonly align?: RichBtnAlign;
	/** Preserve explicit buttons on a single row (e.g. compact 3-button segmented control). */
	readonly preserve?: boolean;
}

export type RichButtonRowInput = ReadonlyArray<RichBtnSpec> | RichButtonRowSpec;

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

const MOBILE_ROW_BUDGET = 30;
const MOBILE_BTN_CHROME = 4;
const MOBILE_MAX_PER_ROW = 3;
const WIDE_BTN_LABEL_LIMIT = 16;
const THREE_COL_LABEL_LIMIT = 8;

function estimateButtonLabelWidth(label: string): number {
	const cleaned = label.replace(/[\uFE0E\uFE0F\u200B-\u200D]/g, "").trim();
	let units = 0;
	for (const ch of cleaned) {
		const cp = ch.codePointAt(0) ?? 0;
		units += cp >= 0x1f000 || (cp >= 0x2e80 && cp <= 0x9fff) ? 2 : 1;
	}
	return units;
}

/**
 * Pack a row of buttons so labels stay legible on mobile (~320-360dp Telegram chat bubbles).
 * Avoids 4-5 button cramped rows and balances splits (e.g. 4 -> [2, 2] instead of [3, 1]).
 */
export function packButtonsForMobile(row: ReadonlyArray<RichBtnSpec>): RichBtnSpec[][] {
	if (row.length <= 1) return row.length === 1 ? [[row[0]!]] : [];

	const widths = row.map((b) => estimateButtonLabelWidth(b.text));
	const totalUnits = widths.reduce((sum, w) => sum + w + MOBILE_BTN_CHROME, 0);
	const maxLabel = Math.max(...widths);

	if (row.length === 2) {
		if (maxLabel <= WIDE_BTN_LABEL_LIMIT && totalUnits <= MOBILE_ROW_BUDGET + 2) {
			return [[...row]];
		}
		return [[row[0]!], [row[1]!]];
	}

	if (row.length === 3 && maxLabel <= THREE_COL_LABEL_LIMIT && totalUnits <= MOBILE_ROW_BUDGET) {
		return [[...row]];
	}

	// Balanced 2x2 split for 4 medium buttons (avoids awkward 3+1 or cramped 4-in-1)
	if (row.length === 4 && maxLabel <= WIDE_BTN_LABEL_LIMIT) {
		const leftOk = widths[0]! + widths[1]! + MOBILE_BTN_CHROME * 2 <= MOBILE_ROW_BUDGET + 2;
		const rightOk = widths[2]! + widths[3]! + MOBILE_BTN_CHROME * 2 <= MOBILE_ROW_BUDGET + 2;
		if (leftOk && rightOk) {
			return [
				[row[0]!, row[1]!],
				[row[2]!, row[3]!],
			];
		}
	}

	const packed: RichBtnSpec[][] = [];
	let current: RichBtnSpec[] = [];
	let currentUnits = 0;
	let currentMaxLabel = 0;

	for (let i = 0; i < row.length; i++) {
		const btn = row[i]!;
		const w = widths[i]!;
		const cost = w + MOBILE_BTN_CHROME;

		if (w > WIDE_BTN_LABEL_LIMIT) {
			if (current.length > 0) {
				packed.push(current);
				current = [];
				currentUnits = 0;
				currentMaxLabel = 0;
			}
			packed.push([btn]);
			continue;
		}

		const nextLen = current.length + 1;
		const nextMax = Math.max(currentMaxLabel, w);
		const nextUnits = currentUnits + cost;
		const allowedMax = nextMax <= THREE_COL_LABEL_LIMIT ? MOBILE_MAX_PER_ROW : 2;
		const budget = nextLen === 2 ? MOBILE_ROW_BUDGET + 2 : MOBILE_ROW_BUDGET;

		if (current.length > 0 && (nextLen > allowedMax || nextUnits > budget)) {
			packed.push(current);
			current = [btn];
			currentUnits = cost;
			currentMaxLabel = w;
		} else {
			current.push(btn);
			currentUnits = nextUnits;
			currentMaxLabel = nextMax;
		}
	}
	if (current.length > 0) packed.push(current);
	return packed;
}

const ESCAPE_BTN_ATTR_RE = /[&<>"]/g;

function escapeBtnAttr(s: string): string {
	if (!s.includes("&") && !s.includes("<") && !s.includes(">") && !s.includes('"')) return s;
	return s.replace(ESCAPE_BTN_ATTR_RE, (ch) =>
		ch === "&" ? "&amp;" : ch === "<" ? "&lt;" : ch === ">" ? "&gt;" : "&quot;",
	);
}

/** Clip text by Unicode code points to fit Telegram's CopyTextButton limit safely. */
export function clipCopyText(text: string, max = 250): string {
	if (text.length <= max) return text;
	return Array.from(text).slice(0, max).join("");
}

function renderSingleTgButton(b: RichBtnSpec): string {
	const type = b.type ?? "callback_data";
	// Bot API 10.3+: style="link" is valid only on callback_data buttons
	const effectiveStyle = b.style === "link" && type !== "callback_data" ? undefined : b.style;
	const styleAttr = effectiveStyle ? ` style="${effectiveStyle}"` : "";
	const iconAttr = b.iconCustomEmojiId
		? ` icon-custom-emoji-id="${escapeBtnAttr(b.iconCustomEmojiId)}"`
		: "";
	const label = escapeHtml(b.text);
	if (type === "disabled") {
		return `<tg-button type="disabled"${styleAttr}${iconAttr}>${label}</tg-button>`;
	}
	if (type === "copy_text") {
		return `<tg-button type="copy_text"${styleAttr}${iconAttr} text="${escapeBtnAttr(b.copyText ?? "")}">${label}</tg-button>`;
	}
	if (type === "url") {
		return `<tg-button type="url"${styleAttr}${iconAttr} url="${escapeBtnAttr(b.url ?? "")}">${label}</tg-button>`;
	}
	return `<tg-button type="callback_data"${styleAttr}${iconAttr} data="${escapeBtnAttr(b.data ?? "")}">${label}</tg-button>`;
}

/** Render Bot API 10.3+ inline flowing chip buttons (`RichTextButton` inside `<p>`) that wrap naturally on mobile. */
export function renderInlineButtons(buttons: ReadonlyArray<RichBtnSpec>): string {
	if (buttons.length === 0) return "";
	return `<p>${buttons.map(renderSingleTgButton).join(" ")}</p>`;
}

export function renderButtonRows(rows: ReadonlyArray<RichButtonRowInput>): string {
	const out: string[] = [];
	for (const entry of rows) {
		const isSpec = !Array.isArray(entry);
		const spec = isSpec ? (entry as RichButtonRowSpec) : undefined;
		const buttons = spec ? spec.buttons : (entry as ReadonlyArray<RichBtnSpec>);
		if (buttons.length === 0) continue;

		const alignAttr = spec?.align ? ` align="${spec.align}"` : "";
		const groups = spec?.preserve || spec?.align ? [[...buttons]] : packButtonsForMobile(buttons);
		for (const group of groups) {
			out.push(`<tg-button-row${alignAttr}>${group.map(renderSingleTgButton).join("")}</tg-button-row>`);
		}
	}
	return out.join("\n");
}

export function clipInlineText(text: string, maxLen: number): string {
	const clean = text.replace(/\s+/g, " ").trim();
	if (clean.length <= maxLen) return clean;
	return `${clean.slice(0, Math.max(1, maxLen - 1)).trimEnd()}…`;
}
