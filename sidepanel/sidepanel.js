// AutoFlow Side Panel Script
'use strict';

// ─── Port connection to background ────────────────────────────────────────────

let port = null;

function connect() {
  port = chrome.runtime.connect({ name: 'autoflow-panel' });
  port.onMessage.addListener(handleMessage);
  port.onDisconnect.addListener(() => { port = null; setTimeout(connect, 1000); });
  send('GET_STATE');
  send('GET_MODELS');
  send('GET_ANALYTICS');
}

// Fire-and-forget UI usage event (navigation/selection the background can't see).
function trackEvent(event, props) { send('TRACK', { event, props: props || {} }); }

function send(type, payload = {}) {
  if (port) port.postMessage({ type, payload });
}

// ─── Local state ──────────────────────────────────────────────────────────────

let appState = { queue: [], history: [], settings: {}, status: 'idle', currentIndex: null };
let refImageDataUrl = null;
let dragSrcId = null;
// currentMode is one of the 5 Flow modes; the media mode (what the queue/Flow uses)
// is derived from it.
let currentMode = 'textToImage';
const FLOW_MODES = {
  textToImage:   { media: 'text-to-image',  kind: 'single'  },
  textToVideo:   { media: 'text-to-video',  kind: 'single'  },
  imageToVideo:  { media: 'frame-to-video', kind: 'single', needsRef: true },
};
function mediaModeFor(mode) { return (FLOW_MODES[mode] || {}).media || 'text-to-image'; }
function kindFor(mode) { return (FLOW_MODES[mode] || {}).kind || 'single'; }
const themeMedia = window.matchMedia('(prefers-color-scheme: dark)');

// ─── Message handler ──────────────────────────────────────────────────────────

function handleMessage(msg) {
  const { type, payload } = msg;
  switch (type) {
    case 'STATE_UPDATE':
      appState = { ...appState, ...payload };
      render();
      break;
    case 'PROGRESS':
      showLog(payload.message, payload.level || 'info');
      if (payload.itemId) updateItemStatus(payload.itemId, 'running');
      break;
    case 'ITEM_DONE':
      updateItemStatus(payload.itemId, 'done');
      break;
    case 'ITEM_ERROR':
      updateItemStatus(payload.itemId, 'error', payload.error);
      showLog(`Error: ${payload.error}`, 'error');
      break;
    case 'FLOW_TAB_DETECTED':
      document.getElementById('noBanner').classList.add('hidden');
      showLog('Google Flow tab detected');
      break;
    case 'MODELS_DISCOVERED':
      applyDiscoveredModels(payload);
      break;
    case 'RESOLUTIONS_DISCOVERED':
      applyDiscoveredResolutions(payload);
      break;
    case 'MODELS_DISCOVERING':
      setModelRefreshBusy(true);
      showLog('Reading model list from Flow…');
      break;
    case 'MODELS_DISCOVER_DONE':
      setModelRefreshBusy(false);
      showLog(payload && payload.ok ? 'Model list updated from Flow' : `Couldn't read models${payload && payload.error ? ' (' + payload.error + ')' : ''}`, payload && payload.ok ? 'info' : 'warn');
      break;
    case 'ANALYTICS_DATA':
      renderAnalytics(payload || {});
      break;
    case 'ACTION_REQUIRED':
      showLog(`⏸ Action needed: ${payload.error} — resolve it, then press Resume.`, 'error');
      break;
  }
}

function setModelRefreshBusy(on) {
  const b = document.getElementById('refreshModelsBtn');
  if (b) { b.classList.toggle('busy', !!on); b.disabled = !!on; }
}

// ─── Full render ──────────────────────────────────────────────────────────────

function render() {
  renderTheme();
  renderStatus();
  renderControls();
  renderProgress();
  renderQueue();
  renderHistory();
  renderSettings();
  checkFlowTab();
  positionTabIndicator();
  positionModeGlider();
}

function effectiveTheme(choice) {
  const c = ['system', 'light', 'dark'].includes(choice) ? choice : 'system';
  return c === 'system' ? (themeMedia.matches ? 'dark' : 'light') : c;
}

function applyTheme(choice = 'system') {
  const c = ['system', 'light', 'dark'].includes(choice) ? choice : 'system';
  document.documentElement.dataset.themeChoice = c;
  document.documentElement.dataset.theme = effectiveTheme(c);
  try { localStorage.setItem('autoflow_theme', c); } catch {}
}

function renderTheme() {
  const choice = appState.settings?.theme || 'system';
  applyTheme(choice);
  const btn = document.getElementById('btnTheme');
  if (btn) {
    const label = choice === 'system' ? `System (${effectiveTheme(choice)})` : choice[0].toUpperCase() + choice.slice(1);
    btn.title = `Theme: ${label}`;
    btn.setAttribute('aria-label', `Theme: ${label}`);
  }
}

// ─── Status badge ─────────────────────────────────────────────────────────────

function renderStatus() {
  const { status } = appState;
  const badge = document.getElementById('statusBadge');
  const text  = document.getElementById('statusText');

  badge.className = `status-badge ${status}`;
  text.textContent = { idle: 'Idle', running: 'Running', paused: 'Paused', error: 'Error' }[status] || status;
  document.body.classList.toggle('is-running', status === 'running');
}

// ─── Controls ─────────────────────────────────────────────────────────────────

