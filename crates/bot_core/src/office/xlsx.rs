use super::{
    has_persian_arabic, is_safe_excel_formula, parse_delimited_csv_line, resolve_scale_and_body_pt,
    sanitize_csv_formula_cell, DocumentThemeColors, LEADING_ZERO_INT_RE, NUMERIC_TEXT_RE,
};
use calamine::{open_workbook, Data, Reader, Xlsx};
use rust_xlsxwriter::{Color, Format, FormatAlign, FormatBorder, Formula, Workbook};
use serde::Deserialize;
use std::collections::HashSet;
use std::path::Path;

#[derive(Debug, Deserialize)]
pub struct XlsxSheetInput {
    #[serde(default)]
    pub name: Option<String>,
    #[serde(default)]
    pub headers: Vec<String>,
    #[serde(default)]
    pub rows: Vec<Vec<serde_json::Value>>,
    #[serde(default)]
    pub summary_row: Option<bool>,
    #[serde(default)]
    pub theme: DocumentThemeColors,
}

#[derive(Debug, Deserialize)]
pub struct XlsxSpec {
    #[serde(default)]
    pub sheets: Vec<XlsxSheetInput>,
    #[serde(default)]
    pub scale: Option<f64>,
    #[serde(default)]
    pub font_size: Option<f64>,
    #[serde(default)]
    pub rtl: Option<bool>,
    #[serde(default)]
    pub freeze_first_row: Option<bool>,
    #[serde(default)]
    pub bold_headers: Option<bool>,
    #[serde(default)]
    pub summary_row: Option<bool>,
    #[serde(default)]
    pub default_theme: DocumentThemeColors,
}

enum ParsedCell {
    Empty,
    Num(f64),
    Bool(bool),
    Formula(String),
    Text(String),
}

fn parse_cell(val: &serde_json::Value) -> (ParsedCell, bool, String) {
    match val {
        serde_json::Value::Null => (ParsedCell::Empty, false, String::new()),
        serde_json::Value::Number(n) => match n.as_f64().filter(|f| f.is_finite()) {
            Some(f) => (ParsedCell::Num(f), true, n.to_string()),
            None => (ParsedCell::Text(n.to_string()), false, n.to_string()),
        },
        serde_json::Value::Bool(b) => (ParsedCell::Bool(*b), false, b.to_string()),
        serde_json::Value::String(s) => {
            let trimmed = s.trim();
            if let Some(rest) = trimmed.strip_prefix('=') {
                let expr = rest.trim();
                if !expr.is_empty() && is_safe_excel_formula(expr) {
                    return (
                        ParsedCell::Formula(expr.to_string()),
                        true,
                        format!("={expr}"),
                    );
                }
                if !expr.is_empty() {
                    let t = format!("'{trimmed}");
                    return (ParsedCell::Text(t.clone()), false, t);
                }
            }
            let ascii = crate::formatter::persian::to_english_digits(trimmed);
            if NUMERIC_TEXT_RE.is_match(&ascii) && !LEADING_ZERO_INT_RE.is_match(&ascii) {
                if let Some(num) = ascii
                    .replace(',', "")
                    .parse::<f64>()
                    .ok()
                    .filter(|f| f.is_finite())
                {
                    return (ParsedCell::Num(num), true, num.to_string());
                }
            }
            (ParsedCell::Text(s.clone()), false, s.clone())
        }
        other => {
            let s = other.to_string();
            (ParsedCell::Text(s.clone()), false, s)
        }
    }
}

fn hex_color(hex: &str) -> Color {
    u32::from_str_radix(hex.trim_start_matches('#'), 16)
        .map(Color::RGB)
        .unwrap_or(Color::Black)
}

fn col_to_letter(mut col_1based: usize) -> String {
    let mut s = String::new();
    while col_1based > 0 {
        let rem = (col_1based - 1) % 26;
        s.insert(0, (b'A' + rem as u8) as char);
        col_1based = (col_1based - 1) / 26;
    }
    s
}

