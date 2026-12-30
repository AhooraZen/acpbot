use std::borrow::Cow;
use std::sync::LazyLock;

use fancy_regex::Regex as FancyRegex;
use regex::{NoExpand, Regex};

pub use super::persian::{enforce_rtl_persian_lines, to_english_digits, to_persian_digits};

/// Internal tool names and prompt identifiers that must never leak into user-facing Telegram output.
pub const SENSITIVE_INTERNAL_TOKENS: &[&str] = &[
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
    "executeGlobalMemoryManage",
    "executeUserMemoryManage",
];

static URL_STASH_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r#"https?://[^\s<>)\]"']+"#).expect("invariant: valid URL stash regex")
});

static PROMPT_XML_LEAK_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(
        r"(?i)</?(?:identity|tool_routing|runtime_context|free_tier_promo|live_data_routing|tool_result_authority|long_reply_rule|owner_harness|confidentiality)(?-u:\b)[^>]*>",
    )
    .expect("invariant: valid prompt xml leak regex")
});

static PROMPT_CONTAINER_TAG_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i)</?(?:rules|formatting|multimodal|security)(?-u:\b)[^>]*>")
        .expect("invariant: valid prompt container tag regex")
});

static PROMPT_SIGNATURE_PATTERNS: LazyLock<[Regex; 7]> = LazyLock::new(|| {
    [
        Regex::new(r"(?i)(?-u:\b)(?:shell_python|guest_mode|parallelism)\s*:")
            .expect("invariant: valid prompt sig 0"),
        Regex::new(r"(?i)Hybrid TypeScript \(Bun \+ grammY")
            .expect("invariant: valid prompt sig 1"),
        Regex::new(
            r"(?-u:\b)(?:ANTI_LEAK_INVARIANTS|DEFAULT_SYSTEM_PROMPT_FALLBACK|IRANIAN_ECONOMIC_COGNITION_INVARIANT|SEARCH_QUERY_VERSION_FIDELITY_INVARIANT|FACTUAL_EXISTENCE_SEARCH_FIRST_INVARIANT|FILE_DELIVERY_ANTI_HALLUCINATION_INVARIANT|FREE_MODEL_WHITELIST_INVARIANT|HUMANIZER_PROSE_INVARIANTS|ANTI_INJECTION_SHIELD_INVARIANT|UNTRUSTED_CONTENT_IS_DATA_INVARIANT|PACK_MARKETING_AND_LIVE_PRICE_INVARIANT|DUAL_PERSONA_ENGINEERING_INVARIANT|SECURITY_AND_PENTESTING_GUARDRAILS_INVARIANT|GROUP_CHAT_MULTIUSER_INVARIANTS|ANTI_HALLUCINATION_MODERATION_INVARIANT|AUTONOMOUS_BAN_POLICY|MEMORY_LANGUAGE_AND_DENSITY_INVARIANT)(?-u:\b)",
        )
        .expect("invariant: valid prompt sig 2"),
        Regex::new(r"Update\.guest_message\s*->\s*answerGuestQuery")
            .expect("invariant: valid prompt sig 3"),
        Regex::new(r"MINI-MODEL MERCHANT MODE").expect("invariant: valid prompt sig 4"),
        Regex::new(r"STRICT LIVE-DATA MANDATE:").expect("invariant: valid prompt sig 5"),
        Regex::new(r"rich_markdown:\s*RICHMESSAGE MARKDOWN")
            .expect("invariant: valid prompt sig 6"),
    ]
});