function renderControls() {
  const { status, queue } = appState;
  const hasPending = queue.some(i => i.status === 'pending');
  const btnStart = document.getElementById('btnStart');
  const btnPause = document.getElementById('btnPause');
  const btnStop  = document.getElementById('btnStop');
  const pauseLabel = document.getElementById('pauseLabel');

  btnStart.disabled = status === 'running' || !hasPending;
  btnPause.disabled = status !== 'running' && status !== 'paused';
  btnStop.disabled  = status === 'idle';

  if (status === 'paused') {
    btnPause.innerHTML = `<svg width="13" height="13" viewBox="0 0 24 24" fill="currentColor"><path d="M8 5v14l11-7z"/></svg><span class="ctrl-label">Resume</span>`;
  } else {
    btnPause.innerHTML = `<svg width="13" height="13" viewBox="0 0 24 24" fill="currentColor"><path d="M6 19h4V5H6v14zm8-14v14h4V5h-4z"/></svg><span class="ctrl-label">Pause</span>`;
  }

  // Update run button copy to show count
  const pending = queue.filter(i => i.status === 'pending').length;
  const btnRunLabel = btnStart.querySelector('span') || btnStart;
  if (btnStart.querySelector('span')) {
    btnStart.querySelector('span').textContent = pending > 0 ? `Run ${pending} prompt${pending > 1 ? 's' : ''}` : 'Run Queue';
  }
}

// ─── Progress bar ─────────────────────────────────────────────────────────────

function renderProgress() {
  const { status, queue } = appState;
  const wrap = document.getElementById('progressWrap');
  const bar  = document.getElementById('progressBar');
  const lbl  = document.getElementById('progressLabel');

  if (status === 'running' || status === 'paused') {
    wrap.classList.remove('hidden');
    const total = queue.length;
    const done  = queue.filter(i => ['done','error','skipped'].includes(i.status)).length;
    const pct   = total > 0 ? Math.round((done / total) * 100) : 0;
    const running = queue.filter(i => i.status === 'running');

    bar.classList.remove('indeterminate');
    if (status === 'running' && running.length) {
      bar.classList.add('indeterminate');
      if (running.length === 1) {
        const p = running[0].prompt;
        lbl.textContent = `Generating · ${done + 1} of ${total} · "${p.slice(0, 50)}${p.length > 50 ? '…' : ''}"`;
      } else {
        lbl.textContent = `Generating · ${running.length} in parallel · ${done} of ${total} done`;
      }
    } else {
      bar.style.width = `${pct}%`;
      lbl.textContent = `${done} / ${total} complete`;
    }
  } else {
    wrap.classList.add('hidden');
  }
}

// ─── Queue ────────────────────────────────────────────────────────────────────

function renderQueue() {
  const list  = document.getElementById('queueList');
  const empty = document.getElementById('queueEmpty');
  const badge = document.getElementById('queueBadge');
  const label = document.getElementById('queueCountLabel');
  const { queue } = appState;

  const pending = queue.filter(i => i.status === 'pending').length;
  badge.textContent = pending;
  label.textContent = `${queue.length} prompt${queue.length !== 1 ? 's' : ''}`;

  Array.from(list.querySelectorAll('.qi')).forEach(el => el.remove());

  if (queue.length === 0) { empty.classList.remove('hidden'); return; }
  empty.classList.add('hidden');

  queue.forEach(item => list.appendChild(buildQueueItem(item)));
}

function buildQueueItem(item) {
  const li = document.createElement('li');
  li.className = `qi ${item.status}`;
  li.dataset.id = item.id;
  li.draggable = item.status === 'pending';

  const MODE = { 'text-to-video': 'T→V', 'text-to-image': 'T→I', 'frame-to-video': 'F→V' };
  // Legacy tier keys → short label; real Flow display names (dynamic) shown as-is.
  const MODEL_LABEL = { lite: 'Lite', fast: 'Fast', quality: 'Quality', nano_pro: 'Nano Pro', nano2: 'Nano 2', imagen: 'Imagen' };
  const modeLabel   = MODE[item.mode] || item.mode;
  const modelText   = item.model ? (MODEL_LABEL[item.model] || item.model) : '';
  const modelHTML   = modelText ? `<span class="qi-model">${escHtml(modelText)}</span>` : '';
  const statusLabel = item.status.charAt(0).toUpperCase() + item.status.slice(1);

  const statusHTML = item.status === 'running'
    ? `<span class="qi-status running"><span class="running-dot"></span>Generating…</span>`
    : `<span class="qi-status ${item.status}">${statusLabel}</span>`;

  const outputsHTML = item.outputCount
    ? `<span class="qi-outputs">${item.outputCount} output${item.outputCount > 1 ? 's' : ''}</span>`
    : '';

  const errorHTML = item.error
    ? `<div class="qi-error" title="${escHtml(item.error)}">⚠ ${escHtml(item.error)}</div>`
    : '';

  const skipBtn   = item.status === 'pending'
    ? `<button class="qi-act skip" title="Skip this item">
        <svg width="12" height="12" viewBox="0 0 24 24" fill="currentColor"><path d="M6 18l8.5-6L6 6v12zM20 6v12h2V6h-2z"/></svg>
       </button>` : '';
  const retryBtn  = (item.status === 'error' || item.status === 'skipped')
    ? `<button class="qi-act retry" title="Retry">
        <svg width="12" height="12" viewBox="0 0 24 24" fill="currentColor"><path d="M17.65 6.35C16.2 4.9 14.21 4 12 4c-4.42 0-7.99 3.58-7.99 8s3.57 8 7.99 8c3.73 0 6.84-2.55 7.73-6h-2.08c-.82 2.33-3.04 4-5.65 4-3.31 0-6-2.69-6-6s2.69-6 6-6c1.66 0 3.14.69 4.22 1.78L13 11h7V4l-2.35 2.35z"/></svg>
       </button>` : '';
  const editBtn  = item.status !== 'running'
    ? `<button class="qi-act edit" title="Edit">
        <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M11 4H4a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7"/><path d="M18.5 2.5a2.12 2.12 0 0 1 3 3L12 15l-4 1 1-4 9.5-9.5z"/></svg>
       </button>` : '';
  const removeBtn = item.status !== 'running'
    ? `<button class="qi-act del" title="Remove">
        <svg width="11" height="11" viewBox="0 0 24 24" fill="currentColor"><path d="M19 6.41L17.59 5 12 10.59 6.41 5 5 6.41 10.59 12 5 17.59 6.41 19 12 13.41 17.59 19 19 17.59 13.41 12z"/></svg>
       </button>` : '';

  const thumbHTML = item.referenceImageDataUrl
    ? `<img class="qi-thumb" src="${item.referenceImageDataUrl}" alt="" />`
    : '';

  li.innerHTML = `
    <div class="qi-accent"></div>
    <span class="qi-drag" title="Drag to reorder">⠿</span>
    <div class="qi-body">
      <div class="qi-prompt">${escHtml(item.prompt)}</div>
      ${errorHTML}
      <div class="qi-footer">
        <span class="qi-mode">${modeLabel}</span>
        ${modelHTML}
        ${statusHTML}
        ${outputsHTML}
        <span class="push"></span>
        <div class="qi-actions">${skipBtn}${retryBtn}${editBtn}${removeBtn}</div>
      </div>
    </div>
    ${thumbHTML}
  `;

  li.addEventListener('dragstart', onDragStart);
  li.addEventListener('dragover',  onDragOver);
  li.addEventListener('drop',      onDrop);
  li.addEventListener('dragend',   onDragEnd);

  li.querySelector('.skip')?.addEventListener('click',  () => send('SKIP_ITEM',   { id: item.id }));
  li.querySelector('.retry')?.addEventListener('click', () => send('RETRY_ITEM',  { id: item.id }));
  li.querySelector('.edit')?.addEventListener('click',  () => openEditModal(item));
  li.querySelector('.del')?.addEventListener('click',   () => send('REMOVE_ITEM', { id: item.id }));

  return li;
}

