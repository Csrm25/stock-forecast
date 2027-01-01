// Custom interactive SVG charts — Apple HIG OLED dark palette, zero dependencies, touch-action: pan-y

const SVG_NS = "http://www.w3.org/2000/svg";
const APPLE_UP = "#30D158";
const APPLE_DOWN = "#FF453A";
const APPLE_TEXT = "#FFFFFF";
const APPLE_MUTED = "#98989D";
const APPLE_TERTIARY = "#8E8E93";
const APPLE_BG = "#000000";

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
 * Compact sparkline for overview cards, mobile watchlist rows, and 重點 tab.
 */
export function renderSparkline(path = [], isUp = true) {
  const w = 220;
  const h = 48;
  const svg = el("svg", {
    viewBox: `0 0 ${w} ${h}`,
    class: "card-spark",
    preserveAspectRatio: "xMidYMid meet",
    "aria-hidden": "true",
  });

  if (!path || path.length < 2) {
    svg.appendChild(
      el("line", {
        x1: 6, y1: h / 2, x2: w - 6, y2: h / 2,
        stroke: "rgba(152,152,157,0.35)", "stroke-width": 1.5, "stroke-dasharray": "4 4",
      })
    );
    return svg;
  }

  const vals = path.map((p) => Number(p.price)).filter((v) => !Number.isNaN(v));
  const minV = Math.min(...vals);
  const maxV = Math.max(...vals);
  const span = maxV - minV || 1;
  const pad = 6;
  const xStep = (w - pad * 2) / (vals.length - 1);

  const pts = vals.map((v, i) => {
    const x = pad + i * xStep;
    const y = h - pad - ((v - minV) / span) * (h - pad * 2);
    return `${x.toFixed(1)},${y.toFixed(1)}`;
  });

  const color = isUp ? APPLE_UP : APPLE_DOWN;
  svg.appendChild(
    el("polygon", {
      points: `${pad},${h - pad} ${pts.join(" ")} ${w - pad},${h - pad}`,
      fill: isUp ? "rgba(48,209,88,0.16)" : "rgba(255,69,58,0.16)",
    })
  );
  svg.appendChild(
    el("polyline", {
      points: pts.join(" "),
      fill: "none",
      stroke: color,
      "stroke-width": 2,
      "stroke-linejoin": "round",
      "stroke-linecap": "round",
    })
  );

  const last = pts[pts.length - 1].split(",");
  svg.appendChild(el("circle", { cx: last[0], cy: last[1], r: 3.5, fill: color }));
  return svg;
}

/**
 * Visual Take-Profit / Stop-Loss price ruler SVG for 重點 tab (collision-safe labels).
 */
