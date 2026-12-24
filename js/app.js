import { createForecastChart, fmtPrice, renderPriceRuler, renderSparkline, renderSummaryChart } from "./charts.js?v=20261224e";
import { Spring, bindPressSpring, bindPressSpringsIn } from "./spring.js?v=20261224e";
import { initLiquidGlass } from "./liquid-glass.js?v=20261224e";

const REGIME_LABELS = {
  normal: "正常市況",
  high_vol: "高波動",
  low_vol: "低波動",
  crash: "急跌",
  selloff: "急跌",
  rally: "急升",
};
const formatRegimeLabel = (r) => {
  if (!r) return "";
  const key = String(r).trim().toLowerCase();
  return REGIME_LABELS[key] || String(r);
};
import {
  getUsMarketStatus,
  isChasingHigh,
  loadWatchlist,
  renderFxView,
  renderImproveView,
  renderQuantView,
  renderVotingBar,
  renderWatchlistEditor,
  saveWatchlist,
} from "./modules.js?v=20261224e";

const DATA_URL = "./data/forecasts.json";
const RECORDS_URL = "./data/records.json";
const WEIGHTS_URL = "./data/model_weights.json";
const MODEL_META = {
  M1_trend: { short: "M1 Kalman趨勢", family: "趨勢", color: "#30D158" },
  M2_meanRev: { short: "M2 OU回歸", family: "均值回歸", color: "#FFD60A" },
  M3_momentum: { short: "M3 KDJ動能", family: "動能", color: "#FF9F0A" },
  M4_volStruct: { short: "M4 波動結構", family: "波動", color: "#BF5AF2" },
  M5_newsMacro: { short: "M5 新聞宏觀", family: "宏觀情緒", color: "#FF453A" },
  M6_binaryML: { short: "M6 LogReg機率", family: "分類ML", color: "#64D2FF" },
  M7_gbdt: { short: "M7 提升樹", family: "非線性樹", color: "#98989D" },
  M8_ridge: { short: "M8 Ridge線性", family: "線性回歸", color: "#D1D1D6" },
  M9_monteCarlo: { short: "M9 蒙地卡羅", family: "隨機模擬", color: "#FFFFFF" },
};
const STORAGE_KEY_MODELS = "stock_forecast_selected_models_v1";

function loadSavedModels() {
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY_MODELS);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((k) => Boolean(MODEL_META[k])) : [];
  } catch {
    return [];
  }
}

function saveModels(list) {
  try {
    window.localStorage.setItem(STORAGE_KEY_MODELS, JSON.stringify(list));
  } catch {
    // Ignore storage errors
  }
}

let state = {
  data: null,
  records: null,
  weights: null,
  selectedSymbol: null,
  activeTab: "overview",
  ledgerFilter: "all",
  ledgerExpanded: false,
  forecastHorizon: "21",
  forecastTableExpanded: false,
  showConsensus: true,
  modelPickerOpen: false,
  selectedModels: loadSavedModels(),
};

const $ = (id) => document.getElementById(id);

