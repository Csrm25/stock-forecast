import { createForecastChart, fmtPrice, renderPriceRuler, renderSparkline } from "./charts.js";

const DATA_URL = "./data/forecasts.json";
const RECORDS_URL = "./data/records.json";
const WEIGHTS_URL = "./data/model_weights.json";
let state = {
  data: null,
  records: null,
  weights: null,
  selectedSymbol: null,
  activeTab: "overview",
  ledgerFilter: "all",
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

    const flagsHtml = (t.flags || [])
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
      <div class="kpi-grid">
        <div class="kpi-box"><div class="kpi-label">MA20</div><div class="kpi-val">${fmtPrice(ind.ma20)}</div></div>
        <div class="kpi-box"><div class="kpi-label">MA50</div><div class="kpi-val">${fmtPrice(ind.ma50)}</div></div>
        <div class="kpi-box"><div class="kpi-label">MA200</div><div class="kpi-val">${fmtPrice(ind.ma200)}</div></div>
        <div class="kpi-box"><div class="kpi-label">支撐位 (Floor)</div><div class="kpi-val up">${fmtPrice(ind.support)}</div></div>
        <div class="kpi-box"><div class="kpi-label">阻力位 (Ceiling)</div><div class="kpi-val down">${fmtPrice(ind.resistance)}</div></div>
        <div class="kpi-box"><div class="kpi-label">RSI(14)</div><div class="kpi-val">${ind.rsi14 ?? "冇數據"}</div></div>
        <div class="kpi-box"><div class="kpi-label">KDJ (K/D/J)</div><div class="kpi-val" style="font-size:0.95rem;">${ind.k ?? "—"} / ${ind.d ?? "—"} / ${ind.j ?? "—"}</div></div>
        <div class="kpi-box"><div class="kpi-label">MACD Hist</div><div class="kpi-val">${ind.macdHist ?? "冇數據"}</div></div>
        <div class="kpi-box"><div class="kpi-label">成交量比率</div><div class="kpi-val">${ind.volumeRatio != null ? `${ind.volumeRatio}x` : "冇數據"}</div></div>
      </div>
      <div class="honest-note">歷史數據樣本數：${t.historyDays ?? "冇數據"} 日。若歷史較短（如新股 IPO），MA200 會誠實顯示「冇數據」。</div>
    `;
    host.appendChild(p);
    return;
  }

  if (tab === "forecast") {
    const chartPanel = document.createElement("div");
    chartPanel.className = "panel";
    chartPanel.innerHTML = `
      <h3 class="panel-title">預測走勢圖（收緊核心區間 ±1σ）</h3>
      <div id="forecastChartMount"></div>
      <div class="honest-note">統計模型區間估計・非保證股價。窄帶寬度：${t.tightBand?.widthPct != null ? `${t.tightBand.widthPct}%` : "冇數據"}。</div>
    `;
    host.appendChild(chartPanel);
    createForecastChart(chartPanel.querySelector("#forecastChartMount"), t.dailyPath || [], t.lastPrice);

    const rows = (t.dailyPath || []).map((d, i, arr) => {
      const prev = i > 0 ? arr[i - 1].price : t.lastPrice;
      const up = d.price >= (prev ?? d.price);
      return `
        <tr>
          <td>D${d.day}</td>
          <td>${d.date}</td>
          <td class="${up ? "up" : "down"}"><strong>${fmtPrice(d.price)}</strong></td>
          <td class="${up ? "up" : "down"}">${up ? "▲ 升" : "▼ 跌"}</td>
          <td class="muted">${fmtPrice(d.low1s)} – ${fmtPrice(d.high1s)}</td>
        </tr>
      `;
    }).join("");

    const tblPanel = document.createElement("div");
    tblPanel.className = "panel";
    tblPanel.innerHTML = `
      <h3 class="panel-title">每日預測明細</h3>
      <div class="table-wrap">
        <table>
          <thead><tr><th>日</th><th>日期</th><th>預測價</th><th>方向</th><th>核心區間 (±1σ)</th></tr></thead>
          <tbody>${rows || `<tr><td colspan="5" class="muted">冇數據</td></tr>`}</tbody>
        </table>
      </div>
    `;
    host.appendChild(tblPanel);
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
    const names = {
      M1_trend: "M1 趨勢追蹤 (Kalman+ADX)",
      M2_meanRev: "M2 均值回歸 (OU+S/R)",
      M3_momentum: "M3 動能週期 (KDJ+MACD)",
      M4_volStruct: "M4 波動結構 (GARCH+IV)",
      M5_newsMacro: "M5 新聞/分析師/流動性",
      M6_binaryML: "M6 每日升跌 ML (LogReg)",
    };
    const mRows = Object.entries(models).map(([k, m]) => {
      const up = (m.expectedReturnPct ?? 0) >= 0;
      return `
        <tr>
          <td>${names[k] || k}</td>
          <td>${fmtPrice(m.targetPrice)}</td>
          <td class="${up ? "up" : "down"}">${pctText(m.expectedReturnPct)}</td>
          <td>${m.weight != null ? `${(m.weight * 100).toFixed(1)}%` : "冇數據"}</td>
          <td>${m.divergent ? `<span class="badge warn">分歧</span>` : `<span class="badge">一致</span>`}</td>
        </tr>
      `;
    }).join("");

    const bt = t.backtest || {};
    const sig = t.signals || {};
    const p = document.createElement("div");
    p.className = "panel";
    p.innerHTML = `
      <h3 class="panel-title">6 模型並排對比</h3>
      <div class="table-wrap" style="margin-bottom:14px;">
        <table>
          <thead><tr><th>模型</th><th>終點價</th><th>方向</th><th>權重</th><th>一致性</th></tr></thead>
          <tbody>${mRows || `<tr><td colspan="5" class="muted">冇數據</td></tr>`}</tbody>
        </table>
      </div>
      <h3 class="panel-title">Walk-Forward 回測 & 額外訊號</h3>
      <div class="kpi-grid">
        <div class="kpi-box"><div class="kpi-label">回測命中率</div><div class="kpi-val">${bt.hitRate != null ? `${(bt.hitRate * 100).toFixed(1)}%` : "冇數據"}</div></div>
        <div class="kpi-box"><div class="kpi-label">MAE</div><div class="kpi-val">${bt.mae != null ? `${(bt.mae * 100).toFixed(2)}%` : "冇數據"}</div></div>
        <div class="kpi-box"><div class="kpi-label">樣本數</div><div class="kpi-val">${bt.sampleSize ?? 0}</div></div>
        <div class="kpi-box"><div class="kpi-label">期權 ATM IV</div><div class="kpi-val">${sig.options?.atmIv != null ? `${(sig.options.atmIv * 100).toFixed(1)}%` : "冇數據"}</div></div>
        <div class="kpi-box"><div class="kpi-label">下次財報</div><div class="kpi-val" style="font-size:0.95rem;">${sig.earnings?.date || "冇數據"}</div></div>
        <div class="kpi-box"><div class="kpi-label">波動模型</div><div class="kpi-val" style="font-size:0.85rem;">${t.volMethod || "冇數據"}</div></div>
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

  const filtered = records
    .filter((r) => state.ledgerFilter === "all" || r.status === state.ledgerFilter)
    .slice()
    .reverse();

  const rows = filtered.map((r) => {
    const g = r.grade;
    const statusBadge = r.status === "graded"
      ? `<span class="badge ${g?.directionHit ? "" : "danger"}">${g?.directionHit ? "已到期・命中" : "已到期・偏差"}</span>`
      : `<span class="badge info">進行中</span>`;
    return `
      <tr>
        <td><strong>${r.symbol}</strong></td>
        <td>${r.forecastDate}</td>
        <td>${r.endDate}</td>
        <td>${fmtPrice(r.targetPrice)}</td>
        <td>${g ? fmtPrice(g.actualEndPrice) : "—"}</td>
        <td>${g ? `${g.errorPct > 0 ? "+" : ""}${g.errorPct}%` : "—"}</td>
        <td>${g ? `${g.dailyMatched}/${g.dailyTotal}` : "—"}</td>
        <td>${statusBadge}</td>
      </tr>
    `;
  }).join("");

  $("ledgerTableWrap").innerHTML = `
    <table>
      <thead><tr><th>股票</th><th>預測日</th><th>到期日</th><th>預測價</th><th>實際價</th><th>誤差</th><th>逐日方向</th><th>狀態</th></tr></thead>
      <tbody>${rows || `<tr><td colspan="8" class="muted">暫無符合篩選條件的預測紀錄</td></tr>`}</tbody>
    </table>
  `;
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
