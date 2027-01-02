const APP_VERSION = '5';
// Browser errors go to /api/log (the Worker logs them as errors with source "client"). Only message, stack,
// page path and app version are sent, never user data. Max 5 per page load.
let reports = 0;
const report = (e) => {
  if (reports >= 5) return; reports++;
  try {
    const m = (e && e.message) || e;
    fetch('/api/log', { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ message: String(m).slice(0, 500), stack: String((e && e.stack) || '').slice(0, 2048), path: location.pathname, version: APP_VERSION }) }).catch(() => {});
  } catch {}
};
addEventListener('error', (ev) => report(ev.error || ev.message));
addEventListener('unhandledrejection', (ev) => report(ev.reason));

const $ = (id) => document.getElementById(id);
const el = (tag, props, ...kids) => { const e = Object.assign(document.createElement(tag), props); e.append(...kids); return e; }; // text goes in via textContent
const S = { feeds: [], folders: [], view: { type: 'all' }, tab: 'unread', q: '', articles: [], rules: [], next: null, cur: null, seq: 0, prefetched: new Set(), cache: new Map(), loading: false };

class ApiError extends Error {}
async function api(path, opts = {}) {
  let r;
  try { r = await fetch(path, opts.body && typeof opts.body !== 'string' ? { ...opts, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(opts.body) } : opts); }
  catch (e) { throw new ApiError('You are offline or the server cannot be reached'); }
  const data = await r.json().catch(() => ({}));
  if (!r.ok) throw new ApiError(r.status === 503 && data.error === 'offline' ? 'You are offline' : data.error || path + ' answered ' + r.status);
  return data;
}
const say = (msg) => { $('err').textContent = msg || ''; };
const fail = (e) => { say(e instanceof ApiError ? e.message : 'Something went wrong'); if (!(e instanceof ApiError)) report(e); };

// ---- Cleaning article HTML (the Worker cleans it too; this is the second layer, and a CSP blocks scripts as a third).
const XHTML = 'http://www.w3.org/1999/xhtml';
const OK_TAGS = new Set('a abbr b blockquote br caption code dd del div dl dt em figcaption figure h1 h2 h3 h4 h5 h6 hr i img ins kbd li ol p pre q s small span strong sub sup table tbody td tfoot th thead tr u ul'.split(' '));
const DROP = new Set('script style iframe object embed noscript template svg math form head title textarea select button input audio video canvas applet frame frameset link meta base noframes xmp plaintext'.split(' '));
const OK_ATTR = { a: ['href', 'title'], img: ['src', 'alt', 'title', 'width', 'height'], td: ['colspan', 'rowspan'], th: ['colspan', 'rowspan'], ol: ['start'], abbr: ['title'] };
const safeUrl = (v) => { try { const u = new URL(v.replace(/[\u0000-\u001f\u007f\s]+/g, '')); return u.protocol === 'https:' || u.protocol === 'http:' || u.protocol === 'mailto:' ? u : null; } catch { return null; } };
function clean(node) {
  for (const c of [...node.childNodes]) {
    if (c.nodeType === 3) continue;
    if (c.nodeType !== 1) { c.remove(); continue; }
    const tag = c.localName;
    if (c.namespaceURI !== XHTML || DROP.has(tag)) { c.remove(); continue; }
    clean(c);
    if (!OK_TAGS.has(tag)) { c.replaceWith(...c.childNodes); continue; }
    for (const a of [...c.attributes]) if (!(OK_ATTR[tag] || []).includes(a.name)) c.removeAttribute(a.name);
    for (const a of ['width', 'height', 'colspan', 'rowspan', 'start']) if (c.hasAttribute(a) && !/^\d{1,4}$/.test(c.getAttribute(a))) c.removeAttribute(a);
    if (tag === 'a' || tag === 'img') {
      const k = tag === 'a' ? 'href' : 'src', u = c.hasAttribute(k) && safeUrl(c.getAttribute(k));
      if (!u || (tag === 'img' && u.protocol === 'mailto:')) c.removeAttribute(k);
      else c.setAttribute(k, tag === 'img' ? u.href.replace(/^http:/, 'https:') : u.href);
      if (tag === 'a') { c.target = '_blank'; c.rel = 'noopener noreferrer nofollow'; } else { c.loading = 'lazy'; c.referrerPolicy = 'no-referrer'; }
    }
  }
}
function sanitize(html) { const t = document.createElement('template'); t.innerHTML = html || ''; clean(t.content); return t.content; }

// ---- Helpers
const ago = (ms) => {
  const m = Math.round((Date.now() - ms) / 60000);
  if (m < 1) return 'now'; if (m < 60) return m + ' min'; if (m < 1440) return Math.round(m / 60) + ' h';
  return m < 43200 ? Math.round(m / 1440) + ' d' : new Date(ms).toLocaleDateString();
};
const feedOf = (id) => S.feeds.find((f) => f.id === id);
const inView = (a) => S.view.type === 'all' || (S.view.type === 'feed' ? a.feed_id === S.view.id : (feedOf(a.feed_id) || {}).folder_id === S.view.id);

