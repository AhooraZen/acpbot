import { Database, type Statement } from "bun:sqlite";
import { mkdirSync } from "node:fs";
import { join } from "node:path";

export interface ChatSessionRecord {
	readonly chatKey: string;
	readonly sessionId: string | null;
	readonly cwd: string;
	readonly additionalDirs: readonly string[];
	readonly modelId: string | null;
	readonly modeId: string | null;
	readonly thoughtLevel: string | null;
	readonly title: string | null;
	readonly updatedAt: number;
}

interface RawChatRow {
	chat_key: string;
	session_id: string | null;
	cwd: string;
	additional_dirs: string;
	model_id: string | null;
	mode_id: string | null;
	thought_level: string | null;
	title: string | null;
	updated_at: number;
}

export interface ThreadMessageLike {
	readonly message_thread_id?: number;
	readonly is_topic_message?: boolean;
	readonly chat?: { readonly is_forum?: boolean };
}

const EMPTY_DIRS: readonly string[] = Object.freeze([]);

/** Return message_thread_id only for real forum topics, ignoring non-forum reply-chain IDs. */
export function normalizeThreadId(msg: ThreadMessageLike | undefined): number | undefined {
	if (!msg) return undefined;
	if (msg.is_topic_message === false) return undefined;
	const tid = msg.message_thread_id;
	if (typeof tid !== "number" || tid <= 0) return undefined;
	if (msg.is_topic_message === true || msg.chat?.is_forum === true) return tid;
	return undefined;
}

export function chatKey(chatId: number, threadId?: number): string {
	return threadId !== undefined && threadId > 0 ? `${chatId}:${threadId}` : String(chatId);
}

function parseDirsJson(raw: string): readonly string[] {
	if (!raw || raw === "[]") return EMPTY_DIRS;
	try {
		const parsed: unknown = JSON.parse(raw);
		if (!Array.isArray(parsed)) return EMPTY_DIRS;
		return parsed.filter((x): x is string => typeof x === "string" && x.length > 0);
	} catch {
		return EMPTY_DIRS;
	}
}

function toRecord(row: RawChatRow): ChatSessionRecord {
	return {
		chatKey: row.chat_key,
		sessionId: row.session_id,
		cwd: row.cwd,
		additionalDirs: parseDirsJson(row.additional_dirs),
		modelId: row.model_id,
		modeId: row.mode_id,
		thoughtLevel: row.thought_level,
		title: row.title,
		updatedAt: row.updated_at,
	};
}

/** Persistent SQLite store mapping Telegram chats/topics to ACP sessions and preferences. */
export class SessionStore {
	private readonly db: Database;
	private readonly stmtGet: Statement<RawChatRow, [string]>;
	private readonly stmtInsertDefault: Statement<unknown, [string, string, number]>;
	private readonly stmtUpsert: Statement<
		unknown,
		[
			string,
			string | null,
			string,
			string,
			string | null,
			string | null,
			string | null,
			string | null,
			number,
			number,
			number,
			number,
			number,
			number,
		]
	>;
	private readonly stmtSetCwd: Statement<unknown, [string, string, number]>;
	private readonly stmtUpdateSettings: Statement<
		unknown,
		[
			string,
			string | null,
			string,
			string | null,
			string | null,
			string | null,
			string | null,
			number,
			number,
			number,
			number,
			number,
			number,
		]
	>;
	private readonly stmtClearSession: Statement<unknown, [number, string]>;
	private readonly stmtUpdateDirs: Statement<unknown, [string, number, string]>;
	private readonly stmtClearDirs: Statement<unknown, [number, string]>;
	private readonly stmtGetSetting: Statement<{ value: string }, [string]>;
	private readonly stmtSetSetting: Statement<unknown, [string, string, number]>;
	private readonly stmtDeleteSetting: Statement<unknown, [string]>;

