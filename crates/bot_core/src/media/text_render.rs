use std::sync::{Mutex, OnceLock};

use cosmic_text::{
    fontdb, Align, Attrs, Buffer, Command, Family, FontSystem, Metrics, Shaping, SwashCache,
    Weight, Wrap,
};
use image::RgbaImage;
use tiny_skia::{
    Color, FillRule, LineCap, LineJoin, Paint, Path, PathBuilder, Pixmap, Rect, Stroke, Transform,
};

const VAZIRMATN_BOLD: &[u8] = include_bytes!("../../../../assets/fonts/Vazirmatn-Bold.ttf");
const SAFE_CLAMP_PX: f32 = 4.0;
const RLM: char = '\u{200F}';

#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum TextAnchor {
    TopLeft,
    #[serde(alias = "top")]
    TopCenter,
    TopRight,
    CenterLeft,
    #[serde(alias = "custom")]
    Center,
    CenterRight,
    BottomLeft,
    #[serde(alias = "bottom")]
    BottomCenter,
    BottomRight,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum TextAlign {
    Auto,
    Right,
    Center,
    Left,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum TextEffect {
    None,
    Fade,
    Pop,
    SlideUp,
    Typewriter,
}

fn default_anchor() -> TextAnchor {
    TextAnchor::BottomCenter
}
fn default_max_width() -> f32 {
    0.9
}
fn default_align() -> TextAlign {
    TextAlign::Auto
}
fn default_color() -> String {
    "#FFFFFF".to_string()
}
fn default_stroke_color() -> String {
    "#000000".to_string()
}
fn default_effect() -> TextEffect {
    TextEffect::None
}
fn default_wm_enabled() -> bool {
    true
}
fn default_wm_text() -> String {
    "@kharabkar7xbot".to_string()
}
fn default_wm_pad() -> u32 {
    10
}

#[derive(Debug, Clone, serde::Deserialize)]
pub struct TextOverlaySpec {
    pub text: String,
    #[serde(default = "default_anchor")]
    pub anchor: TextAnchor,
    #[serde(default)]
    pub x: Option<f32>,
    #[serde(default)]
    pub y: Option<f32>,
    #[serde(default = "default_max_width")]
    pub max_width: f32,
    #[serde(default = "default_align")]
    pub align: TextAlign,
    #[serde(default)]
    pub rotation_deg: f32,
    #[serde(default)]
    pub font_size: Option<u32>,
    #[serde(default = "default_color")]
    pub color: String,
    #[serde(default = "default_stroke_color")]
    pub stroke_color: String,
    #[serde(default)]
    pub stroke_width: Option<f32>,
    #[serde(default)]
    pub bg_color: Option<String>,
    #[serde(default)]
    pub start_ms: Option<u64>,
    #[serde(default)]
    pub end_ms: Option<u64>,
    #[serde(default = "default_effect")]
    pub effect: TextEffect,
}

#[derive(Debug, Clone, serde::Deserialize)]
pub struct WatermarkSpec {
    #[serde(default = "default_wm_enabled")]
    pub enabled: bool,
    #[serde(default = "default_wm_text")]
    pub text: String,
    #[serde(default = "default_wm_pad")]
    pub pad_px: u32,
}

struct TextEngine {
    font_system: FontSystem,
    swash_cache: SwashCache,
    family_name: String,
}

// ponytail: global mutex around FontSystem/SwashCache; switch to thread-local if parallel frame rendering contends.
static ENGINE: OnceLock<Mutex<TextEngine>> = OnceLock::new();

fn text_engine() -> &'static Mutex<TextEngine> {
    ENGINE.get_or_init(|| {
        let mut db = fontdb::Database::new();
        db.load_font_data(VAZIRMATN_BOLD.to_vec());
        let family_name = db
            .faces()
            .next()
            .and_then(|face| face.families.first().map(|(name, _)| name.clone()))
            .unwrap_or_else(|| "Vazirmatn".to_string());
        db.set_sans_serif_family(family_name.clone());
        let font_system = FontSystem::new_with_locale_and_db("fa-IR".to_string(), db);
        Mutex::new(TextEngine {
            font_system,
            swash_cache: SwashCache::new(),
            family_name,
        })
    })
}

fn validate_text_spec(spec: &TextOverlaySpec) -> Result<(), String> {
    if spec.x.is_some_and(|v| !v.is_finite())
        || spec.y.is_some_and(|v| !v.is_finite())
        || !spec.max_width.is_finite()
        || !spec.rotation_deg.is_finite()
        || spec.stroke_width.is_some_and(|v| !v.is_finite())
    {
        return Err("text overlay numeric fields must be finite".to_string());
    }
    Ok(())
}

