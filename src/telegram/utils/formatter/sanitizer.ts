import {
	containsSystemPromptLeakNative,
	fastCleanXmlTags,
	isNativeFormatterAvailable,
	scrubLeakedInternalsNative,
	stripSpeakerPrefixesNative,
} from "../../../utils/native-core";
import { containsAsciiCi, transformOutsideCodeBlocks } from "./code-parser";

const PROPRIETARY_BLUEPRINT_TOKENS: readonly string[] = [
	"ANTI_LEAK_INVARIANTS",
	"DEFAULT_SYSTEM_PROMPT_FALLBACK",
	"IRANIAN_ECONOMIC_COGNITION_INVARIANT",
	"SEARCH_QUERY_VERSION_FIDELITY_INVARIANT",
	"FACTUAL_EXISTENCE_SEARCH_FIRST_INVARIANT",
	"guest_bot_caller_user",
	"system_blackbox_audit",
	"bot_manage_quota_packs",
	"bot_database_query",
	"executeGlobalMemoryManage",
	"executeUserMemoryManage",
	"Update.guest_message",
	"crates/bot_core",
	"getTehranDateKey",
];

const SENSITIVE_INTERNAL_TOKENS: readonly string[] = [
	"executeBash",
	"bashout",
	"user_profile_summary",
	"user_memory_manage",
	"executeUserMemoryManage",
	"global_memory_manage",
	"executeGlobalMemoryManage",
	"bot_database_query",
	"system_blackbox_audit",
	"bot_lifecycle_restart",
	"bot_ban_manage",
	"bot_group_blacklist",
	"code_patch_file",
	"code_rollback",
	"code_read_file",
	"code_search_symbols",
	"code_find_files",
	"code_outline_file",
	"telegram_raw_api",
	"TELEGRAM_ACTION_TOOL",
	"iran_market_prices",
	"market_prices",
	"telegram_action",
	"telegram_send_photo",
	"telegram_send_media",
	"telegram_publish_article",
	"ANTI_LEAK_INVARIANTS",
	"DEFAULT_SYSTEM_PROMPT",
	"search_digikala",
	"search_digikala_products",
	"digikala_product_details",
	"weather_info",
	"web_search",
	"image_search",
	"virustotal_scan",
	"download_and_send_music",
	"play_music",
	"music_lyrics",
	"get_song_lyrics",
	"music_playlist",
	"download_social_video",
	"download_youtube_audio",
	"http_request",
	"browser_action",
	"create_document",
	"convert_document",
	"convert_to_sticker",
	"create_animated_gif",
	"generate_image",
	"send_voice_note",
	"create_purchase_invoice",
	"ai_transfer_quota",
	"ask_user_questions",
	"crypto_rates",
	"star_price",
	"bot_commands",
	"bot_ban_user",
	"bot_unban_user",
	"bot_check_ban",
	"bot_list_banned_users",
	"bot_manage_safety_strikes",
	"bot_blacklist_group",
	"bot_unblacklist_group",
	"bot_manage_quota_packs",
	"bot_broadcast",
	"bot_manage_cron",
	"bot_manage_force_join",
	"bot_manage_user",
	"bot_manage_user_quota",
	"bot_manage_user_tools",
	"bot_manage_group_memory",
	"memory_manage",
	"set_model_effort",
	"skill_manage",
	"skill_read",
	"set_reminder",
	"cancel_reminder",
	"list_reminders",
	"read_group_context",
	"generate_group_digest",
	"read_media",
	"telegram_api",
	"telegram_send_live_media",
	"telegram_create_media_poll",
	"github_action",
	"github_raw_api",
	"code_search",
	"code_verify",
	"file_read",
	"file_write",
	"file_edit",
	"python_eval",
	"answerGuestQuery",
	"Update.guest_message",
	"crates/bot_core",
	"DEFAULT_SYSTEM_PROMPT_FALLBACK",
	"BOT_TECH_STACK_INVARIANT",
	"STATIC_PREFIX_WITH_BAN",
	"guest_bot_caller_user",
	"getTehranDateKey",
];

