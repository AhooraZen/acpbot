use std::cmp::Ordering;
use std::collections::BinaryHeap;

use image::RgbaImage;

const HALO_PX: u32 = 8;
const FMM_RADIUS: i32 = 4;
const AUTO_TEXT_FALLBACK_RATIO: f32 = 0.65;
const HARMONIC_ITERS: usize = 40;
const HARMONIC_OMEGA: f32 = 1.7;

const STATE_KNOWN: u8 = 0;
const STATE_BAND: u8 = 1;
const STATE_INSIDE: u8 = 2;

#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum InpaintMode {
    AutoText,
    FullBox,
}

fn default_inpaint_mode() -> InpaintMode {
    InpaintMode::AutoText
}
fn default_inpaint_feather() -> u32 {
    2
}

#[derive(Debug, Clone, serde::Deserialize)]
pub struct InpaintBoxSpec {
    pub x: f32,
    pub y: f32,
    pub w: f32,
    pub h: f32,
    #[serde(default = "default_inpaint_mode")]
    pub mode: InpaintMode,
    #[serde(default = "default_inpaint_feather")]
    pub feather: u32,
}

#[derive(Clone, Copy)]
struct RoiBox {
    x0: usize,
    y0: usize,
    x1: usize,
    y1: usize,
}

impl RoiBox {
    fn area(self) -> usize {
        (self.x1 - self.x0) * (self.y1 - self.y0)
    }
}

#[derive(Clone, Copy)]
struct HeapEntry {
    dist: f32,
    idx: usize,
}

impl PartialEq for HeapEntry {
    fn eq(&self, other: &Self) -> bool {
        self.dist.to_bits() == other.dist.to_bits() && self.idx == other.idx
    }
}

impl Eq for HeapEntry {}

impl Ord for HeapEntry {
    fn cmp(&self, other: &Self) -> Ordering {
        // Reversed so BinaryHeap pops the smallest distance first.
        other
            .dist
            .total_cmp(&self.dist)
            .then_with(|| other.idx.cmp(&self.idx))
    }
}

impl PartialOrd for HeapEntry {
    fn partial_cmp(&self, other: &Self) -> Option<Ordering> {
        Some(self.cmp(other))
    }
}

pub fn apply_inpaint_boxes(canvas: &mut RgbaImage, boxes: &[InpaintBoxSpec]) {
    let img_w = canvas.width();
    let img_h = canvas.height();
    if img_w == 0 || img_h == 0 || boxes.is_empty() {
        return;
    }

    for spec in boxes {
        apply_single_box(canvas, spec);
    }
}

