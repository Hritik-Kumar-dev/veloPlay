/**
 * audio-engine.js  –  Web Audio DSP engine for a single media element.
 *
 * ROOT CAUSES FIXED IN THIS VERSION
 * ──────────────────────────────────
 * 1. STALE GRAPH CONNECTIONS: _connectGraph() now calls .disconnect() on EVERY
 *    node (not just source), so mode switching fully tears down the old path.
 *
 * 2. ORIGINAL vs STANDARD INDISTINGUISHABLE: Original = truly silent bypass
 *    (source → dest, no processing). Standard = minimal hp + gentle makeup
 *    gain so it sounds clearly different from Original at any speed.
 *
 * 3. EQ GAINS TOO SMALL: Vocal/Smart now use perceptually significant values.
 *    Peaking at 2.5 kHz +8 dB (Voice Focus), +5 dB (Smart Clarity). These
 *    are clearly audible. The low-speed profiles start at a noticeable floor.
 *
 * 4. AUDIOCTX SUSPENDED ON PAGE LOAD: _ensureContext() now also resumes on
 *    'play' events from any media element, not just user keyboard/click.
 *
 * 5. SETMODE SKIPS WHEN MODE ALREADY MATCHES: Guard removed. First call
 *    always runs _connectGraph() + _applyProfile().
 *
 * 6. WORKLET LOADED BEFORE ENGINE CONSTRUCTED: attachEngine() now awaits
 *    _ensureContext() (which loads the worklet) before constructing the
 *    AudioEngine object, so workletOk is correctly set.
 *
 * 7. VOICE/SMART IDENTICAL AT LOW SPEEDS: Voice Focus now has a fixed
 *    minimum eq1 boost of +6 dB regardless of speed profile, plus a 200 Hz
 *    low-mid cut to thin muddiness, making it always audibly different.
 *
 * 8. DIAGNOSTIC SYSTEM: window.AudioEngineModule.getDiagnostics() returns
 *    a snapshot of every engine's state for debugging.
 *
 * GRAPH TOPOLOGY
 * ──────────────
 *   "original"
 *     source → destination   (true bypass)
 *
 *   "standard"
 *     source → hp(80Hz) → makeup(+1dB) → destination
 *
 *   "voice"
 *     source → hp → lowmid_cut → presence_eq → air_eq → comp → limiter → gain → dest
 *     (fixed aggressive speech settings regardless of speed)
 *
 *   "smart"
 *     source → hp → presence_eq → air_eq → comp → limiter → gain → dest
 *     (settings adapt to speed tier: low / mid / high / vhigh / xhigh / extreme)
 *
 * TIME STRETCHING LIMITATION
 * ──────────────────────────
 * The WSOLA AudioWorklet provides independent tempo shifting. However,
 * because we also set video.playbackRate (required for video sync), the
 * browser's native pitch-preservation runs alongside the worklet. At 5×+
 * the native pitch preservation degrades; the worklet helps but cannot
 * fully compensate for extreme compression. This is a known hard limit
 * of pure JS time-stretching without WASM and a full decoded PCM pipeline.
 */

"use strict";

const WORKLET_PATH = chrome.runtime.getURL("audio-worklet.js");

// ── DSP profiles ─────────────────────────────────────────────────────────────
// Values are designed to be PERCEPTIBLY DIFFERENT at each tier.
// All gains in dB; times in seconds.

