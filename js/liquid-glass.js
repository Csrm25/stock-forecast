// Zero-dependency Apple Liquid Glass optics module.
// - Pointer/touch-following specular sheen (--lg-gx, --lg-gy) on all browsers.
// - Progressive real refraction via inline SVG <filter color-interpolation-filters="sRGB">
//   + offscreen <canvas> rounded-rect SDF displacement map on Chromium ONLY,
//   feature-detected in JS (never @supports) and rebuilt ONLY via ResizeObserver.

const SVG_NS = "http://www.w3.org/2000/svg";
let svgDefsHost = null;
let svgFilterSupported = null;
let filterSeq = 0;

function detectBackdropUrlSupport() {
  if (svgFilterSupported !== null) return svgFilterSupported;
  if (typeof window === "undefined" || typeof document === "undefined") {
    svgFilterSupported = false;
    return false;
  }
  const probe = document.createElement("div");
  probe.style.cssText = "position:fixed;left:-9999px;width:1px;height:1px;pointer-events:none;";
  try {
    probe.style.backdropFilter = "url(#__lg_probe__)";
    const applied = String(probe.style.backdropFilter || "").includes("url(");
    const ua = navigator.userAgent || "";
    const isIOSWebKit = /iP(hone|ad|od)/.test(ua) || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
    const isChromium = !isIOSWebKit && /Chrome\/|Chromium\/|Edg\//.test(ua) && !/Version\/[\d.]+\s+Safari\//.test(ua);
    // Safari/WebKit accepts the syntax partially or breaks rendering; restrict SVG url() refraction to Chromium.
    svgFilterSupported = Boolean(applied && isChromium);
  } catch {
    svgFilterSupported = false;
  }
  return svgFilterSupported;
}

function ensureSvgDefs() {
  if (svgDefsHost) return svgDefsHost;
  const svg = document.createElementNS(SVG_NS, "svg");
  svg.setAttribute("aria-hidden", "true");
  svg.setAttribute("width", "0");
  svg.setAttribute("height", "0");
  svg.style.cssText = "position:fixed;width:0;height:0;overflow:hidden;pointer-events:none;";
  const defs = document.createElementNS(SVG_NS, "defs");
  svg.appendChild(defs);
  document.body.appendChild(svg);
  svgDefsHost = defs;
  return defs;
}

// Signed distance field for a rounded rectangle centered at (0,0)
function sdRoundedRect(px, py, hw, hh, r) {
  const qx = Math.abs(px) - hw + r;
  const qy = Math.abs(py) - hh + r;
  const ox = Math.max(qx, 0);
  const oy = Math.max(qy, 0);
  return Math.hypot(ox, oy) + Math.min(Math.max(qx, qy), 0) - r;
}

// Generate a rounded-rect SDF normal displacement map on an offscreen canvas.
// Center is strictly neutral (128, 128) so text over glass stays razor sharp.
// Outward lens normal ramps smoothly along the outer bezel rim.
function buildDisplacementDataUrl(width, height, radius, bezelWidth) {
  const scale = 1;
  const cw = Math.max(32, Math.min(512, Math.round(width * scale)));
  const ch = Math.max(32, Math.min(256, Math.round(height * scale)));
  const canvas = document.createElement("canvas");
  canvas.width = cw;
  canvas.height = ch;
  const ctx = canvas.getContext("2d");
  if (!ctx) return null;

  const img = ctx.createImageData(cw, ch);
  const data = img.data;
  const hw = cw / 2;
  const hh = ch / 2;
  const r = Math.min(radius * (cw / Math.max(width, 1)), hw, hh);
  const bezel = Math.max(4, Math.min(bezelWidth * (cw / Math.max(width, 1)), Math.min(hw, hh) * 0.65));

  for (let y = 0; y < ch; y += 1) {
    const py = y + 0.5 - hh;
    for (let x = 0; x < cw; x += 1) {
      const px = x + 0.5 - hw;
      const dist = sdRoundedRect(px, py, hw, hh, r);
      const idx = (y * cw + x) * 4;

      // Inside interior beyond bezel -> strictly neutral 128 so text stays razor sharp
      if (dist < -bezel) {
        data[idx] = 128;
        data[idx + 1] = 128;
        data[idx + 2] = 128;
        data[idx + 3] = 255;
        continue;
      }

      // Compute outward normal using finite differences
      const dx = sdRoundedRect(px + 1, py, hw, hh, r) - sdRoundedRect(px - 1, py, hw, hh, r);
      const dy = sdRoundedRect(px, py + 1, hw, hh, r) - sdRoundedRect(px, py - 1, hw, hh, r);
      const len = Math.hypot(dx, dy) || 1;
      const nx = dx / len;
      const ny = dy / len;

      // Smooth ramp across bezel rim (0 at inner bezel edge -> 1 near outer rim)
      const t = Math.max(0, Math.min(1, (dist + bezel) / bezel));
      const strength = t * t * (3 - 2 * t);

      data[idx] = Math.round(128 + nx * 127 * strength);
      data[idx + 1] = Math.round(128 + ny * 127 * strength);
      data[idx + 2] = 128;
      data[idx + 3] = 255;
    }
  }

  ctx.putImageData(img, 0, 0);
  try {
    return canvas.toDataURL("image/png");
  } catch {
    return null;
  }
}

