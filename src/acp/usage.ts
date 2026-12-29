import { z } from "zod";
import { buildAgyChildEnv } from "./env";

export const AgyUsageBucketSchema = z.object({
	id: z.string(),
	name: z.string(),
	description: z.string().optional(),
	window: z.string().optional(),
	remaining_fraction: z.number().min(0).max(1),
	reset_time: z.string().optional(),
});
export type AgyUsageBucket = z.infer<typeof AgyUsageBucketSchema>;

export const AgyUsageGroupSchema = z.object({
	name: z.string(),
	description: z.string().optional(),
	buckets: z.array(AgyUsageBucketSchema),
});
export type AgyUsageGroup = z.infer<typeof AgyUsageGroupSchema>;

export const AgyUsageDataSchema = z.object({
	description: z.string().optional(),
	groups: z.array(AgyUsageGroupSchema),
});
export type AgyUsageData = z.infer<typeof AgyUsageDataSchema>;

const AgyUsageEnvelopeSchema = z.object({
	status: z.string().optional(),
	response: z.string().optional(),
	command: z.object({
		name: z.string(),
		data: AgyUsageDataSchema,
	}),
});

export interface AgyMcpEntry {
	readonly name: string;
	readonly type: string;
	readonly status: string;
	readonly target: string;
}

export interface AgyPluginEntry {
	readonly name: string;
	readonly enabled: boolean;
	readonly version?: string;
	readonly source?: string;
	readonly skills?: readonly string[];
	readonly mcpServers?: readonly string[];
}

export interface AgyEnvironmentInfo {
	readonly mcpServers: readonly AgyMcpEntry[];
	readonly plugins: readonly AgyPluginEntry[];
}

const AgyPluginSchema = z.object({
	name: z.string(),
	enabled: z.boolean().default(true),
	version: z.string().optional(),
	source: z.string().optional(),
	skills: z.array(z.string()).optional(),
	mcpServers: z.array(z.string()).optional(),
});
const AgyPluginListSchema = z.array(AgyPluginSchema);

const MCP_HEADER_RE = /^NAME\s+TYPE\s+STATUS/i;
const MCP_ROW_RE = /^(\S+)\s+(\S+)\s+(enabled|disabled)\s*(.*)$/i;
const TRAILING_ZERO_M_RE = /\.?0+$/;
const TRAILING_ZERO_K_RE = /\.0$/;

async function runAgyCommand(
	args: readonly string[],
	options: { agyBin: string; proxyUrl?: string; timeoutMs?: number },
): Promise<string> {
	const timeoutMs = options.timeoutMs ?? 20_000;
	const proc = Bun.spawn([options.agyBin, ...args], {
		stdin: "ignore",
		stdout: "pipe",
		stderr: "pipe",
		env: buildAgyChildEnv(options.proxyUrl),
	});

	let timedOut = false;
	const timer = setTimeout(() => {
		timedOut = true;
		try {
			proc.kill("SIGKILL");
		} catch {}
	}, timeoutMs);
	timer.unref?.();

	try {
		const [stdout, stderr, exitCode] = await Promise.all([
			new Response(proc.stdout).text(),
			new Response(proc.stderr).text(),
			proc.exited,
		]);
		if (timedOut) {
			throw new Error(`agy ${args.join(" ")} timed out after ${timeoutMs}ms`);
		}
		if (exitCode !== 0) {
			const detail = (stderr || stdout).trim().slice(0, 300);
			throw new Error(`agy ${args.join(" ")} failed (${exitCode}): ${detail || "unknown error"}`);
		}
		return stdout;
	} finally {
		clearTimeout(timer);
	}
}

/** Parse JSON output produced by `agy usage --json`. */
export function parseAgyUsageJson(rawStdout: string): AgyUsageData {
	const trimmed = rawStdout.trim();
	const jsonStart = trimmed.indexOf("{");
	const payload = jsonStart >= 0 ? trimmed.slice(jsonStart) : trimmed;
	const parsed: unknown = JSON.parse(payload);
	const envelope = AgyUsageEnvelopeSchema.parse(parsed);
	return envelope.command.data;
}

const USAGE_CACHE_TTL_MS = 60_000;
const USAGE_STALE_TTL_MS = 10 * 60_000;
const ENV_CACHE_TTL_MS = 5 * 60_000;
const ENV_STALE_TTL_MS = 30 * 60_000;
const MAX_TTL_CACHE_ENTRIES = 32;

interface TtlCacheEntry<T> {
	readonly data: T;
	readonly freshUntil: number;
	readonly staleUntil: number;
}

