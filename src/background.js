// AutoFlow Background Service Worker
// Manages queue state and orchestrates automation across the content script.

import { track, getAnalytics, resetAnalytics } from './analytics.js';

const DEFAULT_SETTINGS = {
  delayBetween: 3000,       // ms between generations
  autoDownload: true,
  namingConvention: 'timestamp-prompt', // 'timestamp-prompt' | 'sequence' | 'prompt'
  maxRetries: 2,
  waitTimeout: 300000,      // 5 min max wait per generation
  engineMode: 'browser',    // 'browser' (debugger-driven) | 'api' (direct REST)
  autoCreateProject: true,  // create a Flow project automatically when needed
  theme: 'system',          // 'system' | 'light' | 'dark'
  videosPerTask: 1,         // 1–4 outputs per video/frame generation
  imagesPerTask: 1,         // 1–4 outputs per image generation
  videoRatio: 'landscape',  // 'landscape' | 'portrait' | 'square'
  imageRatio: 'landscape',  // 'landscape' | 'portrait' | 'square'
  videoResolution: '',      // '' = leave Flow default | '1K' | '2K' | '4K'
  imageResolution: '',      // '' = leave Flow default | '1K' | '2K' | '4K'
  returnSilentVideos: true, // true → keep silent video if audio fails; false → block
  concurrency: 1,           // number of Flow tabs to run in parallel (1–5)

  // ── Model fallback ──────────────────────────────────────────────────────────
  attemptsPerModel: 3,      // tries on the SAME model (submit stuck/rejected/timed out)
                             // before switching to the next model in the chain
  modelFallbackEnabled: true,
  imageModelChain: ['Nano Banana Pro', 'Nano Banana 2', 'Nano Banana 2 Lite'],
  pauseOnExhausted: true,   // pause the whole queue when an item fails on every model
                             // in the chain, instead of silently marking it error and
                             // moving on
};

function clampCount(n) { return Math.max(1, Math.min(4, parseInt(n, 10) || 1)); }

// Detach the debugger from every Flow tab we're attached to (queue idle/stop).
async function detachAllDebuggers() {
  for (const tabId of [...dbgSessions]) {
    try { await dbgDetach(tabId); } catch {}
  }
}

// In-memory state (repopulated from storage on startup)
let state = {
  queue: [],
  history: [],
  settings: { ...DEFAULT_SETTINGS },
  status: 'idle',           // 'idle' | 'running' | 'paused' | 'error'
  currentIndex: null,
  currentItem: null,
  tabId: null,
  // The image model the fallback chain most recently landed on because the
  // one before it got rate/limit-capped (e.g. "Nano Banana Pro" exhausted →
  // this becomes "Nano Banana 2"). New queue items default to THIS model
  // instead of always restarting at the top of the chain, so a whole batch
  // doesn't re-burn attemptsPerModel retries against a model we already know
  // is capped. null = no fallback has happened yet this session, start at
  // the top of the chain as usual.
  stickyImageModel: null,
};

// ─── Storage helpers ─────────────────────────────────────────────────────────

async function loadState() {
  const stored = await chrome.storage.local.get(['queue', 'history', 'settings', 'stickyImageModel']);
  if (stored.queue)    state.queue    = stored.queue;
  if (stored.history)  state.history  = stored.history;
  if (stored.settings) state.settings = { ...DEFAULT_SETTINGS, ...stored.settings };
  if (!state.settings.concurrency) state.settings.concurrency = 1;
  if (stored.stickyImageModel) state.stickyImageModel = stored.stickyImageModel;
}

async function saveQueue()   { await chrome.storage.local.set({ queue:   state.queue   }); }
async function saveHistory() { await chrome.storage.local.set({ history: state.history }); }
async function saveSticky()  { await chrome.storage.local.set({ stickyImageModel: state.stickyImageModel }); }
async function saveSettings(){ await chrome.storage.local.set({ settings: state.settings }); }

// ─── Broadcast to all side panel ports ───────────────────────────────────────

const ports = new Set();

function broadcast(msg) {
  for (const port of ports) {
    try { port.postMessage(msg); } catch {}
  }
}

function broadcastState() {
  broadcast({
    type: 'STATE_UPDATE',
    payload: {
      queue:        state.queue,
      history:      state.history,
      settings:     state.settings,
      status:       state.status,
      currentIndex: state.currentIndex,
      stickyImageModel: state.stickyImageModel,
    },
  });
}

// ─── Content script messaging ─────────────────────────────────────────────────

async function sendToContent(tabId, msg, timeoutMs = 15000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Content script timeout')), timeoutMs);
    chrome.tabs.sendMessage(tabId, msg, (response) => {
      clearTimeout(timer);
      if (chrome.runtime.lastError) return reject(new Error(chrome.runtime.lastError.message));
      resolve(response);
    });
  });
}

// ─── Queue mutations ──────────────────────────────────────────────────────────

function makeItem(data) {
  const mode = data.mode || 'text-to-video';
  // Resolved AFTER checking what this session already learned about capped
  // models (see resolveStartModel) — so a fresh item doesn't start back at
  // the top of the fallback chain if we already know that model is capped.
  const startModel = resolveStartModel(mode, data.model, state.settings);
  return {
    id:          crypto.randomUUID(),
    prompt:      data.prompt || '',
    mode:        mode,    // text-to-video | text-to-image | frame-to-video
    model:       startModel,                       // model tier (see modelKeyFor); '' = mode default
    referenceImageDataUrl: data.referenceImageDataUrl || null,
    characterRefs: Array.isArray(data.characterRefs) ? data.characterRefs : [],  // custom char-ref images (data URLs)
    status:      'pending',   // pending | running | done | error | skipped
    retries:     0,
    createdAt:   Date.now(),
    startedAt:   null,
    completedAt: null,
    error:       null,
    outputCount: 0,
    originalModel: startModel,  // baseline for manual retry — the model we actually started on
    modelAttempts: 0,                 // tries burned on the CURRENT model (resets on fallback)
  };
}

// ─── Model key mapping (friendly tier → Flow model key) ─────────────────────────

// Accepts legacy tier keys (fast/quality/lite) AND real Flow display names
// (e.g. "Veo 3.1 Fast", "Omni Flash") via substring match — used only by the API
// fallback path; browser mode picks the model by its on-screen name directly.
function videoModelKeyFor(apiMode, tier) {
  const t = String(tier || '').toLowerCase();
  const isFast = t.includes('fast');
  const isQuality = t.includes('quality');
  if (apiMode === 'i2v') {
    if (isFast)    return 'veo_3_1_i2v_s_fast_ultra';
    if (isQuality) return 'veo_3_1_i2v_s';
    return 'veo_3_1_i2v_lite_low_priority';        // lite / default
  }
  if (isFast)    return 'veo_3_1_t2v_fast_ultra';
  if (isQuality) return 'veo_3_1_t2v';
  return 'veo_3_1_t2v_lite_low_priority';          // lite / default
}

function imageModelNameFor(tier) {
  const t = String(tier || '').toLowerCase();
  // "Lite" must be checked before the generic "nano banana 2" match.
  if (t.includes('nano banana 2') && t.includes('lite')) return 'NARWHAL_LITE';
  if (t.includes('nano banana 2') || t === 'narwhal' || t === 'nano2') return 'NARWHAL';
  if (t.includes('imagen')) return 'IMAGEN_3_5';
  return 'GEM_PIX_2';                              // Nano Banana Pro / default
}

// ─── Model fallback chain ───────────────────────────────────────────────────
// Browser mode (the default engine) switches models purely by their on-screen
// display name via modelDisplayFor()/prepare() — so the chain below works
// without needing to know Flow's internal API model keys. Only the API-fallback
// path needs imageModelNameFor() above to guess a real key for each name.

function normalizedChain(settings) {
  const chain = Array.isArray(settings.imageModelChain) ? settings.imageModelChain.map(s => String(s || '').trim()).filter(Boolean) : [];
  return chain.length ? chain : DEFAULT_SETTINGS.imageModelChain.slice();
}

// Where in the configured chain does this item's current model sit? Unknown /
// empty model names are treated as position 0 (the chain's first — default — model).
function chainIndexFor(chain, modelName) {
  const t = String(modelName || '').trim().toLowerCase();
  if (!t) return 0;
  const idx = chain.findIndex(c => c.toLowerCase() === t);
  return idx === -1 ? 0 : idx;
}

// Returns the next model name to fall back to for this item, or null if the
// item isn't eligible (not an image item, fallback disabled, or already on the
// last model in the chain).
function nextFallbackModel(item, settings) {
  if (item.mode !== 'text-to-image') return null;
  if (settings.modelFallbackEnabled === false) return null;
  const chain = normalizedChain(settings);
  const idx = chainIndexFor(chain, item.model);
  return idx + 1 < chain.length ? chain[idx + 1] : null;
}

// Decides the model a NEW queue item should actually start on. If the caller
// left the model unspecified, or explicitly picked whatever is still sitting
// in the "top of chain" slot in the UI, and this session has already learned
// (via a prior fallback) that an earlier model in the chain is capped, start
// the new item on the model we know currently works instead of wasting
// attemptsPerModel retries re-discovering the same limit. An explicit pick of
// a model OTHER than the chain's default is always honored as-is — this only
// smooths out the common "left the dropdown on its default" case.
function resolveStartModel(mode, requestedModel, settings) {
  const req = String(requestedModel || '').trim();
  if (mode !== 'text-to-image') return req;
  if (settings.modelFallbackEnabled === false) return req;
  if (!state.stickyImageModel) return req;

  const chain = normalizedChain(settings);
  const isUnspecifiedOrDefault = !req || req.toLowerCase() === chain[0].toLowerCase();
  const stickyStillInChain = chain.some(c => c.toLowerCase() === state.stickyImageModel.toLowerCase());

  if (isUnspecifiedOrDefault && stickyStillInChain) return state.stickyImageModel;
  return req;
}

// ─── Automation loop ──────────────────────────────────────────────────────────

let runLoopActive = false;

// Remembers the last model/ratio/count/resolution combo actually applied on each
// worker's tab+project, so back-to-back items with identical settings can skip
// the settings-panel click-through in runItemViaBrowser() entirely and go
// straight to typing the prompt. Cleared whenever a fallback switches the model,
// so the "on failure, re-check everything" behavior is preserved — only the
// happy path (bulk prompts, same model) gets faster.
const lastAppliedConfig = new Map(); // slot -> { key, projectId }

function configKeyFor(projectId, storeMode, modelText, ratio, count, resolution) {
  return `${projectId}|${storeMode}|${modelText}|${ratio}|${count}|${resolution}`;
}

// True once the user has paused or stopped — the long-running submit/poll loops
// poll this and bail with AF_ABORTED so Pause/Stop take effect within seconds
// instead of only between items.
function runAborted() { return state.status !== 'running'; }
const AF_ABORTED = 'AF_ABORTED';

