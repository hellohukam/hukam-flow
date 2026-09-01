(function() {
  if (window.__afContentInstalled) return;
  window.__afContentInstalled = true;

  // Inject page-hook.js into the MAIN world so it can intercept window.fetch
  const script = document.createElement('script');
  script.src = chrome.runtime.getURL('src/page-hook.js');
  script.async = false;
  script.onload = () => script.remove();
  script.onerror = () => script.remove();
  (document.head || document.documentElement).appendChild(script);

  // Minimal message listener for health checks
  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (msg.type === 'PING') {
      sendResponse({ ok: true, href: location.href });
      return false;
    }
  });
})();