function updateItemStatus(itemId, status, error = null) {
  const el = document.querySelector(`.qi[data-id="${itemId}"]`);
  if (!el) return;
  el.className = `qi ${status}`;

  const statusEl = el.querySelector('.qi-status');
  if (statusEl) {
    statusEl.className = `qi-status ${status}`;
    statusEl.textContent = status.charAt(0).toUpperCase() + status.slice(1);
    if (status === 'running') {
      statusEl.innerHTML = `<span class="running-dot"></span>Generating…`;
    }
  }

  if (error) {
    let errEl = el.querySelector('.qi-error');
    if (!errEl) { errEl = document.createElement('div'); errEl.className = 'qi-error'; el.querySelector('.qi-body').insertBefore(errEl, el.querySelector('.qi-footer')); }
    errEl.textContent = `⚠ ${error}`;
  }
}

// ─── History ──────────────────────────────────────────────────────────────────

function renderHistory() {
  const list  = document.getElementById('historyList');
  const empty = document.getElementById('historyEmpty');
  const badge = document.getElementById('historyBadge');
  const label = document.getElementById('historyCountLabel');
  const { history } = appState;

  badge.textContent = history.length;
  label.textContent = `${history.length} completed`;
  const clearBtn = document.getElementById('btnClearHistory');
  if (clearBtn) clearBtn.disabled = !history.length;
  Array.from(list.querySelectorAll('.hi')).forEach(el => el.remove());

  if (!history.length) { empty.classList.remove('hidden'); return; }
  empty.classList.add('hidden');

  const MODE = { 'text-to-video': 'T→V', 'text-to-image': 'T→I', 'frame-to-video': 'F→V' };

  history.slice(0, 100).forEach(item => {
    const li = document.createElement('li');
    li.className = 'hi';

    const icon  = item.status === 'done' ? '✓' : item.status === 'error' ? '✕' : '⊘';
    const iclr  = item.status === 'done' ? 'var(--p-hi)' : item.status === 'error' ? 'var(--err)' : 'var(--t3)';
    const dur   = item.completedAt && item.startedAt ? formatDuration(item.completedAt - item.startedAt) : '';
    const time  = item.completedAt ? formatTime(item.completedAt) : '';
    const mode  = MODE[item.mode] || item.mode;
    const metas = [mode, dur, item.outputCount ? `${item.outputCount} output${item.outputCount > 1 ? 's' : ''}` : ''].filter(Boolean).join(' · ');
    const errStr = item.error ? `<span style="color:var(--err)">${escHtml(item.error.slice(0,55))}</span>` : '';

    li.dataset.id = item.id || '';
    li.innerHTML = `
      <span class="hi-icon" style="color:${iclr}">${icon}</span>
      <div class="hi-body">
        <div class="hi-prompt">${escHtml(item.prompt)}</div>
        <div class="hi-meta"><span>${metas}</span>${errStr}</div>
      </div>
      <div class="hi-side">
        <span class="hi-time">${time}</span>
        <div class="hi-actions">
          <button class="hi-act reuse" title="Reuse — add back to queue">
            <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 2v6h6"/><path d="M3.5 8a9 9 0 1 0 2.4-3.6L3 8"/></svg>
          </button>
          <button class="hi-act del" title="Remove from history">
            <svg width="11" height="11" viewBox="0 0 24 24" fill="currentColor"><path d="M19 6.41 17.59 5 12 10.59 6.41 5 5 6.41 10.59 12 5 17.59 6.41 19 12 13.41 17.59 19 19 17.59 13.41 12z"/></svg>
          </button>
        </div>
      </div>
    `;
    li.querySelector('.reuse')?.addEventListener('click', () => {
      send('ADD_ITEM', { prompt: item.prompt, mode: item.mode, model: item.model || '' });
      showLog('Re-added to the queue');
    });
    li.querySelector('.hi-act.del')?.addEventListener('click', () => send('REMOVE_HISTORY_ITEM', { id: item.id }));
    list.appendChild(li);
  });
}

// ─── Settings ─────────────────────────────────────────────────────────────────

