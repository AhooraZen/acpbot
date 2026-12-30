use regex::{Captures, Regex};
use serde::Deserialize;
use std::borrow::Cow;
use std::collections::{HashMap, HashSet};
use std::sync::LazyLock;

use super::url::{
    decode_html_entities_loop, escape_html, escape_html_attr, read_tag_attr,
    sanitize_markdown_links, sanitize_url, MAX_TELEGRAM_COPY_TEXT_LENGTH,
};

#[inline]
fn find_ascii_ci(haystack: &str, needle: &str) -> Option<usize> {
    let n = needle.as_bytes();
    if n.is_empty() {
        return Some(0);
    }
    haystack
        .as_bytes()
        .windows(n.len())
        .position(|w| w.eq_ignore_ascii_case(n))
}

#[inline]
fn contains_ascii_ci(haystack: &str, needle: &str) -> bool {
    find_ascii_ci(haystack, needle).is_some()
}

#[inline]
fn replace_cow_str(target: &mut String, re: &Regex, rep: &str) {
    if let Cow::Owned(next) = re.replace_all(target.as_str(), rep) {
        *target = next;
    }
}

#[inline]
fn replace_cow_fn<F>(target: &mut String, re: &Regex, mut rep: F)
where
    F: FnMut(&Captures<'_>) -> String,
{
    if let Cow::Owned(next) = re.replace_all(target.as_str(), |c: &Captures<'_>| rep(c)) {
        *target = next;
    }
}

#[derive(Debug, Default, Deserialize)]
struct RichMarkdownOptions {
    #[serde(alias = "noCollapse", alias = "no_collapse")]
    no_collapse: Option<bool>,
    #[serde(alias = "minCollapseLength", alias = "min_collapse_length")]
    min_collapse_length: Option<usize>,
    #[serde(alias = "isFa", alias = "is_fa")]
    is_fa: Option<bool>,
    #[serde(alias = "injectRichCopyButtons", alias = "inject_rich_copy_buttons")]
    inject_rich_copy_buttons: Option<bool>,
}

struct DetectedCodeInfo {
    lang: String,
    copy_label: String,
    clean_copy_text: String,
}

#[derive(Clone, Copy)]
struct LangSpec {
    canonical: &'static str,
    display_fa: &'static str,
    display_en: &'static str,
    is_shell: bool,
}

fn lookup_lang_alias(hint: &str) -> Option<LangSpec> {
    match hint {
        "sh" | "bash" | "zsh" | "shell" | "console" | "terminal" | "fish" => Some(LangSpec {
            canonical: "bash",
            display_fa: "Shell",
            display_en: "Shell",
            is_shell: true,
        }),
        "cmd" | "batch" => Some(LangSpec {
            canonical: "cmd",
            display_fa: "CMD",
            display_en: "CMD",
            is_shell: true,
        }),
        "ps1" | "pwsh" | "powershell" => Some(LangSpec {
            canonical: "powershell",
            display_fa: "PowerShell",
            display_en: "PowerShell",
            is_shell: true,
        }),
        "py" | "python" | "python3" => Some(LangSpec {
            canonical: "python",
            display_fa: "Python (پایتون)",
            display_en: "Python",
            is_shell: false,
        }),
        "c" | "h" => Some(LangSpec {
            canonical: "c",
            display_fa: "C (سی)",
            display_en: "C",
            is_shell: false,
        }),
        "cpp" | "c++" | "cc" | "cxx" | "hpp" => Some(LangSpec {
            canonical: "cpp",
            display_fa: "C++",
            display_en: "C++",
            is_shell: false,
        }),
        "cs" | "csharp" | "c#" => Some(LangSpec {
            canonical: "csharp",
            display_fa: "C# (سی‌شارپ)",
            display_en: "C#",
            is_shell: false,
        }),
        "js" | "javascript" | "jsx" | "mjs" | "cjs" => Some(LangSpec {
            canonical: "javascript",
            display_fa: "JavaScript",
            display_en: "JavaScript",
            is_shell: false,
        }),
        "ts" | "typescript" | "tsx" | "mts" | "cts" => Some(LangSpec {
            canonical: "typescript",
            display_fa: "TypeScript",
            display_en: "TypeScript",
            is_shell: false,
        }),
        "rs" | "rust" => Some(LangSpec {
            canonical: "rust",
            display_fa: "Rust (راست)",
            display_en: "Rust",
            is_shell: false,
        }),
        "go" | "golang" => Some(LangSpec {
            canonical: "go",
            display_fa: "Go",
            display_en: "Go",
            is_shell: false,
        }),
        "java" => Some(LangSpec {
            canonical: "java",
            display_fa: "Java",
            display_en: "Java",
            is_shell: false,
        }),
        "php" => Some(LangSpec {
            canonical: "php",
            display_fa: "PHP",
            display_en: "PHP",
            is_shell: false,
        }),
        "rb" | "ruby" => Some(LangSpec {
            canonical: "ruby",
            display_fa: "Ruby",
            display_en: "Ruby",
            is_shell: false,
        }),
        "pl" | "perl" => Some(LangSpec {
            canonical: "perl",
            display_fa: "Perl",
            display_en: "Perl",
            is_shell: false,
        }),
        "sql" | "sqlite" | "postgres" | "mysql" => Some(LangSpec {
            canonical: "sql",
            display_fa: "SQL",
            display_en: "SQL",
            is_shell: false,
        }),
        "json" | "jsonc" => Some(LangSpec {
            canonical: "json",
            display_fa: "JSON",
            display_en: "JSON",
            is_shell: false,
        }),
        "yaml" | "yml" => Some(LangSpec {
            canonical: "yaml",
            display_fa: "YAML",
            display_en: "YAML",
            is_shell: false,
        }),
        "toml" => Some(LangSpec {
            canonical: "toml",
            display_fa: "TOML",
            display_en: "TOML",
            is_shell: false,
        }),
        "html" | "htm" | "xml" => Some(LangSpec {
            canonical: "html",
            display_fa: "HTML",
            display_en: "HTML",
            is_shell: false,
        }),
        "css" | "scss" | "less" => Some(LangSpec {
            canonical: "css",
            display_fa: "CSS",
            display_en: "CSS",
            is_shell: false,
        }),
        "dockerfile" | "docker" => Some(LangSpec {
            canonical: "dockerfile",
            display_fa: "Dockerfile",
            display_en: "Dockerfile",
            is_shell: false,
        }),
        _ => None,
    }
}

fn callout_badge_md(kind: &str) -> &'static str {
    match kind {
        "NOTE" | "INFO" => "◈ **Note**",
        "TIP" => "✦ **Tip**",
        "IMPORTANT" => "❖ **Important**",
        "WARNING" | "ALERT" => "⛨ **Warning**",
        "CAUTION" | "DANGER" => "✕ **Caution**",
        _ => "◈ **Note**",
    }
}

fn callout_badge_html(kind: &str) -> &'static str {
    match kind {
        "NOTE" | "INFO" => "◈ Note",
        "TIP" => "✦ Tip",
        "IMPORTANT" => "❖ Important",
        "WARNING" | "ALERT" => "⛨ Warning",
        "CAUTION" | "DANGER" => "✕ Caution",
        _ => "◈ Note",
    }
}

// ── Static compiled regexes (all linear-time, zero lookaround/backrefs) ──

static HTML_TAG_STRIP_RE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"<[^>]+>").unwrap());
static FENCE_LINE_RE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^(?:`{3,}|~{3,})").unwrap());
static PLACEHOLDER_LINE_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^___(?:CODE|TABLE)_BLOCK_\d+___$").unwrap());
static PIPE_LINE_RE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^\|.+\|$").unwrap());
static HEADING_LINE_RE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^#{1,6}\s+").unwrap());
static HR_LINE_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^(?:-{3,}|\*{3,}|_{3,})$").unwrap());
static STRUCTURAL_TAG_LINE_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i)^</?(?:details|summary|tg-button-row|tg-button|tg-thinking)\b").unwrap()
});

static CALLOUT_MD_LINE_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i)^[ \t]*(\*\*>\s*|(?:>\s*)+)?(?:[-*+]\s+)?(?:[*_]{1,3})?\[!(NOTE|INFO|TIP|IMPORTANT|WARNING|ALERT|CAUTION|DANGER)\](?:[*_]{1,3})?:?[ \t]*(.*)$").unwrap()
});
static INDENTED_QUOTE_MD_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^[ \t]+(\*\*>\s*|>\s*)(.*)$").unwrap());
static INLINE_CALLOUT_MD_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i)(?:[*_]{1,3})?\[!(NOTE|INFO|TIP|IMPORTANT|WARNING|ALERT|CAUTION|DANGER)\](?:[*_]{1,3})?:?[ \t]*").unwrap()
});
static LEADING_EMPH_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^(?:[*_]{1,3})\s*").unwrap());
static QUOTE_START_RE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^(?:\*\*)?>").unwrap());

static H1_3_RE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^#{1,3}\s+(.+)$").unwrap());
static LEADING_H1_3_STRIP_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^\s*#{1,3}\s+[^\r\n]*(?:\r?\n)?").unwrap());
static DETAILS_BLOCK_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(
        r"(?is)<details(\s+open)?[^>]*>\s*(?:<summary>(.*?)</summary>)?\s*(.*?)\s*</details>",
    )
    .unwrap()
});
static DETAILS_MSG_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?is)<details(?:\s+open)?>\s*(?:<summary>(.*?)</summary>)?(.*?)</details>")
        .unwrap()
});
static INLINE_PAREN_RICH_TAG_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(
        r"(?i)\(([ \t]*(?:</?(?:tg-button-row|tg-button|tg-collage|tg-slideshow|tg-thinking|details|summary|aside|cite|footer)\b[^>]*>[^()\r\n]*)+)\)",
    )
    .unwrap()
});
static ROBOTIC_SUMMARY_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i)^(?:توضیحات و جزئیات پاسخ|Detailed Response|توضیحات|پاسخ|Response|Summary|Explanation)$").unwrap()
});
static RICH_TABLE_BLOCK_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?m)(?:^[ \t]*[\u{200E}\u{200F}]*\|.*\|[\u{200E}\u{200F}]*[ \t]*\r?\n)+[ \t]*[\u{200E}\u{200F}]*\|.*\|[\u{200E}\u{200F}]*[ \t]*").unwrap()
});
static HTML_TABLE_BLOCK_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?m)(?:^[ \t]*\|.+\|[ \t]*\r?\n)+[ \t]*\|\s*:?-{2,}:?[\s|:-]*\|[ \t]*(?:\r?\n[ \t]*\|.+\|[ \t]*)+").unwrap()
});

static HEADER_HTML_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?is)^([^\n]*?(?:<b>.*?</b>|<h[1-6]>.*?</h[1-6]>)[^\n]*)(?:\n\s*\n|\n|$)").unwrap()
});
static PRE_BLOCK_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?is)<pre(?:\s+[^>]*)?>.*?</pre>").unwrap());
static BLOCKQUOTE_TAG_STRIP_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?i)<blockquote(?:\s+expandable)?>|</blockquote>").unwrap());

static TABLE_SEP_RE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^\|?[\s:|-]+\|?$").unwrap());
static CELL_BOLD_RE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"\*\*([^*]+)\*\*").unwrap());
static CELL_CODE_RE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"`([^`]+)`").unwrap());

static DISPLAY_MATH_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?s)\$\$(.+?)\$\$|\\\[(.+?)\\\]").unwrap());
static INLINE_PAREN_MATH_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?s)\\\((.+?)\\\)").unwrap());

static HTML_PRE_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r#"(?is)<pre(?:\s+class="([^"]*)")?>(.*?)</pre>"#).unwrap());
static HTML_CODE_TAG_STRIP_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?i)</?code[^>]*>").unwrap());
static HTML_CODE_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?is)<code>(.*?)</code>").unwrap());
static HTML_TG_BUTTON_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?is)<tg-button((?:\s[^>]*)?)>(.*?)</tg-button>").unwrap());
static HTML_TG_BUTTON_ROW_TAG_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?i)</?tg-button-row[^>]*>").unwrap());
static TG_THINKING_CLOSED_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?is)<tg-thinking>(.*?)</tg-thinking>").unwrap());
static TG_THINKING_OPEN_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?is)<tg-thinking>(.*)$").unwrap());

static HTML_ASIDE_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?is)<aside(?:\s+[^>]*)?>(.*?)</aside>").unwrap());
static HTML_FOOTER_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?is)<footer(?:\s+[^>]*)?>(.*?)</footer>").unwrap());
static HTML_CITE_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?is)<cite(?:\s+[^>]*)?>(.*?)</cite>").unwrap());
static HTML_BLOCKQUOTE_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?is)<blockquote(?:\s+(expandable))?>(.*?)</blockquote>").unwrap()
});
static TG_EMOJI_OPEN_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?is)<tg-emoji\b([^>]*)>").unwrap());
static TG_EMOJI_ID_ATTR_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r#"(?i)(^|[^a-zA-Z0-9_-])id=(["'][^"']+["'])"#).unwrap());
static TG_BUTTON_ROW_FULL_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?is)<tg-button-row(\b[^>]*)>(.*?)</tg-button-row>").unwrap());
static NO_COLLAPSE_CHECK_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?i)\[no-collapse\]|<no-collapse\s*/?>").unwrap());
static NO_COLLAPSE_LEAD_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?im)^[ \t]*(?:\[no-collapse\]|<no-collapse\s*/?>)[ \t]*\r?\n").unwrap()
});
static NO_COLLAPSE_TRAIL_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?im)\r?\n[ \t]*(?:\[no-collapse\]|<no-collapse\s*/?>)[ \t]*$").unwrap()
});
static NO_COLLAPSE_INLINE_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i)[ \t]*(?:\[no-collapse\]|<no-collapse\s*/?>)[ \t]*").unwrap()
});
static HTML_ANCHOR_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r#"(?is)<a\s+href="([^"]+)">(.*?)</a>"#).unwrap());
static HTML_TG_EMOJI_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r#"(?is)<tg-emoji\s+(?:emoji-id|id)="([^"]+)">(.*?)</tg-emoji>"#).unwrap()
});
static HTML_SPOILER_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?is)<tg-spoiler>(.*?)</tg-spoiler>").unwrap());
static HTML_B_RE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?is)<b>(.*?)</b>").unwrap());
static HTML_STRONG_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?is)<strong>(.*?)</strong>").unwrap());
static HTML_I_RE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?is)<i>(.*?)</i>").unwrap());
static HTML_EM_RE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?is)<em>(.*?)</em>").unwrap());
static HTML_U_RE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?is)<u>(.*?)</u>").unwrap());
static HTML_INS_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?is)<ins>(.*?)</ins>").unwrap());
static HTML_S_RE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?is)<s>(.*?)</s>").unwrap());
static HTML_STRIKE_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?is)<strike>(.*?)</strike>").unwrap());
static HTML_DEL_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?is)<del>(.*?)</del>").unwrap());
static HTML_KBD_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?is)<kbd>(.*?)</kbd>").unwrap());
static HTML_MARK_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?is)<mark>(.*?)</mark>").unwrap());
static HTML_SUP_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?is)<sup>(.*?)</sup>").unwrap());
static HTML_SUB_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?is)<sub>(.*?)</sub>").unwrap());
static HTML_BR_RE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?i)<br\s*/?>").unwrap());
static HTML_HR_RE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?i)<hr\s*/?>").unwrap());
static HTML_P_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?is)<p[^>]*>(.*?)</p>").unwrap());
static HTML_AUTOLINK_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?i)<(https?://[^\s<>]+)>").unwrap());

static MD_IMG_HTTP_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"!\[([^\]]*)\]\((https?://[^\s()]+(?:\([^\s()]*\)[^\s()]*)*)\)").unwrap()
});
static MD_IMG_TG_PHOTO_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"!\[([^\]]*)\]\(tg://photo\?id=[^\s)]+\)").unwrap());
static MD_TG_MEDIA_LINK_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"\[([^\]]+)\]\(tg://(?:audio|video|document)\?id=[^\s)]+\)").unwrap()
});
static MD_REF_DEF_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?m)^\[([^\]^]+)\]:\s*(https?://\S+)[ \t]*$").unwrap());
static MD_REF_USE_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"\[([^\]]+)\]\[([^\]]*)\]").unwrap());
static MD_LINK_HTTP_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"\[([^\]]+)\]\((https?://[^\s()]+(?:\([^\s()]*\)[^\s()]*)*)\)").unwrap()
});

static TG_TOKEN_LINE_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^___TG_TOKEN_\d+___$").unwrap());
static CALLOUT_HTML_LINE_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i)^[ \t]*(\*\*&gt;\s*|(?:&gt;\s*)+)?(?:[-*+]\s+)?(?:[*_]{1,3})?\[!(NOTE|INFO|TIP|IMPORTANT|WARNING|ALERT|CAUTION|DANGER)\](?:[*_]{1,3})?:?[ \t]*(.*)$").unwrap()
});
static INDENTED_QUOTE_HTML_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^[ \t]+(\*\*&gt;\s*|&gt;\s*)(.*)$").unwrap());
static QUOTE_HTML_START_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^(?:\*\*)?&gt;").unwrap());
static ORDERED_LIST_START_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^(?:\d+|[۰-۹]+)[.)]\s+").unwrap());
static RICH_PAIR_TAG_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(
        r"(?i)<(/?)(tg-button-row|tg-button|tg-collage|tg-slideshow|tg-thinking|details|aside|footer)(?:\s+[^>]*)?>",
    )
    .unwrap()
});
static FAKE_CHECKBOX_LINE_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?m)^([ \t]*)(?:(☑\u{FE0F}?)|(☐))[ \t]+").unwrap()
});
static MD_LINK_ANY_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"\[([^\]]+)\]\([^\s()]+(?:\([^\s()]*\)[^\s()]*)*\)").unwrap()
});
static BULLET_LIST_START_RE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^[*\-+]\s+").unwrap());
static EXPANDABLE_QUOTE_BLOCK_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?m)(?:^\*\*&gt;\s*.*(?:\r?\n|$))+").unwrap());
static STANDARD_QUOTE_BLOCK_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?m)(?:^&gt;\s*.*(?:\r?\n|$))+").unwrap());
static QUOTE_ALERT_FIRST_LINE_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i)^(?:[*_]{1,3})?\[!(NOTE|INFO|TIP|IMPORTANT|WARNING|ALERT|CAUTION|DANGER)\](?:[*_]{1,3})?:?\s*(.*)$").unwrap()
});
static STRIP_EXP_QUOTE_PREFIX_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^\*\*&gt;\s?").unwrap());
static STRIP_STD_QUOTE_PREFIX_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^&gt;\s?").unwrap());

static HR_MULTILINE_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?m)^[ \t]*(?:-{3,}|\*{3,}|_{3,})[ \t]*$").unwrap());
static BOLD_ITALIC_STAR_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"\*\*\*([^*\n]+)\*\*\*").unwrap());
static BOLD_STAR_RE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"\*\*([^*\n]+)\*\*").unwrap());
static TASK_LIST_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?m)^[ \t]*[*\-+]\s+\[([ xX])\]\s+(.+)$").unwrap());
static BULLET_LIST_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?m)^[ \t]*[*\-+]\s+(.+)$").unwrap());
static SPOILER_MD_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"\|\|([^|\r\n]+)\|\|").unwrap());
static HIGHLIGHT_MD_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"==([^=\r\n](?:[^=\r\n]|=[^=\r\n])*?)==").unwrap());
static H1_MD_RE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?m)^#\s+(.+)$").unwrap());
static H2_MD_RE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?m)^##\s+(.+)$").unwrap());
static H3_6_MD_RE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?m)^#{3,6}\s+(.+)$").unwrap());

// Sanitizer / XML helpers (internal token scrubbing delegates to `super::sanitizer`)
static XML_SOURCE_HREF_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r#"(?is)<source(?:\s+[^>]*)?href=["']([^"']+)["'](?:\s+title=["']([^"']+)["'])?[^>]*>(.*?)</source>"#).unwrap()
});
static XML_SOURCE_URL_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r#"(?is)<source(?:\s+[^>]*)?url=["']([^"']+)["'](?:\s+title=["']([^"']+)["'])?[^>]*>(.*?)</source>"#).unwrap()
});
static XML_CITATION_URL_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r#"(?is)<citation(?:\s+[^>]*)?url=["']([^"']+)["'][^>]*>(.*?)</citation>"#).unwrap()
});
static XML_SOURCES_WRAPPER_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?is)<(?:sources|search_results|references|citations)>(.*?)</(?:sources|search_results|references|citations)>").unwrap()
});
static XML_SOURCE_PLAIN_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?is)<(?:source|citation|reference)[^>]*>(.*?)</(?:source|citation|reference)>")
        .unwrap()
});
static XML_DANGLING_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i)</?(?:sources|search_results|source|citation|reference|citations|context|result|results|antArtifact|response|query|document|documents|snippet|snippets|important|warning|caution|note|tip|alert|danger|info)[^>]*\/?>").unwrap()
});