pub fn render_text_overlay_pixmap(
    w: u32,
    h: u32,
    spec: &TextOverlaySpec,
    frame_ms: u64,
    duration_ms: u64,
) -> Result<Option<Pixmap>, String> {
    if w == 0 || h == 0 || spec.text.trim().is_empty() {
        return Ok(None);
    }
    validate_text_spec(spec)?;

    let start = spec.start_ms.unwrap_or(0);
    if frame_ms < start {
        return Ok(None);
    }
    if let Some(end) = spec.end_ms {
        if frame_ms > end {
            return Ok(None);
        }
    }

    let end = spec.end_ms.unwrap_or(duration_ms).max(start);
    let span_ms = end.saturating_sub(start).max(1) as f32;
    let elapsed_ms = frame_ms.saturating_sub(start) as f32;
    let intro_ms = (span_ms * 0.35).clamp(1.0, 350.0);
    let intro_t = (elapsed_ms / intro_ms).clamp(0.0, 1.0);

    let font_size = match spec.font_size {
        Some(sz) if sz > 0 => (sz as f32).clamp(8.0, 240.0),
        _ => ((w as f32) * 0.095).clamp(36.0, 150.0),
    };

    let (visible_text, alpha_mul, scale, y_offset) = match spec.effect {
        TextEffect::None => (spec.text.clone(), 1.0_f32, 1.0_f32, 0.0_f32),
        TextEffect::Fade => (spec.text.clone(), ease_out_cubic(intro_t), 1.0, 0.0),
        TextEffect::Pop => {
            let s = 0.65 + 0.35 * ease_out_back(intro_t);
            let a = (intro_t * 2.0).min(1.0);
            (spec.text.clone(), a, s, 0.0)
        }
        TextEffect::SlideUp => {
            let ease = ease_out_cubic(intro_t);
            let dy = (1.0 - ease) * font_size * 0.8;
            let a = (intro_t * 1.5).min(1.0);
            (spec.text.clone(), a, 1.0, dy)
        }
        TextEffect::Typewriter => {
            let cluster_ends = grapheme_cluster_end_indices(&spec.text);
            if cluster_ends.is_empty() {
                return Ok(None);
            }
            let total_clusters = cluster_ends.len();
            let frac = (elapsed_ms / span_ms).clamp(0.0, 1.0);
            let visible_count =
                ((total_clusters as f32 * frac).ceil() as usize).clamp(1, total_clusters);
            let end_byte = cluster_ends[visible_count - 1];
            (spec.text[..end_byte].to_string(), 1.0, 1.0, 0.0)
        }
    };

    if alpha_mul <= 0.004 || visible_text.trim().is_empty() {
        return Ok(None);
    }

    let fill_rgba = parse_hex_rgba(&spec.color)?;
    let stroke_rgba = parse_hex_rgba(&spec.stroke_color)?;
    let bg_rgba = match &spec.bg_color {
        Some(hex) if !hex.trim().is_empty() => Some(parse_hex_rgba(hex)?),
        _ => None,
    };

    // Lock BiDi direction and layout bounds to the full `spec.text` so Typewriter frames
    // never jump alignment or flip LTR->RTL mid-animation.
    let has_rtl = contains_rtl_script(&spec.text);
    let prepared = prepare_bidi_text_with_rtl(&visible_text, has_rtl);
    let align = resolve_align(spec.align, spec.anchor, has_rtl);
    let max_width_px = (w as f32 * spec.max_width.clamp(0.1, 1.0)).max(font_size * 2.0);

    let Some(text_path) = build_text_path(&prepared, font_size, max_width_px, align)? else {
        return Ok(None);
    };

    let stroke_width = match spec.stroke_width {
        Some(sw) => sw.max(0.0).min(font_size * 0.35),
        None => (font_size * 0.10).clamp(3.0, 14.0),
    };

    let glyph_bounds = if spec.effect == TextEffect::Typewriter && visible_text != spec.text {
        let full_prepared = prepare_bidi_text_with_rtl(&spec.text, has_rtl);
        build_text_path(&full_prepared, font_size, max_width_px, align)?
            .map(|p| p.bounds())
            .unwrap_or_else(|| text_path.bounds())
    } else {
        text_path.bounds()
    };
    let stroke_pad = stroke_width;
    let pill_pad_x = if bg_rgba.is_some() {
        (font_size * 0.42).clamp(10.0, 56.0)
    } else {
        0.0
    };
    let pill_pad_y = if bg_rgba.is_some() {
        (font_size * 0.28).clamp(6.0, 36.0)
    } else {
        0.0
    };

    let box_left = glyph_bounds.left() - pill_pad_x.max(stroke_pad);
    let box_top = glyph_bounds.top() - pill_pad_y.max(stroke_pad);
    let box_right = glyph_bounds.right() + pill_pad_x.max(stroke_pad);
    let box_bottom = glyph_bounds.bottom() + pill_pad_y.max(stroke_pad);
    let box_w = (box_right - box_left).max(1.0);
    let box_h = (box_bottom - box_top).max(1.0);

    let (target_left, target_top) = place_box(w as f32, h as f32, (box_w, box_h), spec, y_offset);

    let local_cx = 0.5 * (box_left + box_right);
    let local_cy = 0.5 * (box_top + box_bottom);
    let target_cx = target_left + 0.5 * box_w;
    let target_cy = target_top + 0.5 * box_h;

    let mut xform = Transform::from_translate(-local_cx, -local_cy);
    if (scale - 1.0).abs() > 1e-4 {
        xform = xform.post_scale(scale, scale);
    }
    if spec.rotation_deg.abs() > 1e-4 {
        xform = xform.post_rotate(spec.rotation_deg);
    }
    xform = xform.post_translate(target_cx, target_cy);

    let mut pixmap =
        Pixmap::new(w, h).ok_or_else(|| format!("failed to allocate pixmap {w}x{h}"))?;

    // 1. Optional rounded pill background.
    if let Some(bg) = bg_rgba {
        let radius = (font_size * 0.35).clamp(4.0, 32.0);
        if let Some(pill) = rounded_rect_path(
            glyph_bounds.left() - pill_pad_x,
            glyph_bounds.top() - pill_pad_y,
            glyph_bounds.width() + pill_pad_x * 2.0,
            glyph_bounds.height() + pill_pad_y * 2.0,
            radius,
        ) {
            let paint = solid_paint(bg, alpha_mul);
            pixmap.fill_path(&pill, &paint, FillRule::Winding, xform, None);
        }
    }

    // 2. Subtle drop shadow.
    let shadow_offset = (font_size * 0.06).clamp(1.5, 8.0);
    let shadow_xform = xform.post_translate(shadow_offset, shadow_offset);
    let shadow_paint = solid_paint([0, 0, 0, 110], alpha_mul);
    pixmap.fill_path(
        &text_path,
        &shadow_paint,
        FillRule::Winding,
        shadow_xform,
        None,
    );

    // 3. Outer vector stroke drawn BEFORE fill so Persian loops never clog.
    if stroke_width > 0.0 && stroke_rgba[3] > 0 {
        let stroke = Stroke {
            width: stroke_width * 2.0,
            line_join: LineJoin::Round,
            line_cap: LineCap::Round,
            ..Stroke::default()
        };
        let stroke_paint = solid_paint(stroke_rgba, alpha_mul);
        pixmap.stroke_path(&text_path, &stroke_paint, &stroke, xform, None);
    }

    // 4. Text fill.
    let fill_paint = solid_paint(fill_rgba, alpha_mul);
    pixmap.fill_path(&text_path, &fill_paint, FillRule::Winding, xform, None);

    Ok(Some(pixmap))
}

