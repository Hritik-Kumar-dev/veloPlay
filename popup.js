"use strict";

// ── DOM refs ───────────────────────────────────────────────────────────────
const slider      = document.getElementById("speedSlider");
const valueLabel  = document.getElementById("speedValue");
const tierBadge   = document.getElementById("tierBadge");
const resetBtn    = document.getElementById("resetBtn");
const pitchBtn    = document.getElementById("pitchBtn");
const speedDownBtn = document.getElementById("speedDownBtn");
const speedUpBtn   = document.getElementById("speedUpBtn");
const presetBtns  = document.querySelectorAll(".preset-btn");
const modeBtns    = document.querySelectorAll(".mode-btn");

// ── Constants ──────────────────────────────────────────────────────────────
const SLIDER_MIN = parseFloat(slider.min);   // 0.07
const SLIDER_MAX = parseFloat(slider.max);   // 5

// Speed tier metadata – used for the badge and speed-value colour hint
const TIERS = [
  { max: 1.5,  cls: "tier-low",     label: "Normal"   },
  { max: 2.0,  cls: "tier-mid",     label: "Fast"     },
  { max: 3.0,  cls: "tier-high",    label: "Very Fast" },
  { max: 4.0,  cls: "tier-vhigh",   label: "High"     },
  { max: 5.0,  cls: "tier-xhigh",   label: "Extreme"  },
  { max: Infinity, cls: "tier-extreme", label: "Max"  },
];

function getTier(speed) {
  return TIERS.find((t) => speed < t.max) || TIERS[TIERS.length - 1];
}

// ── UI helpers ─────────────────────────────────────────────────────────────

function toPct(value) {
  return ((value - SLIDER_MIN) / (SLIDER_MAX - SLIDER_MIN)) * 100;
}

function updateSpeedUI(speed) {
  valueLabel.textContent = speed.toFixed(2);
  slider.style.setProperty("--pct", `${toPct(speed).toFixed(2)}%`);

  const tier = getTier(speed);
  tierBadge.textContent = tier.label;
  tierBadge.className   = `tier-badge ${tier.cls}`;

  presetBtns.forEach((btn) => {
    btn.classList.toggle("active", Math.abs(parseFloat(btn.dataset.speed) - speed) < 0.005);
  });
}

function updateModeUI(mode) {
  modeBtns.forEach((btn) => {
    btn.classList.toggle("active", btn.dataset.mode === mode);
  });
}

function updatePitchUI(on) {
  pitchBtn.textContent = `Pitch lock: ${on ? "on" : "off"}`;
  pitchBtn.classList.toggle("pitch-on", on);
}

// ── Dispatch helpers ───────────────────────────────────────────────────────

/**
 * Send a message to every frame of the active tab.
 * Uses scripting.executeScript as primary path (reaches cross-origin frames)
 * and falls back to sendMessage.
 */
function broadcast(msg) {
  chrome.tabs.query({ active: true, currentWindow: true }, (tabs) => {
    if (!tabs[0]) return;
    const tabId = tabs[0].id;

    if (msg.type === "SET_SPEED") {
      chrome.scripting.executeScript({
        target: { tabId, allFrames: true },
        func: (speed) => {
          // Native fallback path for frames where content script may not be active
          document.querySelectorAll("video, audio").forEach((el) => {
            try {
              el.playbackRate        = speed;
              el.defaultPlaybackRate = speed;
              if (el.preservesPitch       !== undefined) el.preservesPitch       = true;
              if (el.mozPreservesPitch    !== undefined) el.mozPreservesPitch    = true;
              if (el.webkitPreservesPitch !== undefined) el.webkitPreservesPitch = true;
            } catch (_) {}
          });
        },
        args: [msg.speed],
      }).catch(() => {});
    }

    // Also message the content script (which manages the full audio engine)
    chrome.tabs.sendMessage(tabId, msg).catch(() => {});
  });
}

function applySpeed(speed) {
  updateSpeedUI(speed);
  broadcast({ type: "SET_SPEED", speed });
  chrome.storage.local.set({ speed });
}

function applyMode(mode) {
  updateModeUI(mode);
  broadcast({ type: "SET_MODE", mode });
  chrome.storage.local.set({ mode });
}

function applyPitch(preservePitch) {
  updatePitchUI(preservePitch);
  broadcast({ type: "SET_PITCH", preservePitch });
  chrome.storage.local.set({ preservePitch });
}

// ── Slider ─────────────────────────────────────────────────────────────────

slider.addEventListener("input", () => {
  applySpeed(parseFloat(slider.value));
});

slider.addEventListener("wheel", (e) => {
  e.preventDefault();
  const delta = e.deltaY < 0 ? 0.05 : -0.05;
  const next  = Math.min(SLIDER_MAX, Math.max(SLIDER_MIN, parseFloat(slider.value) + delta));
  slider.value = next;
  applySpeed(next);
}, { passive: false });

// ── Presets ────────────────────────────────────────────────────────────────

presetBtns.forEach((btn) => {
  btn.addEventListener("click", () => {
    const speed = parseFloat(btn.dataset.speed);
    slider.value = speed;
    applySpeed(speed);
  });
});

// ── Mode buttons ───────────────────────────────────────────────────────────

modeBtns.forEach((btn) => {
  btn.addEventListener("click", () => {
    applyMode(btn.dataset.mode);
  });
});

// ── Reset / Pitch lock ─────────────────────────────────────────────────────

resetBtn.addEventListener("click", () => {
  slider.value = 1;
  applySpeed(1);
});

// ── Speed shortcut buttons ─────────────────────────────────────────────────

function stepSpeed(delta) {
  const next = Math.min(SLIDER_MAX, Math.max(SLIDER_MIN, parseFloat(slider.value) + delta));
  slider.value = next;
  applySpeed(next);
}

speedDownBtn.addEventListener("click", () => stepSpeed(-0.1));
speedUpBtn.addEventListener("click",   () => stepSpeed(+0.1));

let _pitchOn = true;
pitchBtn.addEventListener("click", () => {
  _pitchOn = !_pitchOn;
  applyPitch(_pitchOn);
});

// ── Init: restore from storage ─────────────────────────────────────────────

chrome.storage.local.get(["speed", "mode", "preservePitch"], (stored) => {
  const speed         = typeof stored.speed         === "number"  ? stored.speed         : 1;
  const mode          = typeof stored.mode          === "string"  ? stored.mode          : "smart";
  const preservePitch = typeof stored.preservePitch === "boolean" ? stored.preservePitch : true;

  _pitchOn = preservePitch;

  slider.value = Math.min(SLIDER_MAX, Math.max(SLIDER_MIN, speed));
  updateSpeedUI(speed);
  updateModeUI(mode);
  updatePitchUI(preservePitch);
});
