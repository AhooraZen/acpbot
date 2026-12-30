pub mod backup_crypto;
pub mod code_graph;
pub mod cron_engine;
pub mod formatter;
pub mod market_nlp;
pub mod media;
pub mod music_matcher;
pub mod office;
pub mod pdf;
pub mod quote_parser;
pub mod reclaimer;
pub mod redactor;
pub mod scrapers;
pub mod tokens;

use std::borrow::Cow;
use std::cell::RefCell;
use std::path::Path;

const UNCHANGED_SENTINEL: usize = usize::MAX;

thread_local! {
    static SCRATCH_BUFFER: RefCell<Vec<u8>> = const { RefCell::new(Vec::new()) };
    static LAST_ERROR: RefCell<String> = const { RefCell::new(String::new()) };
}

/// Validates that `out_len` is non-null and properly aligned for `usize`.
#[inline]
fn is_valid_out_len_ptr(out_len: *mut usize) -> bool {
    !out_len.is_null() && (out_len as usize).is_multiple_of(std::mem::align_of::<usize>())
}

/// Records an FFI error message in thread-local storage without ever panicking
/// (safe even during thread teardown or re-entrancy).
#[inline]
fn record_last_error(msg: &str) {
    let _ = LAST_ERROR.try_with(|cell| {
        if let Ok(mut err) = cell.try_borrow_mut() {
            err.clear();
            err.push_str(msg);
        }
    });
}

/// Safely constructs a byte slice from raw FFI parts after checking non-null and
/// `len <= isize::MAX as usize`. Returns `Some(&[])` when `len == 0`.
///
/// # Safety
///
/// When `len > 0`, `ptr` must be valid for reads of `len` contiguous bytes for `'a`.
#[inline]
unsafe fn read_byte_slice<'a>(ptr: *const u8, len: usize) -> Option<&'a [u8]> {
    if len == 0 {
        return Some(&[]);
    }
    if ptr.is_null() || len > isize::MAX as usize {
        return None;
    }
    // SAFETY: `ptr` is non-null, `len <= isize::MAX as usize`, and caller guarantees
    // `ptr` is valid for reads of `len` contiguous bytes for `'a`.
    Some(unsafe { std::slice::from_raw_parts(ptr, len) })
}

#[inline]
fn shrink_scratch_if_large() {
    let _ = SCRATCH_BUFFER.try_with(|cell| {
        if let Ok(mut buf) = cell.try_borrow_mut() {
            if buf.capacity() > 1024 * 1024 {
                *buf = Vec::new();
            }
        }
    });
}

/// Signals to the FFI caller that the input was unchanged (no scratch copy needed)
/// by writing `UNCHANGED_SENTINEL` into `out_len` and returning a null pointer.
///
/// # Safety
///
/// Caller must ensure `out_len` is a valid, aligned, writable pointer to `usize`.
unsafe fn write_unchanged_output(out_len: *mut usize) -> *const u8 {
    if !is_valid_out_len_ptr(out_len) {
        return std::ptr::null();
    }
    shrink_scratch_if_large();
    // SAFETY: `out_len` is verified non-null and aligned, and caller guarantees it is writable.
    unsafe {
        *out_len = UNCHANGED_SENTINEL;
    }
    std::ptr::null()
}

/// Moves an owned byte vector directly into the thread-local scratch buffer without copying,
/// records the output length in `out_len`, and returns a raw pointer to the buffer bytes.
///
/// # Safety
///
/// Caller must ensure `out_len` is a valid, aligned, writable pointer to `usize`.
unsafe fn take_scratch_output(mut bytes: Vec<u8>, out_len: *mut usize) -> *const u8 {
    if !is_valid_out_len_ptr(out_len) {
        return std::ptr::null();
    }
    let len = bytes.len();
    if len == 0 {
        // SAFETY: `out_len` is verified non-null and aligned, and caller guarantees it is writable.
        unsafe {
            *out_len = 0;
        }
        shrink_scratch_if_large();
        return std::ptr::null();
    }
    if bytes.capacity() > 1024 * 1024 && len < 1024 * 1024 {
        bytes.shrink_to_fit();
    }
    match SCRATCH_BUFFER.try_with(|cell| {
        if let Ok(mut buf) = cell.try_borrow_mut() {
            *buf = bytes;
            Some(buf.as_ptr())
        } else {
            None
        }
    }) {
        Ok(Some(ptr)) => {
            // SAFETY: `out_len` is verified non-null and aligned, and caller guarantees it is writable.
            unsafe {
                *out_len = len;
            }
            ptr
        }
        _ => {
            // SAFETY: `out_len` is verified non-null and aligned, and caller guarantees it is writable.
            unsafe {
                *out_len = 0;
            }
            std::ptr::null()
        }
    }
}

#[inline]
fn ffi_catch_ptr<F>(out_len: *mut usize, fallback_unchanged: bool, f: F) -> *const u8
where
    F: FnOnce() -> *const u8,
{
    if !is_valid_out_len_ptr(out_len) {
        return std::ptr::null();
    }
    match std::panic::catch_unwind(std::panic::AssertUnwindSafe(f)) {
        Ok(ptr) => ptr,
        Err(payload) => {
            let msg = if let Some(s) = payload.downcast_ref::<&str>() {
                *s
            } else if let Some(s) = payload.downcast_ref::<String>() {
                s.as_str()
            } else {
                "native FFI panic"
            };
            record_last_error(msg);
            if fallback_unchanged {
                // SAFETY: `out_len` was verified non-null and aligned on entry.
                return unsafe { write_unchanged_output(out_len) };
            }
            shrink_scratch_if_large();
            // SAFETY: `out_len` was verified non-null and aligned on entry.
            unsafe {
                *out_len = 0;
            }
            std::ptr::null()
        }
    }
}

/// Unpacks a contiguous little-endian length-prefixed buffer:
/// `[u32 count, (u32 len, bytes[len])...]`
fn unpack_length_prefixed_buffers(packed: &[u8]) -> Option<Vec<&[u8]>> {
    const MAX_PACKED_BUFFERS: usize = 64;
    let count_bytes: [u8; 4] = packed.get(0..4)?.try_into().ok()?;
    let count = u32::from_le_bytes(count_bytes) as usize;
    if count > MAX_PACKED_BUFFERS {
        return None;
    }
    let mut offset = 4usize;
    let mut slices = Vec::with_capacity(count);
    for _ in 0..count {
        let len_end = offset.checked_add(4)?;
        let len_bytes: [u8; 4] = packed.get(offset..len_end)?.try_into().ok()?;
        let len = u32::from_le_bytes(len_bytes) as usize;
        offset = len_end;
        let data_end = offset.checked_add(len)?;
        let slice = packed.get(offset..data_end)?;
        if !slice.is_empty() {
            slices.push(slice);
        }
        offset = data_end;
    }
    Some(slices)
}

// ---------------------------------------------------------------------------
// 1. fast_clean_xml_tags (Zero-Regex Single-Pass Byte Scanner)
// ---------------------------------------------------------------------------

#[inline]
fn is_reasoning_tag(tag: &str) -> bool {
    match tag.len() {
        5 => tag.eq_ignore_ascii_case("think"),
        7 => tag.eq_ignore_ascii_case("thought"),
        8 => tag.eq_ignore_ascii_case("thinking"),
        9 => tag.eq_ignore_ascii_case("reasoning"),
        11 => tag.eq_ignore_ascii_case("antthinking"),
        15 => tag.eq_ignore_ascii_case("thought_process"),
        17 => tag.eq_ignore_ascii_case("richblockthinking"),
        _ => false,
    }
}

fn parse_tag(bytes: &[u8], pos: usize) -> Option<(bool, &str, usize, bool)> {
    if pos >= bytes.len() || bytes[pos] != b'<' {
        return None;
    }
    let mut i = pos + 1;
    let is_closing = if i < bytes.len() && bytes[i] == b'/' {
        i += 1;
        true
    } else {
        false
    };

    while i < bytes.len() && bytes[i].is_ascii_whitespace() {
        i += 1;
    }

    let name_start = i;
    while i < bytes.len()
        && (bytes[i].is_ascii_alphanumeric() || bytes[i] == b'_' || bytes[i] == b'-')
    {
        i += 1;
    }
    let name_end = i;
    if name_start == name_end {
        return None;
    }

    let mut is_self_closing = false;
    let mut tag_end = None;
    while i < bytes.len() {
        if bytes[i] == b'<' {
            // A second '<' before closing '>' means this was an operator or malformed tag!
            return None;
        }
        if bytes[i] == b'>' {
            let mut prev = i.saturating_sub(1);
            while prev >= name_end && bytes[prev].is_ascii_whitespace() {
                prev = prev.saturating_sub(1);
            }
            if bytes[prev] == b'/' {
                is_self_closing = true;
            }
            tag_end = Some(i + 1);
            break;
        }
        i += 1;
    }

    let end = tag_end?;
    let name_str = std::str::from_utf8(&bytes[name_start..name_end]).ok()?;
    Some((is_closing, name_str, end, is_self_closing))
}

/// Strips reasoning tags and blocks (`<think>`, `<thought>`, etc.) from `input`.
/// Returns `Cow::Borrowed` without allocating when no reasoning tags are present.
pub fn clean_xml_tags(input: &str) -> Cow<'_, str> {
    if input.is_empty() {
        return Cow::Borrowed(input);
    }
    let bytes = input.as_bytes();
    if !bytes.contains(&b'<') {
        return Cow::Borrowed(input);
    }

    let mut out = Vec::new();
    let mut last_copy = 0usize;
    let mut cursor = 0usize;

    while cursor < bytes.len() {
        if bytes[cursor] == b'<' {
            if let Some((is_closing, tag_name, tag_end, is_self_closing)) = parse_tag(bytes, cursor)
            {
                if is_reasoning_tag(tag_name) {
                    if out.is_empty() {
                        out.reserve(bytes.len());
                    }
                    out.extend_from_slice(&bytes[last_copy..cursor]);

                    if is_closing || is_self_closing {
                        cursor = tag_end;
                        last_copy = cursor;
                        continue;
                    }

                    let mut depth = 1usize;
                    let mut scan_pos = tag_end;
                    let mut matched_close_end = None;

                    while scan_pos < bytes.len() {
                        if bytes[scan_pos] == b'<' {
                            if let Some((sub_closing, sub_tag, sub_end, sub_self_closing)) =
                                parse_tag(bytes, scan_pos)
                            {
                                if is_reasoning_tag(sub_tag) {
                                    if sub_closing {
                                        depth -= 1;
                                        if depth == 0 {
                                            matched_close_end = Some(sub_end);
                                            break;
                                        }
                                        scan_pos = sub_end;
                                        continue;
                                    } else if !sub_self_closing {
                                        depth += 1;
                                        scan_pos = sub_end;
                                        continue;
                                    }
                                }
                                scan_pos = sub_end;
                                continue;
                            }
                        }
                        scan_pos += 1;
                    }

                    cursor = matched_close_end.unwrap_or(tag_end);
                    last_copy = cursor;
                    continue;
                }
            }
        }

        cursor += 1;
    }

    if last_copy == 0 {
        return Cow::Borrowed(input);
    }
    out.extend_from_slice(&bytes[last_copy..]);
    // SAFETY: `input` is valid UTF-8 and every copied range starts/ends at 0, `bytes.len()`,
    // an ASCII `<`, or immediately after an ASCII `>`, all of which are valid UTF-8 boundaries.
    Cow::Owned(unsafe { String::from_utf8_unchecked(out) })
}

// ---------------------------------------------------------------------------
// 2. fast_repair_markdown (Zero-Regex Single-Pass Balancer)
// ---------------------------------------------------------------------------

fn match_fence_line(line: &[u8]) -> Option<(u8, usize, usize)> {
    let mut spaces = 0usize;
    while spaces < line.len() && spaces < 3 && line[spaces] == b' ' {
        spaces += 1;
    }
    if spaces >= line.len() {
        return None;
    }
    let ch = line[spaces];
    if ch != b'`' && ch != b'~' {
        return None;
    }
    let mut count = 0usize;
    while spaces + count < line.len() && line[spaces + count] == ch {
        count += 1;
    }
    if count >= 3 {
        Some((ch, count, spaces + count))
    } else {
        None
    }
}

fn find_inline_backtick_close(line: &[u8], start: usize, len: usize) -> Option<usize> {
    let mut j = start;
    while j < line.len() {
        if line[j] == b'`' {
            let mut k = 0usize;
            while j + k < line.len() && line[j + k] == b'`' {
                k += 1;
            }
            if k == len {
                return Some(j + k);
            }
            j += k;
            continue;
        }
        j += 1;
    }
    None
}

/// Repairs unclosed markdown backticks and code blocks using CommonMark fence and inline-span rules.
/// Returns `Cow::Borrowed` without allocating when all fences and backticks are balanced.
pub fn repair_unclosed_markdown(text: &str) -> Cow<'_, str> {
    if text.is_empty() {
        return Cow::Borrowed(text);
    }
    let bytes = text.as_bytes();
    if !bytes.contains(&b'`') && !bytes.contains(&b'~') {
        return Cow::Borrowed(text);
    }

    let mut out = String::new();
    let mut last_copy = 0usize;
    let mut in_fence: Option<(u8, usize)> = None;
    let mut line_start = 0usize;

    while line_start <= bytes.len() {
        let line_end = bytes[line_start..]
            .iter()
            .position(|&b| b == b'\n')
            .map(|rel| line_start + rel)
            .unwrap_or(bytes.len());
        let line_no_cr = if line_end > line_start && bytes[line_end - 1] == b'\r' {
            line_end - 1
        } else {
            line_end
        };
        let line = &bytes[line_start..line_no_cr];

        if let Some((open_ch, open_len)) = in_fence {
            if let Some((ch, count, after_fence)) = match_fence_line(line) {
                if ch == open_ch
                    && count >= open_len
                    && line[after_fence..].iter().all(|&b| b == b' ' || b == b'\t')
                {
                    in_fence = None;
                }
            }
        } else if let Some((ch, count, after_fence)) = match_fence_line(line) {
            // CommonMark: backtick fence info strings cannot contain backticks
            if ch == b'~' || !line[after_fence..].contains(&b'`') {
                in_fence = Some((ch, count));
            }
        } else if line.contains(&b'`') {
            // Scan inline backtick spans on this line; repair unmatched single backticks
            let mut j = 0usize;
            let mut has_unclosed_single = false;
            while j < line.len() {
                if line[j] == b'`' {
                    let mut k = 0usize;
                    while j + k < line.len() && line[j + k] == b'`' {
                        k += 1;
                    }
                    if let Some(close_end) = find_inline_backtick_close(line, j + k, k) {
                        j = close_end;
                        continue;
                    }
                    if k == 1 {
                        has_unclosed_single = true;
                    }
                    j += k;
                    continue;
                }
                j += 1;
            }
            if has_unclosed_single {
                if out.is_empty() {
                    out.reserve(text.len() + 16);
                }
                out.push_str(&text[last_copy..line_no_cr]);
                out.push('`');
                last_copy = line_no_cr;
            }
        }

        if line_end == bytes.len() {
            break;
        }
        line_start = line_end + 1;
    }

    if let Some((open_ch, open_len)) = in_fence {
        if out.is_empty() {
            out.reserve(text.len() + open_len + 4);
        }
        out.push_str(&text[last_copy..]);
        if !text.ends_with('\n') {
            out.push('\n');
        }
        for _ in 0..open_len {
            out.push(open_ch as char);
        }
        out.push('\n');
        return Cow::Owned(out);
    }

    if last_copy == 0 {
        return Cow::Borrowed(text);
    }

    out.push_str(&text[last_copy..]);
    Cow::Owned(out)
}

// ---------------------------------------------------------------------------
// 3. fast_repair_html (Zero-Regex Single-Pass LIFO Tag Balancer)
// ---------------------------------------------------------------------------

#[inline]
fn get_allowed_tag(name: &str) -> Option<&'static str> {
    match name.len() {
        1 => match name.as_bytes()[0].to_ascii_lowercase() {
            b'b' => Some("b"),
            b'i' => Some("i"),
            b'u' => Some("u"),
            b's' => Some("s"),
            b'a' => Some("a"),
            _ => None,
        },
        2 if name.eq_ignore_ascii_case("em") => Some("em"),
        3 => {
            if name.eq_ignore_ascii_case("pre") {
                Some("pre")
            } else if name.eq_ignore_ascii_case("ins") {
                Some("ins")
            } else if name.eq_ignore_ascii_case("del") {
                Some("del")
            } else {
                None
            }
        }
        4 if name.eq_ignore_ascii_case("code") => Some("code"),
        6 => {
            if name.eq_ignore_ascii_case("strong") {
                Some("strong")
            } else if name.eq_ignore_ascii_case("strike") {
                Some("strike")
            } else {
                None
            }
        }
        8 if name.eq_ignore_ascii_case("tg-emoji") => Some("tg-emoji"),
        10 => {
            if name.eq_ignore_ascii_case("blockquote") {
                Some("blockquote")
            } else if name.eq_ignore_ascii_case("tg-spoiler") {
                Some("tg-spoiler")
            } else {
                None
            }
        }
        11 if name.eq_ignore_ascii_case("tg-thinking") => Some("tg-thinking"),
        _ => None,
    }
}

