use regex::{Regex, RegexSet};
use std::borrow::Cow;
use std::sync::OnceLock;

const IDX_GHP: usize = 0;
const IDX_GH_PAT: usize = 1;
const IDX_GH_MISC: usize = 2;
const IDX_COLON: usize = 3;
const IDX_SK: usize = 4;
const IDX_AIZA: usize = 5;
const IDX_TVLY: usize = 6;
const IDX_HF: usize = 7;
const IDX_GSK: usize = 8;
const IDX_PRIV: usize = 9;
const IDX_EQ: usize = 10;

static PREFILTER: OnceLock<RegexSet> = OnceLock::new();

fn get_prefilter() -> &'static RegexSet {
    PREFILTER.get_or_init(|| {
        RegexSet::new([
            "ghp_",
            "github_pat_",
            "gh[ousr]_",
            ":",
            "sk-",
            "AIza",
            "tvly-",
            "hf_",
            "gsk_",
            "PRIVATE KEY",
            "=",
        ])
        .expect("invariant: static redactor prefilter patterns are valid")
    })
}

struct RedactorRules {
    re_ghp: Regex,
    re_gh_pat: Regex,
    re_gh_misc: Regex,
    re_bot_token: Regex,
    re_sk_ant: Regex,
    re_sk_or: Regex,
    re_sk_general: Regex,
    re_aiza: Regex,
    re_tvly: Regex,
    re_hf: Regex,
    re_gsk: Regex,
    re_priv_key: Regex,
    re_env_assign: Regex,
}

static RULES: OnceLock<RedactorRules> = OnceLock::new();

fn get_rules() -> &'static RedactorRules {
    RULES.get_or_init(|| RedactorRules {
        // Use ASCII word boundaries `(?-u:\b)` so secrets adjacent to Persian/Arabic text are redacted.
        re_ghp: Regex::new(r"(?-u:\b)ghp_[A-Za-z0-9]{20,}(?-u:\b)")
            .expect("invariant: static regex is valid"),
        re_gh_pat: Regex::new(r"(?-u:\b)github_pat_[A-Za-z0-9_]{50,}(?-u:\b)")
            .expect("invariant: static regex is valid"),
        re_gh_misc: Regex::new(r"(?-u:\b)gh[ousr]_[A-Za-z0-9]{20,}(?-u:\b)")
            .expect("invariant: static regex is valid"),
        re_bot_token: Regex::new(r"(^|[^0-9])(\d{7,12}:[A-Za-z0-9_-]{34,36})")
            .expect("invariant: static regex is valid"),
        re_sk_ant: Regex::new(r"(?-u:\b)sk-ant-[A-Za-z0-9_-]{20,}")
            .expect("invariant: static regex is valid"),
        re_sk_or: Regex::new(r"(?-u:\b)sk-or-v1-[A-Za-z0-9]{64}(?-u:\b)")
            .expect("invariant: static regex is valid"),
        re_sk_general: Regex::new(r"(?-u:\b)sk-[A-Za-z0-9_-]{20,}")
            .expect("invariant: static regex is valid"),
        re_aiza: Regex::new(r"(?-u:\b)AIza[0-9A-Za-z_-]{30,40}")
            .expect("invariant: static regex is valid"),
        re_tvly: Regex::new(r"(?-u:\b)tvly-[A-Za-z0-9_-]{16,}")
            .expect("invariant: static regex is valid"),
        re_hf: Regex::new(r"(?-u:\b)hf_[A-Za-z0-9]{20,}(?-u:\b)")
            .expect("invariant: static regex is valid"),
        re_gsk: Regex::new(r"(?-u:\b)gsk_[A-Za-z0-9]{20,}(?-u:\b)")
            .expect("invariant: static regex is valid"),
        re_priv_key: Regex::new(
            r"(?s)-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----",
        )
        .expect("invariant: static regex is valid"),
        re_env_assign: Regex::new(
            r#"(?i)(?:TELEGRAM_BOT_TOKEN|TELEGRAM_API_HASH|TELEGRAM_API_ID|TELEGRAM_2FA_PASSWORD|TELEGRAM_SECRET_TOKEN|GH_TOKEN|GITHUB_TOKEN|GITHUB_PERSONAL_ACCESS_TOKEN|BOT_TOKEN|AI_API_KEY|OPENAI_API_KEY|ANTHROPIC_API_KEY|GEMINI_API_KEY|TAVILY_API_KEY|VIRUSTOTAL_API_KEY|SEARCH_PRIMARY_BEARER|BACKUP_ENCRYPTION_KEY|YOUTUBE_COOKIES_BASE64|DATABASE_URL|WEBUI_PASSWORD)\s*=\s*['"]?[^\s'"]{6,}['"]?"#,
        )
        .expect("invariant: static regex is valid"),
    })
}

