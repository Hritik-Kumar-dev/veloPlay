/**
 * audio-engine.js
 *
 * Manages a Web Audio processing graph for a single media element.
 * Graph topology (Approach A – native pitch preservation + DSP enhancement):
 *
 *   MediaElementSource
 *       │
 *   [mode: "original"]  ──────────────────────────────► destination
 *       │
 *   [mode: "standard"]  native preservesPitch only ───► destination
 *       │
 *   [mode: "smart" / "voice"]
 *       │
 *   WSOLAWorkletNode  (tempo shift off main thread)
 *       │
 *   BiquadFilter  hp    (remove rumble below 80 Hz)
 *   BiquadFilter  eq1   (speech presence +2–4 dB @ 2.5 kHz)
 *   BiquadFilter  eq2   (air +1 dB @ 8 kHz, voice focus only)
 *   DynamicsCompressorNode
 *   WaveShaperNode  (soft limiter)
 *   GainNode  (make-up gain)
 *       │
 *       ► destination
 *
 * The AudioEngine is instantiated once per media element.  Call:
 *   engine.setMode(mode)   – "original" | "standard" | "smart" | "voice"
 *   engine.setSpeed(speed) – 0.07–16
 *   engine.dispose()       – disconnect and free resources
 */

const WORKLET_PATH = chrome.runtime.getURL("audio-worklet.js");

// ── Adaptive DSP profiles ────────────────────────────────────────────────────
// Keyed by speed tier label, applied when mode is "smart" or "voice".
const PROFILES = {
  // 1×–1.5× – almost no processing
  low: {
    hpFreq:         80,
    eq1Gain:         1,   // dB
    eq2Gain:         0,
    compThreshold:  -18,
    compRatio:        3,
    compAttack:    0.003,
    compRelease:   0.25,
    makeupGain:      1.0,
  },
  // 1.5×–2× – light speech boost
  mid: {
    hpFreq:         90,
    eq1Gain:         2,
    eq2Gain:         0,
    compThreshold:  -22,
    compRatio:        4,
    compAttack:    0.002,
    compRelease:   0.20,
    makeupGain:      1.1,
  },
  // 2×–3× – clearer speech, more compression
  high: {
    hpFreq:        100,
    eq1Gain:         3,
    eq2Gain:         1,
    compThreshold:  -26,
    compRatio:        5,
    compAttack:    0.001,
    compRelease:   0.15,
    makeupGain:      1.2,
  },
  // 3×–4× – strong optimisation
  vhigh: {
    hpFreq:        110,
    eq1Gain:         4,
    eq2Gain:         2,
    compThreshold:  -30,
    compRatio:        6,
    compAttack:    0.001,
    compRelease:   0.12,
    makeupGain:      1.35,
  },
  // 4×–5× – maximum clarity
  xhigh: {
    hpFreq:        120,
    eq1Gain:         5,
    eq2Gain:         3,
    compThreshold:  -34,
    compRatio:        7,
    compAttack:    0.0008,
    compRelease:   0.10,
    makeupGain:      1.5,
  },
  // 5×+ – extreme, with graceful degradation accepted
  extreme: {
    hpFreq:        130,
    eq1Gain:         6,
    eq2Gain:         4,
    compThreshold:  -38,
    compRatio:        8,
    compAttack:    0.0005,
    compRelease:   0.08,
    makeupGain:      1.65,
  },
};

function getProfile(speed) {
  if (speed < 1.5)  return PROFILES.low;
  if (speed < 2.0)  return PROFILES.mid;
  if (speed < 3.0)  return PROFILES.high;
  if (speed < 4.0)  return PROFILES.vhigh;
  if (speed < 5.0)  return PROFILES.xhigh;
  return PROFILES.extreme;
}

// Build a soft-limiter waveshaper curve (tanh approximation)
function makeLimiterCurve(samples = 256, drive = 4) {
  const curve = new Float32Array(samples);
  for (let i = 0; i < samples; i++) {
    const x = (i * 2) / samples - 1;
    curve[i] = Math.tanh(drive * x) / Math.tanh(drive);
  }
  return curve;
}

