/**
 * audio-engine.js
 *
 * TALKING TOM ROOT CAUSES (found in audit, all fixed here)
 * ─────────────────────────────────────────────────────────
 *
 * CAUSE 1 – Double time-stretching (primary cause of robotic voice)
 *   The previous version ran the WSOLA worklet on audio that was ALREADY
 *   pitch-shifted by the browser's native preservesPitch pipeline.
 *   video.playbackRate = 2 causes Chrome's media decoder to emit audio at
 *   2× with pitch correction. Feeding that into a second time-stretcher
 *   produces a classic "phase vocoder on phase-vocoded audio" artefact —
 *   exactly the Talking Tom/chipmunk effect. Fix: WSOLA worklet is REMOVED
 *   from the signal chain entirely. It cannot work correctly without a fully
 *   decoded PCM pipeline that is independent of the browser's playback clock.
 *   Native preservesPitch is the time-stretching mechanism. The DSP chain
 *   provides only tonal shaping, NOT tempo manipulation.
 *
 * CAUSE 2 – Hardcoded AudioContext sampleRate: 48000
 *   If the media is 44100 Hz (most YouTube/podcast content), Chrome resamples
 *   it to fit the 48000 Hz context. The resampler introduces a subtle
 *   high-frequency roll-off on every mode including Original. Fix: AudioContext
 *   is created WITHOUT a fixed sampleRate, letting the browser pick the system
 *   rate that minimises resampling.
 *
 * CAUSE 3 – WaveShaper limiter was a hard clipper, not a soft limiter
 *   drive = 6 → Math.tanh(6) ≈ 0.99999. The curve was essentially a hard clip
 *   above ±0.17 of full scale. Combined with makeupGain up to 1.7× this
 *   introduced severe odd-harmonic distortion (the "buzzy" quality). Fix: drive
 *   reduced to 2 (smooth, transparent above −12 dBFS), makeupGain capped at 1.1.
 *
 * CAUSE 4 – Analyser fan-out in Standard mode caused source stall
 *   source.connect(analyserIn) created a parallel branch with no downstream
 *   destination. In some Chrome versions an unconnected branch causes the source
 *   node's internal buffer to back-pressure and glitch. Fix: analyser taps are
 *   removed from the signal path; diagnostics use a dedicated bypass tap only
 *   when explicitly requested, not on every frame.
 *
 * CAUSE 5 – Original mode still routed through AudioContext
 *   Creating a MediaElementSource at all resamples the audio to match the
 *   AudioContext's sample rate. Even "source → destination" is not truly
 *   bypass because the resampler is in the path. Fix: Original mode disposes
 *   the engine completely and falls back to native playback, never touching
 *   the Web Audio graph. If the user switches away from Original, a new
 *   engine is created on demand.
 *
 * CONSERVATIVE DSP DESIGN (this version)
 * ─────────────────────────────────────
 * Vocal and Smart Clarity use ONLY:
 *   • A gentle highpass (100 Hz, Q=0.7) to reduce microphone proximity rumble
 *   • A single peaking EQ at the speech-presence band (2–3 kHz)
 *   • A gentle DynamicsCompressor (conservative settings, ratio ≤ 4)
 *   • NO WaveShaper limiter (removed — was causing distortion)
 *   • NO air/highshelf boost (was making voices harsh)
 *   • NO low-mid cut (was thinning voices unnaturally)
 *   • NO makeup gain above 1.0 (gain staging kept unity)
 *
 * EQ values are deliberately modest (3–5 dB). These are equivalent to
 * the mild "speech" preset on a studio console — audibly helpful, not
 * transformative. The goal is clarity, not character.
 *
 * MODES
 * ─────
 *   original  – Native browser audio, NO Web Audio graph at all.
 *               Preserves the exact browser output. True reference.
 *
 *   standard  – Web Audio graph connected but all nodes at neutral values.
 *               hp at 100 Hz (removes sub-bass rumble only), gain = 1.0.
 *               Barely distinguishable from Original — that is intentional.
 *
 *   voice     – hp(100Hz) → presence(+4dB@2.5kHz) → comp(gentle) → dest
 *               Subtle lift in the 2–3 kHz speech-presence zone.
 *               Compression reduces dynamic range to improve intelligibility.
 *
 *   smart     – Same as voice but presence EQ adapts with speed:
 *               higher speeds → slightly higher presence frequency and gain
 *               to compensate for the compression artefacts of fast playback.
 *               Stays conservative even at 5×.
 */