// ---- Sidebar
function renderTree() {
  const tree = $('tree'); tree.textContent = '';
  const row = (cls, label, n, view, extra) => {
    const b = el('button', { className: cls }, el('span', { className: 'nm', textContent: label }));
    if (extra) b.append(extra);
    if (n) b.append(el('span', { className: 'n', textContent: n }));
    b.setAttribute('aria-current', String(S.view.type === view.type && S.view.id === view.id));
    b.onclick = () => select(view);
    return b;
  };
  const feedRow = (f) => {
    const bad = f.error ? el('span', { className: 'bad', textContent: '⚠', title: 'Last fetch failed: ' + f.error + (f.fail_count > 1 ? ' (' + f.fail_count + ' times)' : '') }) : null;
    if (bad) bad.setAttribute('aria-label', 'Failing: ' + f.error);
    return row('feed', f.title || f.url, f.unread, { type: 'feed', id: f.id }, bad);
  };
  const total = S.feeds.reduce((n, f) => n + f.unread, 0);
  if (navigator.setAppBadge) (total ? navigator.setAppBadge(total) : navigator.clearAppBadge()).catch(() => {});
  tree.append(row('', 'All articles', total, { type: 'all' }));
  for (const fo of S.folders) {
    const fs = S.feeds.filter((f) => f.folder_id === fo.id);
    tree.append(row('folder', fo.name, fs.reduce((n, f) => n + f.unread, 0), { type: 'folder', id: fo.id }), ...fs.map(feedRow));
  }
  const ids = new Set(S.folders.map((f) => f.id));
  tree.append(...S.feeds.filter((f) => !ids.has(f.folder_id)).map(feedRow));
  if (!S.feeds.length) tree.append(el('p', { className: 'empty', textContent: 'No feeds yet. Add one with "+ Feed" or import an OPML file.' }));
}
async function loadFeeds() {
  const d = await api('/api/feeds');
  S.feeds = d.feeds; S.folders = d.folders;
  if (S.view.type === 'feed' && !feedOf(S.view.id)) S.view = { type: 'all' };
  if (S.view.type === 'folder' && !S.folders.some((f) => f.id === S.view.id)) S.view = { type: 'all' };
  renderTree(); renderTitle();
}
// What a stored failure reason means, in plain words. A Reddit feed gets its own text: no new address helps there.
const isReddit = (u) => { try { const h = new URL(u).hostname; return h === 'reddit.com' || h.endsWith('.reddit.com'); } catch { return false; } };
function explain(f) {
  const e = f.error || '', code = (e.match(/^HTTP (\d+)$/) || [])[1];
  if (isReddit(f.url)) return 'Reddit ended its RSS feeds in November 2026, so this feed will not work again and a new address will not help.';
  if (code === '404' || code === '410') return 'This address does not exist any more. The site may have moved or removed the feed.';
  if (code === '401' || code === '403') return 'The site refuses Reader. It may block feed readers or need a login.';
  if (code === '429') return 'The site says Reader asks too often. Reader tries again later.';
  if (code && code[0] === '5') return 'The site has a problem on its side. This often passes by itself.';
  if (e === 'could not connect' || e === 'timed out' || e === 'download failed') return 'Reader cannot connect to the site, or it takes too long to answer.';
  if (e === 'not a feed') return 'This address is not a feed. It may be a web page or another kind of file.';
  if (e === 'too large') return 'This feed is too large for Reader to read.';
  return 'Reader could not read this feed.';
}
const when = (ms) => new Date(ms).toLocaleString();
function renderFail() {
  const box = $('feedFail'), f = S.view.type === 'feed' && feedOf(S.view.id);
  box.textContent = '';
  box.hidden = !(f && f.error);
  if (box.hidden) return;
  const since = f.first_failed ? 'Failing since ' + when(f.first_failed) : f.last_fetched ? 'Last tried ' + when(f.last_fetched) : '';
  const worked = f.last_ok ? 'last worked ' + when(f.last_ok) : 'no successful fetch known';
  const b = (text, cls, fn) => { const x = el('button', { type: 'button', textContent: text, className: cls || '' }); x.onclick = fn; return x; };
  box.append(el('p', { textContent: explain(f) }),
    el('p', { className: 'when', textContent: [since, worked].filter(Boolean).join(' · ') }),
    el('p', { className: 'tech', textContent: 'Technical reason: ' + f.error + (f.fail_count > 1 ? ' (' + f.fail_count + ' times)' : '') }),
    el('div', { className: 'acts' }, b('Change address', 'primary', () => openFeed(true)), b('Try again', '', retryFeed), b('Remove feed', 'danger', removeFeed)));
}
async function retryFeed() {
  const id = S.view.id;
  try { await api('/api/refresh', { method: 'POST', body: { feed_id: id } }); await loadFeeds(); await loadList(true); } catch (e) { fail(e); }
}
function renderTitle() {
  const v = S.view;
  $('title').textContent = v.type === 'all' ? 'All articles' : v.type === 'feed' ? (feedOf(v.id) || {}).title : (S.folders.find((f) => f.id === v.id) || {}).name;
  $('more').hidden = v.type === 'all';
  $('more').setAttribute('aria-label', v.type === 'feed' ? 'Feed options' : 'Folder options');
  renderFail();
}
function select(view) {
  S.view = view; document.body.classList.remove('nav');
  renderTree(); renderTitle(); loadList(true);
}