pub fn render_static_text_overlay(
    w: u32,
    h: u32,
    spec: &TextOverlaySpec,
) -> Result<Option<Pixmap>, String> {
    let start = spec.start_ms.unwrap_or(0);
    let end = spec.end_ms.unwrap_or(start).max(start);
    render_text_overlay_pixmap(w, h, spec, start, end)
}

pub fn draw_text_overlay(
    canvas: &mut RgbaImage,
    spec: &TextOverlaySpec,
    frame_ms: u64,
    duration_ms: u64,
) -> Result<(), String> {
    if let Some(pixmap) =
        render_text_overlay_pixmap(canvas.width(), canvas.height(), spec, frame_ms, duration_ms)?
    {
        composite_pixmap_over_rgba(canvas, &pixmap);
    }
    Ok(())
}

pub fn render_watermark_pixmap(
    w: u32,
    h: u32,
    spec: &WatermarkSpec,
) -> Result<Option<Pixmap>, String> {
    if !spec.enabled || spec.text.trim().is_empty() || w == 0 || h == 0 {
        return Ok(None);
    }

    let font_size = ((w as f32 * 0.026).round() as u32).clamp(10, 28) as f32;
    let pad = if spec.pad_px == 0 {
        10.0
    } else {
        spec.pad_px as f32
    };
    let prepared = prepare_bidi_text(&spec.text);

    let Some(text_path) = build_text_path(&prepared, font_size, w as f32, Align::Left)? else {
        return Ok(None);
    };

    let bounds = text_path.bounds();
    let min_tx = SAFE_CLAMP_PX - bounds.left();
    let max_tx = (w as f32 - SAFE_CLAMP_PX - bounds.right()).max(min_tx);
    let tx = (pad - bounds.left()).clamp(min_tx, max_tx);
    let min_ty = SAFE_CLAMP_PX - bounds.top();
    let max_ty = (h as f32 - SAFE_CLAMP_PX - bounds.bottom()).max(min_ty);
    let ty = (pad - bounds.top()).clamp(min_ty, max_ty);
    let xform = Transform::from_translate(tx, ty);

    let mut pixmap =
        Pixmap::new(w, h).ok_or_else(|| format!("failed to allocate pixmap {w}x{h}"))?;

    let stroke = Stroke {
        width: (font_size * 0.16).clamp(2.0, 4.0),
        line_join: LineJoin::Round,
        line_cap: LineCap::Round,
        ..Stroke::default()
    };
    let stroke_paint = solid_paint([0x00, 0x00, 0x00, 0x80], 1.0);
    pixmap.stroke_path(&text_path, &stroke_paint, &stroke, xform, None);

    let fill_paint = solid_paint([0xFF, 0xFF, 0xFF, 0x78], 1.0);
    pixmap.fill_path(&text_path, &fill_paint, FillRule::Winding, xform, None);

    Ok(Some(pixmap))
}

