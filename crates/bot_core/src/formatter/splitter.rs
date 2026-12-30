use std::sync::LazyLock;

use regex::Regex;

const TELEGRAM_MAX_LENGTH: usize = 4000;

static CLEAN_CUT_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i)</(?:p|blockquote|pre|code|details|summary|aside|footer|table|tr|tg-button-row)>\n?")
        .expect("invariant: valid clean cut boundary regex")
});

static HTML_TAG_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"</?([a-zA-Z0-9_-]+)(?:\s+[^>]*)?>").expect("invariant: valid HTML tag regex")
});

#[inline]
fn utf16_len(s: &str) -> usize {
    s.encode_utf16().count()
}

/// Returns the largest valid UTF-8 byte index in `s` whose prefix fits within
/// `max_utf16` UTF-16 code units. Always lands on a UTF-8 char boundary (surrogate-pair safe).
pub(crate) fn byte_index_at_utf16_limit(s: &str, max_utf16: usize) -> usize {
    let mut units = 0usize;
    for (idx, ch) in s.char_indices() {
        let w = ch.len_utf16();
        if units + w > max_utf16 {
            return idx;
        }
        units += w;
    }
    s.len()
}

/// Returns the byte length of the first UTF-8 scalar in `s` (0 if empty).
#[inline]
fn first_char_end(s: &str) -> usize {
    s.chars().next().map_or(0, char::len_utf8)
}

#[inline]
fn is_allowed_split_tag(name: &str) -> bool {
    match name.len() {
        1 => matches!(
            name.as_bytes()[0].to_ascii_lowercase(),
            b'b' | b'i' | b'u' | b's' | b'a'
        ),
        2 => {
            name.eq_ignore_ascii_case("em")
                || name.eq_ignore_ascii_case("tr")
                || name.eq_ignore_ascii_case("td")
        }
        3 => {
            name.eq_ignore_ascii_case("pre")
                || name.eq_ignore_ascii_case("ins")
                || name.eq_ignore_ascii_case("del")
        }
        4 => name.eq_ignore_ascii_case("code"),
        5 => name.eq_ignore_ascii_case("aside") || name.eq_ignore_ascii_case("table"),
        6 => {
            name.eq_ignore_ascii_case("strong")
                || name.eq_ignore_ascii_case("strike")
                || name.eq_ignore_ascii_case("footer")
        }
        7 => name.eq_ignore_ascii_case("details") || name.eq_ignore_ascii_case("summary"),
        8 => name.eq_ignore_ascii_case("tg-emoji"),
        9 => name.eq_ignore_ascii_case("tg-button"),
        10 => name.eq_ignore_ascii_case("blockquote") || name.eq_ignore_ascii_case("tg-spoiler"),
        11 => name.eq_ignore_ascii_case("tg-thinking"),
        13 => name.eq_ignore_ascii_case("tg-button-row"),
        _ => false,
    }
}

/// Extracts the tag name slice from an opening tag like `<blockquote expandable>` or `<pre>`.
fn extract_open_tag_name(open_tag: &str) -> &str {
    let rest = open_tag.strip_prefix('<').unwrap_or(open_tag);
    let end = rest
        .bytes()
        .position(|b| !(b.is_ascii_alphanumeric() || b == b'_' || b == b'-'))
        .unwrap_or(rest.len());
    &rest[..end]
}

/// Finds the last occurrence of ASCII byte `needle` in `s` at or before `max_byte`.
fn rfind_ascii_at_or_before(s: &str, needle: u8, max_byte: usize) -> Option<usize> {
    if s.as_bytes().get(max_byte) == Some(&needle) {
        return Some(max_byte);
    }
    s[..max_byte].rfind(char::from(needle))
}

