// Hukam Flow v6.3.1 - Standalone Core Version

const DEFAULT_DELAY_SECONDS = 20;

// ===== MULTI-TAB SUPPORT =====
let currentTabId = null;

// ===== AUTO MODE STATE =====
let autoModeEnabled = false;
let autoModeRetryCount = 0;
let autoModeBatchNumber = 1;
let autoModeStartTime = null;
let elapsedTimeInterval = null;

const UI_KEYS = { uiState: "ff_ui_state" };

function i18n(key, substitutions) { return chrome.i18n.getMessage(key, substitutions) || key; }

function applyI18n() {
  document.querySelectorAll("[data-i18n]").forEach(el => {
    const key = el.getAttribute("data-i18n");
    const msg = i18n(key);
    if (msg && msg !== key) el.textContent = msg;
  });
  document.querySelectorAll("[data-i18n-placeholder]").forEach(el => {
    const key = el.getAttribute("data-i18n-placeholder");
    const msg = i18n(key);
    if (msg && msg !== key) el.placeholder = msg;
  });
}

function $(id) { return document.getElementById(id); }

function setStatus(titleKey, descKey, substitutions) {
  const titleEl = $("statusTitle");
  const descEl = $("statusDesc");
  if (titleEl) titleEl.textContent = i18n(titleKey) || titleKey;
  if (descEl) descEl.textContent = descKey ? (i18n(descKey, substitutions) || descKey) : "";
}

function setStatusRaw(title, desc) {
  const titleEl = $("statusTitle");
  const descEl = $("statusDesc");
  if (titleEl) titleEl.textContent = title || "";
  if (descEl) descEl.textContent = desc || "";
}

function setMeta(text) {
  const metaEl = $("meta");
  if (metaEl) metaEl.textContent = text || "";
}

function countPrompts(text) {
  if (!text || !text.trim()) return 0;
  return text.split("\n").map(s => s.trim()).filter(Boolean).length;
}

function updatePromptCount() {
  const promptsEl = $("prompts");
  const count = promptsEl ? countPrompts(promptsEl.value) : 0;
  const countEl = $("promptCount");
  if (countEl) {
    countEl.textContent = count + (count === 1 ? " prompt" : " prompts");
    countEl.classList.remove("warning", "error");
  }
  return count;
}

// ===== AUTO MODE & ESTIMATED TIME FUNCTIONS =====
function calculateEstimatedTime(promptCount, delaySeconds) {
  const timePerPrompt = delaySeconds + 3;
  return promptCount * timePerPrompt;
}

function formatTime(seconds) {
  if (seconds < 0) return "--:--";
  const hours = Math.floor(seconds / 3600);
  const mins = Math.floor((seconds % 3600) / 60);
  const secs = Math.floor(seconds % 60);
  
  if (hours > 0) {
    return `${hours}h ${String(mins).padStart(2, '0')}m ${String(secs).padStart(2, '0')}s`;
  }
  return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
}

let countdownInterval = null;
let countdownEndTime = null;

async function startCountdown(totalSeconds) {
  stopCountdownInterval();
  countdownEndTime = Date.now() + (totalSeconds * 1000);
  
  if (currentTabId) {
    await chrome.runtime.sendMessage({ 
      action: "SET_COUNTDOWN", 
      tabId: currentTabId, 
      endTime: countdownEndTime 
    });
  }
  
  _startCountdownDisplay();
}

function resumeCountdown(savedEndTime) {
  stopCountdownInterval();
  const remaining = Math.floor((savedEndTime - Date.now()) / 1000);
  if (remaining <= 0) {
    countdownEndTime = null;
    return false;
  }
  countdownEndTime = savedEndTime;
  _startCountdownDisplay();
  return true;
}

function _startCountdownDisplay() {
  const timeValue = $("estimatedTimeValue");
  const timeLabel = $("timeLabel");
  const section = $("estimatedTimeSection");
  
  if (section) section.style.display = "block";
  if (timeLabel) timeLabel.textContent = i18n("remainingTime") || "Remaining time:";
  
  const initialRemaining = Math.max(0, Math.floor((countdownEndTime - Date.now()) / 1000));
  if (timeValue) timeValue.textContent = formatTime(initialRemaining);
  
  countdownInterval = setInterval(() => {
    const remaining = Math.max(0, Math.floor((countdownEndTime - Date.now()) / 1000));
    if (timeValue) {
      timeValue.textContent = formatTime(remaining);
      timeValue.style.color = (remaining <= 30) ? "#f59e0b" : "";
    }
    if (remaining <= 0) {
      stopCountdown();
    }
  }, 1000);
}

