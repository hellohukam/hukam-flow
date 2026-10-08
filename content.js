// ===== MULTI-TAB SUPPORT =====
let currentTabId = null; // Será preenchido pelo background
let tabIdReady = false; // Flag para indicar que o tabId foi obtido

// Obtém o tabId IMEDIATAMENTE ao carregar
(async function initTabId() {
  try {
    const response = await chrome.runtime.sendMessage({ action: "GET_TAB_ID" });
    if (response?.ok && response?.tabId) {
      currentTabId = response.tabId;
      tabIdReady = true;
    }
  } catch (e) {
  }
})();

function getProgressKey() {
  return currentTabId ? `ff_progress_${currentTabId}` : "automationProgress";
}

function getLogsKey() {
  return currentTabId ? `ff_logs_${currentTabId}` : "ff_logs";
}

function getSessionKey() {
  return currentTabId ? `ff_session_${currentTabId}` : "ff_session";
}

function getBackupKey() {
  return currentTabId ? `ff_backup_${currentTabId}` : "ff_persistent_backup";
}

const STORE_KEYS = {
  session: "ff_session",          // sessão completa (prompts/settings/fase/index/urls)
  progress: "automationProgress", // progresso resumido (pra popup) - será sobrescrito por getProgressKey()
  promptHistory: "ff_prompt_history", // histórico de prompts para detectar numeração em retries
  persistentBackup: "ff_persistent_backup" // backup persistente que sobrevive refresh da página
};

// ===== DETECÇÃO AUTOMÁTICA DE VELOCIDADE DE INTERNET =====
// v6.3.1 — Usa a Network Information API do Chrome para detectar a qualidade
// da conexão e retorna o número ideal de downloads simultâneos.
// Sem nenhuma configuração manual — totalmente automático.
function getOptimalConcurrency() {
  try {
    const conn = navigator.connection || navigator.mozConnection || navigator.webkitConnection;

    if (conn) {
      const downlink = conn.downlink;         // Mbps estimado (ex: 12.5)
      const effectiveType = conn.effectiveType; // 'slow-2g' | '2g' | '3g' | '4g'

      // Se a API reportar tipo de rede explicitamente
      if (effectiveType === 'slow-2g') return 1;
      if (effectiveType === '2g')      return 2;
      if (effectiveType === '3g')      return 3;

      // Ajuste fino baseado em Mbps medidos
      if (downlink && downlink > 0) {
        if (downlink < 3)  return 2;   // Muito lenta   (< 3 Mbps)
        if (downlink < 10) return 3;   // Lenta         (3–10 Mbps)
        if (downlink < 25) return 5;   // Média         (10–25 Mbps)
        if (downlink < 50) return 8;   // Boa           (25–50 Mbps)
        return 10;                     // Rápida/fibra  (50+ Mbps)
      }
    }
  } catch (e) {
    // API não disponível — usa padrão seguro
  }

  return 5; // Padrão seguro para qualquer conexão
}

// ===== HELPER GLOBAL: consulta o background pelo estado REAL do download =====
// v6.3.1 — definida em escopo global para ser acessível tanto pelo código de
// vídeo quanto pelo de imagem. Elimina falsos timeouts consultando o Chrome
// diretamente via chrome.downloads.search() em vez de assumir falha.
function checkRealDownloadStatus(requestId) {
  return new Promise((resolve) => {
    chrome.runtime.sendMessage(
      { action: "CHECK_DOWNLOAD_STATUS", requestId },
      (resp) => {
        if (chrome.runtime.lastError || !resp) {
          resolve({ status: "unknown" });
        } else {
          resolve(resp);
        }
      }
    );
  });
}

// ===== RATE LIMIT DETECTION =====
// Detecta erros 429 da API do Google em tempo real
let rateLimitState = {
  lastError: null,        // Timestamp do último erro 429
  errorCount: 0,          // Contagem de erros consecutivos
  isLimited: false,       // Se está em rate limit
  cooldownUntil: null     // Timestamp até quando esperar
};

// Intercepta fetch para detectar erros 429
(function() {
  const originalFetch = window.fetch;
  window.fetch = async function(...args) {
    const response = await originalFetch.apply(this, args);
    
    // Verifica se é uma requisição para a API do Google Labs
    const url = args[0]?.url || args[0] || '';
    if (typeof url === 'string' && url.includes('aisandbox-pa.googleapis.com')) {
      if (response.status === 429) {
        rateLimitState.lastError = Date.now();
        rateLimitState.errorCount++;
        rateLimitState.isLimited = true;
        // Cooldown exponencial: 10s, 20s, 40s, 60s max
        const cooldownMs = Math.min(60000, 10000 * Math.pow(2, rateLimitState.errorCount - 1));
        rateLimitState.cooldownUntil = Date.now() + cooldownMs;
      } else if (response.status === 400) {
        // Bad Request - prompt pode ter sido bloqueado
      } else if (response.ok) {
        // Sucesso - reset rate limit
        if (rateLimitState.errorCount > 0) {
        }
        rateLimitState.errorCount = 0;
        rateLimitState.isLimited = false;
        rateLimitState.cooldownUntil = null;
      }
    }
    
    return response;
  };
})();

// Verifica se está em rate limit e deve esperar
function shouldWaitForRateLimit() {
  if (!rateLimitState.isLimited) return 0;
  if (!rateLimitState.cooldownUntil) return 0;
  
  const remaining = rateLimitState.cooldownUntil - Date.now();
  return remaining > 0 ? remaining : 0;
}

let automationState = {
  statusTitle: "",
  statusDetail: "",
  isRunning: false,
  isPaused: false,
  isExecuting: false, // Flag para evitar execução duplicada
  phase: "idle", // 'sending', 'waiting', 'ready', 'downloading', 'complete'
  prompts: [],
  // Mapeamento: índice original do prompt -> índice atual (para retries)
  // Ex: Se enviou prompts 5 e 7 de uma lista de 11, promptNumberMap = { 0: 5, 1: 7 }
  promptNumberMap: {}, // { currentIndex: originalNumber }
  currentIndex: -1, // último prompt enviado (index). -1 = nenhum enviado
  settings: {},
  capturedUrls: [],
  // Mapeamento: índice do prompt -> URL capturada (para manter numeração correta)
  promptUrlMap: {}, // { 0: "url1", 2: "url3", ... } (gaps quando falha)
  // Rastreamento de falhas por índice
  failedPrompts: {}, // { 1: { reason: "429", text: "prompt text..." }, 5: { reason: "NO_VIDEO", text: "..." } }
  stats: {
    total: 0,
    sent: 0,
    ready: 0,
    downloaded: 0,
    failed: 0
  },
  // ===== AUTO MODE =====
  autoMode: false,
  autoModeRetryCount: 0,
  autoModeWaitingForReady: false
};

const SELECTORS = {
  promptInput: {
    // v6.3.1 — seletores robustos sem dependência de classes CSS hasheadas.
    // Prioriza data-slate-editor que é estável e não muda com builds do Google.
    primary: 'div[data-slate-editor="true"]',
    fallbacks: [
      'div[contenteditable="true"].ProseMirror',
      'div[contenteditable="true"][role="textbox"]',
      'div[contenteditable="true"]',
      'div[role="textbox"]',
      // Fallbacks antigos (caso voltem)
      "#PINHOLE_TEXT_AREA_ELEMENT_ID",
      'textarea[placeholder*="Crie um vídeo" i]',
      "textarea"
    ]
  },
  generateButton: {
    // v6.3.1 — seletores robustos: ícone arrow_forward e aria-label são
    // estáveis e não mudam com rebuilds do Google. Classes CSS hasheadas
    // (sc-c70e41ad-4) quebram a cada nova versão do Flow.
    primary: "button.sc-c70e41ad-4", // mantido como tentativa inicial
    fallbacks: [
      'button[type="submit"]:not([disabled])',
      "button.sc-408537d4-2"
    ]
  }
};

// Helper function to check if URL is a valid media URL (supports both old and new formats)
function isValidMediaUrl(url) {
  if (!url) return false;
  if (url.includes('/ogw/')) return false;          // avatar da conta Google
  return url.includes('storage.googleapis.com') ||
         url.includes('flow-content.google') ||
         url.includes('trpc/media.getMediaUrlRedirect') ||
         url.includes('googleusercontent.com') ||
         url.includes('flow.google.com/asb/');      // v6.1.9 — formato atual
}

// Helper function to get media selector (supports both old and new formats)
function getMediaSelector(type) {
  if (type === 'video') {
    return 'video[src*="storage.googleapis.com"], video[src*="trpc/media"], video[src*="flow-content.google"], video[src*="/asb/"], video[poster*="/asb/"]';
  } else if (type === 'image') {
    return 'img[src*="storage.googleapis.com"], img[src*="trpc/media"], img[src*="flow-content.google"], img[src*="/asb/"]';
  }
  return '';
}

const TIMING = {
  randomVariation: 3000
};

// ===== PROMPT-BASED FILENAME SANITIZATION & COLLISION TRACKING =====
const sessionFileNamesMap = new Map();

function ff_sanitizePromptFilename(promptText, extension = "mp4", usedNamesMap = sessionFileNamesMap) {
  let ext = String(extension || "mp4").replace(/^\.+/, "").trim().toLowerCase() || "mp4";
  let raw = String(promptText || "").trim();

  if (!raw) {
    return `media.${ext}`;
  }

  // Replace line breaks and tabs with spaces
  let clean = raw.replace(/[\r\n\t]+/g, " ");

  // Remove control characters (\x00-\x1f and \x7f)
  clean = clean.replace(/[\x00-\x1f\x7f]/g, "");

  // Replace Windows invalid characters: \ / : * ? " < > | with _
  clean = clean.replace(/[\\/:*?"<>|]/g, "_");

  // Collapse multiple underscores or whitespace
  clean = clean.replace(/_+/g, "_");
  clean = clean.replace(/\s+/g, " ");

  // Trim leading/trailing spaces, periods, and underscores (Windows rejects trailing dots/spaces)
  clean = clean.trim().replace(/^[\s._]+|[\s._]+$/g, "");

  // Maximum safe base length (140 characters keeps full path well under Windows MAX_PATH of 260)
  const MAX_BASE_LEN = 140;
  if (clean.length > MAX_BASE_LEN) {
    clean = clean.slice(0, MAX_BASE_LEN).trim().replace(/^[\s._]+|[\s._]+$/g, "");
  }

  if (!clean) {
    clean = "media";
  }

  // Handle duplicate filenames: append (2), (3), etc.
  let finalBase = clean;
  if (usedNamesMap && typeof usedNamesMap.has === "function") {
    const key = finalBase.toLowerCase();
    if (usedNamesMap.has(key)) {
      const count = usedNamesMap.get(key) + 1;
      usedNamesMap.set(key, count);
      finalBase = `${clean} (${count})`;
    } else {
      usedNamesMap.set(key, 1);
    }
  }

  return `${finalBase}.${ext}`;
}


// ===================================================================
// Page Hook: intercept clipboard writes to capture full prompt text (Flow "Copiar")
// AND intercept API responses to capture media URLs (v5.8.0)
// ===================================================================
let FF_LAST_CLIP = { text: "", ts: 0 };

function ff_injectPageHook() {
  // Always try to inject - the hook itself checks if already installed
  try {
    chrome.runtime?.sendMessage({ type: "FF_INJECT_PAGE_HOOK", hook: "clipboard" });
  } catch (e) {
  }
}

// Inject hook immediately when content script loads
ff_injectPageHook();

// Also inject when page finishes loading (in case content script loaded before page)
if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', ff_injectPageHook);
} else {
  // Already loaded, inject after a short delay to ensure page is ready
  setTimeout(ff_injectPageHook, 500);
}

window.addEventListener("message", (ev) => {
  const d = ev?.data;
  if (!d) return;

  // Clipboard hook (prompt copy)
  if (d.source === "FF_CLIP") {
    const t = String(d.text || "");
    if (!t) return;
    FF_LAST_CLIP = { text: t, ts: Number(d.ts || Date.now()) };
    return;
  }

  // Prompt generation failure reported by page_hook (empty batchexecute, no job token)
  if (d.source === "FF_FAILED_PROMPT") {
    const failedIdx = d.promptIndex;
    if (typeof failedIdx === 'number' && failedIdx >= 0) {
      if (!automationState.failedSlots) automationState.failedSlots = new Set();
      automationState.failedSlots.add(failedIdx);
      const num = (automationState.promptNumberMap?.[String(failedIdx)] || failedIdx + 1);
      log(`❌ Prompt ${num} failed to generate (Flow returned no media)`, "warning");
      updateProgress();
    }
    return;
  }

  // ===== NEW v5.8.0: API MEDIA CAPTURE =====
  // Captures image/video URLs directly from API responses
  if (d.source === "FF_MEDIA") {
    try {
      const url = d.url;
      const kind = d.kind || 'image';

      if (!url || !isValidMediaUrl(url)) return;

      // In video sessions, skip image URLs (e.g. storage.googleapis.com thumbnails
      // that appear in polling responses). detectedMediaType is set by FF_NET which
      // is sent before FF_MEDIA thanks to sendNet-before-sendMedia ordering in page_hook.
      // v6.1.9 — só descarta imagem quando há PROVA de vídeo (uma URL
      // flow-content.google/video/ real). Antes bastava detectedMediaType ===
      // 'video', que podia ser ligado pela heurística de texto do page_hook
      // (veo_3 / _t2v_ / _i2v_ no corpo da resposta). Numa sessão de imagens
      // essas strings aparecem na lista de modelos e em mídias antigas do
      // acervo, travavam o modo em vídeo e faziam TODAS as imagens seguintes
      // serem descartadas aqui — só a primeira, chegada antes da trava, era
      // guardada. Era a causa do "1/84 mapped".
      if (automationState.videoUrlSeen === true && kind === 'image') return;

      // Initialize map if needed
      if (!automationState.promptUrlMap) automationState.promptUrlMap = {};

      // Check if URL already captured (dedup by path, ignoring Expires/Signature query params)
      const urlPath = url.split('?')[0];
      const existingUrls = Object.values(automationState.promptUrlMap);
      if (existingUrls.some(u => (u || '').split('?')[0] === urlPath)) {
        return;
      }

      const promptText = d.promptText;
      let targetIndex = -1;

      // ===== PRIORITY 0: Direct promptIndex from page_hook submission tracking =====
      // page_hook.js tracks each prompt at submit time (v6.0.9-style per-prompt order).
      // For videos: submission queue assigns the correct index even when response body
      // doesn't contain reliable promptText (polling calls for as29s).
      const directIdx = d.promptIndex;
      if (typeof directIdx === 'number' && directIdx >= 0 &&
          automationState.prompts && directIdx < automationState.prompts.length) {
        targetIndex = directIdx;
      }

      // ===== PRIORITY 1: Text matching (reliable for images via ogiZ0b) =====
      if (targetIndex === -1 && promptText && automationState.prompts) {
        // Try exact match first
        targetIndex = automationState.prompts.findIndex(p => p === promptText);

        // If no exact match, try prefix match (first 50 chars)
        if (targetIndex === -1) {
          const prefix = promptText.substring(0, 50);
          targetIndex = automationState.prompts.findIndex(p =>
            p && p.substring(0, 50) === prefix
          );
        }

        // If still no match, try fuzzy match (contains)
        if (targetIndex === -1 && promptText.length > 20) {
          const searchText = promptText.substring(0, 30);
          targetIndex = automationState.prompts.findIndex(p =>
            p && p.includes(searchText)
          );
        }
      }

      // ===== PRIORITY 2: Sequential fallback (last resort) =====
      if (targetIndex === -1) {
        if (automationState.prompts && automationState.prompts.length > 0) {
          if (!automationState.promptUrlMap) automationState.promptUrlMap = {};
          const failed = automationState.failedSlots || new Set();
          for (let i = 0; i < automationState.prompts.length; i++) {
            if (!automationState.promptUrlMap[i] && !failed.has(i)) {
              targetIndex = i;
              break;
            }
          }
        }
        if (targetIndex === -1) return;
      }
      
      // v6.3.1 — o slot agora guarda também o TIPO.
      // Antes valia "quem chega primeiro fica", regra que protege contra as
      // duplicatas de polling. Só que numa sessão de vídeo o quadro de capa fica
      // pronto em segundos e o vídeo leva minutos: a imagem tomava o slot e o
      // vídeo do MESMO prompt era descartado como se fosse duplicata. Em lotes
      // longos isso rendeu centenas de arquivos no formato errado.
      // Regra nova: mesmo tipo de novo continua sendo duplicata e é descartado;
      // vídeo por cima de imagem SUBSTITUI; imagem por cima de vídeo é ignorada.
      if (!automationState.promptUrlKind) automationState.promptUrlKind = {};
      if (automationState.promptUrlMap[targetIndex]) {
        const tipoNoSlot = automationState.promptUrlKind[targetIndex];
        const promove = (kind === 'video' && tipoNoSlot !== 'video');
        if (!promove) return;
        log(`🔁 Prompt ${targetIndex + 1}: video replaced cover image`, "info");
      }
      
      // Map the URL! (Convert relative to absolute)
      let fullUrl = url;
      if (url && url.startsWith('/')) {
        fullUrl = `https://flow.google.com${url}`;
      }
      automationState.promptUrlMap[targetIndex] = fullUrl;
      automationState.promptUrlKind[targetIndex] = kind;   // v6.3.1
      const promptNumber = automationState.promptNumberMap?.[String(targetIndex)] || (targetIndex + 1);
      
      
      // Update stats
      if (automationState.stats) {
        automationState.stats.ready = Object.keys(automationState.promptUrlMap).length;
      }
      
      // Expose for debugging
      window.__FF_REALTIME_MAP__ = automationState.promptUrlMap;
      window.__FF_STATE__ = automationState;
      window.__FF_SENT_PROMPTS__ = automationState.prompts;
      
      // Save backup
      savePersistentBackup().catch(() => {});
      updateProgress();

      // Se o monitor já parou (timeout expirou) mas URL chegou agora, baixa diretamente do map
      if (!autoModeMonitorInterval && automationState.autoMode && kind === 'video') {
        const mappedNow = Object.keys(automationState.promptUrlMap || {}).length;
        const total = automationState.prompts?.length || 0;
        if (mappedNow > 0) {
          log(`🎬 Video URL arrived late (${mappedNow}/${total}) — downloading from real-time map`, "success");
          setTimeout(async () => {
            const folderName = automationState.settings?.folderName || "flow-videos";
            const urlMap = automationState.promptUrlMap || {};
            const entries = Object.entries(urlMap);
            if (entries.length === 0) return;
            log(`━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━`, "info");
            log(`💾 DOWNLOADING VIDEOS (late arrival)`, "info");
            log(`📁 Folder: ${folderName}`, "info");
            log(`━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━`, "info");
            let ok = 0;
            for (let i = 0; i < entries.length; i++) {
              const [idx, videoUrl] = entries[i];
              const promptIndex = Number(idx);
              const promptNum = String(promptIndex + 1).padStart(4, '0');
              const promptText = automationState.prompts?.[promptIndex] || "";
              const safeName = ff_sanitizePromptFilename(promptText || `prompt_${promptNum}`, "mp4", sessionFileNamesMap);
              const filename = `${folderName}/${safeName}`;
              log(`⏳ Downloading video ${i + 1}/${entries.length}...`, "info");
              try {
                await new Promise((resolve) => {
                  chrome.runtime.sendMessage({ action: "downloadImage", url: videoUrl, filename }, (resp) => {
                    if (resp?.ok || resp?.success) { log(`✅ Video ${i + 1} downloaded`, "success"); ok++; }
                    else { log(`⚠️ Video ${i + 1} failed: ${resp?.error || 'unknown'}`, "warning"); }
                    resolve();
                  });
                });
              } catch(e) { log(`⚠️ Video ${i + 1} error: ${e.message}`, "warning"); }
            }
            log(`━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━`, "info");
            log(`✅ DOWNLOADS COMPLETE: ${ok}/${entries.length}`, "success");
            log(`🎉 AUTO MODE COMPLETE!`, "success");
          }, 500);
        }
      }

    } catch (e) {
    }
    return;
  }

  // Network hook (detect 429 / errors from Flow API)
  if (d.source === "FF_NET") {
    try {
      const status = Number(d.status || 0);
      const idx = (typeof d.promptIndex === "number")
        ? d.promptIndex
        : (typeof automationState?.currentIndex === "number" ? automationState.currentIndex : null);

      // Log API responses for debugging
      if (d.url && (d.url.includes('aisandbox-pa.googleapis.com') || d.url.includes('flow.google.com/_/') || d.url.includes('/_/AiSandbox') || d.via === 'xhr_early')) {
        // Armazena o tipo de mídia detectado (video ou image)
        // v6.1.9 — 'xhr_early' é heurística de texto e serve só como palpite
        // para os tempos de espera; nunca como prova. Prova é uma URL de vídeo
        // de verdade, e é ela que autoriza descartar imagens mais adiante.
        if (d.kind === 'video' && status === 200) {
          if (d.via === 'xhr_early') {
            if (!automationState.detectedMediaType) automationState.detectedMediaType = 'video';
          } else {
            automationState.detectedMediaType = 'video';
            automationState.videoUrlSeen = true;
          }
        } else if (d.kind === 'image' && status === 200 && !automationState.videoUrlSeen) {
          // corrige um palpite errado: chegou imagem e nenhum vídeo real foi visto
          automationState.detectedMediaType = 'image';
        }
      }

      if (status === 429 && idx !== null) {
        if (!automationState.failedPromptIdxs) automationState.failedPromptIdxs = new Set();
        automationState.failedPromptIdxs.add(idx);

        // Cooldown to reduce cascading 429s
        const now = Date.now();
        const extraMs = 45000; // 45s cooldown on rate-limit
        automationState.cooldownUntil = Math.max(Number(automationState.cooldownUntil || 0), now + extraMs);

        log(`⛔ Rate limit (429) detected on prompt ${idx + 1}. Cooling down for ~${Math.round(extraMs / 1000)}s…`, "warning");
        updateProgress();
      }
      
      // Handle 403 Forbidden (account blocked/quota exceeded)
      if (status === 403 && idx !== null) {
        if (!automationState.failedPromptIdxs) automationState.failedPromptIdxs = new Set();
        automationState.failedPromptIdxs.add(idx);
        
      }
    } catch {}
  }
});

async function ff_waitForClipboardUpdate(afterTs, timeoutMs = 1500) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (FF_LAST_CLIP.ts > afterTs && FF_LAST_CLIP.text) return FF_LAST_CLIP.text;
    await wait(60);
  }
  return "";
}

// ===================================================================
// REAL-TIME URL MAPPING - Captura URLs enquanto prompts são enviados
// ===================================================================

// Estrutura para rastrear cards e suas URLs em tempo real
const realTimeMapping = {
  observer: null,
  isWatching: false,
  pendingPrompts: [], // Prompts aguardando mapeamento
  cardRegistry: new Map(), // Map de cardElement -> { promptIndex, promptNumber, url }
};

// Inicia monitoramento em tempo real de novos cards
function startRealTimeMapping() {
  // Para qualquer monitoramento anterior antes de reiniciar
  if (realTimeMapping.isWatching) {
    stopRealTimeMapping();
  }
  
  
  realTimeMapping.isWatching = true;
  realTimeMapping.pendingPrompts = [];
  realTimeMapping.cardRegistry.clear();
  
  // Observa mudanças no DOM para detectar novos cards
  const targetNode = document.body;
  const config = { childList: true, subtree: true };
  
  realTimeMapping.observer = new MutationObserver((mutations) => {
    for (const mutation of mutations) {
      if (mutation.type === 'childList' && mutation.addedNodes.length > 0) {
        // Verifica se algum novo card foi adicionado
        mutation.addedNodes.forEach(node => {
          if (node.nodeType === Node.ELEMENT_NODE) {
            checkForNewMedia(node);
          }
        });
      }
    }
  });
  
  realTimeMapping.observer.observe(targetNode, config);
}

// Para o monitoramento
function stopRealTimeMapping() {
  if (realTimeMapping.observer) {
    realTimeMapping.observer.disconnect();
    realTimeMapping.observer = null;
  }
  realTimeMapping.isWatching = false;
}

// Verifica se um nó contém mídia pronta
function checkForNewMedia(node) {
  // Procura vídeos
  const videos = node.querySelectorAll ? node.querySelectorAll('video') : [];
  videos.forEach(video => {
    const src = video.src || video.currentSrc || '';
    if (src && isValidMediaUrl(src)) {
      tryMapMediaToPrompt(video, src, 'video');
    }
  });
  
  // Se o próprio nó é um vídeo
  if (node.tagName === 'VIDEO') {
    const src = node.src || node.currentSrc || '';
    if (src && isValidMediaUrl(src)) {
      tryMapMediaToPrompt(node, src, 'video');
    }
  }
  
  // Procura imagens (para páginas de imagem)
  const images = node.querySelectorAll ? node.querySelectorAll('img[src*="storage.googleapis.com"], img[src*="trpc/media"], img[src*="/asb/"], img[src*="flow-content.google"]') : [];
  images.forEach(img => {
    const src = img.src || img.currentSrc || '';
    if (src) {
      const rect = img.getBoundingClientRect();
      if (rect.width > 100 && rect.height > 100) {
        tryMapMediaToPrompt(img, src, 'image');
      }
    }
  });
}

