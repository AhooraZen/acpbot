import { Database } from "bun:sqlite";
import { existsSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { AcpSessionSummary } from "./types";

interface LocalConversationRow {
	conversation_id: string;
	title: string;
	workspace_uris: string;
	last_modified_time: string;
}

interface LocalDbCacheEntry {
	readonly signature: string;
	readonly sessions: readonly AcpSessionSummary[];
}

const MAX_LOCAL_DB_CACHE_ENTRIES = 8;
const localDbCache = new Map<string, LocalDbCacheEntry>();

export function resolveAppDataDir(explicitDir?: string): string {
	if (explicitDir !== undefined) return explicitDir;
	const envDir = process.env.AGY_APP_DATA_DIR?.trim();
	return envDir || join(homedir(), ".gemini/antigravity-cli");
}

function decodeFileUri(uri: string): string {
	// Fast path for standard local POSIX URIs: file:///path/to/dir (no query/hash)
	if (
		uri.startsWith("file:///") &&
		uri.indexOf("?", 8) === -1 &&
		uri.indexOf("#", 8) === -1
	) {
		const rawPath = uri.slice(7);
		if (rawPath.indexOf("%") === -1) return rawPath;
		try {
			return decodeURIComponent(rawPath);
		} catch {
			return uri;
		}
	}
	try {
		const pathname = decodeURIComponent(new URL(uri).pathname);
		if (pathname) return pathname;
	} catch {
		return uri;
	}
	return "";
}

export function normalizeWorkspaceUri(rawUris: string): string {
	const trimmed = rawUris.trim();
	if (!trimmed || trimmed === "[]") return "";
	let parsed: unknown;
	try {
		parsed = JSON.parse(trimmed);
	} catch {
		return "";
	}
	if (!Array.isArray(parsed)) return "";
	for (let i = 0; i < parsed.length; i++) {
		const entry: unknown = parsed[i];
		if (typeof entry !== "string") continue;
		const val = entry.trim();
		if (!val) continue;
		if (val.startsWith("file://")) {
			const pathname = decodeFileUri(val);
			if (pathname) return pathname;
		} else {
			return val;
		}
	}
	return "";
}

const SQLITE_TIMESTAMP_SPACE_RE = /^(\d{4}-\d{2}-\d{2})\s+(\d{2}:\d{2}:\d{2})/;

export function normalizeModifiedTime(rawTime: string): string | undefined {
	const trimmed = rawTime.trim();
	if (!trimmed || (trimmed.charCodeAt(0) === 48 && trimmed.startsWith("0001-01-01"))) {
		return undefined;
	}
	let iso = trimmed;
	if (iso.length >= 19 && iso.charCodeAt(10) === 32) {
		if (
			iso.charCodeAt(4) === 45 &&
			iso.charCodeAt(7) === 45 &&
			iso.charCodeAt(11) !== 32 &&
			iso.charCodeAt(13) === 58 &&
			iso.charCodeAt(16) === 58
		) {
			iso = `${iso.slice(0, 10)}T${iso.slice(11)}`;
		} else {
			iso = iso.replace(SQLITE_TIMESTAMP_SPACE_RE, "$1T$2");
		}
	}
	const dot = iso.indexOf(".", 18);
	if (dot !== -1) {
		let digitEnd = dot + 1;
		while (digitEnd < iso.length) {
			const code = iso.charCodeAt(digitEnd);
			if (code < 48 || code > 57) break;
			digitEnd++;
		}
		if (digitEnd - dot > 4) {
			iso = `${iso.slice(0, dot + 4)}${iso.slice(digitEnd)}`;
		}
	}
	const ms = Date.parse(iso);
	return Number.isFinite(ms) ? iso : undefined;
}

export function parseUpdatedAtMs(iso?: string): number {
	if (!iso || (iso.charCodeAt(0) === 48 && iso.startsWith("0001-01-01"))) return 0;
	const ms = Date.parse(iso);
	return Number.isFinite(ms) && ms > 0 ? ms : 0;
}

function getDbStatSignature(dbPath: string): string | null {
	try {
		const main = statSync(dbPath, { bigint: true });
		let walSig = "";
		try {
			const wal = statSync(`${dbPath}-wal`, { bigint: true });
			walSig = `${wal.ino}:${wal.size}:${wal.mtimeNs}:${wal.ctimeNs}`;
		} catch {
			// No WAL file present
		}
		return `${main.ino}:${main.size}:${main.mtimeNs}:${main.ctimeNs}|${walSig}`;
	} catch {
		return null;
	}
}

export function readLocalConversationsDb(dbPath: string): AcpSessionSummary[] {
	if (!dbPath) return [];
	const signature = getDbStatSignature(dbPath);
	if (!signature) {
		localDbCache.delete(dbPath);
		return [];
	}
	const cached = localDbCache.get(dbPath);
	if (cached && cached.signature === signature) {
		return cached.sessions.slice();
	}

	let db: Database | null = null;
	try {
		db = new Database(dbPath, { readonly: true });
		const rows = db
			.query<LocalConversationRow, []>(
				`SELECT conversation_id, title, workspace_uris, last_modified_time
				 FROM conversation_summaries
				 WHERE parent_conversation_id = ''`,
			)
			.all();

		const sessions: AcpSessionSummary[] = [];
		for (let i = 0; i < rows.length; i++) {
			const row = rows[i];
			if (!row || !row.conversation_id) continue;
			const updatedAt = normalizeModifiedTime(row.last_modified_time ?? "");
			sessions.push({
				sessionId: row.conversation_id,
				cwd: normalizeWorkspaceUri(row.workspace_uris ?? ""),
				...(row.title ? { title: row.title } : {}),
				...(updatedAt ? { updatedAt } : {}),
			});
		}

		if (localDbCache.has(dbPath)) {
			localDbCache.delete(dbPath);
		} else if (localDbCache.size >= MAX_LOCAL_DB_CACHE_ENTRIES) {
			const oldest = localDbCache.keys().next();
			if (!oldest.done) localDbCache.delete(oldest.value);
		}
		localDbCache.set(dbPath, { signature, sessions });
		return sessions.slice();
	} catch {
		localDbCache.delete(dbPath);
		return [];
	} finally {
		try {
			db?.close();
		} catch {
			// Ignore close errors on failed/readonly handles
		}
	}
}

export interface SessionPromptEntry {
	readonly stepIndex: number;
	readonly text: string;
	readonly createdAt?: string;
}

const SAFE_SESSION_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;
const USER_REQUEST_TAG_RE = /<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/i;
const CONTEXT_SUMMARY_BLOCK_RE = /<CONTEXT_SUMMARY>[\s\S]*?<\/CONTEXT_SUMMARY>/gi;
const ADDITIONAL_METADATA_RE = /<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>/gi;

function extractPromptTextFromContent(raw: unknown): string {
	if (typeof raw !== "string" || !raw) return "";
	const match = USER_REQUEST_TAG_RE.exec(raw);
	const body = match
		? match[1] ?? ""
		: raw.replace(CONTEXT_SUMMARY_BLOCK_RE, "").replace(ADDITIONAL_METADATA_RE, "");
	return body.replace(/\s+/g, " ").trim();
}

/**
 * Reads user prompts from `<appDataDir>/brain/<sessionId>/.system_generated/logs/transcript.jsonl`,
 * returned newest-first (index 0 = most recent prompt).
 */
export function readSessionPrompts(
	sessionId: string,
	explicitAppDataDir?: string,
): SessionPromptEntry[] {
	if (!SAFE_SESSION_ID_RE.test(sessionId)) return [];
	const appDataDir = resolveAppDataDir(explicitAppDataDir);
	if (!appDataDir) return [];
	const logPath = join(appDataDir, "brain", sessionId, ".system_generated", "logs", "transcript.jsonl");
	let raw: string;
	try {
		raw = readFileSync(logPath, "utf8");
	} catch {
		return [];
	}
	const entries: SessionPromptEntry[] = [];
	const lines = raw.split("\n");
	for (let i = 0; i < lines.length; i++) {
		const line = lines[i]?.trim();
		if (!line || !line.includes("USER_INPUT")) continue;
		let obj: Record<string, unknown>;
		try {
			obj = JSON.parse(line) as Record<string, unknown>;
		} catch {
			continue;
		}
		if (obj.type !== "USER_INPUT") continue;
		const text = extractPromptTextFromContent(obj.content);
		if (!text) continue;
		const stepIndex =
			typeof obj.step_index === "number" && Number.isFinite(obj.step_index)
				? obj.step_index
				: i;
		const createdAt = typeof obj.created_at === "string" ? obj.created_at : undefined;
		entries.push({ stepIndex, text, createdAt });
	}
	entries.reverse();
	return entries;
}

export interface TruncateSessionResult {
	readonly ok: boolean;
	readonly deletedSteps: number;
	readonly remainingSteps: number;
	readonly transcriptLinesKept: number;
	readonly error?: string;
}

function truncateTranscriptFile(filePath: string, cutStepIndex: number): number {
	if (!existsSync(filePath)) return 0;
	const lines = readFileSync(filePath, "utf8").split("\n");
	const kept: string[] = [];
	for (let i = 0; i < lines.length; i++) {
		const line = lines[i];
		if (!line || !line.trim()) continue;
		try {
			const obj = JSON.parse(line) as { step_index?: unknown };
			if (typeof obj.step_index === "number" && obj.step_index >= cutStepIndex) {
				continue;
			}
		} catch {
			// Keep malformed lines intact rather than dropping unknown data
		}
		kept.push(line);
	}
	writeFileSync(filePath, kept.length > 0 ? `${kept.join("\n")}\n` : "", "utf8");
	return kept.length;
}

/**
 * Rewinds a closed Antigravity conversation in place by deleting `steps` with
 * `idx >= cutStepIndex` from `<appDataDir>/conversations/<sessionId>.db` and
 * trimming `transcript.jsonl` / `transcript_full.jsonl` to match.
 * Caller MUST close the ACP session first so WAL is flushed cleanly.
 */
export function truncateSessionToStep(
	sessionId: string,
	cutStepIndex: number,
	explicitAppDataDir?: string,
): TruncateSessionResult {
	if (!SAFE_SESSION_ID_RE.test(sessionId)) {
		return { ok: false, deletedSteps: 0, remainingSteps: 0, transcriptLinesKept: 0, error: "Invalid session ID" };
	}
	if (!Number.isInteger(cutStepIndex) || cutStepIndex < 0) {
		return { ok: false, deletedSteps: 0, remainingSteps: 0, transcriptLinesKept: 0, error: "Invalid step index" };
	}
	const appDataDir = resolveAppDataDir(explicitAppDataDir);
	if (!appDataDir) {
		return { ok: false, deletedSteps: 0, remainingSteps: 0, transcriptLinesKept: 0, error: "Missing app data dir" };
	}

	const convDbPath = join(appDataDir, "conversations", `${sessionId}.db`);
	if (!existsSync(convDbPath)) {
		return { ok: false, deletedSteps: 0, remainingSteps: 0, transcriptLinesKept: 0, error: "Conversation DB not found" };
	}

	let deletedSteps = 0;
	let remainingSteps = 0;
	let lastUserStepIdx = -1;
	let db: Database | undefined;
	try {
		db = new Database(convDbPath);
		const delRes = db.run("DELETE FROM steps WHERE idx >= ?", [cutStepIndex]);
		deletedSteps = delRes.changes;
		const remRow = db.query("SELECT COUNT(*) as c FROM steps").get() as { c: number } | null;
		remainingSteps = remRow?.c ?? 0;
		const lastUserRow = db
			.query("SELECT MAX(idx) as m FROM steps WHERE step_type = 14")
			.get() as { m: number | null } | null;
		lastUserStepIdx = typeof lastUserRow?.m === "number" ? lastUserRow.m : -1;
		db.exec("PRAGMA wal_checkpoint(TRUNCATE);");
	} catch (err) {
		return {
			ok: false,
			deletedSteps: 0,
			remainingSteps: 0,
			transcriptLinesKept: 0,
			error: err instanceof Error ? err.message : String(err),
		};
	} finally {
		try {
			db?.close();
		} catch {
			// Ignore close errors
		}
	}

	const logsDir = join(appDataDir, "brain", sessionId, ".system_generated", "logs");
	let transcriptLinesKept = 0;
	try {
		transcriptLinesKept = truncateTranscriptFile(join(logsDir, "transcript.jsonl"), cutStepIndex);
		truncateTranscriptFile(join(logsDir, "transcript_full.jsonl"), cutStepIndex);
	} catch {
		// Transcript trim failure should not hide a successful DB rewind
	}

	// Best-effort sync of summary DB metadata
	const summaryDbPath = join(appDataDir, "conversation_summaries.db");
	if (existsSync(summaryDbPath)) {
		let sdb: Database | undefined;
		try {
			sdb = new Database(summaryDbPath);
			sdb.run(
				"UPDATE conversation_summaries SET step_count = ?, last_user_input_step_index = ? WHERE conversation_id = ?",
				[remainingSteps, lastUserStepIdx, sessionId],
			);
		} catch {
			// Non-fatal if summary DB is locked or schema differs
		} finally {
			try {
				sdb?.close();
			} catch {
				// Ignore close errors
			}
		}
	}

	localDbCache.delete(summaryDbPath);
	return { ok: true, deletedSteps, remainingSteps, transcriptLinesKept };
}

export function mergeSessionsWithLocalDb(
	acpSessions: readonly AcpSessionSummary[],
	localSessions: readonly AcpSessionSummary[],
): AcpSessionSummary[] {
	if (acpSessions.length === 0 && localSessions.length === 0) return [];

	const merged = new Map<string, AcpSessionSummary>();
	for (let i = 0; i < acpSessions.length; i++) {
		const session = acpSessions[i];
		if (session) merged.set(session.sessionId, session);
	}
	for (let i = 0; i < localSessions.length; i++) {
		const session = localSessions[i];
		if (session && !merged.has(session.sessionId)) {
			merged.set(session.sessionId, session);
		}
	}
	// Precompute epoch ms once (Schwartzian transform) instead of Date.parse inside comparator
	const keyed = new Array<{ session: AcpSessionSummary; ms: number }>(merged.size);
	let idx = 0;
	for (const session of merged.values()) {
		keyed[idx++] = { session, ms: parseUpdatedAtMs(session.updatedAt) };
	}
	keyed.sort((a, b) => b.ms - a.ms);
	const out = new Array<AcpSessionSummary>(keyed.length);
	for (let i = 0; i < keyed.length; i++) {
		const item = keyed[i];
		if (item) out[i] = item.session;
	}
	return out;
}
