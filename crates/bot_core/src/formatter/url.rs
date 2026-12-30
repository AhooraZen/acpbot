use regex::{Captures, Regex};
use reqwest::Url;
use std::borrow::Cow;
use std::sync::LazyLock;

const BUTTON_URL_MAX_LEN: usize = 2048;
pub(crate) const MAX_TELEGRAM_COPY_TEXT_LENGTH: usize = 256;

const NON_IMAGE_EXTENSIONS: &[&str] = &[
    "html", "htm", "php", "jsp", "asp", "aspx", "pdf", "mp4", "mov", "avi", "mkv", "webm", "mp3",
    "wav", "ogg", "flac", "m4a", "zip", "tar", "gz", "7z", "rar", "bz2", "xz", "exe", "dmg", "pkg",
    "deb", "rpm", "apk", "iso", "json", "xml", "txt", "csv", "tsv", "doc", "docx", "xls", "xlsx",
    "ppt", "pptx",
];

const IMAGE_EXTENSIONS: &[&str] = &["jpg", "jpeg", "png", "webp", "gif", "bmp", "svg", "ico"];

static DANGEROUS_SCHEME_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?i)^(?:javascript|file|data|vbscript|about|blob):").unwrap());

static HAS_SCHEME_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(
        r"(?i)^(?:[a-z][a-z0-9+.-]*://|(?:javascript|file|data|vbscript|about|blob|mailto|tel):)",
    )
    .unwrap()
});

static BARE_DOMAIN_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i)^(?:www\.|[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,}(?::\d+)?(?:/.*)?$")
        .unwrap()
});

static LOCALHOST_BARE_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?i)^(?:localhost|127\.0\.0\.1)(?::\d+)?(?:/.*)?$").unwrap());

static STRICT_TG_BUTTON_URI_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(
        r"(?i)^tg://(?:resolve\?domain=[a-z0-9_]{3,}(?:&[a-z0-9_]+=[a-z0-9_.-]+)*|join\?invite=[a-z0-9_-]+|addstickers\?set=[a-z0-9_]+|openmessage\?user_id=\d+&message_id=\d+)$",
    )
    .unwrap()
});

#[inline]
fn contains_ascii_ci(haystack: &str, needle: &str) -> bool {
    let n = needle.as_bytes();
    if n.is_empty() {
        return true;
    }
    haystack
        .as_bytes()
        .windows(n.len())
        .any(|w| w.eq_ignore_ascii_case(n))
}

static TG_BUTTON_ROW_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?is)<tg-button-row\b[^>]*>.*?</tg-button-row>").unwrap());

static EMPTY_TG_BUTTON_ROW_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?is)<tg-button-row\b[^>]*>\s*</tg-button-row>").unwrap());

static TG_BUTTON_PAIR_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?is)<tg-button(?:\s[^>]*)?>.*?</tg-button>").unwrap());

static TG_BUTTON_DANGLING_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?i)</?tg-button(?:-row)?\b[^>]*>").unwrap());

static TG_BUTTON_SELF_CLOSING_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?i)<tg-button(?:\s[^>]*)?/\s*>").unwrap());

static TG_BUTTON_EMPTY_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?is)<tg-button(?:\s[^>]*)?>\s*</tg-button>").unwrap());

static TG_BUTTON_OPEN_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?i)<tg-button((?:\s[^>]*)?)>").unwrap());

static TG_BUTTON_FULL_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?is)<tg-button((?:\s[^>]*)?)>(.*?)</tg-button>").unwrap());

static DISABLED_WORD_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?i)\bdisabled\b").unwrap());

static MULTI_NEWLINE_RE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"\n{3,}").unwrap());

static TG_MEDIA_URI_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?i)^tg://(?:photo|video|audio|document|animation)\?").unwrap());

static TLD_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?i)^(?:[a-z]{2,}|xn--[a-z0-9-]+)$").unwrap());

static HOST_LABEL_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?i)^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$").unwrap());

static IPV4_CANDIDATE_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^\d+(?:\.\d+){3}$").unwrap());

static EMOJI_ID_RE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^\d{5,25}$").unwrap());

