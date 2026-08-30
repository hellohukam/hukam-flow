(function installAutoFlowHook() {
  if (window.__afHookInstalled) return;
  window.__afHookInstalled = true;
  window.__afState = window.__afState || { token: null, projectId: null, lastSubmit: null };

  // Keep a pristine reference to the page's native fetch so our own API calls
  // bypass any app-level wrappers and never re-enter this hook.
  window.__afNativeFetch = window.fetch.bind(window);
  const orig = window.__afNativeFetch;

  const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  const UUID_IN_TEXT_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;
  const GEN_RE = /batchAsyncGenerate|batchGenerateImages|generateImages|generateVideo/i;
  const STATUS_RE = /batchCheck|generationStatus|videoGenerationStatus/i;

  function rememberProjectId(id) {
    const v = String(id || '').trim();
    if (UUID_RE.test(v)) window.__afState.projectId = v;
  }

  function findProjectId(data, loose = false) {
    if (!data) return '';
    if (typeof data === 'string') {
      const m = data.match(/(?:projectId|projects?)[/"':\s]+([0-9a-f-]{36})/i) || (loose ? data.match(UUID_IN_TEXT_RE) : null);
      return m ? m[1] || m[0] : '';
    }
    if (Array.isArray(data)) {
      for (const item of data) {
        const id = findProjectId(item, loose);
        if (id) return id;
      }
      return '';
    }
    if (typeof data === 'object') {
      if (UUID_RE.test(String(data.projectId || ''))) return String(data.projectId);
      if (data.clientContext) {
        const id = findProjectId(data.clientContext);
        if (id) return id;
      }
      for (const [key, value] of Object.entries(data)) {
        const id = findProjectId(value, loose || /project/i.test(key));
        if (id) return id;
      }
    }
    return '';
  }

  function extractIds(data, excludeId) {
    const out = new Set();
    const ex = String(excludeId || '').toLowerCase();
    const add = v => {
      const id = String(v || '').trim();
      if (UUID_RE.test(id) && id.toLowerCase() !== ex) out.add(id);
    };
    const rows = Array.isArray(data && data.media) ? data.media : (data && data.media ? [data.media] : []);
    for (const m of rows) add(m && m.name);
    if (data && Array.isArray(data.operations)) {
      for (const op of data.operations) {
        add(op && op.operation && op.operation.metadata && op.operation.metadata.primaryMediaId);
        add(op && op.operation && op.operation.response && op.operation.response.media && op.operation.response.media.name);
        add(op && op.operation && op.operation.response && op.operation.response.mediaGenerationId);
        add(op && op.mediaGenerationId);
        add(op && op.operation && op.operation.name);
      }
    }
    if (data && Array.isArray(data.workflows)) {
      for (const wf of data.workflows) add(wf && wf.metadata && wf.metadata.primaryMediaId);
    }
    return [...out];
  }

  window.fetch = function(input, init) {
    let url = '';
    try { url = String(typeof input === 'string' ? input : (input && input.url) || ''); } catch (e) {}

    // Capture the Bearer token from the page's own authenticated requests.
    try {
      if (url.includes('aisandbox-pa.googleapis.com')) {
        rememberProjectId((url.match(/\/projects\/([0-9a-f-]{36})(?:\/|:|$)/i) || [])[1]);
        if (init && init.body) {
          try {
            const bodyText = typeof init.body === 'string' ? init.body : '';
            if (bodyText) rememberProjectId(findProjectId(JSON.parse(bodyText)));
          } catch (e) {
            try { rememberProjectId(findProjectId(String(init.body || ''))); } catch (e2) {}
          }
        }
        const h = (init && init.headers) || {};
        const auth = typeof h.get === 'function'
          ? (h.get('authorization') || h.get('Authorization') || '')
          : (h.authorization || h.Authorization || '');
        if (String(auth).startsWith('Bearer ')) {
          window.__afState.token = String(auth).slice(7);
          window.__afState.tokenAt = Date.now();
        }
      }
    } catch (e) {}

    const promise = orig(input, init);

    // Capture generation-response media IDs so browser-mode submits (driven via
    // the debugger) can be detected without us building the request ourselves.
    try {
      if (url.includes('aisandbox-pa.googleapis.com') && GEN_RE.test(url) && !STATUS_RE.test(url)) {
        promise.then(resp => {
          try {
            resp.clone().text().then(text => {
              try {
                const cleaned = String(text || '').replace(/^\)\]\}',?\s*/, '').trim();
                const json = cleaned ? JSON.parse(cleaned) : null;
                rememberProjectId(findProjectId(json));
                const ids = extractIds(json, window.__afState.projectId);
                if (ids.length) {
                  window.__afState.lastSubmit = { at: Date.now(), endpoint: url, mediaIds: ids, projectId: window.__afState.projectId || null };
                }
              } catch (e) {}
            }).catch(() => {});
          } catch (e) {}
        }).catch(() => {});
      }
    } catch (e) {}

    return promise;
  };

  function refreshProjectId() {
    const m = location.pathname.match(/\/project\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i);
    if (m) window.__afState.projectId = m[1];
  }

  refreshProjectId();
  try { new MutationObserver(refreshProjectId).observe(document, { subtree: false, childList: true }); } catch (e) {}
})();