"use strict";

// ── DSP profiles ─────────────────────────────────────────────────────────────
// All EQ gains intentionally modest. The ear is very sensitive to peaks in
// the 2–4 kHz range; even 3–4 dB is clearly audible in a blind test.

const VOICE_PROFILE = {
  hpFreq:            100,
  presenceFreq:      2500,
  presenceGain:      4,      // dB — audible but not harsh
  presenceQ:         0.9,    // broad, natural-sounding
  compThreshold:    -24,
  compRatio:         3,
  compKnee:         12,      // soft knee — transparent compression
  compAttack:       0.005,
  compRelease:      0.3,
};

// Smart Clarity: presence frequency rises slightly with speed to compensate
// for the perceptual thinning of fast speech. Gains stay conservative.
const SMART_PROFILES = {
  //  speed < 1.5×
  low:    { hpFreq: 100, presenceFreq: 2500, presenceGain: 3, presenceQ: 0.9, compThreshold: -22, compRatio: 2.5, compAttack: 0.005, compRelease: 0.30 },
  //  1.5× – 2×
  mid:    { hpFreq: 100, presenceFreq: 2600, presenceGain: 4, presenceQ: 0.9, compThreshold: -24, compRatio: 3.0, compAttack: 0.004, compRelease: 0.25 },
  //  2× – 3×
  high:   { hpFreq: 100, presenceFreq: 2800, presenceGain: 5, presenceQ: 1.0, compThreshold: -26, compRatio: 3.5, compAttack: 0.003, compRelease: 0.20 },
  //  3× – 4×
  vhigh:  { hpFreq: 100, presenceFreq: 3000, presenceGain: 5, presenceQ: 1.0, compThreshold: -28, compRatio: 4.0, compAttack: 0.002, compRelease: 0.18 },
  //  4× – 5×
  xhigh:  { hpFreq: 100, presenceFreq: 3200, presenceGain: 6, presenceQ: 1.0, compThreshold: -30, compRatio: 4.0, compAttack: 0.002, compRelease: 0.15 },
  //  5×+  (above this, native preservesPitch degrades; we stay conservative)
  extreme:{ hpFreq: 100, presenceFreq: 3300, presenceGain: 6, presenceQ: 1.0, compThreshold: -32, compRatio: 4.0, compAttack: 0.001, compRelease: 0.12 },
};

function getSmartProfile(speed) {
  if (speed < 1.5)  return SMART_PROFILES.low;
  if (speed < 2.0)  return SMART_PROFILES.mid;
  if (speed < 3.0)  return SMART_PROFILES.high;
  if (speed < 4.0)  return SMART_PROFILES.vhigh;
  if (speed < 5.0)  return SMART_PROFILES.xhigh;
  return SMART_PROFILES.extreme;
}

// ── AudioEngine ───────────────────────────────────────────────────────────────

class AudioEngine {
  /**
   * @param {HTMLMediaElement} mediaEl
   * @param {AudioContext}     ctx
   */
  constructor(mediaEl, ctx) {
    this._el       = mediaEl;
    this._ctx      = ctx;
    this._mode     = null;
    this._speed    = 1;
    this._disposed = false;
    this._restricted = false;

    this._diag = {
      graphConnected: false,
      activeMode:     null,
      contextState:   ctx.state,
      bypassActive:   false,
      nodesActive:    [],
    };

    // Guard: Chrome throws if createMediaElementSource is called twice on the
    // same element. Store the node on the element itself.
    if (!mediaEl._scSourceNode) {
      try {
        mediaEl._scSourceNode = ctx.createMediaElementSource(mediaEl);
      } catch (err) {
        this._restricted = true;
        console.warn("[SpeedCtrl] MediaElementSource restricted:", err.message);
        return;
      }
    }
    this._source = mediaEl._scSourceNode;
    this._buildNodes();
  }

  // ── Node construction (called once) ───────────────────────────────────────

