pub mod docx;
pub mod pdf_gen;
pub mod xlsx;

use regex::Regex;
use serde::{Deserialize, Serialize};
use std::collections::HashSet;
use std::path::Path;
use std::sync::LazyLock;

static PERSIAN_ARABIC_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"[\u0600-\u06FF\uFB50-\uFDFF\uFE70-\uFEFF]").unwrap());
static SAFE_FORMULA_UNSAFE_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(
        r"(?i)https?:|file:|cmd|powershell|webservice|importxml|hyperlink|call\s*\(|register",
    )
    .unwrap()
});
static SAFE_FORMULA_FN_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"([A-Za-z_][A-Za-z0-9_.]*)\s*\(").unwrap());
static SAFE_FORMULA_CHARS_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r#"^[A-Za-z0-9_.,:()\s+\-*/^%<>=&"']+$"#).unwrap());
static NUMERIC_TEXT_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^-?(?:\d+|\d{1,3}(?:,\d{3})+)(?:\.\d+)?$").unwrap());
static LEADING_ZERO_INT_RE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^-?0\d+").unwrap());

const SAFE_EXCEL_FUNCS: &[&str] = &[
    "SUM",
    "AVERAGE",
    "AVG",
    "COUNT",
    "COUNTA",
    "COUNTIF",
    "COUNTIFS",
    "MIN",
    "MAX",
    "ROUND",
    "ROUNDUP",
    "ROUNDDOWN",
    "ABS",
    "IF",
    "AND",
    "OR",
    "NOT",
    "IFERROR",
    "SUMIF",
    "SUMIFS",
    "AVERAGEIF",
    "PRODUCT",
    "SQRT",
    "POWER",
    "MOD",
    "INT",
    "MEDIAN",
    "STDEV",
    "VAR",
    "CONCAT",
    "CONCATENATE",
    "LEN",
    "LOWER",
    "UPPER",
    "TRIM",
    "LEFT",
    "RIGHT",
    "MID",
    "TODAY",
    "NOW",
    "DATE",
    "YEAR",
    "MONTH",
    "DAY",
    "VLOOKUP",
    "HLOOKUP",
    "INDEX",
    "MATCH",
    "PMT",
    "FV",
    "PV",
    "NPV",
    "IRR",
];

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DocumentThemeColors {
    pub header_bg: String,
    pub header_text: String,
    pub zebra_bg: String,
    pub border_color: String,
    pub text_color: String,
    pub accent: String,
    pub heading: String,
    pub body: String,
    pub muted: String,
    pub surface: String,
    pub page_bg: String,
    #[serde(default)]
    pub is_dark: bool,
}

impl Default for DocumentThemeColors {
    fn default() -> Self {
        Self {
            header_bg: "1A237E".into(),
            header_text: "FFFFFF".into(),
            zebra_bg: "E8EAF6".into(),
            border_color: "C5CAE9".into(),
            text_color: "1A237E".into(),
            accent: "1A237E".into(),
            heading: "1A237E".into(),
            body: "1A237E".into(),
            muted: "5C6BC0".into(),
            surface: "E8EAF6".into(),
            page_bg: "FFFFFF".into(),
            is_dark: false,
        }
    }
}

pub fn has_persian_arabic(text: &str) -> bool {
    PERSIAN_ARABIC_RE.is_match(text)
}

pub fn resolve_scale_and_body_pt(
    scale: Option<f64>,
    font_size: Option<f64>,
    default_pt: f64,
) -> (f64, f64) {
    let raw_scale = scale
        .filter(|v| v.is_finite() && *v > 0.0)
        .map(|v| v.clamp(0.5, 2.5))
        .unwrap_or(1.0);
    if let Some(fs) = font_size.filter(|v| v.is_finite() && *v > 0.0) {
        let body_pt = (fs.clamp(8.0, 36.0) * 10.0).round() / 10.0;
        return (body_pt / default_pt, body_pt);
    }
    let body_pt = (default_pt * raw_scale * 10.0).round() / 10.0;
    (raw_scale, body_pt)
}

pub fn sanitize_csv_formula_cell(raw: &str) -> String {
    let trimmed = raw.trim();
    if let Some(first) = trimmed.chars().next() {
        if matches!(first, '=' | '+' | '-' | '@' | '\t' | '\r')
            && !NUMERIC_TEXT_RE.is_match(trimmed)
        {
            return format!("'{raw}");
        }
    }
    raw.to_string()
}

pub fn is_safe_excel_formula(expr: &str) -> bool {
    if expr.is_empty() || expr.len() > 256 || expr.contains(['|', '!', '\\']) {
        return false;
    }
    if SAFE_FORMULA_UNSAFE_RE.is_match(expr) {
        return false;
    }
    let allowed: HashSet<&str> = SAFE_EXCEL_FUNCS.iter().copied().collect();
    for caps in SAFE_FORMULA_FN_RE.captures_iter(expr) {
        let name = caps[1].to_ascii_uppercase();
        if !allowed.contains(name.as_str()) {
            return false;
        }
    }
    SAFE_FORMULA_CHARS_RE.is_match(expr)
}

