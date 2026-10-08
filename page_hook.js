// Hukam Flow v6.3.1 - Page hook with API RESPONSE INTERCEPTION
// Updated for Google Flow interface (contenteditable + trpc/media URLs)

// =========================================================================
// INTERCEPTOR DE addEventListener — deve rodar ANTES DO ANGULAR (document_start)
// Captura todos os handlers registrados via addEventListener em um WeakMap.
// Usado depois para obter o handler Angular real (padrão __ngUnwrap__) e
// chamá-lo com um Proxy de evento onde isTrusted retorna true, bypassando
// a proteção anti-bot do Google Flow.
// =========================================================================
(function() {
  if (window.__FF_LISTENERS_INIT__) return;
  window.__FF_LISTENERS_INIT__ = true;

  // WeakMap: element → { eventType → [fn, fn, ...] }
  const _listeners = new WeakMap();
  window.__FF_LISTENERS = _listeners;

  const _origAddEL = EventTarget.prototype.addEventListener;
  EventTarget.prototype.addEventListener = function(type, fn, opts) {
    if (fn && type) {
      try {
        let byType = _listeners.get(this);
        if (!byType) { byType = {}; _listeners.set(this, byType); }
        if (!byType[type]) byType[type] = [];
        if (byType[type].indexOf(fn) < 0) byType[type].push(fn);
      } catch (e) {}
    }
    return _origAddEL.call(this, type, fn, opts);
  };

  const _origRemoveEL = EventTarget.prototype.removeEventListener;
  EventTarget.prototype.removeEventListener = function(type, fn, opts) {
    try {
      const byType = _listeners.get(this);
      if (byType && byType[type]) {
        const idx = byType[type].indexOf(fn);
        if (idx >= 0) byType[type].splice(idx, 1);
      }
    } catch (e) {}
    return _origRemoveEL.call(this, type, fn, opts);
  };
})();