fn apply_single_box(canvas: &mut RgbaImage, spec: &InpaintBoxSpec) {
    let img_w = canvas.width();
    let img_h = canvas.height();

    let x0 = (spec.x.clamp(0.0, 1.0) * img_w as f32).floor() as u32;
    let y0 = (spec.y.clamp(0.0, 1.0) * img_h as f32).floor() as u32;
    let x1 = ((spec.x + spec.w).clamp(0.0, 1.0) * img_w as f32).ceil() as u32;
    let y1 = ((spec.y + spec.h).clamp(0.0, 1.0) * img_h as f32).ceil() as u32;

    if x1 <= x0 || y1 <= y0 || x0 >= img_w || y0 >= img_h {
        return;
    }
    let x1 = x1.min(img_w);
    let y1 = y1.min(img_h);

    let rx0 = x0.saturating_sub(HALO_PX);
    let ry0 = y0.saturating_sub(HALO_PX);
    let rx1 = (x1 + HALO_PX).min(img_w);
    let ry1 = (y1 + HALO_PX).min(img_h);

    let rw = (rx1 - rx0) as usize;
    let rh = (ry1 - ry0) as usize;
    if rw < 3 || rh < 3 {
        return;
    }

    let roi_box = RoiBox {
        x0: (x0 - rx0) as usize,
        y0: (y0 - ry0) as usize,
        x1: (x1 - rx0) as usize,
        y1: (y1 - ry0) as usize,
    };

    let mut orig = vec![[0.0_f32; 4]; rw * rh];
    for y in 0..rh {
        for x in 0..rw {
            let p = canvas.get_pixel(rx0 + x as u32, ry0 + y as u32).0;
            orig[y * rw + x] = [p[0] as f32, p[1] as f32, p[2] as f32, p[3] as f32];
        }
    }

    let (mask, use_harmonic) = match spec.mode {
        InpaintMode::FullBox => (full_box_mask(rw, rh, roi_box), true),
        InpaintMode::AutoText => {
            let refined = build_auto_text_mask(&orig, rw, rh, roi_box);
            let box_area = roi_box.area().max(1) as f32;
            let masked_count = refined.iter().filter(|&&m| m).count();
            if masked_count == 0 {
                return;
            }
            if masked_count as f32 / box_area > AUTO_TEXT_FALLBACK_RATIO {
                (full_box_mask(rw, rh, roi_box), true)
            } else {
                (refined, false)
            }
        }
    };

    let mut work = orig.clone();
    let dist_map = if use_harmonic {
        harmonic_diffuse(&mut work, &mask, rw, rh, roi_box);
        compute_box_edge_distance(&mask, rw, rh, roi_box)
    } else {
        telea_fmm(&mut work, &mask, rw, rh)
    };

    let feather = spec.feather as f32;
    for y in 0..rh {
        for x in 0..rw {
            let idx = y * rw + x;
            if !mask[idx] {
                continue;
            }
            let blend = if feather > 0.0 {
                (dist_map[idx] / feather).clamp(0.0, 1.0)
            } else {
                1.0
            };
            let inv = 1.0 - blend;
            let o = orig[idx];
            let wpx = work[idx];
            let out = [
                (o[0] * inv + wpx[0] * blend).round().clamp(0.0, 255.0) as u8,
                (o[1] * inv + wpx[1] * blend).round().clamp(0.0, 255.0) as u8,
                (o[2] * inv + wpx[2] * blend).round().clamp(0.0, 255.0) as u8,
                (o[3] * inv + wpx[3] * blend).round().clamp(0.0, 255.0) as u8,
            ];
            canvas.put_pixel(rx0 + x as u32, ry0 + y as u32, image::Rgba(out));
        }
    }
}

fn full_box_mask(rw: usize, rh: usize, b: RoiBox) -> Vec<bool> {
    let mut mask = vec![false; rw * rh];
    for y in b.y0..b.y1 {
        for x in b.x0..b.x1 {
            mask[y * rw + x] = true;
        }
    }
    mask
}

fn luminance(px: [f32; 4]) -> f32 {
    0.299 * px[0] + 0.587 * px[1] + 0.114 * px[2]
}

fn build_auto_text_mask(roi: &[[f32; 4]], rw: usize, rh: usize, b: RoiBox) -> Vec<bool> {
    // Sample 3px outer border ring around the box to estimate local background statistics.
    let ring_x0 = b.x0.saturating_sub(3);
    let ring_y0 = b.y0.saturating_sub(3);
    let ring_x1 = (b.x1 + 3).min(rw);
    let ring_y1 = (b.y1 + 3).min(rh);

    let mut ring_pixels = Vec::new();
    for y in ring_y0..ring_y1 {
        for x in ring_x0..ring_x1 {
            if x >= b.x0 && x < b.x1 && y >= b.y0 && y < b.y1 {
                continue;
            }
            ring_pixels.push(roi[y * rw + x]);
        }
    }

    let (bg_rgb, bg_luma, bg_std) = if ring_pixels.is_empty() {
        ([128.0, 128.0, 128.0], 128.0, 24.0)
    } else {
        let n = ring_pixels.len() as f32;
        let mut sum = [0.0_f32; 3];
        let mut luma_sum = 0.0_f32;
        for p in &ring_pixels {
            sum[0] += p[0];
            sum[1] += p[1];
            sum[2] += p[2];
            luma_sum += luminance(*p);
        }
        let mean = [sum[0] / n, sum[1] / n, sum[2] / n];
        let mean_luma = luma_sum / n;
        let var = ring_pixels
            .iter()
            .map(|p| {
                let dr = p[0] - mean[0];
                let dg = p[1] - mean[1];
                let db = p[2] - mean[2];
                dr * dr + dg * dg + db * db
            })
            .sum::<f32>()
            / n;
        (mean, mean_luma, var.sqrt())
    };

    let luma: Vec<f32> = roi.iter().map(|&p| luminance(p)).collect();
    let color_thresh = (bg_std * 2.2).clamp(36.0, 96.0);
    let luma_thresh = (bg_std * 1.4).clamp(28.0, 72.0);
    let sobel_thresh = 65.0_f32;

    let mut mask = vec![false; rw * rh];
    for y in b.y0..b.y1 {
        for x in b.x0..b.x1 {
            let idx = y * rw + x;
            let p = roi[idx];
            let dr = p[0] - bg_rgb[0];
            let dg = p[1] - bg_rgb[1];
            let db = p[2] - bg_rgb[2];
            let color_dist = (dr * dr + dg * dg + db * db).sqrt();
            let luma_diff = (luma[idx] - bg_luma).abs();

            let sobel = if x > 0 && x + 1 < rw && y > 0 && y + 1 < rh {
                let tl = luma[(y - 1) * rw + (x - 1)];
                let tc = luma[(y - 1) * rw + x];
                let tr = luma[(y - 1) * rw + (x + 1)];
                let ml = luma[y * rw + (x - 1)];
                let mr = luma[y * rw + (x + 1)];
                let bl = luma[(y + 1) * rw + (x - 1)];
                let bc = luma[(y + 1) * rw + x];
                let br = luma[(y + 1) * rw + (x + 1)];
                let gx = -tl + tr - 2.0 * ml + 2.0 * mr - bl + br;
                let gy = -tl - 2.0 * tc - tr + bl + 2.0 * bc + br;
                (gx * gx + gy * gy).sqrt()
            } else {
                0.0
            };

            if color_dist > color_thresh || luma_diff > luma_thresh || sobel > sobel_thresh {
                mask[idx] = true;
            }
        }
    }

    // Two passes of 3x3 morphological dilation inside box bounds to cover AA halos & outlines.
    let dilated1 = dilate_3x3(&mask, rw, rh, b);
    dilate_3x3(&dilated1, rw, rh, b)
}

