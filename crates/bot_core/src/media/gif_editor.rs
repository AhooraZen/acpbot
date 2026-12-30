use base64::Engine as _;
use image::codecs::gif::{GifEncoder, Repeat};
use image::codecs::jpeg::JpegEncoder;
use image::imageops::{self, FilterType};
use image::{Delay, DynamicImage, ExtendedColorType, Frame, ImageReader, Limits, RgbaImage};
use serde::{Deserialize, Serialize};
use std::fs::File;
use std::io::{BufReader, BufWriter, Read, Write};
use std::path::Path;
use std::process::{Command, Stdio};

use super::inpaint::{apply_inpaint_boxes, InpaintBoxSpec};
use super::text_render::{
    composite_pixmap_over_rgba, draw_coordinate_grid, draw_text_overlay,
    render_static_text_overlay, render_watermark_pixmap, TextEffect, TextOverlaySpec,
    WatermarkSpec,
};

const MAX_FRAMES: usize = 450;
const MAX_TOTAL_DECODED_GIF_FRAMES: usize = 2_000;
const MAX_TEXT_OVERLAYS: usize = 32;
const MAX_INPAINT_BOXES: usize = 32;
const MAX_START_TIME_SEC: f64 = 3600.0;
const MAX_TOTAL_RGBA_BYTES: usize = 384 * 1024 * 1024;
const MAX_DIM: u32 = 1440;
const MAX_SOURCE_GIF_DIM: u32 = 4096;
const DEFAULT_FPS: u32 = 15;
const DEFAULT_QUALITY: u8 = 70;
const GRID_JPEG_QUALITY: u8 = 82;