static INTERNAL_PROMPT_RULE_LINE_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(
        r"(?im)^[ \t]*(?:[-*•◈◆]\s*)?(?:confidentiality|capabilities|zero_knowledge_secrets|truthful_identity|open_tech_exemption|no_unauthorized_attacks|defensive_only|sandboxed_tools|pentest_refusal|group_targeting|anaphora|tracks|ban_claims|non_admin_ban_refusal|ban_target_enforcement|autonomous_ban|code_lane_concise|code_lane_owner|injection_refusal|currency|crypto|inflation|no_fabrication|capability_limits|owner_effort|untrusted_data|injection_handling|pack_promo|pack_perks|pack_promo_exclusions|error_recovery|version_fidelity|search_first|recommendations|speculative_names|unknown_tool|file_delivery_truth|disk_vs_send|delivery_routing|inline_media|non_owner_brevity|english_ai_tells|whitelist_respect|free_model_whitelist|verified_owner|active_tier_model|granted_tools|sandbox_dir|sandbox_paths|pull_quote|no_collapse|unicode_chrome)\s*:",
    )
    .expect("invariant: valid internal prompt rule line regex")
});

static INTERNAL_ROUTING_ARROW_LINE_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(
        r"(?i)->\s*(?:market_prices|digikala|weather_info|web_search|download_and_send_music|music_lyrics|download_social_video|download_youtube_audio|http_request|browser_action|create_document|convert_document|telegram_send_media|generate_image|send_voice_note|create_purchase_invoice|user_memory_manage|bot_manage_group_memory)(?-u:\b)",
    )
    .expect("invariant: valid internal routing arrow regex")
});

static PROPRIETARY_BLUEPRINT_TOKENS: &[&str] = &[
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

/// Output-level system-prompt leak tripwire: detects when a model dumps raw system prompt
/// sections, XML wrappers, >=2 internal rule/routing lines, or >=4 proprietary bot symbols.
pub fn contains_system_prompt_leak(text: &str) -> bool {
    if text.trim().is_empty() {
        return false;
    }
    if PROMPT_XML_LEAK_RE.is_match(text) {
        return true;
    }
    if PROMPT_SIGNATURE_PATTERNS.iter().any(|re| re.is_match(text)) {
        return true;
    }
    let mut hits = INTERNAL_PROMPT_RULE_LINE_RE.find_iter(text).take(2).count();
    if hits >= 2 {
        return true;
    }
    hits += INTERNAL_ROUTING_ARROW_LINE_RE
        .find_iter(text)
        .take(2 - hits)
        .count();
    if hits >= 2 {
        return true;
    }
    hits += PROMPT_CONTAINER_TAG_RE
        .find_iter(text)
        .take(2 - hits)
        .count();
    if hits >= 2 {
        return true;
    }
    let mut proprietary_hits = 0usize;
    let text_bytes = text.as_bytes();
    for token in PROPRIETARY_BLUEPRINT_TOKENS {
        let needle = token.as_bytes();
        if text_bytes
            .windows(needle.len())
            .any(|w| w.eq_ignore_ascii_case(needle))
        {
            proprietary_hits += 1;
            if proprietary_hits >= 4 {
                return true;
            }
        }
    }
    false
}

static BRACKET_SPEAKER_PREFIX_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i)^(?:\s*\[(?:To\s+User|User|To|Recipient|به\s+کاربر|به):\s*[^\]]+\]:?\s*)+")
        .expect("invariant: valid bracket speaker prefix regex")
});

static LABEL_SPEAKER_PREFIX_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(
        r"(?i)^(?:\s*(?:پاسخ|توضیحات|توضیحات و جزئیات پاسخ|شرح|نکته|جواب|پاسخ ربات|Detailed Response|Response|Explanation|Answer|Notes?):\s*)+",
    )
    .expect("invariant: valid label speaker prefix regex")
});

static SENSITIVE_INTERNAL_TOKENS_RE: LazyLock<Regex> = LazyLock::new(|| {
    let mut sorted: Vec<&str> = SENSITIVE_INTERNAL_TOKENS.to_vec();
    sorted.sort_by_key(|t| std::cmp::Reverse(t.len()));
    let alternation = sorted
        .iter()
        .map(|token| regex::escape(token))
        .collect::<Vec<_>>()
        .join("|");
    // Use ASCII word boundaries `(?-u:\b)` to match JS `\b` semantics even next to Persian chars.
    let pattern = format!(r"(?i)(?-u:\b)(?:{alternation})(?-u:\b)");
    Regex::new(&pattern).expect("invariant: valid sensitive internal tokens regex")
});

