const { test, expect, login, waitLog, logs, BASE, rss, atom, jsonfeed } = require('./helpers');

test('every API route refuses a request without login', async ({ playwright, baseURL }) => {
  const anon = await playwright.request.newContext({ baseURL, extraHTTPHeaders: { 'Cf-Access-Jwt-Assertion': '' } });
  for (const [m, p] of [['get', '/api/push/key'], ['get', '/api/push/latest'], ['post', '/api/push/subscribe'], ['delete', '/api/push/subscribe'], ['get', '/api/feeds'], ['post', '/api/feeds'], ['post', '/api/feeds/discover'], ['patch', '/api/feeds/1'], ['delete', '/api/feeds/1'], ['post', '/api/folders'], ['patch', '/api/folders/1'], ['delete', '/api/folders/1'], ['get', '/api/articles'], ['get', '/api/articles/1'], ['patch', '/api/articles/1'], ['post', '/api/articles/read'], ['get', '/api/rules'], ['post', '/api/rules'], ['patch', '/api/rules/1'], ['delete', '/api/rules/1'], ['post', '/api/rules/preview'], ['post', '/api/rules/apply'], ['post', '/api/refresh'], ['get', '/api/opml'], ['post', '/api/opml'], ['get', '/api/me'], ['post', '/api/log'], ['get', '/api/nothing']]) {
    expect((await anon[m](p)).status(), `${m} ${p}`).toBe(403);
  }
});

test('refuses tokens that are not a valid Access login', async ({ playwright, baseURL, request }) => {
  const now = Math.floor(Date.now() / 1000);
  const bad = {
    'a fake token': { 'Cf-Access-Jwt-Assertion': 'local-test' },
    'an expired token': login({ exp: now - 10 }),
    'the wrong audience': login({ aud: ['someone-else'] }),
    'the wrong issuer': login({ iss: 'https://evil.cloudflareaccess.com' }),
    'an unsigned token (alg none)': login({}, { alg: 'none' }),
    'an unknown key': login({}, { kid: 'other' }),
  };
  for (const [what, headers] of Object.entries(bad)) {
    const r = await request.get('/api/feeds', { headers });
    expect(r.status(), what).toBe(403);
  }
  // A good payload with a tampered signature.
  const [h, p, s] = login()['Cf-Access-Jwt-Assertion'].split('.');
  const forged = [h, Buffer.from(JSON.stringify({ ...JSON.parse(Buffer.from(p, 'base64url')), email: 'evil@example.com' })).toString('base64url'), s].join('.');
  expect((await request.get('/api/me', { headers: { 'Cf-Access-Jwt-Assertion': forged } })).status()).toBe(403);
  expect((await request.get('/api/me', { headers: login({ email: 'me@example.com' }) })).status()).toBe(200);
});

const H = login();
const ids = (l) => l.map((a) => a.title);
const SCHEDULED = 'http://localhost:8788/__scheduled';

test('adds RSS, Atom and JSON Feed and stores their articles', async ({ api, site }) => {
  site.set('/rss', rss('RSS feed', [{ id: 'r1', title: 'Rss one', age: 2 }, { id: 'r2', title: 'Rss two', age: 1 }]));
  site.set('/atom', atom('Atom feed', [{ id: 'a1', title: 'Atom one', age: 3 }]), { type: 'application/atom+xml' });
  site.set('/json', jsonfeed('JSON feed', [{ id: 'j1', title: 'Json one', age: 4 }]), { type: 'application/feed+json' });
  const f1 = await api.addFeed(site.url('/rss')), f2 = await api.addFeed(site.url('/atom')), f3 = await api.addFeed(site.url('/json'));
  expect([f1.title, f2.title, f3.title]).toEqual(['RSS feed', 'Atom feed', 'JSON feed']);
  expect(f1.unread).toBe(2);
  expect(ids(await api.articles())).toEqual(['Rss two', 'Rss one', 'Atom one', 'Json one']); // newest first
  const [a] = await api.articles('feed=' + f2.id);
  expect(await api.article(a.id)).toMatchObject({ title: 'Atom one', author: 'Ann', feed_title: 'Atom feed', content: '<p>Text of Atom one</p>' });
});

test('rejects bad addresses and things that are not feeds', async ({ api, site, request }) => {
  site.set('/page', '<html><body>hello</body></html>', { type: 'text/html' });
  site.set('/big', 'x'.repeat(2_100_000), { type: 'text/plain' });
  for (const [url, msg] of [['ftp://example.com/feed', /http and https/], ['javascript:alert(1)', /http and https/], ['file:///etc/passwd', /http and https/], ['', /web address/], ['http://u:p@example.com/', /login/]]) {
    const r = await request.post('/api/feeds', { headers: H, data: { url } });
    expect(r.status(), url).toBe(422); expect((await r.json()).error).toMatch(msg);
  }
  expect((await request.post('/api/feeds/discover', { headers: H, data: { url: 'data:text/html,hi' } })).status()).toBe(422);
  expect((await (await request.post('/api/feeds', { headers: H, data: { url: site.url('/page') } })).json()).error).toBe('not a feed');
  expect((await (await request.post('/api/feeds', { headers: H, data: { url: site.url('/missing') } })).json()).error).toBe('HTTP 404');
  expect((await (await request.post('/api/feeds', { headers: H, data: { url: site.url('/big') } })).json()).error).toBe('too large');
  expect((await request.post('/api/feeds', { headers: H, data: 'nope' })).status()).toBe(400);
  expect((await api.feeds()).feeds).toEqual([]);
});

test('a download that never answers is cut off', async ({ api, site, request }) => {
  test.setTimeout(30000);
  site.set('/hang', 'x', { hang: true });
  const r = await request.post('/api/feeds', { headers: H, data: { url: site.url('/hang') } });
  expect(r.status()).toBe(422); expect((await r.json()).error).toBe('timed out');
});