#[allow(dead_code)]
pub fn draw_watermark(canvas: &mut RgbaImage, spec: &WatermarkSpec) -> Result<(), String> {
    if let Some(pixmap) = render_watermark_pixmap(canvas.width(), canvas.height(), spec)? {
        composite_pixmap_over_rgba(canvas, &pixmap);
    }
    Ok(())
}

pub fn draw_coordinate_grid(canvas: &mut RgbaImage) -> Result<(), String> {
    let w = canvas.width();
    let h = canvas.height();
    if w == 0 || h == 0 {
        return Ok(());
    }

    let wf = w as f32;
    let hf = h as f32;
    let mut pixmap =
        Pixmap::new(w, h).ok_or_else(|| format!("failed to allocate pixmap {w}x{h}"))?;

    let minor_paint = solid_paint([0xFF, 0xF0, 0x40, 0x99], 1.0);
    let major_casing = solid_paint([0x00, 0x00, 0x00, 0x80], 1.0);
    let major_cyan = solid_paint([0x00, 0xE5, 0xFF, 0xB8], 1.0);
    let major_yellow = solid_paint([0xFF, 0xE6, 0x00, 0xB8], 1.0);

    let tick_len = (wf.min(hf) * 0.018).clamp(4.0, 9.0);
    for idx in 1..20 {
        if idx % 2 == 0 {
            continue;
        }
        let frac = idx as f32 * 0.05;
        let x = (frac * wf).round();
        let y = (frac * hf).round();
        if let Some(rect) = Rect::from_xywh(x, 0.0, 1.0, tick_len) {
            pixmap.fill_rect(rect, &minor_paint, Transform::identity(), None);
        }
        if let Some(rect) = Rect::from_xywh(0.0, y, tick_len, 1.0) {
            pixmap.fill_rect(rect, &minor_paint, Transform::identity(), None);
        }
    }

    let label_size = (wf.min(hf) * 0.028).clamp(10.0, 14.0);
    let label_stroke = Stroke {
        width: 2.4,
        line_join: LineJoin::Round,
        line_cap: LineCap::Round,
        ..Stroke::default()
    };
    let label_stroke_paint = solid_paint([0x00, 0x00, 0x00, 0xD8], 1.0);
    let label_fill_paint = solid_paint([0xFF, 0xF0, 0x40, 0xFF], 1.0);

    for step in 1..=9 {
        let frac = step as f32 * 0.1;
        let x = (frac * wf).round();
        let y = (frac * hf).round();
        let line_paint = if step % 2 == 0 {
            &major_yellow
        } else {
            &major_cyan
        };

        if let Some(casing) = Rect::from_xywh((x - 1.0).max(0.0), 0.0, 3.0, hf) {
            pixmap.fill_rect(casing, &major_casing, Transform::identity(), None);
        }
        if let Some(line) = Rect::from_xywh(x, 0.0, 1.0, hf) {
            pixmap.fill_rect(line, line_paint, Transform::identity(), None);
        }

        if let Some(casing) = Rect::from_xywh(0.0, (y - 1.0).max(0.0), wf, 3.0) {
            pixmap.fill_rect(casing, &major_casing, Transform::identity(), None);
        }
        if let Some(line) = Rect::from_xywh(0.0, y, wf, 1.0) {
            pixmap.fill_rect(line, line_paint, Transform::identity(), None);
        }

        let label = format!("0.{step}");
        if let Some(path) = build_text_path(&label, label_size, 64.0, Align::Left)? {
            let b = path.bounds();

            let top_x = (x - b.width() * 0.5).clamp(2.0, (wf - b.width() - 2.0).max(2.0));
            let top_xf = Transform::from_translate(top_x - b.left(), 3.0 - b.top());
            pixmap.stroke_path(&path, &label_stroke_paint, &label_stroke, top_xf, None);
            pixmap.fill_path(&path, &label_fill_paint, FillRule::Winding, top_xf, None);

            let left_y = (y - b.height() * 0.5).clamp(2.0, (hf - b.height() - 2.0).max(2.0));
            let left_xf = Transform::from_translate(3.0 - b.left(), left_y - b.top());
            pixmap.stroke_path(&path, &label_stroke_paint, &label_stroke, left_xf, None);
            pixmap.fill_path(&path, &label_fill_paint, FillRule::Winding, left_xf, None);
        }
    }

    composite_pixmap_over_rgba(canvas, &pixmap);
    Ok(())
}

