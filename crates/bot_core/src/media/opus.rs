/// Native Ogg Opus header prober and duration calculator.
/// Operates directly on in-memory buffers with zero disk I/O or subprocesses.
#[allow(dead_code)]
pub fn probe_ogg_opus_duration(bytes: &[u8]) -> Option<f64> {
    if bytes.len() < 28 || &bytes[0..4] != b"OggS" {
        return None;
    }

    // 1. Require OpusHead packet so non-Opus Ogg streams (Vorbis/FLAC) are rejected
    let search_window = bytes.len().min(1024);
    let head_pos = bytes[..search_window]
        .windows(8)
        .position(|w| w == b"OpusHead")?;

    if head_pos + 12 > bytes.len() {
        return None;
    }
    let pre_skip = u16::from_le_bytes([bytes[head_pos + 10], bytes[head_pos + 11]]);

    // Extract the BOS page bitstream serial number (bytes 14..18 of the page containing OpusHead).
    let bos_page_start = bytes[..head_pos]
        .windows(4)
        .rposition(|w| w == b"OggS")
        .unwrap_or(0);
    if bos_page_start + 18 > bytes.len() {
        return None;
    }
    let bos_serial = &bytes[bos_page_start + 14..bos_page_start + 18];

    // 2. Scan backwards for the last valid OggS page header with matching BOS serial and granule > 0.
    // An Ogg page cannot exceed 65,307 bytes, so search within the last 128KB.
    let scan_limit = bytes.len().saturating_sub(128 * 1024);
    let scan_start = bytes.len().saturating_sub(27);

    for i in (scan_limit..=scan_start).rev() {
        if &bytes[i..i + 4] == b"OggS" {
            // Validate stream structure version (must be 0 per RFC 3533)
            if bytes[i + 4] != 0 {
                continue;
            }
            // Validate header type flags (only bits 0x01, 0x02, 0x04 are valid)
            if (bytes[i + 5] & !0x07) != 0 {
                continue;
            }
            // Match BOS bitstream serial number so multiplexed streams or payload syncs are ignored
            if &bytes[i + 14..i + 18] != bos_serial {
                continue;
            }
            let granule_bytes: [u8; 8] = match bytes[i + 6..i + 14].try_into() {
                Ok(b) => b,
                Err(_) => continue,
            };
            let granule = i64::from_le_bytes(granule_bytes);
            if granule <= 0 {
                continue;
            }
            let samples = granule - (pre_skip as i64);
            if samples <= 0 {
                continue;
            }
            let duration = (samples as f64) / 48000.0;
            if duration.is_finite() && duration > 0.0 {
                return Some(duration);
            }
        }
    }

    None
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_invalid_buffer() {
        assert_eq!(probe_ogg_opus_duration(&[]), None);
        assert_eq!(probe_ogg_opus_duration(b"RIFF....WAVE"), None);
        assert_eq!(probe_ogg_opus_duration(b"OggS short"), None);
    }

    #[test]
    fn test_valid_synthesized_ogg_opus() {
        // Construct a minimal synthetic Ogg Opus stream with OpusHead and last OggS page
        let mut buf = Vec::new();

        // First OggS page
        buf.extend_from_slice(b"OggS");
        buf.extend_from_slice(&[0; 2]); // version, header type
        buf.extend_from_slice(&0i64.to_le_bytes()); // granule 0
        buf.extend_from_slice(&[1, 0, 0, 0]); // serial
        buf.extend_from_slice(&[0, 0, 0, 0]); // seq
        buf.extend_from_slice(&[0, 0, 0, 0]); // checksum
        buf.push(1); // 1 segment
        buf.push(19); // segment len 19

        // OpusHead packet: "OpusHead" + version(1) + channels(1) + preskip(312) + rate(48000)
        buf.extend_from_slice(b"OpusHead");
        buf.push(1); // version
        buf.push(1); // channels
        buf.extend_from_slice(&312u16.to_le_bytes()); // preskip = 312 samples
        buf.extend_from_slice(&48000u32.to_le_bytes());
        buf.extend_from_slice(&[0; 3]);

        // Final OggS page at the end with granule = 96312 (representing 96000 samples = 2.0 seconds)
        buf.extend_from_slice(b"OggS");
        buf.extend_from_slice(&[0; 2]);
        buf.extend_from_slice(&96312i64.to_le_bytes()); // granule = 96312
        buf.extend_from_slice(&[1, 0, 0, 0]);
        buf.extend_from_slice(&[1, 0, 0, 0]);
        buf.extend_from_slice(&[0, 0, 0, 0]);
        buf.push(0); // 0 segments

        let dur = probe_ogg_opus_duration(&buf);
        assert!(dur.is_some());
        let d = dur.unwrap();
        // 96312 - 312 = 96000 samples / 48000 = 2.0s
        assert!((d - 2.0).abs() < 1e-4);
    }

    #[test]
    fn test_ogg_opus_with_trailing_eos_page_granule_zero() {
        let mut buf = Vec::new();

        // Page 1: OpusHead
        buf.extend_from_slice(b"OggS");
        buf.extend_from_slice(&[0, 2]); // version 0, BOS
        buf.extend_from_slice(&0i64.to_le_bytes()); // granule 0
        buf.extend_from_slice(&[1, 0, 0, 0]); // serial
        buf.extend_from_slice(&[0, 0, 0, 0]); // seq
        buf.extend_from_slice(&[0, 0, 0, 0]); // checksum
        buf.push(1); // 1 segment
        buf.push(19);

        buf.extend_from_slice(b"OpusHead");
        buf.push(1);
        buf.push(1);
        buf.extend_from_slice(&312u16.to_le_bytes());
        buf.extend_from_slice(&48000u32.to_le_bytes());
        buf.extend_from_slice(&[0; 3]);

        // Page 2: Audio page with granule = 96312 (2.0s)
        buf.extend_from_slice(b"OggS");
        buf.extend_from_slice(&[0, 0]);
        buf.extend_from_slice(&96312i64.to_le_bytes());
        buf.extend_from_slice(&[1, 0, 0, 0]);
        buf.extend_from_slice(&[1, 0, 0, 0]);
        buf.extend_from_slice(&[0, 0, 0, 0]);
        buf.push(1);
        buf.push(10);
        buf.extend_from_slice(&[0xaa; 10]);

        // Page 3: Trailing EOS page with granule = -1 (no packet ending here)
        buf.extend_from_slice(b"OggS");
        buf.extend_from_slice(&[0, 4]); // EOS flag
        buf.extend_from_slice(&(-1i64).to_le_bytes()); // granule -1
        buf.extend_from_slice(&[1, 0, 0, 0]);
        buf.extend_from_slice(&[2, 0, 0, 0]);
        buf.extend_from_slice(&[0, 0, 0, 0]);
        buf.push(0);

        // Prober should skip trailing page with granule -1 and resolve duration from page 2
        let dur = probe_ogg_opus_duration(&buf);
        assert!(dur.is_some());
        let d = dur.unwrap();
        assert!((d - 2.0).abs() < 1e-4);
    }

    #[test]
    fn test_ogg_opus_ignores_mismatched_serial_page() {
        let mut buf = Vec::new();
        buf.extend_from_slice(b"OggS");
        buf.extend_from_slice(&[0, 2]);
        buf.extend_from_slice(&0i64.to_le_bytes());
        buf.extend_from_slice(&[7, 0, 0, 0]); // serial = 7
        buf.extend_from_slice(&[0; 8]);
        buf.push(1);
        buf.push(19);
        buf.extend_from_slice(b"OpusHead");
        buf.push(1);
        buf.push(1);
        buf.extend_from_slice(&312u16.to_le_bytes());
        buf.extend_from_slice(&48000u32.to_le_bytes());
        buf.extend_from_slice(&[0; 3]);

        // Valid page with serial = 7 (2.0s)
        buf.extend_from_slice(b"OggS");
        buf.extend_from_slice(&[0, 0]);
        buf.extend_from_slice(&96312i64.to_le_bytes());
        buf.extend_from_slice(&[7, 0, 0, 0]);
        buf.extend_from_slice(&[1, 0, 0, 0]);
        buf.extend_from_slice(&[0; 4]);
        buf.push(0);

        // Trailing page with wrong serial = 99 (bogus 100s granule)
        buf.extend_from_slice(b"OggS");
        buf.extend_from_slice(&[0, 4]);
        buf.extend_from_slice(&4_800_312i64.to_le_bytes());
        buf.extend_from_slice(&[99, 0, 0, 0]);
        buf.extend_from_slice(&[2, 0, 0, 0]);
        buf.extend_from_slice(&[0; 4]);
        buf.push(0);

        let d = probe_ogg_opus_duration(&buf).unwrap();
        assert!((d - 2.0).abs() < 1e-4, "expected 2.0s, got {d}");
    }
}