// Shell & code detection helpers
static SHELL_PROMPT_STRIP_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^\s*(?:\$|❯|>>>)\s+").unwrap());
static SHELL_CMD_PREFIX_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i)^(?:\$|❯|sudo|bun|npm|npx|pnpm|yarn|node|deno|git|docker|docker-compose|kubectl|helm|cargo|rustc|rustup|go|python|python3|pip|pip3|uv|poetry|apt|apt-get|pacman|yay|brew|dnf|yum|systemctl|journalctl|curl|wget|ssh|scp|rsync|tar|unzip|chmod|chown|mkdir|rm|cp|mv|ls|cat|grep|rg|fd|find|sed|awk|jq|kill|pkill|ps|top|htop|free|df|du|ping|dig|nslookup|ip|ss|netstat|ufw|iptables|nginx|caddy|sqlite3|psql|mysql|redis-cli|ffmpeg|yt-dlp|make|cmake|gcc|g\+\+|clang)\b").unwrap()
});
static INLINE_BACKTICK_SHELL_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"`([^`\r\n]{3,256})`").unwrap());

// ── Local helpers mirroring sibling TS modules ──

fn scrub_leaked_internals(text: &str) -> String {
    super::sanitizer::scrub_leaked_internals(text)
}

fn format_domain_name(raw_url: &str) -> String {
    let candidate = if raw_url.starts_with("http") {
        raw_url.to_string()
    } else {
        format!("https://{raw_url}")
    };
    if let Ok(parsed) = reqwest::Url::parse(&candidate) {
        if let Some(host) = parsed.host_str() {
            return host.strip_prefix("www.").unwrap_or(host).to_string();
        }
    }
    raw_url.to_string()
}

fn clean_raw_xml_tags(text: &str) -> String {
    if text.is_empty() {
        return String::new();
    }
    if !text.contains('<') {
        return text.trim().to_string();
    }
    let (masked, code_spans) = mask_code_spans_and_fences(text);
    if !masked.contains('<') {
        return text.trim().to_string();
    }

    let mut cleaned = crate::clean_xml_tags(masked.as_ref()).into_owned();
    if !cleaned.contains('<') {
        return restore_placeholders(cleaned, "RCODE", &code_spans)
            .trim()
            .to_string();
    }

    if contains_ascii_ci(&cleaned, "<source") || contains_ascii_ci(&cleaned, "<citation") {
        replace_cow_fn(&mut cleaned, &XML_SOURCE_HREF_RE, |caps: &Captures<'_>| {
            let url = &caps[1];
            let title = caps.get(2).map(|m| m.as_str()).unwrap_or("");
            let inner = &caps[3];
            let link_text = if !title.trim().is_empty() {
                title.trim().to_string()
            } else if !inner.trim().is_empty() {
                inner.trim().to_string()
            } else {
                format_domain_name(url)
            };
            format!(" [▸ {link_text}]({url}) ")
        });
        replace_cow_fn(&mut cleaned, &XML_SOURCE_URL_RE, |caps: &Captures<'_>| {
            let url = &caps[1];
            let title = caps.get(2).map(|m| m.as_str()).unwrap_or("");
            let inner = &caps[3];
            let link_text = if !title.trim().is_empty() {
                title.trim().to_string()
            } else if !inner.trim().is_empty() {
                inner.trim().to_string()
            } else {
                format_domain_name(url)
            };
            format!(" [▸ {link_text}]({url}) ")
        });
        replace_cow_fn(&mut cleaned, &XML_CITATION_URL_RE, |caps: &Captures<'_>| {
            let url = &caps[1];
            let inner = caps[2].trim();
            let link_text = if !inner.is_empty() {
                inner.to_string()
            } else {
                format_domain_name(url)
            };
            format!(" [▸ {link_text}]({url}) ")
        });
    }

    if contains_ascii_ci(&cleaned, "<sources>")
        || contains_ascii_ci(&cleaned, "<search_results>")
        || contains_ascii_ci(&cleaned, "<references>")
        || contains_ascii_ci(&cleaned, "<citations>")
    {
        replace_cow_fn(
            &mut cleaned,
            &XML_SOURCES_WRAPPER_RE,
            |caps: &Captures<'_>| {
                let inner = caps[1].trim();
                if inner.is_empty() {
                    return String::new();
                }
                let body = inner.replace('\n', "\n> ");
                format!("\n\n> ◈ **منابع و نتایج جستجو:**\n> {body}\n\n")
            },
        );
    }

    // Convert <important>...</important>, <warning>...</warning>, etc. to GitHub Alert blockquotes
    cleaned = convert_xml_callout_tags(&cleaned);

    if cleaned.contains('<') {
        replace_cow_str(&mut cleaned, &XML_SOURCE_PLAIN_RE, "$1");
        replace_cow_str(&mut cleaned, &XML_DANGLING_RE, "");
    }

    restore_placeholders(cleaned, "RCODE", &code_spans)
        .trim()
        .to_string()
}

fn convert_xml_callout_tags(input: &str) -> String {
    const KINDS: &[(&str, &str, &str)] = &[
        ("<important", "</important>", "IMPORTANT"),
        ("<warning", "</warning>", "WARNING"),
        ("<caution", "</caution>", "CAUTION"),
        ("<note", "</note>", "NOTE"),
        ("<tip", "</tip>", "TIP"),
        ("<alert", "</alert>", "ALERT"),
        ("<danger", "</danger>", "DANGER"),
        ("<info", "</info>", "INFO"),
    ];
    if !KINDS
        .iter()
        .any(|(open, _, _)| contains_ascii_ci(input, open))
    {
        return input.to_string();
    }
    let mut out = input.to_string();
    for &(open_prefix, close_tag, upper_kind) in KINDS {
        let mut search_from = 0usize;
        while search_from < out.len() {
            let Some(rel_start) = find_ascii_ci(&out[search_from..], open_prefix) else {
                break;
            };
            let start = search_from + rel_start;
            let after_name = start + open_prefix.len();
            let next_byte = out.as_bytes().get(after_name).copied();
            if !matches!(
                next_byte,
                Some(b'>') | Some(b' ') | Some(b'\t') | Some(b'\n')
            ) {
                search_from = after_name;
                continue;
            }
            let Some(rel_gt) = out[after_name..].find('>') else {
                search_from = after_name;
                continue;
            };
            let content_start = after_name + rel_gt + 1;
            let Some(rel_close) = find_ascii_ci(&out[content_start..], close_tag) else {
                search_from = content_start;
                continue;
            };
            let content_end = content_start + rel_close;
            let tag_end = content_end + close_tag.len();
            let inner = out[content_start..content_end].trim();
            let replacement = if inner.is_empty() {
                String::new()
            } else {
                let quoted = inner
                    .lines()
                    .map(|l| format!("> {l}"))
                    .collect::<Vec<_>>()
                    .join("\n");
                format!("\n\n> [!{upper_kind}]\n{quoted}\n\n")
            };
            let rep_len = replacement.len();
            out.replace_range(start..tag_end, &replacement);
            search_from = start + rep_len;
        }
    }
    out
}

fn strip_shell_prompts(code: &str) -> String {
    code.lines()
        .map(|line| SHELL_PROMPT_STRIP_RE.replace(line, "").into_owned())
        .collect::<Vec<_>>()
        .join("\n")
        .trim()
        .to_string()
}

fn is_standalone_shell_command(text: &str) -> bool {
    let trimmed = text.trim().trim_matches('`').trim();
    if trimmed.is_empty() || trimmed.len() > 600 {
        return false;
    }
    SHELL_CMD_PREFIX_RE.is_match(trimmed)
}

fn detect_code_language_and_label(code: &str, raw_hint: &str, is_fa: bool) -> DetectedCodeInfo {
    let raw = code.trim();
    let hint_lower = raw_hint.trim().to_ascii_lowercase();
    let hint_key = hint_lower.strip_prefix("language-").unwrap_or(&hint_lower);

    let build = |spec: LangSpec, canonical_override: Option<&str>| -> DetectedCodeInfo {
        let clean_copy_text = if spec.is_shell {
            strip_shell_prompts(raw)
        } else {
            raw.to_string()
        };
        let copy_label = if is_fa {
            format!("◈ کپی کد {}", spec.display_fa)
        } else {
            format!("◈ Copy {}", spec.display_en)
        };
        DetectedCodeInfo {
            lang: canonical_override.unwrap_or(spec.canonical).to_string(),
            copy_label,
            clean_copy_text,
        }
    };

    if !hint_key.is_empty() {
        if let Some(spec) = lookup_lang_alias(hint_key) {
            let override_lang = if hint_key == "c++" || hint_key == "c#" {
                Some(hint_key)
            } else {
                None
            };
            return build(spec, override_lang);
        }
    }

    let first_line = raw.lines().next().unwrap_or("").trim();
    if first_line.starts_with("#!") {
        let fl = first_line.to_ascii_lowercase();
        if fl.contains("python") {
            return build(lookup_lang_alias("python").unwrap(), None);
        }
        if fl.contains("sh") {
            return build(lookup_lang_alias("bash").unwrap(), None);
        }
        if fl.contains("node") || fl.contains("bun") || fl.contains("deno") {
            return build(lookup_lang_alias("javascript").unwrap(), None);
        }
        if fl.contains("perl") {
            return build(lookup_lang_alias("perl").unwrap(), None);
        }
        if fl.contains("ruby") {
            return build(lookup_lang_alias("ruby").unwrap(), None);
        }
        if fl.contains("php") {
            return build(lookup_lang_alias("php").unwrap(), None);
        }
    }

    if raw.contains("fn main()")
        || raw.contains("pub fn ")
        || raw.contains("let mut ")
        || raw.contains("println!(")
        || raw.contains("#[derive(")
    {
        return build(lookup_lang_alias("rust").unwrap(), None);
    }
    if raw.contains("package main") || raw.contains("func ") && raw.contains("fmt.Print") {
        return build(lookup_lang_alias("go").unwrap(), None);
    }
    if raw.contains("public static void main") || raw.contains("System.out.print") {
        return build(lookup_lang_alias("java").unwrap(), None);
    }
    if raw.starts_with("<?php") {
        return build(lookup_lang_alias("php").unwrap(), None);
    }
    if raw.contains("def ") && raw.contains(':')
        || raw.contains("if __name__ ==")
        || (raw.contains("print(") && !raw.contains(';') && !raw.contains('{'))
    {
        return build(lookup_lang_alias("python").unwrap(), None);
    }
    if ((raw.starts_with('{') && raw.ends_with('}'))
        || (raw.starts_with('[') && raw.ends_with(']')))
        && raw.contains("\":")
    {
        return build(lookup_lang_alias("json").unwrap(), None);
    }
    if raw.contains("interface ") && raw.contains('{')
        || raw.contains(": string")
        || raw.contains(": number")
        || raw.contains(": boolean")
    {
        return build(lookup_lang_alias("typescript").unwrap(), None);
    }
    if raw.contains("const ") && raw.contains('=')
        || raw.contains("function ")
        || raw.contains("console.log(")
    {
        return build(lookup_lang_alias("javascript").unwrap(), None);
    }
    if SHELL_CMD_PREFIX_RE.is_match(raw) || raw.contains(" && ") || raw.contains(" | grep") {
        return build(lookup_lang_alias("bash").unwrap(), None);
    }

    let copy_label = if is_fa {
        if hint_key.is_empty() {
            "◈ کپی کد".to_string()
        } else {
            format!("◈ کپی کد {}", hint_key.to_ascii_uppercase())
        }
    } else if hint_key.is_empty() {
        "◈ Copy Code".to_string()
    } else {
        format!("◈ Copy {}", hint_key.to_ascii_uppercase())
    };
    DetectedCodeInfo {
        lang: if hint_key.is_empty() {
            "code".to_string()
        } else {
            hint_key.to_string()
        },
        copy_label,
        clean_copy_text: raw.to_string(),
    }
}

fn extract_shell_copy_items(raw_text: &str, is_fa: bool) -> Vec<DetectedCodeInfo> {
    if raw_text.is_empty() {
        return Vec::new();
    }
    let mut items = Vec::new();
    let mut seen = HashSet::new();
    let mut add = |info: DetectedCodeInfo| {
        let clean = info.clean_copy_text.trim();
        if clean.chars().count() < 2 {
            return;
        }
        let key: String = clean.chars().take(256).collect();
        if seen.insert(key) {
            items.push(info);
        }
    };

    if raw_text.contains('`') {
        for caps in INLINE_BACKTICK_SHELL_RE.captures_iter(raw_text) {
            let candidate = caps[1].trim();
            if is_standalone_shell_command(candidate) {
                add(detect_code_language_and_label(candidate, "bash", is_fa));
            }
        }
    }

    for line in raw_text.lines() {
        let cleaned = line.trim_start().trim_start_matches('>').trim();
        let char_len = cleaned.chars().count();
        if (4..=256).contains(&char_len)
            && !cleaned.starts_with('<')
            && is_standalone_shell_command(cleaned)
        {
            add(detect_code_language_and_label(cleaned, "bash", is_fa));
        }
    }

    items.truncate(6);
    items
}

fn inject_rich_code_copy_buttons(markdown: &str, is_fa: bool) -> String {
    if markdown.is_empty() {
        return String::new();
    }
    transform_fenced_code_blocks(markdown, |full, raw_lang, code_body, rest_after| {
        if rest_after.trim_start().starts_with("<tg-button-row") {
            return full.to_string();
        }
        let trimmed = code_body.trim();
        if trimmed.is_empty() {
            return full.to_string();
        }
        let info = detect_code_language_and_label(trimmed, raw_lang, is_fa);
        let effective_lang = if !raw_lang.is_empty() {
            raw_lang
        } else if info.lang != "code" {
            &info.lang
        } else {
            ""
        };
        let body_no_trailing_nl = code_body.strip_suffix('\n').unwrap_or(code_body);
        let clean_block = format!("```{effective_lang}\n{body_no_trailing_nl}\n```");
        if info.clean_copy_text.is_empty()
            || info.clean_copy_text.chars().count() > MAX_TELEGRAM_COPY_TEXT_LENGTH
        {
            return clean_block;
        }
        format!(
            "{clean_block}\n\n<tg-button-row><tg-button type=\"copy_text\" text=\"{}\">{}</tg-button></tg-button-row>\n",
            escape_html_attr(&info.clean_copy_text),
            escape_html(&info.copy_label)
        )
    })
}

// ── Pure-Rust O(n) scanners (replacing JS backrefs & lookaround) ──

/// Scans CommonMark fenced code blocks (` ``` ` or `~~~`) in O(n) time, matching the exact
/// opening fence character and length (0-3 leading spaces at line start, no backticks in
/// backtick-fence info strings, and closing fence >= opening length).
fn transform_fenced_code_blocks<F>(input: &str, mut f: F) -> String
where
    F: FnMut(&str, &str, &str, &str) -> String,
{
    if !input.contains("```") && !input.contains("~~~") {
        return input.to_string();
    }
    let bytes = input.as_bytes();
    let len = bytes.len();
    let mut out = String::with_capacity(len);
    let mut line_start = 0usize;

    while line_start < len {
        let line_end = memchr::memchr(b'\n', &bytes[line_start..])
            .map(|rel| line_start + rel)
            .unwrap_or(len);
        let line_no_cr = if line_end > line_start && bytes[line_end - 1] == b'\r' {
            line_end - 1
        } else {
            line_end
        };

        let mut spaces = 0usize;
        while line_start + spaces < line_no_cr && spaces < 3 && bytes[line_start + spaces] == b' ' {
            spaces += 1;
        }
        let fence_pos = line_start + spaces;

        if fence_pos + 2 < line_no_cr && (bytes[fence_pos] == b'`' || bytes[fence_pos] == b'~') {
            let fence_char = bytes[fence_pos];
            let mut fence_len = 0usize;
            while fence_pos + fence_len < line_no_cr && bytes[fence_pos + fence_len] == fence_char {
                fence_len += 1;
            }
            if fence_len >= 3 {
                let info_start = fence_pos + fence_len;
                let info_valid =
                    fence_char == b'~' || !bytes[info_start..line_no_cr].contains(&b'`');
                if info_valid {
                    let mut lang_start = info_start;
                    while lang_start < line_no_cr && bytes[lang_start] == b' ' {
                        lang_start += 1;
                    }
                    let mut lang_end = lang_start;
                    while lang_end < line_no_cr
                        && (bytes[lang_end].is_ascii_alphanumeric()
                            || matches!(bytes[lang_end], b'_' | b'+' | b'#' | b'.' | b'-'))
                    {
                        lang_end += 1;
                    }
                    let raw_lang = &input[lang_start..lang_end];
                    let body_start = if line_end < len {
                        line_end + 1
                    } else {
                        line_end
                    };

                    let mut scan = body_start;
                    let mut close_span: Option<(usize, usize)> = None;
                    while scan <= len {
                        let c_end = memchr::memchr(b'\n', &bytes[scan..])
                            .map(|rel| scan + rel)
                            .unwrap_or(len);
                        let c_no_cr = if c_end > scan && bytes[c_end - 1] == b'\r' {
                            c_end - 1
                        } else {
                            c_end
                        };
                        let mut c_spaces = 0usize;
                        while scan + c_spaces < c_no_cr
                            && c_spaces < 3
                            && bytes[scan + c_spaces] == b' '
                        {
                            c_spaces += 1;
                        }
                        let c_pos = scan + c_spaces;
                        let mut c_len = 0usize;
                        while c_pos + c_len < c_no_cr && bytes[c_pos + c_len] == fence_char {
                            c_len += 1;
                        }
                        if c_len >= fence_len
                            && bytes[c_pos + c_len..c_no_cr]
                                .iter()
                                .all(|&b| b == b' ' || b == b'\t')
                        {
                            close_span = Some((scan, c_pos + c_len));
                            break;
                        }
                        if c_end == len {
                            break;
                        }
                        scan = c_end + 1;
                    }

                    if let Some((body_end, close_end)) = close_span {
                        let full = &input[line_start..close_end];
                        let code_body = &input[body_start..body_end];
                        let rest_after = &input[close_end..];
                        out.push_str(&f(full, raw_lang, code_body, rest_after));
                        line_start = close_end;
                        continue;
                    }
                }
            }
        }

        let next_start = if line_end < len { line_end + 1 } else { len };
        out.push_str(&input[line_start..next_start]);
        line_start = next_start;
    }

    out
}

fn latex_symbol_replacement(cmd: &str) -> Option<&'static str> {
    Some(match cmd {
        "alpha" => "α",
        "beta" => "β",
        "gamma" => "γ",
        "delta" => "δ",
        "pi" => "π",
        "theta" => "θ",
        "lambda" => "λ",
        "sigma" => "σ",
        "omega" => "ω",
        "infty" => "∞",
        "times" => "×",
        "div" => "÷",
        "pm" => "±",
        "le" | "leq" => "≤",
        "ge" | "geq" => "≥",
        "ne" | "neq" => "≠",
        "approx" => "≈",
        "rightarrow" | "to" => "→",
        "Rightarrow" => "⇒",
        "sum" => "∑",
        "prod" => "∏",
        "int" => "∫",
        "partial" => "∂",
        _ => return None,
    })
}

fn prettify_latex(tex: &str) -> String {
    if !tex.contains('\\') {
        return tex.trim().to_string();
    }

    static SQRT_RE: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"\\sqrt\{([^{}]+)\}").expect("invariant: valid SQRT_RE"));
    static FRAC_RE: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"\\frac\{([^{}]+)\}\{([^{}]+)\}").expect("invariant: valid FRAC_RE")
    });

    let bytes = tex.as_bytes();
    let len = bytes.len();
    let mut out = String::with_capacity(len);
    let mut last = 0usize;
    let mut i = 0usize;

    while i < len {
        if bytes[i] == b'\\' {
            let cmd_start = i + 1;
            let mut cmd_end = cmd_start;
            while cmd_end < len && bytes[cmd_end].is_ascii_alphabetic() {
                cmd_end += 1;
            }
            if cmd_end > cmd_start {
                let boundary_ok = tex[cmd_end..]
                    .chars()
                    .next()
                    .is_none_or(|c| !c.is_alphanumeric() && c != '_');
                if boundary_ok {
                    if let Some(sym) = latex_symbol_replacement(&tex[cmd_start..cmd_end]) {
                        out.push_str(&tex[last..i]);
                        out.push_str(sym);
                        last = cmd_end;
                        i = cmd_end;
                        continue;
                    }
                }
            }
        }
        i += 1;
    }

    let mut s = if last == 0 {
        tex.to_string()
    } else {
        out.push_str(&tex[last..]);
        out
    };

    if s.contains("\\sqrt{") {
        replace_cow_str(&mut s, &SQRT_RE, "√($1)");
    }
    if s.contains("\\frac{") {
        replace_cow_str(&mut s, &FRAC_RE, "($1)/($2)");
    }
    s.trim().to_string()
}