function createOrUpdateRefractionFilter(id, width, height, radius, bezelWidth, dispScale) {
  const defs = ensureSvgDefs();
  const dataUrl = buildDisplacementDataUrl(width, height, radius, bezelWidth);
  if (!dataUrl) return false;

  let filter = defs.querySelector(`#${id}`);
  if (!filter) {
    filter = document.createElementNS(SVG_NS, "filter");
    filter.setAttribute("id", id);
    filter.setAttribute("color-interpolation-filters", "sRGB");
    filter.setAttribute("x", "0%");
    filter.setAttribute("y", "0%");
    filter.setAttribute("width", "100%");
    filter.setAttribute("height", "100%");

    const feImg = document.createElementNS(SVG_NS, "feImage");
    feImg.setAttribute("result", "dispMap");
    feImg.setAttribute("preserveAspectRatio", "none");

    // Subtle RGB chromatic rim fringing using 3 slightly offset displacement passes
    const dispR = document.createElementNS(SVG_NS, "feDisplacementMap");
    dispR.setAttribute("in", "SourceGraphic");
    dispR.setAttribute("in2", "dispMap");
    dispR.setAttribute("xChannelSelector", "R");
    dispR.setAttribute("yChannelSelector", "G");
    dispR.setAttribute("result", "dispR");

    const matR = document.createElementNS(SVG_NS, "feColorMatrix");
    matR.setAttribute("in", "dispR");
    matR.setAttribute("type", "matrix");
    matR.setAttribute("values", "1 0 0 0 0  0 0 0 0 0  0 0 0 0 0  0 0 0 1 0");
    matR.setAttribute("result", "chR");

    const dispG = document.createElementNS(SVG_NS, "feDisplacementMap");
    dispG.setAttribute("in", "SourceGraphic");
    dispG.setAttribute("in2", "dispMap");
    dispG.setAttribute("xChannelSelector", "R");
    dispG.setAttribute("yChannelSelector", "G");
    dispG.setAttribute("result", "dispG");

    const matG = document.createElementNS(SVG_NS, "feColorMatrix");
    matG.setAttribute("in", "dispG");
    matG.setAttribute("type", "matrix");
    matG.setAttribute("values", "0 0 0 0 0  0 1 0 0 0  0 0 0 0 0  0 0 0 1 0");
    matG.setAttribute("result", "chG");

    const dispB = document.createElementNS(SVG_NS, "feDisplacementMap");
    dispB.setAttribute("in", "SourceGraphic");
    dispB.setAttribute("in2", "dispMap");
    dispB.setAttribute("xChannelSelector", "R");
    dispB.setAttribute("yChannelSelector", "G");
    dispB.setAttribute("result", "dispB");

    const matB = document.createElementNS(SVG_NS, "feColorMatrix");
    matB.setAttribute("in", "dispB");
    matB.setAttribute("type", "matrix");
    matB.setAttribute("values", "0 0 0 0 0  0 0 0 0 0  0 0 1 0 0  0 0 0 1 0");
    matB.setAttribute("result", "chB");

    const blendRG = document.createElementNS(SVG_NS, "feBlend");
    blendRG.setAttribute("in", "chR");
    blendRG.setAttribute("in2", "chG");
    blendRG.setAttribute("mode", "screen");
    blendRG.setAttribute("result", "chRG");

    const blendRGB = document.createElementNS(SVG_NS, "feBlend");
    blendRGB.setAttribute("in", "chRG");
    blendRGB.setAttribute("in2", "chB");
    blendRGB.setAttribute("mode", "screen");

    filter.appendChild(feImg);
    filter.appendChild(dispR);
    filter.appendChild(matR);
    filter.appendChild(dispG);
    filter.appendChild(matG);
    filter.appendChild(dispB);
    filter.appendChild(matB);
    filter.appendChild(blendRG);
    filter.appendChild(blendRGB);
    defs.appendChild(filter);
  }

  const feImg = filter.querySelector("feImage");
  if (feImg) {
    feImg.setAttribute("href", dataUrl);
    feImg.setAttributeNS("http://www.w3.org/1999/xlink", "href", dataUrl);
  }
  const disps = filter.querySelectorAll("feDisplacementMap");
  if (disps.length === 3) {
    disps[0].setAttribute("scale", String((dispScale * 1.12).toFixed(2)));
    disps[1].setAttribute("scale", String(dispScale.toFixed(2)));
    disps[2].setAttribute("scale", String((dispScale * 0.88).toFixed(2)));
  }
  return true;
}