function stopCountdownInterval() {
  if (countdownInterval) {
    clearInterval(countdownInterval);
    countdownInterval = null;
  }
}

function stopCountdown() {
  stopCountdownInterval();
  countdownEndTime = null;
  
  if (currentTabId) {
    chrome.runtime.sendMessage({ action: "CLEAR_COUNTDOWN", tabId: currentTabId }).catch(() => {});
  }
  
  const timeValue = $("estimatedTimeValue");
  const timeLabel = $("timeLabel");
  const section = $("estimatedTimeSection");
  
  if (section) section.style.display = "block";
  if (timeValue) {
    timeValue.textContent = "00:00";
    timeValue.style.color = "#10b981";
  }
  if (timeLabel) timeLabel.textContent = i18n("completed") || "Completed:";
}

function startElapsedTimeCounter() {
  stopElapsedTimeCounter();
  autoModeStartTime = Date.now();
  const elapsedEl = $("elapsedTime");
  
  elapsedTimeInterval = setInterval(() => {
    if (!autoModeStartTime) {
      stopElapsedTimeCounter();
      return;
    }
    const elapsed = Math.floor((Date.now() - autoModeStartTime) / 1000);
    if (elapsedEl) {
      elapsedEl.textContent = `⏱️ ${formatTime(elapsed)}`;
    }
  }, 1000);
}

function stopElapsedTimeCounter() {
  if (elapsedTimeInterval) {
    clearInterval(elapsedTimeInterval);
    elapsedTimeInterval = null;
  }
}

function updateEstimatedTime() {
  if (countdownInterval) return;
  
  const promptsText = $("prompts")?.value || "";
  const prompts = promptsText.split("\n").map(s => s.trim()).filter(Boolean);
  const delay = parseInt($("delay")?.value || DEFAULT_DELAY_SECONDS, 10) || DEFAULT_DELAY_SECONDS;
  
  const section = $("estimatedTimeSection");
  const timeValue = $("estimatedTimeValue");
  const progressEl = $("progressMini");
  
  if (prompts.length === 0) {
    if (section) section.style.display = "none";
    return;
  }
  
  const totalSeconds = calculateEstimatedTime(prompts.length, delay);
  if (section) section.style.display = "block";
  if (timeValue) timeValue.textContent = formatTime(totalSeconds);
  if (progressEl) progressEl.textContent = `${prompts.length} prompts`;
}

function updateBatchInfo(batchNum, retryNum, promptCount) {
  autoModeBatchNumber = batchNum || 1;
  autoModeRetryCount = retryNum || 0;
  
  const progressEl = $("progressMini");
  if (progressEl && promptCount) {
    progressEl.textContent = `${promptCount} prompts`;
  }
}

function toggleAutoMode(enabled) {
  autoModeEnabled = enabled;
  const autoModeBtn = $("autoModeBtn");
  const autoModeStatus = $("autoModeStatus");
  const autoModeToggle = $("autoModeToggle");
  const autoModeDesc = $("autoModeDesc");
  const startBtn = $("btnStart");
  const downloadBtn = $("btnDownload");
  const downloadHelp = document.querySelector(".download-help");
  
  if (autoModeBtn) {
    autoModeBtn.classList.toggle("active", enabled);
  }
  if (autoModeStatus) {
    autoModeStatus.textContent = enabled ? "ON" : "OFF";
  }
  if (autoModeDesc) {
    autoModeDesc.style.display = enabled ? "block" : "none";
  }
  if (autoModeToggle) {
    autoModeToggle.checked = enabled;
  }
  if (downloadBtn) {
    downloadBtn.style.display = enabled ? "none" : "inline-block";
  }
  if (downloadHelp) {
    downloadHelp.style.display = enabled ? "none" : "block";
  }
  if (startBtn) {
    if (enabled) {
      startBtn.classList.add("auto-mode-active");
      startBtn.textContent = "🤖 " + (i18n("btnStartAuto") || "Start Auto");
    } else {
      startBtn.classList.remove("auto-mode-active");
      startBtn.textContent = i18n("btnStart") || "Start Automation";
    }
  }
  
  updateEstimatedTime();
  saveUiState({ autoModeEnabled: enabled });
  chrome.runtime.sendMessage({ action: "SET_AUTO_MODE", enabled }).catch(() => {});
}