/// Replaces inline `$...$` math (excluding `$$`, `\$`, `$100` currency) in O(n) time.
fn replace_inline_dollar_math<F>(input: &str, mut stash_fn: F) -> String
where
    F: FnMut(&str) -> String,
{
    let bytes = input.as_bytes();
    let len = bytes.len();
    let mut out = String::with_capacity(len);
    let mut i = 0;

    while i < len {
        if bytes[i] == b'$' {
            let prev_is_dollar_or_bs = i > 0 && (bytes[i - 1] == b'$' || bytes[i - 1] == b'\\');
            let next_is_dollar = i + 1 < len && bytes[i + 1] == b'$';
            if !prev_is_dollar_or_bs && !next_is_dollar && i + 1 < len {
                // Reject currency like `$100` where digits end at word boundary
                let rest = &input[i + 1..];
                let starts_with_digits_word = {
                    let digit_len = rest.bytes().take_while(u8::is_ascii_digit).count();
                    digit_len > 0
                        && rest
                            .as_bytes()
                            .get(digit_len)
                            .is_none_or(|b| !b.is_ascii_alphanumeric() && *b != b'_')
                };
                if !starts_with_digits_word {
                    // Find closing `$` on same line not preceded by whitespace and not followed by `$`
                    let mut j = i + 1;
                    let mut found_end = None;
                    while j < len && bytes[j] != b'\n' && bytes[j] != b'\r' {
                        if bytes[j] == b'$' {
                            let prev_ws = bytes[j - 1].is_ascii_whitespace();
                            let after_dollar = j + 1 < len && bytes[j + 1] == b'$';
                            if !prev_ws && !after_dollar && j > i + 1 {
                                found_end = Some(j);
                                break;
                            }
                        }
                        j += 1;
                    }
                    if let Some(end) = found_end {
                        let inner = &input[i + 1..end];
                        out.push_str(&stash_fn(inner));
                        i = end + 1;
                        continue;
                    }
                }
            }
        }
        let ch = input[i..].chars().next().unwrap_or('\0');
        out.push(ch);
        i += ch.len_utf8();
    }
    out
}

/// Replaces `<h1..6>...</h1..6>` with matching level in O(n) time.
fn replace_html_headings<F>(input: &str, mut stash_fn: F) -> String
where
    F: FnMut(char, &str) -> String,
{
    const HEADINGS: &[(char, &str, &str)] = &[
        ('1', "<h1", "</h1>"),
        ('2', "<h2", "</h2>"),
        ('3', "<h3", "</h3>"),
        ('4', "<h4", "</h4>"),
        ('5', "<h5", "</h5>"),
        ('6', "<h6", "</h6>"),
    ];
    let mut out = input.to_string();
    for &(level, open_prefix, close_tag) in HEADINGS {
        let mut search_from = 0usize;
        while search_from < out.len() {
            let Some(rel_start) = find_ascii_ci(&out[search_from..], open_prefix) else {
                break;
            };
            let start = search_from + rel_start;
            let after = start + open_prefix.len();
            let next_byte = out.as_bytes().get(after).copied();
            if !matches!(
                next_byte,
                Some(b'>') | Some(b' ') | Some(b'\t') | Some(b'\r') | Some(b'\n')
            ) {
                search_from = after;
                continue;
            }
            let Some(rel_gt) = out[after..].find('>') else {
                search_from = after;
                continue;
            };
            let content_start = after + rel_gt + 1;
            let Some(rel_close) = find_ascii_ci(&out[content_start..], close_tag) else {
                search_from = content_start;
                continue;
            };
            let content_end = content_start + rel_close;
            let tag_end = content_end + close_tag.len();
            let inner = out[content_start..content_end].trim().to_string();
            let rep = stash_fn(level, &inner);
            let rep_len = rep.len();
            out.replace_range(start..tag_end, &rep);
            search_from = start + rep_len;
        }
    }
    out
}

fn is_underscore_boundary_after(s: &str, pos: usize) -> bool {
    if pos >= s.len() {
        return true;
    }
    let ch = s[pos..].chars().next().unwrap_or(' ');
    ch.is_whitespace() || matches!(ch, '.' | ',' | '!' | '?')
}