(() => {
  try {
    if (window.__FF_HOOK_V612__) return;
    window.__FF_HOOK_V612__ = true;

    // ===== PROMPT INDEX TRACKING (DOM attribute approach) =====
    // content.js sets data-ff-prompt-idx on <html> BEFORE each insertPrompt call.
    // MutationObserver fires as a microtask — well before Angular sends the XHR.
    // This is the only reliable cross-world communication without timing issues.
    window.__FF_SUBMISSION_QUEUE = [];
    window.__FF_CURRENT_PROMPT = null;
    window.__FF_OP_MAP = {}; // operationId UUID → promptIndex

    const _ffObserver = new MutationObserver(() => {
      const idxStr = document.documentElement.getAttribute('data-ff-prompt-idx');
      const idx = (idxStr !== null && idxStr !== '') ? parseInt(idxStr, 10) : -1;
      if (idx >= 0) {
        const text = document.documentElement.getAttribute('data-ff-prompt-text') || '';
        const entry = { promptIndex: idx, promptText: text, ts: Date.now(), fulfilled: false };
        window.__FF_CURRENT_PROMPT = entry;
        // Only push once per index per run (avoid duplicates from multiple attribute writes)
        if (!window.__FF_SUBMISSION_QUEUE.some(e => e.promptIndex === idx && !e.fulfilled)) {
          window.__FF_SUBMISSION_QUEUE.push(entry);
        }
        console.log(`[FF_HOOK] 📌 Tracking prompt ${idx}: "${text.substring(0, 50)}"`);
      }
    });
    _ffObserver.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ['data-ff-prompt-idx']
    });

    // ===== CLIPBOARD HOOK (existing) =====
    const sendClip = (text) => {
      try {
        window.postMessage({ source: "FF_CLIP", text: String(text || ""), ts: Date.now() }, "*");
      } catch {}
    };

    try {
      const cb = navigator.clipboard;
      if (cb && typeof cb.writeText === "function") {
        const orig = cb.writeText.bind(cb);
        cb.writeText = function (t) {
          try { sendClip(t); } catch {}
          return orig(t);
        };
      }
    } catch {}

    try {
      const origExec = typeof document.execCommand === "function" ? document.execCommand.bind(document) : null;
      if (origExec) {
        document.execCommand = function (cmd, ...args) {
          try {
            if (String(cmd).toLowerCase() === "copy") {
              const sel = window.getSelection?.();
              const txt = sel ? String(sel.toString() || "") : "";
              if (txt && txt.length > 20) sendClip(txt);
            }
          } catch {}
          return origExec(cmd, ...args);
        };
      }
    } catch {}

    // ===== API RESPONSE INTERCEPTION (v5.8.1) =====
    
    const sendMedia = (data) => {
      try {
        window.postMessage({ source: "FF_MEDIA", ...data, ts: Date.now() }, "*");
      } catch {}
    };

    const sendNet = (data) => {
      try {
        window.postMessage({ source: "FF_NET", ...data, ts: Date.now() }, "*");
      } catch {}
    };

    // Extract prompt text from request body
    function extractPromptFromBody(body) {
      if (!body) return null;
      
      try {
        let bodyStr = body;
        if (typeof body !== 'string') {
          if (body instanceof ArrayBuffer) {
            bodyStr = new TextDecoder().decode(body);
          } else if (body instanceof Blob) {
            return null; // Can't synchronously read blob
          } else {
            bodyStr = JSON.stringify(body);
          }
        }
        
        // Try to parse as JSON
        const json = JSON.parse(bodyStr);
        
        // Look for prompt in various locations
        if (json.prompt) return json.prompt;
        if (json.text) return json.text;
        if (json.contents?.[0]?.parts?.[0]?.text) return json.contents[0].parts[0].text;
        if (json.requests?.[0]?.prompt) return json.requests[0].prompt;
        if (json.requests?.[0]?.text) return json.requests[0].text;
        if (json.imageGenerationConfig?.prompt) return json.imageGenerationConfig.prompt;
        
        // Deep search for prompt field
        const promptMatch = bodyStr.match(/"prompt"\s*:\s*"([^"]+)"/);
        if (promptMatch) return promptMatch[1];
        
        const textMatch = bodyStr.match(/"text"\s*:\s*"([^"]+)"/);
        if (textMatch) return textMatch[1];
        
      } catch (e) {
        // Not JSON — may be URL-encoded form data (batchexecute: f.req=...)
        if (typeof body === 'string') {
          // Try to decode f.req from URL-encoded batchexecute body
          try {
            const freqMatch = body.match(/(?:^|&)f\.req=([^&]+)/);
            if (freqMatch) {
              const decoded = decodeURIComponent(freqMatch[1]);
              // f.req is a JSON string like [[["rpcid","[[\"prompt text\",...]]"]]]
              const inner = JSON.parse(decoded);
              // batchexecute format: [[["rpcid","payload_json",null,"generic"]]]
              // payload is at index [0][0][1], not [2]
              const rpcEntry = inner?.[0]?.[0];
              let rpcPayload = null;
              if (Array.isArray(rpcEntry)) {
                for (let k = 1; k < rpcEntry.length; k++) {
                  const v = rpcEntry[k];
                  if (typeof v === 'string' && v.length > 2 && (v[0] === '[' || v[0] === '{')) {
                    rpcPayload = v; break;
                  }
                }
              }
              if (rpcPayload) {
                const payload = JSON.parse(rpcPayload);
                // Search recursively for a string longer than 5 chars that looks like a prompt
                const findPrompt = (v, depth) => {
                  if (depth > 6) return null;
                  if (typeof v === 'string' && v.length > 5 && !/^[0-9a-f-]{8,}$/.test(v)) return v;
                  if (Array.isArray(v)) { for (const item of v) { const r = findPrompt(item, depth + 1); if (r) return r; } }
                  return null;
                };
                const found = findPrompt(payload, 0);
                if (found) return found;
              }
            }
          } catch {}
          // Generic regex fallback
          const match = body.match(/"(?:prompt|text)"\s*:\s*"([^"]+)"/);
          if (match) return match[1];
        }
      }

      return null;
    }

    // Extract media URLs from API response JSON (legacy aisandbox-pa format)
    function extractMediaUrls(json) {
      const urls = [];
      try {
        const jsonStr = JSON.stringify(json);
        // Deep search for all known media URL patterns
        const patterns = [
          /https?:\/\/storage\.googleapis\.com\/[^"'\s\\]+/g,
          /https?:\/\/flow-content\.google\/(?:image|video|clip)\/[^"'\s\\]+/g,
          /https?:\/\/lh3\.googleusercontent\.com\/asb\/[^"'\s\\]+/g,
          /https?:\/\/lh3\.googleusercontent\.com\/[^"'\s\\]{60,}/g,
        ];
        patterns.forEach(re => {
          (jsonStr.match(re) || []).forEach(u => {
            const clean = u.replace(/\\u003d/gi, '=').replace(/\\u0026/gi, '&').replace(/[\\'"]+$/, '');
            if (!urls.includes(clean)) urls.push(clean);
          });
        });
        // Legacy trpc paths
        if (json.media) [].concat(json.media).forEach(m => { if (m?.name) urls.push(`/fx/api/trpc/media.getMediaUrlRedirect?name=${m.name}`); });
        if (json.results) [].concat(json.results).forEach(r => { if (r?.name) urls.push(`/fx/api/trpc/media.getMediaUrlRedirect?name=${r.name}`); });
        if (json.images) [].concat(json.images).forEach(i => { if (i?.name) urls.push(`/fx/api/trpc/media.getMediaUrlRedirect?name=${i.name}`); });
        if (json.video?.name) urls.push(`/fx/api/trpc/media.getMediaUrlRedirect?name=${json.video.name}`);
      } catch (e) {}
      return urls.filter(u => u && typeof u === 'string' && (
        u.includes('storage.googleapis.com') ||
        u.includes('flow-content.google') ||
        u.includes('lh3.googleusercontent.com') ||
        u.includes('trpc/media') ||
        u.includes('getMediaUrlRedirect')
      ));
    }

    // Extract prompt text near a URL position in batchexecute response body
    function extractPromptNearPosition(bodyStr, urlPos) {
      try {
        // v6.2.1 — janela ampliada de 600 para 5000 caracteres.
        // Os prompts de vídeo passam de 2000 caracteres; com 600 a abertura da
        // tag <prompt> ficava fora do alcance e nada casava.
        const before = bodyStr.slice(Math.max(0, urlPos - 5000), urlPos);

        // v6.2.1 — formato atual do Flow: o prompt de vídeo vem dentro de XML
        // escapado (\u003cprompt\u003e ... \u003c/prompt\u003e). Os dois padrões
        // antigos abaixo não cobrem isso, então extractPromptNearPosition
        // devolvia null, o casamento por texto nunca rodava e TODO vídeo caía
        // no fallback por ordem de submissão — que erra assim que uma geração
        // falha (46 enviados, 3 falhos → acusava 44, 45, 46).
        // v6.2.2 — \\+ aceita QUALQUER quantidade de barras. O corpo do
        // batchexecute é JSON dentro de JSON, então as sequências chegam
        // duplamente escapadas (\\u003c, não \u003c). A versão anterior
        // procurava uma barra só e não casava nunca. Mesmo cuidado que o
        // extractFlowBatchUrls já usa em .replace(/\\+u003d/gi, '=').
        const xmlMatch = before.match(/\\+u003cprompt\\+u003e([\s\S]{10,4000}?)\\+u003c\/prompt\\+u003e/i);
        if (xmlMatch) {
          const limpo = xmlMatch[1]
            .replace(/\\+u003c[\s\S]*?\\+u003e/g, ' ')   // tags internas
            .replace(/\\+n/g, ' ')
            .replace(/\\+"/g, '"')
            .replace(/\s+/g, ' ')
            .trim();
          if (limpo.length > 10) return limpo;
        }

        // v6.2.3 — segundo formato visto no console: o prompt não vem em XML e
        // termina numa aspa escapada seguida de colchetes:
        //   ...edge-to-edge footage\"]]]]],null,1],null,[3],1,\"URL
        // Aqui a busca é por posição, não por regex, porque o texto é longo e
        // pode conter pontuação que atrapalharia o casamento.
        const fimCol = before.lastIndexOf('\\"]]');
        if (fimCol > 0) {
          const iniCol = before.lastIndexOf('\\"', fimCol - 1);
          if (iniCol > 0 && (fimCol - iniCol) > 30) {
            const bruto = before.slice(iniCol + 2, fimCol)
              .replace(/\\+u003c[\s\S]*?\\+u003e/g, ' ')
              .replace(/\\+n/g, ' ')
              .replace(/\\+"/g, '"')
              .replace(/\s+/g, ' ')
              .trim();
            if (bruto.length > 20) return bruto;
          }
        }

        // v6.2.2 — diagnóstico enxuto e limitado, para não inundar o console.
        // Mostra o que veio quando NADA foi extraído, que é a informação que
        // faltava para descobrir o formato.
        window.__FF_DIAG = window.__FF_DIAG || { n: 0 };

        // Image format: ,1,"PROMPT",25, (ogiZ0b response)
        const imgMatch = before.match(/,1,\\"([^"\\]{1,200})\\",25,(?:null,){0,3}null,\\"[0-9a-f-]{36}\\"/);
        if (imgMatch) return imgMatch[1];
        // Video format: timestamp],"PROMPT",null (as29s response — prompt after timestamp array)
        const vidMatch = before.match(/\d+\],\\"([^"\\]{1,200})\\",null/);
        if (vidMatch) return vidMatch[1];
        // Simpler fallback: any quoted string before the URL
        const simple = before.match(/,\\"([^"\\]{1,100})\\",null,null,null,null,\[null,\[/);
        if (simple) return simple[1];

        if (window.__FF_DIAG && window.__FF_DIAG.n < 3) {
          window.__FF_DIAG.n++;
          console.log(`[FF_HOOK] 🔬 sem prompt extraído — últimos 200 chars: ${before.slice(-200)}`);
        }
      } catch {}
      return null;
    }

    // Extract media URLs from new flow.google.com batchexecute response body (string)
    // Uses indexOf+slice instead of regex to avoid stopping at backslashes in \\u003d-encoded URLs
    // Returns array of {url, kind, promptText}
    // v6.2.0 — colhe o texto do prompt a partir da MINIATURA, sem devolvê-la
    // como mídia baixável.
    // Por que existe: o casamento de vídeo por texto depende do prompt escrito
    // junto da thumbnail co-localizada na mesma resposta de polling. Quando este
    // hook foi escrito, a thumbnail vinha como flow-content.google/image/ e caía
    // em results. O Flow migrou as miniaturas para flow.google.com/asb/, que o
    // extractFlowBatchUrls exclui de propósito (não é o arquivo final). Com isso
    // _sessionImgPromptText virou sempre null, o casamento por texto nunca rodava
    // e TODO vídeo caía no fallback por ordem de submissão — que erra os índices
    // assim que alguma geração falha (46 enviados, 3 falhos → acusava 44,45,46).
    function extractThumbPromptText(bodyStr) {
      try {
        const marcadores = [
          'https://flow.google.com/asb/',
          'https://lh3.googleusercontent.com/asb/',
          'googleusercontent.com/asb/'
        ];
        for (const m of marcadores) {
          let idx = bodyStr.indexOf(m);
          while (idx !== -1) {
            const t = extractPromptNearPosition(bodyStr, idx);
            if (t && t.length > 20) return t;
            idx = bodyStr.indexOf(m, idx + m.length);
          }
        }
      } catch (e) {}
      return null;
    }

    function extractFlowBatchUrls(bodyStr) {
      const results = [];
      try {
        // Only these markers produce actual media (lh3/asb are thumbnails, excluded)
        // NOTA: /clip/ são previews pequenos (24-40KB), NÃO o vídeo completo → excluídos
        const videoMarkers = [
          'https://flow-content.google/video/',
        ];
        const imageMarkers = [
          'https://flow-content.google/image/',
          'https://storage.googleapis.com/',
        ];
        const allMarkers = videoMarkers.concat(imageMarkers);

        allMarkers.forEach(marker => {
          const kind = videoMarkers.includes(marker) ? 'video' : 'image';
          let searchFrom = 0;
          while (true) {
            const idx = bodyStr.indexOf(marker, searchFrom);
            if (idx === -1) break;
            const chunk = bodyStr.slice(idx, idx + 800);
            const cutMatch = chunk.match(/^([^"'\s]*)/);
            let raw = cutMatch ? cutMatch[1] : chunk.split(/["'\s]/)[0];
            let clean = raw
              .replace(/\\+u003d/gi, '=')
              .replace(/\\+u0026/gi, '&')
              .replace(/\\+u003a/gi, ':')
              .replace(/\\n/g, '')
              .replace(/[\\'"]+$/, '');
            // Dedup by UUID path (ignore Expires/Signature query params that change per poll)
            const pathPart = clean.split('?')[0];
            const alreadySeen = results.some(r => r.url.split('?')[0] === pathPart);
            if (clean.length > 50 && !alreadySeen) {
              const promptText = extractPromptNearPosition(bodyStr, idx);
              results.push({ url: clean, kind, promptText });
            }
            searchFrom = idx + marker.length;
          }
        });
      } catch(e) {}
      return results;
    }

    // Hook fetch to intercept API responses
    try {
      const origFetch = window.fetch;
      if (typeof origFetch === "function") {
        window.fetch = async function(...args) {
          const req = args[0];
          const url = (typeof req === "string") ? req : (req?.url || "");
          const options = args[1] || (typeof req === "object" ? req : {});

          // Captura prompt e body no momento do envio (antes do await)
          const _fetchTracked = window.__FF_CURRENT_PROMPT ? { ...window.__FF_CURRENT_PROMPT } : null;
          let _fetchBody = '';
          try {
            if (options.body && typeof options.body === 'string') _fetchBody = options.body;
            else if (req?.body && typeof req.body === 'string') _fetchBody = req.body;
          } catch(e) {}

          // Extract prompt from request body BEFORE making the request
          let promptText = null;
          try {
            if (options.body) {
              promptText = extractPromptFromBody(options.body);
            } else if (req?.body) {
              promptText = extractPromptFromBody(req.body);
            }
          } catch (e) {}
          
          let res;
          try {
            res = await origFetch.apply(this, args);
          } catch (e) {
            try {
              sendNet({ kind: "error", status: 0, error: String(e?.message || e), url, promptText });
            } catch {}
            throw e;
          }
          
          // === PATH 1: legacy aisandbox-pa.googleapis.com (labs.google) ===
          const isLabsApi = url && (
            url.includes("aisandbox-pa.googleapis.com") ||
            url.includes("generativelanguage.googleapis.com")
          );

          if (isLabsApi) {
            const isImage = url.includes("/image:") || url.includes("batchGenerateImages") || url.includes("flowMedia") || url.includes("predict") || url.includes("generate");
            const isVideo = url.includes("/video:") || url.includes("generateVideo") || url.includes("VideoGeneration");
            const kind = isVideo ? "video" : (isImage ? "image" : "unknown");
            sendNet({ kind, status: res.status, url, promptText: promptText?.substring(0, 100) });
            if (res.ok) {
              try {
                const clone = res.clone();
                const json = await clone.json();
                const mediaUrls = extractMediaUrls(json);
                if (mediaUrls.length > 0) {
                  mediaUrls.forEach((mediaUrl, i) => sendMedia({ kind, url: mediaUrl, promptText, responseUrl: url, index: i, total: mediaUrls.length }));
                }
              } catch (e) {}
            }
          }

          // === PATH 2: new flow.google.com batchexecute API (absolute OR relative URL) ===
          const isFlowBatch = url && url.includes("batchexecute") && (
            url.includes("flow.google.com/_/") ||
            url.includes("/_/AiSandboxAngularFrontend") ||
            (url.startsWith("/_/") && url.includes("AiSandbox"))
          );

          if (isFlowBatch && res.ok) {
            try {
              const clone = res.clone();
              const bodyStr = await clone.text();
              const results = extractFlowBatchUrls(bodyStr);

              // ── UUID tracking via fetch hook (funciona porque page_hook.js é
              //    injetado em document_start, antes do Angular capturar fetch) ──
              //
              // Estratégia: UUIDs que aparecem na RESPOSTA mas NÃO no corpo da REQUISIÇÃO
              // são operationIDs novos (atribuídos pelo servidor na submissão inicial).
              // UUIDs que aparecem em ambos são polling (já conhecidos) ou tokens de sessão.
              //
              // Submissão inicial:  request SEM operationId → response TEM operationId novo
              // Polling Z3a:        request TEM operationId → response REPETE operationId
              //
              // Ao mapear operationId → promptIndex na submissão, o polling pode
              // buscar o UUID no request body e resolver o promptIndex correto,
              // independente da ordem de conclusão dos vídeos.
              const _uuidRx = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;
              const _hasVideoInFetch = bodyStr.includes('flow-content.google/video/');
              if (!window.__FF_OP_MAP) window.__FF_OP_MAP = {};

              if (!_hasVideoInFetch && _fetchTracked && typeof _fetchTracked.promptIndex === 'number') {
                // Submissão inicial ou polling pendente.
                // UUIDs novos na resposta (não presentes na requisição) = operationIds.
                const _reqUUIDs = new Set((_fetchBody.toLowerCase().match(_uuidRx) || []));
                const _respLower = bodyStr.toLowerCase();
                for (const _m of (_respLower.matchAll(_uuidRx) || [])) {
                  const _opId = _m[0];
                  if (!_reqUUIDs.has(_opId) && window.__FF_OP_MAP[_opId] === undefined) {
                    window.__FF_OP_MAP[_opId] = _fetchTracked.promptIndex;
                    console.log(`[FF_HOOK FETCH] 🔑 Op ${_opId.substring(0,8)}… → promptIndex ${_fetchTracked.promptIndex}`);
                  }
                }
              } else if (_hasVideoInFetch && _fetchBody) {
                // Polling final (vídeo pronto): procura operationId no request body.
                for (const _m of (_fetchBody.toLowerCase().matchAll(_uuidRx) || [])) {
                  const _opId = _m[0];
                  const _mapped = window.__FF_OP_MAP[_opId];
                  if (_mapped !== undefined) {
                    const q = window.__FF_SUBMISSION_QUEUE || [];
                    const _qe = q.find(e => e.promptIndex === _mapped && !e.fulfilled);
                    if (_qe) {
                      _qe.__ff_fetch_resolved_idx = _mapped;
                      console.log(`[FF_HOOK FETCH] 🎬 Video op ${_opId.substring(0,8)}… → promptIndex ${_mapped}`);
                    }
                    break;
                  }
                }
              }

              if (results.length > 0) {
                const hasVideo = results.some(r => r.kind === 'video');
                const dominantKind = hasVideo ? 'video' : 'image';
                console.log(`[FF_HOOK] 🎯 batchexecute: ${results.length} URL(s) from ${url.split('rpcids=')[1]?.split('&')[0]||'?'}`);
                // sendNet BEFORE sendMedia so content.js knows the session kind
                // before any individual media URLs are processed.
                sendNet({ kind: dominantKind, status: 200, url, promptText: promptText?.substring(0, 100) });

                // Pre-scan: in video polling each response has 1 video + 1 image thumbnail (ogiZ0b).
                // The thumbnail includes promptText — use it for zombie-proof text matching of the video.
                const _imgPromptText = results.find(r => r.kind === 'image' && r.promptText)?.promptText || null;

                results.forEach((r, i) => {
                  let finalPromptText = r.promptText || promptText || null;
                  let finalPromptIndex = undefined;

                  if (r.kind === 'video') {
                    finalPromptText = finalPromptText || _imgPromptText || null;
                    const q = window.__FF_SUBMISSION_QUEUE || [];
                    // 1. Text match (thumbnail promptText — order-independent)
                    if (finalPromptIndex === undefined && finalPromptText) {
                      const prefix = finalPromptText.substring(0, 30);
                      const mi = q.findIndex(s => !s.fulfilled &&
                        (s.promptText === finalPromptText || s.promptText.substring(0, 30) === prefix));
                      if (mi >= 0) { finalPromptIndex = q[mi].promptIndex; q[mi].fulfilled = true; console.log(`[FF_HOOK FETCH] 🎬 Video → promptIndex ${finalPromptIndex} (text)`); }
                    }
                    // 2. Submission-order fallback
                    if (finalPromptIndex === undefined) {
                      const first = q.find(s => !s.fulfilled);
                      if (first) { if (!finalPromptText) finalPromptText = first.promptText; finalPromptIndex = first.promptIndex; first.fulfilled = true; console.log(`[FF_HOOK FETCH] 🎬 Video → promptIndex ${finalPromptIndex} (submission order)`); }
                    }
                  }

                  sendMedia({ kind: r.kind, url: r.url, promptText: finalPromptText, promptIndex: finalPromptIndex, responseUrl: url, index: i, total: results.length });
                });
              }
            } catch (e) {}
          }
          
          return res;
        };
      }
    } catch (e) {
      console.log('[FF_HOOK] Fetch hook error:', e);
    }

    // ===== XHR HOOK (backup) =====
    try {
      const origXHROpen = XMLHttpRequest.prototype.open;
      const origXHRSend = XMLHttpRequest.prototype.send;
      
      XMLHttpRequest.prototype.open = function(method, url, ...rest) {
        this.__ff_url = url;
        return origXHROpen.apply(this, [method, url, ...rest]);
      };
      
      XMLHttpRequest.prototype.send = function(body) {
        const url = this.__ff_url || '';
        const promptText = extractPromptFromBody(body);


        const isLabsApi = url && (
          url.includes("aisandbox-pa.googleapis.com") ||
          url.includes("generativelanguage.googleapis.com")
        );

        const isFlowBatch = url && url.includes("batchexecute") && (
          url.includes("flow.google.com/_/") ||
          url.includes("/_/AiSandboxAngularFrontend") ||
          (url.startsWith("/_/") && url.includes("AiSandbox"))
        );

        if (isLabsApi) {
          this.addEventListener('load', function() {
            try {
              const isImage = url.includes("/image:") || url.includes("batchGenerateImages") || url.includes("flowMedia");
              const isVideo = url.includes("/video:");
              const kind = isVideo ? "video" : (isImage ? "image" : "unknown");

              sendNet({ kind, status: this.status, url, promptText: promptText?.substring(0, 100), via: 'xhr' });

              if (this.status >= 200 && this.status < 300 && (isImage || isVideo)) {
                try {
                  const json = JSON.parse(this.responseText);
                  const mediaUrls = extractMediaUrls(json);

                  if (mediaUrls.length > 0) {
                    console.log(`[FF_HOOK XHR] 🎯 Captured ${mediaUrls.length} ${kind} URL(s)`);

                    mediaUrls.forEach((mediaUrl, i) => {
                      sendMedia({
                        kind,
                        url: mediaUrl,
                        promptText: promptText,
                        responseUrl: url,
                        index: i,
                        total: mediaUrls.length,
                        via: 'xhr'
                      });
                    });
                  }
                } catch {}
              }
            } catch {}
          });
        }

        if (isFlowBatch) {
          // Snapshot the currently-tracked prompt onto THIS XHR at send time.
          // For IMAGE XHRs: each batchexecute send = one prompt → promptIndex is exact.
          // For VIDEO polling XHRs: no direct link to a prompt → use job ID map + submission queue.
          this.__ff_tracked = window.__FF_CURRENT_PROMPT ? { ...window.__FF_CURRENT_PROMPT } : null;
          this.__ff_send_body = (typeof body === 'string') ? body : '';

          this.addEventListener('load', function() {
            try {
              if (this.status >= 200 && this.status < 300) {
                const body = this.responseText || '';
                const xhrTracked = this.__ff_tracked; // prompt info captured at XHR send time

                // Detecção antecipada de modo vídeo
                // v6.1.9 — a heurística de texto dispara falso positivo numa sessão
                // de imagens (lista de modelos, mídias antigas do acervo). Se a mesma
                // resposta já traz URL de imagem, ela não é uma resposta de vídeo.
                const isEarlyVideo = (body.includes('veo_3') || body.includes('_t2v_') || body.includes('_i2v_'))
                  && !body.includes('https://flow-content.google/image/');
                if (isEarlyVideo) {
                  sendNet({ kind: 'video', status: this.status, url, promptText: xhrTracked?.promptText?.substring(0, 100), via: 'xhr_early' });
                }

                const _hasVideoInBody = body.includes('flow-content.google/video/');
                const results = extractFlowBatchUrls(body);

                if (results.length > 0) {
                  const hasVideo = results.some(r => r.kind === 'video');
                  const dominantKind = hasVideo ? 'video' : 'image';
                  console.log(`[FF_HOOK XHR] 🎯 batchexecute: ${results.length} ${dominantKind} URL(s)`);
                  // sendNet BEFORE sendMedia so content.js sets detectedMediaType
                  // before processing any individual URLs (prevents thumbnails being
                  // stored as images in video sessions).
                  sendNet({ kind: dominantKind, status: this.status, url, promptText: xhrTracked?.promptText?.substring(0, 100) || promptText?.substring(0, 100), via: 'xhr' });

                  // Pre-scan: in video polling each response has 1 video + 1 image thumbnail (ogiZ0b).
                  // The thumbnail includes promptText — use it for zombie-proof text matching of the video.
                  const _sessionImgPromptText =
                    results.find(r => r.kind === 'image' && r.promptText)?.promptText
                    || extractThumbPromptText(body)      // v6.2.0 — thumbnail /asb/
                    || null;
                  if (_sessionImgPromptText) {
                    console.log(`[FF_HOOK XHR] 🎬 Session thumbnail prompt: "${_sessionImgPromptText.substring(0, 50)}"`);
                  }

                  // v6.2.3 — UM índice por RESPOSTA, não por URL.
                  // Cada resposta traz 2 URLs de vídeo pertencentes ao MESMO
                  // prompt. Como o índice era decidido dentro do forEach, o
                  // fallback por ordem consumia DOIS lugares da fila para uma
                  // única submissão, dobrando o deslocamento quando algo falha.
                  const _normTxt = (t) => String(t || '').replace(/\s+/g, ' ').trim().toLowerCase();
                  const _vids = results.filter((r) => r.kind === 'video');
                  let _videoIdx;
                  let _videoTxt = null;
                  if (_vids.length) {
                    const q0 = window.__FF_SUBMISSION_QUEUE || [];
                    for (const rv of _vids) {
                      const cand = rv.promptText || _sessionImgPromptText;
                      if (!cand) continue;
                      const alvo = _normTxt(cand);
                      const pref = alvo.substring(0, 40);
                      const casa = (s) => {
                        const c = _normTxt(s.promptText);
                        if (!c || !alvo) return false;
                        return c === alvo || c.substring(0, 40) === pref
                          || c.includes(alvo.substring(0, 60)) || alvo.includes(c.substring(0, 60));
                      };

                      const mi = q0.findIndex((s) => !s.fulfilled && casa(s));
                      if (mi >= 0) {
                        _videoIdx = q0[mi].promptIndex;
                        q0[mi].fulfilled = true;
                        _videoTxt = cand;
                        console.log(`[FF_HOOK XHR] 🎬 Video matched by text → promptIndex ${_videoIdx} ("${alvo.substring(0, 30)}")`);
                        break;
                      }

                      // v6.2.5 — RESPOSTA DUPLICADA.
                      // O Flow reenvia a mesma geração mais de uma vez. Antes, a
                      // busca só olhava os não cumpridos: a duplicata não casava
                      // com nada, caía no fallback por ordem e TOMAVA o lugar do
                      // próximo prompt. O seguinte então não achava o seu lugar,
                      // pegava o subsequente, e o erro se propagava até o fim —
                      // por isso um prompt gerado aparecia como ausente.
                      // Reconhecendo a duplicata, ela reaproveita o mesmo índice
                      // e não consome nada da fila.
                      const dup = q0.findIndex((s) => s.fulfilled && casa(s));
                      if (dup >= 0) {
                        _videoIdx = q0[dup].promptIndex;
                        _videoTxt = cand;
                        console.log(`[FF_HOOK XHR] 🔁 Resposta duplicada → promptIndex ${_videoIdx} (fila intacta)`);
                        break;
                      }
                    }
                    if (_videoIdx === undefined) {
                      const first = q0.find((s) => !s.fulfilled);
                      if (first) {
                        _videoIdx = first.promptIndex;
                        first.fulfilled = true;
                        _videoTxt = first.promptText;
                        console.log(`[FF_HOOK XHR] ℹ️ Video → promptIndex ${_videoIdx} (ordem de submissão — SEM texto)`);
                      }
                    }
                  }

                  results.forEach((r, i) => {
                    let finalPromptText = r.promptText || null;
                    let finalPromptIndex = undefined;

                    if (r.kind === 'image') {
                      // IMAGES: each batchexecute XHR = exactly one prompt submission.
                      // xhrTracked holds the exact promptIndex captured at click time.
                      if (xhrTracked && typeof xhrTracked.promptIndex === 'number' && xhrTracked.promptIndex >= 0) {
                        finalPromptIndex = xhrTracked.promptIndex;
                        finalPromptText = finalPromptText || xhrTracked.promptText;
                        console.log(`[FF_HOOK XHR] 🖼️ Image → promptIndex ${finalPromptIndex} (tracked at send time)`);
                      } else {
                        finalPromptText = finalPromptText || promptText || null;
                      }
                    } else if (r.kind === 'video') {
                      // v6.2.3 — índice já resolvido uma vez para a resposta inteira
                      finalPromptIndex = _videoIdx;
                      finalPromptText = finalPromptText || _videoTxt || _sessionImgPromptText || promptText || null;
                    }

                    sendMedia({ kind: r.kind, url: r.url, promptText: finalPromptText, promptIndex: finalPromptIndex, responseUrl: url, index: i, total: results.length, via: 'xhr' });
                  });
                  // Note: sendNet already called before forEach (moved above for correct detectedMediaType ordering)
                }
              }
            } catch(e) {}
          });
        }

        return origXHRSend.call(this, body);
      };
    } catch (e) {
      console.log('[FF_HOOK] XHR hook error:', e);
    }

    console.log('[FF_HOOK] v6.3.1 loaded - text-match primary strategy (order-independent)');

    // ===== PROMPT SUBMISSION =====
    window.__FF_SEND_PROMPT__ = function(promptText) {
      try {
        // ── 1. Encontra o editor ──
        const input =
          document.querySelector("div[role='textbox'][data-slate-editor='true']") ||
          document.querySelector("div[data-slate-editor='true'][contenteditable='true']") ||
          document.querySelector("div[data-slate-editor='true']") ||
          document.querySelector('div.ProseMirror[contenteditable="true"]') ||
          document.querySelector('div[contenteditable="true"][role="textbox"]') ||
          document.querySelector('div[contenteditable="true"]');

        if (!input) {
          console.log('[FF_HOOK] ❌ Editor não encontrado');
          return { success: false, error: 'Editor não encontrado' };
        }

        input.focus();

        // ── 2. Encontra ProseMirror EditorView ──
        // pmViewDesc pode estar no elemento raiz OU nos filhos (child nodes)
        let pmEditorView = null;

        const getPmView = function(el) {
          try {
            const d = el.pmViewDesc;
            if (d && d.view && typeof d.view.dispatch === 'function' && d.view.state) return d.view;
          } catch (e) {}
          return null;
        };

        pmEditorView = getPmView(input);

        if (!pmEditorView) {
          // Tenta nos filhos diretos
          for (const child of Array.from(input.childNodes)) {
            pmEditorView = getPmView(child);
            if (pmEditorView) { console.log('[FF_HOOK] ✅ pmViewDesc encontrado em child node'); break; }
          }
        }

        if (!pmEditorView) {
          // Tenta no parentElement (às vezes a estrutura é invertida)
          pmEditorView = getPmView(input.parentElement);
          if (pmEditorView) console.log('[FF_HOOK] ✅ pmViewDesc encontrado em parentElement');
        }

        // ── 3. Insere o texto ──
        let textInserted = false;

        if (pmEditorView) {
          try {
            const state = pmEditorView.state;
            const tr = state.tr.insertText(promptText, 0, state.doc.content.size);
            pmEditorView.dispatch(tr);
            textInserted = true;
            console.log('[FF_HOOK] ✅ Texto inserido via ProseMirror dispatch');
          } catch (e) {
            console.log('[FF_HOOK] ⚠️ PM dispatch falhou:', e.message);
          }
        }

        if (!textInserted) {
          // Fallback: execCommand
          console.log('[FF_HOOK] ℹ️ Usando execCommand (pmViewDesc não acessível)');
          document.execCommand('selectAll', false, null);
          document.execCommand('delete', false, null);
          document.execCommand('insertText', false, promptText);
        }

        // Dispara input/change — notifica Angular ControlValueAccessor
        input.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
        input.dispatchEvent(new Event('change', { bubbles: true, composed: true }));

        console.log('[FF_HOOK] 📝 textContent t=0: "' + (input.textContent || '').substring(0, 40) + '"');

        // ── 4. Encontra onSubmit via React Fiber (para contas Slate/React) ──
        let onSubmitFunc = null;
        let store = null;

        const reactKey = Object.keys(input).find(function(k) {
          return k.startsWith('__reactFiber') || k.startsWith('__reactInternals');
        });

        if (reactKey) {
          let fiber = input[reactKey];
          while (fiber) {
            const props = fiber.memoizedProps;
            if (props) {
              if (props.onSubmit && !onSubmitFunc) onSubmitFunc = props.onSubmit;
              if (props.promptBoxStore && !store) store = props.promptBoxStore;
            }
            fiber = fiber.return;
          }
          console.log(onSubmitFunc
            ? '[FF_HOOK] ✅ onSubmit encontrado via React Fiber'
            : '[FF_HOOK] ℹ️ React Fiber presente mas onSubmit não encontrado');
        } else {
          console.log('[FF_HOOK] ℹ️ Sem React Fiber');
        }

        // React store (modo vídeo)
        if (store && store.getState) {
          try {
            const state = store.getState();
            if (state && state.actions && state.actions.setPrompt) {
              state.actions.setPrompt(promptText);
              if (state.mode && state.mode.includes('VIDEO') &&
                  state.inputs && state.inputs.textEditor &&
                  state.inputs.textEditor.children &&
                  state.inputs.textEditor.children[0] &&
                  state.inputs.textEditor.children[0].children &&
                  state.inputs.textEditor.children[0].children[0]) {
                state.inputs.textEditor.children[0].children[0].text = promptText;
              }
            }
          } catch (e) {}
        }

        // ── 5. Submit ──
        let submitted = false;

        // Método A: onSubmit via React Fiber (Slate/React UI)
        if (onSubmitFunc) {
          try {
            onSubmitFunc();
            console.log('[FF_HOOK] ✅ onSubmit() chamado (React Fiber)');
            submitted = true;
          } catch (e) {
            console.log('[FF_HOOK] ⚠️ onSubmit falhou:', e.message);
          }
        }

        // Método B: Angular __ngContext__ — Angular Ivy guarda o component instance
        // no DOM mesmo em production build, acessível via element.__ngContext__[idx]
        if (!submitted) {
          try {
            const SUBMIT_METHODS = ['onSubmit', 'submit', 'generate', 'onCreate',
                                    'onGenerate', 'handleSubmit', 'sendPrompt', 'onSend'];
            let el = input.parentElement;
            for (let depth = 0; depth < 20 && el && !submitted; depth++) {
              const ctx = el.__ngContext__;
              if (ctx && Array.isArray(ctx)) {
                // Angular Ivy: índices possíveis para o component instance
                for (const idx of [8, 7, 16, 17, 20, 24]) {
                  const comp = ctx[idx];
                  if (comp && typeof comp === 'object' && !Array.isArray(comp)) {
                    for (const method of SUBMIT_METHODS) {
                      if (typeof comp[method] === 'function') {
                        console.log('[FF_HOOK] ✅ Angular __ngContext__: comp.' + method + '()');
                        comp[method]();
                        submitted = true;
                        break;
                      }
                    }
                  }
                  if (submitted) break;
                }
              }
              el = el.parentElement;
            }
          } catch (e) {
            console.log('[FF_HOOK] ⚠️ __ngContext__ falhou:', e.message);
          }
        }


        // Método C: Zone.js + __ngUnwrap__ + Proxy isTrusted=true
        // ROOT CAUSE: Google verifica event.isTrusted no handler Angular.
        // btn.click() → isTrusted=false → ignorado.
        // Solução: Zone.js guarda os listeners em btn['__zone_symbol__click'].
        // Angular usa padrão __ngUnwrap__ para expor o handler real.
        // Chamamos o handler com Proxy(event) onde isTrusted retorna true.
        if (!submitted) {
          const findBtn = function() {
            return document.querySelector("button[aria-label='Iniciar geração']:not([disabled])") ||
                   document.querySelector("button[aria-label='Start generation']:not([disabled])") ||
                   document.querySelector("button:has(i.google-symbols):not([disabled])") ||
                   Array.from(document.querySelectorAll('button:not([disabled])')).find(function(b) {
                     const txt = (b.textContent || '').trim();
                     const label = (b.getAttribute('aria-label') || '').toLowerCase();
                     return txt === 'arrow_forward' || txt.includes('arrow_forward') ||
                            label.includes('gera') || label.includes('iniciar') ||
                            label.includes('generat') || label.includes('start');
                   });
          };

          // IMPORTANTE: não chamamos findBtn() agora — Angular pode desabilitar
          // o botão momentaneamente enquanto processa o input event. Esperamos 50ms.
          setTimeout(function() {
            const textAtClick = (input.textContent || '').trim();
            console.log('[FF_HOOK] 📝 textContent t=50ms: "' + textAtClick.substring(0, 40) + '"');

            const btn = findBtn();
            if (!btn) {
              console.log('[FF_HOOK] ⚠️ Botão não encontrado em 50ms — retry em 300ms');
              setTimeout(function() {
                const btn2 = findBtn();
                if (!btn2) { console.log('[FF_HOOK] ⚠️ Botão não encontrado'); return; }
                document.documentElement.setAttribute('data-ff-page-hook-clicked', Date.now().toString());
                btn2.click();
                console.log('[FF_HOOK] ⚠️ Fallback click (retry): btn.click()');
              }, 300);
              return;
            }

            document.documentElement.setAttribute('data-ff-page-hook-clicked', Date.now().toString());

            // Obtém handler Angular real — usa WeakMap capturado pelo interceptor
            // em document_start (ANTES do Angular carregar)
            const getAngularHandler = function(btn) {
              const candidateFns = [];

              // Método 1: WeakMap do interceptor (mais confiável — captura tudo)
              try {
                const captured = window.__FF_LISTENERS && window.__FF_LISTENERS.get(btn);
                if (captured && captured['click'] && captured['click'].length > 0) {
                  console.log('[FF_HOOK] ✅ WeakMap: ' + captured['click'].length + ' click handler(s) capturados');
                  captured['click'].forEach(function(fn) { candidateFns.push(fn); });
                }
              } catch (e) {}

              // Método 2: Zone.__symbol__ (Zone.js com string key)
              try {
                if (window.Zone && typeof window.Zone.__symbol__ === 'function') {
                  const clickSym = window.Zone.__symbol__('click');
                  const tasks = btn[clickSym];
                  if (tasks) {
                    (Array.isArray(tasks) ? tasks : [tasks]).forEach(function(t) {
                      const fn = (t && t.callback) || (typeof t === 'function' ? t : null);
                      if (fn && candidateFns.indexOf(fn) < 0) candidateFns.push(fn);
                    });
                  }
                }
              } catch (e) {}

              // Método 3: getOwnPropertySymbols (Zone.js com ES6 Symbol key)
              try {
                for (const sym of Object.getOwnPropertySymbols(btn)) {
                  const val = btn[sym];
                  if (!val) continue;
                  const arr = Array.isArray(val) ? val : [val];
                  if (arr.some(function(t) { return t && t.data && t.data.eventName === 'click'; })) {
                    arr.forEach(function(t) {
                      const fn = (t && t.callback) || (typeof t === 'function' ? t : null);
                      if (fn && candidateFns.indexOf(fn) < 0) candidateFns.push(fn);
                    });
                  }
                }
              } catch (e) {}

              if (candidateFns.length === 0) {
                console.log('[FF_HOOK] ℹ️ Nenhum handler encontrado (WeakMap vazio — recarregue a aba)');
                return null;
              }

              // Tenta __ngUnwrap__ em cada handler para obter o handler Angular real
              for (const fn of candidateFns) {
                try {
                  const inner = fn('__ngUnwrap__');
                  if (typeof inner === 'function') {
                    console.log('[FF_HOOK] ✅ Angular handler via __ngUnwrap__');
                    return inner;
                  }
                } catch (e) {}
              }

              // Tenta usar o próprio fn (pode já ser o handler final)
              console.log('[FF_HOOK] ℹ️ ' + candidateFns.length + ' handler(s) mas __ngUnwrap__ não retornou — tentando direto');
              return candidateFns[0] || null;
            };

            const angularHandler = getAngularHandler(btn);

            if (angularHandler) {
              // Cria Proxy de MouseEvent com isTrusted=true
              const evt = new MouseEvent('click', {
                bubbles: true, cancelable: true, view: window,
                button: 0, buttons: 0, composed: true
              });
              const proxyEvt = new Proxy(evt, {
                get: function(target, prop) {
                  if (prop === 'isTrusted') return true;
                  const val = Reflect.get(target, prop);
                  return typeof val === 'function' ? val.bind(target) : val;
                }
              });
              try {
                angularHandler(proxyEvt);
                console.log('[FF_HOOK] ✅ Handler Angular chamado com isTrusted=true (Proxy)');
                return;
              } catch (e) {
                console.log('[FF_HOOK] ⚠️ Handler Angular Proxy falhou:', e.message);
              }
            }

            // Fallback final
            btn.click();
            console.log('[FF_HOOK] ⚠️ Fallback: btn.click() (isTrusted=false)');
          }, 50);
        }


        return { success: true };

      } catch (e) {
        console.log('[FF_HOOK] ❌ Erro ao enviar:', e);
        return { success: false, error: String(e) };
      }
    };




    
    // Escuta mensagens do content script para enviar prompts
    window.addEventListener('message', (event) => {
      // ── Reset queue at start of each automation run ──
      if (event.data?.source === 'FF_RESET_SUBMISSION_QUEUE') {
        window.__FF_SUBMISSION_QUEUE = [];
        window.__FF_CURRENT_PROMPT = null;
        window.__FF_OP_MAP = {};
        // Also clear DOM attributes so stale index isn't read
        try {
          document.documentElement.removeAttribute('data-ff-prompt-idx');
          document.documentElement.removeAttribute('data-ff-prompt-text');
        } catch {}
        console.log('[FF_HOOK] 🔄 Submission queue reset for new run');
        return;
      }

      // ── FF_SEND_PROMPT: for Slate/React UI path (isSlateEditor = true) ──
      // MutationObserver handles ProseMirror path (set via DOM attribute from content.js).
      if (event.data?.source === 'FF_SEND_PROMPT') {
        const result = window.__FF_SEND_PROMPT__(event.data.prompt);
        window.postMessage({
          source: 'FF_SEND_PROMPT_RESULT',
          ...result,
          promptIndex: event.data.promptIndex,
          ts: Date.now()
        }, '*');
      }
    });

  } catch (e) {
    console.log('[FF_HOOK] Init error:', e);
  }
})();