fn sanitize_unsupported_telegram_html_tags(html: &str) -> Cow<'_, str> {
    use regex::{Captures, Regex};
    use std::sync::LazyLock;
    static TABLE_RE: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"(?is)<table\b[^>]*>(.*?)</table>").unwrap());
    static TR_RE: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"(?is)<tr\b[^>]*>(.*?)</tr>").unwrap());
    static CELL_RE: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"(?is)<(?:td|th)\b[^>]*>(.*?)</(?:td|th)>").unwrap());
    static TAG_STRIP_RE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"<[^>]+>").unwrap());
    static CHECK_START_RE: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"(?is)<(?:table|tg-checklist)[\s>]|<li\s+checkbox").unwrap());
    static CHECKLIST_LI_RE: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"(?is)<li\s+checkbox(\s+checked)?[^>]*>(.*?)</li>").unwrap());
    static CHECKLIST_WRAP_RE: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"(?i)</?tg-checklist[^>]*>").unwrap());

    if !CHECK_START_RE.is_match(html) {
        return Cow::Borrowed(html);
    }
    let mut out = html.to_string();
    if out
        .as_bytes()
        .windows(6)
        .any(|w| w.eq_ignore_ascii_case(b"<table"))
    {
        out = TABLE_RE
            .replace_all(&out, |caps: &Captures<'_>| {
                let rows: Vec<String> = TR_RE
                    .captures_iter(&caps[1])
                    .filter_map(|tr| {
                        let cells: Vec<String> = CELL_RE
                            .captures_iter(&tr[1])
                            .map(|c| TAG_STRIP_RE.replace_all(&c[1], "").trim().to_string())
                            .collect();
                        (!cells.is_empty()).then(|| cells.join(" │ "))
                    })
                    .collect();
                if rows.is_empty() {
                    String::new()
                } else {
                    format!("<pre><code>{}</code></pre>", rows.join("\n"))
                }
            })
            .into_owned();
    }
    if out
        .as_bytes()
        .windows(13)
        .any(|w| w.eq_ignore_ascii_case(b"<tg-checklist"))
        || out
            .as_bytes()
            .windows(12)
            .any(|w| w.eq_ignore_ascii_case(b"<li checkbox"))
    {
        out = CHECKLIST_LI_RE
            .replace_all(&out, |caps: &Captures<'_>| {
                let mark = if caps.get(1).is_some() {
                    "✓"
                } else {
                    "○"
                };
                format!("{mark} {}", caps[2].trim())
            })
            .into_owned();
        out = CHECKLIST_WRAP_RE.replace_all(&out, "").into_owned();
    }
    Cow::Owned(out)
}

/// Repairs unclosed or disallowed Telegram HTML tags.
/// Returns `Cow::Borrowed` without allocating when the input is already valid and balanced.
pub fn repair_telegram_html(html: &str) -> Cow<'_, str> {
    if html.is_empty() {
        return Cow::Borrowed(html);
    }
    if !html.as_bytes().contains(&b'<') {
        return Cow::Borrowed(html);
    }
    match sanitize_unsupported_telegram_html_tags(html) {
        Cow::Borrowed(s) => repair_telegram_html_stack(s),
        Cow::Owned(pre) => Cow::Owned(repair_telegram_html_stack(&pre).into_owned()),
    }
}

fn repair_telegram_html_stack(html: &str) -> Cow<'_, str> {
    let bytes = html.as_bytes();
    if !bytes.contains(&b'<') {
        return Cow::Borrowed(html);
    }

    let mut stack: Vec<&'static str> = Vec::with_capacity(8);
    let mut out = String::new();
    let mut modified = false;
    let mut last_idx = 0;
    let mut i = 0;

    while i < bytes.len() {
        if bytes[i] == b'<' {
            let tag_start = i;
            i += 1;

            let is_closing = if i < bytes.len() && bytes[i] == b'/' {
                i += 1;
                true
            } else {
                false
            };

            let name_start = i;
            if name_start >= bytes.len() || !bytes[name_start].is_ascii_alphabetic() {
                i = tag_start + 1;
                continue;
            }
            while i < bytes.len()
                && (bytes[i].is_ascii_alphanumeric() || bytes[i] == b'_' || bytes[i] == b'-')
            {
                i += 1;
            }
            let name_end = i;

            if i >= bytes.len()
                || (bytes[i] != b'>' && bytes[i] != b'/' && !bytes[i].is_ascii_whitespace())
            {
                i = tag_start + 1;
                continue;
            }

            let mut is_self_closing = false;
            let mut tag_found = false;
            while i < bytes.len() {
                if bytes[i] == b'<' {
                    tag_found = false;
                    break;
                }
                if bytes[i] == b'>' {
                    let mut prev = i.saturating_sub(1);
                    while prev >= name_end && bytes[prev].is_ascii_whitespace() {
                        prev = prev.saturating_sub(1);
                    }
                    if bytes[prev] == b'/' {
                        is_self_closing = true;
                    }
                    tag_found = true;
                    i += 1;
                    break;
                }
                i += 1;
            }

            if !tag_found {
                i = tag_start + 1;
                continue;
            }

            let allowed = std::str::from_utf8(&bytes[name_start..name_end])
                .ok()
                .and_then(get_allowed_tag);

            let Some(tag_name) = allowed else {
                if !modified {
                    out.reserve(html.len() + 32);
                    modified = true;
                }
                out.push_str(&html[last_idx..tag_start]);
                last_idx = i;
                continue;
            };

            if is_self_closing {
                if !modified {
                    out.reserve(html.len() + 32);
                    modified = true;
                }
                out.push_str(&html[last_idx..tag_start]);
                last_idx = i;
                continue;
            }

            if is_closing {
                if let Some(pos) = stack.iter().rposition(|&t| t == tag_name) {
                    let exact_top_match = stack.len() == pos + 1
                        && i - tag_start == tag_name.len() + 3
                        && &html[tag_start + 2..i - 1] == tag_name;
                    if exact_top_match {
                        stack.pop();
                    } else {
                        if !modified {
                            out.reserve(html.len() + 32);
                            modified = true;
                        }
                        out.push_str(&html[last_idx..tag_start]);
                        last_idx = i;
                        while stack.len() > pos + 1 {
                            if let Some(inner) = stack.pop() {
                                out.push_str("</");
                                out.push_str(inner);
                                out.push('>');
                            }
                        }
                        stack.pop();
                        out.push_str("</");
                        out.push_str(tag_name);
                        out.push('>');
                    }
                } else {
                    if !modified {
                        out.reserve(html.len() + 32);
                        modified = true;
                    }
                    out.push_str(&html[last_idx..tag_start]);
                    last_idx = i;
                }
            } else {
                stack.push(tag_name);
            }
        } else {
            i += 1;
        }
    }

    if !modified && stack.is_empty() {
        return Cow::Borrowed(html);
    }

    if !modified {
        out.reserve(html.len() + stack.len() * 12);
    }
    out.push_str(&html[last_idx..]);
    for &tag in stack.iter().rev() {
        out.push_str("</");
        out.push_str(tag);
        out.push('>');
    }
    Cow::Owned(out)
}

// ---------------------------------------------------------------------------
// C-ABI Exports (bun:ffi)
// ---------------------------------------------------------------------------

/// Strips XML thinking and reasoning tags from input bytes.
///
/// # Safety
///
/// - `input_ptr` must be valid for reads of `input_len` bytes when `input_len > 0`.
/// - `out_len` must be a valid, writable pointer to a `usize` location.
/// - The returned pointer references thread-local memory valid until the next FFI call on the same thread.
#[no_mangle]
pub unsafe extern "C" fn fast_clean_xml_tags(
    input_ptr: *const u8,
    input_len: usize,
    out_len: *mut usize,
) -> *const u8 {
    ffi_catch_ptr(out_len, true, || {
        if out_len.is_null() {
            return std::ptr::null();
        }
        if input_ptr.is_null() || input_len == 0 {
            // SAFETY: `out_len` was checked non-null and caller guarantees it is valid and writable.
            unsafe {
                *out_len = 0;
            }
            return std::ptr::null();
        }

        // SAFETY: Caller guarantees `input_ptr` is valid for reads of `input_len` bytes.
        let Some(input_slice) = (unsafe { read_byte_slice(input_ptr, input_len) }) else {
            return unsafe { write_unchanged_output(out_len) };
        };
        if !input_slice.contains(&b'<') {
            // SAFETY: `out_len` was checked non-null and caller guarantees it is valid and writable.
            return unsafe { write_unchanged_output(out_len) };
        }
        let Ok(input_str) = std::str::from_utf8(input_slice) else {
            // SAFETY: `out_len` was checked non-null and caller guarantees it is valid and writable.
            return unsafe { write_unchanged_output(out_len) };
        };

        match clean_xml_tags(input_str) {
            // SAFETY: `out_len` was checked non-null and caller guarantees it is valid and writable.
            Cow::Borrowed(_) => unsafe { write_unchanged_output(out_len) },
            // SAFETY: `out_len` was checked non-null and caller guarantees it is valid and writable.
            Cow::Owned(cleaned) => unsafe { take_scratch_output(cleaned.into_bytes(), out_len) },
        }
    })
}

/// Repairs unclosed markdown backticks and code blocks.
///
/// # Safety
///
/// - `input_ptr` must be valid for reads of `input_len` bytes when `input_len > 0`.
/// - `out_len` must be a valid, writable pointer to a `usize` location.
/// - The returned pointer references thread-local memory valid until the next FFI call on the same thread.
#[no_mangle]
pub unsafe extern "C" fn fast_repair_markdown(
    input_ptr: *const u8,
    input_len: usize,
    out_len: *mut usize,
) -> *const u8 {
    ffi_catch_ptr(out_len, true, || {
        if out_len.is_null() {
            return std::ptr::null();
        }
        if input_ptr.is_null() || input_len == 0 {
            // SAFETY: `out_len` was checked non-null and caller guarantees it is valid and writable.
            unsafe {
                *out_len = 0;
            }
            return std::ptr::null();
        }

        // SAFETY: Caller guarantees `input_ptr` is valid for reads of `input_len` bytes.
        let Some(input_slice) = (unsafe { read_byte_slice(input_ptr, input_len) }) else {
            return unsafe { write_unchanged_output(out_len) };
        };
        if !input_slice.contains(&b'`') && !input_slice.contains(&b'~') {
            // SAFETY: `out_len` was checked non-null and caller guarantees it is valid and writable.
            return unsafe { write_unchanged_output(out_len) };
        }
        let Ok(input_str) = std::str::from_utf8(input_slice) else {
            // SAFETY: `out_len` was checked non-null and caller guarantees it is valid and writable.
            return unsafe { write_unchanged_output(out_len) };
        };

        match repair_unclosed_markdown(input_str) {
            // SAFETY: `out_len` was checked non-null and caller guarantees it is valid and writable.
            Cow::Borrowed(_) => unsafe { write_unchanged_output(out_len) },
            // SAFETY: `out_len` was checked non-null and caller guarantees it is valid and writable.
            Cow::Owned(repaired) => unsafe { take_scratch_output(repaired.into_bytes(), out_len) },
        }
    })
}

/// Repairs unclosed Telegram HTML tags.
///
/// # Safety
///
/// - `input_ptr` must be valid for reads of `input_len` bytes when `input_len > 0`.
/// - `out_len` must be a valid, writable pointer to a `usize` location.
/// - The returned pointer references thread-local memory valid until the next FFI call on the same thread.
#[no_mangle]
pub unsafe extern "C" fn fast_repair_html(
    input_ptr: *const u8,
    input_len: usize,
    out_len: *mut usize,
) -> *const u8 {
    ffi_catch_ptr(out_len, true, || {
        if out_len.is_null() {
            return std::ptr::null();
        }
        if input_ptr.is_null() || input_len == 0 {
            // SAFETY: `out_len` was checked non-null and caller guarantees it is valid and writable.
            unsafe {
                *out_len = 0;
            }
            return std::ptr::null();
        }

        // SAFETY: Caller guarantees `input_ptr` is valid for reads of `input_len` bytes.
        let Some(input_slice) = (unsafe { read_byte_slice(input_ptr, input_len) }) else {
            return unsafe { write_unchanged_output(out_len) };
        };
        if !input_slice.contains(&b'<') {
            // SAFETY: `out_len` was checked non-null and caller guarantees it is valid and writable.
            return unsafe { write_unchanged_output(out_len) };
        }
        let Ok(input_str) = std::str::from_utf8(input_slice) else {
            // SAFETY: `out_len` was checked non-null and caller guarantees it is valid and writable.
            return unsafe { write_unchanged_output(out_len) };
        };

        match repair_telegram_html(input_str) {
            // SAFETY: `out_len` was checked non-null and caller guarantees it is valid and writable.
            Cow::Borrowed(_) => unsafe { write_unchanged_output(out_len) },
            // SAFETY: `out_len` was checked non-null and caller guarantees it is valid and writable.
            Cow::Owned(repaired) => unsafe { take_scratch_output(repaired.into_bytes(), out_len) },
        }
    })
}

/// Triggers cgroup page cache reclamation and returns a JSON report.
///
/// # Safety
///
/// - `out_len` must be a valid, writable pointer to a `usize` location.
/// - The returned pointer references thread-local memory valid until the next FFI call on the same thread.
#[no_mangle]
pub unsafe extern "C" fn fast_reclaim_page_cache(out_len: *mut usize) -> *const u8 {
    ffi_catch_ptr(out_len, false, || {
        if out_len.is_null() {
            return std::ptr::null();
        }
        let report = reclaimer::reclaim_CGROUP_page_cache();
        // SAFETY: `out_len` was checked non-null and caller guarantees it is valid and writable.
        unsafe { take_scratch_output(report.into_bytes(), out_len) }
    })
}

/// Evicts the page cache for a specific file or directory path.
///
/// # Safety
///
/// - `path_ptr` must be valid for reads of `path_len` bytes when `path_len > 0`.
#[no_mangle]
pub unsafe extern "C" fn fast_evict_path_cache(path_ptr: *const u8, path_len: usize) -> u64 {
    std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        if path_ptr.is_null() || path_len == 0 {
            return 0;
        }
        // SAFETY: Caller guarantees `path_ptr` is valid for reads of `path_len` bytes.
        let Some(slice) = (unsafe { read_byte_slice(path_ptr, path_len) }) else {
            return 0;
        };
        let Ok(path_str) = std::str::from_utf8(slice) else {
            return 0;
        };
        let p = Path::new(path_str);
        if p.is_file() {
            u64::from(reclaimer::evict_file_page_cache(p).is_some())
        } else if p.is_dir() {
            let (_, evicted, _) = reclaimer::evict_paths_page_cache(&[p], 10_000);
            evicted
        } else {
            0
        }
    }))
    .unwrap_or(0)
}

/// Counts tokens directly on raw UTF-8 bytes without redundant UTF-8 validation.
///
/// # Safety
///
/// - `text_ptr` must be valid for reads of `text_len` bytes when `text_len > 0`.
#[no_mangle]
pub unsafe extern "C" fn fast_count_tokens(
    _model_ptr: *const u8,
    _model_len: usize,
    text_ptr: *const u8,
    text_len: usize,
) -> usize {
    std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        if text_ptr.is_null() || text_len == 0 {
            return 0;
        }
        // SAFETY: Caller guarantees `text_ptr` is valid for reads of `text_len` bytes.
        let Some(t_slice) = (unsafe { read_byte_slice(text_ptr, text_len) }) else {
            return 0;
        };
        tokens::count_tokens_bytes(t_slice)
    }))
    .unwrap_or(0)
}

/// Resizes and transcodes an image in-memory to JPEG.
/// Returns pointer to JPEG bytes stored in thread-local scratch buffer, or null on error.
///
/// # Safety
/// - `input_ptr` must be valid for reads of `input_len` bytes.
/// - `out_len` must be a valid, writable pointer to `usize`.
#[no_mangle]
pub unsafe extern "C" fn fast_resize_image(
    input_ptr: *const u8,
    input_len: usize,
    max_dim: u32,
    quality: u8,
    out_len: *mut usize,
) -> *const u8 {
    ffi_catch_ptr(out_len, false, || {
        if out_len.is_null() {
            return std::ptr::null();
        }
        if input_ptr.is_null() || input_len == 0 {
            // SAFETY: `out_len` was checked non-null and caller guarantees it is valid and writable.
            unsafe {
                *out_len = 0;
            }
            return std::ptr::null();
        }

        // SAFETY: Caller guarantees `input_ptr` is valid for reads of `input_len` bytes.
        let Some(input_slice) = (unsafe { read_byte_slice(input_ptr, input_len) }) else {
            unsafe {
                *out_len = 0;
            }
            return std::ptr::null();
        };
        match media::resizer::resize_image_bytes(input_slice, max_dim, quality) {
            // SAFETY: `out_len` was checked non-null and caller guarantees it is valid and writable.
            Ok(out_bytes) => unsafe { take_scratch_output(out_bytes, out_len) },
            Err(_) => {
                // SAFETY: `out_len` was checked non-null and caller guarantees it is valid and writable.
                unsafe {
                    *out_len = 0;
                }
                std::ptr::null()
            }
        }
    })
}