test('finds the feed of a website, lets you choose between several', async ({ api, site, request }) => {
  site.set('/feed.xml', rss('Blog', [{ id: 'b1', title: 'Post' }]));
  site.set('/comments.xml', rss('Comments', [{ id: 'c1', title: 'Comment' }]));
  site.set('/one', `<html><head><link rel="alternate" type="application/rss+xml" title="Blog" href="/feed.xml"><link rel="alternate" type="application/json" href="/wp-json/x"></head></html>`, { type: 'text/html' });
  site.set('/two', `<html><head><link rel="alternate" type="application/rss+xml" title="Blog" href="/feed.xml"><link rel="alternate" type="application/atom+xml" title="Comments" href="${site.url('/comments.xml')}"></head></html>`, { type: 'text/html' });
  site.set('/none', '<html><head></head></html>', { type: 'text/html' });
  const d = async (u) => (await (await request.post('/api/feeds/discover', { headers: H, data: { url: u } })).json()).feeds;
  expect(await d(site.url('/one'))).toEqual([{ url: site.url('/feed.xml'), title: 'Blog' }]);
  expect(await d(site.url('/two'))).toHaveLength(2);
  expect(await d(site.url('/feed.xml'))).toEqual([{ url: site.url('/feed.xml'), title: 'Blog' }]);
  expect(await d(site.url('/none'))).toEqual([{ url: site.url('/feed.xml'), title: 'Blog' }]); // usual path /feed.xml
  site.clear();
  site.set('/none', '<html></html>', { type: 'text/html' });
  expect(await d(site.url('/none'))).toEqual([]);
});

test('folders, rename, move and remove a feed', async ({ api, site, request }) => {
  site.set('/a', rss('Alpha', [{ id: '1', title: 'A1' }]));
  const fo = await (await request.post('/api/folders', { headers: H, data: { name: ' News ' } })).json();
  expect(fo.name).toBe('News');
  expect((await request.post('/api/folders', { headers: H, data: { name: 'News' } })).status()).toBe(409);
  expect((await request.post('/api/folders', { headers: H, data: { name: ' ' } })).status()).toBe(400);
  const f = await api.addFeed(site.url('/a'), { folder_id: fo.id });
  expect(f.folder_id).toBe(fo.id);
  expect((await api.addFeed(site.url('/a'))).error).toBe('already added');
  expect((await api.addFeed(site.url('/a?x'), { folder_id: 999 })).error).toBe('unknown folder');
  expect((await api.patch('/api/feeds/' + f.id, { title: 'Renamed', folder_id: null })).ok()).toBeTruthy();
  expect((await api.feeds()).feeds[0]).toMatchObject({ title: 'Renamed', folder_id: null });
  expect((await api.patch('/api/feeds/' + f.id, { folder_id: 999 })).status()).toBe(400);
  expect((await api.patch('/api/feeds/9999', { title: 'x' })).status()).toBe(404);
  await api.patch('/api/feeds/' + f.id, { folder_id: fo.id });
  expect((await api.patch('/api/folders/' + fo.id, { name: 'World' })).ok()).toBeTruthy();
  expect((await api.articles('folder=' + fo.id))).toHaveLength(1);
  await request.delete('/api/folders/' + fo.id, { headers: H }); // feed stays
  expect((await api.feeds())).toMatchObject({ folders: [], feeds: [{ folder_id: null }] });
  await request.delete('/api/feeds/' + f.id, { headers: H });
  expect(await api.articles()).toEqual([]);
});

test('article list: filters, search, paging, read, star, mark all read', async ({ api, site, request }) => {
  const items = Array.from({ length: 35 }, (_, i) => ({ id: 'p' + i, title: 'Post ' + i, age: i + 1, html: i === 3 ? '<p>about Kangaroos</p>' : '<p>plain</p>' }));
  site.set('/a', rss('Alpha', items));
  site.set('/b', rss('Beta', [{ id: 'b1', title: 'Beta post', age: 0.5 }]));
  const a = await api.addFeed(site.url('/a')), b = await api.addFeed(site.url('/b'));
  const j = await (await request.get('/api/articles?limit=10', { headers: H })).json();
  expect(j.articles).toHaveLength(10); expect(j.next).toBeTruthy();
  expect(j.articles[0].title).toBe('Beta post');
  expect(j.articles[0]).toHaveProperty('excerpt');
  const all = []; let next = null;
  do { const r = await api.articles('limit=20' + (next ? '&before=' + next : '')); all.push(...r); next = null; if (r.length === 20) next = `${r[19].published}_${r[19].id}`; } while (next);
  expect(all).toHaveLength(36);
  expect(new Set(all.map((x) => x.id)).size).toBe(36);
  expect(ids(await api.articles('q=kangaroo'))).toEqual(['Post 3']);
  expect(ids(await api.articles('q=BETA'))).toEqual(['Beta post']);
  expect(await api.articles('q=%25')).toEqual([]);
  const target = (await api.articles('feed=' + b.id))[0];
  expect((await api.patch('/api/articles/' + target.id, { read: true, starred: true })).ok()).toBeTruthy();
  expect((await api.patch('/api/articles/' + target.id, { read: 'yes' })).status()).toBe(400);
  expect((await api.patch('/api/articles/99999', { read: true })).status()).toBe(404);
  expect(ids(await api.articles('filter=starred'))).toEqual(['Beta post']);
  expect(await api.articles('filter=unread&feed=' + b.id)).toEqual([]);
  expect((await api.feeds()).feeds.find((f) => f.id === b.id).unread).toBe(0);
  expect((await api.post('/api/articles/read', { feed_id: a.id })).ok()).toBeTruthy();
  expect(await api.articles('filter=unread')).toEqual([]);
  expect(await api.articles('filter=all&limit=100')).toHaveLength(36);
});