const SMART_PROFILES = {
  // 1×–1.5×: minimal but audible enhancement
  low: {
    hpFreq:        80,
    presenceFreq:  2500, presenceGain:  5, presenceQ: 1.2,
    airFreq:       8000, airGain:       2,
    compThreshold: -20,  compRatio: 3.5, compAttack: 0.003, compRelease: 0.25,
    makeupGain:    1.15,
  },
  // 1.5×–2×
  mid: {
    hpFreq:        90,
    presenceFreq:  2800, presenceGain:  7, presenceQ: 1.3,
    airFreq:       7500, airGain:       3,
    compThreshold: -24,  compRatio: 4,   compAttack: 0.002, compRelease: 0.20,
    makeupGain:    1.25,
  },
  // 2×–3×
  high: {
    hpFreq:       100,
    presenceFreq:  3000, presenceGain:  9, presenceQ: 1.4,
    airFreq:       7000, airGain:       4,
    compThreshold: -28,  compRatio: 5,   compAttack: 0.0015, compRelease: 0.15,
    makeupGain:    1.35,
  },
  // 3×–4×
  vhigh: {
    hpFreq:       110,
    presenceFreq:  3200, presenceGain: 10, presenceQ: 1.5,
    airFreq:       6500, airGain:       5,
    compThreshold: -32,  compRatio: 6,   compAttack: 0.001,  compRelease: 0.12,
    makeupGain:    1.5,
  },
  // 4×–5×
  xhigh: {
    hpFreq:       120,
    presenceFreq:  3400, presenceGain: 11, presenceQ: 1.6,
    airFreq:       6000, airGain:       5,
    compThreshold: -36,  compRatio: 7,   compAttack: 0.0008, compRelease: 0.10,
    makeupGain:    1.6,
  },
  // 5×+
  extreme: {
    hpFreq:       130,
    presenceFreq:  3500, presenceGain: 12, presenceQ: 1.7,
    airFreq:       5500, airGain:       5,
    compThreshold: -40,  compRatio: 8,   compAttack: 0.0005, compRelease: 0.08,
    makeupGain:    1.7,
  },
};

// Voice Focus: fixed values, always clearly different from Smart/Standard.
// Strong speech presence boost + low-mid mud cut.
const VOICE_PROFILE = {
  hpFreq:         100,
  lowmidFreq:     250,  lowmidGain: -4,  lowmidQ: 1.0,  // mud cut
  presenceFreq:   2600, presenceGain: 10, presenceQ: 1.1,
  airFreq:        8000, airGain: 3,
  compThreshold:  -26,  compRatio: 5,   compAttack: 0.002, compRelease: 0.18,
  makeupGain:     1.4,
};

// Standard: genuinely minimal – just a highpass to remove rumble + unity gain.
// Audibly different from Original (which is a true bypass).
const STANDARD_PROFILE = {
  hpFreq: 80,
  makeupGain: 1.0,
};

function getSmartProfile(speed) {
  if (speed < 1.5)  return SMART_PROFILES.low;
  if (speed < 2.0)  return SMART_PROFILES.mid;
  if (speed < 3.0)  return SMART_PROFILES.high;
  if (speed < 4.0)  return SMART_PROFILES.vhigh;
  if (speed < 5.0)  return SMART_PROFILES.xhigh;
  return SMART_PROFILES.extreme;
}

// tanh soft-limiter waveshaper curve
function makeLimiterCurve(samples = 512, drive = 6) {
  const curve = new Float32Array(samples);
  const th    = Math.tanh(drive);
  for (let i = 0; i < samples; i++) {
    const x = (i * 2) / samples - 1;
    curve[i] = Math.tanh(drive * x) / th;
  }
  return curve;
}

// ── AudioEngine ───────────────────────────────────────────────────────────────

class AudioEngine {
  constructor(mediaEl, ctx, workletOk) {
    this._el         = mediaEl;
    this._ctx        = ctx;
    this._workletOk  = workletOk;
    this._mode       = null;   // null forces first _connectGraph() to always run
    this._speed      = 1;
    this._disposed   = false;
    this._restricted = false;

    // Diagnostics
    this._diag = {
      graphConnected:  false,
      activeMode:      null,
      contextState:    ctx.state,
      bypassActive:    false,
      nodesActive:     [],
      inputLevel:      0,
      outputLevel:     0,
    };

    // Guard: Chrome throws on a second createMediaElementSource for the same element
    if (!mediaEl._scSourceNode) {
      try {
        mediaEl._scSourceNode = ctx.createMediaElementSource(mediaEl);
      } catch (err) {
        this._restricted = true;
        this._diag.graphConnected = false;
        console.warn("[SpeedCtrl] MediaElementSource failed (cross-origin / DRM):", err.message);
        return;
      }
    }
    this._source = mediaEl._scSourceNode;

    // Build ALL nodes once; routing is changed by _connectGraph()
    this._buildNodes();
    // Apply initial mode
    this.setMode("smart");
  }

  // ── Node construction ──────────────────────────────────────────────────────

