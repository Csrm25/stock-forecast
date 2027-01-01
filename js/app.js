import { buildAnalogSvgHtml, createForecastChart, fmtPrice, renderPriceRuler, renderSparkline, renderSummaryChart } from "./charts.js?v=20270102m";
import { Spring, bindPressSpring, bindPressSpringsIn } from "./spring.js?v=20270102m";
import { initLiquidGlass } from "./liquid-glass.js?v=20270102m";
import {
  addToMarketWatchlist,
  getUsMarketStatus,
  isChasingHigh,
  loadWatchlist,
  patchFxCardsInPlace,
  renderFxView,
  renderVotingBar,
  renderWatchlistEditor,
  saveWatchlist,
} from "./modules.js?v=20270102m";
import { renderHoldingsView } from "./holdings.js?v=20270102m";
import { renderLearnView } from "./learn.js?v=20270102m";
import { renderQuantView } from "./quant.js?v=20270102m";
import {
  calcDistPct,
  fetchLiveFx,
  fetchLiveQuotes,
  formatLiveTime,
  getLiveBadgeMeta,
  startLivePolling,
} from "./live-quotes.js?v=20270102m";

const REGIME_LABELS = {
  normal: "正常市況",
  low: "低波動環境",
  high: "高波動環境",
  elevated: "波動偏高",
  high_vol: "高波動",
  high_vol_stress: "高波動壓力",
  low_vol: "低波動",
  range_low_vol: "低波盤整",
  range: "區間上落",
  trend: "趨勢市",
  trend_up: "上升趨勢",
  trend_down: "下跌趨勢",
  risk_off: "避險市況",
  crash: "急跌",
  selloff: "急跌",
  rally: "急升",
};
const formatRegimeLabel = (r) => {
  if (!r) return "";
  const key = String(r).trim().toLowerCase();
  if (REGIME_LABELS[key]) return REGIME_LABELS[key];
  return /^[a-z0-9_\s-]+$/i.test(String(r)) ? "" : String(r);
};

function formatHighLowMethodTags(method) {
  if (!method) return [];
  const raw = String(method).toLowerCase();
  const tags = [];
  if (raw.includes("conformal")) tags.push({ text: "80% 校準區間", cls: "info" });
  else if (raw.includes("uncalibrated") || raw.includes("atr")) tags.push({ text: "區間未校準", cls: "warn" });
  else if (raw.includes("quantile")) tags.push({ text: "分位區間", cls: "info" });
  if (raw.includes("div") && !raw.includes("diverg")) tags.push({ text: "即將派息", cls: "warn" });
  if (raw.includes("diverg")) tags.push({ text: "模型分歧加闊", cls: "warn" });
  if (raw.includes("lockup")) tags.push({ text: "解禁風險", cls: "danger" });
  if (raw.includes("earn")) tags.push({ text: "財報窗口", cls: "warn" });
  return tags;
}

const URLS = {
  usForecast: "./data/forecasts_us.json",
  usForecastLegacy: "./data/forecasts.json",
  hkForecast: "./data/forecasts_hk.json",
  fxForecast: "./data/fx.json",
  usRecords: "./data/records_us.json",
  usRecordsLegacy: "./data/records.json",
  hkRecords: "./data/records_hk.json",
  fxRecords: "./data/records_fx.json",
  usWeights: "./data/model_weights_us.json",
  usWeightsLegacy: "./data/model_weights.json",
  hkWeights: "./data/model_weights_hk.json",
  fxWeights: "./data/model_weights_fx.json",
  aiSummary: "./data/ai-summary.json",
  aiM10: "./data/ai-m10-forecasts.json",
  aiLessons: "./data/ai-lessons.json",
  aiFilings: "./data/ai-filings.json",
  aiVision: "./data/ai-vision.json",
  aiVerification: "./data/ai-verification.json",
};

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
const STORAGE_KEY_STOCK_MKT = "sf_stock_market_v1";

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