/// Converts an image to a Telegram-compliant WebP sticker in-memory.
/// Returns pointer to WebP bytes stored in thread-local scratch buffer, or null on error.
///
/// # Safety
/// - `input_ptr` must be valid for reads of `input_len` bytes.
/// - `out_len` must be a valid, writable pointer to `usize`.
#[no_mangle]
pub unsafe extern "C" fn fast_image_to_sticker(
    input_ptr: *const u8,
    input_len: usize,
    pad_to_square: u8,
    out_len: *mut usize,
) -> *const u8 {
    ffi_catch_ptr(out_len, false, || {
        if out_len.is_null() {
            return std::ptr::null();
        }
        if input_ptr.is_null() || input_len == 0 {
            // SAFETY: `out_len` was checked non-null and caller guarantees it is valid and writable.
            unsafe {
                *out_len = 0;
            }
            return std::ptr::null();
        }

        // SAFETY: Caller guarantees `input_ptr` is valid for reads of `input_len` bytes.
        let Some(input_slice) = (unsafe { read_byte_slice(input_ptr, input_len) }) else {
            unsafe {
                *out_len = 0;
            }
            return std::ptr::null();
        };
        match media::animation::create_sticker_bytes(input_slice, pad_to_square != 0) {
            // SAFETY: `out_len` was checked non-null and caller guarantees it is valid and writable.
            Ok(out_bytes) => unsafe { take_scratch_output(out_bytes, out_len) },
            Err(_) => {
                // SAFETY: `out_len` was checked non-null and caller guarantees it is valid and writable.
                unsafe {
                    *out_len = 0;
                }
                std::ptr::null()
            }
        }
    })
}

/// Creates an animated GIF slideshow from a single contiguous length-prefixed buffer:
/// `[u32 count, (u32 len, bytes[len])...]` (little-endian).
/// Eliminates GC-movable pointer-of-pointers hazards across JS FFI.
///
/// # Safety
/// - `packed_ptr` must be valid for reads of `packed_len` bytes.
/// - `out_len` must be a valid, aligned, writable pointer to `usize`.
#[no_mangle]
pub unsafe extern "C" fn fast_images_to_gif_packed(
    packed_ptr: *const u8,
    packed_len: usize,
    frame_delay_ms: u32,
    max_dim: u32,
    out_len: *mut usize,
) -> *const u8 {
    ffi_catch_ptr(out_len, false, || {
        // SAFETY: Caller guarantees `packed_ptr` is valid for reads of `packed_len` bytes.
        let Some(packed) = (unsafe { read_byte_slice(packed_ptr, packed_len) }) else {
            unsafe {
                *out_len = 0;
            }
            return std::ptr::null();
        };
        let Some(slices) = unpack_length_prefixed_buffers(packed) else {
            unsafe {
                *out_len = 0;
            }
            return std::ptr::null();
        };
        if slices.len() < 2 {
            unsafe {
                *out_len = 0;
            }
            return std::ptr::null();
        }
        match media::animation::create_gif_slideshow(&slices, frame_delay_ms, max_dim) {
            Ok(out_bytes) => unsafe { take_scratch_output(out_bytes, out_len) },
            Err(_) => {
                unsafe {
                    *out_len = 0;
                }
                std::ptr::null()
            }
        }
    })
}

/// Creates an animated GIF collage (2..=9 images) from a single contiguous length-prefixed buffer:
/// `[u32 count, (u32 len, bytes[len])...]` (little-endian).
/// Eliminates GC-movable pointer-of-pointers hazards across JS FFI.
///
/// # Safety
/// - `packed_ptr` must be valid for reads of `packed_len` bytes.
/// - `layout_ptr` must be valid for reads of `layout_len` bytes when `layout_len > 0`.
/// - `out_len` must be a valid, aligned, writable pointer to `usize`.
#[no_mangle]
pub unsafe extern "C" fn fast_collage_to_gif_packed(
    packed_ptr: *const u8,
    packed_len: usize,
    frame_delay_ms: u32,
    layout_ptr: *const u8,
    layout_len: usize,
    out_len: *mut usize,
) -> *const u8 {
    ffi_catch_ptr(out_len, false, || {
        // SAFETY: Caller guarantees `packed_ptr` is valid for reads of `packed_len` bytes.
        let Some(packed) = (unsafe { read_byte_slice(packed_ptr, packed_len) }) else {
            unsafe {
                *out_len = 0;
            }
            return std::ptr::null();
        };
        let Some(slices) = unpack_length_prefixed_buffers(packed) else {
            unsafe {
                *out_len = 0;
            }
            return std::ptr::null();
        };
        if !(2..=9).contains(&slices.len()) {
            unsafe {
                *out_len = 0;
            }
            return std::ptr::null();
        }
        let layout_str = match unsafe { read_utf8_arg(layout_ptr, layout_len) } {
            Some(s) if !s.is_empty() => s,
            _ => "spotlight",
        };
        match media::animation::create_gif_collage(&slices, frame_delay_ms, layout_str) {
            Ok(out_bytes) => unsafe { take_scratch_output(out_bytes, out_len) },
            Err(_) => {
                unsafe {
                    *out_len = 0;
                }
                std::ptr::null()
            }
        }
    })
}

/// Creates an animated GIF slideshow from multiple in-memory image byte slices (legacy ABI).
/// Prefer `fast_images_to_gif_packed` for GC-safe FFI callers.
///
/// # Safety
/// - `input_ptrs` and `input_lens` must point to valid, aligned arrays of `count` elements.
/// - `out_len` must be a valid, aligned, writable pointer to `usize`.
#[no_mangle]
pub unsafe extern "C" fn fast_images_to_gif(
    input_ptrs: *const *const u8,
    input_lens: *const usize,
    count: usize,
    frame_delay_ms: u32,
    max_dim: u32,
    out_len: *mut usize,
) -> *const u8 {
    ffi_catch_ptr(out_len, false, || {
        const MAX_LEGACY_GIF_COUNT: usize = 64;
        let max_count = MAX_LEGACY_GIF_COUNT;
        if input_ptrs.is_null()
            || input_lens.is_null()
            || !(input_ptrs as usize).is_multiple_of(std::mem::align_of::<*const u8>())
            || !(input_lens as usize).is_multiple_of(std::mem::align_of::<usize>())
            || count < 2
            || count > max_count
        {
            unsafe {
                *out_len = 0;
            }
            return std::ptr::null();
        }

        // SAFETY: `input_ptrs` and `input_lens` are non-null, aligned, and `count * size_of <= isize::MAX`.
        let ptrs = unsafe { std::slice::from_raw_parts(input_ptrs, count) };
        let lens = unsafe { std::slice::from_raw_parts(input_lens, count) };
        let mut slices = Vec::with_capacity(count);

        for i in 0..count {
            let Some(slice) = (unsafe { read_byte_slice(ptrs[i], lens[i]) }) else {
                continue;
            };
            if !slice.is_empty() {
                slices.push(slice);
            }
        }

        if slices.len() < 2 {
            unsafe {
                *out_len = 0;
            }
            return std::ptr::null();
        }

        match media::animation::create_gif_slideshow(&slices, frame_delay_ms, max_dim) {
            Ok(out_bytes) => unsafe { take_scratch_output(out_bytes, out_len) },
            Err(_) => {
                unsafe {
                    *out_len = 0;
                }
                std::ptr::null()
            }
        }
    })
}

/// Creates an animated GIF collage from 2 to 9 in-memory image byte slices (legacy ABI).
/// Prefer `fast_collage_to_gif_packed` for GC-safe FFI callers.
///
/// # Safety
/// - `input_ptrs` and `input_lens` must point to valid, aligned arrays of `count` elements.
/// - `out_len` must be a valid, aligned, writable pointer to `usize`.
#[no_mangle]
pub unsafe extern "C" fn fast_collage_to_gif(
    input_ptrs: *const *const u8,
    input_lens: *const usize,
    count: usize,
    frame_delay_ms: u32,
    layout_ptr: *const u8,
    layout_len: usize,
    out_len: *mut usize,
) -> *const u8 {
    ffi_catch_ptr(out_len, false, || {
        if input_ptrs.is_null()
            || input_lens.is_null()
            || !(input_ptrs as usize).is_multiple_of(std::mem::align_of::<*const u8>())
            || !(input_lens as usize).is_multiple_of(std::mem::align_of::<usize>())
            || !(2..=9).contains(&count)
        {
            unsafe {
                *out_len = 0;
            }
            return std::ptr::null();
        }

        let layout_str = match unsafe { read_utf8_arg(layout_ptr, layout_len) } {
            Some(s) if !s.is_empty() => s,
            _ => "spotlight",
        };

        // SAFETY: `input_ptrs` and `input_lens` are non-null, aligned, and `count <= 9`.
        let ptrs = unsafe { std::slice::from_raw_parts(input_ptrs, count) };
        let lens = unsafe { std::slice::from_raw_parts(input_lens, count) };
        let mut slices = Vec::with_capacity(count);

        for i in 0..count {
            let Some(slice) = (unsafe { read_byte_slice(ptrs[i], lens[i]) }) else {
                continue;
            };
            if !slice.is_empty() {
                slices.push(slice);
            }
        }

        if !(2..=9).contains(&slices.len()) {
            unsafe {
                *out_len = 0;
            }
            return std::ptr::null();
        }

        match media::animation::create_gif_collage(&slices, frame_delay_ms, layout_str) {
            Ok(out_bytes) => unsafe { take_scratch_output(out_bytes, out_len) },
            Err(_) => {
                unsafe {
                    *out_len = 0;
                }
                std::ptr::null()
            }
        }
    })
}

/// Redacts sensitive secrets (API keys, bot tokens, private keys, config credentials)
/// in-process using single-pass regex matching.
///
/// # Safety
/// - `input_ptr` must be valid for reads of `input_len` bytes.
/// - `out_len` must be a valid, writable pointer to `usize`.
#[no_mangle]
pub unsafe extern "C" fn fast_redact_secrets(
    input_ptr: *const u8,
    input_len: usize,
    out_len: *mut usize,
) -> *const u8 {
    // Fail closed (`fallback_unchanged = false`): on panic or invalid input, return null + *out_len = 0
    // so the TS caller falls back to JS redaction instead of treating the input as clean.
    ffi_catch_ptr(out_len, false, || {
        if out_len.is_null() {
            return std::ptr::null();
        }
        if input_ptr.is_null() || input_len == 0 {
            // SAFETY: `out_len` was checked non-null and caller guarantees it is valid and writable.
            unsafe {
                *out_len = 0;
            }
            return std::ptr::null();
        }

        // SAFETY: Caller guarantees `input_ptr` is valid for reads of `input_len` bytes.
        let Some(input_slice) = (unsafe { read_byte_slice(input_ptr, input_len) }) else {
            // SAFETY: `out_len` was checked non-null and caller guarantees it is valid and writable.
            unsafe {
                *out_len = 0;
            }
            return std::ptr::null();
        };
        let Ok(input_str) = std::str::from_utf8(input_slice) else {
            // SAFETY: `out_len` was checked non-null and caller guarantees it is valid and writable.
            unsafe {
                *out_len = 0;
            }
            return std::ptr::null();
        };

        match redactor::redact_secrets(input_str) {
            // SAFETY: `out_len` was checked non-null and caller guarantees it is valid and writable.
            Cow::Borrowed(_) => unsafe { write_unchanged_output(out_len) },
            // SAFETY: `out_len` was checked non-null and caller guarantees it is valid and writable.
            Cow::Owned(redacted) => unsafe { take_scratch_output(redacted.into_bytes(), out_len) },
        }
    })
}

/// Probes Ogg Opus header and extracts duration in seconds directly from memory.
/// Returns duration in seconds (> 0.0), or -1.0 if not Ogg Opus or invalid.
///
/// # Safety
/// - `input_ptr` must be valid for reads of `input_len` bytes.
#[no_mangle]
pub unsafe extern "C" fn fast_probe_ogg_opus_duration(
    input_ptr: *const u8,
    input_len: usize,
) -> f64 {
    std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        if input_ptr.is_null() || input_len == 0 {
            return -1.0;
        }
        // SAFETY: Caller guarantees `input_ptr` is valid for reads of `input_len` bytes.
        let Some(input_slice) = (unsafe { read_byte_slice(input_ptr, input_len) }) else {
            return -1.0;
        };
        media::opus::probe_ogg_opus_duration(input_slice).unwrap_or(-1.0)
    }))
    .unwrap_or(-1.0)
}

/// Decrypts a JioSaavn encrypted media URL string and returns the direct 320kbps CDN URL.
///
/// # Safety
/// - `input_ptr` must be valid for reads of `input_len` bytes.
/// - `out_len` must be a valid, writable pointer to `usize`.
#[no_mangle]
pub unsafe extern "C" fn fast_decrypt_jiosaavn(
    input_ptr: *const u8,
    input_len: usize,
    out_len: *mut usize,
) -> *const u8 {
    ffi_catch_ptr(out_len, false, || {
        if out_len.is_null() {
            return std::ptr::null();
        }
        if input_ptr.is_null() || input_len == 0 {
            // SAFETY: `out_len` was checked non-null and caller guarantees it is valid and writable.
            unsafe {
                *out_len = 0;
            }
            return std::ptr::null();
        }
        // SAFETY: Caller guarantees `input_ptr` is valid for reads of `input_len` bytes.
        let Some(input_slice) = (unsafe { read_byte_slice(input_ptr, input_len) }) else {
            unsafe {
                *out_len = 0;
            }
            return std::ptr::null();
        };
        let Ok(input_str) = std::str::from_utf8(input_slice) else {
            // SAFETY: `out_len` was checked non-null and caller guarantees it is valid and writable.
            unsafe {
                *out_len = 0;
            }
            return std::ptr::null();
        };
        match scrapers::jiosaavn::decrypt_media_url(input_str) {
            // SAFETY: `out_len` was checked non-null and caller guarantees it is valid and writable.
            Some(url) => unsafe { take_scratch_output(url.into_bytes(), out_len) },
            None => {
                // SAFETY: `out_len` was checked non-null and caller guarantees it is valid and writable.
                unsafe {
                    *out_len = 0;
                }
                std::ptr::null()
            }
        }
    })
}

/// Executes a GIF/animation edit or coordinate-grid inspection from a JSON spec.
/// Returns a pointer to the UTF-8 JSON `GifEditResult` stored in thread-local scratch memory.
///
/// # Safety
///
/// - `spec_ptr` must be valid for reads of `spec_len` bytes when `spec_len > 0`.
/// - `out_len` must be a valid, writable pointer to a `usize` location.
/// - The returned pointer references thread-local memory valid until the next FFI call on the same thread.
#[no_mangle]
pub unsafe extern "C" fn fast_edit_gif_json(
    spec_ptr: *const u8,
    spec_len: usize,
    out_len: *mut usize,
) -> *const u8 {
    ffi_catch_ptr(out_len, false, || {
        if out_len.is_null() {
            return std::ptr::null();
        }
        let result_json = if spec_ptr.is_null() || spec_len == 0 {
            media::gif_editor::execute_gif_edit_json("")
        } else {
            // SAFETY: Caller guarantees `spec_ptr` is valid for reads of `spec_len` bytes.
            let Some(spec_slice) = (unsafe { read_byte_slice(spec_ptr, spec_len) }) else {
                unsafe {
                    *out_len = 0;
                }
                return std::ptr::null();
            };
            match std::str::from_utf8(spec_slice) {
                Ok(spec_str) => media::gif_editor::execute_gif_edit_json(spec_str),
                Err(_) => r#"{"ok":false,"width":0,"height":0,"frame_count":0,"duration_ms":0,"bytes":0,"error":"spec is not valid UTF-8"}"#.to_string(),
            }
        };
        // SAFETY: `out_len` was checked non-null and caller guarantees it is valid and writable.
        unsafe { take_scratch_output(result_json.into_bytes(), out_len) }
    })
}

// ============================================================================
// Telegram Formatter Pipeline FFI (Zero-ReDoS, Native UTF-8, Panic-Safe)
// ============================================================================

#[inline]
unsafe fn read_utf8_arg<'a>(ptr: *const u8, len: usize) -> Option<&'a str> {
    // SAFETY: Caller guarantees `ptr` is valid for reads of `len` bytes when `len > 0`.
    let slice = unsafe { read_byte_slice(ptr, len) }?;
    std::str::from_utf8(slice).ok()
}

#[inline]
unsafe fn write_string_or_unchanged(input: &str, output: String, out_len: *mut usize) -> *const u8 {
    if output == input {
        // SAFETY: Caller guarantees `out_len` is valid and writable.
        return unsafe { write_unchanged_output(out_len) };
    }
    // SAFETY: Caller guarantees `out_len` is valid and writable.
    unsafe { take_scratch_output(output.into_bytes(), out_len) }
}

