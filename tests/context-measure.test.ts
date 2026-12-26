import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { measureSessionContextUsage } from "../src/acp/sessions";

function encodeVarint(n: number): number[] {
	const out: number[] = [];
	let v = n >>> 0;
	while (v >= 0x80) {
		out.push((v & 0x7f) | 0x80);
		v >>>= 7;
	}
	out.push(v);
	return out;
}

function encodeBytesField(fieldNum: number, payload: Uint8Array): Uint8Array {
	const tag = encodeVarint((fieldNum << 3) | 2);
	const len = encodeVarint(payload.length);
	const out = new Uint8Array(tag.length + len.length + payload.length);
	out.set(tag, 0);
	out.set(len, tag.length);
	out.set(payload, tag.length + len.length);
	return out;
}

function encodeVarintField(fieldNum: number, value: number): Uint8Array {
	const tag = encodeVarint((fieldNum << 3) | 0);
	const val = encodeVarint(value);
	const out = new Uint8Array(tag.length + val.length);
	out.set(tag, 0);
	out.set(val, tag.length);
	return out;
}

function concatBytes(parts: readonly Uint8Array[]): Uint8Array {
	let total = 0;
	for (const p of parts) total += p.length;
	const out = new Uint8Array(total);
	let offset = 0;
	for (const p of parts) {
		out.set(p, offset);
		offset += p.length;
	}
	return out;
}

function buildGenMetadataBlob(
	inputTokens: number,
	cacheReadTokens: number,
	outputTokens: number,
	lastStepIndex: number,
): Uint8Array {
	const enc = new TextEncoder();
	const usageMsg = concatBytes([
		encodeVarintField(2, inputTokens),
		encodeVarintField(3, outputTokens),
		encodeVarintField(5, cacheReadTokens),
	]);
	const kvLastStep = concatBytes([
		encodeBytesField(1, enc.encode("last_step_index")),
		encodeBytesField(2, enc.encode(String(lastStepIndex))),
	]);
	const inner = concatBytes([
		encodeBytesField(4, usageMsg),
		encodeBytesField(20, kvLastStep),
	]);
	return encodeBytesField(1, inner);
}

function createTempSessionDb(sessionId: string): { appDir: string; dbPath: string } {
	const appDir = mkdtempSync(join(tmpdir(), "acpbot-ctx-"));
	const convDir = join(appDir, "conversations");
	mkdirSync(convDir, { recursive: true });
	const dbPath = join(convDir, `${sessionId}.db`);
	const db = new Database(dbPath);
	db.exec(`
		CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER NOT NULL DEFAULT 0);
		CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB, size INTEGER NOT NULL DEFAULT 0);
	`);
	db.close();
	return { appDir, dbPath };
}

describe("measureSessionContextUsage", () => {
	test("reads latest gen_metadata usage and skips stale rows after undo", () => {
		const sid = "11111111-2222-3333-4444-555555555555";
		const { appDir, dbPath } = createTempSessionDb(sid);
		try {
			const db = new Database(dbPath);
			db.run("INSERT INTO steps (idx, step_type) VALUES (0, 14), (1, 15), (2, 14), (3, 15)");
			db.run("INSERT INTO gen_metadata (idx, data) VALUES (?, ?)", [
				1,
				buildGenMetadataBlob(4000, 32000, 500, 1),
			]);
			db.run("INSERT INTO gen_metadata (idx, data) VALUES (?, ?)", [
				2,
				buildGenMetadataBlob(5000, 80000, 900, 3),
			]);
			db.close();

			const latest = measureSessionContextUsage(sid, appDir);
			expect(latest).toBeDefined();
			expect(latest?.used).toBe(85000);
			expect(latest?.inputTokens).toBe(5000);
			expect(latest?.cacheReadTokens).toBe(80000);
			expect(latest?.outputTokens).toBe(900);
			expect(latest?.lastStepIndex).toBe(3);
			expect(latest?.compactedAfterLastGen).toBe(false);

			// Simulate /undo deleting steps >= 2 while gen_metadata idx=2 remains
			const db2 = new Database(dbPath);
			db2.run("DELETE FROM steps WHERE idx >= 2");
			db2.close();

			const rewound = measureSessionContextUsage(sid, appDir);
			expect(rewound).toBeDefined();
			expect(rewound?.used).toBe(36000);
			expect(rewound?.lastStepIndex).toBe(1);
			expect(rewound?.maxStepIdx).toBe(1);
			expect(rewound?.compactedAfterLastGen).toBe(false);
		} finally {
			rmSync(appDir, { recursive: true, force: true });
		}
	});

	test("flags compactedAfterLastGen when checkpoint step is newer than last gen", () => {
		const sid = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
		const { appDir, dbPath } = createTempSessionDb(sid);
		try {
			const db = new Database(dbPath);
			db.run("INSERT INTO steps (idx, step_type) VALUES (0, 14), (1, 15), (2, 23)");
			db.run("INSERT INTO gen_metadata (idx, data) VALUES (?, ?)", [
				1,
				buildGenMetadataBlob(3000, 360000, 700, 1),
			]);
			db.close();

			const measured = measureSessionContextUsage(sid, appDir);
			expect(measured).toBeDefined();
			expect(measured?.used).toBe(363000);
			expect(measured?.compactedAfterLastGen).toBe(true);
			expect(measured?.checkpointStepIdx).toBe(2);
		} finally {
			rmSync(appDir, { recursive: true, force: true });
		}
	});
});
