// Zero-dependency Apple Liquid Glass optics module (Web approximation).
// Does NOT use SVG displacement inside backdrop-filter (silently fails on iPhone WebKit).
// Drives pointer/touch-following specular sheen (--lg-gx, --lg-gy) identically across
// Safari, iPhone/iPad WebKit, and Chromium, paired with CSS multi-layer Fresnel edge light.

function bindSpecularSheen(el) {
  if (!el || el.dataset.lgSheenBound === "1") return;
  el.dataset.lgSheenBound = "1";

  let rafPending = false;
  let nextX = 28;
  let nextY = 18;

  const flush = () => {
    rafPending = false;
    el.style.setProperty("--lg-gx", `${nextX.toFixed(1)}%`);
    el.style.setProperty("--lg-gy", `${nextY.toFixed(1)}%`);
  };

  const schedule = (x, y) => {
    nextX = x;
    nextY = y;
    if (!rafPending) {
      rafPending = true;
      window.requestAnimationFrame(flush);
    }
  };

  const update = (e) => {
    const rect = el.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return;
    const x = Math.max(0, Math.min(100, ((e.clientX - rect.left) / rect.width) * 100));
    const y = Math.max(0, Math.min(100, ((e.clientY - rect.top) / rect.height) * 100));
    schedule(x, y);
  };

  const onDown = (e) => {
    el.style.setProperty("--lg-bloom", "1.18");
    update(e);
  };

  const reset = () => {
    el.style.setProperty("--lg-bloom", "0.88");
    schedule(28, 18);
  };

  el.addEventListener("pointermove", update, { passive: true });
  el.addEventListener("pointerdown", onDown, { passive: true });
  el.addEventListener("pointerup", reset, { passive: true });
  el.addEventListener("pointercancel", reset, { passive: true });
  el.addEventListener("pointerleave", reset, { passive: true });
}

export function attachLiquidGlass(el) {
  if (!el || el.dataset.lgAttached === "1") return () => {};
  el.dataset.lgAttached = "1";
  bindSpecularSheen(el);
  return () => {};
}

export function initLiquidGlass(selector = "[data-liquid-glass]") {
  const els = document.querySelectorAll(selector);
  const cleanups = [];
  for (let i = 0; i < els.length; i += 1) {
    cleanups.push(attachLiquidGlass(els[i]));
  }
  return () => cleanups.forEach((fn) => fn());
}