/// In-process ultra-fast secret redaction for API tokens, bot tokens,
/// private keys, and config credentials. Returns `Cow::Borrowed` when no redactions occur.
pub fn redact_secrets(input: &str) -> Cow<'_, str> {
    if input.is_empty() {
        return Cow::Borrowed(input);
    }

    // Single-pass RegexSet prefilter avoids 14 sequential substring scans on clean inputs
    let matches = get_prefilter().matches(input);
    if !matches.matched_any() {
        return Cow::Borrowed(input);
    }

    let rules = get_rules();
    let mut current: Cow<'_, str> = Cow::Borrowed(input);

    #[inline]
    fn apply_regex(current: &mut Cow<'_, str>, re: &Regex, rep: &str) {
        if let Cow::Owned(replaced) = re.replace_all(current.as_ref(), rep) {
            *current = Cow::Owned(replaced);
        }
    }

    if matches.matched(IDX_GHP) {
        apply_regex(&mut current, &rules.re_ghp, "[REDACTED_GITHUB_TOKEN]");
    }
    if matches.matched(IDX_GH_PAT) {
        apply_regex(&mut current, &rules.re_gh_pat, "[REDACTED_GITHUB_TOKEN]");
    }
    if matches.matched(IDX_GH_MISC) {
        apply_regex(&mut current, &rules.re_gh_misc, "[REDACTED_GITHUB_TOKEN]");
    }
    if matches.matched(IDX_COLON) {
        apply_regex(
            &mut current,
            &rules.re_bot_token,
            "${1}[REDACTED_TELEGRAM_BOT_TOKEN]",
        );
    }
    if matches.matched(IDX_SK) {
        if current.contains("sk-ant-") {
            apply_regex(&mut current, &rules.re_sk_ant, "[REDACTED_AI_API_KEY]");
        }
        if current.contains("sk-or-v1-") {
            apply_regex(&mut current, &rules.re_sk_or, "[REDACTED_AI_API_KEY]");
        }
        if current.contains("sk-") {
            apply_regex(&mut current, &rules.re_sk_general, "[REDACTED_AI_API_KEY]");
        }
    }
    if matches.matched(IDX_AIZA) {
        apply_regex(&mut current, &rules.re_aiza, "[REDACTED_GEMINI_API_KEY]");
    }
    if matches.matched(IDX_TVLY) {
        apply_regex(&mut current, &rules.re_tvly, "[REDACTED_TAVILY_API_KEY]");
    }
    if matches.matched(IDX_HF) {
        apply_regex(&mut current, &rules.re_hf, "[REDACTED_HF_TOKEN]");
    }
    if matches.matched(IDX_GSK) {
        apply_regex(&mut current, &rules.re_gsk, "[REDACTED_GROQ_KEY]");
    }
    if matches.matched(IDX_PRIV) {
        apply_regex(&mut current, &rules.re_priv_key, "[REDACTED_PRIVATE_KEY]");
    }
    if matches.matched(IDX_EQ) {
        apply_regex(
            &mut current,
            &rules.re_env_assign,
            "[REDACTED_CONFIG_SECRET]",
        );
    }

    current
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_redact_github_tokens() {
        let text = "Token ghp_1234567890abcdefghijklmnopqrstuvwxyz1234 and github_pat_11A2B3C4D5E6F7G8H9I0J1K2L3M4N5O6P7Q8R9S0T1U2V3W4X5Y6Z7a8b9c0d1e2f3g4h5i6j7k8l9m0";
        let redacted = redact_secrets(text);
        assert_eq!(
            redacted.as_ref(),
            "Token [REDACTED_GITHUB_TOKEN] and [REDACTED_GITHUB_TOKEN]"
        );

        // Standalone github_pat_ without any ghp_ in the input
        let pat_only = "My secret token is github_pat_11A2B3C4D5E6F7G8H9I0J1K2L3M4N5O6P7Q8R9S0T1U2V3W4X5Y6Z7a8b9c0d1e2f3g4h5i6j7k8l9m0 for access";
        assert_eq!(
            redact_secrets(pat_only).as_ref(),
            "My secret token is [REDACTED_GITHUB_TOKEN] for access"
        );
    }

    #[test]
    fn test_redact_telegram_bot_tokens() {
        let url = "https://api.telegram.org/bot1234567890:AAH_testTokenForUnitTestOnly1234567/sendMessage";
        let redacted = redact_secrets(url);
        assert_eq!(
            redacted.as_ref(),
            "https://api.telegram.org/bot[REDACTED_TELEGRAM_BOT_TOKEN]/sendMessage"
        );

        let plain = "1234567890:AAH_testTokenForUnitTestOnly1234567";
        assert_eq!(
            redact_secrets(plain).as_ref(),
            "[REDACTED_TELEGRAM_BOT_TOKEN]"
        );
    }

    #[test]
    fn test_redact_ai_api_keys() {
        let text = "Anthropic: sk-ant-api03-abcdefghijklmnopqrstuvwxyz123456789, OpenAI: sk-1234567890abcdefghijklmnopqrstuvwxyz";
        let redacted = redact_secrets(text);
        assert_eq!(
            redacted.as_ref(),
            "Anthropic: [REDACTED_AI_API_KEY], OpenAI: [REDACTED_AI_API_KEY]"
        );
    }

    #[test]
    fn test_redact_gemini_and_others() {
        let text =
            "Gemini: AIzaSyD1234567890abcdefghijklmnopqrstuv, Tavily: tvly-1234567890abcdef1234";
        let redacted = redact_secrets(text);
        assert_eq!(
            redacted.as_ref(),
            "Gemini: [REDACTED_GEMINI_API_KEY], Tavily: [REDACTED_TAVILY_API_KEY]"
        );
    }

    #[test]
    fn test_redact_private_key() {
        let text =
            "-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEA...\n-----END RSA PRIVATE KEY-----";
        let redacted = redact_secrets(text);
        assert_eq!(redacted.as_ref(), "[REDACTED_PRIVATE_KEY]");

        let openssh = "-----BEGIN OPENSSH PRIVATE KEY-----\nb3BlbnNzaC1rZXktdjE...\n-----END OPENSSH PRIVATE KEY-----";
        assert_eq!(redact_secrets(openssh).as_ref(), "[REDACTED_PRIVATE_KEY]");
    }

    #[test]
    fn test_redact_env_assignment() {
        let text = "export TELEGRAM_BOT_TOKEN='123456789:ABCdefGHIjklMNOpqrsTUVwxyz0123456'";
        let redacted = redact_secrets(text);
        assert_eq!(redacted.as_ref(), "export [REDACTED_CONFIG_SECRET]");
    }

    #[test]
    fn test_redact_clean_passthrough() {
        let clean = "Hello, world! This is a standard user query without sensitive tokens.";
        let res = redact_secrets(clean);
        assert!(matches!(res, Cow::Borrowed(_)));
        assert_eq!(res.as_ref(), clean);
    }

    #[test]
    fn test_redact_tokens_adjacent_to_persian_unicode() {
        let ghp = "توکنghp_1234567890abcdefghijklmnopqrstuvwxyz1234اینجاست";
        assert_eq!(
            redact_secrets(ghp).as_ref(),
            "توکن[REDACTED_GITHUB_TOKEN]اینجاست"
        );

        let sk = "کلیدsk-1234567890abcdefghijklmnopqrstuvwxyzاست";
        assert_eq!(redact_secrets(sk).as_ref(), "کلید[REDACTED_AI_API_KEY]است");

        let aiza = "جمینیAIzaSyD1234567890abcdefghijklmnopqrstuvفعال";
        assert_eq!(
            redact_secrets(aiza).as_ref(),
            "جمینی[REDACTED_GEMINI_API_KEY]فعال"
        );
    }
}
