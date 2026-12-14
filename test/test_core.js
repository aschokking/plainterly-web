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
