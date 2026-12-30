// Shared by the popup and the background worker. The extension stays thin: all logic is in Reader's API,
// and it uses the browser's existing Cloudflare login (cookie), so no key or password is stored.
import { READER } from './config.js';

export class SignedOut extends Error {}
export class ApiError extends Error {}

// credentials: 'include' sends the Cloudflare Access cookie. redirect: 'manual' turns the redirect to the
// Cloudflare login page into an opaque redirect, which (like a 401/403 or a login page) means "signed out".
export async function api(path, opts = {}) {
  const body = opts.body !== undefined ? JSON.stringify(opts.body) : undefined;
  let r;
  try {
    r = await fetch(READER + path, { method: opts.method || 'GET', credentials: 'include', redirect: 'manual', cache: 'no-store',
      headers: body ? { 'Content-Type': 'application/json' } : {}, body });
  } catch { throw new ApiError('Cannot reach Reader'); }
  if (r.type === 'opaqueredirect' || r.status === 401 || r.status === 403 || (r.status >= 300 && r.status < 400)) throw new SignedOut();
  if (!(r.headers.get('content-type') || '').includes('json')) throw new SignedOut(); // a login page instead of the API
  const data = await r.json().catch(() => ({}));
  if (!r.ok) throw new ApiError(data.error || 'Reader answered ' + r.status);
  return data;
}

export const unreadTotal = (feeds) => feeds.reduce((n, f) => n + (f.unread || 0), 0);

export async function setBadge(n) { // n: a number, or null when signed out / unreachable
  const text = n == null ? '!' : n > 999 ? '999+' : n > 0 ? String(n) : '';
  await chrome.action.setBadgeText({ text });
  await chrome.action.setBadgeBackgroundColor({ color: n == null ? '#777777' : '#c04a00' });
  await chrome.action.setTitle({ title: n == null ? 'Reader (signed out)' : 'Reader: ' + n + ' unread' });
}

// Fetches the feeds (with their unread counts) and shows the total on the icon.
export async function updateBadge() {
  try {
    const d = await api('/api/feeds');
    await setBadge(unreadTotal(d.feeds));
    return d;
  } catch (e) {
    await setBadge(null);
    throw e;
  }
}