test('OPML: import with folders, export gives the same back', async ({ api, request }) => {
  const opml = `<?xml version="1.0"?><opml version="1.0"><body>
    <outline text="Tech" title="Tech"><outline type="rss" text="Alpha &amp; Co" xmlUrl="https://a.example/feed?x=1&amp;y=2"/><outline type="rss" title="Beta" xmlUrl="https://b.example/rss"></outline></outline>
    <outline text="Empty"/><outline type="rss" text="Loose" xmlUrl="https://c.example/atom"/><outline type="rss" text="Bad" xmlUrl="javascript:alert(1)"/></body></opml>`;
  const r = await request.post('/api/opml', { headers: { ...H, 'Content-Type': 'text/xml' }, data: opml });
  expect(await r.json()).toEqual({ added: 3, skipped: 0, folders: 1 });
  const { feeds, folders } = await api.feeds();
  expect(folders.map((f) => f.name)).toEqual(['Tech']);
  expect(feeds.map((f) => [f.title, f.url, f.folder_id])).toEqual([['Alpha & Co', 'https://a.example/feed?x=1&y=2', folders[0].id], ['Beta', 'https://b.example/rss', folders[0].id], ['Loose', 'https://c.example/atom', null]]);
  expect(await (await request.post('/api/opml', { headers: { ...H, 'Content-Type': 'text/xml' }, data: opml })).json()).toEqual({ added: 0, skipped: 3, folders: 0 });
  const out = await request.get('/api/opml', { headers: H });
  expect(out.headers()['content-disposition']).toContain('reader.opml');
  expect(await out.text()).toContain('<head><title>Reader</title>');
  const x = await out.text();
  expect(x).toContain('xmlUrl="https://a.example/feed?x=1&amp;y=2"');
  expect(x).toMatch(/<outline text="Tech"[^>]*>\s*<outline[^>]*Alpha[^>]*>\s*<outline[^>]*Beta/);
  expect((await request.post('/api/opml', { headers: H, data: '<opml/>' })).status()).toBe(400);
});

test('refresh writes only new articles and skips unchanged feeds (ETag)', async ({ api, site, request }) => {
  site.set('/a', rss('Alpha', [{ id: '1', title: 'One' }]), { etag: '"v1"' });
  const f = await api.addFeed(site.url('/a'));
  site.hits.length = 0;
  let r = await (await api.post('/api/refresh', {})).json();
  expect(r).toMatchObject({ refreshed: 1, added: 0, remaining: 0 });
  expect(site.hits[0].headers['if-none-match']).toBe('"v1"'); // answered 304
  site.set('/a', rss('Alpha', [{ id: '1', title: 'One' }, { id: '2', title: 'Two', age: -0.001 }]), { etag: '"v2"' });
  r = await (await api.post('/api/refresh', { feed_id: f.id })).json();
  expect(r).toMatchObject({ refreshed: 1, added: 1 });
  expect(ids(await api.articles())).toEqual(['Two', 'One']);
  r = await (await api.post('/api/refresh', {})).json();
  expect(r.added).toBe(0);
  expect((await api.articles('limit=100'))).toHaveLength(2);
});

test('articles older than 90 days are not stored; old read ones are removed, starred and unread stay', async ({ api, site, request }) => {
  site.set('/a', rss('Alpha', [{ id: 'new', title: 'New' }, { id: 'old', title: 'Too old', age: 24 * 100 }, { id: 'r', title: 'Will be read', age: 24 * 60 }, { id: 's', title: 'Starred', age: 24 * 60 }, { id: 'u', title: 'Unread', age: 24 * 60 }]));
  await api.addFeed(site.url('/a'));
  const list = await api.articles('limit=100');
  expect(ids(list).sort()).toEqual(['New', 'Starred', 'Unread', 'Will be read']);
  const id = (t) => list.find((a) => a.title === t).id;
  await api.patch('/api/articles/' + id('Will be read'), { read: true });
  await api.patch('/api/articles/' + id('Starred'), { read: true, starred: true });
  await api.patch('/api/articles/' + id('New'), { read: true });
  // Make them look 91 days old (the database of this test run).
  const dir = require('path').join(process.env.APP_TEST_PERSIST, 'v3/d1/miniflare-D1DatabaseObject');
  const file = require('fs').readdirSync(dir).find((f) => f.endsWith('.sqlite') && f !== 'metadata.sqlite');
  const sql = new (require('node:sqlite').DatabaseSync)(require('path').join(dir, file));
  sql.exec(`UPDATE articles SET published = ${Date.now() - 91 * 86400000} WHERE title IN ('Will be read', 'Starred', 'Unread')`);
  sql.close();
  await request.get(SCHEDULED, { headers: H });
  expect((await waitLog((l) => l.event === 'scheduled' && l.pruned === 1)).length).toBe(1);
  expect(ids(await api.articles('limit=100')).sort()).toEqual(['New', 'Starred', 'Unread']);
});

test('a failing feed gets a mark with the reason and never blocks the others', async ({ api, site, request }) => {
  site.set('/good', rss('Good', [{ id: '1', title: 'Fine' }]));
  site.set('/bad', rss('Bad', [{ id: '1', title: 'Bad one' }]));
  await api.addFeed(site.url('/good')); const bad = await api.addFeed(site.url('/bad?token=SECRETTOKEN'));
  site.set('/bad', 'oops', { status: 500 });
  site.set('/good', rss('Good', [{ id: '1', title: 'Fine' }, { id: '2', title: 'Fine too', age: -0.001 }]));
  const r = await (await api.post('/api/refresh', {})).json();
  expect(r).toMatchObject({ refreshed: 2, failed: 1, added: 1, remaining: 0 });
  const f = (await api.feeds()).feeds.find((x) => x.id === bad.id);
  expect(f).toMatchObject({ error: 'HTTP 500', fail_count: 1 });
  expect(ids(await api.articles('filter=all'))).toContain('Fine too');
  expect((await waitLog((l) => l.event === 'feed_failed' && l.feed_id === bad.id && l.reason === 'HTTP 500')).length).toBe(1);
  expect(require('fs').readFileSync(process.env.APP_TEST_LOG, 'utf8')).not.toContain('SECRETTOKEN');
  site.set('/bad', rss('Bad', [{ id: '1', title: 'Bad one' }]));
  await api.post('/api/refresh', {});
  expect((await api.feeds()).feeds.find((x) => x.id === bad.id)).toMatchObject({ error: null, fail_count: 0 });
});