/// # Safety
/// Caller must ensure `input_ptr` is valid for `input_len` bytes (or null when 0) and `out_len` is writable.
#[no_mangle]
pub unsafe extern "C" fn fast_md_to_telegram_html(
    input_ptr: *const u8,
    input_len: usize,
    is_fa: u8,
    out_len: *mut usize,
) -> *const u8 {
    ffi_catch_ptr(out_len, true, || {
        if out_len.is_null() {
            return std::ptr::null();
        }
        let Some(input) = (unsafe { read_utf8_arg(input_ptr, input_len) }) else {
            return unsafe { write_unchanged_output(out_len) };
        };
        let out = formatter::rich_markdown::md_to_telegram_html(input, is_fa != 0);
        unsafe { write_string_or_unchanged(input, out, out_len) }
    })
}

/// # Safety
/// Caller must ensure pointers/lengths are valid and `out_len` is writable.
#[no_mangle]
pub unsafe extern "C" fn fast_format_smart_telegram_rich_markdown(
    input_ptr: *const u8,
    input_len: usize,
    is_fa: u8,
    opts_ptr: *const u8,
    opts_len: usize,
    out_len: *mut usize,
) -> *const u8 {
    ffi_catch_ptr(out_len, true, || {
        if out_len.is_null() {
            return std::ptr::null();
        }
        let Some(input) = (unsafe { read_utf8_arg(input_ptr, input_len) }) else {
            return unsafe { write_unchanged_output(out_len) };
        };
        let opts = if opts_ptr.is_null() || opts_len == 0 {
            None
        } else {
            unsafe { read_utf8_arg(opts_ptr, opts_len) }
        };
        let out =
            formatter::rich_markdown::format_smart_telegram_rich_markdown(input, is_fa != 0, opts);
        unsafe { write_string_or_unchanged(input, out, out_len) }
    })
}

/// # Safety
/// Caller must ensure pointers/lengths are valid and `out_len` is writable.
#[no_mangle]
pub unsafe extern "C" fn fast_format_smart_telegram_message(
    input_ptr: *const u8,
    input_len: usize,
    is_fa: u8,
    opts_ptr: *const u8,
    opts_len: usize,
    out_len: *mut usize,
) -> *const u8 {
    ffi_catch_ptr(out_len, true, || {
        if out_len.is_null() {
            return std::ptr::null();
        }
        let Some(input) = (unsafe { read_utf8_arg(input_ptr, input_len) }) else {
            return unsafe { write_unchanged_output(out_len) };
        };
        let opts = if opts_ptr.is_null() || opts_len == 0 {
            None
        } else {
            unsafe { read_utf8_arg(opts_ptr, opts_len) }
        };
        let out = formatter::rich_markdown::format_smart_telegram_message_with_options(
            input,
            is_fa != 0,
            opts,
        );
        unsafe { write_string_or_unchanged(input, out, out_len) }
    })
}

/// # Safety
/// Caller must ensure pointers/lengths are valid and `out_len` is writable.
#[no_mangle]
pub unsafe extern "C" fn fast_split_telegram_html(
    input_ptr: *const u8,
    input_len: usize,
    max_len: usize,
    out_len: *mut usize,
) -> *const u8 {
    ffi_catch_ptr(out_len, false, || {
        if out_len.is_null() {
            return std::ptr::null();
        }
        let Some(input) = (unsafe { read_utf8_arg(input_ptr, input_len) }) else {
            unsafe { *out_len = 0 };
            return std::ptr::null();
        };
        let chunks = formatter::splitter::split_telegram_html(input, max_len);
        match serde_json::to_vec(&chunks) {
            Ok(bytes) => unsafe { take_scratch_output(bytes, out_len) },
            Err(_) => {
                unsafe { *out_len = 0 };
                std::ptr::null()
            }
        }
    })
}

/// # Safety
/// Caller must ensure pointers/lengths are valid and `out_len` is writable.
#[no_mangle]
pub unsafe extern "C" fn fast_split_message(
    input_ptr: *const u8,
    input_len: usize,
    out_len: *mut usize,
) -> *const u8 {
    ffi_catch_ptr(out_len, false, || {
        if out_len.is_null() {
            return std::ptr::null();
        }
        let Some(input) = (unsafe { read_utf8_arg(input_ptr, input_len) }) else {
            unsafe { *out_len = 0 };
            return std::ptr::null();
        };
        let chunks = formatter::splitter::split_message(input);
        match serde_json::to_vec(&chunks) {
            Ok(bytes) => unsafe { take_scratch_output(bytes, out_len) },
            Err(_) => {
                unsafe { *out_len = 0 };
                std::ptr::null()
            }
        }
    })
}

/// # Safety
/// Caller must ensure pointers/lengths are valid and `out_len` is writable.
#[no_mangle]
pub unsafe extern "C" fn fast_sanitize_markdown_links(
    input_ptr: *const u8,
    input_len: usize,
    out_len: *mut usize,
) -> *const u8 {
    ffi_catch_ptr(out_len, true, || {
        if out_len.is_null() {
            return std::ptr::null();
        }
        let Some(input) = (unsafe { read_utf8_arg(input_ptr, input_len) }) else {
            return unsafe { write_unchanged_output(out_len) };
        };
        let out = formatter::url::sanitize_markdown_links(input);
        unsafe { write_string_or_unchanged(input, out, out_len) }
    })
}

/// # Safety
/// Caller must ensure pointers/lengths are valid and `out_len` is writable.
#[no_mangle]
pub unsafe extern "C" fn fast_strip_markdown_link_urls(
    input_ptr: *const u8,
    input_len: usize,
    out_len: *mut usize,
) -> *const u8 {
    ffi_catch_ptr(out_len, true, || {
        if out_len.is_null() {
            return std::ptr::null();
        }
        let Some(input) = (unsafe { read_utf8_arg(input_ptr, input_len) }) else {
            return unsafe { write_unchanged_output(out_len) };
        };
        let out = formatter::url::strip_markdown_link_urls(input);
        unsafe { write_string_or_unchanged(input, out, out_len) }
    })
}

/// # Safety
/// Caller must ensure pointers/lengths are valid and `out_len` is writable.
#[no_mangle]
pub unsafe extern "C" fn fast_sanitize_native_copy_buttons(
    input_ptr: *const u8,
    input_len: usize,
    out_len: *mut usize,
) -> *const u8 {
    ffi_catch_ptr(out_len, true, || {
        if out_len.is_null() {
            return std::ptr::null();
        }
        let Some(input) = (unsafe { read_utf8_arg(input_ptr, input_len) }) else {
            return unsafe { write_unchanged_output(out_len) };
        };
        let out = formatter::url::sanitize_native_copy_buttons(input);
        unsafe { write_string_or_unchanged(input, out, out_len) }
    })
}

/// # Safety
/// Caller must ensure pointers/lengths are valid and `out_len` is writable.
#[no_mangle]
pub unsafe extern "C" fn fast_sanitize_button_url(
    input_ptr: *const u8,
    input_len: usize,
    out_len: *mut usize,
) -> *const u8 {
    ffi_catch_ptr(out_len, false, || {
        if out_len.is_null() {
            return std::ptr::null();
        }
        let Some(input) = (unsafe { read_utf8_arg(input_ptr, input_len) }) else {
            unsafe { *out_len = 0 };
            return std::ptr::null();
        };
        match formatter::url::sanitize_button_url(input) {
            Some(url) => unsafe { take_scratch_output(url.into_bytes(), out_len) },
            None => {
                unsafe { *out_len = 0 };
                std::ptr::null()
            }
        }
    })
}

/// # Safety
/// Caller must ensure pointers/lengths are valid and `out_len` is writable.
#[no_mangle]
pub unsafe extern "C" fn fast_detect_code_language(
    code_ptr: *const u8,
    code_len: usize,
    lang_ptr: *const u8,
    lang_len: usize,
    is_fa: u8,
    out_len: *mut usize,
) -> *const u8 {
    ffi_catch_ptr(out_len, false, || {
        if out_len.is_null() {
            return std::ptr::null();
        }
        let Some(code) = (unsafe { read_utf8_arg(code_ptr, code_len) }) else {
            unsafe { *out_len = 0 };
            return std::ptr::null();
        };
        let declared = if lang_ptr.is_null() || lang_len == 0 {
            None
        } else {
            unsafe { read_utf8_arg(lang_ptr, lang_len) }
        };
        let info = formatter::code_parser::detect_code_language_and_label_for_locale(
            code,
            declared,
            is_fa != 0,
        );
        match serde_json::to_vec(&info) {
            Ok(bytes) => unsafe { take_scratch_output(bytes, out_len) },
            Err(_) => {
                unsafe { *out_len = 0 };
                std::ptr::null()
            }
        }
    })
}

/// # Safety
/// Caller must ensure pointers/lengths are valid and `out_len` is writable.
#[no_mangle]
pub unsafe extern "C" fn fast_inject_rich_code_copy_buttons(
    input_ptr: *const u8,
    input_len: usize,
    is_fa: u8,
    out_len: *mut usize,
) -> *const u8 {
    ffi_catch_ptr(out_len, true, || {
        if out_len.is_null() {
            return std::ptr::null();
        }
        let Some(input) = (unsafe { read_utf8_arg(input_ptr, input_len) }) else {
            return unsafe { write_unchanged_output(out_len) };
        };
        let out = formatter::code_parser::inject_rich_code_copy_buttons(input, is_fa != 0);
        unsafe { write_string_or_unchanged(input, out, out_len) }
    })
}

/// # Safety
/// Caller must ensure pointers/lengths are valid and `out_len` is writable.
#[no_mangle]
pub unsafe extern "C" fn fast_extract_rich_buttons(
    input_ptr: *const u8,
    input_len: usize,
    is_fa: u8,
    out_len: *mut usize,
) -> *const u8 {
    ffi_catch_ptr(out_len, false, || {
        if out_len.is_null() {
            return std::ptr::null();
        }
        let Some(input) = (unsafe { read_utf8_arg(input_ptr, input_len) }) else {
            unsafe { *out_len = 0 };
            return std::ptr::null();
        };
        let result = formatter::code_parser::extract_rich_and_copy_buttons_as_inline_keyboard_with_url_sanitizer(
            input,
            is_fa != 0,
            formatter::url::sanitize_button_url,
        );
        match serde_json::to_vec(&result) {
            Ok(bytes) => unsafe { take_scratch_output(bytes, out_len) },
            Err(_) => {
                unsafe { *out_len = 0 };
                std::ptr::null()
            }
        }
    })
}

/// # Safety
/// Caller must ensure pointers/lengths are valid and `out_len` is writable.
#[no_mangle]
pub unsafe extern "C" fn fast_enforce_rtl_persian_lines(
    input_ptr: *const u8,
    input_len: usize,
    is_fa: u8,
    out_len: *mut usize,
) -> *const u8 {
    ffi_catch_ptr(out_len, true, || {
        if out_len.is_null() {
            return std::ptr::null();
        }
        let Some(input) = (unsafe { read_utf8_arg(input_ptr, input_len) }) else {
            return unsafe { write_unchanged_output(out_len) };
        };
        let out = formatter::persian::enforce_rtl_persian_lines(input, is_fa != 0);
        unsafe { write_string_or_unchanged(input, out, out_len) }
    })
}

/// # Safety
/// Caller must ensure pointers/lengths are valid and `out_len` is writable.
#[no_mangle]
pub unsafe extern "C" fn fast_scrub_leaked_internals(
    input_ptr: *const u8,
    input_len: usize,
    out_len: *mut usize,
) -> *const u8 {
    ffi_catch_ptr(out_len, true, || {
        if out_len.is_null() {
            return std::ptr::null();
        }
        let Some(input) = (unsafe { read_utf8_arg(input_ptr, input_len) }) else {
            return unsafe { write_unchanged_output(out_len) };
        };
        let out = formatter::sanitizer::scrub_leaked_internals(input);
        unsafe { write_string_or_unchanged(input, out, out_len) }
    })
}

/// # Safety
/// Caller must ensure pointers/lengths are valid and `out_len` is writable.
#[no_mangle]
pub unsafe extern "C" fn fast_strip_speaker_prefixes(
    input_ptr: *const u8,
    input_len: usize,
    out_len: *mut usize,
) -> *const u8 {
    ffi_catch_ptr(out_len, true, || {
        if out_len.is_null() {
            return std::ptr::null();
        }
        let Some(input) = (unsafe { read_utf8_arg(input_ptr, input_len) }) else {
            return unsafe { write_unchanged_output(out_len) };
        };
        let out = formatter::sanitizer::strip_speaker_prefixes(input);
        unsafe { write_string_or_unchanged(input, out, out_len) }
    })
}

/// # Safety
/// Caller must ensure `input_ptr` is valid for `input_len` bytes.
#[no_mangle]
pub unsafe extern "C" fn fast_is_valid_public_http_hostname(
    input_ptr: *const u8,
    input_len: usize,
) -> u8 {
    std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        let Some(input) = (unsafe { read_utf8_arg(input_ptr, input_len) }) else {
            return 0;
        };
        u8::from(formatter::url::is_valid_public_http_hostname(input))
    }))
    .unwrap_or(0)
}

/// # Safety
/// Caller must ensure `input_ptr` is valid for `input_len` bytes.
#[no_mangle]
pub unsafe extern "C" fn fast_is_likely_image_url(input_ptr: *const u8, input_len: usize) -> u8 {
    std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        let Some(input) = (unsafe { read_utf8_arg(input_ptr, input_len) }) else {
            return 0;
        };
        u8::from(formatter::url::is_likely_image_url(input))
    }))
    .unwrap_or(0)
}

/// # Safety
/// Caller must ensure pointers/lengths are valid and `out_len` is writable.
#[no_mangle]
pub unsafe extern "C" fn fast_sanitize_url(
    input_ptr: *const u8,
    input_len: usize,
    out_len: *mut usize,
) -> *const u8 {
    ffi_catch_ptr(out_len, false, || {
        if out_len.is_null() {
            return std::ptr::null();
        }
        let Some(input) = (unsafe { read_utf8_arg(input_ptr, input_len) }) else {
            unsafe { *out_len = 0 };
            return std::ptr::null();
        };
        match formatter::url::sanitize_url(input) {
            Some(url) => unsafe { take_scratch_output(url.into_bytes(), out_len) },
            None => {
                unsafe { *out_len = 0 };
                std::ptr::null()
            }
        }
    })
}

/// # Safety
/// Caller must ensure pointers/lengths are valid and `out_len` is writable.
#[no_mangle]
pub unsafe extern "C" fn fast_read_tag_attr(
    attrs_ptr: *const u8,
    attrs_len: usize,
    name_ptr: *const u8,
    name_len: usize,
    out_len: *mut usize,
) -> *const u8 {
    ffi_catch_ptr(out_len, false, || {
        if out_len.is_null() {
            return std::ptr::null();
        }
        let Some(attrs) = (unsafe { read_utf8_arg(attrs_ptr, attrs_len) }) else {
            unsafe { *out_len = 0 };
            return std::ptr::null();
        };
        let Some(name) = (unsafe { read_utf8_arg(name_ptr, name_len) }) else {
            unsafe { *out_len = 0 };
            return std::ptr::null();
        };
        match formatter::url::read_tag_attr(attrs, name) {
            Some(val) => unsafe { take_scratch_output(val.into_bytes(), out_len) },
            None => {
                unsafe { *out_len = 0 };
                std::ptr::null()
            }
        }
    })
}

/// # Safety
/// Caller must ensure pointers/lengths are valid and `out_len` is writable.
#[no_mangle]
pub unsafe extern "C" fn fast_strip_rich_buttons(
    input_ptr: *const u8,
    input_len: usize,
    out_len: *mut usize,
) -> *const u8 {
    ffi_catch_ptr(out_len, true, || {
        if out_len.is_null() {
            return std::ptr::null();
        }
        let Some(input) = (unsafe { read_utf8_arg(input_ptr, input_len) }) else {
            return unsafe { write_unchanged_output(out_len) };
        };
        let out = formatter::url::strip_rich_buttons(input);
        unsafe { write_string_or_unchanged(input, out, out_len) }
    })
}

/// # Safety
/// Caller must ensure pointers/lengths are valid and `out_len` is writable.
#[no_mangle]
pub unsafe extern "C" fn fast_format_as_expandable_quote(
    input_ptr: *const u8,
    input_len: usize,
    out_len: *mut usize,
) -> *const u8 {
    ffi_catch_ptr(out_len, true, || {
        if out_len.is_null() {
            return std::ptr::null();
        }
        let Some(input) = (unsafe { read_utf8_arg(input_ptr, input_len) }) else {
            return unsafe { write_unchanged_output(out_len) };
        };
        let out = formatter::rich_markdown::format_as_expandable_quote(input);
        unsafe { write_string_or_unchanged(input, out, out_len) }
    })
}

/// # Safety
/// Caller must ensure pointers/lengths are valid and `out_len` is writable.
#[no_mangle]
pub unsafe extern "C" fn fast_format_conditional_expandable_quote(
    input_ptr: *const u8,
    input_len: usize,
    min_len: usize,
    out_len: *mut usize,
) -> *const u8 {
    ffi_catch_ptr(out_len, true, || {
        if out_len.is_null() {
            return std::ptr::null();
        }
        let Some(input) = (unsafe { read_utf8_arg(input_ptr, input_len) }) else {
            return unsafe { write_unchanged_output(out_len) };
        };
        let out = formatter::rich_markdown::format_conditional_expandable_quote(input, min_len);
        unsafe { write_string_or_unchanged(input, out, out_len) }
    })
}