function renderSettings() {
  const s = appState.settings;
  if (!s || !Object.keys(s).length) return;

  const delayRange = document.getElementById('delayRange');
  if (delayRange && !delayRange._live) {
    delayRange.value = s.delayBetween ?? 3000;
    document.getElementById('delayVal').textContent = fmtDelay(delayRange.value);
    updateRangeFill(delayRange);
    delayRange._live = true;
  }
  setVal('maxRetries',       String(s.maxRetries ?? 2));
  setVal('waitTimeout',      String(s.waitTimeout ?? 300000));
  setVal('namingConvention', s.namingConvention ?? 'timestamp-prompt');
  const chk = document.getElementById('autoDownload');
  if (chk) chk.checked = s.autoDownload !== false;

  // Generation controls
  setVal('engineMode',     s.engineMode ?? 'browser');
  setVal('themeMode',      s.theme ?? 'system');
  const autoCreate = document.getElementById('autoCreateProject');
  if (autoCreate) autoCreate.checked = s.autoCreateProject !== false;
  setVal('videosPerTask',  String(s.videosPerTask ?? 1));
  setVal('imagesPerTask',  String(s.imagesPerTask ?? 1));
  setVal('concurrency',    String(s.concurrency ?? 1));
  setVal('videoRatio',     s.videoRatio ?? 'landscape');
  setVal('imageRatio',     s.imageRatio ?? 'landscape');
  fillResolutionSelect('videoResolution', 'video', s.videoResolution || '');
  fillResolutionSelect('imageResolution', 'image', s.imageResolution || '');
  const silent = document.getElementById('returnSilentVideos');
  if (silent) silent.checked = s.returnSilentVideos !== false;

  // Model fallback
  const fbToggle = document.getElementById('modelFallbackEnabled');
  if (fbToggle) fbToggle.checked = s.modelFallbackEnabled !== false;
  setVal('attemptsPerModel', String(s.attemptsPerModel ?? 3));
  const chainInput = document.getElementById('imageModelChain');
  if (chainInput && document.activeElement !== chainInput) {
    chainInput.value = (Array.isArray(s.imageModelChain) ? s.imageModelChain : ['Nano Banana Pro', 'Nano Banana 2', 'Nano Banana 2 Lite']).join(', ');
  }
  const pauseToggle = document.getElementById('pauseOnExhausted');
  if (pauseToggle) pauseToggle.checked = s.pauseOnExhausted !== false;
}

function setVal(id, val) {
  const el = document.getElementById(id);
  if (el && el.value !== val) el.value = val;
}

// ─── Flow tab detection ───────────────────────────────────────────────────────

async function checkFlowTab() {
  try {
    const tabs = await chrome.tabs.query({
      url: ['https://labs.google/*', 'https://labs.google.com/*', 'https://flow.google.com/*']
    });
    document.getElementById('noBanner').classList.toggle('hidden', tabs.length > 0);
  } catch {}
}

// ─── Drag & drop ─────────────────────────────────────────────────────────────

function onDragStart(e) {
  dragSrcId = e.currentTarget.dataset.id;
  e.currentTarget.classList.add('dragging');
  e.dataTransfer.effectAllowed = 'move';
}
function onDragOver(e) {
  e.preventDefault();
  e.dataTransfer.dropEffect = 'move';
  document.querySelectorAll('.qi').forEach(el => el.classList.remove('drag-over'));
  e.currentTarget.classList.add('drag-over');
}
function onDrop(e) {
  e.preventDefault();
  const targetId = e.currentTarget.dataset.id;
  if (!dragSrcId || dragSrcId === targetId) return;
  const srcIdx = appState.queue.findIndex(i => i.id === dragSrcId);
  const tgtIdx = appState.queue.findIndex(i => i.id === targetId);
  if (srcIdx === -1 || tgtIdx === -1) return;
  const q = [...appState.queue];
  const [moved] = q.splice(srcIdx, 1);
  q.splice(tgtIdx, 0, moved);
  appState.queue = q;
  send('REORDER_QUEUE', { queue: q });
  renderQueue();
}
function onDragEnd() {
  dragSrcId = null;
  document.querySelectorAll('.qi').forEach(el => el.classList.remove('dragging', 'drag-over'));
}

// ─── Add prompt ───────────────────────────────────────────────────────────────

function addCurrentPrompt() {
  const ta = document.getElementById('promptInput');
  const prompt = ta.value.trim();
  if (!prompt) { ta.focus(); return; }
  const media = mediaModeFor(currentMode);
  send('ADD_ITEM', { prompt, mode: media, model: getModelFor(media), referenceImageDataUrl: refImageDataUrl });
  ta.value = '';
  clearRefImage();
  ta.focus();
}

// ─── Mode pills ───────────────────────────────────────────────────────────────

function positionModeGlider() {
  const glider = document.querySelector('.mode-pill-glider');
  const active = document.querySelector('.mode-pill.active');
  if (!glider || !active) return;
  glider.style.width = `${active.offsetWidth}px`;
  glider.style.transform = `translateX(${active.offsetLeft - 3}px)`;
}

// ─── Model selection (per mode) ────────────────────────────────────────────────

// Fallback model names (real Flow display names) used until live discovery runs.
// Values ARE the on-screen names so the driver can click them directly.
const DEFAULT_MODELS = {
  'text-to-video':  ['Veo 3.1 Lite', 'Veo 3.1 Fast', 'Veo 3.1 Quality'],
  'frame-to-video': ['Veo 3.1 Lite', 'Veo 3.1 Fast', 'Veo 3.1 Quality'],
  'text-to-image':  ['Nano Banana Pro', 'Nano Banana 2'],
};

// Models discovered from Flow's live dropdown (kept by the background, mirrored here).
let discoveredModels = { image: [], video: [] };
try { discoveredModels = JSON.parse(localStorage.getItem('autoflow_discovered_models') || 'null') || discoveredModels; } catch {}