// ── AudioEngine class ────────────────────────────────────────────────────────

class AudioEngine {
  /**
   * @param {HTMLMediaElement} mediaEl
   * @param {AudioContext}     ctx       Shared AudioContext (one per document)
   * @param {boolean}          workletOk Whether the WSOLA worklet loaded successfully
   */
  constructor(mediaEl, ctx, workletOk) {
    this._el        = mediaEl;
    this._ctx       = ctx;
    this._workletOk = workletOk;
    this._mode      = "smart";
    this._speed     = 1;
    this._disposed  = false;

    // Source node – created once, reused across mode switches
    // Guard: Chrome throws if you create a second source for the same element.
    if (!mediaEl._scSourceNode) {
      try {
        mediaEl._scSourceNode = ctx.createMediaElementSource(mediaEl);
      } catch (err) {
        // Cross-origin or DRM restricted – fall back to native only
        this._restricted = true;
        return;
      }
    }
    this._source = mediaEl._scSourceNode;

    // Build the processing chain
    this._buildChain();
  }

  _buildChain() {
    const ctx = this._ctx;

    // WSOLA worklet (optional – falls back to bypass if not available)
    if (this._workletOk) {
      this._wsola = new AudioWorkletNode(ctx, "wsola-processor", {
        numberOfInputs:  1,
        numberOfOutputs: 1,
        outputChannelCount: [2],
        parameterData: { tempo: 1 },
      });
      this._tempoParam = this._wsola.parameters.get("tempo");
    }

    // EQ / dynamics chain
    this._hp  = ctx.createBiquadFilter();
    this._hp.type = "highpass";
    this._hp.Q.value = 0.7;

    this._eq1 = ctx.createBiquadFilter();
    this._eq1.type = "peaking";
    this._eq1.frequency.value = 2500;
    this._eq1.Q.value = 1.4;

    this._eq2 = ctx.createBiquadFilter();
    this._eq2.type = "highshelf";
    this._eq2.frequency.value = 8000;

    this._comp = ctx.createDynamicsCompressor();
    this._comp.knee.value = 10;

    this._limiter = ctx.createWaveShaper();
    this._limiter.curve    = makeLimiterCurve();
    this._limiter.oversample = "4x";

    this._gain = ctx.createGain();

    this._connectGraph();
  }

  _connectGraph() {
    if (this._restricted) {
      // Cannot route through Web Audio – native only
      return;
    }

    // Disconnect everything first
    try { this._source.disconnect(); }   catch (_) {}
    if (this._wsola) try { this._wsola.disconnect(); } catch (_) {}

    const dest = this._ctx.destination;
    const mode = this._mode;

    if (mode === "original") {
      // Bypass all processing – direct to destination
      this._source.connect(dest);
      return;
    }

    if (mode === "standard") {
      // No DSP, just ensure the source feeds the output
      this._source.connect(dest);
      return;
    }

    // "smart" or "voice": full DSP chain
    if (this._wsola) {
      this._source.connect(this._wsola);
      this._wsola.connect(this._hp);
    } else {
      this._source.connect(this._hp);
    }

    this._hp
      .connect(this._eq1)
      .connect(this._eq2)
      .connect(this._comp)
      .connect(this._limiter)
      .connect(this._gain)
      .connect(dest);
  }

  /** Apply an adaptive DSP profile for the current speed and mode. */
  _applyProfile(speed) {
    const mode = this._mode;
    if (mode !== "smart" && mode !== "voice") return;

    const p = getProfile(speed);

    this._hp.frequency.setTargetAtTime(p.hpFreq, this._ctx.currentTime, 0.05);

    // Voice Focus gets an extra air-band boost
    const eq1g = mode === "voice" ? p.eq1Gain + 1 : p.eq1Gain;
    const eq2g = mode === "voice" ? p.eq2Gain + 1 : p.eq2Gain;
    this._eq1.gain.setTargetAtTime(eq1g, this._ctx.currentTime, 0.05);
    this._eq2.gain.setTargetAtTime(eq2g, this._ctx.currentTime, 0.05);

    this._comp.threshold.setTargetAtTime(p.compThreshold,  this._ctx.currentTime, 0.05);
    this._comp.ratio.setTargetAtTime(p.compRatio,          this._ctx.currentTime, 0.05);
    this._comp.attack.setTargetAtTime(p.compAttack,        this._ctx.currentTime, 0.05);
    this._comp.release.setTargetAtTime(p.compRelease,      this._ctx.currentTime, 0.05);

    this._gain.gain.setTargetAtTime(p.makeupGain, this._ctx.currentTime, 0.05);
  }

