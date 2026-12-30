use image::codecs::gif::{GifEncoder, Repeat};
use image::codecs::webp::WebPEncoder;
use image::imageops::{self, FilterType};
use image::{Delay, DynamicImage, Frame, GenericImageView, ImageReader, Limits, Rgba, RgbaImage};
use std::io::Cursor;
use std::path::Path;

const MAX_SLIDESHOW_FRAMES: usize = 64;
const MAX_TOTAL_INPUT_BYTES: usize = 64 * 1024 * 1024;

#[derive(Debug)]
pub enum AnimationError {
    Io(std::io::Error),
    Image(image::ImageError),
    InvalidInput(String),
}

impl std::fmt::Display for AnimationError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            AnimationError::Io(e) => write!(f, "IO error: {e}"),
            AnimationError::Image(e) => write!(f, "Image error: {e}"),
            AnimationError::InvalidInput(msg) => write!(f, "Invalid input: {msg}"),
        }
    }
}

impl std::error::Error for AnimationError {}

impl From<std::io::Error> for AnimationError {
    fn from(e: std::io::Error) -> Self {
        AnimationError::Io(e)
    }
}

impl From<image::ImageError> for AnimationError {
    fn from(e: image::ImageError) -> Self {
        AnimationError::Image(e)
    }
}

/// Decodes an image from bytes with decompression bomb protection.
pub fn decode_safe(bytes: &[u8]) -> Result<DynamicImage, AnimationError> {
    let mut reader = ImageReader::new(Cursor::new(bytes)).with_guessed_format()?;
    let mut limits = Limits::default();
    limits.max_image_width = Some(4096);
    limits.max_image_height = Some(4096);
    reader.limits(limits);
    Ok(reader.decode()?)
}

/// Converts an image to a Telegram-compliant WebP sticker in-memory.
/// Telegram Sticker constraints:
/// - Format: WEBP
/// - Dimensions: Fit within 512x512 (at least one side is exactly 512px, other side <= 512px)
/// - Max size: 512 KB
pub fn create_sticker_bytes(
    input_bytes: &[u8],
    pad_to_square: bool,
) -> Result<Vec<u8>, AnimationError> {
    let img = decode_safe(input_bytes)?;
    let (w, h) = img.dimensions();
    if w == 0 || h == 0 {
        return Err(AnimationError::InvalidInput(
            "Image dimensions cannot be zero".into(),
        ));
    }

    // Calculate dimensions such that the longest side is 512px
    let (target_w, target_h) = if w >= h {
        let tw = 512u32;
        let th = ((h as f64 * 512.0 / w as f64).round() as u32).clamp(1, 512);
        (tw, th)
    } else {
        let th = 512u32;
        let tw = ((w as f64 * 512.0 / h as f64).round() as u32).clamp(1, 512);
        (tw, th)
    };

    let resized = img.resize_exact(target_w, target_h, FilterType::Triangle);
    let rgba_resized = resized.to_rgba8();

    let final_rgba = if pad_to_square && (target_w != 512 || target_h != 512) {
        // Center on a 512x512 transparent canvas
        let mut canvas = RgbaImage::from_pixel(512, 512, Rgba([0, 0, 0, 0]));
        let offset_x = (512 - target_w) / 2;
        let offset_y = (512 - target_h) / 2;
        imageops::overlay(&mut canvas, &rgba_resized, offset_x as i64, offset_y as i64);
        canvas
    } else {
        rgba_resized
    };

    let mut out = Vec::with_capacity(64 * 1024);
    let encoder = WebPEncoder::new_lossless(&mut out);
    encoder.encode(
        final_rgba.as_raw(),
        final_rgba.width(),
        final_rgba.height(),
        image::ExtendedColorType::Rgba8,
    )?;

    if out.len() > 512 * 1024 {
        return Err(AnimationError::InvalidInput(format!(
            "Lossless WebP sticker size ({} bytes) exceeds Telegram limit of 512KB",
            out.len()
        )));
    }

    if input_bytes.len() > 1_000_000 {
        let _ = crate::reclaimer::run_malloc_trim();
    }
    Ok(out)
}

