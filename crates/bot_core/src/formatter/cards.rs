use std::borrow::Cow;
use std::sync::LazyLock;

use regex::{NoExpand, Regex};
use serde::{Deserialize, Serialize};

use super::persian::{render_progress_bar, to_persian_digits};
use super::sanitizer::{escape_html, format_fixed_js};
use super::splitter::byte_index_at_utf16_limit;
use crate::redactor::redact_secrets;

static STRIP_HTML_TAG_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"<[^>]+>").expect("invariant: valid HTML tag strip regex"));

static NEWLINE_RUN_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"[\r\n]+").expect("invariant: valid newline run regex"));

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ToolPipelineItem {
    #[serde(default)]
    pub id: String,
    #[serde(default)]
    pub round: i64,
    #[serde(default)]
    pub name: String,
    #[serde(default)]
    pub badge: String,
    #[serde(default)]
    pub title: String,
    #[serde(default)]
    pub preview: String,
    #[serde(default)]
    pub detail: Option<String>,
    #[serde(default)]
    pub status: String,
    #[serde(default)]
    pub start_time: Option<f64>,
    #[serde(default)]
    pub end_time: Option<f64>,
    #[serde(default)]
    pub duration_ms: Option<f64>,
    #[serde(default)]
    pub error: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(untagged)]