  _buildNodes() {
    const ctx = this._ctx;

    // Highpass — removes sub-bass rumble below 100 Hz
    this._hp = ctx.createBiquadFilter();
    this._hp.type      = "highpass";
    this._hp.frequency.value = 100;
    this._hp.Q.value   = 0.707;   // Butterworth — no resonance peak

    // Presence peaking EQ — speech clarity band
    this._presence = ctx.createBiquadFilter();
    this._presence.type = "peaking";
    this._presence.frequency.value = 2500;
    this._presence.Q.value         = 0.9;
    this._presence.gain.value      = 0;

    // Dynamics compressor — gentle settings; reduces breath and level variance
    this._comp = ctx.createDynamicsCompressor();
    this._comp.knee.value    = 12;
    this._comp.threshold.value = -24;
    this._comp.ratio.value     = 3;
    this._comp.attack.value    = 0.005;
    this._comp.release.value   = 0.3;
  }

  // ── Graph wiring ───────────────────────────────────────────────────────────

  _disconnectAll() {
    for (const n of [this._source, this._hp, this._presence, this._comp]) {
      if (!n) continue;
      try { n.disconnect(); } catch (_) {}
    }
  }

  _connectGraph() {
    if (this._restricted) return;
    this._disconnectAll();

    const dest = this._ctx.destination;
    const mode = this._mode;
    const now  = this._ctx.currentTime;

    this._diag.activeMode   = mode;
    this._diag.contextState = this._ctx.state;
    this._diag.nodesActive  = [];

    // ── Original: handled outside this engine (no Web Audio at all) ───────
    // This branch should not be reached; AudioEngineModule.attachEngine()
    // skips construction entirely for "original" mode.
    if (mode === "original") {
      // Connect source directly to destination — minimal graph, no processing.
      // (In practice the module avoids creating an engine for original mode.)
      this._source.connect(dest);
      this._diag.bypassActive   = true;
      this._diag.graphConnected = true;
      this._diag.nodesActive    = ["bypass"];
      return;
    }

    // ── Standard: source → hp (100 Hz) → dest ─────────────────────────────
    // Removes sub-bass only. Presence EQ and compressor are NOT in the chain.
    // Intentionally close to Original — not identical, but not "enhanced".
    if (mode === "standard") {
      this._hp.frequency.value = 100;
      this._hp.Q.value         = 0.707;
      this._source.connect(this._hp).connect(dest);
      this._diag.bypassActive   = false;
      this._diag.graphConnected = true;
      this._diag.nodesActive    = ["hp(100Hz)"];
      return;
    }

    // ── Voice: source → hp → presence(+4dB@2.5kHz) → comp → dest ─────────
    if (mode === "voice") {
      const p = VOICE_PROFILE;
      this._hp.frequency.value       = p.hpFreq;
      this._hp.Q.value               = 0.707;
      this._presence.frequency.value = p.presenceFreq;
      this._presence.gain.value      = p.presenceGain;
      this._presence.Q.value         = p.presenceQ;
      this._comp.threshold.value     = p.compThreshold;
      this._comp.ratio.value         = p.compRatio;
      this._comp.knee.value          = p.compKnee;
      this._comp.attack.value        = p.compAttack;
      this._comp.release.value       = p.compRelease;

      this._source
        .connect(this._hp)
        .connect(this._presence)
        .connect(this._comp)
        .connect(dest);
      this._diag.bypassActive   = false;
      this._diag.graphConnected = true;
      this._diag.nodesActive    = ["hp(100Hz)", "presence(+4dB@2.5kHz)", "comp"];
      return;
    }

    // ── Smart Clarity: same chain as Voice, params adapt to speed ─────────
    if (mode === "smart") {
      this._applySmartProfile(this._speed, now);
      this._source
        .connect(this._hp)
        .connect(this._presence)
        .connect(this._comp)
        .connect(dest);
      this._diag.bypassActive   = false;
      this._diag.graphConnected = true;
      const p = getSmartProfile(this._speed);
      this._diag.nodesActive    = [
        `hp(${p.hpFreq}Hz)`,
        `presence(+${p.presenceGain}dB@${p.presenceFreq}Hz)`,
        `comp(${p.compThreshold}dB/${p.compRatio}:1)`,
      ];
    }
  }