/// Splits a plain-text message into Telegram-safe chunks (`<= 4000` UTF-16 code units),
/// preferring newline or space boundaries and never slicing mid-codepoint.
pub fn split_message(text: &str) -> Vec<String> {
    if text.len() <= TELEGRAM_MAX_LENGTH || utf16_len(text) <= TELEGRAM_MAX_LENGTH {
        return vec![text.to_string()];
    }

    let mut chunks = Vec::new();
    let mut remaining = text;

    while !remaining.is_empty() {
        if remaining.len() <= TELEGRAM_MAX_LENGTH || utf16_len(remaining) <= TELEGRAM_MAX_LENGTH {
            chunks.push(remaining.to_string());
            break;
        }

        let max_byte = byte_index_at_utf16_limit(remaining, TELEGRAM_MAX_LENGTH);
        let half = TELEGRAM_MAX_LENGTH / 2;

        let mut cut = rfind_ascii_at_or_before(remaining, b'\n', max_byte)
            .filter(|&pos| utf16_len(&remaining[..pos]) >= half);

        if cut.is_none() {
            cut = rfind_ascii_at_or_before(remaining, b' ', max_byte)
                .filter(|&pos| utf16_len(&remaining[..pos]) >= half);
        }

        let safe_cut = cut.unwrap_or(max_byte).max(first_char_end(remaining));
        chunks.push(remaining[..safe_cut].to_string());
        remaining = remaining[safe_cut..].trim_start();
    }

    chunks
}

/// Returns the byte offset of an unclosed `<` tag strictly before `byte_pos`, if any.
fn open_tag_start_before(s: &str, byte_pos: usize) -> Option<usize> {
    let prefix = &s[..byte_pos];
    let open = prefix.rfind('<')?;
    let close = prefix.rfind('>');
    if close.is_none_or(|c| open > c) {
        Some(open)
    } else {
        None
    }
}

/// Finds the last occurrence of `delim` in `s[..limit]` that is NOT inside an open `<...>` tag.
fn rfind_outside_html_tag(s: &str, limit: usize, delim: char) -> Option<usize> {
    let mut cursor = limit;
    while cursor > 0 {
        let pos = s[..cursor].rfind(delim)?;
        if let Some(open) = open_tag_start_before(s, pos) {
            cursor = open;
            continue;
        }
        return Some(pos);
    }
    None
}

fn find_html_cut_point(remaining: &str, budget_u16: usize) -> usize {
    let budget_byte = byte_index_at_utf16_limit(remaining, budget_u16);
    if budget_byte == 0 {
        return first_char_end(remaining);
    }
    let min_acceptable_u16 = budget_u16 / 3;

    // Back up out of any unclosed `<...` tag BEFORE searching for newline/space boundaries
    // so attributes inside `<a href="...">` are never split mid-tag.
    let safe_limit = open_tag_start_before(remaining, budget_byte)
        .filter(|&open| open > 0)
        .unwrap_or(budget_byte);

    // 1. Try closing paragraph/quote/code boundaries
    let last_clean_cut = CLEAN_CUT_RE
        .find_iter(&remaining[..safe_limit])
        .last()
        .map(|m| m.end());
    if let Some(pos) = last_clean_cut {
        if utf16_len(&remaining[..pos]) > min_acceptable_u16 {
            return pos;
        }
    }

    // 2. Try tag boundary `><` or newline
    let tag_boundary = if safe_limit < remaining.len()
        && remaining.as_bytes()[safe_limit - 1] == b'>'
        && remaining.as_bytes()[safe_limit] == b'<'
    {
        Some(safe_limit)
    } else {
        remaining[..safe_limit].rfind("><").map(|p| p + 1)
    };
    if let Some(pos) = tag_boundary {
        if utf16_len(&remaining[..pos]) > min_acceptable_u16 {
            return pos;
        }
    }

    if let Some(pos) = rfind_outside_html_tag(remaining, safe_limit, '\n') {
        if utf16_len(&remaining[..pos]) > min_acceptable_u16 {
            return pos + 1;
        }
    }

    // 3. Try whitespace word boundary (strictly outside HTML tags)
    if let Some(pos) = rfind_outside_html_tag(remaining, safe_limit, ' ') {
        if utf16_len(&remaining[..pos]) > min_acceptable_u16 {
            return pos + 1;
        }
    }

    // 4. Fallback: avoid splitting an HTML tag `<...>` or HTML entity `&...;`
    let mut hard_cut = budget_byte;
    let last_open = remaining[..hard_cut].rfind('<');
    let last_close = remaining[..hard_cut].rfind('>');
    if let Some(open) = last_open {
        if last_close.is_none_or(|close| open > close) {
            hard_cut = open;
        }
    }

    if let Some(amp) = remaining[..hard_cut].rfind('&') {
        if hard_cut - amp <= 10 {
            let semi = remaining[amp..].find(';').map(|rel| amp + rel);
            if semi.is_none_or(|s| s >= hard_cut) {
                hard_cut = amp;
            }
        }
    }

    if hard_cut == 0 {
        // An opening `<...>` tag itself starts at byte 0 and exceeds `budget_byte`.
        // Emit the tag atomically instead of slicing mid-tag or mid-attribute.
        if remaining.starts_with('<') {
            if let Some(close) = remaining.find('>') {
                return close + 1;
            }
        }
        hard_cut = budget_byte.max(first_char_end(remaining));
    }
    hard_cut
}