fn dilate_3x3(src: &[bool], rw: usize, rh: usize, b: RoiBox) -> Vec<bool> {
    let mut dst = src.to_vec();
    for y in b.y0..b.y1 {
        let y_start = y.saturating_sub(1);
        let y_end = (y + 1).min(rh - 1);
        for x in b.x0..b.x1 {
            if src[y * rw + x] {
                continue;
            }
            let x_start = x.saturating_sub(1);
            let x_end = (x + 1).min(rw - 1);
            'outer: for ny in y_start..=y_end {
                for nx in x_start..=x_end {
                    if src[ny * rw + nx] {
                        dst[y * rw + x] = true;
                        break 'outer;
                    }
                }
            }
        }
    }
    dst
}

fn telea_fmm(work: &mut [[f32; 4]], mask: &[bool], rw: usize, rh: usize) -> Vec<f32> {
    let n = rw * rh;
    let mut state = vec![STATE_KNOWN; n];
    let mut dist = vec![0.0_f32; n];
    let mut heap = BinaryHeap::new();

    for ((&is_masked, st), d) in mask.iter().zip(&mut state).zip(&mut dist) {
        if is_masked {
            *st = STATE_INSIDE;
            *d = f32::INFINITY;
        }
    }

    // Seed narrow band with INSIDE pixels 4-adjacent to KNOWN pixels.
    for y in 0..rh {
        for x in 0..rw {
            let idx = y * rw + x;
            if state[idx] != STATE_INSIDE {
                continue;
            }
            let touches_known = (x > 0 && state[idx - 1] == STATE_KNOWN)
                || (x + 1 < rw && state[idx + 1] == STATE_KNOWN)
                || (y > 0 && state[idx - rw] == STATE_KNOWN)
                || (y + 1 < rh && state[idx + rw] == STATE_KNOWN);
            if touches_known {
                state[idx] = STATE_BAND;
                dist[idx] = 1.0;
                heap.push(HeapEntry { dist: 1.0, idx });
            }
        }
    }

    while let Some(entry) = heap.pop() {
        let idx = entry.idx;
        if state[idx] == STATE_KNOWN {
            continue;
        }
        let x = idx % rw;
        let y = idx / rw;

        work[idx] = telea_inpaint_pixel(work, &state, &dist, rw, rh, x, y);
        state[idx] = STATE_KNOWN;

        let neighbors = [
            x.checked_sub(1).map(|nx| (nx, y)),
            (x + 1 < rw).then_some((x + 1, y)),
            y.checked_sub(1).map(|ny| (x, ny)),
            (y + 1 < rh).then_some((x, y + 1)),
        ];

        for (nx, ny) in neighbors.into_iter().flatten() {
            let nidx = ny * rw + nx;
            if state[nidx] == STATE_KNOWN {
                continue;
            }
            let new_t = solve_eikonal_point(&state, &dist, rw, rh, nx, ny);
            if new_t < dist[nidx] {
                dist[nidx] = new_t;
                state[nidx] = STATE_BAND;
                heap.push(HeapEntry {
                    dist: new_t,
                    idx: nidx,
                });
            }
        }
    }

    dist
}

