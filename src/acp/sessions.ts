import { Database } from "bun:sqlite";
import { homedir } from "node:os";
import { join } from "node:path";
import type { AcpSessionSummary } from "./types";

interface LocalConversationRow {
	conversation_id: string;
	title: string;
	workspace_uris: string;
	last_modified_time: string;
}

export function resolveAppDataDir(explicitDir?: string): string {
	if (explicitDir !== undefined) return explicitDir;
	const envDir = process.env.AGY_APP_DATA_DIR?.trim();
	return envDir || join(homedir(), ".gemini/antigravity-cli");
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
	for (const entry of parsed) {
		if (typeof entry !== "string") continue;
		const val = entry.trim();
		if (!val) continue;
		if (val.startsWith("file://")) {
			try {
				const pathname = decodeURIComponent(new URL(val).pathname);
				if (pathname) return pathname;
			} catch {
				return val;
			}
		} else {
			return val;
		}
	}
	return "";
}

const SQLITE_TIMESTAMP_SPACE_RE = /^(\d{4}-\d{2}-\d{2})\s+(\d{2}:\d{2}:\d{2})/;
const SUB_MS_FRACTION_RE = /(\.\d{3})\d+/;

export function normalizeModifiedTime(rawTime: string): string | undefined {
	const trimmed = rawTime.trim();
	if (!trimmed || trimmed.startsWith("0001-01-01")) return undefined;
	let iso = trimmed.replace(SQLITE_TIMESTAMP_SPACE_RE, "$1T$2");
	iso = iso.replace(SUB_MS_FRACTION_RE, "$1");
	const ms = Date.parse(iso);
	return Number.isFinite(ms) ? iso : undefined;
}

export function parseUpdatedAtMs(iso?: string): number {
	if (!iso || iso.startsWith("0001-01-01")) return 0;
	const ms = Date.parse(iso);
	return Number.isFinite(ms) && ms > 0 ? ms : 0;
}

export function readLocalConversationsDb(dbPath: string): AcpSessionSummary[] {
	if (!dbPath) return [];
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
		for (const row of rows) {
			if (!row.conversation_id) continue;
			const updatedAt = normalizeModifiedTime(row.last_modified_time ?? "");
			sessions.push({
				sessionId: row.conversation_id,
				cwd: normalizeWorkspaceUri(row.workspace_uris ?? ""),
				...(row.title ? { title: row.title } : {}),
				...(updatedAt ? { updatedAt } : {}),
			});
		}
		return sessions;
	} catch {
		return [];
	} finally {
		try {
			db?.close();
		} catch {
			// Ignore close errors on failed/readonly handles
		}
	}
}

export function mergeSessionsWithLocalDb(
	acpSessions: readonly AcpSessionSummary[],
	localSessions: readonly AcpSessionSummary[],
): AcpSessionSummary[] {
	const merged = new Map<string, AcpSessionSummary>();
	for (let i = 0; i < acpSessions.length; i++) {
		const session = acpSessions[i]!;
		merged.set(session.sessionId, session);
	}
	for (let i = 0; i < localSessions.length; i++) {
		const session = localSessions[i]!;
		if (!merged.has(session.sessionId)) {
			merged.set(session.sessionId, session);
		}
	}
	// Precompute epoch ms once (Schwartzian transform) instead of Date.parse inside comparator
	const keyed: Array<{ session: AcpSessionSummary; ms: number }> = [];
	for (const session of merged.values()) {
		keyed.push({ session, ms: parseUpdatedAtMs(session.updatedAt) });
	}
	keyed.sort((a, b) => b.ms - a.ms);
	const out = new Array<AcpSessionSummary>(keyed.length);
	for (let i = 0; i < keyed.length; i++) {
		out[i] = keyed[i]!.session;
	}
	return out;
}
