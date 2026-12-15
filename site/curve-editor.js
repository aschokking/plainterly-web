/*
 * Lightroom-style point curve editor on a <canvas>.
 *   - click empty space to add a point, drag points to bend the curve
 *   - double-click (or right-click) a point to remove it; end points only move up/down
 *   - arrow keys nudge the selected point
 * Draws the image histogram behind the curve and a strip on the left showing which
 * printed tone each output brightness lands in.
 */
(function (root) {
  'use strict';
  const P = root.Plainterly;

  const PAD = 10, STRIP = 12, GAP = 6, HIT = 12, MAX_POINTS = 12, MIN_DX = 0.02;

  function CurveEditor(canvas, { get, set, readout }) {
    let drawn = { hist: null, toneAt: null };
    let drag = -1, selected = -1, hover = null;

    function geom() {
      const r = canvas.getBoundingClientRect();
      const x0 = PAD + STRIP + GAP;
      return { r, x0, y0: PAD, pw: r.width - x0 - PAD, ph: r.height - 2 * PAD };
    }
    const toPx = ([x, y], g) => [g.x0 + x * g.pw, g.y0 + (1 - y) * g.ph];
    const clamp = (v) => Math.min(1, Math.max(0, v));
    function fromEvent(e, g) {
      const px = e.clientX - g.r.left, py = e.clientY - g.r.top;
      return { px, py, x: clamp((px - g.x0) / g.pw), y: clamp(1 - (py - g.y0) / g.ph) };
    }
    function nearest(pts, px, py, g) {
      let best = -1, bestD = HIT;
      pts.forEach((p, i) => {
        const [qx, qy] = toPx(p, g);
        const d = Math.hypot(qx - px, qy - py);
        if (d <= bestD) { bestD = d; best = i; }
      });
      return best;
    }
    const sorted = () => get().map((p) => p.slice()).sort((a, b) => a[0] - b[0]);

    function moveTo(pts, i, x, y) {
      const isEnd = i === 0 || i === pts.length - 1;
      if (!isEnd) x = Math.min(pts[i + 1][0] - MIN_DX, Math.max(pts[i - 1][0] + MIN_DX, x));
      else x = pts[i][0];
      pts[i] = [Math.round(x * 1000) / 1000, Math.round(clamp(y) * 1000) / 1000];
    }

    function remove(i) {
      const pts = sorted();
      if (i <= 0 || i >= pts.length - 1) return;
      pts.splice(i, 1);
      selected = -1;
      set(pts);
    }

    canvas.addEventListener('pointerdown', (e) => {
      if (e.button !== 0) return;
      const g = geom();
      const { px, py, x, y } = fromEvent(e, g);
      const pts = sorted();
      let i = nearest(pts, px, py, g);
      if (i < 0) {
        if (pts.length >= MAX_POINTS) return;
        if (pts.some((p) => Math.abs(p[0] - x) < MIN_DX)) return;
        pts.push([x, y]);
        pts.sort((a, b) => a[0] - b[0]);
        i = pts.findIndex((p) => p[0] === x);
        moveTo(pts, i, x, y);
        set(pts);
      }
      drag = selected = i;
      canvas.setPointerCapture(e.pointerId);
      canvas.focus({ preventScroll: true });
      e.preventDefault();
      draw();
    });
    canvas.addEventListener('pointermove', (e) => {
      const g = geom();
      const { x, y } = fromEvent(e, g);
      hover = { x, y };
      if (drag >= 0) {
        const pts = sorted();
        moveTo(pts, drag, x, y);
        set(pts);
        hover = { x: pts[drag][0], y: pts[drag][1] };
      }
      draw();
    });
    const endDrag = () => { drag = -1; draw(); };
    canvas.addEventListener('pointerup', endDrag);
    canvas.addEventListener('pointercancel', endDrag);
    canvas.addEventListener('pointerleave', () => { if (drag < 0) { hover = null; draw(); } });
    canvas.addEventListener('dblclick', (e) => {
      const g = geom();
      const { px, py } = fromEvent(e, g);
      remove(nearest(sorted(), px, py, g));
    });
    canvas.addEventListener('contextmenu', (e) => {
      const g = geom();
      const { px, py } = fromEvent(e, g);
      const i = nearest(sorted(), px, py, g);
      if (i > 0) { e.preventDefault(); remove(i); }
    });
    canvas.addEventListener('keydown', (e) => {
      const pts = sorted();
      if (selected < 0 || selected >= pts.length) return;
      const step = e.shiftKey ? 0.05 : 0.01;
      const [x, y] = pts[selected];
      const moves = { ArrowUp: [0, step], ArrowDown: [0, -step], ArrowLeft: [-step, 0], ArrowRight: [step, 0] };
      if (moves[e.key]) {
        moveTo(pts, selected, x + moves[e.key][0], y + moves[e.key][1]);
        hover = { x: pts[selected][0], y: pts[selected][1] };
        set(pts);
        e.preventDefault();
      } else if (e.key === 'Delete' || e.key === 'Backspace') {
        remove(selected);
        e.preventDefault();
      } else if (e.key === 'Tab' && !e.shiftKey && selected < pts.length - 1) {
        selected++; e.preventDefault(); draw();
      } else if (e.key === 'Tab' && e.shiftKey && selected > 0) {
        selected--; e.preventDefault(); draw();
      }
    });
    canvas.addEventListener('focus', () => { if (selected < 0) { selected = 0; draw(); } });

    function draw(hist, toneAt) {
      if (hist !== undefined) drawn = { hist, toneAt };
      const g = geom();
      if (g.r.width < 20) return; // hidden (collapsed section)
      const dpr = root.devicePixelRatio || 1;
      canvas.width = Math.round(g.r.width * dpr);
      canvas.height = Math.round(g.r.height * dpr);
      const c = canvas.getContext('2d');
      c.setTransform(dpr, 0, 0, dpr, 0, 0);
      c.clearRect(0, 0, g.r.width, g.r.height);

      // Plot background + quarter grid.
      c.fillStyle = '#fff';
      c.fillRect(g.x0, g.y0, g.pw, g.ph);
      c.strokeStyle = '#ece6da';
      c.lineWidth = 1;
      for (let q = 1; q < 4; q++) {
        const x = Math.round(g.x0 + (q * g.pw) / 4) + 0.5, y = Math.round(g.y0 + (q * g.ph) / 4) + 0.5;
        c.beginPath(); c.moveTo(x, g.y0); c.lineTo(x, g.y0 + g.ph); c.stroke();
        c.beginPath(); c.moveTo(g.x0, y); c.lineTo(g.x0 + g.pw, y); c.stroke();
      }

      // Histogram of the input picture.
      const h = drawn.hist;
      if (h) {
        let max = 0;
        for (const v of h) max = Math.max(max, Math.sqrt(v));
        if (max > 0) {
          c.fillStyle = '#e4ddd0';
          c.beginPath();
          c.moveTo(g.x0, g.y0 + g.ph);
          for (let i = 0; i < h.length; i++) {
            const hh = (Math.sqrt(h[i]) / max) * g.ph * 0.9;
            c.lineTo(g.x0 + (i / h.length) * g.pw, g.y0 + g.ph - hh);
            c.lineTo(g.x0 + ((i + 1) / h.length) * g.pw, g.y0 + g.ph - hh);
          }
          c.lineTo(g.x0 + g.pw, g.y0 + g.ph);
          c.closePath();
          c.fill();
        }
      }

      // Tone strip: which printed tone each output brightness becomes, plus faint
      // lines across the plot where one tone switches to the next.
      if (drawn.toneAt) {
        let prev = null, start = 0;
        const flush = (end) => {
          if (prev === null) return;
          c.fillStyle = prev;
          c.fillRect(PAD, g.y0 + start, STRIP, end - start);
        };
        for (let yy = 0; yy <= Math.ceil(g.ph); yy++) {
          const col = drawn.toneAt(clamp(1 - yy / g.ph));
          if (col !== prev) {
            flush(yy);
            if (prev !== null && yy > 0 && yy < g.ph) {
              c.save();
              c.strokeStyle = 'rgba(0,0,0,.18)';
              c.setLineDash([3, 4]);
              c.beginPath(); c.moveTo(g.x0, g.y0 + yy + 0.5); c.lineTo(g.x0 + g.pw, g.y0 + yy + 0.5); c.stroke();
              c.restore();
            }
            prev = col; start = yy;
          }
        }
        flush(Math.ceil(g.ph));
        c.strokeStyle = 'rgba(0,0,0,.2)';
        c.strokeRect(PAD + 0.5, g.y0 + 0.5, STRIP - 1, g.ph - 1);
      }

      // Diagonal reference.
      c.save();
      c.strokeStyle = '#cfc6b6';
      c.setLineDash([4, 4]);
      c.beginPath(); c.moveTo(g.x0, g.y0 + g.ph); c.lineTo(g.x0 + g.pw, g.y0); c.stroke();
      c.restore();
      c.strokeStyle = '#d8d0c2';
      c.strokeRect(g.x0 + 0.5, g.y0 + 0.5, g.pw - 1, g.ph - 1);

      // The curve.
      const pts = sorted();
      const lut = P.curveLut(pts, 256);
      c.strokeStyle = '#22201c';
      c.lineWidth = 2;
      c.beginPath();
      for (let i = 0; i < lut.length; i++) {
        const [x, y] = toPx([i / (lut.length - 1), lut[i]], g);
        if (i === 0) c.moveTo(x, y); else c.lineTo(x, y);
      }
      c.stroke();

      // Control points.
      pts.forEach((p, i) => {
        const [x, y] = toPx(p, g);
        c.beginPath();
        c.arc(x, y, i === selected && document.activeElement === canvas ? 6.5 : 5, 0, Math.PI * 2);
        c.fillStyle = i === drag ? '#c2502b' : '#fff';
        c.fill();
        c.lineWidth = 2;
        c.strokeStyle = i === selected && document.activeElement === canvas ? '#c2502b' : '#22201c';
        c.stroke();
      });

      if (readout) {
        if (hover) {
          const out = P.curveLut(pts, 1001)[Math.round(hover.x * 1000)];
          readout.textContent = `Input ${Math.round(hover.x * 100)}% → output ${Math.round(out * 100)}%`;
        } else {
          readout.textContent = 'Click to add a point, drag to bend. Double-click a point to remove it.';
        }
      }
    }

    canvas.addEventListener('blur', () => draw());
    return { draw };
  }

  root.CurveEditor = CurveEditor;
})(typeof globalThis !== 'undefined' ? globalThis : this);