// One worker: claims the next pending item and runs it, using its own dedicated
// Flow tab (identified by `slot`), then loops until the queue is drained or the
// user pauses/stops. Multiple workers run concurrently, one per Flow tab, so N
// prompts can generate in parallel instead of one at a time.
async function workerLoop(slot) {
  while (state.status === 'running') {
    // Synchronous claim — no await between the find and the status flip — so two
    // concurrent workers can never grab the same queue item.
    const idx = state.queue.findIndex(i => i.status === 'pending');
    if (idx === -1) break; // nothing left to claim right now

    const item = state.queue[idx];
    item.status    = 'running';
    item.startedAt = Date.now();
    await saveQueue();
    broadcastState();

    broadcast({ type: 'PROGRESS', payload: { message: `Running: ${item.prompt.slice(0, 60)}…`, itemId: item.id } });

    try {
      await processItem(item, slot);
      item.status      = 'done';
      item.completedAt = Date.now();
      track('item_done', { mode: item.mode });
      await saveQueue();

      state.history.unshift({ ...item });
      if (state.history.length > 200) state.history.pop();
      await saveHistory();

      broadcastState();
      broadcast({ type: 'ITEM_DONE', payload: { itemId: item.id } });

      if (state.status !== 'running') break;
      await sleep(state.settings.delayBetween);

    } catch (err) {
      // Paused/stopped mid-item: revert it to pending for resume and exit quietly
      // — don't count it as a failure or burn a retry.
      if (err && err.message === AF_ABORTED) {
        item.status    = 'pending';
        item.startedAt = null;
        await saveQueue();
        broadcastState();
        break;
      }
      // A failure means we can no longer trust Flow's on-screen state (stuck
      // panel, crashed page, wrong model applied, etc.) — drop the "skip setup"
      // cache for this tab so the next attempt does a full, verified configure
      // pass instead of assuming everything is still as we left it.
      lastAppliedConfig.delete(slot);

      item.retries++;
      item.modelAttempts = (item.modelAttempts || 0) + 1;
      const s = state.settings;
      const attemptsPerModel = Math.max(1, parseInt(s.attemptsPerModel, 10) || 3);
      const currentModelLabel = item.model || (item.mode === 'text-to-image' ? normalizedChain(s)[0] : 'default model');

      if (item.modelAttempts < attemptsPerModel) {
        // Same model, same everything — just try submitting again. Cheap: no
        // project/model re-setup is forced here, processItem only redoes what
        // it finds missing.
        item.status = 'pending';
        broadcast({ type: 'PROGRESS', payload: { message: `Attempt ${item.modelAttempts}/${attemptsPerModel} on "${currentModelLabel}" failed (${err.message}) — retrying…`, itemId: item.id, level: 'warn' } });
      } else {
        const next = nextFallbackModel(item, s);
        if (next) {
          // This model appears stuck or rate/limit-capped — hand the item to the
          // next model in the chain and give it a fresh set of attempts.
          item.model = next;
          item.modelAttempts = 0;
          item.status = 'pending';
          broadcast({ type: 'PROGRESS', payload: { message: `"${currentModelLabel}" failed ${attemptsPerModel}× in a row (likely a daily limit or a stuck generation) — switching to "${next}"…`, itemId: item.id, level: 'warn' } });
          track('model_fallback', { from: currentModelLabel, to: next });

          // Remember this as the working model for the rest of the session so
          // OTHER/NEW queue items also start here instead of re-hitting the
          // now-capped "${currentModelLabel}" and burning retries all over again.
          if (item.mode === 'text-to-image' && state.stickyImageModel !== next) {
            state.stickyImageModel = next;
            saveSticky();
          }
        } else {
          // Out of retries AND out of fallback models — this needs a human.
          item.status      = 'error';
          item.error       = err.message;
          item.completedAt = Date.now();
          track('item_error');
          state.history.unshift({ ...item });
          if (state.history.length > 200) state.history.pop();
          await saveHistory();
          broadcast({ type: 'ITEM_ERROR', payload: { itemId: item.id, error: err.message } });

          if (s.pauseOnExhausted !== false) {
            state.status = 'paused';
            broadcast({ type: 'PROGRESS', payload: { message: `Paused — "${item.prompt.slice(0, 60)}…" failed on every model in the fallback chain (${err.message}). Check the Flow tab / your account limits, then press Resume.`, itemId: item.id, level: 'error' } });
            broadcast({ type: 'ACTION_REQUIRED', payload: { itemId: item.id, error: err.message } });
          }
        }
      }
      await saveQueue();
      broadcastState();
      await sleep(1000);
    }
  }
}

async function runLoop() {
  if (runLoopActive) return;
  runLoopActive = true;

  const n = Math.max(1, Math.min(5, parseInt(state.settings.concurrency, 10) || 1));

  try {
    await Promise.all(Array.from({ length: n }, (_, slot) => workerLoop(slot)));
  } finally {
    runLoopActive = false;
    if (state.status === 'running') state.status = 'idle';
    state.currentIndex = null;
    state.currentItem  = null;
    // Release the debugger (removes the "debugging this browser" banner) when
    // there's no more work to do.
    detachAllDebuggers();
    broadcastState();
  }
}

// ─── scripting.executeScript helpers (MAIN world) ─────────────────────────────

// Inject the MAIN-world page hook (token capture + projectId tracking +
// generation-response capture). It is idempotent via the window.__afHookInstalled
// guard, so re-injecting on every run is safe and self-heals after navigations.
async function installInterceptor(tabId) {
  try {
    await chrome.scripting.executeScript({
      target: { tabId },
      world: 'MAIN',
      files: ['src/page-hook.js']
    });
  } catch {}
}

// Inject the MAIN-world visible-DOM driver (window.__afEngine). Idempotent.
async function installFlowDom(tabId) {
  try {
    await chrome.scripting.executeScript({
      target: { tabId },
      world: 'MAIN',
      files: ['src/flow-dom.js']
    });
  } catch {}
}

// The text to match in Flow's model menu. With dynamic discovery the queue stores
// the real Flow display name (e.g. "Nano Banana Pro", "Omni Flash") — pass those
// straight through. Legacy tier keys still map for backward compatibility.
function modelDisplayFor(mode, tier) {
  const raw = String(tier || '').trim();
  if (/\s/.test(raw) || /banana|veo|imagen|flash|omni|nano/i.test(raw)) return raw; // real display name
  const t = raw.toLowerCase();
  if (mode === 'text-to-image') {
    if (t === 'narwhal' || t === 'nano2') return 'Nano Banana 2';
    return 'Nano Banana Pro';
  }
  if (t === 'fast') return 'Fast';
  if (t === 'quality') return 'Quality';
  return 'Lite';
}

// Run a self-contained function in the page's MAIN world and return its result.
async function pageEval(tabId, func, args = []) {
  try {
    const [res] = await chrome.scripting.executeScript({ target: { tabId }, world: 'MAIN', func, args });
    return res?.result;
  } catch (e) {
    return undefined;
  }
}

// Acquire a Google Flow OAuth access token from the page — the exact path the
// site itself uses. Tries the app's own refresher first, then a token captured
// from the page's outgoing requests, then the NextAuth session endpoint.
async function getAccessToken(tabId) {
  try {
    const [res] = await chrome.scripting.executeScript({
      target: { tabId },
      world: 'MAIN',
      func: async () => {
        const now = Date.now();
        const cached = window.__afTokenCache;
        if (cached && cached.token && cached.expiresAt > now + 5000) return cached.token;
        // 1) The Flow app's own token refresher (primary, same path the site uses)
        if (typeof window.refreshAccessToken === 'function') {
          try {
            const t = await window.refreshAccessToken();
            let token = '', expiresAt = 0;
            if (typeof t === 'string') token = t.trim();
            else if (t) {
              token = String(t.access_token || t.accessToken || t.token || '').trim();
              const exp = t.expires;
              if (exp != null && exp !== '') {
                const n = Number(exp);
                expiresAt = Number.isFinite(n) ? (n > 1e12 ? n : n * 1000) : (Date.parse(String(exp)) || 0);
              }
            }
            if (token) {
              window.__afTokenCache = { token, expiresAt: expiresAt > now ? expiresAt : now + 30000 };
              return token;
            }
          } catch {}
        }
        // 2) Token captured from the page's own outgoing API requests
        if (window.__afState && window.__afState.token) return window.__afState.token;
        // 3) NextAuth session endpoint fallback
        try {
          const f = window.__afNativeFetch || window.fetch;
          const r = await f.call(window, '/fx/api/auth/session', { credentials: 'same-origin', cache: 'no-store' });
          if (r.ok) {
            const j = await r.json().catch(() => null);
            const token = String((j && (j.access_token || j.accessToken || (j.user && j.user.access_token))) || '').trim();
            if (token) { window.__afTokenCache = { token, expiresAt: now + 30000 }; return token; }
          }
        } catch {}
        return '';
      }
    });
    return res?.result || '';
  } catch { return ''; }
}

async function getPageState(tabId) {
  try {
    const [res] = await chrome.scripting.executeScript({
      target: { tabId },
      world: 'MAIN',
      func: () => {
        const m = location.pathname.match(/\/project\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i);
        return {
          href: location.href,
          token: window.__afState?.token || null,
          projectId: m?.[1] || window.__afState?.projectId || null,
        };
      }
    });
    return res?.result || {};
  } catch { return {}; }
}

async function waitForProjectState(tabId, timeoutMs = 30000) {
  const deadline = Date.now() + timeoutMs;
  let last = {};
  while (Date.now() < deadline) {
    last = await getPageState(tabId);
    if (last?.projectId) return last;
    await sleep(500);
  }
  return last || {};
}

async function getRecaptchaToken(tabId, action) {
  try {
    const [res] = await chrome.scripting.executeScript({
      target: { tabId },
      world: 'MAIN',
      func: async (siteKey, act) => {
        try {
          const g = window.grecaptcha;
          if (!g?.enterprise?.execute) return '';
          if (typeof g.enterprise.ready === 'function') {
            await new Promise(r => g.enterprise.ready(r));
          }
          return String(await g.enterprise.execute(siteKey, { action: act }) || '').trim();
        } catch { return ''; }
      },
      args: ['6LdsFiUsAAAAAIjVDZcuLhaHiDn5nnHVXVRQGeMV', action]
    });
    return res?.result || '';
  } catch { return ''; }
}