fn default_version() -> u32 {
    1
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum GifEditOp {
    Edit,
    InspectGrid,
}

#[derive(Debug, Clone, Copy, Deserialize)]
pub struct CropSpec {
    pub x: f64,
    pub y: f64,
    pub w: f64,
    pub h: f64,
}

#[derive(Debug, Clone, Deserialize)]
pub struct GifEditSpec {
    #[allow(dead_code)]
    #[serde(default = "default_version")]
    pub version: u32,
    pub op: GifEditOp,
    pub input_path: String,
    #[serde(default)]
    pub output_path: Option<String>,
    #[serde(default)]
    pub max_width: Option<u32>,
    #[serde(default)]
    pub fps: Option<u32>,
    #[serde(default)]
    pub timestamp_sec: Option<f64>,
    #[serde(default)]
    pub inpaint_boxes: Vec<InpaintBoxSpec>,
    #[serde(default)]
    pub text_overlays: Vec<TextOverlaySpec>,
    #[serde(default)]
    pub watermark: Option<WatermarkSpec>,
    #[serde(default)]
    pub quality: Option<u8>,
    #[serde(default)]
    pub start_time_sec: Option<f64>,
    #[serde(default)]
    pub duration_sec: Option<f64>,
    #[serde(default)]
    pub speed: Option<f64>,
    #[serde(default)]
    pub reverse: Option<bool>,
    #[serde(default)]
    pub boomerang: Option<bool>,
    #[serde(default)]
    pub crop: Option<CropSpec>,
}

#[derive(Debug, Clone, Serialize)]
pub struct GifEditResult {
    pub ok: bool,
    pub width: u32,
    pub height: u32,
    pub frame_count: usize,
    pub duration_ms: u64,
    pub bytes: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub grid_jpeg_base64: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

impl GifEditResult {
    fn err(msg: impl Into<String>) -> Self {
        Self {
            ok: false,
            width: 0,
            height: 0,
            frame_count: 0,
            duration_ms: 0,
            bytes: 0,
            grid_jpeg_base64: None,
            error: Some(msg.into()),
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum InputKind {
    Gif,
    StaticImage,
    Video,
}

struct DecodedAnimation {
    frames: Vec<(RgbaImage, u64)>,
    width: u32,
    height: u32,
}

/// Entrypoint for FFI and CLI. Parses a JSON `GifEditSpec`, runs the requested
/// operation, and always returns a valid JSON-encoded `GifEditResult` without panicking.
pub fn execute_gif_edit_json(spec_json: &str) -> String {
    let result = match std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        execute_gif_edit_inner(spec_json)
    })) {
        Ok(Ok(res)) => res,
        Ok(Err(msg)) => GifEditResult::err(msg),
        Err(_) => GifEditResult::err("Internal panic during GIF edit execution"),
    };

    serde_json::to_string(&result).unwrap_or_else(|e| {
        format!(
            r#"{{"ok":false,"width":0,"height":0,"frame_count":0,"duration_ms":0,"bytes":0,"error":"JSON serialization failed: {e}"}}"#
        )
    })
}

fn execute_gif_edit_inner(spec_json: &str) -> Result<GifEditResult, String> {
    if spec_json.trim().is_empty() {
        return Err("Empty GIF edit JSON spec".to_string());
    }

    let spec: GifEditSpec =
        serde_json::from_str(spec_json).map_err(|e| format!("Invalid GIF edit JSON spec: {e}"))?;

    if spec.text_overlays.len() > MAX_TEXT_OVERLAYS {
        return Err(format!(
            "Too many text_overlays ({}, max {MAX_TEXT_OVERLAYS})",
            spec.text_overlays.len()
        ));
    }
    if spec.inpaint_boxes.len() > MAX_INPAINT_BOXES {
        return Err(format!(
            "Too many inpaint_boxes ({}, max {MAX_INPAINT_BOXES})",
            spec.inpaint_boxes.len()
        ));
    }

    validate_safe_media_path(&spec.input_path, "input_path")?;

    let input_path = Path::new(&spec.input_path);
    let input_kind = detect_input_kind(input_path)?;
    let start_sec = normalize_start_sec(spec.start_time_sec);
    let dur_sec = normalize_duration_sec(spec.duration_sec);

    match spec.op {
        GifEditOp::InspectGrid => {
            let (mut anim, reported_frames, reported_duration_ms) = match input_kind {
                InputKind::Video => decode_single_video_frame_for_grid(
                    input_path,
                    spec.max_width,
                    start_sec,
                    dur_sec,
                    spec.timestamp_sec,
                )?,
                InputKind::StaticImage => {
                    let a = decode_static_image_as_loop(
                        input_path,
                        spec.max_width,
                        Some(1),
                        Some(0.1),
                    )?;
                    let fc = a.frames.len();
                    let dur: u64 = a.frames.iter().map(|(_, d)| *d).sum();
                    (a, fc, dur)
                }
                InputKind::Gif => {
                    let a =
                        decode_gif_frames(input_path, spec.max_width, start_sec, dur_sec, false)?;
                    let fc = a.frames.len();
                    let dur: u64 = a.frames.iter().map(|(_, d)| *d).sum();
                    (a, fc, dur)
                }
            };
            if let Some(crop) = spec.crop {
                apply_crop_to_frames(&mut anim, crop, false)?;
            }

            let idx = if anim.frames.len() <= 1 {
                0
            } else {
                select_frame_index(&anim.frames, reported_duration_ms, spec.timestamp_sec)
            };
            let mut frame = anim.frames.swap_remove(idx).0;
            draw_coordinate_grid(&mut frame)?;

            let rgb = DynamicImage::ImageRgba8(frame).to_rgb8();
            let mut jpeg_bytes = Vec::with_capacity(32 * 1024);
            let mut encoder = JpegEncoder::new_with_quality(&mut jpeg_bytes, GRID_JPEG_QUALITY);
            encoder
                .encode(
                    rgb.as_raw(),
                    rgb.width(),
                    rgb.height(),
                    ExtendedColorType::Rgb8,
                )
                .map_err(|e| format!("Grid JPEG encode failed: {e}"))?;

            let encoded = base64::engine::general_purpose::STANDARD.encode(&jpeg_bytes);
            let _ = crate::reclaimer::evict_file_page_cache(input_path);
            let _ = crate::reclaimer::run_malloc_trim();

            Ok(GifEditResult {
                ok: true,
                width: anim.width,
                height: anim.height,
                frame_count: reported_frames,
                duration_ms: reported_duration_ms,
                bytes: jpeg_bytes.len() as u64,
                grid_jpeg_base64: Some(encoded),
                error: None,
            })
        }
        GifEditOp::Edit => {
            let output_path_str = spec
                .output_path
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .ok_or_else(|| "output_path is required for op='edit'".to_string())?;
            validate_safe_media_path(output_path_str, "output_path")?;
            let output_path = Path::new(output_path_str);

            let is_gif_output = output_path
                .extension()
                .and_then(|e| e.to_str())
                .is_some_and(|e| e.eq_ignore_ascii_case("gif"));

            let watermark = spec.watermark.clone().unwrap_or_else(|| WatermarkSpec {
                enabled: true,
                text: "@kharabkar7xbot".to_string(),
                pad_px: 10,
            });
            let reverse = spec.reverse.unwrap_or(false);
            let boomerang = spec.boomerang.unwrap_or(false);
            let crf = quality_to_crf(spec.quality);

            // Fast-path: direct FFmpeg transcode for Video -> MP4/GIFV when no pixel-level
            // overlays, inpainting, watermark, reverse, or boomerang are requested.
            if input_kind == InputKind::Video
                && !is_gif_output
                && spec.inpaint_boxes.is_empty()
                && spec.text_overlays.is_empty()
                && !watermark.enabled
                && !reverse
                && !boomerang
            {
                return fast_transcode_video_to_mp4(
                    input_path,
                    output_path,
                    &spec,
                    start_sec,
                    dur_sec,
                    crf,
                );
            }

            let mut anim = decode_animation_frames(
                input_path,
                input_kind,
                spec.max_width,
                spec.fps,
                start_sec,
                dur_sec,
                !is_gif_output,
            )?;

            if let Some(crop) = spec.crop {
                apply_crop_to_frames(&mut anim, crop, !is_gif_output)?;
            }

            let speed = normalize_speed(spec.speed);
            if (speed - 1.0).abs() > 1e-3 {
                for (_, delay_ms) in &mut anim.frames {
                    let scaled = (*delay_ms as f64 / speed).round() as u64;
                    *delay_ms = scaled.clamp(16, 10_000);
                }
            }

            if reverse {
                anim.frames.reverse();
            }

            if boomerang && anim.frames.len() > 2 {
                let ram_cap = max_frames_for_ram(anim.width, anim.height);
                let remaining = ram_cap.saturating_sub(anim.frames.len());
                if remaining > 0 {
                    let inner_end = anim.frames.len() - 1;
                    let rev_tail: Vec<(RgbaImage, u64)> = anim.frames[1..inner_end]
                        .iter()
                        .rev()
                        .take(remaining)
                        .cloned()
                        .collect();
                    anim.frames.extend(rev_tail);
                }
            }

            let frame_count = anim.frames.len();
            let total_ms: u64 = anim.frames.iter().map(|(_, d)| *d).sum();

            // Pre-render static overlays (TextEffect::None) and watermark once outside the frame loop.
            let pre_rendered_overlays: Vec<Option<tiny_skia::Pixmap>> = spec
                .text_overlays
                .iter()
                .map(|ov| {
                    if ov.effect == TextEffect::None {
                        render_static_text_overlay(anim.width, anim.height, ov)
                    } else {
                        Ok(None)
                    }
                })
                .collect::<Result<Vec<_>, String>>()?;
            let pre_rendered_watermark = if watermark.enabled {
                render_watermark_pixmap(anim.width, anim.height, &watermark)?
            } else {
                None
            };

            let mut elapsed_ms: u64 = 0;
            for (img, delay_ms) in &mut anim.frames {
                if !spec.inpaint_boxes.is_empty() {
                    apply_inpaint_boxes(img, &spec.inpaint_boxes);
                }
                for (ov, cached_pm) in spec.text_overlays.iter().zip(pre_rendered_overlays.iter()) {
                    if ov.effect == TextEffect::None {
                        let start = ov.start_ms.unwrap_or(0);
                        let in_window =
                            elapsed_ms >= start && ov.end_ms.is_none_or(|end| elapsed_ms <= end);
                        if in_window {
                            if let Some(pm) = cached_pm {
                                composite_pixmap_over_rgba(img, pm);
                            }
                        }
                    } else {
                        draw_text_overlay(img, ov, elapsed_ms, total_ms)?;
                    }
                }
                if let Some(wm_pm) = &pre_rendered_watermark {
                    composite_pixmap_over_rgba(img, wm_pm);
                }
                elapsed_ms = elapsed_ms.saturating_add(*delay_ms);
            }

            let (reported_w, reported_h) = if is_gif_output {
                let gif_speed = quality_to_gif_speed(spec.quality);
                encode_gif_output(output_path, anim.frames, gif_speed)?;
                (anim.width, anim.height)
            } else {
                let out_fps = if input_kind == InputKind::Gif {
                    if total_ms > 0 {
                        ((frame_count as f64 * 1000.0 / total_ms as f64).round() as u32)
                            .clamp(1, 60)
                    } else {
                        DEFAULT_FPS
                    }
                } else {
                    spec.fps
                        .map(|f| ((f64::from(f.clamp(1, 60)) * speed).round() as u32).clamp(1, 60))
                        .unwrap_or_else(|| {
                            if total_ms > 0 {
                                ((frame_count as f64 * 1000.0 / total_ms as f64).round() as u32)
                                    .clamp(1, 60)
                            } else {
                                DEFAULT_FPS
                            }
                        })
                };
                encode_mp4_output(
                    output_path,
                    &anim.frames,
                    anim.width,
                    anim.height,
                    out_fps,
                    crf,
                )?;
                ((anim.width & !1).max(2), (anim.height & !1).max(2))
            };

            let bytes = std::fs::metadata(output_path)
                .map_err(|e| format!("Failed to stat output file: {e}"))?
                .len();

            let _ = crate::reclaimer::evict_file_page_cache(input_path);
            let _ = crate::reclaimer::evict_file_page_cache(output_path);
            let _ = crate::reclaimer::run_malloc_trim();

            Ok(GifEditResult {
                ok: true,
                width: reported_w,
                height: reported_h,
                frame_count,
                duration_ms: total_ms,
                bytes,
                grid_jpeg_base64: None,
                error: None,
            })
        }
    }
}

fn quality_to_crf(quality: Option<u8>) -> u8 {
    let q = quality.unwrap_or(DEFAULT_QUALITY).clamp(10, 100);
    ((40.0 - 0.24 * f64::from(q)).round() as u8).clamp(16, 38)
}

fn quality_to_gif_speed(quality: Option<u8>) -> i32 {
    let q = quality.unwrap_or(DEFAULT_QUALITY).clamp(10, 100);
    (((100.0 - f64::from(q)) * 0.3 + 1.0).round() as i32).clamp(1, 30)
}

fn normalize_start_sec(start: Option<f64>) -> Option<f64> {
    start
        .filter(|s| s.is_finite() && *s > 0.0)
        .map(|s| s.min(MAX_START_TIME_SEC))
}

fn parse_rotation_degrees(raw: &str) -> Option<i32> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed == "N/A" {
        return None;
    }
    trimmed
        .parse::<f64>()
        .ok()
        .filter(|v| v.is_finite())
        .map(|v| v.round() as i32)
}

fn is_quarter_turn_rotation(deg: i32) -> bool {
    deg.rem_euclid(180) == 90
}

fn normalize_duration_sec(dur: Option<f64>) -> Option<f64> {
    dur.filter(|d| d.is_finite() && *d > 0.0)
        .map(|d| d.clamp(0.1, 60.0))
}

fn normalize_speed(speed: Option<f64>) -> f64 {
    speed
        .filter(|s| s.is_finite() && *s > 0.0)
        .map(|s| s.clamp(0.25, 4.0))
        .unwrap_or(1.0)
}

fn compute_crop_rect(
    src_w: u32,
    src_h: u32,
    crop: CropSpec,
    even: bool,
) -> Result<(u32, u32, u32, u32), String> {
    if !crop.x.is_finite() || !crop.y.is_finite() || !crop.w.is_finite() || !crop.h.is_finite() {
        return Err("crop values must be finite numbers".to_string());
    }
    if crop.w <= 0.0 || crop.h <= 0.0 {
        return Err("crop width and height must be positive".to_string());
    }

    let min_dim = if even && src_w >= 2 { 2 } else { 1 };
    let min_h = if even && src_h >= 2 { 2 } else { 1 };

    let mut cx = ((crop.x.clamp(0.0, 1.0) * f64::from(src_w)).floor() as u32)
        .min(src_w.saturating_sub(min_dim));
    let mut cy = ((crop.y.clamp(0.0, 1.0) * f64::from(src_h)).floor() as u32)
        .min(src_h.saturating_sub(min_h));

    let max_cw = src_w.saturating_sub(cx).max(1);
    let max_ch = src_h.saturating_sub(cy).max(1);

    let mut cw = ((crop.w.clamp(0.0, 1.0) * f64::from(src_w)).round() as u32).clamp(1, max_cw);
    let mut ch = ((crop.h.clamp(0.0, 1.0) * f64::from(src_h)).round() as u32).clamp(1, max_ch);

    if even {
        if max_cw >= 2 {
            cw = (cw & !1).max(2).min(max_cw & !1);
        }
        if max_ch >= 2 {
            ch = (ch & !1).max(2).min(max_ch & !1);
        }
    }

    if cx + cw > src_w {
        cx = src_w.saturating_sub(cw);
    }
    if cy + ch > src_h {
        cy = src_h.saturating_sub(ch);
    }

    Ok((cx, cy, cw, ch))
}

fn apply_crop_to_frames(
    anim: &mut DecodedAnimation,
    crop: CropSpec,
    even: bool,
) -> Result<(), String> {
    let (cx, cy, cw, ch) = compute_crop_rect(anim.width, anim.height, crop, even)?;
    if cx == 0 && cy == 0 && cw == anim.width && ch == anim.height {
        return Ok(());
    }
    for (img, _) in &mut anim.frames {
        let cropped = imageops::crop(img, cx, cy, cw, ch).to_image();
        *img = cropped;
    }
    anim.width = cw;
    anim.height = ch;
    Ok(())
}

fn fast_transcode_video_to_mp4(
    input_path: &Path,
    output_path: &Path,
    spec: &GifEditSpec,
    start_sec: Option<f64>,
    dur_sec: Option<f64>,
    crf: u8,
) -> Result<GifEditResult, String> {
    let (src_w, src_h, probed_fps) = probe_video_stream(input_path)?;

    let mut vf_parts: Vec<String> = Vec::new();
    let (eff_w, eff_h) = if let Some(crop) = spec.crop {
        let (cx, cy, cw, ch) = compute_crop_rect(src_w, src_h, crop, true)?;
        if cx != 0 || cy != 0 || cw != src_w || ch != src_h {
            vf_parts.push(format!("crop={cw}:{ch}:{cx}:{cy}"));
        }
        (cw, ch)
    } else {
        (src_w, src_h)
    };

    let max_w = spec.max_width.unwrap_or(MAX_DIM).clamp(16, MAX_DIM);
    let (out_w, out_h) = compute_scaled_dims(eff_w, eff_h, max_w, MAX_DIM, true);
    if out_w != eff_w || out_h != eff_h {
        vf_parts.push(format!("scale={out_w}:{out_h}:flags=lanczos"));
    } else if eff_w % 2 != 0 || eff_h % 2 != 0 {
        vf_parts.push("scale=trunc(iw/2)*2:trunc(ih/2)*2".to_string());
    }

    let speed = normalize_speed(spec.speed);
    if (speed - 1.0).abs() > 1e-3 {
        vf_parts.push(format!("setpts=PTS/{speed:.4}"));
    }

    if let Some(req_fps) = spec.fps {
        vf_parts.push(format!("fps={}", req_fps.clamp(1, 60)));
    } else if probed_fps.is_some_and(|f| f * speed > 60.0) {
        vf_parts.push("fps=60".to_string());
    }

    let mut cmd = Command::new("ffmpeg");
    cmd.args(["-y", "-v", "error"]);
    if let Some(s) = start_sec {
        cmd.args(["-ss", &format!("{s:.3}")]);
    }
    if let Some(d) = dur_sec {
        cmd.args(["-t", &format!("{d:.3}")]);
    }
    cmd.arg("-i").arg(input_path);
    if !vf_parts.is_empty() {
        cmd.args(["-vf", &vf_parts.join(",")]);
    }
    let crf_str = crf.to_string();
    cmd.args([
        "-an",
        "-c:v",
        "libx264",
        "-profile:v",
        "main",
        "-level",
        "3.1",
        "-preset",
        "veryfast",
        "-crf",
        &crf_str,
        "-pix_fmt",
        "yuv420p",
        "-movflags",
        "+faststart",
    ])
    .arg(output_path)
    .stdin(Stdio::null())
    .stdout(Stdio::null())
    .stderr(Stdio::piped());

    let output = cmd
        .output()
        .map_err(|e| format!("Failed to spawn ffmpeg fast-path transcode: {e}"))?;

    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr);
        let detail = stderr.trim();
        return Err(if detail.is_empty() {
            format!(
                "ffmpeg fast-path MP4 transcode failed (exit status: {})",
                output.status
            )
        } else {
            format!("ffmpeg fast-path MP4 transcode failed: {detail}")
        });
    }

    let (width, height, frame_count, duration_ms) = probe_output_metadata(output_path)?;
    let bytes = std::fs::metadata(output_path)
        .map_err(|e| format!("Failed to stat output file: {e}"))?
        .len();

    let _ = crate::reclaimer::evict_file_page_cache(input_path);
    let _ = crate::reclaimer::evict_file_page_cache(output_path);
    let _ = crate::reclaimer::run_malloc_trim();

    Ok(GifEditResult {
        ok: true,
        width,
        height,
        frame_count,
        duration_ms,
        bytes,
        grid_jpeg_base64: None,
        error: None,
    })
}

