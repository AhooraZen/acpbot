use flate2::read::{DeflateDecoder, ZlibDecoder};
use memchr::memmem;
use regex::bytes::Regex;
use std::io::Read;
use std::sync::LazyLock;

const MAX_VALID_PAGES: u32 = 50_000;
const MAX_FLATE_STREAMS: usize = 40;
const MAX_COMPRESSED_STREAM_BYTES: usize = 256 * 1024;
const MAX_DECOMPRESSED_STREAM_BYTES: u64 = 4 * 1024 * 1024;

static DICT_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?s)<<(.{1,600}?)>>").expect("invariant: valid pdf dict regex"));
static TYPE_PAGES_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"/Type\s*/Pages\b").expect("invariant: valid pdf /Pages regex"));
static COUNT_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"/Count\s+(\d+)\b").expect("invariant: valid pdf /Count regex"));
static FORWARD_PAGES_COUNT_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?s)/Type\s*/Pages\b.{0,300}?/Count\s+(\d+)\b")
        .expect("invariant: valid pdf forward pages count regex")
});
static BACKWARD_COUNT_PAGES_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?s)/Count\s+(\d+)\b.{0,300}?/Type\s*/Pages\b")
        .expect("invariant: valid pdf backward count pages regex")
});
static LEAF_PAGE_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"/Type\s*/Page\b").expect("invariant: valid pdf leaf /Page regex")
});
static LINEARIZED_DICT_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?s)<<.{0,400}?/Linearized\b.{0,400}?>>")
        .expect("invariant: valid pdf linearized dict regex")
});
static LINEARIZED_N_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"/N\s+(\d+)\b").expect("invariant: valid pdf linearized /N regex")
});
static STREAM_HEADER_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?s)<<(.{1,400}?)>>\s*stream\r?\n")
        .expect("invariant: valid pdf stream header regex")
});

/// Returns true when the buffer contains `%PDF-` within the first 1024 bytes.
pub fn is_pdf_buffer(bytes: &[u8]) -> bool {
    if bytes.len() < 5 {
        return false;
    }
    let head = &bytes[..bytes.len().min(1024)];
    memmem::find(head, b"%PDF-").is_some()
}

fn parse_ascii_u32(bytes: &[u8]) -> Option<u32> {
    std::str::from_utf8(bytes).ok()?.parse::<u32>().ok()
}

fn extract_page_count_from_bytes(data: &[u8]) -> (u32, u32) {
    let mut pages_tree_max = 0u32;

    for caps in DICT_RE.captures_iter(data) {
        let Some(body) = caps.get(1).map(|m| m.as_bytes()) else {
            continue;
        };
        if !TYPE_PAGES_RE.is_match(body) {
            continue;
        }
        if let Some(count_caps) = COUNT_RE.captures(body) {
            if let Some(n) = count_caps
                .get(1)
                .and_then(|m| parse_ascii_u32(m.as_bytes()))
            {
                if n > pages_tree_max && n <= MAX_VALID_PAGES {
                    pages_tree_max = n;
                }
            }
        }
    }

    if pages_tree_max == 0 {
        for caps in FORWARD_PAGES_COUNT_RE.captures_iter(data) {
            if let Some(n) = caps.get(1).and_then(|m| parse_ascii_u32(m.as_bytes())) {
                if n > pages_tree_max && n <= MAX_VALID_PAGES {
                    pages_tree_max = n;
                }
            }
        }
        for caps in BACKWARD_COUNT_PAGES_RE.captures_iter(data) {
            if let Some(n) = caps.get(1).and_then(|m| parse_ascii_u32(m.as_bytes())) {
                if n > pages_tree_max && n <= MAX_VALID_PAGES {
                    pages_tree_max = n;
                }
            }
        }
    }

    // Match `/Type /Page` not immediately followed by an ASCII letter (rules out `/Pages`, `/PageMode`, etc.).
    let leaf_page_count = LEAF_PAGE_RE
        .find_iter(data)
        .filter(|m| data.get(m.end()).is_none_or(|b| !b.is_ascii_alphabetic()))
        .count() as u32;

    (pages_tree_max, leaf_page_count)
}

fn try_inflate_stream(slice: &[u8]) -> Option<Vec<u8>> {
    let mut out = Vec::with_capacity(slice.len().saturating_mul(2).min(64 * 1024));
    let mut zlib = ZlibDecoder::new(slice).take(MAX_DECOMPRESSED_STREAM_BYTES);
    if zlib.read_to_end(&mut out).is_ok() && !out.is_empty() {
        return Some(out);
    }
    out.clear();
    let mut deflate = DeflateDecoder::new(slice).take(MAX_DECOMPRESSED_STREAM_BYTES);
    if deflate.read_to_end(&mut out).is_ok() && !out.is_empty() {
        return Some(out);
    }
    None
}