// POST to a Flow API endpoint from the page's MAIN world, attaching the OAuth
// Bearer token (cookies alone return HTTP 401 — this was the core bug).
async function callFlowApi(tabId, url, body) {
  const token = await getAccessToken(tabId);
  if (!token) {
    return {
      ok: false, status: 401, statusText: 'no_access_token',
      text: 'Could not obtain a Google Flow access token. Open labs.google/flow, sign in, open a project, and keep that tab loaded.'
    };
  }
  const [res] = await chrome.scripting.executeScript({
    target: { tabId },
    world: 'MAIN',
    func: async (u, b, tok) => {
      try {
        const f = window.__afNativeFetch || window.fetch;
        const r = await f.call(window, u, {
          method: 'POST',
          mode: 'cors',
          credentials: 'include',
          headers: { 'Content-Type': 'text/plain;charset=UTF-8', authorization: 'Bearer ' + tok },
          body: b
        });
        const text = await r.text().catch(() => '');
        return { ok: r.ok, status: r.status, statusText: r.statusText, text };
      } catch (e) {
        return { ok: false, status: 0, statusText: e.message, text: '' };
      }
    },
    args: [url, JSON.stringify(body), token]
  });
  if (!res?.result) throw new Error('scripting.executeScript returned no result');
  return res.result;
}

// ─── Flow API request builders (ported from Auto Flow Factory) ─────────────────

const FLOW_API = 'https://aisandbox-pa.googleapis.com';

function normalizeVideoAspectRatio(v = 'landscape') {
  const r = String(v).trim().toLowerCase();
  if (r === 'portrait' || r === '9:16') return 'VIDEO_ASPECT_RATIO_PORTRAIT';
  if (r === 'square' || r === '1:1') return 'VIDEO_ASPECT_RATIO_SQUARE';
  return 'VIDEO_ASPECT_RATIO_LANDSCAPE';
}

function normalizeImageAspectRatio(v = 'landscape') {
  const r = String(v).trim().toLowerCase();
  if (r === '4:3') return 'IMAGE_ASPECT_RATIO_LANDSCAPE_FOUR_THREE';
  if (r === '3:4') return 'IMAGE_ASPECT_RATIO_PORTRAIT_THREE_FOUR';
  if (r === 'portrait' || r === '9:16') return 'IMAGE_ASPECT_RATIO_PORTRAIT';
  if (r === 'square' || r === '1:1') return 'IMAGE_ASPECT_RATIO_SQUARE';
  return 'IMAGE_ASPECT_RATIO_LANDSCAPE';
}

function buildClientContext({ projectId = '', recaptchaToken = '' } = {}) {
  const ctx = { tool: 'PINHOLE', sessionId: `;${Date.now()}`, userPaygateTier: 'PAYGATE_TIER_TWO' };
  if (projectId) ctx.projectId = String(projectId);
  if (recaptchaToken) ctx.recaptchaContext = { token: String(recaptchaToken), applicationType: 'RECAPTCHA_APPLICATION_TYPE_WEB' };
  return ctx;
}

function audioPref(returnSilentVideos) {
  return returnSilentVideos === false ? 'BLOCK_SILENCED_VIDEOS' : 'RETURN_SILENCED_VIDEOS';
}
const randSeed = () => Math.floor(Math.random() * 2147483647);

function buildTextToVideoBody({ prompt, projectId, recaptchaToken, batchId, videoModelKey = 'veo_3_1_t2v_lite_low_priority', repeatCount = 1, aspectRatio = 'landscape', returnSilentVideos = true }) {
  const n = clampCount(repeatCount);
  const apiAspect = normalizeVideoAspectRatio(aspectRatio);
  const text = String(prompt || '').trim();
  return {
    mediaGenerationContext: { batchId, audioFailurePreference: audioPref(returnSilentVideos) },
    clientContext: buildClientContext({ projectId, recaptchaToken }),
    requests: Array.from({ length: n }, () => ({
      aspectRatio: apiAspect,
      seed: randSeed(),
      textInput: { structuredPrompt: { parts: [{ text }] } },
      videoModelKey,
      metadata: {}
    })),
    useV2ModelConfig: true
  };
}

function buildTextToImageBody({ prompt, projectId, recaptchaToken, batchId, imageModelName = 'GEM_PIX_2', repeatCount = 1, aspectRatio = 'landscape' }) {
  const clientContext = buildClientContext({ projectId, recaptchaToken });
  const n = clampCount(repeatCount);
  const apiAspect = normalizeImageAspectRatio(aspectRatio);
  const text = String(prompt || '').trim();
  return {
    clientContext,
    mediaGenerationContext: { batchId },
    useNewMedia: true,
    requests: Array.from({ length: n }, () => ({
      clientContext,
      imageModelName,
      imageAspectRatio: apiAspect,
      structuredPrompt: { parts: [{ text }] },
      seed: randSeed(),
      imageInputs: []
    }))
  };
}

function buildVideoStartImageBody({ prompt, projectId, recaptchaToken, startMediaId, batchId, videoModelKey = 'veo_3_1_i2v_lite_low_priority', repeatCount = 1, aspectRatio = 'landscape', returnSilentVideos = true }) {
  const n = clampCount(repeatCount);
  const apiAspect = normalizeVideoAspectRatio(aspectRatio);
  const text = String(prompt || '').trim();
  const mediaId = String(startMediaId || '').trim();
  return {
    mediaGenerationContext: { batchId, audioFailurePreference: audioPref(returnSilentVideos) },
    clientContext: buildClientContext({ projectId, recaptchaToken }),
    requests: Array.from({ length: n }, () => ({
      aspectRatio: apiAspect,
      seed: randSeed(),
      textInput: { structuredPrompt: { parts: [{ text }] } },
      videoModelKey,
      metadata: {},
      startImage: { mediaId, cropCoordinates: { top: 0, left: 0, bottom: 1, right: 1 } }
    })),
    useV2ModelConfig: true
  };
}

function buildVideoStatusBody({ projectId, mediaIds = [] }) {
  return {
    media: mediaIds.map(name => ({ name: String(name || '').trim(), projectId: String(projectId || '').trim() }))
  };
}

function buildUploadImageBody({ projectId, imageBytes, mimeType = 'image/png', fileName = 'ref.png' }) {
  return {
    clientContext: { projectId: String(projectId || '').trim(), tool: 'PINHOLE' },
    imageBytes: String(imageBytes || '').replace(/\s+/g, ''),
    isUserUploaded: true,
    isHidden: false,
    mimeType: String(mimeType || 'image/png').trim(),
    fileName: String(fileName || 'ref.png').trim()
  };
}

function parseFlowJson(text = '') {
  const cleaned = String(text || '').replace(/^\)\]\}',?\s*/, '').trim();
  if (!cleaned) return null;
  try { return JSON.parse(cleaned); } catch { return null; }
}

function extractMediaIds(data, { projectId = '', exclude = [] } = {}) {
  const out = new Set();
  const excluded = new Set(exclude.map(id => String(id || '').trim().toLowerCase()).filter(Boolean));
  const projLower = String(projectId || '').trim().toLowerCase();
  const uuidRe = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  const add = v => {
    const id = String(v || '').trim();
    if (!uuidRe.test(id)) return;
    if (projLower && id.toLowerCase() === projLower) return;
    if (excluded.has(id.toLowerCase())) return;
    out.add(id);
  };
  const mediaRows = Array.isArray(data?.media) ? data.media : (data?.media ? [data.media] : []);
  for (const m of mediaRows) add(m?.name);
  if (Array.isArray(data?.operations)) {
    for (const op of data.operations) {
      add(op?.operation?.metadata?.primaryMediaId);
      add(op?.operation?.response?.media?.name);
      add(op?.operation?.response?.mediaGenerationId);
      add(op?.mediaGenerationId);
      add(op?.operation?.name);
    }
  }
  if (Array.isArray(data?.workflows)) {
    for (const wf of data.workflows) add(wf?.metadata?.primaryMediaId);
  }
  return [...out];
}

// Parse the batchCheckAsyncVideoGenerationStatus response using the real Flow
// field path: media[].mediaMetadata.mediaStatus.mediaGenerationStatus, and pull
// the direct fifeUrl so we can download without a second redirect round-trip.
function parseVideoStatus(data, mediaIds) {
  const rows = Array.isArray(data?.media) ? data.media : [];
  const byId = new Map();
  for (const m of rows) {
    const name = String(m?.name || '').trim();
    if (name) byId.set(name, m);
  }
  return mediaIds.map(id => {
    const m = byId.get(id) || rows.find(r => String(r?.name || '').trim() === id) || null;
    const raw = String(m?.mediaMetadata?.mediaStatus?.mediaGenerationStatus || '').trim().toUpperCase();
    let state = 'pending';
    if (raw === 'MEDIA_GENERATION_STATUS_SUCCESSFUL') state = 'complete';
    else if (/FAIL|REJECT|CANCEL|ERROR/.test(raw)) state = 'failed';
    const mediaUrl = String(
      m?.video?.generatedVideo?.fifeUrl || m?.video?.fifeUrl || m?.mediaUrl || ''
    ).trim();
    return { id, state, raw, mediaUrl };
  });
}

// ─── Video status polling ──────────────────────────────────────────────────────
// Resolves to the list of completed { id, mediaUrl } once every video is done.

async function pollVideoStatus(tabId, projectId, mediaIds, timeoutMs, itemId) {
  const deadline = Date.now() + timeoutMs;
  const url = `${FLOW_API}/v1/video:batchCheckAsyncVideoGenerationStatus`;

  while (Date.now() < deadline) {
    await sleep(8000);
    if (runAborted()) throw new Error(AF_ABORTED);
    let resp;
    try {
      resp = await callFlowApi(tabId, url, buildVideoStatusBody({ projectId, mediaIds }));
    } catch (e) {
      broadcast({ type: 'PROGRESS', payload: { message: `Poll error: ${e.message}`, level: 'warn', itemId } });
      continue;
    }
    if (!resp.ok) {
      broadcast({ type: 'PROGRESS', payload: { message: `Status check failed (HTTP ${resp.status}), retrying…`, level: 'warn', itemId } });
      continue;
    }
    const statuses = parseVideoStatus(parseFlowJson(resp.text), mediaIds);
    const done = statuses.filter(s => s.state === 'complete').length;
    const failed = statuses.filter(s => s.state === 'failed').length;
    broadcast({ type: 'PROGRESS', payload: { message: `Generating… ${done}/${mediaIds.length} ready${failed ? `, ${failed} failed` : ''}`, level: 'info', itemId } });
    if (statuses.every(s => s.state === 'complete' || s.state === 'failed')) {
      const completed = statuses.filter(s => s.state === 'complete');
      if (completed.length === 0) throw new Error('All video generations failed on Google Flow.');
      return completed;
    }
  }
  throw new Error(`Video generation timed out after ${Math.round(timeoutMs / 60000)} min`);
}