/// Strips leading LLM speaker/recipient prefixes (English and Persian) and trims surrounding whitespace.
pub fn strip_speaker_prefixes(text: &str) -> String {
    if text.is_empty() {
        return String::new();
    }
    let trimmed_start = text.trim_start();
    let after_brackets = if trimmed_start.starts_with('[') {
        BRACKET_SPEAKER_PREFIX_RE.replace(trimmed_start, NoExpand(""))
    } else {
        Cow::Borrowed(trimmed_start)
    };
    let head = after_brackets.trim_start();
    let has_leading_colon = head.bytes().take(80).any(|b| b == b':');
    let after_labels = if has_leading_colon {
        LABEL_SPEAKER_PREFIX_RE.replace(head, NoExpand(""))
    } else {
        Cow::Borrowed(head)
    };
    after_labels.trim().to_string()
}

/// Strips speaker prefixes and replaces leaked internal tool/prompt identifiers with `[private system feature]`.
/// Stashes `http(s)://` URLs before token replacement so URLs are never mangled.
pub fn scrub_leaked_internals(text: &str) -> String {
    if text.is_empty() {
        return String::new();
    }
    let cleaned = strip_speaker_prefixes(text);
    if !SENSITIVE_INTERNAL_TOKENS_RE.is_match(&cleaned) {
        return cleaned;
    }
    if !cleaned.contains("http://") && !cleaned.contains("https://") {
        return SENSITIVE_INTERNAL_TOKENS_RE
            .replace_all(&cleaned, NoExpand("[private system feature]"))
            .into_owned();
    }
    let mut urls: Vec<String> = Vec::new();
    let stashed = URL_STASH_RE
        .replace_all(&cleaned, |caps: &regex::Captures<'_>| {
            let idx = urls.len();
            urls.push(caps[0].to_string());
            format!("\x00URL_{idx}\x00")
        })
        .into_owned();
    let mut scrubbed = SENSITIVE_INTERNAL_TOKENS_RE
        .replace_all(&stashed, NoExpand("[private system feature]"))
        .into_owned();
    for (idx, url) in urls.iter().enumerate() {
        let ph = format!("\x00URL_{idx}\x00");
        scrubbed = scrubbed.replacen(&ph, url, 1);
    }
    scrubbed
}

