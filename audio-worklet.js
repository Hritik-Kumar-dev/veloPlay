/**
 * audio-worklet.js  –  AudioWorkletProcessor (CURRENTLY NOT LOADED)
 *
 * STATUS: This file exists but is NOT loaded or used by audio-engine.js.
 *
 * WHY IT WAS DISABLED
 * ───────────────────
 * Running this WSOLA processor on MediaElementSource audio causes the
 * "Talking Tom" robotic effect because:
 *
 *   1. video.playbackRate = N causes the browser's media decoder to output
 *      audio that is already pitch-corrected (preservesPitch = true).
 *   2. Feeding already-pitch-corrected audio into a second time-stretcher
 *      produces cascaded phase-vocoder artefacts — exactly the chipmunk/
 *      robotic voice described by users.
 *
 * A correct WSOLA implementation requires a fully decoded PCM pipeline that
 * is independent of the browser's native playback clock (i.e. the audio
 * is decoded separately, stretched, then scheduled against the video clock).
 * That architecture is not available through the Web Audio MediaElementSource
 * API for cross-origin or DRM-protected content.
 *
 * Re-enabling this processor would require:
 *   • Decoding audio independently (e.g. via AudioContext.decodeAudioData
 *     on a fetched ArrayBuffer — only possible for same-origin media)
 *   • Scheduling stretched audio against the video element's currentTime
 *   • Handling seeking, buffering, and source changes
 *
 * Until that is implemented and tested, the extension uses native
 * preservesPitch as the sole time-stretching mechanism.
 *
 * Original WSOLA implementation preserved below for future reference.
 * ─────────────────────────────────────────────────────────────────────
 *
 * The processor receives a "tempo" parameter (playback-speed multiplier).
 * At tempo = 1 it passes audio through unchanged.  At tempo = 2 it outputs
 * the same number of frames per second but reads through the input twice as
 * fast, using WSOLA's overlap-add to minimise waveform discontinuities.
 *
 * Design constraints:
 *   - No imports, no WASM – pure JS inside a worklet.
 *   - Single stereo (or mono) channel pair.
 *   - 128-frame quantum (Web Audio standard).
 *   - Input buffer large enough to absorb latency at high tempos.
 */

const FRAME = 128;                   // Web Audio quantum
const SAMPLE_RATE = 48000;           // approximated; real value comes from context

// WSOLA tuning knobs (all in samples at 48 kHz)
const WINDOW_SIZE   = 2048;          // analysis window
const HOP_ANALYSIS  = 512;           // hop in the input stream
const SEARCH_WIN    = 256;           // ±samples to search for best overlap

class WSOLAProcessor extends AudioWorkletProcessor {
  static get parameterDescriptors() {
    return [
      {
        name: "tempo",
        defaultValue: 1,
        minValue: 0.07,
        maxValue: 16,
        automationRate: "k-rate",   // updated per-block, not per-sample
      },
    ];
  }

  constructor() {
    super();

    // Ring buffer – holds enough input to serve one WSOLA window even at
    // tempo = 16 (we might need to consume 16 × HOP_ANALYSIS input samples
    // per output hop).
    const bufLen = WINDOW_SIZE + SEARCH_WIN + HOP_ANALYSIS * 32;
    this._bufL = new Float32Array(bufLen);
    this._bufR = new Float32Array(bufLen);
    this._bufLen = bufLen;
    this._writePos = 0;    // next write position in ring (absolute)
    this._readPos  = 0;    // fractional read position in ring (absolute)

    // Previous output tail for overlap-add
    this._prevL = new Float32Array(WINDOW_SIZE);
    this._prevR = new Float32Array(WINDOW_SIZE);

    // How many output samples we still owe from the current WSOLA window
    this._outputRemain = 0;
    // Scratch window for current grain
    this._grainL = new Float32Array(WINDOW_SIZE);
    this._grainR = new Float32Array(WINDOW_SIZE);

    // Hanning window coefficients
    this._hann = new Float32Array(WINDOW_SIZE);
    for (let i = 0; i < WINDOW_SIZE; i++) {
      this._hann[i] = 0.5 * (1 - Math.cos((2 * Math.PI * i) / (WINDOW_SIZE - 1)));
    }

    this.port.onmessage = () => {};  // keep port alive
  }

  /** Read a sample from the ring buffer (absolute index). Returns 0 for future. */
  _readBuf(buf, absIdx) {
    if (absIdx >= this._writePos) return 0;
    const wrap = absIdx % this._bufLen;
    return buf[wrap < 0 ? wrap + this._bufLen : wrap];
  }