pub(crate) fn escape_html(s: &str) -> String {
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

pub(crate) fn escape_html_attr(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    let mut chars = s.chars().peekable();
    while let Some(ch) = chars.next() {
        match ch {
            '&' => out.push_str("&amp;"),
            '"' => out.push_str("&quot;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            '\r' => {
                if chars.peek() == Some(&'\n') {
                    chars.next();
                }
                out.push_str("&#10;");
            }
            '\n' => out.push_str("&#10;"),
            _ => out.push(ch),
        }
    }
    out
}

pub(crate) fn decode_html_entities_loop(input: &str) -> String {
    let mut prev = input.to_string();
    for _ in 0..3 {
        let next = decode_html_entities_once(&prev);
        if next == prev {
            break;
        }
        prev = next;
    }
    prev
}

fn decode_html_entities_once(input: &str) -> String {
    if !input.contains('&') {
        return input.to_string();
    }
    let bytes = input.as_bytes();
    let mut out = String::with_capacity(input.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'&' {
            let rest = &input[i..];
            if let Some((replacement, len)) = match_html_entity(rest) {
                out.push(replacement);
                i += len;
                continue;
            }
        }
        let ch = input[i..].chars().next().unwrap_or('\0');
        out.push(ch);
        i += ch.len_utf8();
    }
    out
}

fn match_html_entity(s: &str) -> Option<(char, usize)> {
    const ENTITIES: &[(&str, char)] = &[
        ("&amp;", '&'),
        ("&quot;", '"'),
        ("&apos;", '\''),
        ("&lt;", '<'),
        ("&gt;", '>'),
    ];
    for &(pat, ch) in ENTITIES {
        if s.as_bytes()
            .get(..pat.len())
            .is_some_and(|b| b.eq_ignore_ascii_case(pat.as_bytes()))
        {
            return Some((ch, pat.len()));
        }
    }
    let bytes = s.as_bytes();
    if bytes.len() >= 4 && bytes[0] == b'&' && bytes[1] == b'#' {
        let (is_hex, start) = if bytes[2] == b'x' || bytes[2] == b'X' {
            (true, 3)
        } else {
            (false, 2)
        };
        let max_digits = if is_hex { 6 } else { 7 };
        let limit = (start + max_digits + 1).min(bytes.len());
        let mut end = start;
        while end < limit {
            let b = bytes[end];
            if b == b';' {
                break;
            }
            let valid = if is_hex {
                b.is_ascii_hexdigit()
            } else {
                b.is_ascii_digit()
            };
            if !valid {
                return None;
            }
            end += 1;
        }
        if end > start && end < bytes.len() && bytes[end] == b';' {
            let digits = &s[start..end];
            let radix = if is_hex { 16 } else { 10 };
            if let Ok(code) = u32::from_str_radix(digits, radix) {
                if code >= 1 {
                    if let Some(ch) = char::from_u32(code) {
                        return Some((ch, end + 1));
                    }
                }
            }
        }
    }
    None
}

fn is_invisible_unicode(ch: char) -> bool {
    // Preserve U+200C (ZWNJ), which is semantically required in Persian URLs/slugs (e.g., fa.wikipedia.org).
    matches!(
        ch,
        '\u{200B}' | '\u{200D}'..='\u{200F}' | '\u{202A}'..='\u{202E}' | '\u{2060}' | '\u{FEFF}'
    )
}

fn strip_invisible_unicode(s: &str) -> String {
    s.chars().filter(|&c| !is_invisible_unicode(c)).collect()
}

fn has_control_char(s: &str) -> bool {
    s.chars().any(|c| {
        let code = c as u32;
        code <= 0x1F || code == 0x7F
    })
}

fn has_forbidden_button_chars(s: &str) -> bool {
    s.chars()
        .any(|c| matches!(c, '<' | '>' | '{' | '}' | '[' | ']'))
}

fn parse_decimal_octet(part: &str) -> Option<u16> {
    if part.is_empty() || (part.len() > 1 && part.starts_with('0')) {
        return None;
    }
    part.parse::<u16>().ok()
}

fn is_private_or_reserved_ipv4(host: &str) -> bool {
    let mut parts = host.split('.');
    let (Some(pa), Some(pb), Some(pc), Some(pd)) =
        (parts.next(), parts.next(), parts.next(), parts.next())
    else {
        return false;
    };
    if parts.next().is_some() {
        return false;
    }
    // Reject leading-zero octal forms (e.g., 0177.0.0.1) as reserved/unsafe.
    let (Some(a), Some(b), Some(c), Some(d)) = (
        parse_decimal_octet(pa),
        parse_decimal_octet(pb),
        parse_decimal_octet(pc),
        parse_decimal_octet(pd),
    ) else {
        return true;
    };
    if a > 255 || b > 255 || c > 255 || d > 255 {
        return true;
    }
    a == 0
        || a == 10
        || a == 127
        || (a == 100 && (64..=127).contains(&b))
        || (a == 169 && b == 254)
        || (a == 172 && (16..=31).contains(&b))
        || (a == 192 && b == 168)
        || a >= 224
}

pub fn is_valid_public_http_hostname(hostname: &str) -> bool {
    let host = hostname.trim().to_ascii_lowercase();
    if host.is_empty()
        || host == "localhost"
        || host.ends_with(".localhost")
        || host.ends_with(".local")
        || host.ends_with(".internal")
    {
        return false;
    }
    if host.starts_with('.') || host.ends_with('.') || host.contains("..") || !host.contains('.') {
        return false;
    }
    // Reject IPv6 literals (including loopback ::1, ULA fc00::/7, link-local fe80::/10)
    if host.contains(':') || host.starts_with('[') || host.ends_with(']') {
        return false;
    }
    if IPV4_CANDIDATE_RE.is_match(&host) {
        return !is_private_or_reserved_ipv4(&host);
    }
    let mut labels = host.split('.');
    let Some(tld) = labels.next_back() else {
        return false;
    };
    if !TLD_RE.is_match(tld) {
        return false;
    }
    labels.all(|label| HOST_LABEL_RE.is_match(label))
}

pub fn is_likely_image_url(url: &str) -> bool {
    let trimmed = url.trim();
    if trimmed.is_empty() {
        return false;
    }
    if trimmed.starts_with("//") {
        return false;
    }
    if trimmed.starts_with('/') {
        let path = trimmed.split(['?', '#']).next().unwrap_or(trimmed);
        if let Some(dot_idx) = path.rfind('.') {
            let ext = path[dot_idx + 1..].to_ascii_lowercase();
            if NON_IMAGE_EXTENSIONS.contains(&ext.as_str()) {
                return false;
            }
            return IMAGE_EXTENSIONS.contains(&ext.as_str());
        }
        return false;
    }
    if !starts_with_http_scheme(trimmed) {
        return false;
    }
    let Ok(parsed) = Url::parse(trimmed) else {
        return false;
    };
    let Some(host) = parsed.host_str() else {
        return false;
    };
    if !is_valid_public_http_hostname(host) {
        return false;
    }
    let pathname = parsed.path().to_ascii_lowercase();
    if let Some(dot_idx) = pathname.rfind('.') {
        let ext = &pathname[dot_idx + 1..];
        if NON_IMAGE_EXTENSIONS.contains(&ext) {
            return false;
        }
    }
    true
}

fn starts_with_http_scheme(s: &str) -> bool {
    s.as_bytes()
        .get(..7)
        .is_some_and(|b| b.eq_ignore_ascii_case(b"http://"))
        || s.as_bytes()
            .get(..8)
            .is_some_and(|b| b.eq_ignore_ascii_case(b"https://"))
}

fn starts_with_scheme_ci(s: &str, prefix: &str) -> bool {
    s.as_bytes()
        .get(..prefix.len())
        .is_some_and(|b| b.eq_ignore_ascii_case(prefix.as_bytes()))
}

pub fn sanitize_url(raw_url: &str) -> Option<String> {
    let decoded = decode_html_entities_loop(raw_url);
    let cleaned = strip_invisible_unicode(&decoded);
    let trimmed = cleaned.trim();
    if trimmed.is_empty() {
        return None;
    }
    if DANGEROUS_SCHEME_RE.is_match(trimmed) {
        return None;
    }

    let candidate: Cow<'_, str> = if HAS_SCHEME_RE.is_match(trimmed) {
        Cow::Borrowed(trimmed)
    } else if BARE_DOMAIN_RE.is_match(trimmed) || LOCALHOST_BARE_RE.is_match(trimmed) {
        Cow::Owned(format!("https://{trimmed}"))
    } else {
        return None;
    };

    if starts_with_scheme_ci(&candidate, "tg://") || starts_with_scheme_ci(&candidate, "ton://") {
        if has_control_char(&candidate)
            || has_forbidden_button_chars(&candidate)
            || candidate.contains('"')
            || candidate.chars().any(char::is_whitespace)
        {
            return None;
        }
        return Some(candidate.into_owned());
    }

    if !starts_with_http_scheme(&candidate) {
        return None;
    }

    let parsed = Url::parse(&candidate).ok()?;
    let host = parsed.host_str()?;
    if host.is_empty() || (!host.contains('.') && host != "localhost") {
        return None;
    }
    let href = parsed.as_str();
    if parsed.path() == "/"
        && parsed.query().is_none()
        && parsed.fragment().is_none()
        && !candidate.ends_with('/')
        && href.ends_with('/')
    {
        return Some(href[..href.len() - 1].to_string());
    }
    Some(parsed.into())
}

