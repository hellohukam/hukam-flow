/* AutoFlow — local, privacy-preserving usage analytics.
 *
 * Counts feature-usage events in chrome.storage.local. NOTHING leaves the device:
 * no network, no IDs, no external service, no new permissions. The aggregated
 * counts are surfaced in Settings → Usage so you can see which features get used
 * most. If you ever want remote collection, flush getAnalytics() to your own
 * endpoint from here — but that would add a privacy surface + a host permission.
 */

const KEY = 'analytics';

function blank() {
  return { firstSeen: Date.now(), lastSeen: Date.now(), events: {}, modes: {} };
}

// Read-modify-write each call. Event volume is tiny (one per user action), so this
// is simpler and more crash-safe than an in-memory cache the worker could lose.
export async function track(event, props = {}) {
  if (!event) return;
  try {
    const store = (await chrome.storage.local.get(KEY))[KEY] || blank();
    store.events = store.events || {};
    store.events[event] = (store.events[event] || 0) + 1;
    if (props.mode) {
      store.modes = store.modes || {};
      store.modes[props.mode] = (store.modes[props.mode] || 0) + 1;
    }
    store.lastSeen = Date.now();
    await chrome.storage.local.set({ [KEY]: store });
  } catch (e) { /* analytics must never break a feature */ }
}

export async function getAnalytics() {
  try {
    return (await chrome.storage.local.get(KEY))[KEY] || blank();
  } catch { return blank(); }
}

export async function resetAnalytics() {
  try { await chrome.storage.local.set({ [KEY]: blank() }); } catch {}
}