// ═══════════════════════════════════════════════════════════════════════════════
//  Chrome Debugger (CDP) engine — drives the Flow website like the real extension
//  (shows "AutoFlow started debugging this browser"): switch model, paste prompt,
//  press Enter, then the page fires its own generation request which we capture.
// ═══════════════════════════════════════════════════════════════════════════════

const CDP_PROTOCOL = '1.3';
const dbgSessions = new Set();

function dbgSend(tabId, method, params = {}) {
  return new Promise((resolve, reject) => {
    chrome.debugger.sendCommand({ tabId }, method, params, (res) => {
      if (chrome.runtime.lastError) reject(new Error(chrome.runtime.lastError.message));
      else resolve(res);
    });
  });
}

async function dbgAttach(tabId) {
  if (dbgSessions.has(tabId)) {
    try { await dbgSend(tabId, 'Runtime.evaluate', { expression: '1', returnByValue: true }); return; }
    catch { dbgSessions.delete(tabId); }
  }
  await new Promise((resolve, reject) => {
    chrome.debugger.attach({ tabId }, CDP_PROTOCOL, () => {
      const err = chrome.runtime.lastError;
      if (err && !/already attached/i.test(err.message || '')) return reject(new Error(err.message));
      resolve();
    });
  });
  dbgSessions.add(tabId);
  try { await dbgSend(tabId, 'Page.enable'); } catch {}
  try { await dbgSend(tabId, 'Page.setInterceptFileChooserDialog', { enabled: true }); } catch {}
}

async function dbgDetach(tabId) {
  if (!dbgSessions.has(tabId)) return;
  dbgSessions.delete(tabId);
  await new Promise((resolve) => {
    try { chrome.debugger.detach({ tabId }, () => { void chrome.runtime.lastError; resolve(); }); }
    catch { resolve(); }
  });
}

// Synthetic mouse click by viewport coordinate (matches the real extension).
async function cdpClick(tabId, x, y) {
  const px = Math.max(1, Math.round(x));
  const py = Math.max(1, Math.round(y));
  await dbgSend(tabId, 'Input.dispatchMouseEvent', { type: 'mouseMoved', x: px, y: py, button: 'none', buttons: 0, pointerType: 'mouse' });
  await sleep(35);
  await dbgSend(tabId, 'Input.dispatchMouseEvent', { type: 'mousePressed', x: px, y: py, button: 'left', buttons: 1, clickCount: 1, pointerType: 'mouse' });
  await sleep(45);
  await dbgSend(tabId, 'Input.dispatchMouseEvent', { type: 'mouseReleased', x: px, y: py, button: 'left', buttons: 0, clickCount: 1, pointerType: 'mouse' });
}

async function cdpPressEnter(tabId) {
  const base = { key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13, modifiers: 0 };
  await dbgSend(tabId, 'Input.dispatchKeyEvent', { type: 'keyDown', ...base });
  await sleep(35);
  await dbgSend(tabId, 'Input.dispatchKeyEvent', { type: 'keyUp', ...base });
}

async function cdpPressModifiedEnter(tabId, modifier) {
  const modifiers = modifier === 'meta' ? 4 : (modifier === 'ctrl' ? 2 : 0);
  const modKey = modifier === 'meta'
    ? { key: 'Meta', code: 'MetaLeft', windowsVirtualKeyCode: 91, nativeVirtualKeyCode: 91 }
    : { key: 'Control', code: 'ControlLeft', windowsVirtualKeyCode: 17, nativeVirtualKeyCode: 17 };
  const enter = { key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13, modifiers };
  await dbgSend(tabId, 'Input.dispatchKeyEvent', { type: 'keyDown', ...modKey, modifiers });
  await sleep(25);
  await dbgSend(tabId, 'Input.dispatchKeyEvent', { type: 'keyDown', ...enter });
  await sleep(35);
  await dbgSend(tabId, 'Input.dispatchKeyEvent', { type: 'keyUp', ...enter });
  await sleep(25);
  await dbgSend(tabId, 'Input.dispatchKeyEvent', { type: 'keyUp', ...modKey, modifiers: 0 });
}

// Clean up our session tracking if the user clicks "Cancel" on the debugger banner.
chrome.debugger.onDetach.addListener((source) => {
  if (source && source.tabId != null) dbgSessions.delete(source.tabId);
});
// Suppress the native file picker (we never need it) while attached.
chrome.debugger.onEvent.addListener((source, method) => {
  if (method === 'Page.fileChooserOpened' && source && source.tabId != null) {
    dbgSend(source.tabId, 'Page.handleFileChooser', { action: 'cancel' }).catch(() => {});
  }
});

// ─── MAIN-world DOM drivers (run inside the Flow page via pageEval) ─────────────
// Each is fully self-contained (no closure refs) so it can be serialized.

function pageResolveComposer() {
  function vis(el) {
    if (!el) return false;
    const r = el.getBoundingClientRect();
    const s = getComputedStyle(el);
    return r.width > 0 && r.height > 0 && s.visibility !== 'hidden' && s.display !== 'none';
  }
  const editor = document.querySelector("[data-slate-editor='true'], textarea, [role='textbox'], [contenteditable='true']");
  let create = null;
  try {
    const btns = Array.from(document.querySelectorAll("button, [role='button']")).filter(vis);
    create = btns.find(n => /arrow_forward/i.test(n.textContent || '')) || null;
  } catch (e) {}
  const er = editor && vis(editor) ? editor.getBoundingClientRect() : null;
  const cr = create ? create.getBoundingClientRect() : null;
  const pid = (location.pathname.match(/\/project\/([0-9a-f-]{36})/i) || [])[1] ||
    (window.__afState && window.__afState.projectId) || null;
  return {
    hasEditor: !!(editor && vis(editor)),
    hasCreate: !!create,
    projectId: pid,
    editorRect: er ? { x: er.x, y: er.y, w: er.width, h: er.height } : null,
    createRect: cr ? { x: cr.x, y: cr.y, w: cr.width, h: cr.height } : null
  };
}

function pageFindStore() {
  const slateEl = document.querySelector("[data-slate-editor='true']");
  if (!slateEl) return null;
  const fk = Object.keys(slateEl).find(k => k.startsWith('__reactFiber'));
  if (!fk) return null;
  let fiber = slateEl[fk];
  for (let d = 0; fiber && d < 40; d++, fiber = fiber.return) {
    const s = fiber.memoizedProps && fiber.memoizedProps.promptBoxStore;
    if (s && typeof s.getState === 'function') return s;
  }
  return null;
}

function pageApplySettings(storeMode, modelKey, videoApi, imageModelName, outputs, storeAspect, returnSilent) {
  const out = { storeFound: false, modeSet: false, modelSet: false, visibleTab: false, error: null };
  function pointerClick(el) {
    try {
      const r = el.getBoundingClientRect();
      const x = r.x + r.width / 2, y = r.y + r.height / 2;
      const o = { bubbles: true, cancelable: true, clientX: x, clientY: y, view: window };
      try { el.dispatchEvent(new PointerEvent('pointerover', o)); } catch (e) {}
      try { el.dispatchEvent(new PointerEvent('pointerdown', o)); } catch (e) {}
      el.dispatchEvent(new MouseEvent('mousedown', o));
      if (el.focus) el.focus();
      try { el.dispatchEvent(new PointerEvent('pointerup', o)); } catch (e) {}
      el.dispatchEvent(new MouseEvent('mouseup', o));
      el.dispatchEvent(new MouseEvent('click', o));
    } catch (e) {}
  }
  try {
    const slateEl = document.querySelector("[data-slate-editor='true']");
    let store = null;
    if (slateEl) {
      const fk = Object.keys(slateEl).find(k => k.startsWith('__reactFiber'));
      let fiber = fk ? slateEl[fk] : null;
      for (let d = 0; fiber && d < 40; d++, fiber = fiber.return) {
        const s = fiber.memoizedProps && fiber.memoizedProps.promptBoxStore;
        if (s && typeof s.getState === 'function') { store = s; break; }
      }
    }
    if (store) {
      out.storeFound = true;
      const a = (store.getState() && store.getState().actions) || {};
      const aspect = storeAspect || 'LANDSCAPE';
      const count = Math.max(1, Math.min(4, parseInt(outputs, 10) || 1));
      try { if (storeMode && a.setMode) { a.setMode(storeMode); out.modeSet = true; } } catch (e) {}
      try { if (a.setAspectRatio) a.setAspectRatio(aspect); } catch (e) {}
      try { if (a.setOutputsPerPrompt) a.setOutputsPerPrompt(count); } catch (e) {}
      try { if (storeMode !== 'IMAGE' && a.setSelectedVideoDuration) a.setSelectedVideoDuration(8); } catch (e) {}
      // Return-silent-videos preference (best-effort; the API path is authoritative).
      try {
        if (storeMode !== 'IMAGE') {
          if (typeof a.setReturnSilentVideos === 'function') a.setReturnSilentVideos(returnSilent !== false);
          else store.setState({ returnSilentVideos: returnSilent !== false });
        }
      } catch (e) {}
      try {
        if (storeMode !== 'IMAGE' && modelKey) {
          store.setState({ currentModelKeys: { videoApi: videoApi, videoModelKey: modelKey } });
          out.modelSet = true;
        }
      } catch (e) {}
      // Image model — best-effort (the API path is authoritative for images).
      try {
        if (storeMode === 'IMAGE' && imageModelName) {
          if (typeof a.setImageModel === 'function') a.setImageModel(imageModelName);
          const cur = (store.getState() && store.getState().currentModelKeys) || {};
          store.setState({ currentModelKeys: { ...cur, imageModelName } });
          out.modelSet = true;
        }
      } catch (e) {}
    }
    // Best-effort visible mode-tab click so the user actually sees it switch.
    try {
      const suffix = storeMode === 'IMAGE' ? '-trigger-IMAGE'
        : (storeMode === 'VIDEO_FRAMES' ? '-trigger-VIDEO_FRAMES' : '-trigger-VIDEO');
      const tab = Array.from(document.querySelectorAll("[role='tab'], button[role='tab']"))
        .find(n => String(n.id || '').endsWith(suffix));
      if (tab) { pointerClick(tab); out.visibleTab = true; }
    } catch (e) {}
  } catch (e) { out.error = String((e && e.message) || e); }
  return out;
}