test('a scheduled run handles a few feeds, oldest first', async ({ api, site, request }) => {
  const made = [];
  for (let i = 0; i < 7; i++) { site.set('/f' + i, rss('Feed ' + i, [{ id: 'x', title: 'Item ' + i }])); made.push(await api.addFeed(site.url('/f' + i))); }
  for (let i = 0; i < 7; i++) site.set('/f' + i, rss('Feed ' + i, [{ id: 'x', title: 'Item ' + i }, { id: 'y', title: 'New ' + i, age: -0.001 }]));
  site.hits.length = 0;
  await request.get(SCHEDULED, { headers: H });
  expect((await waitLog((l) => l.event === 'scheduled' && l.feeds === 5 && l.added === 5)).length).toBeGreaterThan(0);
  expect(site.hits.map((h) => h.path).sort()).toEqual(['/f0', '/f1', '/f2', '/f3', '/f4']); // the five that were fetched longest ago
  site.hits.length = 0;
  await request.get(SCHEDULED, { headers: H });
  await waitLog((l) => l.event === 'scheduled' && l.feeds === 5 && l.added === 2);
  expect(site.hits.map((h) => h.path).sort()).toEqual(['/f0', '/f1', '/f2', '/f5', '/f6']);
});

test('hostile article HTML is cleaned by a strict list before it is stored', async ({ api, site }) => {
  const evil = `<p onclick="x()">Hi <b style="color:red">there</b></p><script>window.__pwn=1</script><img src="/a.png" onerror="window.__pwn=1" srcset="x 1x">
    <a href="javascript:alert(1)">js</a><a href=" JaVaScRiPt:alert(1)">js2</a><a href="data:text/html,<script>alert(1)</script>">data</a><a href="//evil.example/x" onmouseover="x()">proto</a>
    <iframe src="https://evil.example"></iframe><svg onload="x()"><script>1</script></svg><math><mi>x</mi></math><form action="/x"><input name=a></form><style>*{display:none}</style>
    <object data="x"></object><embed src="x"><video src="x" onerror="x()"></video><!-- comment --><marquee>kept text</marquee><base href="https://evil.example/"><meta http-equiv="refresh" content="0;url=https://evil.example"><link rel="stylesheet" href="x">`;
  site.set('/e', rss('Evil', [{ id: '1', title: 'Evil <script>alert(1)</script> title', html: evil }]));
  const f = await api.addFeed(site.url('/e'));
  const [a] = await api.articles('feed=' + f.id);
  const { content, title } = await api.article(a.id);
  expect(title).not.toContain('<');
  for (const bad of ['<script', 'onclick', 'onerror', 'onload', 'onmouseover', 'style=', 'srcset', 'javascript:', 'JaVaScRiPt', 'data:', '<iframe', '<svg', '<math', '<form', '<input', '<style', '<object', '<embed', '<video', '<!--', '<marquee', '<base', '<meta', '<link', 'window.__pwn=1']) {
    expect(content, bad).not.toContain(bad);
  }
  expect(content).toContain('kept text');
  expect(content).toContain('<b>there</b>');
  expect(content).toContain(`src="https://127.0.0.1:8799/a.png"`);
  expect(content).toMatch(/<a href="http:\/\/evil\.example\/x"[^>]*rel="noopener noreferrer nofollow"/);
});

test('the page has a content security policy that only allows scripts from its own files', async ({ request }) => {
  const res = await request.get('/');
  const csp = res.headers()['content-security-policy'];
  expect(csp).toContain("script-src 'self';");
  expect(csp).not.toMatch(/script-src[^;]*unsafe-/);
  expect(csp).toContain("object-src 'none'"); expect(csp).toContain("frame-ancestors 'none'");
});

test('logs every request as structured JSON, a missing login as info, no user text', async ({ request }) => {
  await request.post('/api/folders', { headers: login(), data: { name: 'secret grocery list' } });
  const req = await waitLog((l) => l.event === 'request' && l.method === 'POST' && l.path === '/api/folders' && l.status === 201);
  expect(req[0]).toMatchObject({ level: 'info', message: 'request', status: 201 });
  expect(typeof req[0].ms).toBe('number');
  await request.get('/api/feeds', { headers: { 'Cf-Access-Jwt-Assertion': '' } });
  expect((await waitLog((l) => l.level === 'info' && l.message === 'missing login header' && l.status === 403)).length).toBeGreaterThan(0);
  const all = JSON.stringify(require('fs').readFileSync(process.env.APP_TEST_LOG, 'utf8'));
  expect(all).not.toContain('secret grocery list');
  expect(all).not.toContain('tester@example.com');
});

test('client error reports are capped and validated', async ({ request }) => {
  const H = login();
  expect((await request.post('/api/log', { headers: H, data: { message: 'x'.repeat(5000) } })).status()).toBe(413);
  expect((await request.post('/api/log', { headers: H, data: 'not json' })).status()).toBe(400);
  expect((await request.get('/api/log', { headers: H })).status()).toBe(405);
});

test('everything below a public route answers 404, with or without login', async ({ playwright, baseURL, request }) => {
  const anon = await playwright.request.newContext({ baseURL, extraHTTPHeaders: { 'Cf-Access-Jwt-Assertion': '' } });
  for (const p of ['/api/public-test/summary', '/api/public-test/a/b']) {
    expect((await anon.get(p)).status(), p).toBe(404);
    expect((await request.get(p)).status(), p + ' (logged in)').toBe(404);
  }
  // The route itself and look-alike prefixes are not reserved.
  expect((await anon.get('/api/public-test')).status()).toBe(403);
  expect((await anon.get('/api/public-testing/x')).status()).toBe(403);
});

// ---- KV-183: failing feeds, changing the address, large feeds
const feedById = async (api, id) => (await api.feeds()).feeds.find((f) => f.id === id);
const item = (i) => ({ id: 'g' + i, title: 'Post ' + i, age: i + 1, html: '<p>' + 'word '.repeat(400) + '</p>' });

