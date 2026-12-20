// Zero-dependency damped-spring physics engine for Liquid Glass UI.
// Tracks (position, velocity, target) in requestAnimationFrame with exact
// mid-flight velocity preservation and reduced-motion awareness.

const reducedMotionQuery = typeof window !== "undefined" && window.matchMedia
  ? window.matchMedia("(prefers-reduced-motion: reduce)")
  : null;

export function prefersReducedMotion() {
  return Boolean(reducedMotionQuery && reducedMotionQuery.matches);
}

const activeSprings = new Set();
let rafId = 0;
let lastTime = 0;

function tick(now) {
  if (!lastTime) lastTime = now;
  // Clamp dt to avoid explosion after tab backgrounding (max ~32ms)
  const dt = Math.min(Math.max((now - lastTime) / 1000, 0.001), 0.032);
  lastTime = now;

  const toRemove = [];
  activeSprings.forEach((s) => {
    const settled = s._step(dt);
    if (settled) toRemove.push(s);
  });

  for (let i = 0; i < toRemove.length; i += 1) {
    activeSprings.delete(toRemove[i]);
  }

  if (activeSprings.size > 0) {
    rafId = window.requestAnimationFrame(tick);
  } else {
    rafId = 0;
    lastTime = 0;
  }
}

function scheduleLoop() {
  if (typeof window === "undefined") return;
  if (!rafId) {
    lastTime = 0;
    rafId = window.requestAnimationFrame(tick);
  }
}

export class Spring {
  constructor(initialValue = 0, options = {}) {
    this.position = Number(initialValue) || 0;
    this.target = this.position;
    this.velocity = 0;
    this.stiffness = options.stiffness ?? 320;
    this.damping = options.damping ?? 26;
    this.mass = options.mass ?? 1;
    this.precision = options.precision ?? 0.001;
    this.onUpdate = options.onUpdate || null;
    this.onRest = options.onRest || null;
    this._settled = true;
  }

  set(target, options = {}) {
    const next = Number(target);
    if (!Number.isFinite(next)) return this;
    this.target = next;
    if (options.velocity !== undefined && Number.isFinite(options.velocity)) {
      this.velocity = options.velocity;
    }
    if (options.stiffness !== undefined) this.stiffness = options.stiffness;
    if (options.damping !== undefined) this.damping = options.damping;
    if (options.immediate || prefersReducedMotion()) {
      this.position = next;
      this.velocity = 0;
      this._settled = true;
      activeSprings.delete(this);
      if (this.onUpdate) this.onUpdate(this.position, this.velocity);
      if (this.onRest) this.onRest(this.position);
      return this;
    }
    this._settled = false;
    activeSprings.add(this);
    scheduleLoop();
    return this;
  }

  impulse(velocityDelta) {
    if (prefersReducedMotion()) return this;
    this.velocity += Number(velocityDelta) || 0;
    this._settled = false;
    activeSprings.add(this);
    scheduleLoop();
    return this;
  }

  snap(value) {
    const v = Number(value);
    if (!Number.isFinite(v)) return this;
    this.position = v;
    this.target = v;
    this.velocity = 0;
    this._settled = true;
    activeSprings.delete(this);
    if (this.onUpdate) this.onUpdate(this.position, this.velocity);
    return this;
  }

  stop() {
    activeSprings.delete(this);
    this._settled = true;
    return this;
  }

  _step(dt) {
    // Semi-implicit Euler sub-stepped twice for stability on high stiffness
    const steps = 2;
    const h = dt / steps;
    const k = this.stiffness;
    const c = this.damping;
    const m = this.mass;

    for (let i = 0; i < steps; i += 1) {
      const displacement = this.position - this.target;
      const force = -k * displacement - c * this.velocity;
      const accel = force / m;
      this.velocity += accel * h;
      this.position += this.velocity * h;
    }

    const done =
      Math.abs(this.position - this.target) < this.precision &&
      Math.abs(this.velocity) < this.precision;

    if (done) {
      this.position = this.target;
      this.velocity = 0;
      this._settled = true;
      if (this.onUpdate) this.onUpdate(this.position, 0);
      if (this.onRest) this.onRest(this.position);
      return true;
    }

    if (this.onUpdate) this.onUpdate(this.position, this.velocity);
    return false;
  }
}

// Attaches organic press swell/inflate (scale ~1.045) with damped-spring return
// to any interactive button or floating glass control.
export function bindPressSpring(el, options = {}) {
  if (!el || el.dataset.springBound === "1") return null;
  el.dataset.springBound = "1";

  const pressScale = options.pressScale ?? 1.045;
  const spring = new Spring(1, {
    stiffness: options.stiffness ?? 420,
    damping: options.damping ?? 24,
    precision: 0.0005,
    onUpdate: (v) => {
      el.style.setProperty("--lg-press-scale", v.toFixed(4));
    },
    onRest: () => {
      el.style.willChange = "";
    },
  });

  const onDown = (e) => {
    if (el.disabled) return;
    el.style.willChange = "transform";
    spring.set(pressScale, { velocity: e.pointerType === "touch" ? 0.6 : 0.4 });
  };
  const onUp = () => {
    spring.set(1, { velocity: -0.35 });
  };

  el.addEventListener("pointerdown", onDown, { passive: true });
  el.addEventListener("pointerup", onUp, { passive: true });
  el.addEventListener("pointercancel", onUp, { passive: true });
  el.addEventListener("pointerleave", onUp, { passive: true });

  return spring;
}

// Convenience helper for delegating press springs across dynamically rendered controls.
export function bindPressSpringsIn(root, selector, options = {}) {
  if (!root) return;
  const nodes = root.querySelectorAll(selector);
  for (let i = 0; i < nodes.length; i += 1) {
    bindPressSpring(nodes[i], options);
  }
}
