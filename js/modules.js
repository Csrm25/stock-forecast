// Additional Cantonese modules for stock-forecast (v=20270102m)
// Pure OLED aesthetic, zero fabricated data, localStorage-persisted user state.

import { buildAnalogSvgHtml } from "./charts.js?v=20270102m";

const LS_WATCHLIST = "sf_watchlist_v1";
const LS_JOURNAL = "sf_journal_v1";
const LS_FX_PAIRS = "sf_fx_pairs_v1";

const DEFAULT_FX_PAIRS = [
  { pair: "NZD/HKD", unit: 1, label: "紐元 / 港元" },
  { pair: "USD/HKD", unit: 1, label: "美元 / 港元" },
  { pair: "GBP/HKD", unit: 1, label: "英鎊 / 港元" },
  { pair: "EUR/HKD", unit: 1, label: "歐元 / 港元" },
  { pair: "JPY/HKD", unit: 100, label: "日圓(每100) / 港元" },
  { pair: "AUD/HKD", unit: 1, label: "澳元 / 港元" },
  { pair: "CNY/HKD", unit: 1, label: "人民幣 / 港元" },
];

const MODEL_ORDER = [
  "M1_trend",
  "M2_meanRev",
  "M3_momentum",
  "M4_volatility",
  "M5_sentiment",
  "M6_binaryML",
  "M7_gbdt",
  "M8_ridge",
  "M9_monteCarlo",
];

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
    const raw = localStorage.getItem(key);
    return raw ? JSON.parse(raw) : fallback;
  } catch {
    return fallback;
  }
}

function writeJson(key, val) {
  try {
    localStorage.setItem(key, JSON.stringify(val));
  } catch {
    // ignore storage quota errors
  }
}

export function getUsMarketStatus(now = new Date()) {
  try {
    const parts = new Intl.DateTimeFormat("en-US", {
      timeZone: "America/New_York",
      weekday: "short",
      hour: "2-digit",
      minute: "2-digit",
      hour12: false,
    }).formatToParts(now);
    const get = (t) => parts.find((p) => p.type === t)?.value || "";
    const wd = get("weekday");
    if (wd === "Sat" || wd === "Sun") {
      return { label: "收市（週末）", cls: "" };
    }
    const mins = Number(get("hour")) * 60 + Number(get("minute"));
    if (mins >= 240 && mins < 570) return { label: "盤前", cls: "warn" };
    if (mins >= 570 && mins < 960) return { label: "開市", cls: "good" };
    if (mins >= 960 && mins < 1200) return { label: "盤後", cls: "warn" };
    return { label: "收市", cls: "" };
  } catch {
    return { label: "延遲或收市價", cls: "" };
  }
}

export function isChasingHigh(t) {
  const rsi = t?.indicators?.rsi14;
  return rsi != null && Number(rsi) >= 70;
}

export function renderVotingBar(t) {
  const models = t?.models || {};
  const cells = MODEL_ORDER.map((k, i) => {
    const m = models[k];
    const label = `M${i + 1}`;
    if (!m) {
      return `<span class="vote-cell vote-none" title="${label}: 未投票"><span class="vote-bar" style="height:4px"></span><span class="vote-sym">·</span></span>`;
    }
    const w = Math.max(0.05, Math.min(1, Number(m.weight ?? 0.1)));
    const h = Math.round(6 + w * 26);
    if (k === "M4_volatility") {
      return `<span class="vote-cell vote-vol" title="${label}: 波動/風險"><span class="vote-bar" style="height:${h}px"></span><span class="vote-sym">〜</span></span>`;
    }
    const ret = Number(m.expectedReturnPct ?? 0);
    if (Math.abs(ret) < 0.75) {
      return `<span class="vote-cell vote-none" title="${label}: 偏弱/中性 (${ret.toFixed(2)}%)"><span class="vote-bar" style="height:${Math.max(4, Math.round(h * 0.6))}px"></span><span class="vote-sym">–</span></span>`;
    }
    const up = ret > 0;
    return `<span class="vote-cell ${up ? "vote-up" : "vote-down"}" title="${label}: ${up ? "睇好" : "睇淡"} (${m.expectedReturnPct ?? "—"}%)"><span class="vote-bar" style="height:${h}px"></span><span class="vote-sym">${up ? "▲" : "▼"}</span></span>`;
  }).join("");
  return `<div class="vote-strip" aria-label="M1–M9 投票">${cells}</div>`;
}

export function normalizeWatchSymbol(raw, market = "US") {
  const s = String(raw || "").trim().toUpperCase();
  if (market === "HK") {
    if (/^\d{1,5}$/.test(s)) return `${s.padStart(4, "0")}.HK`;
    if (/^\d{1,5}\.HK$/.test(s)) return `${s.split(".")[0].padStart(4, "0")}.HK`;
    return s;
  }
  return s;
}

export function isValidWatchSymbol(sym, market = "US") {
  if (market === "HK") {
    return /^\d{4,5}\.HK$/.test(sym);
  }
  return /^[A-Z][A-Z0-9.-]{0,9}$/.test(sym);
}

function wlKeyFor(market = "US") {
  return market === "HK" ? "sf_watchlist_hk_v2" : LS_WATCHLIST;
}

export function loadWatchlist(defaultSymbols, market = "US") {
  const saved = readJson(wlKeyFor(market), null);
  if (Array.isArray(saved) && saved.length > 0) return saved;
  return [...defaultSymbols];
}

export function saveWatchlist(list, market = "US") {
  writeJson(wlKeyFor(market), list);
}

export function addToMarketWatchlist(market, rawSymbol) {
  if (market === "FX") {
    const clean = String(rawSymbol || "").trim().toUpperCase();
    if (!clean) return;
    const saved = readJson(LS_FX_PAIRS, DEFAULT_FX_PAIRS);
    if (!saved.some((p) => String(p.pair).toUpperCase() === clean)) {
      writeJson(LS_FX_PAIRS, [...saved, { pair: clean, unit: clean.startsWith("JPY") ? 100 : 1, label: clean }]);
    }
    return;
  }
  const m = market === "HK" ? "HK" : "US";
  const sym = normalizeWatchSymbol(rawSymbol, m);
  if (!isValidWatchSymbol(sym, m)) return;
  const saved = readJson(wlKeyFor(m), []);
  if (!saved.includes(sym)) {
    writeJson(wlKeyFor(m), [...saved, sym]);
  }
}