// ===== UI STATE PER TAB =====
function getUiStateKey() {
  return currentTabId ? `ff_ui_state_${currentTabId}` : UI_KEYS.uiState;
}

async function loadUiState() { 
  const key = getUiStateKey();
  const r = await chrome.storage.local.get([key]); 
  return r[key] || {}; 
}

async function saveUiState(partial) { 
  const key = getUiStateKey();
  const curr = await loadUiState(); 
  await chrome.storage.local.set({ [key]: { ...curr, ...partial } }); 
}

function appendLogLine(line) { 
  const el = $("logs"); 
  if (!el) return;
  const wasAtBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 50;
  el.textContent = (el.textContent ? el.textContent + "\n" : "") + line; 
  if (wasAtBottom) {
    el.scrollTop = el.scrollHeight; 
  }
}

let _hydrateLogsPreserveScroll = false;

async function hydrateLogs() { 
  const resp = await chrome.runtime.sendMessage({ action: "GET_LOGS", tabId: currentTabId }); 
  if (!resp?.ok) return; 
  const el = $("logs");
  if (!el) return;
  const oldScrollTop = el.scrollTop;
  const wasAtBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 50;
  el.textContent = ""; 
  for (const l of resp.logs || []) {
    el.textContent = (el.textContent ? el.textContent + "\n" : "") + "[" + new Date(l.ts).toLocaleTimeString() + "] " + l.message;
  }
  if (!wasAtBottom && _hydrateLogsPreserveScroll) {
    el.scrollTop = oldScrollTop;
  } else {
    el.scrollTop = el.scrollHeight;
  }
  _hydrateLogsPreserveScroll = true;
}

async function hydrateProgress() { 
  const resp = await chrome.runtime.sendMessage({ action: "GET_PROGRESS", tabId: currentTabId }); 
  const p = resp?.progress; 
  if (!p || !p.stats) {
    setStatusRaw("—", "");
    return;
  }
  const s = p.stats || {}; 
  const translatedPhase = translatePhase(p.phase || "-");
  setStatusRaw(
    i18n("progressFormat", [String(s.sent || 0), String(s.total || 0), String(s.ready || 0), String(s.downloaded || 0)]), 
    i18n("phaseLabel", [translatedPhase])
  ); 
}

function translatePhase(phase) {
  const phaseMap = {
    "sending": i18n("phaseSending"),
    "mapping": i18n("phaseMapping"),
    "downloading": i18n("phaseDownloading"),
    "ready": i18n("phaseReady"),
    "complete": i18n("phaseCompleted"),
    "completed": i18n("phaseCompleted"),
    "paused": i18n("phasePaused"),
    "error": i18n("phaseError"),
    "retrying": i18n("phaseRetrying")
  };
  return phaseMap[phase] || phase;
}

