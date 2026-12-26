/**
 * Outgoing Secret Redactor & Sanitizer (Plan 219 + Plan 002).
 * Prevents accidental disclosure of API keys, tokens, credentials, and private keys
 * across both final bot responses and live tool execution status cards.
 */

import { fastRedactSecrets, hasBotTokenColon } from "./native-core";

interface TokenRule {
	readonly hint: string;
	readonly pattern: RegExp;
	readonly replacement: string;
}

const UNDERSCORE_TOKEN_PATTERNS: readonly TokenRule[] = [
	// GitHub Personal Access Tokens (classic and fine-grained)
	{
		hint: "ghp_",
		pattern: /\bghp_[A-Za-z0-9]{20,}\b/g,
		replacement: "[REDACTED_GITHUB_TOKEN]",
	},
	{
		hint: "github_pat_",
		pattern: /\bgithub_pat_[A-Za-z0-9_]{50,}\b/g,
		replacement: "[REDACTED_GITHUB_TOKEN]",
	},
	{
		hint: "gh",
		pattern: /\bgh[ousr]_[A-Za-z0-9]{20,}\b/g,
		replacement: "[REDACTED_GITHUB_TOKEN]",
	},
	// HuggingFace & Groq Tokens
	{ hint: "hf_", pattern: /\bhf_[A-Za-z0-9]{20,}\b/g, replacement: "[REDACTED_HF_TOKEN]" },
	{ hint: "gsk_", pattern: /\bgsk_[A-Za-z0-9]{20,}\b/g, replacement: "[REDACTED_GROQ_KEY]" },
];

const DASH_TOKEN_PATTERNS: readonly TokenRule[] = [
	// OpenAI / OpenRouter / Anthropic / AI API Keys
	{
		hint: "sk-ant-",
		pattern: /\bsk-ant-[A-Za-z0-9_-]{20,}(?![A-Za-z0-9_-])/g,
		replacement: "[REDACTED_AI_API_KEY]",
	},
	{
		hint: "sk-or-v1-",
		pattern: /\bsk-or-v1-[A-Za-z0-9]{64}\b/g,
		replacement: "[REDACTED_AI_API_KEY]",
	},
	{
		hint: "sk-",
		pattern: /\bsk-[A-Za-z0-9_-]{20,}(?![A-Za-z0-9_-])/g,
		replacement: "[REDACTED_AI_API_KEY]",
	},
	// Tavily API Keys
	{
		hint: "tvly-",
		pattern: /\btvly-[A-Za-z0-9_-]{16,}(?![A-Za-z0-9_-])/g,
		replacement: "[REDACTED_TAVILY_API_KEY]",
	},
];

// Telegram Bot API Tokens (<bot_id>:<token>), including inside https://api.telegram.org/bot<id>:<token>/...
const TELEGRAM_BOT_TOKEN_PATTERN =
	/(?:(?<=bot)|(?<![0-9]))\d{7,12}:[A-Za-z0-9_-]{34,36}(?![A-Za-z0-9_-])/gi;

// Google AI / Gemini API Keys
const GEMINI_API_KEY_PATTERN = /\bAIza[0-9A-Za-z_-]{30,40}(?![A-Za-z0-9_-])/g;

const PRIVATE_KEY_PATTERNS: ReadonlyArray<{
	readonly pattern: RegExp;
	readonly replacement: string;
}> = [
	{
		pattern:
			/-----BEGIN [A-Z ]{0,40}PRIVATE KEY-----[\s\S]{0,16384}?-----END [A-Z ]{0,40}PRIVATE KEY-----/g,
		replacement: "[REDACTED_PRIVATE_KEY]",
	},
	{
		pattern:
			/-----BEGIN OPENSSH PRIVATE KEY-----[\s\S]{0,16384}?-----END OPENSSH PRIVATE KEY-----/g,
		replacement: "[REDACTED_PRIVATE_KEY]",
	},
];

const ENV_ASSIGNMENT_PATTERN =
	/(?:TELEGRAM_BOT_TOKEN|TELEGRAM_API_HASH|TELEGRAM_API_ID|TELEGRAM_2FA_PASSWORD|TELEGRAM_SECRET_TOKEN|GH_TOKEN|GITHUB_TOKEN|GITHUB_PERSONAL_ACCESS_TOKEN|BOT_TOKEN|AI_API_KEY|OPENAI_API_KEY|CODEX_API_KEY|ANTHROPIC_API_KEY|GEMINI_API_KEY|TAVILY_API_KEY|VIRUSTOTAL_API_KEY|SEARCH_PRIMARY_BEARER|BACKUP_ENCRYPTION_KEY|YOUTUBE_COOKIES_BASE64|DATABASE_URL|WEBUI_PASSWORD|ACP_PROXY_URL|HTTP_PROXY|HTTPS_PROXY|ALL_PROXY)\s*=\s*['"]?[^\s'"]{6,}['"]?/gi;

const RUNTIME_SECRET_ENV_KEYS = [
	"TELEGRAM_BOT_TOKEN",
	"BOT_TOKEN",
	"AI_API_KEY",
	"OPENAI_API_KEY",
	"CODEX_API_KEY",
	"ANTHROPIC_API_KEY",
	"GEMINI_API_KEY",
	"GH_TOKEN",
	"GITHUB_TOKEN",
	"GITHUB_PERSONAL_ACCESS_TOKEN",
	"TAVILY_API_KEY",
	"VIRUSTOTAL_API_KEY",
	"TELEGRAM_API_HASH",
	"TELEGRAM_2FA_PASSWORD",
	"TELEGRAM_SECRET_TOKEN",
	"BACKUP_ENCRYPTION_KEY",
	"SEARCH_PRIMARY_BEARER",
	"WEBUI_PASSWORD",
	"DATABASE_URL",
	"YOUTUBE_COOKIES_BASE64",
	"ACP_PROXY_URL",
	"HTTP_PROXY",
	"HTTPS_PROXY",
	"ALL_PROXY",
] as const;