export function renderWatchlistEditor(host, list, tickersBySymbol, onChange, market = "US") {
  if (!host) return;
  const countEl = document.getElementById("tickerCount");
  if (countEl) countEl.textContent = `${list.length} 隻股票`;
  const schedLabel = market === "HK" ? "香港 08:00 / 16:30" : "美東 09:00 / 16:30";
  const placeholder = market === "HK" ? "輸入港股代號（例如 0700、700、9988.HK）" : "輸入美股代號（例如 NVDA、BRK.B）";

  const rows = list
    .map((sym, idx) => {
      const hasData = !!tickersBySymbol[sym];
      return `
        <div class="wl-row">
          <div class="wl-sym"><strong>${esc(sym)}</strong> ${hasData ? `<span class="badge good">已連線</span>` : `<span class="badge warn">等緊下次更新先有數據（${schedLabel}）</span>`}</div>
          <div class="wl-actions">
            <button type="button" class="chip-btn wl-up" data-idx="${idx}" ${idx === 0 ? "disabled" : ""}>↑</button>
            <button type="button" class="chip-btn wl-down" data-idx="${idx}" ${idx === list.length - 1 ? "disabled" : ""}>↓</button>
            <button type="button" class="chip-btn wl-del" data-idx="${idx}">移除</button>
          </div>
        </div>
      `;
    })
    .join("");
  host.innerHTML = `
    <div class="wl-add-row">
      <input id="wlInput" class="mod-input" type="text" placeholder="${placeholder}" maxlength="12" />
      <button id="wlAddBtn" class="chip-btn" type="button">＋ 新增</button>
    </div>
    <div id="wlMsg" class="osc-note hidden" style="margin-bottom:8px;color:#ff453a"></div>
    <div class="wl-list">${rows || `<div class="muted">觀察清單係空的</div>`}</div>
    <div class="osc-note" style="margin-top:8px">清單儲存在本機 localStorage，美股／港股分開管理。新加入但後端未計算的股票會標示「等緊下次更新先有數據」。</div>
  `;
  const msgEl = host.querySelector("#wlMsg");
  const showMsg = (text) => {
    if (!msgEl) return;
    msgEl.textContent = text;
    msgEl.classList.remove("hidden");
  };
  const add = () => {
    const inp = host.querySelector("#wlInput");
    const sym = normalizeWatchSymbol(inp?.value || "", market);
    if (!isValidWatchSymbol(sym, market)) {
      showMsg(market === "HK" ? "港股代號格式無效，請輸入例如 700、0700 或 0700.HK。" : "美股代號格式無效，請輸入例如 MSFT、BRK.B。");
      return;
    }
    if (list.includes(sym)) {
      showMsg(`${sym} 已經喺觀察清單入面，唔會重複加入。`);
      return;
    }
    onChange([...list, sym]);
  };
  host.querySelector("#wlAddBtn")?.addEventListener("click", add);
  host.querySelector("#wlInput")?.addEventListener("keydown", (e) => {
    if (e.key === "Enter") add();
  });
  host.querySelectorAll(".wl-up").forEach((btn) =>
    btn.addEventListener("click", () => {
      const i = Number(btn.dataset.idx);
      if (i <= 0) return;
      const next = [...list];
      [next[i - 1], next[i]] = [next[i], next[i - 1]];
      onChange(next);
    })
  );
  host.querySelectorAll(".wl-down").forEach((btn) =>
    btn.addEventListener("click", () => {
      const i = Number(btn.dataset.idx);
      if (i >= list.length - 1) return;
      const next = [...list];
      [next[i + 1], next[i]] = [next[i], next[i + 1]];
      onChange(next);
    })
  );
  host.querySelectorAll(".wl-del").forEach((btn) =>
    btn.addEventListener("click", () => {
      const i = Number(btn.dataset.idx);
      const next = list.filter((_, idx) => idx !== i);
      onChange(next);
    })
  );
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
  const rsSpy = sig.relativeStrength20d?.vsSpyPct != null ? Number(sig.relativeStrength20d.vsSpyPct) : null;
  const tp = t.takeProfit != null ? Number(t.takeProfit) : null;
  const sl = t.stopLoss != null ? Number(t.stopLoss) : null;
  const rr = tp != null && sl != null && lp > sl ? (tp - lp) / (lp - sl) : null;

  const checks = [
    { name: "企穩 MA50", pass: ma50 != null && lp > ma50 },
    { name: "MA20 > MA50", pass: ma20 != null && ma50 != null && ma20 > ma50 },
    { name: "RSI 健康 (45–68)", pass: rsi != null && rsi >= 45 && rsi <= 68 },
    { name: "MACD 柱狀圖正數", pass: macd != null && macd > 0 },
    { name: "成交量高於均量", pass: volRatio != null && volRatio >= 1.0 },
    { name: "跑贏大市 SPY", pass: rsSpy != null && rsSpy > 0 },
    { name: "風報比 R:R ≥ 1:2", pass: rr != null && rr >= 2.0 },
  ];
  const score = checks.filter((c) => c.pass).length;
  const failed = checks.filter((c) => !c.pass).map((c) => c.name);
  return { score, failed, rr, signal: score === 7 ? "符合條件" : "觀望 / 空倉" };
}

