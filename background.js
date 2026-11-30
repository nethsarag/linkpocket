import { CONFIG } from "./config.js";
import { signInFlow } from "./auth.js";
import { currentUser, syncAll, syncInfo } from "./api.js";
import { notifyNewNote } from "./notify.js";

// The popup closes when the Google sign-in window opens, so the OAuth PKCE flow runs here.
chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (sender.id !== chrome.runtime.id) return;

  if (msg?.type === "lp:signin") {
    signInFlow(!!msg.interactive)
      .then((user) => sendResponse({ ok: true, user }))
      .catch((e) => sendResponse({ ok: false, error: e.message || "Sign-in failed." }));
    return true;
  }

  if (msg?.type === "lp:sync") {
    runSync(!!msg.notify)
      .then((res) => sendResponse(res))
      .catch((e) => sendResponse({ ok: false, error: e.message || "Sync failed." }));
    return true;
  }
});

// ---- Hourly auto-sync (saves free-tier database requests) ----
const ALARM = "lp-hourly-sync";
const LEGACY_ALARM = "lp-check-notes";
const PERIOD_MINUTES = Math.max(15, Number(CONFIG.AUTO_SYNC_MINUTES) || 60);

function ensureHourlyAlarm() {
  chrome.alarms.clear(LEGACY_ALARM, () => {});
  chrome.alarms.get(ALARM, (existing) => {
    if (!existing || existing.periodInMinutes !== PERIOD_MINUTES) {
      chrome.alarms.create(ALARM, {
        delayInMinutes: PERIOD_MINUTES,
        periodInMinutes: PERIOD_MINUTES,
      });
    }
  });
}

chrome.runtime.onInstalled.addListener(ensureHourlyAlarm);
chrome.runtime.onStartup.addListener(ensureHourlyAlarm);
ensureHourlyAlarm();

async function runSync(notify = true) {
  const me = await currentUser();
  if (!me) return { ok: false, offline: false, pending: 0, newNotes: [] };
  if (typeof navigator !== "undefined" && navigator.onLine === false) {
    const info = await syncInfo();
    return { ok: false, offline: true, pending: info.pending, newNotes: [] };
  }
  const res = await syncAll({ notify });
  if (notify && res?.newNotes?.length) {
    for (const item of res.newNotes) {
      notifyNewNote(item.folderName, item.note, item.byEmail, false);
    }
  }
  return res;
}

chrome.alarms.onAlarm.addListener((a) => {
  if (a.name === ALARM) {
    runSync(true).catch(() => {});
  }
});

// When connection returns, only sync automatically if an hour has elapsed or local changes are waiting.
self.addEventListener("online", async () => {
  try {
    const me = await currentUser();
    if (!me) return;
    const { pending, lastSyncedAt } = await syncInfo();
    const elapsed = Date.now() - (lastSyncedAt || 0);
    if (pending > 0 || elapsed >= PERIOD_MINUTES * 60 * 1000) {
      await runSync(true);
    }
  } catch {}
});