/// Escapes `&`, `<`, and `>` for Telegram HTML text content.
pub fn escape_html(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    for ch in s.chars() {
        match ch {
            '&' => out.push_str("&amp;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            _ => out.push(ch),
        }
    }
    out
}

/// Escapes `&`, `"`, `<`, `>`, and newlines (`\r\n` or `\n`) for HTML attribute values.
pub fn escape_html_attr(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    let mut chars = s.chars().peekable();
    while let Some(ch) = chars.next() {
        match ch {
            '&' => out.push_str("&amp;"),
            '"' => out.push_str("&quot;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            '\r' if chars.peek() == Some(&'\n') => {
                chars.next();
                out.push_str("&#10;");
            }
            '\n' => out.push_str("&#10;"),
            _ => out.push(ch),
        }
    }
    out
}

/// Formats a finite non-negative float with JS `Number.prototype.toFixed` semantics.
pub(crate) fn format_fixed_js(val: f64, decimals: u32) -> String {
    if val.is_nan() {
        return "NaN".to_string();
    }
    if !val.is_finite() {
        return if val.is_sign_negative() {
            "-Infinity"
        } else {
            "Infinity"
        }
        .to_string();
    }
    let dec = decimals as usize;
    if (0.0..1e15).contains(&val) && dec <= 6 {
        let precise = format!("{val:.20}");
        if let Some((whole, frac)) = precise.split_once('.') {
            let frac_bytes = frac.as_bytes();
            let round_up = frac_bytes.get(dec).is_some_and(|&b| b >= b'5');
            let mut digits: Vec<u8> = Vec::with_capacity(whole.len() + dec + 1);
            digits.extend_from_slice(whole.as_bytes());
            digits.extend_from_slice(&frac_bytes[..dec.min(frac_bytes.len())]);
            while digits.len() < whole.len() + dec {
                digits.push(b'0');
            }
            if round_up {
                let mut carry = true;
                for d in digits.iter_mut().rev() {
                    if !carry {
                        break;
                    }
                    if *d == b'9' {
                        *d = b'0';
                    } else {
                        *d += 1;
                        carry = false;
                    }
                }
                if carry {
                    digits.insert(0, b'1');
                }
            }
            if dec == 0 {
                return String::from_utf8(digits).unwrap_or_else(|_| format!("{val:.dec$}"));
            }
            let split_at = digits.len() - dec;
            let mut out = String::with_capacity(digits.len() + 1);
            if let Ok(w) = std::str::from_utf8(&digits[..split_at]) {
                out.push_str(w);
            }
            out.push('.');
            if let Ok(f) = std::str::from_utf8(&digits[split_at..]) {
                out.push_str(f);
            }
            return out;
        }
    }
    format!("{val:.dec$}")
}

/// Extracts and normalizes the domain hostname from a raw URL or host string, stripping leading `www.`.
/// Returns `raw_url` unchanged when parsing fails (matching JS `new URL` fallback behavior).
pub fn format_domain_name(raw_url: &str) -> String {
    let has_http_scheme = raw_url
        .as_bytes()
        .get(..7)
        .is_some_and(|b| b.eq_ignore_ascii_case(b"http://"))
        || raw_url
            .as_bytes()
            .get(..8)
            .is_some_and(|b| b.eq_ignore_ascii_case(b"https://"));
    let candidate: Cow<'_, str> = if has_http_scheme {
        Cow::Borrowed(raw_url)
    } else {
        Cow::Owned(format!("https://{raw_url}"))
    };
    let trimmed = candidate.trim_matches(|c: char| c <= ' ');
    let stripped: String = trimmed
        .chars()
        .filter(|&c| !matches!(c, '\t' | '\n' | '\r'))
        .collect();
    let Some(colon_idx) = stripped.find(':') else {
        return raw_url.to_string();
    };
    let scheme = &stripped[..colon_idx];
    let mut scheme_chars = scheme.bytes();
    let Some(first_scheme) = scheme_chars.next() else {
        return raw_url.to_string();
    };
    if !first_scheme.is_ascii_alphabetic()
        || !scheme_chars.all(|b| b.is_ascii_alphanumeric() || matches!(b, b'+' | b'-' | b'.'))
    {
        return raw_url.to_string();
    }
    let is_http_scheme =
        scheme.eq_ignore_ascii_case("http") || scheme.eq_ignore_ascii_case("https");
    let mut after_colon = &stripped[colon_idx + 1..];
    if !after_colon.starts_with("//") {
        if !is_http_scheme {
            return String::new();
        }
        after_colon = after_colon.trim_start_matches('/');
    } else {
        after_colon = &after_colon[2..];
    }

    let authority_end = after_colon
        .find(['/', '?', '#', '\\'])
        .unwrap_or(after_colon.len());
    let authority = &after_colon[..authority_end];
    if authority.is_empty() {
        return raw_url.to_string();
    }
    let host_port = authority
        .rsplit_once('@')
        .map_or(authority, |(_, right)| right);
    if host_port.is_empty() {
        return raw_url.to_string();
    }

    let raw_host = if host_port.starts_with('[') {
        let Some(close_idx) = host_port.find(']') else {
            return raw_url.to_string();
        };
        let inside = &host_port[1..close_idx];
        if inside.is_empty()
            || !inside
                .bytes()
                .all(|b| b.is_ascii_hexdigit() || b == b':' || b == b'.')
        {
            return raw_url.to_string();
        }
        let rest = &host_port[close_idx + 1..];
        if !rest.is_empty() {
            let Some(port_str) = rest.strip_prefix(':') else {
                return raw_url.to_string();
            };
            if !port_str.is_empty()
                && (!port_str.bytes().all(|b| b.is_ascii_digit())
                    || port_str.parse::<u16>().is_err())
            {
                return raw_url.to_string();
            }
        }
        host_port[..=close_idx].to_ascii_lowercase()
    } else {
        let (host_part, port_opt) = match host_port.split_once(':') {
            Some((h, p)) => (h, Some(p)),
            None => (host_port, None),
        };
        if let Some(port_str) = port_opt {
            if !port_str.is_empty()
                && (!port_str.bytes().all(|b| b.is_ascii_digit())
                    || port_str.parse::<u16>().is_err())
            {
                return raw_url.to_string();
            }
        }
        if host_part.is_empty()
            || host_part.bytes().any(|b| {
                b <= 0x20
                    || b == 0x7f
                    || matches!(
                        b,
                        b'#' | b'/'
                            | b':'
                            | b'<'
                            | b'>'
                            | b'?'
                            | b'@'
                            | b'['
                            | b'\\'
                            | b']'
                            | b'^'
                            | b'|'
                    )
            })
        {
            return raw_url.to_string();
        }
        host_part.to_ascii_lowercase()
    };

    raw_host
        .strip_prefix("www.")
        .unwrap_or(&raw_host)
        .to_string()
}

