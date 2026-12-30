use serde::Serialize;
use std::fs::File;
use std::io::{Cursor, Read, Seek, SeekFrom};
use std::path::Path;

#[derive(Debug, Default, Serialize)]
pub struct MediaProbeInfo {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub duration: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub width: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub height: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub codec_name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub bit_rate: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub size: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub format_name: Option<String>,
}

#[inline]
fn be16(b: &[u8]) -> u16 {
    u16::from_be_bytes([b[0], b[1]])
}
#[inline]
fn be32(b: &[u8]) -> u32 {
    u32::from_be_bytes([b[0], b[1], b[2], b[3]])
}
#[inline]
fn be64(b: &[u8]) -> u64 {
    u64::from_be_bytes([b[0], b[1], b[2], b[3], b[4], b[5], b[6], b[7]])
}
#[inline]
fn le32(b: &[u8]) -> u32 {
    u32::from_le_bytes([b[0], b[1], b[2], b[3]])
}

pub fn probe_media_file(path: &Path) -> Option<MediaProbeInfo> {
    let mut file = File::open(path).ok()?;
    let size = file.metadata().ok()?.len();
    if size < 8 {
        return None;
    }
    let mut head = vec![0u8; size.min(256 * 1024) as usize];
    let n = file.read(&mut head).ok()?;
    head.truncate(n);
    if head.len() < 8 {
        return None;
    }

    // 1. Images (header-only via `image` crate, zero pixel decoding)
    if let Some(img) = probe_image_bytes(&head, size) {
        return Some(img);
    }

    // 2. ISOBMFF (MP4 / M4A / MOV / 3GP)
    if head.len() >= 12 && &head[4..8] == b"ftyp" {
        if let Some(info) = probe_mp4(&mut file, &head, size) {
            if info.duration.is_some() || info.width.is_some() {
                return Some(info);
            }
        }
    }

    // 3. EBML (WebM / Matroska)
    if head.starts_with(&[0x1A, 0x45, 0xDF, 0xA3]) {
        if let Some(mut info) = probe_ebml(&head) {
            info.size = Some(size);
            if info.duration.is_some() || info.width.is_some() {
                return Some(info);
            }
        }
    }

    // 4. Ogg (Opus — reuses crates/bot_core/src/media/opus.rs)
    if head.len() >= 28 && head.starts_with(b"OggS") {
        let probe_buf = read_ogg_head_tail(&mut file, &head, size)?;
        if let Some(dur) = crate::media::opus::probe_ogg_opus_duration(&probe_buf) {
            return Some(MediaProbeInfo {
                duration: Some(dur),
                codec_name: Some("opus".into()),
                bit_rate: (dur > 0.0).then(|| ((size as f64 * 8.0) / dur) as u64),
                size: Some(size),
                format_name: Some("ogg".into()),
                ..Default::default()
            });
        }
    }

    // 5. WAV
    if head.len() >= 44 && head.starts_with(b"RIFF") && &head[8..12] == b"WAVE" {
        return probe_wav(&head, size);
    }

    // 6. FLAC
    if head.len() >= 42 && head.starts_with(b"fLaC") {
        return probe_flac(&head, size);
    }

    // 7. MP3
    probe_mp3(&mut file, &head, size)
}

fn probe_image_bytes(head: &[u8], size: u64) -> Option<MediaProbeInfo> {
    let reader = image::ImageReader::new(Cursor::new(head))
        .with_guessed_format()
        .ok()?;
    let fmt = reader.format()?;
    let (codec, format) = match fmt {
        image::ImageFormat::Png => ("png", "png_pipe"),
        image::ImageFormat::Jpeg => ("mjpeg", "image2"),
        image::ImageFormat::Gif => ("gif", "gif"),
        image::ImageFormat::WebP => ("webp", "webp_pipe"),
        image::ImageFormat::Bmp => ("bmp", "bmp_pipe"),
        _ => return None,
    };
    let (w, h) = reader.into_dimensions().ok()?;
    Some(MediaProbeInfo {
        width: Some(w),
        height: Some(h),
        codec_name: Some(codec.into()),
        format_name: Some(format.into()),
        size: Some(size),
        ..Default::default()
    })
}

