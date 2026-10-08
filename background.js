// Hukam Flow - Background Service Worker (MV3)
// Standalone Core Automation Engine (Downloads, Timers, Multi-Tab, Keep-Awake)

console.log("🚀 Hukam Flow Background Service Worker loaded (v6.3.1 - Standalone Core)");

// ===== AUTOMATIC STORAGE CLEANUP =====
async function cleanupOldStorage() {
  try {
    const openTabs = await chrome.tabs.query({});
    const openTabIds = new Set(openTabs.map(t => String(t.id)));
    
    const storage = await chrome.storage.local.get(null);
    const keys = Object.keys(storage);
    const now = Date.now();
    const MAX_AGE = 72 * 60 * 60 * 1000; // 72 hours
    const keysToRemove = [];
    
    for (const key of keys) {
      if (key.startsWith('ff_backup_') || key.startsWith('ff_session_') || key.startsWith('ff_logs_') || key.startsWith('ff_progress_')) {
        const tabIdMatch = key.match(/(\d+)$/);
        const tabId = tabIdMatch ? tabIdMatch[1] : null;
        
        if (tabId && openTabIds.has(tabId)) {
          continue;
        }
        
        const data = storage[key];
        if (data?.timestamp && (now - data.timestamp) > MAX_AGE) {
          keysToRemove.push(key);
        } else if (data?.lastUpdate && (now - data.lastUpdate) > MAX_AGE) {
          keysToRemove.push(key);
        }
      }
      
      if (key === 'ff_persistent_backup') {
        const data = storage[key];
        if (data?.timestamp && (now - data.timestamp) > MAX_AGE) {
          keysToRemove.push(key);
        }
      }
    }
    
    if (keysToRemove.length > 0) {
      await chrome.storage.local.remove(keysToRemove);
      console.log(`[FF] 🧹 Cleanup: ${keysToRemove.length} closed tab entries removed`);
    }
    
    const bytesInUse = await chrome.storage.local.getBytesInUse(null);
    const maxBytes = chrome.storage.local.QUOTA_BYTES || 10485760;
    if (bytesInUse > maxBytes * 0.95) {
      const closedTabBackups = keys.filter(k => {
        if (!k.startsWith('ff_backup_') && !k.startsWith('ff_session_')) return false;
        const tabIdMatch = k.match(/(\d+)$/);
        const tabId = tabIdMatch ? tabIdMatch[1] : null;
        return !tabId || !openTabIds.has(tabId);
      });
      
      if (closedTabBackups.length > 0) {
        await chrome.storage.local.remove(closedTabBackups);
        console.log(`[FF] ⚠️ Storage critical - Closed tab backups removed`);
      }
    }
  } catch (e) {
    console.log("[FF] Storage cleanup error:", e.message);
  }
}

cleanupOldStorage();
const STORAGE_CLEANUP_ALARM = "ff_storage_cleanup";
try { chrome.alarms.create(STORAGE_CLEANUP_ALARM, { periodInMinutes: 60 }); } catch (_) {}

// ===== SIDE PANEL: Open panel on action click =====
chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true }).catch(() => {});

// ===== MV3 Persistent State =====
const FF_STATE_KEY = "ff_state_v1";

// ===== MULTI-TAB SUPPORT =====
const FF_TAB_STATES = new Map();

function getTabState(tabId) {
  if (!FF_TAB_STATES.has(tabId)) {
    FF_TAB_STATES.set(tabId, {
      folder: "flow-videos",
      videoCounter: 0,
      imgCounter: 0,
      lastVideoTs: 0,
      lastImgTs: 0
    });
  }
  return FF_TAB_STATES.get(tabId);
}

function setTabFolder(tabId, folder) {
  const state = getTabState(tabId);
  state.folder = ff_sanitizeFolderName(folder);
  return state.folder;
}

function cleanupClosedTabs() {
  chrome.tabs.query({}, (tabs) => {
    const openTabIds = new Set(tabs.map(t => t.id));
    for (const tabId of FF_TAB_STATES.keys()) {
      if (!openTabIds.has(tabId)) {
        FF_TAB_STATES.delete(tabId);
      }
    }
  });
}

setInterval(cleanupClosedTabs, 5 * 60 * 1000);

chrome.tabs.onRemoved.addListener((tabId) => {
  if (FF_TAB_STATES.has(tabId)) {
    FF_TAB_STATES.delete(tabId);
  }
});

let FF_CURRENT_FOLDER = "flow-videos";
let FF_IMG_COUNTER = 0;
let FF_VIDEO_COUNTER = 0;

// Download deduplication window (prevents firing identical download twice)
const FF_RECENT_DOWNLOAD_KEYS = new Map();
function ff_recentKeySeen(key, windowMs = 2 * 60 * 1000) {
  const now = Date.now();
  for (const [k, ts] of FF_RECENT_DOWNLOAD_KEYS) {
    if (now - ts > windowMs) FF_RECENT_DOWNLOAD_KEYS.delete(k);
  }
  if (!key) return false;
  const last = FF_RECENT_DOWNLOAD_KEYS.get(key);
  if (last && now - last <= windowMs) return true;
  FF_RECENT_DOWNLOAD_KEYS.set(key, now);
  return false;
}