function escapeHtml(str) {
  return String(str ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

const FEAR_GREED_ZH = {
  "extreme fear": "極度恐懼",
  fear: "恐懼",
  neutral: "中性",
  greed: "貪婪",
  "extreme greed": "極度貪婪",
};

function formatFearGreedRating(raw) {
  if (!raw) return "";
  const key = String(raw).trim().toLowerCase();
  return FEAR_GREED_ZH[key] || String(raw);
}

function pctText(val, showPlus = true) {
  if (val === null || val === undefined || Number.isNaN(Number(val))) return "冇數據";
  const n = Number(val);
  return `${showPlus && n > 0 ? "+" : ""}${n.toFixed(2)}%`;
}

function actionableFlags(flags = []) {
  return flags.filter((f) => f.includes("接飛刀") || f.includes("財報"));
}

function badgeClass(flag) {
  if (flag.includes("接飛刀")) return "danger";
  if (flag.includes("財報") || flag.includes("分歧") || flag.includes("流動性")) return "warn";
  return "info";
}

function showBanner(msg) {
  const el = $("statusBanner");
  if (!msg) {
    el.classList.add("hidden");
    el.textContent = "";
    return;
  }
  el.textContent = msg;
  el.classList.remove("hidden");
}

function renderBriefing(data) {
  const tickers = data.tickers || [];
  const valid = tickers.filter((t) => t.status === "ok" && t.lastPrice != null);
  const macro = data.macroLiquidity || {};
  const regime = data.macroRegime || {};
  const cnnFg = data.cnnFearGreed || null;

  if (data.generatedAt) {
    const genDate = new Date(data.generatedAt);
    const fmt = genDate.toLocaleString("zh-HK", { hour12: false, year: "numeric", month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit", timeZoneName: "short" });
    $("briefingUpdated").textContent = `數據時間：${fmt} · 下次自動：美東 09:00 / 16:30`;
    const ageHours = (Date.now() - genDate.getTime()) / 36e5;
    if (ageHours > 36) {
      showBanner(`數據可能已過期（距今約 ${Math.floor(ageHours)} 小時），顯示最後一次有效快照。`);
    }
  } else {
    $("briefingUpdated").textContent = "冇數據";
  }

  $("briefingTitle").textContent = macro.tightFlag
    ? "流動性偏緊"
    : `9 模型市場概覽`;

  // Live CNN Fear & Greed Index (hide if unavailable — never fake!)
  let fgHtml = "";
  if (cnnFg && cnnFg.score != null) {
    const score = Number(cnnFg.score);
    const pct = Math.max(0, Math.min(100, score));
    const rating = formatFearGreedRating(cnnFg.rating);
    const delta = cnnFg.previousClose != null ? score - Number(cnnFg.previousClose) : null;
    const deltaHtml = delta != null
      ? `<span class="fg-delta ${delta >= 0 ? "up" : "down"}">${delta >= 0 ? "+" : ""}${delta.toFixed(1)} vs 前收</span>`
      : "";
    const ratingCls = score >= 60 ? "up" : score <= 40 ? "down" : "warn";
    fgHtml = `
      <div class="fg-block">
        <div class="fg-head">
          <span class="fg-label">CNN Fear &amp; Greed Index</span>
          ${deltaHtml}
        </div>
        <div class="fg-score-row">
          <span class="fg-score">${score.toFixed(1)}</span>
          ${rating ? `<span class="fg-rating ${ratingCls}">${escapeHtml(rating)}</span>` : ""}
        </div>
        <div class="fg-bar"><span class="fg-marker" style="left:${pct}%"></span></div>
        <div class="fg-scale"><span>0 極度恐懼</span><span>50 中性</span><span>100 極度貪婪</span></div>
      </div>
    `;
  }

  // Macro Regime cells (hide SOFR-IORB and SRF when null)
  const macroCells = [];
  if (regime.vix != null) macroCells.push({ label: "VIX", value: Number(regime.vix).toFixed(2) });
  if (regime.tnx10y != null) macroCells.push({ label: "10Y 殖利率", value: `${Number(regime.tnx10y).toFixed(2)}%` });
  if (regime.dxy != null) macroCells.push({ label: "DXY 美元", value: Number(regime.dxy).toFixed(2) });
  if (macro.sofrIorbSpreadBps != null) {
    const sp = Number(macro.sofrIorbSpreadBps);
    macroCells.push({ label: "SOFR–IORB", value: `${sp > 0 ? "+" : ""}${sp.toFixed(1)} bp` });
  }
  if (macro.srfBillions != null) {
    macroCells.push({ label: "SRF 用量", value: `$${Number(macro.srfBillions).toFixed(1)}B` });
  }

  const macroHtml = macroCells.length
    ? `<div class="macro-strip">${macroCells
        .map((c) => `<div class="macro-cell"><span class="macro-label">${c.label}</span><span class="macro-value">${c.value}</span></div>`)
        .join("")}</div>`
    : "";

  $("briefingContent").innerHTML = fgHtml + macroHtml;

  const hi = $("briefingHighlights");
  hi.innerHTML = "";
  if (valid.length) {
    const sorted = valid.slice().sort((a, b) => (b.expectedReturnPct ?? -999) - (a.expectedReturnPct ?? -999));
    const top = sorted[0];
    const bot = sorted[sorted.length - 1];
    const knives = valid.filter((t) => t.fallingKnife).map((t) => t.symbol);
    hi.innerHTML = `
      <span class="highlight-item up">預測領漲 (${top.holdDays}日)：${escapeHtml(top.symbol)} ${pctText(top.expectedReturnPct)}</span>
      <span class="highlight-item down">預測領跌 (${bot.holdDays}日)：${escapeHtml(bot.symbol)} ${pctText(bot.expectedReturnPct)}</span>
      ${knives.length ? `<span class="highlight-item warn">接飛刀：${escapeHtml(knives.join(", "))}</span>` : ""}
    `;
  }
}

function cleanDisplayName(t) {
  return String(t?.name || t?.symbol || "")
    .replace(/\s*\(Short-History\s*\/\s*IPO\s*Safe\)\s*/gi, "")
    .trim();
}

function renderOverviewCards(data) {
  const grid = $("cardsGrid");
  grid.innerHTML = "";
  const tickers = data.tickers || [];
  const savedWl = loadWatchlist(tickers.map((t) => t.symbol));
  $("tickerCount").textContent = `${savedWl.length} 隻股票`;

  for (const t of tickers) {
    const isUp = (t.expectedReturnPct ?? 0) >= 0;
    const card = document.createElement("button");
    card.type = "button";
    card.className = "stock-card";
    card.addEventListener("click", () => openDetail(t.symbol));

    const flagsHtml = actionableFlags(t.flags)
      .slice(0, 2)
      .map((f) => `<span class="badge ${badgeClass(f)}">${escapeHtml(f)}</span>`)
      .join("");
    const extraBadges = [];
    if (t.historyDays != null && t.historyDays < 200) {
      extraBadges.push(`<span class="badge warn">新上市・數據短 (${t.historyDays}日)</span>`);
    }
    if (Math.abs(Number(t.leverage || 1)) > 1 || ["SOXL", "SOXS", "SQQQ"].includes(t.symbol)) {
      extraBadges.push(`<span class="badge danger">槓桿／反向 ETF，唔適合長揸</span>`);
    }
    const displayName = cleanDisplayName(t);

    card.innerHTML = `
      <div class="card-top">
        <div class="card-left">
          <div class="card-symbol">${escapeHtml(t.symbol)}</div>
          <div class="card-name">${escapeHtml(displayName || t.sector || "冇數據")}</div>
        </div>
        <div class="card-right">
          <div class="card-price">${fmtPrice(t.lastPrice)}</div>
          <div class="card-ret ${isUp ? "up" : "down"}">${t.status === "ok" ? pctText(t.expectedReturnPct) : "冇數據"}</div>
        </div>
      </div>
      <div class="card-spark-slot"></div>
      <div class="card-stats">
        <div><span class="card-stat-label">目標價${t.holdDays != null ? ` (${t.holdDays}日)` : ""}</span><span class="card-stat-val">${fmtPrice(t.targetPrice)}</span></div>
        <div><span class="card-stat-label">上漲機率</span><span class="card-stat-val">${t.upsideProb != null ? `${(t.upsideProb * 100).toFixed(0)}%` : "冇數據"}</span></div>
        <div><span class="card-stat-label">信心</span><span class="card-stat-val">${t.confidence != null ? `${Number(t.confidence).toFixed(0)}` : "冇數據"}</span></div>
      </div>
      <div class="badge-row">${flagsHtml}${extraBadges.join("")}</div>
    `;

    card.querySelector(".card-spark-slot").appendChild(renderSparkline(t.dailyPath || [], isUp));
    grid.appendChild(card);
  }
}

function buildTechnicalsPanel(t) {
  const tech = t.technicals;
  if (!tech || (tech.rsi14 == null && tech.fstcK == null)) return null;

  const r14 = tech.rsi14;
  const rZone = tech.rsiZone;
  const rZoneTxt = rZone === "oversold" ? "超賣" : rZone === "overbought" ? "超買" : "中性";
  const rZoneCls = rZone === "oversold" ? "good" : rZone === "overbought" ? "danger" : "";

  const fk = tech.fstcK;
  const fd = tech.fstcD;
  const fZone = tech.fstcZone;
  const fZoneTxt = fZone === "oversold" ? "超賣" : fZone === "overbought" ? "超買" : "中性";
  const fZoneCls = fZone === "oversold" ? "good" : fZone === "overbought" ? "danger" : "";

  const activeChips = [];
  if (tech.fstcCross === "bullish_cross") {
    activeChips.push(`<span class="badge good">${fZone === "oversold" ? "低位金叉" : "金叉"}</span>`);
  } else if (tech.fstcCross === "bearish_cross") {
    activeChips.push(`<span class="badge danger">${fZone === "overbought" ? "高位死叉" : "死叉"}</span>`);
  }
  if ((tech.fstcEmbeddedDays || 0) >= 3) {
    activeChips.push(`<span class="badge warn">鈍化 ${tech.fstcEmbeddedDays}日</span>`);
  }
  const div = tech.divergence || {};
  if (div.type === "bullish_divergence") {
    activeChips.push(`<span class="badge good">底背離</span>`);
  } else if (div.type === "bearish_divergence") {
    activeChips.push(`<span class="badge danger">頂背離</span>`);
  }

  const rsiPct = r14 != null ? Math.max(0, Math.min(100, Number(r14))) : 50;
  const fkPct = fk != null ? Math.max(0, Math.min(100, Number(fk))) : 50;
  const impactNote = tech.modelImpact?.note || "";

  const panel = document.createElement("div");
  panel.className = "panel";
  panel.innerHTML = `
    <h3 class="panel-title">動能技術指標 (RSI / FSTC)</h3>
    <div class="osc-row">
      <div class="osc-head">
        <span class="osc-title">RSI (14)</span>
        <div class="osc-values">
          <span class="osc-val">${r14 != null ? Number(r14).toFixed(1) : "冇數據"}</span>
          ${r14 != null ? `<span class="badge ${rZoneCls}">${rZoneTxt}</span>` : ""}
        </div>
      </div>
      <div class="osc-bar">
        <span class="osc-tick" style="left:30%"></span>
        <span class="osc-tick" style="left:70%"></span>
        ${r14 != null ? `<span class="osc-marker" style="left:${rsiPct}%"></span>` : ""}
      </div>
    </div>
    <div class="osc-row">
      <div class="osc-head">
        <span class="osc-title">FSTC (14, 3)</span>
        <div class="osc-values">
          <span class="osc-val">${fk != null ? Number(fk).toFixed(1) : "冇數據"}</span>
          <span class="osc-sub">${fd != null ? `/ ${Number(fd).toFixed(1)}` : ""}</span>
          ${fk != null ? `<span class="badge ${fZoneCls}">${fZoneTxt}</span>` : ""}
          ${activeChips.join("")}
        </div>
      </div>
      <div class="osc-bar">
        <span class="osc-tick" style="left:20%"></span>
        <span class="osc-tick" style="left:80%"></span>
        ${fk != null ? `<span class="osc-marker" style="left:${fkPct}%"></span>` : ""}
      </div>
    </div>
    <div class="osc-note">${tech.signalSummary || ""}${impactNote ? ` — ${impactNote}` : ""}</div>
  `;
  return panel;
}

function renderDetailTab(t, tab) {
  const host = $("tabContent");
  host.innerHTML = "";
  const isUp = (t.expectedReturnPct ?? 0) >= 0;

  if (tab === "overview") {
    const p = document.createElement("div");
    p.className = "panel";
    p.innerHTML = `
      <h3 class="panel-title">重點摘要</h3>
      <div class="kpi-grid">
        <div class="kpi-box"><div class="kpi-label">終點預測價</div><div class="kpi-val ${isUp ? "up" : "down"}">${fmtPrice(t.targetPrice)}</div></div>
        <div class="kpi-box"><div class="kpi-label">持有窗口</div><div class="kpi-val">${t.holdDays ? `${t.holdDays} 日` : "冇數據"}</div></div>
        <div class="kpi-box"><div class="kpi-label">上漲機率</div><div class="kpi-val">${t.upsideProb != null ? `${(t.upsideProb * 100).toFixed(1)}%` : "冇數據"}</div></div>
        <div class="kpi-box"><div class="kpi-label">信心分數</div><div class="kpi-val">${t.confidence != null ? `${Number(t.confidence).toFixed(1)} / 100` : "冇數據"}</div></div>
      </div>
      <div class="spark-block spark-host"></div>
      <div class="ruler-block ruler-host"></div>
      <div class="ruler-summary">止盈 ${fmtPrice(t.takeProfit)}　·　止損 ${fmtPrice(t.stopLoss)}</div>
    `;
    p.querySelector(".spark-host").appendChild(renderSummaryChart(t.dailyPath || [], t.lastPrice));
    p.querySelector(".ruler-host").appendChild(renderPriceRuler(t));
    host.appendChild(p);
    const oscPanel = buildTechnicalsPanel(t);
    if (oscPanel) host.appendChild(oscPanel);
    return;
  }

  if (tab === "history") {
    const ind = t.indicators || {};
    const p = document.createElement("div");
    p.className = "panel";
    p.innerHTML = `
      <h3 class="panel-title">歷史技術指標與支撐阻力</h3>
      <div class="kpi-grid-3x3">
        <div class="kpi-box"><div class="kpi-label">MA20</div><div class="kpi-val">${fmtPrice(ind.ma20)}</div></div>
        <div class="kpi-box"><div class="kpi-label">MA50</div><div class="kpi-val">${fmtPrice(ind.ma50)}</div></div>
        <div class="kpi-box"><div class="kpi-label">MA200</div><div class="kpi-val">${ind.ma200 != null ? fmtPrice(ind.ma200) : "未有"}</div></div>
        <div class="kpi-box"><div class="kpi-label">支撐位</div><div class="kpi-val up">${fmtPrice(ind.support)}</div></div>
        <div class="kpi-box"><div class="kpi-label">阻力位</div><div class="kpi-val down">${fmtPrice(ind.resistance)}</div></div>
        <div class="kpi-box"><div class="kpi-label">RSI(14)</div><div class="kpi-val">${ind.rsi14 ?? "冇數據"}</div></div>
        <div class="kpi-box"><div class="kpi-label">KDJ (K/D/J)</div><div class="kpi-val kpi-val-sm nowrap">${ind.k ?? "—"} / ${ind.d ?? "—"} / ${ind.j ?? "—"}</div></div>
        <div class="kpi-box"><div class="kpi-label">MACD Hist</div><div class="kpi-val">${ind.macdHist ?? "冇數據"}</div></div>
        <div class="kpi-box"><div class="kpi-label">成交量比率</div><div class="kpi-val">${ind.volumeRatio != null ? `${ind.volumeRatio}x` : "冇數據"}</div></div>
      </div>
      <div class="empty-state-note">歷史樣本：${t.historyDays ?? "冇數據"} 日</div>
    `;
    host.appendChild(p);
    return;
  }

  if (tab === "forecast") {
    const fullPath = (t.dailyPath || []).slice(0, 45);
    const maxLen = fullPath.length;
    const options = [
      { key: "5", label: "5日", days: 5 },
      { key: "10", label: "10日", days: 10 },
      { key: "21", label: "21日", days: 21 },
      { key: "45", label: "45日", days: 45 },
    ];
    let selKey = state.forecastHorizon;
    const matchedOpt = options.find((o) => o.key === selKey);
    if (!matchedOpt || matchedOpt.days > maxLen) {
      selKey = maxLen >= 21 ? "21" : maxLen >= 10 ? "10" : "5";
      state.forecastHorizon = selKey;
    }
    const activeDays = Math.min(Number(selKey), maxLen);
    const slicedPath = fullPath.slice(0, activeDays);
    const endPt = slicedPath[slicedPath.length - 1];
    const baseP = t.lastPrice ?? (endPt ? endPt.price : null);
    const endRetPct = endPt && baseP ? ((endPt.price - baseP) / baseP) * 100 : null;
    const bandWidthPct =
      endPt && endPt.low1s != null && endPt.high1s != null && baseP
        ? ((endPt.high1s - endPt.low1s) / baseP) * 100
        : null;

    const switcherHtml = options
      .map((o) => {
        const disabled = o.days > maxLen;
        const isActive = selKey === o.key;
        const sub = disabled ? `<small>最長 ${maxLen} 日</small>` : "";
        return `<button type="button" class="horizon-pill ${isActive ? "active" : ""}" data-horizon="${o.key}" ${disabled ? "disabled" : ""}>${o.label}${sub}</button>`;
      })
      .join("");

    const modelKeys = Object.keys(MODEL_META).filter((k) => t.models && t.models[k]);
    const activeSet = new Set(state.selectedModels.filter((k) => modelKeys.includes(k)));
    const overlays = Array.from(activeSet).map((k) => ({
      key: k,
      label: MODEL_META[k].short,
      color: MODEL_META[k].color,
      path: (t.models[k].dailyPath || []).slice(0, activeDays),
    }));

    let customConsensusHtml = "";
    if (activeSet.size > 0) {
      let wSum = 0;
      let wpSum = 0;
      const prices = [];
      for (const k of activeSet) {
        const m = t.models[k];
        const mPath = (m.dailyPath || []).slice(0, activeDays);
        const mEnd = mPath.length ? mPath[mPath.length - 1].price : m.targetPrice;
        const w = m.weight || 1;
        if (mEnd != null) {
          wpSum += w * Number(mEnd);
          wSum += w;
          prices.push(Number(mEnd));
        }
      }
      if (wSum > 0 && baseP) {
        const avgEnd = wpSum / wSum;
        const avgRet = ((avgEnd - baseP) / baseP) * 100;
        const meanP = prices.reduce((a, b) => a + b, 0) / prices.length;
        const spread = Math.sqrt(prices.reduce((a, b) => a + (b - meanP) ** 2, 0) / prices.length);
        const spreadPct = (spread / baseP) * 100;
        customConsensusHtml = `
          <div class="chart-readout">
            <span><strong>自訂合奏（${activeSet.size} 模型）</strong></span>
            <span class="${avgRet >= 0 ? "up" : "down"}"><strong>${fmtPrice(avgEnd)}</strong> (${pctText(avgRet)})</span>
            <span class="muted">分歧 ±${spreadPct.toFixed(2)}%</span>
          </div>
        `;
      }
    }

    const pickerHtml = state.modelPickerOpen
      ? `<div class="model-picker" role="group" aria-label="模型曲線篩選">
          ${modelKeys
            .map((k) => {
              const meta = MODEL_META[k];
              const on = activeSet.has(k);
              return `<button type="button" class="model-chip ${on ? "active" : ""}" data-model="${k}"><span class="model-dot" style="background:${meta.color}"></span>${meta.short}</button>`;
            })
            .join("")}
        </div>`
      : "";

    const chartPanel = document.createElement("div");
    chartPanel.className = "panel";
    chartPanel.innerHTML = `
      <h3 class="panel-title">預測走勢圖</h3>
      <div class="forecast-controls">
        <div class="horizon-switcher">${switcherHtml}</div>
        <div class="model-actions">
          <button type="button" class="model-chip ${state.showConsensus ? "active" : ""}" data-action="consensus">合奏共識</button>
          <button type="button" class="model-chip ${state.modelPickerOpen ? "active" : ""}" data-action="togglePicker">比較模型 (${modelKeys.length})</button>
        </div>
      </div>
      ${pickerHtml}
      ${customConsensusHtml}
      <div class="kpi-grid kpi-spaced">
        <div class="kpi-box"><div class="kpi-label">窗口終點 (${activeDays}日)</div><div class="kpi-val ${endRetPct != null && endRetPct >= 0 ? "up" : "down"}">${endPt ? fmtPrice(endPt.price) : "冇數據"}</div></div>
        <div class="kpi-box"><div class="kpi-label">預期漲跌</div><div class="kpi-val ${endRetPct != null && endRetPct >= 0 ? "up" : "down"}">${endRetPct != null ? pctText(endRetPct) : "冇數據"}</div></div>
        <div class="kpi-box"><div class="kpi-label">±1σ 寬度</div><div class="kpi-val">${bandWidthPct != null ? `${bandWidthPct.toFixed(2)}%` : "冇數據"}</div></div>
      </div>
      <div id="forecastChartMount"></div>
    `;

    chartPanel.querySelectorAll(".horizon-pill").forEach((btn) => {
      bindPressSpring(btn, { pressScale: 1.05 });
      btn.addEventListener("click", () => {
        state.forecastHorizon = btn.dataset.horizon;
        state.forecastTableExpanded = false;
        renderDetailTab(t, "forecast");
      });
    });

    chartPanel.querySelectorAll(".model-chip").forEach((btn) => {
      bindPressSpring(btn, { pressScale: 1.05 });
      btn.addEventListener("click", () => {
        const act = btn.dataset.action;
        const mKey = btn.dataset.model;
        if (act === "consensus") {
          state.showConsensus = !state.showConsensus;
        } else if (act === "togglePicker") {
          state.modelPickerOpen = !state.modelPickerOpen;
        } else if (mKey) {
          const next = new Set(state.selectedModels);
          if (next.has(mKey)) next.delete(mKey);
          else next.add(mKey);
          state.selectedModels = Array.from(next);
          if (!state.selectedModels.length) state.showConsensus = true;
          saveModels(state.selectedModels);
        }
        renderDetailTab(t, "forecast");
      });
    });

    host.appendChild(chartPanel);
    const chartCtrl = createForecastChart(
      chartPanel.querySelector("#forecastChartMount"),
      slicedPath,
      t.lastPrice,
      t.recentHistory || [],
      overlays,
      state.showConsensus
    );
    if (chartCtrl) {
      chartPanel.querySelectorAll(".model-chip[data-model]").forEach((btn) => {
        const mKey = btn.dataset.model;
        btn.addEventListener("pointerenter", () => {
          if (activeSet.has(mKey)) chartCtrl.setHighlight(mKey);
        });
        btn.addEventListener("pointerleave", () => {
          chartCtrl.setHighlight(null);
        });
      });
    }

    const recentHist = t.recentHistory || [];
    const histRows = recentHist
      .slice()
      .reverse()
      .map((h) => {
        const up = (h.changePct ?? 0) >= 0;
        return `<tr><td>${h.date}</td><td><strong>${fmtPrice(h.close)}</strong></td><td class="${up ? "up" : "down"}">${pctText(h.changePct)}</td></tr>`;
      })
      .join("");

    const showCount = state.forecastTableExpanded ? slicedPath.length : Math.min(10, slicedPath.length);
    const fcRows = slicedPath
      .slice(0, showCount)
      .map((d, i) => {
        const prev = i > 0 ? slicedPath[i - 1].price : t.lastPrice;
        const up = d.price >= (prev ?? d.price);
        return `<tr><td>D${d.day}</td><td>${d.date}</td><td class="${up ? "up" : "down"}"><strong>${fmtPrice(d.price)}</strong></td><td class="muted">${fmtPrice(d.low1s)}–${fmtPrice(d.high1s)}</td></tr>`;
      })
      .join("");

    const split = document.createElement("div");
    split.className = "forecast-split";
    split.innerHTML = `
      <div class="panel">
        <h3 class="panel-title">近 10 日實際走勢</h3>
        ${
          recentHist.length
            ? `<div class="table-wrap"><table><thead><tr><th>日期</th><th>收盤</th><th>漲跌</th></tr></thead><tbody>${histRows}</tbody></table></div>`
            : `<div class="empty-state-line">冇數據</div>`
        }
      </div>
      <div class="panel">
        <h3 class="panel-title">未來預測明細（${activeDays} 日）</h3>
        <div class="table-wrap">
          <table>
            <thead><tr><th>日</th><th>日期</th><th>預測價</th><th>±1σ</th></tr></thead>
            <tbody>${fcRows || `<tr><td colspan="4" class="muted">冇數據</td></tr>`}</tbody>
          </table>
        </div>
        ${
          slicedPath.length > 10
            ? `<div class="table-toggle-wrap"><button type="button" id="toggleFcRows" class="chip-btn">${
                state.forecastTableExpanded ? "收合至前 10 日" : `展開全部 ${slicedPath.length} 日`
              }</button></div>`
            : ""
        }
      </div>
    `;
    const toggleBtn = split.querySelector("#toggleFcRows");
    if (toggleBtn) {
      toggleBtn.addEventListener("click", () => {
        state.forecastTableExpanded = !state.forecastTableExpanded;
        renderDetailTab(t, "forecast");
      });
    }
    host.appendChild(split);
    return;
  }

  if (tab === "news") {
    const news = t.signals?.newsSentiment || {};
    const rev = t.signals?.analystRevisions || {};
    const p = document.createElement("div");
    p.className = "panel";
    const items = (news.topHeadlines || [])
      .map((h) => {
        const s = h.score ?? 0;
        const cls = s > 0.15 ? "up" : s < -0.15 ? "down" : "muted";
        const catBadges = (h.catalystTags || [])
          .slice(0, 3)
          .map((tag) => `<span class="badge warn badge-cat">${escapeHtml(tag)}</span>`)
          .join("");
        const rawUrl = h.url || h.link || "";
        const safeUrl = /^https?:\/\//i.test(rawUrl) ? rawUrl : "";
        const titleHtml = safeUrl
          ? `<a class="news-title news-link" href="${escapeHtml(safeUrl)}" target="_blank" rel="noopener noreferrer">${escapeHtml(h.title)} ↗</a>`
          : `<div class="news-title">${escapeHtml(h.title)} <span class="muted" style="font-size:0.72rem">（無原文連結）</span></div>`;
        const srcText = h.source ? `${escapeHtml(h.source)} · ` : "";
        return `
          <div class="news-item">
            <div>
              ${titleHtml}
              <div class="news-meta">${srcText}約 ${h.ageDays ?? "—"} 日前${catBadges}</div>
            </div>
            <span class="badge ${s > 0.15 ? "good" : s < -0.15 ? "danger" : ""} ${cls}">${s > 0 ? "+" : ""}${Number(s).toFixed(2)}</span>
          </div>
        `;
      })
      .join("");

    p.innerHTML = `
      <h3 class="panel-title">新聞情緒與分析師修訂</h3>
      <div class="kpi-grid kpi-spaced">
        <div class="kpi-box"><div class="kpi-label">VADER 情緒</div><div class="kpi-val">${news.score != null ? news.score : "冇數據"}</div></div>
        <div class="kpi-box"><div class="kpi-label">近期標題</div><div class="kpi-val">${news.headlineCount ?? 0}</div></div>
        <div class="kpi-box"><div class="kpi-label">分析師修訂</div><div class="kpi-val kpi-val-sm">${escapeHtml(rev.label || "冇數據")}</div></div>
        <div class="kpi-box"><div class="kpi-label">上調 / 下調</div><div class="kpi-val kpi-val-sm">${rev.upgrades90d ?? 0} / ${rev.downgrades90d ?? 0}</div></div>
      </div>
      ${items || `<div class="empty-state-line">暫無最新 RSS 新聞標題</div>`}
    `;
    host.appendChild(p);
    return;
  }

  if (tab === "deep") {
    const models = t.models || {};
    const mRows = Object.keys(MODEL_META)
      .filter((k) => models[k])
      .map((k) => {
        const m = models[k];
        const meta = MODEL_META[k];
        const up = (m.expectedReturnPct ?? 0) >= 0;
        const mbt = m.backtest || {};
        return `
          <tr>
            <td><span class="model-dot model-dot-inline" style="background:${meta.color}"></span>${meta.short}</td>
            <td class="muted">${meta.family}</td>
            <td>${fmtPrice(m.targetPrice)}</td>
            <td class="${up ? "up" : "down"}">${pctText(m.expectedReturnPct)}</td>
            <td>${m.weight != null ? `${(m.weight * 100).toFixed(1)}%` : "冇數據"}</td>
            <td>${mbt.hitRate != null ? `${(mbt.hitRate * 100).toFixed(1)}%` : "冇數據"}</td>
            <td>${mbt.mae != null ? `${(mbt.mae * 100).toFixed(2)}%` : "冇數據"}</td>
            <td>${m.divergent ? `<span class="badge warn">分歧</span>` : `<span class="badge">一致</span>`}</td>
          </tr>
        `;
      })
      .join("");

    const bt = t.backtest || {};
    const sig = t.signals || {};
    const conf = t.conformal || {};
    const m6Brier = sig.m6BinaryML?.brier;
    const dragBadge =
      t.varianceDragPct != null
        ? `<span class="badge warn badge-spaced">3X 槓桿損耗 ${t.varianceDragPct}%</span>`
        : "";
    const p = document.createElement("div");
    p.className = "panel";
    p.innerHTML = `
      <h3 class="panel-title">9 模型並排對比 (M1–M9)${dragBadge}</h3>
      <div class="table-wrap table-wrap-spaced">
        <table>
          <thead><tr><th>模型</th><th>流派</th><th>終點價</th><th>方向</th><th>權重</th><th>回測命中率</th><th>MAE</th><th>分歧</th></tr></thead>
          <tbody>${mRows || `<tr><td colspan="8" class="muted">冇數據</td></tr>`}</tbody>
        </table>
      </div>
      <h3 class="panel-title">Purged Walk-Forward 回測 &amp; 進階訊號</h3>
      <div class="kpi-grid-3x3">
        <div class="kpi-box"><div class="kpi-label">回測命中率</div><div class="kpi-val">${bt.hitRate != null ? `${(bt.hitRate * 100).toFixed(1)}%` : "冇數據"}</div></div>
        <div class="kpi-box"><div class="kpi-label">MAE</div><div class="kpi-val">${bt.mae != null ? `${(bt.mae * 100).toFixed(2)}%` : "冇數據"}</div></div>
        <div class="kpi-box"><div class="kpi-label">Brier Score (M6)</div><div class="kpi-val">${m6Brier != null ? m6Brier : "冇數據"}</div></div>
        <div class="kpi-box"><div class="kpi-label">Hurst / 體制</div><div class="kpi-val kpi-val-xs">${t.hurst != null ? `${t.hurst} · ${escapeHtml(formatRegimeLabel(t.regimeLabel))}` : "冇數據"}</div></div>
        <div class="kpi-box"><div class="kpi-label">Conformal 區間</div><div class="kpi-val kpi-val-xs">${conf.q68Pct != null ? `±${conf.q68Pct}% / ±${conf.q90Pct}%` : "冇數據"}</div></div>
        <div class="kpi-box"><div class="kpi-label">期權 ATM IV</div><div class="kpi-val">${sig.options?.atmIv != null ? `${(sig.options.atmIv * 100).toFixed(1)}%` : "冇數據"}</div></div>
        <div class="kpi-box"><div class="kpi-label">下次財報</div><div class="kpi-val kpi-val-sm">${sig.earnings?.date || "冇數據"}</div></div>
        <div class="kpi-box"><div class="kpi-label">波動模型</div><div class="kpi-val kpi-val-xs">${t.volMethod || "冇數據"}</div></div>
        <div class="kpi-box"><div class="kpi-label">樣本數</div><div class="kpi-val">${bt.sampleSize ?? 0}</div></div>
      </div>
    `;
    host.appendChild(p);

    const m9 = t.m9;
    const m9Panel = document.createElement("div");
    m9Panel.className = "panel";
    if (!m9) {
      m9Panel.innerHTML = `<h3 class="panel-title">M9 Monte Carlo v3.0 風險分佈</h3><div class="empty-state-line">冇數據</div>`;
    } else {
      const q = m9.quantiles || {};
      const lastIdx = (q.p50 || []).length - 1;
      const p5End = lastIdx >= 0 ? q.p5[lastIdx] : null;
      const p50End = lastIdx >= 0 ? q.p50[lastIdx] : null;
      const p95End = lastIdx >= 0 ? q.p95[lastIdx] : null;
      const mbt = m9.backtest || null;
      const verLabel = m9.modelVersion ? escapeHtml(m9.modelVersion) : "v3.0";
      const modeLabel = m9.samplingMode === "student_t_short_history" ? "Student-t（短歷史）" : "Filtered Block Bootstrap";
      const fmtProb = (v) => (v != null ? `${(v <= 1 ? v * 100 : v).toFixed(1)}%` : "冇數據");
      const seText = m9.mcStandardError?.probPositivePct != null
        ? `±${m9.mcStandardError.probPositivePct}%`
        : "冇數據";
      const seNote = m9.mcStandardError?.note ? escapeHtml(m9.mcStandardError.note) : "";
      const warnHtml = m9.validationSampleWarning
        ? `<div class="status-banner" style="margin-top:10px;margin-bottom:0">${escapeHtml(m9.validationSampleWarning)}</div>`
        : "";
      const m9Badges = [
        m9.lowConfidence ? `<span class="badge warn">低信心</span>` : "",
        m9.isLeveragedEtf ? `<span class="badge danger">槓桿 ETF</span>` : "",
        m9.volRegime ? `<span class="badge">${escapeHtml(formatRegimeLabel(m9.volRegime))}</span>` : "",
      ]
        .filter(Boolean)
        .join("");
      const cvarNoteHtml = m9.cvar99Note
        ? `<div class="osc-note" style="margin-top:8px">${escapeHtml(m9.cvar99Note)}</div>`
        : "";
      const tq = m9.terminalQuantiles || {};
      const vm = m9.validationMetrics || {};
      const hy = m9.hygiene || {};
      const diagHtml = `
        <details class="m9-diagnostics">
          <summary>進階診斷</summary>
          <div class="m9-diag-grid">
            <div><span class="muted">Hygiene:</span> ${escapeHtml(hy.status || JSON.stringify(hy) || "—")}</div>
            <div><span class="muted">Block Length:</span> ${m9.blockLength ?? "—"}</div>
            <div><span class="muted">Antithetic:</span> ${m9.antitheticUsed != null ? (m9.antitheticUsed ? "是" : "否") : "—"}</div>
            <div><span class="muted">驗證指標:</span> ${vm.nFolds != null ? `${vm.nFolds} folds` : "—"}${vm.coverageP10P90 != null ? ` · P10–90 ${vm.coverageP10P90}%` : ""}</div>
            <div style="grid-column:1 / -1"><span class="muted">終點分位數:</span> P5 ${fmtPrice(tq.p5)} · P10 ${fmtPrice(tq.p10)} · P25 ${fmtPrice(tq.p25)} · P50 ${fmtPrice(tq.p50)} · P75 ${fmtPrice(tq.p75)} · P90 ${fmtPrice(tq.p90)} · P95 ${fmtPrice(tq.p95)}</div>
          </div>
        </details>
      `;
      m9Panel.innerHTML = `
        <h3 class="panel-title">M9 Monte Carlo ${verLabel}（${m9.paths?.toLocaleString() || "—"} 條路徑）${m9Badges ? ` <span class="m9-inline-badges">${m9Badges}</span>` : ""}</h3>
        <div class="kpi-grid-3x3">
          <div class="kpi-box"><div class="kpi-label">上漲機率 P(S<sub>T</sub> &gt; S<sub>0</sub>)</div><div class="kpi-val ${m9.probPositive != null && m9.probPositive >= 50 ? "up" : "down"}">${m9.probPositive != null ? `${m9.probPositive}%` : "冇數據"}</div></div>
          <div class="kpi-box"><div class="kpi-label">尾部風險 CVaR 95%</div><div class="kpi-val down">${m9.cvar95 != null ? `${m9.cvar95}%` : "冇數據"}</div></div>
          <div class="kpi-box"><div class="kpi-label">極端尾部 CVaR 99%</div><div class="kpi-val down">${m9.cvar99 != null ? `${m9.cvar99}%` : "冇數據"}</div></div>
          <div class="kpi-box"><div class="kpi-label">跌破 &gt;5% / 10% / 20%</div><div class="kpi-val kpi-val-xs down">${m9.probLossGt5 != null ? `${m9.probLossGt5}%` : "—"} / ${m9.probLossGt10 != null ? `${m9.probLossGt10}%` : "—"} / ${m9.probLossGt20 != null ? `${m9.probLossGt20}%` : "—"}</div></div>
          <div class="kpi-box"><div class="kpi-label">觸及止損 / 止盈機率</div><div class="kpi-val kpi-val-xs">${fmtProb(m9.probTouchStopLoss)} / ${fmtProb(m9.probTouchTakeProfit)}</div></div>
          <div class="kpi-box"><div class="kpi-label">抽樣標準誤 (SE)</div><div class="kpi-val kpi-val-sm">${seText}</div></div>
          <div class="kpi-box"><div class="kpi-label">中位 / P95 最大回撤</div><div class="kpi-val kpi-val-sm down">${m9.medianMaxDrawdown != null ? `${m9.medianMaxDrawdown}%` : "—"} / ${m9.p95MaxDrawdown != null ? `${m9.p95MaxDrawdown}%` : "—"}</div></div>
          <div class="kpi-box"><div class="kpi-label">終點 P5 / P50 / P95</div><div class="kpi-val kpi-val-xs">${fmtPrice(p5End)} / ${fmtPrice(p50End)} / ${fmtPrice(p95End)}</div></div>
          <div class="kpi-box"><div class="kpi-label">回測 P10–P90 / P5 跌破</div><div class="kpi-val kpi-val-xs">${mbt?.coverageP10P90 != null ? `${mbt.coverageP10P90}%` : "—"} / ${mbt?.breachBelowP5 != null ? `${mbt.breachBelowP5}%` : "—"}</div></div>
        </div>
        ${warnHtml}
        ${cvarNoteHtml}
        <div class="osc-note">${escapeHtml(modeLabel)} · 耗時 ${m9.runtimeMs ?? "—"} ms${mbt ? ` · 回測樣本 ${mbt.nFolds ?? mbt.sampleSize ?? "—"}（${mbt.evalHorizon}d）${mbt.effectiveIndependentPeriods != null ? ` · 獨立樣本 ${mbt.effectiveIndependentPeriods}` : ""}` : " · 短歷史暫無回測"}${seNote ? ` · ${seNote}` : ""}</div>
        ${diagHtml}
      `;
    }
    host.appendChild(m9Panel);
  }
}

function openDetail(symbol) {
  const t = (state.data?.tickers || []).find((x) => x.symbol === symbol);
  if (!t) return;
  state.selectedSymbol = symbol;
  state.activeTab = "overview";

  $("overviewView").classList.add("hidden");
  $("ledgerView").classList.add("hidden");
  $("detailView").classList.remove("hidden");
  $("backBtn").classList.remove("hidden");

  $("detailSymbol").textContent = t.symbol;
  $("detailSector").textContent = `${t.sector || "冇數據"} · ${t.sectorEtf || "SPY"}`;
  $("detailName").textContent = t.name || "";
  $("detailPrice").textContent = fmtPrice(t.lastPrice);
  const up = (t.expectedReturnPct ?? 0) >= 0;
  $("detailChange").className = `detail-change ${up ? "up" : "down"}`;
  $("detailChange").textContent = t.status === "ok" ? `預測 ${pctText(t.expectedReturnPct)} (${t.holdDays}日)` : "冇數據";

  const m9Top = t.m9 || {};
  const m9HeaderBadges = [
    m9Top.lowConfidence ? `<span class="badge warn">低信心</span>` : "",
    m9Top.isLeveragedEtf ? `<span class="badge danger">槓桿 ETF</span>` : "",
    m9Top.volRegime ? `<span class="badge">${escapeHtml(String(m9Top.volRegime))}</span>` : "",
  ]
    .filter(Boolean)
    .join("");
  $("detailBadges").innerHTML =
    actionableFlags(t.flags)
      .map((f) => `<span class="badge ${badgeClass(f)}">${escapeHtml(f)}</span>`)
      .join("") + m9HeaderBadges;

  document.querySelectorAll(".tab-btn").forEach((btn) => {
    btn.classList.toggle("active", btn.dataset.tab === state.activeTab);
  });
  renderDetailTab(t, state.activeTab);
  if (typeof setBottomNavActive === "function") setBottomNavActive("detail");
  window.scrollTo({ top: 0, behavior: "smooth" });
}

function closeDetail() {
  state.selectedSymbol = null;
  $("detailView").classList.add("hidden");
  $("ledgerView").classList.add("hidden");
  $("overviewView").classList.remove("hidden");
  $("backBtn").classList.add("hidden");
  if (typeof setBottomNavActive === "function") setBottomNavActive("overview");
}

function renderLedger() {
  const activeSub = document.querySelector(".ledger-sub.active")?.dataset.sub || "stock";
  if (activeSub !== "stock") {
    const emptyMsgs = {
      fx: "暫未有已鎖定貨幣預測紀錄（等待 data/fx.json 每日快照累積）",
      daily: "暫未有每日學習評分紀錄（樣本累積中，需至少 5 日正式評分）",
      horizon: "暫未有固定時段 (20/40/60d) 已到期評分紀錄",
      legacy: "暫無舊紀錄存檔",
    };
    $("gradedTodayBanner")?.classList.add("hidden");
    $("ledgerFilters")?.classList.add("hidden");
    $("ledgerSummary").innerHTML = `<div class="empty-state-line">${escapeHtml(emptyMsgs[activeSub] || "冇數據")}</div>`;
    $("modelLeaderboard").innerHTML = `<div class="empty-state-line">冇數據</div>`;
    $("ledgerTableWrap").innerHTML = `<div class="empty-state-line">${escapeHtml(emptyMsgs[activeSub] || "冇數據")}</div>`;
    return;
  }

  const ledger = state.records || { records: [] };
  const weights = state.weights || {};
  const records = ledger.records || [];

  const banner = $("gradedTodayBanner");
  if (ledger.gradedTodayCount > 0) {
    banner.textContent = `今日共有 ${ledger.gradedTodayCount} 筆預測到期並完成評分：${(ledger.gradedTodaySymbols || []).join(", ")}`;
    banner.classList.remove("hidden");
  } else {
    banner.classList.add("hidden");
  }

  const graded = records.filter((r) => r.status === "graded" && r.grade);
  const active = records.filter((r) => r.status !== "graded");
  const hasGraded = graded.length > 0;

  $("ledgerFilters").classList.toggle("hidden", !hasGraded);

  if (hasGraded) {
    const hitRate = graded.filter((r) => r.grade.directionHit).length / graded.length;
    const inBandRate = graded.filter((r) => r.grade.inTightBand).length / graded.length;
    const maePct = graded.reduce((s, r) => s + Number(r.grade.absErrorPct || 0), 0) / graded.length;
    $("ledgerSummary").innerHTML = `
      <div class="kpi-box"><div class="kpi-label">總快照</div><div class="kpi-val">${records.length}</div></div>
      <div class="kpi-box"><div class="kpi-label">進行中</div><div class="kpi-val">${active.length}</div></div>
      <div class="kpi-box"><div class="kpi-label">已到期</div><div class="kpi-val">${graded.length}</div></div>
      <div class="kpi-box"><div class="kpi-label">方向命中率</div><div class="kpi-val">${(hitRate * 100).toFixed(1)}%</div></div>
      <div class="kpi-box"><div class="kpi-label">窄帶命中率</div><div class="kpi-val">${(inBandRate * 100).toFixed(1)}%</div></div>
      <div class="kpi-box"><div class="kpi-label">平均誤差</div><div class="kpi-val">${maePct.toFixed(2)}%</div></div>
    `;
  } else {
    $("ledgerSummary").innerHTML = `
      <div class="kpi-box"><div class="kpi-label">總快照</div><div class="kpi-val">${records.length}</div></div>
      <div class="kpi-box"><div class="kpi-label">進行中</div><div class="kpi-val">${active.length}</div></div>
      <div class="kpi-box"><div class="kpi-label">已到期</div><div class="kpi-val">0</div></div>
    `;
  }

  const earliestEnd = active.map((r) => r.endDate).filter(Boolean).sort()[0];
  if (!hasGraded) {
    $("modelLeaderboard").innerHTML = `<div class="empty-state-line">尚待首筆到期・最快 ${earliestEnd || "—"}</div>`;
  } else {
    const lb = weights.leaderboard || {};
    const gWeights = weights.globalWeights || {};
    const lbRows = Object.keys(MODEL_META)
      .map((k) => {
        const info = lb[k] || {};
        const gw = gWeights[k];
        return `
          <tr>
            <td>${MODEL_META[k].short}</td>
            <td>${info.hitRate != null ? `${(info.hitRate * 100).toFixed(1)}%` : "冇數據"}</td>
            <td>${info.maePct != null ? `${info.maePct.toFixed(2)}%` : "冇數據"}</td>
            <td>${info.sampleSize ?? 0}</td>
            <td>${gw != null ? `${(gw * 100).toFixed(1)}%` : "冇數據"}</td>
          </tr>
        `;
      })
      .join("");
    $("modelLeaderboard").innerHTML = `
      <table>
        <thead><tr><th>模型</th><th>命中率</th><th>MAE</th><th>樣本數</th><th>權重</th></tr></thead>
        <tbody>${lbRows}</tbody>
      </table>
    `;
  }

  const todayMs = new Date(new Date().toISOString().slice(0, 10)).getTime();
  const filtered = records
    .filter((r) => !hasGraded || state.ledgerFilter === "all" || r.status === state.ledgerFilter)
    .slice()
    .sort((a, b) => String(a.endDate || "9999").localeCompare(String(b.endDate || "9999")));

  const visibleRows = state.ledgerExpanded ? filtered : filtered.slice(0, 5);
  const rows = visibleRows
    .map((r) => {
      const g = r.grade;
      let countdownBadge = "";
      if (r.status !== "graded" && r.endDate) {
        const daysLeft = Math.max(0, Math.ceil((new Date(r.endDate).getTime() - todayMs) / 86400000));
        countdownBadge = ` <span class="badge ${daysLeft <= 7 ? "warn" : "info"}">剩 ${daysLeft} 天</span>`;
      }
      const statusBadge =
        r.status === "graded"
          ? `<span class="badge ${g?.directionHit ? "good" : "danger"}">${g?.directionHit ? "命中" : "偏差"}</span>`
          : `<span class="badge info">${r.checkpoint || `${r.holdDays || ""}d`}</span>`;
      return `
        <tr>
          <td><strong>${r.symbol}</strong></td>
          <td>${r.forecastDate}</td>
          <td>${r.endDate}${countdownBadge}</td>
          <td>${fmtPrice(r.targetPrice)}</td>
          ${hasGraded ? `<td>${g ? fmtPrice(g.actualEndPrice) : "—"}</td><td>${g ? `${g.errorPct > 0 ? "+" : ""}${g.errorPct}%` : "—"}</td><td>${g ? `${g.dailyMatched}/${g.dailyTotal}` : "—"}</td>` : ""}
          <td>${statusBadge}</td>
        </tr>
      `;
    })
    .join("");

  const theadCols = hasGraded
    ? `<tr><th>股票</th><th>預測日</th><th>到期日</th><th>預測價</th><th>實際價</th><th>誤差</th><th>逐日方向</th><th>狀態</th></tr>`
    : `<tr><th>股票</th><th>預測日</th><th>到期日</th><th>預測價</th><th>週期</th></tr>`;
  const colSpan = hasGraded ? 8 : 5;
  const toggleBtnHtml =
    filtered.length > 5
      ? `<div class="table-toggle-wrap"><button type="button" id="toggleLedgerRows" class="chip-btn">${
          state.ledgerExpanded ? "收合至前 5 筆" : `展開全部 ${filtered.length} 筆`
        }</button></div>`
      : "";

  $("ledgerTableWrap").innerHTML = `
    <table>
      <thead>${theadCols}</thead>
      <tbody>${rows || `<tr><td colspan="${colSpan}" class="muted">暫無紀錄</td></tr>`}</tbody>
    </table>
    ${toggleBtnHtml}
  `;
  const tBtn = $("toggleLedgerRows");
  if (tBtn) {
    tBtn.addEventListener("click", () => {
      state.ledgerExpanded = !state.ledgerExpanded;
      renderLedger();
    });
  }
}

function openLedger() {
  state.selectedSymbol = null;
  $("overviewView").classList.add("hidden");
  $("detailView").classList.add("hidden");
  $("ledgerView").classList.remove("hidden");
  $("backBtn").classList.remove("hidden");
  renderLedger();
  if (typeof setBottomNavActive === "function") setBottomNavActive("ledger");
  window.scrollTo({ top: 0, behavior: "smooth" });
}

const STORAGE_KEY_REDUCE_TRANSPARENCY = "stock_forecast_reduce_transparency_v1";
const NAV_ORDER = ["overview", "quant", "fx", "improve", "ledger"];
let navIndicatorSpring = null;
let navCollapseSpring = null;

function setBottomNavActive(key, immediate = false, velocity = undefined) {
  const nav = $("bottomNav");
  if (!nav) return;
  const items = nav.querySelectorAll(".bottom-nav-item");
  const idx = Math.max(0, NAV_ORDER.indexOf(key));
  items.forEach((btn) => {
    const active = btn.dataset.nav === key;
    btn.classList.toggle("active", active);
    if (active) btn.setAttribute("aria-current", "page");
    else btn.removeAttribute("aria-current");
  });
  const indicator = $("bottomNavIndicator");
  if (indicator && navIndicatorSpring) {
    const slotW = (nav.clientWidth - 10) / NAV_ORDER.length;
    const opts = { immediate };
    if (velocity !== undefined && Number.isFinite(velocity)) {
      opts.velocity = velocity;
    }
    navIndicatorSpring.set(idx * slotW, opts);
  }
}

function hideAllMainViews() {
  ["overviewView", "detailView", "ledgerView", "quantView", "fxView", "improveView"].forEach((id) => {
    const el = $(id);
    if (el) el.classList.add("hidden");
  });
}

function navigateToTab(target, velocity = undefined) {
  if (target === "overview") {
    hideAllMainViews();
    closeDetail();
    setBottomNavActive("overview", false, velocity);
  } else if (target === "quant") {
    hideAllMainViews();
    $("quantView")?.classList.remove("hidden");
    $("backBtn")?.classList.remove("hidden");
    renderQuantView(state.data?.tickers || []);
    setBottomNavActive("quant", false, velocity);
  } else if (target === "fx") {
    hideAllMainViews();
    $("fxView")?.classList.remove("hidden");
    $("backBtn")?.classList.remove("hidden");
    renderFxView();
    setBottomNavActive("fx", false, velocity);
  } else if (target === "improve") {
    hideAllMainViews();
    $("improveView")?.classList.remove("hidden");
    $("backBtn")?.classList.remove("hidden");
    renderImproveView(state.records, state.weights);
    setBottomNavActive("improve", false, velocity);
  } else if (target === "detail") {
    hideAllMainViews();
    const first = (state.data?.tickers || [])[0];
    const sym = state.selectedSymbol || (first ? first.symbol : null);
    if (sym) openDetail(sym);
    setBottomNavActive("detail", false, velocity);
  } else if (target === "ledger") {
    hideAllMainViews();
    openLedger();
    setBottomNavActive("ledger", false, velocity);
  }
  window.scrollTo({ top: 0, behavior: "smooth" });
}

function initBottomNav() {
  const nav = $("bottomNav");
  const indicator = $("bottomNavIndicator");
  const scrollEdgeTop = $("scrollEdgeTop");
  if (!nav || !indicator) return;

  navIndicatorSpring = new Spring(0, {
    stiffness: 360,
    damping: 26,
    precision: 0.25,
    onUpdate: (x, v) => {
      const stretch = 1 + Math.min(Math.abs(v) * 0.00018, 0.16);
      indicator.style.setProperty("--nav-indicator-x", `${x.toFixed(2)}px`);
      indicator.style.setProperty("--nav-indicator-sx", stretch.toFixed(4));
    },
    onRest: () => {
      indicator.style.willChange = "";
    },
  });

  navCollapseSpring = new Spring(0, {
    stiffness: 220,
    damping: 24,
    precision: 0.002,
    onUpdate: (c) => {
      const clamped = Math.max(0, Math.min(1, c));
      nav.style.setProperty("--nav-collapse", clamped.toFixed(4));
    },
    onRest: () => {
      nav.style.willChange = "";
    },
  });

  // Draggable lens state (follows finger, stretches with velocity, flick jumps tabs, switches on release)
  let dragging = false;
  let dragStartX = 0;
  let dragStartIndicatorX = 0;
  let lastPointerX = 0;
  let lastPointerTime = 0;
  let dragVelocity = 0;
  let didDragMove = false;

  const getSlotW = () => Math.max(1, (nav.clientWidth - 10) / NAV_ORDER.length);
  const maxIndicatorX = () => getSlotW() * (NAV_ORDER.length - 1);

  nav.addEventListener("pointerdown", (e) => {
    const slotW = getSlotW();
    dragging = true;
    didDragMove = false;
    dragStartX = e.clientX;
    dragStartIndicatorX = navIndicatorSpring.position;
    lastPointerX = e.clientX;
    lastPointerTime = performance.now();
    dragVelocity = 0;
    indicator.style.willChange = "transform";
    indicator.style.setProperty("--nav-indicator-sx", "1.06");
    if (Number.isNaN(dragStartIndicatorX)) dragStartIndicatorX = slotW;
  }, { passive: true });

  nav.addEventListener("pointermove", (e) => {
    if (!dragging) return;
    const dx = e.clientX - dragStartX;
    if (!didDragMove && Math.abs(dx) > 6) {
      didDragMove = true;
      if (typeof nav.setPointerCapture === "function") {
        try { nav.setPointerCapture(e.pointerId); } catch { /* ignore */ }
      }
    }
    if (!didDragMove) return;

    const now = performance.now();
    const dt = Math.max((now - lastPointerTime) / 1000, 0.008);
    dragVelocity = (e.clientX - lastPointerX) / dt;
    lastPointerX = e.clientX;
    lastPointerTime = now;

    const rawX = dragStartIndicatorX + dx;
    const clampedX = Math.max(0, Math.min(maxIndicatorX(), rawX));
    const stretch = 1.04 + Math.min(Math.abs(dragVelocity) * 0.00018, 0.16);
    navIndicatorSpring.snap(clampedX);
    indicator.style.setProperty("--nav-indicator-x", `${clampedX.toFixed(2)}px`);
    indicator.style.setProperty("--nav-indicator-sx", stretch.toFixed(4));
  }, { passive: true });

  const endDrag = (e) => {
    if (!dragging) return;
    dragging = false;
    if (e && typeof nav.releasePointerCapture === "function") {
      try {
        if (nav.hasPointerCapture && nav.hasPointerCapture(e.pointerId)) {
          nav.releasePointerCapture(e.pointerId);
        }
      } catch { /* ignore */ }
    }
    if (!didDragMove) {
      indicator.style.setProperty("--nav-indicator-sx", "1");
      return;
    }
    const slotW = getSlotW();
    const projectedX = navIndicatorSpring.position + dragVelocity * 0.14;
    const targetIdx = Math.max(0, Math.min(NAV_ORDER.length - 1, Math.round(projectedX / slotW)));
    const releaseVel = dragVelocity * 0.4;
    navigateToTab(NAV_ORDER[targetIdx], releaseVel);
    // Reset cleanly on next tick so releasing outside a button never swallows the next tap
    window.setTimeout(() => {
      didDragMove = false;
    }, 0);
  };

  nav.addEventListener("pointerup", endDrag, { passive: true });
  nav.addEventListener("pointercancel", endDrag, { passive: true });

  nav.querySelectorAll(".bottom-nav-item").forEach((btn) => {
    bindPressSpring(btn, { pressScale: 1.05 });
    btn.addEventListener("click", () => {
      if (didDragMove) {
        didDragMove = false;
        return;
      }
      indicator.style.willChange = "transform";
      navigateToTab(btn.dataset.nav);
    });
  });

  // Isolated rAF-deduped scroll handler for tab bar collapse & top gradient edge fade
  let lastY = window.scrollY || 0;
  let scrollAccum = 0;
  let scrollRafPending = false;
  const flushScroll = () => {
    scrollRafPending = false;
    const y = Math.max(0, window.scrollY || 0);
    const dy = y - lastY;
    lastY = y;

    const scrollEdgeBottom = $("scrollEdgeBottom");
    if (scrollEdgeTop) {
      const edgeOpacity = Math.max(0, Math.min(1, y / 36));
      scrollEdgeTop.style.setProperty("--scroll-edge", edgeOpacity.toFixed(3));
    }
    if (scrollEdgeBottom) {
      const maxScroll = Math.max(0, document.documentElement.scrollHeight - window.innerHeight);
      const fromBottom = Math.max(0, maxScroll - y);
      const bottomOpacity = maxScroll <= 0 ? 0 : Math.max(0, Math.min(1, Math.min(y / 36, fromBottom / 36)));
      scrollEdgeBottom.style.setProperty("--scroll-edge", bottomOpacity.toFixed(3));
    }

    nav.style.willChange = "transform";
    if (y < 24) {
      scrollAccum = 0;
      navCollapseSpring.set(0);
      return;
    }
    scrollAccum = Math.max(-120, Math.min(120, scrollAccum + dy));
    if (dy > 0) {
      navCollapseSpring.set(Math.min(1, Math.max(0, scrollAccum / 90)));
    } else if (dy < 0) {
      navCollapseSpring.set(Math.min(1, Math.max(0, (scrollAccum + 40) / 90)));
    }
  };

  window.addEventListener("scroll", () => {
    if (!scrollRafPending) {
      scrollRafPending = true;
      window.requestAnimationFrame(flushScroll);
    }
  }, { passive: true });

  window.addEventListener("resize", () => {
    const active = nav.querySelector(".bottom-nav-item.active");
    setBottomNavActive(active ? active.dataset.nav : "overview", true);
  }, { passive: true });

  setBottomNavActive("overview", true);
}

function initSettingsPopover() {
  const btn = $("settingsBtn");
  const popover = $("settingsPopover");
  const toggle = $("reduceTransparencyToggle");
  if (!btn || !popover) return;

  // Restore saved manual reduced-transparency preference
  try {
    const saved = window.localStorage.getItem(STORAGE_KEY_REDUCE_TRANSPARENCY) === "1";
    document.documentElement.classList.toggle("reduce-transparency", saved);
    if (toggle) toggle.checked = saved;
  } catch {
    // Ignore storage errors
  }

  if (toggle) {
    toggle.addEventListener("change", () => {
      const enabled = Boolean(toggle.checked);
      document.documentElement.classList.toggle("reduce-transparency", enabled);
      try {
        window.localStorage.setItem(STORAGE_KEY_REDUCE_TRANSPARENCY, enabled ? "1" : "0");
      } catch {
        // Ignore storage errors
      }
    });
  }

  let isOpen = false;
  const morphSpring = new Spring(0, {
    stiffness: 380,
    damping: 28,
    precision: 0.005,
    onUpdate: (v) => {
      const s = 0.86 + 0.14 * v;
      popover.style.opacity = String(Math.max(0, Math.min(1, v)).toFixed(3));
      popover.style.transform = `scale(${s.toFixed(4)}) translateY(${((1 - v) * -6).toFixed(2)}px)`;
    },
    onRest: (v) => {
      if (v <= 0.01 && !isOpen) {
        popover.classList.add("hidden");
      }
    },
  });

  const positionPopover = () => {
    const r = btn.getBoundingClientRect();
    const right = Math.max(12, window.innerWidth - r.right);
    const top = Math.max(12, r.bottom + 10);
    popover.style.top = `${Math.round(top)}px`;
    popover.style.right = `${Math.round(right)}px`;
  };

  const setOpen = (next) => {
    isOpen = next;
    btn.setAttribute("aria-expanded", String(isOpen));
    if (isOpen) {
      positionPopover();
      popover.classList.remove("hidden");
      morphSpring.set(1);
    } else {
      morphSpring.set(0);
    }
  };

  window.addEventListener("resize", () => {
    if (isOpen) positionPopover();
  }, { passive: true });
  window.addEventListener("scroll", () => {
    if (isOpen) positionPopover();
  }, { passive: true });

  btn.addEventListener("click", (e) => {
    e.stopPropagation();
    setOpen(!isOpen);
  });

  document.addEventListener("click", (e) => {
    if (isOpen && !popover.contains(e.target) && e.target !== btn) {
      setOpen(false);
    }
  });
}

async function loadData() {
  showBanner("");
  try {
    const [fRes, rRes, wRes] = await Promise.all([
      fetch(`${DATA_URL}?t=${Date.now()}`, { cache: "no-store" }),
      fetch(`${RECORDS_URL}?t=${Date.now()}`, { cache: "no-store" }).catch(() => null),
      fetch(`${WEIGHTS_URL}?t=${Date.now()}`, { cache: "no-store" }).catch(() => null),
    ]);
    if (!fRes.ok) throw new Error(`HTTP ${fRes.status}`);
    const data = await fRes.json();
    state.data = data;
    if (rRes && rRes.ok) state.records = await rRes.json();
    if (wRes && wRes.ok) state.weights = await wRes.json();

    renderBriefing(data);
    renderOverviewCards(data);
    if (state.selectedSymbol) {
      openDetail(state.selectedSymbol);
    } else if (!$("ledgerView").classList.contains("hidden")) {
      renderLedger();
    }
  } catch {
    showBanner("尚未載入 data/forecasts.json。請先喺 GitHub Actions 執行 workflow 生成數據。");
    $("briefingTitle").textContent = "等待數據…";
    $("cardsGrid").innerHTML = "";
  }
}

document.addEventListener("DOMContentLoaded", () => {
  initLiquidGlass("[data-liquid-glass]");
  initBottomNav();
  initSettingsPopover();
  bindPressSpringsIn(document, ".header-group-btn, .header-pill, .chip-btn, .tab-btn");

  $("backBtn").addEventListener("click", () => {
    hideAllMainViews();
    closeDetail();
    setBottomNavActive("overview");
  });
  $("ledgerBtn")?.addEventListener("click", () => {
    hideAllMainViews();
    openLedger();
  });

  const mktBadge = $("marketStatusBadge");
  if (mktBadge) {
    const st = getUsMarketStatus();
    mktBadge.textContent = st.label;
    mktBadge.className = `badge market-status-badge ${st.cls}`;
  }

  const editWlBtn = $("editWatchlistBtn");
  const wlEditor = $("watchlistEditor");
  if (editWlBtn && wlEditor) {
    editWlBtn.addEventListener("click", () => {
      const opening = wlEditor.classList.contains("hidden");
      wlEditor.classList.toggle("hidden", !opening);
      if (opening) {
        const tickers = state.data?.tickers || [];
        const bySym = Object.fromEntries(tickers.map((t) => [t.symbol, t]));
        const render = (list) => {
          saveWatchlist(list);
          renderWatchlistEditor(wlEditor, list, bySym, render);
        };
        render(loadWatchlist(tickers.map((t) => t.symbol)));
      }
    });
  }

  document.querySelectorAll(".ledger-sub").forEach((btn) => {
    btn.addEventListener("click", () => {
      document.querySelectorAll(".ledger-sub").forEach((b) => b.classList.toggle("active", b === btn));
      renderLedger();
    });
  });

  document.querySelectorAll(".ledger-filter").forEach((btn) => {
    btn.addEventListener("click", () => {
      state.ledgerFilter = btn.dataset.filter;
      document.querySelectorAll(".ledger-filter").forEach((b) => b.classList.toggle("active", b === btn));
      renderLedger();
    });
  });
  document.querySelectorAll(".tab-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      state.activeTab = btn.dataset.tab;
      document.querySelectorAll(".tab-btn").forEach((b) => b.classList.toggle("active", b === btn));
      const t = (state.data?.tickers || []).find((x) => x.symbol === state.selectedSymbol);
      if (t) renderDetailTab(t, state.activeTab);
    });
  });
  loadData();
});