export function renderPriceRuler({ lastPrice, stopLoss, takeProfit, targetPrice }) {
  const wrap = document.createElement("div");
  wrap.className = "price-ruler-wrap";

  const vals = [stopLoss, lastPrice, targetPrice, takeProfit]
    .filter((v) => v != null && !Number.isNaN(Number(v)))
    .map(Number);
  if (vals.length < 2) return wrap;

  const items = [
    { val: stopLoss, label: "止損", color: APPLE_DOWN },
    { val: lastPrice, label: "現價", color: APPLE_TEXT },
    { val: targetPrice, label: "目標", color: APPLE_MUTED },
    { val: takeProfit, label: "止盈", color: APPLE_UP },
  ].filter((m) => m.val != null && !Number.isNaN(Number(m.val)));

  const legend = document.createElement("div");
  legend.className = "ruler-legend";
  legend.innerHTML = items
    .map((m) => `<span class="ruler-legend-item" style="color:${m.color}">${m.label} <strong>$${Number(m.val).toFixed(2)}</strong></span>`)
    .join("");
  wrap.appendChild(legend);

  const w = 600;
  const h = 26;
  const svg = el("svg", {
    viewBox: `0 0 ${w} ${h}`,
    role: "img",
    "aria-label": "止盈止損價格尺",
  });
  svg.style.width = "100%";
  svg.style.height = "auto";
  svg.style.maxHeight = "28px";
  svg.style.display = "block";

  const lo = Math.min(...vals);
  const hi = Math.max(...vals);
  const padVal = (hi - lo) * 0.10 || 1;
  const minV = lo - padVal;
  const maxV = hi + padVal;
  const left = 12;
  const right = w - 12;
  const toX = (v) => left + ((v - minV) / (maxV - minV)) * (right - left);

  svg.appendChild(el("rect", { x: left, y: 8, width: right - left, height: 10, rx: 5, fill: "rgba(152,152,157,0.20)" }));
  if (stopLoss != null && lastPrice != null) {
    const x1 = toX(stopLoss), x2 = toX(lastPrice);
    svg.appendChild(el("rect", { x: Math.min(x1, x2), y: 8, width: Math.abs(x2 - x1), height: 10, rx: 5, fill: "rgba(255,69,58,0.58)" }));
  }
  if (lastPrice != null && takeProfit != null) {
    const x1 = toX(lastPrice), x2 = toX(takeProfit);
    svg.appendChild(el("rect", { x: Math.min(x1, x2), y: 8, width: Math.abs(x2 - x1), height: 10, rx: 5, fill: "rgba(48,209,88,0.58)" }));
  }
  for (const m of items) {
    svg.appendChild(el("circle", { cx: toX(Number(m.val)), cy: 13, r: 5.5, fill: m.color, stroke: APPLE_BG, "stroke-width": 2 }));
  }
  wrap.appendChild(svg);
  return wrap;
}

/**
 * Compact Summary tab forecast chart (640x120) with dashed current-price line & right Y-axis labels.
 */
export function renderSummaryChart(path, lastPrice) {
  const w = 640;
  const h = 120;
  const svg = el("svg", {
    viewBox: `0 0 ${w} ${h}`,
    class: "summary-chart-svg",
    role: "img",
    "aria-label": "重點預測走勢圖",
  });
  const pts = (path || [])
    .filter((p) => p && p.price != null && !Number.isNaN(Number(p.price)))
    .map((p) => Number(p.price));
  if (pts.length < 2) return svg;

  const refP = lastPrice != null && !Number.isNaN(Number(lastPrice)) ? Number(lastPrice) : pts[0];
  const allVals = [...pts, refP];
  const lo = Math.min(...allVals);
  const hi = Math.max(...allVals);
  const padVal = (hi - lo) * 0.14 || 1;
  const minV = lo - padVal;
  const maxV = hi + padVal;

  const padL = 8;
  const padR = 62;
  const padT = 12;
  const padB = 12;
  const plotW = w - padL - padR;
  const plotH = h - padT - padB;
  const toX = (i) => padL + (i / (pts.length - 1)) * plotW;
  const toY = (v) => padT + (1 - (v - minV) / (maxV - minV)) * plotH;

  const up = pts[pts.length - 1] >= refP;
  const color = up ? APPLE_UP : APPLE_DOWN;

  const refY = toY(refP);
  svg.appendChild(
    el("line", {
      x1: padL,
      y1: refY,
      x2: w - padR,
      y2: refY,
      stroke: "rgba(199,199,204,0.45)",
      "stroke-width": 1,
      "stroke-dasharray": "4 4",
    })
  );

  const linePts = pts.map((v, i) => `${toX(i).toFixed(1)},${toY(v).toFixed(1)}`).join(" ");
  svg.appendChild(
    el("polyline", {
      points: linePts,
      fill: "none",
      stroke: color,
      "stroke-width": 2,
      "stroke-linecap": "round",
      "stroke-linejoin": "round",
    })
  );
  svg.appendChild(el("circle", { cx: toX(pts.length - 1), cy: toY(pts[pts.length - 1]), r: 3.5, fill: color }));

  const addLbl = (val, y, fill) => {
    const t = el("text", { x: w - padR + 6, y: y + 4, fill, "font-size": 11, "font-weight": 500 });
    t.textContent = `$${val.toFixed(2)}`;
    svg.appendChild(t);
  };
  const candidates = [
    { val: hi, y: padT + 4, fill: APPLE_TERTIARY, prio: 2 },
    { val: refP, y: Math.max(padT + 14, Math.min(h - padB - 14, refY)), fill: APPLE_TEXT, prio: 3 },
    { val: lo, y: h - padB - 2, fill: APPLE_TERTIARY, prio: 1 },
  ];
  const kept = [];
  for (const c of candidates.sort((a, b) => b.prio - a.prio)) {
    const dup = kept.some((k) => {
      const base = Math.max(Math.abs(k.val), 1e-6);
      const pctDiff = Math.abs(k.val - c.val) / base;
      return pctDiff < 0.003 || Math.abs(k.y - c.y) < 14;
    });
    if (!dup) kept.push(c);
  }
  for (const c of kept) addLbl(c.val, c.y, c.fill);
  return svg;
}

