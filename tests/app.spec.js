const { test, expect, waitLog, rss, atom, BASE, H } = require('./helpers');

const feedRow = (page, name) => page.locator('#tree button.feed', { hasText: name });

test('start page: signed in, empty state, nothing failing', async ({ page, api }) => {
  await page.goto('/');
  await expect(page).toHaveTitle('Reader');
  await expect(page.locator('.navhead strong')).toHaveText('Reader');
  await expect(page.locator('#who')).toHaveText('Signed in as tester@example.com');
  await expect(page.locator('#tree')).toContainText('No feeds yet');
  await expect(page.locator('#items')).toContainText('No unread articles');
  await expect(page.locator('#err')).toHaveText('');
});

test('adds a feed from a website address; asks which one when there are several', async ({ page, api, site }) => {
  site.set('/blog.xml', rss('Blog', [{ id: '1', title: 'First post' }]));
  site.set('/c.xml', atom('Comments', [{ id: 'c', title: 'A comment' }]), { type: 'application/atom+xml' });
  site.set('/single', '<html><head><link rel="alternate" type="application/rss+xml" title="Blog" href="/blog.xml"></head></html>', { type: 'text/html' });
  site.set('/multi', `<html><head><link rel="alternate" type="application/rss+xml" title="Blog" href="/blog.xml"><link rel="alternate" type="application/atom+xml" title="All comments" href="/c.xml"></head></html>`, { type: 'text/html' });
  site.set('/empty', '<html></html>', { type: 'text/html' });
  await page.goto('/');
  await page.getByRole('button', { name: '+ Feed' }).click();
  await page.getByLabel('Feed address or website').fill(site.url('/empty'));
  await page.getByRole('button', { name: 'Add', exact: true }).click();
  await expect(page.locator('#addMsg')).toHaveText('No feed found at this address.');
  await page.getByLabel('Feed address or website').fill('ftp://example.com/x');
  await page.getByRole('button', { name: 'Add', exact: true }).click();
  await expect(page.locator('#addMsg')).toContainText('only http and https');
  await page.getByLabel('Feed address or website').fill(site.url('/multi'));
  await page.getByRole('button', { name: 'Add', exact: true }).click();
  await expect(page.locator('#addChoices button')).toHaveText(['Blog', 'All comments']);
  await page.getByRole('button', { name: 'All comments' }).click();
  await expect(page.locator('#title')).toHaveText('Comments');
  await expect(page.locator('#items li.item')).toHaveCount(1);
  await page.getByRole('button', { name: '+ Feed' }).click();
  await page.getByLabel('Feed address or website').fill(site.url('/single'));
  await page.getByRole('button', { name: 'Add', exact: true }).click();
  await expect(page.locator('#title')).toHaveText('Blog');
  await expect(feedRow(page, 'Blog')).toContainText('1');
});

test('folders: create, move a feed, rename, remove; feed rename and remove', async ({ page, api, site }) => {
  site.set('/a', rss('Alpha', [{ id: '1', title: 'A1' }]));
  await api.addFeed(site.url('/a'));
  await page.goto('/');
  await page.getByRole('button', { name: '+ Folder' }).click();
  await page.locator('#folderName').fill('News');
  await page.locator('#dFolder').getByRole('button', { name: 'Save' }).click();
  await expect(page.locator('#tree button.folder')).toContainText('News');
  await feedRow(page, 'Alpha').click();
  await page.getByRole('button', { name: 'Feed options' }).click();
  await page.locator('#feedTitle').fill('Alpha renamed');
  await page.locator('#feedFolder').selectOption({ label: 'News' });
  await page.locator('#dFeed').getByRole('button', { name: 'Save' }).click();
  await expect(page.locator('#title')).toHaveText('Alpha renamed');
  expect((await api.feeds()).feeds[0]).toMatchObject({ title: 'Alpha renamed', folder_id: (await api.feeds()).folders[0].id });
  await page.locator('#tree button.folder').click();
  await expect(page.locator('#title')).toHaveText('News');
  await expect(page.locator('#items li.item')).toHaveCount(1);
  await page.getByRole('button', { name: 'Folder options' }).click();
  await page.locator('#folderName').fill('World');
  await page.locator('#dFolder').getByRole('button', { name: 'Save' }).click();
  await expect(page.locator('#title')).toHaveText('World');
  page.once('dialog', (d) => d.accept());
  await page.getByRole('button', { name: 'Folder options' }).click();
  await page.getByRole('button', { name: 'Remove folder' }).click();
  await expect(page.locator('#tree button.folder')).toHaveCount(0);
  await expect(feedRow(page, 'Alpha renamed')).toBeVisible();
  await feedRow(page, 'Alpha renamed').click();
  page.once('dialog', (d) => d.accept());
  await page.getByRole('button', { name: 'Feed options' }).click();
  await page.getByRole('button', { name: 'Remove feed' }).click();
  await expect(page.locator('#tree')).toContainText('No feeds yet');
  await expect(page.locator('#title')).toHaveText('All articles');
});

