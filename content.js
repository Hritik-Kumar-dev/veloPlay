/**
 * content.js  –  injected into every frame of every page.
 *
 * Coordinates between the popup (messages) and the AudioEngine (audio-engine.js).
 * audio-engine.js is listed first in manifest content_scripts so it is
 * guaranteed to have run before this file executes.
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

  // Track every media element we have seen so getDiagnostics() can iterate
  const knownMedia = new Set();

  function clamp(v, lo, hi) { return Math.min(Math.max(v, lo), hi); }

  // ── Native fallback (always applied; engine supplements it) ───────────────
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

  // ── Engine attach + configure ─────────────────────────────────────────────
  async function attachAndApply(el) {
    knownMedia.add(el);
    applyNative(el);   // apply speed immediately via native path; don't wait for async
    try {
      const engine = await window.AudioEngineModule.attachEngine(el);
      engine.setMode(currentMode);
      engine.setSpeed(currentSpeed, currentPreservePitch);
    } catch (err) {
      // Cross-origin / DRM / CSP – native path already applied above
      console.warn("[SpeedCtrl] Engine attach failed:", err.message);
    }
  }

  function applyToAll() {
    document.querySelectorAll("video, audio").forEach(attachAndApply);
  }

  // ── Storage restore ────────────────────────────────────────────────────────
  chrome.storage.local.get(["speed", "mode", "preservePitch"], (stored) => {
    currentSpeed         = typeof stored.speed         === "number"  ? clamp(stored.speed, MIN_SPEED, MAX_SPEED) : DEFAULT_SPEED;
    currentMode          = typeof stored.mode          === "string"  ? stored.mode          : DEFAULT_MODE;
    currentPreservePitch = typeof stored.preservePitch === "boolean" ? stored.preservePitch : true;
    applyToAll();
  });

  // ── Message listener ───────────────────────────────────────────────────────
  chrome.runtime.onMessage.addListener((msg) => {
    if (!msg) return;

    if (msg.type === "SET_SPEED" && typeof msg.speed === "number") {
      currentSpeed = clamp(msg.speed, MIN_SPEED, MAX_SPEED);
      knownMedia.forEach((el) => {
        if (!el.isConnected) { knownMedia.delete(el); return; }
        applyNative(el);
        const engine = window.AudioEngineModule.getEngine(el);
        if (engine) engine.setSpeed(currentSpeed, currentPreservePitch);
      });
      // Also catch any new elements not yet tracked
      document.querySelectorAll("video, audio").forEach(attachAndApply);
    }

    if (msg.type === "SET_MODE" && typeof msg.mode === "string") {
      currentMode = msg.mode;
      knownMedia.forEach((el) => {
        if (!el.isConnected) { knownMedia.delete(el); return; }
        const engine = window.AudioEngineModule.getEngine(el);
        if (engine) {
          // setMode now always rewires the graph (no same-mode early exit)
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

    // Diagnostic request from popup or DevTools
    if (msg.type === "GET_DIAGNOSTICS") {
      const report = {
        module:  window.AudioEngineModule.getDiagnostics(),
        engines: [],
      };
      knownMedia.forEach((el) => {
        if (!el.isConnected) return;
        report.engines.push({
          tag:         el.tagName,
          src:         el.currentSrc?.slice(0, 60),
          playbackRate: el.playbackRate,
          paused:      el.paused,
          engine:      window.AudioEngineModule.getDiagnosticsForElement(el),
        });
      });
      // sendResponse is not available here (async listener), log instead
      console.table(report.engines.map((e) => ({
        tag:    e.tag,
        mode:   e.engine?.activeMode,
        ctx:    e.engine?.contextState,
        graph:  e.engine?.graphConnected,
        bypass: e.engine?.bypassActive,
        inLvl:  e.engine?.inputLevel?.toFixed(4),
        outLvl: e.engine?.outputLevel?.toFixed(4),
        speed:  e.playbackRate,
        nodes:  (e.engine?.nodesActive || []).join(" → "),
      })));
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

  // ── Re-sync on seek (some sites reset playbackRate) ────────────────────────
  document.addEventListener("seeking", (e) => {
    if (e.target instanceof HTMLMediaElement) applyNative(e.target);
  }, { capture: true, passive: true });

  document.addEventListener("ratechange", (e) => {
    if (!(e.target instanceof HTMLMediaElement)) return;
    const el = e.target;
    if (Math.abs(el.playbackRate - currentSpeed) > 0.02) applyNative(el);
  }, { capture: true, passive: true });

  // ── Tab visibility: resume AudioContext if suspended ──────────────────────
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible") applyToAll();
  }, { passive: true });

  // ── Expose diagnostics globally for DevTools console access ───────────────
  window.__speedCtrlDiag = () => {
    const rows = [];
    knownMedia.forEach((el) => {
      if (!el.isConnected) return;
      rows.push({
        element: el,
        diagnostics: window.AudioEngineModule.getDiagnosticsForElement(el),
      });
    });
    console.log("[SpeedCtrl] Module:", window.AudioEngineModule.getDiagnostics());
    console.table(rows.map((r) => ({
      tag:    r.element.tagName,
      mode:   r.diagnostics.activeMode,
      ctx:    r.diagnostics.contextState,
      graph:  r.diagnostics.graphConnected,
      bypass: r.diagnostics.bypassActive,
      inLvl:  r.diagnostics.inputLevel?.toFixed(5),
      outLvl: r.diagnostics.outputLevel?.toFixed(5),
      nodes:  (r.diagnostics.nodesActive || []).join(" → "),
    })));
    return rows;
  };

})();
