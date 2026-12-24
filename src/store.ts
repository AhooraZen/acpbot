import { Database } from "bun:sqlite";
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
	if (!raw || raw === "[]") return [];
	try {
		const parsed: unknown = JSON.parse(raw);
		if (!Array.isArray(parsed)) return [];
		return parsed.filter((x): x is string => typeof x === "string" && x.length > 0);
	} catch {
		return [];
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
	private readonly stmtGet: ReturnType<Database["query"]>;
	private readonly stmtInsertDefault: ReturnType<Database["query"]>;
	private readonly stmtUpsert: ReturnType<Database["query"]>;
	private readonly stmtClearSession: ReturnType<Database["query"]>;
	private readonly stmtUpdateDirs: ReturnType<Database["query"]>;
	private readonly stmtClearDirs: ReturnType<Database["query"]>;

	constructor(dataDir: string) {
		mkdirSync(dataDir, { recursive: true });
		this.db = new Database(join(dataDir, "acpbot.db"));
		this.db.exec(`
			PRAGMA journal_mode = WAL;
			PRAGMA synchronous = NORMAL;
			PRAGMA busy_timeout = 5000;
			PRAGMA temp_store = MEMORY;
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
		`);
		this.stmtGet = this.db.query("SELECT * FROM chat_sessions WHERE chat_key = ?");
		this.stmtInsertDefault = this.db.query(
			`INSERT INTO chat_sessions (chat_key, session_id, cwd, additional_dirs, updated_at)
			 VALUES (?, NULL, ?, '[]', ?)`,
		);
		this.stmtUpsert = this.db.query(
			`INSERT INTO chat_sessions (
				chat_key, session_id, cwd, additional_dirs, model_id, mode_id, thought_level, title, updated_at
			) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
			ON CONFLICT(chat_key) DO UPDATE SET
				session_id = excluded.session_id,
				cwd = excluded.cwd,
				additional_dirs = excluded.additional_dirs,
				model_id = excluded.model_id,
				mode_id = excluded.mode_id,
				thought_level = excluded.thought_level,
				title = excluded.title,
				updated_at = excluded.updated_at`,
		);
		this.stmtClearSession = this.db.query(
			"UPDATE chat_sessions SET session_id = NULL, title = NULL, updated_at = ? WHERE chat_key = ?",
		);
		this.stmtUpdateDirs = this.db.query(
			"UPDATE chat_sessions SET additional_dirs = ?, updated_at = ? WHERE chat_key = ?",
		);
		this.stmtClearDirs = this.db.query(
			"UPDATE chat_sessions SET additional_dirs = '[]', updated_at = ? WHERE chat_key = ?",
		);
	}

	getChatSession(key: string): ChatSessionRecord | null {
		const row = this.stmtGet.get(key) as RawChatRow | null;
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
			additionalDirs: [],
			modelId: null,
			modeId: null,
			thoughtLevel: null,
			title: null,
			updatedAt: now,
		};
	}

	private writeUpsert(
		key: string,
		sessionId: string | null,
		cwd: string,
		additionalDirsJson: string,
		modelId: string | null,
		modeId: string | null,
		thoughtLevel: string | null,
		title: string | null,
	): void {
		this.stmtUpsert.run(
			key,
			sessionId,
			cwd,
			additionalDirsJson,
			modelId,
			modeId,
			thoughtLevel,
			title,
			Date.now(),
		);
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
		const needExisting =
			fields.additionalDirs === undefined ||
			fields.modelId === undefined ||
			fields.modeId === undefined ||
			fields.thoughtLevel === undefined ||
			fields.title === undefined;
		const existing = needExisting ? this.getChatSession(key) : null;
		const dirs = fields.additionalDirs ?? existing?.additionalDirs ?? [];
		this.writeUpsert(
			key,
			fields.sessionId,
			fields.cwd,
			dirs.length === 0 ? "[]" : JSON.stringify(dirs),
			fields.modelId !== undefined ? fields.modelId : (existing?.modelId ?? null),
			fields.modeId !== undefined ? fields.modeId : (existing?.modeId ?? null),
			fields.thoughtLevel !== undefined ? fields.thoughtLevel : (existing?.thoughtLevel ?? null),
			fields.title !== undefined ? fields.title : (existing?.title ?? null),
		);
	}

	clearSessionId(key: string): void {
		this.stmtClearSession.run(Date.now(), key);
	}

	setCwd(key: string, cwd: string): void {
		const existing = this.getChatSession(key);
		if (!existing) {
			this.writeUpsert(key, null, cwd, "[]", null, null, null, null);
			return;
		}
		this.writeUpsert(
			key,
			null,
			cwd,
			existing.additionalDirs.length === 0 ? "[]" : JSON.stringify(existing.additionalDirs),
			existing.modelId,
			existing.modeId,
			existing.thoughtLevel,
			null,
		);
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
		const rec = this.getChatSession(key);
		if (!rec) {
			this.writeUpsert(
				key,
				patch.sessionId ?? null,
				defaultCwd,
				"[]",
				patch.modelId ?? null,
				patch.modeId ?? null,
				patch.thoughtLevel ?? null,
				patch.title ?? null,
			);
			return;
		}
		this.writeUpsert(
			key,
			patch.sessionId !== undefined ? patch.sessionId : rec.sessionId,
			rec.cwd,
			rec.additionalDirs.length === 0 ? "[]" : JSON.stringify(rec.additionalDirs),
			patch.modelId !== undefined ? patch.modelId : rec.modelId,
			patch.modeId !== undefined ? patch.modeId : rec.modeId,
			patch.thoughtLevel !== undefined ? patch.thoughtLevel : rec.thoughtLevel,
			patch.title !== undefined ? patch.title : rec.title,
		);
	}

	close(): void {
		this.stmtGet.finalize();
		this.stmtInsertDefault.finalize();
		this.stmtUpsert.finalize();
		this.stmtClearSession.finalize();
		this.stmtUpdateDirs.finalize();
		this.stmtClearDirs.finalize();
		this.db.close();
	}
}