pub enum KeyValuePair {
    Tuple(String, String),
    Object { key: String, value: String },
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BuildMarkupRequest {
    pub plain_table: String,
    #[serde(default)]
    pub is_fa: bool,
    #[serde(default)]
    pub chat_id: f64,
    #[serde(default)]
    pub user_id: Option<f64>,
}

#[derive(Debug, Clone, Serialize)]
pub struct CopyTextPayload {
    pub text: String,
}

#[derive(Debug, Clone, Serialize)]
pub struct InlineKeyboardButton {
    pub text: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub copy_text: Option<CopyTextPayload>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub callback_data: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub style: Option<&'static str>,
}

#[derive(Debug, Clone, Serialize)]
pub struct InlineKeyboardMarkup {
    pub inline_keyboard: Vec<Vec<InlineKeyboardButton>>,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct PhaseSpec {
    pub key: Cow<'static, str>,
    pub icon: &'static str,
    pub active_en: Cow<'static, str>,
    pub done_en: Cow<'static, str>,
    pub active_fa: Cow<'static, str>,
    pub done_fa: Cow<'static, str>,
    pub unit_en: &'static str,
    pub unit_fa: &'static str,
}

macro_rules! static_phase {
    ($name:ident, $key:expr, $icon:expr, $active_en:expr, $done_en:expr, $active_fa:expr, $done_fa:expr, $unit_en:expr, $unit_fa:expr) => {
        static $name: PhaseSpec = PhaseSpec {
            key: Cow::Borrowed($key),
            icon: $icon,
            active_en: Cow::Borrowed($active_en),
            done_en: Cow::Borrowed($done_en),
            active_fa: Cow::Borrowed($active_fa),
            done_fa: Cow::Borrowed($done_fa),
            unit_en: $unit_en,
            unit_fa: $unit_fa,
        };
    };
}

static_phase!(
    PHASE_WEB,
    "web",
    "⌖",
    "Searching the web",
    "Searched the web",
    "جستجو در وب",
    "جستجو در وب",
    "queries",
    "مورد"
);
static_phase!(
    PHASE_CODE,
    "code",
    "❖",
    "Inspecting codebase",
    "Inspected codebase",
    "بررسی کد و فایل‌ها",
    "بررسی کد و فایل‌ها",
    "files",
    "فایل"
);
static_phase!(
    PHASE_SHELL,
    "shell",
    "⌘",
    "Running commands",
    "Ran commands",
    "اجرای دستورات",
    "اجرای دستورات",
    "runs",
    "دستور"
);
static_phase!(
    PHASE_BROWSER,
    "browser",
    "⌖",
    "Browsing page",
    "Browsed page",
    "مرور صفحه وب",
    "مرور صفحه وب",
    "steps",
    "مرحله"
);
static_phase!(
    PHASE_MUSIC,
    "music",
    "❖",
    "Preparing audio",
    "Prepared audio",
    "آماده‌سازی صوت",
    "آماده‌سازی صوت",
    "tracks",
    "قطعه"
);
static_phase!(
    PHASE_MEDIA,
    "media",
    "❖",
    "Processing media",
    "Processed media",
    "پردازش رسانه",
    "پردازش رسانه",
    "items",
    "مورد"
);
static_phase!(
    PHASE_MARKET,
    "market",
    "◈",
    "Checking market rates",
    "Checked market rates",
    "استعلام نرخ بازار",
    "استعلام نرخ بازار",
    "checks",
    "استعلام"
);
static_phase!(
    PHASE_MEMORY,
    "memory",
    "◈",
    "Reading context",
    "Read context",
    "بررسی حافظه و زمینه",
    "بررسی حافظه و زمینه",
    "lookups",
    "مورد"
);
static_phase!(
    PHASE_SOCIAL,
    "social",
    "⌘",
    "Running action",
    "Completed action",
    "اجرای عملیات",
    "اجرای عملیات",
    "actions",
    "عملیات"
);
static_phase!(
    PHASE_LOAD,
    "load",
    "⌬",
    "Preparing tools",
    "Prepared tools",
    "آماده‌سازی ابزارها",
    "ابزارها آماده شد",
    "tools",
    "ابزار"
);
static_phase!(
    PHASE_USE,
    "use",
    "✦",
    "Running module",
    "Completed module",
    "اجرای ماژول",
    "ماژول اجرا شد",
    "calls",
    "مورد"
);
static_phase!(
    PHASE_AUDIT,
    "audit",
    "⌖",
    "Auditing telemetry",
    "Audited telemetry",
    "بررسی بلک‌باکس و گزارش",
    "گزارش بلک‌باکس آماده شد",
    "checks",
    "بررسی"
);
static_phase!(
    PHASE_SYNTH,
    "synth",
    "▸",
    "Writing response",
    "Response ready",
    "نگارش پاسخ نهایی",
    "پاسخ آماده شد",
    "steps",
    "مرحله"
);

#[inline]
fn slice_utf16_prefix(s: &str, max_utf16: usize) -> &str {
    let end = byte_index_at_utf16_limit(s, max_utf16);
    &s[..end]
}

#[inline]
fn strip_md_markers(s: &str) -> String {
    s.chars()
        .filter(|&c| !matches!(c, '*' | '_' | '`' | '~'))
        .collect()
}

#[inline]
fn format_js_number(n: f64) -> String {
    if n.is_nan() {
        return "NaN".to_string();
    }
    if n == 0.0 {
        return "0".to_string();
    }
    n.to_string()
}

/// Strips HTML tags, decodes common HTML entities, flattens newlines, and trims whitespace.
pub fn strip_html_and_newlines_for_status(raw: &str) -> String {
    let no_tags = STRIP_HTML_TAG_RE.replace_all(raw, NoExpand(""));
    let decoded = no_tags
        .replace("&lt;", "<")
        .replace("&gt;", ">")
        .replace("&quot;", "\"")
        .replace("&#39;", "'")
        .replace("&amp;", "&");
    let flat = NEWLINE_RUN_RE.replace_all(&decoded, NoExpand(" "));
    flat.trim().to_string()
}

/// Escapes `|` characters and flattens newlines for GFM table cells.
pub fn escape_pipe_and_newlines(text: &str) -> String {
    let escaped = text.replace('|', "\\|");
    let flat = NEWLINE_RUN_RE.replace_all(&escaped, NoExpand(" "));
    flat.trim().to_string()
}

/// Renders the modern card-based tool pipeline status message for Telegram HTML.
pub fn render_modern_status_card(items: &[ToolPipelineItem], is_fa: bool) -> String {
    if items.is_empty() {
        return String::new();
    }

    let total_count = items.len();
    let done_count = items
        .iter()
        .filter(|it| it.status == "done" || it.status == "error")
        .count();
    let ratio = if total_count > 0 {
        done_count as f64 / total_count as f64
    } else {
        0.0
    };
    // JS Math.round(ratio * 100) for non-negative ratio in [0, 1]
    let percent = (ratio * 100.0 + 0.5).floor() as u64;
    let percent_str = if is_fa {
        to_persian_digits(&percent.to_string())
    } else {
        percent.to_string()
    };
    let bar = render_progress_bar(ratio, 8.0, "█", "░");

    let header = if is_fa {
        "✦ <b>در حال اجرای ابزارها...</b>"
    } else {
        "✦ <b>Executing Tools...</b>"
    };

    let mut lines = Vec::with_capacity(items.len() * 2 + 2);
    lines.push(header.to_string());

    for item in items {
        let badge_raw = if item.badge.is_empty() {
            Cow::Borrowed("TOOL")
        } else {
            redact_secrets(&item.badge)
        };
        let badge = escape_html(badge_raw.as_ref());
        let title = if !item.title.is_empty() {
            escape_html(redact_secrets(&item.title).as_ref())
        } else if item.name.is_empty() {
            "Tool".to_string()
        } else {
            escape_html(redact_secrets(&item.name).as_ref())
        };

        match item.status.as_str() {
            "running" => {
                let raw_preview = if item.preview.is_empty() {
                    Cow::Borrowed("")
                } else {
                    redact_secrets(item.preview.trim())
                };
                let preview_part = if raw_preview.is_empty() {
                    String::new()
                } else {
                    format!(" — {}", escape_html(raw_preview.as_ref()))
                };
                lines.push(format!(
                    "◐ <code>[{badge}]</code> <b>{title}</b>{preview_part}"
                ));
            }
            "done" => {
                lines.push(format!("✓ <code>[{badge}]</code> {title}"));
            }
            "error" => {
                let raw_err = match item.error.as_deref() {
                    Some(err) if !err.is_empty() => err,
                    _ => {
                        if is_fa {
                            "خطا"
                        } else {
                            "Error"
                        }
                    }
                };
                let error_text = escape_html(redact_secrets(raw_err).as_ref());
                lines.push(format!(
                    "✕ <code>[{badge}]</code> {title} (<i>{error_text}</i>)"
                ));
            }
            _ => {}
        }

        if let Some(detail) = item
            .detail
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            let redacted_detail = redact_secrets(detail);
            let safe_detail = escape_html(slice_utf16_prefix(redacted_detail.as_ref(), 500));
            lines.push(format!("<blockquote expandable>{safe_detail}</blockquote>"));
        }
    }