export function renderQuantView(tickers) {
  const scanHost = document.getElementById("quantScannerWrap");
  const sizerHost = document.getElementById("positionSizerWrap");
  const journalHost = document.getElementById("tradingJournalWrap");
  if (!scanHost || !sizerHost || !journalHost) return;

  const rows = (tickers || [])
    .filter((t) => t.status === "ok")
    .map((t) => {
      const res = eval7Conditions(t);
      const cls = res.score === 7 ? "good" : "warn";
      return `
        <tr>
          <td><strong>${esc(t.symbol)}</strong></td>
          <td>${res.score}/7</td>
          <td><span class="badge ${cls}">${res.signal}</span></td>
          <td class="muted">${res.failed.length ? esc(res.failed.join("、")) : "全部通過"}</td>
        </tr>
      `;
    })
    .join("");
  const anyPass = (tickers || []).some((t) => t.status === "ok" && eval7Conditions(t).score === 7);
  scanHost.innerHTML = `
    ${anyPass ? "" : `<div class="status-banner" style="margin-bottom:10px">暫時冇合資格訊號（嚴格 7/7 未達標，維持觀望 / 空倉）</div>`}
    <div class="table-wrap">
      <table>
        <thead><tr><th>股票</th><th>條件</th><th>狀態</th><th>未通過項目</th></tr></thead>
        <tbody>${rows || `<tr><td colspan="4" class="muted">冇數據</td></tr>`}</tbody>
      </table>
    </div>
  `;

  sizerHost.innerHTML = `
    <div class="mod-grid">
      <label class="mod-field"><span>本金 (USD)</span><input id="psCapital" class="mod-input" type="number" value="10000" min="0" /></label>
      <label class="mod-field"><span>單筆風險 (%)</span><input id="psRiskPct" class="mod-input" type="number" value="1" step="0.1" min="0.1" max="10" /></label>
      <label class="mod-field"><span>入場價</span><input id="psEntry" class="mod-input" type="number" value="100" step="0.01" /></label>
      <label class="mod-field"><span>止損價</span><input id="psStop" class="mod-input" type="number" value="95" step="0.01" /></label>
      <label class="mod-field"><span>目標 TP1</span><input id="psTp1" class="mod-input" type="number" value="110" step="0.01" /></label>
      <label class="mod-field"><span>目標 TP2</span><input id="psTp2" class="mod-input" type="number" value="120" step="0.01" /></label>
    </div>
    <div id="psOutput" class="kpi-grid" style="margin-top:12px"></div>
    <div id="psWarn" class="status-banner hidden" style="margin-top:10px"></div>
  `;
  const calcPs = () => {
    const cap = Number(document.getElementById("psCapital").value) || 0;
    const riskPct = Number(document.getElementById("psRiskPct").value) || 0;
    const entry = Number(document.getElementById("psEntry").value) || 0;
    const stop = Number(document.getElementById("psStop").value) || 0;
    const tp1 = Number(document.getElementById("psTp1").value) || 0;
    const tp2 = Number(document.getElementById("psTp2").value) || 0;
    const riskPerShare = Math.max(0, entry - stop);
    const totalRisk = (cap * riskPct) / 100;
    const shares = riskPerShare > 0 ? Math.floor(totalRisk / riskPerShare) : 0;
    const rr = riskPerShare > 0 ? (tp1 - entry) / riskPerShare : 0;
    document.getElementById("psOutput").innerHTML = `
      <div class="kpi-box"><div class="kpi-label">建議股數</div><div class="kpi-val">${shares}</div></div>
      <div class="kpi-box"><div class="kpi-label">每股風險</div><div class="kpi-val down">$${riskPerShare.toFixed(2)}</div></div>
      <div class="kpi-box"><div class="kpi-label">總風險</div><div class="kpi-val down">$${totalRisk.toFixed(2)}</div></div>
      <div class="kpi-box"><div class="kpi-label">風報比 (TP1 / TP2)</div><div class="kpi-val ${rr >= 2 ? "up" : "down"}">1:${rr.toFixed(2)}</div></div>
    `;
    const warn = document.getElementById("psWarn");
    if (rr < 2) {
      warn.classList.remove("hidden");
      warn.textContent = `風險警告：R:R = 1:${rr.toFixed(2)}（低於 1:2，唔建議執行）`;
    } else {
      warn.classList.add("hidden");
    }
  };
  sizerHost.querySelectorAll("input").forEach((inp) => inp.addEventListener("input", calcPs));
  calcPs();

  const renderJournal = () => {
    const entries = readJson(LS_JOURNAL, []);
    const jRows = entries
      .map(
        (e, i) => `
      <tr>
        <td><strong>${esc(e.symbol)}</strong></td>
        <td>${esc(e.entry)} → ${esc(e.exit)}</td>
        <td class="${Number(e.pnl) >= 0 ? "up" : "down"}">${esc(e.pnl)}</td>
        <td>${e.followed ? "有" : "冇"}</td>
        <td class="muted">${esc(e.note)}</td>
        <td><button type="button" class="chip-btn j-del" data-idx="${i}">刪除</button></td>
      </tr>`
      )
      .join("");
    journalHost.innerHTML = `
      <div class="mod-grid">
        <input id="jSym" class="mod-input" placeholder="股票代號" />
        <input id="jEntry" class="mod-input" placeholder="入場價" />
        <input id="jExit" class="mod-input" placeholder="離場價" />
        <input id="jPnl" class="mod-input" placeholder="盈虧 (P/L)" />
        <input id="jNote" class="mod-input" placeholder="備註" />
        <label class="mod-field-inline"><input id="jFollow" type="checkbox" checked /> <span>跟足計劃</span></label>
      </div>
      <button id="jAddBtn" class="chip-btn" type="button" style="margin-top:8px">＋ 記錄交易</button>
      <div class="table-wrap" style="margin-top:10px">
        <table>
          <thead><tr><th>代號</th><th>進出</th><th>盈虧</th><th>跟足計劃</th><th>備註</th><th></th></tr></thead>
          <tbody>${jRows || `<tr><td colspan="6" class="muted">暫無交易紀錄</td></tr>`}</tbody>
        </table>
      </div>
    `;
    journalHost.querySelector("#jAddBtn")?.addEventListener("click", () => {
      const sym = (journalHost.querySelector("#jSym").value || "").trim().toUpperCase();
      if (!sym) return;
      const next = [
        {
          symbol: sym,
          entry: journalHost.querySelector("#jEntry").value || "—",
          exit: journalHost.querySelector("#jExit").value || "—",
          pnl: journalHost.querySelector("#jPnl").value || "0",
          followed: !!journalHost.querySelector("#jFollow").checked,
          note: journalHost.querySelector("#jNote").value || "",
        },
        ...entries,
      ];
      writeJson(LS_JOURNAL, next);
      renderJournal();
    });
    journalHost.querySelectorAll(".j-del").forEach((b) =>
      b.addEventListener("click", () => {
        const idx = Number(b.dataset.idx);
        writeJson(LS_JOURNAL, entries.filter((_, i) => i !== idx));
        renderJournal();
      })
    );
  };
  renderJournal();
}

let _cachedFxData = null;

function formatFxTime(asOf, fallback = "冇數據") {
  if (!asOf) return fallback;
  try {
    return new Date(asOf).toLocaleString("zh-HK", {
      hour12: false,
      month: "numeric",
      day: "numeric",
      hour: "2-digit",
      minute: "2-digit",
    });
  } catch {
    return fallback;
  }
}

function scaleFxLive(liveRaw, info, pairMeta) {
  if (liveRaw == null || !Number.isFinite(Number(liveRaw))) return null;
  const raw = Number(liveRaw);
  const unit = Number(info?.unit || pairMeta?.unit || 1);
  if (unit > 1 && info?.rate != null && Number(info.rate) > raw * 5) return raw * unit;
  return raw;
}

function buildFxSparkSvg(dailyPath = [], refRate = null) {
  const pts = (dailyPath || [])
    .filter((d) => d && d.price != null && Number.isFinite(Number(d.price)))
    .map((d) => Number(d.price));
  if (pts.length < 2) {
    return `<div class="muted" style="font-size:0.74rem;padding:8px 0">暫無趨勢路徑數據</div>`;
  }
  const w = 320;
  const h = 76;
  const padL = 6;
  const padR = 54;
  const padT = 10;
  const padB = 10;
  const ref = refRate != null && Number.isFinite(Number(refRate)) ? Number(refRate) : pts[0];
  const all = [...pts, ref];
  const lo = Math.min(...all);
  const hi = Math.max(...all);
  const padV = (hi - lo) * 0.16 || 0.001;
  const minV = lo - padV;
  const maxV = hi + padV;
  const toX = (i) => padL + (i / (pts.length - 1)) * (w - padL - padR);
  const toY = (v) => padT + (1 - (v - minV) / (maxV - minV)) * (h - padT - padB);
  const up = pts[pts.length - 1] >= ref;
  const stroke = up ? "#30D158" : "#FF453A";
  const poly = pts.map((v, i) => `${toX(i).toFixed(1)},${toY(v).toFixed(1)}`).join(" ");
  const refY = toY(ref);

  const candidates = [
    { val: hi, y: padT + 4, cls: "fx-spark-lbl", prio: 2 },
    { val: ref, y: Math.max(padT + 14, Math.min(h - padB - 12, refY)), cls: "fx-spark-lbl-ref", prio: 3 },
    { val: lo, y: h - padB - 2, cls: "fx-spark-lbl", prio: 1 },
  ];
  const kept = [];
  for (const c of candidates.sort((a, b) => b.prio - a.prio)) {
    const base = Math.max(Math.abs(c.val), 1e-6);
    const dup = kept.some((k) => Math.abs(k.val - c.val) / base < 0.003 || Math.abs(k.y - c.y) < 14);
    if (!dup) kept.push(c);
  }
  const labels = kept
    .map((c) => `<text class="${c.cls}" x="${w - padR + 6}" y="${(c.y + 3).toFixed(1)}" font-size="10.5" font-weight="600">${c.val.toFixed(4)}</text>`)
    .join("");
  return `<svg class="fx-spark-svg" viewBox="0 0 ${w} ${h}" preserveAspectRatio="xMidYMid meet" role="img" aria-label="外匯預測走勢">
    <line x1="${padL}" y1="${refY.toFixed(1)}" x2="${w - padR}" y2="${refY.toFixed(1)}" stroke="rgba(199,199,204,0.4)" stroke-width="1" stroke-dasharray="3 3" />
    <polyline points="${poly}" fill="none" stroke="${stroke}" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" />
    <circle cx="${toX(pts.length - 1).toFixed(1)}" cy="${toY(pts[pts.length - 1]).toFixed(1)}" r="3.2" fill="${stroke}" />
    ${labels}
  </svg>`;
}

