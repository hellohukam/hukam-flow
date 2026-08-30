/*
 * flow-dom.js — AutoFlow visible DOM driver (MAIN world, window.__afEngine).
 * Full port of Auto Flow Factory's content-script driving sequence so AutoFlow
 * creates a project, opens the model-settings panel, picks mode/ratio/count/model,
 * types the prompt through Slate's React editor, and reports submit-readiness —
 * exactly like the reference extension. The TRUSTED submit click itself is a CDP
 * click fired from the background (getSubmitRect → Input.dispatchMouseEvent).
 * Verified against labs.google/fx/tools/flow (Slate + Radix + google-symbols).
 */
(function () {
  if (window.__afEngine) return;

  const sleep = (ms) => new Promise(r => setTimeout(r, ms));
  const SLATE_SEL = '[contenteditable="true"][data-slate-editor="true"]';
  const PROMPT_SEL = SLATE_SEL + ', textarea, [role="textbox"], [contenteditable="true"]';

  function visible(el) {
    if (!el) return false;
    const r = el.getBoundingClientRect();
    if (r.width <= 0 || r.height <= 0) return false;
    const s = getComputedStyle(el);
    if (s.display === 'none' || s.visibility === 'hidden' || s.opacity === '0') return false;
    return el.offsetParent !== null || s.position === 'fixed';
  }

  async function waitFor(fn, timeout = 12000, interval = 150) {
    const start = Date.now();
    while (Date.now() - start < timeout) {
      try { const v = fn(); if (v) return v; } catch (e) {}
      await sleep(interval);
    }
    return null;
  }

  function esc() {
    const o = { key: 'Escape', code: 'Escape', keyCode: 27, which: 27, bubbles: true, cancelable: true };
    document.dispatchEvent(new KeyboardEvent('keydown', o));
    document.dispatchEvent(new KeyboardEvent('keyup', o));
    const a = document.activeElement;
    if (a && a !== document.body) { a.dispatchEvent(new KeyboardEvent('keydown', o)); a.dispatchEvent(new KeyboardEvent('keyup', o)); }
  }

  // Synthetic visible click. Good for navigation (New Project), Radix tabs, menus,
  // model items. The final submit must use a TRUSTED CDP click (done in background).
  async function click(el) {
    if (!el) return false;
    try { el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' }); } catch (e) {}
    await sleep(50);
    const r = el.getBoundingClientRect();
    const cx = r.left + r.width / 2, cy = r.top + r.height / 2;
    const o = { bubbles: true, cancelable: true, composed: true, clientX: cx, clientY: cy, view: window };
    try { el.dispatchEvent(new PointerEvent('pointerover', o)); el.dispatchEvent(new PointerEvent('pointerenter', o)); } catch (e) {}
    el.dispatchEvent(new MouseEvent('mouseover', o)); el.dispatchEvent(new MouseEvent('mouseenter', o));
    try { el.dispatchEvent(new PointerEvent('pointerdown', o)); } catch (e) {}
    el.dispatchEvent(new MouseEvent('mousedown', o));
    if (el.focus) el.focus();
    try { el.dispatchEvent(new PointerEvent('pointerup', o)); } catch (e) {}
    el.dispatchEvent(new MouseEvent('mouseup', o));
    el.dispatchEvent(new MouseEvent('click', o));
    // Radix Tabs/menus use React synthetic handlers — native click as a safety net.
    const id = el.id || '';
    if (id.includes('trigger-') || el.getAttribute('role') === 'tab' || el.getAttribute('role') === 'menuitem') {
      try { el.click(); } catch (e) {}
    }
    await sleep(280);
    return true;
  }

  function iconBtn(text) {
    const i = [...document.querySelectorAll('i.google-symbols')].find(n => n.textContent.trim() === text);
    return i ? i.closest('button') : null;
  }

  // ─── New project finder (button-only, "project" keyword required) ──────────────
  const NP_PROJECT_RE = /\bproject\b|프로젝트|projet|proyecto|projekt|progetto|projeto|proyek|プロジェクト|项目|專案|项目|dự án|проект|مشروع/i;
  const NP_TEXT_RE = /new project|create project|start (new )?project|새 프로젝트|새로운 프로젝트|신규 프로젝트|프로젝트 만들기|nouveau projet|créer un projet|nuevo proyecto|crear proyecto|neues projekt|projekt erstellen|novo projeto|criar projeto|新しいプロジェクト|新規プロジェクト|新建项目|建立專案|dự án mới|tạo dự án|новый проект|создать проект/i;
  const NP_ADD_ICON = /^(add_2|add|add_circle|add_box|add_circle_outline)$/;

  function findNewProjectButton() {
    const btns = [...document.querySelectorAll('button')].filter(visible);
    const txt = b => (b.textContent || '').replace(/\s+/g, ' ').trim();
    let hit = btns.find(b => NP_TEXT_RE.test(`${txt(b)} ${b.getAttribute('aria-label') || ''} ${b.title || ''}`));
    if (hit) return hit;
    hit = btns.find(b => { const t = txt(b); return t.length > 0 && t.length <= 60 && NP_PROJECT_RE.test(t) && b.querySelector('i.google-symbols'); });
    if (hit) return hit;
    for (const icon of document.querySelectorAll('i.google-symbols')) {
      if (!NP_ADD_ICON.test(icon.textContent.trim())) continue;
      const b = icon.closest('button');
      if (!b || !visible(b)) continue;
      const t = txt(b);
      if (t.length > 0 && t.length <= 60) return b;
    }
    return btns.find(b => { const t = txt(b); return t && t.length <= 60 && NP_PROJECT_RE.test(t); }) || null;
  }

  async function waitForNewProjectReady(timeout = 22000) {
    await sleep(500);
    const ok = await waitFor(() =>
      document.querySelector('[data-slate-placeholder="true"]') && document.querySelector(SLATE_SEL), timeout, 300);
    return !!ok;
  }

  // ─── Settings / panel finders (ported) ─────────────────────────────────────────
  function findSettingsBtn() {
    return [...document.querySelectorAll('i.google-symbols')].find(el => el.textContent.trim() === 'settings_2')?.closest('button') || null;
  }
  function findGridTab() {
    return document.querySelector('[aria-controls$="-content-grid"][role="tab"]')
      || document.querySelector('[aria-label="Grid"][role="tab"]')
      || document.querySelector('[aria-label="그리드"][role="tab"]');
  }
  function findSmallTab() {
    return document.querySelector('[aria-controls$="-content-SMALL"][role="tab"]')
      || document.querySelector('[aria-label="Small"][role="tab"]')
      || document.querySelector('[aria-label="작게"][role="tab"]');
  }
  function findClearPromptTab() {
    const useSel = '[aria-label="사용"][role="tab"], [aria-label="Use"][role="tab"], [aria-label="On"][role="tab"]';
    for (const tab of document.querySelectorAll(useSel)) {
      let el = tab.parentElement;
      for (let i = 0; i < 8 && el; i++) {
        const t = (el.textContent || '').toLowerCase();
        const isClearRow = t.includes('제출 시 프롬프트 지우기') || t.includes('clear prompt on submit');
        const isOther = t.includes('마우스 오버') || t.includes('타일 세부정보') || t.includes('sound') || t.includes('show tile details');
        if (isClearRow && !isOther) return tab;
        el = el.parentElement;
      }
    }
    return document.querySelector('[aria-label="사용"][role="tab"]') || document.querySelector('[aria-label="Use"][role="tab"]') || document.querySelector('[aria-label="On"][role="tab"]');
  }

  // ─── New-UI "Agent" toggle — deactivate or the model button hides ──────────────
  const AGENT_BTN_TEXT = /^(에이전트|Agent|エージェント|代理|代理人|代理工具|Agente|Агент)$/i;
  function findAgentButton() {
    for (const btn of document.querySelectorAll('button[aria-pressed]')) {
      if (!visible(btn)) continue;
      const inner = btn.querySelector('.content, span')?.textContent?.trim() || btn.textContent?.trim() || '';
      if (AGENT_BTN_TEXT.test(inner)) return btn;
    }
    return null;
  }
  async function deactivateAgentButton() {
    const btn = findAgentButton();
    if (!btn) return false;
    if (btn.getAttribute('aria-pressed') !== 'true') return true;
    await click(btn);
    await sleep(300);
    let post = document.body.contains(btn) ? btn : findAgentButton();
    if (post && post.getAttribute('aria-pressed') === 'true') { await click(post); await sleep(300); }
    return true;
  }

  // ─── Submit / model finders (ported, multi-tier) ───────────────────────────────
  function findSubmitButton() {
    const primary = [...document.querySelectorAll('i.google-symbols')].find(el => el.textContent.trim() === 'arrow_forward')?.closest('button');
    if (primary) return primary;
    const SUBMIT_SPAN = /^(만들기|create|生成|作成|criar|создать|buat|إنشاء)$/i;
    for (const btn of document.querySelectorAll('button')) {
      if (!visible(btn) || !btn.querySelector('i.google-symbols')) continue;
      for (const span of btn.querySelectorAll('span')) if (SUBMIT_SPAN.test(span.textContent.trim())) return btn;
    }
    const SUBMIT_ARIA = /generate|submit|생성|제출|生成|送信|gerar|enviar|отправить|kirim|إرسال/i;
    for (const btn of document.querySelectorAll('button[aria-label]')) {
      if (!visible(btn)) continue;
      if (!SUBMIT_ARIA.test(btn.getAttribute('aria-label') || '')) continue;
      if (btn.getAttribute('aria-haspopup') === 'menu') continue;
      if (btn.querySelector('i.google-symbols')) return btn;
    }
    const editor = document.querySelector(SLATE_SEL);
    let c = editor && editor.parentElement;
    for (let i = 0; i < 4 && c; i++, c = c.parentElement) {
      for (const btn of c.querySelectorAll('button')) {
        if (!visible(btn) || btn.getAttribute('aria-haspopup') === 'menu') continue;
        if (btn.querySelector('img[src*="flow_alert_sphere"]')) continue;
        const ic = (btn.querySelector('i.google-symbols')?.textContent || '').trim().toLowerCase();
        if (!ic) continue;
        if (['cancel', 'close', 'more_vert', 'settings_2', 'add_2', 'arrow_drop_down', 'info'].includes(ic)) continue;
        return btn;
      }
    }
    return null;
  }

  function findModelSettingsBtn() {
    const submit = findSubmitButton();
    if (submit) {
      const m = submit.parentElement?.querySelector('button[aria-haspopup="menu"]');
      if (m && visible(m)) return m;
    }
    const menus = [...document.querySelectorAll('button[aria-haspopup="menu"]')].filter(visible);
    for (const btn of menus) {
      const icons = btn.parentElement ? btn.parentElement.querySelectorAll('i.google-symbols') : [];
      if ([...icons].some(i => i.textContent.trim() === 'arrow_forward')) return btn;
    }
    for (const btn of menus) if (/x2|x1|Nano|동영상|Veo|Imagen|Fast/i.test(btn.textContent || '')) return btn;
    return null;
  }

  function findModelDropdownBtn() {
    return [...document.querySelectorAll('i.google-symbols')].find(el => el.textContent.trim() === 'arrow_drop_down')?.closest('button[aria-haspopup="menu"]') || null;
  }

  function findModelByName(name) {
    if (!name) return null;
    return [...document.querySelectorAll('[role="menuitem"], [role="option"], button')]
      .find(b => visible(b) && (b.textContent || '').includes(name)) || null;
  }

  // Read the model names from an OPEN model dropdown. Takes the first text line of
  // each item (drops descriptions/badges) so we get clean labels like "Omni Flash".
  function readMenuModelNames() {
    const seen = new Set();
    const out = [];
    for (const el of document.querySelectorAll('[role="menuitem"], [role="option"]')) {
      if (!visible(el)) continue;
      const name = (el.textContent || '').replace(/\s+/g, ' ').trim().split(/\s{2,}|·|—|•/)[0].trim();
      if (!name || name.length > 40 || seen.has(name)) continue;
      seen.add(name); out.push(name);
    }
    return out;
  }

  // On-demand discovery: open the model panel for a given mode, read the model
  // dropdown's items, and close. Returns { ok, models, error }. Synthetic clicks
  // only — no debugger needed.
  async function readModels(storeMode) {
    const isImage = storeMode === 'IMAGE';
    const out = { ok: false, models: [], resolutions: [], error: null };
    try {
      await deactivateAgentButton();
      let btn = null;
      for (let i = 0; i < 25 && !btn; i++) { btn = findModelSettingsBtn(); if (!btn) await sleep(200); }
      if (!btn) { out.error = 'no_model_settings_btn'; return out; }
      await click(btn); await sleep(700);
      const mt = await waitFor(() => tabBySuffix(isImage ? 'IMAGE' : 'VIDEO'), 4000, 150);
      if (mt) { await click(mt); await sleep(400); }
      out.resolutions = readResolutionOptions();   // resolution chips live in the panel
      const dd = await waitFor(() => findModelDropdownBtn(), 3000, 150);
      if (!dd) { out.error = 'no_model_dropdown'; esc(); await waitForPanelClosed(2000); return out; }
      await click(dd); await sleep(500);
      out.models = readMenuModelNames();
      out.ok = out.models.length > 0;
      esc(); await sleep(200); esc();
      await waitForPanelClosed(2000);
    } catch (e) { out.error = String((e && e.message) || e); }
    return out;
  }

  // Veo model picker (Lite/Fast/Quality) — order-based when exactly 3 candidates.
  const VEO_ORDER_INDEX = { Lite: 0, Fast: 1, Quality: 2 };
  function pickVeoModelItem(modelText) {
    const items = [...document.querySelectorAll('[role="menuitem"], [role="option"], button')];
    const suffix = String(modelText || 'Lite').split(' ').pop();
    const wanted = VEO_ORDER_INDEX[suffix] ?? 0;
    const cands = items.filter(el => visible(el) && (el.textContent || '').includes('Veo 3.1'));
    if (cands.length === 3) return cands[wanted] || cands[0];
    const byEng = cands.find(el => (el.textContent || '').includes(suffix));
    if (byEng) return byEng;
    return cands[0] || findModelByName(modelText);
  }

  // Exact tab match. NOTE: id*="trigger-VIDEO" also matches "trigger-VIDEO_FRAMES",
  // so for VIDEO we prefer the exact aria-controls / exact-id match first.
  function tabBySuffix(suffix) {
    const exact = document.querySelector(`[aria-controls$="-content-${suffix}"][role="tab"]`);
    if (exact) return exact;
    const tabs = [...document.querySelectorAll('[role="tab"], button[role="tab"]')];
    const byExactId = tabs.find(b => String(b.id || '').endsWith('trigger-' + suffix));
    if (byExactId) return byExactId;
    if (suffix !== 'VIDEO') {
      const byLooseId = document.querySelector(`button[id*="trigger-${suffix}"]`);
      if (byLooseId) return byLooseId;
    }
    return tabs.find(b => String(b.id || '').includes('trigger-' + suffix)) || null;
  }

  function tabSelected(el) {
    if (!el) return false;
    return el.getAttribute('aria-selected') === 'true'
      || el.getAttribute('data-state') === 'active'
      || el.getAttribute('aria-checked') === 'true'
      || (el.dataset && el.dataset.state === 'active');
  }

  // ─── Resolution (1K/2K/4K) — generic finder; Flow's label/markup may vary ───────
  const RES_RE = /^(\d+\s?K|\d{3,4}\s?p)$/i;
  function resControl(res) {
    const want = String(res || '').toUpperCase().replace(/\s+/g, '');
    if (!want) return null;
    const bySuffix = tabBySuffix(want);
    if (bySuffix) return bySuffix;
    const cands = [...document.querySelectorAll('[role="tab"], button[role="tab"], [role="radio"], button, [role="menuitemradio"], [role="option"]')];
    return cands.find(el => visible(el) && (el.textContent || '').replace(/\s+/g, '').toUpperCase() === want) || null;
  }
  function readResolutionOptions() {
    const out = [];
    for (const el of document.querySelectorAll('[role="tab"], button[role="tab"], [role="radio"], [role="menuitemradio"]')) {
      if (!visible(el)) continue;
      const t = (el.textContent || '').replace(/\s+/g, ' ').trim();
      const norm = t.replace(/\s+/g, '').toUpperCase();
      if (RES_RE.test(t) && !out.includes(norm)) out.push(norm);
    }
    return out;
  }
  // Select a resolution (verified), and return whether it ended up active.
  async function selectResolution(res) {
    let el = resControl(res);
    if (!el) return { found: false, active: false };
    for (let a = 0; a < 3 && !tabSelected(resControl(res)); a++) {
      await click(el);
      await sleep(300);
      el = resControl(res) || el;
      if (tabSelected(el)) break;
      try { el.focus(); el.click(); } catch (e) {}
      await sleep(250);
    }
    return { found: true, active: !!(resControl(res) && tabSelected(resControl(res))) };
  }

  // ─── Slate prompt fill via React fiber (the reliable path) ──────────────────────
  function slateEditorInstance() {
    const el = document.querySelector(SLATE_SEL);
    if (!el) return null;
    const fk = Object.keys(el).find(k => k.startsWith('__reactFiber'));
    let fiber = fk ? el[fk] : null;
    while (fiber) {
      if (fiber.memoizedProps && fiber.memoizedProps.editor) return fiber.memoizedProps.editor;
      if (fiber.stateNode && fiber.stateNode.editor) return fiber.stateNode.editor;
      fiber = fiber.return;
    }
    return null;
  }

  // The text Flow actually validates against — Slate's model, not the DOM. A box
  // can SHOW text (DOM) while the model is empty → "Prompt must be provided".
  function slateModelText(slate) {
    try {
      const walk = (nodes) => (nodes || []).map(n => typeof n.text === 'string' ? n.text : walk(n.children || [])).join('');
      return walk(slate && slate.children || []).trim();
    } catch (e) { return ''; }
  }

  // Read both views of the prompt so callers can tell a real fill from a DOM-only one.
  function promptText() {
    const el = document.querySelector(PROMPT_SEL);
    const dom = (el && ('value' in el && el.tagName !== 'DIV' ? el.value : el.textContent) || '').trim();
    return { dom, model: slateModelText(slateEditorInstance()) };
  }

  // Detect a Next.js client-side crash ("Application error: a client-side
  // exception has occurred"). When this shows, the React tree is dead and the only
  // recovery is a reload of the project URL.
  function detectAppError() {
    const t = (document.body && document.body.textContent || '');
    if (/application error: a client-side exception/i.test(t)) return true;
    // The editor disappearing entirely on a /project/ URL is the same signal.
    if (/\/project\/[0-9a-f-]{36}/i.test(location.pathname) && !document.querySelector(SLATE_SEL) && /something went wrong/i.test(t)) return true;
    return false;
  }

  // Detect Flow's "Prompt must be provided" rejection toast (Sonner) — multilingual.
  function detectPromptRejected() {
    const match = (t) => {
      if (!t) return false;
      const l = t.toLowerCase();
      if (l.includes('must be provided')) return true;
      if (l.includes('prompt') && l.includes('required')) return true;
      if (t.includes('프롬프트') && (t.includes('필요') || t.includes('입력'))) return true;
      if (t.includes('プロンプト') && t.includes('必要')) return true;
      return false;
    };
    const sel = '[data-sonner-toaster] li, [data-sonner-toast], [role="alert"], [role="status"], [aria-live], [class*="toast"], [class*="error"], [class*="warning"]';
    for (const c of document.querySelectorAll(sel)) if (match(c.textContent || '')) return true;
    return match(document.body?.textContent || '');
  }

  async function fillPrompt(text, replaceAll = true) {
    const el = document.querySelector(PROMPT_SEL);
    if (!el) return { ok: false, error: 'no_editor' };
    el.focus();

    // textarea/input
    if ('value' in el && el.tagName !== 'DIV') {
      try {
        el.value = '';
        el.dispatchEvent(new Event('input', { bubbles: true }));
        el.value = text;
        el.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: text }));
        el.dispatchEvent(new Event('change', { bubbles: true }));
      } catch (e) {}
      await sleep(120);
      return { ok: String(el.value || '').trim().length > 0, persisted: String(el.value || '').trim().slice(0, 80), method: 'value' };
    }

    // ── PRIMARY: type through the DOM. Slate's Editable listens to beforeinput and
    // applies the change through its OWN transforms, so the model stays in sync with
    // React. We never call slate.apply/insertText or reassign slate internals here —
    // that is what was desyncing Slate↔React and crashing the page ("Application
    // error"). This is the same effect as a user selecting-all and typing over it.
    try {
      el.focus();
      await sleep(20);
      if (replaceAll) {
        try { document.execCommand('selectAll', false, null); } catch (e) {}
      }
      let inserted = false;
      try { inserted = document.execCommand('insertText', false, text); } catch (e) {}
      if (!inserted) {
        // Fallback to an explicit beforeinput/input pair that Slate also handles.
        try {
          el.dispatchEvent(new InputEvent('beforeinput', { bubbles: true, cancelable: true, inputType: 'insertReplacementText', data: text }));
          el.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: text }));
        } catch (e) {}
      }
      await sleep(140);
      const model = slateModelText(slateEditorInstance());
      const dom = (el.textContent || '').trim();
      if (model.length > 0) return { ok: true, modelOk: true, method: 'dom', model: model.slice(0, 80), dom: dom.slice(0, 80) };
      // DOM has text but Slate's model is still empty → last-resort Slate API below.
      if (dom.length > 0 && !slateEditorInstance()) return { ok: true, modelOk: false, method: 'dom-nomodel', dom: dom.slice(0, 80) };
    } catch (e) { /* fall through to the guarded Slate-API last resort */ }

    // ── LAST RESORT: direct Slate API. Only reached when the DOM path did not
    // populate the model. Guarded so a throw can't escape; still avoids any direct
    // mutation of slate.children/history.
    const slate = slateEditorInstance();
    if (slate) {
      try {
        el.focus();
        if (slate.selection) { try { slate.deleteFragment(); } catch (e) {} }
        else { try { slate.apply({ type: 'set_selection', properties: null, newProperties: { anchor: { path: [0, 0], offset: 0 }, focus: { path: [0, 0], offset: 0 } } }); } catch (e) {} }
        if (text) slate.insertText(text);
        if (typeof slate.onChange === 'function') slate.onChange();
        await sleep(120);
        const model = slateModelText(slate);
        const dom = (el.textContent || '').trim();
        return { ok: (model.length > 0 || dom.length > 0), modelOk: model.length > 0, method: 'slate-fallback', model: model.slice(0, 80), dom: dom.slice(0, 80) };
      } catch (e) {
        return { ok: false, modelOk: false, method: 'slate-error', error: String((e && e.message) || e) };
      }
    }

    const model = slateModelText(slateEditorInstance());
    const dom = (el.textContent || '').trim();
    return { ok: (model.length > 0 || dom.length > 0), modelOk: model.length > 0, method: 'none', model: model.slice(0, 80), dom: dom.slice(0, 80) };
  }

  // The empty→restore reset cycle: the specific recovery when the DOM shows text
  // but Flow's model is stale. Forces Flow to re-read the prompt from a clean state.
  async function resyncPrompt(text) {
    await fillPrompt('', true);
    await sleep(180);
    return fillPrompt(text, true);
  }

  // Best-effort: attach custom character-reference images by setting them on Flow's
  // reference/ingredients file input (the competitor's uploadCharRefViaFileInput).
  // NOTE: Flow's "add reference" control selector is not yet verified against live
  // Flow — this tries the common patterns and reports `found`/`error` so the exact
  // opener/input can be tuned from the service-worker console.
  async function uploadCharRefs(dataUrls) {
    const out = { ok: false, attached: 0, found: null, error: null };
    try {
      const urls = (dataUrls || []).filter(Boolean);
      if (!urls.length) { out.ok = true; return out; }

      // data URL → File objects
      const files = [];
      for (let i = 0; i < urls.length; i++) {
        const blob = await (await fetch(urls[i])).blob();
        const ext = (blob.type.split('/')[1] || 'png').replace('+xml', '');
        files.push(new File([blob], `charref-${i + 1}.${ext}`, { type: blob.type || 'image/png' }));
      }

      // 1) Try to open an "add reference / ingredients / character" control first.
      const openWords = ['reference', 'ingredient', 'character', 'add image', 'upload'];
      const opener = [...document.querySelectorAll('button, [role="button"]')]
        .find(b => openWords.some(w => (b.getAttribute('aria-label') || b.textContent || '').toLowerCase().includes(w)));
      if (opener) { try { opener.click(); } catch (e) {} await sleep(500); }

      // 2) Find an image file input and set the files on it.
      const input = [...document.querySelectorAll('input[type="file"]')]
        .find(el => !el.accept || /image/i.test(el.accept)) || document.querySelector('input[type="file"]');
      out.found = input ? (input.accept || 'file-input') : 'none';
      if (!input) { out.error = 'no_file_input'; return out; }

      const dt = new DataTransfer();
      files.forEach(f => dt.items.add(f));
      input.files = dt.files;
      input.dispatchEvent(new Event('input', { bubbles: true }));
      input.dispatchEvent(new Event('change', { bubbles: true }));
      await sleep(900);

      out.ok = true; out.attached = files.length;
      return out;
    } catch (e) {
      out.error = String((e && e.message) || e);
      return out;
    }
  }

  // ─── Project creation ──────────────────────────────────────────────────────────
  function projectId() {
    return (location.pathname.match(/\/project\/([0-9a-f-]{36})/i) || [])[1] ||
      (window.__afState && window.__afState.projectId) || null;
  }

  async function ensureProject(force = false) {
    if (!force && projectId()) return { ok: true, created: false, projectId: projectId() };
    const btn = findNewProjectButton();
    if (!btn) return { ok: false, error: 'no_new_project_button' };
    try { btn.scrollIntoView({ block: 'center', behavior: 'instant' }); } catch (e) {}
    await sleep(300 + Math.floor(Math.random() * 400));
    await click(btn);
    const ready = await waitForNewProjectReady(22000);
    await sleep(500);
    return { ok: ready || !!document.querySelector(SLATE_SEL), created: true, projectId: projectId() };
  }

  // Snapshot every tab in the panel so failures are diagnosable from the console
  // instead of guessed at: [{id, ac(aria-controls), sel(selected?), label}].
  function panelTabsDump() {
    return [...document.querySelectorAll('[role="tab"]')].map(t => ({
      id: t.id || '',
      ac: t.getAttribute('aria-controls') || '',
      sel: t.getAttribute('aria-selected') || t.getAttribute('data-state') || '',
      label: (t.getAttribute('aria-label') || t.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 24)
    }));
  }

  // ─── Configure (faithful port of configureImageMode / configureVideoMode) ───────
  // Returns a rich result (never throws): the caller decides whether the run is safe.
  async function prepare(opts) {
    opts = opts || {};
    const isImage = opts.storeMode === 'IMAGE';
    const modeSuffix = isImage ? 'IMAGE' : (opts.storeMode === 'VIDEO_FRAMES' ? 'VIDEO_FRAMES' : 'VIDEO');
    const dir = String(opts.ratio || '').toLowerCase() === 'portrait' ? 'PORTRAIT'
      : (String(opts.ratio || '').toLowerCase() === 'square' ? 'SQUARE' : 'LANDSCAPE');
    const dirLbl = { PORTRAIT: ['Portrait mode', '세로 모드'], LANDSCAPE: ['Landscape mode', '가로 모드'], SQUARE: ['Square mode', '정사각형 모드'] }[dir];
    const out = { storeMode: opts.storeMode, settings: false, agent: false, panel: false, mode: false, modeActive: false, ratio: false, count: false, model: false, tabs: [], error: null };

    // Exact selector chains, matching Flow Factory verbatim.
    const modeTabEl = () =>
      document.querySelector(`[aria-controls$="-content-${modeSuffix}"][role="tab"]`)
      || (isImage
        ? (document.querySelector('[aria-label="Image"][role="tab"]') || document.querySelector('[aria-label="이미지"][role="tab"]'))
        : (document.querySelector('[aria-label="Video"][role="tab"]') || document.querySelector('[aria-label="동영상"][role="tab"]')))
      || tabBySuffix(modeSuffix);
    const dirTabEl = () =>
      document.querySelector(`[aria-controls$="-content-${dir}"][role="tab"]`)
      || document.querySelector(`[aria-label="${dirLbl[0]}"][role="tab"]`)
      || document.querySelector(`[aria-label="${dirLbl[1]}"][role="tab"]`)
      || tabBySuffix(dir);

    try {
      // STEP 2–6 (IMAGE only): settings panel → grid → small → clear-on-submit →
      // CLOSE by re-clicking the settings button (toggle, NOT Escape).
      if (isImage) {
        const settingsBtn = findSettingsBtn();
        if (settingsBtn) {
          await click(settingsBtn); await sleep(500); out.settings = true;
          const grid = findGridTab(); if (grid) { await click(grid); await sleep(300); }
          const small = findSmallTab(); if (small) { await click(small); await sleep(300); }
          const clear = findClearPromptTab(); if (clear) { await click(clear); await sleep(300); }
          await click(settingsBtn); await sleep(500);
        }
      }

      // STEP 6.5: deactivate the new-UI Agent toggle.
      out.agent = await deactivateAgentButton();

      // STEP 7: open the model-settings drop-up (25 × 200ms wait, then click once).
      let modelBtn = null;
      for (let i = 0; i < 25 && !modelBtn; i++) { modelBtn = findModelSettingsBtn(); if (!modelBtn) await sleep(200); }
      if (!modelBtn) { out.error = 'no_model_settings_btn'; out.tabs = panelTabsDump(); }
      else {
        await click(modelBtn); await sleep(800); out.panel = true;

        // STEP 8: mode tab. The competitor clicks once; we additionally CONFIRM it
        // became active and re-click a few times if not — that is the whole bug:
        // a Radix tab that silently ignores the click leaves Flow on Video.
        let mt = await waitFor(() => modeTabEl(), 5000, 150);
        if (!mt) { out.error = 'no_mode_tab_' + modeSuffix; out.tabs = panelTabsDump(); }
        else {
          for (let attempt = 0; attempt < 4 && !out.modeActive; attempt++) {
            await click(mt);
            await sleep(350);
            mt = modeTabEl() || mt;
            out.modeActive = tabSelected(mt);
            if (out.modeActive) break;
            try { mt.focus(); } catch (e) {}      // Radix automatic activation = focus selects
            try { mt.click(); } catch (e) {}
            await sleep(300);
            mt = modeTabEl() || mt;
            out.modeActive = tabSelected(mt);
          }
          out.mode = true;
          out.tabs = panelTabsDump();
          await sleep(300);   // panel re-renders on mode change — settle

          // STEP 9: direction.
          const dt = dirTabEl();
          if (dt) { await click(dt); out.ratio = tabSelected(dirTabEl() || dt); await sleep(300); }

          // STEP 10: output count — VERIFIED. If this doesn't stick, Flow keeps its
          // default (often x2/x4), so one prompt yields several images. Confirm it.
          const cnt = Math.max(1, Math.min(4, parseInt(opts.count, 10) || 1));
          out.count = cnt;
          // Robust count-tab finder: Flow labels these tabs "x4" / "4" / "×4" and the
          // aria-controls suffix varies — try every form before giving up.
          const cntTabEl = () => {
            let el = tabBySuffix(String(cnt))
              || document.querySelector(`[aria-label="x${cnt}"][role="tab"]`)
              || document.querySelector(`[aria-label="${cnt}"][role="tab"]`);
            if (el) return el;
            const want = [`x${cnt}`, `×${cnt}`, String(cnt)];
            return [...document.querySelectorAll('[role="tab"], [role="radio"], button')]
              .find(b => want.includes((b.getAttribute('aria-label') || b.textContent || '').replace(/\s+/g, '').toLowerCase())) || null;
          };
          let ct = cntTabEl();
          if (ct) {
            for (let a = 0; a < 4 && !tabSelected(cntTabEl()); a++) {
              await click(ct);
              await sleep(300);
              ct = cntTabEl() || ct;
              if (tabSelected(ct)) break;
              try { ct.focus(); ct.click(); } catch (e) {}
              await sleep(250);
            }
          }
          out.countActive = !!(cntTabEl() && tabSelected(cntTabEl()));

          // STEP 10.5: resolution (1K/2K/4K) — discover what Flow offers, then apply
          // the requested one if present. Empty resolution = leave Flow's default.
          out.availableResolutions = readResolutionOptions();
          if (opts.resolution) {
            const r = await selectResolution(opts.resolution);
            out.resolution = opts.resolution;
            out.resolutionActive = !!(r && r.active);
            out.resolutionFound = !!(r && r.found);
          }

          // STEP 11–12: model dropdown → capture available models, then pick.
          if (opts.modelText) {
            const dd = await waitFor(() => findModelDropdownBtn(), 3000, 150);
            if (dd) {
              await click(dd); await sleep(500);
              out.availableModels = readMenuModelNames();   // piggyback discovery
              const item = isImage ? findModelByName(opts.modelText) : pickVeoModelItem(opts.modelText);
              if (item) { await click(item); out.model = true; await sleep(300); }
              else esc();
            }
          }
        }
      }
    } catch (e) { out.error = String((e && e.message) || e); }

    // Always log the outcome so the SW console shows exactly what happened.
    try { (window.__afLog || console.log)('[AutoFlow prepare]', JSON.stringify(out)); } catch (e) {}

    esc(); await sleep(300);
    await waitForPanelClosed(3000);
    await sleep(400);
    return out;
  }

  // ─── Submit readiness / acceptance ──────────────────────────────────────────────
  async function waitForSubmitEnabled(timeout = 4000) {
    return !!(await waitFor(() => {
      const b = findSubmitButton();
      return b && !b.disabled && b.getAttribute('aria-disabled') !== 'true' && b.getAttribute('data-state') !== 'disabled' ? b : null;
    }, timeout, 100));
  }

  async function waitForPanelClosed(timeout = 3000) {
    await waitFor(() => { const p = document.querySelector('button[id*="trigger-IMAGE"]'); return !p || p.offsetParent === null; }, timeout, 100);
    return true;
  }

  // Acceptance: the editor empties (clear-on-submit) OR a new gallery tile appears.
  async function waitForSubmitAccepted(tileCountBefore, timeout = 12000) {
    const start = Date.now();
    while (Date.now() - start < timeout) {
      const txt = document.querySelector(SLATE_SEL)?.textContent?.trim() || '';
      if (txt === '') return { accepted: true, signal: 'editor-empty' };
      if (document.querySelectorAll('[data-tile-id]').length > tileCountBefore) return { accepted: true, signal: 'new-tile' };
      await sleep(300);
    }
    return { accepted: false, signal: 'timeout' };
  }

  function getSubmitRect() {
    const btn = findSubmitButton();
    if (!btn) return null;
    const r = btn.getBoundingClientRect();
    return {
      x: r.x, y: r.y, w: r.width, h: r.height,
      disabled: btn.disabled || btn.getAttribute('aria-disabled') === 'true' || btn.getAttribute('data-state') === 'disabled'
    };
  }

  function tileCount() { return document.querySelectorAll('[data-tile-id]').length; }

  function submitDiagnostics() {
    const btn = findSubmitButton();
    const ed = document.querySelector(PROMPT_SEL);
    const btxt = btn ? `${btn.textContent || ''} ${btn.getAttribute('aria-label') || ''} ${btn.title || ''}`.replace(/\s+/g, ' ').trim() : '';
    return {
      hasEditor: !!ed,
      promptText: ((ed && ('value' in ed ? ed.value : ed.textContent)) || '').trim().slice(0, 120),
      hasButton: !!btn,
      buttonText: btxt.slice(0, 120),
      disabled: !!(btn && (btn.disabled || btn.getAttribute('aria-disabled') === 'true' || btn.getAttribute('data-state') === 'disabled')),
      url: location.href, tiles: tileCount(), projectId: projectId()
    };
  }

  window.__afEngine = {
    ensureProject, prepare, fillPrompt, resyncPrompt, uploadCharRefs, promptText, detectPromptRejected,
    detectAppError, readModels, getSubmitRect, submitDiagnostics,
    waitForSubmitEnabled, waitForSubmitAccepted, waitForNewProjectReady,
    tileCount, projectId,
    hasEditor: () => !!document.querySelector(PROMPT_SEL),
    findNewProjectButton: () => !!findNewProjectButton()
  };
})();