    let footer = if is_fa {
        format!("<code>[{bar}] {percent_str}٪</code>")
    } else {
        format!("<code>[{bar}] {percent_str}%</code>")
    };
    lines.push(footer);

    lines.join("\n")
}

/// Formats a key-value list into compact Telegram HTML bullet points.
pub fn render_compact_key_value(pairs: &[KeyValuePair]) -> String {
    pairs
        .iter()
        .map(|p| {
            let (k, v) = match p {
                KeyValuePair::Tuple(k, v) => (k.as_str(), v.as_str()),
                KeyValuePair::Object { key, value } => (key.as_str(), value.as_str()),
            };
            format!(
                "• <b>{}:</b> <code>{}</code>",
                escape_html(k),
                escape_html(v)
            )
        })
        .collect::<Vec<_>>()
        .join("\n")
}

/// Renders a pure native GitHub-Flavored Markdown (GFM) status table.
pub fn render_tool_status_table(items: &[ToolPipelineItem], is_fa: bool, now_ms: f64) -> String {
    if items.is_empty() {
        return String::new();
    }

    let header_line = if is_fa {
        "| ابزار | هدف | وضعیت | تاخیر |"
    } else {
        "| Tool | Target | Status | Latency |"
    };

    let mut table_lines = Vec::with_capacity(items.len() + 2);
    table_lines.push(header_line.to_string());
    table_lines.push("| :--- | :--- | :---: | ---: |".to_string());

    for item in items {
        let fallback_tool = if is_fa { "ابزار" } else { "Tool" };
        let tool_source = if !item.name.is_empty() {
            item.name.as_str()
        } else if !item.badge.is_empty() {
            item.badge.as_str()
        } else {
            fallback_tool
        };
        let tool = escape_pipe_and_newlines(slice_utf16_prefix(tool_source, 24));

        let fallback_target = if is_fa { "پردازش" } else { "Processing" };
        let raw_target = if !item.title.is_empty() {
            item.title.as_str()
        } else if !item.preview.is_empty() {
            item.preview.as_str()
        } else {
            fallback_target
        };
        let redacted_target = redact_secrets(raw_target);
        let stripped_target = strip_html_and_newlines_for_status(redacted_target.as_ref());
        let target_escaped = escape_pipe_and_newlines(slice_utf16_prefix(&stripped_target, 32));
        let target = if target_escaped.is_empty() {
            "—"
        } else {
            target_escaped.as_str()
        };

        let status = match item.status.as_str() {
            "running" => {
                if is_fa {
                    "◐ در حال اجرا"
                } else {
                    "◐ Running"
                }
            }
            "done" => {
                if is_fa {
                    "✓ تکمیل"
                } else {
                    "✓ Done"
                }
            }
            "error" => {
                if is_fa {
                    "✕ خطا"
                } else {
                    "✕ Error"
                }
            }
            _ => {
                if is_fa {
                    "○ در انتظار"
                } else {
                    "○ Pending"
                }
            }
        };

        let latency = if let Some(dur) = item.duration_ms.filter(|&d| d >= 0.0) {
            format!("{}s", format_fixed_js(dur / 1000.0, 1))
        } else if let Some(start) = item.start_time.filter(|&t| t != 0.0 && !t.is_nan()) {
            let sec = ((now_ms - start) / 1000.0).floor().max(1.0);
            format!("{}s", format_js_number(sec))
        } else {
            "—".to_string()
        };

        table_lines.push(format!("| {tool} | {target} | {status} | {latency} |"));
    }

    table_lines.join("\n")
}

/// Builds the single-layer inline keyboard for the tool status table.
pub fn build_tool_status_markup(
    plain_table: &str,
    is_fa: bool,
    chat_id: f64,
    user_id: Option<f64>,
) -> InlineKeyboardMarkup {
    let uid = user_id.map_or_else(String::new, format_js_number);
    let copy_label = if is_fa {
        "◈ کپی وضعیت"
    } else {
        "◈ Copy Status"
    };
    let cancel_label = if is_fa { "✕ توقف" } else { "✕ Stop" };
    let cancel_data = format!("ai_cancel:{}:{uid}", format_js_number(chat_id));

    InlineKeyboardMarkup {
        inline_keyboard: vec![vec![
            InlineKeyboardButton {
                text: copy_label.to_string(),
                copy_text: Some(CopyTextPayload {
                    text: slice_utf16_prefix(plain_table, 256).to_string(),
                }),
                callback_data: None,
                style: Some("success"),
            },
            InlineKeyboardButton {
                text: cancel_label.to_string(),
                copy_text: None,
                callback_data: Some(slice_utf16_prefix(&cancel_data, 64).to_string()),
                style: Some("danger"),
            },
        ]],
    }
}

#[inline]
fn extract_title_and_preview(
    active: &ToolPipelineItem,
    is_fa: bool,
    strip_md_from_title: bool,
) -> (String, String, bool) {
    let raw_title = if !active.title.is_empty() {
        active.title.as_str()
    } else if !active.name.is_empty() {
        active.name.as_str()
    } else if is_fa {
        "در حال اجرای ابزار..."
    } else {
        "Executing tool..."
    };
    let title_redacted = redact_secrets(raw_title);
    let stripped_title = strip_html_and_newlines_for_status(title_redacted.as_ref());
    let clean_title = if strip_md_from_title {
        strip_md_markers(&stripped_title)
    } else {
        stripped_title
    };

    let clean_preview = if !active.preview.is_empty() {
        let preview_redacted = redact_secrets(&active.preview);
        strip_html_and_newlines_for_status(preview_redacted.as_ref())
    } else {
        String::new()
    };

    let preview_lower = clean_preview.to_lowercase();
    let normalized_preview_core = preview_lower
        .trim_matches(|c| matches!(c, '«' | '»' | '"' | '\''))
        .trim();
    let show_preview = !clean_preview.is_empty()
        && !normalized_preview_core.is_empty()
        && !clean_title.to_lowercase().contains(normalized_preview_core);

    (clean_title, clean_preview, show_preview)
}

#[inline]
fn resolve_elapsed_sec(
    active: Option<&ToolPipelineItem>,
    elapsed_sec: Option<f64>,
    now_ms: f64,
) -> f64 {
    if let Some(el) = elapsed_sec {
        return el.max(1.0);
    }
    let start = active
        .and_then(|it| it.start_time)
        .filter(|&t| t != 0.0 && !t.is_nan())
        .unwrap_or(now_ms);
    ((now_ms - start) / 1000.0).floor().max(1.0)
}

/// Renders a single-line Markdown status for Group Chats via Bot API 10.x `sendRichMessage`.
pub fn render_single_line_tool_markdown(
    items: &[ToolPipelineItem],
    is_fa: bool,
    elapsed_sec: Option<f64>,
    now_ms: f64,
) -> String {
    if items.is_empty() {
        let sec = format_js_number(elapsed_sec.unwrap_or(1.0).max(1.0));
        return if is_fa {
            format!("> ✦ **در حال تفکر...** · *{sec}s*")
        } else {
            format!("> ✦ **Thinking...** · *{sec}s*")
        };
    }

    let running: Vec<&ToolPipelineItem> =
        items.iter().filter(|it| it.status == "running").collect();
    let active = running
        .last()
        .copied()
        .unwrap_or_else(|| &items[items.len() - 1]);
    let done_count = items
        .iter()
        .filter(|it| it.status == "done" || it.status == "error")
        .count();
    let total_count = items.len();

    let sec = format_js_number(resolve_elapsed_sec(Some(active), elapsed_sec, now_ms));
    let (clean_title, clean_preview, show_preview) = extract_title_and_preview(active, is_fa, true);

    let preview_part = if show_preview {
        format!(" · `{}`", clean_preview.replace('`', "'"))
    } else {
        String::new()
    };
    let batch_part = if total_count > 1 {
        format!("`[{done_count}/{total_count}]` ")
    } else {
        String::new()
    };
    let extra_part = if running.len() > 1 {
        format!(" *(+{})*", running.len() - 1)
    } else {
        String::new()
    };
    let status_icon = if running.is_empty() { "✓" } else { "✦" };

    let raw = format!(
        "> {status_icon} {batch_part}**{clean_title}**{preview_part}{extra_part} · *{sec}s*"
    );
    redact_secrets(&raw).into_owned()
}

/// Renders @mira-style status text for native `<tg-thinking>...</tg-thinking>` in `sendRichMessageDraft`.
pub fn render_mira_thinking_text(
    items: &[ToolPipelineItem],
    is_fa: bool,
    elapsed_sec: Option<f64>,
    now_ms: f64,
) -> String {
    if items.is_empty() {
        let sec = format_js_number(elapsed_sec.unwrap_or(1.0).max(1.0));
        return if is_fa {
            format!("◈ در حال تفکر... {sec}s")
        } else {
            format!("◈ Thinking... {sec}s")
        };
    }

    let running: Vec<&ToolPipelineItem> =
        items.iter().filter(|it| it.status == "running").collect();
    let active = running
        .last()
        .copied()
        .unwrap_or_else(|| &items[items.len() - 1]);
    let sec = format_js_number(resolve_elapsed_sec(Some(active), elapsed_sec, now_ms));
    let (clean_title, clean_preview, show_preview) =
        extract_title_and_preview(active, is_fa, false);

    let preview_part = if show_preview {
        format!(" ({clean_preview})")
    } else {
        String::new()
    };
    let extra_part = if running.len() > 1 {
        format!(" (+{})", running.len() - 1)
    } else {
        String::new()
    };

    let raw = format!("{clean_title}{preview_part}{extra_part} · {sec}s");
    redact_secrets(&raw).into_owned()
}

fn lookup_static_phase(norm: &str) -> Option<&'static PhaseSpec> {
    match norm {
        "web_search"
        | "weather_info"
        | "digikala"
        | "search_digikala"
        | "digikala_product_details" => Some(&PHASE_WEB),

        "code_search"
        | "code_read_file"
        | "code_outline_file"
        | "code_search_symbols"
        | "code_find_files"
        | "code_patch_file"
        | "code_verify"
        | "code_rollback"
        | "file_read"
        | "file_write"
        | "file_edit" => Some(&PHASE_CODE),

        "bash" | "bashout" | "python_eval" | "bot_lifecycle_restart" => Some(&PHASE_SHELL),

        "browser_action" => Some(&PHASE_BROWSER),

        "download_and_send_music"
        | "play_music"
        | "music_lyrics"
        | "music_playlist"
        | "music_search"
        | "download_youtube_audio"
        | "send_voice_note" => Some(&PHASE_MUSIC),

        "download_social_video"
        | "youtube_download"
        | "generate_image"
        | "create_gif"
        | "read_media"
        | "telegram_send_media"
        | "create_document"
        | "convert_document"
        | "telegram_publish_article" => Some(&PHASE_MEDIA),

        "market_prices" | "iran_market_prices" | "crypto_rates" | "get_crypto_price"
        | "star_price" => Some(&PHASE_MARKET),

        "memory_manage"
        | "user_memory_manage"
        | "bot_manage_group_memory"
        | "global_memory_manage"
        | "generate_group_digest"
        | "read_group_context" => Some(&PHASE_MEMORY),

        "load_tools" => Some(&PHASE_LOAD),
        "use_tool" => Some(&PHASE_USE),
        "system_blackbox_audit" | "bot_database_query" => Some(&PHASE_AUDIT),

        "bot_manage_user"
        | "bot_manage_models"
        | "bot_manage_quota_packs"
        | "bot_manage_force_join"
        | "bot_manage_cron"
        | "bot_broadcast"
        | "bot_group_blacklist"
        | "vault_manage"
        | "set_model_effort"
        | "github_action"
        | "github_raw_api"
        | "telegram_action"
        | "telegram_raw_api"
        | "ask_user_questions"
        | "reminders"
        | "set_reminder"
        | "list_reminders"
        | "cancel_reminder"
        | "ai_transfer_quota"
        | "create_purchase_invoice"
        | "bot_commands" => Some(&PHASE_SOCIAL),

        "synth" => Some(&PHASE_SYNTH),

        _ => None,
    }
}