function buildFxFourFactorCard(macro = {}) {
  const spread = macro.termSpread10y13w != null ? Number(macro.termSpread10y13w) : null;
  const spreadPct = spread != null ? Math.max(5, Math.min(95, 50 + spread * 18)) : 0;
  const dxyChg = macro.dxy5dChgPct != null ? Number(macro.dxy5dChgPct) : null;
  const dxyPct = dxyChg != null ? Math.max(5, Math.min(95, 50 + dxyChg * 10)) : 0;

  return `
    <div class="fx-factor-card" aria-label="貨幣四因子框架">
      <div class="fx-factor-head">
        <strong>貨幣四因子框架（獨立於股票 M1–M9）</strong>
        <span class="badge info">宏觀 / 資金分層</span>
      </div>
      <div class="fx-factor-row">
        <div class="fx-factor-label">息差 / 美債利差</div>
        <div class="fx-factor-bar">${spread != null ? `<span class="fx-factor-fill good" style="width:${spreadPct.toFixed(0)}%"></span>` : `<span class="fx-factor-fill empty" style="width:0%"></span>`}</div>
        <div class="fx-factor-val tabular">${macro.us10y != null ? `10Y ${macro.us10y}%` : "暫無"}${spread != null ? ` · 利差 ${spread >= 0 ? "+" : ""}${spread.toFixed(2)}%` : ""}</div>
      </div>
      <div class="fx-factor-row">
        <div class="fx-factor-label">美元即期動能 (DXY)</div>
        <div class="fx-factor-bar">${dxyChg != null ? `<span class="fx-factor-fill ${dxyChg >= 0 ? "warn" : "info"}" style="width:${dxyPct.toFixed(0)}%"></span>` : `<span class="fx-factor-fill empty" style="width:0%"></span>`}</div>
        <div class="fx-factor-val tabular">${macro.dxy != null ? `${macro.dxy}` : "暫無"}${dxyChg != null ? ` (${dxyChg >= 0 ? "+" : ""}${dxyChg}% 5日)` : ""}</div>
      </div>
      <div class="fx-factor-row">
        <div class="fx-factor-label">央行立場</div>
        <div class="fx-factor-bar"><span class="fx-factor-fill empty" style="width:0%"></span></div>
        <div class="fx-factor-val muted">暫未接入免費數據源</div>
      </div>
      <div class="fx-factor-row">
        <div class="fx-factor-label">購買力平價 (PPP)</div>
        <div class="fx-factor-bar"><span class="fx-factor-fill empty" style="width:0%"></span></div>
        <div class="fx-factor-val muted">暫未接入免費數據源</div>
      </div>
      <div class="fx-factor-row">
        <div class="fx-factor-label">COT 持倉分布</div>
        <div class="fx-factor-bar"><span class="fx-factor-fill empty" style="width:0%"></span></div>
        <div class="fx-factor-val muted">暫未接入免費數據源</div>
      </div>
    </div>
  `;
}

let _selectedFxPair = null;

const FX_PAIR_NOTES = {
  "USD/HKD": "聯繫匯率制度（7.75–7.85 區間），息差及美港銀行同業拆息（HIBOR–SOFR）為主導。",
  "JPY/HKD": "受美日息差及套息交易平倉情緒高度敏感，每 100 日圓報價。",
  "GBP/HKD": "受英倫銀行減息步伐與美國債息差影響，波動通常高於 EUR/HKD。",
  "EUR/HKD": "受歐洲央行政策、歐美利差及能源／經濟數據帶動。",
  "AUD/HKD": "商品貨幣屬性強，對中國需求預期及大宗商品價格敏感。",
  "NZD/HKD": "高貝塔商品貨幣，對紐西蘭央行息率與風險偏好變化敏感。",
  "CNY/HKD": "受人民幣中間價引導、內地經濟數據及中美利差影響。",
};

function buildFxLargeSparkSvg(dailyPath = [], refRate = null) {
  const pts = (dailyPath || []).filter((d) => d && d.price != null && Number.isFinite(Number(d.price)));
  if (pts.length < 2) return `<div class="muted" style="font-size:0.84rem;padding:12px 0">暫無趨勢路徑數據</div>`;
  const w = 600;
  const h = 165;
  const padL = 10;
  const padR = 64;
  const padT = 16;
  const padB = 26;
  const vals = pts.map((d) => Number(d.price));
  const ref = refRate != null && Number.isFinite(Number(refRate)) ? Number(refRate) : vals[0];
  const all = [...vals, ref];
  const lo = Math.min(...all);
  const hi = Math.max(...all);
  const padV = (hi - lo) * 0.16 || 0.001;
  const minV = lo - padV;
  const maxV = hi + padV;
  const toX = (i) => padL + (i / (vals.length - 1)) * (w - padL - padR);
  const toY = (v) => padT + (1 - (v - minV) / (maxV - minV)) * (h - padT - padB);
  const up = vals[vals.length - 1] >= ref;
  const stroke = up ? "#30D158" : "#FF453A";
  const poly = vals.map((v, i) => `${toX(i).toFixed(1)},${toY(v).toFixed(1)}`).join(" ");
  const refY = toY(ref);

  const candidates = [
    { val: hi, y: padT + 4, cls: "fx-spark-lbl", prio: 2 },
    { val: ref, y: Math.max(padT + 18, Math.min(h - padB - 16, refY)), cls: "fx-spark-lbl-ref", prio: 3 },
    { val: lo, y: h - padB - 2, cls: "fx-spark-lbl", prio: 1 },
  ];
  const kept = [];
  for (const c of candidates.sort((a, b) => b.prio - a.prio)) {
    const base = Math.max(Math.abs(c.val), 1e-6);
    const dup = kept.some((k) => Math.abs(k.val - c.val) / base < 0.003 || Math.abs(k.y - c.y) < 16);
    if (!dup) kept.push(c);
  }
  const yLabels = kept
    .map((c) => `<text class="${c.cls}" x="${w - padR + 8}" y="${(c.y + 4).toFixed(1)}" font-size="11.5" font-weight="600">${c.val.toFixed(4)}</text>`)
    .join("");
  const xStart = pts[0]?.date ? pts[0].date.slice(5) : "D1";
  const midIdx = Math.floor((pts.length - 1) / 2);
  const xMid = pts[midIdx]?.date ? pts[midIdx].date.slice(5) : `D${midIdx + 1}`;
  const xEnd = pts[pts.length - 1]?.date ? pts[pts.length - 1].date.slice(5) : `D${pts.length}`;
  const xLabels = `
    <text class="fx-spark-lbl" x="${padL}" y="${h - 6}" font-size="11">${esc(xStart)}</text>
    <text class="fx-spark-lbl" x="${toX(midIdx).toFixed(1)}" y="${h - 6}" text-anchor="middle" font-size="11">${esc(xMid)}</text>
    <text class="fx-spark-lbl" x="${w - padR}" y="${h - 6}" text-anchor="end" font-size="11">${esc(xEnd)}</text>
  `;
  return `<svg class="fx-spark-svg fx-spark-large" viewBox="0 0 ${w} ${h}" preserveAspectRatio="xMidYMid meet" role="img" aria-label="外匯未來預測走勢圖">
    <line x1="${padL}" y1="${refY.toFixed(1)}" x2="${w - padR}" y2="${refY.toFixed(1)}" stroke="rgba(199,199,204,0.45)" stroke-width="1" stroke-dasharray="4 4" />
    <polyline points="${poly}" fill="none" stroke="${stroke}" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round" />
    <circle cx="${toX(vals.length - 1).toFixed(1)}" cy="${toY(vals[vals.length - 1]).toFixed(1)}" r="4" fill="${stroke}" />
    ${yLabels}${xLabels}
  </svg>`;
}