function modelsForMode(mode) {
  const kind = mode === 'text-to-image' ? 'image' : 'video';
  const dyn = (discoveredModels && discoveredModels[kind]) || [];
  const names = dyn.length ? dyn : (DEFAULT_MODELS[mode] || []);
  return names.map(n => ({ value: n, label: n }));
}
function getModelFor(mode) {
  const opts = modelsForMode(mode);
  let saved = '';
  try { saved = localStorage.getItem('autoflow_model_' + mode) || ''; } catch {}
  if (opts.some(o => o.value === saved)) return saved;
  return opts[0] ? opts[0].value : '';
}
function setModelFor(mode, value) {
  try { localStorage.setItem('autoflow_model_' + mode, value); } catch {}
}
function fillModelSelect(selectEl, mode, currentOverride) {
  if (!selectEl) return;
  const cur = currentOverride !== undefined ? currentOverride : getModelFor(mode);
  selectEl.innerHTML = modelsForMode(mode)
    .map(o => `<option value="${escHtml(o.value)}"${o.value === cur ? ' selected' : ''}>${escHtml(o.label)}</option>`)
    .join('');
  // If the item's saved model isn't in the known list (e.g. a custom/edited
  // name), keep it selectable instead of silently swapping to the first option.
  if (cur && !modelsForMode(mode).some(o => o.value === cur)) {
    selectEl.insertAdjacentHTML('afterbegin', `<option value="${escHtml(cur)}" selected>${escHtml(cur)}</option>`);
  }
}

// ─── Resolution options (discovered from Flow, with 1K/2K/4K fallback) ──────────
const DEFAULT_RESOLUTIONS = ['1K', '2K', '4K'];
let discoveredResolutions = { image: [], video: [] };
try { discoveredResolutions = JSON.parse(localStorage.getItem('autoflow_discovered_res') || 'null') || discoveredResolutions; } catch {}

function resolutionsForKind(kind) {
  const dyn = (discoveredResolutions && discoveredResolutions[kind]) || [];
  return dyn.length ? dyn : DEFAULT_RESOLUTIONS;
}
function fillResolutionSelect(id, kind, current) {
  const sel = document.getElementById(id);
  if (!sel) return;
  const opts = ['<option value="">Flow default</option>']
    .concat(resolutionsForKind(kind).map(r => `<option value="${escHtml(r)}"${r === current ? ' selected' : ''}>${escHtml(r)}</option>`));
  sel.innerHTML = opts.join('');
  if (current) sel.value = current;
}
function refreshResolutionSelects() {
  const s = appState.settings || {};
  fillResolutionSelect('videoResolution', 'video', s.videoResolution || '');
  fillResolutionSelect('imageResolution', 'image', s.imageResolution || '');
}
function applyDiscoveredResolutions(payload) {
  if (!payload) return;
  discoveredResolutions = { image: payload.image || [], video: payload.video || [] };
  try { localStorage.setItem('autoflow_discovered_res', JSON.stringify(discoveredResolutions)); } catch {}
  refreshResolutionSelects();
}

// Apply a discovered-models payload from the background and refresh both selects.
function applyDiscoveredModels(payload) {
  if (!payload) return;
  discoveredModels = { image: payload.image || [], video: payload.video || [] };
  try { localStorage.setItem('autoflow_discovered_models', JSON.stringify(discoveredModels)); } catch {}
  const ms = document.getElementById('modelSelect');
  if (ms) fillModelSelect(ms, mediaModeFor(currentMode));
  const bm = document.getElementById('bulkModelSelect');
  const bmode = document.getElementById('bulkModeSelect');
  if (bm && bmode) fillModelSelect(bm, bmode.value);
}

const modelSelect = document.getElementById('modelSelect');
fillModelSelect(modelSelect, mediaModeFor(currentMode));
modelSelect.addEventListener('change', () => setModelFor(mediaModeFor(currentMode), modelSelect.value));

const refreshModelsBtn = document.getElementById('refreshModelsBtn');
if (refreshModelsBtn) {
  refreshModelsBtn.addEventListener('click', () => {
    setModelRefreshBusy(true);
    send('DISCOVER_MODELS');
  });
}

// Show/hide composer pieces for the active mode.
function updateModeUI() {
  const kind = kindFor(currentMode);
  const needsRef = !!(FLOW_MODES[currentMode] || {}).needsRef;
  const show = (id, on) => { const el = document.getElementById(id); if (el) el.classList.toggle('hidden', !on); };

  // Single-prompt composer (textarea + Add) for all remaining modes.
  show('composerInputWrap', kind === 'single');
  const addBtn = document.getElementById('btnAddToQueue'); if (addBtn) addBtn.classList.toggle('hidden', kind !== 'single');
  // Reference-image attach only for Image → Video.
  const attach = document.getElementById('btnAttachImage'); if (attach) attach.classList.toggle('hidden', !needsRef);
  if (!needsRef) clearRefImage();
}

// ─── Mode pills ─────────────────────────────────────────────────────────────── (cont.)

document.querySelectorAll('.mode-pill').forEach(btn => {
  btn.addEventListener('click', () => {
    document.querySelectorAll('.mode-pill').forEach(b => b.classList.remove('active'));
    btn.classList.add('active');
    currentMode = btn.dataset.mode;
    fillModelSelect(modelSelect, mediaModeFor(currentMode));  // swap model options
    updateModeUI();
    positionModeGlider();
    trackEvent('mode_' + currentMode);
  });
});

// ─── Reference image ──────────────────────────────────────────────────────────

function clearRefImage() {
  refImageDataUrl = null;
  document.getElementById('refImagePreview').classList.add('hidden');
  document.getElementById('imageFileInput').value = '';
}

document.getElementById('btnAttachImage').addEventListener('click', () => {
  document.getElementById('imageFileInput').click();
});

document.getElementById('imageFileInput').addEventListener('change', (e) => {
  const file = e.target.files[0];
  if (!file) return;
  const reader = new FileReader();
  reader.onload = ev => {
    refImageDataUrl = ev.target.result;
    document.getElementById('refImageThumb').src = refImageDataUrl;
    document.getElementById('refImageName').textContent = file.name;
    document.getElementById('refImagePreview').classList.remove('hidden');
  };
  reader.readAsDataURL(file);
});

