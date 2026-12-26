import { afterAll, describe, expect, test } from "bun:test";
import { AcpClient } from "../src/acp/client";
import type { AcpSessionUpdate } from "../src/acp/types";

const HAS_AGY = Boolean(Bun.which("agy"));

describe("AcpClient live agy acp integration", () => {
	const acp = new AcpClient({ agyBin: "agy" });
	let createdSessionId: string | null = null;

	afterAll(async () => {
		if (createdSessionId) {
			await acp.closeSession(createdSessionId).catch(() => {});
		}
		await acp.shutdown();
	});

	test.skipIf(!HAS_AGY)("initializes, creates session, changes mode/config, prompts, lists, and closes", async () => {
		const init = await acp.ensureConnected();
		expect(init.protocolVersion).toBe(1);
		expect(init.agentInfo?.name).toContain("Antigravity");

		const state = await acp.newSession({
			cwd: "/home/ahoura/Projects/acpbot",
			systemPromptAppend: "Be concise.",
		});
		createdSessionId = state.sessionId;
		expect(state.sessionId.length).toBeGreaterThan(10);
		expect(state.modes?.availableModes.length ?? 0).toBeGreaterThan(0);

		await acp.setMode(state.sessionId, "plan");
		const updatedOpts = await acp.setConfigOption(state.sessionId, "thought_level", "medium");
		expect(updatedOpts.some((o) => o.id === "thought_level")).toBe(true);

		const updates: AcpSessionUpdate[] = [];
		const off = acp.onSessionUpdate(state.sessionId, (u) => updates.push(u));
		const res = await acp.prompt(state.sessionId, [{ type: "text", text: "Reply with just: ok" }]);
		off();

		expect(res.stopReason).toBe("end_turn");
		const streamed = updates
			.filter((u): u is Extract<AcpSessionUpdate, { sessionUpdate: "agent_message_chunk" }> =>
				u.sessionUpdate === "agent_message_chunk",
			)
			.map((u) => u.content.text ?? "")
			.join("");
		expect(streamed.toLowerCase()).toContain("ok");

		const sessions = await acp.listSessions();
		expect(sessions.length).toBeGreaterThan(0);

		await acp.closeSession(state.sessionId);
		createdSessionId = null;
	}, 30_000);
});