/// Resolves a `ToolPipelineItem` to its grouped display `PhaseSpec`.
pub fn resolve_phase_spec(item: &ToolPipelineItem, is_fa: bool) -> PhaseSpec {
    let norm = item.name.trim().to_lowercase();
    if let Some(spec) = lookup_static_phase(&norm) {
        return spec.clone();
    }
    if norm.starts_with("music_") || norm.contains("music") || norm.contains("audio") {
        return PHASE_MUSIC.clone();
    }
    if norm.contains("video") || norm.contains("image") || norm.contains("photo") {
        return PHASE_MEDIA.clone();
    }
    if norm.contains("crypto") || norm.contains("market") {
        return PHASE_MARKET.clone();
    }
    if norm.starts_with("code_") || norm.starts_with("file_") {
        return PHASE_CODE.clone();
    }
    if norm.starts_with("bot_") || norm.starts_with("telegram_") || norm.starts_with("github_") {
        return PHASE_SOCIAL.clone();
    }

    let label_source = if !item.title.is_empty() {
        item.title.as_str()
    } else if !norm.is_empty() {
        norm.as_str()
    } else {
        "Tool"
    };
    let redacted = redact_secrets(label_source);
    let stripped = strip_md_markers(&strip_html_and_newlines_for_status(redacted.as_ref()));
    let clean_label = if stripped.is_empty() {
        if is_fa {
            "اجرای ابزار".to_string()
        } else {
            "Running tool".to_string()
        }
    } else {
        stripped
    };

    let key_suffix = if norm.is_empty() {
        clean_label.as_str()
    } else {
        norm.as_str()
    };

    PhaseSpec {
        key: Cow::Owned(format!("tool:{key_suffix}")),
        icon: "⌘",
        active_en: Cow::Owned(clean_label.clone()),
        done_en: Cow::Owned(clean_label.clone()),
        active_fa: Cow::Owned(clean_label.clone()),
        done_fa: Cow::Owned(clean_label),
        unit_en: "runs",
        unit_fa: "مورد",
    }
}