fn build_text_path(
    text: &str,
    font_size: f32,
    max_width: f32,
    align: Align,
) -> Result<Option<Path>, String> {
    let mut engine = text_engine()
        .lock()
        .map_err(|_| "text engine lock poisoned".to_string())?;

    let line_height = (font_size * 1.32).ceil();
    let mut buffer = Buffer::new_empty(Metrics::new(font_size, line_height));
    buffer.set_wrap(Wrap::Word);
    buffer.set_size(Some(max_width), None);

    let family_name = engine.family_name.clone();
    let attrs = Attrs::new()
        .family(Family::Name(&family_name))
        .weight(Weight::BOLD);

    buffer.set_text(text, &attrs, Shaping::Advanced, Some(align));
    buffer.shape_until_scroll(&mut engine.font_system, false);

    let mut pb = PathBuilder::new();
    let mut has_segments = false;

    for run in buffer.layout_runs() {
        for glyph in run.glyphs {
            let physical = glyph.physical((0.0, 0.0), 1.0);
            let gx = physical.x as f32;
            let gy = run.line_y + physical.y as f32;

            let TextEngine {
                font_system,
                swash_cache,
                ..
            } = &mut *engine;

            if let Some(commands) =
                swash_cache.get_outline_commands(font_system, physical.cache_key)
            {
                for cmd in commands {
                    match *cmd {
                        Command::MoveTo(p) => {
                            pb.move_to(gx + p.x, gy - p.y);
                        }
                        Command::LineTo(p) => {
                            pb.line_to(gx + p.x, gy - p.y);
                            has_segments = true;
                        }
                        Command::QuadTo(c, p) => {
                            pb.quad_to(gx + c.x, gy - c.y, gx + p.x, gy - p.y);
                            has_segments = true;
                        }
                        Command::CurveTo(c1, c2, p) => {
                            pb.cubic_to(
                                gx + c1.x,
                                gy - c1.y,
                                gx + c2.x,
                                gy - c2.y,
                                gx + p.x,
                                gy - p.y,
                            );
                            has_segments = true;
                        }
                        Command::Close => {
                            pb.close();
                        }
                    }
                }
            }
        }
    }

    if !has_segments {
        return Ok(None);
    }

    Ok(pb.finish())
}

fn contains_rtl_script(text: &str) -> bool {
    text.chars()
        .any(|c| matches!(c, '\u{0600}'..='\u{06FF}' | '\u{FB50}'..='\u{FEFF}'))
}

fn prepare_bidi_text_with_rtl(text: &str, force_rtl: bool) -> String {
    if !force_rtl && !contains_rtl_script(text) {
        return text.to_string();
    }

    let mut out = String::with_capacity(text.len() + 8);
    for (idx, line) in text.split('\n').enumerate() {
        if idx > 0 {
            out.push('\n');
        }
        let starts_ascii = line
            .chars()
            .find(|c| !c.is_whitespace())
            .is_some_and(|c| c.is_ascii());
        if (force_rtl || contains_rtl_script(line)) && starts_ascii {
            out.push(RLM);
        }
        out.push_str(line);
    }
    out
}

fn prepare_bidi_text(text: &str) -> String {
    prepare_bidi_text_with_rtl(text, false)
}

fn resolve_align(align: TextAlign, anchor: TextAnchor, has_rtl: bool) -> Align {
    match align {
        TextAlign::Right => Align::Right,
        TextAlign::Center => Align::Center,
        TextAlign::Left => Align::Left,
        TextAlign::Auto => match anchor {
            TextAnchor::TopCenter | TextAnchor::Center | TextAnchor::BottomCenter => Align::Center,
            TextAnchor::TopRight | TextAnchor::CenterRight | TextAnchor::BottomRight => {
                Align::Right
            }
            TextAnchor::TopLeft | TextAnchor::CenterLeft | TextAnchor::BottomLeft => {
                if has_rtl {
                    Align::Right
                } else {
                    Align::Left
                }
            }
        },
    }
}