async function startAutomationFromPopup() {
  try {
    const tabs = await chrome.tabs.query({ active: true, currentWindow: true });
    if (tabs[0]?.id) {
      currentTabId = tabs[0].id;
    }
  } catch (e) {}
  
  const promptsRaw = $("prompts")?.value || "";
  const prompts = promptsRaw.split("\n").map(s => s.trim()).filter(Boolean);
  if (!prompts.length) { setStatus("errorNoPrompts", "errorNoPromptsDesc"); return; }
  const delay = parseInt($("delay")?.value || DEFAULT_DELAY_SECONDS, 10) || DEFAULT_DELAY_SECONDS;
  const folderName = ($("folderName")?.value || "").trim() || "flow-videos";
  
  if (!window.__FF_IS_AUTO_RETRY__) {
    autoModeRetryCount = 0;
    autoModeBatchNumber = 1;
    startElapsedTimeCounter();
    
    const totalSeconds = calculateEstimatedTime(prompts.length, delay);
    await startCountdown(totalSeconds);
  } else {
    autoModeBatchNumber++;
    const totalSeconds = calculateEstimatedTime(prompts.length, delay);
    await startCountdown(totalSeconds);
  }
  
  updateBatchInfo(autoModeBatchNumber, autoModeRetryCount, prompts.length);
  await saveUiState({ promptsRaw, delay, folderName, autoModeEnabled });
  setStatus("statusStarting", "statusStartingDesc");
  
  const resp = await chrome.runtime.sendMessage({ 
    action: "START_AUTOMATION", 
    prompts,
    tabId: currentTabId,
    settings: { 
      delay, 
      folderName,
      autoMode: autoModeEnabled,
      retryCount: autoModeRetryCount,
      batchNumber: autoModeBatchNumber
    } 
  });
  
  if (!resp?.ok) {
    stopCountdown();
    if (resp?.error === "ABRA_UMA_PAGINA_WEB" || resp?.error === "OPEN_GOOGLE_LABS") {
      setStatus("errorOpenGoogleLabs", "errorOpenGoogleLabsDesc");
      return;
    }
    setStatus("errorStartFailed", null);
    if ($("statusDesc")) $("statusDesc").textContent = resp?.error || i18n("errorUnknown");
    return;
  }
  setStatus("statusRunning", "statusRunningDesc");
}

async function stopAutomationFromPopup() { 
  await chrome.runtime.sendMessage({ action: "STOP_AUTOMATION", tabId: currentTabId }); 
  setStatus("statusStopping", "statusStoppingDesc"); 
  stopCountdown();
}

async function downloadAllFromPopup() {
  const folderName = ($("folderName")?.value || "").trim();
  const resp = await chrome.runtime.sendMessage({ action: "DOWNLOAD_ALL", folderName, tabId: currentTabId });
  if (!resp?.ok) {
    if (resp?.error === "ABRA_UMA_PAGINA_WEB" || resp?.error === "OPEN_GOOGLE_LABS") {
      setStatus("errorOpenGoogleLabs", "errorOpenGoogleLabsDesc");
      return;
    }
    setStatus("errorDownloadFailed", null);
    if ($("statusDesc")) $("statusDesc").textContent = resp?.error || i18n("errorUnknown");
    return;
  }
  setStatus("statusDownloading", "statusDownloadingDesc");
  hideFailedPromptsSection();
}

// ===== Failed Prompts Section =====
function showFailedPromptsSection(gaps, failedPromptsText) {
  const section = $("failedPromptsSection");
  if (!section) return;
  
  const numbersEl = $("failedNumbersList");
  const textEl = $("failedPromptsText");
  
  if (numbersEl) {
    const missingLabel = i18n("failedMissing") || "Missing";
    numbersEl.textContent = `${missingLabel}: prompts ${gaps.map(g => g.number).sort((a,b) => a-b).join(", ")}`;
  }
  
  if (textEl) {
    textEl.value = failedPromptsText || gaps.map(g => g.promptText).filter(Boolean).join("\n");
  }
  
  section.style.display = "block";
  
  if (!section.dataset.listenersAdded) {
    section.dataset.listenersAdded = "true";
    
    $("btnToggleFailedDetails")?.addEventListener("click", () => {
      const details = $("failedDetails");
      const btn = $("btnToggleFailedDetails");
      if (details.classList.contains("hidden")) {
        details.classList.remove("hidden");
        btn.textContent = "▼";
      } else {
        details.classList.add("hidden");
        btn.textContent = "▶";
      }
    });
    
    $("failedHeader")?.addEventListener("click", (e) => {
      if (e.target.id !== "btnToggleFailedDetails") {
        $("btnToggleFailedDetails")?.click();
      }
    });
    
    $("btnCopyFailedPrompts")?.addEventListener("click", async () => {
      const text = $("failedPromptsText")?.value || window.__FF_FAILED_PROMPTS__ || "";
      await navigator.clipboard.writeText(text);
      const btn = $("btnCopyFailedPrompts");
      btn.classList.add("copied");
      btn.textContent = "✅ Copied!";
      setTimeout(() => {
        btn.classList.remove("copied");
        btn.textContent = "📋 Copy Prompts";
      }, 2000);
    });
    
    $("btnCopyFailedNumbers")?.addEventListener("click", async () => {
      const numbers = (window.__FF_FAILED_NUMBERS__ || []).join(", ");
      await navigator.clipboard.writeText(numbers);
      const btn = $("btnCopyFailedNumbers");
      btn.classList.add("copied");
      btn.textContent = "✅ Copied!";
      setTimeout(() => {
        btn.classList.remove("copied");
        btn.textContent = "📋 Copy Numbers";
      }, 2000);
    });
  }
}

