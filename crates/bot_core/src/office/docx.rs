use super::{has_persian_arabic, resolve_scale_and_body_pt, DocumentThemeColors};
use crate::formatter::url::{escape_html, escape_html_attr};
use regex::Regex;
use serde::Deserialize;
use std::io::Write;
use std::path::Path;
use std::sync::LazyLock;
use zip::{write::SimpleFileOptions, ZipWriter};

static INLINE_MD_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(`[^`]+`|\*\*(.+?)\*\*|__(.+?)__|\*([^*\n]+?)\*|_([^_\n]+?)_)").unwrap()
});
static HEADING_MD_RE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^(#{1,6})\s+(.+)$").unwrap());
static HR_MD_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^(?:---+|\*\*\*+|___+)$").unwrap());
static QUOTE_MD_RE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^\s*>\s?").unwrap());
static TABLE_SEP_RE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^\|?[\s:|-]+\|?$").unwrap());
static UL_MD_RE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^(\s*)[-*+]\s+(.+)$").unwrap());
static OL_MD_RE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^(\s*)(\d+\.)\s+(.+)$").unwrap());

#[derive(Debug, Deserialize)]
pub struct DocxSectionItem {
    #[serde(rename = "type", default)]
    pub kind: Option<String>,
    #[serde(default)]
    pub level: Option<u8>,
    #[serde(default)]
    pub text: Option<serde_json::Value>,
    #[serde(default)]
    pub rows: Option<Vec<Vec<serde_json::Value>>>,
}

#[derive(Debug, Deserialize)]
#[serde(untagged)]
pub enum DocxContentInput {
    Markdown(String),
    Sections(Vec<DocxSectionItem>),
}

#[derive(Debug, Deserialize)]
pub struct DocxSpec {
    pub content: DocxContentInput,
    #[serde(default)]
    pub title: Option<String>,
    #[serde(default)]
    pub subtitle: Option<String>,
    #[serde(default)]
    pub author: Option<String>,
    #[serde(default)]
    pub header: Option<String>,
    #[serde(default)]
    pub footer: Option<String>,
    #[serde(default)]
    pub page_numbers: Option<bool>,
    #[serde(default)]
    pub scale: Option<f64>,
    #[serde(default)]
    pub font_size: Option<f64>,
    #[serde(default)]
    pub rtl: Option<bool>,
    #[serde(default)]
    pub font: Option<String>,
    #[serde(default)]
    pub bold_headers: Option<bool>,
    #[serde(default)]
    pub page_size: Option<String>,
    #[serde(default)]
    pub theme: DocumentThemeColors,
}

#[derive(Clone, Copy)]
struct RunStyle<'a> {
    font: &'a str,
    half_pts: u32,
    color: &'a str,
    code_bg: &'a str,
    bold: bool,
    italic: bool,
    rtl: bool,
}

#[derive(Clone, Copy)]
struct DocxCtx<'a> {
    theme: &'a DocumentThemeColors,
    font: &'a str,
    body_pt: f64,
    scale: f64,
    rtl: bool,
    bold_headers: bool,
}

#[inline]
fn to_half_pts(pt: f64) -> u32 {
    (pt * 2.0).round().max(10.0) as u32
}

#[inline]
fn align_str(rtl: bool) -> &'static str {
    if rtl {
        "right"
    } else {
        "left"
    }
}

fn push_text_run(
    out: &mut String,
    text: &str,
    s: RunStyle<'_>,
    shade_fill: Option<&str>,
    line_break: bool,
) {
    let f = escape_html_attr(s.font);
    out.push_str(&format!(
        "<w:r><w:rPr><w:rFonts w:ascii=\"{f}\" w:hAnsi=\"{f}\" w:cs=\"{f}\"/>"
    ));
    if s.bold {
        out.push_str("<w:b/><w:bCs/>");
    }
    if s.italic {
        out.push_str("<w:i/><w:iCs/>");
    }
    if s.rtl {
        out.push_str("<w:rtl/>");
    }
    out.push_str(&format!(
        "<w:color w:val=\"{}\"/><w:sz w:val=\"{}\"/><w:szCs w:val=\"{}\"/>",
        escape_html_attr(s.color),
        s.half_pts,
        s.half_pts
    ));
    if let Some(fill) = shade_fill {
        out.push_str(&format!(
            "<w:shd w:val=\"clear\" w:color=\"auto\" w:fill=\"{}\"/>",
            escape_html_attr(fill)
        ));
    }
    if line_break {
        out.push_str("</w:rPr><w:br/></w:r>");
    } else {
        out.push_str(&format!(
            "</w:rPr><w:t xml:space=\"preserve\">{}</w:t></w:r>",
            escape_html(text)
        ));
    }
}

fn push_inline_md_runs(out: &mut String, text: &str, s: RunStyle<'_>) {
    let (mut last, mut wrote) = (0usize, false);
    for caps in INLINE_MD_RE.captures_iter(text) {
        let m = caps.get(0).unwrap();
        if m.start() > last {
            push_text_run(out, &text[last..m.start()], s, None, false);
        }
        let tok = m.as_str();
        if tok.starts_with('`') && tok.len() >= 2 {
            let code_s = RunStyle {
                font: "Consolas",
                half_pts: s.half_pts.saturating_mul(9).saturating_div(10).max(16),
                bold: false,
                italic: false,
                rtl: false,
                ..s
            };
            push_text_run(out, &tok[1..tok.len() - 1], code_s, Some(s.code_bg), false);
        } else if let Some(b) = caps.get(2).or_else(|| caps.get(3)) {
            push_text_run(out, b.as_str(), RunStyle { bold: true, ..s }, None, false);
        } else if let Some(it) = caps.get(4).or_else(|| caps.get(5)) {
            push_text_run(
                out,
                it.as_str(),
                RunStyle { italic: true, ..s },
                None,
                false,
            );
        }
        wrote = true;
        last = m.end();
    }
    if last < text.len() || !wrote {
        push_text_run(out, &text[last..], s, None, false);
    }
}

