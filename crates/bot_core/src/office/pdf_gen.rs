use super::resolve_scale_and_body_pt;
use flate2::{write::ZlibEncoder, Compression};
use image::GenericImageView;
use pdf_writer::{Content, Filter, Finish, Name, Pdf, Rect, Ref, Str};
use serde::Deserialize;
use std::io::{Cursor, Write};
use std::path::Path;

#[derive(Debug, Deserialize)]
pub struct PdfTextSpec {
    pub title: String,
    pub content: String,
    #[serde(default)]
    pub page_size: Option<String>,
    #[serde(default)]
    pub scale: Option<f64>,
    #[serde(default)]
    pub font_size: Option<f64>,
}

fn sanitize_winansi(s: &str) -> String {
    s.chars()
        .map(|c| {
            let code = c as u32;
            if (0x20..=0x7E).contains(&code) || (0xA0..=0xFF).contains(&code) {
                c
            } else {
                '?'
            }
        })
        .collect()
}

fn wrap_line(line: &str, max_chars: usize) -> Vec<String> {
    let clean = sanitize_winansi(line);
    if clean.len() <= max_chars {
        return vec![clean];
    }
    let mut wrapped = Vec::new();
    let mut rest = clean.as_str();
    while rest.len() > max_chars {
        let mut cut = rest[..max_chars].rfind(' ').unwrap_or(0);
        if cut == 0 {
            cut = max_chars;
        }
        wrapped.push(rest[..cut].trim_end().to_string());
        rest = rest[cut..].trim_start();
    }
    if !rest.is_empty() {
        wrapped.push(rest.to_string());
    }
    wrapped
}

pub fn generate_text_pdf(spec: &PdfTextSpec, out_path: &Path) -> Result<(), String> {
    let (_, body_pt) = resolve_scale_and_body_pt(spec.scale, spec.font_size, 14.5);
    let title_pt = ((body_pt * 1.55) * 10.0).round() / 10.0;
    let line_h = (body_pt * 1.45).round();
    let (pw, ph) = match spec
        .page_size
        .as_deref()
        .map(str::to_ascii_lowercase)
        .as_deref()
    {
        Some("letter") => (612.0f32, 792.0f32),
        Some("a5") => (420.0f32, 595.0f32),
        Some("slide_16_9") => (960.0f32, 540.0f32),
        Some("legal") => (612.0f32, 1008.0f32),
        _ => (595.0f32, 842.0f32),
    };
    let margin = 48.0f32;
    let max_chars = ((pw as f64 - margin as f64 * 2.0) / (body_pt * 0.56))
        .floor()
        .max(24.0) as usize;

    let normalized = spec
        .content
        .replace("\r\n", "\n")
        .replace('\r', "\n")
        .replace('\t', "    ");
    let wrapped_lines: Vec<String> = normalized
        .split('\n')
        .flat_map(|l| wrap_line(l, max_chars))
        .collect();

    let mut pdf = Pdf::new();
    let (cat_id, tree_id, f_reg_id, f_bold_id) =
        (Ref::new(1), Ref::new(2), Ref::new(3), Ref::new(4));
    let mut next_id = 5i32;
    let mut alloc = || {
        let id = Ref::new(next_id);
        next_id += 1;
        id
    };

    pdf.catalog(cat_id).pages(tree_id);
    pdf.type1_font(f_reg_id).base_font(Name(b"Helvetica"));
    pdf.type1_font(f_bold_id).base_font(Name(b"Helvetica-Bold"));

    let mut page_ids = Vec::new();
    let mut idx = 0usize;
    let mut first_page = true;
    loop {
        let (page_id, content_id) = (alloc(), alloc());
        page_ids.push(page_id);
        let mut content = Content::new();
        let mut y = ph - margin;

        if first_page {
            content.begin_text();
            content.set_font(Name(b"F2"), title_pt as f32);
            content.set_fill_rgb(0.0, 0.0, 0.0);
            content.next_line(margin, y);
            content.show(Str(sanitize_winansi(&spec.title).as_bytes()));
            content.end_text();
            y -= (title_pt * 1.7).round() as f32;
            first_page = false;
        }

        content.begin_text();
        content.set_font(Name(b"F1"), body_pt as f32);
        content.set_fill_rgb(0.15, 0.15, 0.15);
        let mut started = false;
        while idx < wrapped_lines.len() && y >= margin {
            if !started {
                content.next_line(margin, y);
                started = true;
            } else {
                content.next_line(0.0, -(line_h as f32));
            }
            content.show(Str(wrapped_lines[idx].as_bytes()));
            y -= line_h as f32;
            idx += 1;
        }
        content.end_text();

        pdf.stream(content_id, &content.finish());
        let mut page = pdf.page(page_id);
        page.media_box(Rect::new(0.0, 0.0, pw, ph));
        page.parent(tree_id);
        page.contents(content_id);
        let mut res = page.resources();
        let mut fonts = res.fonts();
        fonts.pair(Name(b"F1"), f_reg_id);
        fonts.pair(Name(b"F2"), f_bold_id);
        fonts.finish();
        res.finish();
        page.finish();
        if idx >= wrapped_lines.len() {
            break;
        }
    }

    pdf.pages(tree_id)
        .kids(page_ids.iter().copied())
        .count(page_ids.len() as i32);
    std::fs::write(out_path, pdf.finish()).map_err(|e| e.to_string())
}

