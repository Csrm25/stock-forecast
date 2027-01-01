// Additional Cantonese modules for stock-forecast (v=20270102h)
// Pure OLED aesthetic, zero fabricated data, localStorage-persisted user state.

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

export async function renderFxView(liveFx = {}) {
  const host = document.getElementById("fxPairsWrap");
  const calcHost = document.getElementById("fxCalcWrap");
  if (!host || !calcHost) return;

  let pairs = readJson(LS_FX_PAIRS, null);
  if (!Array.isArray(pairs) || !pairs.length) pairs = DEFAULT_FX_PAIRS;

  let fxData = null;
  try {
    const res = await fetch(`./data/fx.json?t=${Date.now()}`, { cache: "no-store" });
    if (res.ok) fxData = await res.json();
  } catch {
    fxData = null;
  }

  const drawPairs = () => {
    const macro = fxData?.macro || {};
    const macroLine =
      macro.dxy != null || macro.us10y != null
        ? `<div class="osc-note" style="margin-bottom:8px">宏觀背景：DXY ${macro.dxy ?? "冇數據"}${macro.dxy5dChgPct != null ? ` (${macro.dxy5dChgPct >= 0 ? "+" : ""}${macro.dxy5dChgPct}% 5日)` : ""} · 美債10Y ${macro.us10y ?? "冇數據"}%${macro.us10y5dDelta != null ? ` (${macro.us10y5dDelta >= 0 ? "+" : ""}${macro.us10y5dDelta})` : ""}</div>`
        : "";
    const rows = pairs
      .map((p) => {
        const info = fxData?.pairs?.[p.pair] || fxData?.pairs?.[p.pair.replace("/HKD", "") + "/HKD"] || null;
        const fxKey = String(p.pair || "").toUpperCase().replaceAll("/", "");
        const lq = liveFx?.[fxKey] || null;
        const unit = Number(info?.unit || p.unit || 1);
        const liveRateRaw = lq?.price != null && Number.isFinite(Number(lq.price)) ? Number(lq.price) : null;
        const scaledLiveRate =
          liveRateRaw != null
            ? (unit > 1 && info?.rate != null && Number(info.rate) > liveRateRaw * 5 ? liveRateRaw * unit : liveRateRaw)
            : null;
        const dispRate = scaledLiveRate ?? (info?.rate != null ? Number(info.rate) : null);
        const ret = info?.expectedReturnPct;
        const retCls = ret != null ? (ret >= 0 ? "up" : "down") : "muted";
        const badgeHtml = lq && scaledLiveRate != null
          ? `<span class="live-badge fx">延遲匯率</span>`
          : info?.rateType
            ? `<span class="badge">${esc(info.rateType)}</span>`
            : `<span class="live-badge static">靜態收市價</span>`;
        const dayChgHtml = lq?.changePct != null && Number.isFinite(Number(lq.changePct))
          ? `<div class="${Number(lq.changePct) >= 0 ? "up" : "down"}" style="font-size:0.72rem">${Number(lq.changePct) >= 0 ? "+" : ""}${Number(lq.changePct).toFixed(2)}%</div>`
          : "";
        const timeStr = lq?.asOf
          ? (() => {
              try {
                return new Date(lq.asOf).toLocaleString("zh-HK", { hour12: false, month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" });
              } catch {
                return info?.updatedAt || "冇數據";
              }
            })()
          : (info?.updatedAt || "冇數據");
        return `
        <tr>
          <td><strong>${esc(p.pair)}</strong><div class="muted" style="font-size:0.75rem">${esc(p.label || "")}</div></td>
          <td class="tabular">${dispRate != null ? dispRate.toFixed(4) : "冇數據"}${dayChgHtml}</td>
          <td class="tabular">${info?.targetPrice != null ? Number(info.targetPrice).toFixed(4) : "冇數據"}${ret != null ? `<div class="${retCls}" style="font-size:0.72rem">${ret >= 0 ? "+" : ""}${ret}%</div>` : ""}</td>
          <td>${badgeHtml}</td>
          <td class="muted tabular">${esc(timeStr)}</td>
        </tr>`;
      })
      .join("");
    host.innerHTML = `
      ${fxData ? "" : `<div class="status-banner" style="margin-bottom:10px">後端貨幣數據源 (data/fx.json) 尚未生成，請於 GitHub Actions 執行 workflow — 絕無假價格。</div>`}
      ${macroLine}
      <div class="table-wrap">
        <table>
          <thead><tr><th>貨幣組合</th><th>現價</th><th>預測目標</th><th>報價類型</th><th>更新時間</th></tr></thead>
          <tbody>${rows}</tbody>
        </table>
      </div>
    `;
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