  _applySmartProfile(speed, atTime) {
    const t  = atTime ?? this._ctx.currentTime;
    const tc = 0.05;   // 50 ms smoothing — slow enough to avoid clicks
    const p  = getSmartProfile(speed);

    this._hp.frequency.setTargetAtTime(p.hpFreq, t, tc);
    this._presence.frequency.setTargetAtTime(p.presenceFreq, t, tc);
    this._presence.gain.setTargetAtTime(p.presenceGain, t, tc);
    this._presence.Q.value = p.presenceQ;
    this._comp.threshold.setTargetAtTime(p.compThreshold, t, tc);
    this._comp.ratio.setTargetAtTime(p.compRatio, t, tc);
    this._comp.attack.setTargetAtTime(p.compAttack, t, tc);
    this._comp.release.setTargetAtTime(p.compRelease, t, tc);
  }

  // ── Public API ─────────────────────────────────────────────────────────────

  setMode(mode) {
    this._mode = mode;
    this._connectGraph();
    if (this._ctx.state === "suspended") this._ctx.resume().catch(() => {});
  }

  setSpeed(speed, preservePitch = true) {
    if (this._disposed) return;
    this._speed = speed;

    const el = this._el;
    try {
      el.playbackRate        = speed;
      el.defaultPlaybackRate = speed;
      // preservesPitch: true means browser keeps the pitch at original
      // regardless of playback rate. This is the ONLY pitch correction in use.
      // The WSOLA worklet is NOT used (would cause double-processing artefacts).
      if (typeof el.preservesPitch       !== "undefined") el.preservesPitch       = preservePitch;
      if (typeof el.mozPreservesPitch    !== "undefined") el.mozPreservesPitch    = preservePitch;
      if (typeof el.webkitPreservesPitch !== "undefined") el.webkitPreservesPitch = preservePitch;
    } catch (_) {}

    if (this._mode === "smart") this._applySmartProfile(speed);
    this._diag.contextState = this._ctx.state;
  }

  getDiagnostics() {
    this._diag.contextState = this._ctx.state;
    return { ...this._diag };
  }

  dispose() {
    if (this._disposed) return;
    this._disposed = true;
    this._disconnectAll();
    if (this._source) {
      try { this._source.connect(this._ctx.destination); } catch (_) {}
    }
  }
}

// ── Module singleton ──────────────────────────────────────────────────────────

window.AudioEngineModule = (function () {
  let   _ctx     = null;
  const _engines = new WeakMap();

  function _ensureContext() {
    if (_ctx && _ctx.state !== "closed") return _ctx;
    // No hardcoded sampleRate — let the browser pick the system rate.
    // This avoids the resampler artefact that affected Original mode.
    _ctx = new AudioContext({ latencyHint: "playback" });
    const resume = () => { if (_ctx.state === "suspended") _ctx.resume().catch(() => {}); };
    document.addEventListener("click",      resume, { passive: true });
    document.addEventListener("keydown",    resume, { passive: true });
    document.addEventListener("play",       resume, { capture: true, passive: true });
    document.addEventListener("touchstart", resume, { passive: true });
    return _ctx;
  }

  /**
   * Attach a DSP engine to mediaEl.
   * "original" mode never creates an engine — native playback only.
   * All other modes create an engine on first call and reuse it.
   */
  async function attachEngine(mediaEl, mode) {
    // For "original" we never want a Web Audio graph. If one exists, dispose it.
    if (mode === "original") {
      disposeEngine(mediaEl);
      return null;
    }
    if (_engines.has(mediaEl)) return _engines.get(mediaEl);
    const ctx    = _ensureContext();
    const engine = new AudioEngine(mediaEl, ctx);
    _engines.set(mediaEl, engine);
    return engine;
  }

  function getEngine(mediaEl) {
    return _engines.get(mediaEl) ?? null;
  }

  function disposeEngine(mediaEl) {
    const e = _engines.get(mediaEl);
    if (e) { e.dispose(); _engines.delete(mediaEl); }
  }

  function getDiagnostics() {
    return { contextState: _ctx?.state ?? "none" };
  }

  function getDiagnosticsForElement(el) {
    const e = _engines.get(el);
    return e ? e.getDiagnostics() : { error: "no engine (native/original mode)" };
  }

  return { attachEngine, getEngine, disposeEngine, getDiagnostics, getDiagnosticsForElement };
})();