fn place_box(
    canvas_w: f32,
    canvas_h: f32,
    (box_w, box_h): (f32, f32),
    spec: &TextOverlaySpec,
    y_offset: f32,
) -> (f32, f32) {
    let margin_x = (canvas_w * 0.04).max(10.0);
    let margin_y = (canvas_h * 0.04).max(10.0);

    let px = match spec.x {
        Some(nx) => nx.clamp(0.0, 1.0) * canvas_w,
        None => match spec.anchor {
            TextAnchor::TopLeft | TextAnchor::CenterLeft | TextAnchor::BottomLeft => margin_x,
            TextAnchor::TopCenter | TextAnchor::Center | TextAnchor::BottomCenter => canvas_w * 0.5,
            TextAnchor::TopRight | TextAnchor::CenterRight | TextAnchor::BottomRight => {
                canvas_w - margin_x
            }
        },
    };

    let py = match spec.y {
        Some(ny) => ny.clamp(0.0, 1.0) * canvas_h,
        None => match spec.anchor {
            TextAnchor::TopLeft | TextAnchor::TopCenter | TextAnchor::TopRight => margin_y,
            TextAnchor::CenterLeft | TextAnchor::Center | TextAnchor::CenterRight => canvas_h * 0.5,
            TextAnchor::BottomLeft | TextAnchor::BottomCenter | TextAnchor::BottomRight => {
                canvas_h - margin_y
            }
        },
    };

    let raw_left = match spec.anchor {
        TextAnchor::TopLeft | TextAnchor::CenterLeft | TextAnchor::BottomLeft => px,
        TextAnchor::TopCenter | TextAnchor::Center | TextAnchor::BottomCenter => px - box_w * 0.5,
        TextAnchor::TopRight | TextAnchor::CenterRight | TextAnchor::BottomRight => px - box_w,
    };

    let raw_top = match spec.anchor {
        TextAnchor::TopLeft | TextAnchor::TopCenter | TextAnchor::TopRight => py,
        TextAnchor::CenterLeft | TextAnchor::Center | TextAnchor::CenterRight => py - box_h * 0.5,
        TextAnchor::BottomLeft | TextAnchor::BottomCenter | TextAnchor::BottomRight => py - box_h,
    } + y_offset;

    let max_left = (canvas_w - SAFE_CLAMP_PX - box_w).max(SAFE_CLAMP_PX);
    let max_top = (canvas_h - SAFE_CLAMP_PX - box_h).max(SAFE_CLAMP_PX);

    (
        raw_left.clamp(SAFE_CLAMP_PX, max_left),
        raw_top.clamp(SAFE_CLAMP_PX, max_top),
    )
}

fn rounded_rect_path(x: f32, y: f32, w: f32, h: f32, r: f32) -> Option<Path> {
    if w <= 0.0 || h <= 0.0 {
        return None;
    }
    let r = r.clamp(0.0, (w * 0.5).min(h * 0.5));
    let k = r * 0.552_284_8;
    let x1 = x + w;
    let y1 = y + h;

    let mut pb = PathBuilder::new();
    pb.move_to(x + r, y);
    pb.line_to(x1 - r, y);
    if r > 0.0 {
        pb.cubic_to(x1 - r + k, y, x1, y + r - k, x1, y + r);
    }
    pb.line_to(x1, y1 - r);
    if r > 0.0 {
        pb.cubic_to(x1, y1 - r + k, x1 - r + k, y1, x1 - r, y1);
    }
    pb.line_to(x + r, y1);
    if r > 0.0 {
        pb.cubic_to(x + r - k, y1, x, y1 - r + k, x, y1 - r);
    }
    pb.line_to(x, y + r);
    if r > 0.0 {
        pb.cubic_to(x, y + r - k, x + r - k, y, x + r, y);
    }
    pb.close();
    pb.finish()
}

fn solid_paint(rgba: [u8; 4], alpha_mul: f32) -> Paint<'static> {
    let a = ((rgba[3] as f32) * alpha_mul.clamp(0.0, 1.0)).round() as u8;
    let mut paint = Paint::default();
    paint.set_color(Color::from_rgba8(rgba[0], rgba[1], rgba[2], a));
    paint.anti_alias = true;
    paint
}

fn parse_hex_rgba(input: &str) -> Result<[u8; 4], String> {
    let hex = input.trim().trim_start_matches('#');
    if !hex.is_ascii() {
        return Err(format!("invalid hex color '{input}'"));
    }
    let expand = |b: u8| -> Result<u8, String> {
        let v = (b as char)
            .to_digit(16)
            .ok_or_else(|| format!("invalid hex color '{input}'"))? as u8;
        Ok((v << 4) | v)
    };
    let pair = |s: &str| -> Result<u8, String> {
        u8::from_str_radix(s, 16).map_err(|_| format!("invalid hex color '{input}'"))
    };

    let bytes = hex.as_bytes();
    match bytes.len() {
        3 => Ok([expand(bytes[0])?, expand(bytes[1])?, expand(bytes[2])?, 255]),
        4 => Ok([
            expand(bytes[0])?,
            expand(bytes[1])?,
            expand(bytes[2])?,
            expand(bytes[3])?,
        ]),
        6 => Ok([pair(&hex[0..2])?, pair(&hex[2..4])?, pair(&hex[4..6])?, 255]),
        8 => Ok([
            pair(&hex[0..2])?,
            pair(&hex[2..4])?,
            pair(&hex[4..6])?,
            pair(&hex[6..8])?,
        ]),
        _ => Err(format!("invalid hex color '{input}'")),
    }
}