	constructor(dataDir: string) {
		mkdirSync(dataDir, { recursive: true });
		this.db = new Database(join(dataDir, "acpbot.db"));
		this.db.exec(`
			PRAGMA journal_mode = WAL;
			PRAGMA synchronous = NORMAL;
			PRAGMA busy_timeout = 3000;
			PRAGMA temp_store = MEMORY;
			PRAGMA cache_size = -8000;
			CREATE TABLE IF NOT EXISTS chat_sessions (
				chat_key TEXT PRIMARY KEY,
				session_id TEXT,
				cwd TEXT NOT NULL,
				additional_dirs TEXT NOT NULL DEFAULT '[]',
				model_id TEXT,
				mode_id TEXT,
				thought_level TEXT,
				title TEXT,
				updated_at INTEGER NOT NULL
			);
			CREATE TABLE IF NOT EXISTS bot_settings (
				key TEXT PRIMARY KEY,
				value TEXT NOT NULL,
				updated_at INTEGER NOT NULL
			);
		`);
		this.stmtGet = this.db.query<RawChatRow, [string]>(
			"SELECT * FROM chat_sessions WHERE chat_key = ?",
		);
		this.stmtInsertDefault = this.db.query<unknown, [string, string, number]>(
			`INSERT INTO chat_sessions (chat_key, session_id, cwd, additional_dirs, updated_at)
			 VALUES (?, NULL, ?, '[]', ?)`,
		);
		this.stmtUpsert = this.db.query(
			`INSERT INTO chat_sessions (
				chat_key, session_id, cwd, additional_dirs, model_id, mode_id, thought_level, title, updated_at
			) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)
			ON CONFLICT(chat_key) DO UPDATE SET
				session_id = excluded.session_id,
				cwd = excluded.cwd,
				additional_dirs = CASE WHEN ?10 THEN excluded.additional_dirs ELSE chat_sessions.additional_dirs END,
				model_id = CASE WHEN ?11 THEN excluded.model_id ELSE chat_sessions.model_id END,
				mode_id = CASE WHEN ?12 THEN excluded.mode_id ELSE chat_sessions.mode_id END,
				thought_level = CASE WHEN ?13 THEN excluded.thought_level ELSE chat_sessions.thought_level END,
				title = CASE WHEN ?14 THEN excluded.title ELSE chat_sessions.title END,
				updated_at = excluded.updated_at`,
		);
		this.stmtSetCwd = this.db.query<unknown, [string, string, number]>(
			`INSERT INTO chat_sessions (chat_key, session_id, cwd, additional_dirs, updated_at)
			 VALUES (?1, NULL, ?2, '[]', ?3)
			 ON CONFLICT(chat_key) DO UPDATE SET
				session_id = NULL,
				cwd = excluded.cwd,
				title = NULL,
				updated_at = excluded.updated_at`,
		);
		this.stmtUpdateSettings = this.db.query(
			`INSERT INTO chat_sessions (
				chat_key, session_id, cwd, additional_dirs, model_id, mode_id, thought_level, title, updated_at
			) VALUES (?1, ?2, ?3, '[]', ?4, ?5, ?6, ?7, ?8)
			ON CONFLICT(chat_key) DO UPDATE SET
				session_id = CASE WHEN ?9 THEN excluded.session_id ELSE chat_sessions.session_id END,
				model_id = CASE WHEN ?10 THEN excluded.model_id ELSE chat_sessions.model_id END,
				mode_id = CASE WHEN ?11 THEN excluded.mode_id ELSE chat_sessions.mode_id END,
				thought_level = CASE WHEN ?12 THEN excluded.thought_level ELSE chat_sessions.thought_level END,
				title = CASE WHEN ?13 THEN excluded.title ELSE chat_sessions.title END,
				updated_at = excluded.updated_at`,
		);
		this.stmtClearSession = this.db.query<unknown, [number, string]>(
			"UPDATE chat_sessions SET session_id = NULL, title = NULL, updated_at = ? WHERE chat_key = ?",
		);
		this.stmtUpdateDirs = this.db.query<unknown, [string, number, string]>(
			"UPDATE chat_sessions SET additional_dirs = ?, updated_at = ? WHERE chat_key = ?",
		);
		this.stmtClearDirs = this.db.query<unknown, [number, string]>(
			"UPDATE chat_sessions SET additional_dirs = '[]', updated_at = ? WHERE chat_key = ?",
		);
		this.stmtGetSetting = this.db.query<{ value: string }, [string]>(
			"SELECT value FROM bot_settings WHERE key = ?",
		);
		this.stmtSetSetting = this.db.query<unknown, [string, string, number]>(
			`INSERT INTO bot_settings (key, value, updated_at)
			 VALUES (?1, ?2, ?3)
			 ON CONFLICT(key) DO UPDATE SET
				value = excluded.value,
				updated_at = excluded.updated_at`,
		);
		this.stmtDeleteSetting = this.db.query<unknown, [string]>(
			"DELETE FROM bot_settings WHERE key = ?",
		);
	}

	getChatSession(key: string): ChatSessionRecord | null {
		const row = this.stmtGet.get(key);
		return row ? toRecord(row) : null;
	}

	getOrCreateChatSession(key: string, defaultCwd: string): ChatSessionRecord {
		const existing = this.getChatSession(key);
		if (existing) return existing;
		const now = Date.now();
		this.stmtInsertDefault.run(key, defaultCwd, now);
		return {
			chatKey: key,
			sessionId: null,
			cwd: defaultCwd,
			additionalDirs: EMPTY_DIRS,
			modelId: null,
			modeId: null,
			thoughtLevel: null,
			title: null,
			updatedAt: now,
		};
	}