function hideFailedPromptsSection() {
  const section = $("failedPromptsSection");
  if (section) {
    section.style.display = "none";
  }
  window.__FF_FAILED_PROMPTS__ = "";
  window.__FF_FAILED_NUMBERS__ = [];
}

function showApp() {
  const appBox = $("appBox");
  if (appBox) appBox.style.display = "block";
}

async function init() {
  try {
    const tabs = await chrome.tabs.query({ active: true, currentWindow: true });
    currentTabId = tabs[0]?.id || null;
  } catch (e) {
    currentTabId = null;
  }
  
  applyI18n();
  showApp();
  
  const ui = await loadUiState();
  if ($("delay")) $("delay").value = ui.delay ?? DEFAULT_DELAY_SECONDS;
  if ($("folderName")) $("folderName").value = ui.folderName ?? "flow-videos";
  if ($("prompts")) $("prompts").value = ui.promptsRaw ?? "";
  updatePromptCount();
  
  autoModeEnabled = ui.autoModeEnabled ?? true;
  
  const autoModeBtn = $("autoModeBtn");
  if (autoModeBtn) {
    autoModeBtn.addEventListener("click", () => {
      toggleAutoMode(!autoModeEnabled);
    });
  }
  
  const autoModeToggle = $("autoModeToggle");
  if (autoModeToggle) {
    autoModeToggle.checked = autoModeEnabled;
    autoModeToggle.addEventListener("change", (e) => {
      toggleAutoMode(e.target.checked);
    });
  }
  
  toggleAutoMode(autoModeEnabled);
  
  $("delay")?.addEventListener("input", updateEstimatedTime);
  $("prompts")?.addEventListener("input", updateEstimatedTime);

  $("btnStart")?.addEventListener("click", startAutomationFromPopup);
  $("btnStop")?.addEventListener("click", stopAutomationFromPopup);
  $("btnDownload")?.addEventListener("click", downloadAllFromPopup);
  
  // Emergency Download
  $("btnEmergencyDownload")?.addEventListener("click", async () => {
    const folderName = ($("folderName")?.value || "").trim() || "flow-download";
    setStatus("statusDownloading", "statusDownloadingDesc");
    
    try {
      const resp = await chrome.runtime.sendMessage({ 
        action: "EMERGENCY_DOWNLOAD", 
        folderName,
        tabId: currentTabId
      });
      if (!resp?.ok) {
        setStatus("errorDownloadFailed", null);
        if ($("statusDesc")) $("statusDesc").textContent = resp?.error || i18n("errorUnknown");
      }
    } catch (e) {
      setStatus("errorDownloadFailed", null);
      if ($("statusDesc")) $("statusDesc").textContent = e?.message || i18n("errorUnknown");
    }
  });
  
  $("btnNewSession")?.addEventListener("click", async () => {
    if (!confirm(i18n("confirmNewSession") || "This will clear all session data and allow you to start fresh. Continue?")) return;
    
    await chrome.runtime.sendMessage({ action: "CLEAR_SESSION", tabId: currentTabId });
    await chrome.runtime.sendMessage({ action: "CLEAR_LOGS", tabId: currentTabId });
    
    if ($("logs")) $("logs").textContent = "";
    if ($("prompts")) $("prompts").value = "";
    updatePromptCount();
    hideFailedPromptsSection();
    setStatus("statusTitle", "statusDefault");
    setMeta("");
    
    await saveUiState({ promptsRaw: "" });
    appendLogLine("🔄 " + (i18n("sessionCleared") || "Session cleared. Ready for new automation."));

    if (currentTabId) {
      try { await chrome.tabs.reload(currentTabId); } catch (_) {}
    }
  });

  $("btnClearLogs")?.addEventListener("click", async () => { 
    await chrome.runtime.sendMessage({ action: "CLEAR_LOGS", tabId: currentTabId }); 
    if ($("logs")) $("logs").textContent = ""; 
  });

  $("delay")?.addEventListener("change", async () => {
    const newDelay = parseInt($("delay").value, 10) || DEFAULT_DELAY_SECONDS;
    saveUiState({ delay: newDelay });
    try {
      const tabs = await chrome.tabs.query({ active: true, currentWindow: true });
      if (tabs[0]?.id) {
        chrome.tabs.sendMessage(tabs[0].id, { action: "UPDATE_DELAY", delay: newDelay }).catch(() => {});
      }
    } catch (e) {}
  });

  $("folderName")?.addEventListener("input", () => saveUiState({ folderName: $("folderName").value }));
  $("prompts")?.addEventListener("input", () => { 
    saveUiState({ promptsRaw: $("prompts").value }); 
    updatePromptCount(); 
  });

  // Direct initialization of logs and progress without auth
  await hydrateLogs();
  await hydrateProgress();
  
  // Auto-refresh: updates status and logs every 2 seconds while popup is open
  const refreshInterval = setInterval(async () => {
    try {
      await hydrateLogs();
      await hydrateProgress();
      
      const result = await chrome.runtime.sendMessage({ action: "GET_DOWNLOAD_RESULT", tabId: currentTabId });
      if (result?.ok && result?.result) {
        const dr = result.result;
        if (dr.gaps && dr.gaps.length > 0 && (Date.now() - dr.timestamp < 5 * 60 * 1000)) {
          window.__FF_FAILED_PROMPTS__ = dr.failedPromptsText || '';
          window.__FF_FAILED_NUMBERS__ = dr.gapNumbers || [];
          showFailedPromptsSection(dr.gaps, dr.failedPromptsText);
        }
      }
    } catch {}
  }, 2000);
  
  window.addEventListener('unload', () => clearInterval(refreshInterval));
  
  try {
    const result = await chrome.runtime.sendMessage({ action: "GET_DOWNLOAD_RESULT", tabId: currentTabId });
    if (result?.ok && result?.result) {
      const dr = result.result;
      if (dr.gaps && dr.gaps.length > 0 && (Date.now() - dr.timestamp < 30 * 60 * 1000)) {
        window.__FF_FAILED_PROMPTS__ = dr.failedPromptsText || '';
        window.__FF_FAILED_NUMBERS__ = dr.gapNumbers || [];
        showFailedPromptsSection(dr.gaps, dr.failedPromptsText);
      }
    }
  } catch {}
  
  // Restore countdown from background
  try {
    const resp = await chrome.runtime.sendMessage({ action: "GET_PROGRESS", tabId: currentTabId });
    const progress = resp?.progress;
    
    if (progress) {
      if (progress.countdownEndTime && progress.countdownEndTime > Date.now()) {
        resumeCountdown(progress.countdownEndTime);
        startElapsedTimeCounter();
      } else if (progress.phase === "complete" || progress.phase === "ready") {
        const section = $("estimatedTimeSection");
        const timeValue = $("estimatedTimeValue");
        const timeLabel = $("timeLabel");
        if (section) section.style.display = "block";
        if (timeValue) {
          timeValue.textContent = "00:00";
          timeValue.style.color = "#10b981";
        }
        if (timeLabel) timeLabel.textContent = i18n("completed") || "Completed:";
      }
      
      if (progress.batchNumber || progress.retryCount) {
        autoModeBatchNumber = progress.batchNumber || 1;
        autoModeRetryCount = progress.retryCount || 0;
        updateBatchInfo(autoModeBatchNumber, autoModeRetryCount, progress.stats?.total || 0);
      }
    }
  } catch (e) {}

  chrome.runtime.onMessage.addListener(async (msg) => {
    if (!msg.tabId) return;
    
    let activeTabId;
    try {
      const tabs = await chrome.tabs.query({ active: true, currentWindow: true });
      activeTabId = tabs[0]?.id;
    } catch {
      return;
    }
    
    if (msg.tabId !== activeTabId) return;
    if (currentTabId !== activeTabId) currentTabId = activeTabId;
    
    if (msg.action === "addLog") {
      appendLogLine("[" + new Date().toLocaleTimeString() + "] " + msg.message);
    }
    
    if (msg.action === "updateProgress") {
      const s = msg.stats || {};
      const translatedPhase = translatePhase(msg.phase || "-");
      setStatusRaw(
        i18n("progressFormat", [String(s.sent||0), String(s.total||0), String(s.ready||0), String(s.downloaded||0)]),
        i18n("phaseLabel", [translatedPhase])
      );
    }
    
    if (msg.action === "allVideosReady") {
      setStatus("statusReady", "statusReadyDesc", [String(msg.count), String(msg.total)]);
      if (msg.failedCount > 0) {
        appendLogLine(`⚠️ ${msg.failedCount} prompt(s) had issues during sending`);
      }
    }
    if (msg.action === "downloadComplete") {
      const stats = msg.stats || {};
      const downloadBtn = $("btnDownload");
      const downloadHelp = document.querySelector(".download-help");
      if (!autoModeEnabled) {
        if (downloadBtn) downloadBtn.style.display = "inline-block";
        if (downloadHelp) downloadHelp.style.display = "block";
      }
      
      if (msg.gaps && msg.gaps.length > 0) {
        setStatusRaw(
          `✅ Download: ${stats.downloaded}/${stats.total}`,
          `⚠️ ${msg.gaps.length} failed: prompts ${msg.gapNumbers.join(', ')}`
        );
        
        window.__FF_FAILED_PROMPTS__ = msg.failedPromptsText || '';
        window.__FF_FAILED_NUMBERS__ = msg.gapNumbers || [];
        showFailedPromptsSection(msg.gaps, msg.failedPromptsText);
        
        if (autoModeEnabled && msg.failedPromptsText && msg.failedPromptsText.trim()) {
          autoModeRetryCount++;
          
          appendLogLine(`━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━`);
          appendLogLine(`🤖 AUTO MODE: Batch ${autoModeBatchNumber} complete`);
          appendLogLine(`🔄 Retry #${autoModeRetryCount} will start automatically...`);
          appendLogLine(`━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━`);
          
          if ($("prompts")) $("prompts").value = msg.failedPromptsText;
          updatePromptCount();
          updateEstimatedTime();
          updateBatchInfo(autoModeBatchNumber + 1, autoModeRetryCount, msg.gaps.length);
          saveUiState({ promptsRaw: msg.failedPromptsText });
        }
      } else {
        setStatus("statusComplete", "statusCompleteDesc");
        hideFailedPromptsSection();
        stopElapsedTimeCounter();
        
        if (autoModeEnabled && autoModeStartTime) {
          const totalTime = Math.round((Date.now() - autoModeStartTime) / 1000);
          
          appendLogLine(`━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━`);
          appendLogLine(`🎉 AUTO MODE COMPLETE!`);
          appendLogLine(`⏱️ Total time: ${formatTime(totalTime)}`);
          appendLogLine(`📦 Batches: ${autoModeBatchNumber}`);
          appendLogLine(`🔄 Retries: ${autoModeRetryCount}`);
          appendLogLine(`━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━`);
          
          setStatusRaw(
            `🎉 ${i18n("statusComplete") || "Complete!"}`,
            `Time: ${formatTime(totalTime)} | Batches: ${autoModeBatchNumber} | Retries: ${autoModeRetryCount}`
          );
          
          autoModeRetryCount = 0;
          autoModeBatchNumber = 1;
          autoModeStartTime = null;
          
          const section = $("estimatedTimeSection");
          if (section) section.style.display = "none";
        }
      }
    }
    
    if (msg.action === "autoDownloadTrigger" && autoModeEnabled) {
      appendLogLine("🤖 AUTO MODE: Download starting...");
    }
    
    if (msg.action === "autoDownloadComplete") {
      appendLogLine("🤖 AUTO MODE: Download phase complete");
    }
    
    if (msg.action === "autoRetryStarted") {
      autoModeBatchNumber = msg.batchNumber || (autoModeBatchNumber + 1);
      autoModeRetryCount = msg.retryCount || (autoModeRetryCount + 1);
      
      if (msg.prompts && msg.prompts.length > 0) {
        if ($("prompts")) $("prompts").value = msg.prompts.join('\n');
        updatePromptCount();
      }
      
      const delay = parseInt($("delay")?.value) || 3;
      const promptCount = msg.prompts?.length || 1;
      const totalSeconds = calculateEstimatedTime(promptCount, delay);
      startCountdown(totalSeconds);
      
      updateBatchInfo(autoModeBatchNumber, autoModeRetryCount, promptCount);
      setStatusRaw(
        `🔄 Retry #${autoModeRetryCount}`,
        `Batch ${autoModeBatchNumber} - ${promptCount} prompt(s)`
      );
    }
  });
}