fn push_para(
    out: &mut String,
    rtl: bool,
    align: &str,
    spacing: (u32, u32, u32),
    extra_ppr: &str,
    runs: &str,
) {
    out.push_str("<w:p><w:pPr>");
    if rtl {
        out.push_str("<w:bidi/>");
    }
    out.push_str(&format!("<w:jc w:val=\"{align}\"/><w:spacing w:before=\"{}\" w:after=\"{}\" w:line=\"{}\" w:lineRule=\"auto\"/>{extra_ppr}</w:pPr>{runs}</w:p>", spacing.0, spacing.1, spacing.2));
}

fn push_table(out: &mut String, rows: &[Vec<String>], ctx: DocxCtx<'_>) {
    let pad = (80.0 * ctx.scale).round() as u32;
    let half_pts = to_half_pts(ctx.body_pt * 0.93);
    let max_cols = rows.iter().map(Vec::len).max().unwrap_or(1).max(1);
    let bdr = escape_html_attr(&ctx.theme.border_color);
    let borders = format!("<w:top w:val=\"single\" w:sz=\"4\" w:space=\"0\" w:color=\"{bdr}\"/><w:left w:val=\"single\" w:sz=\"4\" w:space=\"0\" w:color=\"{bdr}\"/><w:bottom w:val=\"single\" w:sz=\"4\" w:space=\"0\" w:color=\"{bdr}\"/><w:right w:val=\"single\" w:sz=\"4\" w:space=\"0\" w:color=\"{bdr}\"/>");

    out.push_str("<w:tbl><w:tblPr><w:tblW w:w=\"5000\" w:type=\"pct\"/>");
    if ctx.rtl {
        out.push_str("<w:bidiVisual/>");
    }
    out.push_str(&format!("<w:tblBorders>{borders}</w:tblBorders></w:tblPr>"));

    let fallback = [vec![String::new()]];
    let safe_rows = if rows.is_empty() { &fallback[..] } else { rows };
    let sp = (40.0 * ctx.scale).round() as u32;

    for (r_idx, row) in safe_rows.iter().enumerate() {
        let is_hdr = ctx.bold_headers && r_idx == 0;
        let fill = if is_hdr {
            &ctx.theme.header_bg
        } else if r_idx % 2 == 0 {
            &ctx.theme.zebra_bg
        } else {
            &ctx.theme.page_bg
        };
        let col = if is_hdr {
            &ctx.theme.header_text
        } else {
            &ctx.theme.body
        };
        out.push_str("<w:tr>");
        if is_hdr {
            out.push_str("<w:trPr><w:tblHeader/></w:trPr>");
        }
        for c_idx in 0..max_cols {
            let txt = row.get(c_idx).map(String::as_str).unwrap_or("");
            out.push_str(&format!("<w:tc><w:tcPr><w:tcBorders>{borders}</w:tcBorders><w:shd w:val=\"clear\" w:color=\"auto\" w:fill=\"{}\"/><w:tcMar><w:top w:w=\"{pad}\" w:type=\"dxa\"/><w:left w:w=\"{pad}\" w:type=\"dxa\"/><w:bottom w:w=\"{pad}\" w:type=\"dxa\"/><w:right w:w=\"{pad}\" w:type=\"dxa\"/></w:tcMar></w:tcPr>", escape_html_attr(fill)));
            let mut runs = String::new();
            push_inline_md_runs(
                &mut runs,
                txt,
                RunStyle {
                    font: ctx.font,
                    half_pts,
                    color: col,
                    code_bg: &ctx.theme.surface,
                    bold: is_hdr,
                    italic: false,
                    rtl: ctx.rtl,
                },
            );
            push_para(
                out,
                ctx.rtl,
                if is_hdr { "center" } else { align_str(ctx.rtl) },
                (sp, sp, 240),
                "",
                &runs,
            );
            out.push_str("</w:tc>");
        }
        out.push_str("</w:tr>");
    }
    out.push_str("</w:tbl>");
}