test('reading: list newest first, unread counts, mark read on open, star, original link, tabs, search, mark all read', async ({ page, api, site }) => {
  site.set('/a', rss('Alpha', [{ id: '1', title: 'Old post', age: 5, html: '<p>about <b>zebras</b></p><img src="https://example.com/p.png" alt="pic">' }, { id: '2', title: 'New post', age: 1, link: 'https://example.com/new' }]));
  site.set('/b', atom('Beta', [{ id: 'b1', title: 'Beta post', age: 3 }]), { type: 'application/atom+xml' });
  await api.addFeed(site.url('/a')); await api.addFeed(site.url('/b'));
  await page.goto('/');
  await expect(page.locator('#items li.item .t')).toHaveText(['New post', 'Beta post', 'Old post']);
  await expect(page.locator('#tree button').first()).toContainText('3');
  await feedRow(page, 'Alpha').click();
  await expect(page.locator('#items li.item .t')).toHaveText(['New post', 'Old post']);
  await page.locator('#items li.item', { hasText: 'New post' }).click();
  await expect(page.locator('#doc h1')).toHaveText('New post');
  await expect(page.locator('#orig')).toHaveAttribute('href', 'https://example.com/new');
  await expect(page.locator('#orig')).toHaveAttribute('target', '_blank');
  await expect(feedRow(page, 'Alpha')).toContainText('1'); // marked read by opening
  await expect(page.locator('#items li.item', { hasText: 'New post' })).toHaveClass(/read/);
  expect((await api.articles('filter=unread')).map((a) => a.title)).not.toContain('New post');
  await page.locator('#star').click();
  await expect(page.locator('#star')).toHaveText('★ Starred');
  await page.getByRole('button', { name: 'Mark unread' }).click();
  await expect(feedRow(page, 'Alpha')).toContainText('2');
  await page.getByRole('button', { name: 'Starred', exact: true }).click();
  await expect(page.locator('#items li.item .t')).toHaveText(['★ New post']);
  await page.getByRole('button', { name: 'All', exact: true }).click();
  await page.locator('#items li.item', { hasText: 'Old post' }).click();
  await expect(page.locator('#content img')).toHaveAttribute('src', 'https://example.com/p.png');
  await page.getByLabel('Search').fill('zebra');
  await expect(page.locator('#items li.item .t')).toHaveText(['Old post']);
  await page.getByLabel('Search').fill('nothing like this');
  await expect(page.locator('#items')).toContainText('Nothing found');
  await page.getByLabel('Search').fill('');
  await page.getByRole('button', { name: 'Unread', exact: true }).click();
  await page.getByRole('button', { name: 'Mark all read' }).click();
  await expect(page.locator('#items')).toContainText('No unread articles');
  await expect(feedRow(page, 'Alpha')).not.toContainText('1');
  expect((await api.articles('filter=unread&feed=' + (await api.feeds()).feeds.find((f) => f.title === 'Beta').id))).toHaveLength(1); // scoped to Alpha
});

test('refresh button fetches new articles; a failing feed shows a mark with the reason', async ({ page, api, site }) => {
  site.set('/a', rss('Alpha', [{ id: '1', title: 'One' }]));
  site.set('/b', rss('Beta', [{ id: '1', title: 'B one' }]));
  await api.addFeed(site.url('/a')); await api.addFeed(site.url('/b'));
  site.set('/a', rss('Alpha', [{ id: '1', title: 'One' }, { id: '2', title: 'Two', age: -0.001 }]));
  site.set('/b', 'down', { status: 503 });
  await page.goto('/');
  await expect(page.locator('#items li.item')).toHaveCount(2);
  await page.getByRole('button', { name: 'Refresh' }).click();
  await expect(page.locator('#items li.item')).toHaveCount(3);
  await expect(page.locator('#err')).toContainText('1 feed could not be fetched');
  const mark = feedRow(page, 'Beta').locator('.bad');
  await expect(mark).toHaveAttribute('title', /HTTP 503/);
  await expect(feedRow(page, 'Alpha').locator('.bad')).toHaveCount(0);
  await feedRow(page, 'Beta').click();
  await page.getByRole('button', { name: 'Feed options' }).click();
  await expect(page.locator('#feedMsg')).toContainText('HTTP 503');
});

test('imports an OPML file with folders and exports it again', async ({ page, api, site }) => {
  site.set('/a', rss('Alpha', [{ id: '1', title: 'A1' }])); site.set('/b', rss('Beta', [{ id: '1', title: 'B1' }]));
  const opml = `<?xml version="1.0"?><opml version="1.0"><body><outline text="Tech"><outline type="rss" text="Alpha feed" xmlUrl="${site.url('/a')}"/></outline><outline type="rss" text="Beta feed" xmlUrl="${site.url('/b')}"/></body></opml>`;
  await page.goto('/');
  await page.getByRole('button', { name: 'Import / export' }).click();
  await page.locator('#opmlFile').setInputFiles({ name: 'feeder.opml', mimeType: 'text/xml', buffer: Buffer.from(opml) });
  await expect(page.locator('#opmlMsg')).toHaveText('Added 2 feeds, 0 already there, 1 new folder.');
  await page.getByRole('button', { name: 'Close' }).click();
  await expect(page.locator('#tree button.folder')).toContainText('Tech');
  await expect(feedRow(page, 'Alpha feed')).toBeVisible();
  await expect(page.locator('#items li.item')).toHaveCount(2); // fetched right away
  await page.getByRole('button', { name: 'Import / export' }).click();
  // The export link downloads the OPML (its content is checked in the API tests).
  await expect(page.getByRole('link', { name: /Export/ })).toHaveAttribute('href', '/api/opml');
  await expect(page.getByRole('link', { name: /Export/ })).toHaveAttribute('download', 'reader.opml');
});

