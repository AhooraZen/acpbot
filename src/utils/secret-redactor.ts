/**
 * Outgoing Secret Redactor & Sanitizer (Plan 219 + Plan 002).
 * Prevents accidental disclosure of API keys, tokens, credentials, and private keys
 * across both final bot responses and live tool execution status cards.
 */

import { fastRedactSecrets } from "./native-core";

const TOKEN_PATTERNS: ReadonlyArray<{
	readonly hint: string;
	readonly pattern: RegExp;
	readonly replacement: string;
}> = [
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

	// Telegram Bot API Tokens (<bot_id>:<token>), including inside https://api.telegram.org/bot<id>:<token>/...
	{
		hint: ":",
		pattern: /(?:(?<=bot)|(?<![0-9]))\d{7,12}:[A-Za-z0-9_-]{34,36}(?![A-Za-z0-9_-])/gi,
		replacement: "[REDACTED_TELEGRAM_BOT_TOKEN]",
	},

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

	// Google AI / Gemini API Keys
	{
		hint: "AIza",
		pattern: /\bAIza[0-9A-Za-z_-]{30,40}(?![A-Za-z0-9_-])/g,
		replacement: "[REDACTED_GEMINI_API_KEY]",
	},

	// Tavily API Keys
	{
		hint: "tvly-",
		pattern: /\btvly-[A-Za-z0-9_-]{16,}(?![A-Za-z0-9_-])/g,
		replacement: "[REDACTED_TAVILY_API_KEY]",
	},

	// HuggingFace & Groq Tokens
	{ hint: "hf_", pattern: /\bhf_[A-Za-z0-9]{20,}\b/g, replacement: "[REDACTED_HF_TOKEN]" },
	{ hint: "gsk_", pattern: /\bgsk_[A-Za-z0-9]{20,}\b/g, replacement: "[REDACTED_GROQ_KEY]" },
];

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
	/(?:TELEGRAM_BOT_TOKEN|TELEGRAM_API_HASH|TELEGRAM_API_ID|TELEGRAM_2FA_PASSWORD|TELEGRAM_SECRET_TOKEN|GH_TOKEN|GITHUB_TOKEN|GITHUB_PERSONAL_ACCESS_TOKEN|BOT_TOKEN|AI_API_KEY|OPENAI_API_KEY|ANTHROPIC_API_KEY|GEMINI_API_KEY|TAVILY_API_KEY|VIRUSTOTAL_API_KEY|SEARCH_PRIMARY_BEARER|BACKUP_ENCRYPTION_KEY|YOUTUBE_COOKIES_BASE64|DATABASE_URL|WEBUI_PASSWORD)\s*=\s*['"]?[^\s'"]{6,}['"]?/gi;

const RUNTIME_SECRET_ENV_KEYS = [
	"TELEGRAM_BOT_TOKEN",
	"BOT_TOKEN",
	"AI_API_KEY",
	"OPENAI_API_KEY",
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
] as const;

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

let cachedRuntimeSecrets: readonly RuntimeSecretPair[] | null = null;

function getRuntimeSecrets(): readonly RuntimeSecretPair[] {
	if (cachedRuntimeSecrets !== null) return cachedRuntimeSecrets;
	const pairs: RuntimeSecretPair[] = [];
	for (const envKey of RUNTIME_SECRET_ENV_KEYS) {
		const rawVal = process.env[envKey];
		if (!rawVal) continue;
		const raw = rawVal.trim();
		if (raw.length < 8 || SAFE_COMMON_VALUES.has(raw.toLowerCase())) continue;
		const encodedCandidate = encodeURIComponent(raw);
		const encoded =
			encodedCandidate !== raw && encodedCandidate.length >= 8 ? encodedCandidate : null;
		pairs.push({ raw, encoded });
	}
	cachedRuntimeSecrets = pairs;
	return pairs;
}

/**
 * Redacts runtime environment secrets (raw and URL-encoded) from text.
 */
export function redactRuntimeSecrets(text: string): string {
	if (!text || typeof text !== "string" || text.length < 8) return text;
	const runtimeSecrets = getRuntimeSecrets();
	if (runtimeSecrets.length === 0) return text;
	let sanitized = text;
	const hasPercent = sanitized.includes("%");
	for (const { raw, encoded } of runtimeSecrets) {
		if (sanitized.includes(raw)) {
			sanitized = sanitized.replaceAll(raw, "[REDACTED_RUNTIME_SECRET]");
		}
		if (hasPercent && encoded !== null && sanitized.includes(encoded)) {
			sanitized = sanitized.replaceAll(encoded, "[REDACTED_RUNTIME_SECRET]");
		}
	}
	return sanitized;
}

/**
 * Scan and replace any known sensitive secret token or private key with a safe placeholder.
 */
export function redactSensitiveSecrets(text: string): string {
	if (!text || typeof text !== "string") return text;
	if (text.length < 8) return text;

	const fastRedacted = fastRedactSecrets(text);
	let sanitized: string;
	if (fastRedacted !== null) {
		sanitized = fastRedacted;
	} else {
		sanitized = text;
		for (const { hint, pattern, replacement } of TOKEN_PATTERNS) {
			if (sanitized.includes(hint)) {
				sanitized = sanitized.replace(pattern, replacement);
			}
		}
		if (sanitized.includes("PRIVATE KEY")) {
			for (const { pattern, replacement } of PRIVATE_KEY_PATTERNS) {
				sanitized = sanitized.replace(pattern, replacement);
			}
		}
		if (sanitized.includes("=")) {
			sanitized = sanitized.replace(ENV_ASSIGNMENT_PATTERN, "[REDACTED_CONFIG_SECRET]");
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