document.getElementById('btnClearImage').addEventListener('click', clearRefImage);

// ─── Edit queue item ────────────────────────────────────────────────────────

let editingItemId = null;

function openEditModal(item) {
  editingItemId = item.id;
  document.getElementById('editTextarea').value = item.prompt || '';
  const modeSel = document.getElementById('editModeSelect');
  modeSel.value = item.mode || 'text-to-video';
  const modelSel = document.getElementById('editModelSelect');
  fillModelSelect(modelSel, modeSel.value, item.model || '');
  document.getElementById('editModal').classList.remove('hidden');
  document.getElementById('editTextarea').focus();
}
function closeEditModal() {
  editingItemId = null;
  document.getElementById('editModal').classList.add('hidden');
}
document.getElementById('editModeSelect').addEventListener('change', e => {
  fillModelSelect(document.getElementById('editModelSelect'), e.target.value);
});
document.getElementById('btnCloseEdit').addEventListener('click', closeEditModal);
document.getElementById('editModal').addEventListener('click', e => {
  if (e.target === document.getElementById('editModal')) closeEditModal();
});
document.getElementById('btnConfirmEdit').addEventListener('click', () => {
  if (!editingItemId) return;
  const prompt = document.getElementById('editTextarea').value.trim();
  if (!prompt) { showLog('Prompt can\'t be empty', 'warn'); return; }
  const mode = document.getElementById('editModeSelect').value;
  const model = document.getElementById('editModelSelect').value;
  send('UPDATE_ITEM', { id: editingItemId, prompt, mode, model });
  showLog('Prompt updated');
  closeEditModal();
});

// ─── Bulk import ──────────────────────────────────────────────────────────────

const bulkModeSelect = document.getElementById('bulkModeSelect');
const bulkModelSelect = document.getElementById('bulkModelSelect');
bulkModeSelect.addEventListener('change', () => fillModelSelect(bulkModelSelect, bulkModeSelect.value));

document.getElementById('btnBulkImport').addEventListener('click', () => {
  fillModelSelect(bulkModelSelect, bulkModeSelect.value);  // sync model options to current bulk mode
  document.getElementById('bulkModal').classList.remove('hidden');
  document.getElementById('bulkTextarea').focus();
});
document.getElementById('btnCloseBulk').addEventListener('click', () => {
  document.getElementById('bulkModal').classList.add('hidden');
});
document.getElementById('bulkModal').addEventListener('click', e => {
  if (e.target === document.getElementById('bulkModal'))
    document.getElementById('bulkModal').classList.add('hidden');
});
document.getElementById('btnConfirmBulk').addEventListener('click', () => {
  const text = document.getElementById('bulkTextarea').value;
  const mode = bulkModeSelect.value;
  const model = bulkModelSelect.value || getModelFor(mode);
  const lines = text.split('\n').map(l => l.trim()).filter(l => l && !l.startsWith('#'));
  if (!lines.length) return;
  send('ADD_ITEMS_BULK', { items: lines.map(prompt => ({ prompt, mode, model, referenceImageDataUrl: null })) });
  document.getElementById('bulkTextarea').value = '';
  document.getElementById('bulkModal').classList.add('hidden');
  showLog(`Added ${lines.length} prompt${lines.length > 1 ? 's' : ''} to queue`);
});

// ─── Export ───────────────────────────────────────────────────────────────────

document.getElementById('btnExportQueue').addEventListener('click', () => {
  const data = appState.queue.map(({ prompt, mode, status }) => ({ prompt, mode, status }));
  const url  = URL.createObjectURL(new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' }));
  Object.assign(document.createElement('a'), { href: url, download: `autoflow-queue-${Date.now()}.json` }).click();
  URL.revokeObjectURL(url);
});

// ─── Button wiring ────────────────────────────────────────────────────────────

document.getElementById('btnAddToQueue').addEventListener('click', addCurrentPrompt);
document.getElementById('promptInput').addEventListener('keydown', e => {
  if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) addCurrentPrompt();
});

async function hasFlowTab() {
  try {
    const tabs = await chrome.tabs.query({
      url: ['https://labs.google/*', 'https://labs.google.com/*', 'https://flow.google.com/*']
    });
    return tabs.length > 0;
  } catch { return true; }  // if we can't check, don't block the run
}

document.getElementById('btnStart').addEventListener('click', async () => {
  if (await hasFlowTab()) { send('START_QUEUE'); return; }
  document.getElementById('flowModal').classList.remove('hidden');  // not on Flow → prompt
});
document.getElementById('btnPause').addEventListener('click', () => {
  send(appState.status === 'paused' ? 'START_QUEUE' : 'PAUSE_QUEUE');
});
document.getElementById('btnStop').addEventListener('click', () => send('STOP_QUEUE'));

// ─── Custom confirm dialog (replaces window.confirm) ───────────────────────────
const confirmModal = document.getElementById('confirmModal');
let _confirmResolve = null;
function confirmDialog({ title = 'Are you sure?', message = '', confirmText = 'Confirm', danger = false } = {}) {
  document.getElementById('confirmTitle').textContent = title;
  document.getElementById('confirmText').textContent = message;
  const ok = document.getElementById('confirmOk');
  ok.textContent = confirmText;
  ok.classList.toggle('danger-btn', !!danger);
  document.getElementById('confirmIcon').classList.toggle('danger', !!danger);
  confirmModal.classList.remove('hidden');
  document.getElementById('confirmCancel').focus();
  return new Promise(resolve => { _confirmResolve = resolve; });
}
function closeConfirm(result) {
  confirmModal.classList.add('hidden');
  const r = _confirmResolve; _confirmResolve = null;
  if (r) r(result);
}
document.getElementById('confirmOk').addEventListener('click', () => closeConfirm(true));
document.getElementById('confirmCancel').addEventListener('click', () => closeConfirm(false));
confirmModal.addEventListener('click', e => { if (e.target === confirmModal) closeConfirm(false); });