pub fn parse_delimited_csv_line(line: &str, delimiter: char) -> Vec<String> {
    let mut cells = Vec::new();
    let mut current = String::new();
    let mut in_quotes = false;
    let mut chars = line.chars().peekable();
    while let Some(ch) = chars.next() {
        if in_quotes {
            if ch == '"' {
                if chars.peek() == Some(&'"') {
                    chars.next();
                    current.push('"');
                } else {
                    in_quotes = false;
                }
            } else {
                current.push(ch);
            }
        } else if ch == '"' {
            in_quotes = true;
        } else if ch == delimiter {
            cells.push(current.trim().to_string());
            current.clear();
        } else {
            current.push(ch);
        }
    }
    cells.push(current.trim().to_string());
    cells
}

#[derive(Debug, Deserialize)]
#[serde(tag = "op", rename_all = "snake_case")]
pub enum OfficeRequest {
    GenXlsx {
        out_path: String,
        spec: xlsx::XlsxSpec,
    },
    GenDocx {
        out_path: String,
        spec: docx::DocxSpec,
    },
    GenTextPdf {
        out_path: String,
        spec: pdf_gen::PdfTextSpec,
    },
    ImgToPdf {
        input_path: String,
        out_path: String,
    },
    CsvToXlsx {
        input_path: String,
        out_path: String,
    },
    XlsxToCsv {
        input_path: String,
        out_path: String,
    },
}

pub fn execute_office_request(req: OfficeRequest) -> Result<(), String> {
    match req {
        OfficeRequest::GenXlsx { out_path, spec } => {
            xlsx::generate_xlsx(&spec, Path::new(&out_path))
        }
        OfficeRequest::GenDocx { out_path, spec } => {
            docx::generate_docx(&spec, Path::new(&out_path))
        }
        OfficeRequest::GenTextPdf { out_path, spec } => {
            pdf_gen::generate_text_pdf(&spec, Path::new(&out_path))
        }
        OfficeRequest::ImgToPdf {
            input_path,
            out_path,
        } => pdf_gen::convert_image_to_pdf(Path::new(&input_path), Path::new(&out_path)),
        OfficeRequest::CsvToXlsx {
            input_path,
            out_path,
        } => xlsx::csv_to_xlsx(Path::new(&input_path), Path::new(&out_path)),
        OfficeRequest::XlsxToCsv {
            input_path,
            out_path,
        } => xlsx::xlsx_to_csv(Path::new(&input_path), Path::new(&out_path)),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn generates_xlsx_docx_text_pdf_and_img_pdf() {
        let dir = std::env::temp_dir().join(format!("test_office_{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();

        let xlsx_path = dir.join("out.xlsx");
        let csv_path = dir.join("out.csv");
        let docx_path = dir.join("out.docx");
        let pdf_path = dir.join("out.pdf");
        let img_in = dir.join("in.png");
        let img_pdf = dir.join("img.pdf");

        xlsx::generate_xlsx(
            &xlsx::XlsxSpec {
                sheets: vec![xlsx::XlsxSheetInput {
                    name: Some("گزارش".into()),
                    headers: vec!["نام".into(), "امتیاز".into()],
                    rows: vec![
                        vec![serde_json::json!("علی"), serde_json::json!("=SUM(1,2)")],
                        vec![
                            serde_json::json!("رضا"),
                            serde_json::json!("=HYPERLINK(\"http://x\")"),
                        ],
                    ],
                    summary_row: Some(true),
                    theme: DocumentThemeColors::default(),
                }],
                scale: None,
                font_size: None,
                rtl: None,
                freeze_first_row: Some(true),
                bold_headers: Some(true),
                summary_row: Some(true),
                default_theme: DocumentThemeColors::default(),
            },
            &xlsx_path,
        )
        .unwrap();
        assert!(std::fs::metadata(&xlsx_path).unwrap().len() > 1000);

        xlsx::xlsx_to_csv(&xlsx_path, &csv_path).unwrap();
        let csv_txt = std::fs::read_to_string(&csv_path).unwrap();
        assert!(csv_txt.contains("نام,امتیاز"));

        docx::generate_docx(
            &docx::DocxSpec {
                content: docx::DocxContentInput::Markdown(
                    "# سلام\n\n**متن** `کد`\n\n| A | B |\n|---|---|\n| 1 | 2 |".into(),
                ),
                title: Some("عنوان".into()),
                subtitle: None,
                author: None,
                header: Some("Header".into()),
                footer: Some("Footer".into()),
                page_numbers: Some(true),
                scale: None,
                font_size: None,
                rtl: None,
                font: None,
                bold_headers: Some(true),
                page_size: Some("a4".into()),
                theme: DocumentThemeColors {
                    is_dark: true,
                    ..Default::default()
                },
            },
            &docx_path,
        )
        .unwrap();
        assert!(std::fs::metadata(&docx_path).unwrap().len() > 1000);

        pdf_gen::generate_text_pdf(
            &pdf_gen::PdfTextSpec {
                title: "Report".into(),
                content: "Line 1\r\n\tIndented Line 2".into(),
                page_size: Some("letter".into()),
                scale: None,
                font_size: None,
            },
            &pdf_path,
        )
        .unwrap();
        let pdf_bytes = std::fs::read(&pdf_path).unwrap();
        assert!(crate::pdf::is_pdf_buffer(&pdf_bytes));

        image::RgbImage::new(64, 48)
            .save_with_format(&img_in, image::ImageFormat::Png)
            .unwrap();
        pdf_gen::convert_image_to_pdf(&img_in, &img_pdf).unwrap();
        let img_pdf_bytes = std::fs::read(&img_pdf).unwrap();
        assert!(crate::pdf::is_pdf_buffer(&img_pdf_bytes));

        let _ = std::fs::remove_dir_all(dir);
    }
}