function pageInsertPrompt(prompt) {
  const out = { ok: false, method: null, persisted: '', error: null };
  try {
    const el = document.querySelector("[data-slate-editor='true'], textarea, [role='textbox'], [contenteditable='true']");
    if (!el) { out.error = 'editor_not_found'; return out; }
    if (el.focus) el.focus();

    let store = null, editor = null;
    const slateEl = document.querySelector("[data-slate-editor='true']");
    if (slateEl) {
      const fk = Object.keys(slateEl).find(k => k.startsWith('__reactFiber'));
      let fiber = fk ? slateEl[fk] : null;
      for (let d = 0; fiber && d < 40; d++, fiber = fiber.return) {
        const s = fiber.memoizedProps && fiber.memoizedProps.promptBoxStore;
        if (s && typeof s.getState === 'function') { store = s; break; }
      }
      if (store) { try { editor = store.getState().inputs && store.getState().inputs.textEditor; } catch (e) {} }
    }

    // Slate API path (preferred — fires the onChange that un-greys Create).
    if (editor && typeof editor.insertText === 'function') {
      try {
        if (typeof editor.select === 'function' && typeof editor.deleteFragment === 'function') {
          let len = 0;
          try { len = ((((editor.children || [])[0] || {}).children || [])[0] || {}).text; len = (len || '').length; } catch (e) { len = 0; }
          try { editor.select({ anchor: { path: [0, 0], offset: 0 }, focus: { path: [0, 0], offset: len } }); editor.deleteFragment(); } catch (e) {}
        }
        editor.insertText(prompt);
        if (typeof editor.onChange === 'function') editor.onChange();
        out.ok = true; out.method = 'slate';
      } catch (e) { out.error = 'slate:' + (e && e.message); }
    }
    // Store action path.
    if (!out.ok && store) {
      try {
        const a = (store.getState() && store.getState().actions) || {};
        if (a.setPrompt) { a.setPrompt(prompt); out.ok = true; out.method = 'store'; }
      } catch (e) { out.error = 'store:' + (e && e.message); }
    }
    // Legacy execCommand fallback.
    if (!out.ok) {
      try {
        el.focus();
        try { document.execCommand('selectAll', false, null); } catch (e) {}
        document.execCommand('insertText', false, prompt);
        out.ok = true; out.method = 'execCommand';
      } catch (e) { out.error = 'exec:' + (e && e.message); }
    }
    // Notify React's validators so the Create arrow becomes enabled.
    try {
      el.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: prompt }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
      el.dispatchEvent(new KeyboardEvent('keyup', { bubbles: true, key: ' ' }));
    } catch (e) {}
    try { out.persisted = (el.innerText || el.value || '').replace(/\s+/g, ' ').trim(); } catch (e) {}
  } catch (e) { out.error = String((e && e.message) || e); }
  return out;
}

function mapModeForStore(mode, modelTier) {
  if (mode === 'text-to-image')
    return { storeMode: 'IMAGE', label: 'Text → Image', modelKey: '', videoApi: '', imageModelName: imageModelNameFor(modelTier) };
  if (mode === 'frame-to-video')
    return { storeMode: 'VIDEO_FRAMES', label: 'Frame → Video', modelKey: videoModelKeyFor('i2v', modelTier), videoApi: 'batchAsyncGenerateVideoStartImage', imageModelName: '' };
  return { storeMode: 'VIDEO', label: 'Text → Video', modelKey: videoModelKeyFor('t2v', modelTier), videoApi: 'batchAsyncGenerateVideoText', imageModelName: '' };
}

async function waitForLastSubmit(tabId, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    await sleep(700);
    const ls = await pageEval(tabId, () => {
      try { return (window.__afState && window.__afState.lastSubmit) || null; } catch (e) { return null; }
    });
    if (ls && Array.isArray(ls.mediaIds) && ls.mediaIds.length) return ls;
  }
  return null;
}

// ─── Browser mode: visibly drive the website (real DOM, like the reference) ─────

// Reload the (already-created) project URL and re-arm our injected scripts. Used to
// recover from a Next.js client-side crash ("Application error") on the project page.
async function reloadProjectAndReinject(tabId, projectId) {
  // The page is about to reload — whatever model/settings were on-screen are
  // gone, so any "skip setup" cache for tabs pointed at this project is now
  // stale. We don't know which slot owns this tab here, so just drop the lot;
  // it only costs one extra prepare() per active worker, not correctness.
  lastAppliedConfig.clear();
  const url = `https://labs.google/fx/tools/flow/project/${projectId}`;
  await chrome.tabs.update(tabId, { url });
  // Wait for the SPA to load the editor again.
  const deadline = Date.now() + 30000;
  while (Date.now() < deadline) {
    await sleep(800);
    await installInterceptor(tabId);
    await installFlowDom(tabId);
    const ok = await pageEval(tabId, () => window.__afEngine && window.__afEngine.hasEditor() && !window.__afEngine.detectAppError());
    if (ok) { await sleep(800); return true; }
  }
  return false;
}