init();

// Detect active tab change
let lastKnownTabId = null;

async function syncWithActiveTab() {
  try {
    const tabs = await chrome.tabs.query({ active: true, currentWindow: true });
    const activeTabId = tabs[0]?.id;
    
    if (activeTabId && activeTabId !== currentTabId) {
      currentTabId = activeTabId;
      lastKnownTabId = activeTabId;
      
      window.__FF_FAILED_PROMPTS__ = "";
      window.__FF_FAILED_NUMBERS__ = [];
      hideFailedPromptsSection();
      
      stopCountdownInterval();
      stopElapsedTimeCounter();
      
      const ui = await loadUiState();
      if ($("delay")) $("delay").value = ui.delay ?? DEFAULT_DELAY_SECONDS;
      if ($("folderName")) $("folderName").value = ui.folderName ?? "flow-videos";
      if ($("prompts")) $("prompts").value = ui.promptsRaw ?? "";
      updatePromptCount();
      
      if ($("logs")) $("logs").textContent = "";
      await hydrateLogs();
      await hydrateProgress();
      
      let shouldShowEstimatedTime = true;
      try {
        const resp = await chrome.runtime.sendMessage({ action: "GET_PROGRESS", tabId: activeTabId });
        const progress = resp?.progress;
        
        if (progress) {
          if (progress.countdownEndTime && progress.countdownEndTime > Date.now()) {
            resumeCountdown(progress.countdownEndTime);
            startElapsedTimeCounter();
            shouldShowEstimatedTime = false;
          } else if (progress.phase === "complete" || progress.phase === "ready" || !progress.isRunning) {
            const section = $("estimatedTimeSection");
            const timeValue = $("estimatedTimeValue");
            const timeLabel = $("timeLabel");
            if (section) section.style.display = "block";
            if (timeValue) {
              timeValue.textContent = "00:00";
              timeValue.style.color = "#10b981";
            }
            if (timeLabel) timeLabel.textContent = i18n("completed") || "Completed:";
            shouldShowEstimatedTime = false;
          } else if (progress.phase && progress.phase !== "idle" && progress.isRunning) {
            shouldShowEstimatedTime = true;
          }
          
          if (progress.batchNumber || progress.retryCount) {
            updateBatchInfo(progress.batchNumber || 1, progress.retryCount || 0, progress.stats?.total || 0);
          }
        } else {
          shouldShowEstimatedTime = true;
        }
      } catch (e) {}
      
      autoModeEnabled = ui.autoModeEnabled ?? true;
      if (shouldShowEstimatedTime) {
        toggleAutoMode(autoModeEnabled);
      } else {
        const startBtn = $("btnStart");
        if (startBtn) {
          if (autoModeEnabled) {
            startBtn.classList.add("auto-mode-active");
            startBtn.textContent = "🤖 " + (i18n("btnStartAuto") || "Start Full Auto");
          } else {
            startBtn.classList.remove("auto-mode-active");
            startBtn.textContent = i18n("btnStart") || "Start Automation";
          }
        }
        saveUiState({ autoModeEnabled });
      }
    }
  } catch (e) {}
}

chrome.tabs.onActivated.addListener(() => syncWithActiveTab());
chrome.windows.onFocusChanged.addListener((windowId) => {
  if (windowId !== chrome.windows.WINDOW_ID_NONE) syncWithActiveTab();
});

setInterval(syncWithActiveTab, 500);

(function ffMostrarVersao() {
  try {
    const el = document.getElementById("ffVersion");
    if (el) el.textContent = "v" + chrome.runtime.getManifest().version;
  } catch (_) {}
})();

(function ffPastaDownload() {
  try {
    const btn = document.getElementById("btnDownloadSettings");
    if (btn) {
      btn.addEventListener("click", () => {
        chrome.runtime.sendMessage({ action: "FF_OPEN_DOWNLOAD_SETTINGS" }).catch(() => {});
      });
    }
  } catch (_) {}
})();