fn ease_out_cubic(t: f32) -> f32 {
    let inv = 1.0 - t.clamp(0.0, 1.0);
    1.0 - inv * inv * inv
}

fn ease_out_back(t: f32) -> f32 {
    let c1 = 1.701_58_f32;
    let c3 = c1 + 1.0;
    let x = t.clamp(0.0, 1.0) - 1.0;
    1.0 + c3 * x * x * x + c1 * x * x
}

pub fn composite_pixmap_over_rgba(dst: &mut RgbaImage, src: &Pixmap) {
    let src_data = src.data();
    let dst_data = dst.as_mut();
    for (dst_px, src_px) in dst_data
        .as_chunks_mut::<4>()
        .0
        .iter_mut()
        .zip(src_data.as_chunks::<4>().0)
    {
        let sa = src_px[3];
        if sa == 0 {
            continue;
        }
        if sa == 255 {
            dst_px.copy_from_slice(src_px);
            continue;
        }
        let inv_sa = 255.0 - sa as f32;
        let da = dst_px[3] as f32 / 255.0;
        let out_a = (sa as f32 + inv_sa * da).min(255.0);
        if out_a <= 0.5 {
            dst_px.copy_from_slice(&[0, 0, 0, 0]);
            continue;
        }
        let inv_factor = (inv_sa / 255.0) * da;
        // src_px is premultiplied; dst_px is straight RGBA.
        for c in 0..3 {
            let out_pm = src_px[c] as f32 + dst_px[c] as f32 * inv_factor;
            dst_px[c] = ((out_pm / (out_a / 255.0)).round()).clamp(0.0, 255.0) as u8;
        }
        dst_px[3] = out_a.round().clamp(0.0, 255.0) as u8;
    }
}

/// Returns true if `ch` is a combining mark, Persian ZWNJ, variation selector,
/// or emoji modifier that must stay attached to its preceding base character.
#[inline]
fn is_cluster_continuation(ch: char) -> bool {
    matches!(
        ch,
        '\u{0300}'..='\u{036F}'
            | '\u{0610}'..='\u{061A}'
            | '\u{064B}'..='\u{065F}'
            | '\u{0670}'
            | '\u{06D6}'..='\u{06DC}'
            | '\u{06DF}'..='\u{06E4}'
            | '\u{06E7}'..='\u{06E8}'
            | '\u{06EA}'..='\u{06ED}'
            | '\u{1AB0}'..='\u{1AFF}'
            | '\u{1DC0}'..='\u{1DFF}'
            | '\u{200C}'
            | '\u{20D0}'..='\u{20FF}'
            | '\u{FE00}'..='\u{FE0F}'
            | '\u{FE20}'..='\u{FE2F}'
            | '\u{1F3FB}'..='\u{1F3FF}'
            | '\u{E0100}'..='\u{E01EF}'
    )
}

#[inline]
fn is_regional_indicator(ch: char) -> bool {
    ('\u{1F1E6}'..='\u{1F1FF}').contains(&ch)
}

/// Computes UTF-8 byte end offsets for user-perceived grapheme/base clusters so
/// Typewriter slicing never splits Persian ZWNJ, combining marks, ZWJ sequences,
/// or Regional Indicator flag pairs (e.g. 🇮🇷).
fn grapheme_cluster_end_indices(text: &str) -> Vec<usize> {
    let mut ends = Vec::new();
    let mut join_next = false;
    let mut pending_ri = false;

    for (byte_idx, ch) in text.char_indices() {
        let end = byte_idx + ch.len_utf8();
        if ends.is_empty() {
            ends.push(end);
            join_next = ch == '\u{200D}';
            pending_ri = is_regional_indicator(ch);
            continue;
        }
        if ch == '\u{200D}' {
            if let Some(last) = ends.last_mut() {
                *last = end;
            }
            join_next = true;
            pending_ri = false;
            continue;
        }
        if join_next || is_cluster_continuation(ch) {
            if let Some(last) = ends.last_mut() {
                *last = end;
            }
            join_next = false;
            continue;
        }
        if is_regional_indicator(ch) {
            if pending_ri {
                if let Some(last) = ends.last_mut() {
                    *last = end;
                }
                pending_ri = false;
            } else {
                ends.push(end);
                pending_ri = true;
            }
            continue;
        }
        pending_ri = false;
        ends.push(end);
    }

    ends
}

