use std::borrow::Cow;

const PERSIAN_DIGITS: [char; 10] = ['۰', '۱', '۲', '۳', '۴', '۵', '۶', '۷', '۸', '۹'];

#[inline]
fn is_rtl_protected_block_tag(name: &str) -> bool {
    name.eq_ignore_ascii_case("pre")
        || name.eq_ignore_ascii_case("blockquote")
        || name.eq_ignore_ascii_case("details")
        || name.eq_ignore_ascii_case("aside")
        || name.eq_ignore_ascii_case("table")
        || name.eq_ignore_ascii_case("tg-thinking")
}

/// Returns `true` for strong RTL Arabic/Persian letters (including Presentation Forms),
/// excluding weak digits (`۰`-`۹`, `٠`-`٩`) and punctuation (`،`, `؟`, `٪`).
#[inline]
fn is_strong_rtl_letter(ch: char) -> bool {
    matches!(
        ch,
        '\u{0620}'..='\u{064A}'
            | '\u{066E}'..='\u{06D3}'
            | '\u{06D5}'
            | '\u{06EE}'..='\u{06EF}'
            | '\u{06FA}'..='\u{06FF}'
            | '\u{FB50}'..='\u{FDFF}'
            | '\u{FE70}'..='\u{FEFC}'
    )
}

/// Builds a private-use-area sentinel string guaranteed not to appear in `text`.
fn build_unique_sentinel(text: &str) -> String {
    let mut s = String::from("\u{E000}");
    while text.contains(&s) {
        s.push('\u{E000}');
    }
    s
}

/// Parses the tag name and closing/self-closing flags from a tag starting at `text[open..]`.
/// Returns `(tag_name, is_closing, is_self_closing, tag_end_exclusive)`.
fn parse_html_tag(text: &str, open: usize) -> Option<(&str, bool, bool, usize)> {
    let bytes = text.as_bytes();
    let rel_close = text[open..].find('>')?;
    let close = open + rel_close;
    let mut name_start = open + 1;
    let is_closing = bytes.get(name_start) == Some(&b'/');
    if is_closing {
        name_start += 1;
    }
    let mut name_end = name_start;
    while name_end < close {
        let b = bytes[name_end];
        if b.is_ascii_alphanumeric() || b == b'_' || b == b'-' {
            name_end += 1;
        } else {
            break;
        }
    }
    if name_end == name_start {
        return None;
    }
    let is_self_closing = !is_closing && close > open + 1 && bytes[close - 1] == b'/';
    Some((&text[name_start..name_end], is_closing, is_self_closing, close + 1))
}

/// Stashes nested protected HTML blocks (`pre`, `blockquote`, `details`, `aside`, `table`,
/// `tg-thinking`) using a stack-based scanner and a collision-safe sentinel.
fn stash_rtl_blocks<'a>(text: &'a str, sentinel: &str) -> (Cow<'a, str>, Vec<&'a str>) {
    if !text.contains('<') {
        return (Cow::Borrowed(text), Vec::new());
    }

    let mut out = String::new();
    let mut blocks: Vec<&'a str> = Vec::new();
    let mut stack: Vec<String> = Vec::new();
    let mut block_start = 0usize;
    let mut last_copied = 0usize;
    let mut cursor = 0usize;

    while let Some(rel_lt) = text[cursor..].find('<') {
        let open = cursor + rel_lt;
        let Some((name, is_closing, is_self_closing, end)) = parse_html_tag(text, open) else {
            cursor = open + 1;
            continue;
        };
        cursor = end;

        if !is_rtl_protected_block_tag(name) {
            continue;
        }

        if is_closing {
            if let Some(pos) = stack.iter().rposition(|t| t.eq_ignore_ascii_case(name)) {
                stack.truncate(pos);
                if stack.is_empty() {
                    out.push_str(&text[last_copied..block_start]);
                    let idx = blocks.len();
                    blocks.push(&text[block_start..end]);
                    out.push_str(sentinel);
                    out.push_str(&idx.to_string());
                    out.push_str(sentinel);
                    last_copied = end;
                }
            }
        } else if !is_self_closing {
            if stack.is_empty() {
                block_start = open;
            }
            stack.push(name.to_ascii_lowercase());
        }
    }

    if !stack.is_empty() {
        out.push_str(&text[last_copied..block_start]);
        let idx = blocks.len();
        blocks.push(&text[block_start..]);
        out.push_str(sentinel);
        out.push_str(&idx.to_string());
        out.push_str(sentinel);
        last_copied = text.len();
    }

    if blocks.is_empty() {
        (Cow::Borrowed(text), blocks)
    } else {
        out.push_str(&text[last_copied..]);
        (Cow::Owned(out), blocks)
    }
}