function bindSpecularSheen(el) {
  if (el.dataset.lgSheenBound === "1") return;
  el.dataset.lgSheenBound = "1";

  const update = (e) => {
    const rect = el.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return;
    const x = Math.max(0, Math.min(100, ((e.clientX - rect.left) / rect.width) * 100));
    const y = Math.max(0, Math.min(100, ((e.clientY - rect.top) / rect.height) * 100));
    el.style.setProperty("--lg-gx", `${x.toFixed(1)}%`);
    el.style.setProperty("--lg-gy", `${y.toFixed(1)}%`);
  };

  el.addEventListener("pointermove", update, { passive: true });
  el.addEventListener("pointerdown", update, { passive: true });
  el.addEventListener("pointerleave", () => {
    el.style.setProperty("--lg-gx", "28%");
    el.style.setProperty("--lg-gy", "18%");
  }, { passive: true });
}

export function attachLiquidGlass(el, options = {}) {
  if (!el || el.dataset.lgAttached === "1") return () => {};
  el.dataset.lgAttached = "1";
  bindSpecularSheen(el);

  if (!detectBackdropUrlSupport()) {
    return () => {};
  }

  filterSeq += 1;
  const filterId = `lg-refract-${filterSeq}`;
  const bezelWidth = options.bezelWidth ?? 16;
  const dispScale = options.scale ?? 14;
  let lastW = 0;
  let lastH = 0;

  const rebuild = () => {
    if (document.documentElement.classList.contains("reduce-transparency")) {
      el.style.removeProperty("--lg-refract-filter");
      return;
    }
    const rect = el.getBoundingClientRect();
    const w = Math.round(rect.width);
    const h = Math.round(rect.height);
    if (w < 24 || h < 24) return;
    if (Math.abs(w - lastW) < 4 && Math.abs(h - lastH) < 4) return;
    lastW = w;
    lastH = h;

    const cs = window.getComputedStyle(el);
    const rawRadius = parseFloat(cs.borderTopLeftRadius) || 24;
    const radius = Math.min(rawRadius, h / 2, w / 2);

    const ok = createOrUpdateRefractionFilter(filterId, w, h, radius, bezelWidth, dispScale);
    if (ok) {
      el.style.setProperty("--lg-refract-filter", `url(#${filterId})`);
      el.classList.add("lg-refracted");
    }
  };

  let ro = null;
  if (typeof ResizeObserver !== "undefined") {
    ro = new ResizeObserver(rebuild);
    ro.observe(el);
  }
  rebuild();

  return () => {
    if (ro) ro.disconnect();
    el.classList.remove("lg-refracted");
    el.style.removeProperty("--lg-refract-filter");
  };
}

export function initLiquidGlass(selector = "[data-liquid-glass]") {
  const els = document.querySelectorAll(selector);
  const cleanups = [];
  for (let i = 0; i < els.length; i += 1) {
    cleanups.push(attachLiquidGlass(els[i]));
  }
  return () => cleanups.forEach((fn) => fn());
}
