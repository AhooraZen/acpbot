import { Database } from "bun:sqlite";
import { afterAll, describe, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AcpClient } from "../src/acp/client";
import {
	mergeSessionsWithLocalDb,
	normalizeModifiedTime,
	normalizeWorkspaceUri,
	readLocalConversationsDb,
} from "../src/acp/sessions";
import type { AcpSessionSummary } from "../src/acp/types";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
}

function createMockConversationsDb(dbPath: string): void {
	const db = new Database(dbPath);
	try {
		db.run(`
			CREATE TABLE conversation_summaries (
				conversation_id TEXT PRIMARY KEY,
				parent_conversation_id TEXT NOT NULL DEFAULT '',
				title TEXT NOT NULL DEFAULT '',
				workspace_uris TEXT NOT NULL DEFAULT '[]',
				last_modified_time TEXT NOT NULL DEFAULT ''
			)
		`);

		const insert = db.query(`
			INSERT INTO conversation_summaries (
				conversation_id,
				parent_conversation_id,
				title,
				workspace_uris,
				last_modified_time
			) VALUES (?, ?, ?, ?, ?)
		`);

		// acpbot session
		insert.run(
			"sess-acpbot-1",
			"",
			"acpbot session",
			JSON.stringify(["file:///home/ahoura/Projects/acpbot"]),
			"2026-12-15 14:51:40.429976022+00:00",
		);

		// CLI session (not in live ACP list)
		insert.run(
			"sess-cli-1",
			"",
			"CLI session",
			JSON.stringify(["file:///home/ahoura/Projects/cli-tool"]),
			"2026-12-15 14:50:10.123456789+00:00",
		);

		// Untitled session (empty title)
		insert.run(
			"sess-untitled-1",
			"",
			"",
			JSON.stringify(["file:///home/ahoura/Projects/acpbot"]),
			"2026-12-15 14:52:05.987654321+00:00",
		);

		// Cross-project session with URI-encoded space
		insert.run(
			"sess-cross-1",
			"",
			"Cross project",
			JSON.stringify(["file:///home/ahoura/Projects/my%20other%20project"]),
			"2026-12-14 09:30:00.500000+00:00",
		);

		// Sentinel 0001-01-01 timestamp
		insert.run(
			"sess-epoch0-1",
			"",
			"Legacy zero time",
			JSON.stringify(["file:///tmp/legacy"]),
			"0001-01-01 00:00:00+00:00",
		);

		// Child subagent (must be excluded)
		insert.run(
			"sess-child-subagent",
			"sess-acpbot-1",
			"Internal subagent",
			JSON.stringify(["file:///home/ahoura/Projects/acpbot"]),
			"2026-12-15 14:59:00.000000+00:00",
		);
	} finally {
		db.close();
	}
}

function writeFakeAgyBin(dir: string, options: { cycleCursor?: boolean } = {}): string {
	const binPath = join(dir, "fake-agy");
	const cycleFlag = options.cycleCursor ? "true" : "false";
	const script = `#!/usr/bin/env bun
import { createInterface } from "node:readline";

const cycleCursor = ${cycleFlag};
const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });

function send(obj: unknown) {
	process.stdout.write(JSON.stringify(obj) + "\\n");
}

rl.on("line", (line) => {
	if (!line.trim()) return;
	const msg = JSON.parse(line);
	const { id, method, params } = msg;

	if (method === "initialize") {
		send({
			jsonrpc: "2.0",
			id,
			result: {
				protocolVersion: 1,
				agentInfo: { name: "FakeAntigravity", version: "0.0.1" },
			},
		});
		return;
	}

	if (method === "session/list") {
		const cursor = params?.cursor;
		if (!cursor) {
			send({
				jsonrpc: "2.0",
				id,
				result: {
					sessions: [
						{
							sessionId: "sess-acpbot-1",
							cwd: "/home/ahoura/Projects/acpbot",
							title: "Live ACPBot Title",
							updatedAt: "2026-12-15T14:55:00.000Z",
						},
					],
					nextCursor: "cursor-page-2",
				},
			});
			return;
		}
		if (cursor === "cursor-page-2") {
			send({
				jsonrpc: "2.0",
				id,
				result: {
					sessions: [
						{
							sessionId: "sess-live-page2",
							cwd: "/home/ahoura/Projects/page2-repo",
							title: "Live Page 2 Session",
							updatedAt: "2026-12-15T14:53:00.000Z",
						},
					],
					nextCursor: cycleCursor ? "cursor-page-2" : null,
				},
			});
			return;
		}
		send({
			jsonrpc: "2.0",
			id,
			result: { sessions: [], nextCursor: null },
		});
		return;
	}

	send({
		jsonrpc: "2.0",
		id,
		error: { code: -32601, message: "Method not found: " + method },
	});
});
`;
	writeFileSync(binPath, script, "utf8");
	chmodSync(binPath, 0o755);
	return binPath;
}

afterAll(() => {
	for (const dir of tempDirs) {
		rmSync(dir, { recursive: true, force: true });
	}
});