fn solve_eikonal_quadrant(t1: f32, t2: f32) -> f32 {
    if !t1.is_finite() && !t2.is_finite() {
        return f32::INFINITY;
    }
    if !t1.is_finite() {
        return t2 + 1.0;
    }
    if !t2.is_finite() {
        return t1 + 1.0;
    }
    let diff = t1 - t2;
    if diff.abs() < 1.0 {
        0.5 * (t1 + t2 + (2.0 - diff * diff).max(0.0).sqrt())
    } else {
        t1.min(t2) + 1.0
    }
}

fn solve_eikonal_point(
    state: &[u8],
    dist: &[f32],
    rw: usize,
    rh: usize,
    x: usize,
    y: usize,
) -> f32 {
    let known_t = |nx: usize, ny: usize| -> f32 {
        let i = ny * rw + nx;
        if state[i] == STATE_KNOWN {
            dist[i]
        } else {
            f32::INFINITY
        }
    };

    let tw = if x > 0 {
        known_t(x - 1, y)
    } else {
        f32::INFINITY
    };
    let te = if x + 1 < rw {
        known_t(x + 1, y)
    } else {
        f32::INFINITY
    };
    let tn = if y > 0 {
        known_t(x, y - 1)
    } else {
        f32::INFINITY
    };
    let ts = if y + 1 < rh {
        known_t(x, y + 1)
    } else {
        f32::INFINITY
    };

    solve_eikonal_quadrant(tw, tn)
        .min(solve_eikonal_quadrant(te, tn))
        .min(solve_eikonal_quadrant(tw, ts))
        .min(solve_eikonal_quadrant(te, ts))
}

fn telea_inpaint_pixel(
    work: &[[f32; 4]],
    state: &[u8],
    dist: &[f32],
    rw: usize,
    rh: usize,
    x: usize,
    y: usize,
) -> [f32; 4] {
    let idx = y * rw + x;
    let t_here = dist[idx];

    let grad_t_x = match (
        x > 0 && state[idx - 1] == STATE_KNOWN,
        x + 1 < rw && state[idx + 1] == STATE_KNOWN,
    ) {
        (true, true) => 0.5 * (dist[idx + 1] - dist[idx - 1]),
        (true, false) => t_here - dist[idx - 1],
        (false, true) => dist[idx + 1] - t_here,
        (false, false) => 0.0,
    };

    let grad_t_y = match (
        y > 0 && state[idx - rw] == STATE_KNOWN,
        y + 1 < rh && state[idx + rw] == STATE_KNOWN,
    ) {
        (true, true) => 0.5 * (dist[idx + rw] - dist[idx - rw]),
        (true, false) => t_here - dist[idx - rw],
        (false, true) => dist[idx + rw] - t_here,
        (false, false) => 0.0,
    };

    let r_sq = (FMM_RADIUS * FMM_RADIUS) as f32;
    let mut sum = [0.0_f32; 4];
    let mut w_sum = 0.0_f32;

    let y0 = (y as i32 - FMM_RADIUS).max(0) as usize;
    let y1 = (y as i32 + FMM_RADIUS).min(rh as i32 - 1) as usize;
    let x0 = (x as i32 - FMM_RADIUS).max(0) as usize;
    let x1 = (x as i32 + FMM_RADIUS).min(rw as i32 - 1) as usize;

    for qy in y0..=y1 {
        for qx in x0..=x1 {
            if qx == x && qy == y {
                continue;
            }
            let qidx = qy * rw + qx;
            if state[qidx] != STATE_KNOWN {
                continue;
            }
            let rx = x as f32 - qx as f32;
            let ry = y as f32 - qy as f32;
            let d2 = rx * rx + ry * ry;
            if d2 > r_sq {
                continue;
            }
            let d = d2.sqrt();
            let dir = ((rx * grad_t_x + ry * grad_t_y) / d).abs().max(1e-3);
            let dst_w = 1.0 / (d * d);
            let lev_w = 1.0 / (1.0 + (t_here - dist[qidx]).abs());
            let w = dir * dst_w * lev_w;

            let has_gx = qx > 0
                && qx + 1 < rw
                && state[qidx - 1] == STATE_KNOWN
                && state[qidx + 1] == STATE_KNOWN;
            let has_gy = qy > 0
                && qy + 1 < rh
                && state[qidx - rw] == STATE_KNOWN
                && state[qidx + rw] == STATE_KNOWN;

            let qpx = work[qidx];
            for c in 0..4 {
                let mut val = qpx[c];
                if has_gx && has_gy {
                    let gx = 0.5 * (work[qidx + 1][c] - work[qidx - 1][c]);
                    let gy = 0.5 * (work[qidx + rw][c] - work[qidx - rw][c]);
                    let extrap = (gx * rx + gy * ry) / d;
                    val = (val + extrap.clamp(-24.0, 24.0)).clamp(0.0, 255.0);
                }
                sum[c] += w * val;
            }
            w_sum += w;
        }
    }

    if w_sum > 1e-6 {
        [
            sum[0] / w_sum,
            sum[1] / w_sum,
            sum[2] / w_sum,
            sum[3] / w_sum,
        ]
    } else {
        work[idx]
    }
}

