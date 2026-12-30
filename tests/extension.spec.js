const { chromium } = require('@playwright/test');
const http = require('http'), fs = require('fs'), os = require('os'), path = require('path');
const { test, expect, rss, atom, H } = require('./helpers');

// The extension is loaded in Chromium from a copy whose address (config.js), host permission and content-script
// match point at a small proxy in front of the local app. The proxy stands in for the browser's Cloudflare login:
// signed in, it adds the login header; signed out, it redirects to a "login page" like Cloudflare Access does.
const APP = 'http://localhost:8788', PROXY_PORT = 8798, PROXY = `http://localhost:${PROXY_PORT}`;
let mode = 'in';
let proxy, dir;
const SRC = path.join(__dirname, '..', 'extension');

test.beforeAll(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ext-'));
  for (const f of fs.readdirSync(SRC)) fs.copyFileSync(path.join(SRC, f), path.join(dir, f));
  fs.writeFileSync(path.join(dir, 'config.js'), `export const READER = '${PROXY}';\n`);
  const m = JSON.parse(fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8'));
  m.host_permissions = [PROXY + '/*']; m.content_scripts[0].matches = [PROXY + '/*'];
  fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify(m));
  proxy = http.createServer((req, res) => {
    if (req.url.startsWith('/__site/')) { // a plain web page: the test site, under the address the extension has host access to
      const up = http.request('http://127.0.0.1:8799' + req.url.slice(7), { method: req.method }, (r) => { res.writeHead(r.statusCode, r.headers); r.pipe(res); });
      return req.pipe(up);
    }
    if (req.url.startsWith('/cdn-cgi/access/login')) { res.writeHead(200, { 'Content-Type': 'text/html' }); return res.end('<p>Cloudflare login</p>'); }
    if (mode === 'redirect') { res.writeHead(302, { Location: PROXY + '/cdn-cgi/access/login' }); return res.end(); }
    const headers = { ...req.headers, host: 'localhost:8788' };
    delete headers['cf-access-jwt-assertion'];
    if (mode === 'in') Object.assign(headers, H);
    const up = http.request(APP + req.url, { method: req.method, headers }, (r) => { res.writeHead(r.statusCode, r.headers); r.pipe(res); });
    req.pipe(up);
  });
  await new Promise((ok) => proxy.listen(PROXY_PORT, ok));
});
test.afterAll(() => proxy.close());

async function launch() {
  const ctx = await chromium.launchPersistentContext(fs.mkdtempSync(path.join(os.tmpdir(), 'ext-profile-')), {
    channel: 'chromium', headless: true, args: [`--disable-extensions-except=${dir}`, `--load-extension=${dir}`],
  });
  const sw = ctx.serviceWorkers()[0] || await ctx.waitForEvent('serviceworker');
  const id = new URL(sw.url()).host;
  const badge = () => sw.evaluate(() => chrome.action.getBadgeText({}));
  // The popup opened as a tab: it asks for the active tab, so `siteTab` is brought to front and the popup reloaded.
  const popup = async (siteTab) => {
    const p = await ctx.newPage();
    await p.goto(`chrome-extension://${id}/popup.html`);
    if (siteTab) { await siteTab.bringToFront(); await p.evaluate(() => location.reload()); await p.waitForLoadState('load'); }
    return p;
  };
  return { ctx, sw, id, badge, popup };
}

test.beforeEach(() => { mode = 'in'; });

test('the icon shows the unread count and follows actions', async ({ api, site }) => {
  site.set('/a', rss('Alpha', [{ id: '1', title: 'A1' }, { id: '2', title: 'A2' }]));
  site.set('/b', atom('Beta', [{ id: 'b1', title: 'B1' }]), { type: 'application/atom+xml' });
  await api.addFeed(site.url('/a')); await api.addFeed(site.url('/b'));
  const { ctx, badge, popup, sw } = await launch();
  try {
    await expect.poll(badge).toBe('3');
    const alarm = await sw.evaluate(() => chrome.alarms.get('badge'));
    expect(alarm.periodInMinutes).toBe(15);
    const [a] = await api.articles('filter=unread');
    await api.patch('/api/articles/' + a.id, { read: true });
    const p = await popup();
    await expect(p.locator('#count')).toHaveText('2 unread');
    await expect.poll(badge).toBe('2');
    await p.close();
  } finally { await ctx.close(); }
});