// ---- Article list
async function loadList(reset) {
  const seq = ++S.seq;
  // A section switch shows what was fetched last time for it at once (then refreshes it), or "Loading..." while the first fetch runs.
  const key = S.view.type + (S.view.id || '') + '|' + S.tab, hit = reset && !S.q && S.cache.get(key);
  if (reset) { S.articles = hit ? hit.articles.slice() : []; S.next = hit ? hit.next : null; S.loading = !hit; renderList(); }
  const p = new URLSearchParams({ filter: S.q && S.tab === 'unread' ? 'all' : S.tab });
  if (S.view.type !== 'all') p.set(S.view.type, S.view.id);
  if (S.q) p.set('q', S.q);
  if (!reset && S.next) p.set('before', S.next);
  try {
    const d = await api('/api/articles?' + p);
    if (seq !== S.seq) return;
    say(''); S.loading = false;
    if (reset) S.articles = [];
    S.articles.push(...d.articles); S.next = d.next;
    if (!S.q && !p.has('before')) S.cache.set(key, { articles: d.articles.slice(), next: d.next });
    renderList();
    prefetch(d.articles.slice(0, 15));
  } catch (e) { if (seq === S.seq) { S.loading = false; if (reset && !hit) renderList(); fail(e); } }
}
// The first articles are fetched ahead, so the service worker keeps them readable offline.
async function prefetch(list) {
  for (const a of list) {
    if (S.prefetched.has(a.id)) continue;
    S.prefetched.add(a.id);
    try { await fetch('/api/articles/' + a.id); } catch { return; }
  }
}
function renderList() {
  const ul = $('items'); ul.textContent = '';
  for (const a of S.articles) {
    const f = feedOf(a.feed_id);
    const b = el('button', {}, el('div', { className: 't', textContent: a.title }),
      el('div', { className: 'm', textContent: (f ? f.title + ' · ' : '') + ago(a.published) }),
      el('div', { className: 'x', textContent: a.excerpt || '' }));
    if (a.starred) b.firstChild.prepend(el('span', { className: 'star', textContent: '★ ' }));
    if (a.hidden_by) b.insertBefore(el('div', { className: 'why', textContent: 'Hidden by: ' + (ruleById(a.hidden_by) ? ruleText(ruleById(a.hidden_by)) : 'a rule that was removed') }), b.lastChild);
    b.onclick = () => { if (!swiped) open(a.id); };
    const c = el('button', { type: 'button', className: 'chk', textContent: '✓' }); c.onclick = () => toggleRead(a.id);
    ul.append(el('li', { className: 'item' + (a.read ? ' read' : '') + (S.cur && S.cur.id === a.id ? ' sel' : ''), id: 'a' + a.id }, b, c));
    markRow(a, c);
  }
  if (!S.articles.length) ul.append(el('li', { className: 'empty', textContent: S.loading ? 'Loading…' : S.q ? 'Nothing found.' : S.tab === 'unread' ? 'No unread articles.' : S.tab === 'starred' ? 'No starred articles.' : S.tab === 'hidden' ? 'No hidden articles.' : 'No articles.' }));
  if (S.next) { const m = el('button', { id: 'moreBtn', textContent: 'Load more' }); m.onclick = () => loadList(false); ul.append(el('li', {}, m)); }
  document.querySelectorAll('.tabs button').forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.tab === S.tab)));
}

function markRow(a, c) {
  const li = $('a' + a.id); if (!li) return;
  c = c || li.querySelector('.chk');
  li.classList.toggle('read', !!a.read);
  c.setAttribute('aria-label', a.read ? 'Mark as unread' : 'Mark as read'); c.setAttribute('aria-pressed', String(!!a.read));
}
// The row button marks at once, updating only that row (the list is not redrawn, so focus and scroll stay), and undoes it if saving fails.
const saving = new Map();
function toggleRead(id) {
  const a = S.articles.find((x) => x.id === id); if (!a) return;
  const to = a.read ? 0 : 1;
  const f = feedOf(a.feed_id), count = f && !a.hidden_by;
  const apply = (v) => {
    if (!!a.read === !!v) return;
    a.read = v; if (S.cur && S.cur.id === id) { S.cur.read = v; $('unread').textContent = v ? 'Mark unread' : 'Mark read'; }
    if (count) { f.unread = Math.max(0, f.unread + (v ? -1 : 1)); renderTree(); }
    markRow(a);
  };
  apply(to);
  const run = async () => {
    try { await api('/api/articles/' + id, { method: 'PATCH', body: { read: !!to } }); }
    catch (e) { if (!!a.read === !!to) apply(to ? 0 : 1); fail(e); }
  };
  saving.set(id, (saving.get(id) || Promise.resolve()).then(run));
}

// Swipe a row: right marks it read (or unread), left stars it (or removes the star).
let sw = null, swiped = false;
const ul = $('items');
ul.addEventListener('touchstart', (e) => {
  const li = e.target.closest('li[id^="a"]'); if (!li || e.touches.length !== 1 || e.target.closest('.chk')) { sw = null; return; }
  sw = { li, x: e.touches[0].clientX, y: e.touches[0].clientY, dx: 0, on: false };
}, { passive: true });
ul.addEventListener('touchmove', (e) => {
  if (!sw) return;
  const dx = e.touches[0].clientX - sw.x, dy = e.touches[0].clientY - sw.y;
  if (!sw.on) { if (Math.abs(dy) > 12 && Math.abs(dy) > Math.abs(dx)) { sw = null; return; } if (Math.abs(dx) > 12) sw.on = true; else return; }
  sw.dx = dx; sw.li.style.transform = 'translateX(' + Math.max(-120, Math.min(120, dx)) + 'px)'; sw.li.style.opacity = '.6';
}, { passive: true });
const swipeEnd = () => {
  if (!sw) return;
  const { li, dx, on } = sw; sw = null; li.style.transform = li.style.opacity = '';
  if (!on) return;
  swiped = true; setTimeout(() => { swiped = false; }, 400);
  const a = S.articles.find((x) => 'a' + x.id === li.id);
  if (a && Math.abs(dx) > 70) setFlags(a, dx > 0 ? { read: !a.read } : { starred: !a.starred });
};
ul.addEventListener('touchend', swipeEnd); ul.addEventListener('touchcancel', swipeEnd);