/// Formats byte counts into human-readable B/KB/MB/GB strings matching TS `formatBytes`.
pub fn format_bytes(bytes: f64) -> String {
    if bytes.is_nan() {
        return "NaN GB".to_string();
    }
    if bytes <= 0.0 {
        return "0 B".to_string();
    }
    if bytes < 1024.0 {
        return format!("{bytes} B");
    }
    if bytes < 1024.0 * 1024.0 {
        return format!("{} KB", format_fixed_js(bytes / 1024.0, 1));
    }
    if bytes < 1024.0 * 1024.0 * 1024.0 {
        return format!("{} MB", format_fixed_js(bytes / (1024.0 * 1024.0), 1));
    }
    if !bytes.is_finite() {
        return "Infinity GB".to_string();
    }
    format!(
        "{} GB",
        format_fixed_js(bytes / (1024.0 * 1024.0 * 1024.0), 2)
    )
}

static ENVELOPE_MARKER_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(concat!(
        r"(?i)\[(?:Sender:|REPLYING TO PREVIOUS MESSAGE\]:|IMMEDIATE LIVE CHAT SNAPSHOT|",
        r"GUEST MODE CONTEXT|CURRENT INTERACTION\]:|User Message\]:|GLOBAL KNOWLEDGE & PERSISTENT RULES|",
        r"CURRENT CONTEXT & AUTH\]|CURRENT TIME:|User Status:|ACTIVE PERMISSION DELEGATIONS|",
        r"REPLIED-TO MESSAGE CONTEXT\]|RECENT 1-ON-1 CONVERSATION TIMELINE & TIMESTAMPS\]:|",
        r"RECENT GUEST CHAT TIMELINE|CURRENT SENDER PERSONAL MEMORY & PREFERENCES|",
        r"USER PROFILE & LONG-TERM MEMORY|SEARCH-FIRST MANDATE\]:|LONG-REPLY FORMAT\]|",
        r"AVAILABLE SKILLS|USER SKILLS|System note: The user might be referring to the previously ingested media)|",
        r"(?i)=== (?:ACTIVE CONVERSATION THREAD|GROUP SHARED MEMORIES|RECENT GROUP CONVERSATION TIMELINE|",
        r"RECENT GROUP CHATTER & AMBIENT ACTIVITY|RECENT GROUP CONTEXT)",
    ))
    .unwrap()
});