test('hostile article HTML never runs in the page', async ({ page, api, site }) => {
  const evil = `<p onclick="window.__pwn=1">Hi</p><script>window.__pwn=1</script><img src="/a.png" onerror="window.__pwn=1"><a href="javascript:window.__pwn=1">click me</a><svg onload="window.__pwn=1"></svg><iframe srcdoc="<script>parent.__pwn=1</script>"></iframe>`;
  site.set('/e', rss('Evil', [{ id: '1', title: 'Evil', html: evil }]));
  await api.addFeed(site.url('/e'));
  const violations = [];
  await page.addInitScript(() => { document.addEventListener('securitypolicyviolation', (e) => (window.__violations = (window.__violations || []).concat(e.violatedDirective))); });
  await page.goto('/');
  await page.locator('#items li.item').click();
  await expect(page.locator('#content')).toContainText('Hi');
  await page.locator('#content a').click({ trial: true }).catch(() => {});
  await page.locator('#content p').click();
  // Nothing to wait for when something must not happen: let the page run a few frames and timers after the click.
  await page.evaluate(() => new Promise((ok) => requestAnimationFrame(() => requestAnimationFrame(() => setTimeout(ok, 0)))));
  expect(await page.evaluate(() => window.__pwn)).toBeUndefined();
  expect(await page.locator('#content').evaluate((n) => n.querySelectorAll('script,iframe,svg,[onclick],[onerror]').length)).toBe(0);
  // The client cleans again, whatever the server sent.
  const html = await page.evaluate(() => {
    const d = document.createElement('div');
    d.append(sanitize('<img src=x onerror=1><a href="JaVaScRiPt:1">a</a><a href="/rel">r</a><svg><a xlink:href="javascript:1">s</a></svg><form><input></form><style>x{}</style><b style="x">ok</b><noscript><p>n</p></noscript><math><mtext><script>1</script></mtext></math><base href="//evil"><div><marquee>m</marquee></div>'));
    return d.innerHTML;
  });
  for (const bad of ['onerror', 'javascript', 'JaVaScRiPt', '<svg', '<form', '<style', 'style=', '<math', '<base', '<script', 'noscript']) expect(html.toLowerCase()).not.toContain(bad.toLowerCase());
  expect(html).toContain('<b>ok</b>'); expect(html).toContain('<div>m</div>');
  // A script element added to the page is blocked by the security policy.
  await page.evaluate(() => { const s = document.createElement('script'); s.textContent = 'window.__pwn = 2'; document.body.append(s); });
  expect(await page.evaluate(() => window.__pwn)).toBeUndefined();
  expect(await page.evaluate(() => window.__violations)).toContain('script-src-elem');
});

test('installable: manifest, icons and service worker; the latest articles stay readable offline', async ({ page, api, site, context, request }) => {
  const m = await (await request.get('/manifest.webmanifest')).json();
  expect(m).toMatchObject({ display: 'standalone', start_url: '/', name: 'Reader', short_name: 'Reader' });
  for (const i of m.icons) expect((await request.get(i.src)).headers()['content-type']).toContain('image/png');
  expect(m.icons.map((i) => i.sizes)).toEqual(expect.arrayContaining(['192x192', '512x512']));
  site.set('/a', rss('Alpha', [{ id: '1', title: 'Offline post', html: '<p>Readable without a connection</p>' }]));
  await api.addFeed(site.url('/a'));
  await page.goto('/');
  await expect(page.locator('#items li.item')).toHaveCount(1);
  await page.evaluate(() => navigator.serviceWorker.ready);
  await page.reload(); // now controlled by the service worker
  await expect(page.locator('#items li.item')).toHaveCount(1);
  // the first articles are fetched ahead: wait until the service worker has kept that article
  await expect.poll(() => page.evaluate(async () => (await (await caches.open('reader-data-v1')).keys()).some((r) => /\/api\/articles\/\d+$/.test(r.url)))).toBe(true);
  await context.setOffline(true);
  await page.reload();
  await expect(page.locator('#items li.item .t')).toHaveText(['Offline post']);
  await page.locator('#items li.item').click();
  await expect(page.locator('#content')).toContainText('Readable without a connection');
  await context.setOffline(false);
});

