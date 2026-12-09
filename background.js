"use strict";

/**
 * background.js — service worker for veloPlay.
 *
 * Listens for keyboard commands registered in manifest.json:
 *   Ctrl+Alt+U  →  speed up   (+0.1×)
 *   Ctrl+Alt+O  →  speed down (−0.1×)
 *
 * Reads the current speed from storage, clamps it, saves it back,
 * then broadcasts SET_SPEED to every frame of the active tab.
 */

const MIN_SPEED  = 0.07;
const MAX_SPEED  = 5;
const STEP       = 0.1;

function clamp(v, lo, hi) { return Math.min(Math.max(v, lo), hi); }

chrome.commands.onCommand.addListener((command) => {
  if (command !== "speed-up" && command !== "speed-down") return;

  const delta = command === "speed-up" ? STEP : -STEP;

  chrome.storage.local.get(["speed"], (stored) => {
    const current = typeof stored.speed === "number" ? stored.speed : 1;
    const next    = clamp(Math.round((current + delta) * 100) / 100, MIN_SPEED, MAX_SPEED);

    chrome.storage.local.set({ speed: next });

    chrome.tabs.query({ active: true, currentWindow: true }, (tabs) => {
      if (!tabs[0]) return;
      const tabId = tabs[0].id;

      // Inject directly into all frames (works even if content script is busy)
      chrome.scripting.executeScript({
        target: { tabId, allFrames: true },
        func: (speed) => {
          document.querySelectorAll("video, audio").forEach((el) => {
            try {
              el.playbackRate        = speed;
              el.defaultPlaybackRate = speed;
            } catch (_) {}
          });
        },
        args: [next],
      }).catch(() => {});

      // Also message the content script so the full audio engine updates + shows toast
      chrome.tabs.sendMessage(tabId, { type: "SET_SPEED", speed: next }).catch(() => {});
      chrome.tabs.sendMessage(tabId, { type: "SHOW_TOAST", speed: next }).catch(() => {});
    });
  });
});