// Tenta mapear mídia encontrada a um prompt pendente
function tryMapMediaToPrompt(element, url, mediaType) {
  // Verifica se já mapeamos esta URL (imagens e fallback de texto para vídeos)
  if (automationState.promptUrlMap) {
    const existingMapping = Object.values(automationState.promptUrlMap).find(u => u === url);
    if (existingMapping) return; // Já mapeado
  }

  const prompts = automationState.prompts || [];
  if (prompts.length === 0) return;

  // Inicializa o mapa se necessário
  if (!automationState.promptUrlMap) automationState.promptUrlMap = {};
  
  let promptText = '';
  let cardNumber = null;
  
  // Lista de textos de UI para ignorar
  const UI_TEXTS = ['wrap_text', 'reuse prompt', 'more_vert', 'more options', 
                    'reutilizar', 'mais opções', 'nano banana', 'copiar', 'copy',
                    'download', 'favorito', 'favorite', 'editar', 'edit', 'excluir',
                    'delete', '🍌', 'content_copy'];
  
  function isUIText(text) {
    const lower = text.toLowerCase();
    return UI_TEXTS.some(ui => lower.includes(ui)) || /^[\W\s]*$/.test(text);
  }
  
  function extractCleanPrompt(rawText) {
    const lines = rawText.split('\n').map(l => l.trim()).filter(l => l.length > 0);
    
    for (const line of lines) {
      // Pula linhas que são UI
      if (isUIText(line)) continue;
      // Pula linhas muito curtas
      if (line.length < 3) continue;
      // Pula se é só número
      if (/^\d+$/.test(line)) continue;
      // Encontrou o prompt!
      return line;
    }
    return '';
  }
  
  // ===== PARA VÍDEOS: usa estrutura original =====
  if (mediaType === 'video') {
    let card = element;
    for (let i = 0; i < 15; i++) {
      card = card?.parentElement;
      if (!card) break;
    }
    if (!card) return;
    
    const promptEl = card.querySelector('.sc-e6a99d5c-3');
    const rawText = promptEl?.innerText?.trim() || '';
    promptText = extractCleanPrompt(rawText);
  }
  
  // ===== PARA IMAGENS: extrai texto do prompt =====
  if (mediaType === 'image') {
    const card = element.closest('.sc-c6af9aa3-0');
    if (!card) return;
    
    // Container principal de prompt
    const promptContainer = card.querySelector('.sc-c6af9aa3-4, .sc-c6af9aa3-11');
    if (promptContainer) {
      const rawText = promptContainer.innerText?.trim() || '';
      const lines = rawText.split('\n').map(l => l.trim()).filter(l => l.length > 0);
      
      // Verifica se primeira linha é número (para cards numerados)
      if (lines.length >= 2 && /^\d+$/.test(lines[0])) {
        cardNumber = parseInt(lines[0], 10);
        // Segunda linha é o prompt, mas limpa de UI
        promptText = extractCleanPrompt(lines.slice(1).join('\n'));
      } else {
        // Primeira linha limpa é o prompt
        promptText = extractCleanPrompt(rawText);
      }
    }
  }
  
  // ===== ESTRATÉGIA 1: MAPEAMENTO POR NÚMERO (se disponível) =====
  if (cardNumber !== null && cardNumber > 0) {
    let targetIndex = -1;
    
    if (automationState.promptNumberMap && Object.keys(automationState.promptNumberMap).length > 0) {
      for (const [idx, num] of Object.entries(automationState.promptNumberMap)) {
        if (num === cardNumber) {
          targetIndex = parseInt(idx, 10);
          break;
        }
      }
      if (targetIndex === -1) return;
    } else {
      targetIndex = cardNumber - 1;
      if (targetIndex < 0 || targetIndex >= prompts.length) return;
    }
    
    if (targetIndex >= 0 && !automationState.promptUrlMap[targetIndex]) {
      automationState.promptUrlMap[targetIndex] = url;
      const promptNumber = automationState.promptNumberMap?.[String(targetIndex)] || cardNumber;
      if (automationState.stats) automationState.stats.ready = Object.keys(automationState.promptUrlMap).length;
      savePersistentBackup().catch(() => {});
      return;
    }
  }
  
  // ===== ESTRATÉGIA 2: MAPEAMENTO POR TEXTO =====
  if (!promptText || promptText.length < 2) return;
  
  const promptTextNorm = ff_normText(promptText);
  
  // Match por início (50, 30, 20, 10 chars)
  const matchLengths = [50, 30, 20, 10];
  
  for (const len of matchLengths) {
    for (let i = 0; i < prompts.length; i++) {
      if (automationState.promptUrlMap[i]) continue;
      
      const savedNorm = ff_normText(prompts[i] || '');
      if (!savedNorm || !promptTextNorm) continue;
      
      const savedPrefix = savedNorm.substring(0, len);
      const foundPrefix = promptTextNorm.substring(0, len);
      
      if (savedPrefix.length >= Math.min(len, 5) && savedPrefix === foundPrefix) {
        automationState.promptUrlMap[i] = url;
        const promptNumber = automationState.promptNumberMap?.[String(i)] || (i + 1);
        if (automationState.stats) automationState.stats.ready = Object.keys(automationState.promptUrlMap).length;
        savePersistentBackup().catch(() => {});
        return;
      }
    }
  }
}

// Função para registrar um prompt que acabou de ser enviado
function registerSentPrompt(index, promptText) {
  const promptNumber = automationState.promptNumberMap?.[String(index)] || (index + 1);
  
  realTimeMapping.pendingPrompts.push({
    index,
    promptNumber,
    text: promptText,
    sentAt: Date.now()
  });
  
}

// Scan periódico para capturar URLs que o MutationObserver pode ter perdido
async function periodicUrlScan() {
  if (!automationState.isRunning) return;
  
  const prompts = automationState.prompts || [];
  if (prompts.length === 0) return;
  
  // Verifica AMBOS - vídeos E imagens
  // Vídeos
  document.querySelectorAll('video').forEach(video => {
    const src = video.src || video.currentSrc || '';
    if (src && isValidMediaUrl(src)) {
      tryMapMediaToPrompt(video, src, 'video');
    }
  });
  
  // Imagens
  document.querySelectorAll('img[src*="storage.googleapis.com"], img[src*="trpc/media"], img[src*="/asb/"], img[src*="flow-content.google"]').forEach(img => {
    const src = img.src || '';
    if (src) {
      const rect = img.getBoundingClientRect();
      if (rect.width > 100 && rect.height > 100) {
        tryMapMediaToPrompt(img, src, 'image');
      }
    }
  });
  
  // Log de progresso
  const mappedCount = Object.keys(automationState.promptUrlMap || {}).length;
  if (mappedCount > 0 && mappedCount < prompts.length) {
  }
}

// Inicia scan periódico durante automação
let periodicScanInterval = null;

function startPeriodicScan() {
  // Para qualquer scan anterior antes de reiniciar
  if (periodicScanInterval) {
    stopPeriodicScan();
  }
  
  periodicScanInterval = setInterval(() => {
    if (automationState.isRunning) {
      periodicUrlScan();
    } else {
      stopPeriodicScan();
    }
  }, 1000); // A cada 1 segundo
  
}

function stopPeriodicScan() {
  if (periodicScanInterval) {
    clearInterval(periodicScanInterval);
    periodicScanInterval = null;
  }
}

// ===== AUTO MODE MONITORING =====
// Monitora quando a mídia está pronta para iniciar download automático
let autoModeMonitorInterval = null;
const AUTO_MODE_MAX_WAIT_MINUTES = 45;
const AUTO_MODE_CHECK_INTERVAL_MS = 3000; // Verifica a cada 3 segundos
const VIDEO_DELAY_AFTER_LAST_SEND_MS = 100000; // 1min40s - tempo para vídeo processar
const IMAGE_DELAY_AFTER_LAST_SEND_MS = 30000; // 30s - tempo para imagem processar

function startAutoModeMonitoring() {
  if (autoModeMonitorInterval) {
    stopAutoModeMonitoring();
  }
  
  if (!automationState.autoMode) return;
  
  let lastMappedCount = 0;
  let stableCount = 0;
  let timeoutStarted = false;
  let timeoutStartTime = null;
  const maxWaitMs = AUTO_MODE_MAX_WAIT_MINUTES * 60 * 1000;
  const expectedCount = automationState.prompts.length;
  
  log("🤖 AUTO MODE: Monitoring started", "info");
  
  autoModeMonitorInterval = setInterval(async () => {
    if (!automationState.autoMode || !automationState.autoModeWaitingForReady) {
      stopAutoModeMonitoring();
      return;
    }
    
    const sentCount = automationState.stats?.sent || 0;
    const totalPrompts = automationState.prompts?.length || expectedCount;
    
    // Conta URLs mapeadas em tempo real (isso é o que importa!)
    const mappedCount = Object.keys(automationState.promptUrlMap || {}).length;
    
    // ===== ENQUANTO ESTÁ ENVIANDO: não faz nada =====
    if (sentCount < totalPrompts) {
      lastMappedCount = mappedCount;
      return; // Silencioso
    }
    
    // ===== TERMINOU DE ENVIAR =====
    if (!timeoutStarted) {
      timeoutStarted = true;
      timeoutStartTime = Date.now();
      log(`⏳ AUTO MODE: All ${totalPrompts} sent! Waiting for media... (${mappedCount} mapped)`, "info");
    }
    
    // Detecta se é modo vídeo:
    // 1. Se a API detectou que é vídeo (mais confiável!)
    // 2. OU se há vídeos no DOM
    // 3. OU se as URLs mapeadas são de vídeo
    // 4. OU se a página é de vídeo
    const apiDetectedVideo = automationState.detectedMediaType === 'video';
    const hasVideoInDom = document.querySelector('video[src*="storage.googleapis.com"], video[src*="trpc/media"], video') !== null;
    const mappedUrls = Object.values(automationState.promptUrlMap || {});
    const hasVideoUrls = mappedUrls.some(url =>
      url && (url.includes('/video:') || url.includes('batchAsyncGenerateVideo') || url.endsWith('.mp4') ||
              url.includes('flow-content.google/video') || url.includes('flow-content.google/clip'))
    );
    // Também verifica se a página é de vídeo pelo tipo de projeto
    const isVideoProjectPage = window.location.href.includes('/video') || 
                               document.querySelector('[data-testid*="video"]') !== null;
    const isVideoMode = apiDetectedVideo || hasVideoInDom || hasVideoUrls || isVideoProjectPage;
    
    // Só loga quando há mudança significativa
    if (mappedCount > lastMappedCount) {
      log(`🤖 AUTO MODE: ${mappedCount}/${totalPrompts} mapped`, "info");
      stableCount = 0;
    } else {
      stableCount++;
    }
    
    lastMappedCount = mappedCount;
    
    // Timeout geral
    if (Date.now() - timeoutStartTime > maxWaitMs) {
      log("⚠️ Timeout. Downloading available...", "warning");
      stopAutoModeMonitoring();
      triggerAutoDownload();
      return;
    }
    
    // ===== PARA VÍDEOS: SEMPRE esperar tempo mínimo de 100s =====
    // ===== PARA IMAGENS: SEMPRE esperar tempo mínimo de 30s =====
    // Isso vem ANTES de qualquer check de download porque precisam de tempo para processar
    const timeSinceLastSend = Date.now() - timeoutStartTime;
    const videoDelayPassed = timeSinceLastSend >= VIDEO_DELAY_AFTER_LAST_SEND_MS;
    const imageDelayPassed = timeSinceLastSend >= IMAGE_DELAY_AFTER_LAST_SEND_MS;
    
    if (isVideoMode && !videoDelayPassed) {
      const remainingSecs = Math.ceil((VIDEO_DELAY_AFTER_LAST_SEND_MS - timeSinceLastSend) / 1000);
      // Log a cada 30 segundos
      if (stableCount % 10 === 0) {
        log(`🎬 VIDEO MODE: Waiting ${remainingSecs}s for processing... (${mappedCount}/${totalPrompts} ready)`, "info");
      }
      return; // Não baixa ainda, mesmo se todos mapeados ou estável
    }
    
    // Para IMAGENS: também espera delay mínimo
    if (!isVideoMode && !imageDelayPassed) {
      const remainingSecs = Math.ceil((IMAGE_DELAY_AFTER_LAST_SEND_MS - timeSinceLastSend) / 1000);
      // Log a cada 10 segundos
      if (stableCount % 3 === 0) {
        log(`🖼️ IMAGE MODE: Waiting ${remainingSecs}s for processing... (${mappedCount}/${totalPrompts} ready)`, "info");
      }
      return; // Não baixa ainda
    }
    
    // TODOS mapeados E delay passou (para vídeos) - baixa!
    if (mappedCount >= totalPrompts) {
      log(`✅ All ${mappedCount}/${totalPrompts} mapped! Downloading...`, "success");
      stopAutoModeMonitoring();
      triggerAutoDownload();
      return;
    }
    
    // Estável por 15 segundos (5 checks de 3s) E temos pelo menos 1 mapeado
    // Para IMAGENS: baixa se estável
    // Para VÍDEOS: só baixa se o delay de 100s já passou (verificado acima)
    if (stableCount >= 5 && mappedCount > 0) {
      log(`🤖 ${mappedCount}/${totalPrompts} mapped (stable 15s). Downloading...`, "success");
      stopAutoModeMonitoring();
      triggerAutoDownload();
      return;
    }
    
    // Nenhum mapeado após 30 segundos (10 checks) - tenta scan da página
    // Para vídeos, só faz isso após o delay mínimo de 100s
    if (stableCount >= 10 && mappedCount === 0 && (!isVideoMode || videoDelayPassed)) {
      log(`⚠️ No mappings detected. Trying page scan...`, "warning");
      stopAutoModeMonitoring();
      triggerAutoDownload();
      return;
    }
    
  }, AUTO_MODE_CHECK_INTERVAL_MS);
  
}


function stopAutoModeMonitoring() {
  if (autoModeMonitorInterval) {
    clearInterval(autoModeMonitorInterval);
    autoModeMonitorInterval = null;
  }
  automationState.autoModeWaitingForReady = false;
}

function countReadyMedia() {
  // Conta vídeos prontos
  const videos = document.querySelectorAll('video[src*="storage.googleapis.com"], video[src*="trpc/media"]');
  let videoCount = 0;
  videos.forEach(v => {
    const src = v.src || v.currentSrc || '';
    if (src && isValidMediaUrl(src)) videoCount++;
  });
  
  // Conta imagens prontas
  const images = document.querySelectorAll('img[src*="storage.googleapis.com"], img[src*="trpc/media"], img[src*="/asb/"], img[src*="flow-content.google"]');
  let imageCount = 0;
  images.forEach(img => {
    const src = img.src || '';
    if (src && isValidMediaUrl(src)) {
      const rect = img.getBoundingClientRect();
      if (rect.width > 100 && rect.height > 100) imageCount++;
    }
  });
  
  // Retorna o maior entre vídeos e imagens (a página é de um ou outro)
  return Math.max(videoCount, imageCount);
}

async function triggerAutoDownload() {
  if (!automationState.autoMode) return;
  
  // Evita trigger duplicado - usa flag global persistente
  if (automationState.autoDownloadTriggered) {
    return;
  }
  automationState.autoDownloadTriggered = true;
  
  log("🤖 AUTO MODE: Triggering automatic download...", "success");
  
  // Faz download diretamente pelo content.js (mais confiável)
  const folderName = automationState.settings?.folderName || "flow-videos";
  
  // Detecta se é página de imagens ou vídeos
  const isImages = typeof ff_isImagesPageV3 === "function" && ff_isImagesPageV3();
  const isVideos = typeof ff_isVideosPageV3 === "function" && ff_isVideosPageV3();
  
  if (isImages && !isVideos) {
    await ff_downloadAllImagesV3({ quality: "1k", folderName });
  } else {
    await downloadAllVideos(folderName);
  }
  
  // Notifica o popup sobre o status (mas não pede para baixar)
  try {
    chrome.runtime.sendMessage({ action: "autoDownloadComplete" });
  } catch {}
}


async function getStored(key) {
  const r = await chrome.storage.local.get([key]);
  return r[key];
}

async function setStored(obj) {
  await chrome.storage.local.set(obj);
}

async function saveSession() {
  const key = getSessionKey();
  await setStored({
    [key]: {
      tabId: currentTabId, // Salva o tabId para verificação
      isRunning: automationState.isRunning,
      statusTitle: automationState.statusTitle,
      statusDetail: automationState.statusDetail,
      isPaused: automationState.isPaused,
      phase: automationState.phase,
      runId: automationState.runId || null,
      prompts: automationState.prompts,
      currentIndex: automationState.currentIndex,
      settings: automationState.settings,
      capturedUrls: automationState.capturedUrls,
      promptUrlMap: automationState.promptUrlMap || {},
      failedPrompts: automationState.failedPrompts || {},
      stats: automationState.stats,
      savedAt: Date.now()
    }
  });
}

async function clearSession() {
  const key = getSessionKey();
  await chrome.storage.local.remove([key]);
}

async function loadSession() {
  const key = getSessionKey();
  const session = await getStored(key);
  // Verifica se a sessão é desta aba
  if (session && session.tabId && session.tabId !== currentTabId) {
    // Sessão é de outra aba, ignora
    return null;
  }
  return session;
}

// ===================================================================
// Backup Persistente - Sobrevive refresh da página
// ===================================================================

async function savePersistentBackup() {
  const key = getBackupKey();
  const backup = {
    tabId: currentTabId, // Salva o tabId para verificação
    prompts: automationState.prompts,
    promptNumberMap: automationState.promptNumberMap || {},
    settings: automationState.settings,
    capturedUrls: automationState.capturedUrls || [],
    promptUrlMap: automationState.promptUrlMap || {},
    failedPrompts: automationState.failedPrompts || {},
    stats: automationState.stats,
    phase: automationState.phase,
    currentIndex: automationState.currentIndex,
    savedAt: Date.now(),
    totalPrompts: automationState.prompts?.length || 0
  };
  
  await setStored({ [key]: backup });
}

async function loadPersistentBackup() {
  const key = getBackupKey();
  const backup = await getStored(key);
  // Verifica se o backup é desta aba
  if (backup && backup.tabId && backup.tabId !== currentTabId) {
    return null;
  }
  return backup;
}

async function clearPersistentBackup() {
  const key = getBackupKey();
  await chrome.storage.local.remove([key]);
}

// Salva URL capturada em tempo real (para não perder se a página bugar)
async function saveUrlToBackup(promptIndex, url) {
  try {
    const key = getBackupKey();
    const backup = await loadPersistentBackup() || { tabId: currentTabId };
    if (!backup.promptUrlMap) backup.promptUrlMap = {};
    if (!backup.capturedUrls) backup.capturedUrls = [];
    
    backup.promptUrlMap[promptIndex] = url;
    if (!backup.capturedUrls.includes(url)) {
      backup.capturedUrls.push(url);
    }
    backup.savedAt = Date.now();
    backup.tabId = currentTabId;
    
    await setStored({ [key]: backup });
  } catch (e) {
  }
}

// ===================================================================
// Histórico de Prompts - para detectar numeração em retries
// ===================================================================

// Normaliza texto do prompt para comparação
function normalizePromptText(text) {
  return String(text || "").trim().toLowerCase().replace(/\s+/g, " ");
}

// Salva histórico de prompts com suas numerações
async function savePromptHistory(prompts) {
  const history = {};
  prompts.forEach((text, index) => {
    const normalized = normalizePromptText(text);
    if (normalized) {
      // Guarda o número (1-based) para cada prompt normalizado
      history[normalized] = index + 1;
    }
  });
  
  await setStored({
    [STORE_KEYS.promptHistory]: {
      prompts: history,
      originalCount: prompts.length,
      savedAt: Date.now()
    }
  });
  
}

// Carrega histórico de prompts
async function loadPromptHistory() {
  return await getStored(STORE_KEYS.promptHistory);
}

// Detecta a numeração original dos prompts baseado no histórico
// Retorna um mapa: { currentIndex: originalNumber }
async function detectPromptNumbers(currentPrompts) {
  const history = await loadPromptHistory();
  if (!history?.prompts) {
    return null;
  }
  
  const promptNumberMap = {};
  let matchCount = 0;
  
  currentPrompts.forEach((text, currentIndex) => {
    const normalized = normalizePromptText(text);
    if (normalized && history.prompts[normalized]) {
      promptNumberMap[currentIndex] = history.prompts[normalized];
      matchCount++;
    }
  });
  
  // Se encontrou matches para todos os prompts, usa a numeração detectada
  if (matchCount === currentPrompts.length && matchCount > 0) {
    log(`🔍 Detected original numbering: prompts ${Object.values(promptNumberMap).sort((a,b) => a-b).join(', ')}`, "success");
    return promptNumberMap;
  }
  
  // Se é uma sessão completamente nova (nenhum match), usa numeração sequencial
  if (matchCount === 0) {
    return null;
  }
  
  // Se tem matches parciais, ainda usa a numeração detectada
  log(`🔍 Partial detection: ${matchCount}/${currentPrompts.length} prompts matched`, "warning");
  return promptNumberMap;
}

// Limpa histórico de prompts (chamado pelo Nova Sessão)
async function clearPromptHistory() {
  await chrome.storage.local.remove([STORE_KEYS.promptHistory]);
}

function log(message, type = "info") {
  const colors = { info: "#3b82f6", success: "#10b981", error: "#ef4444", warning: "#f59e0b" };
  console.log(`%c[Hukam Flow] ${message}`, `color: ${colors[type]}; font-weight: bold`);

  // v6.3.1 — sempre tenta enviar ao background, com ou sem tabId.
  // Sem tabId, o popup pode descartar, mas o background ainda registra.
  // Com tabId, o popup exibe normalmente.
  try {
    if (currentTabId) {
      chrome.runtime.sendMessage({ action: "addLog", message, type, tabId: currentTabId });
    } else {
      // tabId ainda não resolveu — envia sem tabId como fallback de debug
      console.warn(`[Hukam Flow] ⚠️ log() called without currentTabId — popup may not show this log`);
    }
  } catch {}
}

function updateProgress() {
  // Só envia se tiver tabId definido
  if (currentTabId) {
    try {
      chrome.runtime.sendMessage({
        action: "updateProgress",
        tabId: currentTabId,
        stats: automationState.stats,
        phase: automationState.phase,
        currentIndex: automationState.currentIndex,
        totalPrompts: automationState.prompts.length,
        statusTitle: automationState.statusTitle,
        statusDetail: automationState.statusDetail
      });
    } catch {}
  }

  // Salva com chave específica da aba
  const progressKey = getProgressKey();
  chrome.storage.local.set({
    [progressKey]: {
      stats: automationState.stats,
      phase: automationState.phase,
      currentIndex: automationState.currentIndex,
      totalPrompts: automationState.prompts.length,
      isRunning: automationState.isRunning,
      lastUpdate: Date.now()
    }
  });

  // mantém sessão completa
  saveSession();
}

// ===================================================================
// Helpers DOM
// ===================================================================

function findPromptInput() {
  let input = document.querySelector(SELECTORS.promptInput.primary);
  if (input) return input;

  for (const fallback of SELECTORS.promptInput.fallbacks) {
    input = document.querySelector(fallback);
    if (input) return input;
  }
  return null;
}

function findGenerateButton() {
  // v6.3.1 — estratégia multi-camada que não depende de classes CSS hasheadas
  // (sc-c70e41ad-4 muda a cada build do Google Flow).

  // Estratégia 1: seletor primário com classe (funciona enquanto a classe não mudar)
  let button = document.querySelector(SELECTORS.generateButton.primary);
  if (button && !button.disabled) return button;

  // Estratégia 2: qualquer button[type=submit] habilitado
  const submitBtns = Array.from(document.querySelectorAll("button[type='submit']"));
  for (const btn of submitBtns) {
    if (!btn.disabled) return btn;
  }

  // Estratégia 3: botão próximo ao input — traversal a partir do campo de texto
  const input = findPromptInput();
  if (input) {
    let parent = input.parentElement;
    for (let depth = 0; depth < 10 && parent; depth++) {
      const btns = Array.from(parent.querySelectorAll("button:not([disabled])"));
      for (const btn of btns) {
        const txt = (btn.textContent || "").trim();
        const label = (btn.getAttribute("aria-label") || "").toLowerCase();
        if (
          txt === "arrow_forward" ||
          txt.includes("arrow_forward") ||
          label.includes("gera") ||
          label.includes("generat") ||
          label.includes("start") ||
          label.includes("criar") ||
          label.includes("send")
        ) {
          return btn;
        }
      }
      parent = parent.parentElement;
    }
  }

  // Estratégia 4: varredura geral por ícone arrow_forward ou aria-label
  const allBtns = Array.from(document.querySelectorAll("button:not([disabled])"));
  for (const btn of allBtns) {
    const txt = (btn.textContent || "").trim();
    if (txt === "arrow_forward" || txt.includes("arrow_forward")) return btn;
  }
  for (const btn of allBtns) {
    const label = (btn.getAttribute("aria-label") || "").toLowerCase();
    if (
      label.includes("gera") ||
      label.includes("generat") ||
      label.includes("start generat") ||
      label.includes("criar") ||
      label.includes("iniciar")
    ) return btn;
  }

  return null;
}

// ===================================================================
// WAIT FUNCTIONS - Compatíveis com segundo plano
// ===================================================================

// Pending wait callbacks keyed by requestId, resolved by FF_WAIT_DONE from background.js.
const _ffPendingWaits = new Map();