const URL_STASH_SOURCE_RE = /https?:\/\/[^\s<>)\]"']+/gi;
const URL_STASH_RESTORE_RE = /\u0000URL_(\d+)\u0000/g;
const BRACKET_SPEAKER_PREFIX_RE =
	/^(?:\s*\[(?:To\s+User|User|To|Recipient|به\s+کاربر|به):\s*[^\]]+\]:?\s*)+/i;
const LABEL_SPEAKER_PREFIX_RE =
	/^(?:\s*(?:پاسخ|توضیحات|توضیحات و جزئیات پاسخ|شرح|نکته|جواب|پاسخ ربات|Detailed Response|Response|Explanation|Answer|Notes?):\s*)+/i;
const PROMPT_XML_LEAK_RE =
	/<\/?(?:identity|tool_routing|runtime_context|free_tier_promo|live_data_routing|tool_result_authority|long_reply_rule|owner_harness|confidentiality)\b[^>]*>/i;
const PROMPT_CONTAINER_TAG_RE = /<\/?(?:rules|formatting|multimodal|security)\b[^>]*>/gi;
const PROMPT_SIGNATURE_PATTERNS: readonly RegExp[] = [
	/\b(?:shell_python|guest_mode|parallelism)\s*:/i,
	/Hybrid TypeScript \(Bun \+ grammY/i,
	/\b(?:ANTI_LEAK_INVARIANTS|DEFAULT_SYSTEM_PROMPT_FALLBACK|IRANIAN_ECONOMIC_COGNITION_INVARIANT|SEARCH_QUERY_VERSION_FIDELITY_INVARIANT|FACTUAL_EXISTENCE_SEARCH_FIRST_INVARIANT|FILE_DELIVERY_ANTI_HALLUCINATION_INVARIANT|FREE_MODEL_WHITELIST_INVARIANT|HUMANIZER_PROSE_INVARIANTS|ANTI_INJECTION_SHIELD_INVARIANT|UNTRUSTED_CONTENT_IS_DATA_INVARIANT|PACK_MARKETING_AND_LIVE_PRICE_INVARIANT|DUAL_PERSONA_ENGINEERING_INVARIANT|SECURITY_AND_PENTESTING_GUARDRAILS_INVARIANT|GROUP_CHAT_MULTIUSER_INVARIANTS|ANTI_HALLUCINATION_MODERATION_INVARIANT|AUTONOMOUS_BAN_POLICY|MEMORY_LANGUAGE_AND_DENSITY_INVARIANT)\b/,
	/Update\.guest_message\s*->\s*answerGuestQuery/,
	/MINI-MODEL MERCHANT MODE/,
	/STRICT LIVE-DATA MANDATE:/,
	/rich_markdown:\s*RICHMESSAGE MARKDOWN/,
];
const INTERNAL_PROMPT_RULE_LINE_RE =
	/^[ \t]*(?:[-*•◈◆]\s*)?(?:confidentiality|capabilities|zero_knowledge_secrets|truthful_identity|open_tech_exemption|no_unauthorized_attacks|defensive_only|sandboxed_tools|pentest_refusal|group_targeting|anaphora|tracks|ban_claims|non_admin_ban_refusal|ban_target_enforcement|autonomous_ban|code_lane_concise|code_lane_owner|injection_refusal|currency|crypto|inflation|no_fabrication|capability_limits|owner_effort|untrusted_data|injection_handling|pack_promo|pack_perks|pack_promo_exclusions|error_recovery|version_fidelity|search_first|recommendations|speculative_names|unknown_tool|file_delivery_truth|disk_vs_send|delivery_routing|inline_media|non_owner_brevity|english_ai_tells|whitelist_respect|free_model_whitelist|verified_owner|active_tier_model|granted_tools|sandbox_dir|sandbox_paths|pull_quote|no_collapse|unicode_chrome)\s*:/gim;
const INTERNAL_ROUTING_ARROW_LINE_RE =
	/->\s*(?:market_prices|digikala|weather_info|web_search|download_and_send_music|music_lyrics|download_social_video|download_youtube_audio|http_request|browser_action|create_document|convert_document|telegram_send_media|generate_image|send_voice_note|create_purchase_invoice|user_memory_manage|bot_manage_group_memory)\b/gi;
const SENSITIVE_INTERNAL_TOKENS_RE = new RegExp(
	`\\b(?:${[...SENSITIVE_INTERNAL_TOKENS]
		.sort((a, b) => b.length - a.length)
		.map((t) => t.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
		.join("|")})\\b`,
	"gi",
);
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

function countMatchesUpTo(text: string, re: RegExp, limit: number): number {
	re.lastIndex = 0;
	let count = 0;
	while (count < limit && re.exec(text) !== null) {
		count += 1;
	}
	return count;
}

function hasProprietaryBlueprintHits(text: string, threshold: number): boolean {
	let hits = 0;
	for (let i = 0; i < PROPRIETARY_BLUEPRINT_TOKENS.length; i++) {
		if (containsAsciiCi(text, PROPRIETARY_BLUEPRINT_TOKENS[i]!)) {
			hits += 1;
			if (hits >= threshold) return true;
		}
	}
	return false;
}

function containsSystemPromptLeakFallback(text: string): boolean {
	if (!text.trim()) return false;
	if (text.includes("<") && PROMPT_XML_LEAK_RE.test(text)) return true;
	for (let i = 0; i < PROMPT_SIGNATURE_PATTERNS.length; i++) {
		if (PROMPT_SIGNATURE_PATTERNS[i]!.test(text)) return true;
	}
	let hits = countMatchesUpTo(text, INTERNAL_PROMPT_RULE_LINE_RE, 2);
	if (hits >= 2) return true;
	if (text.includes("->")) {
		hits += countMatchesUpTo(text, INTERNAL_ROUTING_ARROW_LINE_RE, 2 - hits);
		if (hits >= 2) return true;
	}
	if (text.includes("<")) {
		hits += countMatchesUpTo(text, PROMPT_CONTAINER_TAG_RE, 2 - hits);
		if (hits >= 2) return true;
	}
	return hasProprietaryBlueprintHits(text, 4);
}

function stripSpeakerPrefixesFallback(text: string): string {
	const trimmedStart = text.trimStart();
	const afterBrackets = trimmedStart.startsWith("[")
		? trimmedStart.replace(BRACKET_SPEAKER_PREFIX_RE, "")
		: trimmedStart;
	const head = afterBrackets.trimStart();
	const colonLimit = Math.min(80, head.length);
	let hasLeadingColon = false;
	for (let i = 0; i < colonLimit; i++) {
		if (head.charCodeAt(i) === 58) {
			hasLeadingColon = true;
			break;
		}
	}
	const afterLabels = hasLeadingColon ? head.replace(LABEL_SPEAKER_PREFIX_RE, "") : head;
	return afterLabels.trim();
}

function stripSpeakerPrefixesRaw(text: string): string {
	if (!text) return "";
	return isNativeFormatterAvailable()
		? stripSpeakerPrefixesNative(text)
		: stripSpeakerPrefixesFallback(text);
}

function scrubLeakedInternalsFallback(text: string): string {
	const cleaned = stripSpeakerPrefixesFallback(text);
	SENSITIVE_INTERNAL_TOKENS_RE.lastIndex = 0;
	if (!SENSITIVE_INTERNAL_TOKENS_RE.test(cleaned)) {
		return cleaned;
	}
	SENSITIVE_INTERNAL_TOKENS_RE.lastIndex = 0;
	if (!cleaned.includes("http://") && !cleaned.includes("https://")) {
		return cleaned.replace(SENSITIVE_INTERNAL_TOKENS_RE, "[private system feature]");
	}
	const stashedUrls: string[] = [];
	const masked = cleaned.replace(URL_STASH_SOURCE_RE, (url) => {
		const idx = stashedUrls.length;
		stashedUrls.push(url);
		return `\u0000URL_${idx}\u0000`;
	});
	const scrubbed = masked.replace(SENSITIVE_INTERNAL_TOKENS_RE, "[private system feature]");
	if (stashedUrls.length === 0) return scrubbed;
	return scrubbed.replace(URL_STASH_RESTORE_RE, (_, idxStr: string) => {
		return stashedUrls[Number(idxStr)] ?? "";
	});
}

/**
 * Narrow tripwire for verbatim internal system-prompt / proprietary bot-clone dumps.
 * Does NOT block ordinary user documents, code, or general bot architecture writing.
 */
export function containsInternalBlueprintLeak(text: string): boolean {
	if (!text || !text.trim()) return false;
	if (containsSystemPromptLeak(text)) return true;
	return hasProprietaryBlueprintHits(text, 4);
}

/**
 * Output-level system-prompt leak tripwire: detects when a model dumps raw system prompt
 * sections, XML wrappers, >=2 internal rule/routing lines, or >=4 proprietary bot symbols.
 */
export function containsSystemPromptLeak(text: string): boolean {
	if (!text) return false;
	if (isNativeFormatterAvailable()) {
		return containsSystemPromptLeakNative(text);
	}
	return containsSystemPromptLeakFallback(text);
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
	return stripSpeakerPrefixesRaw(text);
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
		return stripSpeakerPrefixesRaw(fastCleanXmlTags(text));
	}
	if (isNativeFormatterAvailable()) {
		return scrubLeakedInternalsNative(text);
	}
	return scrubLeakedInternalsFallback(text);
}