fn probe_output_metadata(path: &Path) -> Result<(u32, u32, usize, u64), String> {
    let output = Command::new("ffprobe")
        .args([
            "-v",
            "error",
            "-select_streams",
            "v:0",
            "-show_entries",
            "stream=width,height,nb_frames,duration,avg_frame_rate:stream_side_data=rotation:stream_tags=rotate:format=duration",
            "-of",
            "default=noprint_wrappers=1",
            "-i",
        ])
        .arg(path)
        .output()
        .map_err(|e| format!("Failed to spawn ffprobe on output: {e}"))?;

    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr);
        return Err(format!("ffprobe output metadata failed: {}", stderr.trim()));
    }

    let mut width: u32 = 0;
    let mut height: u32 = 0;
    let mut nb_frames: Option<usize> = None;
    let mut duration_sec: Option<f64> = None;
    let mut fps: Option<f64> = None;
    let mut rotation_deg: Option<i32> = None;

    let stdout = String::from_utf8_lossy(&output.stdout);
    for line in stdout.lines() {
        let Some((k, v)) = line.trim().split_once('=') else {
            continue;
        };
        let v = v.trim();
        if v.is_empty() || v == "N/A" {
            continue;
        }
        match k {
            "width" => {
                if let Ok(val) = v.parse::<u32>() {
                    width = val;
                }
            }
            "height" => {
                if let Ok(val) = v.parse::<u32>() {
                    height = val;
                }
            }
            "nb_frames" => {
                if let Ok(val) = v.parse::<usize>() {
                    if val > 0 {
                        nb_frames = Some(val);
                    }
                }
            }
            "duration" => {
                if duration_sec.is_none() {
                    if let Ok(val) = v.parse::<f64>() {
                        if val.is_finite() && val > 0.0 {
                            duration_sec = Some(val);
                        }
                    }
                }
            }
            "avg_frame_rate" if fps.is_none() => {
                fps = parse_frame_rate(v);
            }
            "rotation" | "TAG:rotate" if rotation_deg.is_none() => {
                rotation_deg = parse_rotation_degrees(v);
            }
            _ => {}
        }
    }

    if width == 0 || height == 0 {
        return Err("Probed output MP4 has zero dimensions".to_string());
    }
    if rotation_deg.is_some_and(is_quarter_turn_rotation) {
        std::mem::swap(&mut width, &mut height);
    }

    let duration_ms = match duration_sec {
        Some(sec) => (sec * 1000.0).round() as u64,
        None => match (nb_frames, fps) {
            (Some(n), Some(f)) if f > 0.0 => ((n as f64 / f) * 1000.0).round() as u64,
            _ => 0,
        },
    };

    let frame_count = nb_frames.unwrap_or_else(|| match (duration_sec, fps) {
        (Some(sec), Some(f)) => ((sec * f).round() as usize).max(1),
        _ => 1,
    });

    Ok((width, height, frame_count, duration_ms))
}

