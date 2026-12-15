// Sanity tests for site/core.js. Run: node test/test_core.js
'use strict';
const assert = require('assert');
const P = require('../site/core.js');

// Bins match the Python CLI defaults documented in CLAUDE.md.
assert.deepStrictEqual(P.deriveBinLayers(6, 0.30, 0.88, 0.08), [0, 1, 2, 3, 5, 8]);
assert.throws(() => P.deriveBinLayers(8, 0.30, 0.5, 0.2));
assert.deepStrictEqual(P.parseBinLayers('0, 1,2,4'), [0, 1, 2, 4]);
assert.throws(() => P.parseBinLayers('1,2'));
assert.strictEqual(P.swapLayer(0.8, 0.08), 10);

// Color mixer.
{
  const px = (r, g, b) => new Float32Array([r, g, b]);
  const luma = (r, g, b) => 0.299 * r + 0.587 * g + 0.114 * b;
  const natural = { ...P.DEFAULTS };
  const presetOpts = (id) => {
    const p = P.MIX_PRESETS.find((x) => x.id === id);
    const o = { ...P.DEFAULTS };
    P.HUE_BANDS.forEach((b, i) => { o[b.key] = p.v[i]; });
    return o;
  };
  const orange = [0.85, 0.5, 0.2];
  // Default mix is plain luma.
  assert(Math.abs(P.mixGray(px(...orange), 1, natural)[0] - luma(...orange)) < 1e-6);
  // Grays are untouched by any mix.
  assert(Math.abs(P.mixGray(px(0.4, 0.4, 0.4), 1, presetOpts('blue'))[0] - 0.4) < 1e-6);
  // Blue filter darkens an orange cat; red filter lightens it.
  assert(P.mixGray(px(...orange), 1, presetOpts('blue'))[0] < luma(...orange) - 0.2);
  assert(P.mixGray(px(...orange), 1, presetOpts('red'))[0] > luma(...orange) + 0.15);
  // A single slider only affects nearby hues.
  const o = { ...P.DEFAULTS, mixOrange: -100 };
  assert(P.mixGray(px(...orange), 1, o)[0] < luma(...orange) - 0.3);
  assert(Math.abs(P.mixGray(px(0.2, 0.3, 0.9), 1, o)[0] - luma(0.2, 0.3, 0.9)) < 1e-6);
  // Output stays in range.
  assert.strictEqual(P.mixGray(px(1, 0.6, 0), 1, { ...P.DEFAULTS, mixOrange: 100 })[0], 1);
  // Picking a color finds its family.
  assert.strictEqual(P.bandFor(...orange).key, 'mixOrange');
  assert.strictEqual(P.bandFor(0.1, 0.2, 0.8).key, 'mixBlue');
  assert.strictEqual(P.bandFor(0.5, 0.5, 0.52), null);
  assert.strictEqual(P.MIX_PRESETS.every((p) => p.v.length === P.HUE_BANDS.length), true);
  console.log('ok color mixer');
}

// Tone curve.
{
  const id = P.curveLut([[0, 0], [1, 1]], 101);
  assert(id.every((v, i) => Math.abs(v - i / 100) < 1e-6), 'identity curve');
  assert(P.isIdentityCurve(P.DEFAULTS.curve));
  const more = P.CURVE_PRESETS.find((p) => p.id === 'more').points;
  const s = P.curveLut(more, 101);
  assert(s[25] < 0.2 && s[75] > 0.8, 'S-curve darkens darks, lightens lights');
  assert(Math.abs(s[0]) < 1e-6 && Math.abs(s[100] - 1) < 1e-6, 'endpoints kept');
  for (const p of P.CURVE_PRESETS) {
    const lut = P.curveLut(p.points, 256);
    for (let i = 1; i < lut.length; i++) assert(lut[i] >= lut[i - 1] - 1e-6, `${p.id} is monotone`);
  }
  // Passes through its control points, and never overshoots them.
  const pts = [[0, 0], [0.3, 0.6], [0.4, 0.62], [1, 1]];
  const lut = P.curveLut(pts, 1001);
  assert(Math.abs(lut[300] - 0.6) < 1e-3 && Math.abs(lut[400] - 0.62) < 1e-3);
  for (let i = 300; i <= 400; i++) assert(lut[i] >= 0.6 - 1e-6 && lut[i] <= 0.62 + 1e-6, 'no overshoot');
  // Unsorted input and moved endpoints are handled.
  const lifted = P.curveLut([[1, 0.9], [0, 0.2]], 11);
  assert(Math.abs(lifted[0] - 0.2) < 1e-6 && Math.abs(lifted[10] - 0.9) < 1e-6);

  // In the pipeline: applies to content, not the dark letterbox.
  const opts = { ...P.DEFAULTS, autoContrast: 0, blur: 0, contrast: 1, curve: [[0, 0.5], [1, 1]] };
  const bins = P.resolveBins(opts);
  const content = new Float32Array(4 * 2).fill(0); // black picture, 4x2, letterboxed into 4x6
  const hm = P.buildHeightmap(content, 4, 2, 4, 6, bins, opts);
  assert.strictEqual(hm.level[0], 0, 'letterbox stays level 0');
  assert(hm.level[2 * 4] > 0, 'black content lifted by the curve');
  assert.strictEqual(hm.hist.reduce((a, b) => a + b), 8, 'histogram counts content pixels');
  console.log('ok tone curve');
}