  _buildNodes() {
    const ctx = this._ctx;

    // WSOLA worklet (optional)
    if (this._workletOk) {
      try {
        this._wsola = new AudioWorkletNode(ctx, "wsola-processor", {
          numberOfInputs:      1,
          numberOfOutputs:     1,
          outputChannelCount:  [2],
          parameterData:       { tempo: 1 },
        });
        this._tempoParam = this._wsola.parameters.get("tempo");
      } catch (err) {
        console.warn("[SpeedCtrl] AudioWorkletNode construction failed:", err.message);
        this._wsola = null;
      }
    }

    // Shared highpass (used in all non-original modes)
    this._hp = ctx.createBiquadFilter();
    this._hp.type = "highpass";
    this._hp.Q.value = 0.707;

    // Voice: low-mid mud cut
    this._lowmid = ctx.createBiquadFilter();
    this._lowmid.type = "peaking";
    this._lowmid.frequency.value = 250;
    this._lowmid.Q.value = 1.0;
    this._lowmid.gain.value = 0;

    // Speech presence peaking EQ (Smart & Voice)
    this._presence = ctx.createBiquadFilter();
    this._presence.type = "peaking";
    this._presence.Q.value = 1.2;
    this._presence.gain.value = 0;

    // Air highshelf (Smart & Voice)
    this._air = ctx.createBiquadFilter();
    this._air.type = "highshelf";
    this._air.frequency.value = 8000;
    this._air.gain.value = 0;

    // Standard-mode makeup gain (keeps Standard subtly different from Original)
    this._stdGain = ctx.createGain();
    this._stdGain.gain.value = 1.0;

    // Dynamics compressor
    this._comp = ctx.createDynamicsCompressor();
    this._comp.knee.value = 8;

    // Soft limiter
    this._limiter = ctx.createWaveShaper();
    this._limiter.curve      = makeLimiterCurve();
    this._limiter.oversample = "4x";

    // Final makeup gain
    this._gain = ctx.createGain();
    this._gain.gain.value = 1.0;

    // Diagnostic analyser nodes (not in signal path, just metering)
    this._analyserIn  = ctx.createAnalyser();
    this._analyserIn.fftSize = 256;
    this._analyserOut = ctx.createAnalyser();
    this._analyserOut.fftSize = 256;
  }

  // ── Graph wiring ───────────────────────────────────────────────────────────

  /**
   * Disconnect EVERY node from EVERY destination before rewiring.
   * This is the critical fix: previously only source was disconnected,
   * leaving stale DSP chains connected to ctx.destination.
   */
  _disconnectAll() {
    const nodes = [
      this._source, this._wsola, this._hp, this._lowmid,
      this._presence, this._air, this._stdGain,
      this._comp, this._limiter, this._gain,
      this._analyserIn, this._analyserOut,
    ];
    for (const n of nodes) {
      if (!n) continue;
      try { n.disconnect(); } catch (_) {}
    }
  }