/// Restores stashed blocks in a single linear pass.
fn restore_rtl_blocks(text: &str, sentinel: &str, blocks: &[&str]) -> String {
    if blocks.is_empty() {
        return text.to_string();
    }
    let mut out = String::with_capacity(text.len() + blocks.iter().map(|b| b.len()).sum::<usize>());
    let mut cursor = 0usize;
    while let Some(rel_start) = text[cursor..].find(sentinel) {
        let start = cursor + rel_start;
        let idx_start = start + sentinel.len();
        if let Some(rel_end) = text[idx_start..].find(sentinel) {
            let idx_end = idx_start + rel_end;
            if let Ok(idx) = text[idx_start..idx_end].parse::<usize>() {
                if let Some(block) = blocks.get(idx) {
                    out.push_str(&text[cursor..start]);
                    out.push_str(block);
                    cursor = idx_end + sentinel.len();
                    continue;
                }
            }
        }
        out.push_str(&text[cursor..idx_start]);
        cursor = idx_start;
    }
    out.push_str(&text[cursor..]);
    out
}

/// Skips leading inline HTML tags (e.g. `<b>`, `<i>`, `<a href="...">`) and returns the first
/// visible character after them.
fn first_visible_char_after_inline_tags(trimmed: &str) -> Option<char> {
    let mut rest = trimmed;
    while rest.starts_with('<') {
        let close = rest.find('>')?;
        rest = rest[close + 1..].trim_start();
    }
    rest.chars().next()
}

/// Enforces RTL base direction on lines containing strong Persian/Arabic letters that start with
/// neutral or LTR characters (e.g. `*`, `-`, `1.`, `۱.`, `[`, `#`) by prepending Unicode RLM
/// (`\u{200F}`). Leaves `<pre>`, `<blockquote>`, `<details>`, `<aside>`, `<table>`, and
/// `<tg-thinking>` blocks untouched.
pub fn enforce_rtl_persian_lines(text: &str, is_fa: bool) -> String {
    if !is_fa || text.is_empty() || !text.chars().any(is_strong_rtl_letter) {
        return text.to_string();
    }

    let sentinel = build_unique_sentinel(text);
    let (stashed, blocks) = stash_rtl_blocks(text, &sentinel);

    let mut out = String::with_capacity(stashed.len() + 32);
    for (idx, line) in stashed.split('\n').enumerate() {
        if idx > 0 {
            out.push('\n');
        }
        let trimmed = line.trim_start();
        if trimmed.starts_with('\u{200F}') || !line.chars().any(is_strong_rtl_letter) {
            out.push_str(line);
            continue;
        }
        if let Some(first) = first_visible_char_after_inline_tags(trimmed) {
            if !is_strong_rtl_letter(first) {
                out.push('\u{200F}');
            }
        }
        out.push_str(line);
    }

    restore_rtl_blocks(&out, &sentinel, &blocks)
}

/// Converts ASCII digits (`0`-`9`) to Persian digits (`۰`-`۹`).
pub fn to_persian_digits(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    for ch in input.chars() {
        if ch.is_ascii_digit() {
            out.push(PERSIAN_DIGITS[(ch as u8 - b'0') as usize]);
        } else {
            out.push(ch);
        }
    }
    out
}

/// Converts Persian (`۰`-`۹`) and Arabic-Indic (`٠`-`٩`) digits to ASCII digits (`0`-`9`).
pub fn to_english_digits(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    for ch in input.chars() {
        let mapped = match ch {
            '\u{06F0}'..='\u{06F9}' => char::from(b'0' + (ch as u32 - 0x06F0) as u8),
            '\u{0660}'..='\u{0669}' => char::from(b'0' + (ch as u32 - 0x0660) as u8),
            _ => ch,
        };
        out.push(mapped);
    }
    out
}