/// Replaces `(^|\s)___([^_\n]+)___(?=\s|$|[.,!?])` or `__([^_]+)__` in O(n) time.
fn replace_underscore_delim(
    input: &str,
    delim: &str,
    allow_newline: bool,
    open_tag: &str,
    close_tag: &str,
) -> String {
    let dlen = delim.len();
    let bytes = input.as_bytes();
    let len = bytes.len();
    let mut out = String::with_capacity(len);
    let mut i = 0;

    while i < len {
        let at_start_or_ws = i == 0
            || input[..i]
                .chars()
                .next_back()
                .is_some_and(char::is_whitespace);
        if at_start_or_ws && input[i..].starts_with(delim) {
            let content_start = i + dlen;
            let mut j = content_start;
            let mut valid = true;
            let mut found = None;
            while j < len {
                if !allow_newline && bytes[j] == b'\n' {
                    valid = false;
                    break;
                }
                if input[j..].starts_with(delim) {
                    if j > content_start && is_underscore_boundary_after(input, j + dlen) {
                        found = Some(j);
                    }
                    break;
                }
                if bytes[j] == b'_' {
                    valid = false;
                    break;
                }
                j += input[j..].chars().next().map_or(1, char::len_utf8);
            }
            if valid {
                if let Some(end) = found {
                    out.push_str(open_tag);
                    out.push_str(&input[content_start..end]);
                    out.push_str(close_tag);
                    i = end + dlen;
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

fn is_word_char(ch: char) -> bool {
    ch.is_alphanumeric() || ch == '_'
}

/// Replaces `(^|[^\w*])\*([^*\r\n]+)\*(?!\*)` in O(n) time.
fn replace_star_italic_with(input: &str, open_tag: &str, close_tag: &str) -> String {
    let bytes = input.as_bytes();
    let len = bytes.len();
    let mut out = String::with_capacity(len);
    let mut i = 0;

    while i < len {
        if bytes[i] == b'*' {
            let prev_ok = i == 0
                || input[..i]
                    .chars()
                    .next_back()
                    .is_some_and(|c| !is_word_char(c) && c != '*');
            if prev_ok {
                let content_start = i + 1;
                let mut j = content_start;
                let mut found = None;
                while j < len && bytes[j] != b'\n' && bytes[j] != b'\r' {
                    if bytes[j] == b'*' {
                        let next_is_star = j + 1 < len && bytes[j + 1] == b'*';
                        if j > content_start && !next_is_star {
                            found = Some(j);
                        }
                        break;
                    }
                    j += 1;
                }
                if let Some(end) = found {
                    out.push_str(open_tag);
                    out.push_str(&input[content_start..end]);
                    out.push_str(close_tag);
                    i = end + 1;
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

#[inline]
fn replace_star_italic(input: &str) -> String {
    replace_star_italic_with(input, "<i>", "</i>")
}

/// Replaces `(^|[^\w_])_([^_ \r\n][^_]*[^_ \r\n]|[^_ \r\n])_(?!_)` in O(n) time.
fn replace_underscore_italic_with(input: &str, open_tag: &str, close_tag: &str) -> String {
    let bytes = input.as_bytes();
    let len = bytes.len();
    let mut out = String::with_capacity(len);
    let mut i = 0;

    while i < len {
        if bytes[i] == b'_' {
            let prev_ok = i == 0
                || input[..i]
                    .chars()
                    .next_back()
                    .is_some_and(|c| !is_word_char(c));
            if prev_ok && i + 1 < len && !matches!(bytes[i + 1], b'_' | b' ' | b'\r' | b'\n') {
                let content_start = i + 1;
                let mut j = content_start;
                let mut found = None;
                while j < len {
                    if bytes[j] == b'_' {
                        let next_is_us = j + 1 < len && bytes[j + 1] == b'_';
                        let prev_ok_end = !matches!(bytes[j - 1], b'_' | b' ' | b'\r' | b'\n');
                        if j > content_start && prev_ok_end && !next_is_us {
                            found = Some(j);
                        }
                        break;
                    }
                    j += 1;
                }
                if let Some(end) = found {
                    out.push_str(open_tag);
                    out.push_str(&input[content_start..end]);
                    out.push_str(close_tag);
                    i = end + 1;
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

#[inline]
fn replace_underscore_italic(input: &str) -> String {
    replace_underscore_italic_with(input, "<i>", "</i>")
}

/// Replaces `~~(?=\S)([\s\S]*?\S)~~` in O(n) time.
fn replace_strikethrough_with(input: &str, open_tag: &str, close_tag: &str) -> String {
    let bytes = input.as_bytes();
    let len = bytes.len();
    let mut out = String::with_capacity(len);
    let mut i = 0;

    while i < len {
        if i + 1 < len && bytes[i] == b'~' && bytes[i + 1] == b'~' {
            let content_start = i + 2;
            if content_start < len
                && input[content_start..]
                    .chars()
                    .next()
                    .is_some_and(|c| !c.is_whitespace())
            {
                if let Some(rel_end) = input[content_start..].find("~~") {
                    let end = content_start + rel_end;
                    if end > content_start
                        && input[..end]
                            .chars()
                            .next_back()
                            .is_some_and(|c| !c.is_whitespace())
                    {
                        out.push_str(open_tag);
                        out.push_str(&input[content_start..end]);
                        out.push_str(close_tag);
                        i = end + 2;
                        continue;
                    }
                }
            }
        }
        let ch = input[i..].chars().next().unwrap_or('\0');
        out.push(ch);
        i += ch.len_utf8();
    }
    out
}

#[inline]
fn replace_strikethrough(input: &str) -> String {
    replace_strikethrough_with(input, "<s>", "</s>")
}

/// Converts `++underline++` to `<u>underline</u>` outside fenced/inline code spans,
/// HTML `<pre>`/`<code>`/`<tg-button>` tags, and tag attributes,
/// ignoring postfix operators like `c++` / `g++` and newline-spanning matches.
fn replace_rich_underline(input: &str) -> String {
    let bytes = input.as_bytes();
    let len = bytes.len();
    let mut out = String::with_capacity(len);
    let mut i = 0;

    while i < len {
        // Skip CommonMark fenced code blocks (``` or ~~~) if called without prior stashing
        let at_line_start = i == 0 || bytes[i - 1] == b'\n';
        if at_line_start {
            let mut spaces = 0usize;
            while i + spaces < len && spaces < 3 && bytes[i + spaces] == b' ' {
                spaces += 1;
            }
            let fence_pos = i + spaces;
            if fence_pos + 2 < len && (bytes[fence_pos] == b'`' || bytes[fence_pos] == b'~') {
                let fence_char = bytes[fence_pos];
                let mut fence_len = 0usize;
                while fence_pos + fence_len < len && bytes[fence_pos + fence_len] == fence_char {
                    fence_len += 1;
                }
                if fence_len >= 3 {
                    let open_nl = input[fence_pos + fence_len..]
                        .find('\n')
                        .map(|r| fence_pos + fence_len + r);
                    let info_end = open_nl.unwrap_or(len);
                    let info_valid = fence_char == b'~'
                        || !bytes[fence_pos + fence_len..info_end].contains(&b'`');
                    if info_valid {
                        if let Some(nl_idx) = open_nl {
                            let mut scan = nl_idx + 1;
                            let mut close_end = len;
                            while scan < len {
                                let line_end = input[scan..].find('\n').map_or(len, |r| scan + r);
                                let line_no_cr = if line_end > scan && bytes[line_end - 1] == b'\r'
                                {
                                    line_end - 1
                                } else {
                                    line_end
                                };
                                let mut c_spaces = 0usize;
                                while scan + c_spaces < line_no_cr
                                    && c_spaces < 3
                                    && bytes[scan + c_spaces] == b' '
                                {
                                    c_spaces += 1;
                                }
                                let c_pos = scan + c_spaces;
                                let mut c_len = 0usize;
                                while c_pos + c_len < line_no_cr
                                    && bytes[c_pos + c_len] == fence_char
                                {
                                    c_len += 1;
                                }
                                if c_len >= fence_len
                                    && bytes[c_pos + c_len..line_no_cr]
                                        .iter()
                                        .all(|&b| b == b' ' || b == b'\t')
                                {
                                    close_end = line_end;
                                    break;
                                }
                                if line_end == len {
                                    break;
                                }
                                scan = line_end + 1;
                            }
                            out.push_str(&input[i..close_end]);
                            i = close_end;
                            continue;
                        }
                    }
                }
            }
        }

        // Skip HTML tags and protected tag bodies (<pre>, <code>, <tg-button>)
        if bytes[i] == b'<' {
            let mut matched_protected = None;
            for (open_pat, close_pat) in [
                ("<pre", "</pre>"),
                ("<code", "</code>"),
                ("<tg-button", "</tg-button>"),
            ] {
                if let Some((_inner_start, _inner_end, full_end)) =
                    scan_html_protected_tag(input, i, open_pat, close_pat)
                {
                    matched_protected = Some(full_end);
                    break;
                }
            }
            if let Some(full_end) = matched_protected {
                out.push_str(&input[i..full_end]);
                i = full_end;
                continue;
            }
            if let Some(rel_gt) = input[i + 1..].find('>') {
                let tag_end = i + 1 + rel_gt + 1;
                out.push_str(&input[i..tag_end]);
                i = tag_end;
                continue;
            }
        }

        if bytes[i] == b'`' {
            let tick_start = i;
            while i < len && bytes[i] == b'`' {
                i += 1;
            }
            let tick_count = i - tick_start;
            let mut j = i;
            let mut closed = false;
            while j < len && bytes[j] != b'\n' && bytes[j] != b'\r' {
                if bytes[j] == b'`' {
                    let close_start = j;
                    while j < len && bytes[j] == b'`' {
                        j += 1;
                    }
                    if j - close_start == tick_count {
                        out.push_str(&input[tick_start..j]);
                        i = j;
                        closed = true;
                        break;
                    }
                } else {
                    j += 1;
                }
            }
            if !closed {
                out.push_str(&input[tick_start..i]);
            }
            continue;
        }

        if i + 1 < len && bytes[i] == b'+' && bytes[i + 1] == b'+' {
            let preceded_by_ident =
                i > 0 && (bytes[i - 1].is_ascii_alphanumeric() || bytes[i - 1] == b'_');
            let content_start = i + 2;
            if !preceded_by_ident
                && content_start < len
                && input[content_start..]
                    .chars()
                    .next()
                    .is_some_and(|c| !c.is_whitespace() && c != '+')
            {
                let line_end = input[content_start..]
                    .find(['\n', '\r'])
                    .map_or(len, |rel| content_start + rel);
                if let Some(rel_end) = input[content_start..line_end].find("++") {
                    let end = content_start + rel_end;
                    if end > content_start
                        && input[..end]
                            .chars()
                            .next_back()
                            .is_some_and(|c| !c.is_whitespace() && c != '+')
                    {
                        out.push_str("<u>");
                        out.push_str(&input[content_start..end]);
                        out.push_str("</u>");
                        i = end + 2;
                        continue;
                    }
                }
            }
        }

        let ch = input[i..].chars().next().unwrap_or('\0');
        out.push(ch);
        i += ch.len_utf8();
    }

    out
}

// ── Public API ──

pub fn format_as_expandable_quote(html: &str) -> String {
    let trimmed = html.trim();
    if trimmed.is_empty() {
        return String::new();
    }
    if trimmed.starts_with("<blockquote expandable>") && trimmed.ends_with("</blockquote>") {
        return trimmed.to_string();
    }
    format!("<blockquote expandable>{trimmed}</blockquote>")
}

pub fn format_conditional_expandable_quote(html: &str, min_length: usize) -> String {
    let trimmed = html.trim();
    if trimmed.is_empty() {
        return String::new();
    }
    if trimmed.starts_with("<blockquote expandable>") && trimmed.ends_with("</blockquote>") {
        return trimmed.to_string();
    }
    let stripped = HTML_TAG_STRIP_RE.replace_all(trimmed, "");
    let text_content = stripped.trim();
    let line_count = text_content.matches('\n').count();
    if text_content.chars().count() < min_length && line_count < 3 {
        return trimmed.to_string();
    }
    format!("<blockquote expandable>{trimmed}</blockquote>")
}

fn is_structural_line(line: &str) -> bool {
    let t = line.trim();
    let Some(&first) = t.as_bytes().first() else {
        return true;
    };
    match first {
        b'`' | b'~' => FENCE_LINE_RE.is_match(t),
        b'_' => PLACEHOLDER_LINE_RE.is_match(t) || HR_LINE_RE.is_match(t),
        b'|' => PIPE_LINE_RE.is_match(t),
        b'#' => HEADING_LINE_RE.is_match(t),
        b'-' | b'*' => HR_LINE_RE.is_match(t),
        b'<' => STRUCTURAL_TAG_LINE_RE.is_match(t),
        _ => false,
    }
}

#[inline]
fn parse_fence_marker(line: &str) -> Option<(u8, usize, bool)> {
    let bytes = line.as_bytes();
    let mut spaces = 0usize;
    while spaces < bytes.len() && spaces < 3 && bytes[spaces] == b' ' {
        spaces += 1;
    }
    let ch = *bytes.get(spaces)?;
    if ch != b'`' && ch != b'~' {
        return None;
    }
    let mut len = 0usize;
    while spaces + len < bytes.len() && bytes[spaces + len] == ch {
        len += 1;
    }
    if len < 3 {
        return None;
    }
    let rest = &bytes[spaces + len..];
    let trailing_ws_only = rest.iter().all(|&b| b == b' ' || b == b'\t');
    if ch == b'`' && !trailing_ws_only && rest.contains(&b'`') {
        return None;
    }
    Some((ch, len, trailing_ws_only))
}

#[inline]
fn update_fence_state(fence: &mut Option<(u8, usize)>, line: &str) -> bool {
    let Some((ch, len, trailing_ws_only)) = parse_fence_marker(line) else {
        return false;
    };
    match *fence {
        None => {
            *fence = Some((ch, len));
            true
        }
        Some((open_ch, open_len)) => {
            if ch == open_ch && len >= open_len && trailing_ws_only {
                *fence = None;
                true
            } else {
                false
            }
        }
    }
}

pub fn preserve_rich_markdown_line_breaks(markdown: &str) -> String {
    if markdown.is_empty() {
        return String::new();
    }

    let mut out = String::with_capacity(markdown.len() + 64);
    let mut fence: Option<(u8, usize)> = None;
    let mut auto_quote_continuation = false;
    let mut iter = markdown
        .split('\n')
        .map(|l| l.strip_suffix('\r').unwrap_or(l))
        .peekable();
    let mut first = true;

    while let Some(line) = iter.next() {
        if !first {
            out.push('\n');
        }
        first = false;

        let trimmed = line.trim();
        if update_fence_state(&mut fence, line) {
            auto_quote_continuation = false;
            out.push_str(line);
            continue;
        }
        if fence.is_some() {
            out.push_str(line);
            continue;
        }
        if trimmed.is_empty() || is_structural_line(line) {
            auto_quote_continuation = false;
            out.push_str(line);
            continue;
        }

        let next_is_break_candidate = iter.peek().is_some_and(|next| {
            let nt = next.trim();
            !nt.is_empty() && !is_structural_line(next) && parse_fence_marker(next).is_none()
        });

        let mut handled = false;
        if line.contains("[!") {
            if let Some(caps) = CALLOUT_MD_LINE_RE.captures(line) {
                let raw_prefix = caps.get(1).map(|m| m.as_str().trim());
                let prefix = if raw_prefix.is_some_and(|p| p.starts_with("**>")) {
                    "**> "
                } else {
                    "> "
                };
                let kind = caps[2].to_ascii_uppercase();
                let badge = callout_badge_md(&kind);
                let rest_raw = caps.get(3).map(|m| m.as_str().trim()).unwrap_or("");
                let rest = LEADING_EMPH_RE.replace(rest_raw, "");
                auto_quote_continuation = raw_prefix.is_none();
                out.push_str(prefix);
                out.push_str(badge);
                if !rest.is_empty() {
                    out.push_str(": ");
                    out.push_str(rest.as_ref());
                }
                if next_is_break_candidate {
                    out.push_str("  ");
                }
                handled = true;
            }
        }
        if handled {
            continue;
        }

        if (line.starts_with(' ') || line.starts_with('\t')) && line.contains('>') {
            if let Some(caps) = INDENTED_QUOTE_MD_RE.captures(line) {
                auto_quote_continuation = false;
                let q_prefix = if caps[1].trim().starts_with("**>") {
                    "**> "
                } else {
                    "> "
                };
                out.push_str(q_prefix);
                out.push_str(caps[2].trim_end());
                if next_is_break_candidate {
                    out.push_str("  ");
                }
                continue;
            }
        }

        let processed_cow = if line.contains("[!") {
            INLINE_CALLOUT_MD_RE.replace_all(line, |caps: &Captures<'_>| {
                let kind = caps[1].to_ascii_uppercase();
                format!("{}: ", callout_badge_md(&kind))
            })
        } else {
            Cow::Borrowed(line)
        };
        let pt = processed_cow.trim();

        if auto_quote_continuation
            && !QUOTE_START_RE.is_match(pt)
            && !BULLET_LIST_START_RE.is_match(pt)
            && !ORDERED_LIST_START_RE.is_match(pt)
        {
            out.push_str("> ");
            out.push_str(processed_cow.trim_start().trim_end());
        } else {
            if QUOTE_START_RE.is_match(pt) {
                auto_quote_continuation = false;
            }
            out.push_str(processed_cow.trim_end());
        }
        if next_is_break_candidate {
            out.push_str("  ");
        }
    }

    out
}

pub fn details_fallback_header(is_fa: bool) -> &'static str {
    if is_fa {
        "نمایش پاسخ کامل"
    } else {
        "Expand for full answer"
    }
}

fn extract_markdown_heading(processed: &str) -> Option<String> {
    let first = processed.lines().find(|l| !l.trim().is_empty())?.trim();
    let caps = H1_3_RE.captures(first)?;
    let cleaned: String = caps[1]
        .chars()
        .filter(|c| !matches!(c, '*' | '_' | '`' | '~'))
        .collect();
    let collapsed = cleaned.split_whitespace().collect::<Vec<_>>().join(" ");
    if collapsed.is_empty() {
        None
    } else {
        Some(collapsed)
    }
}

#[inline]
fn scan_inline_code_close(
    bytes: &[u8],
    after_open: usize,
    tick_count: usize,
    line_end: usize,
) -> Option<usize> {
    let mut pos = after_open;
    while pos < line_end {
        if bytes[pos] == b'`' {
            let mut m = 0usize;
            while pos + m < line_end && bytes[pos + m] == b'`' {
                m += 1;
            }
            if m == tick_count {
                return Some(pos + m);
            }
            pos += m;
        } else {
            pos += 1;
        }
    }
    None
}

#[inline]
fn strip_commonmark_code_padding(raw: &str, tick_count: usize) -> &str {
    if tick_count >= 2
        && raw.len() >= 2
        && raw.starts_with(' ')
        && raw.ends_with(' ')
        && raw.bytes().any(|b| b != b' ')
    {
        &raw[1..raw.len() - 1]
    } else {
        raw
    }
}

/// Matches a balanced HTML tag starting at `start` (e.g. `<code ...>...</code>`)
/// in O(n) with zero allocations. Returns `(inner_start, inner_end, full_end)`.
fn scan_html_protected_tag(
    input: &str,
    start: usize,
    open_prefix: &str,
    close_tag: &str,
) -> Option<(usize, usize, usize)> {
    let bytes = input.as_bytes();
    let open_bytes = open_prefix.as_bytes();
    if bytes
        .get(start..start + open_bytes.len())?
        .eq_ignore_ascii_case(open_bytes)
        && matches!(
            bytes.get(start + open_bytes.len()).copied(),
            Some(b'>' | b' ' | b'\t' | b'\r' | b'\n')
        )
    {
        let rel_gt = input[start + open_bytes.len()..].find('>')?;
        let inner_start = start + open_bytes.len() + rel_gt + 1;
        let rel_close = find_ascii_ci(&input[inner_start..], close_tag)?;
        let inner_end = inner_start + rel_close;
        return Some((inner_start, inner_end, inner_end + close_tag.len()));
    }
    None
}

/// Masks fenced code blocks (```` ``` ```` / `~~~`), CommonMark multi-backtick inline code spans,
/// and balanced HTML `<code>`/`<pre>` tags with `\u{E000}RCODE{idx}\u{E001}` placeholders so
/// block-level regexes neither get swallowed by inline code examples nor split across code spans.
fn mask_code_spans_and_fences(input: &str) -> (Cow<'_, str>, Vec<String>) {
    let has_tick = input.contains('`');
    let has_tilde = input.contains("~~~");
    let has_html_code = contains_ascii_ci(input, "<code") || contains_ascii_ci(input, "<pre");
    if !has_tick && !has_tilde && !has_html_code {
        return (Cow::Borrowed(input), Vec::new());
    }

    let bytes = input.as_bytes();
    let len = bytes.len();
    let mut out = String::new();
    let mut spans: Vec<String> = Vec::new();
    let mut last_copy = 0usize;
    let mut i = 0usize;

    while i < len {
        let at_line_start = i == 0 || bytes[i - 1] == b'\n';
        if at_line_start && (has_tick || has_tilde) {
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
                    let info_end = memchr::memchr(b'\n', &bytes[ws + fence_len..])
                        .map_or(len, |p| ws + fence_len + p);
                    let valid_open =
                        fence_ch == b'~' || !bytes[ws + fence_len..info_end].contains(&b'`');
                    if valid_open {
                        let mut scan = if info_end < len { info_end + 1 } else { len };
                        let mut close_end = len;
                        while scan < len {
                            let line_nl = memchr::memchr(b'\n', &bytes[scan..])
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
                        out.push_str(&input[last_copy..i]);
                        let idx = spans.len();
                        spans.push(input[i..close_end].to_string());
                        out.push_str(&format!("\u{E000}RCODE{idx}\u{E001}"));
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
            let line_end = memchr::memchr2(b'\n', b'\r', &bytes[i + k..])
                .map_or(len, |p| i + k + p);
            if let Some(close_end) = scan_inline_code_close(bytes, i + k, k, line_end) {
                if close_end > i + 2 * k {
                    if out.is_empty() {
                        out.reserve(len);
                    }
                    out.push_str(&input[last_copy..i]);
                    let idx = spans.len();
                    spans.push(input[i..close_end].to_string());
                    out.push_str(&format!("\u{E000}RCODE{idx}\u{E001}"));
                    i = close_end;
                    last_copy = close_end;
                    continue;
                }
            }
            i += k;
            continue;
        }

        if has_html_code && bytes[i] == b'<' {
            let matched_end = scan_html_protected_tag(input, i, "<code", "</code>")
                .or_else(|| scan_html_protected_tag(input, i, "<pre", "</pre>"))
                .map(|(_, _, full_end)| full_end);
            if let Some(full_end) = matched_end {
                if out.is_empty() {
                    out.reserve(len);
                }
                out.push_str(&input[last_copy..i]);
                let idx = spans.len();
                spans.push(input[i..full_end].to_string());
                out.push_str(&format!("\u{E000}RCODE{idx}\u{E001}"));
                i = full_end;
                last_copy = full_end;
                continue;
            }
        }

        i += 1;
    }

    if spans.is_empty() {
        return (Cow::Borrowed(input), spans);
    }
    out.push_str(&input[last_copy..]);
    (Cow::Owned(out), spans)
}

/// Converts inline Markdown (`**bold**`, `*italic*`, `_italic_`, `~~strike~~`,
/// `==highlight==`, `` `code` ``, `[label](url)`) inside `<aside>` HTML blocks
/// to HTML tags because TDLib does not parse Markdown inside inline HTML blocks.
fn normalize_inline_block_markdown(raw: &str) -> String {
    if !raw.contains(['`', '<', '=', '*', '_', '~']) && !raw.contains("](") {
        return raw.to_string();
    }

    let mut stashed: Vec<String> = Vec::new();
    let stash = |stashed: &mut Vec<String>, val: String| -> String {
        let ph = format!("\u{E000}RBLK{}\u{E001}", stashed.len());
        stashed.push(val);
        ph
    };

    // Single left-to-right pass over backtick spans and HTML <code>/<pre> tags so
    // backtick-quoted `<code>` never swallows closing backticks or desyncs later spans.
    let mut inner =
        if raw.contains('`') || contains_ascii_ci(raw, "<code") || contains_ascii_ci(raw, "<pre") {
            let bytes = raw.as_bytes();
            let len = bytes.len();
            let mut buf = String::with_capacity(len);
            let mut last = 0usize;
            let mut i = 0usize;
            while i < len {
                if bytes[i] == b'`' {
                    let mut k = 0usize;
                    while i + k < len && bytes[i + k] == b'`' {
                        k += 1;
                    }
                    let line_end = memchr::memchr2(b'\n', b'\r', &bytes[i + k..])
                        .map_or(len, |p| i + k + p);
                    if let Some(close_end) = scan_inline_code_close(bytes, i + k, k, line_end) {
                        if close_end > i + 2 * k {
                            let code_raw = &raw[i + k..close_end - k];
                            let code_inner = strip_commonmark_code_padding(code_raw, k);
                            buf.push_str(&raw[last..i]);
                            buf.push_str(&stash(
                                &mut stashed,
                                format!("<code>{}</code>", escape_html(code_inner)),
                            ));
                            i = close_end;
                            last = close_end;
                            continue;
                        }
                    }
                    i += k;
                    continue;
                }
                if bytes[i] == b'<' {
                    let matched_end = scan_html_protected_tag(raw, i, "<code", "</code>")
                        .or_else(|| scan_html_protected_tag(raw, i, "<pre", "</pre>"))
                        .map(|(_, _, full_end)| full_end);
                    if let Some(full_end) = matched_end {
                        buf.push_str(&raw[last..i]);
                        buf.push_str(&stash(&mut stashed, raw[i..full_end].to_string()));
                        i = full_end;
                        last = full_end;
                        continue;
                    }
                }
                i += 1;
            }
            buf.push_str(&raw[last..]);
            buf
        } else {
            raw.to_string()
        };

    if inner.contains("](") {
        replace_cow_fn(&mut inner, &MD_LINK_HTTP_RE, |caps: &Captures<'_>| {
            let label = &caps[1];
            let raw_url = &caps[2];
            if let Some(safe_url) = sanitize_url(raw_url) {
                let open_tag = stash(
                    &mut stashed,
                    format!("<a href=\"{}\">", escape_html_attr(&safe_url)),
                );
                format!("{open_tag}{label}</a>")
            } else {
                caps[0].to_string()
            }
        });
    }
    if inner.contains("==") {
        replace_cow_str(&mut inner, &HIGHLIGHT_MD_RE, "<mark>$1</mark>");
    }
    if inner.contains("***") {
        replace_cow_str(&mut inner, &BOLD_ITALIC_STAR_RE, "<b><i>$1</i></b>");
    }
    if inner.contains("**") {
        replace_cow_str(&mut inner, &CELL_BOLD_RE, "<b>$1</b>");
    }
    if inner.contains('*') {
        inner = replace_star_italic(&inner);
    }
    if inner.contains('_') {
        inner = replace_underscore_italic(&inner);
    }
    if inner.contains("~~") {
        inner = replace_strikethrough(&inner);
    }

    restore_placeholders(inner, "RBLK", &stashed)
}

/// Normalizes `<footer>...</footer>` content for Telegram Bot API 10.4.
/// Telegram footers only render plain text and `<mark>` (`==highlight==`); unsupported HTML
/// tags (`<b>`, `<i>`, `<u>`, `<s>`, `<code>`, `<a>`, etc.) and raw markdown delimiters
/// (`**`, `*`, `_`, `~~`, backticks, `[label](url)`) are stripped cleanly to plain text.
fn normalize_footer_markdown(raw: &str) -> String {
    if !raw.contains(['`', '<', '=', '*', '_', '~']) && !raw.contains("](") {
        return raw.to_string();
    }

    let mut stashed: Vec<String> = Vec::new();
    let stash = |stashed: &mut Vec<String>, val: String| -> String {
        let ph = format!("\u{E000}RFTR{}\u{E001}", stashed.len());
        stashed.push(val);
        ph
    };

    // Single left-to-right pass to unwrap backtick code spans and <code>/<pre> tags to plain text
    // while shielding their inner text from ==highlight== or emphasis stripping.
    let mut inner =
        if raw.contains('`') || contains_ascii_ci(raw, "<code") || contains_ascii_ci(raw, "<pre") {
            let bytes = raw.as_bytes();
            let len = bytes.len();
            let mut buf = String::with_capacity(len);
            let mut last = 0usize;
            let mut i = 0usize;
            while i < len {
                if bytes[i] == b'`' {
                    let mut k = 0usize;
                    while i + k < len && bytes[i + k] == b'`' {
                        k += 1;
                    }
                    let line_end = memchr::memchr2(b'\n', b'\r', &bytes[i + k..])
                        .map_or(len, |p| i + k + p);
                    if let Some(close_end) = scan_inline_code_close(bytes, i + k, k, line_end) {
                        if close_end > i + 2 * k {
                            let code_raw = &raw[i + k..close_end - k];
                            let code_inner = strip_commonmark_code_padding(code_raw, k);
                            buf.push_str(&raw[last..i]);
                            buf.push_str(&stash(&mut stashed, escape_html(code_inner)));
                            i = close_end;
                            last = close_end;
                            continue;
                        }
                    }
                    i += k;
                    continue;
                }
                if bytes[i] == b'<' {
                    let matched = scan_html_protected_tag(raw, i, "<code", "</code>")
                        .or_else(|| scan_html_protected_tag(raw, i, "<pre", "</pre>"));
                    if let Some((inner_start, inner_end, full_end)) = matched {
                        buf.push_str(&raw[last..i]);
                        let stripped = HTML_TAG_STRIP_RE.replace_all(&raw[inner_start..inner_end], "");
                        buf.push_str(&stash(&mut stashed, stripped.into_owned()));
                        i = full_end;
                        last = full_end;
                        continue;
                    }
                }
                i += 1;
            }
            buf.push_str(&raw[last..]);
            buf
        } else {
            raw.to_string()
        };

    if inner.contains('<') {
        inner = strip_html_except_mark(&inner);
    }
    if inner.contains("](") {
        replace_cow_fn(&mut inner, &MD_LINK_ANY_RE, |caps: &Captures<'_>| {
            caps[1].to_string()
        });
    }
    if inner.contains("==") {
        replace_cow_str(&mut inner, &HIGHLIGHT_MD_RE, "<mark>$1</mark>");
    }
    if inner.contains("***") {
        replace_cow_str(&mut inner, &BOLD_ITALIC_STAR_RE, "$1");
    }
    if inner.contains("**") {
        replace_cow_str(&mut inner, &CELL_BOLD_RE, "$1");
    }
    if inner.contains('*') {
        inner = replace_star_italic_with(&inner, "", "");
    }
    if inner.contains('_') {
        inner = replace_underscore_italic_with(&inner, "", "");
    }
    if inner.contains("~~") {
        inner = replace_strikethrough_with(&inner, "", "");
    }

    restore_placeholders(inner, "RFTR", &stashed)
}

/// Strips all HTML tags except exact `<mark>` and `</mark>` (case-insensitive, no attrs).
fn strip_html_except_mark(input: &str) -> String {
    let bytes = input.as_bytes();
    let len = bytes.len();
    let mut out = String::with_capacity(len);
    let mut last = 0usize;
    let mut i = 0usize;
    while let Some(rel) = memchr::memchr(b'<', &bytes[i..]) {
        let start = i + rel;
        let next = bytes.get(start + 1).copied();
        let looks_like_tag = next.is_some_and(|b| b.is_ascii_alphabetic() || b == b'/');
        if looks_like_tag {
            if let Some(rel_gt) = memchr::memchr(b'>', &bytes[start + 1..]) {
                let end = start + 1 + rel_gt + 1;
                let tag = &input[start..end];
                if tag.eq_ignore_ascii_case("<mark>") || tag.eq_ignore_ascii_case("</mark>") {
                    i = end;
                    continue;
                }
                out.push_str(&input[last..start]);
                i = end;
                last = end;
                continue;
            }
        }
        i = start + 1;
    }
    if last == 0 {
        return input.to_string();
    }
    out.push_str(&input[last..]);
    out
}

fn restore_placeholders(text: String, prefix: &str, items: &[String]) -> String {
    if items.is_empty() || !text.contains('\u{E000}') {
        return text;
    }
    const OPEN: &str = "\u{E000}";
    let open_bytes = OPEN.as_bytes();
    let close_str = "\u{E001}";
    let prefix_bytes = prefix.as_bytes();
    let bytes = text.as_bytes();
    let len = bytes.len();
    let mut out = String::with_capacity(len);
    let mut cursor = 0usize;
    let mut pos = 0usize;
    let mut replaced_any = false;

    while pos < len {
        let Some(rel) = memchr::memchr(open_bytes[0], &bytes[pos..]) else {
            break;
        };
        let start = pos + rel;
        if !bytes[start..].starts_with(open_bytes) {
            pos = start + 1;
            continue;
        }
        let after_open = start + open_bytes.len();
        if !bytes[after_open..].starts_with(prefix_bytes) {
            pos = after_open;
            continue;
        }
        let num_start = after_open + prefix_bytes.len();
        let mut num_end = num_start;
        while num_end < len && bytes[num_end].is_ascii_digit() {
            num_end += 1;
        }
        if num_end > num_start && text[num_end..].starts_with(close_str) {
            if let Ok(idx) = text[num_start..num_end].parse::<usize>() {
                if let Some(val) = items.get(idx) {
                    out.push_str(&text[cursor..start]);
                    out.push_str(val);
                    cursor = num_end + close_str.len();
                    pos = cursor;
                    replaced_any = true;
                    continue;
                }
            }
        }
        pos = num_start;
    }

    if !replaced_any {
        return text;
    }
    out.push_str(&text[cursor..]);
    out
}

/// Converts inline Markdown inside `<aside>...</aside>` HTML blocks to HTML tags,
/// and normalizes `<footer>...</footer>` blocks to Telegram Bot API 10.4 plain text + `<mark>`.
fn normalize_aside_inline_markdown(md: &str) -> String {
    if !contains_ascii_ci(md, "<aside") && !contains_ascii_ci(md, "<footer") {
        return md.to_string();
    }
    let (masked, code_spans) = mask_code_spans_and_fences(md);
    let mut out = if contains_ascii_ci(masked.as_ref(), "<aside") {
        HTML_ASIDE_RE
            .replace_all(masked.as_ref(), |caps: &Captures<'_>| {
                let full = &caps[0];
                let open_end = full.find('>').map(|i| i + 1).unwrap_or(7);
                let open_tag = &full[..open_end];
                let restored_inner =
                    restore_placeholders(caps[1].to_string(), "RCODE", &code_spans);
                let inner = normalize_inline_block_markdown(&restored_inner);
                format!("{open_tag}{inner}</aside>")
            })
            .into_owned()
    } else {
        masked.into_owned()
    };
    if contains_ascii_ci(&out, "<footer") {
        out = HTML_FOOTER_RE
            .replace_all(&out, |caps: &Captures<'_>| {
                let full = &caps[0];
                let open_end = full.find('>').map(|i| i + 1).unwrap_or(8);
                let open_tag = &full[..open_end];
                let restored_inner =
                    restore_placeholders(caps[1].to_string(), "RCODE", &code_spans);
                let inner = normalize_footer_markdown(&restored_inner);
                format!("{open_tag}{inner}</footer>")
            })
            .into_owned();
    }
    restore_placeholders(out, "RCODE", &code_spans)
}

/// Applies `transform` only to regions outside fenced code blocks (```` ``` ```` / `~~~`)
/// and inline backtick spans, leaving code examples verbatim.
fn transform_outside_code_spans<F>(input: &str, mut transform: F) -> String
where
    F: FnMut(&str) -> String,
{
    if input.is_empty() || (!input.contains('`') && !input.contains("~~~")) {
        return transform(input);
    }
    let bytes = input.as_bytes();
    let len = bytes.len();
    let mut out = String::with_capacity(len);
    let mut plain_start = 0usize;
    let mut i = 0usize;

    while i < len {
        let at_line_start = i == 0 || bytes[i - 1] == b'\n';
        if at_line_start {
            let mut ws = i;
            while ws < len && (bytes[ws] == b' ' || bytes[ws] == b'\t') {
                ws += 1;
            }
            if ws < len && (bytes[ws] == b'`' || bytes[ws] == b'~') {
                let fence_ch = bytes[ws];
                let mut fence_len = 0usize;
                while ws + fence_len < len && bytes[ws + fence_len] == fence_ch {
                    fence_len += 1;
                }
                if fence_len >= 3 {
                    let info_end = memchr::memchr(b'\n', &bytes[ws + fence_len..])
                        .map(|p| ws + fence_len + p)
                        .unwrap_or(len);
                    let valid_open =
                        fence_ch == b'~' || !bytes[ws + fence_len..info_end].contains(&b'`');
                    if valid_open {
                        if plain_start < i {
                            out.push_str(&transform(&input[plain_start..i]));
                        }
                        let mut scan = if info_end < len { info_end + 1 } else { len };
                        let mut close_end = len;
                        while scan < len {
                            let line_nl = memchr::memchr(b'\n', &bytes[scan..])
                                .map(|p| scan + p)
                                .unwrap_or(len);
                            let mut cws = scan;
                            while cws < line_nl && (bytes[cws] == b' ' || bytes[cws] == b'\t') {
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
                        out.push_str(&input[i..close_end]);
                        i = close_end;
                        plain_start = close_end;
                        continue;
                    }
                }
            }
        }

        if bytes[i] == b'`' {
            let mut k = 0usize;
            while i + k < len && bytes[i + k] == b'`' {
                k += 1;
            }
            let line_end = memchr::memchr(b'\n', &bytes[i + k..])
                .map(|p| i + k + p)
                .unwrap_or(len);
            let mut pos = i + k;
            let mut found_close = None;
            while pos < line_end {
                if bytes[pos] == b'`' {
                    let mut m = 0usize;
                    while pos + m < line_end && bytes[pos + m] == b'`' {
                        m += 1;
                    }
                    if m == k {
                        found_close = Some(pos + m);
                        break;
                    }
                    pos += m;
                } else {
                    pos += 1;
                }
            }
            if let Some(close_end) = found_close {
                if plain_start < i {
                    out.push_str(&transform(&input[plain_start..i]));
                }
                out.push_str(&input[i..close_end]);
                i = close_end;
                plain_start = close_end;
                continue;
            }
            i += k;
            continue;
        }
        i += 1;
    }

    if plain_start < len {
        out.push_str(&transform(&input[plain_start..len]));
    }
    out
}

#[inline]
fn is_inline_paren_wrapped(text: &str, start: usize, end: usize) -> bool {
    let matched = &text[start..end];
    if matched.contains('\n') {
        return false;
    }
    let before_trim = text[..start].trim_end_matches([' ', '\t']);
    let after_trim = text[end..].trim_start_matches([' ', '\t']);
    before_trim.ends_with('(') && after_trim.starts_with(')')
}

fn has_real_details_block(input: &str) -> bool {
    if !contains_ascii_ci(input, "<details") || !contains_ascii_ci(input, "</details>") {
        return false;
    }
    let (masked, _) = mask_code_spans_and_fences(input);
    if !contains_ascii_ci(masked.as_ref(), "<details") {
        return false;
    }
    for m in DETAILS_BLOCK_RE.find_iter(masked.as_ref()) {
        if !is_inline_paren_wrapped(masked.as_ref(), m.start(), m.end()) {
            return true;
        }
    }
    false
}

pub fn sanitize_unclosed_rich_tags(input: &str) -> String {
    sanitize_malformed_rich_tags_outside_code(input)
}

pub fn normalize_tg_emoji_attrs(input: &str) -> String {
    if !contains_ascii_ci(input, "<tg-emoji") {
        return input.to_string();
    }
    transform_outside_code_spans(input, |plain| {
        TG_EMOJI_OPEN_RE
            .replace_all(plain, |caps: &Captures<'_>| {
                let fixed = TG_EMOJI_ID_ATTR_RE.replace_all(&caps[1], "${1}emoji-id=${2}");
                format!("<tg-emoji{fixed}>")
            })
            .into_owned()
    })
}

pub fn enforce_max_buttons_per_row(input: &str) -> String {
    if !contains_ascii_ci(input, "<tg-button-row") {
        return input.to_string();
    }
    let (masked, code_spans) = mask_code_spans_and_fences(input);
    if !contains_ascii_ci(masked.as_ref(), "<tg-button-row") {
        return input.to_string();
    }
    let replaced = TG_BUTTON_ROW_FULL_RE.replace_all(masked.as_ref(), |caps: &Captures<'_>| {
        let row_attrs = &caps[1];
        let buttons: Vec<&str> = HTML_TG_BUTTON_RE
            .find_iter(&caps[2])
            .map(|m| m.as_str())
            .collect();
        if buttons.is_empty() {
            return String::new();
        }
        if buttons.len() <= 8 {
            return caps[0].to_string();
        }
        buttons
            .chunks(8)
            .map(|chunk| {
                format!(
                    "<tg-button-row{row_attrs}>{}</tg-button-row>",
                    chunk.join("")
                )
            })
            .collect::<Vec<_>>()
            .join("\n")
    });
    match replaced {
        Cow::Borrowed(_) => input.to_string(),
        Cow::Owned(s) => restore_placeholders(s, "RCODE", &code_spans),
    }
}

pub fn extract_no_collapse_directive(raw: &str) -> (String, bool) {
    if raw.is_empty() {
        return (String::new(), false);
    }
    let mut found = false;
    let out = transform_outside_code_spans(raw, |masked| {
        if !NO_COLLAPSE_CHECK_RE.is_match(masked) {
            return masked.to_string();
        }
        found = true;
        let s1 = NO_COLLAPSE_LEAD_RE.replace_all(masked, "");
        let s2 = NO_COLLAPSE_TRAIL_RE.replace_all(&s1, "");
        NO_COLLAPSE_INLINE_RE
            .replace_all(&s2, |caps: &Captures<'_>| {
                let m = caps.get(0).unwrap();
                let before_non_ws = s2[..m.start()]
                    .chars()
                    .next_back()
                    .is_some_and(|c| !c.is_whitespace());
                let after_non_ws = s2[m.end()..]
                    .chars()
                    .next()
                    .is_some_and(|c| !c.is_whitespace());
                if before_non_ws && after_non_ws {
                    " "
                } else {
                    ""
                }
            })
            .into_owned()
    });
    (out, found)
}

/// Removes `<tg-thinking>...</tg-thinking>` blocks and stray `<tg-thinking>` tags outside code
/// spans because `thinking` is draft-only in Telegram Bot API 10.4 and invalid in `sendRichMessage`.
fn strip_tg_thinking_outside_code(input: &str) -> String {
    if !contains_ascii_ci(input, "<tg-thinking") && !contains_ascii_ci(input, "</tg-thinking") {
        return input.to_string();
    }
    transform_outside_code_spans(input, |plain| {
        if !contains_ascii_ci(plain, "<tg-thinking") && !contains_ascii_ci(plain, "</tg-thinking") {
            return plain.to_string();
        }
        let mut s = plain.to_string();
        if contains_ascii_ci(&s, "</tg-thinking>") {
            replace_cow_str(&mut s, &TG_THINKING_CLOSED_RE, "");
        }
        if contains_ascii_ci(&s, "<tg-thinking") {
            replace_cow_str(&mut s, &TG_THINKING_OPEN_RE, "");
        }
        if contains_ascii_ci(&s, "</tg-thinking") {
            s = s.replace("</tg-thinking>", "");
        }
        s
    })
}

/// Normalizes leading fake emoji checkboxes (`☑`/`☑️`/`☐`) to GFM `- [x] ` / `- [ ] ` outside code spans.
fn normalize_fake_checkboxes_outside_code(input: &str) -> String {
    if !input.contains('☑') && !input.contains('☐') {
        return input.to_string();
    }
    transform_outside_code_spans(input, |plain| {
        if !plain.contains('☑') && !plain.contains('☐') {
            return plain.to_string();
        }
        FAKE_CHECKBOX_LINE_RE
            .replace_all(plain, |caps: &Captures<'_>| {
                let indent = caps.get(1).map(|m| m.as_str()).unwrap_or("");
                if caps.get(2).is_some() {
                    format!("{indent}- [x] ")
                } else {
                    format!("{indent}- [ ] ")
                }
            })
            .into_owned()
    })
}

/// Wraps bare/unclosed RichMessage syntax tag examples (e.g. `(<tg-button-row><tg-button>)`,
/// `<tg-collage>` without `</tg-collage>`, unclosed `<details>`, `<aside>`, `<footer>`) in inline
/// code spans using per-tag depth-stack pairing so TDLib does not reject the payload with HTTP 400.
fn sanitize_malformed_rich_tags_outside_code(input: &str) -> String {
    if !input.contains('<') {
        return input.to_string();
    }
    let has_rich_tag = contains_ascii_ci(input, "<tg-")
        || contains_ascii_ci(input, "</tg-")
        || contains_ascii_ci(input, "<details")
        || contains_ascii_ci(input, "</details")
        || contains_ascii_ci(input, "<summary")
        || contains_ascii_ci(input, "<aside")
        || contains_ascii_ci(input, "</aside")
        || contains_ascii_ci(input, "<cite")
        || contains_ascii_ci(input, "<footer")
        || contains_ascii_ci(input, "</footer");
    if !has_rich_tag {
        return input.to_string();
    }

    // First, guard parenthesized inline tag docs like `(<tg-button-row><tg-button>)` or `(<details>...</details>)`
    let step1 = transform_outside_code_spans(input, |plain| {
        if !plain.contains('(') || !plain.contains('<') {
            return plain.to_string();
        }
        INLINE_PAREN_RICH_TAG_RE
            .replace_all(plain, |caps: &Captures<'_>| {
                let inner = caps[1].trim();
                format!("(`{inner}`)")
            })
            .into_owned()
    });

    // Mask code spans once and perform exact per-tag depth-stack pairing across the non-code surface.
    let (masked, code_spans) = mask_code_spans_and_fences(&step1);
    let masked_str = masked.as_ref();

    struct TagOcc {
        start: usize,
        end: usize,
        paired: bool,
    }

    let mut occs: Vec<TagOcc> = Vec::new();
    let mut stacks: HashMap<String, Vec<usize>> = HashMap::new();

    for caps in RICH_PAIR_TAG_RE.captures_iter(masked_str) {
        let m = caps.get(0).unwrap();
        let is_close = !caps[1].is_empty();
        let name = caps[2].to_ascii_lowercase();
        let idx = occs.len();
        occs.push(TagOcc {
            start: m.start(),
            end: m.end(),
            paired: false,
        });
        if is_close {
            if let Some(open_idx) = stacks.get_mut(&name).and_then(Vec::pop) {
                occs[open_idx].paired = true;
                occs[idx].paired = true;
            }
        } else {
            stacks.entry(name).or_default().push(idx);
        }
    }

    if occs.iter().all(|o| o.paired) {
        return step1;
    }

    let mut out = String::with_capacity(masked_str.len() + 32);
    let mut cursor = 0usize;
    for occ in occs {
        if !occ.paired {
            out.push_str(&masked_str[cursor..occ.start]);
            out.push('`');
            out.push_str(&masked_str[occ.start..occ.end]);
            out.push('`');
            cursor = occ.end;
        }
    }
    out.push_str(&masked_str[cursor..]);
    restore_placeholders(out, "RCODE", &code_spans)
}

fn expand_details_for_html_message(raw: &str, is_fa: bool) -> String {
    if !contains_ascii_ci(raw, "<details") && !contains_ascii_ci(raw, "<summary") {
        return raw.to_string();
    }
    let _ = is_fa;
    let (masked, code_spans) = mask_code_spans_and_fences(raw);
    if !contains_ascii_ci(masked.as_ref(), "<details") {
        return raw.to_string();
    }
    let replaced = DETAILS_MSG_RE.replace_all(masked.as_ref(), |caps: &Captures<'_>| {
        let m = caps.get(0).unwrap();
        if is_inline_paren_wrapped(masked.as_ref(), m.start(), m.end()) {
            return format!("`{}`", m.as_str());
        }
        let clean_sum = caps.get(1).map(|g| g.as_str().trim()).unwrap_or("");
        let content = caps.get(2).map(|g| g.as_str().trim()).unwrap_or("");
        let is_robotic = clean_sum.is_empty() || ROBOTIC_SUMMARY_RE.is_match(clean_sum);
        if !is_robotic {
            format!("<b>{clean_sum}</b>\n\n{content}")
        } else {
            content.to_string()
        }
    });
    match replaced {
        Cow::Borrowed(_) => raw.to_string(),
        Cow::Owned(s) => restore_placeholders(s, "RCODE", &code_spans),
    }
}

/// Wraps `crate::repair_unclosed_markdown` while masking balanced HTML `<code>`/`<pre>`
/// tags (outside backtick spans) so literal backticks inside HTML code never confuse
/// line-level backtick pairing or append bogus trailing backticks.
fn repair_unclosed_markdown_safe(input: &str) -> Cow<'_, str> {
    if !input.contains('`')
        || (!contains_ascii_ci(input, "<code") && !contains_ascii_ci(input, "<pre"))
    {
        return crate::repair_unclosed_markdown(input);
    }
    let bytes = input.as_bytes();
    let len = bytes.len();
    let mut out = String::new();
    let mut html_code: Vec<String> = Vec::new();
    let mut last_copy = 0usize;
    let mut i = 0usize;
    while i < len {
        if bytes[i] == b'`' {
            let mut k = 0usize;
            while i + k < len && bytes[i + k] == b'`' {
                k += 1;
            }
            let line_end = memchr::memchr2(b'\n', b'\r', &bytes[i + k..])
                .map_or(len, |p| i + k + p);
            if let Some(close_end) = scan_inline_code_close(bytes, i + k, k, line_end) {
                if close_end > i + 2 * k {
                    i = close_end;
                    continue;
                }
            }
            i += k;
            continue;
        }
        if bytes[i] == b'<' {
            let matched_end = scan_html_protected_tag(input, i, "<code", "</code>")
                .or_else(|| scan_html_protected_tag(input, i, "<pre", "</pre>"))
                .map(|(_, _, full_end)| full_end);
            if let Some(full_end) = matched_end {
                if out.is_empty() {
                    out.reserve(len);
                }
                out.push_str(&input[last_copy..i]);
                let idx = html_code.len();
                html_code.push(input[i..full_end].to_string());
                out.push_str(&format!("\u{E000}RHCODE{idx}\u{E001}"));
                i = full_end;
                last_copy = full_end;
                continue;
            }
        }
        i += 1;
    }
    if html_code.is_empty() {
        return crate::repair_unclosed_markdown(input);
    }
    out.push_str(&input[last_copy..]);
    let repaired = crate::repair_unclosed_markdown(&out);
    Cow::Owned(restore_placeholders(
        repaired.into_owned(),
        "RHCODE",
        &html_code,
    ))
}

pub fn format_smart_telegram_rich_markdown(
    md: &str,
    is_fa: bool,
    options_json: Option<&str>,
) -> String {
    let opts: RichMarkdownOptions = options_json
        .and_then(|s| serde_json::from_str(s).ok())
        .unwrap_or_default();
    let inject_copy = opts.inject_rich_copy_buttons.unwrap_or(true);
    let no_collapse = opts.no_collapse.unwrap_or(false);
    let min_collapse = opts.min_collapse_length.unwrap_or(200);
    let effective_is_fa = opts.is_fa.unwrap_or(is_fa);

    // Plain-text fast path for short single-line inputs without any markup triggers.
    let raw_trimmed = md.trim();
    if raw_trimmed.is_empty() {
        return String::new();
    }
    if raw_trimmed.len() <= min_collapse
        && !raw_trimmed.contains([
            '<', '[', '*', '_', '`', '~', '|', '>', '#', '+', '☑', '☐', '\n', '\r',
        ])
    {
        return scrub_leaked_internals(raw_trimmed);
    }

    let cleaned_xml = clean_raw_xml_tags(md);
    let scrubbed = scrub_leaked_internals(&cleaned_xml);
    let no_thinking = strip_tg_thinking_outside_code(&scrubbed);
    let repaired = repair_unclosed_markdown_safe(&no_thinking);
    let normalized_cb = normalize_fake_checkboxes_outside_code(&repaired);
    let safe_tags = sanitize_malformed_rich_tags_outside_code(&normalized_cb);
    let cleaned_input = sanitize_markdown_links(&safe_tags);
    let cleaned_input = cleaned_input.trim();
    if cleaned_input.is_empty() {
        return String::new();
    }

    if has_real_details_block(cleaned_input) {
        let (masked, code_spans) = mask_code_spans_and_fences(cleaned_input);
        let replaced = DETAILS_BLOCK_RE
            .replace_all(masked.as_ref(), |caps: &Captures<'_>| {
                let m = caps.get(0).unwrap();
                if is_inline_paren_wrapped(masked.as_ref(), m.start(), m.end()) {
                    return format!("`{}`", m.as_str());
                }
                let open = if caps.get(1).is_some() { " open" } else { "" };
                let sum = caps
                    .get(2)
                    .map(|m| m.as_str().trim())
                    .filter(|s| !s.is_empty())
                    .unwrap_or(if effective_is_fa {
                        "جزئیات"
                    } else {
                        "Details"
                    });
                let body = caps.get(3).map(|m| m.as_str().trim()).unwrap_or("");
                format!("<details{open}>\n<summary>{sum}</summary>\n\n{body}\n</details>")
            })
            .into_owned();
        let mut normalized = restore_placeholders(replaced, "RCODE", &code_spans);
        if inject_copy {
            normalized = inject_rich_code_copy_buttons(&normalized, effective_is_fa);
        }
        if normalized.contains("++") {
            normalized = replace_rich_underline(&normalized);
        }
        let finalized =
            normalize_aside_inline_markdown(&preserve_rich_markdown_line_breaks(&normalized));
        return enforce_max_buttons_per_row(&normalize_tg_emoji_attrs(&finalized));
    }

    // Stash fenced code blocks with language auto-detection & optional copy buttons
    let mut code_blocks: Vec<(String, String)> = Vec::new();
    let mut processed = transform_fenced_code_blocks(
        cleaned_input,
        |full, raw_lang, code_body, rest_after| {
            if rest_after.trim_start().starts_with("<tg-button-row") {
                return full.to_string();
            }
            let mut final_block = full.to_string();
            let trimmed_body = code_body.trim();
            let detected = if !trimmed_body.is_empty() && (raw_lang.is_empty() || inject_copy) {
                Some(detect_code_language_and_label(
                    trimmed_body,
                    raw_lang,
                    effective_is_fa,
                ))
            } else {
                None
            };
            if raw_lang.is_empty() {
                if let Some(ref info) = detected {
                    if !info.lang.is_empty() && info.lang != "code" {
                        let body_no_nl = code_body.strip_suffix('\n').unwrap_or(code_body);
                        let trimmed_full = full.trim_start_matches(' ');
                        let fence_ch = trimmed_full.as_bytes().first().copied().unwrap_or(b'`');
                        let fence_len = trimmed_full
                            .bytes()
                            .take_while(|&b| b == fence_ch)
                            .count()
                            .max(3);
                        let fence_str: String =
                            std::iter::repeat_n(fence_ch as char, fence_len).collect();
                        final_block =
                            format!("{fence_str}{}\n{body_no_nl}\n{fence_str}", info.lang);
                    }
                }
            }
            if inject_copy {
                if let Some(info) = detected {
                    if !info.clean_copy_text.is_empty()
                        && info.clean_copy_text.chars().count() <= MAX_TELEGRAM_COPY_TEXT_LENGTH
                    {
                        final_block.push_str(&format!(
                            "\n\n<tg-button-row><tg-button type=\"copy_text\" text=\"{}\">{}</tg-button></tg-button-row>",
                            escape_html_attr(&info.clean_copy_text),
                            escape_html(&info.copy_label)
                        ));
                    }
                }
            }
            let ph = format!("___CODE_BLOCK_{}___", code_blocks.len());
            code_blocks.push((ph.clone(), final_block));
            ph
        },
    );

    let mut standalone_shell_button_row = String::new();
    if inject_copy && code_blocks.is_empty() && !contains_ascii_ci(&processed, "<tg-button") {
        let shell_items = extract_shell_copy_items(&processed, effective_is_fa);
        let btns: String = shell_items
            .into_iter()
            .filter(|it| {
                !it.clean_copy_text.is_empty()
                    && it.clean_copy_text.chars().count() <= MAX_TELEGRAM_COPY_TEXT_LENGTH
            })
            .take(2)
            .map(|it| {
                format!(
                    "<tg-button type=\"copy_text\" text=\"{}\">{}</tg-button>",
                    escape_html_attr(&it.clean_copy_text),
                    escape_html(&it.copy_label)
                )
            })
            .collect();
        if !btns.is_empty() {
            standalone_shell_button_row = format!("\n\n<tg-button-row>{btns}</tg-button-row>");
        }
    }

    if processed.contains("++") {
        processed = replace_rich_underline(&processed);
    }

    let mut tables: Vec<(String, String)> = Vec::new();
    if processed.contains('|') {
        replace_cow_fn(
            &mut processed,
            &RICH_TABLE_BLOCK_RE,
            |caps: &Captures<'_>| {
                let ph = format!("___TABLE_BLOCK_{}___", tables.len());
                tables.push((ph.clone(), caps[0].trim().to_string()));
                ph
            },
        );
    }

    processed = preserve_rich_markdown_line_breaks(&processed);

    let restore_all = |s: String| -> String {
        if (code_blocks.is_empty() && tables.is_empty()) || !s.contains("___") {
            return s;
        }
        const CODE_PFX: &str = "___CODE_BLOCK_";
        const TABLE_PFX: &str = "___TABLE_BLOCK_";
        const SUFFIX: &str = "___";
        let bytes = s.as_bytes();
        let len = bytes.len();
        let mut out = String::with_capacity(len);
        let mut cursor = 0usize;
        let mut pos = 0usize;
        let mut replaced = false;
        while pos < len {
            let Some(rel) = memchr::memchr(b'_', &bytes[pos..]) else {
                break;
            };
            let start = pos + rel;
            let rest = &s[start..];
            let matched = if let Some(after) = rest.strip_prefix(CODE_PFX) {
                Some((CODE_PFX.len(), after, true))
            } else {
                rest.strip_prefix(TABLE_PFX)
                    .map(|after| (TABLE_PFX.len(), after, false))
            };
            if let Some((pfx_len, after, is_code)) = matched {
                let digits = after.bytes().take_while(u8::is_ascii_digit).count();
                if digits > 0 && after[digits..].starts_with(SUFFIX) {
                    if let Ok(idx) = after[..digits].parse::<usize>() {
                        let block = if is_code {
                            code_blocks.get(idx).map(|(_, b)| b.as_str())
                        } else {
                            tables.get(idx).map(|(_, b)| b.as_str())
                        };
                        if let Some(val) = block {
                            out.push_str(&s[cursor..start]);
                            out.push_str(val);
                            cursor = start + pfx_len + digits + SUFFIX.len();
                            pos = cursor;
                            replaced = true;
                            continue;
                        }
                    }
                }
            }
            pos = start + 1;
        }
        if !replaced {
            return s;
        }
        out.push_str(&s[cursor..]);
        out
    };

    if no_collapse {
        if !standalone_shell_button_row.is_empty() {
            processed.push_str(&standalone_shell_button_row);
        }
        let finalized = normalize_aside_inline_markdown(&restore_all(processed));
        return enforce_max_buttons_per_row(&normalize_tg_emoji_attrs(&finalized));
    }

    let mut visible_len: isize = processed.chars().count() as isize;
    for (ph, block) in &code_blocks {
        visible_len += block.chars().count() as isize - ph.chars().count() as isize;
    }
    for (ph, block) in &tables {
        visible_len += block.chars().count() as isize - ph.chars().count() as isize;
    }
    if visible_len <= min_collapse as isize {
        if !standalone_shell_button_row.is_empty() {
            processed.push_str(&standalone_shell_button_row);
        }
        let finalized = normalize_aside_inline_markdown(&restore_all(processed));
        return enforce_max_buttons_per_row(&normalize_tg_emoji_attrs(&finalized));
    }

    let heading_title = extract_markdown_heading(&processed);
    let header = heading_title
        .as_deref()
        .unwrap_or_else(|| details_fallback_header(effective_is_fa));
    let raw_body = if heading_title.is_some() {
        LEADING_H1_3_STRIP_RE
            .replace(&processed, "")
            .trim()
            .to_string()
    } else {
        processed.trim().to_string()
    };

    let result = if !raw_body.is_empty() {
        format!(
            "<details>\n<summary>{}</summary>\n\n{raw_body}{standalone_shell_button_row}\n</details>",
            escape_html(header)
        )
    } else if !header.is_empty() && min_collapse == 0 {
        format!(
            "<details>\n<summary>{}</summary>\n\n### {header}{standalone_shell_button_row}\n</details>",
            escape_html(details_fallback_header(effective_is_fa))
        )
    } else if !header.is_empty() {
        format!("### {header}{standalone_shell_button_row}")
    } else {
        format!("{raw_body}{standalone_shell_button_row}")
    };

    let finalized = normalize_aside_inline_markdown(&restore_all(result));
    enforce_max_buttons_per_row(&normalize_tg_emoji_attrs(&finalized))
}

fn unwrap_outer_expandable_blockquote(s: &str) -> String {
    const OPEN: &str = "<blockquote expandable>";
    const CLOSE: &str = "</blockquote>";
    if s.starts_with(OPEN) && s.ends_with(CLOSE) && s.len() >= OPEN.len() + CLOSE.len() {
        let inner = &s[OPEN.len()..s.len() - CLOSE.len()];
        if !inner.contains(CLOSE) && !inner.contains("<blockquote") {
            return inner.trim().to_string();
        }
    }
    s.to_string()
}

pub fn format_smart_telegram_message(md: &str, is_fa: bool) -> String {
    format_smart_telegram_message_with_options(md, is_fa, None)
}

pub fn format_smart_telegram_message_with_options(
    md: &str,
    is_fa: bool,
    options_json: Option<&str>,
) -> String {
    let trimmed = md.trim();
    if trimmed.is_empty() {
        return String::new();
    }
    let opts: RichMarkdownOptions = options_json
        .and_then(|j| serde_json::from_str(j).ok())
        .unwrap_or_default();
    let is_fa = opts.is_fa.unwrap_or(is_fa);
    let no_collapse = opts.no_collapse.unwrap_or(false);
    let min_collapse = opts.min_collapse_length.unwrap_or(150);
    let mut raw = expand_details_for_html_message(trimmed, is_fa);

    raw = unwrap_outer_expandable_blockquote(&raw);
    raw = md_to_telegram_html(&raw, is_fa);
    raw = unwrap_outer_expandable_blockquote(&raw);

    let mut header = String::new();
    let mut rest = raw.clone();

    let starts_with_bq = raw
        .trim_start()
        .as_bytes()
        .get(..11)
        .is_some_and(|p| p.eq_ignore_ascii_case(b"<blockquote"));

    if !starts_with_bq {
        if let Some(caps) = HEADER_HTML_RE.captures(&raw) {
            let candidate_header = caps[1].trim();
            let candidate_rest = raw[caps[0].len()..].trim();
            if !candidate_rest.is_empty() {
                header = candidate_header.to_string();
                rest = candidate_rest.to_string();
            }
        } else {
            let lines: Vec<&str> = raw.split('\n').filter(|l| !l.trim().is_empty()).collect();
            if lines.len() > 1
                && lines[0].chars().count() <= 120
                && !lines[0].starts_with("<pre")
                && !lines[0].starts_with("<blockquote")
            {
                header = lines[0].trim().to_string();
                rest = lines[1..].join("\n\n").trim().to_string();
            }
        }
    }

    // Segregate <pre>...</pre> blocks from body text
    let mut segments: Vec<&str> = Vec::new();
    let mut last = 0;
    for m in PRE_BLOCK_RE.find_iter(&rest) {
        if m.start() > last {
            segments.push(&rest[last..m.start()]);
        }
        segments.push(m.as_str());
        last = m.end();
    }
    if last < rest.len() {
        segments.push(&rest[last..]);
    }

    let mut total_body_chars = 0usize;
    for &seg in &segments {
        let is_pre = seg
            .trim_start()
            .as_bytes()
            .get(..4)
            .is_some_and(|p| p.eq_ignore_ascii_case(b"<pre"));
        if !is_pre {
            let plain = HTML_TAG_STRIP_RE.replace_all(seg, "");
            total_body_chars += plain.trim().chars().count();
        }
    }

    let should_collapse = !no_collapse && total_body_chars > min_collapse;
    let mut processed_segments: Vec<String> = Vec::new();

    for seg in segments {
        let trimmed_seg = seg.trim();
        if trimmed_seg.is_empty() {
            continue;
        }
        let is_pre = trimmed_seg
            .as_bytes()
            .get(..4)
            .is_some_and(|p| p.eq_ignore_ascii_case(b"<pre"));
        if is_pre {
            processed_segments.push(trimmed_seg.to_string());
        } else if should_collapse {
            let clean_seg = BLOCKQUOTE_TAG_STRIP_RE.replace_all(trimmed_seg, "");
            let clean_seg = clean_seg.trim();
            if !clean_seg.is_empty() {
                processed_segments.push(format!("<blockquote expandable>{clean_seg}</blockquote>"));
            }
        } else {
            processed_segments.push(trimmed_seg.to_string());
        }
    }

    let mut parts = Vec::new();
    if !header.is_empty() {
        parts.push(header);
    }
    parts.extend(processed_segments);
    let out = parts.join("\n\n");
    normalize_tg_emoji_attrs(&crate::repair_telegram_html(&out))
}

pub fn format_markdown_table_to_monospace_html(table_text: &str) -> String {
    let raw_lines: Vec<&str> = table_text
        .trim()
        .lines()
        .map(str::trim)
        .filter(|l| !l.is_empty())
        .collect();
    if raw_lines.len() < 2 {
        return format!("<pre><code>{}</code></pre>", escape_html(table_text.trim()));
    }

    let parse_row = |line: &str| -> Vec<String> {
        let stripped = line.strip_prefix('|').unwrap_or(line);
        let stripped = stripped.strip_suffix('|').unwrap_or(stripped);
        stripped
            .split('|')
            .map(|cell| {
                let c = CELL_BOLD_RE.replace_all(cell.trim(), "$1");
                CELL_CODE_RE.replace_all(&c, "$1").into_owned()
            })
            .collect()
    };

    let is_sep = |line: &str| -> bool { TABLE_SEP_RE.is_match(line) && line.contains('-') };

    let mut rows: Vec<Vec<String>> = Vec::new();
    for line in &raw_lines {
        if is_sep(line) {
            continue;
        }
        rows.push(parse_row(line));
    }
    if rows.is_empty() {
        return format!("<pre><code>{}</code></pre>", escape_html(table_text.trim()));
    }

    let col_count = rows.iter().map(Vec::len).max().unwrap_or(0);
    let mut col_widths = vec![0usize; col_count];
    for r in &rows {
        for (c, width) in col_widths.iter_mut().enumerate() {
            let cell_len = r.get(c).map(|s| s.chars().count()).unwrap_or(0);
            *width = (*width).max(cell_len.min(32));
        }
    }

    let mut formatted_lines = Vec::new();
    for (row_idx, r) in rows.iter().enumerate() {
        let mut padded = Vec::with_capacity(col_count);
        for (c, &w) in col_widths.iter().enumerate() {
            let cell = r.get(c).map(String::as_str).unwrap_or("");
            let clen = cell.chars().count();
            if clen < w {
                padded.push(format!("{cell}{}", " ".repeat(w - clen)));
            } else {
                padded.push(cell.to_string());
            }
        }
        formatted_lines.push(padded.join(" │ ").trim_end().to_string());
        if row_idx == 0 && rows.len() > 1 {
            let sep_line = col_widths
                .iter()
                .map(|&w| "─".repeat(w.max(1)))
                .collect::<Vec<_>>()
                .join("─┼─");
            formatted_lines.push(sep_line);
        }
    }

    format!(
        "<pre><code>{}</code></pre>",
        escape_html(&formatted_lines.join("\n"))
    )
}

fn format_quote_lines_html(lines: &[String], expandable: bool) -> String {
    if lines.is_empty() {
        return String::new();
    }
    let tag_open = if expandable {
        "<blockquote expandable>"
    } else {
        "<blockquote>"
    };
    if let Some(caps) = QUOTE_ALERT_FIRST_LINE_RE.captures(&lines[0]) {
        let kind = caps[1].to_ascii_uppercase();
        let inline_raw = caps.get(2).map(|m| m.as_str().trim()).unwrap_or("");
        let inline_text = LEADING_EMPH_RE.replace(inline_raw, "");
        let badge = callout_badge_html(&kind);
        let body_lines = lines[1..].join("\n");
        let body_trimmed = body_lines.trim();
        let content = match (!inline_text.is_empty(), !body_trimmed.is_empty()) {
            (true, true) => format!("<b>{badge}: {inline_text}</b>\n{body_trimmed}"),
            (true, false) => format!("<b>{badge}:</b> {inline_text}"),
            (false, true) => format!("<b>{badge}</b>\n{body_trimmed}"),
            (false, false) => format!("<b>{badge}</b>"),
        };
        return format!("\n{tag_open}{content}</blockquote>\n");
    }
    format!("\n{tag_open}{}</blockquote>\n", lines.join("\n"))
}

fn is_existing_html_entity(s: &str) -> Option<usize> {
    let bytes = s.as_bytes();
    if bytes.first() != Some(&b'&') {
        return None;
    }
    let semi = bytes[1..bytes.len().min(12)]
        .iter()
        .position(|&b| b == b';')?;
    let body = &s[1..1 + semi];
    let valid = matches!(body, "amp" | "lt" | "gt" | "quot" | "apos")
        || (body.starts_with('#')
            && body.len() >= 2
            && (body[1..].bytes().all(|b| b.is_ascii_digit())
                || ((body.as_bytes()[1] == b'x' || body.as_bytes()[1] == b'X')
                    && body.len() >= 3
                    && body[2..].bytes().all(|b| b.is_ascii_hexdigit()))));
    valid.then_some(semi + 2)
}

/// Sanitizes inner HTML of stashed Telegram tags: validates nested `<a href=...>` URLs,
/// normalizes `<tg-emoji>`, preserves safe inline tags, and escapes disallowed tags and bare `<`/`>`/`&`.
fn sanitize_stashed_inner_html(inner: &str) -> String {
    if !inner.contains(['<', '>', '&']) {
        return inner.to_string();
    }
    let bytes = inner.as_bytes();
    let len = bytes.len();
    let mut out = String::with_capacity(len + 16);
    let mut a_stack: Vec<bool> = Vec::new();
    let mut i = 0usize;

    while i < len {
        match bytes[i] {
            b'<' => {
                if let Some(rel_end) = inner[i + 1..].find('>') {
                    let tag_end = i + 1 + rel_end;
                    let raw_inside = inner[i + 1..tag_end].trim();
                    let is_closing = raw_inside.starts_with('/');
                    let name_src = raw_inside
                        .strip_prefix('/')
                        .unwrap_or(raw_inside)
                        .trim_start();
                    let name_len = name_src
                        .bytes()
                        .position(|b| !(b.is_ascii_alphanumeric() || b == b'-'))
                        .unwrap_or(name_src.len());
                    let tag_name = &name_src[..name_len];
                    let attrs = &name_src[name_len..];

                    if is_closing {
                        let lower = tag_name.to_ascii_lowercase();
                        match lower.as_str() {
                            "a" => {
                                if let Some(kept) = a_stack.pop() {
                                    if kept {
                                        out.push_str("</a>");
                                    }
                                } else {
                                    out.push_str("&lt;");
                                    i += 1;
                                    continue;
                                }
                                i = tag_end + 1;
                                continue;
                            }
                            "b" | "strong" => {
                                out.push_str("</b>");
                                i = tag_end + 1;
                                continue;
                            }
                            "i" | "em" => {
                                out.push_str("</i>");
                                i = tag_end + 1;
                                continue;
                            }
                            "u" | "ins" => {
                                out.push_str("</u>");
                                i = tag_end + 1;
                                continue;
                            }
                            "s" | "strike" | "del" => {
                                out.push_str("</s>");
                                i = tag_end + 1;
                                continue;
                            }
                            "code" | "tg-spoiler" | "tg-emoji" => {
                                out.push_str("</");
                                out.push_str(&lower);
                                out.push('>');
                                i = tag_end + 1;
                                continue;
                            }
                            _ => {}
                        }
                    } else if !tag_name.is_empty() {
                        let lower = tag_name.to_ascii_lowercase();
                        match lower.as_str() {
                            "a" => {
                                let safe_href = read_tag_attr(attrs, "href")
                                    .map(|h| decode_html_entities_loop(&h))
                                    .and_then(|u| sanitize_url(&u));
                                if let Some(safe) = safe_href {
                                    out.push_str(r#"<a href=""#);
                                    out.push_str(&escape_html_attr(&safe));
                                    out.push_str(r#"">"#);
                                    a_stack.push(true);
                                } else {
                                    a_stack.push(false);
                                }
                                i = tag_end + 1;
                                continue;
                            }
                            "tg-emoji" => {
                                if let Some(eid) = read_tag_attr(attrs, "emoji-id")
                                    .or_else(|| read_tag_attr(attrs, "id"))
                                {
                                    out.push_str(r#"<tg-emoji emoji-id=""#);
                                    out.push_str(&escape_html_attr(&eid));
                                    out.push_str(r#"">"#);
                                    i = tag_end + 1;
                                    continue;
                                }
                            }
                            "b" | "strong" if attrs.trim().is_empty() => {
                                out.push_str("<b>");
                                i = tag_end + 1;
                                continue;
                            }
                            "i" | "em" if attrs.trim().is_empty() => {
                                out.push_str("<i>");
                                i = tag_end + 1;
                                continue;
                            }
                            "u" | "ins" if attrs.trim().is_empty() => {
                                out.push_str("<u>");
                                i = tag_end + 1;
                                continue;
                            }
                            "s" | "strike" | "del" if attrs.trim().is_empty() => {
                                out.push_str("<s>");
                                i = tag_end + 1;
                                continue;
                            }
                            "code" | "tg-spoiler" if attrs.trim().is_empty() => {
                                out.push('<');
                                out.push_str(&lower);
                                out.push('>');
                                i = tag_end + 1;
                                continue;
                            }
                            _ => {}
                        }
                    }
                }
                out.push_str("&lt;");
                i += 1;
            }
            b'>' => {
                out.push_str("&gt;");
                i += 1;
            }
            b'&' => {
                if let Some(ent_len) = is_existing_html_entity(&inner[i..]) {
                    out.push_str(&inner[i..i + ent_len]);
                    i += ent_len;
                } else {
                    out.push_str("&amp;");
                    i += 1;
                }
            }
            _ => {
                let ch = inner[i..].chars().next().unwrap_or('\0');
                out.push(ch);
                i += ch.len_utf8();
            }
        }
    }
    out
}

fn stash_html_formatting_tags(
    out: &mut String,
    is_fa: bool,
    stash: &mut dyn FnMut(String) -> String,
) {
    if contains_ascii_ci(out, "<pre") {
        replace_cow_fn(out, &HTML_PRE_RE, |caps: &Captures<'_>| {
            let cls = caps.get(1).map(|m| m.as_str()).unwrap_or("");
            let inner = HTML_CODE_TAG_STRIP_RE.replace_all(&caps[2], "");
            let lang_attr = if !cls.is_empty() {
                format!(r#" class="{}""#, escape_html(cls))
            } else {
                String::new()
            };
            stash(format!(
                "<pre><code{lang_attr}>{}</code></pre>",
                escape_html(&inner)
            ))
        });
    }
    if contains_ascii_ci(out, "<code") {
        replace_cow_fn(out, &HTML_CODE_RE, |caps: &Captures<'_>| {
            stash(format!("<code>{}</code>", escape_html(&caps[1])))
        });
    }

    // Bot API 10.3 <tg-button> URL buttons -> HTML links
    if contains_ascii_ci(out, "<tg-button") && contains_ascii_ci(out, "</tg-button>") {
        replace_cow_fn(out, &HTML_TG_BUTTON_RE, |caps: &Captures<'_>| {
            let attrs = &caps[1];
            let label = &caps[2];
            let Some(raw_url) =
                read_tag_attr(attrs, "url").or_else(|| read_tag_attr(attrs, "href"))
            else {
                return String::new();
            };
            let decoded = decode_html_entities_loop(&raw_url);
            let Some(safe_url) = sanitize_url(&decoded) else {
                return String::new();
            };
            let stripped_label = HTML_TAG_STRIP_RE.replace_all(label, "");
            let clean_label = escape_html(stripped_label.trim());
            stash(format!(
                r#"<a href="{}">▸ {clean_label}</a>"#,
                escape_html_attr(&safe_url)
            ))
        });
        replace_cow_str(out, &HTML_TG_BUTTON_ROW_TAG_RE, "");
    }

    // Clean raw XML tags and scrub leaked internals
    *out = scrub_leaked_internals(&clean_raw_xml_tags(out));

    // Convert <tg-thinking> blocks
    if contains_ascii_ci(out, "<tg-thinking") {
        let thinking_label = if is_fa {
            "تفکر مدل"
        } else {
            "Reasoning"
        };
        replace_cow_fn(out, &TG_THINKING_CLOSED_RE, |caps: &Captures<'_>| {
            format!(
                "<blockquote expandable>◈ <b>{thinking_label}</b>\n{}</blockquote>",
                caps[1].trim()
            )
        });
        replace_cow_fn(out, &TG_THINKING_OPEN_RE, |caps: &Captures<'_>| {
            format!(
                "<blockquote expandable>◈ <b>{thinking_label}</b>\n{}</blockquote>",
                caps[1].trim()
            )
        });
    }

    if !out.contains('<') {
        return;
    }

    if contains_ascii_ci(out, "<aside") {
        replace_cow_fn(out, &HTML_ASIDE_RE, |caps: &Captures<'_>| {
            let mut normalized = normalize_inline_block_markdown(&caps[1]);
            if contains_ascii_ci(&normalized, "<mark") {
                replace_cow_str(&mut normalized, &HTML_MARK_RE, "<b><u>$1</u></b>");
            }
            let inner = HTML_CITE_RE.replace_all(&normalized, |c: &Captures<'_>| {
                let cite_text = c[1].trim();
                if cite_text.is_empty() {
                    String::new()
                } else {
                    format!("\n— <i>{cite_text}</i>")
                }
            });
            format!("<blockquote>{}</blockquote>", inner.trim())
        });
    }
    if contains_ascii_ci(out, "<blockquote") {
        replace_cow_fn(out, &HTML_BLOCKQUOTE_RE, |caps: &Captures<'_>| {
            let text = sanitize_stashed_inner_html(&caps[2]);
            if caps.get(1).is_some() {
                stash(format!("<blockquote expandable>{text}</blockquote>"))
            } else {
                stash(format!("<blockquote>{text}</blockquote>"))
            }
        });
    }
    if contains_ascii_ci(out, "<a") {
        replace_cow_fn(out, &HTML_ANCHOR_RE, |caps: &Captures<'_>| {
            let url = decode_html_entities_loop(&caps[1]);
            let text = sanitize_stashed_inner_html(&caps[2]);
            if let Some(safe_url) = sanitize_url(&url) {
                stash(format!(
                    r#"<a href="{}">{text}</a>"#,
                    escape_html_attr(&safe_url)
                ))
            } else {
                text
            }
        });
    }
    if contains_ascii_ci(out, "<tg-emoji") {
        replace_cow_fn(out, &HTML_TG_EMOJI_RE, |caps: &Captures<'_>| {
            stash(format!(
                r#"<tg-emoji emoji-id="{}">{}</tg-emoji>"#,
                escape_html_attr(&caps[1]),
                sanitize_stashed_inner_html(&caps[2])
            ))
        });
    }
    if contains_ascii_ci(out, "<tg-spoiler") {
        replace_cow_fn(out, &HTML_SPOILER_RE, |caps: &Captures<'_>| {
            stash(format!(
                "<tg-spoiler>{}</tg-spoiler>",
                sanitize_stashed_inner_html(&caps[1])
            ))
        });
    }

    let simple_wraps: [(&str, &LazyLock<Regex>, &str, &str); 10] = [
        ("<b", &HTML_B_RE, "<b>", "</b>"),
        ("<strong", &HTML_STRONG_RE, "<b>", "</b>"),
        ("<i", &HTML_I_RE, "<i>", "</i>"),
        ("<em", &HTML_EM_RE, "<i>", "</i>"),
        ("<u", &HTML_U_RE, "<u>", "</u>"),
        ("<ins", &HTML_INS_RE, "<u>", "</u>"),
        ("<s", &HTML_S_RE, "<s>", "</s>"),
        ("<strike", &HTML_STRIKE_RE, "<s>", "</s>"),
        ("<del", &HTML_DEL_RE, "<s>", "</s>"),
        ("<mark", &HTML_MARK_RE, "<b><u>", "</u></b>"),
    ];
    for (needle, re, open_tag, close_tag) in simple_wraps {
        if contains_ascii_ci(out, needle) {
            replace_cow_fn(out, re, |caps: &Captures<'_>| {
                stash(format!(
                    "{open_tag}{}{close_tag}",
                    sanitize_stashed_inner_html(&caps[1])
                ))
            });
        }
    }

    if contains_ascii_ci(out, "<kbd") {
        replace_cow_fn(out, &HTML_KBD_RE, |caps: &Captures<'_>| {
            stash(format!("<code>[{}]</code>", escape_html(&caps[1])))
        });
    }
    if contains_ascii_ci(out, "<sup") {
        replace_cow_fn(out, &HTML_SUP_RE, |caps: &Captures<'_>| {
            stash(format!("<code>^{}</code>", escape_html(&caps[1])))
        });
    }
    if contains_ascii_ci(out, "<sub") {
        replace_cow_fn(out, &HTML_SUB_RE, |caps: &Captures<'_>| {
            stash(format!("<code>_{}</code>", escape_html(&caps[1])))
        });
    }
    if contains_ascii_ci(out, "<br") {
        replace_cow_str(out, &HTML_BR_RE, "\n");
    }
    if contains_ascii_ci(out, "<hr") {
        replace_cow_str(out, &HTML_HR_RE, "\n───────────────\n");
    }
    if contains_ascii_ci(out, "<h") {
        *out = replace_html_headings(out, |level, text| {
            let badge = match level {
                '1' => "◆",
                '2' => "◇",
                _ => "•",
            };
            stash(format!(
                "<b>{badge} {}</b>\n",
                sanitize_stashed_inner_html(text)
            ))
        });
    }
    if contains_ascii_ci(out, "<p") {
        replace_cow_str(out, &HTML_P_RE, "$1\n\n");
    }
    if contains_ascii_ci(out, "<http") {
        replace_cow_fn(out, &HTML_AUTOLINK_RE, |caps: &Captures<'_>| {
            let url = &caps[1];
            if let Some(safe_url) = sanitize_url(url) {
                stash(format!(
                    r#"<a href="{}">{}</a>"#,
                    escape_html_attr(&safe_url),
                    escape_html(&safe_url)
                ))
            } else {
                escape_html(url)
            }
        });
    }
}