  /** Copy WINDOW_SIZE samples from ring starting at absStart into dst. */
  _copyWindow(bufL, bufR, absStart) {
    for (let i = 0; i < WINDOW_SIZE; i++) {
      this._grainL[i] = this._readBuf(bufL, absStart + i) * this._hann[i];
      this._grainR[i] = this._readBuf(bufR, absStart + i) * this._hann[i];
    }
  }

  /**
   * Find the best matching position for overlap-add within ±SEARCH_WIN of
   * the nominal read position.  Uses normalised cross-correlation over the
   * overlap region (first HOP_ANALYSIS samples).
   */
  _findBestMatch(tempo) {
    const nominalRead = Math.round(this._readPos);
    let bestOffset = 0;
    let bestCorr   = -Infinity;
    const len = HOP_ANALYSIS;

    for (let delta = -SEARCH_WIN; delta <= SEARCH_WIN; delta++) {
      const candidateStart = nominalRead + delta;
      if (candidateStart < 0 || candidateStart + WINDOW_SIZE > this._writePos) continue;

      let corr = 0;
      for (let i = 0; i < len; i++) {
        // Correlate candidate grain with previous output tail
        corr +=
          this._readBuf(this._bufL, candidateStart + i) * this._prevL[WINDOW_SIZE - HOP_ANALYSIS + i] +
          this._readBuf(this._bufR, candidateStart + i) * this._prevR[WINDOW_SIZE - HOP_ANALYSIS + i];
      }
      if (corr > bestCorr) {
        bestCorr   = corr;
        bestOffset = delta;
      }
    }
    return nominalRead + bestOffset;
  }

  process(inputs, outputs, parameters) {
    const input  = inputs[0];
    const output = outputs[0];
    if (!input || !input[0]) return true;

    const inL  = input[0];
    const inR  = input[1] || input[0];   // mono fallback
    const outL = output[0];
    const outR = output[1] || output[0];

    const tempo = parameters.tempo[0];   // k-rate: single value per block

    // ── Passthrough at 1× (no processing cost) ──────────────────────────
    if (Math.abs(tempo - 1) < 0.005) {
      outL.set(inL);
      if (outR !== outL) outR.set(inR);
      return true;
    }

    // ── Write incoming samples into ring buffer ──────────────────────────
    for (let i = 0; i < FRAME; i++) {
      const w = this._writePos % this._bufLen;
      this._bufL[w] = inL[i];
      this._bufR[w] = inR[i];
      this._writePos++;
    }

    // ── WSOLA: produce FRAME output samples ─────────────────────────────
    let outIdx = 0;

    while (outIdx < FRAME) {
      if (this._outputRemain <= 0) {
        // Need a new grain.  Ensure we have enough input buffered.
        if (this._writePos - Math.round(this._readPos) < WINDOW_SIZE + SEARCH_WIN) {
          // Not enough input yet – output silence and wait.
          break;
        }

        const grainStart = this._findBestMatch(tempo);
        this._copyWindow(this._bufL, this._bufR, grainStart);

        // Overlap-add with the previous grain tail
        for (let i = 0; i < WINDOW_SIZE; i++) {
          this._grainL[i] += this._prevL[i];
          this._grainR[i] += this._prevR[i];
        }

        // Save last HOP_ANALYSIS samples as new tail for next grain
        this._prevL.fill(0);
        this._prevR.fill(0);
        for (let i = 0; i < WINDOW_SIZE - HOP_ANALYSIS; i++) {
          this._prevL[i] = this._grainL[HOP_ANALYSIS + i];
          this._prevR[i] = this._grainR[HOP_ANALYSIS + i];
        }

        // Advance read pointer by tempo-scaled hop
        const hopSynthesis = HOP_ANALYSIS;
        this._readPos += hopSynthesis * tempo;
        this._outputRemain = hopSynthesis;
      }

      // Drain the current grain into output
      const hopStart = HOP_ANALYSIS - this._outputRemain;
      const toCopy   = Math.min(this._outputRemain, FRAME - outIdx);
      for (let i = 0; i < toCopy; i++) {
        outL[outIdx + i] = this._grainL[hopStart + i];
        outR[outIdx + i] = this._grainR[hopStart + i];
      }
      outIdx             += toCopy;
      this._outputRemain -= toCopy;
    }

    // Fill any remaining output with zeros if we ran out of input
    for (let i = outIdx; i < FRAME; i++) {
      outL[i] = 0;
      outR[i] = 0;
    }

    return true;  // keep processor alive
  }
}

registerProcessor("wsola-processor", WSOLAProcessor);