test('popup lists unread articles, opens one and marks it read, marks all read, links to Reader', async ({ api, site }) => {
  site.set('/a', rss('Alpha', [{ id: '1', title: 'Old post', age: 5, link: site.url('/post/1') }, { id: '2', title: 'New post', age: 1, link: site.url('/post/2') }]));
  site.set('/post/1', '<p>one</p>', { type: 'text/html' }); site.set('/post/2', '<p>two</p>', { type: 'text/html' });
  await api.addFeed(site.url('/a'));
  const { ctx, badge, popup } = await launch();
  try {
    const p = await popup();
    await expect(p.locator('#items .t')).toHaveText(['New post', 'Old post']);
    await expect(p.locator('#open')).toBeVisible();
    const opened = ctx.waitForEvent('page', { predicate: (x) => x.url().includes('/post/2') || x.url() === 'about:blank' });
    await p.locator('#items button', { hasText: 'New post' }).click();
    await (await opened).waitForURL(/\/post\/2/);
    expect((await api.articles('filter=unread')).map((x) => x.title)).toEqual(['Old post']);
    await expect.poll(badge).toBe('1');
    const q = await popup();
    await expect(q.locator('#items .t')).toHaveText(['Old post']);
    await q.getByRole('button', { name: 'Mark all as read' }).click();
    await expect(q.locator('#msg')).toHaveText('No unread articles.');
    expect(await api.articles('filter=unread')).toEqual([]);
    await expect.poll(badge).toBe('');
  } finally { await ctx.close(); }
});

test('follow this site: offered with a folder, adds the feed there', async ({ api, site }) => {
  site.set('/site', `<html><head><link rel="alternate" type="application/rss+xml" title="Gamma" href="${site.url('/gamma.xml')}"></head><body>hi</body></html>`, { type: 'text/html' });
  site.set('/gamma.xml', rss('Gamma', [{ id: 'g1', title: 'G1' }]));
  const f = await api.post('/api/folders', { name: 'News' }); const folder = await f.json();
  const { ctx, badge, popup } = await launch();
  try {
    // (the popup only gets the tab address through activeTab when the toolbar icon is clicked, which a test can't do;
    // the page is therefore opened on an address the extension has host access to)
    const tab = await ctx.newPage(); await tab.goto(PROXY + '/__site/site');
    const p = await popup(tab);
    await expect(p.locator('#follow')).toBeVisible();
    await p.locator('#folder').selectOption({ label: 'News' });
    await p.getByRole('button', { name: 'Follow this site' }).click();
    await expect(p.locator('#followBtn')).toHaveText('Following');
    await expect(p.locator('#items .t')).toHaveText(['G1']);
    const { feeds } = await api.feeds();
    expect(feeds).toHaveLength(1);
    expect(feeds[0]).toMatchObject({ title: 'Gamma', folder_id: folder.id });
    await expect.poll(badge).toBe('1');
    // already followed: no second follow
    const again = await popup(tab);
    await expect(again.locator('#followBtn')).toHaveText('Following');
    await expect(again.locator('#followBtn')).toBeDisabled();
  } finally { await ctx.close(); }
});

test('no follow offer on a page without a feed', async ({ api, site }) => {
  site.set('/plain', '<html><body>nothing</body></html>', { type: 'text/html' });
  const { ctx, popup } = await launch();
  try {
    const tab = await ctx.newPage(); await tab.goto(PROXY + '/__site/plain');
    const p = await popup(tab);
    await expect(p.locator('#count')).toHaveText('0 unread');
    await expect(p.locator('#follow')).toBeHidden();
  } finally { await ctx.close(); }
});