// ---- Reading
// While no article is loaded, the article buttons are disabled and act on nothing.
function lockActions(on) {
  ['star', 'unread', 'filterLike'].forEach((i) => { $(i).disabled = on; });
  const o = $('orig'); o.setAttribute('aria-disabled', String(on)); if (on) o.hidden = true;
}
let openSeq = 0;
async function open(id) {
  const seq = ++openSeq;
  S.cur = null; lockActions(true);
  document.querySelectorAll('#items li.sel').forEach((l) => l.classList.remove('sel'));
  const li = $('a' + id); if (li) li.classList.add('sel');
  const doc = $('doc'); doc.className = 'none'; doc.textContent = ''; doc.append(el('p', { textContent: 'Loading…' }));
  document.body.dataset.pane = 'read';
  try {
    const a = await api('/api/articles/' + id);
    if (seq !== openSeq) return;
    S.cur = a; renderArticle(); lockActions(false);
    document.body.dataset.pane = 'read';
    if (!history.state || !history.state.read) history.pushState({ read: 1 }, '');
    if (!a.read) setFlags(a, { read: true });
  } catch (e) {
    if (seq !== openSeq) return;
    doc.textContent = ''; doc.append(el('p', { textContent: 'Could not load this article.' }));
    fail(e);
  }
}
function renderArticle() {
  const a = S.cur, doc = $('doc');
  doc.className = ''; doc.textContent = '';
  const c = el('div', { id: 'content' });
  c.append(sanitize(a.content));
  if (!c.textContent.trim() && !c.querySelector('img')) c.append(el('p', { textContent: 'This feed has no text for this article. Use "Open original".' }));
  doc.append(el('h1', { textContent: a.title }),
    el('p', { id: 'ameta', textContent: [a.feed_title, a.author, new Date(a.published).toLocaleString()].filter(Boolean).join(' · ') }), c);
  const o = $('orig'); const u = a.link && safeUrl(a.link);
  if (u && u.protocol !== 'mailto:') { o.href = u.href; o.hidden = false; } else o.hidden = true;
  $('star').setAttribute('aria-pressed', String(!!a.starred)); $('star').textContent = a.starred ? '★ Starred' : '☆ Star';
  $('unread').textContent = a.read ? 'Mark unread' : 'Mark read';
  $('reader').scrollTop = 0;
  document.querySelectorAll('#items li.sel').forEach((l) => l.classList.remove('sel'));
  const li = $('a' + a.id); if (li) li.classList.add('sel');
}
async function setFlags(a, flags) {
  try {
    await api('/api/articles/' + a.id, { method: 'PATCH', body: flags });
    const was = a.read;
    Object.assign(a, Object.fromEntries(Object.entries(flags).map(([k, v]) => [k, v ? 1 : 0])));
    const row = S.articles.find((x) => x.id === a.id);
    if (row) Object.assign(row, { read: a.read, starred: a.starred });
    const f = feedOf(a.feed_id);
    if (f && !a.hidden_by && was !== a.read) { f.unread = Math.max(0, f.unread + (a.read ? -1 : 1)); renderTree(); }
    renderList(); if (S.cur && S.cur.id === a.id) renderArticle();
  } catch (e) { fail(e); }
}
$('star').onclick = () => S.cur && setFlags(S.cur, { starred: !S.cur.starred });
$('unread').onclick = () => S.cur && setFlags(S.cur, { read: !S.cur.read });
const closeReader = () => { document.body.dataset.pane = 'list'; };
$('back').onclick = () => (history.state && history.state.read ? history.back() : closeReader());
addEventListener('popstate', closeReader);

