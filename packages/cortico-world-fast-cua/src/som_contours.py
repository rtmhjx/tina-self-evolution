#!/usr/bin/env python3
"""
Set-of-Mark (SoM) Contour & Centerline Grounding Extractor for fast-cua.
Pure PIL + numpy (zero OpenCV/SciPy dependency).
Pipeline:
  1. Auto-stretch ROI dynamic range (recovers full contrast even from 30-50% opacity tracing refs).
  2. Multi-channel Difference-of-Gaussians (DoG) dark-ridge detection (radius 1 vs 3) +
     clean foreground outer silhouette -> captures crisp thin anime/sketch lines (eyes, bangs,
     mouth, chin, collar, ribbons) without merging nearby features or double-edge artifacts.
  3. Vectorized Zhang-Suen thinning to 1px centerlines + smooth polyline tracing + RDP simplification.
Outputs numbered SoM overlay JPEG + JSON polylines for pure mouse/keyboard execution.
"""
import argparse
import json
import math
from PIL import Image, ImageDraw, ImageFont
import numpy as np


def box_blur_2d(arr: np.ndarray, radius: int) -> np.ndarray:
    f = arr.astype(np.float32)
    r = max(1, int(radius))
    ph = np.pad(f, ((0, 0), (r, r)), mode='edge')
    cs = np.cumsum(np.pad(ph, ((0, 0), (1, 0)), mode='constant'), axis=1)
    horiz = (cs[:, 2 * r + 1 :] - cs[:, : -(2 * r + 1)]) / (2 * r + 1)
    pv = np.pad(horiz, ((r, r), (0, 0)), mode='edge')
    cs2 = np.cumsum(np.pad(pv, ((1, 0), (0, 0)), mode='constant'), axis=0)
    return (cs2[2 * r + 1 :, :] - cs2[: -(2 * r + 1), :]) / (2 * r + 1)


def gaussian_approx(arr: np.ndarray, radius: int) -> np.ndarray:
    """2-pass box blur approximates Gaussian smoothly in O(HW)."""
    return box_blur_2d(box_blur_2d(arr, radius), radius)


def zhang_suen_thin(binary: np.ndarray, max_iter: int = 24) -> np.ndarray:
    img = binary.astype(np.uint8).copy()
    for _ in range(max_iter):
        changed = False
        for step in (0, 1):
            p2 = img[0:-2, 1:-1]
            p3 = img[0:-2, 2:]
            p4 = img[1:-1, 2:]
            p5 = img[2:, 2:]
            p6 = img[2:, 1:-1]
            p7 = img[2:, 0:-2]
            p8 = img[1:-1, 0:-2]
            p9 = img[0:-2, 0:-2]
            center = img[1:-1, 1:-1]

            B = p2 + p3 + p4 + p5 + p6 + p7 + p8 + p9
            A = (
                ((p2 == 0) & (p3 == 1)).astype(np.uint8)
                + ((p3 == 0) & (p4 == 1)).astype(np.uint8)
                + ((p4 == 0) & (p5 == 1)).astype(np.uint8)
                + ((p5 == 0) & (p6 == 1)).astype(np.uint8)
                + ((p6 == 0) & (p7 == 1)).astype(np.uint8)
                + ((p7 == 0) & (p8 == 1)).astype(np.uint8)
                + ((p8 == 0) & (p9 == 1)).astype(np.uint8)
                + ((p9 == 0) & (p2 == 1)).astype(np.uint8)
            )
            if step == 0:
                cond = (center == 1) & (B >= 2) & (B <= 6) & (A == 1) & ((p2 * p4 * p6) == 0) & ((p4 * p6 * p8) == 0)
            else:
                cond = (center == 1) & (B >= 2) & (B <= 6) & (A == 1) & ((p2 * p4 * p8) == 0) & ((p2 * p6 * p8) == 0)
            if np.any(cond):
                img[1:-1, 1:-1][cond] = 0
                changed = True
        if not changed:
            break
    return img.astype(bool)