fn detect_input_kind(path: &Path) -> Result<InputKind, String> {
    let mut file = File::open(path).map_err(|e| format!("Cannot open input file: {e}"))?;
    let mut header = [0u8; 12];
    let n = file
        .read(&mut header)
        .map_err(|e| format!("Cannot read input header: {e}"))?;

    let is_gif = n >= 6 && (&header[..6] == b"GIF87a" || &header[..6] == b"GIF89a");
    let is_png = n >= 8 && &header[..8] == b"\x89PNG\r\n\x1a\n";
    let is_jpeg = n >= 3 && header[0] == 0xFF && header[1] == 0xD8 && header[2] == 0xFF;
    let is_webp = n >= 12 && &header[..4] == b"RIFF" && &header[8..12] == b"WEBP";

    if is_gif {
        Ok(InputKind::Gif)
    } else if is_png || is_jpeg || is_webp {
        Ok(InputKind::StaticImage)
    } else {
        Ok(InputKind::Video)
    }
}

fn validate_safe_media_path(raw: &str, label: &str) -> Result<(), String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err(format!("{label} cannot be empty"));
    }
    if trimmed.starts_with('-') || trimmed.contains('\0') {
        return Err(format!("{label} contains disallowed prefix or null byte"));
    }
    let lower = trimmed.to_ascii_lowercase();
    if lower.contains("://")
        || lower.starts_with("file:")
        || lower.starts_with("pipe:")
        || lower.starts_with("concat:")
        || lower.starts_with("data:")
        || lower.starts_with("subfile:")
        || lower.starts_with("fd:")
    {
        return Err(format!(
            "{label} must be a local filesystem path, not a protocol URI"
        ));
    }
    Ok(())
}