const usageCache = new Map<string, TtlCacheEntry<AgyUsageData>>();
const usageInFlight = new Map<string, Promise<AgyUsageData>>();
const envCache = new Map<string, TtlCacheEntry<AgyEnvironmentInfo>>();
const envInFlight = new Map<string, Promise<AgyEnvironmentInfo>>();

/** Clear cached `agy usage` responses (e.g. after switching accounts). */
export function invalidateAgyUsageCache(): void {
	usageCache.clear();
}

function agyCacheKey(options: { agyBin: string; proxyUrl?: string }): string {
	return `${options.agyBin}\0${options.proxyUrl ?? ""}`;
}

function getCachedSwr<T>(
	cache: Map<string, TtlCacheEntry<T>>,
	key: string,
	now: number,
): { readonly data: T; readonly stale: boolean } | undefined {
	const cached = cache.get(key);
	if (!cached) return undefined;
	if (cached.staleUntil > now) {
		return { data: cached.data, stale: cached.freshUntil <= now };
	}
	cache.delete(key);
	return undefined;
}

function setCachedSwr<T>(
	cache: Map<string, TtlCacheEntry<T>>,
	key: string,
	data: T,
	freshTtlMs: number,
	staleTtlMs: number,
): void {
	const now = Date.now();
	if (cache.has(key)) {
		cache.delete(key);
	} else if (cache.size >= MAX_TTL_CACHE_ENTRIES) {
		for (const [k, v] of cache) {
			if (v.staleUntil <= now) {
				cache.delete(k);
			}
		}
		while (cache.size >= MAX_TTL_CACHE_ENTRIES) {
			const oldest = cache.keys().next();
			if (oldest.done) break;
			cache.delete(oldest.value);
		}
	}
	cache.set(key, {
		data,
		freshUntil: now + freshTtlMs,
		staleUntil: now + staleTtlMs,
	});
}

function fetchAgyUsageFresh(
	key: string,
	options: { agyBin: string; proxyUrl?: string },
): Promise<AgyUsageData> {
	const existing = usageInFlight.get(key);
	if (existing) return existing;
	const promise = runAgyCommand(["usage", "--json"], {
		agyBin: options.agyBin,
		proxyUrl: options.proxyUrl,
		timeoutMs: 20_000,
	})
		.then((out) => {
			const parsed = parseAgyUsageJson(out);
			setCachedSwr(usageCache, key, parsed, USAGE_CACHE_TTL_MS, USAGE_STALE_TTL_MS);
			return parsed;
		})
		.finally(() => {
			if (usageInFlight.get(key) === promise) {
				usageInFlight.delete(key);
			}
		});
	usageInFlight.set(key, promise);
	return promise;
}

/** Fetch live Antigravity quota usage via `agy usage --json` (60s fresh / 10m SWR cache + in-flight dedup). */
export async function fetchAgyUsage(options: {
	agyBin: string;
	proxyUrl?: string;
	forceRefresh?: boolean;
	onRevalidated?: (fresh: AgyUsageData) => void;
}): Promise<AgyUsageData> {
	const key = agyCacheKey(options);
	const now = Date.now();
	if (!options.forceRefresh) {
		const cached = getCachedSwr(usageCache, key, now);
		if (cached !== undefined) {
			if (cached.stale) {
				void fetchAgyUsageFresh(key, options)
					.then((fresh) => options.onRevalidated?.(fresh))
					.catch(() => {});
			}
			return cached.data;
		}
	}
	return fetchAgyUsageFresh(key, options);
}

/** Parse tabular output produced by `agy mcp list`. */
export function parseAgyMcpList(rawStdout: string): readonly AgyMcpEntry[] {
	if (!rawStdout) return [];
	const rows: AgyMcpEntry[] = [];
	const lines = rawStdout.split("\n");
	for (let i = 0; i < lines.length; i++) {
		const line = lines[i]?.trimEnd();
		if (!line || line.trim().length === 0) continue;
		if (MCP_HEADER_RE.test(line)) continue;
		const m = MCP_ROW_RE.exec(line);
		if (!m) continue;
		rows.push({
			name: m[1] ?? "",
			type: m[2] ?? "",
			status: (m[3] ?? "").toLowerCase(),
			target: (m[4] ?? "").trim(),
		});
	}
	return rows;
}