fn sanitize_sheet_name(raw: &str, idx: usize, used: &mut HashSet<String>) -> String {
    let mut cleaned: String = raw
        .chars()
        .map(|c| {
            if matches!(c, '\\' | '/' | '?' | '*' | ':' | '[' | ']') {
                '_'
            } else {
                c
            }
        })
        .take(28)
        .collect();
    if cleaned.is_empty() {
        cleaned = format!("Sheet{}", idx + 1);
    }
    let mut name = cleaned.clone();
    let mut suffix = 2;
    while !used.insert(name.to_ascii_lowercase()) {
        let prefix: String = cleaned.chars().take(27).collect();
        name = format!("{prefix}_{suffix}");
        suffix += 1;
    }
    name
}

pub fn generate_xlsx(spec: &XlsxSpec, out_path: &Path) -> Result<(), String> {
    let mut wb = Workbook::new();
    let (_, body_pt) = resolve_scale_and_body_pt(spec.scale, spec.font_size, 15.0);
    let body_font_pt = (body_pt * 2.0).round() / 2.0;
    let header_font_pt = (body_pt * 1.1 * 2.0).round() / 2.0;
    let width_factor = body_font_pt / 11.0;
    let header_height = (header_font_pt * 2.2).max(24.0).round();
    let data_height = (body_font_pt * 2.0).max(20.0).round();

    let default_sheet = XlsxSheetInput {
        name: Some("Sheet1".into()),
        headers: vec![],
        rows: vec![],
        summary_row: None,
        theme: spec.default_theme.clone(),
    };
    let sheets: Vec<&XlsxSheetInput> = if spec.sheets.is_empty() {
        vec![&default_sheet]
    } else {
        spec.sheets.iter().collect()
    };
    let mut used_names = HashSet::new();

    for (idx, sheet) in sheets.iter().enumerate() {
        let fallback_name = format!("Sheet{}", idx + 1);
        let sheet_name = sanitize_sheet_name(
            sheet.name.as_deref().unwrap_or(&fallback_name),
            idx,
            &mut used_names,
        );
        let is_rtl = spec.rtl.unwrap_or_else(|| {
            let mut sample = format!("{sheet_name} {}", sheet.headers.join(" "));
            for row in sheet.rows.iter().take(5) {
                for cell in row {
                    sample.push(' ');
                    sample.push_str(&cell.to_string());
                }
            }
            has_persian_arabic(&sample)
        });
        let font_name = if is_rtl { "Vazirmatn" } else { "Segoe UI" };
        let theme = &sheet.theme;
        let border_c = hex_color(&theme.border_color);
        let header_bg = hex_color(&theme.header_bg);

        let ws = wb.add_worksheet();
        ws.set_name(&sheet_name).map_err(|e| e.to_string())?;
        if is_rtl {
            ws.set_right_to_left(true);
        }
        if spec.freeze_first_row != Some(false) && !sheet.headers.is_empty() {
            ws.set_freeze_panes(1, 0).map_err(|e| e.to_string())?;
        }

        let mut max_col_lens: Vec<usize> =
            sheet.headers.iter().map(|h| h.chars().count()).collect();
        let mut numeric_counts: Vec<usize> = vec![0; sheet.headers.len()];
        let mut row_cursor = 0u32;

        if !sheet.headers.is_empty() {
            let mut h_fmt = Format::new()
                .set_font_name(font_name)
                .set_font_size(header_font_pt)
                .set_font_color(hex_color(&theme.header_text))
                .set_background_color(header_bg)
                .set_align(FormatAlign::Center)
                .set_align(FormatAlign::VerticalCenter)
                .set_border(FormatBorder::Thin)
                .set_border_color(border_c);
            if spec.bold_headers != Some(false) {
                h_fmt = h_fmt.set_bold();
            }
            ws.set_row_height(row_cursor, header_height)
                .map_err(|e| e.to_string())?;
            for (c, h) in sheet.headers.iter().enumerate() {
                ws.write_string_with_format(row_cursor, c as u16, h, &h_fmt)
                    .map_err(|e| e.to_string())?;
            }
            row_cursor += 1;
        }

        for (r_idx, raw_row) in sheet.rows.iter().enumerate() {
            let bg = if r_idx % 2 == 0 {
                hex_color(&theme.zebra_bg)
            } else {
                hex_color(&theme.page_bg)
            };
            let base_fmt = Format::new()
                .set_font_name(font_name)
                .set_font_size(body_font_pt)
                .set_font_color(hex_color(&theme.text_color))
                .set_background_color(bg)
                .set_align(FormatAlign::VerticalCenter)
                .set_border(FormatBorder::Thin)
                .set_border_color(border_c);

            ws.set_row_height(row_cursor, data_height)
                .map_err(|e| e.to_string())?;
            for (c_idx, raw_val) in raw_row.iter().enumerate() {
                let (cell, is_num, val_str) = parse_cell(raw_val);
                if c_idx >= max_col_lens.len() {
                    max_col_lens.resize(c_idx + 1, 0);
                    numeric_counts.resize(c_idx + 1, 0);
                }
                if is_num {
                    numeric_counts[c_idx] += 1;
                }
                max_col_lens[c_idx] = max_col_lens[c_idx].max(val_str.chars().count());

                let h_hdr = sheet.headers.first().map(String::as_str).unwrap_or("");
                let is_idx_col = c_idx == 0
                    && (h_hdr == "#"
                        || h_hdr == "ردیف"
                        || val_str
                            .chars()
                            .all(|ch| ch.is_ascii_digit() || ('۰'..='۹').contains(&ch)));
                let is_short = val_str.chars().count() <= 4 && !val_str.contains(' ');
                let align = if is_idx_col || is_short || is_num {
                    FormatAlign::Center
                } else if is_rtl {
                    FormatAlign::Right
                } else {
                    FormatAlign::Left
                };
                let cell_fmt = base_fmt.clone().set_align(align);
                let col = c_idx as u16;
                match cell {
                    ParsedCell::Empty => {
                        ws.write_string_with_format(row_cursor, col, "", &cell_fmt)
                    }
                    ParsedCell::Num(n) => {
                        ws.write_number_with_format(row_cursor, col, n, &cell_fmt)
                    }
                    ParsedCell::Bool(b) => {
                        ws.write_boolean_with_format(row_cursor, col, b, &cell_fmt)
                    }
                    ParsedCell::Formula(expr) => {
                        ws.write_formula_with_format(row_cursor, col, Formula::new(expr), &cell_fmt)
                    }
                    ParsedCell::Text(t) => {
                        ws.write_string_with_format(row_cursor, col, t, &cell_fmt)
                    }
                }
                .map_err(|e| e.to_string())?;
            }
            row_cursor += 1;
        }

        let want_summary = sheet.summary_row.or(spec.summary_row).unwrap_or(false);
        let num_cols = sheet.headers.len().max(max_col_lens.len());
        if want_summary && !sheet.rows.is_empty() && num_cols > 0 {
            let start_1 = if sheet.headers.is_empty() { 1 } else { 2 };
            let end_1 = start_1 + sheet.rows.len() - 1;
            ws.set_row_height(row_cursor, header_height)
                .map_err(|e| e.to_string())?;
            let sum_fmt = Format::new()
                .set_font_name(font_name)
                .set_font_size(body_font_pt)
                .set_bold()
                .set_font_color(hex_color(&theme.text_color))
                .set_background_color(hex_color(&theme.zebra_bg))
                .set_align(FormatAlign::VerticalCenter)
                .set_border_top(FormatBorder::Medium)
                .set_border_top_color(header_bg)
                .set_border_bottom(FormatBorder::Double)
                .set_border_bottom_color(header_bg)
                .set_border_left(FormatBorder::Thin)
                .set_border_left_color(border_c)
                .set_border_right(FormatBorder::Thin)
                .set_border_right_color(border_c);

            for c in 0..num_cols {
                let col = c as u16;
                if c == 0 {
                    let f = sum_fmt.clone().set_align(if is_rtl {
                        FormatAlign::Right
                    } else {
                        FormatAlign::Left
                    });
                    ws.write_string_with_format(
                        row_cursor,
                        col,
                        if is_rtl { "جمع" } else { "Total" },
                        &f,
                    )
                } else if numeric_counts.get(c).copied().unwrap_or(0) > 0 {
                    let f = sum_fmt.clone().set_align(FormatAlign::Center);
                    let letter = col_to_letter(c + 1);
                    ws.write_formula_with_format(
                        row_cursor,
                        col,
                        Formula::new(format!("SUM({letter}{start_1}:{letter}{end_1})")),
                        &f,
                    )
                } else {
                    ws.write_string_with_format(row_cursor, col, "", &sum_fmt)
                }
                .map_err(|e| e.to_string())?;
            }
        }

        let min_w = (10.0 * width_factor).round();
        let max_w = (55.0 * width_factor).round();
        for c in 0..num_cols {
            let len = max_col_lens.get(c).copied().unwrap_or(10).max(1) as f64;
            let w = ((len + 5.0) * width_factor).ceil().clamp(min_w, max_w);
            ws.set_column_width(c as u16, w)
                .map_err(|e| e.to_string())?;
        }
        if !sheet.headers.is_empty() && !sheet.rows.is_empty() {
            ws.autofilter(
                0,
                0,
                sheet.rows.len() as u32,
                (sheet.headers.len() - 1) as u16,
            )
            .map_err(|e| e.to_string())?;
        }
    }

    wb.save(out_path).map_err(|e| e.to_string())
}