let FF_ACTIVE_UNTIL = 0;

function ff_sanitizeFolderName(name) {
  let s = String(name || "").trim();
  if (!s) return "flow-videos";

  s = s.replace(/\\/g, "/");
  const partes = s.split("/")
    .map((p) => p.trim())
    .filter((p) => p && p !== "." && p !== "..")
    .map((p) => p.replace(/^[a-zA-Z]:$/, ""))
    .map((p) => p.replace(/[<>:"|?*\x00-\x1f]/g, "_"))
    .filter(Boolean);

  const limpo = partes.slice(0, 5).join("/");
  return limpo || "flow-videos";
}

async function ff_loadState() {
  try {
    const data = await chrome.storage.local.get(FF_STATE_KEY);
    const state = data?.[FF_STATE_KEY] || {};
    if (state.folderName) FF_CURRENT_FOLDER = ff_sanitizeFolderName(state.folderName);
  } catch {}
}

async function ff_saveFolder(folderName) {
  try {
    await chrome.storage.local.set({
      [FF_STATE_KEY]: { folderName: ff_sanitizeFolderName(folderName) }
    });
  } catch {}
}

ff_loadState();

// Tracks explicit downloads initiated by the extension
const FF_EXPLICIT_FILENAME_DOWNLOADS = new Map();

setInterval(() => {
  const now = Date.now();
  for (const [id, data] of FF_EXPLICIT_FILENAME_DOWNLOADS) {
    if (now - data.ts > 5 * 60 * 1000) {
      FF_EXPLICIT_FILENAME_DOWNLOADS.delete(id);
    }
  }
}, 60000);

// Renaming listener for downloads
chrome.downloads.onDeterminingFilename.addListener((item, suggest) => {
  try {
    if (!FF_ACTIVE_UNTIL || Date.now() > FF_ACTIVE_UNTIL) return;

    const mime = String(item?.mime || "").toLowerCase();
    const url  = String(item?.url  || "");
    const fn   = String(item?.filename || "");
    const downloadId = item?.id;

    const isImage = mime.startsWith("image/") || /\.(png|jpe?g|webp)$/i.test(fn) || /\.(png|jpe?g|webp)(\?|#|$)/i.test(url);
    const isVideo = mime.startsWith("video/") || /\.(mp4|webm|mov|mkv)$/i.test(fn) || /\.(mp4|webm|mov|mkv)(\?|#|$)/i.test(url);

    if (!isImage && !isVideo) return;

    // PRIORITY 1: Explicit filename registered for this download by the extension
    if (downloadId && FF_EXPLICIT_FILENAME_DOWNLOADS.has(downloadId)) {
      const explicit = FF_EXPLICIT_FILENAME_DOWNLOADS.get(downloadId);
      suggest({ filename: explicit.filename, conflictAction: "uniquify" });
      FF_EXPLICIT_FILENAME_DOWNLOADS.delete(downloadId);
      return;
    }

    // PRIORITY 2: If download filename already has directory structure, preserve it
    if (typeof fn === "string" && fn.includes("/")) {
      suggest({ filename: fn, conflictAction: "uniquify" });
      return;
    }

    // PRIORITY 3: Place filename in the active download folder
    if (typeof fn === "string" && fn.length > 0) {
      const folder = ff_sanitizeFolderName(FF_CURRENT_FOLDER);
      suggest({ filename: `${folder}/${fn}`, conflictAction: "uniquify" });
      return;
    }
  } catch (e) {
    console.error("📥 [DL] Error determining filename:", e);
    try { suggest(); } catch {}
  }
});

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function clamp(n, min, max) {
  return Math.min(max, Math.max(min, n));
}

function jitteredDelayMs(avgMs, jitterMs) {
  const avg = Number(avgMs) || 0;
  const jit = Math.max(0, Number(jitterMs) || 0);
  const min = Math.max(0, avg - jit);
  const max = avg + jit;
  return Math.round(min + Math.random() * (max - min));
}

async function getPacingConfig() {
  const defaults = { avgDelayMs: 12000, jitterMs: 2000 };
  const cfg = await chrome.storage.local.get(defaults);
  cfg.avgDelayMs = clamp(Number(cfg.avgDelayMs) || 12000, 0, 300000);
  cfg.jitterMs = clamp(Number(cfg.jitterMs) || 2000, 0, 60000);
  cfg.jitterMs = Math.min(cfg.jitterMs, cfg.avgDelayMs);
  return cfg;
}

const STORE_KEYS = {
  logs: "ff_logs",
  session: "ff_session",
  progress: "automationProgress",
  downloadResult: "ff_download_result",
};

function getLogsKey(tabId) {
  return tabId ? `ff_logs_${tabId}` : STORE_KEYS.logs;
}

function getProgressKey(tabId) {
  return tabId ? `ff_progress_${tabId}` : STORE_KEYS.progress;
}

function getDownloadResultKey(tabId) {
  return tabId ? `ff_download_result_${tabId}` : STORE_KEYS.downloadResult;
}

const LOGS_MAX = 500;

function nowMs() {
  return Date.now();
}

async function getStored(key) {
  const r = await chrome.storage.local.get([key]);
  return r[key];
}

async function setStored(obj) {
  await chrome.storage.local.set(obj);
}

async function clearStored(keys) {
  await chrome.storage.local.remove(keys);
}

// ===== Persistent Logs per Tab =====
async function appendLog(entry, tabId = null) {
  const key = getLogsKey(tabId);
  const logs = (await getStored(key)) || [];
  logs.push({ ...entry, ts: nowMs() });
  const trimmed = logs.slice(-LOGS_MAX);
  await setStored({ [key]: trimmed });
  return trimmed;
}

async function getLogs(tabId = null) {
  const key = getLogsKey(tabId);
  return (await getStored(key)) || [];
}

async function clearLogs(tabId = null) {
  const key = getLogsKey(tabId);
  await setStored({ [key]: [] });
}

// ===== Persistent Progress per Tab =====
async function getProgress(tabId = null) {
  const key = getProgressKey(tabId);
  return (await getStored(key)) || null;
}

async function setProgress(progress, tabId = null) {
  const key = getProgressKey(tabId);
  await setStored({ [key]: progress });
}

// ===== Countdown per Tab =====
function getCountdownKey(tabId) {
  return tabId ? `ff_countdown_${tabId}` : "ff_countdown";
}

async function getCountdownEndTime(tabId = null) {
  const key = getCountdownKey(tabId);
  return (await getStored(key)) || null;
}

async function setCountdownEndTime(endTime, tabId = null) {
  const key = getCountdownKey(tabId);
  await setStored({ [key]: endTime });
}

async function clearCountdownEndTime(tabId = null) {
  const key = getCountdownKey(tabId);
  await chrome.storage.local.remove([key]);
}

// ===== Download Results per Tab =====
async function getDownloadResult(tabId = null) {
  const key = getDownloadResultKey(tabId);
  return (await getStored(key)) || null;
}

async function setDownloadResult(result, tabId = null) {
  const key = getDownloadResultKey(tabId);
  await setStored({ [key]: result });
}

// ===== Session per Tab =====
function getSessionKey(tabId) {
  return tabId ? `ff_session_${tabId}` : STORE_KEYS.session;
}

async function getSession(tabId = null) {
  if (tabId) {
    return (await getStored(getSessionKey(tabId))) || null;
  }
  return (await getStored(STORE_KEYS.session)) || null;
}

async function setSession(session, tabId = null) {
  const key = tabId ? getSessionKey(tabId) : (session?.tabId ? getSessionKey(session.tabId) : STORE_KEYS.session);
  await setStored({ [key]: session });
  
  if (session?.tabId) {
    const globalSession = await getStored(STORE_KEYS.session);
    if (!globalSession || globalSession.tabId === session.tabId || !globalSession.isRunning) {
      await setStored({ [STORE_KEYS.session]: session });
    }
  }
}

async function clearSession(tabId = null) {
  if (tabId) {
    await clearStored([getSessionKey(tabId)]);
    const globalSession = await getStored(STORE_KEYS.session);
    if (globalSession?.tabId === tabId) {
      await clearStored([STORE_KEYS.session]);
    }
  } else {
    await clearStored([STORE_KEYS.session]);
  }
}

// ===== DOWNLOAD VIDEO =====
function downloadVideo(url, filename, sendResponse) {
  try {
    let downloadUrl = url;
    if (url && url.startsWith('/fx/')) {
      downloadUrl = 'https://flow.google.com' + url;
    }

    const baseFolder = ff_sanitizeFolderName(FF_CURRENT_FOLDER || "flow-videos");
    let outName = (filename || "").trim();
    if (!/\.[a-z0-9]{2,5}$/i.test(outName)) {
      const extMatch = String(downloadUrl).match(/\.([a-z0-9]{2,5})(?:\?|#|$)/i);
      const ext = (extMatch && extMatch[1]) ? extMatch[1].toLowerCase() : "mp4";
      outName = outName ? `${outName}.${ext}` : `video_${Date.now()}.${ext}`;
    }
    if (!outName.includes("/")) outName = `${baseFolder}/${outName}`;
    outName = outName.replace(/^[/\\]+/, "");

    if (!globalThis.__FF_DL_WAITERS) {
      globalThis.__FF_DL_WAITERS = new Map();
      chrome.downloads.onChanged.addListener((delta) => {
        try {
          if (!delta || typeof delta.id !== "number") return;
          const waiter = globalThis.__FF_DL_WAITERS.get(delta.id);
          if (!waiter) return;
          const state = delta.state?.current;
          if (state === "complete") {
            clearTimeout(waiter.timer);
            globalThis.__FF_DL_WAITERS.delete(delta.id);
            waiter.done({ ok: true, success: true, downloadId: delta.id });
          } else if (state === "interrupted") {
            clearTimeout(waiter.timer);
            globalThis.__FF_DL_WAITERS.delete(delta.id);
            waiter.done({ ok: false, success: false, downloadId: delta.id, error: "Download interrupted" });
          }
        } catch (_) {}
      });
    }

    chrome.downloads.download(
      { url: downloadUrl, filename: outName, saveAs: false, conflictAction: "uniquify" },
      (downloadId) => {
        const err = chrome.runtime.lastError;
        if (err || !downloadId) {
          sendResponse({ ok: false, success: false, error: err?.message || "Download failed" });
          return;
        }

        FF_EXPLICIT_FILENAME_DOWNLOADS.set(downloadId, { filename: outName, ts: Date.now() });

        const timeoutMs = 10 * 60 * 1000;
        const timer = setTimeout(() => {
          globalThis.__FF_DL_WAITERS.delete(downloadId);
          FF_EXPLICIT_FILENAME_DOWNLOADS.delete(downloadId);
          sendResponse({ ok: false, success: false, downloadId, error: "Download timeout" });
        }, timeoutMs);

        globalThis.__FF_DL_WAITERS.set(downloadId, {
          timer,
          done: (payload) => {
            FF_EXPLICIT_FILENAME_DOWNLOADS.delete(downloadId);
            if (payload.success && payload.ok) {
              chrome.downloads.search({ id: downloadId }, (items) => {
                const item = items?.[0];
                const fileSize = item?.fileSize ?? -1;
                const mime = item?.mime || "";
                if (mime.includes("text/html") || mime.includes("text/xml") || mime.includes("application/xhtml")) {
                  chrome.downloads.removeFile(downloadId, () => {
                    chrome.downloads.erase({ id: downloadId }, () => {});
                  });
                  sendResponse({ ok: false, success: false, downloadId, error: "HTML response (not a video)" });
                } else {
                  sendResponse({ ...payload, fileSize });
                }
              });
            } else {
              sendResponse(payload);
            }
          }
        });

        chrome.downloads.search({ id: downloadId }, (items) => {
          const it = items && items[0];
          if (!it) return;
          const waiter = globalThis.__FF_DL_WAITERS.get(downloadId);
          if (!waiter) return;
          if (it.state === "complete") {
            clearTimeout(waiter.timer);
            globalThis.__FF_DL_WAITERS.delete(downloadId);
            FF_EXPLICIT_FILENAME_DOWNLOADS.delete(downloadId);
            waiter.done({ ok: true, success: true, downloadId });
          } else if (it.state === "interrupted") {
            clearTimeout(waiter.timer);
            globalThis.__FF_DL_WAITERS.delete(downloadId);
            FF_EXPLICIT_FILENAME_DOWNLOADS.delete(downloadId);
            waiter.done({ ok: false, success: false, downloadId, error: "Download interrupted" });
          }
        });
      }
    );
  } catch (e) {
    sendResponse({ ok: false, success: false, error: e?.message || "Download failed" });
  }
}

// ===== DOWNLOAD IMAGE =====
function downloadImage(url, filename, sendResponse) {
  try {
    const baseFolder = ff_sanitizeFolderName(FF_CURRENT_FOLDER || "flow-videos");
    let outName = (filename || "").trim();
    if (!/\.[a-z0-9]{2,5}$/i.test(outName)) {
      const extMatch = String(url).match(/\.([a-z0-9]{2,5})(?:\?|#|$)/i);
      const ext = (extMatch && extMatch[1]) ? extMatch[1].toLowerCase() : "png";
      outName = outName ? `${outName}.${ext}` : `image_${Date.now()}.${ext}`;
    }
    if (!outName.includes("/")) outName = `${baseFolder}/${outName}`;
    outName = outName.replace(/^[/\\]+/, "");

    chrome.downloads.download(
      {
        url,
        filename: outName,
        saveAs: false,
        conflictAction: "uniquify"
      },
      (downloadId) => {
        const err = chrome.runtime.lastError;
        if (err) {
          sendResponse({ ok: false, success: false, error: err.message });
        } else {
          if (downloadId) {
            FF_EXPLICIT_FILENAME_DOWNLOADS.set(downloadId, {
              filename: outName,
              ts: Date.now()
            });
          }
          sendResponse({ ok: true, success: true, downloadId });
        }
      }
    );
  } catch (e) {
    sendResponse({ ok: false, success: false, error: e.message });
  }
}

function isGoogleLabsUrl(url) {
  if (typeof url !== "string") return false;
  return url.startsWith("https://flow.google.com") || url.startsWith("https://labs.google/fx");
}

async function getActiveTab() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  return tab || null;
}

async function ensureContentScript(tabId) {
  try {
    const tab = await chrome.tabs.get(tabId);
    if (!tab?.url || !isGoogleLabsUrl(tab.url)) {
      console.warn("⚠️ Tab is not Google Flow, skipping script injection:", tab?.url);
      return false;
    }
  } catch (e) {
    console.warn("⚠️ Error verifying tab:", e?.message);
    return false;
  }

  const tryPing = async () => {
    try {
      const response = await chrome.tabs.sendMessage(tabId, { action: "PING" });
      return response?.ok === true;
    } catch {
      return false;
    }
  };
  
  if (await tryPing()) {
    return true;
  }
  
  try {
    await chrome.scripting.executeScript({
      target: { tabId },
      files: ["content.js"],
    });
  } catch (e) {
    console.warn("⚠️ Failed to inject content.js:", e?.message || e);
    return false;
  }
  
  for (let i = 0; i < 10; i++) {
    await sleep(300);
    if (await tryPing()) {
      return true;
    }
  }
  
  console.warn("⚠️ Content script injected but did not reply to PING");
  return false;
}

// ===== KEEPALIVE & POWER =====
const KEEPALIVE_ALARM = "ff_keepalive";
const KEEPALIVE_INTERVAL_MINUTES = 0.4;

async function startKeepalive() {
  await chrome.alarms.create(KEEPALIVE_ALARM, {
    periodInMinutes: KEEPALIVE_INTERVAL_MINUTES
  });
  try { chrome.power.requestKeepAwake('display'); } catch {}
}

async function stopKeepalive() {
  await chrome.alarms.clear(KEEPALIVE_ALARM);
  try { chrome.power.releaseKeepAwake(); } catch {}
}

async function checkAndMaintainAutomation() {
  const session = await getSession();
  const tabId = session?.tabId || null;
  const progress = await getProgress(tabId);
  
  if (!progress?.isRunning) {
    await stopKeepalive();
    return;
  }
  
  if (!tabId) {
    await stopKeepalive();
    return;
  }
  
  try {
    await chrome.tabs.sendMessage(tabId, { action: "TICK" });
  } catch (e) {
    await ensureContentScript(session.tabId);
  }
}

// ===== Main Message Router =====
chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  // Timer relay for Chrome MV3 background tab throttling bypass
  if (message.action === 'FF_WAIT') {
    const ms = Math.min(Number(message.ms) || 0, 25000);
    const requestId = message.requestId;
    const tabId = sender?.tab?.id;
    if (tabId && requestId) {
      setTimeout(() => {
        chrome.tabs.sendMessage(tabId, { type: 'FF_WAIT_DONE', requestId }).catch(() => {});
      }, ms);
    }
    sendResponse({ ok: true });
    return false;
  }

  // Inject page_hook.js into MAIN world
  if (message?.type === "FF_INJECT_PAGE_HOOK") {
    const tabId = sender?.tab?.id;
    if (!tabId) {
      sendResponse({ ok: false, error: "no tabId" });
      return true;
    }
    chrome.scripting.executeScript({
      target: { tabId },
      files: ["page_hook.js"],
      world: "MAIN"
    }).then(() => {
      try { sendResponse({ ok: true }); } catch {}
    }).catch((e) => {
      console.warn("FF_INJECT_PAGE_HOOK failed", e);
      try { sendResponse({ ok: false }); } catch {}
    });
    return true;
  }

  // DOWNLOAD IMAGE - Direct Execution (no license check)
  if (message.action === "downloadImage") {
    const url = message.url;
    const filename = message.filename;
    const requestId = message.requestId;
    const tabId = sender?.tab?.id;
    
    const sendReply = (response) => {
      if (tabId && requestId) {
        chrome.tabs.sendMessage(tabId, {
          type: "FF_DOWNLOAD_RESPONSE",
          requestId,
          response
        }).catch(() => {});
      }
      try { sendResponse(response); } catch {}
    };

    const key = String(filename || url || "");
    if (ff_recentKeySeen(key)) {
      sendReply({ ok: true, success: true, skipped: true });
      return true;
    }

    const baseFolder = ff_sanitizeFolderName(FF_CURRENT_FOLDER || "flow-videos");
    let outName = (filename || "").trim();
    if (!outName.includes("/")) outName = `${baseFolder}/${outName}`;

    chrome.downloads.download({
      url,
      filename: outName,
      saveAs: false,
      conflictAction: "uniquify"
    }, (downloadId) => {
      if (chrome.runtime.lastError || !downloadId) {
        sendReply({ ok: false, success: false, error: chrome.runtime.lastError?.message || "Download failed" });
        return;
      }
      
      FF_EXPLICIT_FILENAME_DOWNLOADS.set(downloadId, { filename: outName, ts: Date.now() });
      
      if (requestId) {
        if (!globalThis.__FF_DL_ID_MAP) globalThis.__FF_DL_ID_MAP = new Map();
        globalThis.__FF_DL_ID_MAP.set(requestId, downloadId);
      }
      
      const checkComplete = () => {
        chrome.downloads.search({ id: downloadId }, (items) => {
          const item = items && items[0];
          if (!item) {
            sendReply({ ok: false, success: false, error: "Download not found" });
            return;
          }
          
          if (item.state === "complete") {
            sendReply({ ok: true, success: true, downloadId });
          } else if (item.state === "interrupted") {
            sendReply({ ok: false, success: false, error: "Download interrupted" });
          } else {
            setTimeout(checkComplete, 500);
          }
        });
      };
      setTimeout(checkComplete, 500);
    });

    return true;
  }

  // DOWNLOAD VIDEO - Direct Execution (no license check)
  if (message.action === "downloadVideo") {
    const url = message.url;
    const filename = message.filename;
    const requestId = message.requestId;
    const tabId = sender?.tab?.id;
    
    const sendReply = (response) => {
      if (tabId && requestId) {
        chrome.tabs.sendMessage(tabId, {
          type: "FF_DOWNLOAD_RESPONSE",
          requestId,
          response
        }).catch(() => {});
      }
      try { sendResponse(response); } catch {}
    };

    const key = String(filename || url || "");
    if (ff_recentKeySeen(key)) {
      sendReply({ ok: true, success: true, skipped: true });
      return true;
    }

    downloadVideo(url, filename, (result) => {
      if (result?.downloadId && requestId) {
        if (!globalThis.__FF_DL_ID_MAP) globalThis.__FF_DL_ID_MAP = new Map();
        globalThis.__FF_DL_ID_MAP.set(requestId, result.downloadId);
      }
      if (!result?.ok && key) {
        FF_RECENT_DOWNLOAD_KEYS.delete(key);
      }
      sendReply(result);
      if (globalThis.__FF_DL_ID_MAP && requestId) {
        globalThis.__FF_DL_ID_MAP.delete(requestId);
      }
    });
    
    return true;
  }

  // CHECK_DOWNLOAD_STATUS
  if (message.action === "CHECK_DOWNLOAD_STATUS") {
    const { requestId: checkRequestId, downloadId: checkDownloadId } = message;
    let dlId = checkDownloadId;
    if (!dlId && checkRequestId && globalThis.__FF_DL_ID_MAP) {
      dlId = globalThis.__FF_DL_ID_MAP.get(checkRequestId);
    }

    if (!dlId) {
      sendResponse({ status: "unknown" });
      return false;
    }

    chrome.downloads.search({ id: dlId }, (items) => {
      const item = items && items[0];
      if (!item) {
        sendResponse({ status: "unknown" });
        return;
      }
      if (item.state === "complete") {
        sendResponse({ status: "complete", ok: true, success: true, fileSize: item.fileSize ?? -1 });
      } else if (item.state === "interrupted") {
        sendResponse({ status: "interrupted", ok: false, error: item.error || "Download interrupted" });
      } else {
        sendResponse({ status: "in_progress", bytesReceived: item.bytesReceived, totalBytes: item.totalBytes });
      }
    });
    return true;
  }

  // FF_FOLDER_SYNC
  try {
    const act = String(message?.action || "");
    if (act || message?.folderName || message?.downloadFolder || message?.settings?.folderName || message?.settings?.downloadFolder) {
      FF_ACTIVE_UNTIL = Date.now() + 30 * 60 * 1000;
    }
    const f = message?.folderName || message?.downloadFolder || message?.settings?.folderName || message?.settings?.downloadFolder;
    if (f) {
      const tabId = sender?.tab?.id;
      if (tabId) {
        setTabFolder(tabId, f);
      }
      FF_CURRENT_FOLDER = ff_sanitizeFolderName(f);
      ff_saveFolder(FF_CURRENT_FOLDER);
    }
  } catch (e) {}

  (async () => {
    try {
      if (message.action === "GET_TAB_ID") {
        const tabId = sender?.tab?.id || null;
        sendResponse({ ok: true, tabId });
        return;
      }

      // LOGS
      if (message.action === "addLog") {
        const tabId = message.tabId || sender?.tab?.id || null;
        await appendLog({ type: message.type || "info", message: message.message || "" }, tabId);
        sendResponse({ ok: true });
        return;
      }

      if (message.action === "GET_LOGS") {
        const tabId = message.tabId || sender?.tab?.id || null;
        const logs = await getLogs(tabId);
        sendResponse({ ok: true, logs });
        return;
      }

      if (message.action === "CLEAR_LOGS") {
        const tabId = message.tabId || sender?.tab?.id || null;
        await clearLogs(tabId);
        sendResponse({ ok: true });
        return;
      }

      // PROGRESS
      if (message.action === "updateProgress") {
        const tabId = message.tabId || sender?.tab?.id || null;
        if (message?.stats) {
          const statusTitle = (typeof message.statusTitle === "string")
            ? message.statusTitle
            : (message.phase === "complete"
                ? "Download complete"
                : (message.phase === "downloading" ? "Downloading…" : ""));

          const statusDetail = (typeof message.statusDetail === "string")
            ? message.statusDetail
            : (message.phase === "downloading" ? "Download started." : "");

          message.statusTitle = statusTitle;
          message.statusDetail = statusDetail;
          
          await setProgress({
            stats: message.stats,
            phase: message.phase,
            currentIndex: message.currentIndex,
            totalPrompts: message.totalPrompts,
            isRunning: (typeof message.isRunning === "boolean" ? message.isRunning : message.phase !== "complete"),
            statusTitle: message.statusTitle,
            statusDetail: message.statusDetail,
            lastUpdate: nowMs(),
          }, tabId);
        }
        sendResponse({ ok: true });
        return;
      }

      if (message.action === "GET_PROGRESS") {
        const tabId = message.tabId || sender?.tab?.id || null;
        const p = await getProgress(tabId);
        const countdownEndTime = await getCountdownEndTime(tabId);
        sendResponse({ ok: true, progress: p ? { ...p, countdownEndTime } : null });
        return;
      }

      // COUNTDOWN
      if (message.action === "SET_COUNTDOWN") {
        const tabId = message.tabId || sender?.tab?.id || null;
        await setCountdownEndTime(message.endTime, tabId);
        sendResponse({ ok: true });
        return;
      }

      if (message.action === "CLEAR_COUNTDOWN") {
        const tabId = message.tabId || sender?.tab?.id || null;
        await clearCountdownEndTime(tabId);
        sendResponse({ ok: true });
        return;
      }

      // DOWNLOAD COMPLETE
      if (message.action === "downloadComplete") {
        const tabId = message.tabId || sender?.tab?.id || null;
        await setDownloadResult({
          stats: message.stats,
          gaps: message.gaps || [],
          gapNumbers: message.gapNumbers || [],
          failedPromptsText: message.failedPromptsText || "",
          timestamp: Date.now()
        }, tabId);
        
        try {
          chrome.runtime.sendMessage(message);
        } catch {}
        
        sendResponse({ ok: true });
        return;
      }

      // GET DOWNLOAD RESULT
      if (message.action === "GET_DOWNLOAD_RESULT") {
        const tabId = message.tabId || sender?.tab?.id || null;
        const result = await getDownloadResult(tabId);
        sendResponse({ ok: true, result: result || null });
        return;
      }

      // CLEAR SESSION
      if (message.action === "CLEAR_SESSION") {
        const tabId = message.tabId || sender?.tab?.id || null;
        const keysToRemove = [
          "ff_session",
          "ff_automation_session",
          "ff_prompt_history"
        ];
        
        if (tabId) {
          keysToRemove.push(
            `ff_logs_${tabId}`,
            `ff_progress_${tabId}`,
            `ff_download_result_${tabId}`,
            `ff_ui_state_${tabId}`
          );
        } else {
          keysToRemove.push(
            "ff_logs",
            "automationProgress",
            "ff_download_result"
          );
        }
        
        await chrome.storage.local.remove(keysToRemove);
        FF_VIDEO_COUNTER = 0;
        FF_IMG_COUNTER = 0;
        
        sendResponse({ ok: true });
        return;
      }

      // AUTO MODE
      if (message.action === "SET_AUTO_MODE") {
        await setStored({ ff_auto_mode: { enabled: message.enabled, ts: Date.now() } });
        sendResponse({ ok: true });
        return;
      }

      if (message.action === "FF_OPEN_DOWNLOAD_SETTINGS") {
        chrome.tabs.create({ url: "chrome://settings/downloads" }).catch(() => {});
        sendResponse({ ok: true });
        return;
      }

      if (message.action === "FF_BATCH_START") {
        startKeepalive().catch(() => {});
        sendResponse({ ok: true });
        return;
      }

      if (message.action === "FF_BATCH_END") {
        stopKeepalive().catch(() => {});
        sendResponse({ ok: true });
        return;
      }

      // START AUTOMATION (Runs immediately, no license gate)
      if (message.action === "START_AUTOMATION") {
        let targetTabId = message.tabId;
        let tab;
        
        if (targetTabId) {
          try {
            tab = await chrome.tabs.get(targetTabId);
          } catch (e) {
            tab = null;
          }
        }
        
        if (!tab) {
          tab = await getActiveTab();
          targetTabId = tab?.id;
        }
        
        if (!targetTabId || !tab || !isGoogleLabsUrl(tab.url)) {
          sendResponse({ ok: false, error: "OPEN_GOOGLE_LABS" });
          return;
        }

        await setSession({
          tabId: targetTabId,
          startedAt: nowMs(),
          prompts: message.prompts || [],
          settings: message.settings || {},
          phase: "sending",
          isRunning: true,
        }, targetTabId);

        const ready = await ensureContentScript(targetTabId);
        if (!ready) {
          sendResponse({ ok: false, error: "CONTENT_NOT_READY" });
          return;
        }

        await startKeepalive();

        await chrome.tabs.sendMessage(targetTabId, {
          action: "startAutomation",
          prompts: message.prompts || [],
          settings: message.settings || {},
        });

        sendResponse({ ok: true });
        return;
      }

      // STOP AUTOMATION
      if (message.action === "STOP_AUTOMATION") {
        await stopKeepalive();
        
        let tab = await getActiveTab();
        const sess = await getSession();
        const tabId = message.tabId || (tab?.id && isGoogleLabsUrl(tab.url)) ? tab.id : sess?.tabId;
        
        if (tabId) {
          try {
            await chrome.tabs.sendMessage(tabId, { action: "stopAutomation" });
          } catch {}
        }
        
        if (sess) await setSession({ ...sess, isRunning: false, phase: "stopped" });
        
        const progress = await getProgress(tabId);
        if (progress) {
          await setProgress({ ...progress, isRunning: false }, tabId);
        }
        
        sendResponse({ ok: true });
        return;
      }

      // DOWNLOAD ALL
      if (message.action === "DOWNLOAD_ALL") {
        let targetTabId = message.tabId;
        let tab;
        
        if (targetTabId) {
          try {
            tab = await chrome.tabs.get(targetTabId);
          } catch (e) {
            tab = null;
          }
        }
        
        if (!tab) {
          tab = await getActiveTab();
          targetTabId = tab?.id;
        }
        
        if (!targetTabId || !tab || !isGoogleLabsUrl(tab.url)) {
          sendResponse({ ok: false, error: "OPEN_GOOGLE_LABS" });
          return;
        }
        const ready = await ensureContentScript(targetTabId);
        if (!ready) {
          sendResponse({ ok: false, error: "CONTENT_NOT_READY" });
          return;
        }
        await chrome.tabs.sendMessage(targetTabId, { action: "downloadAll", folderName: message.folderName });
        sendResponse({ ok: true });
        return;
      }

      // EMERGENCY DOWNLOAD
      if (message.action === "EMERGENCY_DOWNLOAD") {
        let targetTabId = message.tabId;
        let tab;
        
        if (targetTabId) {
          try {
            tab = await chrome.tabs.get(targetTabId);
          } catch (e) {
            tab = null;
          }
        }
        
        if (!tab) {
          tab = await getActiveTab();
          targetTabId = tab?.id;
        }
        
        if (!targetTabId || !tab || !isGoogleLabsUrl(tab.url)) {
          sendResponse({ ok: false, error: "OPEN_GOOGLE_LABS" });
          return;
        }
        const ready = await ensureContentScript(targetTabId);
        if (!ready) {
          sendResponse({ ok: false, error: "CONTENT_NOT_READY" });
          return;
        }
        await chrome.tabs.sendMessage(targetTabId, { action: "emergencyDownload", folderName: message.folderName });
        sendResponse({ ok: true });
        return;
      }

      // EXPORT URLS
      if (message.action === "EXPORT_URLS") {
        let tab = await getActiveTab();
        if (!tab?.id || !isGoogleLabsUrl(tab.url)) {
          sendResponse({ ok: false, error: "OPEN_GOOGLE_LABS" });
          return;
        }
        const ready = await ensureContentScript(tab.id);
        if (!ready) {
          sendResponse({ ok: false, error: "CONTENT_NOT_READY" });
          return;
        }
        
        try {
          const resp = await chrome.tabs.sendMessage(tab.id, { 
            action: "exportUrls", 
            folderName: message.folderName 
          });
          sendResponse(resp);
        } catch (e) {
          sendResponse({ ok: false, error: e?.message || "Failed to export URLs" });
        }
        return;
      }

      // DOWNLOAD DATA URL
      if (message.action === "DOWNLOAD_DATA_URL") {
        try {
          const downloadId = await chrome.downloads.download({
            url: message.dataUrl,
            filename: message.filename || "export.txt",
            saveAs: false,
            conflictAction: "uniquify"
          });
          sendResponse({ ok: true, downloadId });
        } catch (e) {
          sendResponse({ ok: false, error: e?.message || "Download failed" });
        }
        return;
      }

      sendResponse({ ok: false, error: "Unknown action" });
    } catch (e) {
      sendResponse({ ok: false, error: e?.message || "Error" });
    }
  })();

  return true;
});

// Alarm Handler (Keepalive & Maintenance)
chrome.alarms.onAlarm.addListener(async (alarm) => {
  if (alarm.name === KEEPALIVE_ALARM) {
    await checkAndMaintainAutomation();
  } else if (alarm.name === STORAGE_CLEANUP_ALARM) {
    await cleanupOldStorage();
  }
});

// Startup & Install Listeners
chrome.runtime.onInstalled.addListener(() => {
  console.log("✅ Hukam Flow ready (v6.3.1 - Standalone Core)");
});

chrome.runtime.onStartup.addListener(async () => {
  const progress = await getStored(STORE_KEYS.progress);
  if (progress?.isRunning) {
    await startKeepalive();
  }
});