/**
 * Large interactive Forecast SVG chart (Apple HIG OLED dark):
 * - Clean consensus line (2.8px, no noisy per-day ▲/▼ glyphs)
 * - Optional muted-gray 10-day historical lead-in + vertical dashed 今日 divider
 * - Thin model overlay curves (1.5px, 65% opacity; highlighted 2.6px 100%, others 0.22)
 * - Tight dynamic Y-axis rescaling around visible curves only
 * - Fixed readout ABOVE chart with max 4 overlay chips
 */
export function createForecastChart(
  container,
  path = [],
  lastPrice = null,
  recentHistory = [],
  overlays = [],
  showConsensus = true
) {
  container.innerHTML = "";
  if (!path || path.length < 2) {
    container.innerHTML = `<div class="empty-state-line">冇數據</div>`;
    return null;
  }

  const readout = document.createElement("div");
  readout.className = "chart-readout";
  container.appendChild(readout);

  const wrap = document.createElement("div");
  wrap.className = "chart-wrap";
  container.appendChild(wrap);

  const hint = document.createElement("div");
  hint.className = "chart-hint";
  hint.textContent = "左右拖曳查看每日價格・滾輪/雙指縮放・雙擊重置";
  container.appendChild(hint);

  const histPts = (recentHistory || [])
    .filter((h) => h && h.close != null)
    .map((h) => ({ date: h.date, price: Number(h.close), isHist: true }));
  const fcPts = path.map((d) => ({ ...d, isHist: false }));
  const histLen = histPts.length;
  const fullSeries = [...histPts, ...fcPts];

  let startIdx = 0;
  let endIdx = fullSeries.length - 1;
  let activeIdx = fullSeries.length - 1;
  let lastTap = 0;
  let pinchDist0 = null;
  let pinchSpan0 = null;
  let highlightedKey = null;

  const getChartWidth = () => {
    const cw = wrap.clientWidth || (typeof window !== "undefined" ? window.innerWidth : 720);
    return Math.max(340, Math.min(720, Math.round(cw)));
  };
  let W = getChartWidth();
  const H = 290;
  const PAD = { top: 24, right: 60, bottom: 26, left: 12 };

  function updateReadout(idx) {
    const p = fullSeries[Math.max(0, Math.min(fullSeries.length - 1, idx))];
    if (p.isHist) {
      readout.innerHTML = `
        <span><strong>歷史</strong> <span class="muted">${p.date}</span></span>
        <span class="muted"><strong>收盤 ${fmtPrice(p.price)}</strong></span>
      `;
      return;
    }
    const base = lastPrice ?? p.price;
    const vsNowPct = base ? ((p.price - base) / base) * 100 : 0;
    const cls = vsNowPct >= 0 ? "up" : "down";
    const consensusHtml = showConsensus
      ? `<span class="${cls}"><strong>共識 ${fmtPrice(p.price)}</strong> (${vsNowPct >= 0 ? "+" : ""}${vsNowPct.toFixed(2)}%)</span>`
      : `<span class="muted">自訂模型檢視</span>`;
    const overlayChips = (overlays || [])
      .map((ov) => {
        const match = (ov.path || [])[(p.day || 1) - 1];
        if (!match || match.price == null) return "";
        const isHi = highlightedKey === ov.key;
        const dim = highlightedKey && !isHi ? "opacity:0.45;" : "";
        return `<span class="badge" style="color:${ov.color};${dim}">${ov.key.split("_")[0]} ${fmtPrice(match.price)}</span>`;
      })
      .join("");
    readout.innerHTML = `
      <span><strong>第 ${p.day} 日</strong> <span class="muted">${p.date}</span></span>
      ${consensusHtml}
      ${overlayChips ? `<div class="readout-chips">${overlayChips}</div>` : `<span class="muted">±1σ ${fmtPrice(p.low1s)}–${fmtPrice(p.high1s)}</span>`}
    `;
  }

  function draw() {
    wrap.innerHTML = "";
    const slice = fullSeries.slice(startIdx, endIdx + 1);
    const allPrices = [];
    for (const d of slice) {
      if (d.isHist && d.price != null) allPrices.push(Number(d.price));
      else if (!d.isHist && showConsensus) {
        if (d.price != null) allPrices.push(Number(d.price));
        if (d.low1s != null) allPrices.push(Number(d.low1s));
        if (d.high1s != null) allPrices.push(Number(d.high1s));
      }
    }
    if (lastPrice != null) allPrices.push(Number(lastPrice));
    const visibleFcDays = new Set(slice.filter((d) => !d.isHist && d.day != null).map((d) => d.day));
    if (visibleFcDays.size) {
      for (const ov of overlays || []) {
        for (const p of ov.path || []) {
          if (p && p.price != null && visibleFcDays.has(p.day)) allPrices.push(Number(p.price));
        }
      }
    }
    if (!allPrices.length) {
      for (const d of slice) {
        if (d.price != null) allPrices.push(Number(d.price));
      }
    }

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

    // Subtle horizontal grid & right-side labels
    for (let g = 0; g <= 4; g++) {
      const val = yMin + (g / 4) * (yMax - yMin);
      const y = yOf(val);
      svg.appendChild(el("line", { x1: PAD.left, y1: y, x2: W - PAD.right, y2: y, stroke: "rgba(255,255,255,0.06)", "stroke-width": 1 }));
      const lbl = el("text", { x: W - PAD.right + 6, y: y + 4, fill: APPLE_TERTIARY, "font-size": 11 });
      lbl.textContent = `$${val.toFixed(1)}`;
      svg.appendChild(lbl);
    }

    // Dashed horizontal 現價 reference line
    if (lastPrice != null) {
      const ry = yOf(Number(lastPrice));
      svg.appendChild(el("line", {
        x1: PAD.left, y1: ry, x2: W - PAD.right, y2: ry,
        stroke: "rgba(255,255,255,0.28)", "stroke-dasharray": "5 4", "stroke-width": 1,
      }));
      const rLbl = el("text", { x: PAD.left + 4, y: ry - 5, fill: APPLE_MUTED, "font-size": 10, "font-weight": 600 });
      rLbl.textContent = `現價 ${fmtPrice(lastPrice)}`;
      svg.appendChild(rLbl);
    }

    // Vertical dashed 今日 divider
    if (histLen > 0 && histLen >= startIdx && histLen <= endIdx) {
      const tx = xOf(histLen - startIdx);
      svg.appendChild(el("line", {
        x1: tx, y1: PAD.top, x2: tx, y2: H - PAD.bottom,
        stroke: "rgba(255,255,255,0.34)", "stroke-dasharray": "4 4", "stroke-width": 1,
      }));
      const tLbl = el("text", { x: tx, y: PAD.top - 7, fill: APPLE_TEXT, "font-size": 10, "font-weight": 600, "text-anchor": "middle" });
      tLbl.textContent = "今日";
      svg.appendChild(tLbl);
    }

    // Narrow ±1σ core band polygon
    const fcInView = [];
    for (let i = 0; i < slice.length; i++) {
      if (!slice[i].isHist) fcInView.push({ i, d: slice[i] });
    }
    if (showConsensus && fcInView.length >= 2) {
      const upperPts = fcInView.map(({ i, d }) => `${xOf(i).toFixed(1)},${yOf(d.high1s ?? d.price).toFixed(1)}`);
      const lowerPts = fcInView.slice().reverse().map(({ i, d }) => `${xOf(i).toFixed(1)},${yOf(d.low1s ?? d.price).toFixed(1)}`);
      svg.appendChild(el("polygon", {
        points: `${upperPts.join(" ")} ${lowerPts.join(" ")}`,
        fill: "rgba(255,255,255,0.06)",
        stroke: "rgba(255,255,255,0.14)",
        "stroke-width": 1,
        "fill-opacity": highlightedKey ? "0.35" : "1",
      }));
    }

    // Thin model overlay curves
    if (overlays && overlays.length && fcInView.length) {
      for (const ov of overlays) {
        const pts = [];
        for (const { i, d } of fcInView) {
          const match = (ov.path || [])[(d.day || 1) - 1];
          if (match && match.price != null) {
            pts.push(`${xOf(i).toFixed(1)},${yOf(Number(match.price)).toFixed(1)}`);
          }
        }
        if (pts.length >= 2) {
          const isHi = highlightedKey === ov.key;
          const isDim = Boolean(highlightedKey) && !isHi;
          svg.appendChild(
            el("polyline", {
              points: pts.join(" "),
              fill: "none",
              stroke: ov.color || APPLE_MUTED,
              "stroke-width": isHi ? 2.6 : 1.5,
              "stroke-opacity": isHi ? 1.0 : isDim ? 0.22 : 0.65,
              "stroke-linejoin": "round",
              "stroke-linecap": "round",
            })
          );
        }
      }
    }

    // Main line: muted gray for history, crisp 2.8px Apple Green/Red for consensus (no ▲/▼ glyphs)
    const consensusOpacity = highlightedKey ? 0.22 : 1.0;
    for (let i = 1; i < slice.length; i++) {
      const p0 = slice[i - 1], p1 = slice[i];
      if (p1.isHist) {
        svg.appendChild(el("line", {
          x1: xOf(i - 1), y1: yOf(p0.price),
          x2: xOf(i), y2: yOf(p1.price),
          stroke: "rgba(152,152,157,0.7)", "stroke-width": 2, "stroke-linecap": "round",
        }));
      } else if (showConsensus) {
        const col = p1.price >= p0.price ? APPLE_UP : APPLE_DOWN;
        svg.appendChild(el("line", {
          x1: xOf(i - 1), y1: yOf(p0.price),
          x2: xOf(i), y2: yOf(p1.price),
          stroke: col, "stroke-width": 2.8, "stroke-opacity": consensusOpacity, "stroke-linecap": "round",
        }));
      }
    }

    // X-axis edge dates
    const d0 = el("text", { x: PAD.left, y: H - 7, fill: APPLE_TERTIARY, "font-size": 11 });
    d0.textContent = slice[0].date;
    svg.appendChild(d0);
    const d1 = el("text", { x: W - PAD.right, y: H - 7, fill: APPLE_TERTIARY, "font-size": 11, "text-anchor": "end" });
    d1.textContent = slice[slice.length - 1].date;
    svg.appendChild(d1);

    // Crosshair + tracking dot
    if (activeIdx >= startIdx && activeIdx <= endIdx) {
      const rel = activeIdx - startIdx;
      const cx = xOf(rel);
      const cy = yOf(slice[rel].price);
      svg.appendChild(el("line", { x1: cx, y1: PAD.top, x2: cx, y2: H - PAD.bottom, stroke: "rgba(255,255,255,0.4)", "stroke-dasharray": "4 4", "stroke-width": 1 }));
      svg.appendChild(el("circle", { cx, cy, r: 5, fill: slice[rel].isHist ? APPLE_MUTED : APPLE_TEXT, stroke: APPLE_BG, "stroke-width": 2 }));
    }

    wrap.appendChild(svg);
    updateReadout(activeIdx);
  }

  function scrubToClientX(clientX) {
    const rect = wrap.getBoundingClientRect();
    const scaleX = rect.width / Math.max(W, 1);
    const plotLeft = PAD.left * scaleX;
    const plotWidth = Math.max((W - PAD.left - PAD.right) * scaleX, 1);
    const frac = Math.max(0, Math.min(1, (clientX - rect.left - plotLeft) / plotWidth));
    const newIdx = Math.round(startIdx + frac * (endIdx - startIdx));
    if (newIdx !== activeIdx) {
      activeIdx = newIdx;
      draw();
    }
  }

  function zoom(factor) {
    const span = endIdx - startIdx + 1;
    const newSpan = Math.max(6, Math.min(fullSeries.length, Math.round(span * factor)));
    startIdx = Math.max(0, Math.min(fullSeries.length - newSpan, activeIdx - Math.floor(newSpan / 2)));
    endIdx = startIdx + newSpan - 1;
    draw();
  }

  let touchStartX = 0;
  let touchStartY = 0;
  let touchScrubLocked = false;
  let touchScrollIgnored = false;

  wrap.addEventListener("pointermove", (e) => {
    if (e.pointerType === "touch") {
      if (touchScrollIgnored) return;
      if (!touchScrubLocked) {
        const dx = Math.abs(e.clientX - touchStartX);
        const dy = Math.abs(e.clientY - touchStartY);
        if (dx < 6 && dy < 6) return;
        if (dy >= dx) {
          touchScrollIgnored = true;
          return;
        }
        touchScrubLocked = true;
      }
      scrubToClientX(e.clientX);
      return;
    }
    if (e.buttons === 1 || e.pointerType === "mouse") scrubToClientX(e.clientX);
  });
  wrap.addEventListener("pointerdown", (e) => {
    touchStartX = e.clientX;
    touchStartY = e.clientY;
    touchScrubLocked = false;
    touchScrollIgnored = false;
    const now = Date.now();
    if (now - lastTap < 300) {
      startIdx = 0;
      endIdx = fullSeries.length - 1;
      activeIdx = fullSeries.length - 1;
      draw();
    } else if (e.pointerType !== "touch") {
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
        const newSpan = Math.max(6, Math.min(fullSeries.length, Math.round(pinchSpan0 * factor)));
        startIdx = Math.max(0, Math.min(fullSeries.length - newSpan, activeIdx - Math.floor(newSpan / 2)));
        endIdx = startIdx + newSpan - 1;
        draw();
      }
    }
  }, { passive: true });

  draw();
  return {
    setHighlight(key) {
      if (highlightedKey !== key) {
        highlightedKey = key || null;
        draw();
      }
    },
  };
}