fn read_ogg_head_tail(file: &mut File, head: &[u8], size: u64) -> Option<Vec<u8>> {
    let tail_start = size.saturating_sub(128 * 1024);
    let mut buf = if tail_start <= head.len() as u64 {
        let mut b = head.to_vec();
        if size > head.len() as u64 && size <= 1024 * 1024 {
            file.seek(SeekFrom::Start(head.len() as u64)).ok()?;
            let _ = file.read_to_end(&mut b);
        }
        b
    } else {
        let mut b = Vec::with_capacity(head.len().min(4096) + 128 * 1024);
        b.extend_from_slice(&head[..head.len().min(4096)]);
        file.seek(SeekFrom::Start(tail_start)).ok()?;
        let _ = file.read_to_end(&mut b);
        b
    };
    if buf.is_empty() {
        None
    } else {
        Some(buf.split_off(0))
    }
}

fn read_mp4_moov(file: &mut File, head: &[u8], file_size: u64) -> Option<Vec<u8>> {
    let mut offset = 0u64;
    while offset + 8 <= file_size {
        let mut hdr = [0u8; 16];
        let hdr_len_in = if (offset as usize) + 16 <= head.len() {
            hdr.copy_from_slice(&head[offset as usize..(offset as usize) + 16]);
            16
        } else {
            file.seek(SeekFrom::Start(offset)).ok()?;
            let mut n = file.read(&mut hdr[..8]).ok()?;
            if n < 8 {
                return None;
            }
            if be32(&hdr[..4]) == 1 {
                n += file.read(&mut hdr[8..16]).ok()?;
                if n < 16 {
                    return None;
                }
            }
            n
        };
        let _ = hdr_len_in;
        let size32 = be32(&hdr[..4]) as u64;
        let (box_size, hdr_len) = match size32 {
            1 => (be64(&hdr[8..16]), 16u64),
            0 => (file_size - offset, 8u64),
            _ => (size32, 8u64),
        };
        if box_size < hdr_len || offset + box_size > file_size {
            return None;
        }
        if &hdr[4..8] == b"moov" {
            let len = usize::try_from(box_size - hdr_len)
                .ok()
                .filter(|&l| l <= 8 * 1024 * 1024)?;
            let start = offset + hdr_len;
            if (start as usize) + len <= head.len() {
                return Some(head[start as usize..(start as usize) + len].to_vec());
            }
            file.seek(SeekFrom::Start(start)).ok()?;
            let mut buf = vec![0u8; len];
            file.read_exact(&mut buf).ok()?;
            return Some(buf);
        }
        offset += box_size;
    }
    None
}

fn walk_mp4_boxes<'a>(data: &'a [u8], mut f: impl FnMut(&'a [u8], &'a [u8])) {
    let mut off = 0usize;
    while off + 8 <= data.len() {
        let size32 = be32(&data[off..off + 4]) as usize;
        let (box_size, hdr) = match size32 {
            1 if off + 16 <= data.len() => (be64(&data[off + 8..off + 16]) as usize, 16),
            0 => (data.len() - off, 8),
            _ => (size32, 8),
        };
        if box_size < hdr || off + box_size > data.len() {
            break;
        }
        f(&data[off + 4..off + 8], &data[off + hdr..off + box_size]);
        off += box_size;
    }
}

