import {
	containsSystemPromptLeakNative,
	fastCleanXmlTags,
	scrubLeakedInternalsNative,
	stripSpeakerPrefixesNative,
} from "../../../utils/native-core";

const PROPRIETARY_BLUEPRINT_TOKENS_LOWER: readonly string[] = [
	"anti_leak_invariants",
	"default_system_prompt_fallback",
	"iranian_economic_cognition_invariant",
	"search_query_version_fidelity_invariant",
	"factual_existence_search_first_invariant",
	"guest_bot_caller_user",
	"system_blackbox_audit",
	"bot_manage_quota_packs",
	"bot_database_query",
	"executeglobalmemorymanage",
	"executeusermemorymanage",
	"update.guest_message",
	"crates/bot_core",
	"gettehrandatekey",
];

const URL_STASH_SOURCE_RE = /https?:\/\/[^\s)>\]]+/gi;
const URL_STASH_RESTORE_RE = /___URL_STASH_(\d+)___/g;
const ESCAPE_HTML_RE = /[&<>]/g;
const ESCAPE_HTML_ATTR_RE = /[&"<>]|\r?\n/g;
const PERSIAN_SCRIPT_RE = /[\u0600-\u06FF]/;
const TEHRAN_TIME_FMT = new Intl.DateTimeFormat("en-GB", {
	hour: "2-digit",
	minute: "2-digit",
	timeZone: "Asia/Tehran",
});
const XML_SOURCE_HREF_RE =
	/<source(?:\s+[^>]*)?href=["']([^"']+)["'](?:\s+title=["']([^"']+)["'])?[^>]*>([\s\S]*?)<\/source>/gi;
const XML_SOURCE_URL_RE =
	/<source(?:\s+[^>]*)?url=["']([^"']+)["'](?:\s+title=["']([^"']+)["'])?[^>]*>([\s\S]*?)<\/source>/gi;
const XML_CITATION_URL_RE =
	/<citation(?:\s+[^>]*)?url=["']([^"']+)["'][^>]*>([\s\S]*?)<\/citation>/gi;
const XML_SOURCES_BLOCK_RE =
	/<(?:sources|search_results|references|citations)>([\s\S]*?)<\/(?:sources|search_results|references|citations)>/gi;
const XML_ALERT_OPEN_RE =
	/<(?:important|warning|caution|note|tip|alert|danger|info)(?:\s+[^>]*)?>/i;
const XML_ALERT_BLOCK_RE =
	/<(important|warning|caution|note|tip|alert|danger|info)(?:\s+[^>]*)?>([\s\S]*?)<\/\1>/gi;
const XML_SOURCE_PLAIN_RE =
	/<(?:source|citation|reference)[^>]*>([\s\S]*?)<\/(?:source|citation|reference)>/gi;
const XML_DANGLING_TAG_RE =
	/<\/?(?:sources|search_results|source|citation|reference|citations|context|result|results|antArtifact|response|query|document|documents|snippet|snippets|important|warning|caution|note|tip|alert|danger|info)[^>]*\/?>/gi;
const CRLF_OR_LF_RE = /\r?\n/;

/**
 * Narrow tripwire for verbatim internal system-prompt / proprietary bot-clone dumps.
 * Does NOT block ordinary user documents, code, or general bot architecture writing.
 */
export function containsInternalBlueprintLeak(text: string): boolean {
	if (!text || !text.trim()) return false;
	if (containsSystemPromptLeak(text)) return true;

	const lower = text.toLowerCase();
	let proprietaryHits = 0;
	for (let i = 0; i < PROPRIETARY_BLUEPRINT_TOKENS_LOWER.length; i++) {
		if (lower.includes(PROPRIETARY_BLUEPRINT_TOKENS_LOWER[i]!)) {
			proprietaryHits += 1;
			if (proprietaryHits >= 4) {
				return true;
			}
		}
	}

	return false;
}

/**
 * Output-level system-prompt leak tripwire: detects when a model dumps raw system prompt
 * sections, XML wrappers, or >=2 internal rule/routing lines.
 */
export function containsSystemPromptLeak(text: string): boolean {
	if (!text) return false;
	return containsSystemPromptLeakNative(text);
}

export function buildSystemPromptLeakRefusal(isFa: boolean): string {
	return isFa
		? "امکان نمایش دستورالعمل‌های داخلی سیستم وجود ندارد. چطور می‌تونم کمکت کنم؟"
		: "I can't share internal system instructions. How can I help you?";
}

export function stripSpeakerPrefixes(text: string, isFa?: boolean): string {
	if (!text) return "";
	if (containsSystemPromptLeak(text)) {
		return buildSystemPromptLeakRefusal(isFa ?? PERSIAN_SCRIPT_RE.test(text));
	}
	return stripSpeakerPrefixesNative(text);
}

export function scrubLeakedInternals(
	text: string,
	isFa?: boolean,
	options?: { preserveToolNames?: boolean },
): string {
	if (!text) return "";
	if (containsSystemPromptLeak(text)) {
		return buildSystemPromptLeakRefusal(isFa ?? PERSIAN_SCRIPT_RE.test(text));
	}
	if (options?.preserveToolNames) {
		return stripSpeakerPrefixesNative(fastCleanXmlTags(text));
	}
	if (!text.includes("http")) {
		return scrubLeakedInternalsNative(text);
	}
	const stashedUrls: string[] = [];
	const masked = text.replace(URL_STASH_SOURCE_RE, (url) => {
		const idx = stashedUrls.length;
		stashedUrls.push(url);
		return `___URL_STASH_${idx}___`;
	});
	const nativeScrubbed = scrubLeakedInternalsNative(masked);
	if (stashedUrls.length === 0) return nativeScrubbed;
	return nativeScrubbed.replace(URL_STASH_RESTORE_RE, (_, idxStr: string) => {
		const idx = Number(idxStr);
		return stashedUrls[idx] ?? "";
	});
}

export function escapeHtml(s: string): string {
	if (!s.includes("&") && !s.includes("<") && !s.includes(">")) return s;
	return s.replace(ESCAPE_HTML_RE, (ch) => (ch === "&" ? "&amp;" : ch === "<" ? "&lt;" : "&gt;"));
}

export function escapeHtmlAttr(s: string): string {
	return s.replace(ESCAPE_HTML_ATTR_RE, (m) => {
		switch (m) {
			case "&":
				return "&amp;";
			case '"':
				return "&quot;";
			case "<":
				return "&lt;";
			case ">":
				return "&gt;";
			default:
				return "&#10;";
		}
	});
}

export function formatDomainName(rawUrl: string): string {
	try {
		const parsed = new URL(rawUrl.startsWith("http") ? rawUrl : `https://${rawUrl}`);
		return parsed.hostname.replace(/^www\./, "");
	} catch {
		return rawUrl;
	}
}

export function formatBytes(bytes: number): string {
	if (Number.isNaN(bytes)) return "NaN GB";
	if (bytes <= 0) return "0 B";
	if (bytes < 1024) return `${bytes} B`;
	if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
	if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
	if (!Number.isFinite(bytes)) return "Infinity GB";
	return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

export function formatTehranTime(date: number | Date): string {
	const d = typeof date === "number" ? new Date(date) : date;
	return TEHRAN_TIME_FMT.format(d);
}

/**
 * Strips or converts LLM XML/pseudo-XML artifacts (<sources>, <search_results>, <citation>, <think>, etc.)
 * into clean natural text or blockquotes so raw XML tags and internal thinking blocks never leak into Telegram output.
 */
export function cleanRawXmlTags(text: string): string {
	if (!text) return "";
	let cleaned = fastCleanXmlTags(text);

	if (!cleaned.includes("<")) {
		return cleaned.trim();
	}

	// Convert individual <source url="..." title="...">content</source> into Markdown links [Title](url)
	if (cleaned.includes("<source") || cleaned.includes("<citation")) {
		cleaned = cleaned.replace(XML_SOURCE_HREF_RE, (_, url, title, inner) => {
			const linkText = (title || inner || formatDomainName(url)).trim();
			return ` [▸ ${linkText}](${url}) `;
		});
		cleaned = cleaned.replace(XML_SOURCE_URL_RE, (_, url, title, inner) => {
			const linkText = (title || inner || formatDomainName(url)).trim();
			return ` [▸ ${linkText}](${url}) `;
		});
		cleaned = cleaned.replace(XML_CITATION_URL_RE, (_, url, inner) => {
			const linkText = (inner || formatDomainName(url)).trim();
			return ` [▸ ${linkText}](${url}) `;
		});
	}

	// Convert <sources>...</sources> or <search_results>... into clean blockquotes
	if (
		cleaned.includes("<sources>") ||
		cleaned.includes("<search_results>") ||
		cleaned.includes("<references>") ||
		cleaned.includes("<citations>")
	) {
		cleaned = cleaned.replace(XML_SOURCES_BLOCK_RE, (_, inner) => {
			const trimmed = inner.trim();
			if (!trimmed) return "";
			return `\n\n> ◈ **منابع و نتایج جستجو:**\n> ${trimmed.replace(/\n/g, "\n> ")}\n\n`;
		});
	}

	// Convert <important>, <warning>, <caution>, <note>, <tip>, <alert>, <danger>, <info> blocks into GitHub Alert blockquotes
	if (XML_ALERT_OPEN_RE.test(cleaned)) {
		cleaned = cleaned.replace(XML_ALERT_BLOCK_RE, (_, rawKind, inner) => {
			const kind = String(rawKind).toUpperCase();
			const trimmed = (inner || "").trim();
			if (!trimmed) return "";
			const quoted = trimmed
				.split(CRLF_OR_LF_RE)
				.map((l: string) => `> ${l}`)
				.join("\n");
			return `\n\n> [!${kind}]\n${quoted}\n\n`;
		});
	}

	if (cleaned.includes("<")) {
		// Convert individual <source ...>...</source> or <citation ...>...</citation> without url into clean text
		cleaned = cleaned.replace(XML_SOURCE_PLAIN_RE, "$1");

		// Remove dangling XML tags like <sources>, </sources>, <search_results>, <citation ... />, <tag>
		cleaned = cleaned.replace(XML_DANGLING_TAG_RE, "");
	}

	return cleaned.trim();
}