for (const how of ['redirect', 'no login header']) {
  test(`signed out (${how}): badge "!" and a Sign in button that opens Reader`, async ({ api }) => {
    mode = how === 'redirect' ? 'redirect' : 'out';
    const { ctx, badge, popup } = await launch();
    try {
      await expect.poll(badge).toBe('!');
      const p = await popup();
      await expect(p.getByRole('button', { name: 'Sign in' })).toBeVisible();
      await expect(p.locator('#items li')).toHaveCount(0);
      const opened = ctx.waitForEvent('page', { predicate: (x) => x.url() !== 'about:blank' || true });
      await p.getByRole('button', { name: 'Sign in' }).click();
      const t = await opened; await t.waitForLoadState('commit');
      expect(t.url()).toContain(PROXY);
    } finally { await ctx.close(); }
  });
}

test('the extension asks only for the permissions it needs', () => {
  const m = JSON.parse(fs.readFileSync(path.join(SRC, 'manifest.json'), 'utf8'));
  expect(m.manifest_version).toBe(3);
  expect(m.permissions.sort()).toEqual(['activeTab', 'alarms', 'storage']);
  expect(m.host_permissions).toEqual(['https://reader.kmverburg.nl/*']);
  expect(m.content_scripts.flatMap((c) => c.matches)).toEqual(['https://reader.kmverburg.nl/*']);
});

test('settings: install steps, version status, zip download with every extension file', async ({ page, request }) => {
  const files = fs.readdirSync(SRC).sort();
  const listed = (await (await request.get('/app.js', { headers: H })).text()).match(/const EXT_FILES = \[(.*?)\]/)[1].match(/'([^']+)'/g).map((s) => s.slice(1, -1)).sort();
  expect(listed).toEqual(files);
  await page.goto('/');
  await page.getByRole('button', { name: 'Brave extension' }).click();
  await expect(page.locator('#dExt')).toContainText('brave://extensions');
  await expect(page.locator('#extVer')).toContainText('not installed');
  const [dl] = await Promise.all([page.waitForEvent('download'), page.getByRole('button', { name: 'Download extension (zip)' }).click()]);
  const out = path.join(os.tmpdir(), 'ext-dl-' + Date.now() + '.zip'); await dl.saveAs(out);
  const names = require('child_process').execFileSync('unzip', ['-Z1', out]).toString().trim().split('\n').sort();
  expect(names).toEqual(files.map((f) => 'reader-extension/' + f));
  const dir2 = fs.mkdtempSync(path.join(os.tmpdir(), 'ext-unz-'));
  require('child_process').execFileSync('unzip', ['-q', out, '-d', dir2]);
  for (const f of files) expect(fs.readFileSync(path.join(dir2, 'reader-extension', f)).equals(fs.readFileSync(path.join(SRC, f)))).toBe(true);
});

test('settings page shows the installed version and when a newer one exists', async ({ page }) => {
  const have = JSON.parse(fs.readFileSync(path.join(SRC, 'manifest.json'), 'utf8')).version;
  await page.goto('/');
  await page.evaluate((v) => { document.documentElement.dataset.readerExtension = v; }, have);
  await page.getByRole('button', { name: 'Brave extension' }).click();
  await expect(page.locator('#extVer')).toContainText('up to date');
  await page.locator('#dExt').getByRole('button', { name: 'Close' }).click();
  await page.evaluate(() => { document.documentElement.dataset.readerExtension = '0.0.1'; });
  await page.getByRole('button', { name: 'Brave extension' }).click();
  await expect(page.locator('#extVer')).toContainText('newer version is available');
});

test('the extension marks Reader pages with its version (content script)', async ({ api }) => {
  const { ctx, id } = await launch();
  try {
    const p = await ctx.newPage(); await p.goto(PROXY + '/');
    await expect(p.locator('html')).toHaveAttribute('data-reader-extension', /^\d+\.\d+\.\d+$/);
  } finally { await ctx.close(); }
});