/**
 * Historical Analog Match SVG overlay chart (returns HTML string).
 * Faint historical forward paths + highlighted Current trailing path + Median projection.
 */
export function buildAnalogSvgHtml(analogs) {
  if (!analogs || analogs.status !== "ok" || !Array.isArray(analogs.matches) || analogs.matches.length < 5) {
    return "";
  }
  const cur = Array.isArray(analogs.currentPathPct) ? analogs.currentPathPct.map(Number) : [];
  const med = Array.isArray(analogs.medianPathPct) ? analogs.medianPathPct.map(Number) : [];
  const paths = analogs.matches.map((m) => (Array.isArray(m.pathPct) ? m.pathPct.map(Number) : [])).filter((p) => p.length > 0);
  if (!med.length || !paths.length) return "";

  const w = 600;
  const h = 165;
  const padL = 10;
  const padR = 58;
  const padT = 16;
  const padB = 24;
  const winLen = Math.max(cur.length - 1, 1);
  const fwdLen = med.length;
  const totalSteps = winLen + fwdLen;

  const allVals = [0, ...cur, ...med, ...paths.flat()].filter((v) => Number.isFinite(v));
  const lo = Math.min(...allVals);
  const hi = Math.max(...allVals);
  const padV = Math.max((hi - lo) * 0.14, 0.8);
  const minV = lo - padV;
  const maxV = hi + padV;
  const toX = (step) => padL + (step / totalSteps) * (w - padL - padR);
  const toY = (v) => padT + (1 - (v - minV) / (maxV - minV)) * (h - padT - padB);
  const nowX = toX(winLen);
  const zeroY = toY(0);

  const analogLines = paths
    .map((p) => {
      const pts = [`${nowX.toFixed(1)},${zeroY.toFixed(1)}`, ...p.map((v, i) => `${toX(winLen + i + 1).toFixed(1)},${toY(v).toFixed(1)}`)];
      return `<polyline points="${pts.join(" ")}" fill="none" stroke="rgba(152,152,157,0.34)" stroke-width="1.25" stroke-linejoin="round" />`;
    })
    .join("");

  const curLine = cur.length >= 2
    ? `<polyline class="analog-cur-line" points="${cur.map((v, i) => `${toX(i).toFixed(1)},${toY(v).toFixed(1)}`).join(" ")}" fill="none" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" />`
    : "";

  const medEnd = med[med.length - 1] ?? 0;
  const medColor = medEnd >= 0 ? APPLE_UP : APPLE_DOWN;
  const medPts = [`${nowX.toFixed(1)},${zeroY.toFixed(1)}`, ...med.map((v, i) => `${toX(winLen + i + 1).toFixed(1)},${toY(v).toFixed(1)}`)].join(" ");
  const medLine = `<polyline points="${medPts}" fill="none" stroke="${medColor}" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round" />
    <circle cx="${toX(winLen + fwdLen).toFixed(1)}" cy="${toY(medEnd).toFixed(1)}" r="3.8" fill="${medColor}" />`;

  const fmtPct = (v) => `${v >= 0 ? "+" : ""}${v.toFixed(1)}%`;
  const labels = `
    <text class="fx-spark-lbl" x="${w - padR + 6}" y="${(padT + 6).toFixed(1)}" font-size="11" font-weight="600">${fmtPct(hi)}</text>
    <text class="fx-spark-lbl-ref" x="${w - padR + 6}" y="${(Math.max(padT + 20, Math.min(h - padB - 14, toY(medEnd))) + 4).toFixed(1)}" font-size="11" font-weight="700">${fmtPct(medEnd)}</text>
    <text class="fx-spark-lbl" x="${w - padR + 6}" y="${(h - padB).toFixed(1)}" font-size="11" font-weight="600">${fmtPct(lo)}</text>
    <text class="fx-spark-lbl" x="${padL}" y="${h - 6}" font-size="10.5">-${winLen}日</text>
    <text class="fx-spark-lbl-ref" x="${nowX.toFixed(1)}" y="${h - 6}" text-anchor="middle" font-size="10.5" font-weight="600">今日</text>
    <text class="fx-spark-lbl" x="${toX(totalSteps).toFixed(1)}" y="${h - 6}" text-anchor="end" font-size="10.5">+${fwdLen}日</text>
  `;

  return `<svg class="analog-chart-svg" viewBox="0 0 ${w} ${h}" preserveAspectRatio="xMidYMid meet" role="img" aria-label="歷史相似走勢與後續中位估算">
    <line x1="${padL}" y1="${zeroY.toFixed(1)}" x2="${w - padR}" y2="${zeroY.toFixed(1)}" stroke="rgba(199,199,204,0.28)" stroke-width="1" stroke-dasharray="3 3" />
    <line x1="${nowX.toFixed(1)}" y1="${padT}" x2="${nowX.toFixed(1)}" y2="${h - padB}" stroke="rgba(199,199,204,0.45)" stroke-width="1" stroke-dasharray="4 4" />
    ${analogLines}${curLine}${medLine}${labels}
  </svg>`;
}
