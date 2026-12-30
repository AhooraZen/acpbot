use image::codecs::jpeg::JpegEncoder;
use image::imageops::FilterType;
use image::{DynamicImage, GenericImageView};
use std::fs::File;
use std::io::{BufWriter, Cursor, Write};
use std::path::Path;

const MAX_DIM_LIMIT: u32 = 4096;

#[derive(Debug)]
pub enum ResizeError {
    Io(std::io::Error),
    Image(image::ImageError),
}

impl std::fmt::Display for ResizeError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            ResizeError::Io(e) => write!(f, "IO error: {e}"),
            ResizeError::Image(e) => write!(f, "Image error: {e}"),
        }
    }
}

impl std::error::Error for ResizeError {}
impl From<std::io::Error> for ResizeError {
    fn from(e: std::io::Error) -> Self {
        Self::Io(e)
    }
}
impl From<image::ImageError> for ResizeError {
    fn from(e: image::ImageError) -> Self {
        Self::Image(e)
    }
}

/// Decodes static images via `image`, falling back to `image-webp` first-frame decode for
/// animated/VP8X WebP while strictly preserving the 4096x4096 dimension guard.
fn decode_bytes_with_webp_fallback(bytes: &[u8]) -> Result<DynamicImage, ResizeError> {
    let mut reader = image::ImageReader::new(Cursor::new(bytes)).with_guessed_format()?;
    let mut limits = image::Limits::default();
    limits.max_image_width = Some(MAX_DIM_LIMIT);
    limits.max_image_height = Some(MAX_DIM_LIMIT);
    reader.limits(limits);

    match reader.decode() {
        Ok(img) => Ok(img),
        Err(err @ image::ImageError::Limits(_)) => Err(err.into()),
        Err(err) if bytes.len() >= 12 && bytes.starts_with(b"RIFF") && &bytes[8..12] == b"WEBP" => {
            decode_webp_first_frame(bytes).ok_or_else(|| err.into())
        }
        Err(err) => Err(err.into()),
    }
}

fn decode_webp_first_frame(bytes: &[u8]) -> Option<DynamicImage> {
    let mut decoder = image_webp::WebPDecoder::new(Cursor::new(bytes)).ok()?;
    let (w, h) = decoder.dimensions();
    if w == 0 || h == 0 || w > MAX_DIM_LIMIT || h > MAX_DIM_LIMIT {
        return None;
    }
    let buf_len = decoder.output_buffer_size()?;
    let mut buf = vec![0u8; buf_len];
    decoder.read_frame(&mut buf).ok()?;
    if decoder.has_alpha() {
        image::RgbaImage::from_raw(w, h, buf).map(DynamicImage::ImageRgba8)
    } else {
        image::RgbImage::from_raw(w, h, buf).map(DynamicImage::ImageRgb8)
    }
}

fn encode_resized_jpeg<W: Write>(
    img: DynamicImage,
    max_dim: u32,
    quality: u8,
    writer: &mut W,
) -> Result<(), ResizeError> {
    let (w, h) = img.dimensions();
    let final_img = if (w > max_dim || h > max_dim) && max_dim > 0 {
        img.resize(max_dim, max_dim, FilterType::Triangle)
    } else {
        img
    };
    let rgb = final_img.to_rgb8();
    let mut encoder = JpegEncoder::new_with_quality(writer, quality.clamp(1, 100));
    encoder.encode(
        rgb.as_raw(),
        rgb.width(),
        rgb.height(),
        image::ExtendedColorType::Rgb8,
    )?;
    Ok(())
}

pub fn resize_image(
    input_path: &Path,
    output_path: &Path,
    max_dim: u32,
    quality: u8,
) -> Result<(), ResizeError> {
    let raw = std::fs::read(input_path)?;
    let img = decode_bytes_with_webp_fallback(&raw)?;
    drop(raw);

    let out_file = File::create(output_path)?;
    let mut writer = BufWriter::new(out_file);
    encode_resized_jpeg(img, max_dim, quality, &mut writer)?;
    writer.flush()?;
    drop(writer);

    let _ = crate::reclaimer::evict_file_page_cache(input_path);
    let _ = crate::reclaimer::evict_file_page_cache(output_path);
    let _ = crate::reclaimer::run_malloc_trim();
    Ok(())
}

/// In-memory image resizing and transcoding to JPEG.
#[allow(dead_code)]
pub fn resize_image_bytes(
    input_bytes: &[u8],
    max_dim: u32,
    quality: u8,
) -> Result<Vec<u8>, ResizeError> {
    let img = decode_bytes_with_webp_fallback(input_bytes)?;
    let mut out = Vec::with_capacity(32 * 1024);
    encode_resized_jpeg(img, max_dim, quality, &mut out)?;
    if input_bytes.len() > 1_000_000 {
        let _ = crate::reclaimer::run_malloc_trim();
    }
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn resizes_and_guards_limits() {
        let dir = std::env::temp_dir().join(format!("test_resize_{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let (input, bomb, output) = (
            dir.join("in.png"),
            dir.join("bomb.png"),
            dir.join("out.jpg"),
        );

        image::RgbImage::new(100, 100)
            .save_with_format(&input, image::ImageFormat::Png)
            .unwrap();
        resize_image(&input, &output, 50, 80).unwrap();
        let decoded = image::open(&output).unwrap();
        assert!(decoded.width() <= 50 && decoded.height() <= 50);

        let mut png = Vec::new();
        image::RgbImage::new(200, 100)
            .write_to(&mut Cursor::new(&mut png), image::ImageFormat::Png)
            .unwrap();
        let out = resize_image_bytes(&png, 80, 85).unwrap();
        assert_eq!(&out[..2], &[0xff, 0xd8]);

        image::RgbImage::new(4097, 1)
            .save_with_format(&bomb, image::ImageFormat::Png)
            .unwrap();
        assert!(matches!(
            resize_image(&bomb, &output, 800, 80),
            Err(ResizeError::Image(image::ImageError::Limits(_)))
        ));
        let _ = std::fs::remove_dir_all(dir);
    }
}