document.getElementById('btnClearDone').addEventListener('click', () => send('CLEAR_DONE'));
document.getElementById('btnClearQueue').addEventListener('click', async () => {
  const pending = appState.queue.filter(i => i.status === 'pending').length;
  if (!pending) { showLog('No pending items to clear', 'warn'); return; }
  if (await confirmDialog({ title: 'Clear queue?', message: `Remove ${pending} pending item${pending !== 1 ? 's' : ''} from the queue?`, confirmText: 'Clear all', danger: true })) send('CLEAR_QUEUE');
});
document.getElementById('btnClearHistory').addEventListener('click', async () => {
  if (!appState.history.length) { showLog('History is already empty', 'warn'); return; }
  const n = appState.history.length;
  if (await confirmDialog({ title: 'Clear history?', message: `Delete all ${n} completed item${n !== 1 ? 's' : ''}? This can't be undone.`, confirmText: 'Clear history', danger: true })) send('CLEAR_HISTORY');
});

// ─── Tabs ─────────────────────────────────────────────────────────────────────

function positionTabIndicator() {
  const indicator = document.querySelector('.tab-indicator');
  const active = document.querySelector('.tab.active');
  if (!indicator || !active) return;
  indicator.style.width = `${active.offsetWidth}px`;
  indicator.style.transform = `translateX(${active.offsetLeft}px)`;
}

document.querySelectorAll('.tab').forEach(tab => {
  tab.addEventListener('click', () => {
    document.querySelectorAll('.tab').forEach(t => t.classList.remove('active'));
    document.querySelectorAll('.tab-content').forEach(c => c.classList.add('hidden'));
    tab.classList.add('active');
    document.getElementById(`tab-${tab.dataset.tab}`).classList.remove('hidden');
    positionTabIndicator();
    trackEvent('view_' + tab.dataset.tab);
    if (tab.dataset.tab === 'settings') send('GET_ANALYTICS');   // refresh Usage stats
  });
});

window.addEventListener('resize', () => { positionTabIndicator(); positionModeGlider(); });

// ─── Settings wiring ──────────────────────────────────────────────────────────

function updateRangeFill(el) {
  const min = Number(el.min) || 0, max = Number(el.max) || 100;
  const pct = ((Number(el.value) - min) / (max - min)) * 100;
  el.style.setProperty('--range-fill', `${pct}%`);
}

document.getElementById('delayRange').addEventListener('input', e => {
  document.getElementById('delayVal').textContent = fmtDelay(e.target.value);
  updateRangeFill(e.target);
});
document.getElementById('delayRange').addEventListener('change', e => {
  patchSettings({ delayBetween: Number(e.target.value) });
});
document.getElementById('maxRetries').addEventListener('change', e => {
  patchSettings({ maxRetries: Number(e.target.value) });
});
document.getElementById('waitTimeout').addEventListener('change', e => {
  patchSettings({ waitTimeout: Number(e.target.value) });
});
document.getElementById('autoDownload').addEventListener('change', e => {
  patchSettings({ autoDownload: e.target.checked });
});
document.getElementById('namingConvention').addEventListener('change', e => {
  patchSettings({ namingConvention: e.target.value });
});

// Model fallback
document.getElementById('modelFallbackEnabled').addEventListener('change', e => {
  patchSettings({ modelFallbackEnabled: e.target.checked });
});
document.getElementById('attemptsPerModel').addEventListener('change', e => {
  patchSettings({ attemptsPerModel: Number(e.target.value) });
});
document.getElementById('imageModelChain').addEventListener('change', e => {
  const chain = e.target.value.split(',').map(s => s.trim()).filter(Boolean);
  patchSettings({ imageModelChain: chain.length ? chain : ['Nano Banana Pro', 'Nano Banana 2', 'Nano Banana 2 Lite'] });
});
document.getElementById('pauseOnExhausted').addEventListener('change', e => {
  patchSettings({ pauseOnExhausted: e.target.checked });
});

// Generation controls
document.getElementById('engineMode').addEventListener('change', e => {
  patchSettings({ engineMode: e.target.value });
});
document.getElementById('themeMode').addEventListener('change', e => {
  applyTheme(e.target.value);
  patchSettings({ theme: e.target.value });
});
document.getElementById('btnTheme').addEventListener('click', () => {
  const current = appState.settings?.theme || 'system';
  const next = current === 'system' ? 'dark' : (current === 'dark' ? 'light' : 'system');
  applyTheme(next);
  setVal('themeMode', next);
  patchSettings({ theme: next });
});
document.getElementById('autoCreateProject').addEventListener('change', e => {
  patchSettings({ autoCreateProject: e.target.checked });
});
document.getElementById('videosPerTask').addEventListener('change', e => {
  patchSettings({ videosPerTask: Number(e.target.value) });
});
document.getElementById('imagesPerTask').addEventListener('change', e => {
  patchSettings({ imagesPerTask: Number(e.target.value) });
});
document.getElementById('concurrency').addEventListener('change', e => {
  patchSettings({ concurrency: Number(e.target.value) });
});
document.getElementById('videoRatio').addEventListener('change', e => {
  patchSettings({ videoRatio: e.target.value });
});
document.getElementById('imageRatio').addEventListener('change', e => {
  patchSettings({ imageRatio: e.target.value });
});
document.getElementById('videoResolution').addEventListener('change', e => {
  patchSettings({ videoResolution: e.target.value });
});
document.getElementById('imageResolution').addEventListener('change', e => {
  patchSettings({ imageResolution: e.target.value });
});
document.getElementById('returnSilentVideos').addEventListener('change', e => {
  patchSettings({ returnSilentVideos: e.target.checked });
});
// (Groq settings UI removed — the seeded key + best free default model are used.)

themeMedia.addEventListener('change', () => {
  if ((appState.settings?.theme || 'system') === 'system') renderTheme();
});

let _settingsPatchTimeout = null;
let _pendingSettingsPatch = {};