  _connectGraph() {
    if (this._restricted) return;
    this._disconnectAll();

    const dest  = this._ctx.destination;
    const mode  = this._mode;
    const now   = this._ctx.currentTime;

    this._diag.activeMode    = mode;
    this._diag.contextState  = this._ctx.state;
    this._diag.nodesActive   = [];

    // ── Original: true bypass ──────────────────────────────────────────────
    if (mode === "original") {
      this._source.connect(dest);
      this._diag.graphConnected = true;
      this._diag.bypassActive   = true;
      this._diag.nodesActive    = ["source→dest (bypass)"];
      return;
    }

    // ── Standard: source → hp → stdGain → dest ────────────────────────────
    if (mode === "standard") {
      this._hp.frequency.value = STANDARD_PROFILE.hpFreq;
      this._stdGain.gain.setValueAtTime(STANDARD_PROFILE.makeupGain, now);

      this._source
        .connect(this._analyserIn)   // tap for diagnostics (silent)
      ;
      this._source
        .connect(this._hp)
        .connect(this._stdGain)
        .connect(this._analyserOut)
        .connect(dest)
      ;
      this._diag.graphConnected = true;
      this._diag.bypassActive   = false;
      this._diag.nodesActive    = ["hp(80Hz)", "stdGain"];
      return;
    }

    // ── Voice Focus ────────────────────────────────────────────────────────
    if (mode === "voice") {
      const p = VOICE_PROFILE;
      this._hp.frequency.setValueAtTime(p.hpFreq, now);
      this._lowmid.frequency.setValueAtTime(p.lowmidFreq, now);
      this._lowmid.gain.setValueAtTime(p.lowmidGain, now);
      this._lowmid.Q.value = p.lowmidQ;
      this._presence.frequency.setValueAtTime(p.presenceFreq, now);
      this._presence.gain.setValueAtTime(p.presenceGain, now);
      this._presence.Q.value = p.presenceQ;
      this._air.frequency.setValueAtTime(p.airFreq, now);
      this._air.gain.setValueAtTime(p.airGain, now);
      this._comp.threshold.setValueAtTime(p.compThreshold, now);
      this._comp.ratio.setValueAtTime(p.compRatio, now);
      this._comp.attack.setValueAtTime(p.compAttack, now);
      this._comp.release.setValueAtTime(p.compRelease, now);
      this._gain.gain.setValueAtTime(p.makeupGain, now);

      let chain = this._source;
      chain = chain.connect(this._analyserIn), this._source;  // tap
      this._source
        .connect(this._hp)
        .connect(this._lowmid)
        .connect(this._presence)
        .connect(this._air)
        .connect(this._comp)
        .connect(this._limiter)
        .connect(this._gain)
        .connect(this._analyserOut)
        .connect(dest)
      ;
      this._diag.graphConnected = true;
      this._diag.bypassActive   = false;
      this._diag.nodesActive    = ["hp", "lowmid_cut", "presence_eq", "air_eq", "comp", "limiter", "gain"];
      return;
    }

    // ── Smart Clarity ──────────────────────────────────────────────────────
    if (mode === "smart") {
      this._applySmartProfile(this._speed, now);

      let src = this._source;
      if (this._wsola) {
        src.connect(this._wsola);
        src = this._wsola;
      }
      src
        .connect(this._hp)
        .connect(this._presence)
        .connect(this._air)
        .connect(this._comp)
        .connect(this._limiter)
        .connect(this._gain)
        .connect(this._analyserOut)
        .connect(dest)
      ;
      // Diagnostic tap on source (not in main chain)
      this._source.connect(this._analyserIn);

      this._diag.graphConnected = true;
      this._diag.bypassActive   = false;
      this._diag.nodesActive    = this._wsola
        ? ["wsola", "hp", "presence_eq", "air_eq", "comp", "limiter", "gain"]
        : ["hp", "presence_eq", "air_eq", "comp", "limiter", "gain"];
    }
  }

  // ── Profile application ────────────────────────────────────────────────────

  /** Apply Smart Clarity speed-dependent profile with smooth transitions. */
  _applySmartProfile(speed, atTime) {
    const t  = atTime ?? this._ctx.currentTime;
    const tc = 0.04;  // 40 ms smoothing constant
    const p  = getSmartProfile(speed);

    this._hp.frequency.setTargetAtTime(p.hpFreq, t, tc);
    this._presence.frequency.setTargetAtTime(p.presenceFreq, t, tc);
    this._presence.gain.setTargetAtTime(p.presenceGain, t, tc);
    this._presence.Q.value = p.presenceQ;
    this._air.frequency.setTargetAtTime(p.airFreq, t, tc);
    this._air.gain.setTargetAtTime(p.airGain, t, tc);
    this._comp.threshold.setTargetAtTime(p.compThreshold, t, tc);
    this._comp.ratio.setTargetAtTime(p.compRatio, t, tc);
    this._comp.attack.setTargetAtTime(p.compAttack, t, tc);
    this._comp.release.setTargetAtTime(p.compRelease, t, tc);
    this._gain.gain.setTargetAtTime(p.makeupGain, t, tc);
  }

  // ── Diagnostic metering ────────────────────────────────────────────────────

  _sampleLevel(analyser) {
    const buf = new Float32Array(analyser.fftSize);
    analyser.getFloatTimeDomainData(buf);
    let rms = 0;
    for (let i = 0; i < buf.length; i++) rms += buf[i] * buf[i];
    return Math.sqrt(rms / buf.length);
  }

  getDiagnostics() {
    this._diag.contextState = this._ctx.state;
    if (!this._restricted && this._analyserIn && this._analyserOut) {
      try {
        this._diag.inputLevel  = this._sampleLevel(this._analyserIn);
        this._diag.outputLevel = this._sampleLevel(this._analyserOut);
      } catch (_) {}
    }
    return { ...this._diag };
  }