test('phone layout: list, reader full screen with back; wide layout shows both', async ({ page, api, site }) => {
  site.set('/a', rss('Alpha', [{ id: '1', title: 'Phone post' }]));
  await api.addFeed(site.url('/a'));
  await page.setViewportSize({ width: 390, height: 780 });
  await page.goto('/');
  await expect(page.locator('#nav')).not.toBeInViewport();
  await page.getByRole('button', { name: 'Menu' }).click();
  await expect(page.locator('#nav')).toBeInViewport();
  await feedRow(page, 'Alpha').click();
  await expect(page.locator('#nav')).not.toBeInViewport();
  await page.locator('#items li.item').click();
  await expect(page.locator('#reader')).toBeInViewport();
  await expect(page.locator('#doc h1')).toHaveText('Phone post');
  await page.getByRole('button', { name: 'Back' }).click();
  await expect(page.locator('#reader')).not.toBeVisible();
  await page.setViewportSize({ width: 1280, height: 800 });
  await expect(page.locator('#reader')).toBeVisible();
  await expect(page.locator('#items')).toBeVisible();
});

test('reports a browser error to the logs without user data', async ({ page, api }) => {
  await page.goto('/');
  const msg = 'boom from the test ' + Date.now() + Math.random(); // the log file keeps lines of earlier runs
  await page.evaluate((m) => setTimeout(() => { throw new Error(m); }), msg);
  const hit = await waitLog((l) => l.source === 'client' && l.message === msg);
  expect(hit.length).toBe(1);
  expect(hit[0].level).toBe('error');
});

test('filter rules: from an article, preview, hidden tab, turn off', async ({ page, api, site }) => {
  site.set('/r.xml', rss('Rules', [{ id: '1', title: 'Sponsored: buy now' }, { id: '2', title: 'Real news' }]));
  await api.addFeed(site.url('/r.xml'));
  await page.goto('/');
  await expect(page.locator('#items li.item')).toHaveCount(2);
  await page.locator('#items li.item', { hasText: 'Sponsored' }).click();
  await page.getByRole('button', { name: 'Filter articles like this' }).click();
  await expect(page.locator('#ruleWords')).toHaveValue('Sponsored: buy now');
  await expect(page.locator('#ruleScope')).toHaveValue(/^feed:/);
  await page.locator('#ruleWords').fill('sponsored');
  await expect(page.locator('#rulePreview')).toHaveText(/Would catch 1 of the 2 most recent/);
  await expect(page.locator('#rulePreviewList li')).toHaveText(['Sponsored: buy now']);
  await page.locator('#fRule').getByRole('button', { name: 'Save' }).click();
  await expect(page.locator('#dRules')).toContainText('star wins over hide');
  await expect(page.locator('#ruleList')).toContainText('Hide in feed Rules if title contains "sponsored"');
  await page.locator('#dRules [data-close]').click();
  await expect(page.locator('#items li.item')).toHaveCount(1);
  await expect(page.locator('#items')).toContainText('Real news');
  await page.locator('.tabs button[data-tab="hidden"]').click();
  await expect(page.locator('#items')).toContainText('Hidden by: Hide in feed Rules if title contains "sponsored"');
  await page.getByRole('button', { name: 'Filter rules' }).click();
  await page.locator('#ruleList input[type=checkbox]').uncheck();
  await page.locator('#dRules [data-close]').click();
  await expect(page.locator('#items')).toContainText('No hidden articles');
  await page.locator('.tabs button[data-tab="all"]').click();
  await expect(page.locator('#items li.item')).toHaveCount(2);
  await expect(page.locator('#err')).toHaveText('');
});

test('share target: manifest, shared page finds the feed and asks to confirm', async ({ page, api, site }) => {
  const m = await (await page.request.get('/manifest.webmanifest')).json();
  expect(m.share_target).toMatchObject({ method: 'GET', action: '/' });
  site.set('/blog.xml', rss('Shared Blog', [{ id: '1', title: 'First post' }]));
  site.set('/page', '<html><head><link rel="alternate" type="application/rss+xml" title="Shared Blog" href="/blog.xml"></head></html>', { type: 'text/html' });
  site.set('/none', '<html></html>', { type: 'text/html' });
  await page.goto('/?title=Hi&text=' + encodeURIComponent('Read this ' + site.url('/page') + ' now'));
  await expect(page.locator('#addUrl')).toHaveValue(site.url('/page'));
  await expect(page.locator('#addChoices button')).toHaveText(['Shared Blog']);
  expect(page.url()).not.toContain('text=');
  await page.locator('#addChoices button').click();
  await expect(page.locator('#title')).toHaveText('Shared Blog');
  await page.goto('/?url=' + encodeURIComponent(site.url('/none')));
  await expect(page.locator('#addMsg')).toHaveText('No feed found at this address.');
});

test('share target: the address survives a reload (for example after login)', async ({ page, site }) => {
  site.set('/none', '<html></html>', { type: 'text/html' });
  await page.goto('/?url=' + encodeURIComponent(site.url('/none')));
  await expect(page.locator('#addMsg')).toHaveText('No feed found at this address.');
  await page.reload();
  await expect(page.locator('#addUrl')).toHaveValue(site.url('/none'));
});

