// Strictly Separated Learning Module (學習: 紀錄 | 改善)
// Top switcher: 美股 | 港股 | 貨幣 (never mixes data across markets)
// Remembers last viewed market and sub-tab in localStorage.

const LS_LEARN_STATE = "sf_learn_state_v1";

function esc(s) {
  return String(s ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

const ENUM_ZH = {
  awaiting_gemini_key: "等待設定 GEMINI_API_KEY",
  TREND_UP: "上升趨勢",
  TREND_DOWN: "下跌趨勢",
  RANGE_LOW_VOL: "低波動上落",
  HIGH_VOL_STRESS: "高波動壓力",
  low: "低波動環境",
  high: "高波動環境",
  normal: "正常波動",
  conformal80: "80% 校準區間",
  uncalibrated: "區間未校準",
  calibrated: "已校準",
  too_narrow: "區間偏窄",
  too_wide: "區間偏闊",
  shadow: "影子模式",
};

function formatEnumZh(val, fallback = "—") {
  if (val == null || val === "") return fallback;
  const s = String(val).trim();
  if (ENUM_ZH[s]) return ENUM_ZH[s];
  if (ENUM_ZH[s.toLowerCase()]) return ENUM_ZH[s.toLowerCase()];
  if (s.toLowerCase().includes("conformal")) return "80% 校準區間";
  if (s.toLowerCase().includes("lockup")) return "解禁風險";
  return /^[a-z0-9_\s-]+$/i.test(s) ? fallback : s;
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
    // ignore quota errors
  }
}

function exportCsv(filename, records) {
  const headers = ["id", "market", "symbol", "checkpoint", "forecastDate", "endDate", "startPrice", "targetPrice", "expectedReturnPct", "status", "actualEndPrice", "absErrorPct", "directionHit"];
  const lines = [headers.join(",")];
  for (const r of records) {
    const g = r.grade || {};
    lines.push([
      r.id ?? "",
      r.market ?? "",
      r.symbol ?? "",
      r.checkpoint ?? "",
      r.forecastDate ?? "",
      r.endDate ?? "",
      r.startPrice ?? "",
      r.targetPrice ?? "",
      r.expectedReturnPct ?? "",
      r.status ?? "",
      g.actualEndPrice ?? "",
      g.absErrorPct ?? "",
      g.directionHit ?? "",
    ].map((v) => `"${String(v).replaceAll('"', '""')}"`).join(","));
  }
  const blob = new Blob([lines.join("\n")], { type: "text/csv;charset=utf-8;" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);
}

function buildPaperPnlChartHtml(gradedList, mkt, mktLabel, frictionCfg) {
  const valid = (gradedList || [])
    .filter((r) => r.startPrice > 0 && r.grade?.actualEndPrice != null && r.targetPrice != null)
    .slice()
    .sort((a, b) => String(a.endDate || "").localeCompare(String(b.endDate || "")));
  if (valid.length < 2) {
    return `<div class="muted" style="font-size:0.84rem;margin-top:8px">暫未有足夠已結算紀錄繪製累積 Paper P&amp;L 曲線（${mktLabel}）。</div>`;
  }

  const useNet = frictionCfg.netMode !== false;
  const rtBps = mkt === "HK" ? Number(frictionCfg.hkBps ?? 25) : mkt === "FX" ? Number(frictionCfg.fxBps ?? 35) : Number(frictionCfg.usBps ?? 10);
  const feePct = useNet ? rtBps / 100 : 0;

  const byDate = new Map();
  for (const r of valid) {
    const dtKey = String(r.endDate || r.forecastDate || "");
    if (!byDate.has(dtKey)) byDate.set(dtKey, []);
    byDate.get(dtKey).push(r);
  }
  const dates = Array.from(byDate.keys()).sort();
  let ensCum = 0;
  let bhCum = 0;
  let m10Cum = 0;
  let hasM10 = false;
  let peakEns = 0;
  let maxDd = 0;
  const stepEnsRets = [];
  const tradeRets = [];
  const pts = [{ label: "Start", ens: 0, bh: 0, m10: null }];

  for (const d of dates) {
    const grp = byDate.get(d);
    const ensRets = [];
    const bhRets = [];
    const m10Rets = [];
    for (const r of grp) {
      const sp = Number(r.startPrice);
      const ae = Number(r.grade.actualEndPrice);
      const tp = Number(r.targetPrice);
      const actRet = ((ae - sp) / sp) * 100;
      const predDir = tp >= sp ? 1 : -1;
      const tRet = predDir > 0 ? actRet - feePct : 0;
      bhRets.push(actRet);
      ensRets.push(tRet);
      if (predDir > 0) tradeRets.push(tRet);
      const m10p = r.models?.M10_geminiMacro?.targetPrice;
      if (m10p != null) {
        hasM10 = true;
        m10Rets.push(Number(m10p) >= sp ? actRet - feePct : 0);
      }
    }
    const avg = (arr) => (arr.length ? arr.reduce((a, b) => a + b, 0) / arr.length : 0);
    const stepE = avg(ensRets);
    stepEnsRets.push(stepE);
    ensCum += stepE;
    bhCum += avg(bhRets);
    if (m10Rets.length) m10Cum += avg(m10Rets);
    if (ensCum > peakEns) peakEns = ensCum;
    const dd = peakEns - ensCum;
    if (dd > maxDd) maxDd = dd;
    pts.push({ label: d.slice(5), ens: ensCum, bh: bhCum, m10: hasM10 ? m10Cum : null });
  }

  const meanR = stepEnsRets.length ? stepEnsRets.reduce((a, b) => a + b, 0) / stepEnsRets.length : 0;
  const stdR = stepEnsRets.length > 1
    ? Math.sqrt(stepEnsRets.reduce((a, b) => a + (b - meanR) ** 2, 0) / (stepEnsRets.length - 1))
    : 0;
  const sharpe = stdR > 0 ? (meanR / stdR) * Math.sqrt(Math.min(52, Math.max(12, stepEnsRets.length * 4))) : null;
  const wins = tradeRets.filter((x) => x > 0).length;
  const losses = tradeRets.filter((x) => x < 0).length;
  const winLossStr = losses > 0 ? `${(wins / losses).toFixed(2)}` : wins > 0 ? `${wins}:0` : "—";
  const avgHoldRet = tradeRets.length ? tradeRets.reduce((a, b) => a + b, 0) / tradeRets.length : 0;

  const allVals = pts.flatMap((p) => [p.ens, p.bh, p.m10 ?? 0]);
  const minV = Math.min(...allVals, -0.5);
  const maxV = Math.max(...allVals, 0.5);
  const span = Math.max(maxV - minV, 1);
  const W = 320;
  const H = 128;
  const padX = 10;
  const padY = 12;
  const xOf = (i) => padX + (i / Math.max(pts.length - 1, 1)) * (W - padX * 2);
  const yOf = (v) => padY + ((maxV - v) / span) * (H - padY * 2);
  const poly = (getter) =>
    pts
      .map((p, i) => {
        const v = getter(p);
        return v == null ? null : `${xOf(i).toFixed(1)},${yOf(v).toFixed(1)}`;
      })
      .filter(Boolean)
      .join(" ");

  const yZero = yOf(0).toFixed(1);
  const disc = valid.length < 30 ? `<div class="ai-recap-note">樣本數 n = ${valid.length}（&lt; 30），曲線僅供參考，唔構成統計優勢證明。</div>` : "";
  const frictionLabel = mkt === "HK" ? `印花稅/費用 ${rtBps} bps` : mkt === "FX" ? `銀行點差 ${rtBps} bps` : `滑點/佣金 ${rtBps} bps`;
  return `
    <div class="pnl-chart-wrap" aria-label="累積 Paper P&L 對比圖">
      <div class="ai-card-head" style="margin-bottom:6px">
        <strong style="font-size:0.88rem">累積 Paper P&amp;L vs Buy &amp; Hold (${mktLabel})</strong>
        <div class="section-head-actions">
          <button id="lrToggleNetBtn" type="button" class="chip-btn ${useNet ? "active" : ""}" style="padding:4px 10px;font-size:0.74rem">${useNet ? "扣成本 (Net)" : "未扣成本 (Gross)"}</button>
        </div>
      </div>
      <div class="kpi-grid" style="margin-bottom:8px">
        <div class="kpi-box"><div class="kpi-label">Sharpe (樣本估計)</div><div class="kpi-val kpi-val-sm tabular">${sharpe != null ? sharpe.toFixed(2) : "—"}</div></div>
        <div class="kpi-box"><div class="kpi-label">Max Drawdown</div><div class="kpi-val kpi-val-sm down tabular">-${maxDd.toFixed(2)}%</div></div>
        <div class="kpi-box"><div class="kpi-label">勝/負比率</div><div class="kpi-val kpi-val-sm tabular">${winLossStr}</div></div>
        <div class="kpi-box"><div class="kpi-label">平均每期回報</div><div class="kpi-val kpi-val-sm tabular ${avgHoldRet >= 0 ? "up" : "down"}">${avgHoldRet >= 0 ? "+" : ""}${avgHoldRet.toFixed(2)}%</div></div>
      </div>
      <svg viewBox="0 0 ${W} ${H}" width="100%" height="${H}" role="img" aria-label="累積模擬盈虧對比">
        <line x1="${padX}" y1="${yZero}" x2="${W - padX}" y2="${yZero}" stroke="rgba(255,255,255,0.16)" stroke-dasharray="3 3" />
        <polyline fill="none" stroke="#98989D" stroke-width="2" points="${poly((p) => p.bh)}" />
        <polyline fill="none" stroke="#30D158" stroke-width="2.4" points="${poly((p) => p.ens)}" />
        ${hasM10 ? `<polyline fill="none" stroke="#64D2FF" stroke-width="2" stroke-dasharray="4 3" points="${poly((p) => p.m10)}" />` : ""}
      </svg>
      <div class="pnl-legend tabular">
        <span><span class="pnl-dot" style="background:#30D158"></span>Model 合奏 (${ensCum >= 0 ? "+" : ""}${ensCum.toFixed(2)}%)</span>
        <span><span class="pnl-dot" style="background:#98989D"></span>Buy &amp; Hold 基準 (${bhCum >= 0 ? "+" : ""}${bhCum.toFixed(2)}%)</span>
        ${hasM10 ? `<span><span class="pnl-dot" style="background:#64D2FF"></span>M10 Shadow (${m10Cum >= 0 ? "+" : ""}${m10Cum.toFixed(2)}%)</span>` : ""}
      </div>
      <div class="ai-recap-note" style="margin-top:6px;display:flex;align-items:center;gap:8px;flex-wrap:wrap">
        <span>雙邊交易摩擦 (${frictionLabel})：</span>
        <input id="lrFrictionInput" type="number" min="0" max="200" step="1" value="${rtBps}" class="mod-input" style="width:76px;padding:4px 8px;min-height:36px" aria-label="交易成本 bps" />
        <span>bps</span>
      </div>
      ${disc}
    </div>
  `;
}

export function renderLearnView(host, ctx) {
  if (!host) return;
  const { marketsData, aiSummary, aiM10, aiLessons, aiVerification } = ctx || {};
  const saved = readJson(LS_LEARN_STATE, { market: "US", tab: "records", recFilter: "item", impTab: "overview" });
  const curMkt = ["US", "HK", "FX"].includes(saved.market) ? saved.market : "US";
  const curTab = ["records", "improve"].includes(saved.tab) ? saved.tab : "records";
  const curRecFilter = ["item", "daily", "horizon", "legacy"].includes(saved.recFilter) ? saved.recFilter : "item";
  const curImpTab = ["overview", "calibration", "challenger", "signals", "models"].includes(saved.impTab) ? saved.impTab : "overview";

  const pack = marketsData?.[curMkt] || {};
  const forecastData = pack.forecast || null;
  const recordsData = pack.records || { records: [] };
  const weightsData = pack.weights || {};
  const records = Array.isArray(recordsData.records) ? recordsData.records : [];
  const activeCount = records.filter((r) => r.status !== "graded").length;
  const gradedList = records.filter((r) => r.status === "graded");
  const gradedDaysCount = new Set(gradedList.map((r) => r.forecastDate).filter(Boolean)).size;

  // Build live preview price lookup (temporary preview only — NOT officially graded!)
  const liveMap = {};
  if (curMkt === "FX") {
    for (const p of forecastData?.list || []) {
      if (p.rate != null) liveMap[p.pair] = Number(p.rate);
    }
  } else {
    for (const t of forecastData?.tickers || []) {
      if (t.lastPrice != null) liveMap[t.symbol] = Number(t.lastPrice);
    }
  }

  const mktLabel = curMkt === "US" ? "美股" : curMkt === "HK" ? "港股" : "貨幣";

  let bodyHtml = "";
  if (curTab === "records") {
    let filtered = records;
    if (curRecFilter === "daily") {
      filtered = records.filter((r) => Number(r.holdDays) <= 5 || r.checkpoint === "5d");
    } else if (curRecFilter === "horizon") {
      filtered = records.filter((r) => Number(r.holdDays) >= 20 || ["20d", "21d", "40d", "60d"].includes(String(r.checkpoint)));
    } else if (curRecFilter === "legacy") {
      filtered = records.filter((r) => !r.market || String(r.forecastDate || "") < "2026-12-27");
    }

    const displayRows = filtered.slice(-60).reverse().map((r) => {
      const isGraded = r.status === "graded" && r.grade;
      const liveP = liveMap[r.symbol];
      const sp = Number(r.startPrice);
      const previewPct = !isGraded && liveP != null && sp > 0 ? ((liveP - sp) / sp) * 100 : null;
      const digits = curMkt === "FX" ? 4 : 2;
      return `
        <tr>
          <td><strong>${esc(r.symbol)}</strong><div class="muted" style="font-size:0.75rem">${esc(r.checkpoint || `${r.holdDays}d`)}</div></td>
          <td>${esc(r.forecastDate)}<div class="muted" style="font-size:0.75rem">→ ${esc(r.endDate)}</div></td>
          <td>${r.startPrice != null ? Number(r.startPrice).toFixed(digits) : "—"} → ${r.targetPrice != null ? Number(r.targetPrice).toFixed(digits) : "—"}</td>
          <td>${isGraded
            ? `<span class="badge good">已評分</span><div class="muted" style="font-size:0.75rem">實際 ${Number(r.grade.actualEndPrice).toFixed(digits)}</div>`
            : `<span class="badge warn">實況對照 · 未正式評分</span>${previewPct != null ? `<div class="${previewPct >= 0 ? "up" : "down"}" style="font-size:0.78rem">暫時 ${previewPct >= 0 ? "+" : ""}${previewPct.toFixed(2)}%</div>` : ""}`
          }</td>
          <td class="${isGraded ? (r.grade.directionHit ? "up" : "down") : "muted"}">
            ${isGraded ? `${r.grade.directionHit ? "命中" : "唔中"} (${r.grade.absErrorPct != null ? `${r.grade.absErrorPct}%` : "—"})` : "待到期"}
          </td>
        </tr>`;
    }).join("");

    bodyHtml = `
      <div class="kpi-grid" style="margin-bottom:12px">
        <div class="kpi-box"><div class="kpi-label">總鎖定紀錄 (${mktLabel})</div><div class="kpi-val kpi-val-sm">${records.length}</div></div>
        <div class="kpi-box"><div class="kpi-label">待評分（進行中）</div><div class="kpi-val kpi-val-sm warn">${activeCount}</div></div>
        <div class="kpi-box"><div class="kpi-label">已正式評分</div><div class="kpi-val kpi-val-sm good">${gradedList.length}</div></div>
        <div class="kpi-box"><div class="kpi-label">正式評分日數</div><div class="kpi-val kpi-val-sm">${gradedDaysCount} 日</div></div>
      </div>
      <div class="ledger-filters" style="margin-bottom:12px">
        <button class="chip-btn lr-filter ${curRecFilter === "item" ? "active" : ""}" data-rf="item" type="button">個股/貨幣</button>
        <button class="chip-btn lr-filter ${curRecFilter === "daily" ? "active" : ""}" data-rf="daily" type="button">每日學習</button>
        <button class="chip-btn lr-filter ${curRecFilter === "horizon" ? "active" : ""}" data-rf="horizon" type="button">固定 20/40/60d</button>
        <button class="chip-btn lr-filter ${curRecFilter === "legacy" ? "active" : ""}" data-rf="legacy" type="button">舊紀錄</button>
        <button id="lrExportCsv" class="chip-btn" type="button" style="margin-left:auto">匯出 CSV</button>
      </div>
      <div class="table-wrap">
        <table>
          <thead><tr><th>代號 / 期別</th><th>鎖定日 → 到期</th><th>起始 → 目標</th><th>狀態</th><th>誤差 / 方向</th></tr></thead>
          <tbody>${displayRows || `<tr><td colspan="5" class="muted">暫未有 ${mktLabel} 紀錄（唔會混入其他市場數據）</td></tr>`}</tbody>
        </table>
      </div>
      <div class="osc-note" style="margin-top:8px">紀錄為不可篡改（append-only）鎖定快照。進行中項目僅作「實況對照」，到期後先會正式計入評分及模型學習。</div>
    `;
  } else {
    // 改善 split into 5 compact 1-screen sub-tabs
    const subNav = `
      <div class="ledger-filters" style="margin-bottom:14px">
        <button class="chip-btn li-tab ${curImpTab === "overview" ? "active" : ""}" data-it="overview" type="button">總覽</button>
        <button class="chip-btn li-tab ${curImpTab === "calibration" ? "active" : ""}" data-it="calibration" type="button">校準</button>
        <button class="chip-btn li-tab ${curImpTab === "challenger" ? "active" : ""}" data-it="challenger" type="button">挑戰者</button>
        <button class="chip-btn li-tab ${curImpTab === "signals" ? "active" : ""}" data-it="signals" type="button">訊號檔案</button>
        <button class="chip-btn li-tab ${curImpTab === "models" ? "active" : ""}" data-it="models" type="button">模型</button>
      </div>`;

    let subBody = "";
    if (curImpTab === "overview") {
      const ensMae = weightsData.ensembleMaePct;
      const ensCov = weightsData.ensembleRangeCoveragePct;
      const baseMae = weightsData.baselineMaePct;
      const lessonsArr = Array.isArray(aiLessons?.lessons)
        ? aiLessons.lessons.filter((l) => !l.market || l.market === curMkt).slice(-4).reverse()
        : [];
      const lessonsHtml = lessonsArr.length
        ? `
          <div class="ai-card" style="margin-top:12px">
            <div class="ai-card-head">
              <div class="ai-card-title-row"><span class="ai-pill">AI 覆盤</span><h3 class="ai-card-title">最近自我學習教訓 (${mktLabel})</h3></div>
              <span class="ai-card-meta">${lessonsArr.length} 則</span>
            </div>
            <div class="ai-lesson-list">
              ${lessonsArr.map((l) => `<div class="ai-lesson-item"><strong>${esc(l.symbol)}</strong> · <span class="badge warn">${esc(formatEnumZh(l.bandHint, "區間校準提示"))}</span> ${esc(l.lesson)}</div>`).join("")}
            </div>
          </div>`
        : "";
      const verOk = aiVerification && aiVerification.auditStatus;
      const verMkt = verOk ? aiVerification.markets?.[curMkt] : null;
      const verifyHtml = verOk
        ? `
          <div class="ai-card" style="margin-top:12px">
            <div class="ai-card-head">
              <div class="ai-card-title-row">
                <span class="ai-pill">${aiVerification.auditStatus === "verified" ? "沙盒已核實" : "需留意"}</span>
                <h3 class="ai-card-title">沙盒數值核實 &amp; High/Low 校準</h3>
              </div>
              <span class="ai-card-meta tabular">n = ${aiVerification.totalGraded ?? 0}</span>
            </div>
            ${aiVerification.summary ? `<div style="font-size:0.84rem;line-height:1.48">${esc(aiVerification.summary)}</div>` : ""}
            ${aiVerification.bandHint ? `<div class="ai-recap-note">區間建議：${esc(aiVerification.bandHint)}</div>` : ""}
            ${verMkt?.rangeCoveragePct != null ? `<div class="ai-recap-note tabular">${mktLabel} Range Coverage：${esc(verMkt.rangeCoveragePct)}% · MAE：${esc(verMkt.maePct ?? "—")}%</div>` : ""}
          </div>`
        : "";
      subBody = `
        <div class="status-banner" style="margin-bottom:12px">
          樣本統計：<strong>${gradedList.length} 條 / ${gradedDaysCount} 個交易日</strong>${gradedDaysCount < 30 ? "（⚠️ 少於 30 個交易日，屬低證據 / 未校準狀態）" : "（已達 30 個交易日基準）"}。對比基準：「估唔變」零回報（Brier 基準 = 0.25）。
        </div>
        <div class="kpi-grid">
          <div class="kpi-box"><div class="kpi-label">合奏 MAE (${mktLabel})</div><div class="kpi-val kpi-val-sm">${ensMae != null ? `${ensMae}%` : "未有已結算證據"}</div></div>
          <div class="kpi-box"><div class="kpi-label">估唔變基準 MAE</div><div class="kpi-val kpi-val-sm">${baseMae != null ? `${baseMae}%` : "未有已結算證據"}</div></div>
          <div class="kpi-box"><div class="kpi-label">Range Coverage %</div><div class="kpi-val kpi-val-sm">${ensCov != null ? `${ensCov}%` : "未有已結算證據"}</div></div>
          <div class="kpi-box"><div class="kpi-label">已評分 / 交易日</div><div class="kpi-val kpi-val-sm">${gradedList.length} 條 / ${gradedDaysCount} 日</div></div>
        </div>
        ${buildPaperPnlChartHtml(gradedList, curMkt, mktLabel, saved)}
        ${verifyHtml}
        ${lessonsHtml}
      `;
    } else if (curImpTab === "calibration") {
      const items = curMkt === "FX" ? (forecastData?.list || []) : (forecastData?.tickers || []);
      const calRows = items.filter((x) => x.status === "ok").map((x) => {
        const c = x.calibration || {};
        return `
          <tr>
            <td><strong>${esc(x.symbol || x.pair)}</strong></td>
            <td>${c.predictedDailyVolPct != null ? `${c.predictedDailyVolPct}%` : "冇數據"}</td>
            <td>${c.realized20dDailyVolPct != null ? `${c.realized20dDailyVolPct}%` : "冇數據"}</td>
            <td>${c.pathDailyVolPct != null ? `${c.pathDailyVolPct}%` : "—"}</td>
            <td>${c.volRatio != null ? `${c.volRatio}x` : "—"}</td>
          </tr>`;
      }).join("");
      subBody = `
        <div class="osc-note" style="margin-bottom:10px">比較每日預測波動率與近 20 日實際波動率，確保預測路徑波幅貼近真實市況。</div>
        <div class="table-wrap">
          <table>
            <thead><tr><th>項目</th><th>預測日波動</th><th>實際 20 日波動</th><th>路徑波動</th><th>比例</th></tr></thead>
            <tbody>${calRows || `<tr><td colspan="5" class="muted">冇數據</td></tr>`}</tbody>
          </table>
        </div>`;
    } else if (curImpTab === "challenger") {
      const recap = aiSummary?.weeklyLearningRecap || null;
      const hasRecap = recap && (recap.summary || recap.headline);
      const bestBadges = Array.isArray(recap?.bestModels)
        ? recap.bestModels.map((m) => `<span class="badge good">較準：${esc(m)}</span>`).join("")
        : "";
      const worstBadges = Array.isArray(recap?.worstModels)
        ? recap.worstModels.map((m) => `<span class="badge danger">較弱：${esc(m)}</span>`).join("")
        : "";
      const recapHtml = hasRecap
        ? `
          <section class="ai-card" aria-label="AI 每週學習回顧">
            <div class="ai-card-head">
              <div class="ai-card-title-row">
                <span class="ai-pill">AI</span>
                <h3 class="ai-card-title">${esc(recap.headline || "每週學習回顧")}</h3>
              </div>
              <span class="ai-card-meta">${aiSummary?.generatedAt ? esc(new Date(aiSummary.generatedAt).toLocaleString("zh-HK", { hour12: false, month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" })) : ""}</span>
            </div>
            ${recap.summary ? `<div style="font-size:0.86rem;line-height:1.5">${esc(recap.summary)}</div>` : ""}
            ${recap.rangeCoverageNote ? `<div class="ai-recap-note">區間覆蓋：${esc(recap.rangeCoverageNote)}</div>` : ""}
            ${recap.m10VsEnsembleNote ? `<div class="ai-recap-note">M10 vs M1–M9：${esc(recap.m10VsEnsembleNote)}</div>` : ""}
            ${(bestBadges || worstBadges) ? `<div class="ai-recap-models">${bestBadges}${worstBadges}</div>` : ""}
            ${recap.rsChallengerNote ? `<div class="ai-recap-note">RS 挑戰者：${esc(recap.rsChallengerNote)}</div>` : ""}
          </section>`
        : "";
      if (curMkt === "FX") {
        subBody = `${recapHtml}<div class="muted">外匯市場已移除個股板塊相對強弱（RS）挑戰者，避免跨市場訊號污染。</div>`;
      } else {
        const items = (forecastData?.tickers || []).filter((x) => x.status === "ok");
        const chRows = items.map((t) => {
          const ch = t.signals?.rsChallenger || {};
          return `
            <tr>
              <td><strong>${esc(t.symbol)}</strong></td>
              <td><span class="badge warn">${esc(ch.modeLabel || "影子模式")}</span></td>
              <td>${ch.settledSamples ?? 0}/${ch.requiredSamples ?? 30}</td>
              <td>${ch.rs20dPct != null ? `${ch.rs20dPct >= 0 ? "+" : ""}${ch.rs20dPct}%` : "冇數據"}</td>
              <td>${ch.rs60dPct != null ? `${ch.rs60dPct >= 0 ? "+" : ""}${ch.rs60dPct}%` : "冇數據"}</td>
              <td>${ch.rs120dPct != null ? `${ch.rs120dPct >= 0 ? "+" : ""}${ch.rs120dPct}%` : "冇數據"}</td>
            </tr>`;
        }).join("");
        subBody = `
          ${recapHtml}
          <div class="status-banner" style="margin-bottom:10px">相對強弱（RS）挑戰者目前處於<strong>影子模式</strong>：需 ≥ 30 筆已結算樣本、跑贏 0 基準 ≥ 2% 及命中率 > 50%，先可獲最多 10% 權重。</div>
          <div class="table-wrap">
            <table>
              <thead><tr><th>股票</th><th>狀態</th><th>進度</th><th>20日 RS</th><th>60日 RS</th><th>120日 RS</th></tr></thead>
              <tbody>${chRows || `<tr><td colspan="6" class="muted">冇數據</td></tr>`}</tbody>
            </table>
          </div>`;
      }
    } else if (curImpTab === "signals") {
      subBody = `
        <div class="table-wrap">
          <table>
            <thead><tr><th>數據源 / 訊號</th><th>用途</th><th>是否計入模型</th></tr></thead>
            <tbody>
              <tr><td>yfinance 日線收市價 / 成交量</td><td>M1–M9 核心歷史與技術指標</td><td><span class="badge good">計入</span></td></tr>
              <tr><td>yfinance 期權鏈 (~1 個月 IV)</td><td>期權市場點睇 (±X% 隱含波幅)</td><td><span class="badge warn">僅供參考</span></td></tr>
              <tr><td>RS 相對強弱 (20/60/120日)</td><td>影子模式挑戰者追蹤</td><td><span class="badge warn">影子模式 (0%)</span></td></tr>
              <tr><td>M10_geminiMacro (Gemini)</td><td>獨立 AI 宏觀挑戰者</td><td><span class="badge warn">影子模式 (0%)</span></td></tr>
              <tr><td>持倉紀錄 (localStorage)</td><td>個人成本／盈虧／回本試算</td><td><span class="badge danger">絕對唔計入</span></td></tr>
              ${curMkt === "FX" ? `<tr><td>個股財報 / 期權 IV / 板塊 RS</td><td>已從貨幣引擎移除</td><td><span class="badge danger">已停用</span></td></tr>` : ""}
            </tbody>
          </table>
        </div>`;
    } else {
      const wMap = weightsData.globalWeights || {};
      const lb = weightsData.leaderboard || {};
      const m10Shadow = weightsData.shadowChallengers?.M10_geminiMacro || null;
      const m10LiveCount = Object.keys(aiM10?.markets?.[curMkt] || {}).length;
      const rows = Object.entries(wMap).map(([mk, w]) => {
        const s = lb[mk] || {};
        const rawH = s.rawHitRate ?? s.hitRate;
        const roleNote = mk === "M4_volStruct" ? "（僅波動）" : mk === "M9_monteCarlo" ? "（模擬）" : "";
        const brierStr = s.brierScore != null
          ? `${Number(s.brierScore).toFixed(4)} (n=${s.brierSampleSize ?? 0})`
          : `— (n=${s.brierSampleSize ?? 0})`;
        return `
          <tr>
            <td><strong>${esc(mk)}</strong><div class="muted" style="font-size:0.7rem">${roleNote}</div></td>
            <td>${(Number(w) * 100).toFixed(1)}%</td>
            <td>${s.sampleSize ?? 0}</td>
            <td>${s.maePct != null ? `${s.maePct}%` : "未有已結算證據"}</td>
            <td>${rawH != null ? `${(Number(rawH) * 100).toFixed(1)}%` : "未有已結算證據"}</td>
            <td>${s.shrunkScore != null ? `${(Number(s.shrunkScore) * 100).toFixed(1)}%` : "50.0%"}</td>
            <td class="tabular">${brierStr}</td>
            <td>${s.rangeCoveragePct != null ? `${s.rangeCoveragePct}%` : "未有已結算證據"}</td>
          </tr>`;
      }).join("");
      const m10Box = m10Shadow || m10LiveCount > 0
        ? `
          <div class="ai-m10-card">
            <div class="ai-card-head">
              <div class="ai-card-title-row">
                <span class="ai-pill">Shadow · 0% 權重</span>
                <strong style="font-size:0.9rem">M10_geminiMacro（獨立 AI 挑戰者）</strong>
              </div>
              <span class="ai-card-meta">n = ${m10Shadow?.sampleSize ?? 0} / ${m10Shadow?.requiredSamples ?? 30}</span>
            </div>
            <div class="kpi-grid">
              <div class="kpi-box"><div class="kpi-label">現行權重</div><div class="kpi-val kpi-val-sm">0.0%</div></div>
              <div class="kpi-box"><div class="kpi-label">MAE</div><div class="kpi-val kpi-val-sm">${m10Shadow?.maePct != null ? `${m10Shadow.maePct}%` : "未有已結算證據"}</div></div>
              <div class="kpi-box"><div class="kpi-label">命中率</div><div class="kpi-val kpi-val-sm">${m10Shadow?.hitRate != null ? `${(Number(m10Shadow.hitRate) * 100).toFixed(1)}%` : "未有已結算證據"}</div></div>
              <div class="kpi-box"><div class="kpi-label">Range Coverage</div><div class="kpi-val kpi-val-sm">${m10Shadow?.rangeCoveragePct != null ? `${m10Shadow.rangeCoveragePct}%` : "未有已結算證據"}</div></div>
            </div>
          </div>`
        : "";
      subBody = `
        <div class="osc-note" style="margin-bottom:8px">樣本：<strong>${gradedList.length} 條 / ${gradedDaysCount} 個交易日</strong>。Brier 僅由有記錄 <code>pUp</code> 嘅已結算樣本計算（對比零基準 0.25）；M4 僅評估波動、M9 屬分布模擬非獨立方向證據。</div>
        <div class="table-wrap">
          <table>
            <thead><tr><th>模型 (M1–M9)</th><th>權重</th><th>n</th><th>MAE</th><th>rawHit</th><th>shrunk</th><th>Brier (pUp)</th><th>Range Cov</th></tr></thead>
            <tbody>${rows || `<tr><td colspan="8" class="muted">未有已結算證據（暫無 ${mktLabel} 獨立權重檔）</td></tr>`}</tbody>
          </table>
        </div>
        ${m10Box}`;
    }
    const m10ShadowMeta = weightsData.shadowChallengers?.M10_geminiMacro || null;
    const m10Awaiting = aiM10?.status === "awaiting_gemini_key" || !aiM10 || Object.keys(aiM10?.markets?.[curMkt] || {}).length === 0;
    const m10StatusText = m10Awaiting && (m10ShadowMeta?.sampleSize ?? 0) === 0
      ? "等待設定 GEMINI_API_KEY"
      : `影子模式 · 權重 0.0% · 進度 ${m10ShadowMeta?.sampleSize ?? 0} / ${m10ShadowMeta?.requiredSamples ?? 30}`;

    const stockTickers = curMkt === "FX" ? [] : (forecastData?.tickers || []).filter((x) => x.status === "ok");
    const rsSample = stockTickers[0]?.signals?.rsChallenger || {};
    const rsSettled = rsSample.settledSamples ?? 0;
    const rsReq = rsSample.requiredSamples ?? 30;
    const optCount = stockTickers.filter((x) => x.signals?.options?.impliedMovePct != null).length;
    const optSummary = curMkt === "FX"
      ? "外匯無期權數據（已與股票隔離）"
      : optCount > 0
        ? `共 ${optCount} / ${stockTickers.length} 隻有 ~1 個月隱含波幅（僅供參考，唔計入模型）`
        : "無期權數據（港股／新股或暫無期權鏈）";

    const regimeKeys = Object.keys(weightsData.weightsByRegime || {});
    const regimeZhList = regimeKeys.map((k) => formatEnumZh(k, "")).filter(Boolean);
    const ensCovVal = weightsData.ensembleRangeCoveragePct;
    const targetCovPct = weightsData.targetCoverage != null ? Math.round(Number(weightsData.targetCoverage) * 100) : 80;
    const conformalStr = ensCovVal != null
      ? `目標 ${targetCovPct}% · 實測 ${ensCovVal}%（${gradedList.length} 條 / ${gradedDaysCount} 個交易日）`
      : `目標 ${targetCovPct}% · 區間未校準（暫無已結算區間覆蓋樣本）`;

    const otherModelsHtml = `
      <details class="other-models-accordion" style="margin-top:14px">
        <summary>
          <span>其他模型與影子測試（非 M1–M9）</span>
          <span class="badge info">獨立分層・0% 權重</span>
        </summary>
        <div class="other-models-grid">
          <div class="om-card">
            <div class="om-head">
              <strong>M10_geminiMacro（AI 宏觀新聞影子模型）</strong>
              <span class="badge warn">權重 0.0%</span>
            </div>
            <div class="om-body">${esc(m10StatusText)}。獨立追蹤，未滿 30 筆已結算並證明有效前絕唔混入 M1–M9 合奏。</div>
          </div>
          <div class="om-card">
            <div class="om-head">
              <strong>RS 影子挑戰者（相對強弱）</strong>
              <span class="badge warn">影子模式</span>
            </div>
            <div class="om-body">
              ${curMkt === "FX"
                ? "外匯市場已停用個股板塊相對強弱，避免跨市場污染。"
                : `進度 ${rsSettled} / ${rsReq} 筆 · ${gradedDaysCount} 個交易日。${rsSettled > 0 ? "與零基準比較中。" : "未有已結算證據（需 ≥ 30 筆且勝率 > 50% 先可解鎖最多 10% 權重）。"}`}
            </div>
          </div>
          <div class="om-card">
            <div class="om-head">
              <strong>期權市場點睇（~1 個月）</strong>
              <span class="badge info">唯讀參考</span>
            </div>
            <div class="om-body">${esc(optSummary)}。</div>
          </div>
          <div class="om-card">
            <div class="om-head">
              <strong>量化掃描工具（量化頁）</strong>
              <span class="badge info">獨立規則／模擬</span>
            </div>
            <div class="om-body">
              「7 條件嚴格掃描」（規則過濾器）、「入場風險蒙地卡羅」（10,000 次模擬）及「歷史相似形態」（波動／回撤參考）均屬獨立風險工具，唔係 M1–M9 方向投票。
            </div>
          </div>
          <div class="om-card">
            <div class="om-head">
              <strong>貨幣四因子模型（貨幣量化）</strong>
              <span class="badge info">與股票隔離</span>
            </div>
            <div class="om-body">貨幣市場獨立採用：息差、央行立場、購買力平價（PPP）及 COT 持倉分析，唔會混入股票 M1–M9 模型。</div>
          </div>
          <div class="om-card">
            <div class="om-head">
              <strong>市況偵測與 Conformal 區間</strong>
              <span class="badge ${ensCovVal != null ? "good" : "warn"}">${ensCovVal != null ? "已校準" : "區間未校準"}</span>
            </div>
            <div class="om-body">
              支援狀態：${regimeZhList.length ? esc(regimeZhList.join(" · ")) : "未有狀態資料"}（按歷史實現波動與趨勢因果分類）。${esc(conformalStr)}。
            </div>
          </div>
        </div>
      </details>
    `;
    bodyHtml = subNav + subBody + otherModelsHtml;
  }

  host.innerHTML = `
    <div class="panel">
      <div class="section-head" style="flex-wrap:wrap;gap:10px">
        <div class="segmented" role="tablist" aria-label="選擇市場">
          <button type="button" class="seg-btn l-mkt ${curMkt === "US" ? "active" : ""}" data-mkt="US">美股</button>
          <button type="button" class="seg-btn l-mkt ${curMkt === "HK" ? "active" : ""}" data-mkt="HK">港股</button>
          <button type="button" class="seg-btn l-mkt ${curMkt === "FX" ? "active" : ""}" data-mkt="FX">貨幣</button>
        </div>
        <div class="segmented" role="tablist" aria-label="學習分頁">
          <button type="button" class="seg-btn l-tab ${curTab === "records" ? "active" : ""}" data-tab="records">紀錄</button>
          <button type="button" class="seg-btn l-tab ${curTab === "improve" ? "active" : ""}" data-tab="improve">改善</button>
        </div>
      </div>
      <div style="margin-top:14px">${bodyHtml}</div>
    </div>
  `;

  const persistAndRender = (patch) => {
    const next = { ...saved, ...patch };
    writeJson(LS_LEARN_STATE, next);
    renderLearnView(host, ctx);
  };

  host.querySelectorAll(".l-mkt").forEach((b) => b.addEventListener("click", () => persistAndRender({ market: b.dataset.mkt })));
  host.querySelectorAll(".l-tab").forEach((b) => b.addEventListener("click", () => persistAndRender({ tab: b.dataset.tab })));
  host.querySelectorAll(".lr-filter").forEach((b) => b.addEventListener("click", () => persistAndRender({ recFilter: b.dataset.rf })));
  host.querySelectorAll(".li-tab").forEach((b) => b.addEventListener("click", () => persistAndRender({ impTab: b.dataset.it })));
  host.querySelector("#lrToggleNetBtn")?.addEventListener("click", () => persistAndRender({ netMode: saved.netMode === false }));
  host.querySelector("#lrFrictionInput")?.addEventListener("change", (e) => {
    const v = Math.max(0, Math.min(200, Number(e.target.value) || 0));
    if (curMkt === "HK") persistAndRender({ hkBps: v });
    else if (curMkt === "FX") persistAndRender({ fxBps: v });
    else persistAndRender({ usBps: v });
  });
  host.querySelector("#lrExportCsv")?.addEventListener("click", () => exportCsv(`records_${curMkt.toLowerCase()}.csv`, records));
}