fn parse_md_table_row(line: &str) -> Vec<String> {
    let s = line.trim().strip_prefix('|').unwrap_or(line.trim());
    s.strip_suffix('|')
        .unwrap_or(s)
        .split('|')
        .map(|c| c.trim().to_string())
        .collect()
}

fn append_markdown(out: &mut String, md: &str, ctx: DocxCtx<'_>) {
    let lines: Vec<&str> = md
        .split('\n')
        .map(|l| l.strip_suffix('\r').unwrap_or(l))
        .collect();
    let (body_hp, code_hp) = (to_half_pts(ctx.body_pt), to_half_pts(ctx.body_pt * 0.88));
    let (p_after, h_before, h_after) = (
        (160.0 * ctx.scale).round() as u32,
        (240.0 * ctx.scale).round() as u32,
        (120.0 * ctx.scale).round() as u32,
    );
    let mults = [1.6, 1.35, 1.18, 1.1, 1.05, 1.0];
    let base_s = RunStyle {
        font: ctx.font,
        half_pts: body_hp,
        color: &ctx.theme.body,
        code_bg: &ctx.theme.surface,
        bold: false,
        italic: false,
        rtl: ctx.rtl,
    };
    let mut i = 0usize;

    while i < lines.len() {
        let trim = lines[i].trim();
        if trim.is_empty() {
            i += 1;
            continue;
        }

        if trim.starts_with("```") {
            i += 1;
            let code_s = RunStyle {
                font: "Consolas",
                half_pts: code_hp,
                rtl: false,
                ..base_s
            };
            let (mut runs, mut first) = (String::new(), true);
            while i < lines.len() && !lines[i].trim().starts_with("```") {
                if !first {
                    push_text_run(&mut runs, "", code_s, None, true);
                }
                push_text_run(&mut runs, lines[i], code_s, None, false);
                first = false;
                i += 1;
            }
            if i < lines.len() {
                i += 1;
            }
            let bc = escape_html_attr(&ctx.theme.border_color);
            let ppr = format!("<w:shd w:val=\"clear\" w:color=\"auto\" w:fill=\"{}\"/><w:pBdr><w:top w:val=\"single\" w:sz=\"4\" w:space=\"1\" w:color=\"{bc}\"/><w:left w:val=\"single\" w:sz=\"4\" w:space=\"4\" w:color=\"{bc}\"/><w:bottom w:val=\"single\" w:sz=\"4\" w:space=\"1\" w:color=\"{bc}\"/><w:right w:val=\"single\" w:sz=\"4\" w:space=\"4\" w:color=\"{bc}\"/></w:pBdr><w:ind w:left=\"180\" w:right=\"180\"/>", escape_html_attr(&ctx.theme.surface));
            push_para(
                out,
                false,
                "left",
                ((80.0 * ctx.scale).round() as u32, p_after, 260),
                &ppr,
                &runs,
            );
            continue;
        }
        if let Some(caps) = HEADING_MD_RE.captures(trim) {
            let lvl = caps[1].len().min(6);
            let mut runs = String::new();
            push_inline_md_runs(
                &mut runs,
                &caps[2],
                RunStyle {
                    half_pts: to_half_pts(ctx.body_pt * mults[lvl - 1]),
                    color: &ctx.theme.heading,
                    bold: true,
                    ..base_s
                },
            );
            push_para(
                out,
                ctx.rtl,
                align_str(ctx.rtl),
                (h_before, h_after, 240),
                &format!("<w:pStyle w:val=\"Heading{lvl}\"/>"),
                &runs,
            );
            i += 1;
            continue;
        }
        if HR_MD_RE.is_match(trim) {
            let ppr = format!("<w:pBdr><w:bottom w:val=\"single\" w:sz=\"6\" w:space=\"1\" w:color=\"{}\"/></w:pBdr>", escape_html_attr(&ctx.theme.border_color));
            push_para(
                out,
                ctx.rtl,
                align_str(ctx.rtl),
                (
                    (100.0 * ctx.scale).round() as u32,
                    (140.0 * ctx.scale).round() as u32,
                    240,
                ),
                &ppr,
                "",
            );
            i += 1;
            continue;
        }
        if trim.starts_with('>') {
            let qs = RunStyle {
                half_pts: to_half_pts(ctx.body_pt * 0.96),
                italic: true,
                ..base_s
            };
            let (mut runs, mut first) = (String::new(), true);
            while i < lines.len() && QUOTE_MD_RE.is_match(lines[i]) {
                if !first {
                    push_text_run(&mut runs, "", qs, None, true);
                }
                push_inline_md_runs(&mut runs, &QUOTE_MD_RE.replace(lines[i], ""), qs);
                first = false;
                i += 1;
            }
            let side = if ctx.rtl { "right" } else { "left" };
            let ppr = format!("<w:shd w:val=\"clear\" w:color=\"auto\" w:fill=\"{}\"/><w:pBdr><w:{side} w:val=\"single\" w:sz=\"18\" w:space=\"8\" w:color=\"{}\"/></w:pBdr><w:ind w:left=\"240\" w:right=\"240\"/>", escape_html_attr(&ctx.theme.surface), escape_html_attr(&ctx.theme.accent));
            push_para(
                out,
                ctx.rtl,
                align_str(ctx.rtl),
                ((80.0 * ctx.scale).round() as u32, p_after, 276),
                &ppr,
                &runs,
            );
            continue;
        }
        if trim.contains('|')
            && i + 1 < lines.len()
            && TABLE_SEP_RE.is_match(lines[i + 1].trim())
            && lines[i + 1].contains('-')
        {
            let mut rows = vec![parse_md_table_row(trim)];
            i += 2;
            while i < lines.len() && !lines[i].trim().is_empty() && lines[i].contains('|') {
                rows.push(parse_md_table_row(lines[i]));
                i += 1;
            }
            push_table(out, &rows, ctx);
            continue;
        }
        if let Some(caps) = UL_MD_RE
            .captures(lines[i])
            .or_else(|| OL_MD_RE.captures(lines[i]))
        {
            let is_ol = OL_MD_RE.is_match(lines[i]);
            let bullet = if is_ol {
                format!("{} ", &caps[2])
            } else {
                "• ".to_string()
            };
            let txt = if is_ol { &caps[3] } else { &caps[2] };
            let ind = 360 + (caps[1].len() / 2) * 240;
            let mut runs = String::new();
            push_text_run(
                &mut runs,
                &bullet,
                RunStyle {
                    color: &ctx.theme.accent,
                    bold: true,
                    ..base_s
                },
                None,
                false,
            );
            push_inline_md_runs(&mut runs, txt, base_s);
            let ind_attr = if ctx.rtl {
                format!("w:right=\"{ind}\"")
            } else {
                format!("w:left=\"{ind}\"")
            };
            push_para(
                out,
                ctx.rtl,
                align_str(ctx.rtl),
                (0, (80.0 * ctx.scale).round() as u32, 276),
                &format!("<w:ind {ind_attr}/>"),
                &runs,
            );
            i += 1;
            continue;
        }
        let (mut runs, mut first) = (String::new(), true);
        while i < lines.len() {
            let t = lines[i].trim();
            if t.is_empty()
                || t.starts_with("```")
                || HEADING_MD_RE.is_match(t)
                || HR_MD_RE.is_match(t)
                || t.starts_with('>')
                || UL_MD_RE.is_match(lines[i])
                || OL_MD_RE.is_match(lines[i])
                || (t.contains('|')
                    && i + 1 < lines.len()
                    && TABLE_SEP_RE.is_match(lines[i + 1].trim()))
            {
                break;
            }
            if !first {
                push_text_run(&mut runs, "", base_s, None, true);
            }
            push_inline_md_runs(&mut runs, lines[i], base_s);
            first = false;
            i += 1;
        }
        push_para(
            out,
            ctx.rtl,
            align_str(ctx.rtl),
            (0, p_after, 276),
            "",
            &runs,
        );
    }
}