pub fn convert_image_to_pdf(input_path: &Path, out_path: &Path) -> Result<(), String> {
    let raw = std::fs::read(input_path).map_err(|e| e.to_string())?;
    let mut pdf = Pdf::new();
    let (cat_id, tree_id, page_id, content_id, img_id) = (
        Ref::new(1),
        Ref::new(2),
        Ref::new(3),
        Ref::new(4),
        Ref::new(5),
    );
    pdf.catalog(cat_id).pages(tree_id);
    pdf.pages(tree_id).kids([page_id]).count(1);

    let (w, h, is_jpeg) = {
        let reader = image::ImageReader::new(Cursor::new(&raw))
            .with_guessed_format()
            .map_err(|e| e.to_string())?;
        let fmt = reader.format();
        if fmt == Some(image::ImageFormat::Jpeg) {
            let (jw, jh) = reader.into_dimensions().map_err(|e| e.to_string())?;
            (jw, jh, true)
        } else {
            let dyn_img = match reader.decode() {
                Ok(d) => d,
                Err(_) if raw.len() >= 12 && raw.starts_with(b"RIFF") && &raw[8..12] == b"WEBP" => {
                    let mut dec = image_webp::WebPDecoder::new(Cursor::new(&raw))
                        .map_err(|e| e.to_string())?;
                    let (ww, wh) = dec.dimensions();
                    let len = dec.output_buffer_size().ok_or("Invalid WebP buffer size")?;
                    let mut buf = vec![0u8; len];
                    dec.read_frame(&mut buf).map_err(|e| e.to_string())?;
                    if dec.has_alpha() {
                        image::RgbaImage::from_raw(ww, wh, buf)
                            .map(image::DynamicImage::ImageRgba8)
                            .ok_or("Invalid WebP RGBA")?
                    } else {
                        image::RgbImage::from_raw(ww, wh, buf)
                            .map(image::DynamicImage::ImageRgb8)
                            .ok_or("Invalid WebP RGB")?
                    }
                }
                Err(e) => return Err(e.to_string()),
            };
            let (iw, ih) = dyn_img.dimensions();
            // Flatten any transparency over pure white background, matching PDF page rendering
            let mut rgb_raw = Vec::with_capacity((iw * ih * 3) as usize);
            for pixel in dyn_img.to_rgba8().pixels() {
                let a = pixel[3] as f32 / 255.0;
                rgb_raw.push((pixel[0] as f32 * a + 255.0 * (1.0 - a)).round() as u8);
                rgb_raw.push((pixel[1] as f32 * a + 255.0 * (1.0 - a)).round() as u8);
                rgb_raw.push((pixel[2] as f32 * a + 255.0 * (1.0 - a)).round() as u8);
            }
            let mut enc = ZlibEncoder::new(Vec::new(), Compression::fast());
            enc.write_all(&rgb_raw).map_err(|e| e.to_string())?;
            let compressed = enc.finish().map_err(|e| e.to_string())?;
            let mut im = pdf.image_xobject(img_id, &compressed);
            im.filter(Filter::FlateDecode);
            im.width(iw as i32);
            im.height(ih as i32);
            im.color_space().device_rgb();
            im.bits_per_component(8);
            (iw, ih, false)
        }
    };

    if is_jpeg {
        let mut im = pdf.image_xobject(img_id, &raw);
        im.filter(Filter::DctDecode);
        im.width(w as i32);
        im.height(h as i32);
        im.color_space().device_rgb();
        im.bits_per_component(8);
    }

    let (fw, fh) = (w as f32, h as f32);
    let mut content = Content::new();
    content.save_state();
    content.transform([fw, 0.0, 0.0, fh, 0.0, 0.0]);
    content.x_object(Name(b"Im0"));
    content.restore_state();
    pdf.stream(content_id, &content.finish());

    let mut page = pdf.page(page_id);
    page.media_box(Rect::new(0.0, 0.0, fw, fh));
    page.parent(tree_id);
    page.contents(content_id);
    let mut res = page.resources();
    res.x_objects().pair(Name(b"Im0"), img_id);
    res.finish();
    page.finish();

    std::fs::write(out_path, pdf.finish()).map_err(|e| e.to_string())
}
