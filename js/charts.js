// Custom interactive SVG charts — zero dependencies, touch-friendly (touch-action: pan-y)

const SVG_NS = "http://www.w3.org/2000/svg";

function el(tag, attrs = {}) {
  const node = document.createElementNS(SVG_NS, tag);
  for (const [k, v] of Object.entries(attrs)) {
    node.setAttribute(k, String(v));
  }
  return node;
}

export function fmtPrice(v) {
  if (v === null || v === undefined || Number.isNaN(Number(v))) return "冇數據";
  return `$${Number(v).toFixed(2)}`;
}

/**
 * Compact sparkline for overview cards & 重點 tab.
 */
export function renderSparkline(path = [], isUp = true) {
  const w = 220;
  const h = 46;
  const svg = el("svg", {
    viewBox: `0 0 ${w} ${h}`,
    class: "card-spark",
    preserveAspectRatio: "none",
    "aria-hidden": "true",
  });

  if (!path || path.length < 2) {
    const line = el("line", {
      x1: 6, y1: h / 2, x2: w - 6, y2: h / 2,
      stroke: "rgba(148,163,184,0.35)", "stroke-width": 1.5, "stroke-dasharray": "4 4",
    });
    svg.appendChild(line);
    return svg;
  }

  const vals = path.map((p) => Number(p.price)).filter((v) => !Number.isNaN(v));
  const minV = Math.min(...vals);
  const maxV = Math.max(...vals);
  const span = maxV - minV || 1;
  const pad = 4;
  const xStep = (w - pad * 2) / (vals.length - 1);

  const pts = vals.map((v, i) => {
    const x = pad + i * xStep;
    const y = h - pad - ((v - minV) / span) * (h - pad * 2);
    return `${x.toFixed(1)},${y.toFixed(1)}`;
  });

  const color = isUp ? "#22c55e" : "#ef4444";
  const area = el("polygon", {
    points: `${pad},${h - pad} ${pts.join(" ")} ${w - pad},${h - pad}`,
    fill: isUp ? "rgba(34,197,94,0.16)" : "rgba(239,68,68,0.16)",
  });
  svg.appendChild(area);

  const poly = el("polyline", {
    points: pts.join(" "),
    fill: "none",
    stroke: color,
    "stroke-width": 2,
    "stroke-linejoin": "round",
    "stroke-linecap": "round",
  });
  svg.appendChild(poly);

  const last = pts[pts.length - 1].split(",");
  svg.appendChild(el("circle", { cx: last[0], cy: last[1], r: 3, fill: color }));
  return svg;
}

/**
 * Visual Take-Profit / Stop-Loss price ruler SVG for 重點 tab.
 */
export function renderPriceRuler({ lastPrice, stopLoss, takeProfit, targetPrice }) {
  const w = 600;
  const h = 76;
  const svg = el("svg", {
    viewBox: `0 0 ${w} ${h}`,
    style: "width:100%;height:auto;display:block;",
    role: "img",
    "aria-label": "止盈止損價格尺",
  });

  const vals = [stopLoss, lastPrice, targetPrice, takeProfit].filter((v) => v != null && !Number.isNaN(Number(v))).map(Number);
  if (vals.length < 2) return svg;

  const lo = Math.min(...vals);
  const hi = Math.max(...vals);
  const padVal = (hi - lo) * 0.1 || 1;
  const minV = lo - padVal;
  const maxV = hi + padVal;
  const left = 24;
  const right = w - 24;
  const toX = (v) => left + ((v - minV) / (maxV - minV)) * (right - left);

  // Track
  svg.appendChild(el("rect", { x: left, y: 32, width: right - left, height: 10, rx: 5, fill: "rgba(148,163,184,0.2)" }));
  if (stopLoss != null && lastPrice != null) {
    const x1 = toX(stopLoss), x2 = toX(lastPrice);
    svg.appendChild(el("rect", { x: Math.min(x1, x2), y: 32, width: Math.abs(x2 - x1), height: 10, rx: 5, fill: "rgba(239,68,68,0.55)" }));
  }
  if (lastPrice != null && takeProfit != null) {
    const x1 = toX(lastPrice), x2 = toX(takeProfit);
    svg.appendChild(el("rect", { x: Math.min(x1, x2), y: 32, width: Math.abs(x2 - x1), height: 10, rx: 5, fill: "rgba(34,197,94,0.55)" }));
  }

  const markers = [
    { val: stopLoss, label: "止損", color: "#ef4444", yText: 64 },
    { val: lastPrice, label: "現價", color: "#f8fafc", yText: 18 },
    { val: targetPrice, label: "目標", color: "#38bdf8", yText: 64 },
    { val: takeProfit, label: "止盈", color: "#22c55e", yText: 18 },
  ];

  for (const m of markers) {
    if (m.val == null) continue;
    const x = toX(Number(m.val));
    svg.appendChild(el("circle", { cx: x, cy: 37, r: 6, fill: m.color, stroke: "#0b0f17", "stroke-width": 2 }));
    const txt = el("text", {
      x, y: m.yText, fill: m.color, "font-size": 12, "font-weight": 700, "text-anchor": "middle",
    });
    txt.textContent = `${m.label} $${Number(m.val).toFixed(2)}`;
    svg.appendChild(txt);
  }
  return svg;
}

