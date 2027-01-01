// Private On-Device Holdings Module (localStorage ONLY)
// ZERO pre-loaded user holdings. Never uploaded. Never fed into predictions or learning.

const LS_HOLDINGS_STOCKS = "sf_holdings_stocks_v2";
const LS_HOLDINGS_FX = "sf_holdings_fx_v2";
const LS_GROUP_LABELS = "sf_holdings_labels_v2";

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
    // ignore quota errors
  }
}

export function normalizeHkSymbol(raw) {
  const s = String(raw || "").trim().toUpperCase();
  if (/^\d{1,5}$/.test(s)) {
    return `${s.padStart(4, "0")}.HK`;
  }
  if (/^\d{1,5}\.HK$/.test(s)) {
    const num = s.split(".")[0].padStart(4, "0");
    return `${num}.HK`;
  }
  return s;
}

export function getHoldingSymbolsSet() {
  const stocks = readJson(LS_HOLDINGS_STOCKS, []);
  const set = new Set();
  for (const lot of stocks) {
    if (lot?.symbol) set.add(String(lot.symbol).toUpperCase());
  }
  return set;
}

export function getHoldingFxSet() {
  const fx = readJson(LS_HOLDINGS_FX, []);
  const set = new Set();
  for (const lot of fx) {
    if (lot?.pair) set.add(String(lot.pair).toUpperCase());
  }
  return set;
}

