"use strict";

/**
 * background.js — service worker for veloPlay.
 *
 * Listens for keyboard commands registered in manifest.json:
 *   Ctrl+Shift+Up   →  speed up   (+0.1×)
 *   Ctrl+Shift+Down →  speed down (−0.1×)
 *
 * Reads the current speed from storage, clamps it, saves it back,
 * then broadcasts SET_SPEED + SHOW_TOAST to every frame of the active tab.
 */

const MIN_SPEED = 0.07;
const MAX_SPEED = 5;
const STEP      = 0.1;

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

      // 1. Directly set playbackRate on every frame via executeScript (handles
      //    cross-origin iframes where sendMessage cannot reach).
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

      // 2. Inject the toast + audio-engine update into every frame by running
      //    a script that posts a message the in-page content script listens to.
      //    This avoids cross-origin sendMessage failures entirely.
      chrome.scripting.executeScript({
        target: { tabId, allFrames: true },
        func: (speed) => {
          // Dispatch a custom event that content.js catches
          window.dispatchEvent(new CustomEvent("__velo_speed__", { detail: { speed } }));
        },
        args: [next],
      }).catch(() => {});

      // 3. Also try sendMessage for the main frame (works on same-origin pages)
      chrome.tabs.sendMessage(tabId, { type: "SET_SPEED",  speed: next }).catch(() => {});
      chrome.tabs.sendMessage(tabId, { type: "SHOW_TOAST", speed: next }).catch(() => {});
    });
  });
});