/**
 * Large interactive Forecast SVG chart with:
 * - Tight Y-axis scaling to forecast prices
 * - Narrow ±1σ core band
 * - Daily up/down colored segments (#22c55e / #ef4444) + ▲▼ markers
 * - Fixed readout row ABOVE the chart (text never covers the trendline)
 * - Horizontal drag/scrub, wheel zoom, pinch zoom, double-tap reset
 * - touch-action: pan-y so vertical page scrolling never fights horizontal scrub
 */
export function createForecastChart(container, path = [], lastPrice = null) {
  container.innerHTML = "";
  if (!path || path.length < 2) {
    container.innerHTML = `<div class="muted" style="padding:18px;text-align:center;">冇數據</div>`;
    return;
  }

  const readout = document.createElement("div");
  readout.className = "chart-readout";
  container.appendChild(readout);

  const wrap = document.createElement("div");
  wrap.className = "chart-wrap";
  container.appendChild(wrap);

  const hint = document.createElement("div");
  hint.className = "chart-hint";
  hint.textContent = "左右拖曳查看每日價格・滾輪/雙指縮放・雙擊重置（垂直滑動頁面正常運作）";
  container.appendChild(hint);

  let startIdx = 0;
  let endIdx = path.length - 1;
  let activeIdx = path.length - 1;
  let lastTap = 0;
  let pinchDist0 = null;
  let pinchSpan0 = null;

  const W = 720;
  const H = 300;
  const PAD = { top: 22, right: 56, bottom: 28, left: 14 };

  function updateReadout(idx) {
    const p = path[Math.max(0, Math.min(path.length - 1, idx))];
    const prev = idx > 0 ? path[idx - 1].price : (lastPrice ?? p.price);
    const delta = p.price - prev;
    const pct = prev ? (delta / prev) * 100 : 0;
    const cls = delta >= 0 ? "up" : "down";
    const arrow = delta >= 0 ? "▲" : "▼";
    readout.innerHTML = `
      <span><strong>第 ${p.day} 日</strong> <span class="muted">${p.date}</span></span>
      <span class="${cls}"><strong>${fmtPrice(p.price)}</strong> (${arrow} ${delta >= 0 ? "+" : ""}${pct.toFixed(2)}%)</span>
      <span class="muted">±1σ ${fmtPrice(p.low1s)} – ${fmtPrice(p.high1s)}</span>
    `;
  }

  function draw() {
    wrap.innerHTML = "";
    const slice = path.slice(startIdx, endIdx + 1);
    const allPrices = slice.flatMap((d) => [d.price, d.low1s, d.high1s]).filter((v) => v != null && !Number.isNaN(Number(v)));
    const minP = Math.min(...allPrices);
    const maxP = Math.max(...allPrices);
    const padP = (maxP - minP) * 0.08 || 1;
    const yMin = minP - padP;
    const yMax = maxP + padP;

    const plotW = W - PAD.left - PAD.right;
    const plotH = H - PAD.top - PAD.bottom;
    const xOf = (i) => PAD.left + (slice.length > 1 ? (i / (slice.length - 1)) * plotW : plotW / 2);
    const yOf = (v) => PAD.top + (1 - (v - yMin) / (yMax - yMin)) * plotH;

    const svg = el("svg", { viewBox: `0 0 ${W} ${H}`, role: "img", "aria-label": "預測走勢圖" });

    // Grid & Y labels
    for (let g = 0; g <= 4; g++) {
      const val = yMin + (g / 4) * (yMax - yMin);
      const y = yOf(val);
      svg.appendChild(el("line", { x1: PAD.left, y1: y, x2: W - PAD.right, y2: y, stroke: "rgba(148,163,184,0.12)", "stroke-width": 1 }));
      const lbl = el("text", { x: W - PAD.right + 6, y: y + 4, fill: "#94a3b8", "font-size": 11 });
      lbl.textContent = `$${val.toFixed(1)}`;
      svg.appendChild(lbl);
    }

    // Narrow ±1σ core band polygon
    const upperPts = slice.map((d, i) => `${xOf(i).toFixed(1)},${yOf(d.high1s ?? d.price).toFixed(1)}`);
    const lowerPts = slice.slice().reverse().map((d, i) => `${xOf(slice.length - 1 - i).toFixed(1)},${yOf(d.low1s ?? d.price).toFixed(1)}`);
    svg.appendChild(el("polygon", {
      points: `${upperPts.join(" ")} ${lowerPts.join(" ")}`,
      fill: "rgba(56,189,248,0.12)",
      stroke: "rgba(56,189,248,0.28)",
      "stroke-width": 1,
    }));

    // Daily up/down colored segments + ▲▼ markers
    for (let i = 1; i < slice.length; i++) {
      const p0 = slice[i - 1], p1 = slice[i];
      const isUp = p1.price >= p0.price;
      const col = isUp ? "#22c55e" : "#ef4444";
      svg.appendChild(el("line", {
        x1: xOf(i - 1), y1: yOf(p0.price),
        x2: xOf(i), y2: yOf(p1.price),
        stroke: col, "stroke-width": 2.5, "stroke-linecap": "round",
      }));
      if (slice.length <= 35 || i % 2 === 0) {
        const tri = el("text", {
          x: xOf(i), y: yOf(p1.price) + (isUp ? -8 : 14),
          fill: col, "font-size": 9, "text-anchor": "middle",
        });
        tri.textContent = isUp ? "▲" : "▼";
        svg.appendChild(tri);
      }
    }

    // X-axis edge dates
    const d0 = el("text", { x: PAD.left, y: H - 8, fill: "#94a3b8", "font-size": 11 });
    d0.textContent = slice[0].date;
    svg.appendChild(d0);
    const d1 = el("text", { x: W - PAD.right, y: H - 8, fill: "#94a3b8", "font-size": 11, "text-anchor": "end" });
    d1.textContent = slice[slice.length - 1].date;
    svg.appendChild(d1);

    // Crosshair + tracking dot
    if (activeIdx >= startIdx && activeIdx <= endIdx) {
      const rel = activeIdx - startIdx;
      const cx = xOf(rel);
      const cy = yOf(slice[rel].price);
      svg.appendChild(el("line", { x1: cx, y1: PAD.top, x2: cx, y2: H - PAD.bottom, stroke: "rgba(241,245,249,0.45)", "stroke-dasharray": "4 4", "stroke-width": 1 }));
      svg.appendChild(el("circle", { cx, cy, r: 5.5, fill: "#38bdf8", stroke: "#0b0f17", "stroke-width": 2 }));
    }

    wrap.appendChild(svg);
    updateReadout(activeIdx);
  }

  function scrubToClientX(clientX) {
    const rect = wrap.getBoundingClientRect();
    const frac = Math.max(0, Math.min(1, (clientX - rect.left) / Math.max(rect.width, 1)));
    const newIdx = Math.round(startIdx + frac * (endIdx - startIdx));
    if (newIdx !== activeIdx) {
      activeIdx = newIdx;
      draw();
    }
  }

  function zoom(factor) {
    const span = endIdx - startIdx + 1;
    const newSpan = Math.max(6, Math.min(path.length, Math.round(span * factor)));
    const center = activeIdx;
    startIdx = Math.max(0, Math.min(path.length - newSpan, center - Math.floor(newSpan / 2)));
    endIdx = startIdx + newSpan - 1;
    draw();
  }

  wrap.addEventListener("pointermove", (e) => {
    if (e.buttons === 1 || e.pointerType === "mouse") {
      scrubToClientX(e.clientX);
    }
  });
  wrap.addEventListener("pointerdown", (e) => {
    const now = Date.now();
    if (now - lastTap < 300) {
      startIdx = 0;
      endIdx = path.length - 1;
      activeIdx = path.length - 1;
      draw();
    } else {
      scrubToClientX(e.clientX);
    }
    lastTap = now;
  });
  wrap.addEventListener("wheel", (e) => {
    if (Math.abs(e.deltaY) > 0) {
      e.preventDefault();
      zoom(e.deltaY > 0 ? 1.2 : 0.8);
    }
  }, { passive: false });

  wrap.addEventListener("touchstart", (e) => {
    if (e.touches.length === 2) {
      const dx = e.touches[0].clientX - e.touches[1].clientX;
      const dy = e.touches[0].clientY - e.touches[1].clientY;
      pinchDist0 = Math.hypot(dx, dy);
      pinchSpan0 = endIdx - startIdx + 1;
    }
  }, { passive: true });

  wrap.addEventListener("touchmove", (e) => {
    if (e.touches.length === 2 && pinchDist0) {
      const dx = e.touches[0].clientX - e.touches[1].clientX;
      const dy = e.touches[0].clientY - e.touches[1].clientY;
      const dist = Math.hypot(dx, dy);
      if (dist > 10) {
        const factor = pinchDist0 / dist;
        const newSpan = Math.max(6, Math.min(path.length, Math.round(pinchSpan0 * factor)));
        startIdx = Math.max(0, Math.min(path.length - newSpan, activeIdx - Math.floor(newSpan / 2)));
        endIdx = startIdx + newSpan - 1;
        draw();
      }
    }
  }, { passive: true });

  draw();
}