function checkClosed(mesh, label) {
  const { positions: p, indices: ix } = mesh;
  // Every directed edge appears once and its reverse once -> closed + consistently wound.
  const edges = new Map();
  const nv = p.length / 3;
  const key = (a, b) => a * nv + b;
  for (let t = 0; t < ix.length; t += 3) {
    for (let e = 0; e < 3; e++) {
      const a = ix[t + e], b = ix[t + ((e + 1) % 3)];
      assert.notStrictEqual(a, b, `${label}: degenerate triangle`);
      const k = key(a, b);
      assert(!edges.has(k), `${label}: directed edge ${a}->${b} used twice`);
      edges.set(k, true);
    }
  }
  for (const k of edges.keys()) {
    const a = Math.floor(k / nv), b = k % nv;
    assert(edges.has(key(b, a)), `${label}: open edge ${a}->${b}`);
  }
  // Signed volume must be positive (outward normals).
  let vol = 0;
  for (let t = 0; t < ix.length; t += 3) {
    const a = ix[t] * 3, b = ix[t + 1] * 3, c = ix[t + 2] * 3;
    vol += (p[a] * (p[b + 1] * p[c + 2] - p[b + 2] * p[c + 1])
          - p[a + 1] * (p[b] * p[c + 2] - p[b + 2] * p[c])
          + p[a + 2] * (p[b] * p[c + 1] - p[b + 1] * p[c])) / 6;
  }
  assert(vol > 0, `${label}: negative volume`);
  return vol;
}

function run(widthMm, heightMm, hole) {
  const opts = { ...P.DEFAULTS, width: widthMm, height: heightMm, hole };
  const bins = P.resolveBins(opts);
  const { w, h } = P.targetSize(widthMm, heightMm);
  const content = new Float32Array(w * h);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    content[y * w + x] = 0.5 + 0.5 * Math.sin(x / 7) * Math.cos(y / 11);
  }
  const hm = P.buildHeightmap(content, w, h, w, h, bins, opts);
  const mesh = P.buildMesh(hm, bins, opts);
  const label = `${widthMm}x${heightMm} hole=${hole}`;
  assert(!mesh.holeSkipped, `${label}: hole skipped`);
  const vol = checkClosed(mesh, label);
  // Volume sits between base-only and full-height slabs (minus the hole).
  const area = widthMm * heightMm - (hole ? Math.PI * 4 : 0);
  assert(vol > area * opts.base * 0.99, `${label}: volume too small`);
  assert(vol < area * (opts.base + bins.at(-1) * opts.layer), `${label}: volume too large`);
  const zs = mesh.positions.filter((_, i) => i % 3 === 2);
  assert.strictEqual(zs.reduce((a, b) => Math.min(a, b)), 0);
  assert(Math.abs(zs.reduce((a, b) => Math.max(a, b)) - (opts.base + bins.at(-1) * opts.layer)) < 1e-5);
  console.log(`ok ${label}: ${mesh.indices.length / 3} triangles, volume ${vol.toFixed(1)} mm^3`);
}

run(50, 150, true);
run(50, 150, false);
run(150, 50, true);
run(23, 61, true);

(async () => {
  const zip = await P.makeZip([{ name: 'a.txt', data: 'hello hello hello' }]);
  assert.strictEqual(zip[0], 0x50);
  require('fs').writeFileSync(process.argv[2] || '/dev/null', zip);
  console.log('all tests passed');
})();