	upsertChatSession(
		key: string,
		fields: {
			sessionId: string | null;
			cwd: string;
			additionalDirs?: readonly string[];
			modelId?: string | null;
			modeId?: string | null;
			thoughtLevel?: string | null;
			title?: string | null;
		},
	): void {
		const dirs = fields.additionalDirs;
		const dirsJson = dirs !== undefined && dirs.length > 0 ? JSON.stringify(dirs) : "[]";
		this.stmtUpsert.run(
			key,
			fields.sessionId,
			fields.cwd,
			dirsJson,
			fields.modelId ?? null,
			fields.modeId ?? null,
			fields.thoughtLevel ?? null,
			fields.title ?? null,
			Date.now(),
			dirs !== undefined ? 1 : 0,
			fields.modelId !== undefined ? 1 : 0,
			fields.modeId !== undefined ? 1 : 0,
			fields.thoughtLevel !== undefined ? 1 : 0,
			fields.title !== undefined ? 1 : 0,
		);
	}

	clearSessionId(key: string): void {
		this.stmtClearSession.run(Date.now(), key);
	}

	setCwd(key: string, cwd: string): void {
		this.stmtSetCwd.run(key, cwd, Date.now());
	}

	addAdditionalDir(key: string, defaultCwd: string, dir: string): readonly string[] {
		const rec = this.getOrCreateChatSession(key, defaultCwd);
		if (rec.additionalDirs.includes(dir)) return rec.additionalDirs;
		const next = [...rec.additionalDirs, dir];
		this.stmtUpdateDirs.run(JSON.stringify(next), Date.now(), key);
		return next;
	}

	clearAdditionalDirs(key: string): void {
		this.stmtClearDirs.run(Date.now(), key);
	}

	updateSettings(
		key: string,
		defaultCwd: string,
		patch: {
			sessionId?: string | null;
			modelId?: string | null;
			modeId?: string | null;
			thoughtLevel?: string | null;
			title?: string | null;
		},
	): void {
		this.stmtUpdateSettings.run(
			key,
			patch.sessionId ?? null,
			defaultCwd,
			patch.modelId ?? null,
			patch.modeId ?? null,
			patch.thoughtLevel ?? null,
			patch.title ?? null,
			Date.now(),
			patch.sessionId !== undefined ? 1 : 0,
			patch.modelId !== undefined ? 1 : 0,
			patch.modeId !== undefined ? 1 : 0,
			patch.thoughtLevel !== undefined ? 1 : 0,
			patch.title !== undefined ? 1 : 0,
		);
	}

	getSetting(key: string): string | null {
		return this.stmtGetSetting.get(key)?.value ?? null;
	}

	setSetting(key: string, value: string | null): void {
		if (value === null) {
			this.stmtDeleteSetting.run(key);
			return;
		}
		this.stmtSetSetting.run(key, value, Date.now());
	}

	/**
	 * Read persisted group trigger phrases for a group chat (per-chat override -> global -> null).
	 * Returns null when no custom override is stored so callers fall back to default trigger phrases.
	 */
	getGroupTriggers(chatId: number): string[] | null {
		const parseStored = (raw: string | null): string[] | null => {
			if (!raw) return null;
			try {
				const parsed = JSON.parse(raw) as unknown;
				if (!Array.isArray(parsed)) return null;
				const cleaned = parsed
					.filter((x): x is string => typeof x === "string" && x.trim().length > 0)
					.map((x) => x.trim());
				return cleaned.length > 0 ? cleaned : null;
			} catch {
				return null;
			}
		};
		if (chatId < 0) {
			const chatOverride = parseStored(this.getSetting(`group_triggers:${chatId}`));
			if (chatOverride) return chatOverride;
		}
		return parseStored(this.getSetting("group_triggers:global"));
	}

	/** Persist or clear custom group trigger phrases for a specific group chat or globally. */
	setGroupTriggers(scope: "global" | number, triggers: readonly string[] | null): void {
		const key = scope === "global" ? "group_triggers:global" : `group_triggers:${scope}`;
		if (!triggers || triggers.length === 0) {
			this.setSetting(key, null);
			return;
		}
		this.setSetting(key, JSON.stringify(triggers));
	}

	close(): void {
		this.stmtGet.finalize();
		this.stmtInsertDefault.finalize();
		this.stmtUpsert.finalize();
		this.stmtSetCwd.finalize();
		this.stmtUpdateSettings.finalize();
		this.stmtClearSession.finalize();
		this.stmtUpdateDirs.finalize();
		this.stmtClearDirs.finalize();
		this.stmtGetSetting.finalize();
		this.stmtSetSetting.finalize();
		this.stmtDeleteSetting.finalize();
		this.db.close();
	}
}
