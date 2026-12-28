#!/usr/bin/env python3
"""
General-purpose Layered Painter & Contour Planner for fast-cua.
Pure PIL + numpy (zero OpenCV/SciPy dependency).
Pipeline (pure mouse + keyboard execution ready):
  1. Opacity-recovered RGB segmentation -> gap-free layered color fills
     (neck shadow, gray hair/eyes, red ribbons, soft cheek blush) using
     contour-parallel perimeter strokes + tight boustrophedon scanlines.
  2. Crisp, denoised, tangent-merged 1px centerline lineart on top
     (upper-eyelid dark brown, ribbon dark red, main dark ink) with blush-zone
     exclusion and border-safe silhouette so fills are cleanly framed.
"""
import argparse
import json
import math
from collections import deque
from PIL import Image, ImageDraw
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
    return box_blur_2d(box_blur_2d(arr, radius), radius)


def morph_erode(mask: np.ndarray, radius: int, pad_mode: str = 'constant') -> np.ndarray:
    if radius <= 0:
        return mask.copy()
    cur = mask.copy()
    for _ in range(radius):
        p = np.pad(cur, 1, mode='edge') if pad_mode == 'edge' else np.pad(cur, 1, mode='constant', constant_values=False)
        cur = p[1:-1, 1:-1] & p[:-2, 1:-1] & p[2:, 1:-1] & p[1:-1, :-2] & p[1:-1, 2:]
    return cur


def morph_dilate(mask: np.ndarray, radius: int) -> np.ndarray:
    if radius <= 0:
        return mask.copy()
    cur = mask.copy()
    for _ in range(radius):
        p = np.pad(cur, 1, mode='constant', constant_values=False)
        cur = p[1:-1, 1:-1] | p[:-2, 1:-1] | p[2:, 1:-1] | p[1:-1, :-2] | p[1:-1, 2:]
    return cur


def morph_open_close(mask: np.ndarray, r: int = 1) -> np.ndarray:
    return morph_erode(morph_dilate(morph_dilate(morph_erode(mask, r), r), r), r)


def filter_components(mask: np.ndarray, min_area: int = 40, max_area: int = 10**9, max_count: int = 999) -> np.ndarray:
    h, w = mask.shape
    visited = np.zeros_like(mask, dtype=bool)
    comps = []
    ys, xs = np.where(mask)
    for y0, x0 in zip(ys.tolist(), xs.tolist()):
        if visited[y0, x0]:
            continue
        q = deque([(y0, x0)])
        visited[y0, x0] = True
        pts = []
        while q:
            cy, cx = q.popleft()
            pts.append((cy, cx))
            for dy, dx in ((-1, 0), (1, 0), (0, -1), (0, 1)):
                ny, nx = cy + dy, cx + dx
                if 0 <= ny < h and 0 <= nx < w and mask[ny, nx] and not visited[ny, nx]:
                    visited[ny, nx] = True
                    q.append((ny, nx))
        if min_area <= len(pts) <= max_area:
            comps.append(pts)
    comps.sort(key=len, reverse=True)
    out = np.zeros_like(mask, dtype=bool)
    for pts in comps[:max_count]:
        for y, x in pts:
            out[y, x] = True
    return out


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


def recover_from_opacity(rgb_arr: np.ndarray, opacity: float = 0.48) -> np.ndarray:
    f = rgb_arr.astype(np.float32)
    if opacity <= 0.05 or opacity >= 0.99:
        return f
    return np.clip((f - 255.0 * (1.0 - opacity)) / opacity, 0.0, 255.0)