function fetchAgyEnvironmentFresh(
	key: string,
	options: { agyBin: string; proxyUrl?: string },
): Promise<AgyEnvironmentInfo> {
	const existing = envInFlight.get(key);
	if (existing) return existing;
	const promise = (async (): Promise<AgyEnvironmentInfo> => {
		const [mcpRes, pluginRes] = await Promise.allSettled([
			runAgyCommand(["mcp", "list"], { ...options, timeoutMs: 8_000 }),
			runAgyCommand(["plugin", "list", "--json"], { ...options, timeoutMs: 8_000 }),
		]);

		const mcpServers = mcpRes.status === "fulfilled" ? parseAgyMcpList(mcpRes.value) : [];
		let plugins: readonly AgyPluginEntry[] = [];
		if (pluginRes.status === "fulfilled") {
			try {
				const trimmed = pluginRes.value.trim();
				const arrStart = trimmed.indexOf("[");
				const rawJson = arrStart >= 0 ? trimmed.slice(arrStart) : trimmed;
				const parsed: unknown = JSON.parse(rawJson);
				plugins = AgyPluginListSchema.parse(parsed);
			} catch {
				plugins = [];
			}
		}

		const result: AgyEnvironmentInfo = { mcpServers, plugins };
		setCachedSwr(envCache, key, result, ENV_CACHE_TTL_MS, ENV_STALE_TTL_MS);
		return result;
	})().finally(() => {
		if (envInFlight.get(key) === promise) {
			envInFlight.delete(key);
		}
	});
	envInFlight.set(key, promise);
	return promise;
}

/** Fetch configured Antigravity MCP servers and installed plugins in parallel (5m fresh / 30m SWR cache). */
export async function fetchAgyEnvironment(options: {
	agyBin: string;
	proxyUrl?: string;
	forceRefresh?: boolean;
	onRevalidated?: (fresh: AgyEnvironmentInfo) => void;
}): Promise<AgyEnvironmentInfo> {
	const key = agyCacheKey(options);
	const now = Date.now();
	if (!options.forceRefresh) {
		const cached = getCachedSwr(envCache, key, now);
		if (cached !== undefined) {
			if (cached.stale) {
				void fetchAgyEnvironmentFresh(key, options)
					.then((fresh) => options.onRevalidated?.(fresh))
					.catch(() => {});
			}
			return cached.data;
		}
	}
	return fetchAgyEnvironmentFresh(key, options);
}

/** Non-blocking startup/post-switch prewarm for `/usage` and `/env` caches. */
export function warmAgyCaches(options: { agyBin: string; proxyUrl?: string }): void {
	const key = agyCacheKey(options);
	void fetchAgyUsageFresh(key, options).catch(() => {});
	void fetchAgyEnvironmentFresh(key, options).catch(() => {});
}

/** Antigravity auto-compacts context at 512k tokens. */
export const ANTIGRAVITY_CONTEXT_LIMIT = 512_000;

export interface ContextUsageSummary {
	readonly used: number;
	readonly limit: number;
	readonly pct: number;
	readonly pctText: string;
	readonly ratioText: string;
}

/** Format token counts compactly (e.g. 52200 -> "52.2k", 512000 -> "512k", 1250000 -> "1.25M"). */
export function formatTokenCount(n: number): string {
	if (!Number.isFinite(n) || n <= 0) return "0";
	if (n >= 1_000_000) {
		const m = n / 1_000_000;
		return `${Number.isInteger(m) ? m.toString() : m.toFixed(2).replace(TRAILING_ZERO_M_RE, "")}M`;
	}
	if (n >= 1_000) {
		const k = n / 1_000;
		return `${Number.isInteger(k) ? k.toString() : k.toFixed(1).replace(TRAILING_ZERO_K_RE, "")}k`;
	}
	return String(Math.round(n));
}

/** Resolve context usage relative to Antigravity's 512k auto-compaction limit. */
export function resolveContextUsage(usage?: { used: number; size: number }): ContextUsageSummary {
	const used = usage && Number.isFinite(usage.used) && usage.used > 0 ? usage.used : 0;
	const rawSize = usage?.size;
	const limit =
		rawSize && Number.isFinite(rawSize) && rawSize > 0
			? Math.min(rawSize, ANTIGRAVITY_CONTEXT_LIMIT)
			: ANTIGRAVITY_CONTEXT_LIMIT;
	const pctRounded = Math.round(((used / limit) * 100) * 10) / 10;
	const pctText = `${Number.isInteger(pctRounded) ? pctRounded.toString() : pctRounded.toFixed(1)}%`;
	return {
		used,
		limit,
		pct: pctRounded,
		pctText,
		ratioText: `${formatTokenCount(used)}/${formatTokenCount(limit)}`,
	};
}