/// # Safety
/// Caller must ensure pointers/lengths are valid and `out_len` is writable.
#[no_mangle]
pub unsafe extern "C" fn fast_preserve_rich_markdown_line_breaks(
    input_ptr: *const u8,
    input_len: usize,
    out_len: *mut usize,
) -> *const u8 {
    ffi_catch_ptr(out_len, true, || {
        if out_len.is_null() {
            return std::ptr::null();
        }
        let Some(input) = (unsafe { read_utf8_arg(input_ptr, input_len) }) else {
            return unsafe { write_unchanged_output(out_len) };
        };
        let out = formatter::rich_markdown::preserve_rich_markdown_line_breaks(input);
        unsafe { write_string_or_unchanged(input, out, out_len) }
    })
}

/// # Safety
/// Caller must ensure pointers/lengths are valid and `out_len` is writable.
#[no_mangle]
pub unsafe extern "C" fn fast_format_markdown_table_to_monospace_html(
    input_ptr: *const u8,
    input_len: usize,
    out_len: *mut usize,
) -> *const u8 {
    ffi_catch_ptr(out_len, true, || {
        if out_len.is_null() {
            return std::ptr::null();
        }
        let Some(input) = (unsafe { read_utf8_arg(input_ptr, input_len) }) else {
            return unsafe { write_unchanged_output(out_len) };
        };
        let out = formatter::rich_markdown::format_markdown_table_to_monospace_html(input);
        unsafe { write_string_or_unchanged(input, out, out_len) }
    })
}

/// # Safety
/// Caller must ensure `input_ptr` is valid for `input_len` bytes.
#[no_mangle]
pub unsafe extern "C" fn fast_is_standalone_shell_command(
    input_ptr: *const u8,
    input_len: usize,
) -> u8 {
    std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        let Some(input) = (unsafe { read_utf8_arg(input_ptr, input_len) }) else {
            return 0;
        };
        u8::from(formatter::code_parser::is_standalone_shell_command(input))
    }))
    .unwrap_or(0)
}

/// # Safety
/// Caller must ensure pointers/lengths are valid and `out_len` is writable.
#[no_mangle]
pub unsafe extern "C" fn fast_strip_shell_prompts(
    input_ptr: *const u8,
    input_len: usize,
    out_len: *mut usize,
) -> *const u8 {
    ffi_catch_ptr(out_len, true, || {
        if out_len.is_null() {
            return std::ptr::null();
        }
        let Some(input) = (unsafe { read_utf8_arg(input_ptr, input_len) }) else {
            return unsafe { write_unchanged_output(out_len) };
        };
        let out = formatter::code_parser::strip_shell_prompts(input);
        unsafe { write_string_or_unchanged(input, out, out_len) }
    })
}

/// # Safety
/// Caller must ensure pointers/lengths are valid and `out_len` is writable.
#[no_mangle]
pub unsafe extern "C" fn fast_extract_code_and_command_copy_items(
    input_ptr: *const u8,
    input_len: usize,
    is_fa: u8,
    out_len: *mut usize,
) -> *const u8 {
    ffi_catch_ptr(out_len, false, || {
        if out_len.is_null() {
            return std::ptr::null();
        }
        let Some(input) = (unsafe { read_utf8_arg(input_ptr, input_len) }) else {
            unsafe { *out_len = 0 };
            return std::ptr::null();
        };
        let items = formatter::code_parser::extract_code_and_command_copy_items(input, is_fa != 0);
        match serde_json::to_vec(&items) {
            Ok(bytes) => unsafe { take_scratch_output(bytes, out_len) },
            Err(_) => {
                unsafe { *out_len = 0 };
                std::ptr::null()
            }
        }
    })
}

// ============================================================================
// Telegram Quote & RichText Parser FFI (UTF-16 Entity Slicing + JSON Codec)
// ============================================================================

/// # Safety
/// Caller must ensure `input_ptr` is valid for `input_len` bytes (or null when 0) and `out_len` is writable.
#[no_mangle]
pub unsafe extern "C" fn fast_extract_rich_text_to_markdown(
    input_ptr: *const u8,
    input_len: usize,
    out_len: *mut usize,
) -> *const u8 {
    ffi_catch_ptr(out_len, false, || {
        let Some(input) = (unsafe { read_utf8_arg(input_ptr, input_len) }) else {
            // SAFETY: `ffi_catch_ptr` verified `out_len` is non-null and aligned.
            unsafe { *out_len = 0 };
            return std::ptr::null();
        };
        let Ok(val) = serde_json::from_str::<serde_json::Value>(input) else {
            // SAFETY: `ffi_catch_ptr` verified `out_len` is non-null and aligned.
            unsafe { *out_len = 0 };
            return std::ptr::null();
        };
        let out = quote_parser::extract_rich_text_to_markdown(&val);
        // SAFETY: `ffi_catch_ptr` verified `out_len` is non-null and aligned.
        unsafe { take_scratch_output(out.into_bytes(), out_len) }
    })
}

/// # Safety
/// Caller must ensure pointers/lengths are valid (or null when 0) and `out_len` is writable.
#[no_mangle]
pub unsafe extern "C" fn fast_apply_entities_to_markdown(
    text_ptr: *const u8,
    text_len: usize,
    entities_ptr: *const u8,
    entities_len: usize,
    out_len: *mut usize,
) -> *const u8 {
    ffi_catch_ptr(out_len, true, || {
        // SAFETY: Caller guarantees `text_ptr` is valid for `text_len` bytes.
        let Some(text) = (unsafe { read_utf8_arg(text_ptr, text_len) }) else {
            // SAFETY: `ffi_catch_ptr` verified `out_len` is non-null and aligned.
            return unsafe { write_unchanged_output(out_len) };
        };
        if text.is_empty() || entities_ptr.is_null() || entities_len == 0 {
            // SAFETY: `ffi_catch_ptr` verified `out_len` is non-null and aligned.
            return unsafe { write_unchanged_output(out_len) };
        }
        // SAFETY: Caller guarantees `entities_ptr` is valid for `entities_len` bytes.
        let Some(entities_json) = (unsafe { read_utf8_arg(entities_ptr, entities_len) }) else {
            // SAFETY: `ffi_catch_ptr` verified `out_len` is non-null and aligned.
            return unsafe { write_unchanged_output(out_len) };
        };
        let Ok(entities) =
            serde_json::from_str::<Vec<quote_parser::TelegramMessageEntity>>(entities_json)
        else {
            // SAFETY: `ffi_catch_ptr` verified `out_len` is non-null and aligned.
            return unsafe { write_unchanged_output(out_len) };
        };
        if entities.is_empty() {
            // SAFETY: `ffi_catch_ptr` verified `out_len` is non-null and aligned.
            return unsafe { write_unchanged_output(out_len) };
        }
        let out = quote_parser::apply_entities_to_markdown(text, &entities);
        // SAFETY: `ffi_catch_ptr` verified `out_len` is non-null and aligned.
        unsafe { write_string_or_unchanged(text, out, out_len) }
    })
}

/// # Safety
/// Caller must ensure `input_ptr` is valid for `input_len` bytes (or null when 0) and `out_len` is writable.
#[no_mangle]
pub unsafe extern "C" fn fast_extract_quote_from_message(
    input_ptr: *const u8,
    input_len: usize,
    out_len: *mut usize,
) -> *const u8 {
    ffi_catch_ptr(out_len, false, || {
        // SAFETY: Caller guarantees `input_ptr` is valid for `input_len` bytes.
        let Some(input) = (unsafe { read_utf8_arg(input_ptr, input_len) }) else {
            // SAFETY: `ffi_catch_ptr` verified `out_len` is non-null and aligned.
            unsafe { *out_len = 0 };
            return std::ptr::null();
        };
        if input.is_empty() {
            // SAFETY: `ffi_catch_ptr` verified `out_len` is non-null and aligned.
            unsafe { *out_len = 0 };
            return std::ptr::null();
        }
        let Ok(val) = serde_json::from_str::<serde_json::Value>(input) else {
            // SAFETY: `ffi_catch_ptr` verified `out_len` is non-null and aligned.
            unsafe { *out_len = 0 };
            return std::ptr::null();
        };
        let Some(parsed) = quote_parser::extract_quote_from_message(&val) else {
            // SAFETY: `ffi_catch_ptr` verified `out_len` is non-null and aligned.
            unsafe { *out_len = 0 };
            return std::ptr::null();
        };
        match serde_json::to_vec(&parsed) {
            // SAFETY: `ffi_catch_ptr` verified `out_len` is non-null and aligned.
            Ok(bytes) => unsafe { take_scratch_output(bytes, out_len) },
            Err(_) => {
                // SAFETY: `ffi_catch_ptr` verified `out_len` is non-null and aligned.
                unsafe { *out_len = 0 };
                std::ptr::null()
            }
        }
    })
}

// ============================================================================
// Market Persian NLP FFI (Zero-ReDoS, Native UTF-8, Panic-Safe)
// ============================================================================

/// Parses a Persian/Arabic/Latin number expression into `f64`, returning `NaN` when invalid.
///
/// # Safety
/// Caller must ensure `input_ptr` is valid for `input_len` bytes when `input_len > 0`.
#[no_mangle]
pub unsafe extern "C" fn fast_parse_persian_number(input_ptr: *const u8, input_len: usize) -> f64 {
    std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        // SAFETY: Caller guarantees `input_ptr` is valid for `input_len` bytes when non-zero.
        let Some(input) = (unsafe { read_utf8_arg(input_ptr, input_len) }) else {
            return f64::NAN;
        };
        market_nlp::parse_persian_number(input).unwrap_or(f64::NAN)
    }))
    .unwrap_or(f64::NAN)
}

/// Resolves an asset expression (and optional unit) into JSON bytes in thread-local scratch.
/// Returns null with `*out_len = 0` when no asset pattern matches.
///
/// # Safety
/// Caller must ensure `asset_ptr`/`unit_ptr` are valid for their byte lengths when non-zero,
/// and `out_len` is a valid, aligned, writable pointer to `usize`.
#[no_mangle]
pub unsafe extern "C" fn fast_resolve_asset_item(
    asset_ptr: *const u8,
    asset_len: usize,
    unit_ptr: *const u8,
    unit_len: usize,
    out_len: *mut usize,
) -> *const u8 {
    ffi_catch_ptr(out_len, false, || {
        // SAFETY: Caller guarantees `asset_ptr` is valid for `asset_len` bytes when non-zero.
        let Some(asset) = (unsafe { read_utf8_arg(asset_ptr, asset_len) }) else {
            // SAFETY: `ffi_catch_ptr` verified `out_len` is non-null and aligned.
            unsafe { *out_len = 0 };
            return std::ptr::null();
        };
        // SAFETY: Caller guarantees `unit_ptr` is valid for `unit_len` bytes when non-zero.
        let unit = unsafe { read_utf8_arg(unit_ptr, unit_len) }.filter(|u| !u.is_empty());
        let Some(resolved) = market_nlp::resolve_asset_item(asset, unit) else {
            // SAFETY: `ffi_catch_ptr` verified `out_len` is non-null and aligned.
            unsafe { *out_len = 0 };
            return std::ptr::null();
        };
        match serde_json::to_vec(&resolved) {
            // SAFETY: `ffi_catch_ptr` verified `out_len` is valid and writable.
            Ok(bytes) => unsafe { take_scratch_output(bytes, out_len) },
            Err(_) => {
                // SAFETY: `ffi_catch_ptr` verified `out_len` is non-null and aligned.
                unsafe { *out_len = 0 };
                std::ptr::null()
            }
        }
    })
}

/// Extracts quantity and asset from a query into JSON bytes in thread-local scratch.
/// Returns null with `*out_len = 0` when no quantity+asset expression matches.
///
/// # Safety
/// Caller must ensure `input_ptr` is valid for `input_len` bytes when `input_len > 0`,
/// and `out_len` is a valid, aligned, writable pointer to `usize`.
#[no_mangle]
pub unsafe extern "C" fn fast_try_extract_quantity_and_asset(
    input_ptr: *const u8,
    input_len: usize,
    out_len: *mut usize,
) -> *const u8 {
    ffi_catch_ptr(out_len, false, || {
        // SAFETY: Caller guarantees `input_ptr` is valid for `input_len` bytes when non-zero.
        let Some(input) = (unsafe { read_utf8_arg(input_ptr, input_len) }) else {
            // SAFETY: `ffi_catch_ptr` verified `out_len` is non-null and aligned.
            unsafe { *out_len = 0 };
            return std::ptr::null();
        };
        let Some(matched) = market_nlp::try_extract_quantity_and_asset(input) else {
            // SAFETY: `ffi_catch_ptr` verified `out_len` is non-null and aligned.
            unsafe { *out_len = 0 };
            return std::ptr::null();
        };
        match serde_json::to_vec(&matched) {
            // SAFETY: `ffi_catch_ptr` verified `out_len` is valid and writable.
            Ok(bytes) => unsafe { take_scratch_output(bytes, out_len) },
            Err(_) => {
                // SAFETY: `ffi_catch_ptr` verified `out_len` is non-null and aligned.
                unsafe { *out_len = 0 };
                std::ptr::null()
            }
        }
    })
}

/// Matches a raw Telegram message for instant market price trigger.
/// Returns null with `*out_len = 0` on non-match (zero-allocation fast path),
/// or JSON bytes for `InstantTriggerMatch` in thread-local scratch on match.
///
/// # Safety
/// Caller must ensure `input_ptr` is valid for `input_len` bytes when `input_len > 0`,
/// and `out_len` is a valid, aligned, writable pointer to `usize`.
#[no_mangle]
pub unsafe extern "C" fn fast_match_instant_price_trigger(
    input_ptr: *const u8,
    input_len: usize,
    out_len: *mut usize,
) -> *const u8 {
    ffi_catch_ptr(out_len, false, || {
        // SAFETY: Caller guarantees `input_ptr` is valid for `input_len` bytes when non-zero.
        let Some(input) = (unsafe { read_utf8_arg(input_ptr, input_len) }) else {
            // SAFETY: `ffi_catch_ptr` verified `out_len` is non-null and aligned.
            unsafe { *out_len = 0 };
            return std::ptr::null();
        };
        let matched = market_nlp::match_instant_price_trigger(input);
        if !matched.matched {
            // SAFETY: `ffi_catch_ptr` verified `out_len` is non-null and aligned.
            unsafe { *out_len = 0 };
            return std::ptr::null();
        }
        match serde_json::to_vec(&matched) {
            // SAFETY: `ffi_catch_ptr` verified `out_len` is valid and writable.
            Ok(bytes) => unsafe { take_scratch_output(bytes, out_len) },
            Err(_) => {
                // SAFETY: `ffi_catch_ptr` verified `out_len` is non-null and aligned.
                unsafe { *out_len = 0 };
                std::ptr::null()
            }
        }
    })
}

// ============================================================================
// Cron Schedule Parser & Occurrence Engine FFI (Panic-Safe, Zero-Alloc Bitmasks)
// ============================================================================

/// Parses human duration strings (`30s`, `15m`, `every 2h`, `in 45m`) into milliseconds.
/// Returns `-1` on invalid input or overflow.
///
/// # Safety
///
/// Caller must ensure `input_ptr` is valid for reads of `input_len` contiguous bytes (or null when `input_len == 0`).
#[no_mangle]
pub unsafe extern "C" fn fast_parse_duration_ms(input_ptr: *const u8, input_len: usize) -> i64 {
    std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        // SAFETY: Caller guarantees `input_ptr` is valid for `input_len` bytes when `input_len > 0`.
        let Some(input) = (unsafe { read_utf8_arg(input_ptr, input_len) }) else {
            return -1;
        };
        cron_engine::parse_duration_ms(input).unwrap_or(-1)
    }))
    .unwrap_or(-1)
}

/// Evaluates the next UTC epoch ms occurrence for a 5-field cron expression or nickname.
/// Returns `CRON_FFI_NONE` (`-9_000_000_000_000_001`) on invalid/unmatchable expressions, or
/// `CRON_FFI_NEEDS_DST` (`-9_000_000_000_000_002`) when `tz` is empty or requires DST lookup.
///
/// # Safety
///
/// Caller must ensure `expr_ptr`/`expr_len` and `tz_ptr`/`tz_len` are valid for reads of their respective byte lengths.
#[no_mangle]
pub unsafe extern "C" fn fast_next_cron_occurrence(
    expr_ptr: *const u8,
    expr_len: usize,
    from_time_ms: i64,
    tz_ptr: *const u8,
    tz_len: usize,
) -> i64 {
    std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        // SAFETY: Caller guarantees both pointer/length pairs are valid for reads.
        let (Some(expr), Some(tz)) = (unsafe { read_utf8_arg(expr_ptr, expr_len) }, unsafe {
            read_utf8_arg(tz_ptr, tz_len)
        }) else {
            return cron_engine::CRON_FFI_NONE;
        };
        match cron_engine::get_next_cron_occurrence(expr, from_time_ms, tz) {
            cron_engine::CronNextResult::Timestamp(ts) => ts,
            cron_engine::CronNextResult::Invalid => cron_engine::CRON_FFI_NONE,
            cron_engine::CronNextResult::NeedsDst => cron_engine::CRON_FFI_NEEDS_DST,
        }
    }))
    .unwrap_or(cron_engine::CRON_FFI_NONE)
}