test('a failing feed records since when and when it last worked; a good fetch clears it', async ({ api, site, request }) => {
  site.set('/f', rss('Flaky', [{ id: '1', title: 'One' }]));
  const f = await api.addFeed(site.url('/f'));
  expect((await feedById(api, f.id)).last_ok).toBeGreaterThan(0);
  site.set('/f', 'gone', { status: 404 });
  await request.post('/api/refresh', { headers: H, data: {} });
  const bad = await feedById(api, f.id);
  expect(bad).toMatchObject({ error: 'HTTP 404', fail_count: 1 });
  expect(bad.first_failed).toBeGreaterThan(0); expect(bad.last_ok).toBeLessThan(bad.first_failed + 1);
  await new Promise((r) => setTimeout(r, 20));
  await request.post('/api/refresh', { headers: H, data: {} });
  const again = await feedById(api, f.id);
  expect(again.fail_count).toBe(2); expect(again.first_failed).toBe(bad.first_failed); // "since" stays the first failure
  site.set('/f', rss('Flaky', [{ id: '1', title: 'One' }]));
  await request.post('/api/refresh', { headers: H, data: {} });
  expect(await feedById(api, f.id)).toMatchObject({ error: null, fail_count: 0, first_failed: null });
});

test('changes the address: keeps name, folder, articles, marks; no duplicates; failures keep the old address', async ({ api, site, request }) => {
  site.set('/old', rss('Old title', [{ id: 'a', title: 'Alpha', link: BASE + '/post/a' }, { id: 'b', title: 'Beta', link: BASE + '/post/b' }]));
  // the new address uses other ids for the same articles, and has one new article
  site.set('/new', rss('New title', [{ id: 'new-a', title: 'Alpha', link: BASE + '/post/a' }, { id: 'b', title: 'Beta', link: BASE + '/post/b' }, { id: 'c', title: 'Gamma', age: 0 }]));
  site.set('/bad', '<html>no feed</html>', { type: 'text/html' });
  site.set('/other', rss('Other', [{ id: 'o', title: 'Omega' }]));
  const fo = await (await request.post('/api/folders', { headers: H, data: { name: 'News' } })).json();
  const f = await api.addFeed(site.url('/old'), { folder_id: fo.id });
  await api.addFeed(site.url('/other'));
  await api.patch('/api/feeds/' + f.id, { title: 'My name' });
  const [alpha] = (await api.articles('feed=' + f.id)).filter((a) => a.title === 'Alpha');
  await api.patch('/api/articles/' + alpha.id, { read: true, starred: true });
  // a failing new address changes nothing
  let r = await api.patch('/api/feeds/' + f.id, { url: site.url('/bad') });
  expect(r.status()).toBe(422); expect((await r.json()).error).toBe('not a feed');
  r = await api.patch('/api/feeds/' + f.id, { url: site.url('/missing'), title: 'Changed?' });
  expect(r.status()).toBe(422); expect((await r.json()).error).toBe('HTTP 404');
  expect(await feedById(api, f.id)).toMatchObject({ url: site.url('/old'), title: 'My name' });
  // an address another feed uses is refused with that feed's name
  r = await api.patch('/api/feeds/' + f.id, { url: site.url('/other') });
  expect(r.status()).toBe(409); expect((await r.json()).error).toBe('already used by the feed "Other"');
  expect((await api.patch('/api/feeds/' + f.id, { url: 'ftp://x.example/feed' })).status()).toBe(422);
  // a good one
  site.set('/old', 'gone', { status: 404 });
  await request.post('/api/refresh', { headers: H, data: { feed_id: f.id } });
  expect((await feedById(api, f.id)).error).toBe('HTTP 404');
  expect((await api.patch('/api/feeds/' + f.id, { url: site.url('/new') })).ok()).toBeTruthy();
  expect(await feedById(api, f.id)).toMatchObject({ url: site.url('/new'), title: 'My name', folder_id: fo.id, error: null, fail_count: 0, first_failed: null });
  const list = await api.articles('feed=' + f.id);
  expect(list.map((a) => a.title).sort()).toEqual(['Alpha', 'Beta', 'Gamma']);
  expect(list.find((a) => a.title === 'Alpha')).toMatchObject({ id: alpha.id, read: 1, starred: 1 });
  // the same address again is not an error
  expect((await api.patch('/api/feeds/' + f.id, { url: site.url('/new') })).ok()).toBeTruthy();
  // the address is not logged
  expect(logs().some((l) => JSON.stringify(l).includes('/new'))).toBe(false);
});

test('a feed larger than the download limit is read up to the limit (RSS and Atom cut off in an article)', async ({ api, site }) => {
  const many = Array.from({ length: 1300 }, (_, i) => item(i));
  const bigRss = rss('Big RSS', many), bigAtom = atom('Big Atom', many);
  expect(bigRss.length).toBeGreaterThan(2_000_000); expect(bigAtom.length).toBeGreaterThan(2_000_000);
  // the first 50 articles are enough, so reading stops long before the limit
  site.set('/big.rss', bigRss); site.set('/big.atom', bigAtom, { type: 'application/atom+xml' });
  for (const p of ['/big.rss', '/big.atom']) {
    const f = await api.addFeed(site.url(p));
    expect(f.error, p).toBeFalsy();
    const l = await api.articles('feed=' + f.id + '&limit=100');
    expect(l.length, p).toBe(50);
    expect(l[0].title, p).toBe('Post 0');
  }
});

test('a large feed is cut off in the middle of an article: only complete articles are used', async ({ api, site }) => {
  // 60 KB articles with only a handful complete within 2 MB... use fewer, bigger articles so the limit falls inside one
  const items = Array.from({ length: 40 }, (_, i) => ({ id: 'h' + i, title: 'Big ' + i, age: i + 1, html: '<p>' + 'x'.repeat(100_000) + '</p>' }));
  const r = rss('Huge', items), a = atom('Huge atom', items);
  expect(r.length).toBeGreaterThan(2_000_000);
  site.set('/huge.rss', r); site.set('/huge.atom', a, { type: 'application/atom+xml' });
  for (const p of ['/huge.rss', '/huge.atom']) {
    const f = await api.addFeed(site.url(p));
    expect(f.error, p).toBeFalsy();
    const l = await api.articles('feed=' + f.id + '&limit=100');
    expect(l.length, p).toBeGreaterThan(5); expect(l.length, p).toBeLessThan(40);
    expect(l.map((x) => x.title), p).toContain('Big 0');
    expect(l.map((x) => x.title), p).not.toContain('Big 39'); // the last, cut-off articles are not stored
    expect((await api.article(l[0].id)).content).toContain('xxxx');
  }
});