pub fn generate_docx(spec: &DocxSpec, out_path: &Path) -> Result<(), String> {
    let (scale, body_pt) = resolve_scale_and_body_pt(spec.scale, spec.font_size, 15.0);
    let theme = &spec.theme;
    let sample = match &spec.content {
        DocxContentInput::Markdown(s) => format!(
            "{} {} {}",
            spec.title.as_deref().unwrap_or(""),
            spec.subtitle.as_deref().unwrap_or(""),
            s.chars().take(600).collect::<String>()
        ),
        DocxContentInput::Sections(v) => format!(
            "{} {} {}",
            spec.title.as_deref().unwrap_or(""),
            spec.subtitle.as_deref().unwrap_or(""),
            v.iter()
                .take(10)
                .filter_map(|x| x.text.as_ref().map(|t| t.to_string()))
                .collect::<Vec<_>>()
                .join(" ")
        ),
    };
    let rtl = spec.rtl.unwrap_or_else(|| has_persian_arabic(&sample));
    let font = spec
        .font
        .as_deref()
        .filter(|s| !s.trim().is_empty())
        .unwrap_or(if rtl { "Vazirmatn" } else { "Calibri" });
    let ctx = DocxCtx {
        theme,
        font,
        body_pt,
        scale,
        rtl,
        bold_headers: spec.bold_headers != Some(false),
    };
    let chrome_hp = to_half_pts(body_pt * 0.78);
    let chrome_s = RunStyle {
        font,
        half_pts: chrome_hp,
        color: &theme.muted,
        code_bg: &theme.surface,
        bold: false,
        italic: false,
        rtl,
    };

    let mut body = String::with_capacity(8192);
    let (title, sub, author) = (
        spec.title.as_deref().map(str::trim).unwrap_or(""),
        spec.subtitle.as_deref().map(str::trim).unwrap_or(""),
        spec.author.as_deref().map(str::trim).unwrap_or(""),
    );
    if !title.is_empty() || !sub.is_empty() || !author.is_empty() {
        if !title.is_empty() {
            let mut r = String::new();
            push_text_run(
                &mut r,
                title,
                RunStyle {
                    half_pts: to_half_pts(body_pt * 1.75),
                    color: &theme.heading,
                    bold: true,
                    ..chrome_s
                },
                None,
                false,
            );
            push_para(
                &mut body,
                rtl,
                align_str(rtl),
                (0, (80.0 * scale).round() as u32, 240),
                "",
                &r,
            );
        }
        if !sub.is_empty() {
            let mut r = String::new();
            push_text_run(
                &mut r,
                sub,
                RunStyle {
                    half_pts: to_half_pts(body_pt * 1.05),
                    ..chrome_s
                },
                None,
                false,
            );
            push_para(
                &mut body,
                rtl,
                align_str(rtl),
                (0, (60.0 * scale).round() as u32, 240),
                "",
                &r,
            );
        }
        if !author.is_empty() {
            let mut r = String::new();
            push_text_run(
                &mut r,
                author,
                RunStyle {
                    half_pts: to_half_pts(body_pt * 0.9),
                    italic: true,
                    ..chrome_s
                },
                None,
                false,
            );
            push_para(
                &mut body,
                rtl,
                align_str(rtl),
                (0, (120.0 * scale).round() as u32, 240),
                "",
                &r,
            );
        }
        let rule = format!("<w:pBdr><w:bottom w:val=\"single\" w:sz=\"12\" w:space=\"1\" w:color=\"{}\"/></w:pBdr>", escape_html_attr(&theme.accent));
        push_para(
            &mut body,
            rtl,
            align_str(rtl),
            (0, (200.0 * scale).round() as u32, 240),
            &rule,
            "",
        );
    }

    match &spec.content {
        DocxContentInput::Markdown(md) => append_markdown(&mut body, md, ctx),
        DocxContentInput::Sections(secs) => {
            let mults = [1.6, 1.35, 1.18, 1.1, 1.05, 1.0];
            for sec in secs {
                let kind = sec.kind.as_deref().unwrap_or("");
                let txt = sec.text.as_ref().and_then(|v| {
                    v.as_str()
                        .map(ToOwned::to_owned)
                        .or_else(|| (!v.is_null()).then(|| v.to_string()))
                });
                match kind {
                    "heading" => {
                        if let Some(t) = txt.filter(|s| !s.is_empty()) {
                            let lvl = sec.level.unwrap_or(1).clamp(1, 6) as usize;
                            let mut r = String::new();
                            push_text_run(
                                &mut r,
                                &t,
                                RunStyle {
                                    half_pts: to_half_pts(body_pt * mults[lvl - 1]),
                                    color: &theme.heading,
                                    bold: true,
                                    ..chrome_s
                                },
                                None,
                                false,
                            );
                            push_para(
                                &mut body,
                                rtl,
                                align_str(rtl),
                                (
                                    (240.0 * scale).round() as u32,
                                    (120.0 * scale).round() as u32,
                                    240,
                                ),
                                &format!("<w:pStyle w:val=\"Heading{lvl}\"/>"),
                                &r,
                            );
                        }
                    }
                    "paragraph" => {
                        if let Some(t) = txt.filter(|s| !s.is_empty()) {
                            append_markdown(&mut body, &t, ctx);
                        }
                    }
                    "table" => {
                        if let Some(rows) = &sec.rows {
                            let str_rows: Vec<Vec<String>> = rows
                                .iter()
                                .map(|r| {
                                    r.iter()
                                        .map(|v| match v {
                                            serde_json::Value::String(s) => s.clone(),
                                            serde_json::Value::Null => String::new(),
                                            o => o.to_string(),
                                        })
                                        .collect()
                                })
                                .collect();
                            push_table(&mut body, &str_rows, ctx);
                        }
                    }
                    _ => {}
                }
            }
        }
    }

    let (pw, ph, pm) = match spec
        .page_size
        .as_deref()
        .map(str::to_ascii_lowercase)
        .as_deref()
    {
        Some("letter") => (12240, 15840, 1134),
        Some("a5") => (8391, 11906, 850),
        Some("slide_16_9") => (19200, 10800, 850),
        Some("legal") => (12240, 20160, 1440),
        _ => (11906, 16838, 1134),
    };
    let (hdr_txt, ftr_txt, page_nums) = (
        spec.header.as_deref().map(str::trim).unwrap_or(""),
        spec.footer.as_deref().map(str::trim).unwrap_or(""),
        spec.page_numbers != Some(false),
    );
    let (has_hdr, has_ftr) = (!hdr_txt.is_empty(), !ftr_txt.is_empty() || page_nums);

    let mut rels = String::from(
        r#"<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>"#,
    );
    if has_hdr {
        rels.push_str(r#"<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/header" Target="header1.xml"/>"#);
    }
    if has_ftr {
        rels.push_str(r#"<Relationship Id="rId3" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/footer" Target="footer1.xml"/>"#);
    }
    rels.push_str("</Relationships>");

    let bg_xml = if theme.is_dark {
        format!(
            "<w:background w:color=\"{}\"/>",
            escape_html_attr(&theme.page_bg)
        )
    } else {
        String::new()
    };
    let sect_refs = format!(
        "{}{}",
        if has_hdr {
            "<w:headerReference w:type=\"default\" r:id=\"rId2\"/>"
        } else {
            ""
        },
        if has_ftr {
            "<w:footerReference w:type=\"default\" r:id=\"rId3\"/>"
        } else {
            ""
        }
    );
    let doc_xml = format!("<?xml version=\"1.0\" encoding=\"UTF-8\" standalone=\"yes\"?><w:document xmlns:w=\"http://schemas.openxmlformats.org/wordprocessingml/2006/main\" xmlns:r=\"http://schemas.openxmlformats.org/officeDocument/2006/relationships\">{bg_xml}<w:body>{body}<w:sectPr>{sect_refs}<w:pgSz w:w=\"{pw}\" w:h=\"{ph}\"/><w:pgMar w:top=\"{pm}\" w:right=\"{pm}\" w:bottom=\"{pm}\" w:left=\"{pm}\"/></w:sectPr></w:body></w:document>");

    let mut zip = ZipWriter::new(std::fs::File::create(out_path).map_err(|e| e.to_string())?);
    let opts = SimpleFileOptions::default().compression_method(zip::CompressionMethod::Deflated);
    let mut add = |name: &str, bytes: &[u8]| -> Result<(), String> {
        zip.start_file(name, opts).map_err(|e| e.to_string())?;
        zip.write_all(bytes).map_err(|e| e.to_string())
    };
    let ct_hdr = if has_hdr {
        r#"<Override PartName="/word/header1.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.header+xml"/>"#
    } else {
        ""
    };
    let ct_ftr = if has_ftr {
        r#"<Override PartName="/word/footer1.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.footer+xml"/>"#
    } else {
        ""
    };
    add("[Content_Types].xml", format!(r#"<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/><Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/>{ct_hdr}{ct_ftr}</Types>"#).as_bytes())?;
    add("_rels/.rels", br#"<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>"#)?;
    add("word/_rels/document.xml.rels", rels.as_bytes())?;
    add("word/styles.xml", br#"<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/></w:style><w:style w:type="paragraph" w:styleId="Heading1"><w:name w:val="heading 1"/><w:pPr><w:outlineLvl w:val="0"/></w:pPr></w:style><w:style w:type="paragraph" w:styleId="Heading2"><w:name w:val="heading 2"/><w:pPr><w:outlineLvl w:val="1"/></w:pPr></w:style><w:style w:type="paragraph" w:styleId="Heading3"><w:name w:val="heading 3"/><w:pPr><w:outlineLvl w:val="2"/></w:pPr></w:style><w:style w:type="paragraph" w:styleId="Heading4"><w:name w:val="heading 4"/><w:pPr><w:outlineLvl w:val="3"/></w:pPr></w:style><w:style w:type="paragraph" w:styleId="Heading5"><w:name w:val="heading 5"/><w:pPr><w:outlineLvl w:val="4"/></w:pPr></w:style><w:style w:type="paragraph" w:styleId="Heading6"><w:name w:val="heading 6"/><w:pPr><w:outlineLvl w:val="5"/></w:pPr></w:style></w:styles>"#)?;
    add("word/document.xml", doc_xml.as_bytes())?;

    if has_hdr {
        let (mut r, mut p) = (String::new(), String::new());
        push_text_run(&mut r, hdr_txt, chrome_s, None, false);
        push_para(
            &mut p,
            rtl,
            if rtl { "left" } else { "right" },
            (0, 0, 240),
            "",
            &r,
        );
        add("word/header1.xml", format!(r#"<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:hdr xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">{p}</w:hdr>"#).as_bytes())?;
    }
    if has_ftr {
        let (mut r, mut p) = (String::new(), String::new());
        if !ftr_txt.is_empty() {
            let label = if page_nums {
                format!("{ftr_txt}   |   ")
            } else {
                ftr_txt.to_string()
            };
            push_text_run(&mut r, &label, chrome_s, None, false);
        }
        if page_nums {
            let (mc, f) = (escape_html_attr(&theme.muted), escape_html_attr(font));
            r.push_str(&format!(r#"<w:r><w:fldChar w:fldCharType="begin"/></w:r><w:r><w:instrText xml:space="preserve"> PAGE </w:instrText></w:r><w:r><w:fldChar w:fldCharType="end"/></w:r><w:r><w:rPr><w:rFonts w:ascii="{f}" w:hAnsi="{f}" w:cs="{f}"/><w:color w:val="{mc}"/><w:sz w:val="{chrome_hp}"/><w:szCs w:val="{chrome_hp}"/></w:rPr><w:t xml:space="preserve"> / </w:t></w:r><w:r><w:fldChar w:fldCharType="begin"/></w:r><w:r><w:instrText xml:space="preserve"> NUMPAGES </w:instrText></w:r><w:r><w:fldChar w:fldCharType="end"/></w:r>"#));
        }
        push_para(&mut p, rtl, "center", (0, 0, 240), "", &r);
        add("word/footer1.xml", format!(r#"<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:ftr xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">{p}</w:ftr>"#).as_bytes())?;
    }

    zip.finish().map_err(|e| e.to_string())?;
    Ok(())
}