/// Computes the next run timestamp for `"cron"`, `"interval"`, or `"once"`.
/// Returns `CRON_FFI_NONE` for `null` / invalid, or `CRON_FFI_NEEDS_DST` if DST lookup is required.
///
/// # Safety
///
/// Caller must ensure `kind_ptr`/`kind_len`, `expr_ptr`/`expr_len`, and `tz_ptr`/`tz_len` are valid for reads.
#[no_mangle]
pub unsafe extern "C" fn fast_compute_next_run(
    kind_ptr: *const u8,
    kind_len: usize,
    expr_ptr: *const u8,
    expr_len: usize,
    from_time_ms: i64,
    tz_ptr: *const u8,
    tz_len: usize,
) -> i64 {
    std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        // SAFETY: Caller guarantees all pointer/length pairs are valid for reads.
        let (Some(kind_str), Some(expr), Some(tz)) = (
            unsafe { read_utf8_arg(kind_ptr, kind_len) },
            unsafe { read_utf8_arg(expr_ptr, expr_len) },
            unsafe { read_utf8_arg(tz_ptr, tz_len) },
        ) else {
            return cron_engine::CRON_FFI_NONE;
        };
        let Some(kind) = cron_engine::ScheduleKind::parse(kind_str) else {
            return cron_engine::CRON_FFI_NONE;
        };
        match cron_engine::compute_next_run(kind, expr, from_time_ms, tz) {
            cron_engine::CronNextResult::Timestamp(ts) => ts,
            cron_engine::CronNextResult::Invalid => cron_engine::CRON_FFI_NONE,
            cron_engine::CronNextResult::NeedsDst => cron_engine::CRON_FFI_NEEDS_DST,
        }
    }))
    .unwrap_or(cron_engine::CRON_FFI_NONE)
}

/// Parses a schedule descriptor (`in 30m`, `every 2h`, ISO timestamp, cron/nickname) into JSON.
///
/// # Safety
///
/// Caller must ensure `schedule_ptr`/`schedule_len` and `tz_ptr`/`tz_len` are valid for reads,
/// and `out_len` is a valid, aligned, writable `*mut usize`.
#[no_mangle]
pub unsafe extern "C" fn fast_parse_schedule_descriptor(
    schedule_ptr: *const u8,
    schedule_len: usize,
    now_ms: i64,
    tz_ptr: *const u8,
    tz_len: usize,
    out_len: *mut usize,
) -> *const u8 {
    ffi_catch_ptr(out_len, false, || {
        // SAFETY: `ffi_catch_ptr` verified `out_len` is non-null and aligned; caller guarantees
        // `schedule_ptr`/`tz_ptr` are valid for their lengths.
        let (Some(schedule), Some(tz)) = (
            unsafe { read_utf8_arg(schedule_ptr, schedule_len) },
            unsafe { read_utf8_arg(tz_ptr, tz_len) },
        ) else {
            unsafe { *out_len = 0 };
            return std::ptr::null();
        };
        let outcome = cron_engine::parse_schedule_descriptor(schedule, now_ms, tz);
        let json = cron_engine::ScheduleOutcomeJson::from(outcome);
        match serde_json::to_vec(&json) {
            Ok(bytes) => unsafe { take_scratch_output(bytes, out_len) },
            Err(_) => {
                unsafe { *out_len = 0 };
                std::ptr::null()
            }
        }
    })
}

/// Parses a 5-field cron expression or nickname into JSON bitmasks for DST fallback evaluation.
///
/// # Safety
///
/// Caller must ensure `expr_ptr`/`expr_len` is valid for reads and `out_len` is valid and writable.
#[no_mangle]
pub unsafe extern "C" fn fast_parse_cron_fields(
    expr_ptr: *const u8,
    expr_len: usize,
    out_len: *mut usize,
) -> *const u8 {
    ffi_catch_ptr(out_len, false, || {
        // SAFETY: `ffi_catch_ptr` verified `out_len`; caller guarantees `expr_ptr` is valid.
        let Some(expr) = (unsafe { read_utf8_arg(expr_ptr, expr_len) }) else {
            unsafe { *out_len = 0 };
            return std::ptr::null();
        };
        let Some((sched, normalized_expr)) = cron_engine::parse_cron_schedule(expr) else {
            unsafe { *out_len = 0 };
            return std::ptr::null();
        };
        let payload = cron_engine::CronFieldsJson {
            minutes_low: sched.minutes as u32,
            minutes_high: (sched.minutes >> 32) as u32,
            hours: sched.hours,
            days_of_month: sched.days_of_month,
            months: sched.months,
            days_of_week: sched.days_of_week,
            is_dom_restricted: sched.is_dom_restricted,
            is_dow_restricted: sched.is_dow_restricted,
            normalized_expr,
        };
        match serde_json::to_vec(&payload) {
            Ok(bytes) => unsafe { take_scratch_output(bytes, out_len) },
            Err(_) => {
                unsafe { *out_len = 0 };
                std::ptr::null()
            }
        }
    })
}

/// Converts civil wall-clock components to epoch ms for fixed-offset timezones.
/// Returns `CRON_FFI_NEEDS_DST` if `Intl` resolution is needed.
///
/// # Safety
///
/// Caller must ensure `tz_ptr` is valid for reads of `tz_len` bytes.
#[no_mangle]
pub unsafe extern "C" fn fast_wall_clock_to_epoch(
    year: i32,
    month: u32,
    day: u32,
    hour: u32,
    minute: u32,
    second: u32,
    tz_ptr: *const u8,
    tz_len: usize,
) -> i64 {
    std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        // SAFETY: Caller guarantees `tz_ptr` is valid for `tz_len` bytes.
        let Some(tz) = (unsafe { read_utf8_arg(tz_ptr, tz_len) }) else {
            return cron_engine::CRON_FFI_NONE;
        };
        cron_engine::wall_clock_to_epoch_fixed(year, month, day, hour, minute, second, tz)
            .unwrap_or(cron_engine::CRON_FFI_NEEDS_DST)
    }))
    .unwrap_or(cron_engine::CRON_FFI_NONE)
}

/// Converts epoch ms to civil wall-clock components JSON for fixed-offset timezones.
/// Writes `0` to `out_len` and returns null when `Intl` resolution is needed.
///
/// # Safety
///
/// Caller must ensure `tz_ptr`/`tz_len` is valid for reads and `out_len` is valid and writable.
#[no_mangle]
pub unsafe extern "C" fn fast_get_wall_clock_components(
    epoch_ms: i64,
    tz_ptr: *const u8,
    tz_len: usize,
    out_len: *mut usize,
) -> *const u8 {
    ffi_catch_ptr(out_len, false, || {
        // SAFETY: `ffi_catch_ptr` verified `out_len`; caller guarantees `tz_ptr` is valid.
        let Some(tz) = (unsafe { read_utf8_arg(tz_ptr, tz_len) }) else {
            unsafe { *out_len = 0 };
            return std::ptr::null();
        };
        let Some(parts) = cron_engine::get_wall_clock_components_fixed(epoch_ms, tz) else {
            unsafe { *out_len = 0 };
            return std::ptr::null();
        };
        match serde_json::to_vec(&parts) {
            Ok(bytes) => unsafe { take_scratch_output(bytes, out_len) },
            Err(_) => {
                unsafe { *out_len = 0 };
                std::ptr::null()
            }
        }
    })
}

// ============================================================================
// Formatter Cards, Persian & Sanitizer FFI
// ============================================================================

/// # Safety
/// Caller must ensure `input_ptr` is valid for `input_len` bytes (or null when 0) and `out_len` is valid and writable.
#[no_mangle]
pub unsafe extern "C" fn fast_to_persian_digits(
    input_ptr: *const u8,
    input_len: usize,
    out_len: *mut usize,
) -> *const u8 {
    ffi_catch_ptr(out_len, true, || {
        if out_len.is_null() {
            return std::ptr::null();
        }
        // SAFETY: Caller guarantees `input_ptr` is valid for `input_len` bytes.
        let Some(input) = (unsafe { read_utf8_arg(input_ptr, input_len) }) else {
            // SAFETY: `out_len` checked non-null and caller guarantees it is valid and writable.
            return unsafe { write_unchanged_output(out_len) };
        };
        let out = formatter::persian::to_persian_digits(input);
        // SAFETY: `out_len` is valid and writable.
        unsafe { write_string_or_unchanged(input, out, out_len) }
    })
}

/// # Safety
/// Caller must ensure `input_ptr` is valid for `input_len` bytes (or null when 0) and `out_len` is valid and writable.
#[no_mangle]
pub unsafe extern "C" fn fast_to_english_digits(
    input_ptr: *const u8,
    input_len: usize,
    out_len: *mut usize,
) -> *const u8 {
    ffi_catch_ptr(out_len, true, || {
        if out_len.is_null() {
            return std::ptr::null();
        }
        // SAFETY: Caller guarantees `input_ptr` is valid for `input_len` bytes.
        let Some(input) = (unsafe { read_utf8_arg(input_ptr, input_len) }) else {
            // SAFETY: `out_len` checked non-null and caller guarantees it is valid and writable.
            return unsafe { write_unchanged_output(out_len) };
        };
        let out = formatter::persian::to_english_digits(input);
        // SAFETY: `out_len` is valid and writable.
        unsafe { write_string_or_unchanged(input, out, out_len) }
    })
}

/// # Safety
/// Caller must ensure `filled_ptr`/`empty_ptr` are valid for their byte lengths (or null when 0) and `out_len` is valid and writable.
#[no_mangle]
pub unsafe extern "C" fn fast_render_progress_bar(
    ratio: f64,
    length: f64,
    filled_ptr: *const u8,
    filled_len: usize,
    empty_ptr: *const u8,
    empty_len: usize,
    out_len: *mut usize,
) -> *const u8 {
    ffi_catch_ptr(out_len, false, || {
        if out_len.is_null() {
            return std::ptr::null();
        }
        // SAFETY: Caller guarantees `filled_ptr` and `empty_ptr` are valid for their byte lengths.
        let Some(filled_char) = (unsafe { read_utf8_arg(filled_ptr, filled_len) }) else {
            // SAFETY: `out_len` is valid and writable.
            unsafe { *out_len = 0 };
            return std::ptr::null();
        };
        // SAFETY: Caller guarantees `empty_ptr` is valid for `empty_len` bytes.
        let Some(empty_char) = (unsafe { read_utf8_arg(empty_ptr, empty_len) }) else {
            // SAFETY: `out_len` is valid and writable.
            unsafe { *out_len = 0 };
            return std::ptr::null();
        };
        let out = formatter::persian::render_progress_bar(ratio, length, filled_char, empty_char);
        // SAFETY: `out_len` is valid and writable.
        unsafe { take_scratch_output(out.into_bytes(), out_len) }
    })
}

/// # Safety
/// Caller must ensure `input_ptr` is valid for `input_len` bytes (or null when 0).
#[no_mangle]
pub unsafe extern "C" fn fast_contains_system_prompt_leak(
    input_ptr: *const u8,
    input_len: usize,
) -> u8 {
    std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        // SAFETY: Caller guarantees `input_ptr` is valid for `input_len` bytes.
        let Some(input) = (unsafe { read_utf8_arg(input_ptr, input_len) }) else {
            return 0;
        };
        u8::from(formatter::sanitizer::contains_system_prompt_leak(input))
    }))
    .unwrap_or(0)
}

/// # Safety
/// Caller must ensure `input_ptr` is valid for `input_len` bytes (or null when 0) and `out_len` is valid and writable.
#[no_mangle]
pub unsafe extern "C" fn fast_escape_html(
    input_ptr: *const u8,
    input_len: usize,
    out_len: *mut usize,
) -> *const u8 {
    ffi_catch_ptr(out_len, true, || {
        if out_len.is_null() {
            return std::ptr::null();
        }
        // SAFETY: Caller guarantees `input_ptr` is valid for `input_len` bytes.
        let Some(input) = (unsafe { read_utf8_arg(input_ptr, input_len) }) else {
            // SAFETY: `out_len` is valid and writable.
            return unsafe { write_unchanged_output(out_len) };
        };
        let out = formatter::sanitizer::escape_html(input);
        // SAFETY: `out_len` is valid and writable.
        unsafe { write_string_or_unchanged(input, out, out_len) }
    })
}

/// # Safety
/// Caller must ensure `input_ptr` is valid for `input_len` bytes (or null when 0) and `out_len` is valid and writable.
#[no_mangle]
pub unsafe extern "C" fn fast_escape_html_attr(
    input_ptr: *const u8,
    input_len: usize,
    out_len: *mut usize,
) -> *const u8 {
    ffi_catch_ptr(out_len, true, || {
        if out_len.is_null() {
            return std::ptr::null();
        }
        // SAFETY: Caller guarantees `input_ptr` is valid for `input_len` bytes.
        let Some(input) = (unsafe { read_utf8_arg(input_ptr, input_len) }) else {
            // SAFETY: `out_len` is valid and writable.
            return unsafe { write_unchanged_output(out_len) };
        };
        let out = formatter::sanitizer::escape_html_attr(input);
        // SAFETY: `out_len` is valid and writable.
        unsafe { write_string_or_unchanged(input, out, out_len) }
    })
}

/// # Safety
/// Caller must ensure `input_ptr` is valid for `input_len` bytes (or null when 0) and `out_len` is valid and writable.
#[no_mangle]
pub unsafe extern "C" fn fast_format_domain_name(
    input_ptr: *const u8,
    input_len: usize,
    out_len: *mut usize,
) -> *const u8 {
    ffi_catch_ptr(out_len, true, || {
        if out_len.is_null() {
            return std::ptr::null();
        }
        // SAFETY: Caller guarantees `input_ptr` is valid for `input_len` bytes.
        let Some(input) = (unsafe { read_utf8_arg(input_ptr, input_len) }) else {
            // SAFETY: `out_len` is valid and writable.
            return unsafe { write_unchanged_output(out_len) };
        };
        let out = formatter::sanitizer::format_domain_name(input);
        // SAFETY: `out_len` is valid and writable.
        unsafe { write_string_or_unchanged(input, out, out_len) }
    })
}

/// # Safety
/// Caller must ensure `out_len` is valid and writable.
#[no_mangle]
pub unsafe extern "C" fn fast_format_bytes(bytes: f64, out_len: *mut usize) -> *const u8 {
    ffi_catch_ptr(out_len, false, || {
        if out_len.is_null() {
            return std::ptr::null();
        }
        let out = formatter::sanitizer::format_bytes(bytes);
        // SAFETY: `out_len` is valid and writable.
        unsafe { take_scratch_output(out.into_bytes(), out_len) }
    })
}

/// # Safety
/// Caller must ensure `input_ptr` is valid for `input_len` bytes (or null when 0) and `out_len` is valid and writable.
#[no_mangle]
pub unsafe extern "C" fn fast_strip_html_and_newlines_for_status(
    input_ptr: *const u8,
    input_len: usize,
    out_len: *mut usize,
) -> *const u8 {
    ffi_catch_ptr(out_len, true, || {
        if out_len.is_null() {
            return std::ptr::null();
        }
        // SAFETY: Caller guarantees `input_ptr` is valid for `input_len` bytes.
        let Some(input) = (unsafe { read_utf8_arg(input_ptr, input_len) }) else {
            // SAFETY: `out_len` is valid and writable.
            return unsafe { write_unchanged_output(out_len) };
        };
        let out = formatter::cards::strip_html_and_newlines_for_status(input);
        // SAFETY: `out_len` is valid and writable.
        unsafe { write_string_or_unchanged(input, out, out_len) }
    })
}

/// # Safety
/// Caller must ensure `input_ptr` is valid for `input_len` bytes (or null when 0) and `out_len` is valid and writable.
#[no_mangle]
pub unsafe extern "C" fn fast_escape_pipe_and_newlines(
    input_ptr: *const u8,
    input_len: usize,
    out_len: *mut usize,
) -> *const u8 {
    ffi_catch_ptr(out_len, true, || {
        if out_len.is_null() {
            return std::ptr::null();
        }
        // SAFETY: Caller guarantees `input_ptr` is valid for `input_len` bytes.
        let Some(input) = (unsafe { read_utf8_arg(input_ptr, input_len) }) else {
            // SAFETY: `out_len` is valid and writable.
            return unsafe { write_unchanged_output(out_len) };
        };
        let out = formatter::cards::escape_pipe_and_newlines(input);
        // SAFETY: `out_len` is valid and writable.
        unsafe { write_string_or_unchanged(input, out, out_len) }
    })
}