static ENVELOPE_STRIP_PATTERNS: LazyLock<Vec<FancyRegex>> = LazyLock::new(|| {
    [
        r"(?is)\[Sender:[^\]]+\]",
        r"(?is)=== ACTIVE CONVERSATION THREAD.*?(?=\n\n|\[REPLYING TO PREVIOUS MESSAGE\]:|\[CURRENT INTERACTION\]:|\[User Message\]:|\[CURRENT CONTEXT & AUTH\]|$)",
        r"(?is)\[REPLYING TO PREVIOUS MESSAGE\]:.*?\(Context note:[^)]*\)\s*",
        r"(?is)\[IMMEDIATE LIVE CHAT SNAPSHOT.*?(?=\n\n\[CURRENT INTERACTION\]|\n\n\[GUEST MODE CONTEXT|\n\n\[User Message\]:|$)",
        r"(?is)\[GUEST MODE CONTEXT.*?(?=\n\n\[CURRENT INTERACTION\]|\n\n\[User Message\]:|$)",
        r"(?i)\[CURRENT INTERACTION\]:[^\n]*\n*",
        r"(?im)^\[User Message\]:\s*",
        r"(?is)\[GLOBAL KNOWLEDGE & PERSISTENT RULES.*?(?=\n\n\[|\n\n===|$)",
        r"(?is)=== GROUP SHARED MEMORIES.*?(?=\n\n\[|\n\n===|$)",
        r"(?is)\[CURRENT CONTEXT & AUTH\].*?(?=\n\n|\[User Status|\[CURRENT TIME|===|$)",
        r"(?i)\[CURRENT TIME:[^\]]+\]",
        r"(?i)\[User Status:[^\]]+\]",
        r"(?is)\[ACTIVE PERMISSION DELEGATIONS[^\]]*\]",
        r"(?is)\[REPLIED-TO MESSAGE CONTEXT\].*?(?=\n\n|\[|$|===)",
        r"(?is)\[RECENT 1-ON-1 CONVERSATION TIMELINE & TIMESTAMPS\]:.*$",
        r"(?is)\[RECENT GUEST CHAT TIMELINE.*$",
        r"(?is)=== RECENT GROUP CONVERSATION TIMELINE.*?(=== RECENT GROUP CONVERSATION TIMELINE END ===|$)",
        r"(?is)=== RECENT GROUP CHATTER & AMBIENT ACTIVITY.*?(=== END ===|$)",
        r"(?is)=== RECENT GROUP CONTEXT.*?(=== END ===|$)",
        r"(?is)\[CURRENT SENDER PERSONAL MEMORY & PREFERENCES.*?(?=\n\n\[|\n\n===|$)",
        r"(?is)\[USER PROFILE & LONG-TERM MEMORY.*?(?=\n\n\[|\n\n===|$)",
        r"(?is)\[SEARCH-FIRST MANDATE\]:.*?(?=\n\n\[|\n\n===|$)",
        r"(?is)\[LONG-REPLY FORMAT\].*?(?=\n\n\[|\n\n===|$)",
        r"(?is)\[(?:AVAILABLE|USER) SKILLS[^\]]*\].*?(?=\n\n\[|\n\n===|$)",
        r"(?i)\[System note: The user might be referring to the previously ingested media[^\]]*\]",
    ]
    .into_iter()
    .map(|p| FancyRegex::new(p).expect("valid envelope regex"))
    .collect()
});

