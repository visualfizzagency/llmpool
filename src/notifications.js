// Remote notifications: fetch a small JSON from GitHub Pages so the
// maintainer can message all users anytime by editing docs/notifications.json
// and pushing — no app release needed. Fail silently when offline.
export const NOTIFICATIONS_URL = 'https://visualfizzagency.github.io/llmpool/notifications.json';
const CACHE_MS = 6 * 3600 * 1000; // check on startup, then at most every 6h
let cache = null;

const cleanText = (v, max) => String(v ?? '').replace(/[<>\u0000-\u001f\u007f]/g, '').trim().slice(0, max);
function cleanLink(link, linkText) {
  try {
    const u = new URL(String(link || ''));
    if (u.protocol !== 'https:') return null;
    return { link: u.href, linkText: cleanText(linkText, 60) || 'Open' };
  } catch { return null; }
}

export function sanitizeNotifications(data, dismissed = [], now = Date.now()) {
  const list = Array.isArray(data) ? data : (Array.isArray(data?.notifications) ? data.notifications : []);
  const seen = new Set(dismissed);
  const out = [];
  for (const n of list.slice(0, 20)) {
    const id = cleanText(n?.id, 80).replace(/[^a-zA-Z0-9._-]/g, '');
    const title = cleanText(n?.title, 120);
    const message = cleanText(n?.message, 500);
    if (!id || !title || !message || seen.has(id)) continue;
    if (n.expires && !(Date.parse(n.expires) > now)) continue;
    const links = [];
    const primary = cleanLink(n.link, n.linkText);
    if (primary) links.push(primary);
    for (const l of (Array.isArray(n.links) ? n.links.slice(0, 3) : [])) {
      const c = cleanLink(l?.link, l?.linkText);
      if (c && !links.some(x => x.link === c.link)) links.push(c);
    }
    out.push({ id, title, message, links, ...(links[0] || {}) });
    if (out.length >= 3) break; // never spam: max 3 banners
  }
  return out;
}

export async function fetchNotifications(dismissed = [], fetchFn = fetch) {
  if (cache && Date.now() - cache.at < CACHE_MS) {
    return sanitizeNotifications(cache.data, dismissed);
  }
  try {
    const r = await fetchFn(NOTIFICATIONS_URL, {
      headers: { Accept: 'application/json', 'User-Agent': 'LLMPool' },
      signal: AbortSignal.timeout(8000),
    });
    if (!r.ok) return [];
    const data = await r.json();
    cache = { at: Date.now(), data };
    return sanitizeNotifications(data, dismissed);
  } catch { return []; } // offline / bad JSON: stay quiet
}
export function _resetNotificationCache() { cache = null; }