/// # Safety
/// Caller must ensure `out_len` is valid and writable.
#[no_mangle]
pub unsafe extern "C" fn fast_format_duration_short(
    ms: f64,
    is_fa: u8,
    out_len: *mut usize,
) -> *const u8 {
    ffi_catch_ptr(out_len, false, || {
        if out_len.is_null() {
            return std::ptr::null();
        }
        let out = formatter::cards::format_duration_short(ms, is_fa != 0);
        // SAFETY: `out_len` is valid and writable.
        unsafe { take_scratch_output(out.into_bytes(), out_len) }
    })
}

/// # Safety
/// Caller must ensure `items_json_ptr` is valid for `items_json_len` bytes (or null when 0) and `out_len` is valid and writable.
#[no_mangle]
pub unsafe extern "C" fn fast_render_modern_status_card(
    items_json_ptr: *const u8,
    items_json_len: usize,
    is_fa: u8,
    out_len: *mut usize,
) -> *const u8 {
    ffi_catch_ptr(out_len, false, || {
        if out_len.is_null() {
            return std::ptr::null();
        }
        // SAFETY: Caller guarantees `items_json_ptr` is valid for `items_json_len` bytes.
        let Some(json_str) = (unsafe { read_utf8_arg(items_json_ptr, items_json_len) }) else {
            // SAFETY: `out_len` is valid and writable.
            unsafe { *out_len = 0 };
            return std::ptr::null();
        };
        let Ok(items) = serde_json::from_str::<Vec<formatter::cards::ToolPipelineItem>>(json_str)
        else {
            // SAFETY: `out_len` is valid and writable.
            unsafe { *out_len = 0 };
            return std::ptr::null();
        };
        let out = formatter::cards::render_modern_status_card(&items, is_fa != 0);
        // SAFETY: `out_len` is valid and writable.
        unsafe { take_scratch_output(out.into_bytes(), out_len) }
    })
}

/// # Safety
/// Caller must ensure `pairs_json_ptr` is valid for `pairs_json_len` bytes (or null when 0) and `out_len` is valid and writable.
#[no_mangle]
pub unsafe extern "C" fn fast_render_compact_key_value(
    pairs_json_ptr: *const u8,
    pairs_json_len: usize,
    out_len: *mut usize,
) -> *const u8 {
    ffi_catch_ptr(out_len, false, || {
        if out_len.is_null() {
            return std::ptr::null();
        }
        // SAFETY: Caller guarantees `pairs_json_ptr` is valid for `pairs_json_len` bytes.
        let Some(json_str) = (unsafe { read_utf8_arg(pairs_json_ptr, pairs_json_len) }) else {
            // SAFETY: `out_len` is valid and writable.
            unsafe { *out_len = 0 };
            return std::ptr::null();
        };
        let Ok(pairs) = serde_json::from_str::<Vec<formatter::cards::KeyValuePair>>(json_str)
        else {
            // SAFETY: `out_len` is valid and writable.
            unsafe { *out_len = 0 };
            return std::ptr::null();
        };
        let out = formatter::cards::render_compact_key_value(&pairs);
        // SAFETY: `out_len` is valid and writable.
        unsafe { take_scratch_output(out.into_bytes(), out_len) }
    })
}

/// # Safety
/// Caller must ensure `items_json_ptr` is valid for `items_json_len` bytes (or null when 0) and `out_len` is valid and writable.
#[no_mangle]
pub unsafe extern "C" fn fast_render_tool_status_table(
    items_json_ptr: *const u8,
    items_json_len: usize,
    is_fa: u8,
    now_ms: f64,
    out_len: *mut usize,
) -> *const u8 {
    ffi_catch_ptr(out_len, false, || {
        if out_len.is_null() {
            return std::ptr::null();
        }
        // SAFETY: Caller guarantees `items_json_ptr` is valid for `items_json_len` bytes.
        let Some(json_str) = (unsafe { read_utf8_arg(items_json_ptr, items_json_len) }) else {
            // SAFETY: `out_len` is valid and writable.
            unsafe { *out_len = 0 };
            return std::ptr::null();
        };
        let Ok(items) = serde_json::from_str::<Vec<formatter::cards::ToolPipelineItem>>(json_str)
        else {
            // SAFETY: `out_len` is valid and writable.
            unsafe { *out_len = 0 };
            return std::ptr::null();
        };
        let out = formatter::cards::render_tool_status_table(&items, is_fa != 0, now_ms);
        // SAFETY: `out_len` is valid and writable.
        unsafe { take_scratch_output(out.into_bytes(), out_len) }
    })
}

/// # Safety
/// Caller must ensure `req_json_ptr` is valid for `req_json_len` bytes (or null when 0) and `out_len` is valid and writable.
#[no_mangle]
pub unsafe extern "C" fn fast_build_tool_status_markup(
    req_json_ptr: *const u8,
    req_json_len: usize,
    out_len: *mut usize,
) -> *const u8 {
    ffi_catch_ptr(out_len, false, || {
        if out_len.is_null() {
            return std::ptr::null();
        }
        // SAFETY: Caller guarantees `req_json_ptr` is valid for `req_json_len` bytes.
        let Some(json_str) = (unsafe { read_utf8_arg(req_json_ptr, req_json_len) }) else {
            // SAFETY: `out_len` is valid and writable.
            unsafe { *out_len = 0 };
            return std::ptr::null();
        };
        let Ok(req) = serde_json::from_str::<formatter::cards::BuildMarkupRequest>(json_str) else {
            // SAFETY: `out_len` is valid and writable.
            unsafe { *out_len = 0 };
            return std::ptr::null();
        };
        let markup = formatter::cards::build_tool_status_markup(
            &req.plain_table,
            req.is_fa,
            req.chat_id,
            req.user_id,
        );
        match serde_json::to_vec(&markup) {
            // SAFETY: `out_len` is valid and writable.
            Ok(bytes) => unsafe { take_scratch_output(bytes, out_len) },
            Err(_) => {
                // SAFETY: `out_len` is valid and writable.
                unsafe { *out_len = 0 };
                std::ptr::null()
            }
        }
    })
}

/// # Safety
/// Caller must ensure `items_json_ptr` is valid for `items_json_len` bytes (or null when 0) and `out_len` is valid and writable.
#[no_mangle]
pub unsafe extern "C" fn fast_render_single_line_tool_markdown(
    items_json_ptr: *const u8,
    items_json_len: usize,
    is_fa: u8,
    has_elapsed: u8,
    elapsed_sec: f64,
    now_ms: f64,
    out_len: *mut usize,
) -> *const u8 {
    ffi_catch_ptr(out_len, false, || {
        if out_len.is_null() {
            return std::ptr::null();
        }
        // SAFETY: Caller guarantees `items_json_ptr` is valid for `items_json_len` bytes.
        let Some(json_str) = (unsafe { read_utf8_arg(items_json_ptr, items_json_len) }) else {
            // SAFETY: `out_len` is valid and writable.
            unsafe { *out_len = 0 };
            return std::ptr::null();
        };
        let Ok(items) = serde_json::from_str::<Vec<formatter::cards::ToolPipelineItem>>(json_str)
        else {
            // SAFETY: `out_len` is valid and writable.
            unsafe { *out_len = 0 };
            return std::ptr::null();
        };
        let elapsed = (has_elapsed != 0).then_some(elapsed_sec);
        let out =
            formatter::cards::render_single_line_tool_markdown(&items, is_fa != 0, elapsed, now_ms);
        // SAFETY: `out_len` is valid and writable.
        unsafe { take_scratch_output(out.into_bytes(), out_len) }
    })
}

/// # Safety
/// Caller must ensure `items_json_ptr` is valid for `items_json_len` bytes (or null when 0) and `out_len` is valid and writable.
#[no_mangle]
pub unsafe extern "C" fn fast_render_mira_thinking_text(
    items_json_ptr: *const u8,
    items_json_len: usize,
    is_fa: u8,
    has_elapsed: u8,
    elapsed_sec: f64,
    now_ms: f64,
    out_len: *mut usize,
) -> *const u8 {
    ffi_catch_ptr(out_len, false, || {
        if out_len.is_null() {
            return std::ptr::null();
        }
        // SAFETY: Caller guarantees `items_json_ptr` is valid for `items_json_len` bytes.
        let Some(json_str) = (unsafe { read_utf8_arg(items_json_ptr, items_json_len) }) else {
            // SAFETY: `out_len` is valid and writable.
            unsafe { *out_len = 0 };
            return std::ptr::null();
        };
        let Ok(items) = serde_json::from_str::<Vec<formatter::cards::ToolPipelineItem>>(json_str)
        else {
            // SAFETY: `out_len` is valid and writable.
            unsafe { *out_len = 0 };
            return std::ptr::null();
        };
        let elapsed = (has_elapsed != 0).then_some(elapsed_sec);
        let out = formatter::cards::render_mira_thinking_text(&items, is_fa != 0, elapsed, now_ms);
        // SAFETY: `out_len` is valid and writable.
        unsafe { take_scratch_output(out.into_bytes(), out_len) }
    })
}

/// # Safety
/// Caller must ensure `item_json_ptr` is valid for `item_json_len` bytes (or null when 0) and `out_len` is valid and writable.
#[no_mangle]
pub unsafe extern "C" fn fast_resolve_phase_spec(
    item_json_ptr: *const u8,
    item_json_len: usize,
    is_fa: u8,
    out_len: *mut usize,
) -> *const u8 {
    ffi_catch_ptr(out_len, false, || {
        if out_len.is_null() {
            return std::ptr::null();
        }
        // SAFETY: Caller guarantees `item_json_ptr` is valid for `item_json_len` bytes.
        let Some(json_str) = (unsafe { read_utf8_arg(item_json_ptr, item_json_len) }) else {
            // SAFETY: `out_len` is valid and writable.
            unsafe { *out_len = 0 };
            return std::ptr::null();
        };
        let Ok(item) = serde_json::from_str::<formatter::cards::ToolPipelineItem>(json_str) else {
            // SAFETY: `out_len` is valid and writable.
            unsafe { *out_len = 0 };
            return std::ptr::null();
        };
        let spec = formatter::cards::resolve_phase_spec(&item, is_fa != 0);
        match serde_json::to_vec(&spec) {
            // SAFETY: `out_len` is valid and writable.
            Ok(bytes) => unsafe { take_scratch_output(bytes, out_len) },
            Err(_) => {
                // SAFETY: `out_len` is valid and writable.
                unsafe { *out_len = 0 };
                std::ptr::null()
            }
        }
    })
}

/// # Safety
/// Caller must ensure `items_json_ptr` is valid for `items_json_len` bytes (or null when 0) and `out_len` is valid and writable.
#[no_mangle]
pub unsafe extern "C" fn fast_render_grouped_tool_status_markdown(
    items_json_ptr: *const u8,
    items_json_len: usize,
    is_fa: u8,
    now_ms: f64,
    out_len: *mut usize,
) -> *const u8 {
    ffi_catch_ptr(out_len, false, || {
        if out_len.is_null() {
            return std::ptr::null();
        }
        // SAFETY: Caller guarantees `items_json_ptr` is valid for `items_json_len` bytes.
        let Some(json_str) = (unsafe { read_utf8_arg(items_json_ptr, items_json_len) }) else {
            // SAFETY: `out_len` is valid and writable.
            unsafe { *out_len = 0 };
            return std::ptr::null();
        };
        let Ok(items) = serde_json::from_str::<Vec<formatter::cards::ToolPipelineItem>>(json_str)
        else {
            // SAFETY: `out_len` is valid and writable.
            unsafe { *out_len = 0 };
            return std::ptr::null();
        };
        let out = formatter::cards::render_grouped_tool_status_markdown(&items, is_fa != 0, now_ms);
        // SAFETY: `out_len` is valid and writable.
        unsafe { take_scratch_output(out.into_bytes(), out_len) }
    })
}

/// Shared C-ABI helper for UTF-8 string transformations returning scratch bytes or `UNCHANGED_SENTINEL`.
unsafe fn ffi_utf8_transform<F>(
    input_ptr: *const u8,
    input_len: usize,
    out_len: *mut usize,
    unchanged_when: F,
) -> *const u8
where
    F: FnOnce(&str) -> Option<String>,
{
    ffi_catch_ptr(out_len, true, || {
        if !is_valid_out_len_ptr(out_len) {
            return std::ptr::null();
        }
        if input_ptr.is_null() || input_len == 0 {
            unsafe { *out_len = 0 };
            return std::ptr::null();
        }
        let Some(input_str) = (unsafe { read_utf8_arg(input_ptr, input_len) }) else {
            return unsafe { write_unchanged_output(out_len) };
        };
        match unchanged_when(input_str) {
            Some(owned) => unsafe { take_scratch_output(owned.into_bytes(), out_len) },
            None => unsafe { write_unchanged_output(out_len) },
        }
    })
}

/// Returns `1` if raw bytes look like a PDF header (`%PDF-` in first 1024 bytes), else `0`.
/// # Safety
/// Caller must ensure `input_ptr` is valid for reads of `input_len` bytes when `input_len > 0`.
#[no_mangle]
pub unsafe extern "C" fn fast_is_pdf_buffer(input_ptr: *const u8, input_len: usize) -> u8 {
    std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        let Some(slice) = (unsafe { read_byte_slice(input_ptr, input_len) }) else {
            return 0;
        };
        u8::from(pdf::is_pdf_buffer(slice))
    }))
    .unwrap_or(0)
}

/// Counts PDF pages structurally (including compressed `/FlateDecode` streams); returns `0` if non-PDF/empty.
/// # Safety
/// Caller must ensure `input_ptr` is valid for reads of `input_len` bytes when `input_len > 0`.
#[no_mangle]
pub unsafe extern "C" fn fast_count_pdf_pages(input_ptr: *const u8, input_len: usize) -> i32 {
    std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        let Some(slice) = (unsafe { read_byte_slice(input_ptr, input_len) }) else {
            return 0;
        };
        pdf::count_pdf_pages(slice) as i32
    }))
    .unwrap_or(0)
}

/// Normalizes music search/title text (NFKD + Persian/Arabic folding + punctuation stripping).
/// # Safety
/// Caller must ensure `input_ptr` (`input_len` bytes) and `out_len` are valid.
#[no_mangle]
pub unsafe extern "C" fn fast_music_normalize(
    input_ptr: *const u8,
    input_len: usize,
    out_len: *mut usize,
) -> *const u8 {
    unsafe {
        ffi_utf8_transform(input_ptr, input_len, out_len, |s| {
            Some(music_matcher::normalize_music_text(s))
        })
    }
}

/// Executes batch music scoring/parsing/verification JSON request via `music_matcher`.
/// # Safety
/// Caller must ensure `req_ptr` (`req_len` bytes) and `out_len` are valid.
#[no_mangle]
pub unsafe extern "C" fn fast_music_match_json(
    req_ptr: *const u8,
    req_len: usize,
    out_len: *mut usize,
) -> *const u8 {
    ffi_catch_ptr(out_len, false, || {
        if !is_valid_out_len_ptr(out_len) {
            return std::ptr::null();
        }
        let Some(req_str) = (unsafe { read_utf8_arg(req_ptr, req_len) }) else {
            unsafe { *out_len = 0 };
            return std::ptr::null();
        };
        match music_matcher::execute_music_match_json(req_str) {
            Ok(json) => unsafe { take_scratch_output(json.into_bytes(), out_len) },
            Err(_) => {
                unsafe { *out_len = 0 };
                std::ptr::null()
            }
        }
    })
}

/// Probes container headers (MP4/MOV/WebM/MKV/Ogg/MP3/WAV/FLAC/images) for duration/dimensions/codec as JSON.
/// Returns null (`out_len = 0`) when unknown so TS can fall back to `ffprobe`.
/// # Safety
/// Caller must ensure `path_ptr` (`path_len` bytes) and `out_len` are valid.
#[no_mangle]
pub unsafe extern "C" fn fast_probe_media_path(
    path_ptr: *const u8,
    path_len: usize,
    out_len: *mut usize,
) -> *const u8 {
    ffi_catch_ptr(out_len, false, || {
        if !is_valid_out_len_ptr(out_len) {
            return std::ptr::null();
        }
        let Some(path_str) = (unsafe { read_utf8_arg(path_ptr, path_len) }) else {
            unsafe { *out_len = 0 };
            return std::ptr::null();
        };
        if let Some(info) = media::prober::probe_media_file(Path::new(path_str)) {
            if let Ok(json) = serde_json::to_string(&info) {
                return unsafe { take_scratch_output(json.into_bytes(), out_len) };
            }
        }
        unsafe { *out_len = 0 };
        std::ptr::null()
    })
}

/// Wraps bare/unclosed RichMessage XML tags outside code blocks.
/// # Safety
/// Caller must ensure `input_ptr` (`input_len` bytes) and `out_len` are valid.
#[no_mangle]
pub unsafe extern "C" fn fast_sanitize_unclosed_rich_tags(
    input_ptr: *const u8,
    input_len: usize,
    out_len: *mut usize,
) -> *const u8 {
    unsafe {
        ffi_utf8_transform(input_ptr, input_len, out_len, |s| {
            if !s.contains('<') {
                return None;
            }
            let out = formatter::rich_markdown::sanitize_unclosed_rich_tags(s);
            (out != s).then_some(out)
        })
    }
}