fn harmonic_diffuse(work: &mut [[f32; 4]], mask: &[bool], rw: usize, rh: usize, b: RoiBox) {
    // Warm-start interior pixels by interpolating ONLY from boundary pixels strictly outside
    // the mask, reading from an immutable snapshot `orig` so edge-touching masks never bleed.
    let orig = work.to_vec();
    let left_x = b.x0.checked_sub(1);
    let right_x = (b.x1 < rw).then_some(b.x1);
    let top_y = b.y0.checked_sub(1);
    let bot_y = (b.y1 < rh).then_some(b.y1);

    for y in b.y0..b.y1 {
        for x in b.x0..b.x1 {
            let idx = y * rw + x;
            if !mask[idx] {
                continue;
            }
            let mut acc = [0.0_f32; 4];
            let mut w_sum = 0.0_f32;

            if let Some(lx) = left_x {
                let li = y * rw + lx;
                if !mask[li] {
                    let w = 1.0 / (x - lx).max(1) as f32;
                    for c in 0..4 {
                        acc[c] += orig[li][c] * w;
                    }
                    w_sum += w;
                }
            }
            if let Some(rx) = right_x {
                let ri = y * rw + rx;
                if !mask[ri] {
                    let w = 1.0 / (rx - x).max(1) as f32;
                    for c in 0..4 {
                        acc[c] += orig[ri][c] * w;
                    }
                    w_sum += w;
                }
            }
            if let Some(ty) = top_y {
                let ti = ty * rw + x;
                if !mask[ti] {
                    let w = 1.0 / (y - ty).max(1) as f32;
                    for c in 0..4 {
                        acc[c] += orig[ti][c] * w;
                    }
                    w_sum += w;
                }
            }
            if let Some(by) = bot_y {
                let bi = by * rw + x;
                if !mask[bi] {
                    let w = 1.0 / (by - y).max(1) as f32;
                    for c in 0..4 {
                        acc[c] += orig[bi][c] * w;
                    }
                    w_sum += w;
                }
            }

            if w_sum > 0.0 {
                for c in 0..4 {
                    work[idx][c] = acc[c] / w_sum;
                }
            }
        }
    }

    // Successive Over-Relaxation (SOR) on the discrete Laplace equation.
    for _ in 0..HARMONIC_ITERS {
        for y in b.y0..b.y1 {
            for x in b.x0..b.x1 {
                let idx = y * rw + x;
                if !mask[idx] {
                    continue;
                }
                let mut acc = [0.0_f32; 4];
                let mut count = 0.0_f32;
                if x > 0 {
                    for c in 0..4 {
                        acc[c] += work[idx - 1][c];
                    }
                    count += 1.0;
                }
                if x + 1 < rw {
                    for c in 0..4 {
                        acc[c] += work[idx + 1][c];
                    }
                    count += 1.0;
                }
                if y > 0 {
                    for c in 0..4 {
                        acc[c] += work[idx - rw][c];
                    }
                    count += 1.0;
                }
                if y + 1 < rh {
                    for c in 0..4 {
                        acc[c] += work[idx + rw][c];
                    }
                    count += 1.0;
                }
                if count > 0.0 {
                    for c in 0..4 {
                        let avg = acc[c] / count;
                        let updated = work[idx][c] + HARMONIC_OMEGA * (avg - work[idx][c]);
                        work[idx][c] = updated.clamp(0.0, 255.0);
                    }
                }
            }
        }
    }
}

