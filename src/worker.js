// reader: serves the page (static assets) and a JSON API backed by D1; a scheduled run fetches the feeds.
import { checkAccess } from './access.js';
import { FeedError, cleanHtml, discover, download, normalizeUrl, parseFeed, plain } from './feeds.js';
import { checkEndpoint, sendPush, vapidKeys } from './push.js';
import { MAX_OPML_FEEDS, buildOpml, parseOpml } from './opml.js';
import { MAX_RULES, RuleError, checkRule, evaluate, matches, prepRule } from './rules.js';

const json = (o, status = 200) => new Response(JSON.stringify(o), { status, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' } });

// Structured log line for Workers Logs. console[level] sets the severity. APP_ENV (set in the previews
// block) tags preview lines with `env`, so the log scout ignores them.
let envTag;
const log = (level, message, route, status, extra = {}) =>
  console[level](JSON.stringify({ level, message, route, status, ...(envTag ? { env: envTag } : {}), ...extra }));

// Public routes (outside the Cloudflare login, listed in the factory's agents/access/public-paths.json).
// Cloudflare applies that exception to everything below the path too, so the whole prefix is reserved:
// anything below a public route answers 404 before any other work. Keep other routes out of these prefixes.
// PUBLIC_ROUTES (env, comma separated) adds routes; the tests use it.
const PUBLIC_ROUTES = [];
const belowPublicRoute = (route, env) =>
  [...PUBLIC_ROUTES, ...(env.PUBLIC_ROUTES ? env.PUBLIC_ROUTES.split(',') : [])]
    .some((p) => p && route.startsWith(p.replace(/\/+$/, '') + '/'));

const MAX_REPORT = 4096;
const cut = (v, n) => (typeof v === 'string' ? v.slice(0, n) : undefined);

// POST /api/log: a browser error ({message, stack, path, version}), logged as an error with source "client".
// Only these fields are kept, so no user text can reach the logs.
async function clientLog(req, route) {
  if (req.method !== 'POST') return new Response('Method not allowed', { status: 405 });
  if (Number(req.headers.get('Content-Length')) > MAX_REPORT) return json({ error: 'too large' }, 413);
  const text = await req.text();
  if (new TextEncoder().encode(text).length > MAX_REPORT) return json({ error: 'too large' }, 413);
  let b;
  try { b = JSON.parse(text); } catch { return json({ error: 'bad json' }, 400); }
  if (!b || typeof b !== 'object') return json({ error: 'bad body' }, 400);
  log('error', cut(b.message, 500) || 'unknown client error', route, 200,
    { source: 'client', stack: cut(b.stack, 2048), path: cut(b.path, 200), version: cut(b.version, 50) });
  return json({ ok: true });
}

// ---- Storage (D1). The tables are created on first use, so there is no migration step.
const SCHEMA = [
  'CREATE TABLE IF NOT EXISTS folders (id INTEGER PRIMARY KEY, name TEXT NOT NULL UNIQUE)',
  `CREATE TABLE IF NOT EXISTS feeds (id INTEGER PRIMARY KEY, url TEXT NOT NULL UNIQUE, title TEXT NOT NULL DEFAULT '', site_url TEXT NOT NULL DEFAULT '',
    folder_id INTEGER, etag TEXT, last_modified TEXT, last_fetched INTEGER NOT NULL DEFAULT 0, error TEXT, fail_count INTEGER NOT NULL DEFAULT 0, created INTEGER NOT NULL, first_failed INTEGER, last_ok INTEGER)`,
  `CREATE TABLE IF NOT EXISTS articles (id INTEGER PRIMARY KEY, feed_id INTEGER NOT NULL, guid TEXT NOT NULL, title TEXT NOT NULL, link TEXT, author TEXT,
    published INTEGER NOT NULL, content TEXT, text TEXT, read INTEGER NOT NULL DEFAULT 0, starred INTEGER NOT NULL DEFAULT 0, UNIQUE (feed_id, guid))`,
  'CREATE INDEX IF NOT EXISTS articles_published ON articles (published)',
  'CREATE INDEX IF NOT EXISTS articles_feed ON articles (feed_id, published)',
  'CREATE INDEX IF NOT EXISTS articles_unread ON articles (feed_id) WHERE read = 0',
  'CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT)',
  'CREATE TABLE IF NOT EXISTS push_subs (endpoint TEXT PRIMARY KEY, created INTEGER NOT NULL)',
  `CREATE TABLE IF NOT EXISTS rules (id INTEGER PRIMARY KEY, scope TEXT NOT NULL, scope_id INTEGER, field TEXT NOT NULL, cond TEXT NOT NULL, words TEXT NOT NULL,
    whole_word INTEGER NOT NULL DEFAULT 0, action TEXT NOT NULL, enabled INTEGER NOT NULL DEFAULT 1, created INTEGER NOT NULL)`,
];
// Columns added after version 1: older databases get them with ALTER TABLE (data is kept).
async function migrate(DB) {
  // Concurrent requests can race on the same ALTER: a "duplicate column" error means someone else added it.
  const add = (table, col, type) => DB.prepare(`ALTER TABLE ${table} ADD COLUMN ${col} ${type}`).run().then(() => true, (e) => { if (!/duplicate column/i.test(String(e && e.message))) throw e; return false; });
  const cols = new Set((await DB.prepare('PRAGMA table_info(feeds)').all()).results.map((c) => c.name));
  if (!cols.has('first_failed')) await add('feeds', 'first_failed', 'INTEGER');
  if (!cols.has('last_ok') && await add('feeds', 'last_ok', 'INTEGER')) {
    await DB.prepare('UPDATE feeds SET last_ok = last_fetched WHERE error IS NULL AND last_fetched > 0').run();
  }
  // Notifications: notify = instant|daily|weekly|monthly|off; notified_id = newest article already covered by a notification
  // (or skipped); notified_at = time of the last one. Feeds that exist now start after their newest article (no flood).
  if (!cols.has('notify') && await add('feeds', 'notify', "TEXT NOT NULL DEFAULT 'instant'")) {
    await add('feeds', 'notified_id', 'INTEGER'); await add('feeds', 'notified_at', 'INTEGER');
    await DB.prepare('UPDATE feeds SET notified_id = COALESCE((SELECT MAX(id) FROM articles WHERE feed_id = feeds.id), 0), notified_at = ?').bind(Date.now()).run();
  }
  const have = new Set((await DB.prepare("SELECT name FROM pragma_table_info('articles')").all()).results.map((r) => r.name));
  for (const [col, type] of [['categories', 'TEXT'], ['hidden_by', 'INTEGER']]) {
    if (!have.has(col)) await add('articles', col, type);
  }
  await DB.prepare('CREATE INDEX IF NOT EXISTS articles_hidden ON articles (hidden_by) WHERE hidden_by IS NOT NULL').run();
}
// Schema version in meta: an up-to-date database costs one query on a fresh start. Raise it when SCHEMA or migrate() change.
// Older databases (no version, or no meta table yet) run everything once and then get the version. Every step is
// idempotent, so requests that start at the same time can run it together.
const SCHEMA_VERSION = '2';
let schemaReady, firstRequest = true;
async function prepare(DB) {
  try {
    const r = await DB.prepare("SELECT v FROM meta WHERE k = 'schema'").first();
    if (r && r.v === SCHEMA_VERSION) return;
  } catch (e) { if (!/no such table/i.test(String((e && e.message) || e))) throw e; }
  await DB.batch(SCHEMA.map((q) => DB.prepare(q)));
  await migrate(DB);
  await DB.prepare("INSERT OR REPLACE INTO meta (k, v) VALUES ('schema', ?)").bind(SCHEMA_VERSION).run();
}
const db = (env) => (schemaReady ||= prepare(env.DB).catch((e) => { schemaReady = null; throw e; })).then(() => env.DB);
// Counts the database calls of one request (run/all/first/raw, and a batch as one) for the request log.
function counted(DB, c) {
  const st = (s) => new Proxy(s, { get(t, k) {
    if (k === '__raw') return t;
    const v = t[k];
    if (typeof v !== 'function') return v;
    if (k === 'bind') return (...a) => st(v.apply(t, a));
    if (k === 'run' || k === 'all' || k === 'first' || k === 'raw') return (...a) => { c.n++; return v.apply(t, a); };
    return v.bind(t);
  } });
  return { prepare: (q) => st(DB.prepare(q)), batch: (l) => { c.n++; return DB.batch(l.map((x) => x.__raw || x)); }, exec: (q) => { c.n++; return DB.exec(q); } };
}

// logMessage: what the log gets when the message holds user text (a feed name).
class HttpError extends Error { constructor(status, message, logMessage) { super(message); this.status = status; this.logMessage = logMessage; } }
const DAY = 86400000;
const RETENTION = 90 * DAY; // read, unstarred articles older than this are removed
const FEEDS_PER_RUN = 5;    // feeds fetched per scheduled run or refresh call (50 outside requests per run)

async function body(req, max = 20000) {
  const t = await req.text();
  if (t.length > max) throw new HttpError(413, 'too large');
  return t;
}
async function jsonBody(req) {
  try { const b = JSON.parse(await body(req)); if (b && typeof b === 'object') return b; } catch (e) { if (e instanceof HttpError) throw e; }
  throw new HttpError(400, 'bad json');
}
const name = (v, what) => {
  const s = typeof v === 'string' ? v.trim().slice(0, 100) : '';
  if (!s) throw new HttpError(400, what + ' is required');
  return s;
};
const toFeedError = (e) => (e instanceof FeedError ? new HttpError(422, e.message) : e);

// Fetch one feed and store its new articles. Never throws: a failure is stored on the feed and the others go on.
async function refreshFeed(env, feed) {
  const D = await db(env), now = Date.now();
  try {
    const headers = {};
    if (feed.etag) headers['If-None-Match'] = feed.etag;
    if (feed.last_modified) headers['If-Modified-Since'] = feed.last_modified;
    const r = await download(feed.url, { headers });
    if (r.text === null) { // not modified
      await D.prepare('UPDATE feeds SET last_fetched = ?, last_ok = ?, first_failed = NULL, error = NULL, fail_count = 0 WHERE id = ?').bind(now, now, feed.id).run();
      return { ok: true, added: 0 };
    }
    const parsed = parseFeed(r.text);
    const added = await storeItems(D, feed, parsed, now);
    if (feed.notified_id == null) await baseline(D, 'id = ?', feed.id, now); // first fetch (OPML import): the backlog is not news
    await D.prepare(`UPDATE feeds SET last_fetched = ?, last_ok = ?, first_failed = NULL, etag = ?, last_modified = ?, error = NULL, fail_count = 0,
      title = CASE WHEN title = '' THEN ? ELSE title END, site_url = CASE WHEN site_url = '' THEN ? ELSE site_url END WHERE id = ?`)
      .bind(now, now, r.res.headers.get('etag'), r.res.headers.get('last-modified'), parsed.title || new URL(feed.url).hostname, parsed.site, feed.id).run();
    return { ok: true, added };
  } catch (e) {
    const reason = e instanceof FeedError ? e.message : 'unexpected error';
    // The feed address can carry a token, so only the feed id and the reason are logged.
    log(e instanceof FeedError ? 'warn' : 'error', 'feed fetch failed', 'feed', 0, { event: 'feed_failed', feed_id: feed.id, reason, stack: e instanceof FeedError ? undefined : e && e.stack });
    try { await D.prepare('UPDATE feeds SET last_fetched = ?, error = ?, fail_count = fail_count + 1, first_failed = COALESCE(first_failed, ?) WHERE id = ?').bind(now, reason, now, feed.id).run(); } catch {}
    return { ok: false, added: 0 };
  }
}

// Only articles that are new (and not older than the retention) are written.
async function storeItems(D, feed, parsed, now) {
  const old = (await D.prepare('SELECT guid, link FROM articles WHERE feed_id = ? ORDER BY published DESC LIMIT 300').bind(feed.id).all()).results;
  const have = new Set(old.map((r) => r.guid)), links = new Set(old.map((r) => r.link).filter(Boolean)); // the same link under a new id (after an address change) is the same article
  const fresh = [];
  for (const i of parsed.items) {
    const guid = (i.guid || '').slice(0, 500), link = i.link ? i.link.slice(0, 1000) : '';
    if (!guid || have.has(guid) || (link && links.has(link)) || (i.published != null && i.published < now - RETENTION)) continue;
    have.add(guid); if (link) links.add(link); fresh.push({ ...i, guid });
  }
  if (!fresh.length) return 0;
  const ins = D.prepare('INSERT OR IGNORE INTO articles (feed_id, guid, title, link, author, published, content, text, categories, read, starred, hidden_by) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)');
  const rules = await loadRules(D);
  const stmts = [];
  for (const i of fresh.reverse()) { // oldest first, so a newer article gets the higher id
    const content = await cleanHtml(i.html, i.link || parsed.site || feed.site_url || feed.url);
    const a = { title: (i.title || '(no title)').slice(0, 300), author: (i.author || '').slice(0, 100), text: plain(content), categories: (i.categories || []).join('\n').slice(0, 500) };
    const r = evaluate(rules, a, feed); // the rules are applied when an article is stored
    stmts.push(ins.bind(feed.id, i.guid, a.title, i.link ? i.link.slice(0, 1000) : '', a.author,
      Math.min(i.published ?? now, now), content, a.text, a.categories, r.read ? 1 : 0, r.starred ? 1 : 0, r.hidden_by));
  }
  await D.batch(stmts);
  return stmts.length;
}

const loadRules = async (D) => (await D.prepare('SELECT * FROM rules ORDER BY id').all()).results.map(prepRule);

// ---- Notifications. `NOTIFY` is the minimum time between two notifications of a feed (0: every new article).
const NOTIFY = { instant: 0, daily: DAY, weekly: 7 * DAY, monthly: 30 * DAY, off: Infinity };
const baseline = (D, where, arg, now) => D.prepare(`UPDATE feeds SET notified_id = COALESCE((SELECT MAX(id) FROM articles WHERE feed_id = feeds.id), 0), notified_at = ? WHERE ${where}`).bind(now, arg).run();

// Feeds with new, visible, unread articles since their last notification whose frequency allows one now: one push for all.
// Off feeds and feeds without push devices only move their marker on. Empty pushes go to every stored device.
async function notify(env, D, now) {
  await D.prepare("UPDATE feeds SET notified_id = COALESCE((SELECT MAX(id) FROM articles WHERE feed_id = feeds.id), 0) WHERE notify = 'off'").run();
  const rows = (await D.prepare(`SELECT f.id, f.title, f.notify, f.notified_at, COUNT(a.id) AS n FROM feeds f JOIN articles a ON a.feed_id = f.id
    WHERE f.notify != 'off' AND a.id > COALESCE(f.notified_id, 0) AND a.read = 0 AND a.hidden_by IS NULL GROUP BY f.id`).all()).results
    .filter((f) => now - (f.notified_at || 0) >= (NOTIFY[f.notify] ?? 0));
  if (!rows.length) return { feeds: 0, sent: 0 };
  const total = rows.reduce((n, f) => n + f.n, 0), titles = rows.slice(0, 3).map((f) => f.title || 'a feed').join(', ') + (rows.length > 3 ? ' and ' + (rows.length - 3) + ' more' : '');
  await D.batch([
    D.prepare("INSERT OR REPLACE INTO meta (k, v) VALUES ('notice', ?)").bind(JSON.stringify({ title: total === 1 ? 'New article' : total + ' new articles', body: titles, at: now })),
    ...rows.map((f) => D.prepare('UPDATE feeds SET notified_id = (SELECT MAX(id) FROM articles WHERE feed_id = ?), notified_at = ? WHERE id = ?').bind(f.id, now, f.id)),
  ]);
  const subs = (await D.prepare('SELECT endpoint FROM push_subs').all()).results, keys = subs.length ? await vapidKeys(D) : null;
  let sent = 0;
  for (const s of subs) {
    const r = await sendPush(keys, s.endpoint);
    if (r === 'ok') sent++; else if (r === 'gone') await D.prepare('DELETE FROM push_subs WHERE endpoint = ?').bind(s.endpoint).run();
    else log('warn', 'push failed', 'push', 0, { event: 'push_failed' });
  }
  return { feeds: rows.length, sent };
}

// GET /api/push/key: the public VAPID key. POST/DELETE /api/push/subscribe {endpoint}: this device (un)subscribes.
// GET /api/push/latest: what the last notification said (the push itself carries no text).
async function pushApi(req, D, route) {
  if (route === '/api/push/key' && req.method === 'GET') return json({ key: (await vapidKeys(D)).pub });
  if (route === '/api/push/latest' && req.method === 'GET') {
    const r = await D.prepare("SELECT v FROM meta WHERE k = 'notice'").first();
    return json(r ? JSON.parse(r.v) : { title: 'Reader', body: 'New articles' });
  }
  if (route === '/api/push/subscribe') {
    if (req.method !== 'POST' && req.method !== 'DELETE') return new Response('Method not allowed', { status: 405 });
    const endpoint = checkEndpoint((await jsonBody(req)).endpoint);
    if (!endpoint) throw new HttpError(400, 'bad endpoint');
    if (req.method === 'DELETE') await D.prepare('DELETE FROM push_subs WHERE endpoint = ?').bind(endpoint).run();
    else {
      if ((await D.prepare('SELECT COUNT(*) AS n FROM push_subs').first()).n >= 20) throw new HttpError(400, 'too many devices');
      await D.prepare('INSERT OR IGNORE INTO push_subs (endpoint, created) VALUES (?, ?)').bind(endpoint, Date.now()).run();
    }
    return json({ ok: true });
  }
  return null;
}

const feedRow = (r) => ({ id: r.id, url: r.url, title: r.title, site_url: r.site_url, folder_id: r.folder_id, error: r.error, fail_count: r.fail_count, first_failed: r.first_failed, last_ok: r.last_ok, last_fetched: r.last_fetched, notify: r.notify || 'instant' });

// Moves a feed to a new address after testing it. Name, folder, articles, read marks and stars stay. If the new
// address fails, nothing is saved and the reason goes back to the user. The addresses are never logged.
async function changeAddress(D, feed, input) {
  let url;
  try { url = normalizeUrl(input); } catch (e) { throw toFeedError(e); }
  if (url === feed.url) return;
  const used = async (u) => {
    const o = await D.prepare('SELECT title FROM feeds WHERE url = ? AND id != ?').bind(u, feed.id).first();
    if (o) throw new HttpError(409, 'already used by the feed "' + (o.title || 'untitled') + '"', 'address already used by another feed');
  };
  await used(url);
  let dl, parsed;
  try { dl = await download(url); parsed = parseFeed(dl.text); } catch (e) { throw toFeedError(e); }
  if (dl.url && dl.url !== url) await used(dl.url);
  const now = Date.now();
  await D.prepare(`UPDATE feeds SET url = ?, etag = ?, last_modified = ?, error = NULL, fail_count = 0, first_failed = NULL, last_fetched = ?, last_ok = ?,
    site_url = CASE WHEN site_url = '' THEN ? ELSE site_url END WHERE id = ?`)
    .bind(url, dl.res.headers.get('etag'), dl.res.headers.get('last-modified'), now, now, parsed.site, feed.id).run();
  await storeItems(D, { ...feed, url }, parsed, now);
}

async function feedsApi(req, D, route, env) {
  if (route === '/api/feeds') {
    if (req.method === 'GET') {
      const [f, fo, u] = await D.batch([
        D.prepare('SELECT id, url, title, site_url, folder_id, error, fail_count, first_failed, last_ok, last_fetched, notify FROM feeds ORDER BY title COLLATE NOCASE'),
        D.prepare('SELECT id, name FROM folders ORDER BY name COLLATE NOCASE'),
        D.prepare('SELECT feed_id, COUNT(*) AS n FROM articles WHERE read = 0 AND hidden_by IS NULL GROUP BY feed_id'),
      ]);
      const unread = Object.fromEntries(u.results.map((r) => [r.feed_id, r.n]));
      return json({ folders: fo.results, feeds: f.results.map((r) => ({ ...feedRow(r), unread: unread[r.id] || 0 })) });
    }
    if (req.method === 'POST') {
      const b = await jsonBody(req);
      let url;
      try { url = normalizeUrl(b.url); } catch (e) { throw toFeedError(e); }
      if (await D.prepare('SELECT 1 FROM feeds WHERE url = ?').bind(url).first()) throw new HttpError(409, 'already added');
      let folder = null;
      if (b.folder_id != null) {
        folder = Number(b.folder_id);
        if (!(await D.prepare('SELECT 1 FROM folders WHERE id = ?').bind(folder).first())) throw new HttpError(400, 'unknown folder');
      }
      const now = Date.now();
      let dl, parsed;
      try { dl = await download(url); parsed = parseFeed(dl.text); } catch (e) { throw toFeedError(e); }
      const finalUrl = dl.url && (await D.prepare('SELECT 1 FROM feeds WHERE url = ?').bind(dl.url).first()) ? null : url;
      if (!finalUrl) throw new HttpError(409, 'already added');
      const r = await D.prepare('INSERT INTO feeds (url, title, site_url, folder_id, etag, last_modified, last_fetched, last_ok, created) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
        .bind(url, parsed.title || new URL(url).hostname, parsed.site, folder, dl.res.headers.get('etag'), dl.res.headers.get('last-modified'), now, now, now).run();
      const feed = { id: r.meta.last_row_id, url, title: parsed.title || new URL(url).hostname, site_url: parsed.site, folder_id: folder, error: null, fail_count: 0 };
      await storeItems(D, feed, parsed, now);
      await baseline(D, 'id = ?', feed.id, now);
      return json({ ...feed, notify: 'instant', unread: (await D.prepare('SELECT COUNT(*) AS n FROM articles WHERE feed_id = ? AND read = 0 AND hidden_by IS NULL').bind(feed.id).first()).n }, 201);
    }
    return new Response('Method not allowed', { status: 405 });
  }
  if (route === '/api/feeds/discover') {
    if (req.method !== 'POST') return new Response('Method not allowed', { status: 405 });
    const b = await jsonBody(req);
    try { return json({ feeds: await discover(b.url) }); } catch (e) { throw toFeedError(e); }
  }
  const m = route.match(/^\/api\/feeds\/(\d+)$/);
  if (!m) return null;
  const id = Number(m[1]);
  if (req.method === 'PATCH') {
    const b = await jsonBody(req);
    const cur = await D.prepare('SELECT * FROM feeds WHERE id = ?').bind(id).first();
    if (!cur) throw new HttpError(404, 'not found');
    if ('title' in b) name(b.title, 'title');
    if ('folder_id' in b && b.folder_id !== null && !(await D.prepare('SELECT 1 FROM folders WHERE id = ?').bind(Number(b.folder_id)).first())) throw new HttpError(400, 'unknown folder');
    if ('notify' in b && !Object.hasOwn(NOTIFY, b.notify)) throw new HttpError(400, 'notify must be instant, daily, weekly, monthly or off');
    if ('url' in b) await changeAddress(D, cur, b.url);
    if ('notify' in b && b.notify !== (cur.notify || 'instant')) {
      await D.prepare('UPDATE feeds SET notify = ? WHERE id = ?').bind(b.notify, id).run();
      await baseline(D, 'id = ?', id, Date.now()); // a new setting only covers articles that arrive after it
    }
    if ('title' in b) await D.prepare('UPDATE feeds SET title = ? WHERE id = ?').bind(name(b.title, 'title'), id).run();
    if ('folder_id' in b) {
      if (b.folder_id !== null && !(await D.prepare('SELECT 1 FROM folders WHERE id = ?').bind(Number(b.folder_id)).first())) throw new HttpError(400, 'unknown folder');
      await D.prepare('UPDATE feeds SET folder_id = ? WHERE id = ?').bind(b.folder_id === null ? null : Number(b.folder_id), id).run();
    }
    return json({ ok: true });
  }
  if (req.method === 'DELETE') {
    await D.batch([D.prepare('DELETE FROM articles WHERE feed_id = ?').bind(id), D.prepare('DELETE FROM feeds WHERE id = ?').bind(id), ...dropRules(D, 'feed', id)]);
    return json({ ok: true });
  }
  return new Response('Method not allowed', { status: 405 });
}

// Removes the rules of a feed or folder that is deleted, and what they hid comes back.
const dropRules = (D, scope, id) => [
  D.prepare('UPDATE articles SET hidden_by = NULL WHERE hidden_by IN (SELECT id FROM rules WHERE scope = ? AND scope_id = ?)').bind(scope, id),
  D.prepare('DELETE FROM rules WHERE scope = ? AND scope_id = ?').bind(scope, id)];

async function foldersApi(req, D, route) {
  if (route === '/api/folders') {
    if (req.method !== 'POST') return new Response('Method not allowed', { status: 405 });
    const n = name((await jsonBody(req)).name, 'name');
    if (await D.prepare('SELECT 1 FROM folders WHERE name = ?').bind(n).first()) throw new HttpError(409, 'a folder with that name exists');
    const r = await D.prepare('INSERT INTO folders (name) VALUES (?)').bind(n).run();
    return json({ id: r.meta.last_row_id, name: n }, 201);
  }
  const m = route.match(/^\/api\/folders\/(\d+)$/);
  if (!m) return null;
  const id = Number(m[1]);
  if (req.method === 'PATCH') {
    const n = name((await jsonBody(req)).name, 'name');
    if (await D.prepare('SELECT 1 FROM folders WHERE name = ? AND id != ?').bind(n, id).first()) throw new HttpError(409, 'a folder with that name exists');
    await D.prepare('UPDATE folders SET name = ? WHERE id = ?').bind(n, id).run();
    return json({ ok: true });
  }
  if (req.method === 'DELETE') { // the feeds stay, without a folder
    await D.batch([D.prepare('UPDATE feeds SET folder_id = NULL WHERE folder_id = ?').bind(id), D.prepare('DELETE FROM folders WHERE id = ?').bind(id), ...dropRules(D, 'folder', id)]);
    return json({ ok: true });
  }
  return new Response('Method not allowed', { status: 405 });
}

const scopeSql = (q, where, args, prefix = '') => {
  const feed = q.get('feed'), folder = q.get('folder');
  if (feed && /^\d+$/.test(feed)) { where.push(`${prefix}feed_id = ?`); args.push(Number(feed)); }
  else if (folder && /^\d+$/.test(folder)) { where.push(`${prefix}feed_id IN (SELECT id FROM feeds WHERE folder_id = ?)`); args.push(Number(folder)); }
};

async function articlesApi(req, D, route, url) {
  if (route === '/api/articles' && req.method === 'GET') {
    const q = url.searchParams, where = [], args = [];
    scopeSql(q, where, args, 'a.');
    const filter = q.get('filter');
    where.push(filter === 'hidden' ? 'a.hidden_by IS NOT NULL' : 'a.hidden_by IS NULL'); // hidden articles only show under "Hidden"
    if (filter === 'unread') where.push('a.read = 0'); else if (filter === 'starred') where.push('a.starred = 1');
    const term = (q.get('q') || '').trim().toLowerCase().slice(0, 100);
    if (term) { where.push('(instr(lower(a.title), ?) > 0 OR instr(lower(a.text), ?) > 0)'); args.push(term, term); }
    const c = (q.get('before') || '').match(/^(\d+)_(\d+)$/);
    if (c) { where.push('(a.published < ? OR (a.published = ? AND a.id < ?))'); args.push(Number(c[1]), Number(c[1]), Number(c[2])); }
    const lim = Math.min(Math.max(Number(q.get('limit')) || 30, 1), 100);
    const rows = (await D.prepare(`SELECT a.id, a.feed_id, a.title, a.link, a.published, a.read, a.starred, a.hidden_by, substr(a.text, 1, 200) AS excerpt FROM articles a
      ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY a.published DESC, a.id DESC LIMIT ?`).bind(...args, lim + 1).all()).results;
    const more = rows.length > lim;
    if (more) rows.pop();
    const last = rows[rows.length - 1];
    return json({ articles: rows, next: more && last ? `${last.published}_${last.id}` : null });
  }
  if (route === '/api/articles/read') {
    if (req.method !== 'POST') return new Response('Method not allowed', { status: 405 });
    const b = await jsonBody(req), where = ['read = 0', 'hidden_by IS NULL'], args = []; // hidden articles are not unread
    if (b.feed_id != null) { where.push('feed_id = ?'); args.push(Number(b.feed_id) || 0); }
    else if (b.folder_id != null) { where.push('feed_id IN (SELECT id FROM feeds WHERE folder_id = ?)'); args.push(Number(b.folder_id) || 0); }
    const r = await D.prepare(`UPDATE articles SET read = 1 WHERE ${where.join(' AND ')}`).bind(...args).run();
    return json({ changed: r.meta.changes });
  }
  const m = route.match(/^\/api\/articles\/(\d+)$/);
  if (!m) return null;
  const id = Number(m[1]);
  if (req.method === 'GET') {
    const a = await D.prepare(`SELECT a.id, a.feed_id, f.title AS feed_title, a.title, a.link, a.author, a.published, a.read, a.starred, a.hidden_by, a.content
      FROM articles a LEFT JOIN feeds f ON f.id = a.feed_id WHERE a.id = ?`).bind(id).first();
    return a ? json(a) : json({ error: 'not found' }, 404);
  }
  if (req.method === 'PATCH') {
    const b = await jsonBody(req), sets = [], args = [];
    for (const k of ['read', 'starred']) if (k in b) { if (typeof b[k] !== 'boolean') throw new HttpError(400, k + ' must be true or false'); sets.push(`${k} = ?`); args.push(b[k] ? 1 : 0); }
    if (!sets.length) throw new HttpError(400, 'nothing to change');
    const r = await D.prepare(`UPDATE articles SET ${sets.join(', ')} WHERE id = ?`).bind(...args, id).run();
    return r.meta.changes ? json({ ok: true }) : json({ error: 'not found' }, 404);
  }
  return new Response('Method not allowed', { status: 405 });
}

// ---- Filter rules
const APPLY_BATCH = 50; // articles re-checked per call: the work per request stays small
const ruleRow = (r) => ({ id: r.id, scope: r.scope, scope_id: r.scope_id, field: r.field, cond: r.cond, words: r.words, whole_word: r.whole_word, action: r.action, enabled: r.enabled });

async function checkPlace(D, v) {
  if (v.scope === 'all') return;
  const ok = await D.prepare(`SELECT 1 FROM ${v.scope === 'folder' ? 'folders' : 'feeds'} WHERE id = ?`).bind(v.scope_id).first();
  if (!ok) throw new HttpError(400, 'unknown ' + v.scope);
}
const ruleBody = (b, base) => { try { return checkRule(b, base); } catch (e) { throw e instanceof RuleError ? new HttpError(400, e.message) : e; } };
const saveRule = (v) => [v.scope, v.scope_id, v.field, v.cond, JSON.stringify(v.words), v.whole_word ? 1 : 0, v.action, v.enabled ? 1 : 0];

async function rulesApi(req, D, route) {
  if (route === '/api/rules') {
    if (req.method === 'GET') return json({ rules: (await loadRules(D)).map(ruleRow) });
    if (req.method !== 'POST') return new Response('Method not allowed', { status: 405 });
    const v = ruleBody(await jsonBody(req));
    await checkPlace(D, v);
    if ((await D.prepare('SELECT COUNT(*) AS n FROM rules').first()).n >= MAX_RULES) throw new HttpError(400, 'too many rules (max ' + MAX_RULES + ')');
    const r = await D.prepare('INSERT INTO rules (scope, scope_id, field, cond, words, whole_word, action, enabled, created) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)').bind(...saveRule(v), Date.now()).run();
    return json({ ...ruleRow({ ...v, id: r.meta.last_row_id }) }, 201);
  }
  // POST /api/rules/preview {rule fields}: which of the 100 most recent articles in that place the rule would catch
  // (what it hides, marks or stars; for "show only" the articles that do not match, which it hides).
  if (route === '/api/rules/preview') {
    if (req.method !== 'POST') return new Response('Method not allowed', { status: 405 });
    const v = ruleBody(await jsonBody(req));
    await checkPlace(D, v);
    const where = [], args = [];
    if (v.scope === 'feed') { where.push('a.feed_id = ?'); args.push(v.scope_id); }
    else if (v.scope === 'folder') { where.push('f.folder_id = ?'); args.push(v.scope_id); }
    const rows = (await D.prepare(`SELECT a.id, a.feed_id, a.title, a.author, a.text, a.categories FROM articles a JOIN feeds f ON f.id = a.feed_id
      ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY a.published DESC, a.id DESC LIMIT 100`).bind(...args).all()).results;
    const rule = { ...v, id: 0 }, caught = rows.filter((a) => matches(rule, a) !== (v.action === 'only'));
    return json({ checked: rows.length, count: caught.length, articles: caught.slice(0, 10).map((a) => ({ id: a.id, feed_id: a.feed_id, title: a.title })) });
  }
  // POST /api/rules/apply {after, rule_id?}: checks the stored articles with id above `after` against all rules, a batch per call.
  // Hiding is worked out again for every article; mark read / star only follow `rule_id` (the rule just made or changed), so
  // an article someone un-starred is not starred again. Answers `next` (the cursor for the next call, null when done).
  if (route === '/api/rules/apply') {
    if (req.method !== 'POST') return new Response('Method not allowed', { status: 405 });
    const b = await jsonBody(req), after = Number.isInteger(b.after) && b.after > 0 ? b.after : 0;
    const rules = await loadRules(D), acts = Number.isInteger(b.rule_id) ? b.rule_id : null;
    const rows = (await D.prepare(`SELECT a.id, a.feed_id, a.title, a.author, a.text, a.categories, a.read, a.starred, a.hidden_by, f.folder_id
      FROM articles a JOIN feeds f ON f.id = a.feed_id WHERE a.id > ? ORDER BY a.id LIMIT ?`).bind(after, APPLY_BATCH + 1).all()).results;
    const more = rows.length > APPLY_BATCH;
    if (more) rows.pop();
    const upd = D.prepare('UPDATE articles SET hidden_by = ?, read = ?, starred = ? WHERE id = ?'), stmts = [];
    for (const a of rows) {
      const r = evaluate(rules, a, { id: a.feed_id, folder_id: a.folder_id }, acts);
      const read = a.read || r.read ? 1 : 0, starred = a.starred || r.starred ? 1 : 0;
      if (r.hidden_by !== a.hidden_by || read !== a.read || starred !== a.starred) stmts.push(upd.bind(r.hidden_by, read, starred, a.id));
    }
    if (stmts.length) await D.batch(stmts);
    return json({ changed: stmts.length, next: more ? rows[rows.length - 1].id : null });
  }
  const m = route.match(/^\/api\/rules\/(\d+)$/);
  if (!m) return null;
  const id = Number(m[1]);
  const cur = (await loadRules(D)).find((r) => r.id === id);
  if (!cur) throw new HttpError(404, 'not found');
  if (req.method === 'PATCH') {
    const v = ruleBody(await jsonBody(req), cur);
    await checkPlace(D, v);
    await D.prepare('UPDATE rules SET scope = ?, scope_id = ?, field = ?, cond = ?, words = ?, whole_word = ?, action = ?, enabled = ? WHERE id = ?').bind(...saveRule(v), id).run();
    return json(ruleRow({ ...v, id }));
  }
  if (req.method === 'DELETE') {
    await D.batch([D.prepare('UPDATE articles SET hidden_by = NULL WHERE hidden_by = ?').bind(id), D.prepare('DELETE FROM rules WHERE id = ?').bind(id)]);
    return json({ ok: true });
  }
  return new Response('Method not allowed', { status: 405 });
}
// POST /api/refresh {since?, feed_id?}: fetches the oldest-fetched feeds (up to FEEDS_PER_RUN) that were not fetched
// since `since` (a server time, returned by the first call). The page calls it until `remaining` is 0.
async function refreshApi(req, env, D) {
  if (req.method !== 'POST') return new Response('Method not allowed', { status: 405 });
  const b = await jsonBody(req);
  const since = Number.isFinite(b.since) ? b.since : Date.now();
  const where = ['last_fetched < ?'], args = [since];
  if (b.feed_id != null) { where.push('id = ?'); args.push(Number(b.feed_id) || 0); }
  const feeds = (await D.prepare(`SELECT * FROM feeds WHERE ${where.join(' AND ')} ORDER BY last_fetched LIMIT ${FEEDS_PER_RUN}`).bind(...args).all()).results;
  const res = await Promise.all(feeds.map((f) => refreshFeed(env, f)));
  const remaining = (await D.prepare(`SELECT COUNT(*) AS n FROM feeds WHERE ${where.join(' AND ')}`).bind(...args).first()).n;
  return json({ since, refreshed: feeds.length, added: res.reduce((n, r) => n + r.added, 0), failed: res.filter((r) => !r.ok).length, remaining });
}

async function opmlApi(req, D) {
  if (req.method === 'GET') {
    const [fo, f] = await D.batch([D.prepare('SELECT id, name FROM folders ORDER BY name COLLATE NOCASE'), D.prepare('SELECT title, url, site_url, folder_id FROM feeds ORDER BY title COLLATE NOCASE')]);
    return new Response(buildOpml(fo.results, f.results), { headers: { 'Content-Type': 'text/x-opml; charset=utf-8', 'Content-Disposition': 'attachment; filename="reader.opml"', 'Cache-Control': 'no-store' } });
  }
  if (req.method !== 'POST') return new Response('Method not allowed', { status: 405 });
  const found = parseOpml(await body(req, 2_000_000));
  if (!found.length) throw new HttpError(400, 'no feeds found in this file');
  if (found.length > MAX_OPML_FEEDS) throw new HttpError(413, 'too many feeds (max ' + MAX_OPML_FEEDS + ')');
  const now = Date.now();
  const existing = new Map((await D.prepare('SELECT id, name FROM folders').all()).results.map((r) => [r.name, r.id]));
  let newFolders = 0;
  for (const n of new Set(found.map((f) => f.folder).filter(Boolean))) {
    const key = n.slice(0, 100);
    if (!existing.has(key)) { existing.set(key, (await D.prepare('INSERT INTO folders (name) VALUES (?)').bind(key).run()).meta.last_row_id); newFolders++; }
  }
  const ins = D.prepare('INSERT OR IGNORE INTO feeds (url, title, folder_id, last_fetched, created) VALUES (?, ?, ?, 0, ?)');
  const rs = await D.batch(found.map((f) => ins.bind(f.url.slice(0, 2000), f.title.slice(0, 200), f.folder ? existing.get(f.folder.slice(0, 100)) : null, now)));
  const added = rs.reduce((n, r) => n + r.meta.changes, 0);
  return json({ added, skipped: found.length - added, folders: newFolders });
}

// Removes read (or hidden), unstarred articles past the retention. Starred and unread ones stay. Runs about once a day.
async function prune(D, now) {
  const last = await D.prepare("SELECT v FROM meta WHERE k = 'pruned'").first();
  if (last && now - Number(last.v) < 20 * 3600000) return 0;
  const r = await D.prepare('DELETE FROM articles WHERE (read = 1 OR hidden_by IS NOT NULL) AND starred = 0 AND published < ?').bind(now - RETENTION).run();
  await D.prepare("INSERT OR REPLACE INTO meta (k, v) VALUES ('pruned', ?)").bind(String(now)).run();
  return r.meta.changes;
}

async function scheduled(env) {
  envTag = env.APP_ENV;
  const D = await db(env), now = Date.now();
  // A feed that keeps failing is tried again only every 6 hours.
  const feeds = (await D.prepare('SELECT * FROM feeds WHERE fail_count < 3 OR last_fetched < ? ORDER BY last_fetched LIMIT ?').bind(now - 6 * 3600000, FEEDS_PER_RUN).all()).results;
  const res = await Promise.all(feeds.map((f) => refreshFeed(env, f)));
  const pruned = await prune(D, now);
  const n = await notify(env, D, Date.now());
  log('info', 'scheduled run', 'scheduled', 200, { event: 'scheduled', notified_feeds: n.feeds, pushed: n.sent, feeds: feeds.length, added: res.reduce((n, r) => n + r.added, 0), failed: res.filter((r) => !r.ok).length, pruned });
}

async function app(req, env, route, t) {
  const D = await db(env);
  const t2 = Date.now();
  try {
    return await routes(req, env, route, D, t2);
  } finally { t.handler = Date.now() - t2; }
}
async function routes(req, env, route, D) {
  const url = new URL(req.url);
  let r = null;
  if (route.startsWith('/api/feeds')) r = await feedsApi(req, D, route, env);
  else if (route.startsWith('/api/folders')) r = await foldersApi(req, D, route);
  else if (route.startsWith('/api/articles')) r = await articlesApi(req, D, route, url);
  else if (route.startsWith('/api/rules')) r = await rulesApi(req, D, route);
  else if (route.startsWith('/api/push/')) r = await pushApi(req, D, route);
  else if (route === '/api/refresh') r = await refreshApi(req, env, D);
  else if (route === '/api/opml') r = await opmlApi(req, D);
  return r || json({ error: 'not found' }, 404);
}

async function handle(req, env, route, t) {
  // Every /api route needs a valid Cloudflare Access login (see src/access.js). Preparing the database (schema
  // only, no user data) starts next to the login check; nothing is read or returned before the login is valid.
  // It starts only when a login header is present, so anonymous requests cause no database work.
  const wantsDb = route !== '/api/me' && route !== '/api/log' && req.headers.has('Cf-Access-Jwt-Assertion');
  const t1 = Date.now();
  const dbp = wantsDb ? db(env).then(() => { t.db = Date.now() - t1; }) : null;
  // The preparation is shared between requests, so this request must not end before it settles (a promise can't
  // settle after the request that made it has ended), also when the login turns out to be bad.
  const settled = dbp ? dbp.catch(() => {}) : null;
  let access;
  try { access = await checkAccess(req, env); } finally { if (settled && !access) await settled; }
  t.access = Date.now() - t1;
  if (!access.ok) {
    if (settled) await settled;
    // A missing login is expected (info); a Worker that isn't set up for Access is a real problem (error).
    log(access.status === 503 ? 'error' : 'info', access.reason, route, access.status);
    return new Response(access.status === 503 ? 'Service unavailable' : 'Forbidden', { status: access.status });
  }
  if (route === '/api/me') return json({ email: access.email });
  if (route === '/api/log') return clientLog(req, route);
  if (dbp) await dbp;
  return app(req, env, route, t);
}

export default {
  async fetch(req, env) {
    envTag = env.APP_ENV;
    const route = new URL(req.url).pathname;
    if (belowPublicRoute(route, env)) return new Response('Not found', { status: 404 });
    if (!route.startsWith('/api/')) return env.ASSETS.fetch(req);
    const t0 = Date.now(), t = {}, c = { n: 0 }, first = firstRequest;
    firstRequest = false;
    let res;
    try {
      res = await handle(req, { ...env, DB: counted(env.DB, c) }, route, t);
      if (res.status >= 500 && res.status !== 503) log('error', 'server error response', route, res.status);
    } catch (e) {
      if (e instanceof HttpError) { // expected: a rejected request
        log('warn', e.logMessage || e.message, route, e.status);
        res = json({ error: e.message }, e.status);
      } else {
      log('error', String((e && e.message) || e), route, 500, { stack: e && e.stack });
      res = json({ error: 'server error' }, 500);
      }
    }
    // No user text and no email in request logs.
    log('info', 'request', route, res.status, { event: 'request', method: req.method, path: route, ms: Date.now() - t0, first, db_calls: c.n, access_ms: t.access, db_ms: t.db, handler_ms: t.handler });
    return res;
  },
  async scheduled(event, env, ctx) {
    ctx.waitUntil(scheduled(env).catch((e) => log('error', String((e && e.message) || e), 'scheduled', 500, { stack: e && e.stack })));
  },
};