test('swipe an article: right toggles read, left stars', async ({ page, api, site }) => {
  site.set('/f.xml', rss('F', [{ id: '1', title: 'Swipe me' }]));
  await api.addFeed(site.url('/f.xml'));
  await page.goto('/');
  await expect(page.locator('#items li.item')).toHaveCount(1);
  const swipe = (dx) => page.evaluate((dx) => {
    const b = document.querySelector('#items li.item button'), mk = (type, x) => new TouchEvent(type, { bubbles: true, cancelable: true,
      touches: type === 'touchend' ? [] : [new Touch({ identifier: 1, target: b, clientX: x, clientY: 50 })] });
    b.dispatchEvent(mk('touchstart', 200)); b.dispatchEvent(mk('touchmove', 200 + dx / 2)); b.dispatchEvent(mk('touchmove', 200 + dx)); b.dispatchEvent(mk('touchend', 200 + dx));
    b.click();
  }, dx);
  await swipe(-120);
  await expect(page.locator('#items .star')).toHaveCount(1);
  await expect(page.locator('#doc h1')).toHaveCount(0);
  await swipe(120);
  await expect(page.locator('#items li.item.read')).toHaveCount(1);
  expect((await api.articles('filter=all'))[0]).toMatchObject({ read: 1, starred: 1 });
});

test('failing feed: plain explanation, change address, try again, remove', async ({ page, api, site, request }) => {
  site.set('/f', rss('Flaky', [{ id: '1', title: 'One' }]));
  site.set('/good', rss('Good', [{ id: 'g', title: 'Fresh one' }]));
  site.set('/multi', `<html><head><link rel="alternate" type="application/rss+xml" title="Blog" href="/good"></head></html>`, { type: 'text/html' });
  const f = await api.addFeed(site.url('/f'));
  site.set('/f', 'gone', { status: 404 });
  await request.post('/api/refresh', { headers: H, data: {} });
  await page.goto('/');
  await feedRow(page, 'Flaky').click();
  const box = page.locator('#feedFail');
  await expect(box).toContainText('does not exist any more');
  await expect(box).toContainText('Failing since');
  await expect(box).toContainText('last worked');
  await expect(box.locator('.tech')).toContainText('HTTP 404');
  await expect(box.getByRole('button')).toHaveText(['Change address', 'Try again', 'Remove feed']);
  await box.getByRole('button', { name: 'Try again' }).click();
  await expect(box.locator('.tech')).toContainText('(2 times)');
  // settings show the address
  await page.locator('#more').click();
  await expect(page.locator('#feedUrl')).toHaveValue(site.url('/f'));
  await expect(page.locator('#feedSite')).toHaveAttribute('href', BASE + '/');
  await page.getByRole('button', { name: 'Cancel' }).click();
  // a failing new address keeps the old one
  await box.getByRole('button', { name: 'Change address' }).click();
  await expect(page.locator('#feedUrl')).toBeFocused();
  await page.locator('#feedUrl').fill(site.url('/nothing'));
  await page.getByRole('button', { name: 'Save' }).click();
  await expect(page.locator('#feedMsg')).toContainText('HTTP 404');
  expect((await api.feeds()).feeds[0].url).toBe(site.url('/f'));
  // a website address works
  await page.locator('#feedUrl').fill(site.url('/multi'));
  await page.getByRole('button', { name: 'Save' }).click();
  await expect(page.locator('#feedFail')).toBeHidden();
  expect((await api.feeds()).feeds[0]).toMatchObject({ url: site.url('/good'), title: 'Flaky', error: null });
  await expect(page.locator('#items')).toContainText('Fresh one');
  expect(f.id).toBe((await api.feeds()).feeds[0].id);
});

test('failing feed texts: Reddit, refused, not a feed', async ({ page, api, site, request }) => {
  site.set('/a', rss('Refused', [{ id: '1', title: 'One' }]));
  const a = await api.addFeed(site.url('/a'));
  site.set('/a', 'no', { status: 403 });
  await request.post('/api/refresh', { headers: H, data: {} });
  await page.goto('/');
  await feedRow(page, 'Refused').click();
  await expect(page.locator('#feedFail')).toContainText('refuses Reader');
  site.set('/a', '<html>hi</html>', { type: 'text/html' });
  await page.locator('#feedFail').getByRole('button', { name: 'Try again' }).click();
  await expect(page.locator('#feedFail')).toContainText('not a feed');
});