pub fn sanitize_button_url(raw_url: &str) -> Option<String> {
    let decoded = decode_html_entities_loop(raw_url);
    let cleaned = strip_invisible_unicode(&decoded);
    let unescaped = cleaned.trim();
    if unescaped.is_empty() || unescaped.len() > BUTTON_URL_MAX_LEN {
        return None;
    }
    if has_control_char(unescaped) || has_forbidden_button_chars(unescaped) {
        return None;
    }
    if starts_with_scheme_ci(unescaped, "ton://") {
        return None;
    }
    if starts_with_scheme_ci(unescaped, "tg://") {
        return if STRICT_TG_BUTTON_URI_RE.is_match(unescaped) {
            Some(unescaped.to_string())
        } else {
            None
        };
    }

    let normalized = sanitize_url(unescaped)?;
    if normalized.len() > BUTTON_URL_MAX_LEN || !starts_with_http_scheme(&normalized) {
        return None;
    }

    let parsed = Url::parse(&normalized).ok()?;
    if parsed.scheme() != "http" && parsed.scheme() != "https" {
        return None;
    }
    if !parsed.username().is_empty() || parsed.password().is_some() {
        return None;
    }
    if parsed.port() == Some(0) {
        return None;
    }
    let host = parsed.host_str()?;
    if !is_valid_public_http_hostname(host) {
        return None;
    }
    let canonical = parsed.as_str();
    if canonical.len() > BUTTON_URL_MAX_LEN {
        return None;
    }
    if has_control_char(canonical)
        || has_forbidden_button_chars(canonical)
        || canonical.chars().any(char::is_whitespace)
    {
        return None;
    }
    Some(canonical.to_string())
}

pub fn read_tag_attr(attrs: &str, name: &str) -> Option<String> {
    let bytes = attrs.as_bytes();
    let len = bytes.len();
    let mut i = 0;

    while i < len {
        while i < len && bytes[i].is_ascii_whitespace() {
            i += 1;
        }
        if i >= len {
            break;
        }
        let name_start = i;
        while i < len
            && !bytes[i].is_ascii_whitespace()
            && bytes[i] != b'='
            && bytes[i] != b'/'
            && bytes[i] != b'>'
        {
            i += 1;
        }
        let attr_name = &attrs[name_start..i];
        while i < len && bytes[i].is_ascii_whitespace() {
            i += 1;
        }
        if i < len && bytes[i] == b'=' {
            i += 1;
            while i < len && bytes[i].is_ascii_whitespace() {
                i += 1;
            }
            if i >= len {
                break;
            }
            let val = if bytes[i] == b'"' || bytes[i] == b'\'' {
                let quote = bytes[i];
                i += 1;
                let val_start = i;
                while i < len && bytes[i] != quote {
                    i += 1;
                }
                let slice = &attrs[val_start..i];
                if i < len {
                    i += 1;
                }
                slice
            } else {
                let val_start = i;
                while i < len
                    && !bytes[i].is_ascii_whitespace()
                    && !matches!(bytes[i], b'"' | b'\'' | b'=' | b'<' | b'>' | b'`')
                {
                    i += 1;
                }
                &attrs[val_start..i]
            };
            if !attr_name.is_empty() && attr_name.eq_ignore_ascii_case(name) {
                return Some(val.to_string());
            }
        } else if i < len && (bytes[i] == b'/' || bytes[i] == b'>') {
            i += 1;
        }
    }
    None
}

fn strip_tag_attr(attrs: &str, name: &str) -> String {
    let bytes = attrs.as_bytes();
    let len = bytes.len();
    let mut out = String::with_capacity(len);
    let mut i = 0;

    while i < len {
        let ws_start = i;
        while i < len && bytes[i].is_ascii_whitespace() {
            i += 1;
        }
        if i >= len {
            out.push_str(&attrs[ws_start..]);
            break;
        }
        let name_start = i;
        while i < len
            && !bytes[i].is_ascii_whitespace()
            && bytes[i] != b'='
            && bytes[i] != b'/'
            && bytes[i] != b'>'
        {
            i += 1;
        }
        let attr_name = &attrs[name_start..i];
        let after_name = i;
        while i < len && bytes[i].is_ascii_whitespace() {
            i += 1;
        }
        let token_end = if i < len && bytes[i] == b'=' {
            i += 1;
            while i < len && bytes[i].is_ascii_whitespace() {
                i += 1;
            }
            if i < len && (bytes[i] == b'"' || bytes[i] == b'\'') {
                let quote = bytes[i];
                i += 1;
                while i < len && bytes[i] != quote {
                    i += 1;
                }
                if i < len {
                    i += 1;
                }
            } else {
                while i < len
                    && !bytes[i].is_ascii_whitespace()
                    && !matches!(bytes[i], b'"' | b'\'' | b'=' | b'<' | b'>' | b'`')
                {
                    i += 1;
                }
            }
            i
        } else if after_name == name_start && i < len && (bytes[i] == b'/' || bytes[i] == b'>') {
            i += 1;
            i
        } else {
            i = after_name;
            after_name
        };

        if !attr_name.is_empty() && attr_name.eq_ignore_ascii_case(name) {
            continue;
        }
        out.push_str(&attrs[ws_start..token_end]);
    }
    out
}

fn rename_tag_attr(attrs: &str, from: &str, to: &str) -> String {
    let bytes = attrs.as_bytes();
    let len = bytes.len();
    let mut out = String::with_capacity(len);
    let mut i = 0;

    while i < len {
        let ws_start = i;
        while i < len && bytes[i].is_ascii_whitespace() {
            i += 1;
        }
        if i >= len {
            out.push_str(&attrs[ws_start..]);
            break;
        }
        let name_start = i;
        while i < len
            && !bytes[i].is_ascii_whitespace()
            && bytes[i] != b'='
            && bytes[i] != b'/'
            && bytes[i] != b'>'
        {
            i += 1;
        }
        let attr_name = &attrs[name_start..i];
        let after_name = i;
        while i < len && bytes[i].is_ascii_whitespace() {
            i += 1;
        }
        let token_end = if i < len && bytes[i] == b'=' {
            i += 1;
            while i < len && bytes[i].is_ascii_whitespace() {
                i += 1;
            }
            if i < len && (bytes[i] == b'"' || bytes[i] == b'\'') {
                let quote = bytes[i];
                i += 1;
                while i < len && bytes[i] != quote {
                    i += 1;
                }
                if i < len {
                    i += 1;
                }
            } else {
                while i < len
                    && !bytes[i].is_ascii_whitespace()
                    && !matches!(bytes[i], b'"' | b'\'' | b'=' | b'<' | b'>' | b'`')
                {
                    i += 1;
                }
            }
            i
        } else if after_name == name_start && i < len && (bytes[i] == b'/' || bytes[i] == b'>') {
            i += 1;
            i
        } else {
            i = after_name;
            after_name
        };

        if !attr_name.is_empty() && attr_name.eq_ignore_ascii_case(from) {
            out.push_str(&attrs[ws_start..name_start]);
            out.push_str(to);
            out.push_str(&attrs[after_name..token_end]);
        } else {
            out.push_str(&attrs[ws_start..token_end]);
        }
    }
    out
}