def auto_stretch_rgb(rgb_arr: np.ndarray) -> np.ndarray:
    """Recover full 0..255 dynamic range from semi-transparent lightbox references."""
    f = rgb_arr.astype(np.float32)
    lo = float(np.percentile(f, 0.5))
    hi = float(np.percentile(f, 99.5))
    if hi - lo < 10.0:
        return f
    return np.clip((f - lo) * (255.0 / (hi - lo)), 0.0, 255.0)


def extract_centerlines(rgb_arr: np.ndarray, contrast_delta: float = 15.0, border: int = 10) -> np.ndarray:
    """Multi-channel DoG dark-ridge + clean outer silhouette + Zhang-Suen 1px thinning."""
    f = auto_stretch_rgb(rgb_arr)

    # Compute per-channel DoG (blurred_r3 - blurred_r1): positive where a pixel is darker than immediate surround
    dog_max = np.zeros(f.shape[:2], dtype=np.float32)
    for ch in range(3):
        c = f[:, :, ch]
        fine = box_blur_2d(c, 1)
        coarse = gaussian_approx(c, 3)
        diff = coarse - fine
        dog_max = np.maximum(dog_max, diff)

    # Also catch outer silhouette where foreground (non-white) meets pure white canvas
    fg_strength = 255.0 - np.min(f, axis=2)
    fg = fg_strength >= 22.0
    fp0 = np.pad(fg.astype(np.uint8), 1, mode='constant', constant_values=0)
    fg_cnt = (
        fp0[:-2, :-2] + fp0[:-2, 1:-1] + fp0[:-2, 2:]
        + fp0[1:-1, :-2] + fp0[1:-1, 1:-1] + fp0[1:-1, 2:]
        + fp0[2:, :-2] + fp0[2:, 1:-1] + fp0[2:, 2:]
    )
    fg_clean = fg_cnt >= 5
    fp = np.pad(fg_clean, 1, mode='constant', constant_values=False)
    eroded = fp[1:-1, 1:-1] & fp[:-2, 1:-1] & fp[2:, 1:-1] & fp[1:-1, :-2] & fp[1:-1, 2:]
    silhouette = fg_clean & (~eroded)

    # Hysteresis on DoG so strong lines connect cleanly into faint tips (mouth/eyelashes/hair ends)
    strong = (dog_max >= contrast_delta) | silhouette
    weak = (dog_max >= contrast_delta * 0.58) & (~strong)
    mask = strong.copy()
    for _ in range(10):
        mp = np.pad(mask, 1, mode='constant', constant_values=False)
        dil = (
            mp[:-2, :-2] | mp[:-2, 1:-1] | mp[:-2, 2:]
            | mp[1:-1, :-2] | mp[1:-1, 1:-1] | mp[1:-1, 2:]
            | mp[2:, :-2] | mp[2:, 1:-1] | mp[2:, 2:]
        )
        nxt = mask | (weak & dil)
        if np.array_equal(nxt, mask):
            break
        mask = nxt

    # Remove isolated 1-2px speckles before thinning
    cp = np.pad(mask.astype(np.uint8), 1, mode='constant', constant_values=0)
    nbr_cnt = (
        cp[:-2, :-2] + cp[:-2, 1:-1] + cp[:-2, 2:]
        + cp[1:-1, :-2] + cp[1:-1, 2:]
        + cp[2:, :-2] + cp[2:, 1:-1] + cp[2:, 2:]
    )
    cleaned = mask & (nbr_cnt >= 2)
    cleaned[:border, :] = False
    cleaned[-border:, :] = False
    cleaned[:, :border] = False
    cleaned[:, -border:] = False
    return zhang_suen_thin(cleaned, max_iter=24)


def smooth_chain(pts, passes: int = 3):
    if len(pts) <= 3:
        return [(float(x), float(y)) for x, y in pts]
    cur = [(float(x), float(y)) for x, y in pts]
    for _ in range(passes):
        nxt = [cur[0]]
        for i in range(1, len(cur) - 1):
            x = 0.25 * cur[i - 1][0] + 0.5 * cur[i][0] + 0.25 * cur[i + 1][0]
            y = 0.25 * cur[i - 1][1] + 0.5 * cur[i][1] + 0.25 * cur[i + 1][1]
            nxt.append((x, y))
        nxt.append(cur[-1])
        cur = nxt
    return cur