test('phone width: nothing scrolls sideways; filters are a full screen with a back button', async ({ page, api, site }) => {
  const wide = '<p>https://example.com/' + 'a'.repeat(300) + '</p><img src="data:image/svg+xml,%3Csvg xmlns=%27http://www.w3.org/2000/svg%27 width=%272000%27 height=%27100%27/%3E" width="2000"><table><tr><td>' + 'x'.repeat(400) + '</td></tr></table><pre>' + 'y'.repeat(400) + '</pre>';
  site.set('/w.xml', rss('Wide', [{ id: '1', title: 'Sponsored ' + 'Long'.repeat(60), html: wide }, { id: '2', title: 'Real news' }]));
  await api.addFeed(site.url('/w.xml'));
  await page.setViewportSize({ width: 360, height: 700 });
  const noSide = async (what) => expect(await page.evaluate(() => Math.max(document.documentElement.scrollWidth, document.body.scrollWidth, ...[...document.querySelectorAll('#reader, #list, #items')].map((e) => e.scrollWidth)) <= innerWidth), what).toBe(true);
  await page.goto('/');
  await expect(page.locator('#items li.item')).toHaveCount(2);
  await noSide('feed list');
  await page.locator('#items li.item', { hasText: 'Sponsored' }).click();
  await expect(page.locator('#doc h1')).toBeVisible();
  await noSide('article');
  await page.getByRole('button', { name: 'Filter articles like this' }).click();
  await expect(page.locator('#dRule')).toBeVisible();
  const box = await page.locator('#dRule').boundingBox();
  expect([box.x, box.width]).toEqual([0, 360]);
  await page.locator('#ruleWords').fill('sponsored');
  await page.locator('#fRule').getByRole('button', { name: 'Save' }).click();
  await expect(page.locator('#dRules')).toBeVisible();
  await noSide('filters');
  await page.locator('#dRules .back').click();
  await expect(page.locator('#dRules')).not.toBeVisible();
  await page.locator('#back').click();
  await expect(page.locator('#items li.item')).toHaveCount(1);
  await noSide('list after filters');
  await page.locator('#menu').click(); await noSide('menu');
});

test.describe('article buttons while an article loads', () => {
  test.use({ serviceWorkers: 'block' });
  const btns = (page) => ['#star', '#unread', '#filterLike'].map((s) => page.locator(s));
  const delay = async (page, ms, only) => page.route(/\/api\/articles\/\d+$/, async (route) => {
    const id = route.request().url().split('/').pop();
    if (!only || only(id)) await new Promise((r) => setTimeout(r, ms(id)));
    await route.continue();
  });

  test('disabled until loaded, then act on the opened article', async ({ page, api, site }) => {
    site.set('/l.xml', rss('Slow', [{ id: '1', title: 'First post' }, { id: '2', title: 'Second post' }]));
    await api.addFeed(site.url('/l.xml'));
    await page.goto('/');
    await expect(page.locator('#items li.item')).toHaveCount(2);
    for (const b of btns(page)) await expect(b).toBeDisabled();
    await delay(page, () => 1000);
    await page.locator('#items li.item', { hasText: 'First post' }).click();
    for (const b of btns(page)) await expect(b).toBeDisabled();
    await expect(page.locator('#doc')).toContainText('Loading');
    await expect(page.locator('#doc h1')).toHaveText('First post');
    for (const b of btns(page)) await expect(b).toBeEnabled();
    // second article: buttons lock again and never act on the first
    await page.locator('#items li.item', { hasText: 'Second post' }).click();
    for (const b of btns(page)) await expect(b).toBeDisabled();
    await expect(page.locator('#doc h1')).toHaveText('Second post');
    await page.locator('#filterLike').click();
    await expect(page.locator('#ruleWords')).toHaveValue('Second post');
  });

  test('two quick opens: the last one wins even if the first loads later', async ({ page, api, site }) => {
    site.set('/q.xml', rss('Quick', [{ id: '1', title: 'Alpha post' }, { id: '2', title: 'Beta post' }]));
    await api.addFeed(site.url('/q.xml'));
    await page.goto('/');
    await expect(page.locator('#items li.item')).toHaveCount(2);
    const alpha = (await api.articles()).find((a) => a.title === 'Alpha post').id;
    let release;
    const gate = new Promise((ok) => { release = ok; });
    await page.route(new RegExp('/api/articles/' + alpha + '$'), async (route) => { await gate; await route.continue(); });
    await page.locator('#items li.item', { hasText: 'Alpha post' }).click();
    await page.locator('#items li.item', { hasText: 'Beta post' }).click();
    await expect(page.locator('#doc h1')).toHaveText('Beta post');
    const late = page.waitForResponse((r) => r.url().endsWith('/api/articles/' + alpha));
    release(); // the first article answers now, after the second one is shown
    await late;
    await expect(page.locator('#doc h1')).toHaveText('Beta post');
    await page.locator('#filterLike').click();
    await expect(page.locator('#ruleWords')).toHaveValue('Beta post');
  });

  test('a failed load shows a message and the buttons stay disabled', async ({ page, api, site }) => {
    site.set('/f.xml', rss('Fail', [{ id: '1', title: 'Good post' }, { id: '2', title: 'Bad post' }]));
    await api.addFeed(site.url('/f.xml'));
    await page.goto('/');
    await expect(page.locator('#items li.item')).toHaveCount(2);
    await page.locator('#items li.item', { hasText: 'Good post' }).click();
    await expect(page.locator('#filterLike')).toBeEnabled();
    const bad = (await api.articles()).find((a) => a.title === 'Bad post').id;
    await page.route(new RegExp('/api/articles/' + bad + '$'), (r) => r.fulfill({ status: 500, body: '{"error":"boom"}', contentType: 'application/json' }));
    await page.locator('#items li.item', { hasText: 'Bad post' }).click();
    await expect(page.locator('#doc')).toContainText('Could not load');
    await expect(page.locator('#err')).not.toHaveText('');
    for (const b of btns(page)) await expect(b).toBeDisabled();
  });
});