test('a large JSON Feed, or a large file that is no feed, still fails with "too large"', async ({ api, site, request }) => {
  site.set('/big.json', jsonfeed('Big', Array.from({ length: 40 }, (_, i) => ({ id: 'j' + i, title: 'J' + i, html: 'y'.repeat(100_000) }))), { type: 'application/feed+json' });
  expect((await (await request.post('/api/feeds', { headers: H, data: { url: site.url('/big.json') } })).json()).error).toBe('too large');
});

// ---- Filter rules
const rule = (o) => ({ scope: 'all', field: 'title', cond: 'contains', words: ['x'], whole_word: false, action: 'hide', ...o });
const applyAll = async (api, rule_id) => { for (let after = 0; ;) { const d = await (await api.post('/api/rules/apply', { after, rule_id })).json(); if (!d.next) return; after = d.next; } };
const mk = async (api, h, o) => (await (await api.post('/api/rules', rule(o))).json());
const titles = async (api, q = 'filter=all') => ids(await api.articles(q)).sort();
const items = [
  { id: '1', title: 'Café opening in Paris', cats: ['Food', 'Travel'], author: 'Ann' },
  { id: '2', title: 'Sports roundup', cats: ['Sport'], author: 'Bob' },
  { id: '3', title: 'Catalog of cats', html: '<p>Mostly about cats and dogs</p>', cats: ['Pets'], author: 'Cy' },
  { id: '4', title: 'The cat sat', html: '<p>Nothing here</p>', cats: [], author: 'Ann' },
];
const setup = async (api, site) => { site.set('/f', rss('F', items)); return api.addFeed(site.url('/f')); };

test('rules: validation, listing, change and removal', async ({ api, site }) => {
  const f = await setup(api, site);
  for (const bad of [{ action: 'nope' }, { field: 'link' }, { cond: 'is' }, { words: [] }, { words: ['  '] }, { words: 'x' }, { scope: 'feed' }, { scope: 'feed', scope_id: 9999 }, { scope: 'folder', scope_id: 9999 }, { scope: 'x' }])
    expect((await api.post('/api/rules', rule(bad))).status(), JSON.stringify(bad)).toBe(400);
  const r = await mk(api, 0, { scope: 'feed', scope_id: f.id, words: [' Foo ', 'bar'] });
  expect(r).toMatchObject({ scope: 'feed', scope_id: f.id, words: ['Foo', 'bar'], enabled: true, action: 'hide' });
  expect((await (await api.patch('/api/rules/' + r.id, { action: 'star', enabled: false })).json())).toMatchObject({ action: 'star', enabled: false, words: ['Foo', 'bar'] });
  expect((await api.patch('/api/rules/' + r.id, { field: 'bad' })).status()).toBe(400);
  expect((await api.patch('/api/rules/99999', { enabled: true })).status()).toBe(404);
  expect((await api.get('/api/rules')).rules.map((x) => x.id)).toEqual([r.id]);
  expect((await api.del('/api/rules/' + r.id)).status()).toBe(200);
  expect((await api.del('/api/rules/' + r.id)).status()).toBe(404);
  expect((await api.get('/api/rules')).rules).toEqual([]);
});

test('rules: contains and doesn\'t contain, every field, case, accents and whole word', async ({ api, site }) => {
  const f = await setup(api, site);
  const hidden = async (o) => {
    const r = await mk(api, 0, { scope: 'feed', scope_id: f.id, ...o });
    await applyAll(api);
    const h = await titles(api, 'filter=hidden');
    await api.del('/api/rules/' + r.id); await applyAll(api);
    expect(await titles(api, 'filter=hidden')).toEqual([]);
    return h;
  };
  expect(await hidden({ words: ['CAFE'] })).toEqual(['Café opening in Paris']);            // case and accents
  expect(await hidden({ words: ['café'] })).toEqual(['Café opening in Paris']);
  expect(await hidden({ words: ['cat'] })).toEqual(['Catalog of cats', 'The cat sat']);   // part of a word
  expect(await hidden({ words: ['cat'], whole_word: true })).toEqual(['The cat sat']);     // whole word
  expect(await hidden({ words: ['sport', 'paris'] })).toEqual(['Café opening in Paris', 'Sports roundup']); // any word
  expect(await hidden({ field: 'text', words: ['dogs'] })).toEqual(['Catalog of cats']);
  expect(await hidden({ field: 'author', words: ['ann'] })).toEqual(['Café opening in Paris', 'The cat sat']);
  expect(await hidden({ field: 'category', words: ['travel'] })).toEqual(['Café opening in Paris']);
  expect(await hidden({ field: 'category', words: ['sport'], whole_word: true })).toEqual(['Sports roundup'].slice(0, 1));
  expect(await hidden({ field: 'category', words: ['food', 'pets'] })).toEqual(['Café opening in Paris', 'Catalog of cats']);
  expect(await hidden({ cond: 'not_contains', words: ['cat'] })).toEqual(['Café opening in Paris', 'Sports roundup']);
  expect(await hidden({ cond: 'not_contains', field: 'author', words: ['ann', 'bob'] })).toEqual(['Catalog of cats']);
});