describe("R2 local session normalization and DB discovery", () => {
	test("normalizeWorkspaceUri handles file:// encoded paths, plain paths, and empty arrays", () => {
		const cases: ReadonlyArray<[string, string]> = [
			["", ""],
			["[]", ""],
			["not-json", ""],
			['["file:///home/ahoura/Projects/my%20project"]', "/home/ahoura/Projects/my project"],
			['["", "/plain/workspace/path"]', "/plain/workspace/path"],
			['{"not":"array"}', ""],
		];
		for (const [input, expected] of cases) {
			expect(normalizeWorkspaceUri(input)).toBe(expected);
		}
	});

	test("normalizeModifiedTime handles nanosecond timestamps and 0001-01-01 sentinels", () => {
		expect(normalizeModifiedTime("")).toBeUndefined();
		expect(normalizeModifiedTime("0001-01-01 00:00:00+00:00")).toBeUndefined();

		const nano = normalizeModifiedTime("2026-12-15 14:51:40.429976022+00:00");
		expect(nano).toBe("2026-12-15T14:51:40.429+00:00");
		expect(Number.isFinite(Date.parse(nano!))).toBe(true);

		const iso = normalizeModifiedTime("2026-12-15T10:00:00.123Z");
		expect(iso).toBe("2026-12-15T10:00:00.123Z");
	});

	test("readLocalConversationsDb loads top-level sessions, normalizes URIs/timestamps, and excludes child subagents", () => {
		const dir = makeTempDir("acpbot-db-");
		const dbPath = join(dir, "conversation_summaries.db");
		createMockConversationsDb(dbPath);

		const rows = readLocalConversationsDb(dbPath);
		const byId = new Map(rows.map((r) => [r.sessionId, r]));

		expect(byId.has("sess-child-subagent")).toBe(false);
		expect(byId.get("sess-acpbot-1")).toEqual({
			sessionId: "sess-acpbot-1",
			cwd: "/home/ahoura/Projects/acpbot",
			title: "acpbot session",
			updatedAt: "2026-12-15T14:51:40.429+00:00",
		});
		expect(byId.get("sess-cli-1")?.cwd).toBe("/home/ahoura/Projects/cli-tool");
		expect(byId.get("sess-untitled-1")).toEqual({
			sessionId: "sess-untitled-1",
			cwd: "/home/ahoura/Projects/acpbot",
			updatedAt: "2026-12-15T14:52:05.987+00:00",
		});
		expect(byId.get("sess-cross-1")?.cwd).toBe("/home/ahoura/Projects/my other project");
		expect(byId.get("sess-epoch0-1")).toEqual({
			sessionId: "sess-epoch0-1",
			cwd: "/tmp/legacy",
			title: "Legacy zero time",
		});
	});

	test("readLocalConversationsDb returns [] cleanly when DB is missing or path is empty", () => {
		const dir = makeTempDir("acpbot-missing-db-");
		expect(readLocalConversationsDb("")).toEqual([]);
		expect(readLocalConversationsDb(join(dir, "does-not-exist.db"))).toEqual([]);
	});

	test("mergeSessionsWithLocalDb deduplicates preferring live ACP and sorts descending by updatedAt", () => {
		const live: AcpSessionSummary[] = [
			{
				sessionId: "sess-acpbot-1",
				cwd: "/home/ahoura/Projects/acpbot",
				title: "Live ACPBot Title",
				updatedAt: "2026-12-15T14:55:00.000Z",
			},
		];
		const local: AcpSessionSummary[] = [
			{
				sessionId: "sess-acpbot-1",
				cwd: "/home/ahoura/Projects/acpbot",
				title: "Stale DB Title",
				updatedAt: "2026-12-15T14:51:40.429+00:00",
			},
			{
				sessionId: "sess-untitled-1",
				cwd: "/home/ahoura/Projects/acpbot",
				updatedAt: "2026-12-15T14:52:05.987+00:00",
			},
			{
				sessionId: "sess-epoch0-1",
				cwd: "/tmp/legacy",
				title: "Legacy zero time",
			},
		];

		const merged = mergeSessionsWithLocalDb(live, local);
		expect(merged.map((s) => s.sessionId)).toEqual([
			"sess-acpbot-1",
			"sess-untitled-1",
			"sess-epoch0-1",
		]);
		expect(merged[0]?.title).toBe("Live ACPBot Title");
	});
});

describe("R2 AcpClient.listSessions pagination, cycle guard, and DB merge", () => {
	test("paginates nextCursor, stops on cursor cycles, and merges local DB sessions", async () => {
		const dir = makeTempDir("acpbot-client-list-");
		createMockConversationsDb(join(dir, "conversation_summaries.db"));
		const fakeAgy = writeFakeAgyBin(dir, { cycleCursor: true });

		const acp = new AcpClient({
			agyBin: fakeAgy,
			appDataDir: dir,
		});

		try {
			const sessions = await acp.listSessions();
			const ids = sessions.map((s) => s.sessionId);

			// Expected descending order by updatedAt:
			// 14:55:00 live sess-acpbot-1 (preferred over DB 14:51:40)
			// 14:53:00 live sess-live-page2
			// 14:52:05 DB sess-untitled-1
			// 14:50:10 DB sess-cli-1
			// 09:30:00 DB sess-cross-1
			// epoch 0  DB sess-epoch0-1
			expect(ids).toEqual([
				"sess-acpbot-1",
				"sess-live-page2",
				"sess-untitled-1",
				"sess-cli-1",
				"sess-cross-1",
				"sess-epoch0-1",
			]);
			expect(sessions[0]?.title).toBe("Live ACPBot Title");
			expect(ids).not.toContain("sess-child-subagent");
		} finally {
			await acp.shutdown();
		}
	}, 15_000);
});
