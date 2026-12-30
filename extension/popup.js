import { READER } from './config.js';
import { SignedOut, api, setBadge, unreadTotal, updateBadge } from './common.js';

const $ = (id) => document.getElementById(id);
const say = (t, bad) => { $('msg').textContent = t || ''; $('msg').className = 'msg' + (bad ? ' bad' : ''); };
const newer = (a, b) => { const x = a.split('.').map(Number), y = b.split('.').map(Number); for (let i = 0; i < 3; i++) if ((x[i] || 0) !== (y[i] || 0)) return (x[i] || 0) > (y[i] || 0); return false; };
const go = (url) => chrome.tabs.create({ url }).then(() => window.close());
$('open').onclick = (e) => { e.preventDefault(); go(READER + '/'); };

function signedOut() {
  $('count').textContent = 'Reader'; $('items').textContent = ''; $('foot').hidden = true; $('follow').hidden = true;
  const b = document.createElement('button'); b.className = 'primary'; b.textContent = 'Sign in';
  b.onclick = () => go(READER + '/');
  $('msg').className = 'msg'; $('msg').textContent = 'You are signed out of Reader. '; $('msg').append(b);
}

async function showArticles(feeds) {
  const total = unreadTotal(feeds);
  $('count').textContent = total + ' unread';
  const { articles } = await api('/api/articles?filter=unread&limit=10');
  const ul = $('items'); ul.textContent = '';
  const title = Object.fromEntries(feeds.map((f) => [f.id, f.title]));
  for (const a of articles) {
    const b = document.createElement('button');
    const t = document.createElement('div'); t.className = 't'; t.textContent = a.title;
    const m = document.createElement('div'); m.className = 'm'; m.textContent = title[a.feed_id] || '';
    b.append(t, m);
    b.onclick = async () => { // mark as read first: the popup closes as soon as the new tab opens
      try { await api('/api/articles/' + a.id, { method: 'PATCH', body: { read: true } }); await updateBadge().catch(() => {}); } catch {}
      go(/^https?:\/\//.test(a.link || '') ? a.link : READER + '/');
    };
    const li = document.createElement('li'); li.append(b); ul.append(li);
  }
  say(articles.length ? '' : 'No unread articles.');
  $('foot').hidden = !articles.length;
}

async function offerFollow(d) {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!tab || !/^https?:\/\//.test(tab.url || '')) return;
  let feeds;
  try { feeds = (await api('/api/feeds/discover', { method: 'POST', body: { url: tab.url } })).feeds; } catch { return; }
  if (!feeds.length) return;
  const have = new Set(d.feeds.map((f) => f.url));
  const feed = feeds.find((f) => !have.has(f.url));
  $('follow').hidden = false;
  $('followUrl').textContent = (feed || feeds[0]).title || (feed || feeds[0]).url;
  const sel = $('folder'); sel.textContent = '';
  sel.append(new Option('No folder', ''));
  for (const f of d.folders) sel.append(new Option(f.name, f.id));
  const btn = $('followBtn');
  if (!feed) { btn.textContent = 'Following'; btn.disabled = true; sel.hidden = true; return; }
  btn.onclick = async () => {
    btn.disabled = true; btn.textContent = 'Following…';
    try {
      await api('/api/feeds', { method: 'POST', body: { url: feed.url, folder_id: sel.value ? Number(sel.value) : null } });
      btn.textContent = 'Following'; sel.hidden = true;
      const nd = await updateBadge(); await showArticles(nd.feeds);
    } catch (e) {
      if (e instanceof SignedOut) return signedOut();
      btn.disabled = false; btn.textContent = 'Follow this site'; say(e.message, true);
    }
  };
}

// A newer extension version is announced in Reader's own files (the extension does not update itself).
async function checkUpdate() {
  try {
    const m = await api('/extension/manifest.json');
    if (newer(m.version, chrome.runtime.getManifest().version)) { $('update').hidden = false; $('updateLink').onclick = (e) => { e.preventDefault(); go(READER + '/#extension'); }; }
  } catch {}
}

(async () => {
  say('Loading…');
  try {
    const d = await updateBadge();
    await showArticles(d.feeds);
    await offerFollow(d);
    await checkUpdate();
  } catch (e) {
    if (e instanceof SignedOut) { await setBadge(null); signedOut(); } else say(e.message, true);
  }
})();

$('markAll').onclick = async () => {
  try {
    await api('/api/articles/read', { method: 'POST', body: {} });
    const d = await updateBadge(); await showArticles(d.feeds);
  } catch (e) { if (e instanceof SignedOut) signedOut(); else say(e.message, true); }
};