function wait(ms) {
  if (ms < 50) {
    // Very short delays: overhead of message round-trip not worth it
    return new Promise(resolve => setTimeout(resolve, ms));
  }
  // Relay through background service worker.
  // Service workers are NOT subject to Chrome's 1000ms minimum timer throttling
  // applied to background/hidden/minimized tabs. This ensures accurate timing
  // when the user minimizes the browser or switches to another application.
  // v6.3.1 — REDE DE SEGURANÇA.
  // O relay entrega a mensagem e o background responde de imediato, mas quem
  // cumpre a espera é um setTimeout DENTRO do service worker. Em MV3 um
  // setTimeout não mantém o worker vivo: se o Chrome o encerrar por ociosidade
  // antes de disparar, o FF_WAIT_DONE nunca chega, o resolve fica órfão e o
  // await do laço de envio espera para sempre — sem erro nenhum. Era isso que
  // travava rodadas longas no meio de um "Sent!".
  // Agora um temporizador local corre em paralelo com folga; vence quem chegar
  // primeiro. Com o worker vivo nada muda e a precisão do relay é preservada.
  return new Promise(resolve => {
    const requestId = `w${Date.now()}${Math.random().toString(36).slice(2, 6)}`;
    let concluido = false;
    let rede = null;

    const concluir = (porRede) => {
      if (concluido) return;
      concluido = true;
      _ffPendingWaits.delete(requestId);
      if (rede) clearTimeout(rede);
      if (porRede) {
        try {
          log(`⏱️ Background timer did not reply (${ms}ms) — falling back to local clock`, "warning");
        } catch {}
      }
      resolve();
    };

    _ffPendingWaits.set(requestId, () => concluir(false));

    // folga generosa: aba em segundo plano é lenta e o relay ainda pode chegar
    rede = setTimeout(() => concluir(true), ms + 3000);

    chrome.runtime.sendMessage({ action: 'FF_WAIT', ms, requestId }).catch(() => {
      // service worker indisponível: não espera a folga, usa o tempo pedido
      if (rede) clearTimeout(rede);
      rede = setTimeout(() => concluir(false), ms);
    });
  });
}


// ===== Pacing / Jitter (anti-bot) =====
const DEFAULT_DELAY_JITTER_MS = 2000; // ajuste aqui quando quiser (ex.: 2500)

function jitteredDelayMs(avgMs, jitterMs) {
  const avg = Math.max(0, Number(avgMs) || 0);
  let jit = Math.max(0, Number(jitterMs) || 0);
  // jitter nunca maior que a média (evita min negativo e range estranho)
  jit = Math.min(jit, avg);
  const min = Math.max(0, avg - jit);
  const max = avg + jit;
  const value = min + Math.random() * (max - min);
  return Math.round(value); // ms (com variação real)
}

function getDelayJitterMs(settings, avgMs) {
  // permite override no futuro sem UI (se você quiser passar via settings)
  const raw = settings?.delayJitterMs ?? settings?.jitterMs ?? DEFAULT_DELAY_JITTER_MS;
  const v = Number(raw);
  const avg = Math.max(0, Number(avgMs) || 0);
  if (!Number.isFinite(v) || v < 0) return Math.min(DEFAULT_DELAY_JITTER_MS, avg);
  return Math.min(v, avg);
}

async function waitInterruptible(ms) {
  // Divide em chunks de 500ms para verificar se foi parado
  const chunkSize = 500;
  const chunks = Math.ceil(ms / chunkSize);
  
  for (let i = 0; i < chunks; i++) {
    if (!automationState.isRunning) throw new Error("STOPPED");
    
    const remaining = ms - (i * chunkSize);
    const delay = Math.min(chunkSize, remaining);
    await wait(delay);
  }
}
async function ff_waitCooldownIfNeeded() {
  const until = Number(automationState.cooldownUntil || 0);
  if (!until) return;

  let remaining = until - Date.now();
  if (remaining <= 0) {
    automationState.cooldownUntil = 0;
    return;
  }

  log(`⏳ Cooldown active: waiting ${Math.ceil(remaining / 1000)}s to avoid 429…`, "warning");
  while (automationState.isRunning && (remaining = until - Date.now()) > 0) {
    await waitInterruptible(Math.min(1000, remaining));
  }
}


async function insertPrompt(promptText) {
  const input = findPromptInput();
  if (!input) throw new Error("Campo de prompt não encontrado");

  input.focus();
  await wait(150);

  // Extends the page_hook path to ALL contenteditable divs (Slate, ProseMirror, Angular, etc.)
  const isContentEditable = input.hasAttribute('contenteditable') || input.isContentEditable;
  
  if (isContentEditable) {
    // Tenta via page_hook com fallback para execCommand / innerText
    try {
      await new Promise((resolve, reject) => {
        const timeout = setTimeout(() => {
          window.removeEventListener('message', handler);
          reject(new Error('Timeout aguardando resposta do page_hook'));
        }, 5000);
        
        const handler = (event) => {
          if (event.data?.source === 'FF_SEND_PROMPT_RESULT') {
            clearTimeout(timeout);
            window.removeEventListener('message', handler);
            
            if (event.data.success) {
              resolve();
            } else {
              reject(new Error(event.data.error || 'Erro ao enviar prompt'));
            }
          }
        };
        
        window.addEventListener('message', handler);
        
        // Envia mensagem para o page_hook
        window.postMessage({
          source: 'FF_SEND_PROMPT',
          prompt: promptText,
          promptIndex: automationState.currentIndex
        }, '*');
      });
      return;
    } catch (pageHookErr) {
      // Fallback para ProseMirror/Angular via execCommand
      input.focus();
      try {
        document.execCommand('selectAll', false, null);
        document.execCommand('insertText', false, promptText);
      } catch (e) {
        input.innerText = "";
        input.dispatchEvent(new Event("input", { bubbles: true }));
        await wait(100);
        input.innerText = promptText;
        input.dispatchEvent(new InputEvent("input", { bubbles: true, data: promptText }));
        input.dispatchEvent(new Event("change", { bubbles: true }));
      }
    }
  } else {
    // Interface antiga: textarea
    input.value = "";
    input.dispatchEvent(new Event("input", { bubbles: true }));
    await wait(150);

    input.value = promptText;
    input.dispatchEvent(new Event("input", { bubbles: true }));
    input.dispatchEvent(new Event("change", { bubbles: true }));
    input.dispatchEvent(new KeyboardEvent("keyup", { bubbles: true }));
  }
}

async function clickGenerateButton() {
  const input = findPromptInput();

  // ── Caso 1: Slate/React ──
  // page_hook já fez o submit via onSubmit() do React — nada a fazer.
  if (input && input.hasAttribute('data-slate-editor')) {
    return;
  }

  // ── Caso 2: ProseMirror / Angular (div contenteditable sem data-slate-editor) ──
  // insertPrompt() já enviou via page_hook (que usa execCommand + clique no botão
  // em 300ms de timeout). Aqui aguardamos um pouco e tentamos também como
  // safety net — sem lançar erro caso o page_hook já tenha conseguido.
  const isContentEditableDiv = input &&
    input.tagName === 'DIV' &&
    (input.getAttribute('contenteditable') === 'true' || input.isContentEditable);

  if (isContentEditableDiv) {
    // Aguarda ~400ms para o page_hook disparar seu setTimeout(50ms) primeiro
    await wait(400);

    // Verifica se page_hook já clicou (flag definida pelo page_hook ao clicar)
    // Se sim, evita double-click que pode cancelar a geração em andamento
    const pageHookClickTs = parseInt(document.documentElement.getAttribute('data-ff-page-hook-clicked') || '0');
    if (pageHookClickTs && Date.now() - pageHookClickTs < 2000) {
      console.log('[Hukam Flow] ℹ️ page_hook already clicked the button — safety net skipped');
      return;
    }

    const button = findGenerateButton();
    if (button) {
      button.click();
      console.log('[Hukam Flow] ✅ Button clicked directly (Angular safety net)');
    } else {
      console.log('[Hukam Flow] ℹ️ Button not found by content.js (page_hook may have submitted)');
    }
    return;
  }


  // ── Caso 3: textarea / outros (fallback + retry loop) ──
  // v6.3.1 — Retry loop: espera até 10s pelo botão antes de desistir.
  const MAX_TENTATIVAS = 5;
  const ESPERA_MS = 2000;

  for (let tentativa = 1; tentativa <= MAX_TENTATIVAS; tentativa++) {
    const button = findGenerateButton();

    if (button) {
      button.focus();
      await wait(80);
      button.click();
      return;
    }

    // Diagnóstico: loga todos os botões disponíveis na página
    if (tentativa === 1) {
      const todosBotoes = Array.from(document.querySelectorAll('button')).map(b =>
        '"' + (b.getAttribute('aria-label') || b.textContent || '').trim().substring(0, 40) + '" [disabled=' + b.disabled + ']'
      ).join(' | ');
      console.log('[Hukam Flow] 🔍 Buttons on page: ' + (todosBotoes || '(none)'));
    }

    if (tentativa < MAX_TENTATIVAS) {
      console.log('[Hukam Flow] ⏳ Button not found, waiting ' + (ESPERA_MS / 1000) + 's... (' + tentativa + '/' + MAX_TENTATIVAS + ')');
      await wait(ESPERA_MS);
    }
  }

  throw new Error('Botão de gerar não encontrado');
}

// ===================================================================
// Core Automação (com resume)
// ===================================================================