fn max_frames_for_ram(width: u32, height: u32) -> usize {
    let frame_bytes = (width as usize)
        .saturating_mul(height as usize)
        .saturating_mul(4)
        .max(1);
    (MAX_TOTAL_RGBA_BYTES / frame_bytes).clamp(1, MAX_FRAMES)
}

fn decode_animation_frames(
    path: &Path,
    kind: InputKind,
    max_width: Option<u32>,
    fps: Option<u32>,
    start_sec: Option<f64>,
    dur_sec: Option<f64>,
    even: bool,
) -> Result<DecodedAnimation, String> {
    match kind {
        InputKind::Gif => decode_gif_frames(path, max_width, start_sec, dur_sec, even),
        InputKind::StaticImage => decode_static_image_as_loop(path, max_width, fps, dur_sec),
        InputKind::Video => decode_video_frames(path, max_width, fps, start_sec, dur_sec),
    }
}

fn decode_single_video_frame_for_grid(
    path: &Path,
    max_width: Option<u32>,
    start_sec: Option<f64>,
    dur_sec: Option<f64>,
    timestamp_sec: Option<f64>,
) -> Result<(DecodedAnimation, usize, u64), String> {
    let (src_w, src_h, probed_frames, probed_dur_ms) = probe_output_metadata(path)?;
    let max_w = max_width.unwrap_or(MAX_DIM).clamp(16, MAX_DIM);
    let (out_w, out_h) = compute_scaled_dims(src_w, src_h, max_w, MAX_DIM, true);

    let base_start = start_sec.unwrap_or(0.0);
    let clip_dur_sec = dur_sec.unwrap_or_else(|| (probed_dur_ms as f64) / 1000.0);
    let seek_sec = match timestamp_sec {
        Some(ts) if ts.is_finite() && ts >= 0.0 => base_start + ts,
        _ => base_start + (clip_dur_sec * 0.5).max(0.0),
    };

    let mut cmd = Command::new("ffmpeg");
    cmd.args(["-v", "error"]);
    if seek_sec > 0.0 {
        cmd.args(["-ss", &format!("{seek_sec:.3}")]);
    }
    cmd.arg("-i").arg(path);
    if out_w != src_w || out_h != src_h {
        cmd.args(["-vf", &format!("scale={out_w}:{out_h}:flags=lanczos")]);
    }
    let output = cmd
        .args(["-frames:v", "1", "-f", "rawvideo", "-pix_fmt", "rgba", "-"])
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .output()
        .map_err(|e| format!("Failed to spawn ffmpeg single-frame grid seek: {e}"))?;

    let frame_bytes = (out_w as usize)
        .checked_mul(out_h as usize)
        .and_then(|px| px.checked_mul(4))
        .ok_or_else(|| "Video grid frame size overflow".to_string())?;

    if output.stdout.len() < frame_bytes {
        let stderr = String::from_utf8_lossy(&output.stderr);
        return Err(format!(
            "ffmpeg single-frame seek returned insufficient bytes: {}",
            stderr.trim()
        ));
    }
    let raw = output.stdout[..frame_bytes].to_vec();
    let img = RgbaImage::from_raw(out_w, out_h, raw)
        .ok_or_else(|| "Failed to construct RGBA grid frame".to_string())?;

    Ok((
        DecodedAnimation {
            frames: vec![(img, probed_dur_ms.max(40))],
            width: out_w,
            height: out_h,
        },
        probed_frames.max(1),
        probed_dur_ms,
    ))
}

fn decode_static_image_as_loop(
    path: &Path,
    max_width: Option<u32>,
    fps: Option<u32>,
    dur_sec: Option<f64>,
) -> Result<DecodedAnimation, String> {
    let mut reader = ImageReader::open(path)
        .map_err(|e| format!("Cannot open static image: {e}"))?
        .with_guessed_format()
        .map_err(|e| format!("Failed to detect static image format: {e}"))?;
    let mut limits = Limits::default();
    limits.max_image_width = Some(MAX_SOURCE_GIF_DIM);
    limits.max_image_height = Some(MAX_SOURCE_GIF_DIM);
    reader.limits(limits);
    let img = reader
        .decode()
        .map_err(|e| format!("Failed to decode static image: {e}"))?
        .to_rgba8();
    let (src_w, src_h) = img.dimensions();
    if src_w == 0 || src_h == 0 || src_w > MAX_SOURCE_GIF_DIM || src_h > MAX_SOURCE_GIF_DIM {
        return Err(format!(
            "Image dimensions {src_w}x{src_h} outside allowed bounds"
        ));
    }
    let max_w = max_width.unwrap_or(MAX_DIM).clamp(16, MAX_DIM);
    let (target_w, target_h) = compute_scaled_dims(src_w, src_h, max_w, MAX_DIM, true);
    let base = if target_w != src_w || target_h != src_h {
        image::imageops::resize(&img, target_w, target_h, FilterType::Triangle)
    } else {
        img
    };
    let out_fps = fps.unwrap_or(12).clamp(1, 24);
    let ram_cap = max_frames_for_ram(target_w, target_h);
    let frame_count = match dur_sec {
        Some(d) => ((f64::from(out_fps) * d).round() as usize).clamp(1, ram_cap),
        None => (out_fps as usize).clamp(12, 24).min(ram_cap),
    };
    let delay_ms = (1000 / u64::from(out_fps)).max(40);
    let frames: Vec<(RgbaImage, u64)> =
        (0..frame_count).map(|_| (base.clone(), delay_ms)).collect();
    Ok(DecodedAnimation {
        width: target_w,
        height: target_h,
        frames,
    })
}