fn compute_suffix(slice: &str, open_stack: &[String]) -> (String, Vec<String>) {
    let mut current_stack = open_stack.to_vec();

    for caps in HTML_TAG_RE.captures_iter(slice) {
        let full_tag = &caps[0];
        let tag_name = &caps[1];
        if !is_allowed_split_tag(tag_name) {
            continue;
        }

        if full_tag.starts_with("</") {
            if let Some(pos) = current_stack
                .iter()
                .rposition(|open| extract_open_tag_name(open).eq_ignore_ascii_case(tag_name))
            {
                current_stack.remove(pos);
            }
        } else if !full_tag.ends_with("/>") {
            current_stack.push(full_tag.to_string());
        }
    }

    let mut suffix = String::new();
    for open_tag in current_stack.iter().rev() {
        suffix.push_str("</");
        suffix.push_str(&extract_open_tag_name(open_tag).to_ascii_lowercase());
        suffix.push('>');
    }

    (suffix, current_stack)
}

/// Splits an HTML string into Telegram-safe chunks (`<= max_len` UTF-16 code units) while
/// preserving HTML tag integrity across chunk boundaries (closing open tags at the end of
/// each chunk and reopening them with original attributes at the start of the next chunk).
pub fn split_telegram_html(html: &str, max_len: usize) -> Vec<String> {
    if html.is_empty() || html.len() <= max_len || utf16_len(html) <= max_len {
        return vec![crate::repair_telegram_html(html).into_owned()];
    }

    let mut chunks = Vec::new();
    let mut remaining = html.trim();
    let mut open_stack: Vec<String> = Vec::new();

    let min_cut_u16 = if max_len >= 100 { 50 } else { 1 };
    let backoff_step = if max_len >= 100 { 50 } else { 1 };

    while !remaining.is_empty() {
        let prefix = open_stack.concat();
        let prefix_u16 = utf16_len(&prefix);

        if remaining.len() + prefix.len() <= max_len
            || utf16_len(remaining) + prefix_u16 <= max_len
        {
            let mut combined = String::with_capacity(prefix.len() + remaining.len());
            combined.push_str(&prefix);
            combined.push_str(remaining);
            chunks.push(crate::repair_telegram_html(&combined).into_owned());
            break;
        }

        let estimated_suffix_u16: usize = open_stack
            .iter()
            .map(|t| extract_open_tag_name(t).len() + 3)
            .sum();

        let effective_min_cut = if prefix_u16 + estimated_suffix_u16 + min_cut_u16 > max_len {
            1
        } else {
            min_cut_u16
        };

        let available_budget = max_len
            .saturating_sub(prefix_u16)
            .saturating_sub(estimated_suffix_u16)
            .max(effective_min_cut);

        let mut cut_byte = find_html_cut_point(remaining, available_budget);
        let mut slice = &remaining[..cut_byte];
        let (mut suffix, mut new_stack) = compute_suffix(slice, &open_stack);

        let mut last_cut_byte = cut_byte;
        let mut cut_u16 = utf16_len(slice);

        while prefix_u16 + cut_u16 + utf16_len(&suffix) > max_len && cut_u16 > effective_min_cut {
            let excess = prefix_u16 + cut_u16 + utf16_len(&suffix) - max_len;
            let mut candidate_u16 = cut_u16.saturating_sub(excess).max(effective_min_cut);
            cut_byte = find_html_cut_point(remaining, candidate_u16);

            if cut_byte >= last_cut_byte {
                candidate_u16 = candidate_u16
                    .saturating_sub(backoff_step)
                    .max(effective_min_cut);
                let mut fallback_byte = byte_index_at_utf16_limit(remaining, candidate_u16);
                if let Some(open) = open_tag_start_before(remaining, fallback_byte) {
                    if open > 0 {
                        fallback_byte = open;
                    } else {
                        // Single tag starts at byte 0 and exceeds max_len; emit it atomically.
                        break;
                    }
                }
                cut_byte = cut_byte.min(fallback_byte);
                if cut_byte >= last_cut_byte {
                    let prev_u16 = utf16_len(&remaining[..last_cut_byte]);
                    let forced_u16 = prev_u16.saturating_sub(backoff_step).max(1);
                    let mut forced_byte = byte_index_at_utf16_limit(remaining, forced_u16)
                        .max(first_char_end(remaining));
                    if let Some(open) = open_tag_start_before(remaining, forced_byte) {
                        if open > 0 {
                            forced_byte = open;
                        } else {
                            break;
                        }
                    }
                    cut_byte = forced_byte;
                    if cut_byte >= last_cut_byte {
                        break;
                    }
                }
            }

            cut_byte = cut_byte.max(first_char_end(remaining));
            last_cut_byte = cut_byte;
            slice = &remaining[..cut_byte];
            cut_u16 = utf16_len(slice);
            let (next_suffix, next_stack) = compute_suffix(slice, &open_stack);
            suffix = next_suffix;
            new_stack = next_stack;
        }

        let safe_cut = cut_byte.max(first_char_end(remaining));
        let final_slice = &remaining[..safe_cut];
        if safe_cut != cut_byte {
            let (recomputed_suffix, recomputed_stack) = compute_suffix(final_slice, &open_stack);
            suffix = recomputed_suffix;
            new_stack = recomputed_stack;
        }

        let inside_pre = new_stack
            .iter()
            .any(|t| extract_open_tag_name(t).eq_ignore_ascii_case("pre"));
        remaining = if inside_pre {
            &remaining[safe_cut..]
        } else {
            remaining[safe_cut..].trim_start()
        };
        open_stack = new_stack;

        let mut chunk = String::with_capacity(prefix.len() + final_slice.len() + suffix.len());
        chunk.push_str(&prefix);
        chunk.push_str(final_slice);
        chunk.push_str(&suffix);
        chunks.push(crate::repair_telegram_html(&chunk).into_owned());
    }

    chunks
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn split_message_short_and_emoji_utf16_boundaries() {
        assert_eq!(split_message("short"), vec!["short"]);

        // 2500 emojis = 5000 UTF-16 code units (each emoji is 2 UTF-16 units, 4 UTF-8 bytes)
        let emojis = "😀".repeat(2500);
        let chunks = split_message(&emojis);
        assert_eq!(chunks.len(), 2);
        assert_eq!(utf16_len(&chunks[0]), 4000);
        assert_eq!(utf16_len(&chunks[1]), 1000);
        assert_eq!(chunks.concat(), emojis);
    }

    #[test]
    fn split_message_persian_prefers_newlines_and_spaces() {
        let line = "سلام دنیا این یک پیام فارسی است\n";
        let repeated = line.repeat(200);
        let chunks = split_message(&repeated);
        assert!(chunks.len() >= 2);
        for chunk in &chunks {
            assert!(utf16_len(chunk) <= TELEGRAM_MAX_LENGTH);
        }
    }

    #[test]
    fn split_telegram_html_preserves_nested_pre_code() {
        let code_line = "let value = 42; // sample rust line\n";
        let html = format!(
            "<pre><code class=\"language-rust\">{}</code></pre>",
            code_line.repeat(10)
        );
        let chunks = split_telegram_html(&html, 160);
        assert!(chunks.len() >= 2);
        for chunk in &chunks {
            assert!(
                utf16_len(chunk) <= 160,
                "chunk exceeded max_len: {} > 160 ({chunk})",
                utf16_len(chunk)
            );
            assert!(chunk.starts_with("<pre><code class=\"language-rust\">"));
            assert!(chunk.ends_with("</code></pre>"));
        }
    }

    #[test]
    fn split_telegram_html_preserves_expandable_blockquote_and_nested_tags() {
        let body = "متن فارسی داخل نقل‌قول قابل باز شدن برای تست تقسیم پیام. ".repeat(8);
        let html = format!("<blockquote expandable><b><i>{body}</i></b></blockquote>");
        let chunks = split_telegram_html(&html, 180);
        assert!(chunks.len() >= 2);
        for chunk in &chunks {
            assert!(utf16_len(chunk) <= 180);
            assert!(chunk.starts_with("<blockquote expandable><b><i>"));
            assert!(chunk.ends_with("</i></b></blockquote>"));
        }
    }

    #[test]
    fn split_telegram_html_handles_emojis_and_entities_without_corrupting() {
        let html = format!("<b>{} &amp; {}</b>", "🚀".repeat(40), "🎉".repeat(40));
        let chunks = split_telegram_html(&html, 90);
        assert!(chunks.len() >= 2);
        for chunk in &chunks {
            assert!(utf16_len(chunk) <= 90);
            assert!(chunk.starts_with("<b>"));
            assert!(chunk.ends_with("</b>"));
            // Entity must never be split into dangling '&' without ';'
            if chunk.contains('&') {
                assert!(chunk.contains("&amp;"));
            }
        }
    }

    #[test]
    fn split_telegram_html_no_infinite_loop_on_oversized_unbreakable_token() {
        let huge_url = format!(
            "<a href=\"https://example.com/{}\">link</a>",
            "a".repeat(300)
        );
        let chunks = split_telegram_html(&huge_url, 80);
        assert!(!chunks.is_empty());
        // All chunks must be valid non-empty UTF-8 strings with balanced angle brackets
        for chunk in &chunks {
            assert!(!chunk.is_empty());
            assert_eq!(
                chunk.matches('<').count(),
                chunk.matches('>').count(),
                "unbalanced angle brackets in chunk: {chunk}"
            );
        }
    }

    #[test]
    fn split_telegram_html_preserves_pre_indentation() {
        let code = "    def foo():\n        return 1\n".repeat(8);
        let html = format!("<pre>{code}</pre>");
        let chunks = split_telegram_html(&html, 100);
        assert!(chunks.len() >= 2);
        // Continuation chunk must preserve leading indentation inside <pre>
        assert!(
            chunks[1].starts_with("<pre>    "),
            "lost indentation in second chunk: {:?}",
            chunks[1]
        );
    }

    #[test]
    fn split_telegram_html_preserves_rich_container_tags() {
        for tag in [
            "details",
            "summary",
            "aside",
            "footer",
            "table",
            "tr",
            "td",
            "tg-button-row",
            "tg-button",
        ] {
            assert!(is_allowed_split_tag(tag), "tag not allowed: {tag}");
        }
        assert!(CLEAN_CUT_RE.is_match("</details>\n"));
        assert!(CLEAN_CUT_RE.is_match("</aside>"));
        assert!(CLEAN_CUT_RE.is_match("</table>\n"));
        assert!(CLEAN_CUT_RE.is_match("</tg-button-row>"));

        let (suffix, stack) = compute_suffix("<details open><summary>Title</summary>body", &[]);
        assert_eq!(suffix, "</details>");
        assert_eq!(stack.len(), 1);
        let (table_suffix, table_stack) = compute_suffix("<table><tr><td>cell", &[]);
        assert_eq!(table_suffix, "</td></tr></table>");
        assert_eq!(table_stack.len(), 3);
    }

    #[test]
    fn split_telegram_html_never_cuts_mid_anchor_tag() {
        let prefix = "Hello world, here is a longer intro sentence right before the link: ";
        let link = r#"<a href="https://example.com/article">Read more</a>"#;
        let html = format!("{prefix}{link} and trailing words.");
        // Budget lands right inside `<a href=...>` after the space between `<a` and `href=`
        let budget = prefix.len() + 10;
        let chunks = split_telegram_html(&html, budget);
        assert!(chunks.len() >= 2);
        for chunk in &chunks {
            assert!(
                !chunk.ends_with("<a")
                    && !chunk.contains(
                        r#"<a href="https://example.com/some/very/long/path/to/article"</"#
                    ),
                "chunk split mid-tag: {chunk}"
            );
            // No unclosed '<' without matching '>'
            let open_lt = chunk.matches('<').count();
            let close_gt = chunk.matches('>').count();
            assert_eq!(
                open_lt, close_gt,
                "unbalanced angle brackets in chunk: {chunk}"
            );
        }
    }
}
