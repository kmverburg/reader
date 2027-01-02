const { test: base, expect } = require('@playwright/test');
const http = require('http');
const { token } = require('../scripts/keys');

// Login header with a valid token. Pass claims to change it, e.g. { aud: ['other'] }.
const login = (claims, header) => ({ 'Cf-Access-Jwt-Assertion': token(claims, header) });
const H = login();

// JSON log lines the Worker has written so far (wrangler dev output).
const logs = () => require('fs').readFileSync(process.env.APP_TEST_LOG, 'utf8').split('\n')
  .map((l) => { const i = l.indexOf('{'); try { return JSON.parse(l.slice(i, l.lastIndexOf('}') + 1)); } catch { return null; } }).filter((o) => o && o.level);
const waitLog = async (pred, ms = 5000) => {
  for (const t = Date.now(); Date.now() - t < ms;) { const m = logs().filter(pred); if (m.length) return m; await new Promise((r) => setTimeout(r, 100)); }
  return [];
};

// ---- A small web server the Worker fetches feeds from. `site.set('/a.xml', body, {type, status, headers})`.
const PORT = 8799;
const BASE = `http://127.0.0.1:${PORT}`;
function startSite() {
  const routes = new Map(), hits = [];
  const server = http.createServer((req, res) => {
    hits.push({ path: req.url, headers: req.headers });
    const r = routes.get(req.url.split('?')[0]);
    if (!r) { res.writeHead(404); return res.end('nope'); }
    if (r.opts.etag && req.headers['if-none-match'] === r.opts.etag) { res.writeHead(304); return res.end(); }
    if (r.opts.hang) return; // never answers
    res.writeHead(r.opts.status || 200, { 'Content-Type': r.opts.type || 'application/rss+xml', ...(r.opts.etag ? { ETag: r.opts.etag } : {}), ...(r.opts.headers || {}) });
    res.end(r.body);
  });
  return new Promise((ok) => server.listen(PORT, '127.0.0.1', () => ok({
    url: (p) => BASE + p, hits, set: (p, body, opts = {}) => routes.set(p, { body, opts }), clear: () => { routes.clear(); hits.length = 0; }, close: () => server.close(),
  })));
}
const rssItem = (i) => `<item><title>${i.title}</title><link>${i.link || BASE + '/post/' + i.id}</link><guid>${i.id}</guid><pubDate>${new Date(i.date || Date.now() - (i.age || 0) * 3600000).toUTCString()}</pubDate>${(i.cats || []).map((c) => `<category>${c}</category>`).join('')}${i.author ? `<author>${i.author}</author>` : ''}<description><![CDATA[${i.html || '<p>Text of ' + i.title + '</p>'}]]></description></item>`;
const rss = (title, items) => `<?xml version="1.0"?><rss version="2.0"><channel><title>${title}</title><link>${BASE}/</link>${items.map(rssItem).join('')}</channel></rss>`;
const atom = (title, items) => `<?xml version="1.0" encoding="utf-8"?><feed xmlns="http://www.w3.org/2005/Atom"><title>${title}</title><link href="${BASE}/" rel="alternate"/>${items.map((i) => `<entry><title>${i.title}</title><id>${i.id}</id><link rel="alternate" href="${BASE}/post/${i.id}"/><published>${new Date(Date.now() - (i.age || 0) * 3600000).toISOString()}</published><author><name>Ann</name></author><content type="html">${(i.html || '<p>Text of ' + i.title + '</p>').replace(/&/g, '&amp;').replace(/</g, '&lt;')}</content></entry>`).join('')}</feed>`;
const jsonfeed = (title, items) => JSON.stringify({ version: 'https://jsonfeed.org/version/1.1', title, home_page_url: BASE + '/', items: items.map((i) => ({ id: i.id, url: BASE + '/post/' + i.id, title: i.title, content_html: i.html || '<p>Text of ' + i.title + '</p>', date_published: new Date(Date.now() - (i.age || 0) * 3600000).toISOString() })) });

// Every test starts with no feeds and no folders.
const test = base.extend({
  site: [async ({}, use) => { const s = await startSite(); await use(s); s.close(); }, { scope: 'worker' }],
  api: async ({ request, site }, use) => {
    site.clear();
    const { feeds, folders } = await (await request.get('/api/feeds', { headers: H })).json();
    for (const r of (await (await request.get('/api/rules', { headers: H })).json()).rules) await request.delete('/api/rules/' + r.id, { headers: H });
    for (const f of feeds) await request.delete('/api/feeds/' + f.id, { headers: H });
    for (const f of folders) await request.delete('/api/folders/' + f.id, { headers: H });
    const j = async (r) => r.json();
    await use({
      addFeed: async (url, extra = {}) => (await request.post('/api/feeds', { headers: H, data: { url, ...extra } })).json(),
      feeds: async () => (await j(await request.get('/api/feeds', { headers: H }))),
      articles: async (q = '') => (await j(await request.get('/api/articles?' + q, { headers: H }))).articles,
      article: async (id) => j(await request.get('/api/articles/' + id, { headers: H })),
      patch: (path, data) => request.patch(path, { headers: H, data }),
      post: (path, data) => request.post(path, { headers: H, data }),
      get: async (path) => j(await request.get(path, { headers: H })),
      del: (path) => request.delete(path, { headers: H }),
    });
  },
  // Set by the "slow" project in playwright.config.js: every request the page makes to its own API waits this long first.
  apiDelay: [0, { option: true }],
  page: async ({ page, apiDelay }, use) => {
    if (apiDelay) await page.addInitScript((ms) => {
      // Wrapped in the page because page.route does not see requests that go through the service worker.
      const real = window.fetch;
      window.fetch = async function (input, init) {
        const u = new URL(typeof input === 'string' || input instanceof URL ? input : input.url, location.href);
        if (u.origin === location.origin && u.pathname.startsWith('/api/')) await new Promise((ok) => setTimeout(ok, ms));
        return real.call(this, input, init);
      };
    }, apiDelay);
    await page.route(/fonts\.(googleapis|gstatic)\.com/, (r) => r.abort());
    await use(page);
  },
});
module.exports = { test, expect, logs, waitLog, login, H, BASE, rss, atom, jsonfeed };