fn decode_gif_frames(
    path: &Path,
    max_width: Option<u32>,
    start_sec: Option<f64>,
    dur_sec: Option<f64>,
    even: bool,
) -> Result<DecodedAnimation, String> {
    let file = File::open(path).map_err(|e| format!("Cannot open GIF file: {e}"))?;
    let mut opts = gif::DecodeOptions::new();
    opts.set_color_output(gif::ColorOutput::Indexed);
    let mut decoder = opts
        .read_info(BufReader::new(file))
        .map_err(|e| format!("GIF header decode failed: {e}"))?;

    let src_w = u32::from(decoder.width());
    let src_h = u32::from(decoder.height());
    if src_w == 0 || src_h == 0 || src_w > MAX_SOURCE_GIF_DIM || src_h > MAX_SOURCE_GIF_DIM {
        return Err(format!(
            "GIF dimensions {src_w}x{src_h} are outside allowed bounds (1..={MAX_SOURCE_GIF_DIM})"
        ));
    }

    let max_w = max_width.unwrap_or(MAX_DIM).clamp(16, MAX_DIM);
    let (target_w, target_h) = compute_scaled_dims(src_w, src_h, max_w, MAX_DIM, even);
    let needs_resize = target_w != src_w || target_h != src_h;
    let frame_cap = max_frames_for_ram(target_w, target_h);

    let start_ms = start_sec.map(|s| (s * 1000.0).round() as u64).unwrap_or(0);
    let max_dur_ms = dur_sec.map(|d| (d * 1000.0).round() as u64);

    let mut screen = gif_dispose::Screen::new_decoder(&decoder);
    let mut frames: Vec<(RgbaImage, u64)> = Vec::new();
    let mut elapsed_ms: u64 = 0;
    let mut kept_ms: u64 = 0;
    let mut total_decoded_frames: usize = 0;

    while let Some(frame) = decoder
        .read_next_frame()
        .map_err(|e| format!("GIF frame decode failed: {e}"))?
    {
        if frames.len() >= frame_cap || total_decoded_frames >= MAX_TOTAL_DECODED_GIF_FRAMES {
            break;
        }
        total_decoded_frames += 1;
        let delay_ms = if frame.delay == 0 {
            100
        } else {
            (u64::from(frame.delay) * 10).clamp(20, 10_000)
        };

        // Always composite onto screen so delta/disposal frames stay intact across start_ms.
        screen
            .blit_frame(frame)
            .map_err(|e| format!("GIF disposal compositing failed: {e}"))?;

        let frame_end_ms = elapsed_ms.saturating_add(delay_ms);
        elapsed_ms = frame_end_ms;
        if frame_end_ms <= start_ms {
            continue;
        }
        if let Some(limit_ms) = max_dur_ms {
            if !frames.is_empty() && kept_ms >= limit_ms {
                break;
            }
        }

        let pixels = screen.pixels_rgba();
        let sw = u32::try_from(pixels.width()).map_err(|_| "GIF width overflow".to_string())?;
        let sh = u32::try_from(pixels.height()).map_err(|_| "GIF height overflow".to_string())?;
        let mut raw =
            Vec::with_capacity((sw as usize).saturating_mul(sh as usize).saturating_mul(4));
        for px in pixels.pixels() {
            raw.extend_from_slice(&[px.r, px.g, px.b, px.a]);
        }

        let rgba = RgbaImage::from_raw(sw, sh, raw)
            .ok_or_else(|| "Failed to construct RGBA frame from GIF screen".to_string())?;
        let final_frame = if needs_resize {
            imageops::resize(&rgba, target_w, target_h, FilterType::Triangle)
        } else {
            rgba
        };
        frames.push((final_frame, delay_ms));
        kept_ms = kept_ms.saturating_add(delay_ms);
    }

    if frames.is_empty() {
        return Err("GIF contains no decodable frames in requested time range".to_string());
    }

    Ok(DecodedAnimation {
        frames,
        width: target_w,
        height: target_h,
    })
}

fn decode_video_frames(
    path: &Path,
    max_width: Option<u32>,
    requested_fps: Option<u32>,
    start_sec: Option<f64>,
    dur_sec: Option<f64>,
) -> Result<DecodedAnimation, String> {
    let (src_w, src_h, probed_fps) = probe_video_stream(path)?;
    let max_w = max_width.unwrap_or(MAX_DIM).clamp(16, MAX_DIM);
    let (out_w, out_h) = compute_scaled_dims(src_w, src_h, max_w, MAX_DIM, true);

    let target_fps = requested_fps.map(|f| f.clamp(1, 60)).unwrap_or_else(|| {
        probed_fps
            .map(|f| (f.round() as u32).clamp(1, 30))
            .unwrap_or(DEFAULT_FPS)
    });

    let vf = if out_w != src_w || out_h != src_h {
        format!("fps={target_fps},scale={out_w}:{out_h}:flags=lanczos")
    } else {
        format!("fps={target_fps}")
    };

    let mut cmd = Command::new("ffmpeg");
    cmd.args(["-v", "error"]);
    if let Some(s) = start_sec {
        cmd.args(["-ss", &format!("{s:.3}")]);
    }
    if let Some(d) = dur_sec {
        cmd.args(["-t", &format!("{d:.3}")]);
    }
    let mut child = cmd
        .arg("-i")
        .arg(path)
        .args([
            "-vf",
            &vf,
            "-frames:v",
            &MAX_FRAMES.to_string(),
            "-f",
            "rawvideo",
            "-pix_fmt",
            "rgba",
            "-",
        ])
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|e| format!("Failed to spawn ffmpeg decoder: {e}"))?;

    let mut stdout = child
        .stdout
        .take()
        .ok_or_else(|| "Failed to capture ffmpeg stdout".to_string())?;
    let mut stderr = child
        .stderr
        .take()
        .ok_or_else(|| "Failed to capture ffmpeg stderr".to_string())?;

    let frame_bytes = (out_w as usize)
        .checked_mul(out_h as usize)
        .and_then(|px| px.checked_mul(4))
        .ok_or_else(|| "Video frame buffer size overflow".to_string())?;
    let frame_cap = max_frames_for_ram(out_w, out_h);
    let delay_ms = (1000.0 / f64::from(target_fps)).round().max(16.0) as u64;

    let mut frames: Vec<(RgbaImage, u64)> = Vec::new();
    let mut err_text = String::new();
    let read_res: Result<(), String> = std::thread::scope(|scope| {
        let err_handle = scope.spawn(move || {
            let mut s = String::new();
            let _ = stderr.read_to_string(&mut s);
            s
        });
        while frames.len() < frame_cap {
            let mut buf = vec![0u8; frame_bytes];
            if !read_full_frame(&mut stdout, &mut buf)? {
                break;
            }
            let img = RgbaImage::from_raw(out_w, out_h, buf)
                .ok_or_else(|| "Failed to construct RGBA frame from ffmpeg output".to_string())?;
            frames.push((img, delay_ms));
        }
        drop(stdout);
        if let Ok(s) = err_handle.join() {
            err_text = s;
        }
        Ok(())
    });
    let status = child
        .wait()
        .map_err(|e| format!("Failed to wait for ffmpeg decoder: {e}"))?;
    read_res?;

    if frames.is_empty() {
        let detail = err_text.trim();
        return Err(if detail.is_empty() {
            format!("ffmpeg decoded 0 frames (exit status: {status})")
        } else {
            format!("ffmpeg decoded 0 frames: {detail}")
        });
    }

    Ok(DecodedAnimation {
        frames,
        width: out_w,
        height: out_h,
    })
}

