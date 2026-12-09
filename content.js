/**
 * content.js — injected into every frame of every page.
 *
 * Keeps "original" mode as a true native fallback with NO Web Audio graph.
 * For all other modes, attaches an AudioEngine and routes audio through it.
 */

(function () {
  "use strict";

  const MIN_SPEED     = 0.07;
  const MAX_SPEED     = 16;
  const DEFAULT_SPEED = 1;
  const DEFAULT_MODE  = "smart";

  let currentSpeed         = DEFAULT_SPEED;
  let currentMode          = DEFAULT_MODE;
  let currentPreservePitch = true;

  const knownMedia = new Set();

  function clamp(v, lo, hi) { return Math.min(Math.max(v, lo), hi); }

  // ── Native rate/pitch (always applied first, engine supplements tonal shape) ──
  function applyNative(el) {
    try {
      el.playbackRate        = currentSpeed;
      el.defaultPlaybackRate = currentSpeed;
      const pp = currentPreservePitch;
      if (typeof el.preservesPitch       !== "undefined") el.preservesPitch       = pp;
      if (typeof el.mozPreservesPitch    !== "undefined") el.mozPreservesPitch    = pp;
      if (typeof el.webkitPreservesPitch !== "undefined") el.webkitPreservesPitch = pp;
    } catch (_) {}
  }

  // ── Attach / update engine for one element ─────────────────────────────────
  async function attachAndApply(el) {
    knownMedia.add(el);
    applyNative(el);   // native rate applied immediately, synchronously

    if (currentMode === "original") {
      // Dispose any existing engine — original mode uses zero Web Audio nodes.
      window.AudioEngineModule.disposeEngine(el);
      return;
    }

    try {
      const engine = await window.AudioEngineModule.attachEngine(el, currentMode);
      if (!engine) return;   // null returned for "original" mode
      engine.setMode(currentMode);
      engine.setSpeed(currentSpeed, currentPreservePitch);
    } catch (err) {
      console.warn("[SpeedCtrl] Engine attach failed (cross-origin/DRM):", err.message);
    }
  }

  function applyToAll() {
    document.querySelectorAll("video, audio").forEach(attachAndApply);
  }

  // ── Restore from storage ────────────────────────────────────────────────────
  chrome.storage.local.get(["speed", "mode", "preservePitch"], (stored) => {
    currentSpeed         = typeof stored.speed         === "number"  ? clamp(stored.speed, MIN_SPEED, MAX_SPEED) : DEFAULT_SPEED;
    currentMode          = typeof stored.mode          === "string"  ? stored.mode         : DEFAULT_MODE;
    currentPreservePitch = typeof stored.preservePitch === "boolean" ? stored.preservePitch : true;
    applyToAll();
  });

  // ── Speed toast ────────────────────────────────────────────────────────────
  let _toastEl    = null;
  let _toastTimer = null;

  function showSpeedToast(speed) {
    // Only show in the top frame to avoid duplicate toasts from sub-frames
    if (window !== window.top) return;

    if (!_toastEl) {
      _toastEl = document.createElement("div");
      _toastEl.id = "__velo_toast__";
      Object.assign(_toastEl.style, {
        position:        "fixed",
        top:             "5%",
        left:            "50%",
        transform:       "translateX(-50%)",
        zIndex:          "2147483647",
        background:      "rgba(0,0,0,0.72)",
        color:           "#fff",
        fontFamily:      "-apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif",
        fontSize:        "22px",
        fontWeight:      "700",
        letterSpacing:   "-0.5px",
        padding:         "10px 22px",
        borderRadius:    "12px",
        pointerEvents:   "none",
        backdropFilter:  "blur(6px)",
        WebkitBackdropFilter: "blur(6px)",
        border:          "1px solid rgba(255,255,255,0.1)",
        transition:      "opacity 400ms ease",
        opacity:         "0",
        whiteSpace:      "nowrap",
      });
      document.documentElement.appendChild(_toastEl);
    }

    _toastEl.textContent = `${speed.toFixed(2)}×`;
    _toastEl.style.transition = "none";
    _toastEl.style.opacity    = "1";

    // Force reflow so the fade-out transition fires after opacity snaps to 1
    void _toastEl.offsetWidth;

    clearTimeout(_toastTimer);
    _toastTimer = setTimeout(() => {
      _toastEl.style.transition = "opacity 500ms ease";
      _toastEl.style.opacity    = "0";
    }, 600);
  }

  // ── Custom event from background (cross-origin frame fallback) ────────────
  window.addEventListener("__velo_speed__", (e) => {
    const speed = e.detail && e.detail.speed;
    if (typeof speed !== "number") return;
    currentSpeed = clamp(speed, MIN_SPEED, MAX_SPEED);
    knownMedia.forEach((el) => {
      if (!el.isConnected) { knownMedia.delete(el); return; }
      applyNative(el);
      const engine = window.AudioEngineModule.getEngine(el);
      if (engine) engine.setSpeed(currentSpeed, currentPreservePitch);
    });
    document.querySelectorAll("video, audio").forEach((el) => {
      if (!knownMedia.has(el)) attachAndApply(el);
    });
    showSpeedToast(speed);
  });

  // ── Message handler ─────────────────────────────────────────────────────────
  chrome.runtime.onMessage.addListener((msg) => {
    if (!msg) return;

    if (msg.type === "SHOW_TOAST" && typeof msg.speed === "number") {
      showSpeedToast(msg.speed);
    }

    if (msg.type === "SET_SPEED" && typeof msg.speed === "number") {
      currentSpeed = clamp(msg.speed, MIN_SPEED, MAX_SPEED);
      knownMedia.forEach((el) => {
        if (!el.isConnected) { knownMedia.delete(el); return; }
        applyNative(el);
        const engine = window.AudioEngineModule.getEngine(el);
        if (engine) engine.setSpeed(currentSpeed, currentPreservePitch);
      });
      document.querySelectorAll("video, audio").forEach((el) => {
        if (!knownMedia.has(el)) attachAndApply(el);
      });
    }

    if (msg.type === "SET_MODE" && typeof msg.mode === "string") {
      currentMode = msg.mode;
      knownMedia.forEach((el) => {
        if (!el.isConnected) { knownMedia.delete(el); return; }
        if (currentMode === "original") {
          // Switching TO original: dispose the engine, return to native
          window.AudioEngineModule.disposeEngine(el);
          return;
        }
        const engine = window.AudioEngineModule.getEngine(el);
        if (engine) {
          engine.setMode(currentMode);
        } else {
          attachAndApply(el);
        }
      });
    }

    if (msg.type === "SET_PITCH" && typeof msg.preservePitch === "boolean") {
      currentPreservePitch = msg.preservePitch;
      knownMedia.forEach((el) => {
        if (!el.isConnected) return;
        applyNative(el);
        const engine = window.AudioEngineModule.getEngine(el);
        if (engine) engine.setSpeed(currentSpeed, currentPreservePitch);
      });
    }

    if (msg.type === "GET_DIAGNOSTICS") {
      console.log("[SpeedCtrl] Module:", window.AudioEngineModule.getDiagnostics());
      const rows = [];
      knownMedia.forEach((el) => {
        if (!el.isConnected) return;
        rows.push({
          tag:   el.tagName,
          speed: el.playbackRate,
          ...window.AudioEngineModule.getDiagnosticsForElement(el),
        });
      });
      console.table(rows);
    }
  });

  // ── MutationObserver: catch dynamically added media ────────────────────────
  let mutationPending = false;
  const observer = new MutationObserver(() => {
    if (mutationPending) return;
    mutationPending = true;
    queueMicrotask(() => {
      mutationPending = false;
      document.querySelectorAll("video, audio").forEach((el) => {
        if (!knownMedia.has(el)) attachAndApply(el);
      });
    });
  });
  observer.observe(document.documentElement, { childList: true, subtree: true });

  // ── Re-sync after seek (some sites reset playbackRate) ─────────────────────
  document.addEventListener("seeking",    (e) => { if (e.target instanceof HTMLMediaElement) applyNative(e.target); }, { capture: true, passive: true });
  document.addEventListener("ratechange", (e) => {
    if (!(e.target instanceof HTMLMediaElement)) return;
    if (Math.abs(e.target.playbackRate - currentSpeed) > 0.02) applyNative(e.target);
  }, { capture: true, passive: true });

  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible") applyToAll();
  }, { passive: true });

  // ── DevTools diagnostic helper ──────────────────────────────────────────────
  window.__speedCtrlDiag = () => {
    console.log("[SpeedCtrl]", window.AudioEngineModule.getDiagnostics());
    const rows = [];
    knownMedia.forEach((el) => {
      if (!el.isConnected) return;
      rows.push({ tag: el.tagName, rate: el.playbackRate, ...window.AudioEngineModule.getDiagnosticsForElement(el) });
    });
    console.table(rows);
    return rows;
  };

})();