fn build_canonical_style_and_emoji(attrs: &str, allow_link_style: bool) -> String {
    let style_val = read_tag_attr(attrs, "style")
        .unwrap_or_default()
        .trim()
        .to_ascii_lowercase();
    let style_allowed = match style_val.as_str() {
        "primary" | "success" | "danger" => true,
        "link" => allow_link_style,
        _ => false,
    };
    let style_part = if style_allowed {
        format!(r#" style="{style_val}""#)
    } else {
        String::new()
    };

    let raw_emoji = read_tag_attr(attrs, "icon-custom-emoji-id")
        .or_else(|| read_tag_attr(attrs, "icon_custom_emoji_id"))
        .unwrap_or_default();
    let raw_emoji = raw_emoji.trim();
    let emoji_part = if EMOJI_ID_RE.is_match(raw_emoji) {
        format!(r#" icon-custom-emoji-id="{raw_emoji}""#)
    } else {
        String::new()
    };

    format!("{style_part}{emoji_part}")
}

fn demote_tg_button_to_disabled(attrs: &str) -> String {
    format!(
        r#"<tg-button type="disabled"{}>"#,
        build_canonical_style_and_emoji(attrs, false)
    )
}

/// Stashes CommonMark fenced code blocks (```` ``` ````+ / `~~~`+) and multi-backtick inline
/// code spans in O(n) time so button/link sanitizers never touch code examples.
fn stash_code_blocks(markdown: &str) -> (Cow<'_, str>, Vec<String>) {
    let has_tick = markdown.contains('`');
    let has_tilde = markdown.contains("~~~");
    if !has_tick && !has_tilde {
        return (Cow::Borrowed(markdown), Vec::new());
    }

    let bytes = markdown.as_bytes();
    let len = bytes.len();
    let mut out = String::new();
    let mut blocks = Vec::new();
    let mut last_copy = 0usize;
    let mut i = 0usize;

    while i < len {
        let at_line_start = i == 0 || bytes[i - 1] == b'\n';
        if at_line_start {
            let mut ws = i;
            while ws < len && ws - i < 3 && bytes[ws] == b' ' {
                ws += 1;
            }
            if ws + 2 < len && (bytes[ws] == b'`' || bytes[ws] == b'~') {
                let fence_ch = bytes[ws];
                let mut fence_len = 0usize;
                while ws + fence_len < len && bytes[ws + fence_len] == fence_ch {
                    fence_len += 1;
                }
                if fence_len >= 3 {
                    let info_end = bytes[ws + fence_len..]
                        .iter()
                        .position(|&b| b == b'\n')
                        .map_or(len, |p| ws + fence_len + p);
                    let valid_open =
                        fence_ch == b'~' || !bytes[ws + fence_len..info_end].contains(&b'`');
                    if valid_open {
                        let mut scan = if info_end < len { info_end + 1 } else { len };
                        let mut close_end = len;
                        while scan < len {
                            let line_nl = bytes[scan..]
                                .iter()
                                .position(|&b| b == b'\n')
                                .map_or(len, |p| scan + p);
                            let mut cws = scan;
                            while cws < line_nl && cws - scan < 3 && bytes[cws] == b' ' {
                                cws += 1;
                            }
                            let mut clen = 0usize;
                            while cws + clen < line_nl && bytes[cws + clen] == fence_ch {
                                clen += 1;
                            }
                            if clen >= fence_len
                                && bytes[cws + clen..line_nl]
                                    .iter()
                                    .all(|&b| b == b' ' || b == b'\t' || b == b'\r')
                            {
                                close_end = if line_nl < len { line_nl + 1 } else { len };
                                break;
                            }
                            scan = if line_nl < len { line_nl + 1 } else { len };
                        }
                        if out.is_empty() {
                            out.reserve(len);
                        }
                        out.push_str(&markdown[last_copy..i]);
                        let idx = blocks.len();
                        blocks.push(markdown[i..close_end].to_string());
                        out.push_str(&format!("\u{E000}UCODE{idx}\u{E001}"));
                        i = close_end;
                        last_copy = close_end;
                        continue;
                    }
                }
            }
        }

        if has_tick && bytes[i] == b'`' {
            let mut k = 0usize;
            while i + k < len && bytes[i + k] == b'`' {
                k += 1;
            }
            let line_end = bytes[i + k..]
                .iter()
                .position(|&b| b == b'\n' || b == b'\r')
                .map_or(len, |p| i + k + p);
            let mut pos = i + k;
            let mut close_end = None;
            while pos < line_end {
                if bytes[pos] == b'`' {
                    let mut m = 0usize;
                    while pos + m < line_end && bytes[pos + m] == b'`' {
                        m += 1;
                    }
                    if m == k {
                        close_end = Some(pos + m);
                        break;
                    }
                    pos += m;
                } else {
                    pos += 1;
                }
            }
            if let Some(end) = close_end {
                if end > i + 2 * k {
                    if out.is_empty() {
                        out.reserve(len);
                    }
                    out.push_str(&markdown[last_copy..i]);
                    let idx = blocks.len();
                    blocks.push(markdown[i..end].to_string());
                    out.push_str(&format!("\u{E000}UCODE{idx}\u{E001}"));
                    i = end;
                    last_copy = end;
                    continue;
                }
            }
            i += k;
            continue;
        }
        i += 1;
    }

    if blocks.is_empty() {
        return (Cow::Borrowed(markdown), blocks);
    }
    out.push_str(&markdown[last_copy..]);
    (Cow::Owned(out), blocks)
}

fn restore_code_blocks(mut text: String, blocks: &[String]) -> String {
    if blocks.is_empty() || !text.contains('\u{E000}') {
        return text;
    }
    for (i, block) in blocks.iter().enumerate().rev() {
        let ph = format!("\u{E000}UCODE{i}\u{E001}");
        if text.contains(&ph) {
            text = text.replace(&ph, block);
        }
    }
    text
}

pub fn strip_rich_buttons(markdown: &str) -> String {
    if markdown.is_empty() {
        return String::new();
    }
    if !contains_ascii_ci(markdown, "<tg-button") {
        return markdown.trim().to_string();
    }
    let (stashed_cow, blocks) = stash_code_blocks(markdown);
    if !contains_ascii_ci(stashed_cow.as_ref(), "<tg-button") {
        return markdown.trim().to_string();
    }
    let mut stashed = stashed_cow.into_owned();
    stashed = TG_BUTTON_ROW_RE.replace_all(&stashed, "").into_owned();
    stashed = TG_BUTTON_PAIR_RE.replace_all(&stashed, "").into_owned();
    stashed = TG_BUTTON_DANGLING_RE.replace_all(&stashed, "").into_owned();
    stashed = MULTI_NEWLINE_RE.replace_all(&stashed, "\n\n").into_owned();
    restore_code_blocks(stashed, &blocks).trim().to_string()
}

/// Linear-time O(n) scanner for Markdown links `[text](url)` and images `![alt](url)`.
/// Supports single-level balanced parentheses inside URLs (e.g. Wikipedia links)
/// and spaces inside URLs (without crossing `[`).
fn transform_markdown_links<F>(input: &str, mut f: F) -> String
where
    F: FnMut(bool, &str, &str) -> Option<String>,
{
    let bytes = input.as_bytes();
    let len = bytes.len();
    let mut out = String::with_capacity(len);
    let mut i = 0;

    while i < len {
        let is_image = bytes[i] == b'!' && i + 1 < len && bytes[i + 1] == b'[';
        let bracket_start = if is_image {
            i + 1
        } else if bytes[i] == b'[' {
            i
        } else {
            let ch = input[i..].chars().next().unwrap_or('\0');
            out.push(ch);
            i += ch.len_utf8();
            continue;
        };

        // Find matching `]`, resetting start if another `[` appears before `]`
        let mut scan = bracket_start + 1;
        let mut close_bracket_opt = None;
        let mut restart_at = None;
        while scan < len {
            if bytes[scan] == b'[' {
                restart_at = Some(scan);
                break;
            }
            if bytes[scan] == b']' {
                close_bracket_opt = Some(scan);
                break;
            }
            scan += 1;
        }
        if let Some(next_bracket) = restart_at {
            out.push_str(&input[i..next_bracket]);
            i = next_bracket;
            continue;
        }
        let Some(close_bracket) = close_bracket_opt else {
            out.push_str(&input[i..]);
            break;
        };

        if close_bracket + 1 < len && bytes[close_bracket + 1] == b'(' {
            let url_start = close_bracket + 2;
            if let Some(url_end) = scan_markdown_link_url(input, url_start) {
                let text = &input[bracket_start + 1..close_bracket];
                let raw_url = &input[url_start..url_end];
                if let Some(replacement) = f(is_image, text, raw_url) {
                    out.push_str(&replacement);
                    i = url_end + 1;
                    continue;
                }
            }
        }

        let ch = input[i..].chars().next().unwrap_or('\0');
        out.push(ch);
        i += ch.len_utf8();
    }

    out
}

fn scan_markdown_link_url(input: &str, start: usize) -> Option<usize> {
    const MAX_PAREN_DEPTH: usize = 4;
    let bytes = input.as_bytes();
    let len = bytes.len();
    let mut i = start;
    let mut paren_depth: usize = 0;

    while i < len {
        match bytes[i] {
            b')' => {
                if paren_depth == 0 {
                    return Some(i);
                }
                paren_depth -= 1;
                i += 1;
            }
            b'(' => {
                if paren_depth >= MAX_PAREN_DEPTH {
                    return None;
                }
                paren_depth += 1;
                i += 1;
            }
            b'\n' | b'\r' => return None,
            b if b.is_ascii_whitespace() => {
                if paren_depth > 0 {
                    return None;
                }
                if i + 1 < len && bytes[i + 1] == b'[' {
                    return None;
                }
                i += 1;
            }
            _ => {
                i += 1;
            }
        }
    }
    None
}

fn strip_markdown_link_title(raw_url: &str) -> &str {
    let trimmed = raw_url.trim();
    let bytes = trimmed.as_bytes();
    let Some(&quote) = bytes.last() else {
        return trimmed;
    };
    if quote != b'"' && quote != b'\'' {
        return trimmed;
    }
    let inner = &trimmed[..trimmed.len() - 1];
    if let Some(open_idx) = inner.rfind(quote as char) {
        let before = &inner[..open_idx];
        if before.bytes().last().is_some_and(|b| b.is_ascii_whitespace()) {
            let url_part = before.trim_end();
            if !url_part.is_empty() {
                return url_part;
            }
        }
    }
    trimmed
}

fn starts_with_media_emoji(text: &str) -> bool {
    const PREFIXES: &[&str] = &["🎵", "🎙️", "🔊", "🎥", "🎬", "📹", "📄", "📎", "📁"];
    let trimmed = text.trim();
    PREFIXES.iter().any(|p| trimmed.starts_with(p))
}

pub fn sanitize_markdown_links(markdown: &str) -> String {
    if markdown.is_empty() {
        return String::new();
    }
    let has_buttons = contains_ascii_ci(markdown, "<tg-button");
    let has_links = markdown.contains("](");
    if !has_buttons && !has_links {
        return markdown.to_string();
    }

    let (stashed_cow, blocks) = stash_code_blocks(markdown);
    let stashed_has_buttons = has_buttons && contains_ascii_ci(stashed_cow.as_ref(), "<tg-button");
    let stashed_has_links = has_links && stashed_cow.contains("](");
    if !stashed_has_buttons && !stashed_has_links {
        return markdown.to_string();
    }

    let mut stashed = stashed_cow.into_owned();

    if stashed_has_buttons {
        if let Cow::Owned(next) = TG_BUTTON_SELF_CLOSING_RE.replace_all(&stashed, "") {
            stashed = next;
        }
        if let Cow::Owned(next) = TG_BUTTON_EMPTY_RE.replace_all(&stashed, "") {
            stashed = next;
        }

        if let Cow::Owned(next) = TG_BUTTON_OPEN_RE.replace_all(&stashed, |caps: &Captures<'_>| {
            let attrs = &caps[1];
            let type_val = read_tag_attr(attrs, "type")
                .unwrap_or_default()
                .trim()
                .to_ascii_lowercase();
            let raw_url = read_tag_attr(attrs, "url")
                .or_else(|| read_tag_attr(attrs, "href"))
                .or_else(|| read_tag_attr(attrs, "link"));
            let copy_text =
                read_tag_attr(attrs, "text").or_else(|| read_tag_attr(attrs, "copy_text"));
            let callback_data =
                read_tag_attr(attrs, "data").or_else(|| read_tag_attr(attrs, "callback_data"));
            let has_disabled_flag = DISABLED_WORD_RE.is_match(attrs);

            if type_val == "disabled"
                || (type_val.is_empty()
                    && raw_url.is_none()
                    && copy_text.as_deref().unwrap_or("").is_empty()
                    && callback_data.as_deref().unwrap_or("").is_empty()
                    && has_disabled_flag)
            {
                return demote_tg_button_to_disabled(attrs);
            }

            if type_val == "callback_data" || (type_val.is_empty() && callback_data.is_some()) {
                let clean_cb = decode_html_entities_loop(callback_data.as_deref().unwrap_or(""));
                let clean_cb = clean_cb.trim();
                if clean_cb.is_empty() || clean_cb.len() > 64 {
                    return demote_tg_button_to_disabled(attrs);
                }
                return format!(
                    r#"<tg-button type="callback_data" data="{}"{}>"#,
                    escape_html_attr(clean_cb),
                    build_canonical_style_and_emoji(attrs, true)
                );
            }

            if type_val == "copy_text" || (type_val.is_empty() && copy_text.is_some()) {
                let clean_copy = decode_html_entities_loop(copy_text.as_deref().unwrap_or(""));
                let clean_copy = clean_copy.trim();
                if clean_copy.is_empty() || clean_copy.chars().count() > MAX_TELEGRAM_COPY_TEXT_LENGTH {
                    return demote_tg_button_to_disabled(attrs);
                }
                return format!(
                    r#"<tg-button type="copy_text" text="{}"{}>"#,
                    escape_html_attr(clean_copy),
                    build_canonical_style_and_emoji(attrs, false)
                );
            }

            if let Some(url) = raw_url {
                let Some(sanitized) = sanitize_button_url(&url) else {
                    return demote_tg_button_to_disabled(attrs);
                };
                return format!(
                    r#"<tg-button type="url" url="{}"{}>"#,
                    escape_html_attr(&sanitized),
                    build_canonical_style_and_emoji(attrs, false)
                );
            }

            demote_tg_button_to_disabled(attrs)
        }) {
            stashed = next;
        }

        if let Cow::Owned(next) = EMPTY_TG_BUTTON_ROW_RE.replace_all(&stashed, "") {
            stashed = next;
        }
    }

    if stashed_has_links {
        stashed = transform_markdown_links(&stashed, |is_image, text, raw_url| {
            let prefix = if is_image { "![" } else { "[" };
            let trimmed_url = strip_markdown_link_title(raw_url);

            if starts_with_scheme_ci(trimmed_url, "tg://") {
                if let Some(sanitized) = sanitize_url(trimmed_url) {
                    let norm_prefix = if TG_MEDIA_URI_RE.is_match(&sanitized) {
                        "!["
                    } else {
                        prefix
                    };
                    return Some(format!("{norm_prefix}{text}]({sanitized})"));
                }
                return if is_image {
                    let alt = text.trim();
                    if alt.is_empty() {
                        Some("🖼️".to_string())
                    } else {
                        Some(format!("🖼️ {alt}"))
                    }
                } else {
                    Some(text.to_string())
                };
            }

            if trimmed_url.starts_with('/') && (is_image || starts_with_media_emoji(text)) {
                return Some(format!("{prefix}{text}]({trimmed_url})"));
            }

            if let Some(sanitized) = sanitize_url(trimmed_url) {
                Some(format!("{prefix}{text}]({sanitized})"))
            } else if is_image {
                let alt = text.trim();
                if alt.is_empty() {
                    Some("🖼️".to_string())
                } else {
                    Some(format!("🖼️ {alt}"))
                }
            } else {
                Some(text.to_string())
            }
        });
    }

    restore_code_blocks(stashed, &blocks)
}

pub fn strip_markdown_link_urls(markdown: &str) -> String {
    if markdown.is_empty() {
        return String::new();
    }
    let has_links = markdown.contains("](");
    let has_buttons = contains_ascii_ci(markdown, "<tg-button");
    if !has_links && !has_buttons {
        return markdown.to_string();
    }

    let (stashed_cow, blocks) = stash_code_blocks(markdown);
    let stashed_has_links = has_links && stashed_cow.contains("](");
    let stashed_has_buttons = has_buttons && contains_ascii_ci(stashed_cow.as_ref(), "<tg-button");
    if !stashed_has_links && !stashed_has_buttons {
        return markdown.to_string();
    }

    let mut stashed = if stashed_has_links {
        transform_markdown_links(stashed_cow.as_ref(), |is_image, text, _raw_url| {
            if is_image {
                let alt = text.trim();
                if alt.is_empty() {
                    Some("🖼️".to_string())
                } else {
                    Some(format!("🖼️ {alt}"))
                }
            } else if !text.is_empty() {
                Some(text.to_string())
            } else {
                None
            }
        })
    } else {
        stashed_cow.into_owned()
    };

    if stashed_has_buttons {
        if let Cow::Owned(next) = TG_BUTTON_OPEN_RE.replace_all(&stashed, |caps: &Captures<'_>| {
            let attrs = &caps[1];
            let type_val = read_tag_attr(attrs, "type")
                .unwrap_or_default()
                .to_ascii_lowercase();
            let has_url_attr = read_tag_attr(attrs, "url").is_some()
                || read_tag_attr(attrs, "href").is_some()
                || read_tag_attr(attrs, "link").is_some();
            if has_url_attr || type_val == "url" {
                return demote_tg_button_to_disabled(attrs);
            }
            let is_callback = type_val == "callback_data"
                || (type_val.is_empty()
                    && (read_tag_attr(attrs, "data").is_some()
                        || read_tag_attr(attrs, "callback_data").is_some()));
            if !is_callback
                && read_tag_attr(attrs, "style")
                    .unwrap_or_default()
                    .eq_ignore_ascii_case("link")
            {
                return format!("<tg-button{}>", strip_tag_attr(attrs, "style"));
            }
            format!("<tg-button{attrs}>")
        }) {
            stashed = next;
        }
    }

    restore_code_blocks(stashed, &blocks)
}

