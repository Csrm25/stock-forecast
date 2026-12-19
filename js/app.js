import { createForecastChart, fmtPrice, renderPriceRuler, renderSparkline } from "./charts.js";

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
  M7_gbdt: { short: "M7 提升樹", family: "非線性樹", color: "#5E5CE6" },
  M8_ridge: { short: "M8 Ridge線性", family: "線性回歸", color: "#98989D" },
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
    // Ignore storage errors (private mode / quota)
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
  forecastHorizon: "auto",
  forecastTableExpanded: false,
  showConsensus: true,
  selectedModels: loadSavedModels(),
};

const $ = (id) => document.getElementById(id);

function pctText(val, showPlus = true) {
  if (val === null || val === undefined || Number.isNaN(Number(val))) return "冇數據";
  const n = Number(val);
  return `${showPlus && n > 0 ? "+" : ""}${n.toFixed(2)}%`;
}

function badgeClass(flag) {
  if (flag.includes("接飛刀")) return "danger";
  if (flag.includes("財報") || flag.includes("分歧") || flag.includes("流動性")) return "warn";
  if (flag.includes("權重") || flag.includes("短歷史")) return "info";
  return "";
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

  $("briefingUpdated").textContent = data.generatedAt
    ? `更新：${new Date(data.generatedAt).toLocaleString("zh-HK", { hour12: false })}`
    : "冇數據";

  const fgVals = valid.map((t) => t.fearGreed).filter((v) => v != null);
  const avgFg = fgVals.length ? fgVals.reduce((a, b) => a + b, 0) / fgVals.length : null;
  if (avgFg == null) {
    $("fgMetric").textContent = "冇數據";
  } else {
    const mood = avgFg >= 65 ? "貪婪" : avgFg <= 35 ? "恐懼" : "中性";
    $("fgMetric").textContent = `${avgFg.toFixed(0)} / 100 (${mood})`;
  }

  const sp = macro.sofrIorbSpreadBps;
  if (sp == null) {
    $("liqMetric").textContent = "冇數據";
  } else {
    $("liqMetric").innerHTML = `${sp > 0 ? "+" : ""}${Number(sp).toFixed(1)} bp ${
      macro.tightFlag ? `<span class="badge danger">偏緊</span>` : `<span class="badge">正常</span>`
    }`;
  }

  $("srfMetric").textContent = macro.srfBillions != null ? `$${Number(macro.srfBillions).toFixed(1)}B` : "冇數據";

  $("briefingTitle").textContent = macro.tightFlag
    ? "流動性偏緊・預測自動保守調整"
    : `追蹤 ${valid.length} 隻股票・6 模型 walk-forward 共識`;

  const hi = $("briefingHighlights");
  hi.innerHTML = "";
  if (valid.length) {
    const sorted = valid.slice().sort((a, b) => (b.expectedReturnPct ?? -999) - (a.expectedReturnPct ?? -999));
    const top = sorted[0];
    const bot = sorted[sorted.length - 1];
    const knives = valid.filter((t) => t.fallingKnife).map((t) => t.symbol);

    hi.innerHTML = `
      <span class="highlight-chip good">最佳機會：${top.symbol} (${pctText(top.expectedReturnPct)})</span>
      <span class="highlight-chip bad">最弱 / 避開：${bot.symbol} (${pctText(bot.expectedReturnPct)})</span>
      ${knives.length ? `<span class="highlight-chip warn">接飛刀警告：${knives.join(", ")}</span>` : ""}
    `;
  }
}