#[cfg(test)]
mod tests {
    use super::*;
    use image::Rgba;

    fn blank_canvas(w: u32, h: u32) -> RgbaImage {
        RgbaImage::from_pixel(w, h, Rgba([24, 24, 28, 255]))
    }

    fn count_changed_pixels(a: &RgbaImage, b: &RgbaImage) -> usize {
        a.pixels()
            .zip(b.pixels())
            .filter(|(pa, pb)| pa != pb)
            .count()
    }

    #[test]
    fn parses_hex_colors() {
        assert_eq!(parse_hex_rgba("#fff").unwrap(), [255, 255, 255, 255]);
        assert_eq!(parse_hex_rgba("#0008").unwrap(), [0, 0, 0, 0x88]);
        assert_eq!(parse_hex_rgba("#FFFFFF78").unwrap(), [255, 255, 255, 0x78]);
        assert_eq!(parse_hex_rgba("112233").unwrap(), [0x11, 0x22, 0x33, 255]);
        assert!(parse_hex_rgba("#12345").is_err());
    }

    #[test]
    fn prepends_rlm_for_mixed_persian_starting_with_ascii() {
        let mixed = "2026 سال جدید می‌شود";
        let prepared = prepare_bidi_text(mixed);
        assert!(prepared.starts_with(RLM));

        let pure_en = "Hello 2026";
        assert_eq!(prepare_bidi_text(pure_en), pure_en);

        let pure_fa = "سلام دنیا";
        assert_eq!(prepare_bidi_text(pure_fa), pure_fa);
    }

    #[test]
    fn renders_persian_overlay_with_pill_and_stroke() {
        let base = blank_canvas(320, 200);
        let mut canvas = base.clone();
        let spec = TextOverlaySpec {
            text: "100% فارسی می‌شود!".to_string(),
            anchor: TextAnchor::BottomCenter,
            x: None,
            y: None,
            max_width: 0.85,
            align: TextAlign::Auto,
            rotation_deg: -4.0,
            font_size: Some(26),
            color: "#FFFFFF".to_string(),
            stroke_color: "#000000".to_string(),
            stroke_width: Some(2.0),
            bg_color: Some("#00000088".to_string()),
            start_ms: Some(0),
            end_ms: Some(1000),
            effect: TextEffect::None,
        };

        draw_text_overlay(&mut canvas, &spec, 500, 1000).unwrap();
        assert!(count_changed_pixels(&base, &canvas) > 200);
    }

    #[test]
    fn respects_timing_window() {
        let base = blank_canvas(200, 120);
        let mut canvas = base.clone();
        let spec = TextOverlaySpec {
            text: "Timed".to_string(),
            anchor: TextAnchor::Center,
            x: None,
            y: None,
            max_width: 0.8,
            align: TextAlign::Center,
            rotation_deg: 0.0,
            font_size: Some(20),
            color: "#FFFFFF".to_string(),
            stroke_color: "#000000".to_string(),
            stroke_width: Some(1.5),
            bg_color: None,
            start_ms: Some(200),
            end_ms: Some(600),
            effect: TextEffect::Fade,
        };

        draw_text_overlay(&mut canvas, &spec, 100, 1000).unwrap();
        assert_eq!(count_changed_pixels(&base, &canvas), 0);

        draw_text_overlay(&mut canvas, &spec, 700, 1000).unwrap();
        assert_eq!(count_changed_pixels(&base, &canvas), 0);
    }

    #[test]
    fn renders_watermark_and_coordinate_grid() {
        let base = blank_canvas(360, 240);

        let mut wm_canvas = base.clone();
        draw_watermark(
            &mut wm_canvas,
            &WatermarkSpec {
                enabled: true,
                text: "@kharabkar7xbot".to_string(),
                pad_px: 10,
            },
        )
        .unwrap();
        assert!(count_changed_pixels(&base, &wm_canvas) > 40);

        let mut grid_canvas = base.clone();
        draw_coordinate_grid(&mut grid_canvas).unwrap();
        assert!(count_changed_pixels(&base, &grid_canvas) > 1000);
    }

    #[test]
    fn grapheme_clusters_pair_regional_indicator_flags() {
        let flags = "🇮🇷🇺🇸";
        let ends = grapheme_cluster_end_indices(flags);
        assert_eq!(
            ends.len(),
            2,
            "two flag emojis should form 2 clusters, got {ends:?}"
        );
        assert_eq!(&flags[..ends[0]], "🇮🇷");
        assert_eq!(&flags[..ends[1]], "🇮🇷🇺🇸");
    }
}