/// Converts an image file to a Telegram-compliant WebP sticker file.
pub fn create_sticker_file(
    input_path: &Path,
    output_path: &Path,
    pad_to_square: bool,
) -> Result<(), AnimationError> {
    let in_bytes = std::fs::read(input_path)?;
    let out_bytes = create_sticker_bytes(&in_bytes, pad_to_square)?;
    std::fs::write(output_path, out_bytes)?;

    let _ = crate::reclaimer::evict_file_page_cache(input_path);
    let _ = crate::reclaimer::evict_file_page_cache(output_path);
    let _ = crate::reclaimer::run_malloc_trim();
    Ok(())
}

/// Creates an animated GIF slideshow from multiple image files.
pub fn create_gif_slideshow_files(
    image_paths: &[&Path],
    output_path: &Path,
    frame_delay_ms: u32,
    max_dim: u32,
) -> Result<(), AnimationError> {
    if !(2..=MAX_SLIDESHOW_FRAMES).contains(&image_paths.len()) {
        return Err(AnimationError::InvalidInput(format!(
            "GIF slideshow requires between 2 and {MAX_SLIDESHOW_FRAMES} images, got {}",
            image_paths.len()
        )));
    }
    let mut buffers = Vec::with_capacity(image_paths.len());
    let mut total_bytes = 0usize;
    for p in image_paths {
        let meta = std::fs::metadata(p)?;
        total_bytes = total_bytes.saturating_add(usize::try_from(meta.len()).unwrap_or(usize::MAX));
        if total_bytes > MAX_TOTAL_INPUT_BYTES {
            return Err(AnimationError::InvalidInput(format!(
                "GIF slideshow total input exceeds {} MiB limit",
                MAX_TOTAL_INPUT_BYTES / (1024 * 1024)
            )));
        }
        buffers.push(std::fs::read(p)?);
    }
    let slice_refs: Vec<&[u8]> = buffers.iter().map(|b| b.as_slice()).collect();
    let gif_bytes = create_gif_slideshow(&slice_refs, frame_delay_ms, max_dim)?;
    std::fs::write(output_path, gif_bytes)?;

    for p in image_paths {
        let _ = crate::reclaimer::evict_file_page_cache(p);
    }
    let _ = crate::reclaimer::evict_file_page_cache(output_path);
    let _ = crate::reclaimer::run_malloc_trim();
    Ok(())
}

/// Creates an animated GIF collage from multiple image files.
pub fn create_gif_collage_files(
    image_paths: &[&Path],
    output_path: &Path,
    frame_delay_ms: u32,
    layout: &str,
) -> Result<(), AnimationError> {
    if !(2..=9).contains(&image_paths.len()) {
        return Err(AnimationError::InvalidInput(format!(
            "GIF collage requires between 2 and 9 images, got {}",
            image_paths.len()
        )));
    }
    let mut buffers = Vec::with_capacity(image_paths.len());
    let mut total_bytes = 0usize;
    for p in image_paths {
        let meta = std::fs::metadata(p)?;
        total_bytes = total_bytes.saturating_add(usize::try_from(meta.len()).unwrap_or(usize::MAX));
        if total_bytes > MAX_TOTAL_INPUT_BYTES {
            return Err(AnimationError::InvalidInput(format!(
                "GIF collage total input exceeds {} MiB limit",
                MAX_TOTAL_INPUT_BYTES / (1024 * 1024)
            )));
        }
        buffers.push(std::fs::read(p)?);
    }
    let slice_refs: Vec<&[u8]> = buffers.iter().map(|b| b.as_slice()).collect();
    let gif_bytes = create_gif_collage(&slice_refs, frame_delay_ms, layout)?;
    std::fs::write(output_path, gif_bytes)?;

    for p in image_paths {
        let _ = crate::reclaimer::evict_file_page_cache(p);
    }
    let _ = crate::reclaimer::evict_file_page_cache(output_path);
    let _ = crate::reclaimer::run_malloc_trim();
    Ok(())
}

/// Cover-fits an RGBA image to `target_w x target_h` by center-cropping in source
/// coordinates BEFORE resizing, avoiding oversized intermediate allocations.
fn cover_crop(mut img: RgbaImage, target_w: u32, target_h: u32) -> RgbaImage {
    let (w, h) = img.dimensions();
    if w == target_w && h == target_h || w == 0 || h == 0 || target_w == 0 || target_h == 0 {
        return img;
    }
    let src_aspect = f64::from(w) / f64::from(h);
    let dst_aspect = f64::from(target_w) / f64::from(target_h);
    let (crop_x, crop_y, crop_w, crop_h) = if src_aspect > dst_aspect {
        let cw = ((f64::from(h) * dst_aspect).round() as u32).clamp(1, w);
        ((w - cw) / 2, 0, cw, h)
    } else if src_aspect < dst_aspect {
        let ch = ((f64::from(w) / dst_aspect).round() as u32).clamp(1, h);
        (0, (h - ch) / 2, w, ch)
    } else {
        (0, 0, w, h)
    };

    let cropped = if crop_w != w || crop_h != h {
        imageops::crop(&mut img, crop_x, crop_y, crop_w, crop_h).to_image()
    } else {
        img
    };

    if cropped.width() == target_w && cropped.height() == target_h {
        return cropped;
    }
    imageops::resize(&cropped, target_w, target_h, FilterType::Triangle)
}