function fmtMoney(n, currency = "USD") {
  if (n == null || Number.isNaN(Number(n))) return "冇數據";
  const v = Number(n);
  const sym = currency === "HKD" ? "HK$" : "$";
  return `${sym}${v.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

export function renderHoldingsView(host, ctx) {
  if (!host) return;
  const { usData, hkData, fxData, onAutoAddWatchlist } = ctx || {};

  const labels = readJson(LS_GROUP_LABELS, { stocks: "股票持倉", fx: "外幣持倉" });
  const stockLots = readJson(LS_HOLDINGS_STOCKS, []);
  const fxLots = readJson(LS_HOLDINGS_FX, []);

  // Build price lookup maps (strictly read-only from public forecast JSON)
  const priceMap = {};
  const addTickerMap = (data, mkt) => {
    for (const t of data?.tickers || []) {
      if (t.status === "ok" && t.lastPrice != null) {
        priceMap[t.symbol.toUpperCase()] = {
          price: Number(t.lastPrice),
          currency: t.currency || (mkt === "HK" ? "HKD" : "USD"),
          expectedReturnPct: t.expectedReturnPct != null ? Number(t.expectedReturnPct) : null,
          confidence: t.confidence != null ? Number(t.confidence) : null,
          lastCloseDate: t.lastCloseDate || "—",
          market: mkt,
        };
      }
    }
  };
  addTickerMap(usData, "US");
  addTickerMap(hkData, "HK");

  const usdToHkd = Number(fxData?.pairs?.["USD/HKD"]?.rate) || 7.78;
  const fxMap = {};
  for (const p of fxData?.list || []) {
    if (p.status === "ok" && p.rate != null) {
      fxMap[p.pair.toUpperCase()] = {
        rate: Number(p.rate),
        unit: Number(p.unit || 1),
        lastCloseDate: p.lastCloseDate || "—",
        expectedReturnPct: p.expectedReturnPct != null ? Number(p.expectedReturnPct) : null,
      };
    }
  }

  // Group stock lots by symbol (auto-calculate avg cost across multiple lots)
  const groupedStocks = {};
  for (let i = 0; i < stockLots.length; i++) {
    const lot = stockLots[i];
    const sym = String(lot.symbol || "").toUpperCase();
    if (!sym) continue;
    if (!groupedStocks[sym]) {
      groupedStocks[sym] = { symbol: sym, market: sym.endsWith(".HK") ? "HK" : "US", lots: [], totalShares: 0, totalCost: 0 };
    }
    const sh = Number(lot.shares) || 0;
    const bp = Number(lot.buyPrice) || 0;
    groupedStocks[sym].lots.push({ ...lot, _idx: i });
    groupedStocks[sym].totalShares += sh;
    groupedStocks[sym].totalCost += sh * bp;
  }

  let stockCostHkd = 0;
  let stockValHkd = 0;
  const holdingStats = [];

  for (const g of Object.values(groupedStocks)) {
    const info = priceMap[g.symbol] || null;
    const avgCost = g.totalShares > 0 ? g.totalCost / g.totalShares : 0;
    const curPrice = info?.price ?? null;
    const val = curPrice != null ? curPrice * g.totalShares : null;
    const pnl = val != null ? val - g.totalCost : null;
    const pnlPct = pnl != null && g.totalCost > 0 ? (pnl / g.totalCost) * 100 : null;
    const fxMult = g.market === "HK" ? 1 : usdToHkd;
    stockCostHkd += g.totalCost * fxMult;
    if (val != null) stockValHkd += val * fxMult;
    holdingStats.push({
      label: g.symbol,
      type: "stock",
      market: g.market,
      costHkd: g.totalCost * fxMult,
      valHkd: val != null ? val * fxMult : g.totalCost * fxMult,
      pnlPct,
      avgCost,
      curPrice,
      expectedReturnPct: info?.expectedReturnPct ?? null,
      confidence: info?.confidence ?? null,
      breakevenGainPct: curPrice != null && curPrice > 0 && curPrice < avgCost ? ((avgCost / curPrice) - 1) * 100 : 0,
    });
  }

  let fxCostHkd = 0;
  let fxValHkd = 0;
  for (let i = 0; i < fxLots.length; i++) {
    const lot = fxLots[i];
    const pair = String(lot.pair || "").toUpperCase();
    const amt = Number(lot.amount) || 0;
    const buyR = Number(lot.buyRate) || 0;
    const info = fxMap[pair] || null;
    const unit = info?.unit || (pair.startsWith("JPY") ? 100 : 1);
    const effAmt = amt / unit;
    const cost = effAmt * buyR;
    const curR = info?.rate ?? null;
    const val = curR != null ? effAmt * curR : null;
    const pnl = val != null ? val - cost : null;
    const pnlPct = pnl != null && cost > 0 ? (pnl / cost) * 100 : null;
    fxCostHkd += cost;
    if (val != null) fxValHkd += val;
    holdingStats.push({
      label: pair,
      type: "fx",
      costHkd: cost,
      valHkd: val != null ? val : cost,
      pnlPct,
      expectedReturnPct: info?.expectedReturnPct ?? null,
      breakevenGainPct: curR != null && curR > 0 && curR < buyR ? ((buyR / curR) - 1) * 100 : 0,
    });
  }

  const totalCostHkd = stockCostHkd + fxCostHkd;
  const totalValHkd = stockValHkd + fxValHkd;
  const totalPnlHkd = totalValHkd - totalCostHkd;
  const totalPnlPct = totalCostHkd > 0 ? (totalPnlHkd / totalCostHkd) * 100 : 0;

  // Summary analysis (deepest drawdown, largest weight, breakeven %, honest scenario)
  const sortedByPnl = holdingStats.filter((h) => h.pnlPct != null).sort((a, b) => a.pnlPct - b.pnlPct);
  const deepest = sortedByPnl[0] || null;
  const largest = holdingStats.slice().sort((a, b) => b.valHkd - a.valHkd)[0] || null;
  const largestWeightPct = largest && totalValHkd > 0 ? (largest.valHkd / totalValHkd) * 100 : null;
  const hasStrongSignal = deepest && deepest.confidence != null && deepest.confidence >= 55 && deepest.expectedReturnPct != null;

  const stockRowsHtml = Object.values(groupedStocks)
    .map((g) => {
      const info = priceMap[g.symbol];
      const cur = g.market === "HK" ? "HKD" : "USD";
      const avgCost = g.totalShares > 0 ? g.totalCost / g.totalShares : 0;
      const val = info ? info.price * g.totalShares : null;
      const pnl = val != null ? val - g.totalCost : null;
      const pnlPct = pnl != null && g.totalCost > 0 ? (pnl / g.totalCost) * 100 : null;
      const lotList = g.lots
        .map(
          (l) => `<div class="lot-chip">
            ${esc(l.shares)} 股 @ ${esc(l.buyPrice)} ${l.buyDate ? `(${esc(l.buyDate)})` : ""}
            ${l.targetExit ? `· 目標 ${esc(l.targetExit)}` : ""}
            ${l.note ? `· ${esc(l.note)}` : ""}
            <button type="button" class="chip-btn h-del-stock" data-idx="${l._idx}" style="margin-left:6px;padding:2px 8px;font-size:0.72rem">刪</button>
          </div>`
        )
        .join("");
      return `
        <tr>
          <td><strong>${esc(g.symbol)}</strong><div class="muted" style="font-size:0.78rem">${g.market === "HK" ? "港股 HKD" : "美股 USD"} · 共 ${g.lots.length} 筆</div>${lotList}</td>
          <td>${g.totalShares.toLocaleString("en-US", { maximumFractionDigits: 4 })}</td>
          <td>${fmtMoney(avgCost, cur)}</td>
          <td>${info ? `${fmtMoney(info.price, cur)}<div class="muted" style="font-size:0.75rem">收市 ${esc(info.lastCloseDate)}</div>` : `<span class="badge warn">冇數據</span>`}</td>
          <td class="${pnl != null ? (pnl >= 0 ? "up" : "down") : "muted"}">
            ${pnl != null ? `${pnl >= 0 ? "+" : ""}${fmtMoney(pnl, cur)}<div>(${pnlPct >= 0 ? "+" : ""}${pnlPct.toFixed(2)}%)</div>` : "冇數據"}
          </td>
        </tr>`;
    })
    .join("");

  const fxRowsHtml = fxLots
    .map((lot, i) => {
      const pair = String(lot.pair || "").toUpperCase();
      const info = fxMap[pair];
      const unit = info?.unit || (pair.startsWith("JPY") ? 100 : 1);
      const effAmt = (Number(lot.amount) || 0) / unit;
      const cost = effAmt * (Number(lot.buyRate) || 0);
      const val = info ? effAmt * info.rate : null;
      const pnl = val != null ? val - cost : null;
      const pnlPct = pnl != null && cost > 0 ? (pnl / cost) * 100 : null;
      return `
        <tr>
          <td><strong>${esc(pair)}</strong><div class="muted" style="font-size:0.78rem">${lot.buyDate ? esc(lot.buyDate) : ""} ${lot.note ? `· ${esc(lot.note)}` : ""}</div></td>
          <td>${Number(lot.amount || 0).toLocaleString("en-US")}</td>
          <td>${Number(lot.buyRate || 0).toFixed(4)}</td>
          <td>${info ? `${info.rate.toFixed(4)}<div class="muted" style="font-size:0.75rem">中間價（參考）· ${esc(info.lastCloseDate)}</div>` : `<span class="badge warn">冇數據</span>`}</td>
          <td class="${pnl != null ? (pnl >= 0 ? "up" : "down") : "muted"}">
            ${pnl != null ? `${pnl >= 0 ? "+" : ""}HK$${pnl.toFixed(2)}<div>(${pnlPct >= 0 ? "+" : ""}${pnlPct.toFixed(2)}%)</div>` : "冇數據"}
            ${lot.targetRate ? `<div class="muted" style="font-size:0.75rem">目標 ${Number(lot.targetRate).toFixed(4)}</div>` : ""}
          </td>
          <td><button type="button" class="chip-btn h-del-fx" data-idx="${i}">刪</button></td>
        </tr>`;
    })
    .join("");

  host.innerHTML = `
    <div class="status-banner privacy-banner" style="margin-bottom:14px">
      🔒 <strong>私隱聲明：</strong>本機保存，唔會上傳；如需跨裝置私密同步請接 Supabase / Cloudflare D1 登入。持倉紀錄<strong>絕對唔會</strong>輸入預測模型或學習系統。
    </div>

    <div class="panel">
      <div class="section-head" style="flex-wrap:wrap;gap:8px">
        <h2 class="panel-title" style="margin:0">組合總覽（折合港元參考）</h2>
        <div class="section-head-actions">
          <button id="hExportJsonBtn" class="chip-btn" type="button" style="min-height:44px">匯出備份 (JSON)</button>
          <button id="hImportJsonBtn" class="chip-btn" type="button" style="min-height:44px">匯入還原 (JSON)</button>
          <input id="hImportFileInput" type="file" accept="application/json,.json" class="hidden" aria-label="選擇持倉備份檔案" />
        </div>
      </div>
      <div class="kpi-grid">
        <div class="kpi-box"><div class="kpi-label">總成本 (HKD)</div><div class="kpi-val kpi-val-sm">${fmtMoney(totalCostHkd, "HKD")}</div></div>
        <div class="kpi-box"><div class="kpi-label">參考市值 (HKD)</div><div class="kpi-val kpi-val-sm">${fmtMoney(totalValHkd, "HKD")}</div></div>
        <div class="kpi-box"><div class="kpi-label">總盈虧 (HKD)</div><div class="kpi-val kpi-val-sm ${totalPnlHkd >= 0 ? "up" : "down"}">${totalPnlHkd >= 0 ? "+" : ""}${fmtMoney(totalPnlHkd, "HKD")} (${totalPnlPct >= 0 ? "+" : ""}${totalPnlPct.toFixed(2)}%)</div></div>
        <div class="kpi-box"><div class="kpi-label">最大倉位佔比</div><div class="kpi-val kpi-val-sm">${largest ? `${esc(largest.label)} ${largestWeightPct.toFixed(1)}%` : "—"}</div></div>
      </div>
      <div class="osc-note" style="margin-top:10px">
        ${deepest && deepest.pnlPct < 0
          ? `最深回撤：<strong>${esc(deepest.label)}</strong>（${deepest.pnlPct.toFixed(2)}%，需反彈 <strong>+${deepest.breakevenGainPct.toFixed(2)}%</strong> 先回本）。情景參考：${hasStrongSignal ? `現有模型預期 ${deepest.expectedReturnPct >= 0 ? "+" : ""}${deepest.expectedReturnPct.toFixed(2)}%（信心 ${deepest.confidence.toFixed(0)}%）` : "計唔到／唔好俾假希望（訊號偏弱或信心不足）"}`
          : holdingStats.length
            ? "目前所有已報價持倉均高於或等於平均成本。"
            : "尚未加入任何持倉。下方加入後會自動計算平均成本、回撤同回本幅度。"}
      </div>
    </div>

    <div class="panel">
      <div class="section-head">
        <h2>${esc(labels.stocks)}</h2>
        <button id="renameStocksGroupBtn" class="chip-btn" type="button">改組名</button>
      </div>
      <div class="mod-grid" style="margin-bottom:10px">
        <input id="hsSym" class="mod-input" placeholder="代號（AAPL 或 0700 / 700）" />
        <input id="hsPrice" class="mod-input" type="number" step="0.0001" placeholder="買入價" />
        <input id="hsShares" class="mod-input" type="number" step="0.0001" placeholder="股數" />
        <input id="hsDate" class="mod-input" type="date" />
        <input id="hsTarget" class="mod-input" type="number" step="0.01" placeholder="計劃離場／回本價（可選）" />
        <input id="hsNote" class="mod-input" placeholder="備註（如 20 合 1 / 轉代號）" />
      </div>
      <button id="hsAddBtn" class="chip-btn" type="button" style="margin-bottom:12px">＋ 加入股票持倉</button>
      <div class="muted" style="font-size:0.85rem;margin-bottom:8px">小計：成本 HK$${stockCostHkd.toFixed(2)} · 參考市值 HK$${stockValHkd.toFixed(2)}（USD 按 ${usdToHkd.toFixed(4)} 參考折算）</div>
      <div class="table-wrap">
        <table>
          <thead><tr><th>代號 / 分批明細</th><th>股數</th><th>平均成本</th><th>現價（收市）</th><th>盈虧</th></tr></thead>
          <tbody>${stockRowsHtml || `<tr><td colspan="5" class="muted">暫未有股票持倉（完全本機儲存）</td></tr>`}</tbody>
        </table>
      </div>
    </div>

    <div class="panel">
      <div class="section-head">
        <h2>${esc(labels.fx)}</h2>
        <button id="renameFxGroupBtn" class="chip-btn" type="button">改組名</button>
      </div>
      <div class="osc-note" style="margin-bottom:10px">匯率提示：<strong>銀行賣出價</strong>先係真正可兌現價錢；下表用 yfinance <strong>中間價（參考）</strong>估算。</div>
      <div class="mod-grid" style="margin-bottom:10px">
        <select id="hfPair" class="mod-input">
          <option value="NZD/HKD">NZD/HKD 紐元</option>
          <option value="USD/HKD">USD/HKD 美元</option>
          <option value="GBP/HKD">GBP/HKD 英鎊</option>
          <option value="EUR/HKD">EUR/HKD 歐元</option>
          <option value="JPY/HKD">JPY/HKD 日圓(每100)</option>
          <option value="AUD/HKD">AUD/HKD 澳元</option>
          <option value="CNY/HKD">CNY/HKD 人民幣</option>
        </select>
        <input id="hfAmt" class="mod-input" type="number" step="0.01" placeholder="外幣金額（JPY 填總日圓）" />
        <input id="hfBuy" class="mod-input" type="number" step="0.0001" placeholder="買入匯率（銀行賣出價）" />
        <input id="hfDate" class="mod-input" type="date" />
        <input id="hfTarget" class="mod-input" type="number" step="0.0001" placeholder="目標匯率（可選）" />
        <input id="hfNote" class="mod-input" placeholder="備註（可選）" />
      </div>
      <button id="hfAddBtn" class="chip-btn" type="button" style="margin-bottom:12px">＋ 加入外幣持倉</button>
      <div class="muted" style="font-size:0.85rem;margin-bottom:8px">小計：成本 HK$${fxCostHkd.toFixed(2)} · 中間價參考市值 HK$${fxValHkd.toFixed(2)}</div>
      <div class="table-wrap">
        <table>
          <thead><tr><th>貨幣對</th><th>金額</th><th>買入價</th><th>參考中間價</th><th>盈虧</th><th></th></tr></thead>
          <tbody>${fxRowsHtml || `<tr><td colspan="6" class="muted">暫未有外幣持倉（完全本機儲存）</td></tr>`}</tbody>
        </table>
      </div>
    </div>
  `;

  host.querySelector("#renameStocksGroupBtn")?.addEventListener("click", () => {
    const next = prompt("輸入股票群組名稱：", labels.stocks);
    if (next && next.trim()) {
      labels.stocks = next.trim();
      writeJson(LS_GROUP_LABELS, labels);
      renderHoldingsView(host, ctx);
    }
  });
  host.querySelector("#renameFxGroupBtn")?.addEventListener("click", () => {
    const next = prompt("輸入外幣群組名稱：", labels.fx);
    if (next && next.trim()) {
      labels.fx = next.trim();
      writeJson(LS_GROUP_LABELS, labels);
      renderHoldingsView(host, ctx);
    }
  });

  host.querySelector("#hsAddBtn")?.addEventListener("click", () => {
    const rawSym = host.querySelector("#hsSym")?.value || "";
    const sym = normalizeHkSymbol(rawSym);
    const buyPrice = Number(host.querySelector("#hsPrice")?.value);
    const shares = Number(host.querySelector("#hsShares")?.value);
    if (!sym || !(buyPrice > 0) || !(shares > 0)) {
      alert("請輸入有效代號、買入價及股數。");
      return;
    }
    const next = [
      ...stockLots,
      {
        symbol: sym,
        buyPrice,
        shares,
        buyDate: host.querySelector("#hsDate")?.value || "",
        targetExit: host.querySelector("#hsTarget")?.value || "",
        note: (host.querySelector("#hsNote")?.value || "").trim(),
      },
    ];
    writeJson(LS_HOLDINGS_STOCKS, next);
    if (typeof onAutoAddWatchlist === "function") {
      onAutoAddWatchlist(sym.endsWith(".HK") ? "HK" : "US", sym);
    }
    renderHoldingsView(host, ctx);
  });

  host.querySelectorAll(".h-del-stock").forEach((b) =>
    b.addEventListener("click", () => {
      const idx = Number(b.dataset.idx);
      const next = stockLots.filter((_, i) => i !== idx);
      writeJson(LS_HOLDINGS_STOCKS, next);
      // Note: deleting a holding does NOT auto-delete from watchlist per spec.
      renderHoldingsView(host, ctx);
    })
  );

  host.querySelector("#hfAddBtn")?.addEventListener("click", () => {
    const pair = String(host.querySelector("#hfPair")?.value || "").toUpperCase();
    const amount = Number(host.querySelector("#hfAmt")?.value);
    const buyRate = Number(host.querySelector("#hfBuy")?.value);
    if (!pair || !(amount > 0) || !(buyRate > 0)) {
      alert("請輸入有效貨幣對、金額及買入匯率。");
      return;
    }
    const next = [
      ...fxLots,
      {
        pair,
        amount,
        buyRate,
        buyDate: host.querySelector("#hfDate")?.value || "",
        targetRate: host.querySelector("#hfTarget")?.value || "",
        note: (host.querySelector("#hfNote")?.value || "").trim(),
      },
    ];
    writeJson(LS_HOLDINGS_FX, next);
    if (typeof onAutoAddWatchlist === "function") {
      onAutoAddWatchlist("FX", pair);
    }
    renderHoldingsView(host, ctx);
  });

  host.querySelector("#hExportJsonBtn")?.addEventListener("click", () => {
    const backup = {
      schema: "stock-forecast-holdings-v2",
      exportedAt: new Date().toISOString(),
      labels,
      stocks: stockLots,
      fx: fxLots,
    };
    const blob = new Blob([JSON.stringify(backup, null, 2)], { type: "application/json;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `stock-forecast-holdings-${new Date().toISOString().slice(0, 10)}.json`;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
  });

  const fileInput = host.querySelector("#hImportFileInput");
  host.querySelector("#hImportJsonBtn")?.addEventListener("click", () => fileInput?.click());
  fileInput?.addEventListener("change", async (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    try {
      const parsed = JSON.parse(await file.text());
      if (!parsed || !Array.isArray(parsed.stocks) || !Array.isArray(parsed.fx)) {
        alert("備份檔案格式唔正確（需要 stocks 同 fx 陣列）。");
        return;
      }
      if (!confirm(`確定還原 ${parsed.stocks.length} 筆股票持倉及 ${parsed.fx.length} 筆外幣持倉？（會覆蓋本機現有持倉紀錄）`)) {
        return;
      }
      writeJson(LS_HOLDINGS_STOCKS, parsed.stocks);
      writeJson(LS_HOLDINGS_FX, parsed.fx);
      if (parsed.labels && typeof parsed.labels === "object") {
        writeJson(LS_GROUP_LABELS, {
          stocks: String(parsed.labels.stocks || "股票持倉"),
          fx: String(parsed.labels.fx || "外幣持倉"),
        });
      }
      renderHoldingsView(host, ctx);
    } catch {
      alert("讀取 JSON 備份失敗，請確認檔案未損毀。");
    } finally {
      fileInput.value = "";
    }
  });

  host.querySelectorAll(".h-del-fx").forEach((b) =>
    b.addEventListener("click", () => {
      const idx = Number(b.dataset.idx);
      const next = fxLots.filter((_, i) => i !== idx);
      writeJson(LS_HOLDINGS_FX, next);
      renderHoldingsView(host, ctx);
    })
  );
}
