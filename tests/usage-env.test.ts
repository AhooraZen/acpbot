import { describe, expect, test } from "bun:test";
import { buildAgyChildEnv } from "../src/acp/env";
import {
	ANTIGRAVITY_CONTEXT_LIMIT,
	fetchAgyEnvironment,
	fetchAgyUsage,
	formatTokenCount,
	parseAgyMcpList,
	parseAgyUsageJson,
	resolveContextUsage,
} from "../src/acp/usage";

describe("agy env, usage, and environment parsers", () => {
	test("buildAgyChildEnv injects SSH_CONNECTION, proxy, and loopback NO_PROXY", () => {
		const env = buildAgyChildEnv("socks5://127.0.0.1:2080", { PATH: "/usr/bin" });
		expect(env.SSH_CONNECTION).toBe("127.0.0.1 0 127.0.0.1 22");
		expect(env.ALL_PROXY).toBe("socks5://127.0.0.1:2080");
		expect(env.HTTP_PROXY).toBe("socks5://127.0.0.1:2080");
		expect(env.HTTPS_PROXY).toBe("socks5://127.0.0.1:2080");
		expect(env.NO_PROXY).toContain("127.0.0.1");
		expect(env.NO_PROXY).toContain("localhost");
	});

	test("parseAgyUsageJson extracts quota groups and buckets", () => {
		const sample = JSON.stringify({
			status: "SUCCESS",
			command: {
				name: "usage",
				data: {
					description: "Quota overview",
					groups: [
						{
							name: "Gemini Models",
							description: "Gemini 4 Neon, Gemini 4 Hydrogen",
							buckets: [
								{
									id: "gemini-weekly",
									name: "Weekly Limit Remaining",
									window: "weekly",
									remaining_fraction: 0.53,
									reset_time: "2026-12-20T14:07:56Z",
								},
								{
									id: "gemini-5h",
									name: "Five Hour Limit Remaining",
									window: "5h",
									remaining_fraction: 0.11,
									reset_time: "2026-12-15T09:35:03Z",
								},
							],
						},
					],
				},
			},
		});
		const data = parseAgyUsageJson(sample);
		expect(data.groups.length).toBe(1);
		expect(data.groups[0]?.buckets[0]?.remaining_fraction).toBe(0.53);
		expect(data.groups[0]?.buckets[1]?.window).toBe("5h");
	});

	test("parseAgyMcpList parses enabled and disabled servers", () => {
		const raw = [
			"NAME                 TYPE   STATUS    COMMAND/URL",
			"codebase-memory-mcp  stdio  enabled   /home/user/.local/bin/codebase-memory-mcp",
			"github               stdio  disabled  ",
			"context7             http   enabled   https://mcp.context7.com/mcp",
		].join("\n");
		const parsed = parseAgyMcpList(raw);
		expect(parsed).toEqual([
			{
				name: "codebase-memory-mcp",
				type: "stdio",
				status: "enabled",
				target: "/home/user/.local/bin/codebase-memory-mcp",
			},
			{
				name: "github",
				type: "stdio",
				status: "disabled",
				target: "",
			},
			{
				name: "context7",
				type: "http",
				status: "enabled",
				target: "https://mcp.context7.com/mcp",
			},
		]);
	});

	test.skipIf(!Bun.which("agy"))("fetchAgyUsage and fetchAgyEnvironment work against live agy CLI", async () => {
		const proxy = process.env.ACP_PROXY_URL || process.env.ALL_PROXY || "socks5://127.0.0.1:2080";
		const [usage, envInfo] = await Promise.all([
			fetchAgyUsage({ agyBin: "agy", proxyUrl: proxy }),
			fetchAgyEnvironment({ agyBin: "agy", proxyUrl: proxy }),
		]);
		expect(usage.groups.length).toBeGreaterThan(0);
		expect(envInfo.plugins.length).toBeGreaterThanOrEqual(0);
	}, 25_000);

	test("formatTokenCount and resolveContextUsage enforce 512k Antigravity limit", () => {
		expect(ANTIGRAVITY_CONTEXT_LIMIT).toBe(512_000);
		expect(formatTokenCount(0)).toBe("0");
		expect(formatTokenCount(850)).toBe("850");
		expect(formatTokenCount(52_000)).toBe("52k");
		expect(formatTokenCount(52_200)).toBe("52.2k");
		expect(formatTokenCount(512_000)).toBe("512k");
		expect(formatTokenCount(1_000_000)).toBe("1M");
		expect(formatTokenCount(1_250_000)).toBe("1.25M");

		expect(resolveContextUsage(undefined)).toEqual({
			used: 0,
			limit: 512_000,
			pct: 0,
			pctText: "0%",
			ratioText: "0/512k",
		});

		expect(resolveContextUsage({ used: 52_200, size: 1_048_576 })).toEqual({
			used: 52_200,
			limit: 512_000,
			pct: 10.2,
			pctText: "10.2%",
			ratioText: "52.2k/512k",
		});

		expect(resolveContextUsage({ used: 52_200, size: 1_000_000 })).toEqual({
			used: 52_200,
			limit: 512_000,
			pct: 10.2,
			pctText: "10.2%",
			ratioText: "52.2k/512k",
		});

		expect(resolveContextUsage({ used: 50_000, size: 200_000 })).toEqual({
			used: 50_000,
			limit: 200_000,
			pct: 25,
			pctText: "25%",
			ratioText: "50k/200k",
		});
	});
});