const PROXY_URL_ENV_KEYS = new Set<string>([
	"ACP_PROXY_URL",
	"HTTP_PROXY",
	"HTTPS_PROXY",
	"ALL_PROXY",
]);

const SAFE_COMMON_VALUES = new Set([
	"localhost",
	"127.0.0.1",
	"0.0.0.0",
	"undefined",
	"null",
	"true",
	"false",
]);

interface RuntimeSecretPair {
	readonly raw: string;
	readonly encoded: string | null;
}

interface RuntimeSecretCache {
	readonly pairs: readonly RuntimeSecretPair[];
	readonly minLen: number;
	readonly hasEncoded: boolean;
}

let cachedRuntimeSecrets: RuntimeSecretCache | null = null;

function getRuntimeSecrets(): RuntimeSecretCache {
	if (cachedRuntimeSecrets !== null) return cachedRuntimeSecrets;
	const pairs: RuntimeSecretPair[] = [];
	let minLen = Number.POSITIVE_INFINITY;
	let hasEncoded = false;
	for (const envKey of RUNTIME_SECRET_ENV_KEYS) {
		const rawVal = process.env[envKey];
		if (!rawVal) continue;
		const raw = rawVal.trim();
		if (raw.length < 8 || SAFE_COMMON_VALUES.has(raw.toLowerCase())) continue;
		if (PROXY_URL_ENV_KEYS.has(envKey)) {
			try {
				const parsedUrl = new URL(raw);
				if (!parsedUrl.username && !parsedUrl.password) continue;
			} catch {
				// Non-URL proxy value: fall through and redact as-is if long enough.
			}
		}
		if (raw.length < minLen) minLen = raw.length;
		const encodedCandidate = encodeURIComponent(raw);
		const encoded =
			encodedCandidate !== raw && encodedCandidate.length >= 8 ? encodedCandidate : null;
		if (encoded !== null) {
			hasEncoded = true;
			if (encoded.length < minLen) minLen = encoded.length;
		}
		pairs.push({ raw, encoded });
	}
	cachedRuntimeSecrets = { pairs, minLen, hasEncoded };
	return cachedRuntimeSecrets;
}

/**
 * Redacts runtime environment secrets (raw and URL-encoded) from text.
 */
export function redactRuntimeSecrets(text: string): string {
	if (!text || typeof text !== "string" || text.length < 8) return text;
	const { pairs, minLen, hasEncoded } = getRuntimeSecrets();
	if (pairs.length === 0 || text.length < minLen) return text;
	let sanitized = text;
	const hasPercent = hasEncoded && sanitized.includes("%");
	for (const { raw, encoded } of pairs) {
		if (sanitized.length >= raw.length && sanitized.includes(raw)) {
			sanitized = sanitized.replaceAll(raw, "[REDACTED_RUNTIME_SECRET]");
		}
		if (hasPercent && encoded !== null && sanitized.length >= encoded.length && sanitized.includes(encoded)) {
			sanitized = sanitized.replaceAll(encoded, "[REDACTED_RUNTIME_SECRET]");
		}
	}
	return sanitized;
}

/**
 * Scan and replace any known sensitive secret token or private key with a safe placeholder.
 */
export function redactSensitiveSecrets(text: string): string {
	if (!text || typeof text !== "string" || text.length < 8) return text;

	let sanitized = text;
	if (text.length >= 15) {
		const fastRedacted = fastRedactSecrets(text);
		if (fastRedacted !== null) {
			sanitized = fastRedacted;
		} else {
			const hasUnderscore = sanitized.includes("_");
			if (hasUnderscore) {
				for (const { hint, pattern, replacement } of UNDERSCORE_TOKEN_PATTERNS) {
					if (sanitized.includes(hint)) {
						sanitized = sanitized.replace(pattern, replacement);
					}
				}
			}
			if (sanitized.includes("-")) {
				for (const { hint, pattern, replacement } of DASH_TOKEN_PATTERNS) {
					if (sanitized.includes(hint)) {
						sanitized = sanitized.replace(pattern, replacement);
					}
				}
				if (sanitized.includes("PRIVATE KEY")) {
					for (const { pattern, replacement } of PRIVATE_KEY_PATTERNS) {
						sanitized = sanitized.replace(pattern, replacement);
					}
				}
			}
			if (sanitized.length >= 42 && hasBotTokenColon(sanitized)) {
				sanitized = sanitized.replace(TELEGRAM_BOT_TOKEN_PATTERN, "[REDACTED_TELEGRAM_BOT_TOKEN]");
			}
			if (sanitized.length >= 34 && sanitized.includes("AIza")) {
				sanitized = sanitized.replace(GEMINI_API_KEY_PATTERN, "[REDACTED_GEMINI_API_KEY]");
			}
			if (hasUnderscore && sanitized.includes("=")) {
				sanitized = sanitized.replace(ENV_ASSIGNMENT_PATTERN, "[REDACTED_CONFIG_SECRET]");
			}
		}
	}

	return redactRuntimeSecrets(sanitized);
}

/**
 * Truncate and redact sensitive information from upstream/internal errors.
 */
export function cleanErrorMessage(err: unknown, maxLength = 200): string {
	const msg = err instanceof Error ? err.message : String(err ?? "");
	return redactSensitiveSecrets(msg).slice(0, maxLength);
}
