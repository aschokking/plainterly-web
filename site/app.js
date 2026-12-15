/* plainterly web UI: wires controls to core.js and draws the previews. */
(function () {
  'use strict';
  const P = window.Plainterly;
  const $ = (sel) => document.querySelector(sel);
  const $$ = (sel) => Array.from(document.querySelectorAll(sel));

  const opts = { ...P.DEFAULTS };
  const ui = { view: 'print' };
  let source = null;      // { bitmap, w, h, name }
  let fitted = null;      // { key, rgb, cw, ch, tw, th, colorCanvas }
  let result = null;      // { hm, bins } for the current settings
  let pending = 0;

  const FIT_KEYS = new Set(['width', 'height', 'fit']);

  // Build the color mixer controls (before listeners attach to [data-key]).
  $('#mixSliders').innerHTML = P.HUE_BANDS.map((b) => `
    <label data-band="${b.key}">
      <span>${b.name}</span>
      <input type="range" class="mix" data-key="${b.key}" min="-100" max="100" step="5"
        style="--hue:${b.color}" aria-label="${b.name}: darker to lighter">
      <span class="val" data-out="${b.key}"></span>
    </label>`).join('');
  $('#mixPresets').innerHTML = P.MIX_PRESETS.map((p) =>
    `<button type="button" data-preset="${p.id}" title="${p.hint}">${p.name}</button>`).join('');

  $('#curvePresets').innerHTML = P.CURVE_PRESETS.map((p) =>
    `<button type="button" data-curve="${p.id}" title="${p.hint}">${p.name}</button>`).join('');
  const curveKey = (pts) => JSON.stringify(pts.map((p) => p.slice()).sort((a, b) => a[0] - b[0]));
  const currentCurvePreset = () => P.CURVE_PRESETS.find((p) => curveKey(p.points) === curveKey(opts.curve));

  const curveEditor = window.CurveEditor($('#curve'), {
    get: () => opts.curve,
    set: (pts) => { opts.curve = pts; syncControls(); schedule(); curveEditor.draw(); },
    readout: $('#curveReadout'),
  });

  // Output brightness (after the curve) -> CSS color of the tone it prints as.
  function toneAt(bins) {
    return (v) => {
      const L = bins.length;
      let u = (v - 0.5) * opts.contrast + 0.5;
      u = u < 0 ? 0 : u > 1 ? 1 : u;
      let q = Math.min(L - 1, Math.floor(u * L));
      if (opts.invert) q = L - 1 - q;
      const [r, g, b] = toneColor(bins[q]);
      return `rgb(${r},${g},${b})`;
    };
  }

  function currentPreset() {
    return P.MIX_PRESETS.find((p) => P.HUE_BANDS.every((b, i) => Number(opts[b.key]) === p.v[i]));
  }

  // ------------------------------------------------------------------ controls

  function syncControls() {
    for (const el of $$('[data-key]')) {
      const v = opts[el.dataset.key];
      if (el === document.activeElement && el.type !== 'range') continue; // don't fight the typist
      if (el.type === 'checkbox') el.checked = !!v;
      else el.value = v;
    }
    for (const seg of $$('[data-seg]')) {
      const cur = seg.dataset.seg === 'view' ? ui.view : opts[seg.dataset.seg];
      for (const b of seg.querySelectorAll('button')) b.setAttribute('aria-pressed', String(b.dataset.value === cur));
    }
    for (const out of $$('[data-out]')) {
      const k = out.dataset.out;
      const v = opts[k];
      out.textContent = k === 'levels' ? String(v)
        : k === 'autoContrast' ? `${v}%`
        : k.startsWith('mix') ? (v > 0 ? `+${v}` : String(v))
        : Number(v).toFixed(2);
    }
    const preset = currentPreset();
    for (const b of $$('[data-preset]')) b.setAttribute('aria-pressed', String(!!preset && b.dataset.preset === preset.id));
    $('#presetHint').textContent = preset ? preset.hint : 'Custom mix.';
    const cp = currentCurvePreset();
    for (const b of $$('[data-curve]')) b.setAttribute('aria-pressed', String(!!cp && b.dataset.curve === cp.id));
    const custom = String(opts.binLayers).trim() !== '';
    for (const k of ['levels', 'opacityMm', 'maxSaturation']) {
      const el = $(`[data-key="${k}"]`);
      el.disabled = custom;
      el.closest('label').style.opacity = custom ? 0.5 : 1;
    }
  }

  function onControl(el) {
    const k = el.dataset.key;
    let v;
    if (el.type === 'checkbox') v = el.checked;
    else if (el.type === 'number' || el.type === 'range') {
      v = parseFloat(el.value);
      if (!Number.isFinite(v)) return;
      if (el.min !== '' && v < parseFloat(el.min)) return;
      if (el.max !== '' && v > parseFloat(el.max)) return;
    } else v = el.value;
    opts[k] = v;
    if (FIT_KEYS.has(k)) fitted = null;
    syncControls();
    schedule();
  }

  for (const el of $$('[data-key]')) {
    el.addEventListener('input', () => onControl(el));
    el.addEventListener('change', () => onControl(el));
  }
  for (const seg of $$('[data-seg]')) {
    seg.addEventListener('click', (e) => {
      const b = e.target.closest('button');
      if (!b) return;
      if (seg.dataset.seg === 'view') { ui.view = b.dataset.value; syncControls(); render(); return; }
      opts[seg.dataset.seg] = b.dataset.value;
      if (FIT_KEYS.has(seg.dataset.seg)) fitted = null;
      syncControls();
      schedule();
    });
  }
  $('#mixPresets').addEventListener('click', (e) => {
    const b = e.target.closest('[data-preset]');
    if (!b) return;
    const p = P.MIX_PRESETS.find((x) => x.id === b.dataset.preset);
    P.HUE_BANDS.forEach((band, i) => { opts[band.key] = p.v[i]; });
    syncControls();
    schedule();
  });
  $('#curvePresets').addEventListener('click', (e) => {
    const b = e.target.closest('[data-curve]');
    if (!b) return;
    opts.curve = P.CURVE_PRESETS.find((x) => x.id === b.dataset.curve).points.map((p) => p.slice());
    syncControls();
    schedule();
    curveEditor.draw();
  });
  $('#curveSection').addEventListener('toggle', () => curveEditor.draw());
  $('#relief').addEventListener('change', render);
  $('#rotate').addEventListener('click', () => {
    [opts.width, opts.height] = [opts.height, opts.width];
    fitted = null;
    syncControls();
    schedule();
  });
  $('#reset').addEventListener('click', () => {
    Object.assign(opts, P.DEFAULTS);
    fitted = null;
    syncControls();
    schedule();
  });
  $('#calibrate').addEventListener('click', () => {
    Object.assign(opts, {
      fit: 'contain', binLayers: '0,1,2,3,4,5,6,7', contrast: 1, autoContrast: 0, blur: 0, invert: false,
      curve: P.DEFAULTS.curve,
    });
    syncControls();
    setSource(calibrationCanvas(), 'calibration');
  });

  // -------------------------------------------------------------- loading images

  async function loadFile(file) {
    if (!file) return;
    try {
      let bitmap;
      try {
        bitmap = await createImageBitmap(file, { imageOrientation: 'from-image' });
      } catch (_) {
        bitmap = await createImageBitmap(file);
      }
      setSource(bitmap, file.name.replace(/\.[^.]+$/, '') || 'bookmark');
    } catch (err) {
      showError(`Couldn't read that file as a picture. Try a JPG or PNG. (${err.message || err})`);
    }
  }

  function setSource(bitmap, name) {
    source = { bitmap, w: bitmap.width, h: bitmap.height, name };
    fitted = null;
    schedule();
  }

  const drop = $('#drop');
  $('#file').addEventListener('change', (e) => loadFile(e.target.files[0]));
  drop.addEventListener('dragover', (e) => { e.preventDefault(); drop.classList.add('over'); });
  drop.addEventListener('dragleave', () => drop.classList.remove('over'));
  drop.addEventListener('drop', (e) => {
    e.preventDefault();
    drop.classList.remove('over');
    loadFile(e.dataTransfer.files[0]);
  });
  // Let people drop anywhere on the page, too.
  window.addEventListener('dragover', (e) => e.preventDefault());
  window.addEventListener('drop', (e) => { e.preventDefault(); if (e.dataTransfer.files[0]) loadFile(e.dataTransfer.files[0]); });
  window.addEventListener('paste', (e) => {
    const item = Array.from(e.clipboardData.items).find((i) => i.type.startsWith('image/'));
    if (item) loadFile(item.getAsFile());
  });
  $('[data-sample="mountains"]').addEventListener('click', () => {
    const portrait = opts.height >= opts.width;
    setSource(sampleCanvas(portrait), 'mountains');
  });

  function sampleCanvas(portrait) {
    const W = portrait ? 500 : 1500, H = portrait ? 1500 : 500;
    const c = document.createElement('canvas');
    c.width = W; c.height = H;
    const g = c.getContext('2d');
    const sky = g.createLinearGradient(0, 0, 0, H);
    sky.addColorStop(0, '#0d1a33'); sky.addColorStop(0.55, '#5f7fa8'); sky.addColorStop(1, '#f2d7a8');
    g.fillStyle = sky; g.fillRect(0, 0, W, H);
    const S = Math.min(W, H);
    const sx = W * (portrait ? 0.62 : 0.7), sy = H * (portrait ? 0.38 : 0.35);
    const sun = g.createRadialGradient(sx, sy, 0, sx, sy, S * 0.45);
    sun.addColorStop(0, 'rgba(255,250,235,1)'); sun.addColorStop(0.25, 'rgba(255,240,200,.9)'); sun.addColorStop(1, 'rgba(255,240,200,0)');
    g.fillStyle = sun; g.fillRect(0, 0, W, H);
    // Stars
    let seed = 7;
    const rnd = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);
    g.fillStyle = '#fff';
    for (let i = 0; i < 60; i++) {
      const x = rnd() * W, y = rnd() * H * 0.25;
      g.beginPath(); g.arc(x, y, S * 0.004 * (0.5 + rnd()), 0, Math.PI * 2); g.fill();
    }
    // Mountain ridges, far (light) to near (dark)
    const ridges = [
      { base: 0.58, amp: 0.10, col: '#9aa9bd' },
      { base: 0.68, amp: 0.09, col: '#6c7a8f' },
      { base: 0.79, amp: 0.07, col: '#3c4656' },
      { base: 0.90, amp: 0.05, col: '#171b22' },
    ];
    for (const [ri, r] of ridges.entries()) {
      g.beginPath(); g.moveTo(0, H);
      const along = portrait ? W : W;
      for (let x = 0; x <= along; x += 4) {
        const t = x / along;
        const y = H * (r.base - r.amp * (0.6 * Math.sin(t * 7 + ri * 2.1) + 0.3 * Math.sin(t * 17 + ri) + 0.25 * Math.abs(Math.sin(t * 3.3 + ri * 5))));
        g.lineTo(x, y);
      }
      g.lineTo(W, H); g.closePath();
      g.fillStyle = r.col; g.fill();
    }
    return c;
  }

  // Eight equal bands, sized to the bookmark so every band gets the same area.
  function calibrationCanvas() {
    const portrait = opts.height >= opts.width;
    const c = document.createElement('canvas');
    c.width = Math.round(opts.width * 4); c.height = Math.round(opts.height * 4);
    const g = c.getContext('2d');
    const along = portrait ? c.height : c.width;
    for (let i = 0; i < 8; i++) {
      const v = Math.round(((i + 0.5) / 8) * 255);
      g.fillStyle = `rgb(${v},${v},${v})`;
      // Dark at the far end, lightest toward the hole end.
      const a = Math.round((i * along) / 8), b = Math.round(((i + 1) * along) / 8);
      if (portrait) g.fillRect(0, c.height - b, c.width, b - a);
      else g.fillRect(a, 0, b - a, c.height);
    }
    return c;
  }

  // --------------------------------------------------------------- processing

  function schedule() {
    if (pending) return;
    pending = requestAnimationFrame(() => { pending = 0; update(); });
  }

  // Area-averaging downscale: halve repeatedly, then one final smooth draw.
  function scaleTo(src, sw, sh, dw, dh) {
    let cur = src, cw = sw, ch = sh;
    while (cw / 2 >= dw && ch / 2 >= dh) {
      const nw = Math.round(cw / 2), nh = Math.round(ch / 2);
      const c = document.createElement('canvas');
      c.width = nw; c.height = nh;
      const g = c.getContext('2d');
      g.imageSmoothingEnabled = true; g.imageSmoothingQuality = 'high';
      g.drawImage(cur, 0, 0, cw, ch, 0, 0, nw, nh);
      cur = c; cw = nw; ch = nh;
    }
    const out = document.createElement('canvas');
    out.width = dw; out.height = dh;
    const g = out.getContext('2d');
    g.fillStyle = '#fff'; g.fillRect(0, 0, dw, dh); // transparent areas read as white
    g.imageSmoothingEnabled = true; g.imageSmoothingQuality = 'high';
    g.drawImage(cur, 0, 0, cw, ch, 0, 0, dw, dh);
    return out;
  }

  function fitSource() {
    const { w: tw, h: th } = P.targetSize(opts.width, opts.height);
    const key = `${tw}x${th}:${opts.fit}`;
    if (fitted && fitted.key === key) return fitted;
    const { w: nw, h: nh } = P.fitSize(source.w, source.h, tw, th, opts.fit);
    const scaled = scaleTo(source.bitmap, source.w, source.h, nw, nh);
    let colorCanvas = scaled, cw = nw, ch = nh;
    if (opts.fit === 'cover') {
      const left = Math.floor((nw - tw) / 2), top = Math.floor((nh - th) / 2);
      colorCanvas = document.createElement('canvas');
      colorCanvas.width = tw; colorCanvas.height = th;
      colorCanvas.getContext('2d').drawImage(scaled, left, top, tw, th, 0, 0, tw, th);
      cw = tw; ch = th;
    }
    const data = colorCanvas.getContext('2d').getImageData(0, 0, cw, ch).data;
    // Keep color: the mixer turns it into gray on every update.
    const rgb = new Float32Array(cw * ch * 3);
    for (let i = 0; i < cw * ch; i++) {
      rgb[i * 3] = data[i * 4] / 255; rgb[i * 3 + 1] = data[i * 4 + 1] / 255; rgb[i * 3 + 2] = data[i * 4 + 2] / 255;
    }
    fitted = { key, rgb, cw, ch, tw, th, colorCanvas };
    return fitted;
  }

  function update() {
    hideMessages();
    let bins;
    try {
      bins = P.resolveBins(opts);
    } catch (err) {
      result = null;
      showError(err.message);
      setDownloads(false);
      return;
    }
    if (!source) { result = null; updateInfo(bins); render(); curveEditor.draw(null, toneAt(bins)); return; }
    const f = fitSource();
    const gray = P.mixGray(f.rgb, f.cw * f.ch, opts);
    const hm = P.buildHeightmap(gray, f.cw, f.ch, f.tw, f.th, bins, opts);
    result = { hm, bins, gray };
    updateInfo(bins);
    curveEditor.draw(hm.hist, toneAt(bins));
    render();
    setDownloads(true);
  }

  // ---------------------------------------------------------------- rendering

  function hexToRgb(hex) {
    const n = parseInt(hex.slice(1), 16);
    return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
  }

  // Beer-Lambert: how much of the light filament's color shows over the dark base.
  function coverage(layers) {
    return 1 - Math.exp(-(layers * opts.layer) / opts.opacityMm);
  }

  function toneColor(layers) {
    const d = hexToRgb(opts.darkColor), l = hexToRgb(opts.lightColor);
    const t = coverage(layers);
    return d.map((dc, i) => Math.round(dc + (l[i] - dc) * t));
  }

  function render() {
    const canvas = $('#view');
    const has = !!result;
    canvas.hidden = !has;
    $('#empty').hidden = has;
    $('#reliefToggle').hidden = !has || ui.view !== 'print';
    canvas.classList.toggle('pickable', has);
    if (!has) return;
    const { hm, bins } = result;
    const W = hm.w, H = hm.h;
    if (ui.view === 'heightmap') {
      canvas.width = W; canvas.height = H;
      const img = new ImageData(W, H);
      for (let i = 0; i < W * H; i++) {
        const v = hm.gray[i];
        img.data[i * 4] = img.data[i * 4 + 1] = img.data[i * 4 + 2] = v;
        img.data[i * 4 + 3] = 255;
      }
      canvas.getContext('2d').putImageData(img, 0, 0);
      cutHole(canvas);
      canvas.style.imageRendering = 'pixelated';
    } else if (ui.view === 'gray') {
      // The picture after the color mix, before contrast and posterizing.
      canvas.width = W; canvas.height = H;
      const img = new ImageData(W, H);
      const ox = Math.floor((W - fitted.cw) / 2), oy = Math.floor((H - fitted.ch) / 2);
      for (let i = 0; i < W * H; i++) img.data[i * 4 + 3] = 255;
      for (let y = 0; y < fitted.ch; y++) {
        for (let x = 0; x < fitted.cw; x++) {
          const v = Math.round(result.gray[y * fitted.cw + x] * 255);
          const o = ((y + oy) * W + x + ox) * 4;
          img.data[o] = img.data[o + 1] = img.data[o + 2] = v;
        }
      }
      canvas.getContext('2d').putImageData(img, 0, 0);
      cutHole(canvas);
      canvas.style.imageRendering = 'auto';
    } else if (ui.view === 'original') {
      canvas.width = W; canvas.height = H;
      const g = canvas.getContext('2d');
      g.fillStyle = '#000'; g.fillRect(0, 0, W, H);
      g.drawImage(fitted.colorCanvas, Math.floor((W - fitted.cw) / 2), Math.floor((H - fitted.ch) / 2));
      cutHole(canvas);
      canvas.style.imageRendering = 'auto';
    } else {
      renderPrint(canvas, hm, bins);
      canvas.style.imageRendering = 'auto';
    }
    // Display at a consistent physical scale so width/height changes are visible.
    // Leave room for the view tabs, padding and relief toggle so the pinned viewer fits.
    const maxH = Math.max(240, Math.min(window.innerHeight - 230, 760));
    const scale = Math.min(maxH / opts.height, 680 / opts.width);
    canvas.style.width = `${Math.round(opts.width * scale)}px`;
    canvas.style.height = 'auto'; // canvas pixels already have the bookmark's aspect
  }

  function renderPrint(canvas, hm, bins) {
    const W = hm.w, H = hm.h;
    const S = Math.max(1, Math.min(4, Math.floor(Math.sqrt(1.6e6 / (W * H)))));
    const CW = W * S, CH = H * S;
    canvas.width = CW; canvas.height = CH;

    // Per-pixel tone colour and light-layer thickness (mm).
    const colors = bins.map(toneColor);
    const thick = new Float32Array(W * H);
    for (let i = 0; i < W * H; i++) thick[i] = bins[hm.level[i]] * opts.layer;

    // Relief shading from the surface slope (light from top-left).
    const relief = $('#relief').checked;
    const shade = new Float32Array(W * H).fill(1);
    if (relief) {
      const px = 1 / P.PX_PER_MM, E = 1.2;
      const L = [-0.5, 0.5, 0.7];
      const ll = Math.hypot(...L);
      const lx = L[0] / ll, ly = L[1] / ll, lz = L[2] / ll;
      for (let y = 0; y < H; y++) {
        for (let x = 0; x < W; x++) {
          const xl = thick[y * W + Math.max(0, x - 1)], xr = thick[y * W + Math.min(W - 1, x + 1)];
          const yu = thick[Math.max(0, y - 1) * W + x], yd = thick[Math.min(H - 1, y + 1) * W + x];
          const gx = ((xr - xl) / (2 * px)) * E;
          const gy = ((yu - yd) / (2 * px)) * E; // image rows run downward; +y is up
          const nl = Math.hypot(gx, gy, 1);
          const dot = (-gx * lx - gy * ly + lz) / nl;
          shade[y * W + x] = Math.min(1.35, Math.max(0.55, 1 + 0.9 * (dot - lz)));
        }
      }
    }

    // Upsample with bilinear interpolation, like the printed slopes between tones.
    const rgb = new Float32Array(W * H * 3);
    for (let i = 0; i < W * H; i++) {
      const c = colors[hm.level[i]];
      rgb[i * 3] = c[0] * shade[i]; rgb[i * 3 + 1] = c[1] * shade[i]; rgb[i * 3 + 2] = c[2] * shade[i];
    }
    const img = new ImageData(CW, CH);
    const out = img.data;
    for (let Y = 0; Y < CH; Y++) {
      let fy = (Y + 0.5) / S - 0.5;
      fy = fy < 0 ? 0 : fy > H - 1 ? H - 1 : fy;
      const y0 = Math.min(H - 2, Math.floor(fy)), ty = fy - y0;
      for (let X = 0; X < CW; X++) {
        let fx = (X + 0.5) / S - 0.5;
        fx = fx < 0 ? 0 : fx > W - 1 ? W - 1 : fx;
        const x0 = Math.min(W - 2, Math.floor(fx)), tx = fx - x0;
        const a = (y0 * W + x0) * 3, b = a + 3, c = a + W * 3, d = c + 3;
        const o = (Y * CW + X) * 4;
        for (let k = 0; k < 3; k++) {
          out[o + k] = (rgb[a + k] * (1 - tx) + rgb[b + k] * tx) * (1 - ty) + (rgb[c + k] * (1 - tx) + rgb[d + k] * tx) * ty;
        }
        out[o + 3] = 255;
      }
    }
    canvas.getContext('2d').putImageData(img, 0, 0);
    cutHole(canvas);
  }

  function cutHole(canvas) {
    if (!opts.hole) return;
    const c = P.holeCenter(opts.width, opts.height);
    const sx = canvas.width / opts.width, sy = canvas.height / opts.height;
    const g = canvas.getContext('2d');
    g.save();
    g.globalCompositeOperation = 'destination-out';
    g.beginPath();
    g.ellipse((c.x + opts.width / 2) * sx, (opts.height / 2 - c.y) * sy,
      (P.HOLE_DIAMETER_MM / 2) * sx, (P.HOLE_DIAMETER_MM / 2) * sy, 0, 0, Math.PI * 2);
    g.fill();
    g.restore();
  }

  // ------------------------------------------------------------- info panels

  function updateInfo(bins) {
    const swap = P.swapLayer(opts.base, opts.layer);
    const maxZ = opts.base + bins[bins.length - 1] * opts.layer;
    $('#swapZ').textContent = `${opts.base} mm`;
    $('#swapLayer').textContent = swap;
    $('#swapLayer2').textContent = swap;
    $('#layerHint').textContent = `${opts.layer} mm`;

    const facts = [
      ['Size', `${opts.width} × ${opts.height} mm`],
      ['Thickness', `${opts.base} mm base, up to ${maxZ.toFixed(2)} mm`],
      ['Color change', `layer ${swap} (z = ${opts.base} mm)`],
      ['Layer counts', bins.join(', ')],
    ];
    $('#facts').innerHTML = facts.map(([k, v]) => `<dt>${k}</dt><dd>${v}</dd>`).join('');

    const total = result ? result.hm.w * result.hm.h : 0;
    $('#legend').innerHTML = bins.slice().reverse().map((b, ri) => {
      const i = bins.length - 1 - ri;
      const [r, g, bl] = toneColor(b);
      const pct = total ? (100 * result.hm.counts[i]) / total : 0;
      const what = b === 0 ? 'bare base, no light layers' : `${b} light layer${b === 1 ? '' : 's'} · ${(b * opts.layer).toFixed(2)} mm`;
      return `<div class="lv"><span class="sw" style="background:rgb(${r},${g},${bl})"></span>
        <span>${what}<div class="bar"><i style="width:${pct.toFixed(1)}%"></i></div></span>
        <span class="pct">${total ? pct.toFixed(0) + '%' : ''}</span></div>`;
    }).join('');
  }

  function showError(msg) { const e = $('#error'); e.textContent = msg; e.hidden = false; }
  function showWarn(msg) { const e = $('#warn'); e.textContent = msg; e.hidden = false; }
  function hideMessages() { $('#error').hidden = true; $('#warn').hidden = true; }

  // ---------------------------------------------------------------- downloads

  function setDownloads(on) {
    for (const id of ['#dl3mf', '#dlstl', '#dlpng']) $(id).disabled = !on;
  }

  function save(blob, filename) {
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 10000);
  }

  function baseName() {
    const n = (source && source.name ? source.name : 'bookmark').replace(/[^\w\-]+/g, '_');
    return n === 'bookmark' ? n : `${n}-bookmark`;
  }

  async function withBusy(btn, label, fn) {
    const old = btn.textContent;
    btn.disabled = true;
    btn.textContent = label;
    await new Promise((r) => setTimeout(r, 30)); // let the label paint
    try { await fn(); } catch (err) { showError(`Something went wrong: ${err.message || err}`); }
    finally { btn.textContent = old; btn.disabled = !result; }
  }

  function buildMesh() {
    const mesh = P.buildMesh(result.hm, result.bins, opts);
    if (mesh.holeSkipped) showWarn('The tassel hole didn\'t fit on a bookmark this small, so it was left out.');
    return mesh;
  }

  $('#dl3mf').addEventListener('click', (e) => withBusy(e.currentTarget, 'Building…', async () => {
    const mesh = buildMesh();
    const bytes = await P.meshTo3mf(mesh, window.PLAINTERLY_PROJECT_SETTINGS, opts);
    save(new Blob([bytes], { type: 'model/3mf' }), `${baseName()}.3mf`);
  }));
  $('#dlstl').addEventListener('click', (e) => withBusy(e.currentTarget, 'Building…', async () => {
    save(new Blob([P.meshToStl(buildMesh())], { type: 'model/stl' }), `${baseName()}.stl`);
  }));
  $('#dlpng').addEventListener('click', (e) => withBusy(e.currentTarget, 'Saving…', async () => {
    const { hm } = result;
    const c = document.createElement('canvas');
    c.width = hm.w; c.height = hm.h;
    const img = new ImageData(hm.w, hm.h);
    for (let i = 0; i < hm.w * hm.h; i++) {
      img.data[i * 4] = img.data[i * 4 + 1] = img.data[i * 4 + 2] = hm.gray[i];
      img.data[i * 4 + 3] = 255;
    }
    c.getContext('2d').putImageData(img, 0, 0);
    const blob = await new Promise((r) => c.toBlob(r, 'image/png'));
    save(blob, `${baseName()}-heightmap.png`);
  }));

  // Click the picture to find which mixer slider controls that color.
  $('#view').addEventListener('click', (e) => {
    if (!result || !fitted) return;
    const rect = e.currentTarget.getBoundingClientRect();
    const tx = Math.floor(((e.clientX - rect.left) / rect.width) * fitted.tw);
    const ty = Math.floor(((e.clientY - rect.top) / rect.height) * fitted.th);
    const x = tx - Math.floor((fitted.tw - fitted.cw) / 2), y = ty - Math.floor((fitted.th - fitted.ch) / 2);
    if (x < 0 || y < 0 || x >= fitted.cw || y >= fitted.ch) return;
    const i = (y * fitted.cw + x) * 3;
    const [r, g, b] = [fitted.rgb[i], fitted.rgb[i + 1], fitted.rgb[i + 2]];
    const band = P.bandFor(r, g, b);
    const css = `rgb(${Math.round(r * 255)},${Math.round(g * 255)},${Math.round(b * 255)})`;
    const picked = $('#picked');
    picked.hidden = false;
    $('#mixSection').open = true;
    if (!band) {
      picked.innerHTML = `<span class="sw" style="background:${css}"></span>
        <span>That spot is nearly gray, so the color sliders barely affect it. Try Contrast or Invert instead.</span>`;
      return;
    }
    picked.innerHTML = `<span class="sw" style="background:${css}"></span>
      <span>That color is in <b>${band.name}</b>. Slide left to make it darker, right for lighter.</span>`;
    const row = $(`[data-band="${band.key}"]`);
    row.classList.remove('flash');
    void row.offsetWidth; // restart the animation
    row.classList.add('flash');
    row.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
    row.querySelector('input').focus({ preventScroll: true });
  });

  window.addEventListener('resize', () => { if (result) render(); curveEditor.draw(); });

  syncControls();
  update();
})();