async function runItemViaBrowser(item, tabId, projectId, slot = 0) {
  broadcast({ type: 'PROGRESS', payload: { message: 'Connecting to the Flow tab…', itemId: item.id } });
  await dbgAttach(tabId);
  await installFlowDom(tabId);
  await sleep(150);

  // STEP 1 (reference parity): ensure a project is open — create one if needed by
  // clicking the real "New project" button and waiting for the editor+placeholder.
  let activeProjectId = projectId;
  if (!activeProjectId) {
    broadcast({ type: 'PROGRESS', payload: { message: 'Creating a new Flow project…', itemId: item.id } });
    const created = await pageEval(tabId, () => window.__afEngine.ensureProject());
    if (!created || !created.ok) {
      throw new Error('Could not create a Flow project (' + ((created && created.error) || 'unknown') + ')');
    }
    await sleep(1000);
    await installInterceptor(tabId);  // re-arm token/media capture on the new project
    await installFlowDom(tabId);
    const ps = await waitForProjectState(tabId, 30000);
    activeProjectId = ps?.projectId || created.projectId || '';
  }

  if (!(await pageEval(tabId, () => window.__afEngine && window.__afEngine.hasEditor()))) {
    throw new Error('Prompt box not found on the page');
  }

  // Let the new project's React tree fully settle before we touch it — driving the
  // editor mid-hydration is what triggers the "Application error" client crash.
  await sleep(1200);
  if (await pageEval(tabId, () => window.__afEngine.detectAppError())) {
    broadcast({ type: 'PROGRESS', payload: { message: 'Page crashed after project create — reloading…', level: 'warn', itemId: item.id } });
    if (activeProjectId && await reloadProjectAndReinject(tabId, activeProjectId)) {
      await dbgAttach(tabId);
    } else {
      throw new Error('Flow threw a client-side exception on the new project page and could not be recovered. Reload the Flow tab and retry.');
    }
  }

  const s = state.settings;
  const isImage = item.mode === 'text-to-image';
  const storeMode = isImage ? 'IMAGE' : (item.mode === 'frame-to-video' ? 'VIDEO_FRAMES' : 'VIDEO');
  const modelText = modelDisplayFor(item.mode, item.model);
  const ratio = isImage ? s.imageRatio : s.videoRatio;
  // Images: always ask Flow for exactly 1 per submission — asking for N at once is
  // what caused "4 requested, only 1 downloaded" (Flow doesn't reliably surface all
  // N media IDs from a single multi-count request). Instead we submit the SAME
  // prompt `imagesRepeats` times below, one clean generation each time.
  const imagesRepeats = isImage ? Math.max(1, Math.min(20, parseInt(s.imagesPerTask, 10) || 1)) : 1;
  const count = isImage ? 1 : s.videosPerTask;
  const resolution = isImage ? s.imageResolution : s.videoResolution;

  // STEP 2–12: settings → grid/small → agent off → model panel → mode/ratio/count/resolution/model.
  // Skip this whole click-through when the previous item on this tab already left
  // Flow configured identically (same project, mode, model, ratio, count,
  // resolution) — this is what makes bulk "just add prompts and run" fast. Any
  // change (including a model-fallback switch) invalidates the cache and forces
  // a fresh, fully-verified configure pass.
  const cfgKey = configKeyFor(projectId, storeMode, modelText, ratio, count, resolution);
  const cached = lastAppliedConfig.get(slot);
  const canSkipPrepare = cached && cached.key === cfgKey && await pageEval(tabId, () => !!(window.__afEngine && window.__afEngine.hasEditor() && window.__afEngine.hasEditor()));

  if (canSkipPrepare) {
    broadcast({ type: 'PROGRESS', payload: { message: `Using existing setup (${modelText})…`, itemId: item.id } });
  } else {
    broadcast({ type: 'PROGRESS', payload: { message: `Configuring model (${modelText})…`, itemId: item.id } });
    const prep = await pageEval(tabId, (o) => window.__afEngine.prepare(o), [{ storeMode, modelText, ratio, count, resolution }]);
    await sleep(300);
    // Log the full prepare outcome (incl. the panel tab dump) for diagnosis.
    try { console.log('[AutoFlow] prepare result:', JSON.stringify(prep)); } catch (e) {}
    // Cache the real model + resolution lists Flow showed us (piggyback discovery).
    if (prep && Array.isArray(prep.availableModels) && prep.availableModels.length) {
      await cacheDiscoveredModels(storeMode === 'IMAGE' ? 'image' : 'video', prep.availableModels);
    }
    if (prep && Array.isArray(prep.availableResolutions) && prep.availableResolutions.length) {
      await cacheDiscoveredResolutions(storeMode === 'IMAGE' ? 'image' : 'video', prep.availableResolutions);
    }
    // Don't generate the wrong media type: if the IMAGE tab never became active, stop.
    if (storeMode === 'IMAGE' && prep && prep.modeActive === false) {
      const tabs = (prep.tabs || []).map(t => `${t.label || t.id}${t.sel === 'true' || t.sel === 'active' ? '*' : ''}`).join(', ');
      const why = prep.error === 'no_model_settings_btn' ? 'the model-settings panel button was not found'
        : (prep.error && prep.error.indexOf('no_mode_tab') === 0) ? 'the Image tab was not found in the panel'
        : 'the Image tab did not become active after clicking';
      lastAppliedConfig.delete(slot);
      throw new Error(`Could not switch Flow to Image mode — ${why}. Panel tabs seen: [${tabs || 'none'}]. (* = currently selected). Reload the Flow tab and retry.`);
    }
    lastAppliedConfig.set(slot, { key: cfgKey, projectId });
  }

  // Images: repeat the whole type→submit→capture cycle imagesRepeats times, each
  // one a clean single-image generation. Collected across all repeats, then
  // downloaded together at the end. (Videos: imagesRepeats is always 1, so this
  // loop runs exactly once and behaves exactly as before.)
  const allMediaIds = [];
  let finalProjectId = activeProjectId;

  for (let rep = 1; rep <= imagesRepeats; rep++) {
    if (runAborted()) throw new Error(AF_ABORTED);
    if (imagesRepeats > 1) {
      broadcast({ type: 'PROGRESS', payload: { message: `Image ${rep} of ${imagesRepeats}…`, itemId: item.id } });
    }

    // STEP 13.5: attach custom character-reference images, if the item carries any.
    // Best-effort — non-fatal; logs what flow-dom found so the selector can be tuned.
    if (Array.isArray(item.characterRefs) && item.characterRefs.length) {
      if (runAborted()) throw new Error(AF_ABORTED);
      broadcast({ type: 'PROGRESS', payload: { message: `Attaching ${item.characterRefs.length} character reference${item.characterRefs.length > 1 ? 's' : ''}…`, itemId: item.id } });
      try {
        const cr = await pageEval(tabId, (urls) => window.__afEngine.uploadCharRefs(urls), [item.characterRefs]);
        try { console.log('[AutoFlow] uploadCharRefs result:', JSON.stringify(cr)); } catch (e) {}
        if (!cr || !cr.ok) broadcast({ type: 'PROGRESS', payload: { message: `Character refs not attached (${(cr && cr.error) || 'unknown'}) — continuing without them.`, level: 'warn', itemId: item.id } });
      } catch (e) {
        broadcast({ type: 'PROGRESS', payload: { message: `Character-ref attach failed (${e.message}) — continuing.`, level: 'warn', itemId: item.id } });
      }
    }

    // STEP 14: type the prompt into the Slate editor via its React fiber (replace all).
  // Flow validates against the Slate MODEL, so we require modelOk — a DOM-only fill
  // (execCommand fallback) is the classic cause of "Prompt must be provided".
  broadcast({ type: 'PROGRESS', payload: { message: 'Typing prompt…', itemId: item.id } });
  let ins = await pageEval(tabId, (t) => window.__afEngine.fillPrompt(t, true), [item.prompt]);
  try { console.log('[AutoFlow] fillPrompt result:', JSON.stringify(ins)); } catch (e) {}
  // If the fill itself crashed the page, recover by reloading the project URL.
  if (await pageEval(tabId, () => window.__afEngine && window.__afEngine.detectAppError && window.__afEngine.detectAppError())) {
    broadcast({ type: 'PROGRESS', payload: { message: 'Page crashed on prompt entry — reloading & retrying…', level: 'warn', itemId: item.id } });
    if (!(activeProjectId && await reloadProjectAndReinject(tabId, activeProjectId))) {
      throw new Error('Flow threw a client-side exception when the prompt was entered, and the page could not be recovered. Reload the Flow tab and retry.');
    }
    await dbgAttach(tabId);
    // Re-configure + re-type on the freshly reloaded project page.
    await pageEval(tabId, (o) => window.__afEngine.prepare(o), [{ storeMode, modelText, ratio, count }]);
    await sleep(300);
    ins = await pageEval(tabId, (t) => window.__afEngine.fillPrompt(t, true), [item.prompt]);
    try { console.log('[AutoFlow] fillPrompt (after reload) result:', JSON.stringify(ins)); } catch (e) {}
  }
  if (!ins || !ins.ok) throw new Error('Could not enter the prompt (' + ((ins && ins.error) || 'unknown') + ')');
  if (!ins.modelOk) {
    // Text reached the DOM but not Slate's model — reset cycle to force a clean sync.
    broadcast({ type: 'PROGRESS', payload: { message: 'Prompt not registered — resyncing…', level: 'warn', itemId: item.id } });
    ins = await pageEval(tabId, (t) => window.__afEngine.resyncPrompt(t), [item.prompt]);
    if (!ins || !ins.modelOk) {
      throw new Error('Prompt typed into the box but Flow never registered it (Slate model stayed empty — the editor instance was not found via React fiber; Flow DOM may have changed).');
    }
  }
  await sleep(300);

  // Bail clearly if the page crashed while we were configuring/typing.
  if (await pageEval(tabId, () => window.__afEngine.detectAppError())) {
    throw new Error('Flow threw a client-side exception while preparing the prompt. Reload the Flow tab and retry.');
  }

  // Clear the previous submit marker + snapshot tile count for acceptance checks.
  await pageEval(tabId, () => { try { if (window.__afState) window.__afState.lastSubmit = null; } catch (e) {} return true; });
  const tilesBefore = (await pageEval(tabId, () => window.__afEngine.tileCount())) || 0;

  // STEP 15: wait for the Create arrow to enable, then fire a TRUSTED CDP click and
  // verify acceptance (editor empties OR a new tile appears OR media IDs captured).
  // Only the submit uses a CDP click — never a synthetic one — to avoid double submits.
  broadcast({ type: 'PROGRESS', payload: { message: 'Clicking Create…', itemId: item.id } });
  await pageEval(tabId, () => window.__afEngine.waitForSubmitEnabled(4000));

  // A "live signal" check used as a HARD GUARD before every click: if a generation
  // has already started (media IDs captured OR new tiles OR editor cleared), we must
  // NOT click again — that is what turned 1 prompt into 8 images.
  const liveSignal = () => pageEval(tabId, (tb) => {
    const started = !!(window.__afState && window.__afState.lastSubmit && window.__afState.lastSubmit.mediaIds && window.__afState.lastSubmit.mediaIds.length);
    const tiles = window.__afEngine.tileCount();
    const editorEmpty = (document.querySelector('[contenteditable="true"][data-slate-editor="true"]')?.textContent || '').trim() === '';
    return { started, tiles, newTiles: tiles > tb, editorEmpty, rejected: window.__afEngine.detectPromptRejected() };
  }, [tilesBefore]);

  let submit = null;
  let lastDiag = null;
  const MAX_CLICKS = 2;               // bound credit waste: at most two real clicks
  for (let click = 1; click <= MAX_CLICKS && !submit; click++) {
    if (runAborted()) throw new Error(AF_ABORTED);
    // HARD GUARD: never click if a generation already started on a prior pass.
    const pre = await liveSignal();
    if (pre && (pre.started || pre.newTiles)) {
      submit = await waitForLastSubmit(tabId, 4000) || { mediaIds: [] };
      break;
    }

    const rect = await pageEval(tabId, () => window.__afEngine.getSubmitRect());
    lastDiag = await pageEval(tabId, () => window.__afEngine.submitDiagnostics());
    if (!rect) break;
    if (!rect.disabled) await cdpClick(tabId, rect.x + rect.w / 2, rect.y + rect.h / 2);

    // Patiently wait for ONE definitive outcome before considering another click.
    // Positive signals (any) → accepted, stop. Only a rejection toast triggers a retry.
    let rejected = false;
    const deadline = Date.now() + 25000;
    while (Date.now() < deadline && !submit) {
      if (runAborted()) throw new Error(AF_ABORTED);
      const st = await liveSignal();
      if (st && (st.started || st.newTiles)) { submit = await waitForLastSubmit(tabId, 6000) || { mediaIds: [] }; break; }
      if (st && st.editorEmpty) { submit = await waitForLastSubmit(tabId, 8000) || { mediaIds: [] }; break; }
      if (st && st.rejected) { rejected = true; break; }
      await sleep(600);
    }
    if (submit) break;

    if (rejected && click < MAX_CLICKS) {
      broadcast({ type: 'PROGRESS', payload: { message: `Prompt rejected — resyncing & retrying…`, level: 'warn', itemId: item.id } });
      const r = await pageEval(tabId, (t) => window.__afEngine.resyncPrompt(t), [item.prompt]);
      if (!r || !r.modelOk) {
        await pageEval(tabId, () => { const e = document.querySelector('[contenteditable="true"][data-slate-editor="true"]'); if (e) e.focus(); return true; });
      }
      await pageEval(tabId, () => window.__afEngine.waitForSubmitEnabled(4000));
      continue;
    }
    // No signal at all (and no rejection) → stop rather than risk a duplicate run.
    break;
  }

    if (!submit) {
      const d = lastDiag || (await pageEval(tabId, () => window.__afEngine && window.__afEngine.submitDiagnostics && window.__afEngine.submitDiagnostics())) || {};
      if (d.disabled) throw new Error(`Create button stayed disabled after typing (${d.promptText ? 'prompt present' : 'prompt missing'})`);
      if (!d.hasButton) throw new Error('Create button was not found on the page');
      if (!d.promptText) throw new Error('Prompt did not remain in the Flow editor');
      throw new Error(`Submit did not start a generation (button: ${d.buttonText || 'unknown'})`);
    }

    // STEP 16: capture this repeat's media ID(s) and fold them into the running total.
    const late = (submit.mediaIds && submit.mediaIds.length) ? submit : await waitForLastSubmit(tabId, 30000);
    const submittedState = activeProjectId ? { projectId: activeProjectId } : await waitForProjectState(tabId, 12000);
    finalProjectId = submittedState?.projectId || (late && late.projectId) || activeProjectId || finalProjectId || '';
    const mediaIds = ((late && late.mediaIds) || []).filter(id => !(finalProjectId && String(id).toLowerCase() === String(finalProjectId).toLowerCase()));
    if (!mediaIds.length) throw new Error(`Generation started but no media ID was captured (image ${rep} of ${imagesRepeats})`);
    allMediaIds.push(...mediaIds);

    if (rep < imagesRepeats) await sleep(800); // brief gap before the next clean submission
  }

  await finalizeOutputs(item, tabId, finalProjectId, allMediaIds);
}

// ─── API mode: call the Flow REST API directly (fallback) ──────────────────────

