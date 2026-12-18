export const DEFAULT_MAX_CACHE_ENTRIES = 500;

const ZERO_WIDTH_RE = /[\u200B-\u200D\uFEFF]/g;
const MULTI_SPACE_RE = /\s+/g;

/**
 * Normalize cache keys:
 * - Strip zero-width non-joiner (ZWNJ), zero-width spaces
 * - Collapse multiple spaces
 * - Lowercase and trim
 */
export function normalizeCacheKey(raw: string): string {
	if (!raw) return "";
	return raw.trim().toLowerCase().replace(ZERO_WIDTH_RE, "").replace(MULTI_SPACE_RE, " ");
}

// Insert with a hard entry cap; evicts oldest-inserted keys when full (True LRU).
export function setBounded<K = unknown, V = unknown>(
	map: Map<K, V>,
	key: K,
	value: V,
	maxEntries: number = DEFAULT_MAX_CACHE_ENTRIES,
): void {
	if (maxEntries <= 0) {
		map.clear();
		return;
	}
	if (map.has(key)) {
		map.delete(key);
	}
	while (map.size >= maxEntries) {
		const first = map.keys().next();
		if (first.done) break;
		map.delete(first.value);
	}
	map.set(key, value);
}

// Drop entries older than ttlMs (requires {timestamp} values); returns count removed.
export function evictExpired<V extends { timestamp: number }>(
	map: Map<unknown, V>,
	ttlMs: number,
): number {
	const now = Date.now();
	let removed = 0;
	for (const [k, v] of map.entries()) {
		if (now - v.timestamp >= ttlMs) {
			map.delete(k);
			removed++;
		}
	}
	return removed;
}

const mapLastEvictedAt = new WeakMap<Map<unknown, any>, number>();

/**
 * Drop entries older than ttlMs, but only if at least minIntervalMs has passed
 * since the last eviction scan on this map.
 * Defaults minIntervalMs to 5000 (5s).
 * Accepts optional custom lastEvictMap (defaults to internal WeakMap).
 */
export function evictExpiredThrottled<V extends { timestamp: number }>(
	map: Map<unknown, V>,
	ttlMs: number,
	minIntervalMs = 5000,
	lastEvictMap: WeakMap<Map<unknown, any>, number> = mapLastEvictedAt,
): number {
	const now = Date.now();
	const last = lastEvictMap.get(map as Map<unknown, any>) ?? 0;
	if (now - last < minIntervalMs) {
		return 0;
	}
	lastEvictMap.set(map as Map<unknown, any>, now);
	return evictExpired(map, ttlMs);
}

export function addBounded<T = unknown>(
	set: Set<T>,
	key: T,
	maxEntries: number = DEFAULT_MAX_CACHE_ENTRIES,
): void {
	if (maxEntries <= 0) {
		set.clear();
		return;
	}
	if (set.has(key)) {
		set.delete(key);
	}
	while (set.size >= maxEntries) {
		const first = set.values().next();
		if (first.done) break;
		set.delete(first.value);
	}
	set.add(key);
}