function loadSavedStockMarket() {
  try {
    const v = window.localStorage.getItem(STORAGE_KEY_STOCK_MKT);
    return v === "HK" ? "HK" : "US";
  } catch {
    return "US";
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
  stockMarket: loadSavedStockMarket(),
  markets: {
    US: { forecast: null, records: null, weights: null },
    HK: { forecast: null, records: null, weights: null },
    FX: { forecast: null, records: null, weights: null },
  },
  data: null,
  records: null,
  weights: null,
  aiSummary: null,
  aiM10: null,
  aiLessons: null,
  aiFilings: null,
  aiVision: null,
  aiVerification: null,
  liveQuotes: {},
  liveFx: {},
  livePollingStarted: false,
  selectedSymbol: null,
  selectedMarket: "US",
  activeView: "home",
  activeTab: "overview",
  stockFilter: "all",
  stockSearch: "",
  stockSort: "upside",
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

const GLOSSARY = {
  MAE: "平均絕對誤差：預測價同實際價平均差幾多 %，越細越準。",
  RMSE: "均方根誤差：放大咗大錯嘅平均誤差，用嚟睇會唔會成日估錯大市。",
  "Range Coverage": "區間覆蓋率：實際最高/最低價有幾多 % 落返預測 High–Low 範圍入面。",
  IV: "隱含波動率：期權市場定價反映未來大約幾大波幅，越貴即係大家預期越波動。",
  Sharpe: "夏普比率：每承擔一分波動風險賺到幾多回報，越高越抵買。",
  高分歧: "M1–M9 模型對方向睇法差好遠，信心會下調、高低區間亦會拉闊。",
};

function helpBtn(term) {
  if (!GLOSSARY[term]) return "";
  return `<button type="button" class="help-q" data-glossary="${escapeHtml(term)}" aria-label="解釋 ${escapeHtml(term)}">?</button>`;
}

function getVerdict(item) {
  const expRet = Number(item?.expectedReturnPct ?? 0);
  const dvol = Number(item?.dailyVolPct ?? 0);
  const flags = Array.isArray(item?.flags) ? item.flags : [];
  const isDiv = item?.highDivergence === true || flags.some((f) => String(f).includes("分歧"));
  let label = "觀望";
  let cls = "neutral";
  let line = "升跌訊號偏中性，等更明確突破先再跟。";
  if (isDiv && Math.abs(expRet) < 3.5) {
    label = "模型分歧・小心";
    cls = "warn";
    line = "M1–M9 睇法分歧大，短線方向未明，唔好重注追價。";
  } else if (expRet >= 1.5 || item?.direction === "bullish") {
    label = "偏睇好";
    cls = "up";
    line = `模型整體偏向上望（預期 ${pctText(expRet)}），留意止損紀律。`;
  } else if (expRet <= -1.5 || item?.direction === "bearish") {
    label = "偏睇淡";
    cls = "down";
    line = `模型整體偏保守向下（預期 ${pctText(expRet)}），暫宜小心回吐。`;
  }
  let riskLabel = "中波動";
  let riskCls = "mid";
  if (dvol > 0 && dvol <= 1.6) {
    riskLabel = "低波動";
    riskCls = "low";
  } else if (dvol > 3.2) {
    riskLabel = "高波動";
    riskCls = "high";
  }
  return { label, cls, line, riskLabel, riskCls };
}

function getAbstainInfo(item) {
  if (item?.abstainZone?.active) {
    return { active: true, reason: item.abstainZone.reason || "無明顯優勢" };
  }
  const p = item?.upsideProb != null ? Number(item.upsideProb) : null;
  if (item?.signals?.earnings?.inHorizon) {
    return { active: true, reason: "財報窗口" };
  }
  if (item?.symbol === "ANT" || (Array.isArray(item?.flags) && item.flags.some((f) => String(f).includes("解禁")))) {
    return { active: true, reason: "解禁風險" };
  }
  if (p != null && Number.isFinite(p) && p >= 0.45 && p <= 0.55) {
    return { active: true, reason: "勝率接近 50%" };
  }
  return { active: false, reason: "" };
}

function renderVerdictCardHtml(item) {
  const v = getVerdict(item);
  const abs = getAbstainInfo(item);
  const expRet = Number(item?.expectedReturnPct ?? 0);
  const dirLabel = abs.active
    ? `觀望（${abs.reason || "無明顯優勢"}）`
    : expRet >= 1.5 || item?.direction === "bullish"
      ? "偏睇好"
      : expRet <= -1.5 || item?.direction === "bearish"
        ? "偏睇淡"
        : "中性觀望";
  const dirCls = abs.active ? "warn" : dirLabel === "偏睇好" ? "up" : dirLabel === "偏睇淡" ? "down" : "muted";
  const confVal = item?.confidence != null ? Number(item.confidence) : null;
  const confTag = confVal == null ? "冇數據" : confVal < 50 ? `${confVal.toFixed(0)}/100（低信心）` : `${confVal.toFixed(0)}/100`;
  const oppScore = confVal != null ? Math.max(0, Math.min(100, Math.round(confVal * 0.6 + (Number(item?.upsideProb ?? 0.5) * 40)))) : null;
  const conflictNote = dirLabel === "偏睇淡" && oppScore != null && oppScore >= 60
    ? `<div class="horizon-note-banner" style="grid-column:1 / -1;margin:2px 0 0">提示：方向偏淡但機會分高，源於波動/訊號修正（未證實修正已設上限）。</div>`
    : "";
  return `
    <div class="verdict-grid-card" aria-label="核心判斷">
      <div class="verdict-grid-item">
        <span class="verdict-grid-label">方向</span>
        <span class="verdict-grid-val ${dirCls}">${escapeHtml(dirLabel)} ${pctText(item?.expectedReturnPct)} <span class="risk-dot ${v.riskCls}" title="${escapeHtml(v.riskLabel)}" aria-hidden="true"></span></span>
      </div>
      <div class="verdict-grid-item">
        <span class="verdict-grid-label">信心</span>
        <span class="verdict-grid-val">${escapeHtml(confTag)}</span>
      </div>
      <div class="verdict-grid-item">
        <span class="verdict-grid-label">機會分</span>
        <span class="verdict-grid-val">${oppScore != null ? `${oppScore}/100` : "冇數據"}</span>
      </div>
      ${conflictNote}
    </div>
  `;
}

function renderVerdictHtml(item) {
  const v = getVerdict(item);
  const abs = getAbstainInfo(item);
  const expRet = Number(item?.expectedReturnPct ?? 0);
  const dirLabel = abs.active
    ? `觀望（${abs.reason || "無明顯優勢"}）`
    : expRet >= 1.5 || item?.direction === "bullish"
      ? "偏睇好"
      : expRet <= -1.5 || item?.direction === "bearish"
        ? "偏睇淡"
        : "中性觀望";
  const dirCls = abs.active ? "warn" : dirLabel === "偏睇好" ? "up" : dirLabel === "偏睇淡" ? "down" : "muted";
  const confVal = item?.confidence != null ? Number(item.confidence) : null;
  const confTag = confVal == null ? "冇數據" : confVal < 50 ? `${confVal.toFixed(0)}/100（低信心）` : `${confVal.toFixed(0)}/100`;
  const oppScore = confVal != null ? Math.max(0, Math.min(100, Math.round(confVal * 0.6 + (Number(item?.upsideProb ?? 0.5) * 40)))) : null;
  return `
    <div class="verdict-3line">
      <div><span class="muted">方向：</span><strong class="${dirCls}">${escapeHtml(dirLabel)} (${pctText(item?.expectedReturnPct)})</strong><span class="risk-dot-wrap"><span class="risk-dot ${v.riskCls}" aria-hidden="true"></span>${escapeHtml(v.riskLabel)}</span></div>
      <div><span class="muted">信心：</span><strong>${escapeHtml(confTag)}</strong></div>
      <div><span class="muted">機會分：</span><strong>${oppScore != null ? `${oppScore}/100` : "冇數據"}</strong></div>
    </div>
  `;
}

function renderHighLowBandHtml(item, rangeCovPct = null, detailed = false) {
  const lo = Number(item?.predictedLow);
  const hi = Number(item?.predictedHigh);
  const cur = Number(item?.lastPrice ?? item?.rate);
  const tgt = Number(item?.targetPrice);
  const sl = Number(item?.stopLoss);
  const tp = Number(item?.takeProfit);
  if (!Number.isFinite(lo) || !Number.isFinite(hi) || hi <= lo) return "";
  const allVals = [lo, hi, cur, tgt, sl].filter((v) => Number.isFinite(v) && v > 0);
  const padLo = Math.min(...allVals);
  const padHi = Math.max(...allVals);
  const fullSpan = Math.max(padHi - padLo, hi - lo, 1e-6);
  const pct = (v) => Math.max(2, Math.min(98, ((v - padLo) / fullSpan) * 100));
  const fillLeft = ((lo - padLo) / fullSpan) * 100;
  const fillWidth = Math.max(2, ((hi - lo) / fullSpan) * 100);
  const curPct = Number.isFinite(cur) ? pct(cur) : null;
  const tgtPct = Number.isFinite(tgt) ? pct(tgt) : null;
  const slPct = Number.isFinite(sl) && sl > 0 ? pct(sl) : null;
  const rngLabel = item?.expectedRangePct != null ? `±${(Number(item.expectedRangePct) / 2).toFixed(1)}%` : "";
  const covLabel = rangeCovPct != null ? ` · Cov ${Number(rangeCovPct).toFixed(0)}%` : "";

  const methodTags = formatHighLowMethodTags(item?.highLowMethod)
    .map((tg) => `<span class="badge ${tg.cls}">${escapeHtml(tg.text)}</span>`)
    .join("");

  const distTgt = Number.isFinite(cur) && cur > 0 && Number.isFinite(tgt) ? ((tgt - cur) / cur) * 100 : null;
  const distSl = Number.isFinite(cur) && cur > 0 && Number.isFinite(sl) && sl > 0 ? ((sl - cur) / cur) * 100 : null;
  const rewardRef = Number.isFinite(tp) && tp > 0 ? tp : tgt;
  const rr = Number.isFinite(cur) && Number.isFinite(sl) && Number.isFinite(rewardRef) && cur > sl && rewardRef > cur
    ? (rewardRef - cur) / (cur - sl)
    : null;

  // Compact card view
  if (!detailed) {
    return `
      <div class="hl-band" aria-label="預測高低區間">
        <div class="hl-head">
          <span>預測區間${rngLabel ? ` ${rngLabel}` : ""}${covLabel}</span>
          ${methodTags ? `<span class="pr-tags">${methodTags}</span>` : ""}
        </div>
        <div class="hl-track">
          <div class="hl-fill" style="left:${fillLeft.toFixed(1)}%;width:${fillWidth.toFixed(1)}%"></div>
          ${tgtPct != null ? `<div class="hl-tick" style="left:${tgtPct.toFixed(1)}%" title="目標 ${fmtPrice(tgt)}"></div>` : ""}
          ${curPct != null ? `<div class="hl-dot" style="left:${curPct.toFixed(1)}%" title="現價 ${fmtPrice(cur)}"></div>` : ""}
        </div>
        <div class="hl-labels">
          <span class="down">低 ${fmtPrice(lo)}</span>
          <span class="muted">目標 ${Number.isFinite(tgt) ? fmtPrice(tgt) : "—"}</span>
          <span class="up">高 ${fmtPrice(hi)}</span>
        </div>
      </div>
    `;
  }

  // Detailed intuitive Price Ruler card
  const posInBand = Number.isFinite(cur) ? (cur - lo) / Math.max(hi - lo, 1e-6) : 0.5;
  const shortHist = item?.historyDays != null && item.historyDays < 200;
  let takeaway = "現價處於預測區間中段，留意目標與止損紀律。";
  if (posInBand <= 0.35) takeaway = "現價貼近預測區間下緣";
  else if (posInBand >= 0.7) takeaway = "現價偏近預測區間上緣，小心回吐空間";
  else takeaway = "現價處於預測區間中段";
  if (shortHist) takeaway += "，但歷史樣本偏短，區間偏闊。";
  else if (item?.expectedRangePct != null && Number(item.expectedRangePct) >= 35) takeaway += "，波動偏大、區間較闊。";
  else takeaway += "。";

  const targetOutside = (Number.isFinite(tgt) && (tgt > hi || tgt < lo)) || (Number.isFinite(tp) && (tp > hi || tp < lo));

  // Part A.1: Explicit Invalidation Trigger
  const invRule = item?.invalidation?.ruleZh
    ? item.invalidation.ruleZh
    : Number.isFinite(sl) && sl > 0 && (item?.expectedReturnPct ?? 0) >= 0
      ? `日線收市穿 ${fmtPrice(sl)} 則睇好失效`
      : Number.isFinite(tp) && tp > 0 && (item?.expectedReturnPct ?? 0) < 0
        ? `日線收市升穿 ${fmtPrice(tp)} 則睇淡失效`
        : "未有失效價數據";

  // Part A.2: First-Passage Probability (real M9 touch probabilities only — never fake!)
  const fpTp = item?.firstPassage?.pHitTargetFirst ?? item?.m9?.probTouchTakeProfit ?? null;
  const fpSl = item?.firstPassage?.pHitStopFirst ?? item?.m9?.probTouchStopLoss ?? null;
  const hasFp = fpTp != null && fpSl != null && Number.isFinite(Number(fpTp)) && Number.isFinite(Number(fpSl));
  const fpTpPct = hasFp ? Math.max(0, Math.min(100, Number(fpTp) * 100)) : 0;
  const fpSlPct = hasFp ? Math.max(0, Math.min(100, Number(fpSl) * 100)) : 0;
  const fpNeitherPct = hasFp ? Math.max(0, 100 - fpTpPct - fpSlPct) : 0;
  const fpHtml = hasFp
    ? `
      <div class="fp-bar-wrap">
        <div class="fp-head">
          <span>先掂目標 vs 先掂止蝕（蒙地卡羅）</span>
          <span class="tabular"><span class="up">止盈 ${fpTpPct.toFixed(0)}%</span> · <span class="down">止蝕 ${fpSlPct.toFixed(0)}%</span> · 未觸 ${fpNeitherPct.toFixed(0)}%</span>
        </div>
        <div class="fp-bar" aria-label="觸價機率分布">
          <span class="fp-seg up" style="width:${fpTpPct.toFixed(1)}%"></span>
          <span class="fp-seg mid" style="width:${fpNeitherPct.toFixed(1)}%"></span>
          <span class="fp-seg down" style="width:${fpSlPct.toFixed(1)}%"></span>
        </div>
      </div>`
    : `<div class="fp-bar-wrap"><div class="fp-head"><span>先掂目標 vs 先掂止蝕</span><span class="muted">數據不足（未有足夠模擬路徑）</span></div></div>`;

  // Part A.3: Alpha vs Benchmark split (real relative strength only)
  const benchName = item?.alphaBeta?.benchmark || (item?.market === "HK" ? "^HSI" : "SPY");
  const vsBench = item?.alphaBeta?.vsBenchmark20dPct ?? item?.signals?.relativeStrength20d?.vsSpyPct ?? item?.signals?.relativeStrength20d?.vsBenchmarkPct ?? null;
  const vsSec = item?.alphaBeta?.vsSector20dPct ?? item?.signals?.relativeStrength20d?.vsSectorPct ?? null;
  const abHtml = vsBench != null || vsSec != null
    ? `<div class="pr-chip-row-ab">
        ${vsBench != null ? `<span class="pr-chip">近20日對比 ${escapeHtml(benchName)} <strong class="${Number(vsBench) >= 0 ? "up" : "down"}">${Number(vsBench) >= 0 ? "+" : ""}${Number(vsBench).toFixed(2)}%</strong></span>` : ""}
        ${vsSec != null ? `<span class="pr-chip">對比板塊 <strong class="${Number(vsSec) >= 0 ? "up" : "down"}">${Number(vsSec) >= 0 ? "+" : ""}${Number(vsSec).toFixed(2)}%</strong></span>` : ""}
      </div>`
    : "";

  return `
    <div class="pr-card" aria-label="預測高低區間價格尺">
      <div class="pr-head">
        <span class="pr-title">預測價格尺${rngLabel ? ` (${rngLabel})` : ""}${covLabel}${helpBtn("Range Coverage")}</span>
        <span class="pr-tags">${methodTags}</span>
      </div>
      <div class="pr-track-wrap">
        <div class="pr-track">
          <div class="pr-band" style="left:${fillLeft.toFixed(1)}%;width:${fillWidth.toFixed(1)}%"></div>
          ${slPct != null ? `<div class="pr-pin pr-pin-stop" style="left:${slPct.toFixed(1)}%" title="失效・止蝕 ${fmtPrice(sl)}"></div>` : ""}
          ${tgtPct != null ? `<div class="pr-pin pr-pin-target ${(tgt < cur) ? "down" : ""}" style="left:${tgtPct.toFixed(1)}%" title="目標價 ${fmtPrice(tgt)}"></div>` : ""}
          ${curPct != null ? `<div class="pr-pin pr-pin-now" style="left:${curPct.toFixed(1)}%" title="現價 ${fmtPrice(cur)}"></div>` : ""}
        </div>
      </div>
      <div class="pr-bounds">
        <span class="down">低 ${fmtPrice(lo)}</span>
        <span class="muted">現價 ${Number.isFinite(cur) ? fmtPrice(cur) : "—"} · 目標 ${Number.isFinite(tgt) ? fmtPrice(tgt) : "—"}</span>
        <span class="up">高 ${fmtPrice(hi)}</span>
      </div>
      <div class="pr-chips">
        ${distTgt != null ? `<span class="pr-chip">距目標 <strong class="${distTgt >= 0 ? "up" : "down"}">${distTgt >= 0 ? "+" : ""}${distTgt.toFixed(1)}%</strong></span>` : ""}
        ${distSl != null ? `<span class="pr-chip">距止損 <strong class="down">${distSl >= 0 ? "+" : ""}${distSl.toFixed(1)}%</strong></span>` : ""}
        ${rr != null ? `<span class="pr-chip">風險回報 <strong>1:${rr.toFixed(2)}</strong></span>` : ""}
        ${Number.isFinite(sl) && sl > 0 ? `<span class="pr-chip">失效・止蝕 <strong>${fmtPrice(sl)}</strong></span>` : ""}
      </div>
      <div class="invalidation-row">預測失效條件：<strong>${escapeHtml(invRule)}</strong></div>
      ${fpHtml}
      ${abHtml}
      <div class="pr-takeaway">${escapeHtml(takeaway)}${targetOutside ? "（註：目標／止盈超出區間，屬阻力位參考；R:R 未扣減觸價機率）" : "（註：R:R 未扣減觸價機率）"}</div>
    </div>
  `;
}

function getProximityAlertPill(livePrice, targetPrice, stopLoss) {
  const lp = Number(livePrice);
  const tp = Number(targetPrice);
  const sl = Number(stopLoss);
  if (!Number.isFinite(lp) || lp <= 0) return "";
  if (Number.isFinite(tp) && tp > 0) {
    if (lp >= tp) return `<span class="prox-pill target">已達目標</span>`;
    const distT = Math.abs((tp - lp) / lp) * 100;
    if (distT <= 2.0) return `<span class="prox-pill near">接近目標 ${distT.toFixed(1)}%</span>`;
  }
  if (Number.isFinite(sl) && sl > 0) {
    if (lp <= sl) return `<span class="prox-pill stop">觸及止損</span>`;
    const distS = Math.abs((lp - sl) / lp) * 100;
    if (distS <= 2.0) return `<span class="prox-pill near">接近止損 ${distS.toFixed(1)}%</span>`;
  }
  return "";
}

function renderTopMoversStrip() {
  const strip = $("topMoversStrip");
  if (!strip) return;
  const candidates = [];
  for (const mkt of ["US", "HK"]) {
    const tickers = state.markets[mkt]?.forecast?.tickers || [];
    for (const t of tickers) {
      const sym = String(t.symbol || "").toUpperCase();
      const lq = state.liveQuotes[sym];
      if (lq?.changePct != null && Number.isFinite(Number(lq.changePct))) {
        candidates.push({
          label: sym,
          chg: Number(lq.changePct),
          type: "stock",
          mkt,
        });
      }
    }
  }
  const fxList = state.markets.FX?.forecast?.list || [];
  for (const p of fxList) {
    const key = String(p.pair || "").toUpperCase().replaceAll("/", "");
    const lq = state.liveFx?.[key];
    if (lq?.changePct != null && Number.isFinite(Number(lq.changePct))) {
      candidates.push({
        label: p.pair,
        chg: Number(lq.changePct),
        type: "fx",
        mkt: "FX",
      });
    }
  }
  candidates.sort((a, b) => Math.abs(b.chg) - Math.abs(a.chg));
  const top = candidates.slice(0, 2);
  if (!top.length) {
    strip.classList.add("hidden");
    strip.innerHTML = "";
    return;
  }
  strip.classList.remove("hidden");
  strip.innerHTML = `
    <span class="top-movers-label">即時異動</span>
    ${top
      .map(
        (m, idx) =>
          `<button type="button" class="mover-pill" data-mover-idx="${idx}"><span>${escapeHtml(m.label)}</span><span class="${m.chg >= 0 ? "up" : "down"}">${m.chg >= 0 ? "+" : ""}${m.chg.toFixed(2)}%</span></button>`
      )
      .join("")}
  `;
  strip.querySelectorAll(".mover-pill").forEach((btn) => {
    const item = top[Number(btn.dataset.moverIdx)];
    btn.addEventListener("click", () => {
      if (!item) return;
      if (item.type === "fx") navigateToTab("fx");
      else openDetail(item.label, item.mkt);
    });
  });
}

function renderOverviewCards(data) {
  const grid = $("cardsGrid");
  grid.innerHTML = "";
  const allTickers = data.tickers || [];
  const q = String(state.stockSearch || "").trim().toLowerCase();
  const filt = state.stockFilter || "all";
  let tickers = allTickers.filter((t) => {
    if (q) {
      const hay = `${t.symbol || ""} ${t.name || ""} ${t.sector || ""}`.toLowerCase();
      if (!hay.includes(q)) return false;
    }
    if (filt === "highConf") return Number(t.confidence ?? 0) >= 60;
    if (filt === "earnings") {
      const da = t.signals?.earnings?.daysAway;
      return typeof da === "number" && da >= 0 && da <= 30;
    }
    if (filt === "divergent") return Array.isArray(t.flags) && t.flags.some((f) => String(f).includes("分歧"));
    if (filt === "lowVol") return t.dailyVolPct != null && Number(t.dailyVolPct) <= 1.8;
    return true;
  });

  const sortMode = state.stockSort || "upside";
  tickers = tickers.slice().sort((a, b) => {
    if (sortMode === "winRate") return Number(b.backtest?.hitRate ?? -1) - Number(a.backtest?.hitRate ?? -1);
    if (sortMode === "range") return Number(b.expectedRangePct ?? -1) - Number(a.expectedRangePct ?? -1);
    if (sortMode === "mover") {
      const aSym = String(a.symbol || "").toUpperCase();
      const bSym = String(b.symbol || "").toUpperCase();
      const aChg = Math.abs(Number(state.liveQuotes[aSym]?.changePct ?? a.recentHistory?.[a.recentHistory.length - 1]?.changePct ?? 0));
      const bChg = Math.abs(Number(state.liveQuotes[bSym]?.changePct ?? b.recentHistory?.[b.recentHistory.length - 1]?.changePct ?? 0));
      return bChg - aChg;
    }
    // Group by horizon first when ranking upside so short/long horizons are not mixed unnormalized
    const ha = Number(a.holdDays ?? 999);
    const hb = Number(b.holdDays ?? 999);
    if (ha !== hb) return ha - hb;
    return Number(b.expectedReturnPct ?? -999) - Number(a.expectedReturnPct ?? -999);
  });

  const uniqHorizons = Array.from(new Set(tickers.map((t) => t.holdDays).filter((h) => h != null))).sort((a, b) => a - b);
  $("tickerCount").textContent = `${tickers.length} / ${allTickers.length} 隻股票`;
  const mktCov = state.markets[state.stockMarket]?.weights?.ensembleRangeCoveragePct ?? null;

  if (!tickers.length) {
    grid.innerHTML = `<div class="muted">目前篩選條件未有符合股票，試吓切換到「全部」。</div>`;
    return;
  }

  if (sortMode === "upside" && uniqHorizons.length > 1) {
    const note = document.createElement("div");
    note.className = "horizon-note-banner";
    note.style.gridColumn = "1 / -1";
    note.textContent = `已按預測期數（${uniqHorizons.map((h) => `${h}日`).join(" / ")}）分組排序，避免混合比較不同持有期。`;
    grid.appendChild(note);
  }

  for (const t of tickers) {
    const isUp = (t.expectedReturnPct ?? 0) >= 0;
    const card = document.createElement("button");
    card.type = "button";
    card.className = "stock-card";
    card.addEventListener("click", (e) => {
      if (e.target.closest(".help-q")) return;
      openDetail(t.symbol);
    });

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
    if (t.signals?.earnings?.inHorizon) {
      extraBadges.push(`<span class="badge warn">財報窗口 (${escapeHtml(t.signals.earnings.daysAway)}日)</span>`);
    }
    if (t.symbol === "ANT" || (Array.isArray(t.flags) && t.flags.includes("解禁風險"))) {
      extraBadges.push(`<span class="badge danger">解禁風險 · 2027-01-05</span>`);
    }
    if (t.regimeCode) {
      const regZh = formatRegimeLabel(t.regimeCode);
      if (regZh) extraBadges.push(`<span class="badge">${escapeHtml(regZh)}</span>`);
    }
    const rawName = cleanDisplayName(t);
    const displayName = rawName && rawName.trim().toUpperCase() !== String(t.symbol || "").trim().toUpperCase() ? rawName : "";
    const lq = state.liveQuotes[String(t.symbol || "").toUpperCase()] || null;
    const badgeMeta = getLiveBadgeMeta(lq);
    const dispPrice = lq?.price ?? t.lastPrice;
    const dispTime = lq?.asOf ? formatLiveTime(lq.asOf) : (t.lastCloseDate || "");
    const dayChgHtml = lq?.changePct != null
      ? `<span class="${lq.changePct >= 0 ? "up" : "down"}">今日 ${lq.changePct >= 0 ? "+" : ""}${lq.changePct.toFixed(2)}%</span>`
      : "";
    const distTgt = calcDistPct(dispPrice, t.targetPrice);
    const distSl = calcDistPct(dispPrice, t.stopLoss);
    const proxPillHtml = getProximityAlertPill(dispPrice, t.targetPrice, t.stopLoss);

    const symUpper = String(t.symbol || "").toUpperCase();
    card.dataset.sym = symUpper;
    if (t.targetPrice != null) card.dataset.target = String(t.targetPrice);
    if (t.stopLoss != null) card.dataset.stop = String(t.stopLoss);

    card.innerHTML = `
      ${renderVerdictHtml(t)}
      <div class="card-top">
        <div class="card-left">
          <div class="card-symbol">${escapeHtml(t.symbol)}</div>
          <div class="card-name">${escapeHtml(displayName || t.sector || "")}</div>
        </div>
        <div class="card-right">
          <div class="card-price" data-live-price>${fmtPrice(dispPrice)}</div>
          <div class="card-ret ${isUp ? "up" : "down"}">${t.status === "ok" ? `預測 ${pctText(t.expectedReturnPct)}` : "冇數據"}</div>
        </div>
      </div>
      <div class="live-meta-row">
        <span class="live-badge ${badgeMeta.cls}" data-live-badge>${escapeHtml(badgeMeta.label)}</span>
        <span data-live-prox>${proxPillHtml}</span>
        <span data-live-time>${dispTime ? escapeHtml(dispTime) : ""}</span>
        <span data-live-chg>${dayChgHtml}</span>
      </div>
      <div class="live-dist-row">
        <span data-live-dist-tgt>${distTgt != null ? `距目標 <strong class="${distTgt >= 0 ? "up" : "down"}">${distTgt >= 0 ? "+" : ""}${distTgt.toFixed(1)}%</strong>` : ""}</span>
        <span data-live-dist-sl>${distSl != null ? `距止損 <strong>${distSl >= 0 ? "+" : ""}${distSl.toFixed(1)}%</strong>` : ""}</span>
      </div>
      <div class="card-spark-slot"></div>
      ${renderHighLowBandHtml({ ...t, lastPrice: dispPrice }, mktCov)}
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

function buildAnalogCardHtml(analogs) {
  if (!analogs || analogs.status !== "ok" || !Array.isArray(analogs.matches) || analogs.matches.length < 5) {
    return `
      <section class="analog-card" aria-label="歷史相似走勢與後續估算">
        <div class="analog-head">
          <h3 class="analog-title">歷史相似走勢＋後續估算</h3>
          <span class="badge info">歷史參考（非保證）</span>
        </div>
        <div class="muted" style="font-size:0.8rem">歷史樣本不足，暫無可靠相似段（獨立於 M1–M9 共識權重，絕不捏造歷史配對）。</div>
      </section>
    `;
  }
  const med = Number(analogs.medianReturnPct ?? 0);
  const medCls = med >= 0 ? "up" : "down";
  const fmtS = (v) => (v != null && Number.isFinite(Number(v)) ? `${Number(v) >= 0 ? "+" : ""}${Number(v).toFixed(2)}%` : "—");
  const dateRows = analogs.matches
    .map(
      (m) =>
        `<tr><td class="tabular">${escapeHtml(m.startDate)} – ${escapeHtml(m.endDate)}</td><td class="tabular ${Number(m.forwardReturnPct) >= 0 ? "up" : "down"}">${fmtS(m.forwardReturnPct)}</td><td class="tabular down">${fmtS(m.maxDrawdownPct)}</td><td class="tabular">${m.similarityScore != null ? `${m.similarityScore}` : "—"}</td></tr>`
    )
    .join("");
  return `
    <section class="analog-card" aria-label="歷史相似走勢與後續估算">
      <div class="analog-head">
        <h3 class="analog-title">歷史相似走勢＋後續估算（n=${analogs.matchedCount} · +${analogs.horizonDays}日）</h3>
        <span class="badge info">歷史參考（非保證）</span>
      </div>
      <div class="analog-kpi-row">
        <div class="analog-kpi"><div class="analog-kpi-label">向上比例</div><div class="analog-kpi-val">${analogs.upPct != null ? `${analogs.upPct}%` : "—"}</div></div>
        <div class="analog-kpi"><div class="analog-kpi-label">中位回報</div><div class="analog-kpi-val ${medCls}">${fmtS(analogs.medianReturnPct)}</div></div>
        <div class="analog-kpi"><div class="analog-kpi-label">P25–P75 區間</div><div class="analog-kpi-val">${fmtS(analogs.p25ReturnPct)} ~ ${fmtS(analogs.p75ReturnPct)}</div></div>
        <div class="analog-kpi"><div class="analog-kpi-label">最差回撤</div><div class="analog-kpi-val down">${fmtS(analogs.worstDrawdownPct)}</div></div>
      </div>
      <div class="analog-chart-wrap">${buildAnalogSvgHtml(analogs)}</div>
      <details class="analog-dates-details">
        <summary><span>查看 ${analogs.matchedCount} 個相似歷史區間（非重疊）</span><span>展開</span></summary>
        <div class="table-wrap" style="padding-bottom:6px">
          <table>
            <thead><tr><th>相似區間</th><th>後續回報</th><th>最大回撤</th><th>相似度</th></tr></thead>
            <tbody>${dateRows}</tbody>
          </table>
        </div>
      </details>
    </section>
  `;
}

function renderDetailTab(t, tab) {
  const host = $("tabContent");
  host.innerHTML = "";
  const isUp = (t.expectedReturnPct ?? 0) >= 0;

  if (tab === "overview") {
    const p = document.createElement("div");
    p.className = "panel";
    const lqOv = state.liveQuotes[String(t.symbol || "").toUpperCase()] || null;
    const dispPriceOv = lqOv?.price ?? t.lastPrice;
    const mktCovOv = state.markets[t.market || state.stockMarket]?.weights?.ensembleRangeCoveragePct ?? null;
    p.innerHTML = `
      <div class="kpi-grid kpi-grid-3x3">
        <div class="kpi-box"><div class="kpi-label">終點預測價</div><div class="kpi-val ${isUp ? "up" : "down"}">${fmtPrice(t.targetPrice)}</div></div>
        <div class="kpi-box"><div class="kpi-label">持有窗口</div><div class="kpi-val">${t.holdDays ? `${t.holdDays} 日` : "冇數據"}</div></div>
        <div class="kpi-box"><div class="kpi-label">上漲機率</div><div class="kpi-val">${t.upsideProb != null ? `${(t.upsideProb * 100).toFixed(1)}%` : "冇數據"}</div></div>
      </div>
      <div class="spark-block spark-host"></div>
      ${renderHighLowBandHtml({ ...t, lastPrice: dispPriceOv }, mktCovOv, true)}
    `;
    p.querySelector(".spark-host").appendChild(renderSummaryChart(t.dailyPath || [], dispPriceOv));
    host.appendChild(p);
    host.insertAdjacentHTML("beforeend", buildAnalogCardHtml(t.historicalAnalogs));

    const explainer = state.aiSummary?.tickerExplainers?.[t.symbol];
    const m10Ticker = state.aiM10?.markets?.[t.market || state.stockMarket]?.[t.symbol] || null;
    if ((explainer && (explainer.summary || explainer.bullCase || explainer.bearCase)) || m10Ticker?.rationale) {
      const det = document.createElement("details");
      det.className = "ai-explainer";
      det.innerHTML = `
        <summary>點解模型分歧？ <span class="ai-pill">AI</span></summary>
        <div class="ai-explainer-body">
          ${explainer?.summary ? `<p class="ai-explainer-summary">${escapeHtml(explainer.summary)}</p>` : ""}
          ${(explainer?.bullCase || explainer?.bearCase) ? `
          <div class="ai-explainer-grid">
            ${explainer.bullCase ? `<div class="ai-case-box"><div class="ai-case-label up">睇好條件</div><div>${escapeHtml(explainer.bullCase)}</div></div>` : ""}
            ${explainer.bearCase ? `<div class="ai-case-box"><div class="ai-case-label down">睇淡條件</div><div>${escapeHtml(explainer.bearCase)}</div></div>` : ""}
          </div>` : ""}
          ${m10Ticker?.rationale ? `<div class="ai-recap-note" style="margin-top:8px"><strong>M10_geminiMacro (Shadow)：</strong>${escapeHtml(m10Ticker.rationale)}</div>` : ""}
        </div>
      `;
      host.appendChild(det);
    }

    const vision = state.aiVision?.checks?.[t.symbol] || null;
    if (vision && (vision.pattern || vision.notes)) {
      const agLabel = vision.agreement === "agree" ? "與量化一致" : vision.agreement === "conflict" ? "與量化有衝突" : "訊號混合";
      const agCls = vision.agreement === "agree" ? "good" : vision.agreement === "conflict" ? "danger" : "warn";
      const detV = document.createElement("details");
      detV.className = "ai-explainer";
      detV.innerHTML = `
        <summary>K 線睇圖核對 (Vision) <span class="badge ${agCls}">${agLabel}</span></summary>
        <div class="ai-explainer-body">
          ${vision.pattern ? `<p class="ai-explainer-summary"><strong>型態：</strong>${escapeHtml(vision.pattern)}</p>` : ""}
          ${vision.notes ? `<div style="margin-bottom:6px">${escapeHtml(vision.notes)}</div>` : ""}
          <div class="ai-recap-note tabular">
            ${(vision.supportLevels || []).length ? `支撐：${vision.supportLevels.map((v) => fmtPrice(v)).join(" / ")}` : ""}
            ${(vision.resistanceLevels || []).length ? ` · 阻力：${vision.resistanceLevels.map((v) => fmtPrice(v)).join(" / ")}` : ""}
          </div>
        </div>
      `;
      host.appendChild(detV);
    }

    const filing = state.aiFilings?.filings?.[t.symbol] || null;
    if (filing && filing.form) {
      const safeUrl = String(filing.url || "").startsWith("https://") ? filing.url : "";
      const detF = document.createElement("details");
      detF.className = "ai-explainer";
      detF.innerHTML = `
        <summary>最新財報重點 (${escapeHtml(filing.form)} · ${escapeHtml(filing.filingDate || "")}) <span class="ai-pill">SEC</span></summary>
        <div class="ai-explainer-body">
          ${filing.summary ? `<p class="ai-explainer-summary">${escapeHtml(filing.summary)}</p>` : ""}
          <div class="ai-recap-note"><strong>毛利率：</strong>${escapeHtml(filing.grossMarginShift || "原文未披露")}</div>
          <div class="ai-recap-note"><strong>業績指引：</strong>${escapeHtml(filing.guidanceChanges || "原文未披露")}</div>
          <div class="ai-recap-note"><strong>債務/現金：</strong>${escapeHtml(filing.debtCashChanges || "原文未披露")}</div>
          <div class="ai-recap-note"><strong>管理層語氣：</strong>${escapeHtml(filing.managementToneShift || "原文未披露")}</div>
          ${(filing.topRisks || []).length ? `<ul class="ai-brief-list" style="margin-top:6px">${filing.topRisks.map((r) => `<li>${escapeHtml(r)}</li>`).join("")}</ul>` : ""}
          ${safeUrl ? `<div class="ai-source-links" style="margin-top:8px"><a class="ai-source-link" href="${escapeHtml(safeUrl)}" target="_blank" rel="noopener noreferrer">官方 SEC EDGAR 原文 ↗</a></div>` : ""}
        </div>
      `;
      host.appendChild(detF);
    }

    // 期權市場點睇 (read-only reference box — NOT fed into model weights/learning!)
    const opt = t.signals?.options || {};
    const optHasMove = opt.impliedMovePct != null && Number.isFinite(Number(opt.impliedMovePct));
    const coreWidthPct = t.tightBand?.widthPct != null ? Number(t.tightBand.widthPct) / 2 : null;
    const optBox = document.createElement("div");
    optBox.className = "panel";
    optBox.innerHTML = `
      <div class="options-ref-head">
        <h3 class="panel-title" style="margin:0">期權市場點睇（~1 個月）</h3>
        <span class="badge warn">僅供參考・唔計入模型</span>
      </div>
      <div class="options-ref-grid">
        <div class="kpi-box">
          <div class="kpi-label">期權隱含波幅 (±X%)</div>
          <div class="kpi-val kpi-val-sm">${optHasMove ? `±${Number(opt.impliedMovePct).toFixed(2)}%` : "冇數據"}</div>
          <div class="muted" style="font-size:0.78rem">${opt.expiry ? `到期 ${escapeHtml(opt.expiry)}` : "未有期權報價"}${opt.atmIv != null ? ` · IV ${(Number(opt.atmIv) * 100).toFixed(1)}%` : ""}</div>
        </div>
        <div class="kpi-box">
          <div class="kpi-label">M1–M9 核心區間半寬</div>
          <div class="kpi-val kpi-val-sm">${coreWidthPct != null ? `±${coreWidthPct.toFixed(2)}%` : "冇數據"}</div>
          <div class="muted" style="font-size:0.78rem">${escapeHtml(t.holdDays ?? "—")} 日預測 ±1σ 範圍</div>
        </div>
      </div>
      <div class="options-ref-foot">
        數據來源：${escapeHtml(opt.source || "yfinance options")} · 時間：${opt.asOf ? escapeHtml(new Date(opt.asOf).toLocaleString("zh-HK", { hour12: false, year: "numeric", month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit", timeZoneName: "short" })) : "冇數據"} · 模型權重：0%（唯讀參考）
      </div>
    `;
    host.appendChild(optBox);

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
    const mktW = state.markets[t.market || state.stockMarket]?.weights || {};
    const lb = mktW.leaderboard || {};
    const mRows = Object.keys(MODEL_META)
      .filter((k) => models[k])
      .map((k) => {
        const m = models[k];
        const meta = MODEL_META[k];
        const up = (m.expectedReturnPct ?? 0) >= 0;
        const mbt = m.backtest || {};
        const lbe = lb[k] || {};
        const rngStr = m.predictedLow != null && m.predictedHigh != null
          ? `${fmtPrice(m.predictedLow)}–${fmtPrice(m.predictedHigh)}`
          : "冇數據";
        const covStr = lbe.rangeCoveragePct != null ? `${lbe.rangeCoveragePct}%` : "待結算";
        return `
          <tr>
            <td><span class="model-dot model-dot-inline" style="background:${meta.color}"></span>${meta.short}</td>
            <td class="muted">${meta.family}</td>
            <td>${fmtPrice(m.targetPrice)}</td>
            <td class="tabular" style="white-space:nowrap">${rngStr}</td>
            <td class="${up ? "up" : "down"}">${pctText(m.expectedReturnPct)}</td>
            <td>${m.weight != null ? `${(m.weight * 100).toFixed(1)}%` : "冇數據"}</td>
            <td>${mbt.hitRate != null ? `${(mbt.hitRate * 100).toFixed(1)}%` : "冇數據"}</td>
            <td>${covStr}</td>
            <td>${mbt.sampleSize ?? lbe.sampleSize ?? 0}</td>
            <td>${m.divergent ? `<span class="badge warn">分歧</span>` : `<span class="badge">一致</span>`}</td>
          </tr>
        `;
      })
      .join("");

    const m10Ticker = state.aiM10?.markets?.[t.market || state.stockMarket]?.[t.symbol] || null;
    const m10Shadow = mktW.shadowChallengers?.M10_geminiMacro || {};
    const m10CardHtml = m10Ticker
      ? `
        <div class="ai-m10-card">
          <div class="ai-card-head">
            <div class="ai-card-title-row">
              <span class="ai-pill">Shadow · 0% 權重</span>
              <strong style="font-size:0.92rem">M10_geminiMacro（獨立 AI 挑戰者）</strong>
            </div>
            <span class="ai-card-meta">n = ${m10Shadow.sampleSize ?? 0} / ${m10Shadow.requiredSamples ?? 30}</span>
          </div>
          <div class="kpi-grid">
            <div class="kpi-box"><div class="kpi-label">目標價</div><div class="kpi-val kpi-val-sm">${fmtPrice(m10Ticker.targetPrice)}</div></div>
            <div class="kpi-box"><div class="kpi-label">預測區間 (L–H)</div><div class="kpi-val kpi-val-sm tabular">${fmtPrice(m10Ticker.predictedLow)}–${fmtPrice(m10Ticker.predictedHigh)}</div></div>
            <div class="kpi-box"><div class="kpi-label">命中率</div><div class="kpi-val kpi-val-sm">${m10Shadow.hitRate != null ? `${(Number(m10Shadow.hitRate) * 100).toFixed(1)}%` : "待累積"}</div></div>
            <div class="kpi-box"><div class="kpi-label">Range Cov</div><div class="kpi-val kpi-val-sm">${m10Shadow.rangeCoveragePct != null ? `${m10Shadow.rangeCoveragePct}%` : "待結算"}</div></div>
          </div>
          ${m10Ticker.rationale ? `<div class="ai-recap-note" style="margin-top:8px">${escapeHtml(m10Ticker.rationale)}</div>` : ""}
        </div>`
      : "";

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
      <details class="ai-explainer" style="margin-bottom:12px">
        <summary>展開 9 模型並排對比 (M1–M9 同集合比較)${dragBadge}</summary>
        <div class="ai-explainer-body">
          <div class="osc-note" style="margin-bottom:8px">公平比較說明：M4 僅評估波動（唔投票方向）；M9 係分布模擬（非獨立方向證據）。弱訊號/接近 0% 唔計入一致投票。</div>
          <div class="table-wrap table-wrap-spaced">
            <table>
              <thead><tr><th>模型</th><th>流派</th><th>終點價</th><th>預測區間 (L–H)</th><th>方向</th><th>權重</th><th>命中率</th><th>Range Cov</th><th>n</th><th>分歧</th></tr></thead>
              <tbody>${mRows || `<tr><td colspan="10" class="muted">冇數據</td></tr>`}</tbody>
            </table>
          </div>
          ${m10CardHtml}
        </div>
      </details>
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

function openDetail(symbol, market = null) {
  const mkt = market || (String(symbol).toUpperCase().endsWith(".HK") ? "HK" : state.stockMarket || "US");
  const pack = state.markets[mkt]?.forecast || state.data;
  const t = (pack?.tickers || []).find((x) => x.symbol === symbol);
  if (!t) return;
  state.selectedSymbol = symbol;
  state.selectedMarket = mkt;
  state.activeTab = "overview";
  state.data = pack;

  hideAllMainViews();
  $("detailView").classList.remove("hidden");
  $("backBtn").classList.remove("hidden");

  const cur = t.currency || (mkt === "HK" ? "HKD" : "USD");
  const curLabel = cur === "HKD" ? "HK$" : "$";
  $("detailSymbol").textContent = t.symbol;
  $("detailSector").textContent = `${mkt === "HK" ? "港股 HKD" : "美股 USD"} · ${t.sector || "冇數據"}`;
  const nameStr = cleanDisplayName(t);
  const nameEl = $("detailName");
  const isDupName = !nameStr || nameStr.trim().toUpperCase() === String(t.symbol || "").trim().toUpperCase();
  if (nameEl) {
    nameEl.textContent = isDupName ? "" : nameStr;
    nameEl.classList.toggle("hidden", isDupName);
  }
  const lq = state.liveQuotes[String(t.symbol || "").toUpperCase()] || null;
  const badgeMeta = getLiveBadgeMeta(lq);
  const dispPrice = lq?.price ?? t.lastPrice;
  const dispTime = lq?.asOf ? formatLiveTime(lq.asOf) : (t.lastCloseDate || "");

  $("detailPrice").textContent = dispPrice != null ? `${curLabel}${Number(dispPrice).toFixed(2)}` : "冇數據";
  const up = (lq?.changePct ?? t.expectedReturnPct ?? 0) >= 0;
  $("detailChange").className = `detail-change ${up ? "up" : "down"}`;
  $("detailChange").innerHTML = lq?.changePct != null
    ? `今日 ${lq.changePct >= 0 ? "+" : ""}${lq.changePct.toFixed(2)}% <span class="live-badge ${badgeMeta.cls}">${escapeHtml(badgeMeta.label)}</span>${dispTime ? ` <span class="muted">${escapeHtml(dispTime)}</span>` : ""}`
    : `<span class="live-badge ${badgeMeta.cls}">${escapeHtml(badgeMeta.label)}</span>${t.lastCloseDate ? ` <span class="muted">收市 ${escapeHtml(t.lastCloseDate)}</span>` : ""}`;

  const m9Top = t.m9 || {};
  const volRegZh = formatRegimeLabel(m9Top.volRegime);
  const mktRegZh = formatRegimeLabel(t.regimeLabel);
  const secondaryPills = [
    ...actionableFlags(t.flags).map((f) => `<span class="badge ${badgeClass(f)}">${escapeHtml(f)}</span>`),
    t.symbol === "ANT" || (Array.isArray(t.flags) && t.flags.includes("解禁風險"))
      ? `<span class="badge danger">解禁風險 · 2027-01-05</span>`
      : "",
    m9Top.isLeveragedEtf || Math.abs(Number(t.leverage || 1)) > 1
      ? `<span class="badge danger">槓桿／反向 ETF</span>`
      : "",
    volRegZh ? `<span class="badge">${escapeHtml(volRegZh)}</span>` : "",
    mktRegZh && mktRegZh !== volRegZh ? `<span class="badge">${escapeHtml(mktRegZh)}</span>` : "",
    t.historyDays != null && t.historyDays < 200
      ? `<span class="badge warn">歷史偏短 (${t.historyDays}日)</span>`
      : "",
  ].filter(Boolean);

  const pillsAccordion = secondaryPills.length
    ? `<details class="detail-secondary-pills"><summary><span>市況與事件標籤 (${secondaryPills.length})</span><span>展開</span></summary><div class="badge-row">${secondaryPills.join("")}</div></details>`
    : "";

  $("detailBadges").innerHTML = renderVerdictCardHtml(t) + pillsAccordion;

  document.querySelectorAll(".tab-btn").forEach((btn) => {
    btn.classList.toggle("active", btn.dataset.tab === state.activeTab);
  });
  renderDetailTab(t, state.activeTab);
  setBottomNavActive("stocks");
  window.scrollTo({ top: 0, behavior: "smooth" });
}

function closeDetail() {
  state.selectedSymbol = null;
  hideAllMainViews();
  $("homeView")?.classList.remove("hidden");
  $("backBtn")?.classList.add("hidden");
  state.activeView = "home";
  setBottomNavActive(null, true);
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
const NAV_ORDER = ["stocks", "fx", "holdings", "learn", "quant"];
let navIndicatorSpring = null;
let navCollapseSpring = null;

function setBottomNavActive(key, immediate = false, velocity = undefined) {
  const nav = $("bottomNav");
  if (!nav) return;
  const items = nav.querySelectorAll(".bottom-nav-item");
  const idx = key ? NAV_ORDER.indexOf(key) : -1;
  items.forEach((btn) => {
    const active = idx >= 0 && btn.dataset.nav === key;
    btn.classList.toggle("active", active);
    if (active) btn.setAttribute("aria-current", "page");
    else btn.removeAttribute("aria-current");
  });
  const indicator = $("bottomNavIndicator");
  if (indicator) {
    indicator.classList.toggle("is-home", idx < 0);
    if (idx >= 0 && navIndicatorSpring) {
      const slotW = (nav.clientWidth - 10) / NAV_ORDER.length;
      const opts = { immediate };
      if (velocity !== undefined && Number.isFinite(velocity)) {
        opts.velocity = velocity;
      }
      navIndicatorSpring.set(idx * slotW, opts);
    }
  }
}

function hideAllMainViews() {
  ["homeView", "stocksView", "detailView", "fxView", "holdingsView", "learnView", "quantView"].forEach((id) => {
    const el = $(id);
    if (el) el.classList.add("hidden");
  });
}

function renderHomeView() {
  const grid = $("homeTileGrid");
  const breadth = $("homeBreadth");
  const updatedEl = $("homeUpdated");
  const countEl = $("homeCount");
  if (!grid) return;

  const usTickers = (state.markets.US.forecast?.tickers || []).map((t) => ({ ...t, _mkt: "US", _cur: "USD" }));
  const hkTickers = (state.markets.HK.forecast?.tickers || []).map((t) => ({ ...t, _mkt: "HK", _cur: "HKD" }));
  const fxList = (state.markets.FX.forecast?.list || []).map((p) => ({ ...p, _mkt: "FX", _cur: "HKD" }));

  const items = [...usTickers, ...hkTickers, ...fxList];
  let adv = 0;
  let dec = 0;
  let flat = 0;
  let missing = 0;

  for (const it of items) {
    if (it.status !== "ok") {
      missing += 1;
      continue;
    }
    const chg = it._mkt === "FX" ? Number(it.dayChangePct) : Number((it.recentHistory || []).slice(-1)[0]?.changePct);
    if (Number.isFinite(chg)) {
      if (chg > 0) adv += 1;
      else if (chg < 0) dec += 1;
      else flat += 1;
    } else {
      const exp = Number(it.expectedReturnPct);
      if (Number.isFinite(exp)) {
        if (exp > 0) adv += 1;
        else if (exp < 0) dec += 1;
        else flat += 1;
      }
    }
  }

  if (breadth) {
    breadth.innerHTML = `
      <span class="highlight-item up">升 ${adv}</span>
      <span class="highlight-item down">跌 ${dec}</span>
      <span class="highlight-item">平 ${flat}</span>
      ${missing ? `<span class="highlight-item warn">冇數據 ${missing}</span>` : ""}
      <span class="highlight-item" style="opacity:0.8">已包含美股、港股及貨幣</span>
    `;
  }
  if (countEl) countEl.textContent = `${items.length} 個項目（美股 ${usTickers.length} · 港股 ${hkTickers.length} · 貨幣 ${fxList.length}）`;

  const genAt = state.markets.US.forecast?.generatedAt || state.markets.HK.forecast?.generatedAt;
  if (updatedEl) {
    if (genAt) {
      const d = new Date(genAt);
      const fmt = d.toLocaleString("zh-HK", { hour12: false, year: "numeric", month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit", timeZoneName: "short" });
      updatedEl.textContent = `數據時間：${fmt} · 下次自動：港股 08:00/16:30 HKT · 美股 09:00/16:30 ET`;
    } else {
      updatedEl.textContent = "冇數據";
    }
  }

  grid.innerHTML = "";
  for (const it of items) {
    const isFx = it._mkt === "FX";
    const sym = isFx ? it.pair : it.symbol;
    const label = isFx ? (it.label || it.pair) : cleanDisplayName(it);
    const price = isFx ? it.rate : it.lastPrice;
    const digits = isFx ? 4 : 2;
    const curPrefix = isFx ? "" : (it._cur === "HKD" ? "HK$" : "$");
    const ret = it.expectedReturnPct;
    const retCls = ret != null ? (Number(ret) >= 0 ? "up" : "down") : "muted";
    const closeDate = it.lastCloseDate || "—";

    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "home-tile";
    btn.innerHTML = `
      <div class="home-tile-top">
        <span class="home-tile-sym">${escapeHtml(sym)}</span>
        <span class="home-tile-mkt">${it._mkt === "US" ? "美股" : it._mkt === "HK" ? "港股" : "貨幣"}</span>
      </div>
      <div class="home-tile-name">${escapeHtml(label)}</div>
      <div class="home-tile-price">${it.status === "ok" && price != null ? `${curPrefix}${Number(price).toFixed(digits)}` : "冇數據"}</div>
      <div class="home-tile-foot">
        <span class="${retCls}">${ret != null ? `預期 ${Number(ret) >= 0 ? "+" : ""}${Number(ret).toFixed(2)}%` : "冇數據"}</span>
        <span class="home-tile-date">收市 ${escapeHtml(closeDate)}</span>
      </div>
    `;
    btn.addEventListener("click", () => {
      if (isFx) {
        navigateToTab("fx");
      } else {
        openDetail(it.symbol, it._mkt);
      }
    });
    grid.appendChild(btn);
  }
}

function renderAiBriefCard() {
  const card = $("aiBriefCard");
  if (!card) return;
  const ai = state.aiSummary;
  const bullets = Array.isArray(ai?.dailyBrief) ? ai.dailyBrief.filter(Boolean) : [];
  const alerts = Array.isArray(ai?.invalidationAlerts) ? ai.invalidationAlerts.filter(Boolean) : [];
  const audio = ai?.audioBrief?.path ? ai.audioBrief : null;
  if (!ai || (bullets.length === 0 && alerts.length === 0 && !audio)) {
    card.classList.add("hidden");
    card.innerHTML = "";
    return;
  }

  const tsLabel = ai.generatedAt
    ? new Date(ai.generatedAt).toLocaleString("zh-HK", {
        hour12: false,
        month: "numeric",
        day: "numeric",
        hour: "2-digit",
        minute: "2-digit",
      })
    : "";

  const audioHtml = audio
    ? `
      <div class="ai-audio-player" aria-label="60 秒廣東話語音晨報">
        <div class="ai-audio-row">
          <button id="aiAudioPlayBtn" type="button" class="ai-play-btn" aria-label="播放語音晨報">▶</button>
          <div class="ai-audio-bar-wrap">
            <div class="ai-audio-title">60s 廣東話語音晨報 ${audio.durationSec ? `<span class="muted tabular">(~${escapeHtml(audio.durationSec)}s)</span>` : ""}</div>
            <div class="ai-audio-progress"><div id="aiAudioProgressFill" class="ai-audio-progress-fill"></div></div>
          </div>
          <audio id="aiAudioEl" preload="none" src="${escapeHtml(audio.path)}"></audio>
        </div>
        ${audio.scriptText ? `<details><summary class="muted" style="font-size:0.76rem;cursor:pointer">展開講稿</summary><p style="font-size:0.82rem;margin:6px 0 0;line-height:1.45">${escapeHtml(audio.scriptText)}</p></details>` : ""}
      </div>`
    : "";

  const bulletHtml = bullets.length
    ? `<ul class="ai-brief-list">${bullets
        .map((b) => {
          if (typeof b === "string") return `<li>${escapeHtml(b)}</li>`;
          const badge = b.verified === false ? `<span class="badge warn" style="margin-right:4px">未確認</span>` : "";
          const links = Array.isArray(b.sources)
            ? b.sources
                .filter((s) => s && String(s.url || "").startsWith("https://"))
                .slice(0, 3)
                .map(
                  (s) =>
                    `<a class="ai-source-link" href="${escapeHtml(s.url)}" target="_blank" rel="noopener noreferrer">${escapeHtml(s.title || "來源")} ↗</a>`
                )
                .join("")
            : "";
          return `<li>${badge}${escapeHtml(b.text || "")}${links ? `<div class="ai-source-links">${links}</div>` : ""}</li>`;
        })
        .join("")}</ul>`
    : "";

  const severityLabel = (sev) => (sev === "high" ? "高風險" : sev === "medium" ? "留意" : "提示");
  const alertHtml = alerts.length
    ? `<div class="ai-alerts">${alerts
        .map((a) => {
          const sev = a.severity === "high" || a.severity === "medium" ? a.severity : "info";
          return `<div class="ai-alert-row"><span class="ai-alert-tag ${sev}">${escapeHtml(a.symbol || "")} · ${severityLabel(sev)}</span><span>${escapeHtml(a.message || "")}</span></div>`;
        })
        .join("")}</div>`
    : "";

  const similarRisks = Array.isArray(ai?.similarRisks) ? ai.similarRisks.filter(Boolean) : [];
  const similarHtml = similarRisks.length
    ? `<div class="ai-similar-box">
        <div class="ai-similar-title">過往相似風險提醒（Embeddings 檢索）</div>
        ${similarRisks
          .map(
            (sr) =>
              `<div class="ai-similar-item">• <strong>${escapeHtml(sr.symbol || "")}</strong>${sr.similarity != null ? ` (相似度 ${(Number(sr.similarity) * 100).toFixed(0)}%)` : ""}：${escapeHtml(sr.lesson || "")}</div>`
          )
          .join("")}
      </div>`
    : "";

  card.innerHTML = `
    <div class="ai-card-head">
      <div class="ai-card-title-row">
        <span class="ai-pill">AI 晨報</span>
        <h2 class="ai-card-title">AI 解讀</h2>
      </div>
      <div class="ai-card-meta">${escapeHtml(tsLabel ? `更新於 ${tsLabel}` : "")}</div>
    </div>
    ${audioHtml}
    ${bulletHtml}
    ${alertHtml}
    ${similarHtml}
  `;
  card.classList.remove("hidden");

  if (audio) {
    const playBtn = card.querySelector("#aiAudioPlayBtn");
    const audioEl = card.querySelector("#aiAudioEl");
    const fill = card.querySelector("#aiAudioProgressFill");
    playBtn?.addEventListener("click", () => {
      if (!audioEl) return;
      if (audioEl.paused) {
        audioEl.play().catch(() => {
          card.querySelector(".ai-audio-player")?.classList.add("hidden");
        });
      } else {
        audioEl.pause();
      }
    });
    audioEl?.addEventListener("play", () => { if (playBtn) playBtn.textContent = "❚❚"; });
    audioEl?.addEventListener("pause", () => { if (playBtn) playBtn.textContent = "▶"; });
    audioEl?.addEventListener("ended", () => {
      if (playBtn) playBtn.textContent = "▶";
      if (fill) fill.style.width = "0%";
    });
    audioEl?.addEventListener("timeupdate", () => {
      if (fill && audioEl.duration > 0) {
        fill.style.width = `${Math.min(100, (audioEl.currentTime / audioEl.duration) * 100).toFixed(1)}%`;
      }
    });
    audioEl?.addEventListener("error", () => {
      card.querySelector(".ai-audio-player")?.classList.add("hidden");
    });
  }
}

function renderStocksView() {
  const mkt = state.stockMarket === "HK" ? "HK" : "US";
  document.querySelectorAll(".stock-mkt-btn").forEach((b) => b.classList.toggle("active", b.dataset.mkt === mkt));
  const data = state.markets[mkt]?.forecast;
  state.data = data;

  const eyebrow = $("stockBriefingEyebrow");
  if (eyebrow) eyebrow.textContent = mkt === "HK" ? "港股市場 (HKD · ^HSI)" : "美股市場 (USD · SPY)";
  const heading = $("watchlistHeading");
  if (heading) heading.textContent = mkt === "HK" ? "港股觀察清單" : "美股觀察清單";

  renderAiBriefCard();

  if (!data) {
    $("briefingTitle").textContent = mkt === "HK" ? "港股數據尚未生成" : "美股數據尚未生成";
    $("briefingUpdated").textContent = "冇數據";
    $("briefingContent").innerHTML = "";
    $("briefingHighlights").innerHTML = "";
    $("cardsGrid").innerHTML = `<div class="muted">未有 ${mkt === "HK" ? "data/forecasts_hk.json" : "data/forecasts_us.json"} 數據，請先於 GitHub Actions 執行 workflow。</div>`;
    return;
  }

  renderBriefing(data);
  renderOverviewCards(data);
}

function renderHoldingsTab() {
  renderHoldingsView($("holdingsWrap"), {
    usData: state.markets.US.forecast,
    hkData: state.markets.HK.forecast,
    fxData: state.markets.FX.forecast,
    onAutoAddWatchlist: (mkt, sym) => addToMarketWatchlist(mkt, sym),
  });
}

function renderLearnTab() {
  renderLearnView($("learnWrap"), {
    marketsData: state.markets,
    aiSummary: state.aiSummary,
    aiM10: state.aiM10,
    aiLessons: state.aiLessons,
    aiVerification: state.aiVerification,
  });
}

function renderQuantTab() {
  renderQuantView($("quantWrap"), {
    usData: state.markets.US.forecast,
    hkData: state.markets.HK.forecast,
  });
}

function navigateToTab(target, velocity = undefined) {
  hideAllMainViews();
  state.selectedSymbol = null;
  state.activeView = target;

  if (target === "home") {
    $("homeView")?.classList.remove("hidden");
    $("backBtn")?.classList.add("hidden");
    renderHomeView();
    setBottomNavActive(null, true);
  } else if (target === "stocks") {
    $("stocksView")?.classList.remove("hidden");
    $("backBtn")?.classList.remove("hidden");
    renderStocksView();
    setBottomNavActive("stocks", false, velocity);
  } else if (target === "fx") {
    $("fxView")?.classList.remove("hidden");
    $("backBtn")?.classList.remove("hidden");
    renderFxView(state.liveFx);
    setBottomNavActive("fx", false, velocity);
  } else if (target === "holdings") {
    $("holdingsView")?.classList.remove("hidden");
    $("backBtn")?.classList.remove("hidden");
    renderHoldingsTab();
    setBottomNavActive("holdings", false, velocity);
  } else if (target === "learn") {
    $("learnView")?.classList.remove("hidden");
    $("backBtn")?.classList.remove("hidden");
    renderLearnTab();
    setBottomNavActive("learn", false, velocity);
  } else if (target === "quant") {
    $("quantView")?.classList.remove("hidden");
    $("backBtn")?.classList.remove("hidden");
    renderQuantTab();
    setBottomNavActive("quant", false, velocity);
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
    setBottomNavActive(active ? active.dataset.nav : null, true);
  }, { passive: true });

  setBottomNavActive(null, true);
}

function initSettingsPopover() {
  const btn = $("settingsBtn");
  const popover = $("settingsPopover");
  const toggle = $("reduceTransparencyToggle");
  if (!btn || !popover) return;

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

async function fetchJsonOrNull(url, fallbackUrl = null) {
  const ts = Date.now();
  try {
    const r = await fetch(`${url}?t=${ts}`, { cache: "no-store" });
    if (r.ok) return await r.json();
  } catch { /* try fallback */ }
  if (fallbackUrl) {
    try {
      const r2 = await fetch(`${fallbackUrl}?t=${ts}`, { cache: "no-store" });
      if (r2.ok) return await r2.json();
    } catch { /* ignore */ }
  }
  return null;
}

async function loadData() {
  showBanner("");
  const [usF, hkF, fxF, usR, hkR, fxR, usW, hkW, fxW, aiS, aiM, aiL, aiFil, aiVis, aiVer] = await Promise.all([
    fetchJsonOrNull(URLS.usForecast, URLS.usForecastLegacy),
    fetchJsonOrNull(URLS.hkForecast),
    fetchJsonOrNull(URLS.fxForecast),
    fetchJsonOrNull(URLS.usRecords, URLS.usRecordsLegacy),
    fetchJsonOrNull(URLS.hkRecords),
    fetchJsonOrNull(URLS.fxRecords),
    fetchJsonOrNull(URLS.usWeights, URLS.usWeightsLegacy),
    fetchJsonOrNull(URLS.hkWeights),
    fetchJsonOrNull(URLS.fxWeights),
    fetchJsonOrNull(URLS.aiSummary),
    fetchJsonOrNull(URLS.aiM10),
    fetchJsonOrNull(URLS.aiLessons),
    fetchJsonOrNull(URLS.aiFilings),
    fetchJsonOrNull(URLS.aiVision),
    fetchJsonOrNull(URLS.aiVerification),
  ]);

  state.markets.US = { forecast: usF, records: usR, weights: usW };
  state.markets.HK = { forecast: hkF, records: hkR, weights: hkW };
  state.markets.FX = { forecast: fxF, records: fxR, weights: fxW };
  state.data = state.markets[state.stockMarket]?.forecast || usF;
  state.records = usR;
  state.weights = usW;
  state.aiSummary = aiS;
  state.aiM10 = aiM;
  state.aiLessons = aiL;
  state.aiFilings = aiFil;
  state.aiVision = aiVis;
  state.aiVerification = aiVer;

  if (!usF && !hkF && !fxF) {
    showBanner("尚未載入任何預測數據。請先於 GitHub Actions 執行 workflow 生成數據。");
  }

  const batchTsEl = $("batchTsVal");
  const batchIso = usF?.generatedAt || hkF?.generatedAt || fxF?.generatedAt || null;
  if (batchTsEl && batchIso) {
    try {
      const bd = new Date(batchIso);
      const hh = String(bd.getUTCHours()).padStart(2, "0");
      const mm = String(bd.getUTCMinutes()).padStart(2, "0");
      batchTsEl.textContent = `${hh}:${mm} UTC`;
    } catch {
      batchTsEl.textContent = "—";
    }
  }

  renderHomeView();
  if (state.activeView === "stocks") renderStocksView();
  else if (state.activeView === "holdings") renderHoldingsTab();
  else if (state.activeView === "learn") renderLearnTab();
  else if (state.activeView === "quant") renderQuantTab();

  if (!state.livePollingStarted) {
    state.livePollingStarted = true;
    const cdEl = $("liveCountdown");
    const refreshBtn = $("liveRefreshBtn");
    const quoteTsEl = $("quoteTsVal");
    const runLivePoll = async () => {
      refreshBtn?.classList.add("is-refreshing");
      try {
        const usSyms = (state.markets.US.forecast?.tickers || []).map((t) => t.symbol).filter(Boolean);
        const hkSyms = (state.markets.HK.forecast?.tickers || []).map((t) => t.symbol).filter(Boolean);
        const fxPairs = (state.markets.FX.forecast?.list || []).map((p) => p.pair).filter(Boolean);
        const [qMap, fMap] = await Promise.all([
          fetchLiveQuotes([...usSyms, ...hkSyms]),
          fetchLiveFx(fxPairs),
        ]);
        let changed = false;
        let newestAsOf = null;
        if (Object.keys(qMap).length > 0) {
          state.liveQuotes = { ...state.liveQuotes, ...qMap };
          changed = true;
          for (const v of Object.values(qMap)) {
            if (v?.asOf && (!newestAsOf || String(v.asOf) > newestAsOf)) newestAsOf = String(v.asOf);
          }
        }
        if (Object.keys(fMap).length > 0) {
          state.liveFx = { ...state.liveFx, ...fMap };
          changed = true;
          for (const v of Object.values(fMap)) {
            if (v?.asOf && (!newestAsOf || String(v.asOf) > newestAsOf)) newestAsOf = String(v.asOf);
          }
        }
        if (!changed) return;
        if (quoteTsEl) {
          try {
            const qd = newestAsOf ? new Date(newestAsOf) : new Date();
            quoteTsEl.textContent = qd.toLocaleTimeString("en-GB", { hour12: false, hour: "2-digit", minute: "2-digit", second: "2-digit" });
          } catch {
            quoteTsEl.textContent = "已更新";
          }
        }
        renderTopMoversStrip();
        if (state.activeView === "stocks") {
          const grid = $("cardsGrid");
          if (grid && grid.querySelector(".stock-card[data-sym]")) {
            grid.querySelectorAll(".stock-card[data-sym]").forEach((card) => {
              const sym = card.dataset.sym;
              const lq = state.liveQuotes[sym];
              if (!lq || lq.price == null) return;
              const pEl = card.querySelector("[data-live-price]");
              if (pEl) pEl.textContent = fmtPrice(lq.price);
              const meta = getLiveBadgeMeta(lq);
              const bEl = card.querySelector("[data-live-badge]");
              if (bEl) {
                bEl.textContent = meta.label;
                bEl.className = `live-badge ${meta.cls}`;
              }
              const tEl = card.querySelector("[data-live-time]");
              if (tEl && lq.asOf) tEl.textContent = formatLiveTime(lq.asOf);
              const cEl = card.querySelector("[data-live-chg]");
              if (cEl && lq.changePct != null && Number.isFinite(Number(lq.changePct))) {
                const c = Number(lq.changePct);
                cEl.innerHTML = `<span class="${c >= 0 ? "up" : "down"}">今日 ${c >= 0 ? "+" : ""}${c.toFixed(2)}%</span>`;
              }
              const tgt = card.dataset.target != null ? Number(card.dataset.target) : NaN;
              const sl = card.dataset.stop != null ? Number(card.dataset.stop) : NaN;
              const pxEl = card.querySelector("[data-live-prox]");
              if (pxEl) pxEl.innerHTML = getProximityAlertPill(lq.price, tgt, sl);
              const dtEl = card.querySelector("[data-live-dist-tgt]");
              if (dtEl && Number.isFinite(tgt)) {
                const d = calcDistPct(lq.price, tgt);
                if (d != null) dtEl.innerHTML = `距目標 <strong class="${d >= 0 ? "up" : "down"}">${d >= 0 ? "+" : ""}${d.toFixed(1)}%</strong>`;
              }
              const dsEl = card.querySelector("[data-live-dist-sl]");
              if (dsEl && Number.isFinite(sl)) {
                const d = calcDistPct(lq.price, sl);
                if (d != null) dsEl.innerHTML = `距止損 <strong>${d >= 0 ? "+" : ""}${d.toFixed(1)}%</strong>`;
              }
            });
          } else {
            renderOverviewCards(state.markets[state.stockMarket]?.forecast || { tickers: [] });
          }
        } else if (state.activeView === "fx") {
          if (!patchFxCardsInPlace(state.liveFx)) renderFxView(state.liveFx);
        } else if (state.selectedSymbol && !$("detailView")?.classList.contains("hidden")) {
          const sym = String(state.selectedSymbol).toUpperCase();
          const lq = state.liveQuotes[sym];
          if (lq && lq.price != null) {
            const curLabel = state.selectedMarket === "HK" ? "HK$" : "$";
            const dpEl = $("detailPrice");
            if (dpEl) dpEl.textContent = `${curLabel}${Number(lq.price).toFixed(2)}`;
            const dcEl = $("detailChange");
            if (dcEl) {
              const meta = getLiveBadgeMeta(lq);
              const dispTime = lq.asOf ? formatLiveTime(lq.asOf) : "";
              dcEl.className = `detail-change ${(lq.changePct ?? 0) >= 0 ? "up" : "down"}`;
              dcEl.innerHTML = lq.changePct != null
                ? `今日 ${lq.changePct >= 0 ? "+" : ""}${lq.changePct.toFixed(2)}% <span class="live-badge ${meta.cls}">${escapeHtml(meta.label)}</span>${dispTime ? ` <span class="muted">${escapeHtml(dispTime)}</span>` : ""}`
                : `<span class="live-badge ${meta.cls}">${escapeHtml(meta.label)}</span>${dispTime ? ` <span class="muted">${escapeHtml(dispTime)}</span>` : ""}`;
            }
          }
        }
      } finally {
        refreshBtn?.classList.remove("is-refreshing");
      }
    };
    const poller = startLivePolling(runLivePoll, {
      onCountdown: (sec) => {
        if (cdEl) cdEl.textContent = `${sec}s`;
      },
    });
    state.livePoller = poller;
    refreshBtn?.addEventListener("click", () => poller.refreshNow());
  }
}

document.addEventListener("DOMContentLoaded", () => {
  initLiquidGlass("[data-liquid-glass]");
  initBottomNav();
  initSettingsPopover();
  bindPressSpringsIn(document, ".header-group-btn, .header-pill, .chip-btn, .tab-btn, .seg-btn");

  $("backBtn")?.addEventListener("click", () => navigateToTab("home"));
  $("brandHomeBtn")?.addEventListener("click", () => navigateToTab("home"));

  const mktBadge = $("marketStatusBadge");
  if (mktBadge) {
    const st = getUsMarketStatus();
    mktBadge.textContent = st.label;
    mktBadge.className = `badge market-status-badge ${st.cls}`;
  }

  document.querySelectorAll(".stock-mkt-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      state.stockMarket = btn.dataset.mkt === "HK" ? "HK" : "US";
      try { window.localStorage.setItem(STORAGE_KEY_STOCK_MKT, state.stockMarket); } catch { /* ignore */ }
      renderStocksView();
      window.scrollTo({ top: 0, behavior: "smooth" });
    });
  });

  // Discovery filter chips + search/sort
  document.querySelectorAll(".filter-chip").forEach((chip) => {
    chip.addEventListener("click", () => {
      state.stockFilter = chip.dataset.filter || "all";
      document.querySelectorAll(".filter-chip").forEach((c) => c.classList.toggle("active", c === chip));
      const data = state.markets[state.stockMarket]?.forecast;
      if (data) renderOverviewCards(data);
    });
  });
  $("stockSearchInput")?.addEventListener("input", (e) => {
    state.stockSearch = e.target.value || "";
    const data = state.markets[state.stockMarket]?.forecast;
    if (data) renderOverviewCards(data);
  });
  $("stockSortSelect")?.addEventListener("change", (e) => {
    state.stockSort = e.target.value || "upside";
    const data = state.markets[state.stockMarket]?.forecast;
    if (data) renderOverviewCards(data);
  });

  // Global tap-to-explain ? glossary popover
  const gPop = $("glossaryPopover");
  const gTitle = $("glossaryTitle");
  const gBody = $("glossaryBody");
  const closeGlossary = () => gPop?.classList.add("hidden");
  $("glossaryCloseBtn")?.addEventListener("click", closeGlossary);
  document.addEventListener("click", (e) => {
    const trigger = e.target.closest?.("[data-glossary]");
    if (trigger && gPop && gTitle && gBody) {
      e.preventDefault();
      e.stopPropagation();
      const term = trigger.dataset.glossary;
      gTitle.textContent = term;
      gBody.textContent = GLOSSARY[term] || "暫未有解釋。";
      gPop.classList.remove("hidden");
      return;
    }
    if (gPop && !gPop.classList.contains("hidden") && !gPop.contains(e.target)) {
      closeGlossary();
    }
  });
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape") closeGlossary();
  });

  const editWlBtn = $("editWatchlistBtn");
  const wlEditor = $("watchlistEditor");
  if (editWlBtn && wlEditor) {
    editWlBtn.addEventListener("click", () => {
      const opening = wlEditor.classList.contains("hidden");
      wlEditor.classList.toggle("hidden", !opening);
      if (opening) {
        const mkt = state.stockMarket === "HK" ? "HK" : "US";
        const tickers = state.markets[mkt]?.forecast?.tickers || [];
        const bySym = Object.fromEntries(tickers.map((t) => [t.symbol, t]));
        const render = (list) => {
          saveWatchlist(list, mkt);
          renderWatchlistEditor(wlEditor, list, bySym, render, mkt);
        };
        render(loadWatchlist(tickers.map((t) => t.symbol), mkt));
      }
    });
  }

  document.querySelectorAll(".tab-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      state.activeTab = btn.dataset.tab;
      document.querySelectorAll(".tab-btn").forEach((b) => b.classList.toggle("active", b === btn));
      const pack = state.markets[state.selectedMarket || "US"]?.forecast || state.data;
      const t = (pack?.tickers || []).find((x) => x.symbol === state.selectedSymbol);
      if (t) renderDetailTab(t, state.activeTab);
    });
  });

  loadData();
});