async function startAutomation(prompts, settings) {
  // ===== GARANTE tabId ANTES DE QUALQUER LOG =====
  // v6.3.1 — race condition fix: o initTabId() é async e pode não ter
  // resolvido ainda quando startAutomation é chamado. Sem tabId, log() e
  // updateProgress() descartam tudo silenciosamente. Aqui tentamos até 10x
  // com 200ms de intervalo (2s no total) antes de desistir.
  if (!currentTabId) {
    for (let attempt = 0; attempt < 10; attempt++) {
      try {
        const response = await chrome.runtime.sendMessage({ action: "GET_TAB_ID" });
        if (response?.ok && response?.tabId) {
          currentTabId = response.tabId;
          tabIdReady = true;
          break;
        }
      } catch (e) {}
      // Aguarda 200ms antes da próxima tentativa
      await new Promise(r => setTimeout(r, 200));
    }
  }
  
  // Evita execução duplicada - mas permite se for retry do auto-mode
  const isAutoModeRetry = settings?.autoMode && (settings?.retryCount > 0 || settings?.batchNumber > 1);
  
  if (automationState.isExecuting && !isAutoModeRetry) {
    log("⚠️ Automation already running, ignoring duplicate call", "warning");
    return;
  }
  
  // ===== RESET COMPLETO ANTES DE NOVA EXECUÇÃO =====
  // Para qualquer monitoramento/mapeamento anterior
  stopAutoModeMonitoring();
  stopRealTimeMapping();
  stopPeriodicScan();
  
  // Reset flags para nova execução
  automationState.isExecuting = false;
  if (!isAutoModeRetry) {
    sessionFileNamesMap.clear();
  }
  // v6.3.1 — solta o keepalive (chrome.power mantém a TELA acesa;
  // deixar ligado após o fim seria pior que o problema original).
  try { chrome.runtime.sendMessage({ action: "FF_BATCH_END" }).catch(() => {}); } catch {}
  automationState.isRunning = false;
  
  // Limpa qualquer sessão anterior
  await clearSession();

  // Identificador único deste "run" (evita misturar arquivos de execuções diferentes)
  automationState.runId = `run_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
  
  automationState.isExecuting = true;
  
  // ===== AUTO MODE SETUP =====
  automationState.autoMode = settings?.autoMode || false;
  automationState.autoModeRetryCount = settings?.retryCount || 0;
  automationState.autoModeWaitingForReady = false;
  automationState.autoDownloadTriggered = false; // Reset flag de download
  
  if (automationState.autoMode) {
    log("🤖 AUTO MODE ENABLED - Will auto-download and auto-retry", "success");
  }
  
  log("━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━", "info");
  log("🚀 Hukam Flow - Automation started", "info");

  // v6.3.1 — segura o service worker durante TODA a automação. Reduz a chance
  // de ele morrer no meio de uma espera; a rede de segurança do wait() cobre o
  // que escapar. Diminuir probabilidade não substitui destravar.
  try { chrome.runtime.sendMessage({ action: "FF_BATCH_START" }).catch(() => {}); } catch {}

  automationState.isRunning = true;
  automationState.isPaused = false;
  automationState.phase = "sending";
  automationState.settings = settings || {};
  automationState.prompts = prompts || [];
  automationState.currentIndex = -1;
  automationState.capturedUrls = [];
  automationState.promptUrlMap = {}; // Reset mapeamento - LIMPO
  automationState.promptUrlKind = {}; // v6.3.1 — tipo de cada slot
  automationState.failedPrompts = {}; // Reset falhas
  automationState.promptNumberMap = {}; // Reset mapeamento de números
  automationState.detectedMediaType = null; // Reset tipo de mídia detectado
  automationState.videoUrlSeen = false;     // v6.1.9 — prova concreta de vídeo
  automationState.failedSlots = new Set(); // Reset slots com falha de geração
  
  // Reset do objeto realTimeMapping também
  realTimeMapping.pendingPrompts = [];
  realTimeMapping.cardRegistry.clear();

  // ===== DETECTAR NUMERAÇÃO ORIGINAL =====
  // PRIORIDADE 1: Se o retry passou promptNumberMap explícito, usa ele
  if (settings?.promptNumberMap && Object.keys(settings.promptNumberMap).length > 0) {
    automationState.promptNumberMap = settings.promptNumberMap;
    log(`🔢 Using retry numbering: prompts ${Object.values(settings.promptNumberMap).sort((a,b) => a-b).join(', ')}`, "success");
  } else {
    // PRIORIDADE 2: Detecta do histórico
    const detectedNumbers = await detectPromptNumbers(prompts);
    if (detectedNumbers && Object.keys(detectedNumbers).length > 0) {
      automationState.promptNumberMap = detectedNumbers;
      log(`🔢 Using original numbering for ${Object.keys(detectedNumbers).length} prompts`, "success");
    } else {
      // Sessão nova - salva histórico para futuras detecções
      await savePromptHistory(prompts);
      log(`📝 New session: saved ${prompts.length} prompts to history`, "info");
    }
  }

  automationState.stats = {
    total: automationState.prompts.length,
    sent: 0,
    ready: 0,
    downloaded: 0,
    failed: 0
  };

  // ===== INJECT PAGE HOOK FOR API INTERCEPTION =====
  ff_injectPageHook();

  // Queue reset is done at the start of phase1_SendAllPrompts, not here,
  // to avoid the reset firing during prompt 0's XHR window.

  // ===== INICIA MAPEAMENTO EM TEMPO REAL =====
  startRealTimeMapping();
  startPeriodicScan();
  
  // Expose for debugging
  window.__FF_REALTIME_MAP__ = automationState.promptUrlMap;
  window.__FF_SENT_PROMPTS__ = automationState.prompts;
  window.__FF_STATE__ = automationState;
  
  log(`🔄 Real-time URL mapping started (API interception)`, "info");
  
  // ===== AUTO MODE: Inicia monitoramento JUNTO com o envio =====
  if (automationState.autoMode) {
    automationState.autoModeWaitingForReady = true;
    startAutoModeMonitoring();
  }

  // ===== SALVA BACKUP PERSISTENTE NO INÍCIO =====
  await savePersistentBackup();
  log(`💾 Persistent backup created for ${prompts.length} prompts`, "info");

  updateProgress();

  try {
    await phase1_SendAllPrompts(0);
    if (!automationState.isRunning) return;

    // Não chama mais phase2 automaticamente
    // As URLs serão capturadas ao clicar em "Baixar Todos"
    
    automationState.phase = "ready";
    updateProgress();

    log("━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━", "success");
    log(`✅ ${automationState.stats.sent} PROMPTS SENT!`, "success");
    
    // Mostra resumo de falhas se houver
    const failedCount = Object.keys(automationState.failedPrompts || {}).length;
    if (failedCount > 0) {
      const failedIndices = Object.keys(automationState.failedPrompts).map(i => Number(i) + 1).sort((a,b) => a-b);
      log(`⚠️ ${failedCount} prompt(s) failed: ${failedIndices.join(', ')}`, "warning");
    }
    
    // ===== AUTO MODE: Monitoramento já está rodando desde o início =====
    if (automationState.autoMode) {
      log("🤖 AUTO MODE: Waiting for all media to be mapped...", "info");
    } else {
      log("⏳ Wait for videos to be ready.", "info");
      log("💾 Then click 'Download All' to capture and download.", "success");
    }
    log("━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━", "success");

    try {
      chrome.runtime.sendMessage({
        action: "allVideosReady",
        tabId: currentTabId,
        count: automationState.capturedUrls.length,
        total: automationState.stats.sent,
        failedCount: failedCount,
        failedPrompts: automationState.failedPrompts
      });
    } catch {}

  } catch (e) {
    if (e.message === "STOPPED") {
      log("⏹️ Automation interrupted", "warning");
      automationState.phase = "stopped";
      // v6.3.1 — solta o keepalive (chrome.power mantém a TELA acesa;
      // deixar ligado após o fim seria pior que o problema original).
      try { chrome.runtime.sendMessage({ action: "FF_BATCH_END" }).catch(() => {}); } catch {}
      automationState.isRunning = false;
      updateProgress();
      return;
    }
    log(`❌ Automation error: ${e.message}`, "error");
  } finally {
    automationState.isExecuting = false;
  }
}

async function phase1_SendAllPrompts(startFromIndex = 0) {
  automationState.phase = "sending";
  updateProgress();

  const configuredDelay = parseInt(
    automationState.settings.delay ||
    automationState.settings.generateDelayBetween ||
    automationState.settings.delayBetween
  ) || 12; // padrão 12s

  log("━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━", "success");
  log(`📤 SENDING PROMPTS (starting from #${startFromIndex + 1})`, "success");
  log(`⏱️ Configured delay: ${configuredDelay}s between prompts`, "success");
  log(`📝 Total prompts: ${automationState.prompts.length}`, "success");
  log("━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━", "success");

  // Reset submission queue before first prompt so no stale state from previous run
  if (startFromIndex === 0) {
    window.postMessage({ source: 'FF_RESET_SUBMISSION_QUEUE' }, '*');
    await wait(50); // Allow MutationObserver in page_hook to process the reset
  }

  // Set para rastrear prompts já enviados nesta sessão (evita duplicatas)
  const sentPrompts = new Set();

  // Inicializa rastreamento de falhas se não existir
  if (!automationState.failedPrompts) automationState.failedPrompts = {};

  for (let i = startFromIndex; i < automationState.prompts.length; i++) {
    if (!automationState.isRunning) throw new Error("STOPPED");

    const promptText = automationState.prompts[i];
    const promptNumber = i + 1;
    await ff_waitCooldownIfNeeded();

    // ===== VERIFICA RATE LIMIT ANTES DE ENVIAR =====
    const waitTime = shouldWaitForRateLimit();
    if (waitTime > 0) {
      log(`⏸️ Rate limit detectado! Esperando ${Math.ceil(waitTime/1000)}s...`, "warning");
      await wait(waitTime);
      // Reset após esperar
      rateLimitState.isLimited = false;
    }

    log(`📤 [${promptNumber}/${automationState.stats.total}] Sending...`, "info");

    try {
      // Signal current prompt to page_hook via DOM attributes BEFORE inserting.
      // MutationObserver in MAIN world fires as a microtask, updating
      // __FF_CURRENT_PROMPT well before the button click triggers the XHR.
      document.documentElement.setAttribute('data-ff-prompt-idx', String(i));
      document.documentElement.setAttribute('data-ff-prompt-text', promptText);

      await insertPrompt(promptText);
      await wait(300);
      
      // Send current index to page_hook via postMessage
      // (Script injection blocked by CSP, so we use postMessage only)
      try { 
        window.postMessage({ 
          source: "FF_SET_INDEX", 
          index: i, 
          promptNumber: promptNumber,
          text: promptText.substring(0, 50)
        }, "*");
      } catch {}
      
      await ff_waitCooldownIfNeeded();
      
      // Salva contagem de erros antes de clicar
      const errorCountBefore = rateLimitState.errorCount;
      
      await clickGenerateButton();
      await wait(800);
      // Clear tracking attr — submission XHR already captured __ff_tracked.
      // Polling XHRs fired later will get __ff_tracked = null → use submission queue order.
      document.documentElement.setAttribute('data-ff-prompt-idx', '-1');

      // Verifica se houve erro 429 DURANTE esta tentativa
      if (rateLimitState.errorCount > errorCountBefore) {
        // Houve novo erro 429!
        automationState.failedPrompts[i] = {
          reason: "RATE_LIMIT_429",
          text: promptText,
          timestamp: Date.now()
        };
        log(`⚠️ [${promptNumber}] Rate limited (429) - will retry later`, "warning");
        
        // Espera o cooldown antes de continuar
        const cooldown = shouldWaitForRateLimit();
        if (cooldown > 0) {
          log(`⏸️ Cooling down for ${Math.ceil(cooldown/1000)}s...`, "warning");
          await wait(cooldown);
        }
      }

      // Marca como enviado
      sentPrompts.add(promptText);
      automationState.stats.sent++;
      automationState.currentIndex = i;
      updateProgress();
      
      // ===== REGISTRA PROMPT PARA MAPEAMENTO EM TEMPO REAL =====
      registerSentPrompt(i, promptText);

      log(`✅ [${promptNumber}/${automationState.stats.total}] Sent!`, "success");

      // ===== SALVA BACKUP PERIÓDICO (a cada 10 prompts ou no último) =====
      if (automationState.stats.sent % 10 === 0 || i === automationState.prompts.length - 1) {
        await savePersistentBackup();
        log(`💾 Backup saved (${automationState.stats.sent}/${automationState.stats.total} prompts)`, "info");
      }

      // Aplica delay between prompts (exceto no último) — com jitter (anti-bot)
    if (i < automationState.prompts.length - 1) {
      const avgMs = Math.max(0, (Number(configuredDelay) || 0) * 1000);
      const jitterMs = getDelayJitterMs(automationState.settings, avgMs);
      await wait(jitteredDelayMs(avgMs, jitterMs));
    }
    } catch (e) {
      if (e.message === "STOPPED") throw e;
      
      // Registra a falha com detalhes
      automationState.failedPrompts[i] = {
        reason: "SEND_ERROR",
        error: e.message,
        text: promptText,
        timestamp: Date.now()
      };
      
      automationState.stats.failed++;
      updateProgress();
      log(`❌ Error in prompt ${promptNumber}: ${e.message}`, "error");
      
      // Salva backup após falha também
      await savePersistentBackup();
      
      // continua para o próximo após pequeno delay
      await wait(1000);
    }
  }

  // ===== SALVA BACKUP FINAL APÓS ENVIAR TODOS =====
  await savePersistentBackup();
  log(`💾 Final backup saved after sending all prompts`, "info");

  log("━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━", "success");
  log(`✅ SENDING COMPLETE: ${automationState.stats.sent} prompts sent`, "success");
  
  const failedCount = Object.keys(automationState.failedPrompts || {}).length;
  if (failedCount > 0) {
    log(`⚠️ ${failedCount} prompt(s) had issues during sending`, "warning");
  }
  
  log("━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━", "success");
}

async function phase2_CaptureVideos() {
  automationState.phase = "waiting";
  updateProgress();

  log("━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━", "info");
  log("⏳ PHASE 2: Capturing ready videos (smart scroll)", "info");
  log("━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━", "info");

  const scrollContainer = document.querySelector(".sc-c884da2c-6");
  const captured = new Set(automationState.capturedUrls || []);

  // fallback se container não existir
  if (!scrollContainer) {
    log("⚠️ Virtualized container not found. Using fallback.", "warning");

    const maxWaitMs = 45 * 60 * 1000;
    const started = Date.now();

    while (automationState.isRunning && Date.now() - started < maxWaitMs) {
      const vids = document.querySelectorAll('video[src*="storage.googleapis.com"], video[src*="trpc/media"]');
      vids.forEach(v => {
        const url = v.src || v.currentSrc;
        if (url) captured.add(url);
      });

      automationState.capturedUrls = Array.from(captured);
      automationState.stats.ready = captured.size;
      updateProgress();

      if (captured.size >= automationState.stats.sent) break;
      await waitInterruptible(15000);
    }

    return;
  }

  // scroll virtualizado
  scrollContainer.scrollTop = 0;
  await wait(800);

  let lastCount = captured.size;
  let stuck = 0;
  let scrollPos = 0;
  const step = 520;
  const maxScrolls = 320;

  for (let k = 0; k < maxScrolls && stuck < 10 && automationState.isRunning; k++) {
    const vids = document.querySelectorAll("video");
    vids.forEach(v => {
      const url = v.src || v.currentSrc;
      if (url && url.includes("storage.googleapis.com")) captured.add(url);
    });

    const count = captured.size;
    if (count > lastCount) {
      lastCount = count;
      stuck = 0;
      log(`🎉 ${count} videos captured`, "success");
    } else {
      stuck++;
    }

    automationState.capturedUrls = Array.from(captured);
    automationState.stats.ready = captured.size;
    updateProgress();

    scrollPos += step;
    scrollContainer.scrollTop = scrollPos;
    await waitInterruptible(700);

    const atBottom =
      scrollContainer.scrollTop + scrollContainer.offsetHeight >= scrollContainer.scrollHeight - 10;

    if (atBottom) {
      await waitInterruptible(900);
      if (stuck >= 6) break;
      scrollContainer.scrollTop = scrollContainer.scrollHeight;
      await waitInterruptible(900);
    }
  }

  automationState.capturedUrls = Array.from(captured);
  automationState.stats.ready = captured.size;
  updateProgress();

  log("━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━", "success");
  log(`✅ PHASE 2 COMPLETE: ${captured.size} videos ready`, "success");
  if (captured.size < automationState.stats.sent) {
    log(`⚠️ ${automationState.stats.sent - captured.size} videos did not appear (failures/limit)`, "warning");
  }
  log("━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━", "success");
}

// ===================================================================
// Download
// ===================================================================

// ===== Helpers: map media URLs to prompt indices (keeps gaps) =====
function ff_normText(s) {
  return String(s || "")
    .toLowerCase()
    .replace(/\s+/g, " ")
    .trim();
}

function ff_extractPromptFromMixedText(raw) {
  const text = String(raw || "");
  if (!text) return "";

  const lines = text
    .split("\n")
    .map(l => String(l || "").trim())
    .filter(Boolean);

  const low = lines.map(l => l.toLowerCase());

  // UI elements to ignore
  const UI_JUNK = new Set([
    "transition_push", "adicionar ao cenário", "edit", "editar", "mais opções", "play_arrow",
    "content_copy", "copiar", "download", "baixar", "flip_camera_android", "virar cartão",
    "favorite", "adicionar aos favoritos", "more_vert", "fullscreen", "tela cheia",
    "prompt_suggestion", "incluir no comando", "is_fav", "add to scene", "copy", 
    "more options", "flip card", "loading", "carregando", "generating", "gerando"
  ]);

  // ===== ESTRATÉGIA 1: Para VÍDEOS - procura linha APÓS "entrada do comando" (PT-BR) =====
  let start = low.findIndex(l => l === "entrada do comando");
  if (start >= 0 && start + 1 < lines.length) {
    // Pega a PRÓXIMA linha que não seja UI
    for (let i = start + 1; i < lines.length; i++) {
      const line = lines[i];
      const ll = line.toLowerCase();
      
      // Ignora se for UI ou muito curto
      if (UI_JUNK.has(ll)) continue;
      if (/^\d{1,2}:\d{2}$/.test(ll)) continue; // Timestamp
      if (ll.length <= 1) continue;
      
      // Encontrou o prompt!
      return line;
    }
  }

  // ===== ESTRATÉGIA 2: Para VÍDEOS em inglês - procura "prompt input" ou "command input" =====
  start = low.findIndex(l => l === "prompt input" || l === "command input");
  if (start >= 0 && start + 1 < lines.length) {
    for (let i = start + 1; i < lines.length; i++) {
      const line = lines[i];
      const ll = line.toLowerCase();
      
      if (UI_JUNK.has(ll)) continue;
      if (/^\d{1,2}:\d{2}$/.test(ll)) continue;
      if (ll.length <= 1) continue;
      
      return line;
    }
  }

  // ===== ESTRATÉGIA 3: Procura a linha mais longa que não seja UI =====
  let bestLine = "";
  let bestLength = 0;
  
  for (const line of lines) {
    const ll = line.toLowerCase();
    
    // Pula linhas que são lixo da interface
    if (UI_JUNK.has(ll)) continue;
    if (ll.length <= 5) continue;
    if (/^\d{1,2}\s+de\s+\w+\.\s+de\s+\d{4}$/.test(ll)) continue; // Data PT
    if (/^\w+\s+\d{1,2},\s+\d{4}$/.test(ll)) continue; // Data EN
    if (/^\d{1,2}:\d{2}$/.test(ll)) continue; // Hora/duração
    if (/^\d+\s*(s|sec|seconds|segundos)?\s*$/.test(ll)) continue; // Duração
    
    // Procura linha que parece prompt (começa com letra/número)
    if (line.length > bestLength && /^[a-zA-Z0-9"']/.test(line)) {
      bestLine = line;
      bestLength = line.length;
    }
  }
  
  if (bestLine && bestLength > 2) {
    return bestLine;
  }
  
  return "";
}


function ff_buildPromptIndexMap(prompts) {
  const map = new Map(); // normText -> [idxs]
  for (let i = 0; i < prompts.length; i++) {
    const norm = ff_normText(prompts[i]);
    if (!map.has(norm)) map.set(norm, []);
    map.get(norm).push(i); // 0-based
  }
  return map;
}

function ff_takeNextIndexForPrompt(promptNorm, promptMap, usedSet) {
  if (!promptNorm) return -1;
  const arr = promptMap.get(promptNorm);
  if (!arr || !arr.length) return -1;
  for (const idx of arr) {
    if (!usedSet.has(idx)) return idx;
  }
  return -1;
}

function ff_findCopyButtonInCard(card) {
  if (!card) return null;
  const btns = Array.from(card.querySelectorAll("button"));
  let b = btns.find(x => /copiar/i.test(x.innerText || ""));
  if (b) return b;
  b = btns.find(x => /content_copy/i.test(x.innerText || ""));
  if (b) return b;
  b = btns.find(x => /copiar/i.test(x.getAttribute("aria-label") || ""));
  return b || null;
}

async function ff_getFullPromptFromCard(card) {
  if (!card) return "";
  const vis = ff_extractPromptFromMixedText(card.innerText || "");
  if (vis && vis.length >= 60) return vis;

  const btn = ff_findCopyButtonInCard(card);
  if (!btn) return vis || "";

  const beforeTs = FF_LAST_CLIP.ts;
  try { btn.click(); } catch {}
  const clip = await ff_waitForClipboardUpdate(beforeTs, 1800);
  const fromClip = ff_extractPromptFromMixedText(clip);
  return fromClip || vis || "";
}



function ff_buildPromptKeys(prompts) {
  const arr = Array.isArray(prompts) ? prompts : [];
  // Prefixo relativamente longo para reduzir colisões, mas barato
  return arr.map((p) => ff_normText(p).slice(0, 140));
}

function ff_pickBestPromptIndex(cardTextNorm, promptKeys, usedIdxSet) {
  if (!cardTextNorm) return -1;

  // match por "contains" do prefixo
  for (let i = 0; i < promptKeys.length; i++) {
    if (usedIdxSet && usedIdxSet.has(i)) continue;
    const key = promptKeys[i];
    if (key && cardTextNorm.includes(key)) return i;
  }

  // fallback: procura por maior overlap (bem simples)
  let bestIdx = -1;
  let bestScore = 0;
  for (let i = 0; i < promptKeys.length; i++) {
    if (usedIdxSet && usedIdxSet.has(i)) continue;
    const key = promptKeys[i];
    if (!key) continue;
    // score: tamanho do prefixo que aparece em cardText (por partes)
    const parts = key.split(" ").filter(Boolean);
    let score = 0;
    for (const w of parts) {
      if (w.length >= 6 && cardTextNorm.includes(w)) score += w.length;
    }
    if (score > bestScore) {
      bestScore = score;
      bestIdx = i;
    }
  }
  return bestScore >= 18 ? bestIdx : -1;
}

function ff_findCardTextForEl(el) {
  // Sobe alguns níveis tentando achar um "card" com texto útil
  let node = el;
  for (let i = 0; i < 10 && node; i++) {
    try {
      const t = (node.innerText || "").trim();
      if (t && t.length >= 30) return t;
    } catch {}
    node = node.parentElement;
  }
  return "";
}

async function ff_buildMediaMapFromDOM(kind /* "video" | "image" */) {
  const prompts = automationState.prompts || [];
  if (!Array.isArray(prompts) || prompts.length === 0) return { map: null, found: 0 };

  const map = new Array(prompts.length).fill(null);
  const usedIdx = new Set();
  const promptMap = ff_buildPromptIndexMap(prompts);

  let cards = [];
  
  if (kind === "image") {
    // Para IMAGENS: coletar DURANTE o scroll (a página descarrega imagens fora da viewport)
    const scrollContainer = document.querySelector(".sc-c884da2c-6") || document.documentElement;
    
    const seenUrls = new Set();
    const collectedCards = [];
    
    // Função para coletar imagens visíveis agora
    const collectVisibleImages = () => {
      const imgs = document.querySelectorAll('img[src*="storage.googleapis.com"], img[src*="trpc/media"], img[src*="/asb/"], img[src*="flow-content.google"]');
      imgs.forEach(img => {
        const src = img.currentSrc || img.src || "";
        if (!src) return;
        
        // Remove query params para evitar duplicatas
        const urlKey = src.split("?")[0];
        if (seenUrls.has(urlKey)) return;
        
        // Verifica se é imagem grande (não thumbnail)
        const r = img.getBoundingClientRect();
        if (r.width < 100 || r.height < 100) return;
        
        seenUrls.add(urlKey);
        
        // Para IMAGENS: o prompt está em um botão específico
        // Procura o card container
        let card = img.closest('.sc-6349d8ef-0') || img.closest('[class*="sc-6349d8ef"]');
        if (!card) {
          let el = img;
          for (let j = 0; j < 6; j++) {
            el = el.parentElement;
            if (el?.className?.includes('sc-6349d8ef-0')) {
              card = el;
              break;
            }
          }
        }
        
        let promptText = "";
        
        if (card) {
          // O prompt está em um dos botões - procura botão que NÃO seja da interface
          const UI_BUTTON_TEXTS = new Set([
            "prompt_suggestion", "incluir no comando", "favorite", "adicionar aos favoritos",
            "download", "baixar", "more_vert", "mais opções", "wrap_text", "reutilizar comando",
            "content_copy", "copiar", "edit", "editar", "delete", "excluir"
          ]);
          
          const btns = card.querySelectorAll('button');
          for (const btn of btns) {
            const btnText = (btn.innerText || "").trim();
            const btnTextLower = btnText.toLowerCase();
            
            // Pula botões da interface
            let isUI = false;
            for (const uiText of UI_BUTTON_TEXTS) {
              if (btnTextLower.includes(uiText) || btnTextLower === uiText) {
                isUI = true;
                break;
              }
            }
            
            // Se não é botão de UI e tem texto razoável, é o prompt!
            if (!isUI && btnText.length >= 3 && btnText.length < 1000) {
              // Remove quebras de linha extras
              promptText = btnText.replace(/\n+/g, ' ').trim();
              break;
            }
          }
        }
        
        // Fallback: tenta extrair do innerText do card
        if (!promptText && card) {
          promptText = ff_extractPromptFromMixedText(card.innerText || "");
        }
        
        if (promptText) {
          // Guarda posição Y absoluta
          const rect = img.getBoundingClientRect();
          const yAbsolute = rect.top + scrollContainer.scrollTop;
          
          collectedCards.push({ 
            imgUrl: src,
            yPos: yAbsolute,
            promptText: promptText
          });
        }
      });
    };
    
    // Começa do topo
    scrollContainer.scrollTop = 0;
    await new Promise(r => setTimeout(r, 800));
    collectVisibleImages();
    
    
    // Scroll incremental coletando em cada posição
    let scrollPos = 0;
    let stuck = 0;
    let lastCount = collectedCards.length;
    const maxIterations = 5000; // Increased to 5000 to support thousands of items
    const stuckThreshold = 15; // Aumentado de 10 para 15
    const scrollStep = 350; // Diminuído de 400 para 350
    const scrollDelay = 400; // Aumentado de 300 para 400
    
    for (let i = 0; i < maxIterations && stuck < stuckThreshold; i++) {
      scrollPos += scrollStep;
      scrollContainer.scrollTop = scrollPos;
      await new Promise(r => setTimeout(r, scrollDelay));
      collectVisibleImages();
      
      if (collectedCards.length > lastCount) {
        // Log a cada 10 imagens
        if (collectedCards.length % 10 === 0 || collectedCards.length - lastCount >= 5) {
        }
        lastCount = collectedCards.length;
        stuck = 0;
      } else {
        stuck++;
      }
      
      // Verifica se chegou ao final
      const atBottom = scrollContainer.scrollTop + scrollContainer.clientHeight >= scrollContainer.scrollHeight - 50;
      if (atBottom) {
        // Espera mais tempo no final
        await new Promise(r => setTimeout(r, 1000));
        collectVisibleImages();
        
        // Scroll forçado até o final absoluto
        scrollContainer.scrollTop = scrollContainer.scrollHeight;
        await new Promise(r => setTimeout(r, 800));
        collectVisibleImages();
        
        if (collectedCards.length > lastCount) {
          lastCount = collectedCards.length;
          stuck = 0;
        } else {
          stuck += 2;
        }
        
        if (stuck >= stuckThreshold - 2) break;
      }
      
      // Log a cada 50 iterações
      if (i > 0 && i % 50 === 0) {
      }
    }
    
    // Volta ao topo
    scrollContainer.scrollTop = 0;
    await new Promise(r => setTimeout(r, 300));
    
    
    // Ordena por posição Y: maior Y = mais antigo (bottom da página)
    collectedCards.sort((a, b) => b.yPos - a.yPos);
    
    
    // Debug: mostrar o que foi coletado vs o que temos
    if (collectedCards.length > 0) {
    }
    if (prompts.length > 0) {
    }
    
    // Processar cards de imagem
    for (const cardInfo of collectedCards) {
      try {
        const prompt = cardInfo.promptText;
        const pNorm = ff_normText(prompt);
        const url = cardInfo.imgUrl;
        
        if (!url || !pNorm) {
          continue;
        }
        
        // Debug: mostrar comparação
        
        const idx = ff_takeNextIndexForPrompt(pNorm, promptMap, usedIdx);
        if (idx >= 0 && !map[idx]) {
          map[idx] = url;
          usedIdx.add(idx);
        } else {
          // Tentar match parcial (primeiros 80 chars)
          const pNormShort = pNorm.substring(0, 80);
          let foundPartial = false;
          for (const [key, indices] of promptMap.entries()) {
            if (key.substring(0, 80) === pNormShort) {
              for (const i of indices) {
                if (!usedIdx.has(i) && !map[i]) {
                  map[i] = url;
                  usedIdx.add(i);
                  foundPartial = true;
                  break;
                }
              }
              if (foundPartial) break;
            }
          }
          if (!foundPartial) {
          }
        }
      } catch (e) {
      }
    }
    
  } else {
    // Para VÍDEOS: coletar DURANTE o scroll (a página descarrega vídeos fora da viewport)
    const scrollContainer = document.querySelector(".sc-c884da2c-6") || document.documentElement;
    
    const seenUrls = new Set();
    const collectedVideos = []; // { url, yPos, promptText }
    
    // Função para coletar vídeos visíveis agora
    const collectVisibleVideos = () => {
      const videos = document.querySelectorAll("video");
      videos.forEach(video => {
        const src = video.currentSrc || video.src || "";
        if (!src || !src.startsWith("http")) return;
        
        // Remove query params para evitar duplicatas
        const urlKey = src.split("?")[0];
        if (seenUrls.has(urlKey)) return;
        
        // Verifica se é vídeo válido (não muito pequeno)
        const r = video.getBoundingClientRect();
        if (r.width < 50 || r.height < 50) return;
        
        seenUrls.add(urlKey);
        
        // Procura o card container para extrair o prompt
        let card = video.closest("div.sc-bb963e09-1") || video.closest("div[class*='sc-bb963e09']");
        if (!card) {
          let el = video;
          for (let j = 0; j < 8; j++) {
            el = el.parentElement;
            if (!el) break;
            const cls = el.className || "";
            if (cls.includes("sc-bb963e09")) {
              card = el;
              break;
            }
          }
        }
        
        // Fallback: procura card mais genérico se não encontrou
        if (!card) {
          let el = video;
          for (let j = 0; j < 10; j++) {
            el = el.parentElement;
            if (!el) break;
            // Procura elemento que contenha "entrada do comando" ou texto longo
            const innerText = el.innerText || "";
            if (innerText.toLowerCase().includes("entrada do comando") || innerText.toLowerCase().includes("prompt input")) {
              card = el;
              break;
            }
          }
        }
        
        let promptText = "";
        
        if (card) {
          // ===== ESTRATÉGIA 1 (PRINCIPAL): Busca diretamente no elemento do prompt =====
          // O prompt está em: div.sc-e6a99d5c-3 (irmão do h4 "Entrada do comando")
          const promptElement = card.querySelector('div.sc-e6a99d5c-3') || 
                                card.querySelector('[class*="sc-e6a99d5c-3"]') ||
                                card.querySelector('div.sc-e6a99d5c-2 > div');
          if (promptElement) {
            promptText = (promptElement.innerText || promptElement.textContent || "").trim();
            if (promptText) {
            }
          }
          
          // ===== ESTRATÉGIA 2: Busca pelo h4 "Entrada do comando" e pega o próximo elemento =====
          if (!promptText) {
            const h4Elements = card.querySelectorAll('h4');
            for (const h4 of h4Elements) {
              const h4Text = (h4.innerText || "").toLowerCase();
              if (h4Text.includes("entrada do comando") || h4Text.includes("prompt input") || h4Text.includes("command input")) {
                // O prompt está no elemento irmão ou filho próximo
                const parent = h4.parentElement;
                if (parent) {
                  // Procura div que contenha o texto do prompt (não o h4)
                  const siblings = parent.querySelectorAll('div');
                  for (const sib of siblings) {
                    const sibText = (sib.innerText || "").trim();
                    // Ignora se for muito curto ou se contiver texto de UI
                    if (sibText.length >= 2 && 
                        !sibText.toLowerCase().includes("entrada do comando") &&
                        !sibText.toLowerCase().includes("content_copy") &&
                        !sibText.toLowerCase().includes("copiar")) {
                      promptText = sibText;
                      break;
                    }
                  }
                }
                if (promptText) break;
              }
            }
          }
          
          // ===== ESTRATÉGIA 3: Procura em botões com texto longo =====
          if (!promptText || promptText.length < 3) {
            const UI_BUTTON_TEXTS = new Set([
              "prompt_suggestion", "incluir no comando", "favorite", "adicionar aos favoritos",
              "download", "baixar", "more_vert", "mais opções", "wrap_text", "reutilizar comando",
              "content_copy", "copiar", "edit", "editar", "delete", "excluir", "play_arrow",
              "transition_push", "adicionar ao cenário", "flip_camera_android", "virar cartão",
              "entrada do comando", "prompt input", "add to scene", "copy", "more options",
              "fullscreen", "tela cheia", "is_fav"
            ]);
            
            const btns = card.querySelectorAll('button');
            for (const btn of btns) {
              const btnText = (btn.innerText || "").trim();
              const btnTextLower = btnText.toLowerCase();
              
              // Pula botões da interface
              let isUI = false;
              for (const uiText of UI_BUTTON_TEXTS) {
                if (btnTextLower.includes(uiText) || btnTextLower === uiText) {
                  isUI = true;
                  break;
                }
              }
              
              // Se não é botão de UI e tem texto razoável
              if (!isUI && btnText.length >= 3 && btnText.length < 2000) {
                const cleanText = btnText.replace(/\n+/g, ' ').trim();
                if (cleanText.length > (promptText?.length || 0)) {
                  promptText = cleanText;
                }
              }
            }
          }
          
          // ===== ESTRATÉGIA 4: Fallback - extrai do innerText completo =====
          if (!promptText || promptText.length < 3) {
            promptText = ff_extractPromptFromMixedText(card.innerText || "");
            if (promptText) {
            }
          }
        }
        
        // Log de debug se não encontrou prompt
        if (!promptText) {
        }
        
        // Guarda posição Y absoluta
        const rect = video.getBoundingClientRect();
        const yAbsolute = rect.top + scrollContainer.scrollTop;
        
        collectedVideos.push({
          url: src,
          yPos: yAbsolute,
          promptText: promptText,
          card: card // Guarda referência ao card para uso posterior se necessário
        });
      });
    };
    
    // Começa do topo
    scrollContainer.scrollTop = 0;
    await new Promise(r => setTimeout(r, 800));
    collectVisibleVideos();
    
    // Scroll incremental coletando em cada posição
    // CONFIGURAÇÕES MAIS AGRESSIVAS para páginas com muitos vídeos
    let scrollPos = 0;
    let stuck = 0;
    let lastCount = collectedVideos.length;
    const maxIterations = 5000; // Increased to 5000 to support thousands of videos
    const stuckThreshold = 15; // Aumentado de 10 para 15
    const scrollStep = 350; // Diminuído de 400 para 350 (mais preciso)
    const scrollDelay = 400; // Aumentado de 350 para 400 (mais tempo para carregar)
    
    log(`📜 Scanning page for videos (max ${maxIterations} iterations)...`, "info");
    
    for (let i = 0; i < maxIterations && stuck < stuckThreshold; i++) {
      scrollPos += scrollStep;
      scrollContainer.scrollTop = scrollPos;
      await new Promise(r => setTimeout(r, scrollDelay));
      collectVisibleVideos();
      
      if (collectedVideos.length > lastCount) {
        // Encontrou novos vídeos - log a cada 10 vídeos
        if (collectedVideos.length % 10 === 0 || collectedVideos.length - lastCount >= 5) {
          log(`📹 Collected ${collectedVideos.length} videos so far... (iteration ${i})`, "info");
        }
        lastCount = collectedVideos.length;
        stuck = 0;
      } else {
        stuck++;
      }
      
      // Verifica se chegou ao final
      const atBottom = scrollContainer.scrollTop + scrollContainer.clientHeight >= scrollContainer.scrollHeight - 50;
      if (atBottom) {
        // Espera mais tempo no final para garantir que carregou tudo
        await new Promise(r => setTimeout(r, 1000));
        collectVisibleVideos();
        
        // Se ainda não encontrou novos, tenta scroll até o final absoluto
        scrollContainer.scrollTop = scrollContainer.scrollHeight;
        await new Promise(r => setTimeout(r, 800));
        collectVisibleVideos();
        
        if (collectedVideos.length > lastCount) {
          lastCount = collectedVideos.length;
          stuck = 0;
          log(`📹 Found more at bottom: ${collectedVideos.length} videos`, "info");
        } else {
          stuck += 2; // Conta como 2 stuck no final
        }
        
        if (stuck >= stuckThreshold - 2) {
          log(`🏁 Reached end of page after ${i} iterations`, "info");
          break;
        }
      }
      
      // Log de progresso a cada 50 iterações
      if (i > 0 && i % 50 === 0) {
        log(`📜 Scroll progress: iteration ${i}/${maxIterations}, found ${collectedVideos.length} videos`, "info");
      }
    }
    
    // Volta ao topo
    scrollContainer.scrollTop = 0;
    await new Promise(r => setTimeout(r, 300));
    
    
    // Ordena por posição Y: maior Y = mais antigo (bottom da página)
    collectedVideos.sort((a, b) => b.yPos - a.yPos);
    
    
    // Processar vídeos coletados
    for (const videoInfo of collectedVideos) {
      try {
        const prompt = videoInfo.promptText;
        const pNorm = ff_normText(prompt);
        const url = videoInfo.url;
        
        if (!url) continue;
        
        let mapped = false;
        
        if (pNorm) {
          // Debug: mostrar o que está tentando mapear
          
          const idx = ff_takeNextIndexForPrompt(pNorm, promptMap, usedIdx);
          if (idx >= 0 && !map[idx]) {
            map[idx] = url;
            usedIdx.add(idx);
            mapped = true;
          } else {
            // Tentar match parcial (primeiros 80 chars) - IGUAL ÀS IMAGENS
            const pNormShort = pNorm.substring(0, 80);
            for (const [key, indices] of promptMap.entries()) {
              if (key.substring(0, 80) === pNormShort) {
                for (const i of indices) {
                  if (!usedIdx.has(i) && !map[i]) {
                    map[i] = url;
                    usedIdx.add(i);
                    mapped = true;
                    break;
                  }
                }
                if (mapped) break;
              }
            }
            
            // Se ainda não mapeou, tenta match por palavras-chave
            // No modo RETRY, exigimos match mais rigoroso (70%) para evitar pegar vídeos errados
            if (!mapped) {
              const hasCustomNumbering = Object.keys(automationState.promptNumberMap || {}).length > 0;
              const minMatchPercent = hasCustomNumbering ? 0.70 : 0.50; // 70% no retry, 50% normal
              
              const words = pNorm.split(' ').filter(w => w.length >= 5);
              if (words.length >= 3) {
                let bestMatch = null;
                let bestMatchCount = 0;
                let bestMatchKey = "";
                
                for (const [key, indices] of promptMap.entries()) {
                  let matchCount = 0;
                  const testWords = words.slice(0, 8); // Primeiras 8 palavras longas
                  for (const word of testWords) {
                    if (key.includes(word)) matchCount++;
                  }
                  
                  const matchPercent = matchCount / testWords.length;
                  
                  // Guarda o melhor match
                  if (matchPercent >= minMatchPercent && matchCount > bestMatchCount) {
                    for (const i of indices) {
                      if (!usedIdx.has(i) && !map[i]) {
                        bestMatch = { index: i, url };
                        bestMatchCount = matchCount;
                        bestMatchKey = key.substring(0, 50);
                        break;
                      }
                    }
                  }
                }
                
                // Só aplica o match se encontrou algo bom
                if (bestMatch && bestMatchCount >= 4) { // Pelo menos 4 palavras em comum
                  map[bestMatch.index] = bestMatch.url;
                  usedIdx.add(bestMatch.index);
                  const percent = Math.round((bestMatchCount / words.slice(0, 8).length) * 100);
                  mapped = true;
                } else if (bestMatchCount > 0) {
                }
              }
            }
            
            if (!mapped) {
            }
          }
        }
        
        // FALLBACK por ordem - SÓ se não estamos em modo retry (hasCustomNumbering)
        // No modo retry, é melhor não baixar nada do que baixar o vídeo errado
        if (!mapped && !map.includes(url)) {
          const hasCustomNumbering = Object.keys(automationState.promptNumberMap || {}).length > 0;
          if (!hasCustomNumbering) {
            // Procura primeiro slot vazio
            for (let i = 0; i < map.length; i++) {
              if (!map[i] && !usedIdx.has(i)) {
                map[i] = url;
                usedIdx.add(i);
                break;
              }
            }
          } else {
          }
        }
      } catch (e) {
      }
    }
  }

  const found = map.filter(Boolean).length;
  return { map, found };
}



// Função para escanear a página com scroll (RECUPERAÇÃO - só quando perdeu URLs)
async function scanPageForVideos(kind = "video") {
  // kind: "video" or "image"
  ff_injectPageHook(); // Re-inject hook to ensure it's active

  log("━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━", "warning");
  log("🔄 RECOVERY MODE: Scanning page with scroll...", "warning");
  log("━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━", "warning");

  const prompts = automationState.prompts || [];
  const hasPrompts = Array.isArray(prompts) && prompts.length > 0;

  const map = hasPrompts ? new Array(prompts.length).fill(null) : null;
  const usedIdx = hasPrompts ? new Set() : null;
  const promptMap = hasPrompts ? ff_buildPromptIndexMap(prompts) : null;

  const collectedUrls = [];
  const seenUrls = new Set();

  const pickMediaUrlFromCard = (card) => {
    if (!card) return "";
    if (kind === "video") {
      const v = card.querySelector("video");
      let u = (v && (v.currentSrc || v.src)) || "";
      if (!u) {
        const s = card.querySelector("source");
        u = (s && s.src) || "";
      }
      return String(u || "");
    }

    // Para imagens, múltiplas estratégias
    const imgs = Array.from(card.querySelectorAll("img"));
    
    // Estratégia 1: imagens do Google Storage
    let pick = imgs.find(im => {
      const u = String(im.currentSrc || im.src || "");
      if (!u) return false;
      return u.includes("storage.googleapis.com") || u.includes("lh3.googleusercontent.com");
    });
    
    // Estratégia 2: imagens grandes (não ícones)
    if (!pick) {
      pick = imgs.find(im => {
        const u = String(im.currentSrc || im.src || "");
        if (!u) return false;
        if (/\.svg(\?|#|$)/i.test(u)) return false;
        if (u.includes("/icons/")) return false;
        if (u.includes("flow.google.com/fx/icons")) return false;
        if (u.includes("googleusercontent.com/a/")) return false;
        if (im.naturalWidth && im.naturalWidth < 50) return false;
        if (im.naturalHeight && im.naturalHeight < 50) return false;
        return /\.(png|jpe?g|webp)(\?|#|$)/i.test(u) || u.includes("blob:");
      });
    }
    
    return pick ? String(pick.currentSrc || pick.src || "") : "";
  };

  const collectVisibleCards = async () => {
    let added = 0;
    
    // Tenta múltiplos seletores de cards
    const cardSelectors = [
      "div.sc-bb963e09-1.dCOJFs",
      "div[class*='sc-bb963e09']",
      "article",
      "[role='listitem']",
      "div[class*='card']"
    ];
    
    let cards = [];
    for (const sel of cardSelectors) {
      cards = Array.from(document.querySelectorAll(sel));
      if (cards.length > 0) break;
    }
    
    for (const card of cards) {
      try {
        const url = pickMediaUrlFromCard(card);
        if (!url) continue;

        if (!seenUrls.has(url)) {
          seenUrls.add(url);
          collectedUrls.push(url);
          added++;
        }

        if (hasPrompts && map) {
          // 1) tenta via texto do card
          let prompt = ff_extractPromptFromMixedText(card.innerText || "");
          let pNorm = ff_normText(prompt);

          // 2) se não bate, tenta via Copiar (clipboard hook)
          if (!pNorm || !promptMap.has(pNorm)) {
            prompt = await ff_getFullPromptFromCard(card);
            pNorm = ff_normText(prompt);
          }

          const idx = ff_takeNextIndexForPrompt(pNorm, promptMap, usedIdx);
          if (idx >= 0 && !map[idx]) {
            map[idx] = url;
            usedIdx.add(idx);
          }
        }
      } catch {}
    }
    return added;
  };

  log(`📜 Scrolling to capture all ${kind === "video" ? "videos" : "images"}...`, "warning");

  const scrollEl = ff_findBestScrollContainer(kind);
  try { log(`🧭 Scroll container: <${scrollEl.tagName || "?"}> ${(scrollEl.className || "").toString().slice(0,80)}`, "info"); } catch {}
  
  // CONFIGURAÇÕES MAIS AGRESSIVAS
  let stable = 0;
  let lastHeight = -1;
  let iterations = 0;
  const maxIterations = 600; // Limite de segurança
  const stableThreshold = 8; // Aumentado de 4 para 8

  try { scrollEl.scrollTop = 0; } catch {}
  await wait(500);

  while (stable < stableThreshold && iterations < maxIterations) {
    iterations++;
    if (!automationState.isRunning) break;

    await collectVisibleCards();

    const h = scrollEl.scrollHeight;
    const top = scrollEl.scrollTop;
    const view = scrollEl.clientHeight;

    if (top + view >= h - 10) {
      // Chegou ao final - espera mais tempo
      await wait(1200);
      
      // Tenta scroll forçado até o final absoluto
      scrollEl.scrollTop = scrollEl.scrollHeight;
      await wait(800);
      await collectVisibleCards();
      
      const h2 = scrollEl.scrollHeight;
      if (h2 === h && h === lastHeight) {
        stable++;
      } else {
        stable = 0;
      }
      lastHeight = h2;
      
      // Log de progresso
      if (stable === 1) {
        log(`🔍 Reached bottom, checking for more content... (${collectedUrls.length} found)`, "info");
      }
    } else {
      try { scrollEl.scrollTop = top + Math.floor(view * 0.85); } catch {}
      await wait(600);
      stable = 0;
      lastHeight = h;
    }
    
    // Log a cada 50 iterações
    if (iterations % 50 === 0) {
      log(`📜 Scan progress: iteration ${iterations}, found ${collectedUrls.length} ${kind === "video" ? "videos" : "images"}`, "info");
    }
  }
  
  // Volta ao topo
  try { scrollEl.scrollTop = 0; } catch {}
  await wait(300);

  log(`✅ Scan complete: ${collectedUrls.length} ${kind === "video" ? "videos" : "images"} found`, "success");

  const mappedCount = map ? map.filter(Boolean).length : 0;
  if (map) log(`✅ Mapped ${mappedCount}/${map.length} to prompt order (gaps preserved)`, mappedCount ? "success" : "warning");

  return { urls: collectedUrls, map, found: mappedCount, mappedCount };
}

async function downloadAllVideos(overrideFolderName) {


  automationState.phase = "downloading";
  automationState.isRunning = true;
  automationState.statusTitle = "Baixando…";
  automationState.statusDetail = "Download iniciado.";
  updateProgress();

  let videoUrls = automationState.capturedUrls || [];
  
  // ===== TENTA RECUPERAR DO BACKUP PERSISTENTE PRIMEIRO =====
  // Isso é importante caso a página tenha sido atualizada
  try {
    const backup = await loadPersistentBackup();
    if (backup && backup.prompts?.length > 0) {
      // Se não temos prompts na memória, recupera do backup
      if (!automationState.prompts?.length) {
        automationState.prompts = backup.prompts;
        log(`🔄 Recovered ${backup.prompts.length} prompts from persistent backup`, "success");
      }
      // Recupera outras informações do backup
      if (!automationState.promptNumberMap || Object.keys(automationState.promptNumberMap).length === 0) {
        automationState.promptNumberMap = backup.promptNumberMap || {};
      }
      // ===== RECUPERA MAPEAMENTO EM TEMPO REAL DO BACKUP =====
      if (backup.promptUrlMap && Object.keys(backup.promptUrlMap).length > 0) {
        if (!automationState.promptUrlMap || Object.keys(automationState.promptUrlMap).length === 0) {
          automationState.promptUrlMap = backup.promptUrlMap;
          log(`🔄 Recovered ${Object.keys(backup.promptUrlMap).length} URLs from real-time mapping backup`, "success");
        }
      }
      if (backup.settings && !automationState.settings?.folderName) {
        automationState.settings = { ...automationState.settings, ...backup.settings };
      }
      if (backup.failedPrompts) {
        automationState.failedPrompts = { ...automationState.failedPrompts, ...backup.failedPrompts };
      }
      // Mostra info do backup
      const backupAge = Date.now() - (backup.savedAt || 0);
      const backupAgeMinutes = Math.round(backupAge / 60000);
      log(`💾 Backup info: ${backup.totalPrompts} prompts, saved ${backupAgeMinutes} min ago`, "info");
    }
  } catch (e) {
  }
  
  // Load latest settings from session (so folder changes in popup apply even after sending prompts)
  try {
    const session = await loadSession();
    if (session?.settings) {
      automationState.settings = session.settings;
    }
    // Recupera informações de falhas da sessão
    if (session?.failedPrompts) {
      automationState.failedPrompts = { ...automationState.failedPrompts, ...session.failedPrompts };
    }
    if (session?.prompts && !automationState.prompts?.length) {
      automationState.prompts = session.prompts;
    }
    // Recupera promptUrlMap da sessão
    if (session?.promptUrlMap && Object.keys(session.promptUrlMap).length > 0) {
      if (!automationState.promptUrlMap || Object.keys(automationState.promptUrlMap).length === 0) {
        automationState.promptUrlMap = session.promptUrlMap;
      }
    }
  } catch {}

  // Folder name: popup override > session/settings > default
  let folderName = (overrideFolderName || automationState.settings?.folderName || automationState.settings?.downloadFolder || "flow-videos");
  let runId = automationState.runId || null;

  // ===== PRIORIDADE -1: USAR MAPEAMENTO EM TEMPO REAL (MAIS CONFIÁVEL) =====
  // Se temos um promptUrlMap capturado durante o envio, usamos ele diretamente
  let downloadPlan = null;
  
  const realTimeMap = automationState.promptUrlMap || {};
  const realTimeCount = Object.keys(realTimeMap).length;
  
  if (realTimeCount > 0) {
    log(`🎯 Found ${realTimeCount} URLs from real-time mapping`, "success");
    
    // Monta o downloadPlan a partir do mapeamento em tempo real
    const prompts = automationState.prompts || [];
    downloadPlan = [];
    
    for (let i = 0; i < prompts.length; i++) {
      const url = realTimeMap[i] || realTimeMap[String(i)] || null;
      downloadPlan.push({ promptIndex: i, url });
    }
    
    const mappedCount = downloadPlan.filter(p => p.url).length;
    log(`✅ Real-time mapping: ${mappedCount}/${prompts.length} videos ready`, "success");
    
    // Se conseguimos mapear pelo menos 50% dos prompts, usa o real-time map
    if (mappedCount >= prompts.length * 0.5 || mappedCount > 0) {
      // Para o scan periódico já que vamos baixar
      stopPeriodicScan();
    }
  }

  // PRIORIDADE 0: tentar mapear direto do DOM (sem scroll) para manter a ordem dos prompts e preservar "gaps"
  // Isso permite que "prompt11" fique faltando quando a geração do prompt 11 falhar.
  // SÓ EXECUTA SE NÃO TEMOS MAPEAMENTO EM TEMPO REAL
  if (!downloadPlan || !downloadPlan.some(p => p && p.url)) {
    try {
      const mapped = await ff_buildMediaMapFromDOM("video");
      if (mapped && mapped.map && mapped.found > 0) {
        downloadPlan = mapped.map.map((url, i) => ({ promptIndex: i, url: url || null }));
        log(`✅ Mapped ${mapped.found}/${downloadPlan.length} videos to prompt order (gaps preserved)`, "success");
      }
    } catch {}
  }
  folderName = String(folderName || "").trim() || "flow-videos";
  // Sanitização: mantém subpastas via "/" mas bloqueia path traversal e caracteres inválidos
  folderName = folderName.replace(/[\\:]/g, "_");
  folderName = folderName.split("/").filter(seg => seg && seg !== "." && seg !== "..").join("/");
  // Salva diretamente na pasta definida pelo usuário (sem subpasta de runId)
  const effectiveFolder = folderName;

  // Persist immediately so downloads reflect this choice
  automationState.settings = automationState.settings || {};
  automationState.settings.folderName = folderName;
  try { await saveSession(); } catch {}
  let isRecoveryMode = false;
  
  // PRIORIDADE 1: URLs na memória (automação acabou de rodar)
  if (videoUrls.length) {
    log(`✅ Using URLs from current session (order preserved)`, "success");
  }
  
  // PRIORIDADE 2: URLs salvas no storage (sessão anterior)
  if (!videoUrls.length && (!downloadPlan || !downloadPlan.some(p => p && p.url))) {
    log("🔍 Searching for saved URLs in storage...", "info");
    const session = await loadSession();
    if (session?.capturedUrls?.length) {
      videoUrls = session.capturedUrls;
      folderName = session.settings?.folderName || session.settings?.downloadFolder || folderName;
      log(`✅ Recovered URLs from storage (order preserved)`, "success");
      
      // Reidrata o automationState com os dados da sessão
      automationState.capturedUrls = videoUrls;
      automationState.settings = session.settings || automationState.settings;
      automationState.stats = session.stats || automationState.stats;
    }
  }
  
  // PRIORIDADE 3 (ÚLTIMO RECURSO): Scan da página com scroll
  // Só entra se NÃO tem downloadPlan E NÃO tem videoUrls
  if (!videoUrls.length && (!downloadPlan || !downloadPlan.some(p => p && p.url))) {
    isRecoveryMode = true;
    const scan = await scanPageForVideos();
    if (scan?.map && scan.found > 0) {
      downloadPlan = scan.map.map((url, i) => ({ promptIndex: i, url: url || null }));
      log(`✅ Mapped ${scan.found}/${downloadPlan.length} videos to prompt order (gaps preserved)`, "success");
    } else {
      videoUrls = scan?.urls || [];
    }
  }

  if ((!downloadPlan || !downloadPlan.some(p => p && p.url)) && !videoUrls.length) {
    log("❌ No video found for download!", "error");
    log("💡 Tip: Videos may have expired. Generate again.", "warning");
    automationState.phase = "idle";
    // v6.3.1 — solta o keepalive (chrome.power mantém a TELA acesa;
    // deixar ligado após o fim seria pior que o problema original).
    try { chrome.runtime.sendMessage({ action: "FF_BATCH_END" }).catch(() => {}); } catch {}
    automationState.isRunning = false;
    updateProgress();
    return;
  }

  // Obtém mapeamento de números (se for retry de prompts falhados)
  const promptNumberMap = automationState.promptNumberMap || {};
  const hasCustomNumbering = Object.keys(promptNumberMap).length > 0;

  // Se não conseguimos mapear por prompt, fazemos fallback por ordem de captura (scan):
  // MAS: No modo RETRY, NÃO fazemos fallback - só baixamos o que conseguimos mapear!
  // Isso evita baixar vídeos antigos quando os novos não foram gerados.
  if (!downloadPlan) {
    if (hasCustomNumbering) {
      // MODO RETRY: Não baixar nada se não conseguiu mapear
      log("━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━", "error");
      log("❌ RETRY MODE: Could not find any matching videos!", "error");
      log("⚠️ The retried prompts may have failed to generate.", "warning");
      log("💡 Check if videos are actually visible on the page.", "info");
      log("━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━", "error");
      
      // Mostra os prompts que falharam
      const failedNumbers = Object.values(promptNumberMap).sort((a,b) => a-b);
      try {
        chrome.runtime.sendMessage({
          action: "downloadComplete",
          tabId: currentTabId,
          stats: { downloaded: 0, total: failedNumbers.length, failed: failedNumbers.length },
          gaps: failedNumbers.map((num, i) => ({
            index: i,
            number: num,
            reason: "NO_VIDEO_GENERATED",
            promptText: automationState.prompts?.[i] || ""
          })),
          gapNumbers: failedNumbers,
          failedPromptsText: (automationState.prompts || []).join('\n')
        });
      } catch {}
      
      // ===== AUTO MODE: Auto-retry mesmo quando scan falha =====
      if (automationState.autoMode && automationState.prompts?.length > 0) {
        const retryCount = (automationState.autoModeRetryCount || 0) + 1;
        const MAX_RETRIES = 10; // Limite máximo de retries
        
        if (retryCount <= MAX_RETRIES) {
          log("━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━", "info");
          log(`🤖 AUTO MODE: Videos not ready yet, preparing retry #${retryCount}...`, "info");
          log(`⏳ Waiting 30 seconds before retry...`, "info");
          log("━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━", "info");
          
          // Aguarda 30 segundos (mais tempo pois os vídeos podem ainda estar gerando)
          await wait(30000);
          
          if (automationState.autoMode) {
            const failedPrompts = automationState.prompts.filter(Boolean);
            
            log(`🚀 AUTO MODE: Starting retry #${retryCount} with ${failedPrompts.length} prompt(s)...`, "success");
            
            // Notifica o popup para reiniciar contagem regressiva
            try {
              chrome.runtime.sendMessage({
                action: "autoRetryStarted",
                tabId: currentTabId,
                retryCount: retryCount,
                batchNumber: (automationState.settings?.batchNumber || 1) + 1,
                prompts: failedPrompts
              });
            } catch {}
            
            // Inicia nova automação com os mesmos prompts E numeração original
            await startAutomation(failedPrompts, {
              ...automationState.settings,
              autoMode: true,
              retryCount: retryCount,
              batchNumber: (automationState.settings?.batchNumber || 1) + 1,
              promptNumberMap: automationState.promptNumberMap || {}
            });
            return;
          }
        } else {
          log("━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━", "error");
          log(`❌ AUTO MODE: Max retries (${MAX_RETRIES}) reached!`, "error");
          log("💡 Some videos may have permanently failed to generate.", "warning");
          log("━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━", "error");
        }
      }
      
      automationState.phase = "idle";
      // v6.3.1 — solta o keepalive (chrome.power mantém a TELA acesa;
      // deixar ligado após o fim seria pior que o problema original).
      try { chrome.runtime.sendMessage({ action: "FF_BATCH_END" }).catch(() => {}); } catch {}
      automationState.isRunning = false;
      updateProgress();
      return;
    }
    
    // MODO NORMAL: Fallback por ordem de captura
    // OBS: normalmente o scan encontra do mais novo -> mais antigo, então invertendo fica mais antigo -> mais novo.
    videoUrls = [...videoUrls].reverse();
    downloadPlan = videoUrls.map((url, i) => ({ promptIndex: i, url }));
  }
  
  log("━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━", "success");
  log(`💾 DOWNLOADING VIDEOS`, "success");
  log(`📁 Folder: ${effectiveFolder}`, "info");
  log(`📋 Format: <Prompt Text>.mp4`, "info");
  if (isRecoveryMode) {
    log("⚠️ RECOVERY MODE: Videos collected via scan", "warning");
  } else {
    log("✅ Order matches sent prompts (gaps preserved)", "success");
  }
  log("━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━", "success");

  // ===== Sync progress totals for downloads (popup) =====
  // IMPORTANT: reset counters for a fresh download session (avoid accumulation between runs)
  automationState.stats = {
    total: downloadPlan.length,
    sent: downloadPlan.length,
    ready: downloadPlan.filter(p => p && p.url).length,
    downloaded: 0,
    failed: 0
  };
  updateProgress();

  // Inicializa rastreamento de gaps durante download
  const downloadGaps = []; // { index, reason, promptText }
  const downloadedIndices = [];
  
  if (hasCustomNumbering) {
    log(`🔢 Using detected numbering for ${Object.keys(promptNumberMap).length} prompts`, "info");
  }


  // ===== HELPER: envia uma solicitação de download ao background e aguarda resposta =====
  const sendDownloadRequest = (url, filename) => new Promise((resolve) => {
    let resolved = false;
    const requestId = `dlv_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;

    const responseListener = (msg) => {
      if (msg?.type === "FF_DOWNLOAD_RESPONSE" && msg?.requestId === requestId) {
        if (resolved) return;
        resolved = true;
        chrome.runtime.onMessage.removeListener(responseListener);
        resolve(msg.response || { ok: true, success: true });
      }
    };
    chrome.runtime.onMessage.addListener(responseListener);

    chrome.runtime.sendMessage(
      { action: "downloadVideo", url, filename, requestId },
      (response) => {
        if (resolved) return;
        const lastError = chrome.runtime.lastError;
        if (!lastError && response) {
          resolved = true;
          chrome.runtime.onMessage.removeListener(responseListener);
          resolve(response);
        }
      }
    );

    // v6.3.1 — ao invés de falhar no timeout, consulta o Chrome pelo estado real.
    // Checa a cada 30s se o download ainda está em progresso.
    // Só desiste após 30 minutos ou se o Chrome confirmar falha/interrupção.
    const CHECK_INTERVAL_MS = 30 * 1000;       // verifica a cada 30s
    const ABSOLUTE_MAX_MS   = 30 * 60 * 1000;  // desiste após 30 min absolutos
    const startTime = Date.now();

    const scheduleCheck = () => {
      setTimeout(async () => {
        if (resolved) return;

        const status = await checkRealDownloadStatus(requestId);

        if (status.status === "complete") {
          // Chrome confirma: baixou com sucesso — a resposta pode ter se perdido
          if (!resolved) {
            resolved = true;
            chrome.runtime.onMessage.removeListener(responseListener);
            log(`✅ Download confirmed complete via status check (response was lost)`, "info");
            resolve({ ok: true, success: true });
          }
        } else if (status.status === "interrupted") {
          // Chrome confirma: falhou de verdade
          if (!resolved) {
            resolved = true;
            chrome.runtime.onMessage.removeListener(responseListener);
            resolve({ ok: false, success: false, error: status.error || "Download interrupted" });
          }
        } else if (status.status === "in_progress") {
          // Ainda baixando — continua esperando
          if (Date.now() - startTime < ABSOLUTE_MAX_MS) {
            const pct = status.totalBytes > 0
              ? ` (${Math.round(status.bytesReceived / status.totalBytes * 100)}%)`
              : "";
            log(`⏳ Download still in progress${pct}, waiting...`, "info");
            scheduleCheck(); // agenda próxima verificação
          } else {
            // 30 min absolutos — desiste
            if (!resolved) {
              resolved = true;
              chrome.runtime.onMessage.removeListener(responseListener);
              resolve({ ok: false, timeout: true, error: "Download timeout (30min)" });
            }
          }
        } else {
          // status "unknown" — background não tem info (requestId expirou?)
          // Se passou muito tempo, desiste. Senão tenta mais uma vez.
          if (Date.now() - startTime < ABSOLUTE_MAX_MS) {
            scheduleCheck();
          } else {
            if (!resolved) {
              resolved = true;
              chrome.runtime.onMessage.removeListener(responseListener);
              resolve({ ok: false, timeout: true, error: "Download timeout (30min)" });
            }
          }
        }
      }, CHECK_INTERVAL_MS);
    };

    // Primeira verificação após 5 min (tempo normal esperado para o background responder)
    setTimeout(async () => {
      if (resolved) return;
      const status = await checkRealDownloadStatus(requestId);
      if (status.status === "complete") {
        if (!resolved) {
          resolved = true;
          chrome.runtime.onMessage.removeListener(responseListener);
          log(`✅ Download confirmed complete via status check`, "info");
          resolve({ ok: true, success: true });
        }
      } else if (status.status === "interrupted") {
        if (!resolved) {
          resolved = true;
          chrome.runtime.onMessage.removeListener(responseListener);
          resolve({ ok: false, success: false, error: status.error || "Download interrupted" });
        }
      } else {
        // in_progress ou unknown — entra no loop de verificação a cada 30s
        if (!resolved) scheduleCheck();
      }
    }, 5 * 60 * 1000); // primeira checagem aos 5 min
  });

  // ===== HELPER: baixa um vídeo (download único, sem retry CDN) =====
  const downloadOneVideo = async (url, num, filename) => {
    if (!automationState.isRunning && !automationState.autoMode) {
      throw new Error("STOPPED");
    }
    log(`⏳ Downloading video ${num}...`, "info");
    const resp = await sendDownloadRequest(url, filename);
    if (resp?.timeout) return { success: false, error: "Download timeout" };
    if (!resp?.success && !resp?.ok) return { success: false, error: resp?.error || "Download failed" };
    return { success: true };
  };

  // ===== PRÉ-PROCESSA O PLANO: resolve URLs e descarta itens sem URL =====
  const resolvedPlan = [];
  for (let i = 0; i < downloadPlan.length; i++) {
    const promptIndex = downloadPlan[i].promptIndex;
    const num = hasCustomNumbering && promptNumberMap[promptIndex] !== undefined
      ? promptNumberMap[promptIndex]
      : promptIndex + 1;

    let url = downloadPlan[i].url;

    // Fallback para mapeamento em tempo real
    if (!url) {
      const rtUrl = automationState.promptUrlMap?.[promptIndex] || automationState.promptUrlMap?.[String(promptIndex)];
      if (rtUrl) {
        url = rtUrl;
        log(`🔄 Found URL via real-time mapping for prompt ${num}`, "success");
      }
    }

    if (!url) {
      const promptText = automationState.prompts?.[promptIndex] || "";
      downloadGaps.push({
        index: promptIndex,
        number: num,
        reason: automationState.failedPrompts?.[promptIndex]?.reason || "NO_VIDEO_GENERATED",
        promptText
      });
      if (!automationState.failedPrompts) automationState.failedPrompts = {};
      if (!automationState.failedPrompts[promptIndex]) {
        automationState.failedPrompts[promptIndex] = { reason: "NO_VIDEO_GENERATED", text: promptText, timestamp: Date.now() };
      }
      automationState.stats.failed++;
      log(`⏭️ Skipping prompt ${num}: no video found (failed generation?)`, "warning");
      continue;
    }

    resolvedPlan.push({ promptIndex, num, url });
  }

  // ===== DOWNLOADS COM CONCORRÊNCIA LIMITADA =====
  // v6.3.1 — Em vez de disparar todos os downloads ao mesmo tempo (que causa
  // "Download timeout" em lotes grandes por saturar o Chrome e a rede),
  // usamos uma fila com no máximo CONCURRENT_DOWNLOADS simultâneos.
  // Assim cada download tem banda suficiente e o timeout de 5 min é viável.
  const CONCURRENT_DOWNLOADS = getOptimalConcurrency();
  log(`🚀 Starting ${resolvedPlan.length} video download(s) (${CONCURRENT_DOWNLOADS} at a time)...`, "info");

  const dlResults = [];
  let dlIndex = 0;

  // ===== RETRY COM BACKOFF EXPONENCIAL =====
  // Se a internet estiver instável, cada arquivo tenta até MAX_RETRIES vezes
  // antes de ser marcado como falho. O delay entre tentativas cresce:
  // tentativa 1: 3s, tentativa 2: 6s, tentativa 3: 12s
  const MAX_FILE_RETRIES = 3;
  const RETRY_BASE_DELAY_MS = 3000;

  // ===== DETECÇÃO DE INSTABILIDADE =====
  // Se muitos downloads falham em sequência, reduz workers automaticamente
  let consecutiveFailures = 0;
  let activeWorkers = CONCURRENT_DOWNLOADS;

  async function downloadWithRetry(url, num, filename) {
    for (let attempt = 1; attempt <= MAX_FILE_RETRIES; attempt++) {
      try {
        const result = await downloadOneVideo(url, num, filename);
        if (result.success) {
          consecutiveFailures = 0; // Reset ao ter sucesso
          return result;
        }
        if (result.error === "STOPPED") return result;

        // Falha — loga e aguarda antes de retry
        if (attempt < MAX_FILE_RETRIES) {
          const delayMs = RETRY_BASE_DELAY_MS * Math.pow(2, attempt - 1);
          log(`⚠️ Video ${num}: attempt ${attempt}/${MAX_FILE_RETRIES} failed (${result.error}). Retrying in ${Math.round(delayMs/1000)}s...`, "warning");
          await new Promise(r => setTimeout(r, delayMs));
        } else {
          consecutiveFailures++;
          return result;
        }
      } catch (err) {
        if (attempt === MAX_FILE_RETRIES) {
          consecutiveFailures++;
          return { success: false, error: err?.message || "Error" };
        }
        const delayMs = RETRY_BASE_DELAY_MS * Math.pow(2, attempt - 1);
        await new Promise(r => setTimeout(r, delayMs));
      }
    }
    return { success: false, error: "Max retries reached" };
  }

  // Worker: pega o próximo item da fila, tenta com retry
  async function downloadWorker() {
    while (dlIndex < resolvedPlan.length) {
      const item = resolvedPlan[dlIndex++];
      if (!item) break;
      const { promptIndex, num, url } = item;
      const promptText = automationState.prompts?.[promptIndex] || "";
      const extMatch = String(url).match(/\.([a-z0-9]{2,5})(?:\?|#|$)/i);
      const ext = (extMatch && extMatch[1]) ? extMatch[1].toLowerCase() : "mp4";
      const safeName = ff_sanitizePromptFilename(promptText || `prompt_${String(num).padStart(4,'0')}`, ext, sessionFileNamesMap);
      const filename = `${effectiveFolder}/${safeName}`;

      const result = await downloadWithRetry(url, num, filename);
      dlResults.push({ promptIndex, num, ...result });

      // Atualiza progresso a cada download concluído
      const done = dlResults.length;
      const total = resolvedPlan.length;
      if (done % 10 === 0 || done === total) {
        log(`📥 Progress: ${done}/${total} downloads processed...`, "info");
        updateProgress();
      }
    }
  }

  // Lança N workers em paralelo
  const workers = [];
  for (let w = 0; w < CONCURRENT_DOWNLOADS; w++) {
    workers.push(downloadWorker());
  }
  await Promise.all(workers);

  for (const { promptIndex, num, success, error } of dlResults) {
    if (success) {
      automationState.stats.downloaded++;
      downloadedIndices.push(num);
      log(`✅ Video ${num} downloaded`, "success");
    } else if (error !== "STOPPED") {
      automationState.stats.failed++;
      const promptText = automationState.prompts?.[promptIndex] || "";
      downloadGaps.push({ index: promptIndex, number: num, reason: "DOWNLOAD_FAILED", error, promptText });
      if (!automationState.failedPrompts) automationState.failedPrompts = {};
      automationState.failedPrompts[promptIndex] = { reason: "DOWNLOAD_FAILED", error, text: promptText, timestamp: Date.now() };
      log(`❌ Error downloading ${num}: ${error}`, "error");
    }
  }
  updateProgress();

  automationState.phase = "complete";
  // v6.3.1 — solta o keepalive (chrome.power mantém a TELA acesa;
  // deixar ligado após o fim seria pior que o problema original).
  try { chrome.runtime.sendMessage({ action: "FF_BATCH_END" }).catch(() => {}); } catch {}
  automationState.isRunning = false;
  automationState.statusTitle = "Download finalizado";
  automationState.statusDetail = "";
  updateProgress();

  // ===== RELATÓRIO FINAL =====
  log("━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━", "success");
  log(`✅ DOWNLOADS COMPLETE: ${automationState.stats.downloaded}/${downloadPlan.length}`, "success");
  
  if (downloadGaps.length > 0) {
    log("━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━", "warning");
    log(`⚠️ FAILED/MISSING: ${downloadGaps.length} prompt(s)`, "warning");
    
    const gapNumbers = downloadGaps.map(g => g.number).sort((a,b) => a-b);
    log(`📋 Missing prompt numbers: ${gapNumbers.join(', ')}`, "warning");
    
    const failedPromptsText = downloadGaps.map(g => g.promptText).filter(Boolean).join('\n');
    
    // Envia mensagem para o popup com os detalhes dos gaps
    try {
      chrome.runtime.sendMessage({
        action: "downloadComplete",
        tabId: currentTabId,
        stats: {
          downloaded: automationState.stats.downloaded,
          total: downloadPlan.length,
          failed: downloadGaps.length
        },
        gaps: downloadGaps,
        gapNumbers: gapNumbers,
        failedPromptsText: failedPromptsText
      });
    } catch {}
    
    // ===== AUTO MODE: Auto-retry diretamente pelo content.js =====
    if (automationState.autoMode && failedPromptsText.trim()) {
      const retryCount = (automationState.autoModeRetryCount || 0) + 1;
      const MAX_RETRIES = 10; // Limite máximo de retries
      
      if (retryCount <= MAX_RETRIES) {
        log("━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━", "info");
        log(`🤖 AUTO MODE: ${downloadGaps.length} prompt(s) failed, preparing retry #${retryCount}...`, "info");
        log(`⏳ Waiting 15 seconds before retry...`, "info");
        log("━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━", "info");
        
        // Aguarda 15 segundos antes de iniciar retry
        await wait(15000);
        
        if (automationState.autoMode) {
          const failedPrompts = downloadGaps.map(g => g.promptText).filter(Boolean);
          
          // Constrói promptNumberMap para o retry manter numeração original
          const retryNumberMap = {};
          downloadGaps.forEach((g, idx) => {
            if (g.number) {
              retryNumberMap[idx] = g.number;
            }
          });
          
          log(`🚀 AUTO MODE: Starting retry #${retryCount} with ${failedPrompts.length} prompt(s)...`, "success");
          
          // Notifica o popup para reiniciar contagem regressiva
          try {
            chrome.runtime.sendMessage({
              action: "autoRetryStarted",
              tabId: currentTabId,
              retryCount: retryCount,
              batchNumber: (automationState.settings?.batchNumber || 1) + 1,
              prompts: failedPrompts
            });
          } catch {}
          
          // Inicia nova automação com os prompts falhados E numeração original
          await startAutomation(failedPrompts, {
            ...automationState.settings,
            autoMode: true,
            retryCount: retryCount,
            batchNumber: (automationState.settings?.batchNumber || 1) + 1,
            promptNumberMap: retryNumberMap
          });
        }
      } else {
        log("━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━", "error");
        log(`❌ AUTO MODE: Max retries (${MAX_RETRIES}) reached!`, "error");
        log(`⚠️ ${downloadGaps.length} prompt(s) could not be downloaded after ${MAX_RETRIES} attempts.`, "warning");
        log("💡 Copy the failed prompts and try again manually.", "info");
        log("━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━", "error");
      }
    } else {
      log("💡 Tip: Copy failed prompts from popup to retry", "info");
    }
  } else {
    // Sucesso total - envia mensagem
    try {
      chrome.runtime.sendMessage({
        action: "downloadComplete",
        tabId: currentTabId,
        stats: {
          downloaded: automationState.stats.downloaded,
          total: downloadPlan.length,
          failed: 0
        },
        gaps: [],
        gapNumbers: []
      });
    } catch {}
    
    // ===== AUTO MODE: Complete! =====
    if (automationState.autoMode) {
      log("━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━", "success");
      log(`🎉 AUTO MODE COMPLETE!`, "success");
      log(`📦 All prompts processed successfully!`, "success");
      log("━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━", "success");
    }
  }
  
  log("━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━", "success");

  // NÃO limpa a sessão imediatamente para permitir que o usuário veja os gaps
  // await clearSession();
}

// ===================================================================
// STOP
// ===================================================================

function stopAutomation() {
  // v6.3.1 — solta o keepalive (chrome.power mantém a TELA acesa;
  // deixar ligado após o fim seria pior que o problema original).
  try { chrome.runtime.sendMessage({ action: "FF_BATCH_END" }).catch(() => {}); } catch {}
  automationState.isRunning = false;
  automationState.isPaused = false;
  automationState.phase = "stopped";
  automationState.statusTitle = "";
  automationState.statusDetail = "";
  
  // Para mapeamento em tempo real
  stopRealTimeMapping();
  stopPeriodicScan();
  
  updateProgress();
  log("⏹️ Automation stopped by user", "warning");
}

// ===================================================================
// LISTENERS
// ===================================================================


// ================================
// FF_IMAGES_DOWNLOADER_V3
// ================================
function ff_visible(el) {
  if (!el) return false;
  const r = el.getBoundingClientRect();
  return r.width > 0 && r.height > 0;
}


function ff_isVideosPageV3() {
  // Nova interface: flow-content.google/video/ em qualquer atributo
  if (document.querySelector('[src*="flow-content.google/video/"], [data-src*="flow-content.google/video/"]')) return true;

  // Verifica se há vídeos na página
  const videos = document.querySelectorAll('video');
  if (videos.length > 0) {
    // Verifica se algum vídeo tem src válido
    for (const v of videos) {
      const src = v.currentSrc || v.src || '';
      if (src && (src.startsWith('http') || src.startsWith('blob:'))) {
        return true;
      }
    }
  }
  
  // Fallback: verifica links de vídeo
  if (document.querySelector('a[href*=".mp4"], a[href*="video"], source[src]')) return true;
  
  return false;
}

function ff_isImagesPageV3() {
  // Se houver <video> na página (mesmo sem src), é modo vídeo — não imagem
  if (document.querySelector('video')) return false;
  // Se for página de vídeo pelo teste mais completo, não é de imagens
  if (ff_isVideosPageV3()) return false;

  // Verifica se há imagens de mídia gerada (nova interface: flow-content.google/image/)
  // A guarda document.querySelector('video') acima garante que flow-content.google aqui
  // só é atingido em páginas sem <video> → não confunde thumbnails de projetos de vídeo
  const imgSelectors = [
    'img[src*="flow-content.google/image/"]',
    'img[src*="storage.googleapis.com"]',
    'img[src*="trpc/media"]',
    'img[src*="lh3.googleusercontent.com"]',
    'img[src*="flow.google.com"]'
  ];

  const imgs = document.querySelectorAll(imgSelectors.join(', '));
  // Se encontrar pelo menos uma imagem grande, é página de imagens
  for (const img of imgs) {
    const rect = img.getBoundingClientRect();
    if (rect.width > 80 && rect.height > 80) {
      return true;
    }
  }

  return false;
}


function ff_getScrollElV3() {
  const radixViewport = document.querySelector('[data-radix-scroll-area-viewport]');
  return radixViewport || document.scrollingElement || document.documentElement;
}

function ff_findBestScrollContainer(kind /* "video" | "image" */) {
  // Prefer the Radix viewport if it actually scrolls and contains cards
  const cardsSelector = "div.sc-bb963e09-1.dCOJFs";
  const anyCard = document.querySelector(cardsSelector);

  // 1) If we have a card, walk up to find the nearest scrollable ancestor (virtualized lists usually live there)
  if (anyCard) {
    let el = anyCard.parentElement;
    for (let hop = 0; el && hop < 14; hop++, el = el.parentElement) {
      try {
        const cs = window.getComputedStyle(el);
        const oy = (cs.overflowY || "").toLowerCase();
        const canScroll = (oy === "auto" || oy === "scroll" || oy === "overlay") && (el.scrollHeight - el.clientHeight > 120);
        if (canScroll) return el;
      } catch {}
    }
  }

  // 2) Try Radix viewport
  try {
    const radixViewport = document.querySelector('[data-radix-scroll-area-viewport]');
    if (radixViewport && (radixViewport.scrollHeight - radixViewport.clientHeight > 120)) return radixViewport;
  } catch {}

  // 3) Heuristic: pick the biggest scrollable element that contains cards (or the biggest scrollable overall)
  try {
    const els = Array.from(document.querySelectorAll("body *"));
    let best = null;
    let bestScore = -1;

    for (const el of els) {
      if (!el || el === document.body || el === document.documentElement) continue;
      let cs;
      try { cs = window.getComputedStyle(el); } catch { continue; }
      const oy = (cs.overflowY || "").toLowerCase();
      if (!(oy === "auto" || oy === "scroll" || oy === "overlay")) continue;

      const diff = (el.scrollHeight || 0) - (el.clientHeight || 0);
      if (diff < 160) continue;

      // score: prefer containers that include our cards
      const containsCards = !!(el.querySelector && el.querySelector(cardsSelector));
      const score = diff + (containsCards ? 200000 : 0);

      if (score > bestScore) {
        bestScore = score;
        best = el;
      }
    }

    if (best) return best;
  } catch {}

  // 4) Fallback
  return document.scrollingElement || document.documentElement;
}


function ff_getOpenMenuV3() {
  const menus = Array.from(document.querySelectorAll('[role="menu"]'));
  return menus.find(m => ff_visible(m)) || null;
}

function ff_findMenuItemByQualityV3(menuEl, quality) {
  const q = String(quality || "2k").toLowerCase();
  const items = Array.from(menuEl.querySelectorAll('[role="menuitem"], [role="menuitemradio"], button, a, div'));
  const filtered = items.filter(el => ff_visible(el));
  let hit = filtered.find(el => ((el.innerText || el.textContent || "").trim().toLowerCase().includes(q)));
  if (hit) return hit;

  if (q.includes("1k")) hit = filtered.find(el => ((el.innerText || el.textContent || "").toLowerCase().includes("1k")));
  if (!hit && q.includes("2k")) hit = filtered.find(el => ((el.innerText || el.textContent || "").toLowerCase().includes("2k")));
  return hit || null;
}

async function ff_waitV3(ms) {
  return new Promise(r => setTimeout(r, ms));
}

function ff_getImageDownloadMenuButtonsV3() {
  const buttons = Array.from(document.querySelectorAll('button[aria-haspopup="menu"]'));
  const out = [];
  for (const b of buttons) {
    const icon = b.querySelector("i");
    const iconTxt = (icon?.textContent || "").trim().toLowerCase();
    const srTxt = (b.textContent || "").trim().toLowerCase();
    if (iconTxt === "download" || srTxt.includes("baixar") || srTxt.includes("download")) {
      out.push(b);
    }
  }
  return out;
}

function ff_keyForImageButtonV3(btn) {
  const card = btn.closest("article, li, [role='listitem'], div");
  if (card) {
    const img = card.querySelector("img");
    const src = (img?.currentSrc || img?.src || "").trim();
    if (src && src.startsWith("http")) return src;

    const a = card.querySelector('a[href^="http"]');
    const href = (a?.href || "").trim();
    if (href) return href;
  }

  const id = (btn.id || "").trim();
  if (id) return `btn:${id}`;

  const r = btn.getBoundingClientRect();
  return `pos:${Math.round(r.top)}:${Math.round(r.left)}`;
}

async function ff_downloadOneImageViaMenuV3(btn, quality) {
  try {
    btn.scrollIntoView({ block: "center" });
    await ff_waitV3(120);
    btn.click();
    await ff_waitV3(200);

    const menu = ff_getOpenMenuV3();
    if (!menu) return { ok: false, error: "MENU_NOT_FOUND" };

    const item = ff_findMenuItemByQualityV3(menu, quality);
    if (!item) {
      try { document.body.click(); } catch {}
      return { ok: false, error: "QUALITY_ITEM_NOT_FOUND" };
    }

    item.click();
    await ff_waitV3(250);

    try { document.body.click(); } catch {}
    return { ok: true };
  } catch (e) {
    try { document.body.click(); } catch {}
    return { ok: false, error: e?.message || String(e) };
  }
}


async function ff_downloadAllImagesV3(opts = {}) {
  // ===== MESMO SISTEMA DOS VÍDEOS - USA ff_buildMediaMapFromDOM =====
  
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  // ===== TENTA RECUPERAR DO BACKUP PERSISTENTE PRIMEIRO =====
  try {
    const backup = await loadPersistentBackup();
    if (backup && backup.prompts?.length > 0) {
      if (!automationState.prompts?.length) {
        automationState.prompts = backup.prompts;
        log(`🔄 Recovered ${backup.prompts.length} prompts from persistent backup`, "success");
      }
      if (!automationState.promptNumberMap || Object.keys(automationState.promptNumberMap).length === 0) {
        automationState.promptNumberMap = backup.promptNumberMap || {};
      }
      // ===== RECUPERA MAPEAMENTO EM TEMPO REAL DO BACKUP =====
      if (backup.promptUrlMap && Object.keys(backup.promptUrlMap).length > 0) {
        if (!automationState.promptUrlMap || Object.keys(automationState.promptUrlMap).length === 0) {
          automationState.promptUrlMap = backup.promptUrlMap;
          log(`🔄 Recovered ${Object.keys(backup.promptUrlMap).length} URLs from real-time mapping backup`, "success");
        }
      }
      if (backup.settings && !opts?.folderName) {
        opts = { ...opts, folderName: backup.settings.folderName || backup.settings.downloadFolder };
      }
      if (backup.failedPrompts) {
        automationState.failedPrompts = { ...automationState.failedPrompts, ...backup.failedPrompts };
      }
    }
  } catch (e) {
  }

  // ===== Folder - PRIORIDADE: opts > session > default =====
  let folderName = opts?.folderName || opts?.downloadFolder || null;

  try {
    const session = await loadSession();
    if (!folderName && session?.settings?.folderName) folderName = session.settings.folderName;
    if (!folderName && session?.settings?.downloadFolder) folderName = session.settings.downloadFolder;
    if (session?.failedPrompts) {
      automationState.failedPrompts = { ...automationState.failedPrompts, ...session.failedPrompts };
    }
    if (session?.prompts && !automationState.prompts?.length) {
      automationState.prompts = session.prompts;
    }
    // Recupera promptUrlMap da sessão
    if (session?.promptUrlMap && Object.keys(session.promptUrlMap).length > 0) {
      if (!automationState.promptUrlMap || Object.keys(automationState.promptUrlMap).length === 0) {
        automationState.promptUrlMap = session.promptUrlMap;
      }
    }
  } catch {}

  folderName = String(folderName || "flow-images").trim() || "flow-images";
  folderName = folderName.replace(/[\\:]/g, "_").replace(/\/+/g, "/");
  folderName = folderName.split("/").filter((seg) => seg && seg !== "." && seg !== "..").join("/") || "flow-images";
  const effectiveFolder = folderName;

  const extFromUrl = (u) => {
    const s = String(u || "");
    const m = s.match(/\.(png|jpe?g|webp)(\?|#|$)/i);
    if (m && m[1]) return m[1].toLowerCase().replace("jpeg", "jpg");
    return "png";
  };

  // Verifica se é modo RETRY
  const promptNumberMap = automationState.promptNumberMap || {};
  const isRetryMode = Object.keys(promptNumberMap).length > 0;
  const prompts = automationState.prompts || [];

  let downloadPlan = null;
  let isRecoveryMode = false;

  // ===== PRIORIDADE -1: USAR MAPEAMENTO EM TEMPO REAL (MAIS CONFIÁVEL) =====
  // Se temos um promptUrlMap capturado durante o envio, usamos ele diretamente
  const realTimeMap = automationState.promptUrlMap || {};
  const realTimeCount = Object.keys(realTimeMap).length;
  
  
  if (realTimeCount > 0) {
    log(`🎯 Found ${realTimeCount} URLs from real-time mapping`, "success");
    
    // Monta o downloadPlan a partir do mapeamento em tempo real
    downloadPlan = [];
    
    // Usa o maior índice do mapeamento para determinar o tamanho
    const maxIndex = Math.max(
      prompts.length - 1,
      ...Object.keys(realTimeMap).map(k => parseInt(k, 10)).filter(n => !isNaN(n))
    );
    
    const planSize = Math.max(prompts.length, maxIndex + 1);
    
    for (let i = 0; i < planSize; i++) {
      const url = realTimeMap[i] || realTimeMap[String(i)] || null;
      downloadPlan.push({ promptIndex: i, url });
    }
    
    const mappedCount = downloadPlan.filter(p => p.url).length;
    log(`✅ Real-time mapping: ${mappedCount}/${planSize} images ready`, "success");
    
    // Para o scan periódico já que vamos baixar
    stopPeriodicScan();
    stopRealTimeMapping();
  }

  // ===== PRIORIDADE 0: Tentar mapear direto do DOM SEM SCROLL =====
  // SÓ EXECUTA SE NÃO TEMOS MAPEAMENTO EM TEMPO REAL
  // NÃO FAZ SCROLL - apenas coleta imagens visíveis
  if (!downloadPlan || !downloadPlan.some(p => p && p.url)) {
    
    // Coleta rápida de imagens visíveis e seus números de card
    const quickCollect = [];
    const seenUrls = new Set();
    
    // Determina quais números de prompt são válidos para esta sessão
    const validNumbers = new Set();
    if (isRetryMode && Object.keys(promptNumberMap).length > 0) {
      // No retry, só aceita números que estão no promptNumberMap
      Object.values(promptNumberMap).forEach(num => validNumbers.add(num));
    }
    
    document.querySelectorAll('img[src*="storage.googleapis.com"], img[src*="trpc/media"], img[src*="/asb/"], img[src*="flow-content.google"]').forEach(img => {
      const src = img.currentSrc || img.src || "";
      if (src && !seenUrls.has(src)) {
        const r = img.getBoundingClientRect();
        if (r.width > 100 && r.height > 100) {
          // Tenta extrair o número do card
          const card = img.closest('.sc-c6af9aa3-0');
          if (card) {
            const promptContainer = card.querySelector('.sc-c6af9aa3-4, .sc-c6af9aa3-11');
            if (promptContainer) {
              const text = promptContainer.innerText?.trim() || '';
              const lines = text.split('\n').map(l => l.trim()).filter(l => l.length > 0);
              if (lines.length >= 1 && /^\d+$/.test(lines[0])) {
                const cardNumber = parseInt(lines[0], 10);
                
                // No retry, só aceita se o número está na lista válida
                if (isRetryMode && validNumbers.size > 0) {
                  if (!validNumbers.has(cardNumber)) {
                    return; // Ignora imagem de sessão anterior
                  }
                }
                
                seenUrls.add(src);
                quickCollect.push({ url: src, cardNumber });
              }
            }
          }
        }
      }
    });
    
    if (quickCollect.length > 0) {
      downloadPlan = [];
      
      if (isRetryMode && Object.keys(promptNumberMap).length > 0) {
        // No retry, mapeia pelo número do card
        for (let i = 0; i < prompts.length; i++) {
          const expectedNumber = promptNumberMap[String(i)];
          const match = quickCollect.find(q => q.cardNumber === expectedNumber);
          downloadPlan.push({ promptIndex: i, url: match?.url || null });
        }
      } else {
        // Sessão normal, usa ordem sequencial
        for (let i = 0; i < Math.max(prompts.length, quickCollect.length); i++) {
          downloadPlan.push({ promptIndex: i, url: quickCollect[i]?.url || null });
        }
      }
      
      const mappedCount = downloadPlan.filter(p => p.url).length;
      log(`✅ Quick scan: ${mappedCount} images found (no scroll)`, "success");
    }
  }

  // ===== Se não conseguiu mapear E é modo RETRY: não baixar nada =====
  if (isRetryMode && (!downloadPlan || !downloadPlan.some(p => p && p.url))) {
    log("━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━", "error");
    log("❌ RETRY MODE: Could not find any matching images!", "error");
    log("⚠️ The retried prompts may have failed to generate.", "warning");
    log("💡 Check if images are actually visible on the page.", "info");
    log("━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━", "error");
    
    const failedNumbers = Object.values(promptNumberMap).sort((a,b) => a-b);
    
    try {
      chrome.runtime.sendMessage({
        action: "downloadComplete",
        tabId: currentTabId,
        stats: { downloaded: 0, total: failedNumbers.length, failed: failedNumbers.length },
        gaps: failedNumbers.map((num, i) => ({
          index: i,
          number: num,
          reason: "NO_IMAGE_GENERATED",
          promptText: prompts[i] || ""
        })),
        gapNumbers: failedNumbers,
        failedPromptsText: prompts.join('\n')
      });
    } catch {}
    
    // ===== AUTO MODE: Tentar novamente mesmo quando não encontrou imagens =====
    if (automationState.autoMode && prompts.length > 0) {
      const retryCount = (automationState.autoModeRetryCount || 0) + 1;
      const MAX_RETRIES = 10;
      
      if (retryCount <= MAX_RETRIES) {
        log("━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━", "info");
        log(`🤖 AUTO MODE: Images not ready, preparing retry #${retryCount}...`, "info");
        log(`⏳ Waiting 30 seconds before retry...`, "info");
        log("━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━", "info");
        
        await sleep(30000);
        
        if (automationState.autoMode) {
          log(`🚀 AUTO MODE: Starting retry #${retryCount} with ${prompts.length} prompt(s)...`, "success");
          
          // Notifica o popup para reiniciar contagem regressiva
          try {
            chrome.runtime.sendMessage({
              action: "autoRetryStarted",
              tabId: currentTabId,
              retryCount: retryCount,
              batchNumber: (automationState.settings?.batchNumber || 1) + 1,
              prompts: prompts
            });
          } catch {}
          
          await startAutomation(prompts, {
            ...automationState.settings,
            autoMode: true,
            retryCount: retryCount,
            batchNumber: (automationState.settings?.batchNumber || 1) + 1,
            promptNumberMap: automationState.promptNumberMap || {}
          });
        }
        return { ok: false, error: "NO_MATCHING_IMAGES", retrying: true };
      } else {
        log("━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━", "error");
        log(`❌ AUTO MODE: Max retries (${MAX_RETRIES}) reached!`, "error");
        log(`⚠️ ${prompts.length} image(s) could not be generated after ${MAX_RETRIES} attempts.`, "warning");
        log("💡 These prompts may be blocked or invalid.", "info");
        log("━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━", "error");
      }
    }
    
    return { ok: false, error: "NO_MATCHING_IMAGES" };
  }

  // ===== Se não tem nenhuma URL, tenta coletar visíveis (último recurso, SEM SCROLL) =====
  if (!downloadPlan || !downloadPlan.some(p => p && p.url)) {
    log("⚠️ No real-time mapping found, trying to collect visible images...", "warning");
    
    const collectedUrls = [];
    const seenUrls = new Set();
    
    // Coleta todas as imagens visíveis (SEM SCROLL)
    document.querySelectorAll('img[src*="storage.googleapis.com"], img[src*="trpc/media"], img[src*="/asb/"], img[src*="flow-content.google"]').forEach(img => {
      const src = img.currentSrc || img.src || "";
      if (src && !seenUrls.has(src)) {
        const r = img.getBoundingClientRect();
        if (r.width > 100 && r.height > 100) {
          seenUrls.add(src);
          collectedUrls.push(src);
        }
      }
    });
    
    if (collectedUrls.length > 0) {
      isRecoveryMode = true;
      const urls = collectedUrls.reverse(); // Mais antigas primeiro
      
      if (prompts.length > 0) {
        downloadPlan = prompts.map((_, i) => ({ 
          promptIndex: i, 
          url: urls[i] || null 
        }));
      } else {
        downloadPlan = urls.map((url, i) => ({ promptIndex: i, url }));
      }
      
      const mapped = downloadPlan.filter(p => p.url).length;
      log(`✅ Found ${mapped} visible images`, "success");
    }
  }

  // ===== Verifica se há algo para baixar =====
  if (!downloadPlan || !downloadPlan.some(p => p && p.url)) {
    log("❌ No images found for download!", "error");
    log("💡 Tip: Images may have expired. Generate again.", "warning");
    return { ok: false, error: "NO_IMAGES_FOUND" };
  }

  // ===== Progress =====
  automationState.phase = "downloading";
  automationState.isRunning = true;
  automationState.statusTitle = "Baixando…";
  automationState.statusDetail = "Download iniciado.";
  
  const totalInPlan = downloadPlan.length;
  const hasCustomNumbering = Object.keys(promptNumberMap).length > 0;
  
  automationState.stats = {
    total: totalInPlan,
    sent: totalInPlan,
    ready: downloadPlan.filter(p => p && p.url).length,
    downloaded: 0,
    failed: 0
  };
  updateProgress();

  log("━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━", "success");
  log(`🖼️ DOWNLOADING IMAGES`, "success");
  log(`📁 Folder: ${effectiveFolder}`, "info");
  log(`📋 Format: <Prompt Text>.<ext>`, "info");
  if (isRecoveryMode) {
    log("⚠️ RECOVERY MODE: Images collected via scan", "warning");
  } else {
    log("✅ Order matches sent prompts (gaps preserved)", "success");
  }
  log("━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━", "success");

  if (hasCustomNumbering) {
    log(`🔢 Using detected numbering for ${Object.keys(promptNumberMap).length} prompts`, "info");
  }

  let ok = 0;
  let fail = 0;
  const downloadGaps = [];

  // ===== DOWNLOADS COM CONCORRÊNCIA LIMITADA (IMAGENS) =====
  // v6.3.1 — mesmo sistema de workers usado para vídeos: fila com no máximo
  // CONCURRENT_DOWNLOADS simultâneos, cada worker pega o próximo item ao terminar.
  // Substitui o for-loop serial com sleep(500) que era muito lento.
  // O timeout foi aumentado de 5s para 2 min (imagens do VEO podem ser grandes).

  // Pré-processa o plano: resolve URLs e registra gaps (sem URL)
  const resolvedImagePlan = [];
  for (let i = 0; i < downloadPlan.length; i++) {
    const entry = downloadPlan[i];
    const promptIndex = entry.promptIndex;
    let url = entry.url;

    const num = hasCustomNumbering && promptNumberMap[promptIndex] !== undefined
      ? promptNumberMap[promptIndex]
      : promptIndex + 1;

    // Verifica mapeamento em tempo real antes de desistir
    if (!url) {
      const realTimeUrl = automationState.promptUrlMap?.[promptIndex] || automationState.promptUrlMap?.[String(promptIndex)];
      if (realTimeUrl) {
        url = realTimeUrl;
        entry.url = url;
        log(`🔄 Found URL via real-time mapping for prompt ${num}`, "success");
      }
    }

    // Converte URL relativa para absoluta
    if (url && url.startsWith('/')) {
      url = `https://flow.google.com${url}`;
      entry.url = url;
    }

    if (!url) {
      const promptText = prompts[promptIndex] || "";
      downloadGaps.push({ index: promptIndex, number: num, reason: "NO_IMAGE_GENERATED", promptText });
      if (!automationState.failedPrompts) automationState.failedPrompts = {};
      if (!automationState.failedPrompts[promptIndex]) {
        automationState.failedPrompts[promptIndex] = { reason: "NO_IMAGE_GENERATED", text: promptText, timestamp: Date.now() };
      }
      log(`⏭️ Skipping prompt ${num}: no image found (failed generation?)`, "warning");
      continue;
    }

    const ext = extFromUrl(url) || "png";
    const promptText = prompts[promptIndex] || "";
    const safeName = ff_sanitizePromptFilename(promptText || `prompt_${String(num).padStart(4,'0')}`, ext, sessionFileNamesMap);
    const filename = `${effectiveFolder}/${safeName}`;
    resolvedImagePlan.push({ promptIndex, num, url, filename });
  }

  const CONCURRENT_DOWNLOADS = getOptimalConcurrency();
  log(`🚀 Starting ${resolvedImagePlan.length} image download(s) (${CONCURRENT_DOWNLOADS} at a time)...`, "info");

  let imgDlIndex = 0;

  // Worker de imagem: v6.3.1 — usa CHECK_DOWNLOAD_STATUS para não falhar em falsos timeouts
  const downloadOneImage = (url, num, filename) => new Promise((resolve) => {
    let resolved = false;
    const requestId = `dl_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;

    const responseListener = (msg) => {
      if (msg?.type === "FF_DOWNLOAD_RESPONSE" && msg?.requestId === requestId) {
        if (resolved) return;
        resolved = true;
        chrome.runtime.onMessage.removeListener(responseListener);
        resolve(msg.response || { ok: true, success: true });
      }
    };
    chrome.runtime.onMessage.addListener(responseListener);

    chrome.runtime.sendMessage(
      { action: "downloadImage", url, filename, folderName: effectiveFolder, requestId },
      (response) => {
        if (resolved) return;
        const lastError = chrome.runtime.lastError;
        if (!lastError && response) {
          resolved = true;
          chrome.runtime.onMessage.removeListener(responseListener);
          resolve(response);
        }
      }
    );

    // v6.3.1 — ao invés de timeout fixo, consulta o Chrome pelo estado real
    const IMG_CHECK_INTERVAL_MS = 30 * 1000;
    const IMG_ABSOLUTE_MAX_MS   = 15 * 60 * 1000; // 15 min para imagens
    const imgStartTime = Date.now();

    const scheduleImgCheck = () => {
      setTimeout(async () => {
        if (resolved) return;
        const status = await checkRealDownloadStatus(requestId);
        if (status.status === "complete") {
          if (!resolved) {
            resolved = true;
            chrome.runtime.onMessage.removeListener(responseListener);
            resolve({ ok: true, success: true });
          }
        } else if (status.status === "interrupted") {
          if (!resolved) {
            resolved = true;
            chrome.runtime.onMessage.removeListener(responseListener);
            resolve({ ok: false, success: false, error: status.error || "Download interrupted" });
          }
        } else if (status.status === "in_progress") {
          if (Date.now() - imgStartTime < IMG_ABSOLUTE_MAX_MS) {
            scheduleImgCheck();
          } else if (!resolved) {
            resolved = true;
            chrome.runtime.onMessage.removeListener(responseListener);
            resolve({ ok: false, timeout: true, error: "Download timeout (15min)" });
          }
        } else {
          if (Date.now() - imgStartTime < IMG_ABSOLUTE_MAX_MS) {
            scheduleImgCheck();
          } else if (!resolved) {
            resolved = true;
            chrome.runtime.onMessage.removeListener(responseListener);
            resolve({ ok: false, timeout: true, error: "Download timeout (15min)" });
          }
        }
      }, IMG_CHECK_INTERVAL_MS);
    };

    // Primeira verificação após 2 minutos
    setTimeout(async () => {
      if (resolved) return;
      const status = await checkRealDownloadStatus(requestId);
      if (status.status === "complete") {
        if (!resolved) {
          resolved = true;
          chrome.runtime.onMessage.removeListener(responseListener);
          resolve({ ok: true, success: true });
        }
      } else if (status.status === "interrupted") {
        if (!resolved) {
          resolved = true;
          chrome.runtime.onMessage.removeListener(responseListener);
          resolve({ ok: false, success: false, error: status.error || "Download interrupted" });
        }
      } else {
        if (!resolved) scheduleImgCheck();
      }
    }, 2 * 60 * 1000);
  });

  const MAX_IMG_RETRIES = 3;
  const IMG_RETRY_BASE_MS = 3000;
  let imgConsecutiveFailures = 0;

  // Retry com backoff exponencial para imagens
  async function downloadOneImageWithRetry(url, num, filename) {
    for (let attempt = 1; attempt <= MAX_IMG_RETRIES; attempt++) {
      const resp = await downloadOneImage(url, num, filename);

      if (resp?.ok && resp?.success && !resp?.timeout) {
        imgConsecutiveFailures = 0;
        return resp;
      }
      if (resp?.skipped) return resp;

      // Falha — decide se retry ou desiste
      if (attempt < MAX_IMG_RETRIES) {
        const delayMs = IMG_RETRY_BASE_MS * Math.pow(2, attempt - 1);
        const reason = resp?.timeout ? "timeout" : (resp?.error || "failed");
        log(`⚠️ Image ${num}: attempt ${attempt}/${MAX_IMG_RETRIES} failed (${reason}). Retrying in ${Math.round(delayMs/1000)}s...`, "warning");
        await new Promise(r => setTimeout(r, delayMs));
      } else {
        imgConsecutiveFailures++;
        return resp;
      }
    }
    return { ok: false, error: "Max retries reached" };
  }

  let imgActiveWorkers = CONCURRENT_DOWNLOADS;

  async function imageDownloadWorker() {
    while (imgDlIndex < resolvedImagePlan.length) {
      const item = resolvedImagePlan[imgDlIndex++];
      if (!item) break;
      const { promptIndex, num, url, filename } = item;

      log(`⏳ Downloading image ${num}/${totalInPlan}...`, "info");
      const resp = await downloadOneImageWithRetry(url, num, filename);

      if (resp?.ok && resp?.success && !resp?.timeout) {
        ok += 1;
        log(`✅ Image ${num} downloaded`, "success");
      } else if (resp?.skipped) {
        ok += 1;
        log(`⏭️ Image ${num} already downloaded`, "info");
      } else if (resp?.timeout) {
        fail += 1;
        const promptText = prompts[promptIndex] || "";
        downloadGaps.push({ index: promptIndex, number: num, reason: "DOWNLOAD_TIMEOUT", error: "Download timeout", promptText });
        if (!automationState.failedPrompts) automationState.failedPrompts = {};
        automationState.failedPrompts[promptIndex] = { reason: "DOWNLOAD_TIMEOUT", error: "Download timeout", text: promptText, timestamp: Date.now() };
        log(`⏳ Image ${num}: timeout after ${MAX_IMG_RETRIES} attempts`, "warning");
      } else {
        fail += 1;
        const promptText = prompts[promptIndex] || "";
        downloadGaps.push({ index: promptIndex, number: num, reason: "DOWNLOAD_FAILED", error: resp?.error || "unknown", promptText });
        if (!automationState.failedPrompts) automationState.failedPrompts = {};
        automationState.failedPrompts[promptIndex] = { reason: "DOWNLOAD_FAILED", error: resp?.error || "unknown", text: promptText, timestamp: Date.now() };
        log(`❌ Image ${num}: failed after ${MAX_IMG_RETRIES} attempts (${resp?.error || "unknown"})`, "error");
      }

      automationState.stats.downloaded = ok;
      automationState.stats.failed = fail;
      const done = ok + fail;
      if (done % 10 === 0 || done === resolvedImagePlan.length) {
        log(`📥 Progress: ${done}/${resolvedImagePlan.length} images processed...`, "info");
        updateProgress();
      }
    }
  }

  // Lança N workers em paralelo
  const imgWorkers = [];
  for (let w = 0; w < CONCURRENT_DOWNLOADS; w++) {
    imgWorkers.push(imageDownloadWorker());
  }
  await Promise.all(imgWorkers);

  log(`🏁 Downloads finished: ${ok}/${totalInPlan}`, "success");

  automationState.phase = "complete";
  // v6.3.1 — solta o keepalive (chrome.power mantém a TELA acesa;
  // deixar ligado após o fim seria pior que o problema original).
  try { chrome.runtime.sendMessage({ action: "FF_BATCH_END" }).catch(() => {}); } catch {}
  automationState.isRunning = false;
  automationState.statusTitle = "Download finalizado";
  automationState.statusDetail = "";
  automationState.currentIndex = totalInPlan;
  automationState.stats.downloaded = ok;
  automationState.stats.failed = fail;
  updateProgress();

  // ===== RELATÓRIO FINAL =====
  if (downloadGaps.length > 0) {
    log("━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━", "warning");
    log(`⚠️ FAILED/MISSING: ${downloadGaps.length} prompt(s)`, "warning");
    
    const gapNumbers = downloadGaps.map(g => g.number).sort((a,b) => a-b);
    log(`📋 Missing prompt numbers: ${gapNumbers.join(', ')}`, "warning");
    
    const failedPromptsText = downloadGaps.map(g => g.promptText).filter(Boolean).join('\n');
    
    try {
      chrome.runtime.sendMessage({
        action: "downloadComplete",
        tabId: currentTabId,
        stats: { downloaded: ok, total: totalInPlan, failed: downloadGaps.length },
        gaps: downloadGaps,
        gapNumbers: gapNumbers,
        failedPromptsText: failedPromptsText
      });
    } catch {}
    
    // ===== AUTO MODE: Auto-retry para IMAGENS =====
    if (automationState.autoMode && failedPromptsText.trim()) {
      const retryCount = (automationState.autoModeRetryCount || 0) + 1;
      const MAX_RETRIES = 10; // Limite máximo de retries
      
      if (retryCount <= MAX_RETRIES) {
        log("━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━", "info");
        log(`🤖 AUTO MODE: ${downloadGaps.length} image(s) failed, preparing retry #${retryCount}...`, "info");
        log(`⏳ Waiting 30 seconds before retry...`, "info");
        log("━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━", "info");
        
        // Aguarda 30 segundos antes de iniciar retry (tempo para imagens processarem)
        await sleep(30000);
        
        if (automationState.autoMode) {
          const failedPrompts = downloadGaps.map(g => g.promptText).filter(Boolean);
          
          // Constrói promptNumberMap para o retry manter numeração original
          const retryNumberMap = {};
          downloadGaps.forEach((g, idx) => {
            if (g.number) {
              retryNumberMap[idx] = g.number;
            }
          });
          
          log(`🚀 AUTO MODE: Starting retry #${retryCount} with ${failedPrompts.length} prompt(s)...`, "success");
          
          // Notifica o popup para reiniciar contagem regressiva
          try {
            chrome.runtime.sendMessage({
              action: "autoRetryStarted",
              tabId: currentTabId,
              retryCount: retryCount,
              batchNumber: (automationState.settings?.batchNumber || 1) + 1,
              prompts: failedPrompts
            });
          } catch {}
          
          // Inicia nova automação com os prompts falhados E numeração original
          await startAutomation(failedPrompts, {
            ...automationState.settings,
            autoMode: true,
            retryCount: retryCount,
            batchNumber: (automationState.settings?.batchNumber || 1) + 1,
            promptNumberMap: retryNumberMap
          });
        }
      } else {
        log("━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━", "error");
        log(`❌ AUTO MODE: Max retries (${MAX_RETRIES}) reached!`, "error");
        log(`⚠️ ${downloadGaps.length} image(s) could not be downloaded after ${MAX_RETRIES} attempts.`, "warning");
        log("💡 Copy the failed prompts and try again manually.", "info");
        log("━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━", "error");
      }
    } else {
      log("💡 Tip: Copy failed prompts from popup to retry", "info");
    }
    log("━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━", "warning");
  } else {
    try {
      chrome.runtime.sendMessage({
        action: "downloadComplete",
        tabId: currentTabId,
        stats: { downloaded: ok, total: totalInPlan, failed: 0 },
        gaps: [],
        gapNumbers: []
      });
    } catch {}
    
    // ===== AUTO MODE: Complete! =====
    if (automationState.autoMode) {
      log("━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━", "success");
      log(`🎉 AUTO MODE COMPLETE!`, "success");
      log(`📦 All images processed successfully!`, "success");
      log("━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━", "success");
    }
  }

  return { ok: true, okCount: ok, failCount: fail, total: downloadPlan.length, folderName: effectiveFolder, gaps: downloadGaps };
}


// /FF_IMAGES_DOWNLOADER_V3
// ================================


chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  // Background wait relay — resolves pending wait() promises
  if (message.type === 'FF_WAIT_DONE') {
    const resolve = _ffPendingWaits.get(message.requestId);
    if (resolve) {
      _ffPendingWaits.delete(message.requestId);
      resolve();
    }
    return false;
  }

  // PING deve ser respondido SINCRONAMENTE
  if (message.action === "PING") {
    sendResponse({ ok: true });
    return false;
  }
  
  // UPDATE_DELAY - atualiza delay em tempo real
  if (message.action === "UPDATE_DELAY") {
    if (message.delay && automationState.settings) {
      automationState.settings.delay = message.delay;
    }
    sendResponse({ ok: true });
    return false;
  }

  // Demais ações são assíncronas
  (async () => {
    try {
      if (message.action === "startAutomation") {
        await startAutomation(message.prompts || [], message.settings || {});
        sendResponse({ ok: true });
        return;
      }

      if (message.action === "stopAutomation") {
        stopAutomation();
        sendResponse({ ok: true });
        return;
      }

      if (message.action === "downloadAll") {
        
        // FF_IMAGES_HOOK_V3
        try {
          if (typeof ff_isImagesPageV3 === "function" && ff_isImagesPageV3() && !(typeof ff_isVideosPageV3 === "function" && ff_isVideosPageV3())) {
            const total = Number(message?.totalImages || message?.total || 0) || null;
            await ff_downloadAllImagesV3({ quality: "1k", total, folderName: message.folderName });
            try { sendResponse({ ok: true, mode: "images" }); } catch {}
            return true; // IMPORTANTE: retorna aqui, não continua para vídeos
          }
        } catch (e) {
          // Se der erro nas imagens MAS é página de imagens, não tenta vídeos
          if (typeof ff_isImagesPageV3 === "function" && ff_isImagesPageV3()) {
            try { sendResponse({ ok: false, error: e?.message || "Image download failed" }); } catch {}
            return true;
          }
        }
        // /FF_IMAGES_HOOK_V3
        
        // Só chega aqui se NÃO for página de imagens
        await downloadAllVideos(message.folderName);
        sendResponse({ ok: true });
        return;
      }

      // Emergency Download - baixa tudo da página sem verificação de automação
      if (message.action === "emergencyDownload") {
        // v6.3.1 — garante currentTabId antes de qualquer log (mesmo fix do startAutomation)
        if (!currentTabId) {
          for (let attempt = 0; attempt < 10; attempt++) {
            try {
              const response = await chrome.runtime.sendMessage({ action: "GET_TAB_ID" });
              if (response?.ok && response?.tabId) {
                currentTabId = response.tabId;
                tabIdReady = true;
                break;
              }
            } catch (e) {}
            await new Promise(r => setTimeout(r, 200));
          }
        }

        log("━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━", "warning");
        log("🚨 EMERGENCY DOWNLOAD (All Media)", "warning");
        log("━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━", "warning");
        
        const folderName = message.folderName || "flow-download";

        await emergencyDownloadAll(folderName);

        sendResponse({ ok: true });
        return;
      }

      // Comando do background para executar próximo passo
      if (message.action === "TICK") {
        // Usado pelo background para manter automação ativa
        sendResponse({ ok: true, isRunning: automationState.isRunning });
        return;
      }

      // Retorna lista de prompts falhados
      if (message.action === "GET_FAILED_PROMPTS") {
        const failedPrompts = automationState.failedPrompts || {};
        const prompts = automationState.prompts || [];
        
        const gaps = Object.entries(failedPrompts).map(([idx, info]) => ({
          index: Number(idx),
          number: Number(idx) + 1,
          reason: info.reason,
          promptText: info.text || prompts[Number(idx)] || ""
        }));
        
        const gapNumbers = gaps.map(g => g.number).sort((a,b) => a-b);
        const failedPromptsText = gaps.map(g => g.promptText).filter(Boolean).join('\n');
        
        sendResponse({
          ok: true,
          gaps,
          gapNumbers,
          failedPromptsText,
          totalPrompts: prompts.length
        });
        return;
      }

      // Export URLs - Gera lista de URLs para download manual
      if (message.action === "exportUrls") {
        const folderName = message.folderName || "flow-export";
        log("📋 Exporting URLs for manual download...", "info");
        
        try {
          const result = await exportUrlsForManualDownload(folderName);
          sendResponse(result);
        } catch (e) {
          sendResponse({ ok: false, error: e?.message || "Export failed" });
        }
        return;
      }

      sendResponse({ ok: false });
    } catch (e) {
      sendResponse({ ok: false, error: e.message });
    }
  })();
  
  return true; // async para as demais ações
});

// ===================================================================
// AUTO-RESUME (quando você sai da página e volta / recarrega)
// ===================================================================

(async function autoResume() {
  // Aguarda um pouco para garantir que o script está totalmente carregado
  await new Promise(resolve => setTimeout(resolve, 1000));
  
  try {
    // Se já está executando, não faz nada
    if (automationState.isExecuting || automationState.isRunning) {
      return;
    }
    
    const session = await loadSession();
    if (!session?.isRunning) return;
    
    // Verifica se a sessão não é muito antiga (mais de 2 horas)
    const sessionAge = Date.now() - (session.savedAt || 0);
    if (sessionAge > 2 * 60 * 60 * 1000) {
      log("⚠️ Old session found (>2h), clearing...", "warning");
      await clearSession();
      return;
    }

    // Marca como executando para evitar duplicação
    automationState.isExecuting = true;

    // Reidrata estado
    automationState = {
      ...automationState,
      ...session,
      isExecuting: true,
      stats: session.stats || automationState.stats,
      prompts: session.prompts || [],
      settings: session.settings || {},
      capturedUrls: session.capturedUrls || [],
      promptUrlMap: session.promptUrlMap || {},
      failedPrompts: session.failedPrompts || {},
      currentIndex: typeof session.currentIndex === "number" ? session.currentIndex : -1
    };

    // Se o user saiu e voltou, a automação continua daqui
    log("🔁 Session found. Resuming automation automatically...", "info");
    updateProgress();

    if (automationState.phase === "sending") {
      const nextIndex = (automationState.currentIndex ?? -1) + 1;
      await phase1_SendAllPrompts(nextIndex);
      if (!automationState.isRunning) return;
      // Não chama phase2 - URLs são capturadas durante o envio
      automationState.phase = "ready";
      updateProgress();
      log("✅ Resume complete. Ready to download.", "success");
      return;
    }

    if (automationState.phase === "waiting") {
      // Se estava em waiting, vai direto para ready
      // O scan será feito apenas se não tiver URLs ao clicar em Baixar
      automationState.phase = "ready";
      updateProgress();
      log("✅ Session recovered. Click Download All.", "success");
      return;
    }

    if (automationState.phase === "ready") {
      log("✅ Session was already READY. Click Download All.", "success");
      return;
    }

    if (automationState.phase === "downloading") {
      log("⚠️ Session was downloading. (For safety, not restarting download automatically.)", "warning");
      return;
    }
  } catch (e) {
  } finally {
    automationState.isExecuting = false;
  }
})();

// ===================================================================
// EMERGENCY DOWNLOAD - Baixa tudo na ordem da página (sem automação)
// ===================================================================
//
// v6.1.9 — reescrito. O que estava quebrado e por quê:
//
// 1. DOMÍNIO. Os coletores só aceitavam flow-content.google,
//    storage.googleapis.com e googleusercontent.com. O Flow passou a
//    servir as mídias por https://flow.google.com/asb/<token>=<sufixo>,
//    que não casava com filtro nenhum — daí o botão não achar nada.
//
// 2. SUFIXO. Na URL /asb/ o sufixo define o que o servidor entrega:
//       =s0    imagem em resolução original
//       =s1600 imagem limitada a 1600px
//       =m22   vídeo 720p        =m18  vídeo 360p
//       =mm    só o frame de capa (dá HTTP 400 se baixado)
//    O mesmo token com sufixos diferentes é a MESMA mídia, então a
//    deduplicação é feita pelo token, não pela URL inteira.
//
// 3. MODO. Na grade, um vídeo é renderizado como <img> com o frame de
//    capa; só o item aberto no player vira <video>. Adivinhar o modo
//    do projeto fazia 50 vídeos serem tratados como imagens e baixar
//    só as miniaturas. Agora cada mídia é testada individualmente
//    carregando um <video> oculto: elementos de mídia não sofrem
//    restrição de CORS para tocar, então o próprio navegador responde
//    se aquele token é vídeo. Projetos mistos passam a funcionar.
//
// Formato antigo (flow-content.google, storage.googleapis.com) segue
// aceito: essas URLs são assinadas e usadas como estão.
// ===================================================================

// v6.2.4 — sufixos vistos no DOM para cada mídia.
// A capa de um VÍDEO vem com "=mm"; miniatura de imagem vem com "=s1600-rw".
// É um sinal determinístico, de graça, e não falha por tempo — ao contrário
// da sondagem por elemento <video>, cujo estouro de tempo sempre erra para o
// lado "imagem" (foi o que fez 26 vídeos baixarem como .jpg).
const FF_SUFIXOS = new Map();

const FF_ASB_RE = /https:\/\/(?:flow\.google\.com|lh\d\.googleusercontent\.com)\/asb\/[A-Za-z0-9_\-]+(?:=[A-Za-z0-9\-]+)?/i;
const FF_LEGACY_RE = /https:\/\/(?:flow-content\.google\/(?:image|video)\/[0-9a-f-]{36}[^"'\s\\)]*|storage\.googleapis\.com\/[^"'\s\\)]+|[a-z0-9.-]*googleusercontent\.com\/[^"'\s\\)]+)/i;

// Extrai uma URL de mídia de qualquer string, ou null
function ffExtrairMidia(u) {
  if (!u || typeof u !== "string" || !u.startsWith("http")) return null;
  const asb = u.match(FF_ASB_RE);
  if (asb) {
    if (/\/ogw\//.test(asb[0])) return null;   // avatar da conta Google
    return { url: asb[0], asb: true, base: asb[0].split("=")[0], sufixo: (asb[0].split("=")[1] || "") };
  }
  const leg = u.match(FF_LEGACY_RE);
  if (leg) {
    if (/\/ogw\//.test(leg[0])) return null;
    return { url: leg[0], asb: false, base: leg[0].split("?")[0] };
  }
  return null;
}

// Descarta ícones e avatares pelo tamanho renderizado
function ffMidiaGrande(el) {
  if (!el) return true;
  const l = el.naturalWidth || el.videoWidth || el.clientWidth || 0;
  const a = el.naturalHeight || el.videoHeight || el.clientHeight || 0;
  return !(l && l < 150 && a && a < 150);
}

// Pergunta ao navegador se o token é vídeo. Elementos de mídia tocam
// cross-origin sem CORS, então isso funciona onde fetch é bloqueado.
// v6.2.6 — sonda por URL COMPLETA. Antes só sabia montar base+"=m18", que
// existe apenas no formato /asb/. Logo depois de gerar, a página ainda usa as
// URLs assinadas frescas (flow-content.google/image/{uuid}) e o /asb/ ainda não
// apareceu — por isso o botão só acertava depois de um F5.
function ffTestarVideoUrl(url, timeout = 6000) {
  return new Promise((resolve) => {
    const v = document.createElement("video");
    v.preload = "metadata";
    v.muted = true;
    v.style.cssText = "position:fixed;left:-9999px;width:1px;height:1px";
    let feito = false;
    const encerrar = (ehVideo, dur) => {
      if (feito) return;
      feito = true;
      clearTimeout(t);
      try { v.removeAttribute("src"); v.remove(); } catch (_) {}
      resolve({ video: !!ehVideo, duracao: dur || 0 });
    };
    const t = setTimeout(() => encerrar(false), timeout);
    v.addEventListener("loadedmetadata", () => encerrar(true, v.duration));
    v.addEventListener("error", () => encerrar(false));
    try {
      document.body.appendChild(v);
      v.src = url;
    } catch (_) { encerrar(false); }
  });
}

function ffTestarVideo(base, timeout = 6000) {
  return ffTestarVideoUrl(base + "=m18", timeout);
}


// Varre o DOM na ordem do documento
function ffVarrerMidias() {
  const achados = [];
  const push = (u, el) => {
    const m = ffExtrairMidia(u);
    if (m && m.asb && m.sufixo) {
      const s = FF_SUFIXOS.get(m.base) || new Set();
      s.add(m.sufixo);
      FF_SUFIXOS.set(m.base, s);
    }
    if (m && ffMidiaGrande(el)) {
      m.el = el;
      achados.push(m);
    }
  };
  document.querySelectorAll("img, video, source").forEach((el) => {
    push(el.currentSrc, el);
    push(el.src, el);
    if (el.srcset) el.srcset.split(",").forEach((p) => push(p.trim().split(" ")[0], el));
    push(el.getAttribute("data-src"), el);
    push(el.getAttribute("data-url"), el);
    push(el.getAttribute("poster"), el);
  });
  document.querySelectorAll('[style*="asb/"], [style*="background-image"]').forEach((el) => {
    const m = (el.getAttribute("style") || "").match(/url\(["']?(https?:\/\/[^"')\s]+)/i);
    if (m) push(m[1], el);
  });
  document.querySelectorAll('a[href*="/asb/"], a[href*=".mp4"], a[href*="flow-content.google"]').forEach((a) => {
    push(a.href, null);
  });
  return achados;
}

// Escolhe o painel que realmente contém as mídias, em vez de rolar todos
function ffPainelDasMidias() {
  const candidatos = [];
  document.querySelectorAll("*").forEach((el) => {
    if (el.scrollHeight <= el.clientHeight + 80) return;
    const ov = window.getComputedStyle(el).overflowY;
    if (ov === "auto" || ov === "scroll") candidatos.push(el);
  });
  let melhor = null, nota = 0;
  for (const el of candidatos) {
    let n = 0;
    el.querySelectorAll("img, video").forEach((m) => {
      if (ffExtrairMidia(m.currentSrc || m.src || m.getAttribute("poster") || "")) n++;
    });
    if (n > nota) { nota = n; melhor = el; }
  }
  return melhor || document.scrollingElement || document.documentElement;
}

// Rola, coleta e classifica. Devolve [{n, base, asb, tipo, url}]
async function ffMapearMidias() {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const vistos = new Map();

  const absorver = () => {
    let novos = 0;
    for (const m of ffVarrerMidias()) {
      if (!vistos.has(m.base)) {
        let promptText = "";
        if (m.el) {
          try {
            const cardText = ff_findCardTextForEl(m.el);
            promptText = ff_extractPromptFromMixedText(cardText);
          } catch (_) {}
        }
        vistos.set(m.base, { base: m.base, asb: m.asb, url: m.url, ordem: vistos.size, el: m.el, promptText });
        novos++;
      }
    }
    return novos;
  };

  const painel = ffPainelDasMidias();
  try { painel.scrollTop = 0; } catch (_) {}
  window.scrollTo(0, 0);
  await sleep(500);
  absorver();

  log("📜 Scanning (scroll)...", "info");
  let anterior = -1, semNovidade = 0;
  for (let i = 0; i < 600; i++) {
    try { painel.scrollTop += Math.max(painel.clientHeight * 0.6, 300); } catch (_) {}
    await sleep(500);
    if (absorver()) {
      semNovidade = 0;
      log(`📜 ${vistos.size} media found...`, "info");
    } else {
      semNovidade++;
    }
    const parou = painel.scrollTop === anterior;
    anterior = painel.scrollTop;
    if (parou && semNovidade >= 3) break;
    if (semNovidade >= 12) break;
  }
  try { painel.scrollTop = 0; } catch (_) {}
  window.scrollTo(0, 0);
  await sleep(400);
  absorver();

  // A tela lista da mais recente para a mais antiga: inverte para
  // que 0001 seja a primeira mídia gerada.
  const itens = [...vistos.values()]
    .sort((a, b) => b.ordem - a.ordem)
    .map((x, i) => ({ n: i + 1, base: x.base, asb: x.asb, url: x.url, tipo: "imagem", promptText: x.promptText || "" }));

  // Classificação individual (projetos mistos funcionam)
  log(`🔍 Identifying video vs image (${itens.length})...`, "info");

  // Passo 1 — sinal determinístico do DOM: capa de vídeo usa "=mm".
  let porSufixo = 0;
  for (const it of itens) {
    if (!it.asb) {
      if (/\/video\/|\.mp4/i.test(it.url)) { it.tipo = "video"; it.resolvido = true; }
      // /image/ NÃO é prova de que seja imagem: o quadro de um vídeo recém
      // gerado chega assim. Fica pendente para a sondagem decidir.
      continue;
    }
    const s = FF_SUFIXOS.get(it.base);
    if (s && s.has("mm")) { it.tipo = "video"; it.resolvido = true; porSufixo++; }
  }
  if (porSufixo) log(`🔍 ${porSufixo} video(s) identified by suffix`, "info");

  // Passo 2 — sondagem só para o que sobrou. Concorrência 2 (era 4) e tempo
  // maior, porque o estouro de tempo é o que gera falso "imagem".
  const pendentes = itens.filter((it) => !it.resolvido);
  for (let i = 0; i < pendentes.length; i += 2) {
    await Promise.all(pendentes.slice(i, i + 2).map(async (it) => {
      const alvo = it.asb ? (it.base + "=m18") : it.url.replace("/image/", "/video/");
      const r = await ffTestarVideoUrl(alvo, 10000);
      if (r.video) {
        it.tipo = "video";
        it.duracao = r.duracao;
        if (!it.asb) it.urlVideo = alvo;   // guarda a URL que realmente serve
      }
      it.resolvido = true;
    }));
    if ((i / 2) % 5 === 0) log(`🔍 ${Math.min(i + 2, pendentes.length)}/${pendentes.length}`, "info");
  }

  // Passo 3 — segunda chance para os que ficaram como "imagem". Um vídeo pode
  // ter estourado o tempo; uma imagem nunca vira vídeo por insistência.
  const duvidosos = itens.filter((it) => it.asb && it.tipo === "imagem");
  if (duvidosos.length) {
    log(`🔍 Rechecking ${duvidosos.length} item(s)...`, "info");
    let corrigidos = 0;
    for (const it of duvidosos) {
      const alvo = it.asb ? (it.base + "=m18") : it.url.replace("/image/", "/video/");
      const r = await ffTestarVideoUrl(alvo, 15000);
      if (r.video) {
        it.tipo = "video";
        it.duracao = r.duracao;
        if (!it.asb) it.urlVideo = alvo;
        corrigidos++;
      }
    }
    if (corrigidos) log(`🔍 ${corrigidos} reclassified as video`, "warning");
  }

  return itens;
}

// Monta a URL de download conforme o tipo
function ffUrlDownload(it, qualidadeVideo) {
  if (!it.asb) return it.urlVideo || it.url;        // formato antigo, já assinado
  if (it.tipo === "video") return it.base + "=" + (qualidadeVideo || "m22");
  return it.base + "=s0";                            // imagem em resolução original
}

// v6.1.9 — mesmo padrão já usado pela automação (ver sendDownloadRequest).
// O background responde por DOIS caminhos: chrome.tabs.sendMessage com
// FF_DOWNLOAD_RESPONSE + requestId, e sendResponse. Depender só do
// sendResponse é frágil: em lote a resposta se perde, o chamador conclui
// "falhou" e dispara a tentativa seguinte — que baixa o MESMO vídeo de novo.
// Foi o que gerou 100 arquivos para 50 vídeos.
function ffPedirDownload(acao, url, filename, folderName, timeoutMs = 5 * 60 * 1000) {
  return new Promise((resolve) => {
    let resolvido = false;
    const requestId = `em_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;

    const encerrar = (resposta) => {
      if (resolvido) return;
      resolvido = true;
      try { chrome.runtime.onMessage.removeListener(ouvinte); } catch (_) {}
      clearTimeout(timer);
      resolve(resposta);
    };

    const ouvinte = (msg) => {
      if (msg?.type === "FF_DOWNLOAD_RESPONSE" && msg?.requestId === requestId) {
        encerrar(msg.response || { ok: true, success: true });
      }
    };
    chrome.runtime.onMessage.addListener(ouvinte);

    const timer = setTimeout(() => {
      encerrar({ ok: false, success: false, error: "timeout" });
    }, timeoutMs);

    try {
      chrome.runtime.sendMessage(
        { action: acao, url, filename, folderName, requestId },
        (resposta) => {
          const err = chrome.runtime.lastError;   // canal fechado: ignora, o ouvinte cobre
          if (!err && resposta) encerrar(resposta);
        }
      );
    } catch (e) {
      encerrar({ ok: false, success: false, error: String(e?.message || e) });
    }
  });
}

// Função principal: mapeia e baixa tudo, imagens e vídeos juntos
async function emergencyDownloadAll(folderName) {
  sessionFileNamesMap.clear();
  const itens = await ffMapearMidias();
  if (!itens.length) {
    log("❌ No media found on page!", "error");
    return;
  }

  const nVid = itens.filter((i) => i.tipo === "video").length;
  const nImg = itens.length - nVid;
  log(`✅ Found ${itens.length} media: ${nImg} images, ${nVid} videos`, "success");

  try { await chrome.runtime.sendMessage({ action: "FF_BATCH_START" }); } catch (_) {}

  const MIN_IMG = 20 * 1024;
  const MIN_VID = 100 * 1024;

  let ok = 0;
  const falhas = [];

  // ===== WORKER CONCORRENTE (igual ao auto mode) =====
  // v6.3.1 — substituído o for-loop serial (1 por vez + sleep 300ms) pelo
  // mesmo sistema de workers do auto mode: N downloads simultâneos, cada
  // worker pega o próximo ao terminar. Muito mais rápido para lotes grandes.
  const CONCURRENT = getOptimalConcurrency();
  log(`🚀 Starting emergency download (${CONCURRENT} at a time)...`, "info");

  let itemIndex = 0;

  async function emergencyWorker() {
    while (itemIndex < itens.length) {
      const it = itens[itemIndex++];
      if (!it) break;

      log(`⏳ ${it.tipo} ${it.n}/${itens.length}...`, "info");

      let feito = false;
      let ultimoErro = "unknown";

      // ===== v6.3.1 — ESTRATÉGIA VÍDEO-PRIMEIRO PARA URLs ASB =====
      // O classificador pode errar em projetos mistos quando o probe de =m18
      // estoura o timeout e o item fica como "imagem" mesmo sendo vídeo.
      // Para URLs /asb/, tentamos sempre as URLs de vídeo primeiro.
      // Se ambas retornarem 404/falha de URL, aí sim baixamos como imagem.
      // Para URLs legado (não-asb), confiamos na classificação do DOM.

      const promptText = it.promptText || "";
      const baseVidName = promptText ? ff_sanitizePromptFilename(promptText, "mp4", sessionFileNamesMap) : `video_${String(it.n).padStart(4, "0")}.mp4`;
      const baseImgName = promptText ? ff_sanitizePromptFilename(promptText, "jpg", sessionFileNamesMap) : `image_${String(it.n).padStart(4, "0")}.jpg`;

      if (it.asb) {
        // --- Passo A: tenta 720p ---
        const urlV22 = it.base + "=m22";
        const filenameV22 = `${folderName}/${baseVidName}`;
        try {
          const resp = await ffPedirDownload("downloadVideo", urlV22, filenameV22, folderName);
          if (resp?.ok && resp?.success) {
            const tam = typeof resp.fileSize === "number" ? resp.fileSize : -1;
            if (tam < 0 || tam >= MIN_VID) {
              ok++;
              feito = true;
              log(`✅ video ${it.n} OK (720p)`, "success");
            }
          }
        } catch (_) {}

        // --- Passo B: tenta 360p se 720p falhou ---
        if (!feito) {
          const urlV18 = it.base + "=m18";
          const filenameV18 = `${folderName}/${baseVidName}`;
          try {
            const resp = await ffPedirDownload("downloadVideo", urlV18, filenameV18, folderName);
            if (resp?.ok && resp?.success) {
              const tam = typeof resp.fileSize === "number" ? resp.fileSize : -1;
              if (tam < 0 || tam >= MIN_VID) {
                ok++;
                feito = true;
                log(`✅ video ${it.n} OK (360p)`, "success");
              }
            }
          } catch (_) {}
        }

        // --- Passo C: é imagem (vídeo não existe para esta URL) ---
        if (!feito) {
          const tentativasImg = [ffUrlDownload(it), it.base + "=s1600"];
          const filenameImg = `${folderName}/${baseImgName}`;
          for (const url of tentativasImg) {
            try {
              const resp = await ffPedirDownload("downloadImage", url, filenameImg, folderName);
              if (resp?.ok && resp?.success) {
                const tam = typeof resp.fileSize === "number" ? resp.fileSize : -1;
                if (tam >= 0 && tam < MIN_IMG) { ultimoErro = `too small (${tam}b)`; continue; }
                ok++;
                feito = true;
                log(`✅ image ${it.n} OK`, "success");
                break;
              }
              ultimoErro = resp?.error || "failed";
              const falhaDaUrl = /HTTP|not found|404|403|400|interrupted|too small/i.test(ultimoErro);
              if (!falhaDaUrl) break;
            } catch (e) { ultimoErro = e?.message || "error"; break; }
          }
        }

      } else {
        // URLs legado (não-asb): mantém comportamento classificado
        const ehVideo = it.tipo === "video";
        const ext = ehVideo ? "mp4" : "jpg";
        const prefixo = ehVideo ? "video" : "image";
        const baseName = promptText ? ff_sanitizePromptFilename(promptText, ext, sessionFileNamesMap) : `${prefixo}_${String(it.n).padStart(4, "0")}.${ext}`;
        const filename = `${folderName}/${baseName}`;
        const minimo = ehVideo ? MIN_VID : MIN_IMG;
        const tentativas = ehVideo
          ? [it.urlVideo || it.url.replace("/image/", "/video/"), it.url]
          : [ffUrlDownload(it), it.url];

        for (const url of tentativas) {
          try {
            const resp = await ffPedirDownload(
              ehVideo ? "downloadVideo" : "downloadImage",
              url, filename, folderName
            );
            if (resp?.ok && resp?.success) {
              const tam = typeof resp.fileSize === "number" ? resp.fileSize : -1;
              if (tam >= 0 && tam < minimo) { ultimoErro = `too small (${tam}b)`; continue; }
              ok++;
              feito = true;
              log(`✅ ${prefixo} ${it.n} OK`, "success");
              break;
            }
            ultimoErro = resp?.error || "failed";
            const falhaDaUrl = /HTTP|not found|404|403|400|interrupted|too small/i.test(ultimoErro);
            if (!falhaDaUrl) break;
          } catch (e) { ultimoErro = e?.message || "error"; break; }
        }
      }

      if (!feito) {
        falhas.push({ n: it.n, tipo: it.tipo, erro: ultimoErro });
        log(`❌ ${it.tipo} ${it.n}: ${ultimoErro}`, "error");
      }

      // Progresso a cada 10 itens
      const done = ok + falhas.length;
      if (done % 10 === 0 || done === itens.length) {
        log(`📥 Progress: ${done}/${itens.length} processed...`, "info");
      }
    }
  }

  // Lança N workers em paralelo
  const workers = [];
  for (let w = 0; w < CONCURRENT; w++) {
    workers.push(emergencyWorker());
  }
  await Promise.all(workers);

  try { await chrome.runtime.sendMessage({ action: "FF_BATCH_END" }); } catch (_) {}

  log("━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━", "success");
  log(`✅ EMERGENCY DOWNLOAD COMPLETE: ${ok}/${itens.length}`, "success");
  if (falhas.length) {
    log(`⚠️ ${falhas.length} failed: ${falhas.map((f) => f.n).join(", ")}`, "warning");
  }
  log("━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━", "success");
}

// Mantidos por compatibilidade: agora ambos delegam para a função
// unificada, que classifica cada mídia individualmente.
async function emergencyDownloadVideos(folderName) {
  return emergencyDownloadAll(folderName);
}

async function emergencyDownloadImages(folderName) {
  return emergencyDownloadAll(folderName);
}


// ===== EXPORT URLs FOR MANUAL DOWNLOAD =====
async function exportUrlsForManualDownload(folderName) {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  
  log("📋 Scanning page for all media...", "info");
  
  // Detecta se é página de imagens ou vídeos
  const isImages = typeof ff_isImagesPageV3 === "function" && ff_isImagesPageV3();
  const isVideos = typeof ff_isVideosPageV3 === "function" && ff_isVideosPageV3();
  
  const collectedItems = [];
  const seenUrls = new Set();
  
  const scrollContainer = document.querySelector(".sc-c884da2c-6") || document.documentElement;
  
  // Função para coletar vídeos
  const collectVideos = () => {
    document.querySelectorAll("video").forEach(v => {
      const src = v.currentSrc || v.src || "";
      if (src && src.startsWith("http") && isValidMediaUrl(src) && !seenUrls.has(src)) {
        seenUrls.add(src);
        
        // Tenta extrair o prompt
        let prompt = "";
        try {
          let card = v;
          for (let j = 0; j < 10; j++) card = card?.parentElement;
          const promptEl = card?.querySelector('.sc-e6a99d5c-3');
          prompt = promptEl?.innerText?.trim()?.substring(0, 100) || "";
        } catch {}
        
        collectedItems.push({ url: src, prompt, type: "video" });
      }
    });
  };
  
  // Função para coletar imagens
  const collectImages = () => {
    document.querySelectorAll('img[src*="storage.googleapis.com"], img[src*="trpc/media"], img[src*="/asb/"], img[src*="flow-content.google"]').forEach(img => {
      const src = img.currentSrc || img.src || "";
      if (src && src.startsWith("http") && !seenUrls.has(src)) {
        const r = img.getBoundingClientRect();
        // Só pega imagens grandes (não ícones)
        if (r.width > 100 && r.height > 100) {
          seenUrls.add(src);
          
          // Tenta extrair o prompt
          let prompt = "";
          try {
            let card = img;
            for (let j = 0; j < 10; j++) card = card?.parentElement;
            const promptEl = card?.querySelector('.sc-e6a99d5c-3') || 
                            card?.querySelector('button[class*="sc-"]');
            prompt = promptEl?.innerText?.trim()?.substring(0, 100) || "";
          } catch {}
          
          collectedItems.push({ url: src, prompt, type: "image" });
        }
      }
    });
  };
  
  // Começa do topo
  scrollContainer.scrollTop = 0;
  await sleep(500);
  
  // Coleta inicial
  if (isImages && !isVideos) {
    collectImages();
  } else {
    collectVideos();
  }
  
  // Scroll para coletar tudo
  let stuck = 0;
  let lastCount = collectedItems.length;
  
  for (let i = 0; i < 5000 && stuck < 15; i++) {
    scrollContainer.scrollTop += 350;
    await sleep(400);
    
    if (isImages && !isVideos) {
      collectImages();
    } else {
      collectVideos();
    }
    
    if (collectedItems.length > lastCount) {
      if (collectedItems.length % 50 === 0) {
        log(`📋 Found ${collectedItems.length} items so far...`, "info");
      }
      lastCount = collectedItems.length;
      stuck = 0;
    } else {
      stuck++;
    }
  }
  
  // Volta ao topo
  scrollContainer.scrollTop = 0;
  
  if (collectedItems.length === 0) {
    return { ok: false, error: "No media found on page" };
  }
  
  // Inverte para ter os mais antigos primeiro (ordem de envio)
  collectedItems.reverse();
  
  // Gera lista com nomes de arquivo
  const ext = isImages && !isVideos ? "png" : "mp4";
  const prefix = isImages && !isVideos ? "image" : "prompt";
  
  // Verifica se temos prompts salvos para usar numeração correta
  const prompts = automationState.prompts || [];
  const promptNumberMap = automationState.promptNumberMap || {};
  const hasCustomNumbering = Object.keys(promptNumberMap).length > 0;
  
  const data = collectedItems.map((item, index) => {
    let num = index + 1;
    
    // Se temos mapeamento customizado (retry), tenta encontrar o número correto
    if (hasCustomNumbering && prompts.length > 0) {
      // Tenta match por prompt
      const itemPromptNorm = ff_normText(item.prompt || "");
      for (let i = 0; i < prompts.length; i++) {
        const savedPromptNorm = ff_normText(prompts[i] || "");
        if (savedPromptNorm && itemPromptNorm && savedPromptNorm.substring(0, 50) === itemPromptNorm.substring(0, 50)) {
          num = promptNumberMap[String(i)] || (i + 1);
          break;
        }
      }
    }
    
    return {
      filename: `${prefix}_${String(num).padStart(4, '0')}.${ext}`,
      url: item.url,
      prompt: item.prompt,
      originalIndex: index
    };
  });
  
  log(`✅ Found ${data.length} items ready for export`, "success");
  
  return { ok: true, data, total: data.length };
}

// tabId já foi inicializado no início do arquivo