/// Creates an animated GIF slideshow from multiple image byte slices.
/// Preserves the first image's natural aspect ratio (up to `max_dim`, never upscaling)
/// and cover-crops every frame edge-to-edge with zero letterbox borders.
pub fn create_gif_slideshow(
    images_bytes: &[&[u8]],
    frame_delay_ms: u32,
    max_dim: u32,
) -> Result<Vec<u8>, AnimationError> {
    if !(2..=MAX_SLIDESHOW_FRAMES).contains(&images_bytes.len()) {
        return Err(AnimationError::InvalidInput(format!(
            "GIF slideshow requires between 2 and {MAX_SLIDESHOW_FRAMES} images, got {}",
            images_bytes.len()
        )));
    }
    let total_input_bytes: usize = images_bytes
        .iter()
        .fold(0usize, |acc, b| acc.saturating_add(b.len()));
    if total_input_bytes > MAX_TOTAL_INPUT_BYTES {
        return Err(AnimationError::InvalidInput(format!(
            "GIF slideshow total input exceeds {} MiB limit",
            MAX_TOTAL_INPUT_BYTES / (1024 * 1024)
        )));
    }
    let cap = if max_dim == 0 {
        1080
    } else {
        max_dim.clamp(64, 1440)
    };
    let delay = Delay::from_numer_denom_ms(frame_delay_ms.clamp(50, 10000), 1);

    let mut out = Vec::with_capacity(128 * 1024);
    {
        let mut encoder = GifEncoder::new_with_speed(&mut out, 10);
        encoder.set_repeat(Repeat::Infinite)?;
        let mut canvas_dims: Option<(u32, u32)> = None;

        for img_bytes in images_bytes {
            let rgba = decode_safe(img_bytes)?.into_rgba8();
            let (w, h) = rgba.dimensions();
            if w == 0 || h == 0 {
                continue;
            }

            let (canvas_w, canvas_h) = *canvas_dims.get_or_insert_with(|| {
                let scale = (f64::from(cap) / f64::from(w))
                    .min(f64::from(cap) / f64::from(h))
                    .min(1.0);
                let cw = ((f64::from(w) * scale).round() as u32).clamp(1, cap);
                let ch = ((f64::from(h) * scale).round() as u32).clamp(1, cap);
                (cw, ch)
            });

            let frame_rgba = cover_crop(rgba, canvas_w, canvas_h);
            encoder.encode_frame(Frame::from_parts(frame_rgba, 0, 0, delay))?;
        }
    }

    if total_input_bytes > 1_000_000 {
        let _ = crate::reclaimer::run_malloc_trim();
    }
    Ok(out)
}