// ---- Filter rules
const ruleById = (id) => S.rules.find((r) => r.id === id);
const placeName = (r) => r.scope === 'all' ? 'all feeds' : r.scope === 'folder' ? 'folder ' + ((S.folders.find((f) => f.id === r.scope_id) || {}).name || '?') : 'feed ' + ((feedOf(r.scope_id) || {}).title || '?');
const ACTION_TEXT = { hide: 'Hide', read: 'Mark as read', star: 'Star', only: 'Show only' };
const ruleText = (r) => `${ACTION_TEXT[r.action]} in ${placeName(r)} if ${r.field} ${r.cond === 'contains' ? 'contains' : "doesn't contain"} ${r.words.map((w) => '"' + w + '"').join(' or ')}${r.whole_word ? ' (whole word)' : ''}`;
async function loadRules() { S.rules = (await api('/api/rules')).rules; }
// The server checks the stored articles in batches; this repeats until none are left.
async function applyRules(rule_id) {
  for (let after = 0, i = 0; i < 10000; i++) {
    const d = await api('/api/rules/apply', { method: 'POST', body: { after, ...(rule_id ? { rule_id } : {}) } });
    if (!d.next) break; after = d.next;
  }
  await loadFeeds(); await loadList(true);
}
function renderRules() {
  const ul = $('ruleList'); ul.textContent = '';
  for (const r of S.rules) {
    const on = el('input', { type: 'checkbox', checked: r.enabled, title: 'Rule is on' }); on.setAttribute('aria-label', 'Rule is on');
    on.onchange = async () => { try { await api('/api/rules/' + r.id, { method: 'PATCH', body: { enabled: on.checked } }); await loadRules(); renderRules(); await applyRules(r.id); } catch (e) { fail(e); } };
    const t = el('button', { type: 'button', className: 'rt', textContent: ruleText(r) }); t.onclick = () => openRule(r);
    ul.append(el('li', { className: 'rl' + (r.enabled ? '' : ' off') }, on, t));
  }
  if (!S.rules.length) ul.append(el('li', { className: 'msg', textContent: 'No rules yet.' }));
}
async function openRules() {
  document.body.classList.remove('nav');
  try { await loadRules(); } catch (e) { return fail(e); }
  renderRules(); $('dRules').showModal();
}
$('rulesBtn').onclick = openRules;
let editRule = null, pv = 0, pvt;
function openRule(r, draft) {
  editRule = r || null;
  $('ruleHead').textContent = r ? 'Rule' : 'New rule'; $('ruleMsg').textContent = '';
  const sel = $('ruleScope'); sel.textContent = '';
  sel.append(el('option', { value: 'all', textContent: 'All feeds' }));
  for (const f of S.folders) sel.append(el('option', { value: 'folder:' + f.id, textContent: 'Folder: ' + f.name }));
  for (const f of S.feeds) sel.append(el('option', { value: 'feed:' + f.id, textContent: 'Feed: ' + (f.title || f.url) }));
  const v = r || draft || {};
  sel.value = (v.scope || 'all') === 'all' ? 'all' : v.scope + ':' + v.scope_id;
  $('ruleField').value = v.field || 'title'; $('ruleCond').value = v.cond || 'contains'; $('ruleWords').value = (v.words || []).join(', ');
  $('ruleWhole').checked = !!v.whole_word; $('ruleAction').value = v.action || 'hide'; $('ruleOn').checked = v.enabled !== false;
  $('ruleDel').hidden = !r; $('dRule').showModal(); previewRule();
}
const ruleForm = () => {
  const [scope, id] = $('ruleScope').value.split(':');
  return { scope, scope_id: id ? Number(id) : null, field: $('ruleField').value, cond: $('ruleCond').value, words: $('ruleWords').value.split(',').map((w) => w.trim()).filter(Boolean),
    whole_word: $('ruleWhole').checked, action: $('ruleAction').value, enabled: $('ruleOn').checked };
};
// The preview shows which recent articles the rule would catch; it updates while the form changes.
function previewRule() {
  clearTimeout(pvt); const my = ++pv, msg = $('rulePreview'), ul = $('rulePreviewList'); ul.textContent = '';
  const f = ruleForm();
  if (!f.words.length) { msg.textContent = 'Type a word to see which recent articles it would catch.'; return; }
  msg.textContent = 'Checking recent articles…';
  pvt = setTimeout(async () => {
    try {
      const d = await api('/api/rules/preview', { method: 'POST', body: f });
      if (my !== pv) return;
      msg.textContent = `Would catch ${d.count} of the ${d.checked} most recent articles here${d.count > 10 ? ' (first 10 shown)' : ''}.`;
      for (const a of d.articles) ul.append(el('li', { textContent: a.title }));
    } catch (e) { if (my === pv) msg.textContent = e.message; }
  }, 250);
}
for (const id of ['ruleScope', 'ruleField', 'ruleCond', 'ruleWhole', 'ruleAction']) $(id).onchange = previewRule;
$('ruleWords').oninput = previewRule;
$('ruleNew').onclick = () => openRule(null);
$('fRule').onsubmit = async (ev) => {
  ev.preventDefault();
  try {
    const f = ruleForm();
    const r = editRule ? await api('/api/rules/' + editRule.id, { method: 'PATCH', body: f }) : await api('/api/rules', { method: 'POST', body: f });
    $('dRule').close(); await loadRules(); renderRules(); if (!$('dRules').open) $('dRules').showModal();
    await applyRules(r.id);
  } catch (e) { $('ruleMsg').textContent = e.message; }
};
$('ruleDel').onclick = async () => {
  if (!confirm('Remove this rule? What it hid comes back.')) return;
  try { await api('/api/rules/' + editRule.id, { method: 'DELETE' }); $('dRule').close(); await loadRules(); renderRules(); await applyRules(); } catch (e) { fail(e); }
};
$('filterLike').onclick = async () => {
  const a = S.cur; if (!a) return;
  try { await loadRules(); } catch (e) { return fail(e); }
  openRule(null, { scope: 'feed', scope_id: a.feed_id, field: 'title', cond: 'contains', words: [a.title], action: 'hide' });
};

// ---- Toolbar
document.querySelectorAll('.tabs button').forEach((b) => { b.onclick = () => { S.tab = b.dataset.tab; loadList(true); }; });
let qt;
$('q').oninput = () => { clearTimeout(qt); qt = setTimeout(() => { S.q = $('q').value.trim(); loadList(true); }, 250); };
$('menu').onclick = () => document.body.classList.add('nav');
$('scrim').onclick = () => document.body.classList.remove('nav');
$('markAll').onclick = async () => {
  try {
    await api('/api/articles/read', { method: 'POST', body: S.view.type === 'feed' ? { feed_id: S.view.id } : S.view.type === 'folder' ? { folder_id: S.view.id } : {} });
    await loadFeeds(); await loadList(true);
  } catch (e) { fail(e); }
};
// Refresh: the server fetches a few feeds per call, so this repeats until none are left.
let refreshing = false;
async function refresh() {
  if (refreshing) return; refreshing = true; $('refresh').disabled = true; $('refresh').setAttribute('aria-busy', 'true');
  try {
    let since, left = 1, failed = 0;
    for (let i = 0; i < 100 && left; i++) {
      const d = await api('/api/refresh', { method: 'POST', body: { since, ...(S.view.type === 'feed' ? { feed_id: S.view.id } : {}) } });
      since = d.since; left = d.remaining; failed += d.failed;
    }
    await loadFeeds(); await loadList(true);
    say(failed ? failed + ' feed' + (failed > 1 ? 's' : '') + ' could not be fetched (marked with ⚠)' : '');
  } catch (e) { fail(e); } finally { refreshing = false; $('refresh').disabled = false; $('refresh').removeAttribute('aria-busy'); }
}
$('refresh').onclick = refresh;

