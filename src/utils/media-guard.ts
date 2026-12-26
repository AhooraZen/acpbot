import { realpathSync, statSync } from "node:fs";
import { isIP } from "node:net";
import { homedir } from "node:os";
import { isAbsolute, join, resolve, sep } from "node:path";

export interface LocalMediaScope {
	readonly allowedRoots?: readonly string[];
	readonly senderId?: number;
	readonly isAdmin?: boolean;
}

const DEFAULT_ALLOWED_ROOTS: readonly string[] = [
	join(homedir(), ".gemini/antigravity-cli/brain"),
	"/tmp",
];

const cachedDefaultRootReals = new Map<string, string>();

function getDefaultRootReal(root: string): string | null {
	const cached = cachedDefaultRootReals.get(root);
	if (cached !== undefined) return cached;
	try {
		const real = realpathSync(root);
		cachedDefaultRootReals.set(root, real);
		return real;
	} catch {
		return null;
	}
}

function isPathInsideRoot(candidateReal: string, root: string, isDefault: boolean): boolean {
	try {
		const rootReal = isDefault ? getDefaultRootReal(root) : realpathSync(root);
		if (rootReal === null) return false;
		return candidateReal === rootReal || candidateReal.startsWith(rootReal + sep);
	} catch {
		return false;
	}
}

/** Resolve local file path safely within allowed workspace/scratch roots. */
export function resolveLocalMediaPath(rawPath: string, scope?: LocalMediaScope): string | null {
	const trimmed = rawPath.trim();
	if (!trimmed) return null;
	const cleaned = trimmed.startsWith("file://localhost")
		? trimmed.slice("file://localhost".length)
		: trimmed.startsWith("file://")
			? trimmed.slice("file://".length)
			: trimmed;
	const customRoots = scope?.allowedRoots;
	const baseDir = customRoots?.[0] ?? process.cwd();
	const candidate = isAbsolute(cleaned) ? cleaned : resolve(baseDir, cleaned);

	try {
		const st = statSync(candidate);
		if (!st.isFile()) return null;
		const real = realpathSync(candidate);
		if (customRoots) {
			for (let i = 0; i < customRoots.length; i++) {
				if (isPathInsideRoot(real, customRoots[i]!, false)) return real;
			}
		}
		for (let i = 0; i < DEFAULT_ALLOWED_ROOTS.length; i++) {
			if (isPathInsideRoot(real, DEFAULT_ALLOWED_ROOTS[i]!, true)) return real;
		}
		return null;
	} catch {
		return null;
	}
}

function isPrivateOrLoopbackHost(hostname: string): boolean {
	let h = hostname.toLowerCase();
	if (h.startsWith("[") && h.endsWith("]")) {
		h = h.slice(1, -1);
	}
	if (h === "localhost" || h.endsWith(".localhost") || h.endsWith(".local")) return true;
	const ipVer = isIP(h);
	if (ipVer === 4) {
		const d1 = h.indexOf(".");
		const d2 = h.indexOf(".", d1 + 1);
		const a = Number(h.slice(0, d1));
		const b = Number(h.slice(d1 + 1, d2));
		if (a === 10 || a === 127 || a === 0) return true;
		if (a === 169 && b === 254) return true;
		if (a === 172 && b >= 16 && b <= 31) return true;
		if (a === 192 && b === 168) return true;
		if (a === 100 && b >= 64 && b <= 127) return true;
	}
	if (ipVer === 6) {
		if (
			h === "::1" ||
			h === "::" ||
			h.startsWith("fc") ||
			h.startsWith("fd") ||
			/^fe[89ab]/.test(h)
		) {
			return true;
		}
		if (h.startsWith("::ffff:")) {
			const mapped = h.slice("::ffff:".length);
			return isIP(mapped) === 4 ? isPrivateOrLoopbackHost(mapped) : true;
		}
	}
	return false;
}

/** Fetch public HTTP/HTTPS URL with private-host guard and timeout. */
export async function fetchPublicUrl(
	url: string,
	init?: RequestInit & { timeoutMs?: number },
): Promise<Response> {
	const parsed = new URL(url);
	if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
		throw new Error(`Disallowed URL scheme: ${parsed.protocol}`);
	}
	if (isPrivateOrLoopbackHost(parsed.hostname)) {
		throw new Error(`Blocked private/loopback host: ${parsed.hostname}`);
	}
	const { timeoutMs = 5000, signal, redirect = "manual", ...rest } = init ?? {};
	return fetch(url, {
		...rest,
		redirect,
		signal: signal ?? AbortSignal.timeout(timeoutMs),
	});
}