def mask_to_sweep_paths(mask: np.ndarray, step_y: int = 6, min_run: int = 3, max_jump: int = 28):
    h, w = mask.shape
    scan_runs = []
    for y in range(step_y // 2, h, step_y):
        row = mask[y]
        if not np.any(row):
            continue
        padded = np.concatenate(([False], row, [False]))
        diffs = np.diff(padded.astype(np.int8))
        starts = np.where(diffs == 1)[0]
        ends = np.where(diffs == -1)[0] - 1
        runs = [(x0, x1, y) for x0, x1 in zip(starts.tolist(), ends.tolist()) if x1 - x0 + 1 >= min_run]
        if runs:
            scan_runs.append(runs)

    active = []
    finished = []
    for runs in scan_runs:
        y = runs[0][2]
        used_run = [False] * len(runs)
        still_active = []
        for chain in active:
            if y - chain['last_y'] > step_y * 2:
                finished.append(chain['pts'])
                continue
            best_i = -1
            best_ov = 0
            for i, (x0, x1, ry) in enumerate(runs):
                if used_run[i]:
                    continue
                ov = min(chain['last_x1'], x1) - max(chain['last_x0'], x0)
                if ov > best_ov:
                    best_ov = ov
                    best_i = i
            if best_i >= 0 and best_ov >= 2:
                x0, x1, ry = runs[best_i]
                nxt_dir = -chain['dir']
                sx, ex = (x0, x1) if nxt_dir == 1 else (x1, x0)
                lx, ly = chain['pts'][-1]
                mx, my = (sx + lx) // 2, (ry + ly) // 2
                if math.hypot(sx - lx, ry - ly) <= max_jump + step_y * 2 and mask[my, mx]:
                    used_run[best_i] = True
                    # Insert corner shoulder points 3px inside so quadraticCurveTo never pulls turns inward
                    chain['pts'].append((sx, ry))
                    if abs(ex - sx) >= 10:
                        chain['pts'].append((sx + 3 * nxt_dir, ry))
                        chain['pts'].append((ex - 3 * nxt_dir, ry))
                    chain['pts'].append((ex, ry))
                    chain['last_x0'], chain['last_x1'], chain['last_y'] = x0, x1, ry
                    chain['dir'] = nxt_dir
                    still_active.append(chain)
                    continue
            finished.append(chain['pts'])
        for i, (x0, x1, ry) in enumerate(runs):
            if not used_run[i]:
                init_pts = [(x0, ry), (x0 + 3, ry), (x1 - 3, ry), (x1, ry)] if (x1 - x0) >= 10 else [(x0, ry), (x1, ry)]
                still_active.append({'pts': init_pts, 'last_x0': x0, 'last_x1': x1, 'last_y': ry, 'dir': 1})
        active = still_active
    for chain in active:
        finished.append(chain['pts'])

    chunks = []
    for pts in finished:
        if len(pts) < 2:
            continue
        for i in range(0, len(pts) - 1, 30):
            sub = pts[i : i + 32]
            if len(sub) >= 2:
                chunks.append(sub)
    return chunks


def smooth_chain(pts, passes: int = 5):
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


def resample_chain(pts, step: float = 6.5):
    if len(pts) <= 2:
        return pts
    out = [pts[0]]
    acc = 0.0
    for i in range(1, len(pts)):
        x0, y0 = pts[i - 1]
        x1, y1 = pts[i]
        seg = math.hypot(x1 - x0, y1 - y0)
        if seg < 1e-6:
            continue
        if acc + seg >= step:
            t = (step - acc) / seg
            nx, ny = x0 + t * (x1 - x0), y0 + t * (y1 - y0)
            out.append((nx, ny))
            acc = seg - (step - acc)
            while acc >= step:
                t += step / seg
                if t >= 1.0:
                    break
                out.append((x0 + t * (x1 - x0), y0 + t * (y1 - y0)))
                acc -= step
        else:
            acc += seg
    if math.hypot(out[-1][0] - pts[-1][0], out[-1][1] - pts[-1][1]) > 1.5:
        out.append(pts[-1])
    else:
        out[-1] = pts[-1]
    return out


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
        d = math.hypot(px - x1, py - y1) if denom < 1e-6 else abs(dy * px - dx * py + x2 * y1 - y2 * x1) / denom
        if d > max_d:
            max_d = d
            max_i = i
    if max_d > epsilon:
        left = rdp(points[: max_i + 1], epsilon)
        right = rdp(points[max_i:], epsilon)
        return left[:-1] + right
    return [points[0], points[-1]]


def endpoint_tangent(chain, at_end: bool):
    k = min(4, len(chain) - 1)
    if at_end:
        dx = chain[-1][0] - chain[-1 - k][0]
        dy = chain[-1][1] - chain[-1 - k][1]
    else:
        dx = chain[0][0] - chain[k][0]
        dy = chain[0][1] - chain[k][1]
    n = math.hypot(dx, dy) + 1e-6
    return (dx / n, dy / n)


def merge_aligned_chains(chains, max_gap: float = 5.5, min_cos: float = 0.45, gap_cos: float = 0.50):
    chains = [list(c) for c in chains if len(c) >= 3]
    changed = True
    while changed:
        changed = False
        for i in range(len(chains)):
            if chains[i] is None:
                continue
            ci = chains[i]
            best_j = -1
            best_mode = None
            best_dist = max_gap
            ti_end = endpoint_tangent(ci, True)
            ti_start = endpoint_tangent(ci, False)
            for j in range(i + 1, len(chains)):
                if chains[j] is None:
                    continue
                cj = chains[j]
                tj_end = endpoint_tangent(cj, True)
                tj_start = endpoint_tangent(cj, False)
                cands = [
                    ('ee', ci[-1], cj[0], ti_end, tj_start),
                    ('er', ci[-1], cj[-1], ti_end, tj_end),
                    ('se', ci[0], cj[-1], ti_start, tj_end),
                    ('sr', ci[0], cj[0], ti_start, tj_start),
                ]
                for mode, p1, p2, t1, t2 in cands:
                    vx, vy = p2[0] - p1[0], p2[1] - p1[1]
                    d = math.hypot(vx, vy)
                    if d < best_dist:
                        cos_align = -(t1[0] * t2[0] + t1[1] * t2[1])
                        if cos_align < min_cos:
                            continue
                        if d > 1.5:
                            ux, uy = vx / d, vy / d
                            # Require gap vector to be collinear with both endpoint tangents (never bridge parallel lines)
                            if (t1[0] * ux + t1[1] * uy) < gap_cos or (t2[0] * (-ux) + t2[1] * (-uy)) < gap_cos:
                                continue
                        best_dist = d
                        best_j = j
                        best_mode = mode
            if best_j >= 0:
                cj = chains[best_j]
                if best_mode == 'ee':
                    chains[i] = ci + cj
                elif best_mode == 'er':
                    chains[i] = ci + list(reversed(cj))
                elif best_mode == 'se':
                    chains[i] = cj + ci
                elif best_mode == 'sr':
                    chains[i] = list(reversed(cj)) + ci
                chains[best_j] = None
                changed = True
        chains = [c for c in chains if c is not None]
    return chains


def trace_polylines(edges: np.ndarray, min_len: float = 10.0, epsilon: float = 0.85, smooth_passes: int = 6, tight: bool = False):
    ys, xs = np.where(edges)
    if len(xs) == 0:
        return []
    edge_set = set(zip(xs.tolist(), ys.tolist()))
    visited = set()
    nbrs8 = [(-1, -1), (0, -1), (1, -1), (-1, 0), (1, 0), (-1, 1), (0, 1), (1, 1)]
    deg = {pt: sum(1 for dx, dy in nbrs8 if (pt[0] + dx, pt[1] + dy) in edge_set) for pt in edge_set}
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
                        score = (dx * prev_dir[0] + dy * prev_dir[1]) / (
                            math.hypot(dx, dy) * math.hypot(prev_dir[0], prev_dir[1]) + 1e-6
                        )
                    score += 0.05 if (dx == 0 or dy == 0) else 0.0
                    cands.append((score, np_pt, (dx, dy)))
            if not cands:
                break
            cands.sort(key=lambda t: t[0], reverse=True)
            best_score, nxt, step_dir = cands[0]
            if prev_dir is not None and best_score < -0.45 and len(chain) >= 6:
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
            for dx, dy in nbrs8:
                np_pt = (cx + dx, cy + dy)
                if np_pt in edge_set and np_pt not in visited:
                    back = walk_from(np_pt)
                    chain = list(reversed(back)) + chain
                    break
        if len(chain) >= 4:
            raw_chains.append(chain)

    merged = merge_aligned_chains(raw_chains, max_gap=10.0, min_cos=0.60, gap_cos=0.62)
    merged = merge_aligned_chains(merged, max_gap=18.0, min_cos=0.82, gap_cos=0.84)
    polylines = []
    for ch in merged:
        arc = sum(math.hypot(ch[i][0] - ch[i - 1][0], ch[i][1] - ch[i - 1][1]) for i in range(1, len(ch)))
        if arc < min_len:
            continue
        if tight:
            sp_passes = min(smooth_passes, 8)
            smoothed = smooth_chain(ch, passes=sp_passes)
            if len(ch) >= 18:
                resamp = resample_chain(smoothed, step=4.0)
                simp = rdp(resamp, max(0.35, epsilon * 0.45))
            else:
                simp = rdp(smoothed, min(epsilon, 0.50))
        else:
            sp_passes = min(smooth_passes, 4) if len(ch) < 25 else min(max(smooth_passes, 12), 14)
            smoothed = smooth_chain(ch, passes=sp_passes)
            if len(ch) >= 40:
                resamp = resample_chain(smoothed, step=6.0)
                simp = rdp(resamp, max(0.65, epsilon * 0.85))
            elif len(ch) >= 18:
                resamp = resample_chain(smoothed, step=4.5)
                simp = rdp(resamp, max(0.40, epsilon * 0.55))
            else:
                simp = rdp(smoothed, min(epsilon, 0.55))
        pts_int = [(int(round(x)), int(round(y))) for x, y in simp]
        dedup = [pts_int[0]]
        for p in pts_int[1:]:
            if p != dedup[-1]:
                dedup.append(p)
        if len(dedup) >= 2:
            for i in range(0, len(dedup) - 1, 34):
                sub = dedup[i : i + 36]
                if len(sub) >= 2:
                    sub_arc = sum(math.hypot(sub[k][0] - sub[k - 1][0], sub[k][1] - sub[k - 1][1]) for k in range(1, len(sub)))
                    polylines.append((sub_arc, sub))
    polylines.sort(key=lambda t: t[0], reverse=True)
    return polylines


def mask_perimeter_paths(mask: np.ndarray, min_len: float = 10.0, epsilon: float = 1.0, smooth_passes: int = 4, tight: bool = True):
    perim = mask & (~morph_erode(mask, 1, pad_mode='edge'))
    return [pts for _, pts in trace_polylines(perim, min_len=min_len, epsilon=max(epsilon, 0.65), smooth_passes=smooth_passes, tight=tight)]


def fill_uncovered_residual(target_mask: np.ndarray, existing_layers, brush_width: float, step_y: int = 3, min_run: int = 3, min_area: int = 10):
    h, w = target_mask.shape
    cov = Image.new('L', (w, h), 0)
    cd = ImageDraw.Draw(cov)
    for paths, bw in existing_layers:
        wi = max(1, int(round(bw)))
        r = wi // 2
        for p in paths:
            if len(p) < 2:
                continue
            cd.line(p, fill=255, width=wi, joint='curve')
            if r >= 1:
                for px, py in (p[0], p[-1]):
                    cd.ellipse((px - r, py - r, px + r, py + r), fill=255)
    covered = np.asarray(cov) > 127
    uncov = filter_components(target_mask & (~covered), min_area=min_area)
    if not np.any(uncov):
        return []
    return mask_to_sweep_paths(uncov, step_y=step_y, min_run=min_run, max_jump=18)


def dark_valley_map(luma: np.ndarray, radii=(2, 3)) -> np.ndarray:
    h, w = luma.shape
    val = np.zeros_like(luma, dtype=np.float32)
    dirs = ((1, 0), (0, 1), (1, 1), (1, -1))
    pad = max(radii)
    padded = np.pad(luma, pad, mode='edge')
    for d in radii:
        for dx, dy in dirs:
            a = padded[pad + dy * d : pad + dy * d + h, pad + dx * d : pad + dx * d + w]
            b = padded[pad - dy * d : pad - dy * d + h, pad - dx * d : pad - dx * d + w]
            v = np.minimum(a, b) - luma
            val = np.maximum(val, v)
    return val


def prune_spurs(thin: np.ndarray, max_spur: int = 6, min_comp_size: int = 24) -> np.ndarray:
    img = thin.copy()
    h, w = img.shape
    nbrs8 = ((-1, -1), (0, -1), (1, -1), (-1, 0), (1, 0), (-1, 1), (0, 1), (1, 1))
    # Label 8-connected component sizes so short standalone curves (e.g. mouth arcs) are never eaten
    comp_size = np.zeros((h, w), dtype=np.int32)
    vis = np.zeros((h, w), dtype=bool)
    ys0, xs0 = np.where(img)
    for y0, x0 in zip(ys0.tolist(), xs0.tolist()):
        if vis[y0, x0]:
            continue
        q = deque([(y0, x0)])
        vis[y0, x0] = True
        pts = []
        while q:
            cy, cx = q.popleft()
            pts.append((cy, cx))
            for dx, dy in nbrs8:
                ny, nx = cy + dy, cx + dx
                if 0 <= ny < h and 0 <= nx < w and img[ny, nx] and not vis[ny, nx]:
                    vis[ny, nx] = True
                    q.append((ny, nx))
        sz = len(pts)
        for py, px in pts:
            comp_size[py, px] = sz

    for _ in range(max_spur):
        cp = np.pad(img.astype(np.uint8), 1, mode='constant', constant_values=0)
        deg = (
            cp[:-2, :-2] + cp[:-2, 1:-1] + cp[:-2, 2:]
            + cp[1:-1, :-2] + cp[1:-1, 2:]
            + cp[2:, :-2] + cp[2:, 1:-1] + cp[2:, 2:]
        )
        tips = img & (deg <= 1)
        if not np.any(tips):
            break
        ys, xs = np.where(tips)
        removed = False
        for y, x in zip(ys.tolist(), xs.tolist()):
            if deg[y, x] == 0:
                img[y, x] = False
                removed = True
                continue
            if comp_size[y, x] < min_comp_size:
                continue
            cy, cx = y, x
            py, px = -1, -1
            path = [(cy, cx)]
            hit_junction = False
            for _s in range(max_spur):
                nxt = None
                for dx, dy in nbrs8:
                    ny, nx = cy + dy, cx + dx
                    if 0 <= ny < h and 0 <= nx < w and img[ny, nx] and (ny != py or nx != px):
                        nxt = (ny, nx)
                        break
                if nxt is None:
                    break
                if deg[nxt[0], nxt[1]] >= 3:
                    hit_junction = True
                    break
                py, px = cy, cx
                cy, cx = nxt
                path.append((cy, cx))
            if hit_junction:
                for ry, rx in path:
                    img[ry, rx] = False
                removed = True
        if not removed:
            break
    return img


def binomial_blur_3x3(arr: np.ndarray) -> np.ndarray:
    f = arr.astype(np.float32)
    p = np.pad(f, ((0, 0), (1, 1)), mode='edge')
    h = 0.25 * p[:, :-2] + 0.5 * p[:, 1:-1] + 0.25 * p[:, 2:]
    p2 = np.pad(h, ((1, 1), (0, 0)), mode='edge')
    return 0.25 * p2[:-2, :] + 0.5 * p2[1:-1, :] + 0.25 * p2[2:, :]


def bilateral_3x3(arr: np.ndarray, sigma_r: float = 16.0) -> np.ndarray:
    f = arr.astype(np.float32)
    p = np.pad(f, 1, mode='edge')
    inv2 = 1.0 / (2.0 * sigma_r * sigma_r)
    num = f.copy()
    den = np.ones_like(f)
    for dy in (-1, 0, 1):
        for dx in (-1, 0, 1):
            if dy == 0 and dx == 0:
                continue
            nb = p[1 + dy : 1 + dy + f.shape[0], 1 + dx : 1 + dx + f.shape[1]]
            ws = 0.7 if (dy == 0 or dx == 0) else 0.5
            d = nb - f
            w = ws * np.exp(-(d * d) * inv2)
            num += w * nb
            den += w
    return num / den


def extract_crisp_lineart(rec: np.ndarray, exclude_zone: np.ndarray, outer_band: np.ndarray = None, hair_interior: np.ndarray = None, red_interior: np.ndarray = None, border: int = 12, contrast: float = 15.0) -> np.ndarray:
    # 2-pass 3x3 binomial pre-filter suppresses 2x-amplified JPEG ringing around bangs & eyes for clean skeletons
    r, g, b = rec[:, :, 0], rec[:, :, 1], rec[:, :, 2]
    luma_raw = 0.299 * r + 0.587 * g + 0.114 * b
    luma = binomial_blur_3x3(bilateral_3x3(luma_raw, sigma_r=18.0))

    valley = dark_valley_map(luma, radii=(2, 3))
    local_bg = gaussian_approx(luma, 5)
    ridge = local_bg - luma

    ink_core = (luma < 126.0) & (ridge >= 6.5) & (~exclude_zone)
    if hair_interior is not None:
        ink_valley = (
            ((~hair_interior) & (valley >= min(contrast, 12.5)) & (luma < 182.0))
            | (hair_interior & (valley >= 11.5) & (luma < 136.0) & (ridge >= 6.5))
        ) & (~exclude_zone)
    else:
        ink_valley = (valley >= min(contrast, 12.5)) & (luma < 182.0) & (~exclude_zone)
    strong = ink_core | ink_valley
    if red_interior is not None:
        red_fold_ink = red_interior & (luma < 152.0) & ((valley >= 4.5) | (ridge >= 4.0)) & (~exclude_zone)
        strong = strong | red_fold_ink
    if outer_band is not None:
        # Only supplement outer_band where ink_core/ink_valley is absent (>12px away) to eliminate parallel double lines
        contour_ink = outer_band & (luma < 140.0) & (ridge >= 7.5) & (~morph_dilate(strong, 12)) & (~exclude_zone)
        strong = strong | contour_ink
    h_i, w_i = luma.shape
    yy_i, xx_i = np.ogrid[:h_i, :w_i]
    face_roi = (xx_i >= int(w_i * 0.28)) & (xx_i <= int(w_i * 0.72)) & (yy_i >= int(h_i * 0.38)) & (yy_i <= int(h_i * 0.755))
    jaw_roi = (xx_i >= int(w_i * 0.31)) & (xx_i <= int(w_i * 0.71)) & (yy_i >= int(h_i * 0.66)) & (yy_i <= int(h_i * 0.755))
    collar_roi = (xx_i >= int(w_i * 0.30)) & (xx_i <= int(w_i * 0.72)) & (yy_i >= int(h_i * 0.82)) & (yy_i <= int(h_i * 0.98))
    light_bg_roi = face_roi | jaw_roi | collar_roi
    mouth_roi = (xx_i >= int(w_i * 0.46)) & (xx_i <= int(w_i * 0.59)) & (yy_i >= int(h_i * 0.62)) & (yy_i <= int(h_i * 0.70))
    skin_bg_ok = (face_roi & (local_bg > 234.0)) | (jaw_roi & (local_bg > 188.0)) | (collar_roi & (local_bg > 172.0))
    skin_ink = (
        skin_bg_ok
        & (
            (((~jaw_roi) | (local_bg > 234.0)) & (luma < 238.0) & ((valley >= 4.2) | (ridge >= 3.8)))
            | (((~jaw_roi) | (local_bg > 234.0)) & (luma < 249.0) & (valley >= 4.5) & (ridge >= 2.8))
            | (jaw_roi & (luma < 216.0) & (valley >= 4.8) & (ridge >= 4.0))
            | (mouth_roi & (luma < 246.0) & ((valley >= 2.8) | (ridge >= 2.4)))
        )
        & (~exclude_zone)
    )
    neck_soft_guard = (yy_i >= int(h_i * 0.75)) & (yy_i <= int(h_i * 0.85)) & (xx_i >= int(w_i * 0.34)) & (xx_i <= int(w_i * 0.68)) & (luma > 165.0)
    weak = (
        ((luma < 148.0) & (ridge >= 4.2))
        | ((valley >= 6.5) & (luma < 192.0))
        | (skin_bg_ok & (luma < 250.0) & ((valley >= 3.8) | (ridge >= 2.2)))
    ) & (~strong) & (~exclude_zone) & (~neck_soft_guard)

    mask = strong | skin_ink
    for _ in range(16):
        nxt = mask | (weak & morph_dilate(mask, 1))
        if np.array_equal(nxt, mask):
            break
        mask = nxt

    # Bridge 1px breaks and fill tiny <=16px enclosed holes (eliminates bang-tip micro-loops without bridging parallel collar lines)
    mask = morph_erode(morph_dilate(mask, 1), 1) & (~exclude_zone)
    tiny_holes = filter_components(~mask, min_area=1, max_area=16)
    mask = (mask | tiny_holes) & (~exclude_zone)
    cleaned = filter_components(mask, min_area=12)
    cleaned[:border, :] = False
    cleaned[-max(border, 7):, :] = False
    cleaned[:, :border] = False
    cleaned[:, -border:] = False
    thin = zhang_suen_thin(cleaned, max_iter=24)
    return prune_spurs(thin, max_spur=10, min_comp_size=28)


def classify_line_brush(rec: np.ndarray, pts) -> str:
    h, w, _ = rec.shape
    reds = 0
    browns = 0
    total = 0
    for x, y in pts:
        x0, x1 = max(0, x - 2), min(w, x + 3)
        y0, y1 = max(0, y - 2), min(h, y + 3)
        patch = rec[y0:y1, x0:x1]
        r, g, b = patch[:, :, 0], patch[:, :, 1], patch[:, :, 2]
        luma = 0.299 * r + 0.587 * g + 0.114 * b
        reds += int(((r - g > 42) & (r - b > 34) & (r > 120)).sum())
        browns += int(((luma < 150) & (r - b > 14) & (r - g > 6) & (r > 60)).sum())
        total += patch.shape[0] * patch.shape[1]
    if total > 0 and reds / total > 0.25:
        return 'red_line'
    if total > 0 and browns / total > 0.16:
        return 'dark_brown'
    return 'black_line'


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--image', required=True)
    ap.add_argument('--roi', default='', help='x,y,w,h in image coords')
    ap.add_argument('--opacity', type=float, default=0.48)
    ap.add_argument('--out-json', required=True)
    ap.add_argument('--out-preview', default='')
    ap.add_argument('--contrast', type=float, default=16.5)
    ap.add_argument('--min-len', type=float, default=10.0)
    ap.add_argument('--epsilon', type=float, default=0.8)
    ap.add_argument('--max-lines', type=int, default=120)
    args = ap.parse_args()

    img = Image.open(args.image).convert('RGB')
    ox, oy = 0, 0
    if args.roi:
        rx, ry, rw, rh = [int(v) for v in args.roi.split(',')]
        img = img.crop((rx, ry, rx + rw, ry + rh))
        ox, oy = rx, ry

    arr = np.array(img)
    rec = recover_from_opacity(arr, opacity=args.opacity)
    rec_s = np.stack([box_blur_2d(rec[:, :, c], 1) for c in range(3)], axis=2)
    r, g, b = rec_s[:, :, 0], rec_s[:, :, 1], rec_s[:, :, 2]
    luma = 0.299 * r + 0.587 * g + 0.114 * b
    maxc = np.maximum(np.maximum(r, g), b)
    minc = np.minimum(np.minimum(r, g), b)
    sat = maxc - minc

    def clear_border(m, b_px=2, keep_bottom=False):
        m[:b_px, :] = m[:, :b_px] = m[:, -b_px:] = False
        if not keep_bottom:
            m[-b_px:, :] = False
        return m

    def smooth_large_only(m: np.ndarray, min_smooth_area: int = 3500) -> np.ndarray:
        # Smooth large hair/ribbon regions while keeping bang tips & eyes crisp
        large = filter_components(m, min_area=min_smooth_area)
        small = m & (~large)
        large_s = gaussian_approx(large.astype(np.float32), 1) >= 0.5
        return large_s | small

    # 1. Separate soft-gray eye irises (#a4a2a4) from darker gray hair (#949295) for authentic gentle gaze
    h_im, w_im = luma.shape
    yy_im, xx_im = np.ogrid[:h_im, :w_im]
    eye_roi = (xx_im >= int(w_im * 0.30)) & (xx_im <= int(w_im * 0.72)) & (yy_im >= int(h_im * 0.45)) & (yy_im <= int(h_im * 0.61))
    eye_raw = eye_roi & (luma >= 112) & (luma <= 192) & (sat < 28)
    eye_base = filter_components(eye_raw, min_area=180, max_area=4500, max_count=2)
    eye_holes = filter_components(~eye_base, min_area=1, max_area=140)
    eye_raw_clean = morph_erode(morph_dilate(eye_base | eye_holes, 1), 1)
    eye_mask = (gaussian_approx(eye_raw_clean.astype(np.float32), 1) >= 0.46) & eye_roi
    # Gray hair: drop luma>=96 floor so dark bang tips/roots never get carved out; exclude eyes, red ribbons & actual dark-brown lashes only
    not_red_or_lash = (~(((r - g) > 30) & ((r - b) > 22) & (r > 130))) & (~((luma < 142.0) & (yy_im >= int(h_im * 0.42)) & (yy_im <= int(h_im * 0.56)) & (xx_im >= int(w_im * 0.28)) & (xx_im <= int(w_im * 0.74)) & ((r - b) >= 20.0) & ((r - g) >= 10.0)))
    gray_raw = (luma <= 176) & (sat < 36) & not_red_or_lash & (~morph_dilate(eye_mask, 1))
    gray_base = filter_components(clear_border(gray_raw, 2, keep_bottom=True), min_area=300)
    gray_weak = clear_border((luma <= 196) & (sat < 32) & not_red_or_lash & (~morph_dilate(eye_mask, 1)), 2, keep_bottom=True)
    gray_grown = gray_base.copy()
    for _ in range(2):
        nxt_g = gray_grown | (gray_weak & morph_dilate(gray_grown, 1))
        if np.array_equal(nxt_g, gray_grown):
            break
        gray_grown = nxt_g
    gray_closed = morph_erode(morph_dilate(gray_grown, 2), 2)
    gray_mask = smooth_large_only(gray_grown | (gray_closed & (luma < 224.0) & not_red_or_lash & (~morph_dilate(eye_mask, 1))), min_smooth_area=3500)

    # 2. Coral-red ribbons: strict seed (zero eyelid bleed) + hysteresis growth into soft coral fringe
    red_seed_raw = ((r - g) > 38) & ((r - b) > 30) & (r > 135)
    red_seed = filter_components(clear_border(red_seed_raw, 2), min_area=180)
    red_weak = clear_border(((r - g) > 26) & ((r - b) > 20) & (r > 135) & (luma < 220), 2)
    red_grown = red_seed.copy()
    for _ in range(2):
        nxt_r = red_grown | (red_weak & morph_dilate(red_grown, 1))
        if np.array_equal(nxt_r, red_grown):
            break
        red_grown = nxt_r
    red_mask = smooth_large_only(morph_erode(morph_dilate(red_grown, 2), 2), min_smooth_area=800)
    # 3. Soft pink cheek blush (computed before shadow so shadow never puts gray blobs on cheek/blush fringe)
    non_cheek = morph_dilate(red_mask, 8) | morph_dilate(gray_mask, 8) | morph_dilate(eye_mask, 6)
    blush_raw = ((r - g) >= 8.0) & ((r - g) <= 48) & (r > 215) & (g > 175) & (b > 175) & (~non_cheek)
    blush_mask = filter_components(morph_open_close(clear_border(blush_raw, 10), r=2), min_area=45, max_area=4200, max_count=2)

    # 3b. Dedicated warm red-brown upper eyelid layer with hysteresis growth so both lash curves stay symmetric
    lash_roi = (xx_im >= int(w_im * 0.28)) & (xx_im <= int(w_im * 0.725)) & (yy_im >= int(h_im * 0.42)) & (yy_im <= int(h_im * 0.545))
    brown_raw = lash_roi & (luma < 148.0) & ((r - b) >= 20.0) & ((r - g) >= 10.0) & (~morph_dilate(red_mask, 2))
    brown_seed = filter_components(clear_border(brown_raw, 10), min_area=40, max_count=2)
    brown_weak = lash_roi & (luma < 174.0) & ((r - b) >= 13.0) & ((r - g) >= 6.0) & (~morph_dilate(red_mask, 2))
    brown_grown = brown_seed.copy()
    for _ in range(4):
        nxt_b = brown_grown | (brown_weak & morph_dilate(brown_grown, 1))
        if np.array_equal(nxt_b, brown_grown):
            break
        brown_grown = nxt_b
    brown_mask = (gaussian_approx(morph_erode(morph_dilate(brown_grown, 1), 1).astype(np.float32), 1) >= 0.47) & lash_roi
    brown_thin = prune_spurs(zhang_suen_thin(brown_mask, max_iter=18), max_spur=5)
    raw_lashes = []
    for arc_b, pts_b in trace_polylines(brown_thin, min_len=14.0, epsilon=0.85, smooth_passes=7):
        xs_b = [p[0] for p in pts_b]
        ys_b = [p[1] for p in pts_b]
        if (max(xs_b) - min(xs_b)) >= (max(ys_b) - min(ys_b)) * 1.05:
            raw_lashes.append(pts_b)
    dark_brown_lines = []
    for side_segs in (
        [p for p in raw_lashes if (min(x for x, _ in p) + max(x for x, _ in p)) * 0.5 < w_im * 0.5],
        [p for p in raw_lashes if (min(x for x, _ in p) + max(x for x, _ in p)) * 0.5 >= w_im * 0.5],
    ):
        if not side_segs:
            continue
        side_segs.sort(key=lambda p: min(x for x, _ in p))
        merged_l = list(side_segs[0])
        if merged_l[0][0] > merged_l[-1][0]:
            merged_l.reverse()
        for seg in side_segs[1:]:
            s_ord = list(seg)
            if s_ord[0][0] > s_ord[-1][0]:
                s_ord.reverse()
            if math.hypot(s_ord[0][0] - merged_l[-1][0], s_ord[0][1] - merged_l[-1][1]) <= 22.0:
                merged_l.extend(s_ord)
            else:
                dark_brown_lines.append(s_ord)
        sm_l = smooth_chain(merged_l, passes=6)
        lash_pts = [(int(round(x)), int(round(y))) for x, y in sm_l]
        dark_brown_lines.append(lash_pts)
    # Keep upper eyelash tapered & silky-smooth: full centerline + trimmed center parallel curves (zero horizontal scanline beads)
    taper_extra = []
    for base_lash in list(dark_brown_lines):
        if len(base_lash) < 3:
            continue
        dense_l = resample_chain([(float(x), float(y)) for x, y in base_lash], step=3.0)
        if len(dense_l) < 6:
            continue
        n_d = len(dense_l)
        for dy_off, f0, f1 in ((-1.2, 0.10, 0.90), (1.2, 0.10, 0.90), (-2.3, 0.20, 0.80), (2.3, 0.20, 0.80), (-3.4, 0.30, 0.70), (3.4, 0.30, 0.70)):
            i0 = max(1, int(round(n_d * f0)))
            i1 = min(n_d - 1, int(round(n_d * f1)))
            core_l = dense_l[i0:i1]
            if len(core_l) < 3:
                continue
            shifted = []
            for x_f, y_f in core_l:
                xi = min(w_im - 1, max(0, int(round(x_f))))
                yi = min(h_im - 1, max(0, int(round(y_f + dy_off))))
                if brown_mask[yi, xi]:
                    shifted.append((xi, yi))
            if len(shifted) >= 3:
                taper_extra.append(shifted)
    brown_p2_inner = morph_erode(brown_mask, 2, pad_mode='edge')
    dark_brown_lines += taper_extra + mask_perimeter_paths(brown_p2_inner, min_len=8.0, epsilon=0.80, smooth_passes=10, tight=False)
    brown_zone = brown_mask if dark_brown_lines else np.zeros_like(brown_mask)

    # 4. Soft neck/back-hair/bang shadow: flood-fill exterior white bg to block outer AA halo while keeping all interior shadows
    h_bg, w_bg = luma.shape
    bg_cand = (luma > 232.0) & (~gray_mask) & (~red_mask) & (~eye_mask)
    outer_bg = np.zeros_like(bg_cand)
    q_bg = deque()
    for x_b in range(w_bg):
        if bg_cand[0, x_b]:
            outer_bg[0, x_b] = True
            q_bg.append((0, x_b))
    for y_b in range(h_bg):
        for x_b in (0, w_bg - 1):
            if bg_cand[y_b, x_b] and not outer_bg[y_b, x_b]:
                outer_bg[y_b, x_b] = True
                q_bg.append((y_b, x_b))
    while q_bg:
        cy_b, cx_b = q_bg.popleft()
        for dx_b, dy_b in ((-1, 0), (1, 0), (0, -1), (0, 1)):
            ny_b, nx_b = cy_b + dy_b, cx_b + dx_b
            if 0 <= ny_b < h_bg and 0 <= nx_b < w_bg and bg_cand[ny_b, nx_b] and not outer_bg[ny_b, nx_b]:
                outer_bg[ny_b, nx_b] = True
                q_bg.append((ny_b, nx_b))
    outer_guard = morph_dilate(outer_bg, 2)

    # Smooth luma/sat with radius=2 Gaussian before shadow segmentation to erase 8x8 JPEG block corners
    luma_sm = gaussian_approx(luma, 2)
    sat_sm = gaussian_approx(sat, 2)
    ink_band = luma < 160.0
    shadow_outer_guard = morph_dilate(outer_bg, 3)
    neck_sh_roi = yy_im >= int(h_im * 0.64)
    shadow_excl = neck_sh_roi & (~morph_dilate(blush_mask, 3)) & (~morph_dilate(brown_mask, 2)) & (~morph_dilate(eye_mask, 2)) & (~shadow_outer_guard)
    sh_cand = (luma_sm > 174) & (luma_sm <= 218) & (sat_sm < 26) & shadow_excl
    sh_neck_clean = morph_erode(morph_dilate(clear_border(sh_cand, 2, keep_bottom=True), 2), 2) & (~shadow_outer_guard)
    shadow_mask = filter_components(sh_neck_clean, min_area=250, max_count=4)
    shadow_weak = clear_border(neck_sh_roi & (luma_sm > 174) & (luma_sm <= 236) & (sat_sm < 26) & shadow_excl, 2, keep_bottom=True)
    shadow_soft = shadow_mask.copy()
    for _ in range(8):
        nxt_w = shadow_soft | (shadow_weak & morph_dilate(shadow_soft, 1))
        if np.array_equal(nxt_w, shadow_soft):
            break
        shadow_soft = nxt_w
    # 6-tier softly feathered watercolor neck/chin shadow (low alpha per tier => smooth gradient, zero hard edge)
    shadow_bridged = shadow_soft | (morph_erode(morph_dilate(shadow_soft, 3), 3) & (luma_sm <= 234.0) & (~shadow_outer_guard))
    shadow_smooth = morph_open_close((gaussian_approx(shadow_bridged.astype(np.float32), 2) >= 0.45), r=2) & (~shadow_outer_guard)
    shadow_core = (gaussian_approx((shadow_smooth | (morph_dilate(shadow_smooth, 4) & (gray_mask | red_mask))).astype(np.float32), 3) >= 0.46) & (~shadow_outer_guard)
    jaw_skin_guard = (yy_im <= int(h_im * 0.70)) & (luma_sm > 249.0) & (~shadow_core)
    hair_tuck = morph_dilate(shadow_core, 6) & (gray_mask | red_mask)
    sh_allow = (~shadow_outer_guard) & (~morph_dilate(blush_mask, 3)) & (~jaw_skin_guard)
    shadow_tiers = [
        (morph_dilate(shadow_core, 3) & sh_allow) | hair_tuck,
        (morph_dilate(shadow_core, 1) & sh_allow) | hair_tuck,
        (shadow_core & (~shadow_outer_guard)) | hair_tuck,
        morph_erode(shadow_core, 2, pad_mode='edge') | hair_tuck,
        morph_erode(shadow_core, 4, pad_mode='edge') | hair_tuck,
    ]

    def build_tier_single_strokes(tier_mask: np.ndarray, step_y: int = 3):
        mh, mw = tier_mask.shape
        vis_t = np.zeros_like(tier_mask)
        ys_t, xs_t = np.where(tier_mask)
        out_strokes = []
        for y0, x0 in zip(ys_t.tolist(), xs_t.tolist()):
            if vis_t[y0, x0]:
                continue
            q_t = deque([(y0, x0)])
            vis_t[y0, x0] = True
            comp = np.zeros_like(tier_mask)
            cnt = 0
            while q_t:
                cy_t, cx_t = q_t.popleft()
                comp[cy_t, cx_t] = True
                cnt += 1
                for dx_t, dy_t in ((-1, 0), (1, 0), (0, -1), (0, 1)):
                    ny_t, nx_t = cy_t + dy_t, cx_t + dx_t
                    if 0 <= ny_t < mh and 0 <= nx_t < mw and tier_mask[ny_t, nx_t] and not vis_t[ny_t, nx_t]:
                        vis_t[ny_t, nx_t] = True
                        q_t.append((ny_t, nx_t))
            if cnt < 100:
                continue
            er = morph_erode(comp, 2, pad_mode='edge')
            perims = mask_perimeter_paths(er, min_len=10.0, epsilon=1.40, smooth_passes=12, tight=False)
            pts_all = []
            if perims:
                perim = max(perims, key=len)
                pts_all.extend(perim)
                if perim[0] != perim[-1]:
                    pts_all.append(perim[0])
            # Corner-anchored serpentine sweep inside eroded component (same single stroke => uniform alpha)
            rev = False
            ys_on = np.where(er.any(axis=1))[0]
            if len(ys_on) > 0:
                for y_s in range(int(ys_on[0]), int(ys_on[-1]) + 1, step_y):
                    xs_r = np.where(er[y_s])[0]
                    if len(xs_r) < 3:
                        continue
                    x_l, x_r = int(xs_r[0]), int(xs_r[-1])
                    span = x_r - x_l
                    if span <= 6:
                        row_pts = [(x_l, y_s), (x_r, y_s)]
                    else:
                        row_pts = [(x_l, y_s), (x_l + 2, y_s), ((x_l + x_r) // 2, y_s), (x_r - 2, y_s), (x_r, y_s)]
                    if rev:
                        row_pts.reverse()
                    pts_all.extend(row_pts)
                    rev = not rev
            if len(pts_all) >= 2:
                out_strokes.append(pts_all)
        return out_strokes

    shadow_fills = []
    for t_mask in shadow_tiers:
        shadow_fills.extend(build_tier_single_strokes(t_mask, step_y=3))

    # Dedicated soft-gray eye iris fill paths (tucked slightly under upper lash to eliminate white gap)
    eye_fill_mask = eye_mask | (morph_dilate(eye_mask, 1) & morph_dilate(brown_mask, 1))
    eye_p1 = morph_erode(eye_fill_mask, 1, pad_mode='edge')
    eye_p2 = morph_erode(eye_fill_mask, 3, pad_mode='edge')
    eye_fills = (
        mask_perimeter_paths(eye_p1, min_len=6.0, epsilon=0.5, smooth_passes=5)
        + mask_to_sweep_paths(eye_p2, step_y=3, min_run=3, max_jump=20)
    )
    eye_fills += fill_uncovered_residual(
        eye_p1, [(eye_fills, 3.4)], 3.4, step_y=2, min_run=2, min_area=6
    )
    # Subtle smooth upper-iris darker gray crescent kept strictly inside iris to avoid edge sawtooth
    eye_p4 = morph_erode(eye_mask, 4, pad_mode='edge')
    eye_pupil_raw = eye_p4 & (luma < 158.0) & (yy_im <= int(h_im * 0.525))
    eye_pupil_base = filter_components(eye_pupil_raw, min_area=18, max_count=2)
    eye_pupil_mask = (gaussian_approx(eye_pupil_base.astype(np.float32), 1) >= 0.50) & eye_p4
    eye_pupil_paths = (
        mask_perimeter_paths(eye_pupil_mask, min_len=5.0, epsilon=0.55, smooth_passes=7)
        + mask_to_sweep_paths(morph_erode(eye_pupil_mask, 1, pad_mode='edge'), step_y=3, min_run=4, max_jump=14)
    )

    # Underfill gray deeply beneath red ribbons & internal anti-aliased seams (strictly away from outer bg)
    gray_red_seam = morph_dilate(gray_mask, 6) & morph_dilate(red_mask, 5) & (luma < 246.0) & (~outer_guard)
    gray_lash_seam = morph_dilate(gray_mask, 2) & morph_dilate(brown_mask, 2) & (~eye_mask)
    gray_fringe = morph_dilate(gray_mask, 1) & (luma < 218.0) & (~morph_dilate(outer_bg, 3)) & (~morph_dilate(eye_mask, 1)) & (~blush_mask)
    gray_tucked = gray_mask | gray_red_seam | gray_lash_seam | gray_fringe | (morph_dilate(gray_mask, 2) & (morph_dilate(red_mask, 4) | (ink_band & (~morph_dilate(outer_bg, 3)))))
    gray_core = morph_erode(gray_tucked, 6, pad_mode='edge')
    gray_fills = mask_to_sweep_paths(gray_core, step_y=6, min_run=5, max_jump=28)
    gray_p1 = morph_erode(gray_tucked, 1, pad_mode='edge')
    gray_p2 = morph_erode(gray_tucked, 3, pad_mode='edge')
    gray_tips = gray_tucked & (~morph_dilate(gray_p1, 1))
    gray_tip_skel = prune_spurs(zhang_suen_thin(gray_tips, max_iter=12), max_spur=3, min_comp_size=6)
    def is_top_border_artifact(pts):
        xs_p = [x for x, _ in pts]
        ys_p = [y for _, y in pts]
        touches_side = (max(xs_p) >= img.width - 15) or (min(xs_p) <= 15)
        top_bar = touches_side and min(ys_p) <= 15 and (max(ys_p) - min(ys_p) <= 12) and (max(xs_p) - min(xs_p) >= 60)
        bot_bar = min(ys_p) >= img.height - 9 and (max(ys_p) - min(ys_p) <= 5) and (max(xs_p) - min(xs_p) >= 8)
        return top_bar or bot_bar

    def drop_top_bar(paths):
        return [pts for pts in paths if not is_top_border_artifact(pts)]

    gray_edges = drop_top_bar(
        mask_perimeter_paths(gray_p1, min_len=6.0, epsilon=0.75, smooth_passes=9, tight=False)
        + mask_perimeter_paths(gray_p2, min_len=6.0, epsilon=0.75, smooth_passes=7)
        + [pts for _, pts in trace_polylines(gray_tip_skel, min_len=3.5, epsilon=0.6, smooth_passes=4)]
    )
    gray_edges += drop_top_bar(
        fill_uncovered_residual(
            gray_p1 & (~outer_guard), [(gray_fills, 11.2), (gray_edges, 3.8)], 3.8, step_y=2, min_run=3, min_area=9
        )
    )
    gray_edges += eye_pupil_paths
    # Filter isolated micro-dots (span <= 6px) in gray_edges near eye corners & hair tips, while keeping red-hair seam patches
    red_seam_keep = morph_dilate(red_mask, 6)
    gray_edges = [
        p for p in gray_edges
        if (
            max(max(x for x, _ in p) - min(x for x, _ in p), max(y for _, y in p) - min(y for _, y in p)) >= 7
            or any(red_seam_keep[min(h_im - 1, max(0, y)), min(w_im - 1, max(0, x))] for x, y in p)
        )
    ]

    # Keep red ribbons crisp & flush: drop outward fringe bloat, keep 1px bow-hair seam seal & smooth non-tight outer perimeter
    red_hair_seam = morph_dilate(red_mask, 1) & morph_dilate(gray_mask, 1) & (~outer_guard)
    red_tucked = red_mask | red_hair_seam
    red_core = morph_erode(red_tucked, 5, pad_mode='edge')
    red_fills = mask_to_sweep_paths(red_core, step_y=5, min_run=3, max_jump=24)
    red_p1 = morph_erode(red_tucked, 1, pad_mode='edge')
    red_p2 = morph_erode(red_tucked, 3, pad_mode='edge')
    red_edges = mask_perimeter_paths(red_p1, min_len=6.0, epsilon=0.70, smooth_passes=8, tight=False) + mask_perimeter_paths(red_p2, min_len=6.0, epsilon=0.75, smooth_passes=6)
    red_edges += fill_uncovered_residual(
        red_p1, [(red_fills, 9.2), (red_edges, 3.4)], 3.4, step_y=2, min_run=3, min_area=6
    )
    # Soft cheek blush: 2 concentric wide round-cap airbrush washes per cheek + delicate slanted anime ticks
    blush_wash = []
    blush_fills = []
    bh, bw = blush_mask.shape
    vis_b = np.zeros_like(blush_mask)
    bys, bxs = np.where(blush_mask)
    for y0, x0 in zip(bys.tolist(), bxs.tolist()):
        if vis_b[y0, x0]:
            continue
        q_b = deque([(y0, x0)])
        vis_b[y0, x0] = True
        comp_pts = []
        while q_b:
            cy_b, cx_b = q_b.popleft()
            comp_pts.append((cx_b, cy_b))
            for dx_b, dy_b in ((-1, 0), (1, 0), (0, -1), (0, 1)):
                ny_b, nx_b = cy_b + dy_b, cx_b + dx_b
                if 0 <= ny_b < bh and 0 <= nx_b < bw and blush_mask[ny_b, nx_b] and not vis_b[ny_b, nx_b]:
                    vis_b[ny_b, nx_b] = True
                    q_b.append((ny_b, nx_b))
        if len(comp_pts) < 40:
            continue
        cxs = [p[0] for p in comp_pts]
        cys = [p[1] for p in comp_pts]
        cx_m = sum(cxs) / len(cxs)
        cy_m = sum(cys) / len(cys)
        rx_m = max(6.0, (max(cxs) - min(cxs)) * 0.5)
        ry_m = max(4.0, (max(cys) - min(cys)) * 0.5)
        # 6 widely staggered ultra-low-alpha strokes for a gentle cloud-like fade with no hard oval cliff
        blush_wash.append([(int(round(cx_m - rx_m * 1.30)), int(round(cy_m - 9.0))), (int(round(cx_m + rx_m * 1.30)), int(round(cy_m - 9.0)))])
        blush_wash.append([(int(round(cx_m - rx_m * 1.18)), int(round(cy_m + 9.0))), (int(round(cx_m + rx_m * 1.18)), int(round(cy_m + 9.0)))])
        blush_wash.append([(int(round(cx_m - rx_m * 0.92)), int(round(cy_m - 4.5))), (int(round(cx_m + rx_m * 0.92)), int(round(cy_m - 4.5)))])
        blush_wash.append([(int(round(cx_m - rx_m * 0.78)), int(round(cy_m + 4.5))), (int(round(cx_m + rx_m * 0.78)), int(round(cy_m + 4.5)))])
        blush_wash.append([(int(round(cx_m - rx_m * 0.50)), int(round(cy_m))), (int(round(cx_m + rx_m * 0.50)), int(round(cy_m)))])
        blush_wash.append([(int(round(cx_m - rx_m * 0.24)), int(round(cy_m))), (int(round(cx_m + rx_m * 0.24)), int(round(cy_m)))])
        # 3 delicate organic slanted anime ticks with subtle hand-drawn variation on both cheeks
        base_h = 9.5
        for dx_off, dy_off, h_scale, tilt in ((-10.0, 1.0, 0.84, 0.26), (0.0, -0.5, 1.08, 0.30), (9.5, 0.8, 0.80, 0.24)):
            tx = cx_m + dx_off
            h_tick = base_h * h_scale
            dx_tilt = h_tick * tilt
            blush_fills.append([
                (int(round(tx + dx_tilt)), int(round(cy_m - h_tick))),
                (int(round(tx - dx_tilt)), int(round(cy_m + h_tick))),
            ])
    blush_zone = morph_dilate(blush_mask, 3)
    # 5b. Crisp merged lineart on top (unblurred ink + tight outer hair/ribbon contours, deduped against parallel lines)
    fill_union = gray_mask | red_mask | eye_mask
    outer_band = morph_dilate(fill_union, 1) & (~morph_erode(fill_union, 1, pad_mode='edge'))
    hair_interior = morph_erode(gray_mask, 3, pad_mode='edge')
    edges = extract_crisp_lineart(rec, exclude_zone=(blush_zone | brown_zone | morph_dilate(eye_mask, 3)), outer_band=None, hair_interior=hair_interior, red_interior=morph_erode(red_mask, 2, pad_mode='edge'), border=2, contrast=args.contrast)
    local_bg_full = gaussian_approx(luma, 5)
    raw_polylines = trace_polylines(edges, min_len=7.5, epsilon=0.65, smooth_passes=5, tight=False)

    # Keep authentic mouth smile segments intact (do not force-bridge delicate center break in anime smile)
    other_polys = list(raw_polylines)
    other_polys.sort(key=lambda t: t[0], reverse=True)

    # Deduplicate parallel/overlapping hair lines (longest-first raster coverage check)
    kept_mask_img = Image.new('L', (img.width, img.height), 0)
    kept_mask_draw = ImageDraw.Draw(kept_mask_img)
    polylines = []
    for arc, pts in other_polys:
        xs_s = [x for x, _ in pts]
        ys_s = [y for _, y in pts]
        cx = (min(xs_s) + max(xs_s)) * 0.5
        cy = (min(ys_s) + max(ys_s)) * 0.5
        in_face_band = (img.width * 0.28 <= cx <= img.width * 0.72) and (img.height * 0.47 <= cy <= img.height * 0.72)
        in_collar_band = (img.width * 0.30 <= cx <= img.width * 0.72) and (cy >= img.height * 0.82)
        is_red_cand = classify_line_brush(rec_s, pts) == 'red_line'
        if arc < args.min_len:
            if not in_face_band:
                continue
            bg_vals = [local_bg_full[min(img.height - 1, max(0, y)), min(img.width - 1, max(0, x))] for x, y in pts]
            if sum(bg_vals) / max(1, len(bg_vals)) < 236.0:
                continue
        in_jaw_band = (img.width * 0.30 <= cx <= img.width * 0.70) and (img.height * 0.66 <= cy <= img.height * 0.80)
        if (not in_face_band) and (not in_collar_band) and arc < (16.0 if is_red_cand else (38.0 if in_jaw_band else 26.0)):
            continue
        if (not in_face_band) and len(polylines) > 0:
            km = np.asarray(kept_mask_img) > 127
            dense = resample_chain([(float(x), float(y)) for x, y in pts], step=3.0)
            hits = sum(1 for x, y in dense if 0 <= int(round(y)) < img.height and 0 <= int(round(x)) < img.width and km[int(round(y)), int(round(x))])
            if hits / max(1, len(dense)) >= (0.60 if in_collar_band else 0.58):
                continue
        kept_mask_draw.line(pts, fill=255, width=3, joint='curve')
        polylines.append((arc, pts))
        if len(polylines) >= args.max_lines:
            break

    red_lines = []
    main_lines = []
    black_lines = []
    for arc, pts in polylines:
        if is_top_border_artifact(pts):
            continue
        kind = classify_line_brush(rec_s, pts)
        if kind == 'red_line':
            red_lines.append(pts)
        else:
            xs_l = [x for x, _ in pts]
            ys_l = [y for _, y in pts]
            cx_l = (min(xs_l) + max(xs_l)) * 0.5
            cy_l = (min(ys_l) + max(ys_l)) * 0.5
            is_face = (img.width * 0.28 <= cx_l <= img.width * 0.72) and (img.height * 0.45 <= cy_l <= img.height * 0.72)
            if (not is_face) and arc >= 45.0:
                main_lines.append(pts)
            else:
                black_lines.append(pts)
    # Restore clean smooth lower/side iris outlines where ref has a darker rim (avoids 0-stroke drop & harsh sticker ring)
    eye_rim = (morph_dilate(eye_mask, 1) & (~morph_erode(eye_mask, 1, pad_mode='edge'))) & (luma < 176.0) & (~morph_dilate(brown_mask, 3)) & (~morph_dilate(gray_mask, 2))
    for _, pts_er in trace_polylines(eye_rim, min_len=10.0, epsilon=0.55, smooth_passes=9, tight=True):
        black_lines.append(pts_er)

    def pack(paths):
        return [{'points': [[int(x + ox), int(y + oy)] for x, y in p]} for p in paths if len(p) >= 2]

    plan = {
        'width': img.width,
        'height': img.height,
        'offset': [ox, oy],
        'layers': {
            'shadow_fill': pack(shadow_fills),
            'eye_fill': pack(eye_fills),
            'gray_fill': pack(gray_fills),
            'gray_edge': pack(gray_edges),
            'red_fill': pack(red_fills),
            'red_edge': pack(red_edges),
            'blush_wash': pack(blush_wash),
            'blush_fill': pack(blush_fills),
            'red_line': pack(red_lines),
            'main_line': pack(main_lines),
            'dark_brown': pack(dark_brown_lines),
            'black_line': pack(black_lines),
        },
    }
    with open(args.out_json, 'w', encoding='utf-8') as f:
        json.dump(plan, f, ensure_ascii=False)

    if args.out_preview:
        # 2x supersampled + alpha-blended preview matching HTML5 Canvas anti-aliasing
        S = 2
        prev = Image.new('RGBA', (img.width * S, img.height * S), (255, 255, 255, 255))
        draw = ImageDraw.Draw(prev)

        def eval_quad_curve(p):
            if len(p) <= 2:
                return [(x * S, y * S) for x, y in p]
            pts = [(x * S, y * S) for x, y in p]
            out = [pts[0]]
            prev_pt = pts[0]
            for i in range(1, len(pts) - 1):
                cx, cy = pts[i]
                nx, ny = (pts[i][0] + pts[i + 1][0]) * 0.5, (pts[i][1] + pts[i + 1][1]) * 0.5
                for k in range(1, 5):
                    t = k / 4.0
                    mt = 1.0 - t
                    qx = mt * mt * prev_pt[0] + 2 * mt * t * cx + t * t * nx
                    qy = mt * mt * prev_pt[1] + 2 * mt * t * cy + t * t * ny
                    out.append((qx, qy))
                prev_pt = (nx, ny)
            out.append(pts[-1])
            return out

        def draw_smooth(paths, rgba, width):
            w2 = max(1, int(round(width * S)))
            if rgba[3] < 255:
                for p in paths:
                    layer = Image.new('RGBA', prev.size, (0, 0, 0, 0))
                    ld = ImageDraw.Draw(layer)
                    sp2 = eval_quad_curve(p)
                    ld.line(sp2, fill=rgba, width=w2, joint='curve')
                    for px, py in (sp2[0], sp2[-1]):
                        r2 = w2 // 2
                        ld.ellipse((px - r2, py - r2, px + r2, py + r2), fill=rgba)
                    prev.alpha_composite(layer)
            else:
                for p in paths:
                    sp2 = eval_quad_curve(p)
                    draw.line(sp2, fill=rgba, width=w2, joint='curve')
                    r2 = w2 // 2
                    if r2 >= 1:
                        for px, py in (sp2[0], sp2[-1]):
                            draw.ellipse((px - r2, py - r2, px + r2, py + r2), fill=rgba)

        draw_smooth(shadow_fills, (172, 158, 166, 40), 6.0)
        draw_smooth(eye_fills, (164, 162, 164, 255), 3.8)
        draw_smooth(gray_fills, (148, 146, 149, 255), 12.0)
        draw_smooth(gray_edges, (148, 146, 149, 255), 4.2)
        draw_smooth(red_fills, (221, 125, 122, 255), 10.0)
        draw_smooth(red_edges, (221, 125, 122, 255), 3.8)
        draw_smooth(blush_wash, (236, 166, 172, 6), 36.0)
        draw_smooth(blush_fills, (214, 134, 142, 78), 1.55)
        draw_smooth(red_lines, (174, 98, 94, 200), 1.60)
        draw_smooth(main_lines, (118, 110, 108, 200), 1.50)
        draw_smooth(dark_brown_lines, (108, 78, 70, 255), 1.95)
        draw_smooth(black_lines, (138, 130, 128, 175), 1.20)
        prev.convert('RGB').resize((img.width, img.height), Image.LANCZOS).save(args.out_preview, quality=92)
    print(json.dumps({k: len(v) for k, v in plan['layers'].items()}))


if __name__ == '__main__':
    main()