/// Renders a fixed-width monochrome progress bar matching JS `renderProgressBar(ratio, length, filledChar, emptyChar)`.
pub fn render_progress_bar(ratio: f64, length: f64, filled_char: &str, empty_char: &str) -> String {
    if ratio.is_nan() || length.is_nan() {
        return String::new();
    }
    let clamped = ratio.clamp(0.0, 1.0);
    let prod = clamped * length;
    // JS Math.round(x) rounds half towards +Infinity; for prod >= 0, (prod + 0.5).floor() matches exactly.
    let filled_f = if prod >= 0.0 {
        (prod + 0.5).floor()
    } else {
        return String::new();
    };
    if !filled_f.is_finite() || filled_f < 0.0 {
        return String::new();
    }
    let empty_f = (length - filled_f).max(0.0);
    let filled = (filled_f as usize).min(10_000);
    let empty = (empty_f.trunc() as usize).min(10_000);

    let mut out = String::with_capacity(filled * filled_char.len() + empty * empty_char.len());
    for _ in 0..filled {
        out.push_str(filled_char);
    }
    for _ in 0..empty {
        out.push_str(empty_char);
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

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
    fn progress_bar_matches_js_math_round() {
        assert_eq!(render_progress_bar(0.0, 8.0, "█", "░"), "░░░░░░░░");
        assert_eq!(render_progress_bar(0.5, 8.0, "█", "░"), "████░░░░");
        assert_eq!(render_progress_bar(1.0, 8.0, "█", "░"), "████████");
        assert_eq!(render_progress_bar(1.5, 8.0, "█", "░"), "████████");
        assert_eq!(render_progress_bar(-0.3, 8.0, "█", "░"), "░░░░░░░░");
        assert_eq!(render_progress_bar(0.3125, 8.0, "█", "░"), "███░░░░░");
        assert_eq!(render_progress_bar(0.5, 0.0, "█", "░"), "");
        assert_eq!(render_progress_bar(f64::NAN, 8.0, "█", "░"), "");
    }

    #[test]
    fn enforce_rtl_persian_lines_rules_and_block_stashing() {
        assert_eq!(enforce_rtl_persian_lines("", true), "");
        assert_eq!(enforce_rtl_persian_lines("- سلام", false), "- سلام");
        assert_eq!(
            enforce_rtl_persian_lines("- سلام دنیا", true),
            "\u{200F}- سلام دنیا"
        );
        assert_eq!(
            enforce_rtl_persian_lines("1. مورد اول", true),
            "\u{200F}1. مورد اول"
        );
        assert_eq!(
            enforce_rtl_persian_lines("۱. سلام", true),
            "\u{200F}۱. سلام"
        );
        assert_eq!(enforce_rtl_persian_lines("CPU: ۵۰٪", true), "CPU: ۵۰٪");
        assert_eq!(enforce_rtl_persian_lines("سلام دنیا", true), "سلام دنیا");
        assert_eq!(enforce_rtl_persian_lines("<b>سلام</b>", true), "<b>سلام</b>");
        assert_eq!(
            enforce_rtl_persian_lines("<b>1. سلام</b>", true),
            "\u{200F}<b>1. سلام</b>"
        );
        // Nested blockquote + pre must stay untouched
        let nested = "<blockquote><pre>- کد\n</pre>- توضیح\n</blockquote>\n- بیرون";
        assert_eq!(
            enforce_rtl_persian_lines(nested, true),
            "<blockquote><pre>- کد\n</pre>- توضیح\n</blockquote>\n\u{200F}- بیرون"
        );
        // Literal placeholder text must not be corrupted
        let literal = "___BLOCK_STASH_0___ و <pre>- سلام</pre>";
        assert_eq!(
            enforce_rtl_persian_lines(literal, true),
            "\u{200F}___BLOCK_STASH_0___ و <pre>- سلام</pre>"
        );
    }
}