function renderOverviewCards(data) {
  const grid = $("cardsGrid");
  grid.innerHTML = "";
  const tickers = data.tickers || [];
  $("tickerCount").textContent = `${tickers.length} 隻股票`;

  for (const t of tickers) {
    const isUp = (t.expectedReturnPct ?? 0) >= 0;
    const card = document.createElement("button");
    card.type = "button";
    card.className = "stock-card";
    card.addEventListener("click", () => openDetail(t.symbol));

    const quietFlags = new Set(["權重未穩定", "分歧"]);
    const flagsHtml = (t.flags || [])
      .filter((f) => !quietFlags.has(f))
      .slice(0, 3)
      .map((f) => `<span class="badge ${badgeClass(f)}">${f}</span>`)
      .join("");

    card.innerHTML = `
      <div class="card-top">
        <div>
          <div class="card-symbol">${t.symbol}</div>
          <div class="card-name">${t.name || t.sector || "冇數據"}</div>
        </div>
        <div>
          <div class="card-price">${fmtPrice(t.lastPrice)}</div>
          <div class="card-ret ${isUp ? "up" : "down"}">${t.status === "ok" ? pctText(t.expectedReturnPct) : "冇數據"}</div>
        </div>
      </div>
      <div class="spark-slot"></div>
      <div class="card-stats">
        <div><span class="card-stat-label">目標價</span><span class="card-stat-val">${fmtPrice(t.targetPrice)}</span></div>
        <div><span class="card-stat-label">上漲機率</span><span class="card-stat-val">${t.upsideProb != null ? `${(t.upsideProb * 100).toFixed(0)}%` : "冇數據"}</span></div>
        <div><span class="card-stat-label">信心分數</span><span class="card-stat-val">${t.confidence != null ? `${Number(t.confidence).toFixed(0)}` : "冇數據"}</span></div>
      </div>
      <div class="badge-row">${flagsHtml || `<span class="badge">${t.holdDays ? `${t.holdDays}日` : "冇數據"}</span>`}</div>
    `;

    card.querySelector(".spark-slot").appendChild(renderSparkline(t.dailyPath || [], isUp));
    grid.appendChild(card);
  }
}