/// Creates an animated GIF collage from 2 to 9 images.
/// Layouts:
/// - "reveal": Animates sequentially adding/revealing each panel into the collage grid, then showing all panels.
/// - "spotlight": Shows all panels in the grid, but each frame highlights one panel.
/// - "grid": Default 2x2 or 3x3 layout animation.
pub fn create_gif_collage(
    images_bytes: &[&[u8]],
    frame_delay_ms: u32,
    layout: &str,
) -> Result<Vec<u8>, AnimationError> {
    let count = images_bytes.len();
    if !(2..=9).contains(&count) {
        return Err(AnimationError::InvalidInput(format!(
            "GIF collage requires between 2 and 9 images, got {count}"
        )));
    }

    let total_input_bytes: usize = images_bytes
        .iter()
        .fold(0usize, |acc, b| acc.saturating_add(b.len()));
    if total_input_bytes > MAX_TOTAL_INPUT_BYTES {
        return Err(AnimationError::InvalidInput(format!(
            "GIF collage total input exceeds {} MiB limit",
            MAX_TOTAL_INPUT_BYTES / (1024 * 1024)
        )));
    }

    // Header-only dimension probe so we never hold 9 full-resolution RgbaImages in RAM simultaneously.
    let mut max_input_dim: u32 = 0;
    for b in images_bytes {
        let reader = ImageReader::new(Cursor::new(b)).with_guessed_format()?;
        let (w, h) = reader.into_dimensions()?;
        if w == 0 || h == 0 || w > 4096 || h > 4096 {
            return Err(AnimationError::InvalidInput(format!(
                "Image dimensions {w}x{h} outside allowed bounds (1..=4096)"
            )));
        }
        max_input_dim = max_input_dim.max(w).max(h);
    }

    let delay = Delay::from_numer_denom_ms(frame_delay_ms.clamp(100, 5000), 1);

    // Compute grid layout: (cols, rows)
    let (cols, rows) = match count {
        2 => (2, 1),
        3 => (3, 1),
        4 => (2, 2),
        5 | 6 => (3, 2),
        _ => (3, 3),
    };

    // Proportional rectangular canvas for non-square grids (2x1, 3x1, 3x2) with square tiles.
    let max_grid_side = cols.max(rows);
    let max_cell = (1024 / max_grid_side).max(128);
    let min_cell = (512 / max_grid_side).max(128);
    let cell_size = max_input_dim.clamp(min_cell, max_cell);
    let cell_w = cell_size;
    let cell_h = cell_size;
    let canvas_w = cell_w * cols;
    let canvas_h = cell_h * rows;

    // Decode and immediately downscale each tile one by one to bound peak RAM.
    let mut cell_images: Vec<RgbaImage> = Vec::with_capacity(count);
    for b in images_bytes {
        let img = decode_safe(b)?.into_rgba8();
        cell_images.push(cover_crop(img, cell_w, cell_h));
    }

    // Precompute dimmed panels once for non-reveal layouts (avoids O(N^2) clones + pixel loops)
    let dimmed_cells: Vec<RgbaImage> = if layout != "reveal" {
        cell_images
            .iter()
            .map(|c| {
                let mut d = c.clone();
                dim_image(&mut d, 0.45);
                d
            })
            .collect()
    } else {
        Vec::new()
    };

    let mut out = Vec::with_capacity(128 * 1024);
    {
        let mut encoder = GifEncoder::new_with_speed(&mut out, 10);
        encoder.set_repeat(Repeat::Infinite)?;
        let mut frame_canvas = RgbaImage::from_pixel(canvas_w, canvas_h, Rgba([20, 24, 30, 255]));

        let num_frames = count + 1;
        for f in 0..num_frames {
            for p in frame_canvas.pixels_mut() {
                *p = Rgba([20, 24, 30, 255]);
            }

            for (idx, cell_img) in cell_images.iter().enumerate() {
                let c = (idx as u32) % cols;
                let r = (idx as u32) / cols;
                let x = c * cell_w;
                let y = r * cell_h;

                let is_active = if f < count {
                    match layout {
                        "reveal" => idx <= f,
                        _ => idx == f,
                    }
                } else {
                    true
                };

                if is_active {
                    imageops::overlay(&mut frame_canvas, cell_img, x as i64, y as i64);
                } else if layout != "reveal" {
                    imageops::overlay(&mut frame_canvas, &dimmed_cells[idx], x as i64, y as i64);
                }
            }

            let frame_delay = if f == count {
                Delay::from_numer_denom_ms(frame_delay_ms.saturating_mul(2).clamp(200, 8000), 1)
            } else {
                delay
            };

            let frame = Frame::from_parts(frame_canvas.clone(), 0, 0, frame_delay);
            encoder.encode_frame(frame)?;
        }
    }

    if total_input_bytes > 1_000_000 {
        let _ = crate::reclaimer::run_malloc_trim();
    }
    Ok(out)
}