export function patchFxCardsInPlace(liveFx = {}) {
  const host = document.getElementById("fxPairsWrap");
  if (!host) return false;
  let patched = false;
  host.querySelectorAll("[data-fx-key]").forEach((card) => {
    const key = card.dataset.fxKey;
    const lq = liveFx?.[key];
    if (!lq || lq.price == null || !Number.isFinite(Number(lq.price))) return;
    const unit = Number(card.dataset.fxUnit || 1);
    const staticRate = Number(card.dataset.fxStaticRate || 0);
    const tgt = Number(card.dataset.fxTarget || 0);
    const lo = Number(card.dataset.fxLo || 0);
    const hi = Number(card.dataset.fxHi || 0);
    let disp = Number(lq.price);
    if (unit > 1 && staticRate > disp * 5) disp *= unit;

    const rateEl = card.querySelector("[data-fx-rate]");
    if (rateEl) rateEl.textContent = disp.toFixed(4);
    const chgEl = card.querySelector("[data-fx-chg]");
    if (chgEl && lq.changePct != null && Number.isFinite(Number(lq.changePct))) {
      const chg = Number(lq.changePct);
      chgEl.textContent = `今日 ${chg >= 0 ? "+" : ""}${chg.toFixed(2)}%`;
      chgEl.className = `fx-chg tabular ${chg >= 0 ? "up" : "down"}`;
    }
    const badgeEl = card.querySelector("[data-fx-badge]");
    if (badgeEl) {
      badgeEl.textContent = "延遲匯率";
      badgeEl.className = "live-badge fx";
    }
    const timeEl = card.querySelector("[data-fx-time]");
    if (timeEl && lq.asOf) timeEl.textContent = formatFxTime(lq.asOf, timeEl.textContent);
    const distEl = card.querySelector("[data-fx-dist-tgt]");
    if (distEl && tgt > 0 && disp > 0) {
      const d = ((tgt - disp) / disp) * 100;
      distEl.innerHTML = `距目標 <strong class="${d >= 0 ? "up" : "down"}">${d >= 0 ? "+" : ""}${d.toFixed(2)}%</strong>`;
    }
    const pinEl = card.querySelector("[data-fx-now-pin]");
    if (pinEl && hi > lo) {
      const pLo = Math.min(lo, disp, tgt || lo);
      const pHi = Math.max(hi, disp, tgt || hi);
      const span = Math.max(pHi - pLo, 1e-6);
      pinEl.style.left = `${Math.max(2, Math.min(98, ((disp - pLo) / span) * 100)).toFixed(1)}%`;
    }
    patched = true;
  });
  return patched;
}