fn restore_tg_tokens(out: &mut String, tokens: &[String]) {
    if tokens.is_empty() {
        return;
    }
    const PREFIX: &str = "___TG_TOKEN_";
    const SUFFIX: &str = "___";

    for _ in 0..5 {
        let Some(first) = out.find(PREFIX) else {
            break;
        };
        let mut rebuilt = String::with_capacity(out.len());
        let mut cursor = 0usize;
        let mut pos = first;
        let mut replaced_any = false;

        loop {
            let num_start = pos + PREFIX.len();
            let rest = &out[num_start..];
            let digit_len = rest.bytes().take_while(u8::is_ascii_digit).count();
            if digit_len > 0 && rest[digit_len..].starts_with(SUFFIX) {
                rebuilt.push_str(&out[cursor..pos]);
                if let Ok(idx) = rest[..digit_len].parse::<usize>() {
                    if let Some(val) = tokens.get(idx) {
                        rebuilt.push_str(val);
                    }
                }
                cursor = num_start + digit_len + SUFFIX.len();
                replaced_any = true;
            } else {
                let advance = num_start.min(out.len());
                rebuilt.push_str(&out[cursor..advance]);
                cursor = advance;
            }

            let Some(rel_next) = out[cursor..].find(PREFIX) else {
                break;
            };
            pos = cursor + rel_next;
        }

        if !replaced_any {
            break;
        }
        rebuilt.push_str(&out[cursor..]);
        *out = rebuilt;
    }
}