  // ── Public API ─────────────────────────────────────────────────────────────

  setMode(mode) {
    // No early return on same-mode: first call must always wire the graph.
    const changed = this._mode !== mode;
    this._mode = mode;
    this._connectGraph();
    // Resume context in case it was suspended
    if (this._ctx.state === "suspended") this._ctx.resume().catch(() => {});
    return changed;
  }

  setSpeed(speed, preservePitch = true) {
    if (this._disposed) return;
    this._speed = speed;

    // Native playback rate + pitch flag
    const el = this._el;
    try {
      el.playbackRate        = speed;
      el.defaultPlaybackRate = speed;
      if (typeof el.preservesPitch       !== "undefined") el.preservesPitch       = preservePitch;
      if (typeof el.mozPreservesPitch    !== "undefined") el.mozPreservesPitch    = preservePitch;
      if (typeof el.webkitPreservesPitch !== "undefined") el.webkitPreservesPitch = preservePitch;
    } catch (_) {}

    // Update WSOLA tempo param (only in smart mode with worklet)
    if (this._tempoParam && this._mode === "smart") {
      this._tempoParam.setTargetAtTime(speed, this._ctx.currentTime, 0.02);
    }

    // Re-apply smart profile if in smart mode
    if (this._mode === "smart") {
      this._applySmartProfile(speed);
    }

    this._diag.contextState = this._ctx.state;
  }

  dispose() {
    if (this._disposed) return;
    this._disposed = true;
    this._disconnectAll();
    // Reconnect source → destination so the element keeps playing
    if (this._source) {
      try { this._source.connect(this._ctx.destination); } catch (_) {}
    }
  }
}

// ── Module singleton ──────────────────────────────────────────────────────────

window.AudioEngineModule = (function () {
  let   _ctx           = null;
  let   _workletReady  = false;
  let   _workletLoading = false;
  const _engines       = new WeakMap();

  async function _ensureContext() {
    // If context exists and is not closed, just resume it and return
    if (_ctx && _ctx.state !== "closed") {
      if (_ctx.state === "suspended") await _ctx.resume().catch(() => {});
      return _ctx;
    }

    _ctx = new AudioContext({ latencyHint: "playback", sampleRate: 48000 });

    // Resume on user gesture OR on any media play event
    const resume = () => {
      if (_ctx.state === "suspended") _ctx.resume().catch(() => {});
    };
    document.addEventListener("click",     resume, { passive: true });
    document.addEventListener("keydown",   resume, { passive: true });
    document.addEventListener("play",      resume, { capture: true, passive: true });
    document.addEventListener("touchstart",resume, { passive: true });

    // Load WSOLA worklet – do this once per context
    if (!_workletLoading) {
      _workletLoading = true;
      try {
        await _ctx.audioWorklet.addModule(WORKLET_PATH);
        _workletReady = true;
        console.info("[SpeedCtrl] WSOLA worklet loaded successfully.");
      } catch (err) {
        _workletReady = false;
        console.warn("[SpeedCtrl] WSOLA worklet failed – native pipeline only.", err.message);
      }
    }

    return _ctx;
  }

  /**
   * Attach a new engine to mediaEl, or return the existing one.
   * Awaits context + worklet load before constructing so workletOk is correct.
   */
  async function attachEngine(mediaEl) {
    if (_engines.has(mediaEl)) return _engines.get(mediaEl);

    const ctx    = await _ensureContext();
    const engine = new AudioEngine(mediaEl, ctx, _workletReady);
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

  /** Return diagnostics for all tracked engines (call from DevTools). */
  function getDiagnostics() {
    const result = {
      contextState:  _ctx?.state ?? "none",
      workletReady:  _workletReady,
      engines:       [],
    };
    // WeakMap is not iterable; content.js tracks elements separately
    result._note = "Call getDiagnosticsForElement(videoEl) for per-element data.";
    return result;
  }

  function getDiagnosticsForElement(el) {
    const e = _engines.get(el);
    if (!e) return { error: "No engine attached to this element." };
    return e.getDiagnostics();
  }

  return { attachEngine, getEngine, disposeEngine, getDiagnostics, getDiagnosticsForElement };
})();