pub fn sanitize_native_copy_buttons(text: &str) -> String {
    if !contains_ascii_ci(text, "<tg-button") {
        return text.to_string();
    }

    let (stashed_cow, blocks) = stash_code_blocks(text);
    if !contains_ascii_ci(stashed_cow.as_ref(), "<tg-button") {
        return text.to_string();
    }

    let sanitized = TG_BUTTON_FULL_RE
        .replace_all(stashed_cow.as_ref(), |caps: &Captures<'_>| {
            let attrs = &caps[1];
            let label = &caps[2];
            let normalized_attrs = rename_tag_attr(attrs, "copy_text", "text");
            if let Some(raw_copy) = read_tag_attr(&normalized_attrs, "text") {
                let unescaped = decode_html_entities_loop(&raw_copy);
                let trimmed = unescaped.trim();
                if trimmed.is_empty() || trimmed.chars().count() > MAX_TELEGRAM_COPY_TEXT_LENGTH {
                    return String::new();
                }
            }
            let raw_cb = read_tag_attr(&normalized_attrs, "data")
                .or_else(|| read_tag_attr(&normalized_attrs, "callback_data"));
            if let Some(cb) = raw_cb {
                let unescaped_cb = decode_html_entities_loop(&cb);
                let trimmed = unescaped_cb.trim();
                if trimmed.is_empty() || trimmed.len() > 64 {
                    return String::new();
                }
            }
            format!("<tg-button{normalized_attrs}>{label}</tg-button>")
        })
        .into_owned();

    let cleaned = EMPTY_TG_BUTTON_ROW_RE
        .replace_all(&sanitized, "")
        .into_owned();
    let bounded = super::rich_markdown::enforce_max_buttons_per_row(&cleaned);
    restore_code_blocks(bounded, &blocks)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn public_hostname_blocks_private_and_internal() {
        assert!(is_valid_public_http_hostname("example.com"));
        assert!(is_valid_public_http_hostname("sub.domain.co.uk"));
        assert!(is_valid_public_http_hostname("8.8.8.8"));
        assert!(is_valid_public_http_hostname("xn--bcher-kva.example"));

        assert!(!is_valid_public_http_hostname("localhost"));
        assert!(!is_valid_public_http_hostname("api.localhost"));
        assert!(!is_valid_public_http_hostname("printer.local"));
        assert!(!is_valid_public_http_hostname("db.internal"));
        assert!(!is_valid_public_http_hostname("127.0.0.1"));
        assert!(!is_valid_public_http_hostname("10.0.0.1"));
        assert!(!is_valid_public_http_hostname("172.16.5.4"));
        assert!(!is_valid_public_http_hostname("192.168.1.1"));
        assert!(!is_valid_public_http_hostname("100.64.0.1"));
        assert!(!is_valid_public_http_hostname("169.254.169.254"));
        assert!(!is_valid_public_http_hostname("0.0.0.0"));
        assert!(!is_valid_public_http_hostname("224.0.0.1"));
        assert!(!is_valid_public_http_hostname("::1"));
        assert!(!is_valid_public_http_hostname("[::1]"));
        assert!(!is_valid_public_http_hostname("fc00::1"));
        assert!(!is_valid_public_http_hostname("fe80::1"));
        assert!(!is_valid_public_http_hostname("bad..host.com"));
        assert!(!is_valid_public_http_hostname("no-dot"));
    }

    #[test]
    fn likely_image_url_checks_extensions_and_hosts() {
        assert!(is_likely_image_url("https://example.com/image.jpg"));
        assert!(is_likely_image_url("https://example.com/photo.JPEG"));
        assert!(is_likely_image_url(
            "https://images.unsplash.com/photo-12345"
        ));
        assert!(is_likely_image_url("/tmp/chart.png"));

        assert!(!is_likely_image_url("https://example.com/page.html"));
        assert!(!is_likely_image_url("https://example.com/report.pdf"));
        assert!(!is_likely_image_url("https://example.com/video.mp4"));
        assert!(!is_likely_image_url("https://127.0.0.1/img.png"));
        assert!(!is_likely_image_url("file:///tmp/cat.jpg"));
        assert!(!is_likely_image_url("javascript:void(0)"));
        assert!(!is_likely_image_url("/tmp/doc.pdf"));
    }

    #[test]
    fn sanitize_url_normalizes_and_blocks_dangerous_schemes() {
        assert_eq!(
            sanitize_url("example.com").as_deref(),
            Some("https://example.com")
        );
        assert_eq!(
            sanitize_url("www.google.com/search?q=ai").as_deref(),
            Some("https://www.google.com/search?q=ai")
        );
        assert_eq!(
            sanitize_url("https://example.com/file with spaces.pdf").as_deref(),
            Some("https://example.com/file%20with%20spaces.pdf")
        );
        assert_eq!(
            sanitize_url("https://example.com/a%2Fb%3Ac").as_deref(),
            Some("https://example.com/a%2Fb%3Ac")
        );
        assert_eq!(
            sanitize_url("tg://resolve?domain=my_bot").as_deref(),
            Some("tg://resolve?domain=my_bot")
        );
        assert_eq!(
            sanitize_url("ton://transfer/EQ123").as_deref(),
            Some("ton://transfer/EQ123")
        );
        assert_eq!(
            sanitize_url("https://example.com/a&amp;b=1\u{200B}").as_deref(),
            Some("https://example.com/a&b=1")
        );
        assert_eq!(
            sanitize_url("https://fa.wikipedia.org/wiki/\u{0645}\u{06CC}\u{200C}\u{062E}\u{0648}\u{0627}\u{0647}\u{0645}").as_deref(),
            Some("https://fa.wikipedia.org/wiki/%D9%85%DB%8C%E2%80%8C%D8%AE%D9%88%D8%A7%D9%87%D9%85")
        );

        assert!(sanitize_url("javascript:alert(1)").is_none());
        assert!(sanitize_url("file:///etc/passwd").is_none());
        assert!(sanitize_url("data:text/html;base64,abc").is_none());
        assert!(sanitize_url("vbscript:msgbox(1)").is_none());
        assert!(sanitize_url("blob:https://example.com/1").is_none());
        assert!(sanitize_url("").is_none());
        assert!(sanitize_url("#section").is_none());
        assert!(sanitize_url("/relative/path").is_none());
        assert!(sanitize_url("gibberish").is_none());
    }

    #[test]
    fn sanitize_button_url_enforces_strict_rules() {
        assert_eq!(
            sanitize_button_url("https://example.com/path?a=1&amp;b=2").as_deref(),
            Some("https://example.com/path?a=1&b=2")
        );
        assert_eq!(
            sanitize_button_url("tg://resolve?domain=my_bot_123").as_deref(),
            Some("tg://resolve?domain=my_bot_123")
        );
        assert_eq!(
            sanitize_button_url("tg://openmessage?user_id=123&message_id=456").as_deref(),
            Some("tg://openmessage?user_id=123&message_id=456")
        );

        assert!(sanitize_button_url("ton://transfer/EQ123").is_none());
        assert!(sanitize_button_url("tg://photo?id=123").is_none());
        assert!(sanitize_button_url("https://user:pass@example.com").is_none());
        assert!(sanitize_button_url("https://example.com:0/test").is_none());
        assert!(sanitize_button_url("http://127.0.0.1:8080").is_none());
        assert!(sanitize_button_url("https://example.com/{id}").is_none());
        assert!(sanitize_button_url("https://example.com/\x07bell").is_none());
        let oversized = format!("https://example.com/{}", "a".repeat(2050));
        assert!(sanitize_button_url(&oversized).is_none());
    }

    #[test]
    fn read_tag_attr_handles_double_single_unquoted() {
        let attrs = r#" type="url" url='https://example.com/a?x=1' style=primary disabled "#;
        assert_eq!(read_tag_attr(attrs, "type").as_deref(), Some("url"));
        assert_eq!(
            read_tag_attr(attrs, "URL").as_deref(),
            Some("https://example.com/a?x=1")
        );
        assert_eq!(read_tag_attr(attrs, "style").as_deref(), Some("primary"));
        assert_eq!(read_tag_attr(attrs, "missing"), None);
    }

    #[test]
    fn sanitize_markdown_links_and_buttons() {
        let md = "راهنما [Google](google.com) و [حمله](javascript:alert(1)) و [Rust](https://en.wikipedia.org/wiki/Rust_(programming_language))\n```bash\ncurl [test](javascript:void(0))\n```\n<tg-button url=\"google.com\">Google</tg-button>\n<tg-button url=\"javascript:alert(1)\" style=\"primary\">Bad</tg-button>";
        let out = sanitize_markdown_links(md);
        assert!(out.contains("[Google](https://google.com)"));
        assert!(out.contains("و حمله و"));
        assert!(out.contains("[Rust](https://en.wikipedia.org/wiki/Rust_(programming_language))"));
        assert!(out.contains("curl [test](javascript:void(0))"));
        assert!(
            out.contains(r#"<tg-button type="url" url="https://google.com/">Google</tg-button>"#)
        );
        assert!(out.contains(r#"<tg-button type="disabled" style="primary">Bad</tg-button>"#));
    }

    #[test]
    fn strip_rich_buttons_and_link_urls() {
        let md = "Hello\n<tg-button-row><tg-button url=\"https://example.com\">Go</tg-button></tg-button-row>\n`keep <tg-button>x</tg-button>`";
        let stripped = strip_rich_buttons(md);
        assert!(!stripped.contains("<tg-button-row>"));
        assert!(stripped.contains("`keep <tg-button>x</tg-button>`"));

        let link_md = "See ![chart](tg://photo?id=1) and [docs](https://example.com) <tg-button url=\"https://example.com\">Btn</tg-button>";
        let no_urls = strip_markdown_link_urls(link_md);
        assert!(no_urls.contains("🖼️ chart"));
        assert!(no_urls.contains("and docs"));
        assert!(no_urls.contains(r#"<tg-button type="disabled">Btn</tg-button>"#));
    }

    #[test]
    fn sanitize_native_copy_buttons_enforces_limits() {
        let oversized = format!(
            "Hello\n<tg-button-row><tg-button type=\"copy_text\" text=\"{}\">Copy</tg-button></tg-button-row>",
            "x".repeat(257)
        );
        assert_eq!(sanitize_native_copy_buttons(&oversized).trim(), "Hello");

        let exact_256 = format!(
            "<tg-button-row><tg-button type=\"copy_text\" text=\"{}\">Copy</tg-button></tg-button-row>",
            "x".repeat(256)
        );
        assert!(sanitize_native_copy_buttons(&exact_256).contains("Copy"));

        let empty_copy = "Hi\n<tg-button-row><tg-button type=\"copy_text\" text=\"   \">Copy</tg-button></tg-button-row>";
        assert_eq!(sanitize_native_copy_buttons(empty_copy).trim(), "Hi");

        let valid = "<tg-button-row><tg-button type=\"copy_text\" copy_text=\"echo hi\">Copy</tg-button></tg-button-row>";
        let res = sanitize_native_copy_buttons(valid);
        assert!(res.contains(r#"text="echo hi""#));

        // Must not rewrite ?copy_text=1 inside url attr values or touch fenced code blocks
        let query_url = "<tg-button-row><tg-button type=\"url\" url=\"https://example.com?copy_text=1\">Open</tg-button></tg-button-row>\n```\n<tg-button type=\"copy_text\" copy_text=\"raw\">X</tg-button>\n```";
        let preserved = sanitize_native_copy_buttons(query_url);
        assert!(preserved.contains("?copy_text=1"));
        assert!(preserved.contains(r#"copy_text="raw""#));
    }

    #[test]
    fn numeric_entities_and_markdown_edge_cases() {
        // Numeric hex/dec HTML entities decoded; surrogates rejected
        assert_eq!(decode_html_entities_loop("&#x3a;&#106;&#39;"), ":j'");
        assert_eq!(decode_html_entities_loop("&#xD800;&#0;"), "&#xD800;&#0;");
        assert!(sanitize_url("&#x6a;avascript:alert(1)").is_none());

        // Protocol-relative blocked, query/hash stripped on local images, octal IPv4 rejected
        assert!(!is_likely_image_url("//evil.com/x.png"));
        assert!(is_likely_image_url("/tmp/chart.png?v=1#top"));
        assert!(!is_valid_public_http_hostname("0177.0.0.1"));

        // Case-insensitive tg:// validated through sanitize_url
        assert_eq!(
            sanitize_markdown_links("[ok](TG://resolve?domain=my_bot)"),
            "[ok](TG://resolve?domain=my_bot)"
        );
        assert_eq!(
            sanitize_markdown_links(r#"[bad](TG://resolve?domain=x"onclick=y)"#),
            "bad"
        );

        // Optional title stripped, nested parens up to depth 4, unclosed bracket reset
        assert_eq!(
            sanitize_markdown_links(r#"[A](https://example.com/p "Title")"#),
            "[A](https://example.com/p)"
        );
        assert_eq!(
            sanitize_markdown_links("[Nested](https://en.wikipedia.org/wiki/Foo_(a_(b)))"),
            "[Nested](https://en.wikipedia.org/wiki/Foo_(a_(b)))"
        );
        assert_eq!(
            sanitize_markdown_links("[oops [real](https://example.com)"),
            "[oops [real](https://example.com)"
        );

        // Official Bot API RichMessageButton: style="link" is allowed only for callback buttons
        assert!(sanitize_markdown_links(
            r#"<tg-button type="callback_data" data="cb" style="link">CB</tg-button>"#
        )
        .contains(r#"style="link""#));
        assert!(!sanitize_markdown_links(
            r#"<tg-button type="copy_text" text="hi" style="link">C</tg-button>"#
        )
        .contains("style="));
        assert!(!sanitize_markdown_links(
            r#"<tg-button type="url" url="https://example.com" style="link">U</tg-button>"#
        )
        .contains("style="));
    }

    #[test]
    fn strip_tag_attr_self_closing_no_infinite_loop_and_tg_uri_validation() {
        let stripped = strip_tag_attr(r#" style="link" /"#, "style");
        assert_eq!(stripped.trim(), "/");

        let btn_res = sanitize_markdown_links(r#"<tg-button style="link" />"#);
        assert!(btn_res.is_empty());

        assert_eq!(
            sanitize_url("tg://resolve?domain=telegram"),
            Some("tg://resolve?domain=telegram".to_string())
        );
        assert_eq!(sanitize_url(r#"tg://resolve?domain=foo" onclick=x"#), None);
        assert_eq!(
            sanitize_url(
                "tg://resolve?domain=foo
bar"
            ),
            None
        );
        assert_eq!(sanitize_url("ton://transfer/<script>"), None);
    }

    #[test]
    fn redos_resilience_on_malicious_inputs() {
        let evil = format!("[{}]({})", "a".repeat(10_000), "(".repeat(10_000));
        let _ = sanitize_markdown_links(&evil);
        let _ = strip_markdown_link_urls(&evil);
    }

    #[test]
    fn tilde_fences_and_double_backticks_preserve_buttons_and_links() {
        let md = concat!(
            "Inline `` `<tg-button type=\"url\" url=\"https://example.com\">Doc</tg-button>` ``\n\n",
            "~~~html\n",
            "<tg-button style=\"link\" />\n",
            "[bad](javascript:alert(1))\n",
            "~~~"
        );
        assert_eq!(sanitize_markdown_links(md), md);
        assert_eq!(strip_rich_buttons(md), md);
    }
}