def rdp(points, epsilon: float):
    if len(points) <= 2:
        return points
    x1, y1 = points[0]
    x2, y2 = points[-1]
    dx = x2 - x1
    dy = y2 - y1
    denom = math.hypot(dx, dy)
    max_d = -1.0
    max_i = 0
    for i in range(1, len(points) - 1):
        px, py = points[i]
        if denom < 1e-6:
            d = math.hypot(px - x1, py - y1)
        else:
            d = abs(dy * px - dx * py + x2 * y1 - y2 * x1) / denom
        if d > max_d:
            max_d = d
            max_i = i
    if max_d > epsilon:
        left = rdp(points[: max_i + 1], epsilon)
        right = rdp(points[max_i:], epsilon)
        return left[:-1] + right
    return [points[0], points[-1]]


def trace_polylines(edges: np.ndarray, min_len: float = 10.0, epsilon: float = 0.75):
    ys, xs = np.where(edges)
    if len(xs) == 0:
        return []

    edge_set = set(zip(xs.tolist(), ys.tolist()))
    visited = set()
    nbrs8 = [(-1, -1), (0, -1), (1, -1), (-1, 0), (1, 0), (-1, 1), (0, 1), (1, 1)]

    deg = {}
    for pt in edge_set:
        x, y = pt
        c = 0
        for dx, dy in nbrs8:
            if (x + dx, y + dy) in edge_set:
                c += 1
        deg[pt] = c

    ordered_starts = [pt for pt, d in deg.items() if d == 1] + [pt for pt, d in deg.items() if d != 1]

    def walk_from(start):
        chain = [start]
        visited.add(start)
        prev_dir = None
        while True:
            cx, cy = chain[-1]
            cands = []
            for dx, dy in nbrs8:
                np_pt = (cx + dx, cy + dy)
                if np_pt in edge_set and np_pt not in visited:
                    score = 0.0
                    if prev_dir is not None:
                        dot = (dx * prev_dir[0] + dy * prev_dir[1]) / (
                            math.hypot(dx, dy) * math.hypot(prev_dir[0], prev_dir[1]) + 1e-6
                        )
                        score = dot
                    score += 0.05 if (dx == 0 or dy == 0) else 0.0
                    cands.append((score, np_pt, (dx, dy)))
            if not cands:
                break
            cands.sort(key=lambda t: t[0], reverse=True)
            best_score, nxt, step_dir = cands[0]
            if prev_dir is not None and best_score < -0.5 and len(chain) >= 6:
                break
            visited.add(nxt)
            chain.append(nxt)
            prev_dir = step_dir
        return chain

    raw_chains = []
    for st in ordered_starts:
        if st in visited:
            continue
        chain = walk_from(st)
        if len(chain) >= 2:
            cx, cy = st
            rev_start = None
            for dx, dy in nbrs8:
                np_pt = (cx + dx, cy + dy)
                if np_pt in edge_set and np_pt not in visited:
                    rev_start = np_pt
                    break
            if rev_start is not None:
                back = walk_from(rev_start)
                chain = list(reversed(back)) + chain
        if len(chain) >= 5:
            raw_chains.append(chain)

    polylines = []
    for ch in raw_chains:
        arc = 0.0
        for i in range(1, len(ch)):
            arc += math.hypot(ch[i][0] - ch[i - 1][0], ch[i][1] - ch[i - 1][1])
        if arc < min_len:
            continue
        smoothed = smooth_chain(ch, passes=8)
        simp = rdp(smoothed, epsilon)
        pts_int = [(int(round(x)), int(round(y))) for x, y in simp]
        dedup = [pts_int[0]]
        for p in pts_int[1:]:
            if p != dedup[-1]:
                dedup.append(p)
        if len(dedup) >= 2:
            polylines.append((arc, dedup))

    polylines.sort(key=lambda t: t[0], reverse=True)
    return polylines