/// Splits `<tg-button-row>` tags with >8 `<tg-button>` elements into consecutive rows outside code blocks.
/// # Safety
/// Caller must ensure `input_ptr` (`input_len` bytes) and `out_len` are valid.
#[no_mangle]
pub unsafe extern "C" fn fast_enforce_max_buttons_per_row(
    input_ptr: *const u8,
    input_len: usize,
    out_len: *mut usize,
) -> *const u8 {
    unsafe {
        ffi_utf8_transform(input_ptr, input_len, out_len, |s| {
            if !s
                .as_bytes()
                .windows(14)
                .any(|w| w.eq_ignore_ascii_case(b"<tg-button-row"))
            {
                return None;
            }
            let out = formatter::rich_markdown::enforce_max_buttons_per_row(s);
            (out != s).then_some(out)
        })
    }
}

/// Strips `[no-collapse]` / `<no-collapse/>` outside code blocks; returns `"1" + cleaned` or `UNCHANGED_SENTINEL`.
/// # Safety
/// Caller must ensure `input_ptr` (`input_len` bytes) and `out_len` are valid.
#[no_mangle]
pub unsafe extern "C" fn fast_extract_no_collapse_directive(
    input_ptr: *const u8,
    input_len: usize,
    out_len: *mut usize,
) -> *const u8 {
    unsafe {
        ffi_utf8_transform(input_ptr, input_len, out_len, |s| {
            let (out, found) = formatter::rich_markdown::extract_no_collapse_directive(s);
            found.then(|| format!("1{out}"))
        })
    }
}

/// Strips internal prompt-envelope headers from raw persisted message text.
/// # Safety
/// Caller must ensure `input_ptr` (`input_len` bytes) and `out_len` are valid.
#[no_mangle]
pub unsafe extern "C" fn fast_sanitize_user_envelope(
    input_ptr: *const u8,
    input_len: usize,
    out_len: *mut usize,
) -> *const u8 {
    unsafe {
        ffi_utf8_transform(input_ptr, input_len, out_len, |s| {
            let out = formatter::sanitizer::sanitize_user_envelope(s);
            (out != s).then_some(out)
        })
    }
}

/// Executes a JSON-encoded repository code graph / outline operation and returns JSON.
/// # Safety
/// Caller must ensure `req_ptr` (`req_len` bytes) and `out_len` are valid.
#[no_mangle]
pub unsafe extern "C" fn fast_code_graph_json(
    req_ptr: *const u8,
    req_len: usize,
    out_len: *mut usize,
) -> *const u8 {
    ffi_catch_ptr(out_len, false, || {
        if !is_valid_out_len_ptr(out_len) {
            return std::ptr::null();
        }
        let Some(req_str) = (unsafe { read_utf8_arg(req_ptr, req_len) }) else {
            unsafe { *out_len = 0 };
            return std::ptr::null();
        };
        match code_graph::execute_code_graph_json(req_str) {
            Ok(json) => unsafe { take_scratch_output(json.into_bytes(), out_len) },
            Err(_) => {
                unsafe { *out_len = 0 };
                std::ptr::null()
            }
        }
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_clean_xml_tags_paired() {
        let paired = "<think>internal reasoning</think>Final answer";
        assert_eq!(clean_xml_tags(paired).as_ref(), "Final answer");

        let thought = "<thought>secret</thought>Clean response";
        assert_eq!(clean_xml_tags(thought).as_ref(), "Clean response");

        let with_attrs = "<think class=\"step\">step 1</think>Result";
        assert_eq!(clean_xml_tags(with_attrs).as_ref(), "Result");

        let plain = "No tags here";
        assert!(matches!(
            clean_xml_tags(plain),
            Cow::Borrowed("No tags here")
        ));
    }

    #[test]
    fn test_clean_xml_tags_unclosed() {
        let unclosed = "<think>Drafting thoughts...\nHere is the answer: 42";
        let res = clean_xml_tags(unclosed);
        assert!(res.contains("Here is the answer: 42"));
        assert!(!res.contains("<think>"));
    }

    #[test]
    fn test_clean_xml_tags_standalone() {
        let standalone = "Answer text </think> more text";
        assert_eq!(
            clean_xml_tags(standalone).as_ref(),
            "Answer text  more text"
        );
    }

    #[test]
    fn test_clean_xml_tags_with_angle_brackets() {
        let text = "<think>if a < b and c < d then do something</think>Visible answer";
        assert_eq!(clean_xml_tags(text).as_ref(), "Visible answer");
    }

    #[test]
    fn test_repair_unclosed_markdown() {
        assert_eq!(
            repair_unclosed_markdown("```python\nprint('hello')").as_ref(),
            "```python\nprint('hello')\n```\n"
        );
        assert_eq!(
            repair_unclosed_markdown("```\ncode\n").as_ref(),
            "```\ncode\n```\n"
        );
        assert_eq!(
            repair_unclosed_markdown("Check `foo for details").as_ref(),
            "Check `foo for details`"
        );
        assert_eq!(
            repair_unclosed_markdown("Line with `odd and `another\nNext line").as_ref(),
            "Line with `odd and `another\nNext line"
        );
        assert_eq!(
            repair_unclosed_markdown("Line with `odd\nAnother `odd").as_ref(),
            "Line with `odd`\nAnother `odd`"
        );
        let fenced = "```bash\necho `date\n```";
        let fenced_res = repair_unclosed_markdown(fenced);
        assert!(matches!(fenced_res, Cow::Borrowed(_)));
        assert_eq!(fenced_res.as_ref(), fenced);

        let balanced = "Here is `code` and:\n```\nhello\n```\nDone.";
        let balanced_res = repair_unclosed_markdown(balanced);
        assert!(matches!(balanced_res, Cow::Borrowed(_)));
        assert_eq!(balanced_res.as_ref(), balanced);

        // CommonMark inline backtick-quoted fences & 4-backtick / tilde nesting
        let inline_fence = "اینلاین: ` ```xml ` و ادامه";
        let inline_res = repair_unclosed_markdown(inline_fence);
        assert!(matches!(inline_res, Cow::Borrowed(_)));
        assert_eq!(inline_res.as_ref(), inline_fence);

        let nested_4 = "````markdown\n```rust\nfn main() {}\n```\n````\n";
        let nested_4_res = repair_unclosed_markdown(nested_4);
        assert!(matches!(nested_4_res, Cow::Borrowed(_)));
        assert_eq!(nested_4_res.as_ref(), nested_4);

        let unclosed_4 = "````markdown\n```rust\nfn main() {}\n```";
        assert_eq!(
            repair_unclosed_markdown(unclosed_4).as_ref(),
            "````markdown\n```rust\nfn main() {}\n```\n````\n"
        );

        let nested_tilde = "~~~python\nprint('```')\n~~~";
        assert!(matches!(
            repair_unclosed_markdown(nested_tilde),
            Cow::Borrowed(_)
        ));
    }

    #[test]
    fn test_repair_telegram_html() {
        assert_eq!(
            repair_telegram_html("<b>bold <i>italic").as_ref(),
            "<b>bold <i>italic</i></b>"
        );
        assert_eq!(
            repair_telegram_html("<pre><code class=\"language-ts\">const x = 1;").as_ref(),
            "<pre><code class=\"language-ts\">const x = 1;</code></pre>"
        );
        assert_eq!(
            repair_telegram_html("<blockquote><tg-spoiler>secret").as_ref(),
            "<blockquote><tg-spoiler>secret</tg-spoiler></blockquote>"
        );
        assert_eq!(
            repair_telegram_html("<u>underline <s>strike").as_ref(),
            "<u>underline <s>strike</s></u>"
        );
        let valid = "<b>bold</b> and <i>italic</i>";
        let valid_res = repair_telegram_html(valid);
        assert!(matches!(valid_res, Cow::Borrowed(_)));
        assert_eq!(valid_res.as_ref(), valid);

        assert!(matches!(
            repair_telegram_html("plain text"),
            Cow::Borrowed("plain text")
        ));
        assert!(matches!(repair_telegram_html(""), Cow::Borrowed("")));
    }

    #[test]
    fn test_fast_redact_secrets_ffi() {
        let input = "Leak: sk-1234567890abcdefghijklmnopqrstuvwxyz and https://api.telegram.org/bot1234567890:AAH_testTokenForUnitTestOnly1234567/send";
        let mut out_len = 0usize;
        // SAFETY: `input` and `out_len` are valid for the duration of the FFI call.
        let ptr =
            unsafe { fast_redact_secrets(input.as_ptr(), input.len(), &mut out_len as *mut usize) };
        assert!(!ptr.is_null());
        assert!(out_len > 0);
        // SAFETY: `ptr` points to `out_len` valid bytes in thread-local scratch memory.
        let out_slice = unsafe { std::slice::from_raw_parts(ptr, out_len) };
        let out_str = std::str::from_utf8(out_slice).unwrap();
        assert!(out_str.contains("[REDACTED_AI_API_KEY]"));
        assert!(out_str.contains("[REDACTED_TELEGRAM_BOT_TOKEN]"));
        assert!(!out_str.contains("sk-1234567890"));

        let clean = "No secrets here";
        let mut clean_len = 0usize;
        // SAFETY: `clean` and `clean_len` are valid for the duration of the FFI call.
        let clean_ptr = unsafe {
            fast_redact_secrets(clean.as_ptr(), clean.len(), &mut clean_len as *mut usize)
        };
        assert!(clean_ptr.is_null());
        assert_eq!(clean_len, UNCHANGED_SENTINEL);
    }

    #[test]
    fn test_fast_resize_image_ffi() {
        let img = image::RgbImage::new(120, 80);
        let mut png = Vec::new();
        img.write_to(&mut std::io::Cursor::new(&mut png), image::ImageFormat::Png)
            .unwrap();

        let mut out_len = 0usize;
        // SAFETY: `png` and `out_len` are valid for the duration of the FFI call.
        let ptr = unsafe {
            fast_resize_image(png.as_ptr(), png.len(), 60, 80, &mut out_len as *mut usize)
        };
        assert!(!ptr.is_null());
        assert!(out_len > 0);
        // SAFETY: `ptr` points to `out_len` valid bytes in thread-local scratch memory.
        let out_slice = unsafe { std::slice::from_raw_parts(ptr, out_len) };
        assert_eq!(out_slice[0], 0xff);
        assert_eq!(out_slice[1], 0xd8);
    }

    #[test]
    fn test_fast_probe_ogg_opus_duration_ffi() {
        // SAFETY: Null pointer with zero length is explicitly guarded by the function.
        assert_eq!(
            unsafe { fast_probe_ogg_opus_duration(std::ptr::null(), 0) },
            -1.0
        );
        let not_ogg = b"NOT_OGG_STREAM";
        // SAFETY: `not_ogg` is a valid byte slice for the duration of the call.
        assert_eq!(
            unsafe { fast_probe_ogg_opus_duration(not_ogg.as_ptr(), not_ogg.len()) },
            -1.0
        );
    }

    #[test]
    fn test_unpack_length_prefixed_buffers_and_ffi_guards() {
        let mut packed = Vec::new();
        packed.extend_from_slice(&2u32.to_le_bytes());
        packed.extend_from_slice(&3u32.to_le_bytes());
        packed.extend_from_slice(b"abc");
        packed.extend_from_slice(&4u32.to_le_bytes());
        packed.extend_from_slice(b"wxyz");
        let unpacked = unpack_length_prefixed_buffers(&packed).unwrap();
        assert_eq!(unpacked, vec![b"abc".as_slice(), b"wxyz".as_slice()]);

        // Truncated payload must return None
        assert!(unpack_length_prefixed_buffers(&packed[..packed.len() - 1]).is_none());

        // Misaligned out_len must be rejected without dereferencing
        let mut raw_bytes = [0u8; 32];
        let misaligned = unsafe { raw_bytes.as_mut_ptr().add(1) as *mut usize };
        assert!(!is_valid_out_len_ptr(misaligned));
        let res = unsafe { fast_clean_xml_tags(b"hi".as_ptr(), 2, misaligned) };
        assert!(res.is_null());

        // Oversized length (> isize::MAX) must be rejected without calling from_raw_parts
        assert!(unsafe { read_byte_slice(b"hi".as_ptr(), (isize::MAX as usize) + 1) }.is_none());
    }

    #[test]
    fn test_quote_parser_ffi_endpoints() {
        let text = "😀 hello";
        let entities = r#"[{"type":"bold","offset":3,"length":5}]"#;
        let mut out_len = 0usize;
        // SAFETY: Valid slice pointers and writable `out_len`.
        let ptr = unsafe {
            fast_apply_entities_to_markdown(
                text.as_ptr(),
                text.len(),
                entities.as_ptr(),
                entities.len(),
                &mut out_len as *mut usize,
            )
        };
        assert!(!ptr.is_null());
        // SAFETY: `ptr` points to `out_len` valid UTF-8 bytes in thread-local scratch memory.
        let out_str =
            std::str::from_utf8(unsafe { std::slice::from_raw_parts(ptr, out_len) }).unwrap();
        assert_eq!(out_str, "😀 **hello**");

        let msg_json =
            r#"{"quote":{"text":"hi","entities":[{"type":"code","offset":0,"length":2}]}}"#;
        let mut quote_len = 0usize;
        // SAFETY: Valid slice pointers and writable `quote_len`.
        let q_ptr = unsafe {
            fast_extract_quote_from_message(
                msg_json.as_ptr(),
                msg_json.len(),
                &mut quote_len as *mut usize,
            )
        };
        assert!(!q_ptr.is_null());
        // SAFETY: `q_ptr` points to `quote_len` valid UTF-8 bytes in thread-local scratch memory.
        let q_str =
            std::str::from_utf8(unsafe { std::slice::from_raw_parts(q_ptr, quote_len) }).unwrap();
        let parsed: serde_json::Value = serde_json::from_str(q_str).unwrap();
        assert_eq!(parsed["text"], "hi");
        assert_eq!(parsed["formattedText"], "`hi`");

        let rich_json = r#"[{"type":"spoiler","text":"secret"}]"#;
        let mut rich_len = 0usize;
        // SAFETY: Valid slice pointers and writable `rich_len`.
        let r_ptr = unsafe {
            fast_extract_rich_text_to_markdown(
                rich_json.as_ptr(),
                rich_json.len(),
                &mut rich_len as *mut usize,
            )
        };
        assert!(!r_ptr.is_null());
        // SAFETY: `r_ptr` points to `rich_len` valid UTF-8 bytes in thread-local scratch memory.
        let r_str =
            std::str::from_utf8(unsafe { std::slice::from_raw_parts(r_ptr, rich_len) }).unwrap();
        assert_eq!(r_str, "||secret||");
    }

    #[test]
    fn test_market_nlp_ffi_exports() {
        let num_in = "دو و نیم میلیون";
        // SAFETY: `num_in` is a valid UTF-8 byte slice for the duration of the call.
        let parsed = unsafe { fast_parse_persian_number(num_in.as_ptr(), num_in.len()) };
        assert_eq!(parsed, 2_500_000.0);

        // SAFETY: Null pointer with zero length is guarded and returns NaN.
        let invalid = unsafe { fast_parse_persian_number(std::ptr::null(), 0) };
        assert!(invalid.is_nan());

        let mut out_len = 0usize;
        let query = "۵۰ تا استارز چنده";
        // SAFETY: `query` and `out_len` are valid for the duration of the FFI call.
        let ptr = unsafe {
            fast_match_instant_price_trigger(
                query.as_ptr(),
                query.len(),
                &mut out_len as *mut usize,
            )
        };
        assert!(!ptr.is_null());
        assert!(out_len > 0);
        // SAFETY: `ptr` points to `out_len` valid UTF-8 bytes in thread-local scratch.
        let json =
            std::str::from_utf8(unsafe { std::slice::from_raw_parts(ptr, out_len) }).unwrap();
        assert!(json.contains("\"item\":\"stars\""));
        assert!(json.contains("\"amount\":50.0"));

        let non_match = "سلام چطوری";
        // SAFETY: `non_match` and `out_len` are valid for the duration of the FFI call.
        let miss_ptr = unsafe {
            fast_match_instant_price_trigger(
                non_match.as_ptr(),
                non_match.len(),
                &mut out_len as *mut usize,
            )
        };
        assert!(miss_ptr.is_null());
        assert_eq!(out_len, 0);

        let asset = "دلار";
        // SAFETY: `asset` and `out_len` are valid for the duration of the FFI call.
        let asset_ptr = unsafe {
            fast_resolve_asset_item(
                asset.as_ptr(),
                asset.len(),
                std::ptr::null(),
                0,
                &mut out_len as *mut usize,
            )
        };
        assert!(!asset_ptr.is_null());
        // SAFETY: `asset_ptr` points to `out_len` valid UTF-8 bytes in thread-local scratch.
        let asset_json =
            std::str::from_utf8(unsafe { std::slice::from_raw_parts(asset_ptr, out_len) }).unwrap();
        assert!(asset_json.contains("\"item\":\"price_dollar_rl\""));
    }
}