fn compute_box_edge_distance(mask: &[bool], rw: usize, rh: usize, b: RoiBox) -> Vec<f32> {
    let mut dist = vec![0.0_f32; rw * rh];
    for y in b.y0..b.y1 {
        for x in b.x0..b.x1 {
            let idx = y * rw + x;
            if !mask[idx] {
                continue;
            }
            let dl = (x - b.x0 + 1) as f32;
            let dr = (b.x1 - x) as f32;
            let dt = (y - b.y0 + 1) as f32;
            let db = (b.y1 - y) as f32;
            dist[idx] = dl.min(dr).min(dt).min(db);
        }
    }
    dist
}

#[cfg(test)]
mod tests {
    use super::*;
    use image::Rgba;

    #[test]
    fn full_box_inpaint_restores_uniform_background() {
        let bg = Rgba([40, 120, 200, 255]);
        let mut img = RgbaImage::from_pixel(64, 64, bg);
        for y in 20..44 {
            for x in 16..48 {
                img.put_pixel(x, y, Rgba([255, 255, 255, 255]));
            }
        }

        let spec = InpaintBoxSpec {
            x: 16.0 / 64.0,
            y: 20.0 / 64.0,
            w: 32.0 / 64.0,
            h: 24.0 / 64.0,
            mode: InpaintMode::FullBox,
            feather: 0,
        };
        apply_inpaint_boxes(&mut img, &[spec]);

        let center = img.get_pixel(32, 32).0;
        for (c, (&got, &want)) in center[..3].iter().zip(bg.0[..3].iter()).enumerate() {
            assert!(
                (got as i32 - want as i32).abs() <= 2,
                "channel {c} expected near {want}, got {got}"
            );
        }
    }

    #[test]
    fn auto_text_removes_bright_stroke_and_preserves_clean_region() {
        let bg = Rgba([30, 50, 70, 255]);
        let mut img = RgbaImage::from_pixel(80, 60, bg);
        for x in 24..56 {
            img.put_pixel(x, 30, Rgba([250, 250, 250, 255]));
            img.put_pixel(x, 31, Rgba([250, 250, 250, 255]));
        }

        let spec = InpaintBoxSpec {
            x: 16.0 / 80.0,
            y: 16.0 / 60.0,
            w: 48.0 / 80.0,
            h: 28.0 / 60.0,
            mode: InpaintMode::AutoText,
            feather: 2,
        };
        apply_inpaint_boxes(&mut img, &[spec]);

        let healed = img.get_pixel(40, 30).0;
        assert!(
            (healed[0] as i32 - 30).abs() <= 15 && (healed[2] as i32 - 70).abs() <= 15,
            "expected stroke to heal toward background, got {healed:?}"
        );
        assert_eq!(*img.get_pixel(2, 2), bg);
    }

    #[test]
    fn handles_degenerate_and_out_of_bounds_boxes_safely() {
        let bg = Rgba([10, 20, 30, 255]);
        let mut img = RgbaImage::from_pixel(16, 16, bg);
        let specs = [
            InpaintBoxSpec {
                x: 0.5,
                y: 0.5,
                w: 0.0,
                h: 0.2,
                mode: InpaintMode::AutoText,
                feather: 2,
            },
            InpaintBoxSpec {
                x: 1.5,
                y: 1.5,
                w: 0.3,
                h: 0.3,
                mode: InpaintMode::FullBox,
                feather: 0,
            },
        ];
        apply_inpaint_boxes(&mut img, &specs);
        assert_eq!(*img.get_pixel(8, 8), bg);
    }
}