pub fn md_to_telegram_html(md: &str, is_fa: bool) -> String {
    if md.is_empty() {
        return String::new();
    }

    let mut tokens: Vec<String> = Vec::new();
    let mut stash = |html: String| -> String {
        let idx = tokens.len();
        tokens.push(html);
        format!("___TG_TOKEN_{idx}___")
    };

    // 1. Repair unclosed markdown fences and backticks (shielding HTML <code>/<pre>)
    let mut out = repair_unclosed_markdown_safe(md).into_owned();

    // 2a. Fenced code blocks (```+ and ~~~+)
    if out.contains("```") || out.contains("~~~") {
        out = transform_fenced_code_blocks(&out, |_full, lang, code, _rest| {
            let effective_lang = if !lang.is_empty() {
                lang.to_string()
            } else {
                detect_code_language_and_label(code, "", is_fa).lang
            };
            let lang_attr = if !effective_lang.is_empty() && effective_lang != "code" {
                format!(r#" class="language-{}""#, escape_html(&effective_lang))
            } else {
                String::new()
            };
            let body = code.strip_suffix('\n').unwrap_or(code);
            stash(format!(
                "<pre><code{lang_attr}>{}</code></pre>",
                escape_html(body)
            ))
        });
    }

    // 2a-bis. Markdown pipe tables
    if out.contains('|') {
        replace_cow_fn(&mut out, &HTML_TABLE_BLOCK_RE, |caps: &Captures<'_>| {
            stash(format_markdown_table_to_monospace_html(&caps[0]))
        });
    }

    // 2b. Inline code (CommonMark multi-backtick scanner; respects HTML <code>/<pre>)
    if out.contains('`') {
        let has_html_code = contains_ascii_ci(&out, "<code") || contains_ascii_ci(&out, "<pre");
        let bytes = out.as_bytes();
        let len = bytes.len();
        let mut buf = String::with_capacity(len);
        let mut last = 0usize;
        let mut i = 0usize;
        while i < len {
            if has_html_code && bytes[i] == b'<' {
                if let Some((_, _, full_end)) = scan_html_protected_tag(&out, i, "<code", "</code>")
                    .or_else(|| scan_html_protected_tag(&out, i, "<pre", "</pre>"))
                {
                    i = full_end;
                    continue;
                }
            }
            if bytes[i] == b'`' {
                let mut k = 0usize;
                while i + k < len && bytes[i + k] == b'`' {
                    k += 1;
                }
                let line_end = memchr::memchr2(b'\n', b'\r', &bytes[i + k..])
                    .map_or(len, |p| i + k + p);
                if let Some(close_end) = scan_inline_code_close(bytes, i + k, k, line_end) {
                    if close_end > i + 2 * k {
                        let code_raw = &out[i + k..close_end - k];
                        let code_inner = strip_commonmark_code_padding(code_raw, k);
                        buf.push_str(&out[last..i]);
                        buf.push_str(&stash(format!("<code>{}</code>", escape_html(code_inner))));
                        i = close_end;
                        last = close_end;
                        continue;
                    }
                }
                i += k;
                continue;
            }
            i += 1;
        }
        if last > 0 {
            buf.push_str(&out[last..]);
            out = buf;
        }
    }

    // 2b-math. LaTeX display & inline math
    if out.contains('$') || out.contains("\\[") || out.contains("\\(") {
        if out.contains("$$") || out.contains("\\[") {
            replace_cow_fn(&mut out, &DISPLAY_MATH_RE, |caps: &Captures<'_>| {
                let tex = caps
                    .get(1)
                    .or_else(|| caps.get(2))
                    .map(|m| m.as_str())
                    .unwrap_or("");
                stash(format!(
                    "<pre><code>{}</code></pre>",
                    escape_html(&prettify_latex(tex))
                ))
            });
        }
        if out.contains("\\(") {
            replace_cow_fn(&mut out, &INLINE_PAREN_MATH_RE, |caps: &Captures<'_>| {
                stash(format!(
                    "<code>{}</code>",
                    escape_html(&prettify_latex(&caps[1]))
                ))
            });
        }
        if out.contains('$') {
            out = replace_inline_dollar_math(&out, |tex| {
                stash(format!(
                    "<code>{}</code>",
                    escape_html(&prettify_latex(tex))
                ))
            });
        }
    }

    // 2c-5. HTML/XML tag stashing when '<' is present
    if out.contains('<') {
        stash_html_formatting_tags(&mut out, is_fa, &mut stash);
    } else {
        out = scrub_leaked_internals(&out);
    }

    // 5a. Sanitize Markdown links & images
    if out.contains("](") {
        out = sanitize_markdown_links(&out);
    }

    // 5b. Stash Markdown images
    if out.contains("![") {
        let default_img_label = if is_fa { "تصویر" } else { "Image" };
        replace_cow_fn(&mut out, &MD_IMG_HTTP_RE, |caps: &Captures<'_>| {
            let alt = caps[1].trim();
            let label = if alt.is_empty() {
                default_img_label
            } else {
                alt
            };
            if let Some(safe_url) = sanitize_url(&caps[2]) {
                stash(format!(
                    r#"<a href="{}">◈ {}</a>"#,
                    escape_html_attr(&safe_url),
                    escape_html(label)
                ))
            } else {
                stash(format!("◈ {}", escape_html(label)))
            }
        });
        replace_cow_fn(&mut out, &MD_IMG_TG_PHOTO_RE, |caps: &Captures<'_>| {
            let alt = caps[1].trim();
            let label = if alt.is_empty() {
                default_img_label
            } else {
                alt
            };
            stash(format!("◈ {}", escape_html(label)))
        });
        replace_cow_fn(&mut out, &MD_TG_MEDIA_LINK_RE, |caps: &Captures<'_>| {
            stash(escape_html(caps[1].trim()))
        });
    }

    // 6. Stash Markdown links & reference-style links
    if out.contains("]:") {
        let mut ref_map: HashMap<String, String> = HashMap::new();
        replace_cow_fn(&mut out, &MD_REF_DEF_RE, |caps: &Captures<'_>| {
            ref_map.insert(
                caps[1].trim().to_ascii_lowercase(),
                caps[2].trim().to_string(),
            );
            String::new()
        });
        if !ref_map.is_empty() {
            replace_cow_fn(&mut out, &MD_REF_USE_RE, |caps: &Captures<'_>| {
                let full = &caps[0];
                let text = &caps[1];
                let id = &caps[2];
                let key = if id.is_empty() { text } else { id }
                    .trim()
                    .to_ascii_lowercase();
                if let Some(url) = ref_map.get(&key) {
                    if let Some(safe_url) = sanitize_url(url) {
                        return stash(format!(
                            r#"<a href="{}">{}</a>"#,
                            escape_html_attr(&safe_url),
                            escape_html(text)
                        ));
                    }
                }
                full.to_string()
            });
        }
    }
    if out.contains("](") {
        replace_cow_fn(&mut out, &MD_LINK_HTTP_RE, |caps: &Captures<'_>| {
            let text = &caps[1];
            let url = &caps[2];
            if let Some(safe_url) = sanitize_url(url) {
                stash(format!(
                    r#"<a href="{}">{}</a>"#,
                    escape_html_attr(&safe_url),
                    escape_html(text)
                ))
            } else {
                escape_html(text)
            }
        });
    }

    // 7. Escape remaining ordinary text
    out = escape_html(&out);

    // 7b. Normalize standalone GitHub Alerts / Callouts and indented blockquotes
    if out.contains("[!") || out.contains("&gt;") {
        let mut raw_html_lines: Vec<String> = out
            .split('\n')
            .map(|l| l.strip_suffix('\r').unwrap_or(l).to_string())
            .collect();
        let mut auto_quote_cont = false;
        for line in &mut raw_html_lines {
            let t = line.trim();
            if t.is_empty()
                || TG_TOKEN_LINE_RE.is_match(t)
                || HEADING_LINE_RE.is_match(t)
                || HR_LINE_RE.is_match(t)
            {
                auto_quote_cont = false;
                continue;
            }
            if let Some(caps) = CALLOUT_HTML_LINE_RE.captures(line) {
                let raw_pref = caps.get(1).map(|m| m.as_str().trim());
                let q_pref = if raw_pref.is_some_and(|p| p.starts_with("**&gt;")) {
                    "**&gt; "
                } else {
                    "&gt; "
                };
                let kind = caps[2].to_ascii_uppercase();
                let rest_raw = caps.get(3).map(|m| m.as_str().trim()).unwrap_or("");
                let rest = LEADING_EMPH_RE.replace(rest_raw, "");
                auto_quote_cont = raw_pref.is_none();
                *line = if rest.is_empty() {
                    format!("{q_pref}[!{kind}]")
                } else {
                    format!("{q_pref}[!{kind}] {rest}")
                };
                continue;
            }
            if let Some(caps) = INDENTED_QUOTE_HTML_RE.captures(line) {
                auto_quote_cont = false;
                let q_pref = if caps[1].trim().starts_with("**&gt;") {
                    "**&gt; "
                } else {
                    "&gt; "
                };
                *line = format!("{q_pref}{}", &caps[2]);
                continue;
            }
            if auto_quote_cont
                && !QUOTE_HTML_START_RE.is_match(t)
                && !BULLET_LIST_START_RE.is_match(t)
                && !ORDERED_LIST_START_RE.is_match(t)
            {
                *line = format!("&gt; {}", line.trim_start());
            } else if QUOTE_HTML_START_RE.is_match(t) {
                auto_quote_cont = false;
            }
        }
        out = raw_html_lines.join("\n");
    }

    // 8. Markdown expandable, GitHub Alert/Callout, & standard blockquotes
    if out.contains("&gt;") {
        replace_cow_fn(
            &mut out,
            &EXPANDABLE_QUOTE_BLOCK_RE,
            |caps: &Captures<'_>| {
                let raw_lines: Vec<String> = caps[0]
                    .split('\n')
                    .map(|l| {
                        STRIP_EXP_QUOTE_PREFIX_RE
                            .replace(l.strip_suffix('\r').unwrap_or(l), "")
                            .into_owned()
                    })
                    .collect();
                let total = raw_lines.len();
                let lines: Vec<String> = raw_lines
                    .into_iter()
                    .enumerate()
                    .filter(|(idx, l)| !l.is_empty() || (*idx > 0 && *idx + 1 < total))
                    .map(|(_, l)| l)
                    .collect();
                format_quote_lines_html(&lines, true)
            },
        );

        replace_cow_fn(&mut out, &STANDARD_QUOTE_BLOCK_RE, |caps: &Captures<'_>| {
            let raw_lines: Vec<String> = caps[0]
                .split('\n')
                .map(|l| {
                    STRIP_STD_QUOTE_PREFIX_RE
                        .replace(l.strip_suffix('\r').unwrap_or(l), "")
                        .into_owned()
                })
                .collect();
            let total = raw_lines.len();
            let lines: Vec<String> = raw_lines
                .into_iter()
                .enumerate()
                .filter(|(idx, l)| !l.is_empty() || (*idx > 0 && *idx + 1 < total))
                .map(|(_, l)| l)
                .collect();
            format_quote_lines_html(&lines, false)
        });
    }

    if out.contains("[!") {
        replace_cow_fn(&mut out, &INLINE_CALLOUT_MD_RE, |caps: &Captures<'_>| {
            let kind = caps[1].to_ascii_uppercase();
            format!("<b>{}:</b> ", callout_badge_html(&kind))
        });
    }

    // 8b. Horizontal rules
    if out.contains("---") || out.contains("***") || out.contains("___") {
        replace_cow_str(&mut out, &HR_MULTILINE_RE, "───────────────");
    }

    // 9. Bold-italic & bold
    if out.contains("***") {
        replace_cow_str(&mut out, &BOLD_ITALIC_STAR_RE, "<b><i>$1</i></b>");
    }
    if out.contains("___") {
        out = replace_underscore_delim(&out, "___", false, "<b><i>", "</i></b>");
    }
    if out.contains("**") {
        replace_cow_str(&mut out, &BOLD_STAR_RE, "<b>$1</b>");
    }
    if out.contains("__") {
        out = replace_underscore_delim(&out, "__", true, "<b>", "</b>");
    }

    // 10. Task lists & bullet lists
    if out.contains('[') {
        replace_cow_fn(&mut out, &TASK_LIST_RE, |caps: &Captures<'_>| {
            let checked = caps[1].eq_ignore_ascii_case("x");
            format!("{} {}", if checked { "✓" } else { "○" }, caps[2].trim())
        });
    }
    if out.contains('-') || out.contains('*') || out.contains('+') {
        replace_cow_str(&mut out, &BULLET_LIST_RE, "• $1");
    }

    // 11. Italic
    if out.contains('*') {
        out = replace_star_italic(&out);
    }
    if out.contains('_') {
        out = replace_underscore_italic(&out);
    }

    // 12. Strikethrough
    if out.contains("~~") {
        out = replace_strikethrough(&out);
    }

    // 13. Spoilers, underline, highlight
    if out.contains("||") {
        replace_cow_str(&mut out, &SPOILER_MD_RE, "<tg-spoiler>$1</tg-spoiler>");
    }
    if out.contains("++") {
        out = replace_rich_underline(&out);
    }
    if out.contains("==") {
        replace_cow_str(&mut out, &HIGHLIGHT_MD_RE, "<b><u>$1</u></b>");
    }

    // 14. Headers
    if out.contains('#') {
        replace_cow_str(&mut out, &H1_MD_RE, "<b>◆ $1</b>");
        replace_cow_str(&mut out, &H2_MD_RE, "<b>◇ $1</b>");
        replace_cow_str(&mut out, &H3_6_MD_RE, "<b>• $1</b>");
    }

    // 15. Restore stashed tokens (up to 5 passes for nested tokens)
    restore_tg_tokens(&mut out, &tokens);

    if is_fa {
        out = super::persian::enforce_rtl_persian_lines(&out, true);
    }

    normalize_tg_emoji_attrs(&crate::repair_telegram_html(&out))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn expandable_quote_helpers() {
        assert_eq!(
            format_as_expandable_quote("  Hello  "),
            "<blockquote expandable>Hello</blockquote>"
        );
        assert_eq!(
            format_as_expandable_quote("<blockquote expandable>Already</blockquote>"),
            "<blockquote expandable>Already</blockquote>"
        );
        assert_eq!(format_conditional_expandable_quote("Short", 100), "Short");
        assert_eq!(
            format_conditional_expandable_quote("Line1\nLine2\nLine3\nLine4", 100),
            "<blockquote expandable>Line1\nLine2\nLine3\nLine4</blockquote>"
        );
    }

    #[test]
    fn details_fallback_header_matches_language() {
        assert_eq!(details_fallback_header(true), "نمایش پاسخ کامل");
        assert_eq!(details_fallback_header(false), "Expand for full answer");
    }

    #[test]
    fn preserve_line_breaks_and_callouts() {
        let md = "> [!WARNING]\n> مراقب باشید\nخط بعدی";
        let out = preserve_rich_markdown_line_breaks(md);
        assert!(out.contains("> ⛨ **Warning**"));
        assert!(out.contains("مراقب باشید  \nخط بعدی"));
    }

    #[test]
    fn smart_rich_markdown_collapses_long_prose_and_preserves_order() {
        let markdown = [
            "# 🚀 Deployment Architecture Guide",
            "<think>internal reasoning that must be stripped</think>",
            "Step 1: Review the service configuration below and run the initialization script across all cluster nodes.",
            "",
            "```bash",
            "bun run build && bun run start",
            "```",
            "",
            "Step 2: Compare metrics:",
            "",
            "| Tier | P50 Latency |",
            "|---|---|",
            "| Edge | 12ms |",
            "",
            "Step 3: Ready.",
        ]
        .join("\n");

        let formatted = format_smart_telegram_rich_markdown(
            &markdown,
            false,
            Some(r#"{"minCollapseLength":60}"#),
        );
        assert!(!formatted.contains("<think>"));
        assert!(
            formatted.contains("<details>\n<summary>🚀 Deployment Architecture Guide</summary>")
        );
        assert!(formatted.ends_with("</details>"));
        let s1 = formatted.find("Step 1:").unwrap();
        let code = formatted.find("```bash").unwrap();
        let tbl = formatted.find("| Tier | P50 Latency |").unwrap();
        let s3 = formatted.find("Step 3:").unwrap();
        assert!(s1 < code && code < tbl && tbl < s3);
    }

    #[test]
    fn smart_rich_markdown_threshold_200_vs_201_and_persian() {
        let s200 = "x".repeat(200);
        let s201 = "y".repeat(201);
        assert!(!format_smart_telegram_rich_markdown(&s200, false, None).contains("<details>"));
        assert!(format_smart_telegram_rich_markdown(&s201, false, None).contains("<details>"));

        let long_fa = "آرتین توی هر دو مچ هارد کری کرده؛ قشنگ تیم‌ها رو جمع کرده تو گونی. مچ اول ۱۵ کیل و ۲ دث بود با ۱۱۰ هزار دمیج، مچ دوم ۸ کیل و صفر دث با ۴۰ هزار دمیج. بقیه هم‌تیمی‌هاش کلاً ۲ تا کیل گرفتن و استار پلیر شد. عملکرد بی‌نقص، هارد کری.";
        let fa_out = format_smart_telegram_rich_markdown(long_fa, true, None);
        assert!(fa_out.contains("<summary>نمایش پاسخ کامل</summary>"));

        let en_out = format_smart_telegram_rich_markdown(long_fa, false, None);
        assert!(en_out.contains("<summary>Expand for full answer</summary>"));
    }

    #[test]
    fn smart_rich_markdown_preserves_details_open_and_disabled_buttons() {
        let open_details = "<details open><summary>Title</summary>Body</details>";
        let out = format_smart_telegram_rich_markdown(open_details, false, None);
        assert!(out.contains("<details open>"));

        let short_always = format_smart_telegram_rich_markdown(
            "سلام رفیق",
            true,
            Some(r#"{"noCollapse":false,"minCollapseLength":0}"#),
        );
        assert!(
            short_always.starts_with("<details>\n<summary>نمایش پاسخ کامل</summary>"),
            "got: {short_always}"
        );
        assert!(short_always.ends_with("</details>"));

        let heading_only_always = format_smart_telegram_rich_markdown(
            "# فقط تیتر",
            true,
            Some(r#"{"noCollapse":false,"minCollapseLength":0}"#),
        );
        assert!(
            heading_only_always.contains("<details>\n<summary>نمایش پاسخ کامل</summary>"),
            "got: {heading_only_always}"
        );
        assert!(heading_only_always.contains("### فقط تیتر"));

        let disabled_btn =
            r#"<tg-button-row><tg-button disabled="true">دکمه قفل شده</tg-button></tg-button-row>"#;
        let btn_out = format_smart_telegram_rich_markdown(
            disabled_btn,
            true,
            Some(r#"{"minCollapseLength":500}"#),
        );
        assert!(btn_out.contains(r#"type="disabled""#));
    }

    #[test]
    fn table_to_monospace_html_formats_aligned_grid() {
        let tbl = "| Service | Status |\n|---|---|\n| **API** | `Online` |";
        let html = format_markdown_table_to_monospace_html(tbl);
        assert!(html.starts_with("<pre><code>"));
        assert!(html.ends_with("</code></pre>"));
        assert!(html.contains("Service │ Status"));
        assert!(html.contains("────────┼───────"));
        assert!(html.contains("API     │ Online"));
    }

    #[test]
    fn md_to_telegram_html_covers_all_entities() {
        let md = [
            "# Title",
            "**bold** *italic* ~~strike~~ ||secret|| `inline`",
            "[Python (lang)](https://en.wikipedia.org/wiki/Python_(programming_language))",
            "![Chart](https://example.com/chart.png)",
            "- [x] Done",
            "- [ ] Todo",
            "- Bullet",
            "> [!WARNING]",
            "> Watch out",
            "```rust",
            "fn main() {}",
            "```",
            "| A | B |",
            "|---|---|",
            "| 1 | 2 |",
        ]
        .join("\n");

        let html = md_to_telegram_html(&md, false);
        assert!(html.contains("<b>◆ Title</b>"));
        assert!(html.contains("<b>bold</b>"));
        assert!(html.contains("<i>italic</i>"));
        assert!(html.contains("<s>strike</s>"));
        assert!(html.contains("<tg-spoiler>secret</tg-spoiler>"));
        assert!(html.contains("<code>inline</code>"));
        assert!(html.contains(
            r#"<a href="https://en.wikipedia.org/wiki/Python_(programming_language)">Python (lang)</a>"#
        ));
        assert!(html.contains(r#"<a href="https://example.com/chart.png">◈ Chart</a>"#));
        assert!(html.contains("✓ Done"));
        assert!(html.contains("○ Todo"));
        assert!(html.contains("• Bullet"));
        assert!(html.contains("⛨ Warning"));
        assert!(html.contains(r#"<pre><code class="language-rust">fn main() {}</code></pre>"#));
        assert!(html.contains("<pre><code>A │ B"));
    }

    #[test]
    fn md_to_telegram_html_persian_rtl_and_smart_message() {
        let fa_md = "1. سلام دنیا\n- [x] انجام شد";
        let html = md_to_telegram_html(fa_md, true);
        assert!(html.contains('\u{200F}'));

        let long_msg = format!("**Header**\n\n{}", "Long paragraph content. ".repeat(12));
        let smart = format_smart_telegram_message(&long_msg, false);
        assert!(smart.contains("<b>Header</b>"));
        assert!(smart.contains("<blockquote expandable>"));
    }

    #[test]
    fn redos_resilience_on_markdown_formatting() {
        let evil = format!(
            "{}{}{}",
            "*".repeat(5000),
            "_".repeat(5000),
            "~".repeat(5000)
        );
        let _ = md_to_telegram_html(&evil, false);
    }

    #[test]
    fn persian_underscore_delimiters_do_not_panic() {
        let html = md_to_telegram_html("__سلام__ و ___درود___", true);
        assert!(html.contains("<b>سلام</b>"), "got: {html}");
        assert!(html.contains("<b><i>درود</i></b>"), "got: {html}");
    }

    #[test]
    fn stashed_tags_sanitize_nested_anchors_and_escape_raw_html() {
        let html = md_to_telegram_html(
            r#"<blockquote><a href="javascript:alert(1)">bad</a> & <script>x</script> <a href="https://example.com">ok</a></blockquote>"#,
            false,
        );
        assert!(!html.contains("javascript:"), "got: {html}");
        assert!(!html.contains("<script>"), "got: {html}");
        assert!(html.contains("&amp;"), "got: {html}");
        assert!(
            html.contains(r#"<a href="https://example.com">ok</a>"#),
            "got: {html}"
        );
    }

    #[test]
    fn tg_emoji_accepts_emoji_id_and_id_normalized() {
        let html_new = md_to_telegram_html(
            r#"<tg-emoji emoji-id="5368324170671202286">👍</tg-emoji>"#,
            false,
        );
        assert!(
            html_new.contains(r#"<tg-emoji emoji-id="5368324170671202286">👍</tg-emoji>"#),
            "got: {html_new}"
        );

        let html_old =
            md_to_telegram_html(r#"<tg-emoji id="5368324170671202286">👍</tg-emoji>"#, false);
        assert!(
            html_old.contains(r#"<tg-emoji emoji-id="5368324170671202286">👍</tg-emoji>"#),
            "got: {html_old}"
        );
    }

    #[test]
    fn table_without_trailing_pipe_and_two_blockquotes_unwrap_safely() {
        let tbl = format_markdown_table_to_monospace_html(
            "| A | B
| - | -
| 1 | 2",
        );
        assert!(tbl.contains("A │ B"), "got: {tbl}");
        assert!(!tbl.contains("│ A"), "leading pipe leaked: {tbl}");

        let two_bq = "<blockquote expandable>first</blockquote>
<blockquote>second</blockquote>";
        assert_eq!(unwrap_outer_expandable_blockquote(two_bq), two_bq);

        let leaked = md_to_telegram_html("ازexecuteBashاستفاده", true);
        assert!(leaked.contains("[private system feature]"), "got: {leaked}");
    }

    #[test]
    fn aside_pullquote_preserved_in_rich_and_converted_in_html() {
        let md = "متن عادی\n\n<aside>نقل‌قول مهم\n<cite>نویسنده</cite></aside>";
        let rich = format_smart_telegram_rich_markdown(md, true, None);
        assert!(rich.contains("<aside>"), "got: {rich}");
        assert!(rich.contains("<cite>نویسنده</cite>"), "got: {rich}");
        assert!(rich.contains("</aside>"), "got: {rich}");

        let html = md_to_telegram_html(md, true);
        assert!(!html.contains("<aside"), "got: {html}");
        assert!(!html.contains("<cite"), "got: {html}");
        assert!(html.contains("<blockquote>نقل‌قول مهم"), "got: {html}");
        assert!(html.contains("<i>نویسنده</i></blockquote>"), "got: {html}");

        let bold_aside = "<aside>نسل جدید **RichMessage** با `code` و ==مهم==</aside>";
        let bold_rich = format_smart_telegram_rich_markdown(bold_aside, true, None);
        assert!(bold_rich.contains("<b>RichMessage</b>"), "got: {bold_rich}");
        assert!(bold_rich.contains("<code>code</code>"), "got: {bold_rich}");
        assert!(bold_rich.contains("<mark>مهم</mark>"), "got: {bold_rich}");
        assert!(!bold_rich.contains("==مهم=="), "got: {bold_rich}");
    }

    #[test]
    fn inline_code_aside_and_footer_tags_do_not_swallow_prose() {
        let md = "## How `<aside>` Highlighter Was Fixed\n\n<aside>Summary ==ok== with `code`<cite>ctx</cite></aside>\n\nBody mentions `<aside>` and `<footer>` literally.\n\n| Path | Input |\n|:-----|:------|\n| Rich | `<aside>==hi==</aside>` |";
        let rich = format_smart_telegram_rich_markdown(md, false, Some(r#"{"noCollapse":true}"#));
        assert!(
            rich.starts_with("## How `<aside>` Highlighter Was Fixed"),
            "heading swallowed: {rich}"
        );
        assert!(
            rich.contains(
                "<aside>Summary <mark>ok</mark> with <code>code</code><cite>ctx</cite></aside>"
            ),
            "real aside broken: {rich}"
        );
        assert!(
            rich.contains("Body mentions `<aside>` and `<footer>` literally."),
            "body swallowed: {rich}"
        );
        assert!(
            rich.contains("| Rich | `<aside>==hi==</aside>` |"),
            "table cell swallowed: {rich}"
        );
    }

    #[test]
    fn footer_and_aside_inline_markdown_and_cite_edge_cases() {
        // Bot API 10.4 footers only render plain text + <mark> (==highlight==);
        // unsupported tags and raw markdown wrappers are stripped cleanly.
        let footer = "<footer>**bold** *italic* _em_ `code` ==highlight== <u>under</u> ~~strike~~ [docs](https://example.com/a_b) `==raw==` bot_core</footer>";
        let footer_rich =
            format_smart_telegram_rich_markdown(footer, false, Some(r#"{"noCollapse":true}"#));
        assert_eq!(
            footer_rich,
            "<footer>bold italic em code <mark>highlight</mark> under strike docs ==raw== bot_core</footer>"
        );
        for forbidden in ["<b>", "<i>", "<code>", "<u>", "<s>", "<a "] {
            assert!(
                !footer_rich.contains(forbidden),
                "unsupported tag {forbidden} leaked into footer: {footer_rich}"
            );
        }

        let footer_entities =
            "<footer>Model &lt;A&amp;B&gt; · 2.5k tok · <mark>82%</mark> · /compact</footer>";
        assert_eq!(
            format_smart_telegram_rich_markdown(
                footer_entities,
                false,
                Some(r#"{"noCollapse":true}"#)
            ),
            footer_entities
        );

        let aside_cite =
            "<aside>Key ==val== and `==literal==`<cite>Author **Name** ==Tag==</cite></aside>";
        let aside_rich =
            format_smart_telegram_rich_markdown(aside_cite, false, Some(r#"{"noCollapse":true}"#));
        assert!(aside_rich.contains("<mark>val</mark>"), "got: {aside_rich}");
        assert!(
            aside_rich.contains("<code>==literal==</code>"),
            "got: {aside_rich}"
        );
        assert!(
            aside_rich.contains("<cite>Author <b>Name</b> <mark>Tag</mark></cite>"),
            "got: {aside_rich}"
        );

        let aside_empty_cite = "<aside>Only ==one==<cite></cite></aside>";
        let aside_empty_rich = format_smart_telegram_rich_markdown(
            aside_empty_cite,
            false,
            Some(r#"{"noCollapse":true}"#),
        );
        assert!(
            aside_empty_rich.contains("<mark>one</mark><cite></cite>"),
            "got: {aside_empty_rich}"
        );

        let aside_html = md_to_telegram_html(aside_cite, false);
        assert!(
            aside_html.contains("<b><u>val</u></b>"),
            "got: {aside_html}"
        );
        assert!(
            aside_html.contains("<code>==literal==</code>"),
            "got: {aside_html}"
        );
        assert!(
            aside_html.contains("<i>Author <b>Name</b> <b><u>Tag</u></b></i>"),
            "got: {aside_html}"
        );

        let fenced = "```md\n<aside>==stay==</aside>\n<footer>**stay**</footer>\n```";
        let fenced_rich =
            format_smart_telegram_rich_markdown(fenced, false, Some(r#"{"noCollapse":true}"#));
        assert!(fenced_rich.contains("==stay=="), "got: {fenced_rich}");
        assert!(fenced_rich.contains("**stay**"), "got: {fenced_rich}");
    }

    #[test]
    fn unpaired_code_tag_and_double_backticks_do_not_corrupt_later_inline_code() {
        // Regression: backtick-quoted `<code>` followed by </code> and `acpbot@72016f7`
        // previously desynced backticks and emitted `</code>acpbot@72016f7\``.
        let aside_unpaired = "<aside>Fixed `<code>` to </code> in `acpbot@72016f7`</aside>";
        let aside_rich = format_smart_telegram_rich_markdown(
            aside_unpaired,
            false,
            Some(r#"{"noCollapse":true}"#),
        );
        assert!(
            aside_rich.contains("<code>&lt;code&gt;</code>"),
            "got: {aside_rich}"
        );
        assert!(
            aside_rich.contains("<code>acpbot@72016f7</code>"),
            "got: {aside_rich}"
        );
        assert!(
            !aside_rich.contains("</code>acpbot@72016f7`"),
            "desynced code tag: {aside_rich}"
        );

        let footer_unpaired =
            "<footer>Fixed `<code>` to </code> in `acpbot@72016f7` · ==ok==</footer>";
        let footer_rich = format_smart_telegram_rich_markdown(
            footer_unpaired,
            false,
            Some(r#"{"noCollapse":true}"#),
        );
        assert_eq!(
            footer_rich,
            "<footer>Fixed &lt;code&gt; to  in acpbot@72016f7 · <mark>ok</mark></footer>"
        );

        // Double-backtick span wrapping single backticks followed by normal inline code
        let dbl_md = "Use `` `<code>` `` then `acpbot@72016f7`\n\n<footer>==done==</footer>";
        let dbl_rich =
            format_smart_telegram_rich_markdown(dbl_md, false, Some(r#"{"noCollapse":true}"#));
        assert!(
            dbl_rich.contains("Use `` `<code>` `` then `acpbot@72016f7`"),
            "got: {dbl_rich}"
        );
        assert!(dbl_rich.contains("<footer><mark>done</mark></footer>"));

        let dbl_html = md_to_telegram_html("Use `` `<code>` `` then `acpbot@72016f7`", false);
        assert!(
            dbl_html.contains("<code>`&lt;code&gt;`</code>"),
            "got: {dbl_html}"
        );
        assert!(
            dbl_html.contains("<code>acpbot@72016f7</code>"),
            "got: {dbl_html}"
        );

        // Backtick inside HTML <code>...</code> must not steal the opening backtick of later spans
        let html_code_tick = "See <code>x ` y</code> and `acpbot@72016f7`";
        let html_out = md_to_telegram_html(html_code_tick, false);
        assert!(html_out.contains("<code>x ` y</code>"), "got: {html_out}");
        assert!(
            html_out.contains("<code>acpbot@72016f7</code>"),
            "got: {html_out}"
        );
        assert!(
            !html_out.contains("</code>acpbot@72016f7`"),
            "got: {html_out}"
        );
    }

    #[test]
    fn details_and_xml_tags_respect_inline_and_fenced_code_spans() {
        // Real <details> containing inline code + `<details>` example must be detected and normalized
        let details_with_code = "<details><summary>Check `foo`</summary>Use `<details>` and `<blockquote expandable>` safely.\n\nMore prose to exceed two hundred characters so it would have been double-wrapped if has_real_details_block failed on inline code spans inside details blocks.</details>";
        let rich = format_smart_telegram_rich_markdown(details_with_code, false, None);
        assert_eq!(rich.matches("</details>").count(), 1, "got: {rich}");
        assert!(
            rich.starts_with("<details>\n<summary>Check `foo`</summary>"),
            "got: {rich}"
        );
        assert!(
            rich.contains("Use `<details>` and `<blockquote expandable>` safely."),
            "got: {rich}"
        );

        // HTML fallback must also expand real <details> containing inline code while keeping inline `<details>` untouched
        let html_msg = format_smart_telegram_message_with_options(
            "Inline `<details><summary>x</summary>y</details>`\n\n<details><summary>Logs</summary>Run `echo ok`</details>",
            false,
            Some(r#"{"noCollapse":true}"#),
        );
        assert!(
            html_msg.contains(
                "<code>&lt;details&gt;&lt;summary&gt;x&lt;/summary&gt;y&lt;/details&gt;</code>"
            ),
            "got: {html_msg}"
        );
        assert!(html_msg.contains("<b>Logs</b>"), "got: {html_msg}");
        assert!(html_msg.contains("<code>echo ok</code>"), "got: {html_msg}");

        // XML callout/wrapper tags inside inline code or fenced code must survive clean_raw_xml_tags
        let xml_in_code = "Mention `<warning>` and `<note>`.\n\n```xml\n<response><result>ok</result></response>\n```";
        let xml_rich =
            format_smart_telegram_rich_markdown(xml_in_code, false, Some(r#"{"noCollapse":true}"#));
        assert!(
            xml_rich.contains("Mention `<warning>` and `<note>`."),
            "got: {xml_rich}"
        );
        assert!(
            xml_rich.contains("<response><result>ok</result></response>"),
            "got: {xml_rich}"
        );
    }

    #[test]
    fn underline_md_converted_in_rich_markdown_preserving_code() {
        let md = "جایی که ++معماری عصر صفوی++ در `++inline++` و c++ و g++ و\n```\n++fenced++\n```\n~~~\n++tilde_fenced++\n~~~\n<pre>++pre_code++</pre> <code>++html_code++</code>\n<tg-button-row><tg-button type=\"copy_text\" text=\"++btn++\">Copy</tg-button></tg-button-row>\n| ستون |\n| --- |\n| ++جدول++ |";
        let rich = format_smart_telegram_rich_markdown(md, true, Some(r#"{"noCollapse":true}"#));
        assert!(rich.contains("<u>معماری عصر صفوی</u>"), "got: {rich}");
        assert!(rich.contains("`++inline++`"), "got: {rich}");
        assert!(rich.contains("c++ و g++"), "got: {rich}");
        assert!(rich.contains("++fenced++"), "got: {rich}");
        assert!(rich.contains("++tilde_fenced++"), "got: {rich}");
        assert!(rich.contains("<pre>++pre_code++</pre>"), "got: {rich}");
        assert!(rich.contains("<code>++html_code++</code>"), "got: {rich}");
        assert!(rich.contains("text=\"++btn++\""), "got: {rich}");
        assert!(rich.contains("| <u>جدول</u> |"), "got: {rich}");

        let details_md = "<details><summary>Title</summary>++inside_details++\n```\n++code_in_details++\n```</details>";
        let details_rich = format_smart_telegram_rich_markdown(details_md, false, None);
        assert!(
            details_rich.contains("<u>inside_details</u>"),
            "got: {details_rich}"
        );
        assert!(
            details_rich.contains("++code_in_details++"),
            "got: {details_rich}"
        );
    }

    #[test]
    fn inline_syntax_docs_do_not_break_details_or_rich_tags() {
        let checklist = "سهمیه: 103/150\n\n- [x] بولد (`**...**`)\n- [ ] دکمه‌ها (<tg-button-row><tg-button>)\n- [ ] کلاژ (<tg-collage>)\n- [ ] آکاردئون (`<details><summary>...</summary>...</details>`)\n- [ ] آکاردئون خام (<details><summary>...</summary>...</details>)";
        let rich =
            format_smart_telegram_rich_markdown(checklist, true, Some(r#"{"noCollapse":true}"#));
        assert!(
            !rich.contains("<details>\n<summary>"),
            "syntax doc mistakenly expanded into block details: {rich}"
        );
        assert!(
            rich.contains("`<tg-collage>`"),
            "bare <tg-collage> should be backtick-wrapped: {rich}"
        );
        assert!(
            rich.contains("`<tg-button-row><tg-button>`"),
            "bare <tg-button-row><tg-button> should be backtick-wrapped: {rich}"
        );

        let html = format_smart_telegram_message_with_options(
            checklist,
            true,
            Some(r#"{"noCollapse":true}"#),
        );
        assert!(
            !html.contains("(<b>...</b>"),
            "inline <details> sample leaked literal <b> across newlines: {html}"
        );
        assert!(
            html.contains("&lt;details&gt;"),
            "backtick code span should remain intact: {html}"
        );
    }
}