function renderDetailTab(t, tab) {
  const host = $("tabContent");
  host.innerHTML = "";
  const isUp = (t.expectedReturnPct ?? 0) >= 0;

  if (tab === "overview") {
    const p = document.createElement("div");
    p.className = "panel";
    p.innerHTML = `
      <h3 class="panel-title">重點摘要（一屏睇晒）</h3>
      <div class="kpi-grid">
        <div class="kpi-box"><div class="kpi-label">終點預測價</div><div class="kpi-val ${isUp ? "up" : "down"}">${fmtPrice(t.targetPrice)}</div></div>
        <div class="kpi-box"><div class="kpi-label">建議持有窗口</div><div class="kpi-val">${t.holdDays ? `${t.holdDays} 日` : "冇數據"}</div></div>
        <div class="kpi-box"><div class="kpi-label">上漲機率</div><div class="kpi-val">${t.upsideProb != null ? `${(t.upsideProb * 100).toFixed(1)}%` : "冇數據"}</div></div>
        <div class="kpi-box"><div class="kpi-label">信心分數</div><div class="kpi-val">${t.confidence != null ? `${Number(t.confidence).toFixed(1)} / 100` : "冇數據"}</div></div>
      </div>
      <div style="margin:14px 0 6px;" class="spark-host"></div>
      <div style="margin-top:10px;" class="ruler-host"></div>
      <div class="honest-note">統計模型區間估計・非保證股價。止盈 ${fmtPrice(t.takeProfit)} / 止損 ${fmtPrice(t.stopLoss)}。</div>
    `;
    p.querySelector(".spark-host").appendChild(renderSparkline(t.dailyPath || [], isUp));
    p.querySelector(".ruler-host").appendChild(renderPriceRuler(t));
    host.appendChild(p);
    return;
  }

  if (tab === "history") {
    const ind = t.indicators || {};
    const p = document.createElement("div");
    p.className = "panel";
    p.innerHTML = `
      <h3 class="panel-title">歷史技術指標與支撐阻力（與預測圖嚴格分開）</h3>
      <div class="kpi-grid-3x3">
        <div class="kpi-box"><div class="kpi-label">MA20</div><div class="kpi-val">${fmtPrice(ind.ma20)}</div></div>
        <div class="kpi-box"><div class="kpi-label">MA50</div><div class="kpi-val">${fmtPrice(ind.ma50)}</div></div>
        <div class="kpi-box"><div class="kpi-label">MA200</div><div class="kpi-val">${fmtPrice(ind.ma200)}</div></div>
        <div class="kpi-box"><div class="kpi-label">支撐位 (Floor)</div><div class="kpi-val up">${fmtPrice(ind.support)}</div></div>
        <div class="kpi-box"><div class="kpi-label">阻力位 (Ceiling)</div><div class="kpi-val down">${fmtPrice(ind.resistance)}</div></div>
        <div class="kpi-box"><div class="kpi-label">RSI(14)</div><div class="kpi-val">${ind.rsi14 ?? "冇數據"}</div></div>
        <div class="kpi-box"><div class="kpi-label">KDJ (K/D/J)</div><div class="kpi-val nowrap" style="font-size:0.9rem;">${ind.k ?? "—"} / ${ind.d ?? "—"} / ${ind.j ?? "—"}</div></div>
        <div class="kpi-box"><div class="kpi-label">MACD Hist</div><div class="kpi-val">${ind.macdHist ?? "冇數據"}</div></div>
        <div class="kpi-box"><div class="kpi-label">成交量比率</div><div class="kpi-val">${ind.volumeRatio != null ? `${ind.volumeRatio}x` : "冇數據"}</div></div>
      </div>
      <div class="honest-note">歷史數據樣本數：${t.historyDays ?? "冇數據"} 日。若歷史較短（如新股 IPO），MA200 會誠實顯示「冇數據」。</div>
    `;
    host.appendChild(p);
    return;
  }

  if (tab === "forecast") {
    const fullPath = t.dailyPath || [];
    const maxLen = fullPath.length;
    const options = [
      { key: "auto", label: "自動", days: maxLen },
      { key: "5", label: "5日", days: 5 },
      { key: "10", label: "10日", days: 10 },
      { key: "21", label: "21日", days: 21 },
      { key: "45", label: "45日", days: 45 },
    ];
    let selKey = state.forecastHorizon;
    const matchedOpt = options.find((o) => o.key === selKey);
    if (!matchedOpt || (selKey !== "auto" && matchedOpt.days > maxLen)) {
      selKey = "auto";
      state.forecastHorizon = "auto";
    }
    const activeDays = selKey === "auto" ? maxLen : Math.min(Number(selKey), maxLen);
    const slicedPath = fullPath.slice(0, activeDays);
    const endPt = slicedPath[slicedPath.length - 1];
    const baseP = t.lastPrice ?? (endPt ? endPt.price : null);
    const endRetPct = endPt && baseP ? ((endPt.price - baseP) / baseP) * 100 : null;
    const bandWidthPct =
      endPt && endPt.low1s != null && endPt.high1s != null && baseP
        ? ((endPt.high1s - endPt.low1s) / baseP) * 100
        : null;

    const chartPanel = document.createElement("div");
    chartPanel.className = "panel";
    const switcherHtml = options
      .map((o) => {
        const disabled = o.key !== "auto" && o.days > maxLen;
        const isActive = selKey === o.key;
        const sub = disabled ? `<small>最長 ${maxLen} 日</small>` : "";
        return `<button type="button" class="horizon-pill ${isActive ? "active" : ""}" data-horizon="${o.key}" ${disabled ? "disabled" : ""}>${o.label}${sub}</button>`;
      })
      .join("");

    const modelKeys = Object.keys(MODEL_META).filter((k) => t.models && t.models[k]);
    const activeSet = new Set(state.selectedModels.filter((k) => modelKeys.includes(k)));
    const overlays = Array.from(activeSet).map((k) => {
      const m = t.models[k];
      return {
        key: k,
        label: MODEL_META[k].short,
        color: MODEL_META[k].color,
        path: (m.dailyPath || []).slice(0, activeDays),
      };
    });

    // Live Custom Consensus when a subset of models is checked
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
          <div class="chart-readout" style="margin-bottom:8px;">
            <span><strong>自訂合奏（${activeSet.size} 個模型）</strong></span>
            <span class="${avgRet >= 0 ? "up" : "down"}"><strong>${fmtPrice(avgEnd)}</strong> (${pctText(avgRet)} vs 現價)</span>
            <span class="muted">分歧 ±${spreadPct.toFixed(2)}%</span>
          </div>
        `;
      }
    }

    const pickerHtml = `
      <div class="model-picker" role="group" aria-label="模型曲線篩選">
        <button type="button" class="model-chip ${state.showConsensus ? "active" : ""}" data-action="consensus">合奏共識</button>
        <button type="button" class="model-chip" data-action="all">全部展開</button>
        <button type="button" class="model-chip" data-action="solo">只看單一</button>
        ${modelKeys
          .map((k) => {
            const meta = MODEL_META[k];
            const on = activeSet.has(k);
            return `<button type="button" class="model-chip ${on ? "active" : ""}" data-model="${k}"><span class="model-dot" style="background:${meta.color};"></span>${meta.short}</button>`;
          })
          .join("")}
      </div>
    `;

    chartPanel.innerHTML = `
      <h3 class="panel-title">預測走勢圖（收緊核心區間 ±1σ）</h3>
      <div class="horizon-switcher">${switcherHtml}</div>
      ${pickerHtml}
      ${customConsensusHtml}
      <div class="kpi-grid" style="margin-bottom:10px;">
        <div class="kpi-box"><div class="kpi-label">窗口終點 (${activeDays}日)</div><div class="kpi-val ${endRetPct != null && endRetPct >= 0 ? "up" : "down"}">${endPt ? fmtPrice(endPt.price) : "冇數據"}</div></div>
        <div class="kpi-box"><div class="kpi-label">預期漲跌 vs 現價</div><div class="kpi-val ${endRetPct != null && endRetPct >= 0 ? "up" : "down"}">${endRetPct != null ? pctText(endRetPct) : "冇數據"}</div></div>
        <div class="kpi-box"><div class="kpi-label">終點 ±1σ 寬度</div><div class="kpi-val">${bandWidthPct != null ? `${bandWidthPct.toFixed(2)}%` : "冇數據"}</div></div>
      </div>
      <div id="forecastChartMount"></div>
      <div class="honest-note">統計模型區間估計・非保證股價。</div>
    `;
    chartPanel.querySelectorAll(".horizon-pill").forEach((btn) => {
      btn.addEventListener("click", () => {
        state.forecastHorizon = btn.dataset.horizon;
        state.forecastTableExpanded = false;
        renderDetailTab(t, "forecast");
      });
    });
    chartPanel.querySelectorAll(".model-chip").forEach((btn) => {
      btn.addEventListener("click", () => {
        const act = btn.dataset.action;
        const mKey = btn.dataset.model;
        if (act === "consensus") {
          state.showConsensus = !state.showConsensus;
        } else if (act === "all") {
          state.selectedModels = [...modelKeys];
          state.showConsensus = true;
          saveModels(state.selectedModels);
        } else if (act === "solo") {
          const pick = state.selectedModels[0] || modelKeys[0];
          state.selectedModels = pick ? [pick] : [];
          state.showConsensus = false;
          saveModels(state.selectedModels);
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

    // Side-by-side: Recent 10-Day Historical Data + Future Forecast Table
    const recentHist = t.recentHistory || [];
    const histRows = recentHist
      .slice()
      .reverse()
      .map((h) => {
        const up = (h.changePct ?? 0) >= 0;
        return `
          <tr>
            <td>${h.date}</td>
            <td><strong>${fmtPrice(h.close)}</strong></td>
            <td class="${up ? "up" : "down"}">${pctText(h.changePct)}</td>
          </tr>
        `;
      })
      .join("");

    const showCount = state.forecastTableExpanded ? slicedPath.length : Math.min(10, slicedPath.length);
    const fcRows = slicedPath
      .slice(0, showCount)
      .map((d, i) => {
        const prev = i > 0 ? slicedPath[i - 1].price : t.lastPrice;
        const up = d.price >= (prev ?? d.price);
        return `
          <tr>
            <td>D${d.day}</td>
            <td>${d.date}</td>
            <td class="${up ? "up" : "down"}"><strong>${fmtPrice(d.price)}</strong></td>
            <td class="${up ? "up" : "down"}">${up ? "▲" : "▼"}</td>
            <td class="muted">${fmtPrice(d.low1s)}–${fmtPrice(d.high1s)}</td>
          </tr>
        `;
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
            : `<div class="honest-note">此舊快照尚未包含近 10 日歷史數據，請重新執行預測更新。</div>`
        }
      </div>
      <div class="panel">
        <h3 class="panel-title">未來預測明細（${activeDays} 日）</h3>
        <div class="table-wrap">
          <table>
            <thead><tr><th>日</th><th>日期</th><th>預測價</th><th>方向</th><th>±1σ</th></tr></thead>
            <tbody>${fcRows || `<tr><td colspan="5" class="muted">冇數據</td></tr>`}</tbody>
          </table>
        </div>
        ${
          slicedPath.length > 10
            ? `<div style="margin-top:10px;text-align:center;"><button type="button" id="toggleFcRows" class="chip-btn">${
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
    const items = (news.topHeadlines || []).map((h) => {
      const s = h.score ?? 0;
      const cls = s > 0.15 ? "up" : s < -0.15 ? "down" : "muted";
      const catBadges = (h.catalystTags || [])
        .slice(0, 3)
        .map((tag) => `<span class="badge warn" style="margin-left:4px;">${tag}</span>`)
        .join("");
      return `
        <div class="news-item">
          <div>
            <div class="news-title">${h.title}</div>
            <div class="muted" style="font-size:0.74rem;margin-top:3px;">約 ${h.ageDays ?? "—"} 日前${catBadges}</div>
          </div>
          <span class="badge ${s > 0.15 ? "" : s < -0.15 ? "danger" : ""} ${cls}">${s > 0 ? "+" : ""}${Number(s).toFixed(2)}</span>
        </div>
      `;
    }).join("");

    p.innerHTML = `
      <h3 class="panel-title">新聞情緒與分析師修訂方向</h3>
      <div class="kpi-grid" style="margin-bottom:12px;">
        <div class="kpi-box"><div class="kpi-label">時間衰減 VADER 情緒</div><div class="kpi-val">${news.score != null ? news.score : "冇數據"}</div></div>
        <div class="kpi-box"><div class="kpi-label">近期標題數</div><div class="kpi-val">${news.headlineCount ?? 0}</div></div>
        <div class="kpi-box"><div class="kpi-label">分析師修訂（90日）</div><div class="kpi-val" style="font-size:1rem;">${rev.label || "冇數據"}</div></div>
        <div class="kpi-box"><div class="kpi-label">上調 / 下調</div><div class="kpi-val" style="font-size:1rem;">${rev.upgrades90d ?? 0} / ${rev.downgrades90d ?? 0}</div></div>
      </div>
      ${items || `<div class="muted">暫無最新 RSS 新聞標題</div>`}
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
            <td><span class="model-dot" style="display:inline-block;margin-right:6px;background:${meta.color};"></span>${meta.short}</td>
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
        ? `<span class="badge warn" style="margin-left:6px;">3X 槓桿損耗調整 (${t.varianceDragPct}%)</span>`
        : "";
    const p = document.createElement("div");
    p.className = "panel";
    p.innerHTML = `
      <h3 class="panel-title">9 模型並排對比 (M1–M9)${dragBadge}</h3>
      <div class="table-wrap" style="margin-bottom:14px;">
        <table>
          <thead><tr><th>模型</th><th>流派</th><th>終點價</th><th>方向</th><th>權重</th><th>回測命中率</th><th>MAE</th><th>分歧</th></tr></thead>
          <tbody>${mRows || `<tr><td colspan="8" class="muted">冇數據</td></tr>`}</tbody>
        </table>
      </div>
      <h3 class="panel-title">Purged Walk-Forward 回測 & 進階訊號</h3>
      <div class="kpi-grid-3x3">
        <div class="kpi-box"><div class="kpi-label">回測命中率</div><div class="kpi-val">${bt.hitRate != null ? `${(bt.hitRate * 100).toFixed(1)}%` : "冇數據"}</div></div>
        <div class="kpi-box"><div class="kpi-label">MAE</div><div class="kpi-val">${bt.mae != null ? `${(bt.mae * 100).toFixed(2)}%` : "冇數據"}</div></div>
        <div class="kpi-box"><div class="kpi-label">Brier Score (M6)</div><div class="kpi-val">${m6Brier != null ? m6Brier : "冇數據"}</div></div>
        <div class="kpi-box"><div class="kpi-label">Hurst / 市場體制</div><div class="kpi-val" style="font-size:0.88rem;">${t.hurst != null ? `${t.hurst} · ${t.regimeLabel || ""}` : "冇數據"}</div></div>
        <div class="kpi-box"><div class="kpi-label">Conformal 經驗區間</div><div class="kpi-val" style="font-size:0.88rem;">${conf.q68Pct != null ? `68%: ±${conf.q68Pct}% / 90%: ±${conf.q90Pct}%` : "冇數據"}</div></div>
        <div class="kpi-box"><div class="kpi-label">期權 ATM IV</div><div class="kpi-val">${sig.options?.atmIv != null ? `${(sig.options.atmIv * 100).toFixed(1)}%` : "冇數據"}</div></div>
        <div class="kpi-box"><div class="kpi-label">下次財報</div><div class="kpi-val" style="font-size:0.95rem;">${sig.earnings?.date || "冇數據"}</div></div>
        <div class="kpi-box"><div class="kpi-label">波動模型</div><div class="kpi-val" style="font-size:0.85rem;">${t.volMethod || "冇數據"}</div></div>
        <div class="kpi-box"><div class="kpi-label">樣本數</div><div class="kpi-val">${bt.sampleSize ?? 0}</div></div>
      </div>
    `;
    host.appendChild(p);
  }
}

function openDetail(symbol) {
  const t = (state.data?.tickers || []).find((x) => x.symbol === symbol);
  if (!t) return;
  state.selectedSymbol = symbol;
  state.activeTab = "overview";

  $("overviewView").classList.add("hidden");
  $("detailView").classList.remove("hidden");
  $("backBtn").classList.remove("hidden");

  $("detailSymbol").textContent = t.symbol;
  $("detailSector").textContent = `${t.sector || "冇數據"} · ${t.sectorEtf || "SPY"}`;
  $("detailName").textContent = t.name || "";
  $("detailPrice").textContent = fmtPrice(t.lastPrice);
  const up = (t.expectedReturnPct ?? 0) >= 0;
  $("detailChange").className = `detail-change ${up ? "up" : "down"}`;
  $("detailChange").textContent = t.status === "ok" ? `預測 ${pctText(t.expectedReturnPct)} (${t.holdDays}日)` : "冇數據";

  $("detailBadges").innerHTML = (t.flags || [])
    .map((f) => `<span class="badge ${badgeClass(f)}">${f}</span>`)
    .join("");

  document.querySelectorAll(".tab-btn").forEach((btn) => {
    btn.classList.toggle("active", btn.dataset.tab === state.activeTab);
  });
  renderDetailTab(t, state.activeTab);
  window.scrollTo({ top: 0, behavior: "smooth" });
}

function closeDetail() {
  state.selectedSymbol = null;
  $("detailView").classList.add("hidden");
  $("ledgerView").classList.add("hidden");
  $("overviewView").classList.remove("hidden");
  $("backBtn").classList.add("hidden");
}

function renderLedger() {
  const ledger = state.records || { records: [] };
  const weights = state.weights || {};
  const records = ledger.records || [];

  const banner = $("gradedTodayBanner");
  if (ledger.gradedTodayCount > 0) {
    banner.textContent = `今日共有 ${ledger.gradedTodayCount} 筆預測到期並完成自動評分：${(ledger.gradedTodaySymbols || []).join(", ")}`;
    banner.classList.remove("hidden");
  } else {
    banner.classList.add("hidden");
  }

  const graded = records.filter((r) => r.status === "graded" && r.grade);
  const active = records.filter((r) => r.status !== "graded");
  const hitRate = graded.length
    ? graded.filter((r) => r.grade.directionHit).length / graded.length
    : null;
  const inBandRate = graded.length
    ? graded.filter((r) => r.grade.inTightBand).length / graded.length
    : null;
  const maePct = graded.length
    ? graded.reduce((s, r) => s + Number(r.grade.absErrorPct || 0), 0) / graded.length
    : null;

  $("ledgerSummary").innerHTML = `
    <div class="kpi-box"><div class="kpi-label">總快照數</div><div class="kpi-val">${records.length}</div></div>
    <div class="kpi-box"><div class="kpi-label">進行中</div><div class="kpi-val">${active.length}</div></div>
    <div class="kpi-box"><div class="kpi-label">已到期評分</div><div class="kpi-val">${graded.length}</div></div>
    <div class="kpi-box"><div class="kpi-label">方向命中率</div><div class="kpi-val">${hitRate != null ? `${(hitRate * 100).toFixed(1)}%` : "冇數據"}</div></div>
    <div class="kpi-box"><div class="kpi-label">窄帶命中率</div><div class="kpi-val">${inBandRate != null ? `${(inBandRate * 100).toFixed(1)}%` : "冇數據"}</div></div>
    <div class="kpi-box"><div class="kpi-label">平均誤差 (MAE)</div><div class="kpi-val">${maePct != null ? `${maePct.toFixed(2)}%` : "冇數據"}</div></div>
  `;

  const lb = weights.leaderboard || {};
  const gWeights = weights.globalWeights || {};
  const names = {
    M1_trend: "M1 趨勢追蹤",
    M2_meanRev: "M2 均值回歸",
    M3_momentum: "M3 動能週期",
    M4_volStruct: "M4 波動結構",
    M5_newsMacro: "M5 新聞/流動性",
    M6_binaryML: "M6 每日升跌 ML",
  };
  const earliestEnd = active
    .map((r) => r.endDate)
    .filter(Boolean)
    .sort()[0];

  if (graded.length === 0) {
    $("modelLeaderboard").innerHTML = `
      <div class="empty-state-card">
        尚待首筆到期・最快 ${earliestEnd || "2027-01-01"}<br />
        <span class="muted" style="font-size:0.78rem;font-weight:400;">到期後將自動以收盤價評分並更新 M1–M6 自適應權重</span>
      </div>
    `;
  } else {
    const lbRows = Object.keys(names).map((k) => {
      const info = lb[k] || {};
      const gw = gWeights[k];
      return `
        <tr>
          <td>${names[k]}</td>
          <td>${info.hitRate != null ? `${(info.hitRate * 100).toFixed(1)}%` : "冇數據"}</td>
          <td>${info.maePct != null ? `${info.maePct.toFixed(2)}%` : "冇數據"}</td>
          <td>${info.sampleSize ?? 0}</td>
          <td>${gw != null ? `${(gw * 100).toFixed(1)}%` : "冇數據"}</td>
        </tr>
      `;
    }).join("");
    $("modelLeaderboard").innerHTML = `
      <table>
        <thead><tr><th>模型</th><th>命中率</th><th>MAE</th><th>樣本數</th><th>自適應權重</th></tr></thead>
        <tbody>${lbRows}</tbody>
      </table>
    `;
  }

  const todayMs = new Date(new Date().toISOString().slice(0, 10)).getTime();
  const filtered = records
    .filter((r) => state.ledgerFilter === "all" || r.status === state.ledgerFilter)
    .slice()
    .sort((a, b) => String(a.endDate || "9999").localeCompare(String(b.endDate || "9999")));

  const showGradedCols = graded.length > 0;
  const visibleRows = state.ledgerExpanded ? filtered : filtered.slice(0, 5);

  const rows = visibleRows.map((r) => {
    const g = r.grade;
    let countdownBadge = "";
    if (r.status !== "graded" && r.endDate) {
      const daysLeft = Math.max(0, Math.ceil((new Date(r.endDate).getTime() - todayMs) / 86400000));
      countdownBadge = ` <span class="badge ${daysLeft <= 7 ? "warn" : "info"}">剩 ${daysLeft} 天</span>`;
    }
    const statusBadge = r.status === "graded"
      ? `<span class="badge ${g?.directionHit ? "" : "danger"}">${g?.directionHit ? "已到期・命中" : "已到期・偏差"}</span>`
      : `<span class="badge info">${r.checkpoint || `${r.holdDays || ""}d`} 進行中</span>`;
    return `
      <tr>
        <td><strong>${r.symbol}</strong></td>
        <td>${r.forecastDate}</td>
        <td>${r.endDate}${countdownBadge}</td>
        <td>${fmtPrice(r.targetPrice)}</td>
        ${showGradedCols ? `<td>${g ? fmtPrice(g.actualEndPrice) : "—"}</td><td>${g ? `${g.errorPct > 0 ? "+" : ""}${g.errorPct}%` : "—"}</td><td>${g ? `${g.dailyMatched}/${g.dailyTotal}` : "—"}</td>` : ""}
        <td>${statusBadge}</td>
      </tr>
    `;
  }).join("");

  const theadCols = showGradedCols
    ? `<tr><th>股票</th><th>預測日</th><th>到期日</th><th>預測價</th><th>實際價</th><th>誤差</th><th>逐日方向</th><th>狀態</th></tr>`
    : `<tr><th>股票</th><th>預測日</th><th>到期日</th><th>預測價</th><th>狀態</th></tr>`;
  const colSpan = showGradedCols ? 8 : 5;

  const toggleBtnHtml =
    filtered.length > 5
      ? `<div style="margin-top:10px;text-align:center;"><button type="button" id="toggleLedgerRows" class="chip-btn">${
          state.ledgerExpanded ? "收合至前 5 筆" : `展開全部 ${filtered.length} 筆`
        }</button></div>`
      : "";

  $("ledgerTableWrap").innerHTML = `
    <table>
      <thead>${theadCols}</thead>
      <tbody>${rows || `<tr><td colspan="${colSpan}" class="muted">暫無符合篩選條件的預測紀錄</td></tr>`}</tbody>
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
  window.scrollTo({ top: 0, behavior: "smooth" });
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
  } catch (err) {
    showBanner("尚未載入 data/forecasts.json。請先喺 GitHub Actions 點擊「Run workflow」生成最新預測數據，再按「重新載入」。");
    $("briefingTitle").textContent = "等待首次預測數據…";
    $("cardsGrid").innerHTML = "";
  }
}

document.addEventListener("DOMContentLoaded", () => {
  $("backBtn").addEventListener("click", closeDetail);
  $("ledgerBtn").addEventListener("click", openLedger);
  $("reloadBtn").addEventListener("click", loadData);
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