async function runItemViaApi(item, tabId, projectId) {
  const batchId = crypto.randomUUID();

  // Preflight: confirm we can obtain an access token before submitting.
  const preToken = await getAccessToken(tabId);
  if (!preToken) {
    throw new Error('Could not get a Google Flow access token. Open the Flow tab, sign in with a project open, then run again.');
  }

  const recaptchaAction = item.mode === 'text-to-image' ? 'IMAGE_GENERATION' : 'VIDEO_GENERATION';
  const recaptchaToken = await getRecaptchaToken(tabId, recaptchaAction);

  broadcast({ type: 'PROGRESS', payload: { message: `Submitting (API): "${item.prompt.slice(0, 50)}…"`, itemId: item.id } });

  let mediaIds = [];

  const s = state.settings;

  if (item.mode === 'text-to-image') {
    // Same fix as browser mode: ask for exactly 1 image per call, and repeat the
    // call imagesPerTask times, rather than one call asking for N (which was
    // where the missing 3-of-4 images went — same origin as the other bug).
    const url = `${FLOW_API}/v1/projects/${encodeURIComponent(projectId)}/flowMedia:batchGenerateImages`;
    const imageModelName = imageModelNameFor(item.model);
    const repeats = Math.max(1, Math.min(20, parseInt(s.imagesPerTask, 10) || 1));
    for (let rep = 1; rep <= repeats; rep++) {
      if (runAborted()) throw new Error(AF_ABORTED);
      if (repeats > 1) broadcast({ type: 'PROGRESS', payload: { message: `Image ${rep} of ${repeats} (API)…`, itemId: item.id } });
      const repBatchId = repeats > 1 ? crypto.randomUUID() : batchId;
      const resp = await callFlowApi(tabId, url, buildTextToImageBody({ prompt: item.prompt, projectId, recaptchaToken, batchId: repBatchId, imageModelName, repeatCount: 1, aspectRatio: s.imageRatio }));
      if (!resp.ok) throw new Error(`Image generation failed (HTTP ${resp.status}) on image ${rep} of ${repeats}: ${resp.text?.slice(0, 200)}`);
      const ids = extractMediaIds(parseFlowJson(resp.text), { projectId });
      if (!ids.length) throw new Error(`Image ${rep} of ${repeats} returned no media ID`);
      mediaIds.push(...ids);
      if (rep < repeats) await sleep(500);
    }

  } else if (item.mode === 'frame-to-video' && item.referenceImageDataUrl) {
    const imageBytes = item.referenceImageDataUrl.replace(/^data:[^;]+;base64,/, '');
    const mimeMatch = item.referenceImageDataUrl.match(/^data:([^;]+);/);
    const mimeType = mimeMatch?.[1] || 'image/png';
    const uploadResp = await callFlowApi(tabId, `${FLOW_API}/v1/flow/uploadImage`,
      buildUploadImageBody({ projectId, imageBytes, mimeType, fileName: 'reference.png' }));
    if (!uploadResp.ok) throw new Error(`Reference image upload failed (HTTP ${uploadResp.status})`);
    const uploadData = parseFlowJson(uploadResp.text);
    const startMediaId = uploadData?.media?.name || extractMediaIds(uploadData, { projectId })[0];
    if (!startMediaId) throw new Error('Upload succeeded but returned no media ID');

    const url = `${FLOW_API}/v1/video:batchAsyncGenerateVideoStartImage`;
    const videoModelKey = videoModelKeyFor('i2v', item.model);
    const resp = await callFlowApi(tabId, url, buildVideoStartImageBody({ prompt: item.prompt, projectId, recaptchaToken, startMediaId, batchId, videoModelKey, repeatCount: s.videosPerTask, aspectRatio: s.videoRatio, returnSilentVideos: s.returnSilentVideos }));
    if (!resp.ok) throw new Error(`Video generation failed (HTTP ${resp.status}): ${resp.text?.slice(0, 200)}`);
    mediaIds = extractMediaIds(parseFlowJson(resp.text), { projectId, exclude: [startMediaId] });

  } else {
    const url = `${FLOW_API}/v1/video:batchAsyncGenerateVideoText`;
    const videoModelKey = videoModelKeyFor('t2v', item.model);
    const resp = await callFlowApi(tabId, url, buildTextToVideoBody({ prompt: item.prompt, projectId, recaptchaToken, batchId, videoModelKey, repeatCount: s.videosPerTask, aspectRatio: s.videoRatio, returnSilentVideos: s.returnSilentVideos }));
    if (!resp.ok) throw new Error(`Video generation failed (HTTP ${resp.status}): ${resp.text?.slice(0, 200)}`);
    mediaIds = extractMediaIds(parseFlowJson(resp.text), { projectId });
  }

  await finalizeOutputs(item, tabId, projectId, mediaIds);
}

// ─── Shared completion + download ──────────────────────────────────────────────

async function finalizeOutputs(item, tabId, projectId, mediaIds) {
  if (!mediaIds || mediaIds.length === 0) {
    throw new Error('Generation request accepted but no media IDs returned — check your Google Flow project.');
  }

  // Poll for video completion (images return synchronously).
  let completed = mediaIds.map(id => ({ id, mediaUrl: '' }));
  if (item.mode !== 'text-to-image') {
    broadcast({ type: 'PROGRESS', payload: { message: `Generating ${mediaIds.length} video${mediaIds.length !== 1 ? 's' : ''}…`, itemId: item.id } });
    completed = await pollVideoStatus(tabId, projectId, mediaIds, state.settings.waitTimeout, item.id);
  }

  item.outputCount = completed.length;

  // Auto-download — prefer the direct fifeUrl from the status poll; fall back to
  // the cookie-authed media redirect endpoint on labs.google.
  if (state.settings.autoDownload) {
    const baseName = buildFilename(item);
    const ext = item.mode === 'text-to-image' ? 'png' : 'mp4';
    for (let i = 0; i < completed.length; i++) {
      const { id, mediaUrl } = completed[i];
      const dlUrl = mediaUrl || `https://labs.google/fx/api/trpc/media.getMediaUrlRedirect?name=${encodeURIComponent(id)}`;
      try {
        chrome.downloads.download({ url: dlUrl, filename: `${baseName}-${i + 1}.${ext}`, saveAs: false });
      } catch (e) {
        broadcast({ type: 'PROGRESS', payload: { message: `Download error: ${e.message}`, level: 'warn', itemId: item.id } });
      }
    }
  }

  broadcast({ type: 'PROGRESS', payload: { message: `Done — ${completed.length} output${completed.length !== 1 ? 's' : ''} generated.`, itemId: item.id } });
}

// ─── Main item processor (browser-first, API fallback) ─────────────────────────

async function processItem(item, slot = 0) {
  const tabId = await ensureFlowTab(slot);
  await installInterceptor(tabId);
  await installFlowDom(tabId);

  const engine = state.settings.engineMode || 'browser'; // 'browser' | 'api'
  // Browser (debugger) mode drives the website for text→video / text→image.
  // Frame→video needs reference-image upload, which the API path handles directly.
  const browserCapable = item.mode === 'text-to-video' || item.mode === 'text-to-image';

  // Auto-open a project if none is open (Flow's home has no projectId in the URL).
  let pageState = await getPageState(tabId);
  if (!pageState?.projectId) {
    const canBrowserStartOnFlowHome = browserCapable;
    if (canBrowserStartOnFlowHome) {
      broadcast({ type: 'PROGRESS', payload: { message: 'No project open — a new Flow project will be created…', itemId: item.id } });
    } else if (state.settings.autoCreateProject !== false) {
      broadcast({ type: 'PROGRESS', payload: { message: 'No project open — creating a new Flow project…', itemId: item.id } });
      // "New project" is a navigation button — a synthetic+native click drives it
      // (no debugger needed), so API mode stays banner-free until it must attach.
      const res = await pageEval(tabId, () => window.__afEngine && window.__afEngine.ensureProject());
      if (res && res.ok) {
        await sleep(1200);
        await installInterceptor(tabId);  // re-arm token/response capture on the new project
        await installFlowDom(tabId);
        pageState = res.projectId ? { ...pageState, projectId: res.projectId } : await waitForProjectState(tabId, 30000);
      } else {
        const reason = res?.error ? ` (${res.error})` : '';
        broadcast({ type: 'PROGRESS', payload: { message: `Could not auto-create a Flow project${reason}.`, level: 'warn', itemId: item.id } });
      }
    } else {
      broadcast({ type: 'PROGRESS', payload: { message: 'No Flow project open — auto-create is disabled in Settings.', level: 'warn', itemId: item.id } });
    }
  }
  if (!pageState?.projectId) {
    const canBrowserStartOnFlowHome = browserCapable;
    if (!canBrowserStartOnFlowHome) {
      throw new Error('No Flow project open — enable Settings → Auto-create project, or open labs.google/fx/tools/flow and start a project.');
    }
  }
  const projectId = pageState?.projectId || '';
  const effectiveEngine = !projectId && browserCapable ? 'browser' : engine;

  if (effectiveEngine === 'browser' && browserCapable) {
    try {
      await runItemViaBrowser(item, tabId, projectId, slot);
      return;
    } catch (e) {
      if (e && e.message === AF_ABORTED) throw e;   // paused/stopped — don't fall back
      broadcast({ type: 'PROGRESS', payload: { message: `Browser mode failed (${e.message}) — falling back to API…`, level: 'warn', itemId: item.id } });
      if (!projectId) {
        throw new Error(`Browser mode failed before Flow exposed a project (${e.message}). Keep Submit route set to DOM, refresh the Flow tab, and try again.`);
      }
      // fall through to the API path
    }
  }

  await runItemViaApi(item, tabId, projectId);
}


// ─── Dynamic model discovery (keeps the UI's model list matching Flow) ─────────

async function cacheDiscoveredModels(kind, models) {
  try {
    const cur = (await chrome.storage.local.get('discoveredModels')).discoveredModels || {};
    const list = [...new Set((models || []).map(m => String(m).trim()).filter(Boolean))];
    if (!list.length) return;
    if (JSON.stringify(cur[kind] || []) === JSON.stringify(list)) return; // unchanged
    cur[kind] = list;
    cur.updatedAt = Date.now();
    await chrome.storage.local.set({ discoveredModels: cur });
    broadcast({ type: 'MODELS_DISCOVERED', payload: cur });
  } catch {}
}

async function cacheDiscoveredResolutions(kind, resolutions) {
  try {
    const cur = (await chrome.storage.local.get('discoveredResolutions')).discoveredResolutions || {};
    const list = [...new Set((resolutions || []).map(r => String(r).trim().toUpperCase()).filter(Boolean))];
    if (!list.length) return;
    if (JSON.stringify(cur[kind] || []) === JSON.stringify(list)) return;
    cur[kind] = list;
    cur.updatedAt = Date.now();
    await chrome.storage.local.set({ discoveredResolutions: cur });
    broadcast({ type: 'RESOLUTIONS_DISCOVERED', payload: cur });
  } catch {}
}

// On-demand: open Flow, ensure a project, read both image+video model lists, cache.
async function discoverModels() {
  const tabId = await ensureFlowTab();
  await installFlowDom(tabId);
  let hasEd = await pageEval(tabId, () => window.__afEngine && window.__afEngine.hasEditor());
  if (!hasEd) {
    const c = await pageEval(tabId, () => window.__afEngine && window.__afEngine.ensureProject());
    if (c && c.ok) { await sleep(1200); await installFlowDom(tabId); hasEd = true; }
  }
  if (!hasEd) return { ok: false, error: 'no_editor' };
  const image = await pageEval(tabId, () => window.__afEngine.readModels('IMAGE'));
  await sleep(400);
  const video = await pageEval(tabId, () => window.__afEngine.readModels('VIDEO'));
  if (image && image.ok) await cacheDiscoveredModels('image', image.models);
  if (video && video.ok) await cacheDiscoveredModels('video', video.models);
  if (image && image.resolutions && image.resolutions.length) await cacheDiscoveredResolutions('image', image.resolutions);
  if (video && video.resolutions && video.resolutions.length) await cacheDiscoveredResolutions('video', video.resolutions);
  return { ok: !!(image?.ok || video?.ok), image: image?.models || [], video: video?.models || [] };
}

