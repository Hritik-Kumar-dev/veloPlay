<p align="center">
  <img src="icons/icon128.png" width="64" alt="veloPlay icon" />
</p>

<h1 align="center">veloPlay</h1>
<p align="center">
  Video speed controller with Smart Clarity audio engine — draggable slider, pitch preservation, and adaptive DSP for Chrome.
</p>

<p align="center">
  <img src="https://img.shields.io/badge/version-2.1.0-7c6af7?style=flat-square" />
  <img src="https://img.shields.io/badge/manifest-v3-brightgreen?style=flat-square" />
  <img src="https://img.shields.io/badge/browser-Chrome-4285F4?style=flat-square&logo=googlechrome&logoColor=white" />
  <img src="https://img.shields.io/badge/license-MIT-lightgrey?style=flat-square" />
</p>

---

## Screenshots

<p align="center">
  <img src="screenshots/speed1.png" width="300" alt="veloPlay popup — slider, presets, and audio processing modes" />
  &nbsp;&nbsp;&nbsp;
  <img src="screenshots/speed2.png" width="300" alt="veloPlay in the Chrome extension manager" />
</p>

<p align="center">
  <em>Left: the popup UI &nbsp;·&nbsp; Right: veloPlay 2.1.0 installed in Chrome</em>
</p>

---

## What makes veloPlay different

Most speed-controller extensions just call `video.playbackRate` and call it a day. veloPlay goes further on two fronts:

### Smart Clarity audio engine
At speeds above 1.5×, voices can sound thin, harsh, or hard to follow. veloPlay's **Smart Clarity** mode runs a lightweight DSP chain on the Web Audio API that adapts to the current playback speed:

- **Adaptive presence EQ** — a peaking filter in the 2–3 kHz speech-presence band lifts just enough to keep voices intelligible. The centre frequency and gain shift as speed increases, so it never over-brightens at moderate speeds.
- **Gentle dynamics compression** — ratio ≤ 4:1 with conservative attack/release values reduces the loudness swings that become distracting at faster playback, without squashing transients.
- **True pitch preservation** — `preservesPitch` is set on the media element directly, letting the browser's native time-stretcher handle tempo while the DSP handles tone.
- **Original mode** — disposes the Web Audio graph entirely and falls back to raw browser playback with zero processing, so the extension adds no latency or resampling overhead when you don't want it.

### Transparent signal path
Every audio-processing decision was made to avoid the common failure modes found in other extensions:
- No double time-stretching (the WSOLA artefact that causes the "Talking Tom" robotic-voice effect).
- AudioContext created without a fixed sample rate, so Chrome picks the system rate and avoids unnecessary resampling of 44.1 kHz content.
- No hard-clipping WaveShaper limiter — the limiter stage was removed after it was found to cause odd-harmonic distortion at high gain.

---

## Features at a glance

| Feature | Detail |
|---|---|
| Speed range | 0.07× – 5× in 0.01× steps |
| Scroll-to-adjust | Mouse wheel on the slider nudges speed ±0.05× |
| Quick presets | 0.5× · 0.75× · 1× · 1.5× · 2× · 3× |
| Speed tier badge | Colour-coded label (Normal → Fast → Very Fast → High → Extreme → Max) |
| Audio modes | Smart Clarity · Voice Focus · Standard · Original |
| Pitch lock | Toggle pitch preservation on / off at any speed |
| Persistent state | Speed, mode, and pitch-lock survive page navigation and browser restart |
| Cross-origin frames | Speed is applied to every `<video>` and `<audio>` on the page including embedded iframes |
| Zero background load | Extension is inactive when the popup is closed; no background service worker |

---

## Setup

### Load as an unpacked extension (development)

1. Clone or download this repository.

   ```bash
   git clone https://github.com/Hritik-Kumar-dev/video-speed-controler.git
   cd video-speed-controler
   ```

2. Open Chrome and go to `chrome://extensions`.

3. Enable **Developer mode** (toggle in the top-right corner).

4. Click **Load unpacked** and select the project folder (the one that contains `manifest.json`).

5. The veloPlay icon appears in your toolbar. Pin it for easy access.

> No build step required — the extension is plain HTML, CSS, and JavaScript.

### Updating after a code change

Go back to `chrome://extensions` and click the **↺ (reload)** button on the veloPlay card, then refresh the tab you're testing on.

---

## Usage

1. Navigate to any page with a `<video>` or `<audio>` element (YouTube, Netflix, podcast players, etc.).
2. Click the veloPlay icon in the toolbar.
3. Drag the slider or click a preset to change playback speed.
4. Use the mouse wheel on the slider for fine ±0.05× adjustments.
5. Pick an audio mode under **Audio Processing**:
   - **Smart Clarity** *(recommended)* — adaptive DSP that tracks speed changes in real time.
   - **Voice Focus** — fixed presence boost and compression, good for podcasts at a fixed speed.
   - **Standard** — Web Audio connected but all nodes at neutral, minimal colouration.
   - **Original** — no Web Audio graph at all, identical to the browser's native output.
6. Toggle **Pitch lock** to keep or drop pitch preservation.
7. Hit **Reset to 1×** to return to normal speed instantly.

---

## File structure

```
speed-controller/
├── manifest.json          # Extension manifest (Manifest V3)
├── popup.html             # Popup UI markup and styles
├── popup.js               # Popup logic — slider, presets, storage, messaging
├── content.js             # Content script injected into every frame
├── audio-engine.js        # Web Audio DSP engine (Smart Clarity, Voice Focus, etc.)
├── audio-worklet.js       # AudioWorklet processor (utility, loaded on demand)
├── logo.svg               # veloPlay wordmark / icon
├── icons/
│   ├── icon16.png
│   ├── icon48.png
│   └── icon128.png
└── screenshots/
    ├── speed1.png          # Popup UI
    └── speed2.png          # Chrome extension manager card
```

---

## Permissions

| Permission | Why it's needed |
|---|---|
| `activeTab` | Read the active tab's id to target the right page |
| `scripting` | Execute the speed-setter in cross-origin frames |
| `storage` | Persist speed, mode, and pitch-lock across sessions |
| `<all_urls>` | Match host permission required for `scripting.executeScript` on any site |

---

## Browser compatibility

Tested on **Chrome 120+**. The extension targets Manifest V3 and uses `scripting.executeScript` with `allFrames: true`, which is a Chrome/Chromium API. It will not work on Firefox without modifications.

---

## License

MIT — see [LICENSE](LICENSE) if present, otherwise the code is free to use and modify.