export async function renderFxView(liveFx = {}) {
  const host = document.getElementById("fxPairsWrap");
  const calcHost = document.getElementById("fxCalcWrap");
  if (!host || !calcHost) return;

  let pairs = readJson(LS_FX_PAIRS, null);
  if (!Array.isArray(pairs) || !pairs.length) pairs = DEFAULT_FX_PAIRS;

  let fxData = _cachedFxData;
  if (!fxData) {
    try {
      const res = await fetch(`./data/fx.json?t=${Date.now()}`, { cache: "no-store" });
      if (res.ok) {
        fxData = await res.json();
        _cachedFxData = fxData;
      }
    } catch {
      fxData = null;
    }
  }

  const getPairModel = (p) => {
    const info = fxData?.pairs?.[p.pair] || fxData?.pairs?.[p.pair.replace("/HKD", "") + "/HKD"] || null;
    const fxKey = String(p.pair || "").toUpperCase().replaceAll("/", "");
    const lq = liveFx?.[fxKey] || null;
    const unit = Number(info?.unit || p.unit || 1);
    const scaledLiveRate = scaleFxLive(lq?.price, info, p);
    const dispRate = scaledLiveRate ?? (info?.rate != null ? Number(info.rate) : null);
    const chgVal = lq?.changePct != null ? Number(lq.changePct) : (info?.dayChangePct != null ? Number(info.dayChangePct) : null);
    const ret = info?.expectedReturnPct != null ? Number(info.expectedReturnPct) : null;
    const dirLabel = ret == null ? "冇數據" : ret >= 0.4 ? "偏睇好" : ret <= -0.4 ? "偏睇淡" : "區間上落";
    const dirCls = dirLabel === "偏睇好" ? "up" : dirLabel === "偏睇淡" ? "down" : "muted";
    const confSample = info?.conformal?.sampleSize ?? 0;
    const confTxt = confSample < 20 ? "低信心（未校準）" : `${Math.round(Number(info?.upsideProb ?? 0.5) * 100)}%`;
    const upProbPct = info?.upsideProb != null ? `${(Number(info.upsideProb) * 100).toFixed(0)}%` : "冇數據";
    const badgeText = lq && scaledLiveRate != null ? "延遲匯率" : "靜態收市價";
    const badgeCls = lq && scaledLiveRate != null ? "fx" : "static";
    const timeStr = lq?.asOf ? formatFxTime(lq.asOf, info?.updatedAt || "冇數據") : (info?.updatedAt || "冇數據");
    const lo = Number(info?.predictedLow);
    const hi = Number(info?.predictedHigh);
    const tgt = Number(info?.targetPrice);
    const hasBand = Number.isFinite(lo) && Number.isFinite(hi) && hi > lo;
    const pLo = hasBand ? Math.min(lo, dispRate ?? lo, Number.isFinite(tgt) ? tgt : lo) : 0;
    const pHi = hasBand ? Math.max(hi, dispRate ?? hi, Number.isFinite(tgt) ? tgt : hi) : 1;
    const span = Math.max(pHi - pLo, 1e-6);
    const toPct = (v) => Math.max(2, Math.min(98, ((v - pLo) / span) * 100));
    const fillLeft = hasBand ? ((lo - pLo) / span) * 100 : 0;
    const fillWidth = hasBand ? Math.max(2, ((hi - lo) / span) * 100) : 0;
    const distTgt = dispRate != null && dispRate > 0 && Number.isFinite(tgt) ? ((tgt - dispRate) / dispRate) * 100 : null;
    const modelEntries = Object.entries(info?.models || {})
      .map(([k, m]) => {
        const mp = m?.targetPrice != null ? Number(m.targetPrice).toFixed(4) : "冇數據";
        const mLabel = k === "M4_volatility" ? `${k}（僅波動）` : k === "M9_monteCarlo" ? `${k}（模擬）` : k;
        return `<tr><td>${esc(mLabel)}</td><td class="tabular">${mp}</td></tr>`;
      })
      .join("");
    const takeaway = !hasBand
      ? "暫未有足夠區間預測數據。"
      : ret != null && Math.abs(ret) < 0.35
        ? "短期方向訊號溫和，偏向區間上落。"
        : `現價處於預測區間（±${info?.expectedRangePct != null ? (Number(info.expectedRangePct) / 2).toFixed(1) : "—"}%），${confSample < 20 ? "區間未達校準門檻。" : "留意宏觀息差變化。"}`;
    return {
      p, info, fxKey, lq, unit, dispRate, chgVal, ret, dirLabel, dirCls, confSample, confTxt, upProbPct,
      badgeText, badgeCls, timeStr, lo, hi, tgt, hasBand, toPct, fillLeft, fillWidth, distTgt, modelEntries, takeaway,
    };
  };

  const drawPairs = () => {
    const macro = fxData?.macro || {};
    const quickJumpHtml = `
      <div id="fxQuickJump" class="fx-quick-jump" role="tablist" aria-label="快速跳轉貨幣組合">
        <button type="button" class="fx-jump-chip ${!_selectedFxPair ? "active" : ""}" data-fx-jump="" role="tab" aria-selected="${!_selectedFxPair ? "true" : "false"}" aria-label="顯示全部貨幣組合">全部</button>
        ${pairs
          .map((p) => {
            const active = _selectedFxPair === p.pair;
            return `<button type="button" class="fx-jump-chip ${active ? "active" : ""}" data-fx-jump="${esc(p.pair)}" role="tab" aria-selected="${active ? "true" : "false"}" aria-label="查看 ${esc(p.pair)} 詳情">${esc(p.pair)}</button>`;
          })
          .join("")}
      </div>
    `;

    let bodyHtml = "";
    if (_selectedFxPair) {
      const pairMeta = pairs.find((p) => p.pair === _selectedFxPair) || pairs[0];
      const m = getPairModel(pairMeta);
      const pairNote = FX_PAIR_NOTES[pairMeta.pair] || "獨立採用宏觀息差及即期趨勢模型追蹤，唔會混入股票 M1–M9。";
      bodyHtml = `
        <div class="fx-detail-view" data-fx-key="${esc(m.fxKey)}" data-fx-unit="${m.unit}" data-fx-static-rate="${m.info?.rate ?? ""}" data-fx-target="${Number.isFinite(m.tgt) ? m.tgt : ""}" data-fx-lo="${m.hasBand ? m.lo : ""}" data-fx-hi="${m.hasBand ? m.hi : ""}">
          <div class="fx-detail-nav">
            <button type="button" class="chip-btn fx-back-btn" data-fx-back aria-label="返回全部貨幣">← 全部貨幣</button>
          </div>
          <div class="fx-detail-hero">
            <div>
              <h3 class="fx-detail-title">${esc(pairMeta.pair)}</h3>
              <div class="fx-pair-lbl">${esc(m.info?.label || pairMeta.label || "")}${m.unit > 1 ? ` · 每 ${m.unit} 單位` : ""}</div>
            </div>
            <div class="fx-hero-right">
              <div class="fx-detail-rate tabular" data-fx-rate>${m.dispRate != null ? m.dispRate.toFixed(4) : "冇數據"}</div>
              <div class="fx-chg tabular ${m.chgVal != null ? (m.chgVal >= 0 ? "up" : "down") : "muted"}" data-fx-chg>${m.chgVal != null ? `今日 ${m.chgVal >= 0 ? "+" : ""}${m.chgVal.toFixed(2)}%` : "—"}</div>
            </div>
          </div>
          <div class="live-meta-row">
            <span class="live-badge ${m.badgeCls}" data-fx-badge>${m.badgeText}</span>
            <span class="muted tabular" data-fx-time>${esc(m.timeStr)}</span>
          </div>
          <div class="verdict-grid-card fx-verdict-mini">
            <div class="verdict-grid-item">
              <span class="verdict-grid-label">方向</span>
              <span class="verdict-grid-val ${m.dirCls}">${m.dirLabel}${m.ret != null ? ` ${m.ret >= 0 ? "+" : ""}${m.ret.toFixed(2)}%` : ""}</span>
            </div>
            <div class="verdict-grid-item">
              <span class="verdict-grid-label">信心</span>
              <span class="verdict-grid-val">${esc(m.confTxt)}</span>
            </div>
            <div class="verdict-grid-item">
              <span class="verdict-grid-label">升值機率</span>
              <span class="verdict-grid-val tabular">${m.upProbPct}</span>
            </div>
          </div>
          <div class="fx-large-chart-card">
            ${buildFxLargeSparkSvg(m.info?.dailyPath || [], m.dispRate)}
          </div>
          ${m.hasBand ? `
            <div class="pr-card">
              <div class="pr-head">
                <span class="pr-title">預測價格尺（${m.info?.holdDays ?? 10} 日）</span>
                <span class="badge ${m.confSample >= 20 ? "info" : "warn"}">${m.confSample >= 20 ? "80% 校準區間" : "區間未校準"}</span>
              </div>
              <div class="pr-track-wrap">
                <div class="pr-track">
                  <div class="pr-band" style="left:${m.fillLeft.toFixed(1)}%;width:${m.fillWidth.toFixed(1)}%"></div>
                  ${Number.isFinite(m.tgt) ? `<div class="pr-pin pr-pin-target ${m.tgt < (m.dispRate ?? m.tgt) ? "down" : ""}" style="left:${m.toPct(m.tgt).toFixed(1)}%" title="目標 ${m.tgt.toFixed(4)}"></div>` : ""}
                  ${m.dispRate != null ? `<div class="pr-pin pr-pin-now" data-fx-now-pin style="left:${m.toPct(m.dispRate).toFixed(1)}%" title="現價 ${m.dispRate.toFixed(4)}"></div>` : ""}
                </div>
              </div>
              <div class="pr-bounds">
                <span class="down">低 ${m.lo.toFixed(4)}</span>
                <span class="muted">目標 ${Number.isFinite(m.tgt) ? m.tgt.toFixed(4) : "—"}</span>
                <span class="up">高 ${m.hi.toFixed(4)}</span>
              </div>
              <div class="pr-chips">
                ${m.distTgt != null ? `<span class="pr-chip" data-fx-dist-tgt>距目標 <strong class="${m.distTgt >= 0 ? "up" : "down"}">${m.distTgt >= 0 ? "+" : ""}${m.distTgt.toFixed(2)}%</strong></span>` : ""}
                ${m.info?.expectedRangePct != null ? `<span class="pr-chip">波幅 <strong>±${(Number(m.info.expectedRangePct) / 2).toFixed(1)}%</strong></span>` : ""}
              </div>
              <div class="pr-takeaway">${esc(m.takeaway)}</div>
            </div>
          ` : ""}
          <div class="osc-note" style="margin:6px 0">${esc(pairNote)}</div>
          ${buildFxFourFactorCard(macro)}
          ${(() => {
            const an = m.info?.historicalAnalogs;
            if (!an || an.status !== "ok" || !Array.isArray(an.matches) || an.matches.length < 5) {
              return `<section class="analog-card" aria-label="歷史相似走勢與後續估算"><div class="analog-head"><h3 class="analog-title">歷史相似走勢＋後續估算</h3><span class="badge info">歷史參考（非保證）</span></div><div class="muted" style="font-size:0.8rem">歷史樣本不足，暫無可靠相似段（獨立於貨幣模型權重）。</div></section>`;
            }
            const fmtS = (v) => (v != null && Number.isFinite(Number(v)) ? `${Number(v) >= 0 ? "+" : ""}${Number(v).toFixed(2)}%` : "—");
            const medCls = Number(an.medianReturnPct ?? 0) >= 0 ? "up" : "down";
            const dRows = an.matches.map((x) => `<tr><td class="tabular">${esc(x.startDate)} – ${esc(x.endDate)}</td><td class="tabular ${Number(x.forwardReturnPct) >= 0 ? "up" : "down"}">${fmtS(x.forwardReturnPct)}</td><td class="tabular down">${fmtS(x.maxDrawdownPct)}</td><td class="tabular">${x.similarityScore ?? "—"}</td></tr>`).join("");
            return `<section class="analog-card" aria-label="歷史相似走勢與後續估算"><div class="analog-head"><h3 class="analog-title">歷史相似走勢＋後續估算（n=${an.matchedCount} · +${an.horizonDays}日）</h3><span class="badge info">歷史參考（非保證）</span></div><div class="analog-kpi-row"><div class="analog-kpi"><div class="analog-kpi-label">向上比例</div><div class="analog-kpi-val">${an.upPct ?? "—"}%</div></div><div class="analog-kpi"><div class="analog-kpi-label">中位回報</div><div class="analog-kpi-val ${medCls}">${fmtS(an.medianReturnPct)}</div></div><div class="analog-kpi"><div class="analog-kpi-label">P25–P75 區間</div><div class="analog-kpi-val">${fmtS(an.p25ReturnPct)} ~ ${fmtS(an.p75ReturnPct)}</div></div><div class="analog-kpi"><div class="analog-kpi-label">最差回撤</div><div class="analog-kpi-val down">${fmtS(an.worstDrawdownPct)}</div></div></div><div class="analog-chart-wrap">${buildAnalogSvgHtml(an)}</div><details class="analog-dates-details"><summary><span>查看 ${an.matchedCount} 個相似歷史區間（非重疊）</span><span>展開</span></summary><div class="table-wrap" style="padding-bottom:6px"><table><thead><tr><th>相似區間</th><th>後續回報</th><th>最大回撤</th><th>相似度</th></tr></thead><tbody>${dRows}</tbody></table></div></details></section>`;
          })()}
          <details class="fx-detail-drawer">
            <summary><span>模型與校準詳情</span><span>${m.confSample > 0 ? `n=${m.confSample}` : "未有已結算證據"}</span></summary>
            <div class="fx-detail-body">
              <div class="osc-note" style="margin-bottom:6px">均線：MA20 ${m.info?.ma20 != null ? Number(m.info.ma20).toFixed(4) : "—"} · MA60 ${m.info?.ma60 != null ? Number(m.info.ma60).toFixed(4) : "—"} · MA200 ${m.info?.ma200 != null ? Number(m.info.ma200).toFixed(4) : "—"}</div>
              <div class="osc-note" style="margin-bottom:6px">Conformal 區間：${m.confSample > 0 ? `樣本 ${m.confSample}（目標 80%）` : "未有已結算證據（目前為實現波動估算）"}</div>
              <div class="table-wrap"><table><thead><tr><th>模型</th><th>目標匯率</th></tr></thead><tbody>${m.modelEntries || `<tr><td colspan="2" class="muted">冇數據</td></tr>`}</tbody></table></div>
            </div>
          </details>
        </div>
      `;
    } else {
      const cardsHtml = pairs
        .map((p) => {
          const m = getPairModel(p);
          return `
            <article class="fx-card fx-card-tappable" role="button" tabindex="0" aria-label="查看 ${esc(p.pair)} 詳情" data-fx-open="${esc(p.pair)}" data-fx-key="${esc(m.fxKey)}" data-fx-unit="${m.unit}" data-fx-static-rate="${m.info?.rate ?? ""}" data-fx-target="${Number.isFinite(m.tgt) ? m.tgt : ""}" data-fx-lo="${m.hasBand ? m.lo : ""}" data-fx-hi="${m.hasBand ? m.hi : ""}">
              <div class="fx-card-hero">
                <div>
                  <div class="fx-pair-sym">${esc(p.pair)}</div>
                  <div class="fx-pair-lbl">${esc(m.info?.label || p.label || "")}${m.unit > 1 ? ` · 每 ${m.unit} 單位` : ""}</div>
                </div>
                <div class="fx-hero-right">
                  <div class="fx-rate tabular" data-fx-rate>${m.dispRate != null ? m.dispRate.toFixed(4) : "冇數據"}</div>
                  <div class="fx-chg tabular ${m.chgVal != null ? (m.chgVal >= 0 ? "up" : "down") : "muted"}" data-fx-chg>${m.chgVal != null ? `今日 ${m.chgVal >= 0 ? "+" : ""}${m.chgVal.toFixed(2)}%` : "—"}</div>
                </div>
              </div>
              <div class="live-meta-row">
                <span class="live-badge ${m.badgeCls}" data-fx-badge>${m.badgeText}</span>
                <span class="muted tabular" data-fx-time>${esc(m.timeStr)}</span>
              </div>
              <div class="verdict-grid-card fx-verdict-mini">
                <div class="verdict-grid-item">
                  <span class="verdict-grid-label">方向</span>
                  <span class="verdict-grid-val ${m.dirCls}">${m.dirLabel}${m.ret != null ? ` ${m.ret >= 0 ? "+" : ""}${m.ret.toFixed(2)}%` : ""}</span>
                </div>
                <div class="verdict-grid-item">
                  <span class="verdict-grid-label">信心</span>
                  <span class="verdict-grid-val">${esc(m.confTxt)}</span>
                </div>
                <div class="verdict-grid-item">
                  <span class="verdict-grid-label">升值機率</span>
                  <span class="verdict-grid-val tabular">${m.upProbPct}</span>
                </div>
              </div>
              <div class="fx-spark-wrap">${buildFxSparkSvg(m.info?.dailyPath || [], m.dispRate)}</div>
              ${m.hasBand ? `
                <div class="pr-card">
                  <div class="pr-head">
                    <span class="pr-title">預測區間（${m.info?.holdDays ?? 10} 日）</span>
                    <span class="badge ${m.confSample >= 20 ? "info" : "warn"}">${m.confSample >= 20 ? "80% 校準區間" : "區間未校準"}</span>
                  </div>
                  <div class="pr-track-wrap">
                    <div class="pr-track">
                      <div class="pr-band" style="left:${m.fillLeft.toFixed(1)}%;width:${m.fillWidth.toFixed(1)}%"></div>
                      ${Number.isFinite(m.tgt) ? `<div class="pr-pin pr-pin-target ${m.tgt < (m.dispRate ?? m.tgt) ? "down" : ""}" style="left:${m.toPct(m.tgt).toFixed(1)}%" title="目標 ${m.tgt.toFixed(4)}"></div>` : ""}
                      ${m.dispRate != null ? `<div class="pr-pin pr-pin-now" data-fx-now-pin style="left:${m.toPct(m.dispRate).toFixed(1)}%" title="現價 ${m.dispRate.toFixed(4)}"></div>` : ""}
                    </div>
                  </div>
                  <div class="pr-bounds">
                    <span class="down">低 ${m.lo.toFixed(4)}</span>
                    <span class="muted">目標 ${Number.isFinite(m.tgt) ? m.tgt.toFixed(4) : "—"}</span>
                    <span class="up">高 ${m.hi.toFixed(4)}</span>
                  </div>
                  <div class="pr-chips">
                    ${m.distTgt != null ? `<span class="pr-chip" data-fx-dist-tgt>距目標 <strong class="${m.distTgt >= 0 ? "up" : "down"}">${m.distTgt >= 0 ? "+" : ""}${m.distTgt.toFixed(2)}%</strong></span>` : ""}
                    ${m.info?.expectedRangePct != null ? `<span class="pr-chip">波幅 <strong>±${(Number(m.info.expectedRangePct) / 2).toFixed(1)}%</strong></span>` : ""}
                  </div>
                  <div class="pr-takeaway">${esc(m.takeaway)}</div>
                </div>
              ` : ""}
            </article>
          `;
        })
        .join("");

      bodyHtml = `
        ${buildFxFourFactorCard(macro)}
        <div class="fx-card-grid">${cardsHtml}</div>
      `;
    }

    host.innerHTML = `
      ${fxData ? "" : `<div class="status-banner" style="margin-bottom:10px">後端貨幣數據源 (data/fx.json) 尚未生成，請於 GitHub Actions 執行 workflow — 絕無假價格。</div>`}
      ${quickJumpHtml}
      ${bodyHtml}
    `;

    host.querySelectorAll("[data-fx-jump]").forEach((btn) => {
      btn.addEventListener("click", () => {
        _selectedFxPair = btn.dataset.fxJump || null;
        drawPairs();
      });
    });
    host.querySelector("[data-fx-back]")?.addEventListener("click", () => {
      _selectedFxPair = null;
      drawPairs();
    });
    host.querySelectorAll(".fx-card[data-fx-open]").forEach((card) => {
      const open = () => {
        _selectedFxPair = card.dataset.fxOpen;
        drawPairs();
      };
      card.addEventListener("click", open);
      card.addEventListener("keydown", (e) => {
        if (e.key === "Enter" || e.key === " ") {
          e.preventDefault();
          open();
        }
      });
    });
  };
  drawPairs();

  const addBtn = document.getElementById("fxAddBtn");
  const remBtn = document.getElementById("fxRemoveBtn");
  if (addBtn && !addBtn.dataset.bound) {
    addBtn.dataset.bound = "1";
    addBtn.addEventListener("click", () => {
      const code = prompt("輸入貨幣組合（例如 SGD/HKD）");
      if (!code) return;
      const clean = code.trim().toUpperCase();
      if (!pairs.some((p) => p.pair === clean)) {
        pairs = [...pairs, { pair: clean, unit: 1, label: clean }];
        writeJson(LS_FX_PAIRS, pairs);
        drawPairs();
      }
    });
  }
  if (remBtn && !remBtn.dataset.bound) {
    remBtn.dataset.bound = "1";
    remBtn.addEventListener("click", () => {
      if (pairs.length <= 1) return;
      pairs = pairs.slice(0, -1);
      writeJson(LS_FX_PAIRS, pairs);
      drawPairs();
    });
  }

  calcHost.innerHTML = `
    <div class="mod-grid">
      <label class="mod-field"><span>外幣數量</span><input id="fxQty" class="mod-input" type="number" value="10000" /></label>
      <label class="mod-field"><span>買入匯率</span><input id="fxBuy" class="mod-input" type="number" value="4.65" step="0.0001" /></label>
      <label class="mod-field"><span>目標利潤 (HKD)</span><input id="fxProfit" class="mod-input" type="number" value="500" /></label>
      <label class="mod-field"><span>報價類型</span><select id="fxType" class="mod-input"><option>中間價</option><option>延遲</option><option>銀行買賣價</option></select></label>
    </div>
    <div id="fxCalcOut" class="kpi-grid" style="margin-top:12px"></div>
  `;
  const calcFx = () => {
    const qty = Number(document.getElementById("fxQty").value) || 0;
    const buy = Number(document.getElementById("fxBuy").value) || 0;
    const profit = Number(document.getElementById("fxProfit").value) || 0;
    const typ = document.getElementById("fxType").value;
    const cost = qty * buy;
    const targetRate = qty > 0 ? (cost + profit) / qty : 0;
    document.getElementById("fxCalcOut").innerHTML = `
      <div class="kpi-box"><div class="kpi-label">總成本 (HKD)</div><div class="kpi-val">$${cost.toFixed(2)}</div></div>
      <div class="kpi-box"><div class="kpi-label">回本匯率</div><div class="kpi-val">${buy.toFixed(4)}</div></div>
      <div class="kpi-box"><div class="kpi-label">目標匯率 (${esc(typ)})</div><div class="kpi-val up">${targetRate.toFixed(4)}</div></div>
    `;
  };
  calcHost.querySelectorAll("input,select").forEach((el) => el.addEventListener("input", calcFx));
  calcFx();
}