// slot: which parallel worker is asking (0 = default/legacy). Each slot keeps its
// own dedicated Flow tab in state.tabPool so N workers can run N tabs at once
// without stepping on each other's clicks/typing.
async function ensureFlowTab(slot = 0) {
  state.tabPool = state.tabPool || [];

  // Reuse this slot's known tab if it's still on Flow.
  const known = state.tabPool[slot];
  if (known) {
    try {
      const tab = await chrome.tabs.get(known);
      if (tab && isFlowUrl(tab.url)) return known;
    } catch {}
  }

  // Reuse an existing Flow tab not already claimed by another slot.
  const tabs = await chrome.tabs.query({ url: ['https://labs.google/*', 'https://labs.google.com/*', 'https://flow.google.com/*'] });
  const claimed = new Set(state.tabPool.filter(Boolean));
  const free = tabs.filter(t => isFlowUrl(t.url) && !claimed.has(t.id));
  if (free.length > 0) {
    state.tabPool[slot] = free[0].id;
    state.tabId = state.tabPool[0] || state.tabId; // keep legacy field pointed at slot 0
    return state.tabPool[slot];
  }

  // Open a new one for this slot.
  const tab = await chrome.tabs.create({ url: 'https://labs.google/fx/tools/flow', active: slot === 0 });
  state.tabPool[slot] = tab.id;
  state.tabId = state.tabPool[0] || state.tabId;
  await sleep(4000); // wait for page load
  return state.tabPool[slot];
}

function isFlowUrl(url) {
  if (!url) return false;
  try {
    const u = new URL(url);
    if (u.hostname === 'flow.google.com') return true;
    if (u.hostname !== 'labs.google' && u.hostname !== 'labs.google.com') return false;
    return /(^|\/)(flow|fx\/tools\/flow)(\/|$)/i.test(u.pathname);
  } catch {
    return false;
  }
}

function buildFilename(item) {
  const ts = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
  const promptSlug = item.prompt.slice(0, 40).replace(/[^a-z0-9]+/gi, '-').toLowerCase();
  const kind = item.mode === 'text-to-image' ? 'image' : 'video';   // per-mode prefix
  switch (state.settings.namingConvention) {
    case 'sequence':  return `autoflow-${kind}-${String(state.history.length).padStart(4, '0')}`;
    case 'prompt':    return `${kind}-${promptSlug}`;
    default:          return `autoflow-${kind}-${ts}-${promptSlug}`;
  }
}

// ─── Utilities ────────────────────────────────────────────────────────────────

function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

async function retry(fn, attempts, delayMs) {
  let lastErr;
  for (let i = 0; i < attempts; i++) {
    try { return await fn(); } catch (e) { lastErr = e; if (i < attempts - 1) await sleep(delayMs); }
  }
  throw lastErr;
}

// ─── Message router (from side panel via port) ────────────────────────────────

function handlePortMessage(msg, port) {
  const { type, payload } = msg;

  switch (type) {
    case 'GET_STATE':
      broadcastState();
      break;

    case 'GET_MODELS': {
      // Send any cached discovered models + resolutions to the panel on request.
      chrome.storage.local.get(['discoveredModels', 'discoveredResolutions']).then(({ discoveredModels, discoveredResolutions }) => {
        if (discoveredModels) broadcast({ type: 'MODELS_DISCOVERED', payload: discoveredModels });
        if (discoveredResolutions) broadcast({ type: 'RESOLUTIONS_DISCOVERED', payload: discoveredResolutions });
      });
      break;
    }

    case 'DISCOVER_MODELS': {
      broadcast({ type: 'MODELS_DISCOVERING', payload: {} });
      discoverModels()
        .then((r) => broadcast({ type: 'MODELS_DISCOVER_DONE', payload: r }))
        .catch((e) => broadcast({ type: 'MODELS_DISCOVER_DONE', payload: { ok: false, error: String(e && e.message || e) } }));
      break;
    }

    case 'ADD_ITEM':
      state.queue.push(makeItem(payload));
      track('item_added', { mode: payload && payload.mode });
      if (payload && Array.isArray(payload.characterRefs) && payload.characterRefs.length) track('char_refs_used');
      saveQueue();
      broadcastState();
      break;

    case 'ADD_ITEMS_BULK':
      payload.items.forEach(i => state.queue.push(makeItem(i)));
      track('bulk_import');
      saveQueue();
      broadcastState();
      break;

    case 'REMOVE_ITEM': {
      const idx = state.queue.findIndex(i => i.id === payload.id);
      if (idx !== -1) { state.queue.splice(idx, 1); saveQueue(); broadcastState(); }
      break;
    }

    case 'REORDER_QUEUE':
      state.queue = payload.queue;
      saveQueue();
      broadcastState();
      break;

    case 'CLEAR_QUEUE':
      state.queue = state.queue.filter(i => i.status === 'running');
      saveQueue();
      broadcastState();
      break;

    case 'CLEAR_DONE':
      state.queue = state.queue.filter(i => i.status !== 'done' && i.status !== 'error' && i.status !== 'skipped');
      saveQueue();
      broadcastState();
      break;

    case 'SKIP_ITEM': {
      const item = state.queue.find(i => i.id === payload.id);
      if (item && item.status === 'pending') { item.status = 'skipped'; saveQueue(); broadcastState(); }
      break;
    }

    case 'UPDATE_ITEM': {
      const item = state.queue.find(i => i.id === payload.id);
      if (!item) break;
      if (item.status === 'running') {
        broadcast({ type: 'PROGRESS', payload: { message: `Can't edit "${item.prompt.slice(0, 40)}…" — it's generating right now. Wait for it to finish or Pause first.`, itemId: item.id, level: 'warn' } });
        break;
      }
      if (payload.prompt !== undefined) item.prompt = String(payload.prompt || '').trim();
      if (payload.mode !== undefined) item.mode = payload.mode;
      if (payload.model !== undefined) {
        item.model = payload.model;
        item.originalModel = payload.model; // user explicitly re-picked this — it's the new baseline for retries
      }
      // Edited content/settings invalidate any prior fallback progress or retry count.
      item.modelAttempts = 0;
      item.retries = 0;
      if (item.status === 'error' || item.status === 'skipped') { item.status = 'pending'; item.error = null; }
      saveQueue();
      broadcastState();
      break;
    }

    case 'RETRY_ITEM': {
      const item = state.queue.find(i => i.id === payload.id);
      if (item) {
        item.status = 'pending';
        item.retries = 0;
        item.modelAttempts = 0;
        item.model = item.originalModel || item.model; // back to the user's chosen model, not wherever the chain left off
        item.error = null;
        saveQueue();
        broadcastState();
      }
      break;
    }

    case 'START_QUEUE':
      if (state.status === 'idle' || state.status === 'paused' || state.status === 'error') {
        state.status = 'running';
        broadcastState();
        track('queue_run');
        runLoop();
      }
      break;

    case 'PAUSE_QUEUE':
      if (state.status === 'running') { state.status = 'paused'; broadcastState(); }
      break;

    case 'STOP_QUEUE':
      state.status = 'idle';
      // Mark all running items as pending for resume (there can be one per
      // parallel worker now, not just a single one).
      state.queue.forEach(i => { if (i.status === 'running') { i.status = 'pending'; i.startedAt = null; } });
      state.currentIndex = null;
      state.currentItem = null;
      lastAppliedConfig.clear();
      detachAllDebuggers();
      saveQueue();
      broadcastState();
      break;

    case 'UPDATE_SETTINGS':
      // If the chain itself changed (or fallback got re-enabled), the sticky
      // "known capped" model may no longer apply — start clean from the top
      // of the (possibly new) chain again.
      if (payload && (payload.imageModelChain !== undefined || payload.modelFallbackEnabled === true)) {
        state.stickyImageModel = null;
        saveSticky();
      }
      state.settings = { ...state.settings, ...payload };
      saveSettings();
      broadcastState();
      break;

    case 'CLEAR_HISTORY':
      state.history = [];
      saveHistory();
      broadcastState();
      break;

    case 'REMOVE_HISTORY_ITEM': {
      const idx = state.history.findIndex(i => i.id === payload.id);
      if (idx !== -1) { state.history.splice(idx, 1); saveHistory(); broadcastState(); }
      break;
    }

    case 'TRACK':
      if (payload && payload.event) track(payload.event, payload.props || {});
      break;

    case 'GET_ANALYTICS':
      getAnalytics().then(data => broadcast({ type: 'ANALYTICS_DATA', payload: data }));
      break;

    case 'RESET_ANALYTICS':
      resetAnalytics().then(() => getAnalytics()).then(data => broadcast({ type: 'ANALYTICS_DATA', payload: data }));
      break;

    case 'SET_FLOW_TAB':
      state.tabId = payload.tabId;
      break;

    case 'IMPORT_QUEUE':
      payload.items.forEach(i => {
        const item = makeItem(i);
        item.status = 'pending';
        state.queue.push(item);
      });
      saveQueue();
      broadcastState();
      break;
  }
}

// ─── Port connection (side panel) ─────────────────────────────────────────────

chrome.runtime.onConnect.addListener((port) => {
  if (port.name !== 'autoflow-panel') return;
  ports.add(port);
  port.onMessage.addListener((msg) => handlePortMessage(msg, port));
  port.onDisconnect.addListener(() => ports.delete(port));
  broadcastState(); // send current state on connect
});

// ─── Extension action: toggle side panel ─────────────────────────────────────
// With openPanelOnActionClick=true, Chrome opens/closes the panel on each icon
// click natively (and action.onClicked no longer fires) — so the icon toggles.
chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true }).catch(() => {});

// ─── Keyboard commands ────────────────────────────────────────────────────────

chrome.commands.onCommand.addListener(async (command, tab) => {
  if (command === 'open-sidepanel') {
    await chrome.sidePanel.open({ tabId: tab.id });
  }
  if (command === 'toggle-run') {
    if (state.status === 'running') {
      handlePortMessage({ type: 'PAUSE_QUEUE' });
    } else {
      handlePortMessage({ type: 'START_QUEUE' });
    }
  }
});

// ─── One-way messages from content script ─────────────────────────────────────
// (content script uses chrome.runtime.sendMessage, not ports)

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (msg.type === 'DOWNLOAD_URL') {
    const { url, filename } = msg.payload;
    chrome.downloads.download({ url, filename, saveAs: false }, (id) => {
      sendResponse({ success: true, downloadId: id });
    });
    return true; // async
  }
});

// ─── Tab detection ────────────────────────────────────────────────────────────

chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
  if (changeInfo.status === 'complete' && isFlowUrl(tab.url)) {
    broadcast({ type: 'FLOW_TAB_DETECTED', payload: { tabId } });
  }
});

// ─── Init ─────────────────────────────────────────────────────────────────────

loadState().then(() => {
  // Reset any "running" items from previous session
  state.queue.forEach(i => { if (i.status === 'running') i.status = 'pending'; });
  state.status = 'idle';
  saveQueue();
});