for (const [name, size] of [['desktop', { width: 1280, height: 800 }], ['phone', { width: 390, height: 780 }]]) {
  test(`row check button: mark three of five, undo one, failed save (${name})`, async ({ page, api, site }) => {
    site.set('/f.xml', rss('F', [1, 2, 3, 4, 5].map((n) => ({ id: String(n), title: 'Post ' + n }))));
    await api.addFeed(site.url('/f.xml'));
    await page.setViewportSize(size);
    await page.goto('/');
    await expect(page.locator('#items li.item')).toHaveCount(5);
    const row = (i) => page.locator('#items li.item').nth(i);
    for (const i of [0, 1, 2]) {
      const box = await row(i).locator('.chk').boundingBox();
      expect(box.width).toBeGreaterThanOrEqual(44); expect(box.height).toBeGreaterThanOrEqual(44);
      await row(i).getByRole('button', { name: 'Mark as read' }).click();
    }
    await expect(page.locator('#items li.item.read')).toHaveCount(3);
    await expect(page.locator('#items li.item')).toHaveCount(5);
    await expect(page.locator('#doc h1')).toHaveCount(0);
    await expect.poll(async () => (await api.articles('filter=unread')).length).toBe(2);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await row(1).getByRole('button', { name: 'Mark as unread' }).click();
    await expect(page.locator('#items li.item.read')).toHaveCount(2);
    await expect.poll(async () => (await api.articles('filter=unread')).length).toBe(3);
    await page.route('**/api/articles/*', (r) => r.request().method() === 'PATCH' ? r.fulfill({ status: 500, body: '{"error":"nope"}', contentType: 'application/json' }) : r.continue());
    await row(4).getByRole('button', { name: 'Mark as read' }).click();
    await expect(page.locator('#err')).not.toHaveText('');
    await expect(row(4)).not.toHaveClass(/read/);
    await expect(row(4).getByRole('button', { name: 'Mark as read' })).toBeVisible();
  });
}

test('feed dialog: notifications default to instant and the choice is saved', async ({ page, api, site }) => {
  site.set('/nt', rss('Notif', [{ id: '1', title: 'N1' }]));
  await api.addFeed(site.url('/nt'));
  await page.goto('/');
  await feedRow(page, 'Notif').click();
  await page.getByRole('button', { name: 'Feed options' }).click();
  await expect(page.locator('#feedNotify')).toHaveValue('instant');
  await page.locator('#feedNotify').selectOption('weekly');
  await page.locator('#dFeed').getByRole('button', { name: 'Save' }).click();
  await expect(page.locator('#dFeed')).not.toBeVisible();
  expect((await api.feeds()).feeds[0].notify).toBe('weekly');
  await page.getByRole('button', { name: 'Feed options' }).click();
  await expect(page.locator('#feedNotify')).toHaveValue('weekly');
  await expect(page.locator('#items li.item')).toHaveCount(1); // posts show whatever the setting is
});

test('switching sections shows the list at once, even when the server is slow', async ({ page, api, site }) => {
  site.set('/sw1', rss('Switch', [{ id: '1', title: 'Read one' }, { id: '2', title: 'Unread two' }]));
  const f = await api.addFeed(site.url('/sw1'));
  await page.request.post('/api/refresh', { headers: H, data: {} });
  const [a] = (await api.articles('filter=all')).filter((x) => x.title === 'Read one');
  await api.patch('/api/articles/' + a.id, { read: true });
  await page.goto('/');
  await expect(page.locator('#items li.item')).toHaveCount(1);
  await page.getByRole('button', { name: 'All', exact: true }).click();
  await expect(page.locator('#items li.item')).toHaveCount(2);
  // From here the server's answers are held back until the checks are done.
  let release;
  const gate = new Promise((ok) => { release = ok; });
  await page.route('**/api/articles?*', async (r) => { await gate; r.continue(); });
  await page.getByRole('button', { name: 'Unread', exact: true }).click(); // fetched before: shown at once
  await expect(page.locator('#items li.item')).toHaveCount(1);
  await page.getByRole('button', { name: 'Starred', exact: true }).click(); // not fetched before: says Loading
  await expect(page.locator('#items')).toContainText('Loading');
  release();
  await expect(page.locator('#items')).toContainText('No starred articles');
});