/// Counts PDF pages cleanly from raw PDF bytes without copying the file to UTF-8/latin1.
pub fn count_pdf_pages(bytes: &[u8]) -> u32 {
    if bytes.len() < 5 {
        return 0;
    }

    // 1. Check Linearized PDF dictionary in first 4096 bytes
    let head = &bytes[..bytes.len().min(4096)];
    if let Some(lin_match) = LINEARIZED_DICT_RE.find(head) {
        if let Some(n_caps) = LINEARIZED_N_RE.captures(lin_match.as_bytes()) {
            if let Some(n) = n_caps.get(1).and_then(|m| parse_ascii_u32(m.as_bytes())) {
                if n > 0 && n <= MAX_VALID_PAGES {
                    return n;
                }
            }
        }
    }

    // 2. Scan uncompressed PDF objects
    let (pages_tree_max, leaf_page_count) = extract_page_count_from_bytes(bytes);
    if pages_tree_max > 0 && leaf_page_count > 0 {
        return pages_tree_max.max(leaf_page_count);
    }
    if pages_tree_max > 0 {
        return pages_tree_max;
    }
    if leaf_page_count > 0 {
        return leaf_page_count;
    }

    // 3. Scan compressed /FlateDecode object streams (PDF 1.5+ ObjStm/XRef)
    let mut max_from_streams = 0u32;
    let mut leaf_from_streams = 0u32;
    let mut inspected_streams = 0usize;

    for caps in STREAM_HEADER_RE.captures_iter(bytes) {
        if inspected_streams >= MAX_FLATE_STREAMS {
            break;
        }
        let Some(full) = caps.get(0) else {
            continue;
        };
        let Some(dict) = caps.get(1).map(|m| m.as_bytes()) else {
            continue;
        };
        if memmem::find(dict, b"/FlateDecode").is_none() {
            continue;
        }
        let data_start = full.end();
        let Some(rel_end) = memmem::find(&bytes[data_start..], b"endstream") else {
            continue;
        };
        let mut stream_end = data_start + rel_end;
        if stream_end > data_start && bytes[stream_end - 1] == b'\n' {
            stream_end -= 1;
        }
        if stream_end > data_start && bytes[stream_end - 1] == b'\r' {
            stream_end -= 1;
        }
        let byte_len = stream_end.saturating_sub(data_start);
        if byte_len == 0 || byte_len > MAX_COMPRESSED_STREAM_BYTES {
            continue;
        }
        inspected_streams += 1;

        let Some(decompressed) = try_inflate_stream(&bytes[data_start..stream_end]) else {
            continue;
        };
        let (tree_max, leaf_cnt) = extract_page_count_from_bytes(&decompressed);
        if tree_max > max_from_streams {
            max_from_streams = tree_max;
        }
        leaf_from_streams = leaf_from_streams.saturating_add(leaf_cnt);
    }

    if max_from_streams > 0 || leaf_from_streams > 0 {
        return max_from_streams.max(leaf_from_streams);
    }

    u32::from(is_pdf_buffer(bytes))
}

#[cfg(test)]
mod tests {
    use super::*;
    use flate2::{write::ZlibEncoder, Compression};
    use std::io::Write;

    #[test]
    fn checks_pdf_header_and_empty() {
        assert!(!is_pdf_buffer(b""));
        assert!(!is_pdf_buffer(b"hello world"));
        assert!(is_pdf_buffer(b"%PDF-1.7\n"));
        assert_eq!(count_pdf_pages(b"not a pdf"), 0);
    }

    #[test]
    fn counts_linearized_and_pages_tree_and_leaf_pages() {
        let lin = b"%PDF-1.5\n1 0 obj\n<< /Linearized 1 /L 1024 /N 14 /O 5 >>\nendobj";
        assert_eq!(count_pdf_pages(lin), 14);

        let std_pdf = b"%PDF-1.4\n1 0 obj << /Type /Pages /Count 7 >> endobj\n2 0 obj << /Type /Page >> endobj\n3 0 obj << /Type /PageMode /FullScreen >>";
        assert_eq!(count_pdf_pages(std_pdf), 7);

        let leaves_only =
            b"%PDF-1.4\n<< /Type /Page >> << /Type /Page >> << /Type /Page >> << /Type /Pages >>";
        assert_eq!(count_pdf_pages(leaves_only), 3);
    }

    #[test]
    fn counts_flate_compressed_object_stream_pages() {
        let inner = b"<< /Type /Pages /Count 9 >>\n<< /Type /Page >> << /Type /Page >>";
        let mut enc = ZlibEncoder::new(Vec::new(), Compression::default());
        enc.write_all(inner).unwrap();
        let compressed = enc.finish().unwrap();

        let mut pdf = Vec::from(
            &b"%PDF-1.6\n1 0 obj\n<< /Type /ObjStm /Filter /FlateDecode >>\nstream\n"[..],
        );
        pdf.extend_from_slice(&compressed);
        pdf.extend_from_slice(b"\nendstream\nendobj");

        assert_eq!(count_pdf_pages(&pdf), 9);
    }
}