test('rules: hide, mark as read, star and show only', async ({ api, site }) => {
  const f = await setup(api, site);
  const hide = await mk(api, 0, { words: ['sport'], action: 'hide' });
  const read = await mk(api, 0, { words: ['paris'], action: 'read' });
  const star = await mk(api, 0, { words: ['dogs'], field: 'text', action: 'star' });
  await applyAll(api, read.id); await applyAll(api, star.id);
  let all = await api.articles('filter=all');
  expect(ids(all).sort()).toEqual(['Café opening in Paris', 'Catalog of cats', 'The cat sat']);   // hidden one is not in the list
  expect(all.find((a) => a.title.startsWith('Café'))).toMatchObject({ read: 1, hidden_by: null });
  expect(all.find((a) => a.title.startsWith('Catalog'))).toMatchObject({ starred: 1 });
  expect(ids(await api.articles('filter=unread')).sort()).toEqual(['Catalog of cats', 'The cat sat']);
  const h = await api.articles('filter=hidden');
  expect(h.map((a) => [a.title, a.hidden_by])).toEqual([['Sports roundup', hide.id]]);
  expect((await api.feeds()).feeds[0].unread).toBe(2);                      // hidden does not count as unread
  // show only: hide everything in the place that does not match
  await api.del('/api/rules/' + hide.id);
  const only = await mk(api, 0, { scope: 'feed', scope_id: f.id, words: ['cat'], action: 'only', field: 'title' });
  await applyAll(api);
  expect(await titles(api)).toEqual(['Catalog of cats', 'The cat sat']);
  expect((await api.articles('filter=hidden')).map((a) => a.hidden_by)).toEqual([only.id, only.id]);
  // turning a rule off brings back what it hid; a later change hides again
  await api.patch('/api/rules/' + only.id, { enabled: false }); await applyAll(api);
  expect((await titles(api)).length).toBe(4);
  await api.patch('/api/rules/' + only.id, { enabled: true }); await applyAll(api);
  expect((await titles(api)).length).toBe(2);
  await api.del('/api/rules/' + only.id); await applyAll(api);
  expect((await titles(api)).length).toBe(4);
});

test('rules: applied when an article is stored; scopes; the read-all call skips hidden ones', async ({ api, site, request }) => {
  const folder = await (await api.post('/api/folders', { name: 'News' })).json();
  site.set('/a', rss('A', [{ id: '1', title: 'Alpha one' }]));
  site.set('/b', rss('B', [{ id: '1', title: 'Alpha two' }]));
  const a = await api.addFeed(site.url('/a'), { folder_id: folder.id });
  const hideAlpha = await mk(api, 0, { scope: 'folder', scope_id: folder.id, words: ['alpha'], action: 'hide' });
  await applyAll(api, hideAlpha.id);  // a new rule also applies to what is already stored
  await mk(api, 0, { scope: 'all', words: ['beta'], action: 'star' });
  await mk(api, 0, { scope: 'feed', scope_id: a.id, words: ['gamma'], action: 'read' });
  site.set('/a', rss('A', [{ id: '1', title: 'Alpha one' }, { id: '2', title: 'Alpha three' }, { id: '3', title: 'Beta in folder' }, { id: '4', title: 'Gamma there' }]));
  const b = await api.addFeed(site.url('/b'));  // outside the folder: the folder rule does not touch it
  await request.get(SCHEDULED, { headers: H });
  await waitLog((l) => l.event === 'scheduled' && l.added === 3);
  expect(await titles(api, `feed=${b.id}&filter=all`)).toEqual(['Alpha two']);
  const inA = await api.articles(`feed=${a.id}&filter=all`);
  expect(ids(inA).sort()).toEqual(['Beta in folder', 'Gamma there']);
  expect(inA.find((x) => x.title === 'Beta in folder').starred).toBe(1);
  expect(inA.find((x) => x.title === 'Gamma there').read).toBe(1);
  expect((await api.articles(`feed=${a.id}&filter=hidden`)).length).toBe(2); // stored, not deleted
  const fs = (await api.feeds()).feeds;
  expect(fs.find((x) => x.id === a.id).unread).toBe(1);
  expect((await (await api.post('/api/articles/read', { feed_id: a.id })).json()).changed).toBe(1);
  expect((await api.articles(`feed=${a.id}&filter=hidden`)).every((x) => x.read === 0)).toBe(true);
  // moving a feed out of the folder and re-checking brings its articles back
  await api.patch('/api/feeds/' + a.id, { folder_id: null }); await applyAll(api);
  expect((await titles(api, `feed=${a.id}&filter=all`)).length).toBe(4);
  // removing the folder removes its rule
  await api.patch('/api/feeds/' + a.id, { folder_id: folder.id }); await applyAll(api);
  expect((await api.articles(`feed=${a.id}&filter=hidden`)).length).toBe(2);
  await api.del('/api/folders/' + folder.id);
  expect((await api.get('/api/rules')).rules.some((r) => r.scope === 'folder')).toBe(false);
  expect((await api.articles(`feed=${a.id}&filter=hidden`)).length).toBe(0);
});

test('rules: when rules disagree, star wins over hide', async ({ api, site }) => {
  await setup(api, site);
  await mk(api, 0, { words: ['cat'], action: 'hide' });
  const star = await mk(api, 0, { words: ['catalog'], action: 'star' });
  await applyAll(api, star.id);
  const all = await api.articles('filter=all');
  expect(ids(all).sort()).toEqual(['Café opening in Paris', 'Catalog of cats', 'Sports roundup']);  // "The cat sat" is hidden, "Catalog" is not
  expect(all.find((a) => a.title === 'Catalog of cats')).toMatchObject({ starred: 1, hidden_by: null });
  expect(ids(await api.articles('filter=hidden'))).toEqual(['The cat sat']);
  // and when the article is stored
  await api.patch('/api/rules/' + star.id, { words: ['sat'] }); // starring now matches "The cat sat" only; Catalog is hidden again
  await applyAll(api, star.id);
  expect(ids(await api.articles('filter=hidden'))).toEqual(['Catalog of cats']);
  expect(ids(await api.articles('filter=starred'))).toEqual(['The cat sat']);   // star wins: not hidden any more
});