fn probe_video_stream(path: &Path) -> Result<(u32, u32, Option<f64>), String> {
    let output = Command::new("ffprobe")
        .args([
            "-v",
            "error",
            "-select_streams",
            "v:0",
            "-show_entries",
            "stream=width,height,avg_frame_rate,r_frame_rate:stream_side_data=rotation:stream_tags=rotate",
            "-of",
            "default=noprint_wrappers=1",
            "-i",
        ])
        .arg(path)
        .output()
        .map_err(|e| format!("Failed to spawn ffprobe: {e}"))?;

    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr);
        return Err(format!("ffprobe failed: {}", stderr.trim()));
    }

    let mut width: u32 = 0;
    let mut height: u32 = 0;
    let mut avg_fps: Option<f64> = None;
    let mut r_fps: Option<f64> = None;
    let mut rotation_deg: Option<i32> = None;

    let stdout = String::from_utf8_lossy(&output.stdout);
    for line in stdout.lines() {
        let Some((k, v)) = line.trim().split_once('=') else {
            continue;
        };
        let v = v.trim();
        if v.is_empty() || v == "N/A" {
            continue;
        }
        match k {
            "width" => {
                if let Ok(val) = v.parse::<u32>() {
                    width = val;
                }
            }
            "height" => {
                if let Ok(val) = v.parse::<u32>() {
                    height = val;
                }
            }
            "avg_frame_rate" if avg_fps.is_none() => avg_fps = parse_frame_rate(v),
            "r_frame_rate" if r_fps.is_none() => r_fps = parse_frame_rate(v),
            "rotation" | "TAG:rotate" if rotation_deg.is_none() => {
                rotation_deg = parse_rotation_degrees(v);
            }
            _ => {}
        }
    }

    if width == 0 || height == 0 {
        return Err("Probed video has zero dimensions".to_string());
    }
    if rotation_deg.is_some_and(is_quarter_turn_rotation) {
        std::mem::swap(&mut width, &mut height);
    }

    Ok((width, height, avg_fps.or(r_fps)))
}

fn parse_frame_rate(raw: &str) -> Option<f64> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed == "N/A" {
        return None;
    }
    let val = if let Some((num_s, den_s)) = trimmed.split_once('/') {
        let num: f64 = num_s.trim().parse().ok()?;
        let den: f64 = den_s.trim().parse().ok()?;
        if den <= 0.0 {
            return None;
        }
        num / den
    } else {
        trimmed.parse::<f64>().ok()?
    };

    if val.is_finite() && val > 0.0 && val <= 240.0 {
        Some(val)
    } else {
        None
    }
}

fn compute_scaled_dims(src_w: u32, src_h: u32, max_w: u32, max_h: u32, even: bool) -> (u32, u32) {
    let scale = (f64::from(max_w) / f64::from(src_w))
        .min(f64::from(max_h) / f64::from(src_h))
        .min(1.0);
    let mut w = ((f64::from(src_w) * scale).round() as u32).clamp(1, max_w);
    let mut h = ((f64::from(src_h) * scale).round() as u32).clamp(1, max_h);
    if even {
        w = (w & !1).max(2);
        h = (h & !1).max(2);
    }
    (w, h)
}

fn read_full_frame(reader: &mut impl Read, buf: &mut [u8]) -> Result<bool, String> {
    let mut read_total = 0usize;
    while read_total < buf.len() {
        match reader.read(&mut buf[read_total..]) {
            Ok(0) => return Ok(false),
            Ok(n) => read_total += n,
            Err(e) if e.kind() == std::io::ErrorKind::Interrupted => continue,
            Err(e) => return Err(format!("Error reading raw video frame: {e}")),
        }
    }
    Ok(true)
}

fn select_frame_index(
    frames: &[(RgbaImage, u64)],
    total_ms: u64,
    timestamp_sec: Option<f64>,
) -> usize {
    if frames.len() <= 1 {
        return 0;
    }
    let target_ms = match timestamp_sec {
        Some(sec) if sec.is_finite() && sec >= 0.0 => (sec * 1000.0).round() as u64,
        _ => total_ms / 2,
    };

    let mut elapsed: u64 = 0;
    for (idx, (_, delay_ms)) in frames.iter().enumerate() {
        elapsed = elapsed.saturating_add(*delay_ms);
        if target_ms < elapsed {
            return idx;
        }
    }
    frames.len() - 1
}

fn encode_gif_output(
    output_path: &Path,
    frames: Vec<(RgbaImage, u64)>,
    speed: i32,
) -> Result<(), String> {
    let file = File::create(output_path).map_err(|e| format!("Cannot create GIF output: {e}"))?;
    let mut writer = BufWriter::new(file);
    {
        let mut encoder = GifEncoder::new_with_speed(&mut writer, speed.clamp(1, 30));
        encoder
            .set_repeat(Repeat::Infinite)
            .map_err(|e| format!("Failed to set GIF repeat mode: {e}"))?;

        for (img, delay_ms) in frames {
            let clamped = u32::try_from(delay_ms.clamp(20, 10_000)).unwrap_or(100);
            let delay = Delay::from_numer_denom_ms(clamped, 1);
            encoder
                .encode_frame(Frame::from_parts(img, 0, 0, delay))
                .map_err(|e| format!("Failed to encode GIF frame: {e}"))?;
        }
    }
    writer
        .flush()
        .map_err(|e| format!("Failed to flush GIF output: {e}"))?;
    Ok(())
}