def classify_color_hint(rgb_arr: np.ndarray, pts) -> str:
    f = auto_stretch_rgb(rgb_arr)
    h, w, _ = f.shape
    reds = 0
    pinks = 0
    total = 0
    for x, y in pts:
        x0, x1 = max(0, x - 3), min(w, x + 4)
        y0, y1 = max(0, y - 3), min(h, y + 4)
        patch = f[y0:y1, x0:x1]
        r = patch[:, :, 0]
        g = patch[:, :, 1]
        b = patch[:, :, 2]
        # Bright red ribbons vs soft pale pink blush shading (keeps dark brown/red eyelids as black)
        reds += int(((r - g > 65) & (r - b > 65) & (g < 130)).sum())
        pinks += int(((r - g > 6) & (r - g <= 55) & (r > 185) & (g > 125) & (b > 125)).sum())
        total += patch.shape[0] * patch.shape[1]
    if total > 0 and reds / total > 0.18:
        return 'red'
    if total > 0 and pinks / total > 0.35:
        return 'pink'
    return 'black'


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--image', required=True)
    ap.add_argument('--roi', default='', help='x,y,w,h in image coords')
    ap.add_argument('--out-overlay', required=True)
    ap.add_argument('--out-json', required=True)
    ap.add_argument('--contrast', type=float, default=13.0)
    ap.add_argument('--min-len', type=float, default=10.0)
    ap.add_argument('--epsilon', type=float, default=0.75)
    ap.add_argument('--max-contours', type=int, default=150)
    args = ap.parse_args()

    img = Image.open(args.image).convert('RGB')
    ox, oy = 0, 0
    if args.roi:
        rx, ry, rw, rh = [int(v) for v in args.roi.split(',')]
        img = img.crop((rx, ry, rx + rw, ry + rh))
        ox, oy = rx, ry

    arr = np.array(img)
    edges = extract_centerlines(arr, contrast_delta=args.contrast, border=10)
    polylines = trace_polylines(edges, min_len=args.min_len, epsilon=args.epsilon)[: args.max_contours]

    palette = [
        (220, 38, 38), (37, 99, 235), (22, 163, 74), (147, 51, 234),
        (234, 88, 12), (8, 145, 178), (219, 39, 119), (101, 163, 13),
    ]
    overlay = img.copy()
    draw = ImageDraw.Draw(overlay)
    try:
        font = ImageFont.truetype('/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf', 11)
    except Exception:
        font = ImageFont.load_default()

    contours_out = []
    for idx, (arc, pts) in enumerate(polylines, start=1):
        col = palette[(idx - 1) % len(palette)]
        if len(pts) >= 2:
            draw.line(pts, fill=col, width=2)
        if idx <= 60:
            mid = pts[len(pts) // 2]
            label = str(idx)
            bx, by = mid[0] - 7, mid[1] - 6
            draw.rectangle([bx, by, bx + (13 if idx < 10 else 19), by + 13], fill=(15, 15, 20), outline=col)
            draw.text((bx + 2, by + 1), label, fill=(255, 255, 255), font=font)
        contours_out.append({
            'id': idx,
            'length': round(arc, 1),
            'colorHint': classify_color_hint(arr, pts),
            'points': [[int(x + ox), int(y + oy)] for (x, y) in pts],
            'localPoints': [[int(x), int(y)] for (x, y) in pts],
        })

    overlay.save(args.out_overlay, quality=92)
    with open(args.out_json, 'w', encoding='utf-8') as f:
        json.dump({
            'width': img.width,
            'height': img.height,
            'offset': [ox, oy],
            'count': len(contours_out),
            'contours': contours_out,
        }, f, ensure_ascii=False, indent=2)
    print(json.dumps({'ok': True, 'count': len(contours_out), 'totalArc': round(sum(c['length'] for c in contours_out), 1)}))


if __name__ == '__main__':
    main()