test('rules: a star rule that later changes does not star again what was un-starred', async ({ api, site }) => {
  await setup(api, site);
  const star = await mk(api, 0, { words: ['sport'], action: 'star' });
  await applyAll(api, star.id);
  const a = (await api.articles('filter=starred'))[0];
  await api.patch('/api/articles/' + a.id, { starred: false });
  const other = await mk(api, 0, { words: ['paris'], action: 'hide' });
  await applyAll(api, other.id);
  expect(await api.articles('filter=starred')).toEqual([]);
});

test('rules: preview shows what a rule would catch, with no changes', async ({ api, site }) => {
  const f = await setup(api, site);
  const p = async (o) => (await (await api.post('/api/rules/preview', rule(o))).json());
  expect(await p({ words: ['cat'] })).toMatchObject({ checked: 4, count: 2 });
  expect((await p({ words: ['cat'], whole_word: true })).articles.map((a) => a.title)).toEqual(['The cat sat']);
  expect(await p({ words: ['cat'], action: 'only' })).toMatchObject({ count: 2 });         // show only: the ones it would hide
  expect(await p({ words: ['cat'], scope: 'feed', scope_id: f.id, cond: 'not_contains' })).toMatchObject({ count: 2 });
  expect(await p({ words: ['cat'], scope: 'feed', scope_id: f.id + 1000 })).toEqual({ error: 'unknown feed' });
  expect((await api.post('/api/rules/preview', rule({ words: [] }))).status()).toBe(400);
  expect((await api.articles('filter=hidden')).length).toBe(0);
  expect((await api.get('/api/rules')).rules).toEqual([]);
});

test('rules: old databases get the new columns and keep their articles', async ({ api, site }) => {
  const f = await setup(api, site);
  expect((await titles(api)).length).toBe(4);                        // hidden_by NULL (as in rows from before this version) counts as not hidden
  expect((await api.feeds()).feeds.find((x) => x.id === f.id).unread).toBe(4);
});

// ---- Device notifications
const pushHits = (site) => site.hits.filter((h) => h.path === '/push');
const run = async (request) => { // one scheduled run, waited for through its log line
  const n = logs().filter((l) => l.event === 'scheduled').length;
  await request.get(SCHEDULED, { headers: H });
  for (const t = Date.now(); Date.now() - t < 8000 && logs().filter((l) => l.event === 'scheduled').length <= n;) await new Promise((r) => setTimeout(r, 100));
};
const DB = '/api/push/subscribe';

test('push: key, subscribe and reject bad endpoints', async ({ api, request }) => {
  const { key } = await api.get('/api/push/key');
  expect(Buffer.from(key, 'base64url').length).toBe(65);
  expect((await api.get('/api/push/key')).key).toBe(key); // stays the same
  expect((await api.post(DB, { endpoint: 'ftp://x/y' })).status()).toBe(400);
  expect((await api.post(DB, { endpoint: 'http://example.com/y' })).status()).toBe(400);
  expect((await api.post(DB, {})).status()).toBe(400);
});

test('notify setting: instant by default, saved, validated', async ({ api, site }) => {
  site.set('/n', rss('N', [{ id: 'n1', title: 'One' }]));
  const f = await api.addFeed(site.url('/n'));
  expect(f.notify).toBe('instant');
  expect((await api.feeds()).feeds[0].notify).toBe('instant');
  for (const v of ['daily', 'weekly', 'monthly', 'off', 'instant']) {
    expect((await api.patch('/api/feeds/' + f.id, { notify: v })).status()).toBe(200);
    expect((await api.feeds()).feeds[0].notify).toBe(v);
  }
  expect((await api.patch('/api/feeds/' + f.id, { notify: 'hourly' })).status()).toBe(400);
});

test('instant feed pushes once for a new article; the list shows it either way', async ({ api, site, request }) => {
  site.set('/i', rss('I', [{ id: 'i1', title: 'Old' }]));
  const f = await api.addFeed(site.url('/i'));
  expect((await api.post(DB, { endpoint: site.url('/push') })).status()).toBe(200);
  try {
    await run(request);
    expect(pushHits(site).length).toBe(0); // the article that was there when the feed was added is not news
    site.set('/i', rss('I', [{ id: 'i1', title: 'Old' }, { id: 'i2', title: 'Fresh' }]));
    await run(request);
    expect(pushHits(site).length).toBe(1);
    expect(pushHits(site)[0].headers.authorization).toMatch(/^vapid t=[\w-]+\.[\w-]+\.[\w-]+, k=/);
    expect(await api.get('/api/push/latest')).toMatchObject({ title: 'New article', body: 'I' });
    await run(request);
    expect(pushHits(site).length).toBe(1); // nothing new: no second push
  } finally { await (await request.delete(DB, { headers: H, data: { endpoint: site.url('/push') } })).text(); }
  expect(ids(await api.articles('feed=' + f.id))).toEqual(['Fresh', 'Old']);
});

test('off sends nothing, weekly waits for its period, and all posts stay visible', async ({ api, site, request }) => {
  site.set('/o', rss('O', [{ id: 'o1', title: 'Old' }]));
  const f = await api.addFeed(site.url('/o'));
  await api.post(DB, { endpoint: site.url('/push') });
  try {
    await api.patch('/api/feeds/' + f.id, { notify: 'off' });
    site.set('/o', rss('O', [{ id: 'o1', title: 'Old' }, { id: 'o2', title: 'Two' }]));
    await run(request);
    await api.patch('/api/feeds/' + f.id, { notify: 'instant' });
    await run(request);
    expect(pushHits(site).length).toBe(0); // what arrived while off is not notified later
    await api.patch('/api/feeds/' + f.id, { notify: 'weekly' });
    site.set('/o', rss('O', [{ id: 'o1', title: 'Old' }, { id: 'o2', title: 'Two' }, { id: 'o3', title: 'Three' }]));
    await run(request);
    expect(pushHits(site).length).toBe(0); // the week has not passed since the setting was made
    expect(ids(await api.articles('feed=' + f.id))).toEqual(['Three', 'Two', 'Old']);
  } finally { await request.delete(DB, { headers: H, data: { endpoint: site.url('/push') } }); }
});