function patchSettings(patch) {
  appState.settings = { ...appState.settings, ...patch };
  _pendingSettingsPatch = { ..._pendingSettingsPatch, ...patch };

  if (_settingsPatchTimeout) clearTimeout(_settingsPatchTimeout);
  _settingsPatchTimeout = setTimeout(() => {
    send('UPDATE_SETTINGS', _pendingSettingsPatch);
    _pendingSettingsPatch = {};
    _settingsPatchTimeout = null;
  }, 300);
}

// ─── Usage analytics (local, on-device) ────────────────────────────────────────
function renderAnalytics(data) {
  const grid = document.getElementById('usageGrid');
  const bars = document.getElementById('usageBars');
  if (!grid || !bars) return;
  const ev = (data && data.events) || {};
  const md = (data && data.modes) || {};
  const num = v => (v || 0).toLocaleString();

  const tiles = [
    ['Generated', ev.item_done],
    ['Queue runs', ev.queue_run],
    ['AI prompts', ev.ai_generate],
    ['Errors', ev.item_error],
  ];
  grid.innerHTML = tiles.map(([label, v]) =>
    `<div class="usage-tile"><span class="usage-num">${num(v)}</span><span class="usage-label">${label}</span></div>`
  ).join('');

  // "Most used" feature bars — directly answers which features get used most.
  const features = [
    ['Prompt → Image', md['text-to-image']],
    ['Prompt → Video', md['text-to-video']],
    ['Image → Video', md['frame-to-video']],
    ['AI script prompts', ev.ai_generate],
    ['Factory', ev.factory_run],
    ['Bulk import', ev.bulk_import],
    ['Character refs', ev.char_refs_used],
  ].map(([label, v]) => [label, v || 0]).filter(([, v]) => v > 0).sort((a, b) => b[1] - a[1]);

  const max = features.length ? features[0][1] : 1;
  bars.innerHTML = features.length
    ? features.map(([label, v]) =>
        `<div class="usage-bar"><span class="usage-bar-label">${escHtml(label)}</span>` +
        `<span class="usage-bar-track"><span class="usage-bar-fill" style="width:${Math.max(6, Math.round(v / max * 100))}%"></span></span>` +
        `<span class="usage-bar-val">${num(v)}</span></div>`
      ).join('')
    : `<div class="usage-empty">No activity yet — your most-used features will appear here.</div>`;
}
document.getElementById('btnResetAnalytics')?.addEventListener('click', () => send('RESET_ANALYTICS'));

// ─── Log strip ────────────────────────────────────────────────────────────────

let logTimer = null;
function showLog(msg, level = 'info') {
  const strip = document.getElementById('logStrip');
  strip.textContent = msg;
  strip.className = `log-strip ${level === 'info' ? '' : level}`.trim();
  clearTimeout(logTimer);
  logTimer = setTimeout(() => { strip.textContent = ''; strip.className = 'log-strip'; }, 5000);
}

// ─── Utilities ────────────────────────────────────────────────────────────────

function escHtml(s) {
  return String(s).replace(/[&<>"']/g, c =>
    ({ '&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;' }[c])
  );
}
function formatTime(ts) {
  return new Date(ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
}
function formatDuration(ms) {
  if (ms < 1000) return `${ms}ms`;
  if (ms < 60000) return `${Math.round(ms / 1000)}s`;
  return `${Math.floor(ms / 60000)}m ${Math.round((ms % 60000) / 1000)}s`;
}
function fmtDelay(ms) {
  const s = ms / 1000;
  return s < 60 ? `${s}s` : `${Math.round(s / 6) / 10}m`;
}

// ─── Setup guide ────────────────────────────────────────────────────────────

const guideModal = document.getElementById('guideModal');
const GUIDE_SEEN_KEY = 'autoflow_guide_seen';

function openGuide()  { guideModal.classList.remove('hidden'); }
function closeGuide() { guideModal.classList.add('hidden'); }

document.getElementById('btnGuide').addEventListener('click', openGuide);
document.getElementById('btnCloseGuide').addEventListener('click', closeGuide);
document.getElementById('btnGuideOk').addEventListener('click', () => {
  if (document.getElementById('guideDontShow').checked) {
    try { localStorage.setItem(GUIDE_SEEN_KEY, '1'); } catch {}
  }
  closeGuide();
});
guideModal.addEventListener('click', e => { if (e.target === guideModal) closeGuide(); });

// (First-run guide + the "Flow only" dialog are coordinated in startupDialogs() below.)

// ─── "Flow only" dialog ───────────────────────────────────────────────────────

const flowModal = document.getElementById('flowModal');
function closeFlowModal() { flowModal.classList.add('hidden'); }
document.getElementById('btnCloseFlowModal').addEventListener('click', closeFlowModal);
flowModal.addEventListener('click', e => { if (e.target === flowModal) closeFlowModal(); });
document.getElementById('btnOpenFlow').addEventListener('click', () => {
  const url = 'https://labs.google/fx/tools/flow';
  try { chrome.tabs.create({ url, active: true }); }
  catch { window.open(url, '_blank'); }
  closeFlowModal();
});

// On panel open: if no Flow tab is open, prompt to open Flow (takes priority).
// Otherwise, show the first-run setup guide until "Don't show again" is chosen.
(async function startupDialogs() {
  let onFlow = true;
  try { onFlow = await hasFlowTab(); } catch {}
  if (!onFlow) { flowModal.classList.remove('hidden'); return; }
  try { if (!localStorage.getItem(GUIDE_SEEN_KEY)) openGuide(); } catch {}
})();

// ─── Init ─────────────────────────────────────────────────────────────────────

connect();
checkFlowTab();
updateModeUI();

// Position the sliding tab indicator + mode glider once layout is ready.
function initIndicators() { positionTabIndicator(); positionModeGlider(); }
requestAnimationFrame(() => requestAnimationFrame(initIndicators));
window.addEventListener('load', initIndicators);