// ---- Dialogs
document.querySelectorAll('dialog [data-close]').forEach((b) => { b.onclick = () => b.closest('dialog').close(); });
document.querySelectorAll('dialog .back').forEach((b) => { b.onclick = () => b.closest('dialog').close(); });
document.querySelectorAll('dialog form').forEach((f) => { f.onsubmit ||= (ev) => ev.preventDefault(); });
const folderOptions = (sel, current) => {
  sel.textContent = ''; sel.append(el('option', { value: '', textContent: 'No folder' }));
  for (const f of S.folders) sel.append(el('option', { value: f.id, textContent: f.name }));
  sel.value = current == null ? '' : String(current);
};
const folderVal = (sel) => (sel.value ? Number(sel.value) : null);

$('addBtn').onclick = () => openAdd('');
function openAdd(url) {
  document.body.classList.remove('nav');
  $('addUrl').value = url; $('addMsg').textContent = ''; $('addChoices').textContent = '';
  folderOptions($('addFolderSel'), S.view.type === 'folder' ? S.view.id : S.view.type === 'feed' ? (feedOf(S.view.id) || {}).folder_id : null);
  if (!$('dAdd').open) $('dAdd').showModal();
}
async function addFeed(url) {
  const f = await api('/api/feeds', { method: 'POST', body: { url, folder_id: folderVal($('addFolderSel')) } });
  $('dAdd').close(); localStorage.removeItem('pendingShare');
  await loadFeeds(); select({ type: 'feed', id: f.id });
}
$('fAdd').onsubmit = (ev) => { ev.preventDefault(); return discoverFeeds(false); };
async function discoverFeeds(confirmOne) {
  const msg = $('addMsg'), choices = $('addChoices'); choices.textContent = ''; msg.className = 'msg'; msg.textContent = 'Looking for a feed…'; $('addGo').disabled = true;
  try {
    const { feeds } = await api('/api/feeds/discover', { method: 'POST', body: { url: $('addUrl').value } });
    if (!feeds.length) { msg.className = 'msg bad'; msg.textContent = 'No feed found at this address.'; }
    else if (feeds.length === 1 && !confirmOne) { msg.textContent = 'Adding…'; await addFeed(feeds[0].url); }
    else {
      msg.textContent = feeds.length === 1 ? 'Found a feed. Confirm to add it:' : 'This site has several feeds. Choose one:';
      for (const f of feeds) {
        const b = el('button', { type: 'button', textContent: f.title || f.url });
        b.onclick = () => addFeed(f.url).catch((e) => { msg.className = 'msg bad'; msg.textContent = e.message; });
        choices.append(el('li', {}, b));
      }
    }
  } catch (e) { msg.className = 'msg bad'; msg.textContent = e.message; } finally { $('addGo').disabled = false; }
}
$('dAdd').addEventListener('close', () => localStorage.removeItem('pendingShare'));
// Share target (GET /?title=&text=&url=): the address is kept in localStorage until the feed is added or the dialog is closed,
// so it survives a Cloudflare login redirect or a failed request.
const sharedUrl = (p) => { for (const k of ['url', 'text', 'title']) { const m = (p.get(k) || '').match(/https?:\/\/[^\s<>"']+/i); if (m) return m[0]; } const t = (p.get('url') || p.get('text') || '').trim(); return /^[\w-]+(\.[\w-]+)+(\/\S*)?$/.test(t) ? t : ''; };
function takeShare() {
  const p = new URLSearchParams(location.search);
  if (['url', 'text', 'title'].some((k) => p.has(k))) {
    const u = sharedUrl(p);
    history.replaceState(null, '', '/');
    if (u) localStorage.setItem('pendingShare', u);
    else { say('No web address found in what was shared.'); return; }
  }
  const u = localStorage.getItem('pendingShare');
  if (u) { openAdd(u); discoverFeeds(true); }
}

function openFeed(focusUrl) {
  const f = feedOf(S.view.id);
  $('feedTitle').value = f.title; folderOptions($('feedFolder'), f.folder_id); $('feedUrl').value = f.url; $('feedNotify').value = f.notify || 'instant'; $('feedChoices').textContent = ''; $('feedCopy').textContent = 'Copy';
  const site = f.site_url && safeUrl(f.site_url);
  $('feedSite').hidden = !(site && site.protocol !== 'mailto:'); if (!$('feedSite').hidden) $('feedSite').href = site.href;
  $('feedMsg').textContent = f.error ? 'Last fetch failed: ' + f.error : ''; $('feedMsg').className = 'msg' + (f.error ? ' bad' : '');
  $('dFeed').showModal();
  if (focusUrl) { $('feedUrl').focus(); $('feedUrl').select(); }
}
$('more').onclick = () => { if (S.view.type === 'feed') openFeed(false); else openFolder(S.folders.find((f) => f.id === S.view.id)); };
$('feedCopy').onclick = async () => {
  try { await navigator.clipboard.writeText($('feedUrl').value); $('feedCopy').textContent = 'Copied'; }
  catch { $('feedUrl').focus(); $('feedUrl').select(); $('feedCopy').textContent = 'Select and copy'; }
};
// Saving: an unchanged address just saves name and folder. A new address (a feed or a normal website) is looked up
// like "+ Feed"; the server tests it before saving, so a failing address leaves the old one in place.
$('fFeed').onsubmit = async (ev) => {
  ev.preventDefault();
  const f = feedOf(S.view.id), msg = $('feedMsg'), choices = $('feedChoices'), url = $('feedUrl').value.trim();
  choices.textContent = ''; msg.className = 'msg';
  const save = async (u) => {
    await api('/api/feeds/' + f.id, { method: 'PATCH', body: { title: $('feedTitle').value, folder_id: folderVal($('feedFolder')), notify: $('feedNotify').value, ...(u ? { url: u } : {}) } });
    const moved = f.folder_id !== folderVal($('feedFolder')) && S.rules.length;
    await loadFeeds(); $('dFeed').close(); if (u) await loadList(true); if (moved) await applyRules();
  };
  const bad = (e) => { msg.className = 'msg bad'; msg.textContent = e.message; };
  $('feedGo').disabled = true;
  try {
    if (!url || url === f.url) return await save();
    msg.textContent = 'Testing the new address…';
    const { feeds } = await api('/api/feeds/discover', { method: 'POST', body: { url } });
    if (!feeds.length) throw new ApiError('No feed found at this address. The old address is kept.');
    if (feeds.length === 1) return await save(feeds[0].url);
    msg.textContent = 'This site has several feeds. Choose one:';
    for (const c of feeds) {
      const b = el('button', { type: 'button', textContent: c.title || c.url });
      b.onclick = () => save(c.url).catch(bad);
      choices.append(el('li', {}, b));
    }
  } catch (e) { bad(e); } finally { $('feedGo').disabled = false; }
};
async function removeFeed() {
  if (!confirm('Remove this feed and its articles?')) return;
  try { await api('/api/feeds/' + S.view.id, { method: 'DELETE' }); $('dFeed').close(); S.view = { type: 'all' }; await loadFeeds(); await loadList(true); await loadRules(); } catch (e) { fail(e); }
}
$('feedDel').onclick = removeFeed;

let editFolder = null;
function openFolder(fo) {
  editFolder = fo || null;
  $('folderHead').textContent = fo ? 'Folder' : 'New folder'; $('folderName').value = fo ? fo.name : ''; $('folderMsg').textContent = '';
  $('folderDel').hidden = !fo; $('dFolder').showModal();
}
$('addFolder').onclick = () => { document.body.classList.remove('nav'); openFolder(null); };
$('fFolder').onsubmit = async (ev) => {
  ev.preventDefault();
  try {
    if (editFolder) await api('/api/folders/' + editFolder.id, { method: 'PATCH', body: { name: $('folderName').value } });
    else await api('/api/folders', { method: 'POST', body: { name: $('folderName').value } });
    $('dFolder').close(); await loadFeeds();
  } catch (e) { $('folderMsg').textContent = e.message; }
};
$('folderDel').onclick = async () => {
  if (!confirm('Remove this folder? Its feeds stay, without a folder.')) return;
  try { await api('/api/folders/' + editFolder.id, { method: 'DELETE' }); $('dFolder').close(); S.view = { type: 'all' }; await loadFeeds(); await loadList(true); await loadRules(); } catch (e) { fail(e); }
};

$('opmlBtn').onclick = () => { document.body.classList.remove('nav'); $('opmlMsg').textContent = ''; $('opmlFile').value = ''; $('dOpml').showModal(); };
$('opmlFile').onchange = async () => {
  const file = $('opmlFile').files[0]; if (!file) return;
  const msg = $('opmlMsg'); msg.className = 'msg'; msg.textContent = 'Importing…';
  try {
    const d = await api('/api/opml', { method: 'POST', headers: { 'Content-Type': 'text/xml' }, body: await file.text() });
    msg.textContent = `Added ${d.added} feed${d.added === 1 ? '' : 's'}, ${d.skipped} already there, ${d.folders} new folder${d.folders === 1 ? '' : 's'}. Fetching articles…`;
    await loadFeeds(); await refresh();
    msg.textContent = `Added ${d.added} feed${d.added === 1 ? '' : 's'}, ${d.skipped} already there, ${d.folders} new folder${d.folders === 1 ? '' : 's'}.`;
  } catch (e) { msg.className = 'msg bad'; msg.textContent = e.message; }
};

// ---- Brave extension: the files are served from /extension/ (the folder extension/ in the repo); the zip is made here.
const EXT_FILES = ['manifest.json', 'config.js', 'common.js', 'background.js', 'popup.html', 'popup.js', 'page.js', 'icon.png'];
const crcTable = Array.from({ length: 256 }, (_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0; });
const crc32 = (b) => { let c = 0xffffffff; for (const x of b) c = crcTable[(c ^ x) & 255] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
function zip(files) { // files: [{name, data: Uint8Array}], stored without compression
  const enc = new TextEncoder(), parts = [], dir = []; let off = 0;
  for (const f of files) {
    const n = enc.encode('reader-extension/' + f.name), crc = crc32(f.data);
    const h = new DataView(new ArrayBuffer(30)); // local header
    h.setUint32(0, 0x04034b50, true); h.setUint16(4, 20, true); h.setUint16(6, 0x800, true); h.setUint32(14, crc, true);
    h.setUint32(18, f.data.length, true); h.setUint32(22, f.data.length, true); h.setUint16(26, n.length, true);
    const c = new DataView(new ArrayBuffer(46)); // central directory entry
    c.setUint32(0, 0x02014b50, true); c.setUint16(4, 20, true); c.setUint16(6, 20, true); c.setUint16(8, 0x800, true); c.setUint32(16, crc, true);
    c.setUint32(20, f.data.length, true); c.setUint32(24, f.data.length, true); c.setUint16(28, n.length, true); c.setUint32(42, off, true);
    parts.push(h, n, f.data); dir.push(c, n); off += 30 + n.length + f.data.length;
  }
  const size = dir.reduce((s, p) => s + (p.byteLength ?? p.length), 0), e = new DataView(new ArrayBuffer(22));
  e.setUint32(0, 0x06054b50, true); e.setUint16(8, files.length, true); e.setUint16(10, files.length, true); e.setUint32(12, size, true); e.setUint32(16, off, true);
  return new Blob([...parts, ...dir, e], { type: 'application/zip' });
}
const newer = (a, b) => { const x = a.split('.').map(Number), y = b.split('.').map(Number); for (let i = 0; i < 3; i++) if ((x[i] || 0) !== (y[i] || 0)) return (x[i] || 0) > (y[i] || 0); return false; };
async function openExt() {
  document.body.classList.remove('nav');
  const msg = $('extVer'); msg.className = 'msg'; msg.textContent = ''; $('dExt').showModal();
  try {
    const latest = (await api('/extension/manifest.json')).version, have = document.documentElement.dataset.readerExtension;
    msg.textContent = !have ? 'Latest version: ' + latest + '. The extension is not installed in this browser.'
      : newer(latest, have) ? 'A newer version is available: ' + latest + ' (installed: ' + have + '). Download it and reload the extension.'
      : 'Installed version ' + have + ' is up to date.';
    if (have && newer(latest, have)) msg.className = 'msg bad';
  } catch (e) { msg.textContent = e.message; }
}
$('extBtn').onclick = openExt;
$('extDl').onclick = async () => {
  try {
    const files = await Promise.all(EXT_FILES.map(async (name) => {
      const r = await fetch('/extension/' + name); if (!r.ok) throw new ApiError('Could not download ' + name);
      return { name, data: new Uint8Array(await r.arrayBuffer()) };
    }));
    const a = el('a', { href: URL.createObjectURL(zip(files)), download: 'reader-extension.zip' });
    document.body.append(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(a.href), 10000);
  } catch (e) { $('extVer').className = 'msg bad'; $('extVer').textContent = e.message || 'Download failed'; }
};
if (location.hash === '#extension') setTimeout(openExt, 0);

// ---- Device notifications: this device subscribes to Web Push; the server pushes when feeds (per their setting) have new articles.
const pushOk = 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window;
const b64bytes = (s) => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0));
const showPush = (on) => { $('pushBtn').textContent = 'Notifications: ' + (on ? 'on' : 'off'); $('pushBtn').dataset.on = on ? '1' : ''; };
// A check that started before a click never overwrites that click: a click bumps pushGen, and a stale check is dropped.
let pushGen = 0;
async function pushState() {
  const gen = pushGen, reg = await navigator.serviceWorker.ready, sub = await reg.pushManager.getSubscription();
  if (gen === pushGen) showPush(!!sub && Notification.permission === 'granted');
  return { reg, sub };
}
// The button flips at once; the server and the browser catch up behind it. If that fails, it goes back to the real state and says why.
let pushBusy = false;
$('pushBtn').onclick = async () => {
  if (pushBusy) return;
  pushBusy = true;
  const turnOn = !$('pushBtn').dataset.on;
  try {
    if (turnOn && Notification.permission !== 'granted' && await Notification.requestPermission() !== 'granted') { say('Notifications are blocked for this site in the browser settings.'); return; }
    pushGen++; showPush(turnOn); say('');
    const reg = await navigator.serviceWorker.ready, sub = await reg.pushManager.getSubscription();
    if (!turnOn) { if (sub) { await api('/api/push/subscribe', { method: 'DELETE', body: { endpoint: sub.endpoint } }); await sub.unsubscribe(); } }
    else {
      const { key } = await api('/api/push/key');
      const s = sub || await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: b64bytes(key) });
      await api('/api/push/subscribe', { method: 'POST', body: { endpoint: s.endpoint } });
    }
  } catch (e) { fail(e instanceof ApiError ? new ApiError('Could not ' + (turnOn ? 'turn on' : 'turn off') + ' notifications: ' + e.message) : e); }
  finally { pushBusy = false; pushGen++; pushState().catch(() => {}); }
};
if (pushOk) { $('pushBtn').hidden = false; pushState().catch(() => {}); }

// ---- Start
async function init() {
  try {
    const me = await api('/api/me');
    $('who').textContent = me.email ? 'Signed in as ' + me.email : '';
    // Feeds, articles and rules are asked for at the same time; the first failure still shows its message.
    // (allSettled: a success must not clear the message of a failure; loadList shows its own errors.)
    const rs = await Promise.allSettled([loadFeeds(), loadList(true), loadRules()]);
    const bad = rs.find((r) => r.status === 'rejected');
    if (bad) fail(bad.reason);
  } catch (e) { fail(e); }
  takeShare();
}
let last = Date.now();
document.addEventListener('visibilitychange', () => { if (!document.hidden && Date.now() - last > 300000) { last = Date.now(); loadFeeds().then(() => loadList(true)).catch(fail); } });
if ('serviceWorker' in navigator) navigator.serviceWorker.register('/sw.js').catch(() => {});
init();
