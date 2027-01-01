// Read-only Live Quote Overlay Client (v=20270102g)
// Fetches from Cloudflare Worker proxy ONLY; zero API keys in frontend.
// NEVER modifies locked forecasts/records or recomputes M1-M9 in browser.

const WORKER_BASE = "https://stock-pre.csrm25.workers.dev";
const REQUEST_TIMEOUT_MS = 6000;
const POLL_INTERVAL_MS = 60000;

async function fetchJsonWithTimeout(url) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), REQUEST_TIMEOUT_MS);
  try {
    const res = await fetch(url, { cache: "no-store", signal: ctrl.signal });
    if (!res.ok) return null;
    return await res.json();
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

export async function fetchLiveQuotes(symbols) {
  const list = Array.from(new Set((symbols || []).map((s) => String(s || "").trim().toUpperCase()).filter(Boolean)));
  if (!list.length) return {};
  const data = await fetchJsonWithTimeout(`${WORKER_BASE}/quote?symbols=${encodeURIComponent(list.join(","))}`);
  const out = {};
  for (const q of data?.quotes || []) {
    if (q && q.symbol && q.price != null && Number.isFinite(Number(q.price))) {
      out[String(q.symbol).toUpperCase()] = {
        price: Number(q.price),
        prevClose: q.prevClose != null ? Number(q.prevClose) : null,
        changePct: q.changePct != null ? Number(q.changePct) : null,
        delayStatus: q.delayStatus || "",
        source: q.source || "",
        asOf: q.asOf || data.updatedAt || null,
        marketState: q.marketState || "",
      };
    }
  }
  return out;
}

export async function fetchLiveFx(pairs) {
  const list = Array.from(new Set((pairs || []).map((p) => String(p || "").trim().toUpperCase()).filter(Boolean)));
  if (!list.length) return {};
  const data = await fetchJsonWithTimeout(`${WORKER_BASE}/fx?pairs=${encodeURIComponent(list.join(","))}`);
  const out = {};
  for (const q of data?.pairs || []) {
    if (q && q.symbol && q.price != null && Number.isFinite(Number(q.price))) {
      const key = String(q.symbol).toUpperCase().replaceAll("/", "");
      out[key] = {
        price: Number(q.price),
        prevClose: q.prevClose != null ? Number(q.prevClose) : null,
        changePct: q.changePct != null ? Number(q.changePct) : null,
        delayStatus: q.delayStatus || "delayed_fx",
        source: q.source || "",
        asOf: q.asOf || data.updatedAt || null,
      };
    }
  }
  return out;
}

export function getLiveBadgeMeta(quote) {
  if (!quote || quote.price == null) {
    return { label: "靜態收市價", cls: "static" };
  }
  if (quote.source === "finnhub" || quote.delayStatus === "realtime_us") {
    return { label: "即時", cls: "live" };
  }
  if (quote.delayStatus === "delayed_15m") {
    return { label: "延遲約 15m", cls: "delayed" };
  }
  if (quote.delayStatus === "delayed_fx") {
    return { label: "延遲匯率", cls: "fx" };
  }
  return { label: "靜態收市價", cls: "static" };
}

export function formatLiveTime(asOf) {
  if (!asOf) return "";
  try {
    return new Date(asOf).toLocaleString("zh-HK", {
      hour12: false,
      month: "numeric",
      day: "numeric",
      hour: "2-digit",
      minute: "2-digit",
    });
  } catch {
    return "";
  }
}

export function calcDistPct(livePrice, targetPrice) {
  const lp = Number(livePrice);
  const tp = Number(targetPrice);
  if (!Number.isFinite(lp) || !Number.isFinite(tp) || lp <= 0) return null;
  return ((tp - lp) / lp) * 100;
}

export function startLivePolling(onTick) {
  let timer = null;
  let stopped = false;

  const stop = () => {
    if (timer != null) {
      clearInterval(timer);
      timer = null;
    }
  };

  const runTick = () => {
    if (stopped || document.visibilityState !== "visible") return;
    Promise.resolve(onTick()).catch(() => { /* silent fallback */ });
  };

  const start = () => {
    if (stopped || timer != null || document.visibilityState !== "visible") return;
    timer = setInterval(runTick, POLL_INTERVAL_MS);
  };

  const onVis = () => {
    if (document.visibilityState === "visible") {
      runTick();
      start();
    } else {
      stop();
    }
  };

  document.addEventListener("visibilitychange", onVis);
  runTick();
  start();

  return () => {
    stopped = true;
    stop();
    document.removeEventListener("visibilitychange", onVis);
  };
}