fn probe_mp4(file: &mut File, head: &[u8], size: u64) -> Option<MediaProbeInfo> {
    let moov = read_mp4_moov(file, head, size)?;
    let mut info = MediaProbeInfo {
        format_name: Some("mov,mp4,m4a,3gp,3g2,mj2".into()),
        size: Some(size),
        ..Default::default()
    };
    let (mut video_codec, mut audio_codec) = (None, None);

    walk_mp4_boxes(&moov, |ty, body| {
        if ty == b"mvhd" && body.len() >= 20 {
            let (ts, dur) = if body[0] == 1 && body.len() >= 32 {
                (be32(&body[20..24]), be64(&body[24..32]))
            } else {
                (be32(&body[12..16]), be32(&body[16..20]) as u64)
            };
            if ts > 0 && dur > 0 {
                let secs = dur as f64 / ts as f64;
                if secs.is_finite() && secs > 0.0 {
                    info.duration = Some(secs);
                    info.bit_rate = Some(((size as f64 * 8.0) / secs) as u64);
                }
            }
        } else if ty == b"trak" {
            let (mut is_vid, mut is_aud, mut tk_w, mut tk_h) = (false, false, None, None);
            walk_mp4_boxes(body, |sub_ty, sub| {
                if sub_ty == b"tkhd" && sub.len() >= 84 {
                    let dim_off = if sub[0] == 1 { 88 } else { 76 };
                    if sub.len() >= dim_off + 8 {
                        let (w, h) = (
                            be32(&sub[dim_off..dim_off + 4]) >> 16,
                            be32(&sub[dim_off + 4..dim_off + 8]) >> 16,
                        );
                        if w > 0 && h > 0 {
                            tk_w = Some(w);
                            tk_h = Some(h);
                        }
                    }
                } else if sub_ty == b"mdia" {
                    walk_mp4_boxes(sub, |m_ty, m| {
                        if m_ty == b"hdlr" && m.len() >= 12 {
                            is_vid |= &m[8..12] == b"vide";
                            is_aud |= &m[8..12] == b"soun";
                        } else if m_ty == b"minf" {
                            walk_mp4_boxes(m, |mi_ty, mi| {
                                if mi_ty == b"stbl" {
                                    walk_mp4_boxes(mi, |s_ty, s| {
                                        if s_ty == b"stsd" && s.len() >= 16 {
                                            if let Ok(tag) = std::str::from_utf8(&s[12..16]) {
                                                let c = match tag {
                                                    "avc1" | "avc3" => "h264",
                                                    "hvc1" | "hev1" => "hevc",
                                                    "vp09" => "vp9",
                                                    "av01" => "av1",
                                                    "mp4a" => "aac",
                                                    "Opus" => "opus",
                                                    "ac-3" => "ac3",
                                                    "ec-3" => "eac3",
                                                    "fLaC" => "flac",
                                                    o => o,
                                                };
                                                if is_vid {
                                                    video_codec = Some(c.into());
                                                } else if is_aud {
                                                    audio_codec = Some(c.into());
                                                }
                                            }
                                        }
                                    });
                                }
                            });
                        }
                    });
                }
            });
            if is_vid && tk_w.is_some() && info.width.is_none() {
                info.width = tk_w;
                info.height = tk_h;
            }
        }
    });

    info.codec_name = video_codec.or(audio_codec);
    Some(info)
}

fn read_vint(b: &[u8], pos: usize, mask_first: bool, max_len: usize) -> Option<(u64, usize)> {
    let first = *b.get(pos)?;
    if first == 0 {
        return None;
    }
    let len = first.leading_zeros() as usize + 1;
    if len > max_len || pos + len > b.len() {
        return None;
    }
    let mask = if mask_first {
        if len == 8 {
            0
        } else {
            0xFFu8 >> len
        }
    } else {
        0xFF
    };
    let val = b[pos + 1..pos + len]
        .iter()
        .fold((first & mask) as u64, |acc, &x| (acc << 8) | x as u64);
    Some((val, len))
}