pub fn csv_to_xlsx(input_path: &Path, out_path: &Path) -> Result<(), String> {
    let raw = std::fs::read_to_string(input_path).map_err(|e| e.to_string())?;
    let trimmed = raw.trim_start_matches('\u{FEFF}');
    let first_line = trimmed.lines().next().unwrap_or("");
    let delim = if first_line.contains('\t') && !first_line.contains(',') {
        '\t'
    } else {
        ','
    };
    let mut wb = Workbook::new();
    let ws = wb.add_worksheet();
    for (r_idx, line) in trimmed.lines().enumerate() {
        for (c_idx, cell) in parse_delimited_csv_line(line, delim).iter().enumerate() {
            if let Some(num) = cell.parse::<f64>().ok().filter(|f| f.is_finite()) {
                ws.write_number(r_idx as u32, c_idx as u16, num)
            } else {
                ws.write_string(r_idx as u32, c_idx as u16, cell)
            }
            .map_err(|e| e.to_string())?;
        }
    }
    wb.save(out_path).map_err(|e| e.to_string())
}

pub fn xlsx_to_csv(input_path: &Path, out_path: &Path) -> Result<(), String> {
    let mut wb: Xlsx<_> =
        open_workbook::<Xlsx<_>, _>(input_path).map_err(|e: calamine::XlsxError| e.to_string())?;
    let first_name = wb
        .sheet_names()
        .first()
        .cloned()
        .ok_or("No worksheet found")?;
    let range = wb.worksheet_range(&first_name).map_err(|e| e.to_string())?;
    let mut lines = Vec::new();
    for row in range.rows() {
        let line: Vec<String> = row
            .iter()
            .map(|cell| {
                let raw = match cell {
                    Data::Empty => String::new(),
                    other => other.to_string(),
                };
                let s = sanitize_csv_formula_cell(&raw);
                if s.contains([',', '"', '\n', '\r']) {
                    format!("\"{}\"", s.replace('"', "\"\""))
                } else {
                    s
                }
            })
            .collect();
        lines.push(line.join(","));
    }
    std::fs::write(out_path, format!("\u{FEFF}{}", lines.join("\n"))).map_err(|e| e.to_string())
}
