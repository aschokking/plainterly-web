/*
 * plainterly core: image -> posterized heightmap -> watertight mesh -> STL / 3MF.
 *
 * Pure functions, no DOM. Browser: exposed as window.Plainterly. Node: module.exports
 * (used by test/test_core.js). A port of the plainterly CLI; see CLAUDE.md for the
 * design notes (Beer-Lambert bin spacing, single filament change, etc.).
 */
(function (root) {
  'use strict';

  const PX_PER_MM = 3;
  const HOLE_DIAMETER_MM = 4.0;
  const HOLE_FROM_EDGE_MM = 7.0;
  const HOLE_SEGMENTS = 64;

  const DEFAULTS = Object.freeze({
    width: 50,
    height: 150,
    fit: 'cover',
    levels: 6,
    opacityMm: 0.30,
    maxSaturation: 0.88,
    binLayers: '',
    layer: 0.08,
    base: 0.8,
    contrast: 1.3,
    autoContrast: 1.0,
    blur: 0.5,
    invert: false,
    hole: true,
    darkColor: '#161616',
    lightColor: '#f4f1ea',
    // Color -> tone mix, -100..100 per hue family (0 = plain luminance).
    mixRed: 0, mixOrange: 0, mixYellow: 0, mixGreen: 0,
    mixAqua: 0, mixBlue: 0, mixPurple: 0, mixMagenta: 0,
    // Tone curve control points [input, output] in 0..1, endpoints at x=0 and x=1.
    curve: Object.freeze([Object.freeze([0, 0]), Object.freeze([1, 1])]),
  });

  // ------------------------------------------------------- color -> gray mixing

  // Hue families for the black & white mixer (like Lightroom's B&W panel).
  const HUE_BANDS = Object.freeze([
    { key: 'mixRed', name: 'Reds', hue: 0, color: '#e0362c' },
    { key: 'mixOrange', name: 'Oranges', hue: 30, color: '#ee8a25' },
    { key: 'mixYellow', name: 'Yellows', hue: 58, color: '#eccb2a' },
    { key: 'mixGreen', name: 'Greens', hue: 120, color: '#3b9e4a' },
    { key: 'mixAqua', name: 'Aquas', hue: 180, color: '#25afb3' },
    { key: 'mixBlue', name: 'Blues', hue: 225, color: '#2f62d4' },
    { key: 'mixPurple', name: 'Purples', hue: 270, color: '#7d45c7' },
    { key: 'mixMagenta', name: 'Magentas', hue: 315, color: '#cf3aa3' },
  ]);

  // Classic black & white photography filters, as mixer settings.
  // Order: red, orange, yellow, green, aqua, blue, purple, magenta.
  const MIX_PRESETS = Object.freeze([
    { id: 'natural', name: 'Natural', hint: 'Plain brightness, no color adjustments.', v: [0, 0, 0, 0, 0, 0, 0, 0] },
    { id: 'red', name: 'Red filter', hint: 'Lightens reds and oranges, darkens blue skies and greens. Dramatic.', v: [60, 50, 30, -30, -40, -60, -20, 20] },
    { id: 'yellow', name: 'Yellow filter', hint: 'Gentle: lightens warm colors a little, darkens blues.', v: [20, 30, 50, 10, -20, -40, -30, -10] },
    { id: 'green', name: 'Green filter', hint: 'Lightens leaves and grass, darkens reds and skin.', v: [-40, -30, 10, 60, 30, -10, -20, -40] },
    { id: 'blue', name: 'Blue filter', hint: 'Darkens reds, oranges and yellows (an orange cat turns dark), lightens blues.', v: [-50, -60, -40, -10, 30, 60, 40, -10] },
  ]);

  function hueOf(r, g, b) {
    const max = Math.max(r, g, b), min = Math.min(r, g, b), c = max - min;
    if (c === 0) return 0;
    let h;
    if (max === r) h = ((g - b) / c) % 6;
    else if (max === g) h = (b - r) / c + 2;
    else h = (r - g) / c + 4;
    h *= 60;
    return h < 0 ? h + 360 : h;
  }

  // Mixer adjustment (-1..1) for every whole hue degree, linear between band centers.
  function mixTable(opts) {
    const centers = HUE_BANDS.map((b) => b.hue);
    const vals = HUE_BANDS.map((b) => (Number(opts[b.key]) || 0) / 100);
    const table = new Float32Array(360);
    for (let h = 0; h < 360; h++) {
      let k = centers.length - 1;
      for (let i = 0; i < centers.length; i++) if (centers[i] <= h) k = i;
      const next = (k + 1) % centers.length;
      const c0 = centers[k], c1 = next === 0 ? centers[0] + 360 : centers[next];
      const hh = h < c0 ? h + 360 : h;
      const t = (hh - c0) / (c1 - c0);
      table[h] = vals[k] * (1 - t) + vals[next] * t;
    }
    return table;
  }

  const MIX_STRENGTH = 0.8;

  // ------------------------------------------------------------------ tone curve

  const CURVE_PRESETS = Object.freeze([
    { id: 'linear', name: 'Linear', hint: 'No change.', points: [[0, 0], [1, 1]] },
    { id: 'more', name: 'More contrast', hint: 'S-curve: darks get darker, lights get lighter.', points: [[0, 0], [0.25, 0.17], [0.75, 0.83], [1, 1]] },
    { id: 'less', name: 'Less contrast', hint: 'Squeezes darks and lights toward the middle tones.', points: [[0, 0], [0.25, 0.32], [0.75, 0.68], [1, 1]] },
    { id: 'lift', name: 'Lift shadows', hint: 'Brings out detail hiding in dark areas.', points: [[0, 0], [0.25, 0.4], [1, 1]] },
    { id: 'tame', name: 'Tame highlights', hint: 'Brings back detail in bright areas.', points: [[0, 0], [0.75, 0.6], [1, 1]] },
  ]);

  function isIdentityCurve(points) {
    return !points || points.length < 2 ||
      (points.length === 2 && points[0][0] === 0 && points[0][1] === 0 && points[1][0] === 1 && points[1][1] === 1);
  }

  /*
   * Lookup table (size entries over input 0..1) for a curve through the points,
   * using monotone cubic (Fritsch-Carlson) interpolation: smooth like Lightroom's
   * curve, but never overshooting between points. Flat beyond the end points.
   */
  function curveLut(points, size = 1024) {
    const pts = points.map(([x, y]) => [Math.min(1, Math.max(0, x)), Math.min(1, Math.max(0, y))])
      .sort((a, b) => a[0] - b[0])
      .filter((p, i, arr) => i === 0 || p[0] - arr[i - 1][0] > 1e-6);
    const lut = new Float32Array(size);
    if (pts.length < 2) {
      for (let i = 0; i < size; i++) lut[i] = pts.length ? pts[0][1] : i / (size - 1);
      return lut;
    }
    const n = pts.length;
    const xs = pts.map((p) => p[0]), ys = pts.map((p) => p[1]);
    const d = [];
    for (let k = 0; k < n - 1; k++) d.push((ys[k + 1] - ys[k]) / (xs[k + 1] - xs[k]));
    const m = new Array(n);
    m[0] = d[0]; m[n - 1] = d[n - 2];
    for (let k = 1; k < n - 1; k++) m[k] = d[k - 1] * d[k] <= 0 ? 0 : (d[k - 1] + d[k]) / 2;
    for (let k = 0; k < n - 1; k++) {
      if (d[k] === 0) { m[k] = 0; m[k + 1] = 0; continue; }
      const a = m[k] / d[k], b = m[k + 1] / d[k], h = a * a + b * b;
      if (h > 9) { const t = 3 / Math.sqrt(h); m[k] = t * a * d[k]; m[k + 1] = t * b * d[k]; }
    }
    let k = 0;
    for (let i = 0; i < size; i++) {
      const x = i / (size - 1);
      let y;
      if (x <= xs[0]) y = ys[0];
      else if (x >= xs[n - 1]) y = ys[n - 1];
      else {
        while (x > xs[k + 1]) k++;
        const hk = xs[k + 1] - xs[k], t = (x - xs[k]) / hk;
        const t2 = t * t, t3 = t2 * t;
        y = (2 * t3 - 3 * t2 + 1) * ys[k] + (t3 - 2 * t2 + t) * hk * m[k] +
            (-2 * t3 + 3 * t2) * ys[k + 1] + (t3 - t2) * hk * m[k + 1];
      }
      lut[i] = Math.min(1, Math.max(0, y));
    }
    return lut;
  }

  /*
   * rgb: Float32Array of n*3 values in 0..1. Returns n grayscale values in 0..1:
   * ITU-R 601 luma (same as PIL's convert("L")), shifted up or down by the mixer
   * setting for the pixel's hue, scaled by its chroma so grays never change.
   */
  function mixGray(rgb, n, opts) {
    const out = new Float32Array(n);
    const active = HUE_BANDS.some((b) => Number(opts[b.key]));
    const table = active ? mixTable(opts) : null;
    for (let i = 0; i < n; i++) {
      const r = rgb[i * 3], g = rgb[i * 3 + 1], b = rgb[i * 3 + 2];
      let v = 0.299 * r + 0.587 * g + 0.114 * b;
      if (active) {
        const c = Math.max(r, g, b) - Math.min(r, g, b);
        if (c > 0) v += table[Math.floor(hueOf(r, g, b)) % 360] * c * MIX_STRENGTH;
        v = v < 0 ? 0 : v > 1 ? 1 : v;
      }
      out[i] = v;
    }
    return out;
  }

  // Nearest hue family for a color, or null if it's too gray for the mixer to matter.
  function bandFor(r, g, b) {
    if (Math.max(r, g, b) - Math.min(r, g, b) < 0.08) return null;
    const h = hueOf(r, g, b);
    let best = HUE_BANDS[0], bestD = 999;
    for (const band of HUE_BANDS) {
      const d = Math.min(Math.abs(h - band.hue), 360 - Math.abs(h - band.hue));
      if (d < bestD) { bestD = d; best = band; }
    }
    return best;
  }

  // Python's round(): ties go to the even neighbour. Keeps bins identical to the CLI.
  function pyRound(x) {
    const f = Math.floor(x);
    const diff = x - f;
    if (diff > 0.5) return f + 1;
    if (diff < 0.5) return f;
    return f % 2 === 0 ? f : f + 1;
  }

  // ---------------------------------------------------------------- tonal bins

  function deriveBinLayers(levels, opacityMm, maxSaturation, layerMm) {
    if (!(levels >= 2 && levels <= 8)) throw new Error('Levels must be 2–8.');
    if (!(opacityMm > 0)) throw new Error('Opacity length must be positive.');
    if (!(maxSaturation > 0 && maxSaturation < 1)) {
      throw new Error('Max saturation must be between 0 and 1.');
    }
    if (!(layerMm > 0)) throw new Error('Layer height must be positive.');
    const bins = [];
    for (let i = 0; i < levels; i++) {
      const frac = (maxSaturation * i) / (levels - 1);
      const d = frac === 0 ? 0 : -opacityMm * Math.log(1 - frac);
      bins.push(pyRound(d / layerMm));
    }
    for (let i = 1; i < bins.length; i++) {
      if (bins[i] <= bins[i - 1]) {
        throw new Error(
          `These settings give layer counts [${bins.join(', ')}], which repeat. ` +
          'Try fewer levels, a higher max saturation, a lower opacity length, ' +
          'or a thinner layer height.'
        );
      }
    }
    return bins;
  }

  function parseBinLayers(s) {
    const parts = String(s).split(',').map((x) => x.trim()).filter(Boolean);
    const layers = parts.map((x) => {
      if (!/^\d+$/.test(x)) throw new Error('Custom layers must be whole numbers, comma-separated.');
      return parseInt(x, 10);
    });
    if (layers.length < 2 || layers.length > 8) throw new Error('Custom layers need 2–8 entries.');
    if (layers[0] !== 0) throw new Error('Custom layers must start at 0.');
    for (let i = 0; i < layers.length - 1; i++) {
      if (layers[i] >= layers[i + 1]) throw new Error('Custom layers must be strictly increasing.');
    }
    return layers;
  }

  function resolveBins(opts) {
    if (opts.binLayers && String(opts.binLayers).trim()) return parseBinLayers(opts.binLayers);
    return deriveBinLayers(opts.levels, opts.opacityMm, opts.maxSaturation, opts.layer);
  }

  // ------------------------------------------------------------ image pipeline

  function targetSize(widthMm, heightMm) {
    return {
      w: Math.max(2, pyRound(widthMm * PX_PER_MM)),
      h: Math.max(2, pyRound(heightMm * PX_PER_MM)),
    };
  }

  // Size the source is scaled to before cropping (cover) or letterboxing (contain).
  function fitSize(srcW, srcH, targetW, targetH, fit) {
    const imgRatio = srcW / srcH;
    const targetRatio = targetW / targetH;
    let w, h;
    if (fit === 'cover') {
      if (imgRatio > targetRatio) { h = targetH; w = Math.max(1, pyRound(targetH * imgRatio)); }
      else { w = targetW; h = Math.max(1, pyRound(targetW / imgRatio)); }
    } else {
      if (imgRatio > targetRatio) { w = targetW; h = Math.max(1, pyRound(targetW / imgRatio)); }
      else { h = targetH; w = Math.max(1, pyRound(targetH * imgRatio)); }
    }
    return { w, h };
  }

  // numpy.percentile with linear interpolation.
  function percentile(sorted, p) {
    const idx = (p / 100) * (sorted.length - 1);
    const lo = Math.floor(idx);
    const hi = Math.min(sorted.length - 1, lo + 1);
    return sorted[lo] + (sorted[hi] - sorted[lo]) * (idx - lo);
  }

  function gaussianBlur(src, w, h, sigma) {
    const r = Math.max(1, Math.ceil(sigma * 3));
    const k = new Float32Array(2 * r + 1);
    let sum = 0;
    for (let i = -r; i <= r; i++) { k[i + r] = Math.exp(-(i * i) / (2 * sigma * sigma)); sum += k[i + r]; }
    for (let i = 0; i < k.length; i++) k[i] /= sum;
    const tmp = new Float32Array(w * h);
    const out = new Float32Array(w * h);
    for (let y = 0; y < h; y++) {
      const row = y * w;
      for (let x = 0; x < w; x++) {
        let acc = 0;
        for (let i = -r; i <= r; i++) {
          const xx = x + i < 0 ? 0 : x + i >= w ? w - 1 : x + i;
          acc += src[row + xx] * k[i + r];
        }
        tmp[row + x] = acc;
      }
    }
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        let acc = 0;
        for (let i = -r; i <= r; i++) {
          const yy = y + i < 0 ? 0 : y + i >= h ? h - 1 : y + i;
          acc += tmp[yy * w + x] * k[i + r];
        }
        out[y * w + x] = acc;
      }
    }
    return out;
  }

  /*
   * content: Float32Array (0..1 grayscale) of size cw x ch, already resized (and for
   * cover, already cropped to exactly targetW x targetH). Mirrors build_heightmap():
   * percentile stretch on real content -> letterbox -> blur -> contrast -> posterize.
   * Returns per-pixel level indices plus the 8-bit heightmap values.
   */
  function buildHeightmap(content, cw, ch, targetW, targetH, bins, opts) {
    let arr = Float32Array.from(content);

    if (opts.autoContrast > 0) {
      const sorted = Float32Array.from(arr).sort();
      const lo = percentile(sorted, opts.autoContrast);
      const hi = percentile(sorted, 100 - opts.autoContrast);
      if (hi > lo) {
        for (let i = 0; i < arr.length; i++) {
          const v = (arr[i] - lo) / (hi - lo);
          arr[i] = v < 0 ? 0 : v > 1 ? 1 : v;
        }
      }
    }

    // Histogram of the picture going into the tone curve (for the curve editor).
    const hist = new Uint32Array(128);
    for (let i = 0; i < arr.length; i++) hist[Math.min(127, Math.floor(arr[i] * 128))]++;

    // Tone curve: picture content only, so letterbox bars stay at level 0.
    if (!isIdentityCurve(opts.curve)) {
      const lut = curveLut(opts.curve);
      const last = lut.length - 1;
      for (let i = 0; i < arr.length; i++) {
        const f = arr[i] * last, j = Math.min(last - 1, Math.floor(f)), t = f - j;
        arr[i] = lut[j] * (1 - t) + lut[j + 1] * t;
      }
    }

    if (cw !== targetW || ch !== targetH) {
      const canvas = new Float32Array(targetW * targetH);
      const ox = Math.floor((targetW - cw) / 2);
      const oy = Math.floor((targetH - ch) / 2);
      for (let y = 0; y < ch; y++) {
        for (let x = 0; x < cw; x++) canvas[(y + oy) * targetW + x + ox] = arr[y * cw + x];
      }
      arr = canvas;
    }

    if (opts.blur > 0) arr = gaussianBlur(arr, targetW, targetH, opts.blur);

    const levels = bins.length;
    const top = bins[levels - 1];
    const lut = bins.map((b) => pyRound((b / top) * 255));
    const level = new Uint8Array(targetW * targetH);
    const gray = new Uint8Array(targetW * targetH);
    const counts = new Array(levels).fill(0);
    for (let i = 0; i < arr.length; i++) {
      let v = (arr[i] - 0.5) * opts.contrast + 0.5;
      v = v < 0 ? 0 : v > 1 ? 1 : v;
      let q = Math.floor(v * levels);
      if (q > levels - 1) q = levels - 1;
      if (opts.invert) q = levels - 1 - q;
      level[i] = q;
      gray[i] = lut[q];
      counts[q]++;
    }
    return { w: targetW, h: targetH, level, gray, counts, hist };
  }

  // ------------------------------------------------------------------- geometry

  function holeCenter(widthMm, heightMm) {
    return widthMm > heightMm
      ? { x: widthMm / 2 - HOLE_FROM_EDGE_MM, y: 0 }
      : { x: 0, y: heightMm / 2 - HOLE_FROM_EDGE_MM };
  }

  /*
   * Builds a closed, consistently-wound triangle mesh equivalent to bookmark.scad:
   * a flat dark base from z=0, plus a piecewise-linear heightfield on top (the same
   * triangulated-grid interpolation OpenSCAD's surface() does, which gives the
   * painterly slopes), with a round tassel hole cut through.
   *
   * Grid vertex (i, j) is pixel (column i, row j); row 0 is the top of the image (+y).
   * Grid cells around the hole are removed and replaced by a ring of triangles joining
   * the cut-out square's border to the hole's circle, so the hole is truly round.
   */
  function buildMesh(hm, bins, opts) {
    const W = hm.w, H = hm.h;
    const wmm = opts.width, hmm = opts.height;
    const dx = wmm / (W - 1), dy = hmm / (H - 1);
    const x0 = -wmm / 2, y0 = hmm / 2;
    const zOf = new Float32Array(bins.length);
    for (let i = 0; i < bins.length; i++) zOf[i] = opts.base + bins[i] * opts.layer;

    // 2D vertices of the domain; z of each top vertex.
    const px = [], py = [], pz = [];
    for (let j = 0; j < H; j++) {
      for (let i = 0; i < W; i++) {
        px.push(x0 + i * dx); py.push(y0 - j * dy); pz.push(zOf[hm.level[j * W + i]]);
      }
    }
    const gid = (i, j) => j * W + i;

    // Decide the hole cut-out (a block of grid cells), or skip the hole if it won't fit.
    let hole = null;
    let holeSkipped = false;
    if (opts.hole) {
      const c = holeCenter(wmm, hmm);
      const r = HOLE_DIAMETER_MM / 2;
      const mx = r + Math.max(1.5 * dx, 0.6), my = r + Math.max(1.5 * dy, 0.6);
      const i0 = Math.floor((c.x - mx - x0) / dx), i1 = Math.ceil((c.x + mx - x0) / dx);
      const j0 = Math.floor((y0 - (c.y + my)) / dy), j1 = Math.ceil((y0 - (c.y - my)) / dy);
      if (i0 >= 0 && i1 <= W - 1 && j0 >= 0 && j1 <= H - 1 && i1 - i0 >= 2 && j1 - j0 >= 2) {
        hole = { c, r, i0, i1, j0, j1 };
      } else {
        holeSkipped = true;
      }
    }
    const inCut = (i, j) => hole && i >= hole.i0 && i < hole.i1 && j >= hole.j0 && j < hole.j1;

    const tris = []; // 2D triangles, CCW seen from above (+z)
    for (let j = 0; j < H - 1; j++) {
      for (let i = 0; i < W - 1; i++) {
        if (inCut(i, j)) continue;
        const a = gid(i, j), b = gid(i + 1, j), c = gid(i + 1, j + 1), d = gid(i, j + 1);
        tris.push(d, c, b, d, b, a);
      }
    }

    let circle = [];
    if (hole) {
      const { c, r, i0, i1, j0, j1 } = hole;
      const sample = (x, y) => {
        const fi = Math.min(W - 1, Math.max(0, (x - x0) / dx));
        const fj = Math.min(H - 1, Math.max(0, (y0 - y) / dy));
        const ia = Math.min(W - 2, Math.floor(fi)), ja = Math.min(H - 2, Math.floor(fj));
        const tx = fi - ia, ty = fj - ja;
        const z00 = pz[gid(ia, ja)], z10 = pz[gid(ia + 1, ja)];
        const z01 = pz[gid(ia, ja + 1)], z11 = pz[gid(ia + 1, ja + 1)];
        return (z00 * (1 - tx) + z10 * tx) * (1 - ty) + (z01 * (1 - tx) + z11 * tx) * ty;
      };
      for (let k = 0; k < HOLE_SEGMENTS; k++) {
        const t = (2 * Math.PI * k) / HOLE_SEGMENTS;
        const x = c.x + r * Math.cos(t), y = c.y + r * Math.sin(t);
        circle.push(px.length);
        px.push(x); py.push(y); pz.push(sample(x, y));
      }

      // Border of the cut-out square, sorted by angle around the hole centre.
      const border = [];
      for (let i = i0; i <= i1; i++) { border.push(gid(i, j0)); border.push(gid(i, j1)); }
      for (let j = j0 + 1; j < j1; j++) { border.push(gid(i0, j)); border.push(gid(i1, j)); }
      const ang = (v) => {
        const a = Math.atan2(py[v] - c.y, px[v] - c.x);
        return a < 0 ? a + 2 * Math.PI : a;
      };
      border.sort((u, v) => ang(u) - ang(v));
      const oa = border.map(ang); oa.push(oa[0] + 2 * Math.PI);
      const ia = circle.map(ang); ia.push(ia[0] + 2 * Math.PI);
      const No = border.length, Ni = circle.length;

      const pushCCW = (a, b, cc) => {
        const cross = (px[b] - px[a]) * (py[cc] - py[a]) - (py[b] - py[a]) * (px[cc] - px[a]);
        if (cross >= 0) tris.push(a, b, cc); else tris.push(a, cc, b);
      };
      // Zip the two loops together by angle.
      let oi = 0, ii = 0;
      while (oi < No || ii < Ni) {
        if (ii >= Ni || (oi < No && oa[oi + 1] <= ia[ii + 1])) {
          pushCCW(border[oi], border[(oi + 1) % No], circle[ii % Ni]);
          oi++;
        } else {
          pushCCW(border[oi % No], circle[(ii + 1) % Ni], circle[ii]);
          ii++;
        }
      }
    }

    // Compact: only keep 2D vertices that are used (interior of the cut-out isn't).
    const nv2 = px.length;
    const remap = new Int32Array(nv2).fill(-1);
    let used = 0;
    for (let t = 0; t < tris.length; t++) if (remap[tris[t]] < 0) remap[tris[t]] = used++;

    const positions = new Float32Array(used * 2 * 3);
    for (let v = 0; v < nv2; v++) {
      const k = remap[v];
      if (k < 0) continue;
      positions[k * 3] = px[v]; positions[k * 3 + 1] = py[v]; positions[k * 3 + 2] = pz[v];
      const kb = (k + used) * 3;
      positions[kb] = px[v]; positions[kb + 1] = py[v]; positions[kb + 2] = 0;
    }
    const T = (v) => remap[v];
    const B = (v) => remap[v] + used;

    const outer = [];
    for (let i = 0; i < W; i++) outer.push(gid(i, H - 1));       // bottom edge, +x
    for (let j = H - 2; j >= 0; j--) outer.push(gid(W - 1, j));  // right edge, +y
    for (let i = W - 2; i >= 0; i--) outer.push(gid(i, 0));      // top edge, -x
    for (let j = 1; j < H - 1; j++) outer.push(gid(0, j));       // left edge, -y

    const nWall = outer.length + circle.length;
    const indices = new Uint32Array((tris.length / 3) * 2 * 3 + nWall * 2 * 3);
    let n = 0;
    for (let t = 0; t < tris.length; t += 3) {
      const a = tris[t], b = tris[t + 1], c = tris[t + 2];
      indices[n++] = T(a); indices[n++] = T(b); indices[n++] = T(c);
      indices[n++] = B(a); indices[n++] = B(c); indices[n++] = B(b);
    }
    // Wall along a CCW loop edge a->b faces outward (to the right of travel).
    const wall = (a, b) => {
      indices[n++] = B(a); indices[n++] = B(b); indices[n++] = T(b);
      indices[n++] = B(a); indices[n++] = T(b); indices[n++] = T(a);
    };
    for (let k = 0; k < outer.length; k++) wall(outer[k], outer[(k + 1) % outer.length]);
    // The hole's wall faces into the hole: walk the circle clockwise.
    for (let k = 0; k < circle.length; k++) wall(circle[(k + 1) % circle.length], circle[k]);

    return { positions, indices, holeSkipped };
  }

  // ---------------------------------------------------------------------- STL

  function meshToStl(mesh) {
    const { positions: p, indices: ix } = mesh;
    const nt = ix.length / 3;
    const buf = new ArrayBuffer(84 + nt * 50);
    const dv = new DataView(buf);
    const header = 'plainterly bookmark';
    for (let i = 0; i < header.length; i++) dv.setUint8(i, header.charCodeAt(i));
    dv.setUint32(80, nt, true);
    let o = 84;
    for (let t = 0; t < nt; t++) {
      const a = ix[t * 3] * 3, b = ix[t * 3 + 1] * 3, c = ix[t * 3 + 2] * 3;
      const ux = p[b] - p[a], uy = p[b + 1] - p[a + 1], uz = p[b + 2] - p[a + 2];
      const vx = p[c] - p[a], vy = p[c + 1] - p[a + 1], vz = p[c + 2] - p[a + 2];
      let nx = uy * vz - uz * vy, ny = uz * vx - ux * vz, nz = ux * vy - uy * vx;
      const len = Math.hypot(nx, ny, nz) || 1;
      nx /= len; ny /= len; nz /= len;
      dv.setFloat32(o, nx, true); dv.setFloat32(o + 4, ny, true); dv.setFloat32(o + 8, nz, true);
      o += 12;
      for (const v of [a, b, c]) {
        dv.setFloat32(o, p[v], true); dv.setFloat32(o + 4, p[v + 1], true); dv.setFloat32(o + 8, p[v + 2], true);
        o += 12;
      }
      o += 2;
    }
    return new Uint8Array(buf);
  }

  // ---------------------------------------------------------------------- 3MF

  const CONTENT_TYPES_XML = `<?xml version="1.0" encoding="UTF-8"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
 <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
 <Default Extension="model" ContentType="application/vnd.ms-package.3dmanufacturing-3dmodel+xml"/>
</Types>
`;

  const ROOT_RELS_XML = `<?xml version="1.0" encoding="UTF-8"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
 <Relationship Target="/3D/3dmodel.model" Id="rel-1" Type="http://schemas.microsoft.com/3dmanufacturing/2013/01/3dmodel"/>
</Relationships>
`;

  const MODEL_RELS_XML = `<?xml version="1.0" encoding="UTF-8"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
 <Relationship Target="/3D/Objects/object_1.model" Id="rel-1" Type="http://schemas.microsoft.com/3dmanufacturing/2013/01/3dmodel"/>
</Relationships>
`;

  const MODEL_SETTINGS_XML = `<?xml version="1.0" encoding="UTF-8"?>
<config>
  <object id="2">
    <metadata key="name" value="bookmark"/>
    <metadata key="extruder" value="1"/>
    <part id="1" subtype="normal_part">
      <metadata key="name" value="bookmark"/>
      <metadata key="matrix" value="1 0 0 0 0 1 0 0 0 0 1 0 0 0 0 1"/>
    </part>
  </object>
  <plate>
    <metadata key="plater_id" value="1"/>
    <metadata key="filament_map_mode" value="Auto For Flush"/>
    <metadata key="filament_maps" value="1 1"/>
    <model_instance>
      <metadata key="object_id" value="2"/>
      <metadata key="instance_id" value="0"/>
    </model_instance>
  </plate>
  <assemble>
   <assemble_item object_id="2" instance_id="0" transform="1 0 0 0 1 0 0 0 1 128 128 0" offset="0 0 0" />
  </assemble>
</config>
`;

  const FILAMENT_SEQUENCE_JSON = '{"plate_1":{"sequence":[]}}';

  const SLICE_INFO_XML = `<?xml version="1.0" encoding="UTF-8"?>
<config>
  <header>
    <header_item key="X-BBL-Client-Type" value="slicer"/>
    <header_item key="X-BBL-Client-Version" value="02.05.00.66"/>
  </header>
</config>
`;

  function uuid4() {
    if (root.crypto && root.crypto.randomUUID) return root.crypto.randomUUID();
    return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (ch) => {
      const r = (Math.random() * 16) | 0;
      return (ch === 'x' ? r : (r & 0x3) | 0x8).toString(16);
    });
  }

  function mainModelXml() {
    const today = new Date().toISOString().slice(0, 10);
    return `<?xml version="1.0" encoding="UTF-8"?>
<model unit="millimeter" xml:lang="en-US" xmlns="http://schemas.microsoft.com/3dmanufacturing/core/2015/02" xmlns:BambuStudio="http://schemas.bambulab.com/package/2021" xmlns:p="http://schemas.microsoft.com/3dmanufacturing/production/2015/06" requiredextensions="p">
 <metadata name="Application">BambuStudio-02.05.00.66</metadata>
 <metadata name="BambuStudio:3mfVersion">1</metadata>
 <metadata name="CreationDate">${today}</metadata>
 <metadata name="ModificationDate">${today}</metadata>
 <resources>
  <object id="2" p:UUID="${uuid4()}" type="model">
   <components>
    <component p:path="/3D/Objects/object_1.model" objectid="1" p:UUID="${uuid4()}" transform="1 0 0 0 1 0 0 0 1 0 0 0"/>
   </components>
  </object>
 </resources>
 <build p:UUID="${uuid4()}">
  <item objectid="2" p:UUID="${uuid4()}" transform="1 0 0 0 1 0 0 0 1 128 128 0" printable="1"/>
 </build>
</model>
`;
  }

  function objectMeshXml(mesh) {
    const { positions: p, indices: ix } = mesh;
    const parts = [`<?xml version="1.0" encoding="UTF-8"?>
<model unit="millimeter" xml:lang="en-US" xmlns="http://schemas.microsoft.com/3dmanufacturing/core/2015/02">
 <resources>
  <object id="1" type="model">
   <mesh>
    <vertices>
`];
    const f = (x) => (Math.round(x * 1e5) / 1e5).toString();
    let chunk = [];
    for (let v = 0; v < p.length; v += 3) {
      chunk.push(`<vertex x="${f(p[v])}" y="${f(p[v + 1])}" z="${f(p[v + 2])}"/>`);
      if (chunk.length === 10000) { parts.push(chunk.join('\n') + '\n'); chunk = []; }
    }
    if (chunk.length) parts.push(chunk.join('\n') + '\n');
    parts.push('    </vertices>\n    <triangles>\n');
    chunk = [];
    for (let t = 0; t < ix.length; t += 3) {
      chunk.push(`<triangle v1="${ix[t]}" v2="${ix[t + 1]}" v3="${ix[t + 2]}"/>`);
      if (chunk.length === 10000) { parts.push(chunk.join('\n') + '\n'); chunk = []; }
    }
    if (chunk.length) parts.push(chunk.join('\n') + '\n');
    parts.push('    </triangles>\n   </mesh>\n  </object>\n </resources>\n</model>\n');
    return parts.join('');
  }

  function customGcodeXml(topZ, color) {
    return `<?xml version="1.0" encoding="utf-8"?>
<custom_gcodes_per_layer>
<plate>
<plate_info id="1"/>
<layer top_z="${topZ}" type="2" extruder="2" color="${color.toUpperCase()}" extra="" gcode="tool_change"/>
<mode value="MultiAsSingle"/>
</plate>
</custom_gcodes_per_layer>
`;
  }

  // Full Bambu project settings with the user's layer height and colours applied.
  // Initial layer = layer height so the swap lands exactly on a layer boundary.
  function projectSettings(template, opts) {
    const s = JSON.parse(JSON.stringify(template));
    s.layer_height = String(opts.layer);
    s.initial_layer_print_height = String(opts.layer);
    s.filament_colour = [opts.darkColor.toUpperCase(), opts.lightColor.toUpperCase()];
    return JSON.stringify(s, null, 4);
  }

  // ---------------------------------------------------------------------- ZIP

  const CRC_TABLE = (() => {
    const t = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
      let c = n;
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      t[n] = c >>> 0;
    }
    return t;
  })();

  function crc32(bytes) {
    let c = 0xffffffff;
    for (let i = 0; i < bytes.length; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  }

  async function deflateRaw(bytes) {
    if (typeof CompressionStream === 'undefined') return null;
    const stream = new Blob([bytes]).stream().pipeThrough(new CompressionStream('deflate-raw'));
    return new Uint8Array(await new Response(stream).arrayBuffer());
  }

  // files: [{name, data: string | Uint8Array}] -> Uint8Array of a .zip
  async function makeZip(files) {
    const enc = new TextEncoder();
    const chunks = [];
    const central = [];
    let offset = 0;
    for (const file of files) {
      const name = enc.encode(file.name);
      const raw = typeof file.data === 'string' ? enc.encode(file.data) : file.data;
      const crc = crc32(raw);
      const deflated = await deflateRaw(raw);
      const method = deflated ? 8 : 0;
      const body = deflated || raw;

      const local = new DataView(new ArrayBuffer(30));
      local.setUint32(0, 0x04034b50, true);
      local.setUint16(4, 20, true);
      local.setUint16(6, 0x0800, true); // UTF-8 names
      local.setUint16(8, method, true);
      local.setUint16(10, 0, true);
      local.setUint16(12, 0x21, true); // 1980-01-01
      local.setUint32(14, crc, true);
      local.setUint32(18, body.length, true);
      local.setUint32(22, raw.length, true);
      local.setUint16(26, name.length, true);
      local.setUint16(28, 0, true);
      chunks.push(new Uint8Array(local.buffer), name, body);

      const cd = new DataView(new ArrayBuffer(46));
      cd.setUint32(0, 0x02014b50, true);
      cd.setUint16(4, 20, true);
      cd.setUint16(6, 20, true);
      cd.setUint16(8, 0x0800, true);
      cd.setUint16(10, method, true);
      cd.setUint16(12, 0, true);
      cd.setUint16(14, 0x21, true);
      cd.setUint32(16, crc, true);
      cd.setUint32(20, body.length, true);
      cd.setUint32(24, raw.length, true);
      cd.setUint16(28, name.length, true);
      cd.setUint32(42, offset, true);
      central.push(new Uint8Array(cd.buffer), name);

      offset += 30 + name.length + body.length;
    }
    const cdSize = central.reduce((s, c) => s + c.length, 0);
    const end = new DataView(new ArrayBuffer(22));
    end.setUint32(0, 0x06054b50, true);
    end.setUint16(8, files.length, true);
    end.setUint16(10, files.length, true);
    end.setUint32(12, cdSize, true);
    end.setUint32(16, offset, true);
    const all = [...chunks, ...central, new Uint8Array(end.buffer)];
    const total = all.reduce((s, c) => s + c.length, 0);
    const out = new Uint8Array(total);
    let o = 0;
    for (const c of all) { out.set(c, o); o += c.length; }
    return out;
  }

  async function meshTo3mf(mesh, settingsTemplate, opts) {
    return makeZip([
      { name: '[Content_Types].xml', data: CONTENT_TYPES_XML },
      { name: '_rels/.rels', data: ROOT_RELS_XML },
      { name: '3D/3dmodel.model', data: mainModelXml() },
      { name: '3D/_rels/3dmodel.model.rels', data: MODEL_RELS_XML },
      { name: '3D/Objects/object_1.model', data: objectMeshXml(mesh) },
      { name: 'Metadata/model_settings.config', data: MODEL_SETTINGS_XML },
      { name: 'Metadata/project_settings.config', data: projectSettings(settingsTemplate, opts) },
      { name: 'Metadata/filament_sequence.json', data: FILAMENT_SEQUENCE_JSON },
      { name: 'Metadata/slice_info.config', data: SLICE_INFO_XML },
      { name: 'Metadata/custom_gcode_per_layer.xml', data: customGcodeXml(opts.base, opts.lightColor) },
    ]);
  }

  function swapLayer(base, layer) {
    return Math.max(1, pyRound(base / layer));
  }

  const api = {
    PX_PER_MM, HOLE_DIAMETER_MM, HOLE_FROM_EDGE_MM, DEFAULTS,
    HUE_BANDS, MIX_PRESETS, hueOf, mixGray, bandFor,
    CURVE_PRESETS, isIdentityCurve, curveLut,
    pyRound, deriveBinLayers, parseBinLayers, resolveBins,
    targetSize, fitSize, buildHeightmap, holeCenter, buildMesh,
    meshToStl, meshTo3mf, makeZip, crc32, swapLayer,
  };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.Plainterly = api;
})(typeof globalThis !== 'undefined' ? globalThis : this);
