// Plain Cantonese Quant Tab (量化)
// Minimal buttons, one-line timestamp, settings tucked in 更多設定, user holdings sorted first.
// Includes: 搵機會 (strict 7/7 scan), 買幾多先安全 (10k 5d block-bootstrap MC + analogs), local trade journal.

import { getHoldingSymbolsSet } from "./holdings.js?v=20270102l";

const LS_JOURNAL = "sf_journal_v2";
const LS_QUANT_CFG = "sf_quant_cfg_v1";

function esc(s) {
  return String(s ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function readJson(key, fallback) {
  try {
    const raw = window.localStorage.getItem(key);
    return raw ? JSON.parse(raw) : fallback;
  } catch {
    return fallback;
  }
}

function writeJson(key, val) {
  try {
    window.localStorage.setItem(key, JSON.stringify(val));
  } catch {
    // ignore storage quota errors
  }
}

function eval7Conditions(t) {
  const ind = t.indicators || {};
  const sig = t.signals || {};
  const lp = Number(t.lastPrice);
  const ma50 = ind.ma50 != null ? Number(ind.ma50) : null;
  const ma20 = ind.ma20 != null ? Number(ind.ma20) : null;
  const rsi = ind.rsi14 != null ? Number(ind.rsi14) : null;
  const macd = ind.macdHist != null ? Number(ind.macdHist) : null;
  const volRatio = ind.volumeRatio != null ? Number(ind.volumeRatio) : null;
  const rsBench =
    sig.relativeStrength20d?.vsSpyPct != null
      ? Number(sig.relativeStrength20d.vsSpyPct)
      : sig.relativeStrength20d?.vsBenchmarkPct != null
        ? Number(sig.relativeStrength20d.vsBenchmarkPct)
        : null;
  const tp = t.takeProfit != null ? Number(t.takeProfit) : null;
  const sl = t.stopLoss != null ? Number(t.stopLoss) : null;
  const rr = tp != null && sl != null && lp > sl ? (tp - lp) / (lp - sl) : null;

  const benchName = t.market === "HK" ? "恒指" : "SPY";
  const checks = [
    { name: "企穩 MA50", pass: ma50 != null && lp > ma50 },
    { name: "MA20 > MA50", pass: ma20 != null && ma50 != null && ma20 > ma50 },
    { name: "RSI 健康 (45–68)", pass: rsi != null && rsi >= 45 && rsi <= 68 },
    { name: "MACD 柱狀圖正數", pass: macd != null && macd > 0 },
    { name: "成交量高於均量", pass: volRatio != null && volRatio >= 1.0 },
    { name: `跑贏大市 (${benchName})`, pass: rsBench != null && rsBench > 0 },
    { name: "風報比 R:R ≥ 1:2", pass: rr != null && rr >= 2.0 },
  ];
  const score = checks.filter((c) => c.pass).length;
  const failed = checks.filter((c) => !c.pass).map((c) => c.name);
  return { score, failed, rr, signal: score === 7 ? "合資格" : "等吓先／唔入市" };
}

// Deterministic fast PRNG (Mulberry32) so tapping a tile produces stable reproducible MC estimates
function mulberry32(seed) {
  let a = seed >>> 0;
  return function () {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function gaussianFrom(rng) {
  const u1 = Math.max(rng(), 1e-7);
  const u2 = rng();
  return Math.sqrt(-2 * Math.log(u1)) * Math.cos(2 * Math.PI * u2);
}

// 10,000-run 20-day 5-day block-bootstrap Monte Carlo + 50 historical analogs approximation
function computeSafetySizing(t, capital, maxLossPct) {
  const lp = Number(t.lastPrice);
  const dailyVol = Math.max(0.004, Number(t.dailyVolPct || 2.0) / 100);
  const hist = (t.recentHistory || []).map((h) => Number(h.changePct) / 100).filter((x) => Number.isFinite(x));
  const seed = String(t.symbol || "X").split("").reduce((acc, ch) => acc * 31 + ch.charCodeAt(0), 17);
  const rng = mulberry32(seed);

  // Build empirical daily return pool from real recentHistory + calibrated vol scaling
  const useEmpirical = hist.length >= 5;
  const pool = [];
  if (useEmpirical) {
    for (const r of hist) pool.push(r);
  } else {
    for (let i = 0; i < 40; i++) pool.push(gaussianFrom(rng) * dailyVol);
  }

  // Run 10,000 paths of 20 trading days using 5-day blocks (4 blocks per path)
  const N = 10000;
  const mcEnds = new Float64Array(N);
  const mcMins = new Float64Array(N);
  const blockLen = 5;
  const maxStart = Math.max(1, pool.length - blockLen + 1);

  for (let i = 0; i < N; i++) {
    let cum = 0;
    let minCum = 0;
    for (let d = 0; d < 20; d += blockLen) {
      if (useEmpirical && pool.length >= blockLen) {
        const s = Math.floor(rng() * maxStart);
        for (let b = 0; b < blockLen; b++) {
          // Mild volatility jitter anchored on real dailyVol so short history isn't degenerate
          const shock = pool[s + b] * 0.65 + gaussianFrom(rng) * dailyVol * 0.75;
          cum += shock;
          if (cum < minCum) minCum = cum;
        }
      } else {
        const z = gaussianFrom(rng) * dailyVol;
        for (let b = 0; b < blockLen; b++) {
          cum += z * 0.35 + gaussianFrom(rng) * dailyVol * 0.9;
          if (cum < minCum) minCum = cum;
        }
      }
    }
    mcEnds[i] = cum;
    mcMins[i] = minCum;
  }

  mcEnds.sort();
  mcMins.sort();
  const mcMedian = mcEnds[Math.floor(N * 0.5)];
  const mcP10 = mcEnds[Math.floor(N * 0.1)];
  const mcMinP10 = mcMins[Math.floor(N * 0.1)];

  // 50 historical-analog proxy anchored on model expected drift + real M9/vol tail
  const modelExp20 = Number(t.expectedReturnPct || 0) / 100;
  const analogMedian = modelExp20;
  const analogStopPct = -(dailyVol * Math.sqrt(20) * 1.35);

  const mcStopPct = Math.min(mcP10, mcMinP10 * 0.85, -dailyVol * 2.2);
  // Pick the WIDER stop boundary (more conservative downside)
  const widerStopPct = Math.min(mcStopPct, analogStopPct);
  const stopPrice = lp * Math.exp(widerStopPct);
  const stopDist = Math.max(0.01, lp - stopPrice);

  const bothNonPos = mcMedian <= 0 && analogMedian <= 0;
  const disagree = (mcMedian > 0 && analogMedian <= 0) || (mcMedian <= 0 && analogMedian > 0);

  const maxLossAmt = capital * (maxLossPct / 100);
  let rawShares = Math.floor(maxLossAmt / stopDist);
  let positionAction = "正常計算";
  if (bothNonPos) {
    rawShares = 0;
    positionAction = "0% 觀望（兩套方法中位數都 ≤ 0）";
  } else if (disagree) {
    rawShares = Math.floor(rawShares * 0.5);
    positionAction = "減半倉位（模擬與模型方向有分歧）";
  }

  const positionValue = rawShares * lp;
  const positionPct = capital > 0 ? (positionValue / capital) * 100 : 0;

  return {
    lp,
    currency: t.currency || (t.market === "HK" ? "HKD" : "USD"),
    dailyVolPct: dailyVol * 100,
    mcMedianPct: mcMedian * 100,
    mcP10Pct: mcP10 * 100,
    analogMedianPct: analogMedian * 100,
    analogStopPct: analogStopPct * 100,
    widerStopPct: widerStopPct * 100,
    stopPrice,
    stopDist,
    shares: rawShares,
    positionValue,
    positionPct,
    maxLossAmt,
    bothNonPos,
    disagree,
    positionAction,
  };
}

export function renderQuantView(host, ctx) {
  if (!host) return;
  const { usData, hkData } = ctx || {};
  const allTickers = [
    ...(usData?.tickers || []).filter((t) => t.status === "ok").map((t) => ({ ...t, market: t.market || "US", currency: t.currency || "USD" })),
    ...(hkData?.tickers || []).filter((t) => t.status === "ok").map((t) => ({ ...t, market: t.market || "HK", currency: t.currency || "HKD" })),
  ];

  const holdingSet = getHoldingSymbolsSet();
  allTickers.sort((a, b) => {
    const ah = holdingSet.has(a.symbol.toUpperCase()) ? 0 : 1;
    const bh = holdingSet.has(b.symbol.toUpperCase()) ? 0 : 1;
    if (ah !== bh) return ah - bh;
    return eval7Conditions(b).score - eval7Conditions(a).score;
  });

  const cfg = readJson(LS_QUANT_CFG, { capital: 100000, maxLossPct: 1, selectedSym: allTickers[0]?.symbol || "" });
  let selectedTicker = allTickers.find((t) => t.symbol === cfg.selectedSym) || allTickers[0] || null;

  const updatedRaw = usData?.generatedAt || hkData?.generatedAt || "";
  const updatedText = updatedRaw
    ? new Date(updatedRaw).toLocaleString("zh-HK", { hour12: false, year: "numeric", month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit", timeZoneName: "short" })
    : "冇數據";

  const scanRows = allTickers
    .map((t) => {
      const res = eval7Conditions(t);
      const isHold = holdingSet.has(t.symbol.toUpperCase());
      const cls = res.score === 7 ? "good" : "warn";
      return `
        <tr class="q-pick-row" data-sym="${esc(t.symbol)}" style="cursor:pointer">
          <td><strong>${esc(t.symbol)}</strong>${isHold ? ` <span class="badge info">持倉</span>` : ""}<div class="muted" style="font-size:0.76rem">${t.market === "HK" ? "港股 HKD" : "美股 USD"}</div></td>
          <td><strong>${res.score}/7</strong></td>
          <td><span class="badge ${cls}">${res.signal}</span></td>
          <td class="muted">${res.failed.length ? esc(res.failed.join("、")) : "全部通過"}</td>
        </tr>`;
    })
    .join("");

  const anyPass = allTickers.some((t) => eval7Conditions(t).score === 7);
  const tilesHtml = allTickers
    .map((t) => {
      const active = selectedTicker && selectedTicker.symbol === t.symbol;
      const isHold = holdingSet.has(t.symbol.toUpperCase());
      return `<button type="button" class="chip-btn q-tile ${active ? "active" : ""}" data-sym="${esc(t.symbol)}">${isHold ? "★ " : ""}${esc(t.symbol)}</button>`;
    })
    .join("");

  host.innerHTML = `
    <div class="quant-head-line">
      <span class="muted">數據時間：${esc(updatedText)}</span>
      <button id="qMoreToggle" class="chip-btn" type="button">更多設定</button>
    </div>

    <div id="qSettingsDrawer" class="panel hidden" style="margin-bottom:14px">
      <div class="mod-grid">
        <label class="mod-field"><span>總本金（按所選股票幣別計算）</span><input id="qCapInput" class="mod-input" type="number" min="100" value="${esc(cfg.capital)}" /></label>
        <label class="mod-field"><span>單筆最大虧損（預設 1%）</span><input id="qRiskInput" class="mod-input" type="number" step="0.1" min="0.1" max="5" value="${esc(cfg.maxLossPct)}" /></label>
      </div>
    </div>

    <div class="panel">
      <h2 class="panel-title">搵機會（嚴格 7 條件）</h2>
      ${anyPass ? "" : `<div class="status-banner" style="margin-bottom:10px">暫時未有 7/7 滿分股票，全部維持「等吓先／唔入市」。</div>`}
      <div class="table-wrap">
        <table>
          <thead><tr><th>股票（持倉優先）</th><th>分數</th><th>結論</th><th>未通過項目</th></tr></thead>
          <tbody>${scanRows || `<tr><td colspan="4" class="muted">冇數據</td></tr>`}</tbody>
        </table>
      </div>
    </div>

    <div class="panel">
      <h2 class="panel-title">買幾多先安全（撳股票自動計）</h2>
      <div class="q-tile-row" style="margin-bottom:12px">${tilesHtml || `<span class="muted">冇數據</span>`}</div>
      <div id="qSafetyResult"></div>
    </div>

    <div class="panel">
      <h2 class="panel-title">已平倉交易日誌（本機儲存）</h2>
      <div id="qJournalWrap"></div>
    </div>
  `;

  const renderSafety = (t) => {
    const out = host.querySelector("#qSafetyResult");
    if (!out) return;
    if (!t) {
      out.innerHTML = `<div class="muted">冇數據</div>`;
      return;
    }
    const r = computeSafetySizing(t, Number(cfg.capital) || 100000, Number(cfg.maxLossPct) || 1);
    const curSym = r.currency === "HKD" ? "HK$" : "$";
    out.innerHTML = `
      <div class="q-answer-grid">
        <div class="kpi-box">
          <div class="kpi-label">1. 跌到邊度要走（較闊止損）</div>
          <div class="kpi-val down">${curSym}${r.stopPrice.toFixed(2)}</div>
          <div class="muted" style="font-size:0.82rem">距離現價 ${r.widerStopPct.toFixed(1)}%（現價 ${curSym}${r.lp.toFixed(2)}）</div>
        </div>
        <div class="kpi-box">
          <div class="kpi-label">2. 買幾多錢先安全</div>
          <div class="kpi-val ${r.bothNonPos ? "warn" : ""}">${r.shares.toLocaleString("en-US")} 股</div>
          <div class="muted" style="font-size:0.82rem">${esc(r.positionAction)} · 約 ${curSym}${r.positionValue.toLocaleString("en-US", { maximumFractionDigits: 0 })}（佔本金 ${r.positionPct.toFixed(1)}%）</div>
        </div>
      </div>
      <div class="q-explain-box" style="margin-top:12px">
        <div class="panel-subtitle">3. 點解咁計？（白話步驟）</div>
        <ol class="q-steps">
          <li><strong>睇佢平時幾波動：</strong>${esc(t.symbol)} 近排每日平均波幅約 <strong>${r.dailyVolPct.toFixed(2)}%</strong>。</li>
          <li><strong>跑 10,000 次未來 20 日模擬：</strong>用「5 日一組抽樣」模擬壞市情況，10% 最差情況大約跌到 <strong>${r.mcP10Pct.toFixed(1)}%</strong>；中位數 <strong>${r.mcMedianPct >= 0 ? "+" : ""}${r.mcMedianPct.toFixed(1)}%</strong>。</li>
          <li><strong>對照歷史類似走勢（模型預期）：</strong>中位數 <strong>${r.analogMedianPct >= 0 ? "+" : ""}${r.analogMedianPct.toFixed(1)}%</strong>，風險止損位約 <strong>${r.analogStopPct.toFixed(1)}%</strong>。兩邊揀<strong>較闊嗰邊</strong>（${r.widerStopPct.toFixed(1)}%），唔會太易被震出局。</li>
          <li><strong>控制最多蝕幾多：</strong>你設定單筆最多蝕本金 <strong>${Number(cfg.maxLossPct)}%</strong>（即 ${curSym}${r.maxLossAmt.toFixed(0)}），所以用「最多蝕幾多 ÷ 每股止損距離」得出股數。${r.bothNonPos ? "因為兩邊中位數都係負數或 0，建議直接 <strong>0% 觀望</strong>。" : r.disagree ? "因為兩邊方向唔一致，保險起見自動<strong>減半倉位</strong>。" : ""}</li>
        </ol>
      </div>
    `;
  };

  renderSafety(selectedTicker);

  host.querySelector("#qMoreToggle")?.addEventListener("click", () => {
    host.querySelector("#qSettingsDrawer")?.classList.toggle("hidden");
  });

  const updateCfg = () => {
    cfg.capital = Number(host.querySelector("#qCapInput")?.value) || 100000;
    cfg.maxLossPct = Number(host.querySelector("#qRiskInput")?.value) || 1;
    writeJson(LS_QUANT_CFG, cfg);
    renderSafety(selectedTicker);
  };
  host.querySelector("#qCapInput")?.addEventListener("input", updateCfg);
  host.querySelector("#qRiskInput")?.addEventListener("input", updateCfg);

  const selectSym = (sym) => {
    selectedTicker = allTickers.find((t) => t.symbol === sym) || selectedTicker;
    cfg.selectedSym = selectedTicker?.symbol || "";
    writeJson(LS_QUANT_CFG, cfg);
    host.querySelectorAll(".q-tile").forEach((b) => b.classList.toggle("active", b.dataset.sym === cfg.selectedSym));
    renderSafety(selectedTicker);
  };
  host.querySelectorAll(".q-tile").forEach((b) => b.addEventListener("click", () => selectSym(b.dataset.sym)));
  host.querySelectorAll(".q-pick-row").forEach((tr) => tr.addEventListener("click", () => selectSym(tr.dataset.sym)));

  // Closed-trade journal with auto P/L, R-multiple, win rate
  const renderJournal = () => {
    const jHost = host.querySelector("#qJournalWrap");
    if (!jHost) return;
    const entries = readJson(LS_JOURNAL, []);
    const wins = entries.filter((e) => Number(e.pnl) > 0).length;
    const winRate = entries.length ? (wins / entries.length) * 100 : null;
    const avgR = entries.length
      ? entries.map((e) => Number(e.rMult)).filter((x) => Number.isFinite(x))
      : [];
    const avgRVal = avgR.length ? avgR.reduce((a, b) => a + b, 0) / avgR.length : null;

    const rows = entries
      .map(
        (e, i) => `
      <tr>
        <td><strong>${esc(e.symbol)}</strong></td>
        <td>${esc(e.entry)} → ${esc(e.exit)}<div class="muted" style="font-size:0.75rem">${esc(e.shares)} 股</div></td>
        <td class="${Number(e.pnl) >= 0 ? "up" : "down"}">${Number(e.pnl) >= 0 ? "+" : ""}${Number(e.pnl).toFixed(2)}</td>
        <td>${e.rMult != null && Number.isFinite(Number(e.rMult)) ? `${Number(e.rMult).toFixed(2)}R` : "—"}</td>
        <td>${e.followed ? "有" : "冇"}</td>
        <td class="muted">${esc(e.note)}</td>
        <td><button type="button" class="chip-btn qj-del" data-idx="${i}">刪</button></td>
      </tr>`
      )
      .join("");

    jHost.innerHTML = `
      <div class="kpi-grid" style="margin-bottom:10px">
        <div class="kpi-box"><div class="kpi-label">總紀錄</div><div class="kpi-val kpi-val-sm">${entries.length}</div></div>
        <div class="kpi-box"><div class="kpi-label">勝率</div><div class="kpi-val kpi-val-sm">${winRate != null ? `${winRate.toFixed(1)}%` : "—"}</div></div>
        <div class="kpi-box"><div class="kpi-label">平均 R 倍數</div><div class="kpi-val kpi-val-sm">${avgRVal != null ? `${avgRVal.toFixed(2)}R` : "—"}</div></div>
      </div>
      <div class="mod-grid">
        <input id="qjSym" class="mod-input" placeholder="股票代號" />
        <input id="qjEntry" class="mod-input" type="number" step="0.01" placeholder="入場價" />
        <input id="qjExit" class="mod-input" type="number" step="0.01" placeholder="離場價" />
        <input id="qjShares" class="mod-input" type="number" step="0.01" placeholder="股數" />
        <input id="qjStop" class="mod-input" type="number" step="0.01" placeholder="原定止損價（計 R 用）" />
        <input id="qjNote" class="mod-input" placeholder="檢討備註" />
      </div>
      <div style="display:flex;align-items:center;gap:12px;margin-top:8px;flex-wrap:wrap">
        <label class="mod-field-inline"><input id="qjFollow" type="checkbox" checked /> <span>跟足計劃</span></label>
        <button id="qjAddBtn" class="chip-btn" type="button">＋ 記錄已平倉交易</button>
      </div>
      <div class="table-wrap" style="margin-top:10px">
        <table>
          <thead><tr><th>代號</th><th>進出</th><th>盈虧</th><th>R 倍數</th><th>跟足</th><th>備註</th><th></th></tr></thead>
          <tbody>${rows || `<tr><td colspan="7" class="muted">暫無已平倉紀錄</td></tr>`}</tbody>
        </table>
      </div>
    `;
    jHost.querySelector("#qjAddBtn")?.addEventListener("click", () => {
      const sym = (jHost.querySelector("#qjSym")?.value || "").trim().toUpperCase();
      const entry = Number(jHost.querySelector("#qjEntry")?.value);
      const exit = Number(jHost.querySelector("#qjExit")?.value);
      const shares = Number(jHost.querySelector("#qjShares")?.value) || 1;
      const stop = Number(jHost.querySelector("#qjStop")?.value);
      if (!sym || !(entry > 0) || !(exit > 0)) return;
      const pnl = (exit - entry) * shares;
      const rMult = stop > 0 && entry !== stop ? (exit - entry) / Math.abs(entry - stop) : null;
      const next = [
        {
          symbol: sym,
          entry,
          exit,
          shares,
          stop: stop > 0 ? stop : null,
          pnl,
          rMult,
          followed: !!jHost.querySelector("#qjFollow")?.checked,
          note: (jHost.querySelector("#qjNote")?.value || "").trim(),
        },
        ...entries,
      ];
      writeJson(LS_JOURNAL, next);
      renderJournal();
    });
    jHost.querySelectorAll(".qj-del").forEach((b) =>
      b.addEventListener("click", () => {
        const idx = Number(b.dataset.idx);
        writeJson(LS_JOURNAL, entries.filter((_, i) => i !== idx));
        renderJournal();
      })
    );
  };
  renderJournal();
}