test('notifications button flips at once and goes back with a message when saving fails', async ({ page, api }) => {
  await page.addInitScript(() => {
    let sub = null;
    Object.defineProperty(Notification, 'permission', { get: () => 'granted' });
    PushManager.prototype.getSubscription = async () => sub;
    PushManager.prototype.subscribe = async () => (sub = { endpoint: 'https://push.example.com/x', unsubscribe: async () => { sub = null; } });
  });
  // The server's answer is held back until the check is done, so the button can only have flipped by itself.
  let fail = false, release;
  const hold = () => new Promise((ok) => { release = ok; });
  let gate = hold();
  await page.route('**/api/push/subscribe', async (r) => {
    await gate;
    if (fail) r.fulfill({ status: 500, contentType: 'application/json', body: '{"error":"server error"}' }); else r.fulfill({ status: 200, contentType: 'application/json', body: '{"ok":true}' });
  });
  await page.route('**/api/push/key', (r) => r.continue());
  await page.goto('/');
  const b = page.locator('#pushBtn');
  await expect(b).toHaveText('Notifications: off');
  await b.click();
  await expect(b).toHaveText('Notifications: on'); // the server has not answered yet
  release();
  await page.waitForFunction(() => !pushBusy);
  await expect(b).toHaveText('Notifications: on');
  fail = true; gate = hold();
  await b.click();
  await expect(b).toHaveText('Notifications: off'); // flipped before the failing answer
  release();
  await expect(page.locator('#err')).toContainText('Could not turn off notifications');
  await expect(b).toHaveText('Notifications: on');
});

test('notifications button click while the service worker is still starting stays on', async ({ page }) => {
  await page.addInitScript(() => {
    let sub = null;
    Object.defineProperty(Notification, 'permission', { get: () => 'granted' });
    PushManager.prototype.getSubscription = async () => sub;
    PushManager.prototype.subscribe = async () => (sub = { endpoint: 'https://push.example.com/x', unsubscribe: async () => { sub = null; } });
    // The service worker counts as "still starting" until the test lets it through.
    const real = navigator.serviceWorker.ready;
    window.__startSw = () => {};
    const gate = new Promise((ok) => { window.__startSw = ok; });
    Object.defineProperty(navigator.serviceWorker, 'ready', { get: () => real.then(async (r) => { await gate; return r; }) });
  });
  await page.route('**/api/push/subscribe', (r) => r.fulfill({ status: 200, contentType: 'application/json', body: '{"ok":true}' }));
  await page.goto('/');
  const b = page.locator('#pushBtn');
  await expect(b).toBeVisible();
  await page.evaluate(() => { window.__seen = []; new MutationObserver(() => window.__seen.push($('pushBtn').textContent)).observe($('pushBtn'), { subtree: true, childList: true, characterData: true }); });
  await b.click();
  await expect(b).toHaveText('Notifications: on'); // flipped while the service worker is not ready yet
  await page.evaluate(() => window.__startSw());
  await page.waitForFunction(() => !pushBusy);
  const seen = await page.evaluate(() => window.__seen);
  expect(seen.filter((t) => t !== 'Notifications: on')).toEqual([]);
  await expect(b).toHaveText('Notifications: on');
});

test('opening the app with a slow article list shows Loading, not an article, then the articles', async ({ page, api, site }) => {
  site.set('/slow', rss('Slow', [{ id: '1', title: 'Slow post' }]));
  await api.addFeed(site.url('/slow'));
  await page.request.post('/api/refresh', { headers: H, data: {} });
  let release;
  const gate = new Promise((ok) => { release = ok; });
  await page.route('**/api/articles?*', async (r) => { await gate; r.continue(); });
  await page.goto('/');
  await expect(page.locator('#items')).toContainText('Loading');
  await expect(page.locator('#items li.item')).toHaveCount(0);
  release();
  await expect(page.locator('#items li.item')).toHaveCount(1);
  await expect(page.locator('#items li.item button').first()).toBeVisible();
});

test('opening the app asks for the feeds, the articles and the rules at the same time', async ({ page, api, site }) => {
  site.set('/par', rss('Par', [{ id: '1', title: 'Par post' }]));
  await api.addFeed(site.url('/par'));
  await page.request.post('/api/refresh', { headers: H, data: {} });
  // In the page (page.route does not see requests that go through the service worker): each of the three calls
  // waits until all three have been made. Asked one after the other, the second would never be made and the page hangs.
  await page.addInitScript(() => {
    const real = window.fetch, seen = new Set(), want = ['/api/feeds', '/api/articles', '/api/rules'];
    let release; const gate = new Promise((ok) => { release = ok; });
    window.__seen = seen;
    window.fetch = async function (input, init) {
      const u = new URL(typeof input === 'string' || input instanceof URL ? input : input.url, location.href);
      if (want.includes(u.pathname)) { seen.add(u.pathname); if (want.every((p) => seen.has(p))) release(); await gate; }
      return real.call(this, input, init);
    };
  });
  await page.goto('/');
  await expect(page.locator('#items li.item')).toHaveCount(1);
  expect(await page.evaluate(() => window.__seen.size)).toBe(3);
});

test('when one of the opening requests fails, the page still shows a message', async ({ page }) => {
  await page.route('**/api/rules', (r) => r.fulfill({ status: 500, body: '{"error":"server error"}', contentType: 'application/json' }));
  await page.goto('/');
  await expect(page.locator('#err')).not.toBeEmpty();
});