  // ── Public API ─────────────────────────────────────────────────────────────

  setMode(mode) {
    if (this._mode === mode || this._disposed) return;
    this._mode = mode;
    this._connectGraph();
    this._applyProfile(this._speed);
  }

  setSpeed(speed, preservePitch = true) {
    if (this._disposed) return;
    this._speed = speed;

    // 1. Native: always set playbackRate; honour pitch-lock preference
    const el = this._el;
    try {
      el.playbackRate = speed;
      el.defaultPlaybackRate = speed;
      if (typeof el.preservesPitch !== "undefined")       el.preservesPitch       = preservePitch;
      if (typeof el.mozPreservesPitch !== "undefined")    el.mozPreservesPitch    = preservePitch;
      if (typeof el.webkitPreservesPitch !== "undefined") el.webkitPreservesPitch = preservePitch;
    } catch (_) {}

    // 2. WSOLA worklet tempo param (if mode uses it)
    if (this._tempoParam && (this._mode === "smart" || this._mode === "voice")) {
      this._tempoParam.setTargetAtTime(speed, this._ctx.currentTime, 0.02);
    }

    // 3. Adapt DSP profile
    this._applyProfile(speed);
  }

  dispose() {
    if (this._disposed) return;
    this._disposed = true;
    try { this._source?.disconnect(); }   catch (_) {}
    try { this._wsola?.disconnect(); }    catch (_) {}
    // Connect source directly back to destination so the element keeps working
    if (this._source) {
      try { this._source.connect(this._ctx.destination); } catch (_) {}
    }
  }
}

// ── Module export (accessed as window.AudioEngineModule from content.js) ─────

window.AudioEngineModule = (function () {
  /** Shared AudioContext per document – one context fits all media elements. */
  let _ctx = null;
  let _workletReady = false;
  let _workletLoading = false;
  const _engines = new WeakMap();   // HTMLMediaElement → AudioEngine

  async function _ensureContext() {
    if (_ctx && _ctx.state !== "closed") return _ctx;

    _ctx = new AudioContext({ latencyHint: "playback" });

    // Resume on first user gesture (browser autoplay policy)
    const resume = () => { _ctx.state === "suspended" && _ctx.resume(); };
    document.addEventListener("click",   resume, { once: true, passive: true });
    document.addEventListener("keydown", resume, { once: true, passive: true });

    // Load WSOLA AudioWorklet
    if (!_workletLoading) {
      _workletLoading = true;
      try {
        await _ctx.audioWorklet.addModule(WORKLET_PATH);
        _workletReady = true;
      } catch (err) {
        console.warn("[SpeedCtrl] WSOLA worklet failed to load – falling back to native pipeline.", err);
        _workletReady = false;
      }
    }

    return _ctx;
  }

  async function attachEngine(mediaEl) {
    if (_engines.has(mediaEl)) return _engines.get(mediaEl);
    const ctx    = await _ensureContext();
    const engine = new AudioEngine(mediaEl, ctx, _workletReady);
    _engines.set(mediaEl, engine);
    return engine;
  }

  function getEngine(mediaEl) {
    return _engines.get(mediaEl) || null;
  }

  function disposeEngine(mediaEl) {
    const engine = _engines.get(mediaEl);
    if (engine) {
      engine.dispose();
      _engines.delete(mediaEl);
    }
  }

  return { attachEngine, getEngine, disposeEngine };
})();