fn dim_image(img: &mut RgbaImage, factor: f32) {
    for pixel in img.pixels_mut() {
        pixel[0] = (pixel[0] as f32 * factor) as u8;
        pixel[1] = (pixel[1] as f32 * factor) as u8;
        pixel[2] = (pixel[2] as f32 * factor) as u8;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_create_sticker_bytes_valid_dimensions() {
        let img = RgbaImage::new(800, 600);
        let mut png_bytes = Vec::new();
        img.write_to(&mut Cursor::new(&mut png_bytes), image::ImageFormat::Png)
            .unwrap();

        let sticker = create_sticker_bytes(&png_bytes, false).unwrap();
        assert!(!sticker.is_empty());
        assert!(sticker.len() < 512 * 1024, "Sticker must be <= 512KB");

        // Verify it can be decoded as WebP and has max dimension 512
        let decoded = decode_safe(&sticker).unwrap();
        let (w, h) = decoded.dimensions();
        assert_eq!(w, 512);
        assert_eq!(h, 384);
    }

    #[test]
    fn test_create_sticker_bytes_padded() {
        let img = RgbaImage::new(300, 600);
        let mut png_bytes = Vec::new();
        img.write_to(&mut Cursor::new(&mut png_bytes), image::ImageFormat::Png)
            .unwrap();

        let sticker = create_sticker_bytes(&png_bytes, true).unwrap();
        let decoded = decode_safe(&sticker).unwrap();
        let (w, h) = decoded.dimensions();
        assert_eq!(w, 512);
        assert_eq!(h, 512);
    }

    #[test]
    fn test_create_sticker_bytes_oversized_rejected() {
        // High-entropy random noise that in lossless VP8L exceeds 512KB
        let mut img = RgbaImage::new(512, 512);
        let mut state: u32 = 0x12345678;
        for pixel in img.pixels_mut() {
            state = state.wrapping_mul(1664525).wrapping_add(1013904223);
            let r = (state >> 24) as u8;
            state = state.wrapping_mul(1664525).wrapping_add(1013904223);
            let g = (state >> 24) as u8;
            state = state.wrapping_mul(1664525).wrapping_add(1013904223);
            let b = (state >> 24) as u8;
            *pixel = Rgba([r, g, b, 255]);
        }
        let mut png_bytes = Vec::new();
        img.write_to(&mut Cursor::new(&mut png_bytes), image::ImageFormat::Png)
            .unwrap();

        let res = create_sticker_bytes(&png_bytes, false);
        assert!(
            res.is_err(),
            "Must reject lossless WebP exceeding 512KB Telegram limit"
        );
    }

    #[test]
    fn test_create_gif_slideshow() {
        let img1 = RgbaImage::from_pixel(160, 90, Rgba([200, 40, 40, 255]));
        let mut b1 = Vec::new();
        img1.write_to(&mut Cursor::new(&mut b1), image::ImageFormat::Png)
            .unwrap();

        let img2 = RgbaImage::from_pixel(120, 120, Rgba([40, 200, 40, 255]));
        let mut b2 = Vec::new();
        img2.write_to(&mut Cursor::new(&mut b2), image::ImageFormat::Png)
            .unwrap();

        let gif = create_gif_slideshow(&[&b1, &b2], 500, 256).unwrap();
        assert!(!gif.is_empty());
        assert_eq!(&gif[0..3], b"GIF");

        // Preserves first image's 160x90 dimensions without upscaling or square letterboxing
        let decoded = decode_safe(&gif).unwrap();
        assert_eq!(decoded.dimensions(), (160, 90));
    }

    #[test]
    fn test_create_gif_collage() {
        let mut frames = Vec::new();
        for _ in 0..4 {
            let img = RgbaImage::new(80, 80);
            let mut b = Vec::new();
            img.write_to(&mut Cursor::new(&mut b), image::ImageFormat::Png)
                .unwrap();
            frames.push(b);
        }

        let slice_refs: Vec<&[u8]> = frames.iter().map(|f| f.as_slice()).collect();
        let gif = create_gif_collage(&slice_refs, 400, "spotlight").unwrap();
        assert!(!gif.is_empty());
        assert_eq!(&gif[0..3], b"GIF");

        // 2-image collage uses proportional 2:1 rectangular canvas (width == 2 * height)
        let gif2 = create_gif_collage(&slice_refs[..2], 400, "spotlight").unwrap();
        let decoded2 = decode_safe(&gif2).unwrap();
        let (w2, h2) = decoded2.dimensions();
        assert_eq!(
            w2,
            h2 * 2,
            "expected 2:1 canvas for 2-image collage, got {w2}x{h2}"
        );

        // Slideshow rejects > MAX_SLIDESHOW_FRAMES
        let too_many: Vec<&[u8]> = vec![frames[0].as_slice(); MAX_SLIDESHOW_FRAMES + 1];
        assert!(create_gif_slideshow(&too_many, 400, 256).is_err());
    }
}