fn probe_ebml(head: &[u8]) -> Option<MediaProbeInfo> {
    let mut info = MediaProbeInfo {
        format_name: Some("matroska,webm".into()),
        ..Default::default()
    };
    let (mut scale, mut raw_dur, mut pos) = (1_000_000u64, None, 0usize);

    while pos + 2 < head.len() {
        let (id, il) = read_vint(head, pos, false, 4)?;
        let (sz, sl) = read_vint(head, pos + il, true, 8)?;
        let data_pos = pos + il + sl;
        let is_master = matches!(
            id,
            0x1A45DFA3 | 0x18538067 | 0x1549A966 | 0x1654AE6B | 0xAE | 0xE0
        );
        if is_master || sz == u64::MAX || sz == ((1u64 << (7 * sl)) - 1) {
            pos = data_pos;
            continue;
        }
        let end = data_pos
            .checked_add(sz as usize)
            .filter(|&e| e <= head.len())?;
        let val = &head[data_pos..end];
        let uint = || val.iter().take(8).fold(0u64, |a, &b| (a << 8) | b as u64);
        match id {
            0x2AD7B1 => scale = uint().max(1),
            0x4489 => {
                raw_dur = match val.len() {
                    4 => Some(f32::from_be_bytes(val.try_into().ok()?) as f64),
                    8 => Some(f64::from_be_bytes(val.try_into().ok()?)),
                    _ => None,
                }
            }
            0xB0 if info.width.is_none() => info.width = Some(uint() as u32),
            0xBA if info.height.is_none() => info.height = Some(uint() as u32),
            0x86 if info.codec_name.is_none() => {
                if let Ok(s) = std::str::from_utf8(val) {
                    info.codec_name = Some(
                        match s {
                            "V_VP8" => "vp8",
                            "V_VP9" => "vp9",
                            "V_AV1" => "av1",
                            "V_MPEG4/ISO/AVC" => "h264",
                            "V_MPEGH/ISO/HEVC" => "hevc",
                            "A_OPUS" => "opus",
                            "A_VORBIS" => "vorbis",
                            "A_AAC" => "aac",
                            o => o,
                        }
                        .into(),
                    );
                }
            }
            _ => {}
        }
        pos = end;
    }

    if let Some(secs) = raw_dur
        .map(|t| t * scale as f64 / 1e9)
        .filter(|d| d.is_finite() && *d > 0.0)
    {
        info.duration = Some(secs);
    }
    Some(info)
}

fn probe_wav(head: &[u8], size: u64) -> Option<MediaProbeInfo> {
    let (mut byte_rate, mut data_size, mut off) = (0u32, 0u32, 12usize);
    while off + 8 <= head.len() {
        let id = &head[off..off + 4];
        let sz = le32(&head[off + 4..off + 8]);
        if id == b"fmt " && off + 20 <= head.len() {
            byte_rate = le32(&head[off + 16..off + 20]);
        } else if id == b"data" {
            data_size = sz;
            break;
        }
        let next = off + 8 + sz as usize + (sz as usize & 1);
        if next <= off {
            break;
        }
        off = next;
    }
    (byte_rate > 0 && data_size > 0).then(|| MediaProbeInfo {
        duration: Some(data_size as f64 / byte_rate as f64),
        codec_name: Some("pcm_s16le".into()),
        bit_rate: Some(byte_rate as u64 * 8),
        size: Some(size),
        format_name: Some("wav".into()),
        ..Default::default()
    })
}

fn probe_flac(head: &[u8], size: u64) -> Option<MediaProbeInfo> {
    if (head[4] & 0x7F) != 0 || head.len() < 42 {
        return None;
    }
    let si = &head[8..42];
    let sr = ((si[10] as u32) << 12) | ((si[11] as u32) << 4) | ((si[12] as u32) >> 4);
    let samples = (((si[13] & 0x0F) as u64) << 32) | (be32(&si[14..18]) as u64);
    (sr > 0 && samples > 0).then(|| {
        let dur = samples as f64 / sr as f64;
        MediaProbeInfo {
            duration: Some(dur),
            codec_name: Some("flac".into()),
            bit_rate: (dur > 0.0).then(|| (size as f64 * 8.0 / dur) as u64),
            size: Some(size),
            format_name: Some("flac".into()),
            ..Default::default()
        }
    })
}