export function renderImproveView(recordsData, modelWeights) {
  const host = document.getElementById("improveWrap");
  if (!host) return;
  const records = recordsData?.records || [];
  const graded = records.filter((r) => r.status === "graded");
  const gradedDates = new Set(graded.map((r) => r.forecastDate)).size;

  const rankingHtml =
    gradedDates >= 5
      ? `<div class="muted">已累積 ${gradedDates} 個正式評分日，顯示模型排行。</div>`
      : `<div class="status-banner" style="margin-bottom:10px">樣本累積中（現時僅有 ${gradedDates} 個正式評分日，需 ≥ 5 日先會解鎖模型排名）。</div>`;

  const weightsRows = Object.entries(modelWeights?.globalWeights || modelWeights?.weights || {})
    .map(
      ([k, v]) => `<tr><td>${esc(k)}</td><td>${(Number(v) * 100).toFixed(1)}%</td><td class="muted">${gradedDates >= 5 ? "保守更新" : "樣本累積中（需至少 5 日正式評分）"}</td></tr>`
    )
    .join("");

  host.innerHTML = `
    ${rankingHtml}
    <div class="kpi-grid" style="margin-bottom:12px">
      <div class="kpi-box"><div class="kpi-label">已正式評分紀錄</div><div class="kpi-val">${graded.length}</div></div>
      <div class="kpi-box"><div class="kpi-label">進行中紀錄</div><div class="kpi-val">${records.length - graded.length}</div></div>
      <div class="kpi-box"><div class="kpi-label">唔郁基準對照</div><div class="kpi-val kpi-val-sm">${gradedDates >= 5 ? "已啟用" : "樣本累積中"}</div></div>
    </div>
    <h3 class="panel-title">現行保守權重</h3>
    <div class="table-wrap">
      <table>
        <thead><tr><th>模型</th><th>權重</th><th>策略</th></tr></thead>
        <tbody>${weightsRows || `<tr><td colspan="3" class="muted">冇數據</td></tr>`}</tbody>
      </table>
    </div>
    <div class="osc-note" style="margin-top:10px">下一步改善方向：接通真實 FX 報價源 (data/fx.json)、持續累積 ≥ 5 個正式評分日以比較集成模型與「唔郁基準」。</div>
  `;
}