fn encode_mp4_output(
    output_path: &Path,
    frames: &[(RgbaImage, u64)],
    width: u32,
    height: u32,
    fps: u32,
    crf: u8,
) -> Result<(), String> {
    let crf_str = crf.clamp(16, 38).to_string();
    let mut child = Command::new("ffmpeg")
        .args([
            "-y",
            "-v",
            "error",
            "-f",
            "rawvideo",
            "-pix_fmt",
            "rgba",
            "-s",
            &format!("{width}x{height}"),
            "-framerate",
            &fps.to_string(),
            "-i",
            "-",
            "-vf",
            "scale=trunc(iw/2)*2:trunc(ih/2)*2",
            "-an",
            "-c:v",
            "libx264",
            "-profile:v",
            "main",
            "-level",
            "3.1",
            "-preset",
            "veryfast",
            "-crf",
            &crf_str,
            "-pix_fmt",
            "yuv420p",
            "-movflags",
            "+faststart",
        ])
        .arg(output_path)
        .stdin(Stdio::piped())
        .stdout(Stdio::null())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|e| format!("Failed to spawn ffmpeg encoder: {e}"))?;

    let mut stderr = child
        .stderr
        .take()
        .ok_or_else(|| "Failed to capture ffmpeg encoder stderr".to_string())?;
    let mut write_err: Option<std::io::Error> = None;
    let err_text = std::thread::scope(|scope| {
        let err_handle = scope.spawn(move || {
            let mut s = String::new();
            let _ = stderr.read_to_string(&mut s);
            s
        });
        if let Some(mut stdin) = child.stdin.take() {
            for (img, _) in frames {
                if let Err(e) = stdin.write_all(img.as_raw()) {
                    write_err = Some(e);
                    break;
                }
            }
            // Telegram requires >= 2 frames for a valid looping GIFV MP4 animation
            if write_err.is_none() && frames.len() == 1 {
                if let Err(e) = stdin.write_all(frames[0].0.as_raw()) {
                    write_err = Some(e);
                }
            }
        }
        err_handle.join().unwrap_or_default()
    });

    let status = child
        .wait()
        .map_err(|e| format!("Failed to wait for ffmpeg encoder: {e}"))?;

    if !status.success() {
        let detail = err_text.trim();
        return Err(if detail.is_empty() {
            format!("ffmpeg MP4 encode failed (exit status: {status})")
        } else {
            format!("ffmpeg MP4 encode failed: {detail}")
        });
    }

    if let Some(e) = write_err {
        return Err(format!("Failed writing frames to ffmpeg encoder: {e}"));
    }

    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_parse_frame_rate() {
        assert!((parse_frame_rate("30000/1001").unwrap() - 29.97002997).abs() < 1e-4);
        assert_eq!(parse_frame_rate("15/1"), Some(15.0));
        assert_eq!(parse_frame_rate("24"), Some(24.0));
        assert_eq!(parse_frame_rate("0/0"), None);
        assert_eq!(parse_frame_rate("N/A"), None);
    }

    #[test]
    fn test_compute_scaled_dims() {
        assert_eq!(compute_scaled_dims(1920, 1080, 512, 1024, true), (512, 288));
        assert_eq!(compute_scaled_dims(400, 300, 512, 1024, false), (400, 300));
        assert_eq!(compute_scaled_dims(301, 201, 512, 1024, true), (300, 200));
        assert_eq!(
            compute_scaled_dims(1280, 720, MAX_DIM, MAX_DIM, true),
            (1280, 720)
        );
    }

    #[test]
    fn test_quality_mappings() {
        assert_eq!(quality_to_crf(None), 23);
        assert_eq!(quality_to_crf(Some(70)), 23);
        assert_eq!(quality_to_crf(Some(100)), 16);
        assert_eq!(quality_to_crf(Some(10)), 38);
        assert_eq!(quality_to_gif_speed(None), 10);
        assert_eq!(quality_to_gif_speed(Some(70)), 10);
        assert_eq!(quality_to_gif_speed(Some(100)), 1);
    }

    #[test]
    fn test_compute_crop_rect() {
        let r = compute_crop_rect(
            1000,
            500,
            CropSpec {
                x: 0.1,
                y: 0.2,
                w: 0.5,
                h: 0.5,
            },
            true,
        )
        .unwrap();
        assert_eq!(r, (100, 100, 500, 250));
        assert!(compute_crop_rect(
            100,
            100,
            CropSpec {
                x: 0.0,
                y: 0.0,
                w: 0.0,
                h: 0.5
            },
            true
        )
        .is_err());
    }

    #[test]
    fn test_select_frame_index() {
        let frames = vec![
            (RgbaImage::new(2, 2), 100),
            (RgbaImage::new(2, 2), 100),
            (RgbaImage::new(2, 2), 100),
        ];
        assert_eq!(select_frame_index(&frames, 300, None), 1);
        assert_eq!(select_frame_index(&frames, 300, Some(0.0)), 0);
        assert_eq!(select_frame_index(&frames, 300, Some(0.25)), 2);
        assert_eq!(select_frame_index(&frames, 300, Some(99.0)), 2);
    }

    #[test]
    fn test_execute_gif_edit_json_invalid_inputs_never_panic() {
        let empty: serde_json::Value = serde_json::from_str(&execute_gif_edit_json("")).unwrap();
        assert_eq!(empty["ok"], false);
        assert!(empty["error"].as_str().is_some());

        let bad: serde_json::Value =
            serde_json::from_str(&execute_gif_edit_json("{not valid json")).unwrap();
        assert_eq!(bad["ok"], false);
        assert!(bad["error"].as_str().is_some());
    }

    #[test]
    fn gif_editor_caps_overlays_start_time_rotation_and_skipped_frames() {
        assert_eq!(
            normalize_start_sec(Some(999_999.0)),
            Some(MAX_START_TIME_SEC)
        );
        assert!(is_quarter_turn_rotation(90));
        assert!(is_quarter_turn_rotation(-90));
        assert!(is_quarter_turn_rotation(270));
        assert!(!is_quarter_turn_rotation(180));

        // Reject > 32 text overlays
        let overlays: Vec<serde_json::Value> = (0..33)
            .map(|i| serde_json::json!({ "text": format!("ov{i}") }))
            .collect();
        let spec = serde_json::json!({
            "op": "edit",
            "input_path": "/tmp/nonexistent.gif",
            "output_path": "/tmp/out.gif",
            "text_overlays": overlays,
        });
        let res_str = execute_gif_edit_json(&spec.to_string());
        assert!(res_str.contains(r#""ok":false"#));
        assert!(res_str.contains("Too many text_overlays"));

        // Verify decode_gif_frames stops after MAX_TOTAL_DECODED_GIF_FRAMES even when all frames are skipped
        let tmp =
            std::env::temp_dir().join(format!("bot_core_skip_cap_{}.gif", std::process::id()));
        {
            let f = File::create(&tmp).unwrap();
            let mut enc = gif::Encoder::new(f, 2, 2, &[0, 0, 0, 255, 255, 255]).unwrap();
            let mut frame = gif::Frame::from_indexed_pixels(2, 2, [0, 0, 0, 0], None);
            frame.delay = 1; // 10ms -> clamped 20ms
            for _ in 0..2050 {
                enc.write_frame(&frame).unwrap();
            }
        }
        // start_sec = 3600s skips every frame; must terminate at cap and return Err("no decodable frames")
        let err = decode_gif_frames(&tmp, Some(16), Some(3600.0), None, false);
        assert!(err.is_err());
        let _ = std::fs::remove_file(&tmp);
    }
}