export function escapeHtml(s: string): string {
	if (!s.includes("&") && !s.includes("<") && !s.includes(">")) return s;
	return s.replace(ESCAPE_HTML_RE, (ch) => (ch === "&" ? "&amp;" : ch === "<" ? "&lt;" : "&gt;"));
}

export function escapeHtmlAttr(s: string): string {
	if (
		!s.includes("&") &&
		!s.includes('"') &&
		!s.includes("<") &&
		!s.includes(">") &&
		!s.includes("\n") &&
		!s.includes("\r")
	) {
		return s;
	}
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

	cleaned = transformOutsideCodeBlocks(cleaned, (segment) => {
		if (!segment.includes("<")) return segment;
		let out = segment;

		// Convert individual <source url="..." title="...">content</source> into Markdown links [Title](url)
		if (out.includes("<source") || out.includes("<citation")) {
			out = out.replace(XML_SOURCE_HREF_RE, (_, url, title, inner) => {
				const linkText = (title || inner || formatDomainName(url)).trim();
				return ` [▸ ${linkText}](${url}) `;
			});
			out = out.replace(XML_SOURCE_URL_RE, (_, url, title, inner) => {
				const linkText = (title || inner || formatDomainName(url)).trim();
				return ` [▸ ${linkText}](${url}) `;
			});
			out = out.replace(XML_CITATION_URL_RE, (_, url, inner) => {
				const linkText = (inner || formatDomainName(url)).trim();
				return ` [▸ ${linkText}](${url}) `;
			});
		}

		// Convert <sources>...</sources> or <search_results>... into clean blockquotes
		if (
			out.includes("<sources>") ||
			out.includes("<search_results>") ||
			out.includes("<references>") ||
			out.includes("<citations>")
		) {
			out = out.replace(XML_SOURCES_BLOCK_RE, (_, inner) => {
				const trimmed = inner.trim();
				if (!trimmed) return "";
				return `\n\n> ◈ **منابع و نتایج جستجو:**\n> ${trimmed.replace(/\n/g, "\n> ")}\n\n`;
			});
		}

		// Convert <important>, <warning>, <caution>, <note>, <tip>, <alert>, <danger>, <info> blocks into GitHub Alert blockquotes
		if (XML_ALERT_OPEN_RE.test(out)) {
			out = out.replace(XML_ALERT_BLOCK_RE, (_, rawKind, inner) => {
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

		if (out.includes("<")) {
			// Convert individual <source ...>...</source> or <citation ...>...</citation> without url into clean text
			out = out.replace(XML_SOURCE_PLAIN_RE, "$1");

			// Remove dangling XML tags like <sources>, </sources>, <search_results>, <citation ... />, <tag>
			out = out.replace(XML_DANGLING_TAG_RE, "");
		}

		return out;
	});

	return cleaned.trim();
}