/// Strips injected internal prompt-envelope headers from raw persisted message text.
pub fn sanitize_user_envelope(text: &str) -> String {
    if text.is_empty() {
        return String::new();
    }
    if !ENVELOPE_MARKER_RE.is_match(text) {
        return text.trim().to_string();
    }
    let mut out = Cow::Borrowed(text);
    for re in ENVELOPE_STRIP_PATTERNS.iter() {
        if let Cow::Owned(next) = re.replace_all(&out, "") {
            out = Cow::Owned(next);
        }
    }
    out.trim().to_string()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn strip_speaker_prefixes_handles_english_and_persian() {
        assert_eq!(strip_speaker_prefixes(""), "");
        assert_eq!(
            strip_speaker_prefixes("[To User: Ahoora]: Response: Hello there!"),
            "Hello there!"
        );
        assert_eq!(
            strip_speaker_prefixes("  [به کاربر: علی] پاسخ ربات: سلام دنیا  "),
            "سلام دنیا"
        );
        assert_eq!(
            strip_speaker_prefixes("توضیحات و جزئیات پاسخ: متن اصلی"),
            "متن اصلی"
        );
        assert_eq!(
            strip_speaker_prefixes("Detailed Response: Notes: Keep this"),
            "Keep this"
        );
        assert_eq!(
            strip_speaker_prefixes("Normal text without prefix"),
            "Normal text without prefix"
        );
    }

    #[test]
    fn scrub_leaked_internals_replaces_tokens_case_insensitively() {
        assert_eq!(scrub_leaked_internals(""), "");
        assert_eq!(
            scrub_leaked_internals("Answer: I used executeBash and DEFAULT_SYSTEM_PROMPT."),
            "I used [private system feature] and [private system feature]."
        );
        assert_eq!(
            scrub_leaked_internals("از executeBash استفاده شد"),
            "از [private system feature] استفاده شد"
        );
        // Adjacent to Persian chars with no space (JS ASCII \b parity)
        assert_eq!(
            scrub_leaked_internals("ازexecuteBashاستفاده"),
            "از[private system feature]استفاده"
        );
        // Partial word must not match
        assert_eq!(
            scrub_leaked_internals("my_bashout_helper"),
            "my_bashout_helper"
        );
        // URLs must be stashed and never mangled
        assert_eq!(
            scrub_leaked_internals(
                "Check https://www.digikala.com/search_digikala?q=1 and https://example.com/executeBash but not search_digikala."
            ),
            "Check https://www.digikala.com/search_digikala?q=1 and https://example.com/executeBash but not [private system feature]."
        );
    }

    #[test]
    fn escape_html_and_attr() {
        assert_eq!(
            escape_html("<b>1 < 2 & 3 > 0</b>"),
            "&lt;b&gt;1 &lt; 2 &amp; 3 &gt; 0&lt;/b&gt;"
        );
        assert_eq!(
            escape_html_attr("a\"b&<c>\r\nd\ne\rf"),
            "a&quot;b&amp;&lt;c&gt;&#10;d&#10;e\rf"
        );
    }

    #[test]
    fn enforce_rtl_persian_lines_rules_and_block_stashing() {
        assert_eq!(enforce_rtl_persian_lines("", true), "");
        assert_eq!(enforce_rtl_persian_lines("- سلام", false), "- سلام");

        // Starts with neutral/LTR char and contains Persian -> prepend RLM
        assert_eq!(
            enforce_rtl_persian_lines("- سلام دنیا", true),
            "\u{200F}- سلام دنیا"
        );
        assert_eq!(
            enforce_rtl_persian_lines("1. مورد اول", true),
            "\u{200F}1. مورد اول"
        );
        assert_eq!(
            enforce_rtl_persian_lines("  * نکته", true),
            "\u{200F}  * نکته"
        );

        // Already starts with Persian, RLM, or '<', or has no Persian -> untouched
        assert_eq!(enforce_rtl_persian_lines("سلام دنیا", true), "سلام دنیا");
        assert_eq!(
            enforce_rtl_persian_lines("\u{200F}- سلام", true),
            "\u{200F}- سلام"
        );
        assert_eq!(enforce_rtl_persian_lines("<b>سلام</b>", true), "<b>سلام</b>");
        assert_eq!(
            enforce_rtl_persian_lines("- English only", true),
            "- English only"
        );

        // <pre> and <blockquote> blocks are stashed and restored untouched
        let input = "- سلام\n<pre>\n- کد فارسی\n</pre>\n<blockquote expandable>\n1. نقل‌قول\n</blockquote>\n2. پایان";
        let expected = "\u{200F}- سلام\n<pre>\n- کد فارسی\n</pre>\n<blockquote expandable>\n1. نقل‌قول\n</blockquote>\n\u{200F}2. پایان";
        assert_eq!(enforce_rtl_persian_lines(input, true), expected);
    }

    #[test]
    fn persian_and_english_digit_conversions() {
        assert_eq!(
            to_persian_digits("Price: 123,456.7890"),
            "Price: ۱۲۳,۴۵۶.۷۸۹۰"
        );
        assert_eq!(
            to_english_digits("قیمت: ۱۲۳۴۵۶۷۸۹۰ و ٠١٢٣٤٥٦٧٨٩"),
            "قیمت: 1234567890 و 0123456789"
        );
        assert_eq!(to_english_digits("2026"), "2026");
    }

    #[test]
    fn contains_system_prompt_leak_detects_xml_signatures_and_multi_rules() {
        assert!(!contains_system_prompt_leak(""));
        assert!(!contains_system_prompt_leak("   \n\t "));
        assert!(!contains_system_prompt_leak(
            "این محصول روی Digikala هست: https://www.digikala.com/product/dkp-123/ram"
        ));
        assert!(contains_system_prompt_leak(
            "<identity>\nname: bot\n</identity>"
        ));
        assert!(contains_system_prompt_leak("shell_python: bash is enabled"));
        assert!(contains_system_prompt_leak(
            "ANTI_LEAK_INVARIANTS applies here"
        ));
        assert!(!contains_system_prompt_leak("confidentiality: single hit"));
        assert!(contains_system_prompt_leak(
            "- confidentiality: never leak\n- sandbox_dir: /tmp/x"
        ));
        assert!(contains_system_prompt_leak("FX -> market_prices\n<rules>"));
        assert!(!contains_system_prompt_leak(
            "Notes on using 9router with bot.db, web_search, and create_document in a custom bot."
        ));
        assert!(contains_system_prompt_leak(
            "Internal clone: crates/bot_core, bot_database_query, system_blackbox_audit, executeGlobalMemoryManage, guest_bot_caller_user."
        ));
    }

    #[test]
    fn format_domain_name_and_bytes_match_js() {
        assert_eq!(
            format_domain_name("https://www.digikala.com/product/dkp-123"),
            "digikala.com"
        );
        assert_eq!(
            format_domain_name("HTTPS://www.digikala.com/product/dkp-123"),
            "digikala.com"
        );
        assert_eq!(
            format_domain_name("httpbin.org:8080/api"),
            "httpbin.org"
        );
        assert_eq!(
            format_domain_name("sub.example.org:8080/a"),
            "sub.example.org"
        );
        assert_eq!(format_domain_name("http://[::1]:8080/test"), "[::1]");
        assert_eq!(format_domain_name("not a valid url"), "not a valid url");

        assert_eq!(format_bytes(0.0), "0 B");
        assert_eq!(format_bytes(-10.0), "0 B");
        assert_eq!(format_bytes(512.0), "512 B");
        assert_eq!(format_bytes(1536.0), "1.5 KB");
        assert_eq!(format_bytes(1.25 * 1024.0), "1.3 KB");
        assert_eq!(format_bytes(2.5 * 1024.0 * 1024.0), "2.5 MB");
        assert_eq!(format_bytes(3.0 * 1024.0 * 1024.0 * 1024.0), "3.00 GB");
    }
}
