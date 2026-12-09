"use strict";

/**
 * background.js — service worker for veloPlay.
 *
 * Ctrl+Shift+Up   → speed up   (+0.1×)
 * Ctrl+Shift+Down → speed down (−0.1×)
 */

const MIN_SPEED = 0.07;
const MAX_SPEED = 5;
const STEP      = 0.1;

function clamp(v, lo, hi) { return Math.min(Math.max(v, lo), hi); }

chrome.commands.onCommand.addListener((command) => {
  console.log("[veloPlay] command fired:", command);

  if (command !== "speed-up" && command !== "speed-down") return;

  const delta = command === "speed-up" ? STEP : -STEP;

  chrome.storage.local.get(["speed"], (stored) => {
    const current = typeof stored.speed === "number" ? stored.speed : 1;
    const next    = clamp(Math.round((current + delta) * 100) / 100, MIN_SPEED, MAX_SPEED);

    console.log("[veloPlay] speed:", current, "→", next);
    chrome.storage.local.set({ speed: next });

    chrome.tabs.query({ active: true, currentWindow: true }, (tabs) => {
      if (!tabs || !tabs[0]) {
        console.warn("[veloPlay] no active tab found");
        return;
      }

      const tabId = tabs[0].id;
      console.log("[veloPlay] targeting tab", tabId, tabs[0].url);

      // Inject into ALL frames directly — this is the most reliable path.
      // Sets playbackRate and fires the toast via a window custom event.
      chrome.scripting.executeScript({
        target: { tabId, allFrames: true },
        func: (speed) => {
          // Set playbackRate on every media element in this frame
          document.querySelectorAll("video, audio").forEach((el) => {
            try {
              el.playbackRate        = speed;
              el.defaultPlaybackRate = speed;
            } catch (_) {}
          });

          // Tell content.js about the new speed (toast + audio engine)
          window.dispatchEvent(
            new CustomEvent("__velo_speed__", { detail: { speed } })
          );
        },
        args: [next],
      }).then(() => {
        console.log("[veloPlay] executeScript succeeded");
      }).catch((err) => {
        console.error("[veloPlay] executeScript failed:", err);
      });
    });
  });
});