fn probe_mp3(file: &mut File, head: &[u8], size: u64) -> Option<MediaProbeInfo> {
    const BR_V1: [u32; 16] = [
        0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320, 0,
    ];
    const BR_V2: [u32; 16] = [
        0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160, 0,
    ];
    const SR: [[u32; 4]; 4] = [
        [11025, 12000, 8000, 0],
        [0; 4],
        [22050, 24000, 16000, 0],
        [44100, 48000, 32000, 0],
    ];

    let start = if head.len() >= 10 && head.starts_with(b"ID3") {
        10 + (((head[6] & 0x7F) as usize) << 21
            | ((head[7] & 0x7F) as usize) << 14
            | ((head[8] & 0x7F) as usize) << 7
            | (head[9] & 0x7F) as usize)
    } else {
        0
    };

    let tmp_buf: Vec<u8>;
    let slice = if start + 128 <= head.len() {
        &head[start..]
    } else if (start as u64) + 4 < size {
        file.seek(SeekFrom::Start(start as u64)).ok()?;
        let mut t = vec![0u8; (size - start as u64).min(16 * 1024) as usize];
        let n = file.read(&mut t).ok()?;
        t.truncate(n);
        tmp_buf = t;
        &tmp_buf
    } else {
        return None;
    };

    for i in 0..slice.len().saturating_sub(48) {
        if slice[i] != 0xFF || (slice[i + 1] & 0xE0) != 0xE0 {
            continue;
        }
        let (ver, layer) = (((slice[i + 1] >> 3) & 3) as usize, (slice[i + 1] >> 1) & 3);
        let (br_i, sr_i, ch) = (
            ((slice[i + 2] >> 4) & 0xF) as usize,
            ((slice[i + 2] >> 2) & 3) as usize,
            (slice[i + 3] >> 6) & 3,
        );
        if ver == 1 || layer != 1 || br_i == 0 || br_i == 15 || sr_i == 3 {
            continue;
        }
        let (sr, kbps) = (
            SR[ver][sr_i],
            if ver == 3 { BR_V1[br_i] } else { BR_V2[br_i] },
        );
        if sr == 0 || kbps == 0 {
            continue;
        }

        let spf = if ver == 3 { 1152.0 } else { 576.0 };
        let side = match (ver == 3, ch == 3) {
            (true, true) => 17,
            (true, false) => 32,
            (false, true) => 9,
            (false, false) => 17,
        };
        let xing = i + 4 + side;
        let frames = if xing + 12 <= slice.len()
            && (&slice[xing..xing + 4] == b"Xing" || &slice[xing..xing + 4] == b"Info")
            && (be32(&slice[xing + 4..xing + 8]) & 1) != 0
        {
            Some(be32(&slice[xing + 8..xing + 12]))
        } else if i + 54 <= slice.len() && &slice[i + 36..i + 40] == b"VBRI" {
            Some(be32(&slice[i + 50..i + 54]))
        } else {
            None
        };

        let (dur, bit_rate) = if let Some(f) = frames.filter(|&f| f > 0) {
            let d = f as f64 * spf / sr as f64;
            (d, (d > 0.0).then(|| (size as f64 * 8.0 / d) as u64))
        } else {
            (
                size.saturating_sub((start + i) as u64) as f64 * 8.0 / (kbps as f64 * 1000.0),
                Some(kbps as u64 * 1000),
            )
        };
        if dur > 0.0 && dur.is_finite() {
            return Some(MediaProbeInfo {
                duration: Some(dur),
                codec_name: Some("mp3".into()),
                bit_rate,
                size: Some(size),
                format_name: Some("mp3".into()),
                ..Default::default()
            });
        }
    }
    let _ = be16;
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn probes_wav_and_png() {
        let mut wav = Vec::from(*b"RIFF\x24\xb1\x02\x00WAVEfmt \x10\x00\x00\x00\x01\x00\x02\x00\x44\xac\x00\x00\x10\xb1\x02\x00\x04\x00\x10\x00data");
        wav.extend_from_slice(&352800u32.to_le_bytes());
        assert!((probe_wav(&wav, 400_000).unwrap().duration.unwrap() - 2.0).abs() < 0.001);

        let mut png = Vec::new();
        image::RgbImage::new(32, 18)
            .write_to(&mut Cursor::new(&mut png), image::ImageFormat::Png)
            .unwrap();
        let img = probe_image_bytes(&png, png.len() as u64).unwrap();
        assert_eq!((img.width, img.height), (Some(32), Some(18)));
    }
}