/// Formats a millisecond duration into short `1.2s` / `12s` (or Persian `۱.۲ ثانیه`).
pub fn format_duration_short(ms: f64, is_fa: bool) -> String {
    let sec = (ms / 1000.0).max(0.1);
    let formatted = if sec >= 10.0 {
        let rounded = (sec + 0.5).floor();
        format_js_number(rounded)
    } else {
        format_fixed_js(sec, 1)
    };
    if is_fa {
        format!("{} ثانیه", to_persian_digits(&formatted))
    } else {
        format!("{formatted}s")
    }
}

/// Renders a clean, grouped-phase RichMessage Markdown status card for Bot API 10.4+.
pub fn render_grouped_tool_status_markdown(
    items: &[ToolPipelineItem],
    is_fa: bool,
    now_ms: f64,
) -> String {
    if items.is_empty() {
        return String::new();
    }

    struct PhaseGroup<'a> {
        spec: PhaseSpec,
        items: Vec<&'a ToolPipelineItem>,
    }

    let mut groups: Vec<PhaseGroup<'_>> = Vec::new();
    let mut earliest_start = now_ms;

    for item in items {
        if let Some(start) = item.start_time.filter(|&t| t != 0.0 && !t.is_nan()) {
            if start < earliest_start {
                earliest_start = start;
            }
        }
        let spec = resolve_phase_spec(item, is_fa);
        if let Some(idx) = groups.iter().position(|g| g.spec.key == spec.key) {
            groups[idx].items.push(item);
        } else {
            groups.push(PhaseGroup {
                spec,
                items: vec![item],
            });
        }
    }

    let any_running = items.iter().any(|it| it.status == "running");
    let total_elapsed_ms = (now_ms - earliest_start).max(100.0);

    let mut lines: Vec<String> = Vec::with_capacity(groups.len() + 2);
    if groups.len() > 1 {
        let header_title = if any_running {
            if is_fa {
                "در حال انجام..."
            } else {
                "Working..."
            }
        } else if is_fa {
            "انجام شد"
        } else {
            "Completed"
        };
        let header_icon = if any_running { "✦" } else { "✓" };
        lines.push(format!(
            "> {header_icon} **{header_title}** · *{}*",
            format_duration_short(total_elapsed_ms, is_fa)
        ));
        lines.push(String::new());
    }

    for grp in groups {
        let running_items: Vec<&ToolPipelineItem> = grp
            .items
            .iter()
            .copied()
            .filter(|it| it.status == "running")
            .collect();
        let error_count = grp.items.iter().filter(|it| it.status == "error").count();
        let is_group_running = !running_items.is_empty();
        let count = grp.items.len();

        let mut group_duration_ms: f64 = 0.0;
        for it in &grp.items {
            if let Some(dur) = it.duration_ms.filter(|&d| d >= 0.0) {
                group_duration_ms = group_duration_ms.max(dur);
            } else if let Some(start) = it.start_time.filter(|&t| t != 0.0 && !t.is_nan()) {
                group_duration_ms = group_duration_ms.max(now_ms - start);
            }
        }

        let count_tag = if count > 1 {
            let count_str = if is_fa {
                to_persian_digits(&count.to_string())
            } else {
                count.to_string()
            };
            let unit = if is_fa {
                grp.spec.unit_fa
            } else {
                grp.spec.unit_en
            };
            format!(" ({count_str} {unit})")
        } else {
            String::new()
        };

        let time_part = if group_duration_ms > 0.0 {
            format!(" · *{}*", format_duration_short(group_duration_ms, is_fa))
        } else {
            String::new()
        };

        if is_group_running {
            let active = running_items[running_items.len() - 1];
            let label = if is_fa {
                grp.spec.active_fa.as_ref()
            } else {
                grp.spec.active_en.as_ref()
            };
            let raw_preview = if !active.preview.is_empty() {
                let redacted = redact_secrets(&active.preview);
                strip_html_and_newlines_for_status(redacted.as_ref())
            } else {
                String::new()
            };
            let clean_preview_raw = strip_md_markers(&raw_preview);
            let clean_preview = slice_utf16_prefix(&clean_preview_raw, 44).trim();
            let show_preview = !clean_preview.is_empty()
                && clean_preview.to_lowercase() != label.to_lowercase()
                && grp.spec.key.as_ref() != "synth";
            let preview_part = if show_preview {
                format!(" — `{clean_preview}`")
            } else {
                String::new()
            };
            lines.push(format!(
                "{} **{label}**{count_tag}{preview_part}{time_part}",
                grp.spec.icon
            ));
        } else if error_count > 0 && error_count == count {
            let label = if is_fa {
                grp.spec.done_fa.as_ref()
            } else {
                grp.spec.done_en.as_ref()
            };
            let err_tag = if is_fa { "ناموفق" } else { "failed" };
            lines.push(format!("⛨ {label}{count_tag} ({err_tag}){time_part}"));
        } else {
            let label = if is_fa {
                grp.spec.done_fa.as_ref()
            } else {
                grp.spec.done_en.as_ref()
            };
            lines.push(format!("✓ {label}{count_tag}{time_part}"));
        }
    }

    lines.join("\n")
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample_item(id: &str, name: &str, status: &str) -> ToolPipelineItem {
        ToolPipelineItem {
            id: id.to_string(),
            round: 1,
            name: name.to_string(),
            badge: "WEB".to_string(),
            title: "Search Web".to_string(),
            preview: "query".to_string(),
            detail: None,
            status: status.to_string(),
            start_time: Some(1_000_000.0),
            end_time: None,
            duration_ms: None,
            error: None,
        }
    }

    #[test]
    fn strip_and_escape_helpers() {
        assert_eq!(
            strip_html_and_newlines_for_status("  <b>Hello</b> &amp; &lt;world&gt;\r\nNext  "),
            "Hello & <world> Next"
        );
        assert_eq!(escape_pipe_and_newlines("  a | b\r\nc  "), "a \\| b c");
    }

    #[test]
    fn modern_status_card_and_compact_kv() {
        assert_eq!(render_modern_status_card(&[], false), "");
        let items = vec![
            sample_item("1", "web_search", "done"),
            sample_item("2", "bash", "running"),
        ];
        let card = render_modern_status_card(&items, false);
        assert!(card.contains("✦ <b>Executing Tools...</b>"));
        assert!(card.contains("✓ <code>[WEB]</code> Search Web"));
        assert!(card.contains("◐ <code>[WEB]</code> <b>Search Web</b> — query"));
        assert!(card.contains("<code>[████░░░░] 50%</code>"));

        let kv = render_compact_key_value(&[
            KeyValuePair::Tuple("Model".to_string(), "<gpt-5>".to_string()),
            KeyValuePair::Object {
                key: "Tier".to_string(),
                value: "Pro & Max".to_string(),
            },
        ]);
        assert_eq!(
            kv,
            "• <b>Model:</b> <code>&lt;gpt-5&gt;</code>\n• <b>Tier:</b> <code>Pro &amp; Max</code>"
        );
    }

    #[test]
    fn load_use_and_audit_static_phases_match() {
        let p_load = lookup_static_phase("load_tools").expect("load_tools phase");
        assert_eq!(p_load.icon, "⌬");
        let p_use = lookup_static_phase("use_tool").expect("use_tool phase");
        assert_eq!(p_use.icon, "✦");
        let p_audit = lookup_static_phase("system_blackbox_audit").expect("audit phase");
        assert_eq!(p_audit.icon, "⌖");
    }

    #[test]
    fn tool_table_and_grouped_status() {
        let mut item1 = sample_item("1", "web_search", "done");
        item1.duration_ms = Some(1250.0);
        let mut item2 = sample_item("2", "custom_tool", "error");
        item2.title = "Custom analyzer".to_string();
        item2.duration_ms = Some(300.0);

        let mut item3 = sample_item("3", "queued_tool", "pending");
        item3.title = format!("{}|after", "a".repeat(31));
        let table = render_tool_status_table(&[item1.clone(), item2.clone(), item3], false, 1_002_000.0);
        assert!(table.contains("| Tool | Target | Status | Latency |"));
        assert!(table.contains("| web_search | Search Web | ✓ Done | 1.3s |"));
        assert!(table.contains("| custom_tool | Custom analyzer | ✕ Error | 0.3s |"));
        assert!(table.contains(&format!("| queued_tool | {}\\| | ○ Pending |", "a".repeat(31))));

        let grouped = render_grouped_tool_status_markdown(&[item1, item2], false, 1_002_000.0);
        assert!(grouped.contains("> ✓ **Completed** · *2.0s*"));
        assert!(grouped.contains("✓ Searched the web · *1.3s*"));
        assert!(grouped.contains("⛨ Custom analyzer (failed) · *0.3s*"));
    }
}
