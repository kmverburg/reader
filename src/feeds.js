// Feeds: tolerant parsers for RSS 2.0, Atom and JSON Feed (Workers have no DOM), discovery, capped downloads
// and the strict cleaning of article HTML. Errors meant for the user are FeedError (safe to show and to log:
// they never contain the feed address).
export const MAX_FEED_BYTES = 2_000_000;
export const MAX_PER_FEED = 50; // newest items taken from one download
const FETCH_MS = 8000;
const UA = 'reader/1 (personal feed reader)';

export class FeedError extends Error {}

const ENT = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };
export const decode = (s) => s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e) => {
  if (e[0] !== '#') return ENT[e.toLowerCase()] ?? m;
  const n = e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
  try { return n < 32 && n !== 10 && n !== 9 ? '' : String.fromCodePoint(n); } catch { return ''; }
});
const CDATA = /^\s*<!\[CDATA\[([\s\S]*?)\]\]>\s*$/;
const txt = (s) => { if (s == null) return ''; const m = s.match(CDATA); return (m ? m[1] : decode(s)).trim(); };

export const attrs = (s) => {
  const o = {};
  for (const m of s.matchAll(/([\w:.-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g)) o[m[1].toLowerCase()] = decode(m[2] ?? m[3]);
  return o;
};
const reCache = new Map();
const tagRe = (name, g) => {
  const k = name + g;
  if (!reCache.has(k)) {
    const n = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    reCache.set(k, new RegExp(`<${n}(\\s[^>]*?)?(?:/>|>([\\s\\S]*?)</${n}\\s*>)`, g ? 'gi' : 'i'));
  }
  const re = reCache.get(k); re.lastIndex = 0; return re;
};
const tag = (xml, name) => { const m = tagRe(name, false).exec(xml); return m ? { attrs: attrs(m[1] || ''), body: m[2] } : null; };
const allTags = (xml, name) => [...xml.matchAll(tagRe(name, true))].map((m) => ({ attrs: attrs(m[1] || ''), body: m[2] }));
const text = (xml, ...names) => { for (const n of names) { const t = tag(xml, n); if (t && t.body != null && txt(t.body)) return txt(t.body); } return ''; };
const date = (s) => { const d = s ? Date.parse(s) : NaN; return Number.isNaN(d) ? null : d; };
const strip = (s) => decode(String(s || '').replace(/<[^>]*>/g, ' ')).replace(/\s+/g, ' ').trim();
const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

function parseJsonFeed(t) {
  let f;
  try { f = JSON.parse(t); } catch { throw new FeedError('not a feed'); }
  if (!f || typeof f !== 'object' || !/jsonfeed\.org/.test(String(f.version)) || !Array.isArray(f.items)) throw new FeedError('not a feed');
  const items = f.items.slice(0, MAX_PER_FEED).map((i) => {
    const link = typeof i.url === 'string' ? i.url : (typeof i.external_url === 'string' ? i.external_url : '');
    let html = typeof i.content_html === 'string' ? i.content_html
      : typeof i.content_text === 'string' ? '<p>' + esc(i.content_text).replace(/\n/g, '<br>') + '</p>'
        : typeof i.summary === 'string' ? '<p>' + esc(i.summary) + '</p>' : '';
    if (typeof i.image === 'string' && !/<img/i.test(html)) html = `<img src="${esc(i.image)}">` + html;
    const a = (i.authors && i.authors[0]) || i.author || {};
    return { guid: String(i.id ?? link ?? ''), title: strip(i.title), link, author: strip(a.name), published: date(i.date_published || i.date_modified), html,
      categories: (Array.isArray(i.tags) ? i.tags : []).filter((t) => typeof t === 'string').map(strip) };
  });
  return { title: strip(f.title), site: typeof f.home_page_url === 'string' ? f.home_page_url : '', items };
}

export function parseFeed(input) {
  const t = input.replace(/^﻿/, '').trimStart();
  if (t[0] === '{') return parseJsonFeed(t);
  const top = t.slice(0, 4000);
  if (!/<(rss|feed|rdf:RDF)[\s>]/i.test(top) || /<html[\s>]/i.test(top.slice(0, 1500))) throw new FeedError('not a feed');
  const atom = /<feed[\s>]/i.test(top);
  const itemRe = atom ? /<entry[\s>][\s\S]*?<\/entry\s*>/gi : /<item[\s>][\s\S]*?<\/item\s*>/gi;
  const blocks = []; let first = -1;
  for (const m of t.matchAll(itemRe)) { if (first < 0) first = m.index; if (blocks.length >= MAX_PER_FEED) break; blocks.push(m[0]); }
  const head = first < 0 ? t : t.slice(0, first);
  let site = '';
  if (atom) { const l = allTags(head, 'link').find((x) => !x.attrs.rel || x.attrs.rel === 'alternate'); site = l ? l.attrs.href || '' : ''; }
  else site = text(head, 'link');
  const items = blocks.map((b) => {
    let link, author, html, published, guid, categories;
    if (atom) {
      const l = allTags(b, 'link').find((x) => !x.attrs.rel || x.attrs.rel === 'alternate');
      link = l ? l.attrs.href || '' : '';
      guid = text(b, 'id') || link;
      const a = tag(b, 'author'); author = a && a.body ? text(a.body, 'name') : '';
      const c = tag(b, 'content') || tag(b, 'summary');
      html = c && c.body != null ? (c.attrs.type === 'xhtml' ? c.body : txt(c.body)) : '';
      published = date(text(b, 'published', 'updated'));
      categories = allTags(b, 'category').map((c) => c.attrs.label || c.attrs.term || '');
    } else {
      link = text(b, 'link');
      guid = text(b, 'guid') || link;
      author = text(b, 'dc:creator', 'author');
      html = text(b, 'content:encoded', 'description');
      published = date(text(b, 'pubDate', 'dc:date'));
      categories = allTags(b, 'category').map((c) => (c.body == null ? '' : txt(c.body)));
    }
    if (!/<img/i.test(html)) { // a picture that only comes as an enclosure or media tag
      const m = [...allTags(b, 'media:content'), ...allTags(b, 'media:thumbnail'), ...allTags(b, 'enclosure')]
        .find((x) => x.attrs.url && (/^image\//.test(x.attrs.type || '') || x.attrs.medium === 'image' || /\.(jpe?g|png|gif|webp)(\?|$)/i.test(x.attrs.url)));
      if (m) html = `<img src="${esc(m.attrs.url)}">` + html;
    }
    return { guid: guid || text(b, 'title'), title: strip(text(b, 'title')), link, author: strip(author), published, html, categories: categories.map(strip).filter(Boolean) };
  });
  if (first < 0 && !/<channel[\s>]|<feed[\s>]|<rdf:RDF/i.test(top)) throw new FeedError('not a feed');
  return { title: strip(text(head, 'title')), site, items };
}

// Plain text of (already cleaned) HTML, for search and the excerpt.
export const plain = (html) => strip(html).slice(0, 5000);

// ---- Article HTML cleaning: a strict list of tags and attributes. Everything else is dropped; scripts, styles,
// frames, forms, svg and the like are removed with their content, unknown tags keep only their text.
const TAGS = new Set('a abbr b blockquote br caption code dd del div dl dt em figcaption figure h1 h2 h3 h4 h5 h6 hr i img ins kbd li ol p pre q s small span strong sub sup table tbody td tfoot th thead tr u ul'.split(' '));
const DROP = new Set('script style iframe object embed noscript template svg math form head title textarea select button input audio video canvas applet frame frameset link meta base noframes xmp plaintext'.split(' '));
const KEEP = { a: ['href', 'title'], img: ['src', 'alt', 'title', 'width', 'height'], td: ['colspan', 'rowspan'], th: ['colspan', 'rowspan'], ol: ['start'], abbr: ['title'], q: [] };
const safeUrl = (v, base, mail) => {
  try {
    const u = new URL(String(v).replace(/[\u0000-\u001f\u007f\s]+/g, ''), base || undefined);
    if (u.protocol === 'https:' || u.protocol === 'http:' || (mail && u.protocol === 'mailto:')) return u.href;
  } catch {}
  return null;
};

export async function cleanHtml(html, base) {
  if (!html) return '';
  const rw = new HTMLRewriter()
    .onDocument({ comments: (c) => c.remove(), doctype: (d) => d.remove() })
    .on('*', {
      element(el) {
        const name = el.tagName.toLowerCase();
        if (DROP.has(name)) return el.remove();
        if (!TAGS.has(name)) return el.removeAndKeepContent();
        const ok = KEEP[name] || [];
        for (const [a, v] of [...el.attributes]) {
          const n = a.toLowerCase();
          if (!ok.includes(n)) { el.removeAttribute(a); continue; }
          if (n === 'href' || n === 'src') {
            let u = safeUrl(v, base, n === 'href');
            if (u && n === 'src') u = u.replace(/^http:/, 'https:');
            if (u) el.setAttribute(a, u); else el.removeAttribute(a);
          } else if ((n === 'width' || n === 'height' || n === 'colspan' || n === 'rowspan' || n === 'start') && !/^\d{1,4}$/.test(v)) el.removeAttribute(a);
        }
        if (name === 'a') { el.setAttribute('target', '_blank'); el.setAttribute('rel', 'noopener noreferrer nofollow'); }
        if (name === 'img') { el.setAttribute('loading', 'lazy'); el.setAttribute('referrerpolicy', 'no-referrer'); }
      },
    });
  return (await rw.transform(new Response(html.slice(0, 150_000))).text()).trim();
}

// ---- Downloads: http(s) only, limited time and size.
export const normalizeUrl = (input) => {
  let s = String(input || '').trim();
  if (!s || s.length > 2000) throw new FeedError('enter a web address');
  if (!/^[a-z][a-z0-9+.-]*:/i.test(s)) s = 'https://' + s.replace(/^\/+/, '');
  let u;
  try { u = new URL(s); } catch { throw new FeedError('that is not a valid address'); }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new FeedError('only http and https addresses can be added');
  if (u.username || u.password) throw new FeedError('addresses with a login are not supported');
  u.hash = '';
  return u.href;
};

export async function download(url, { headers = {}, max = MAX_FEED_BYTES } = {}) {
  normalizeUrl(url);
  let res;
  try {
    res = await fetch(url, { headers: { 'User-Agent': UA, Accept: 'application/rss+xml, application/atom+xml, application/feed+json, application/xml, text/xml, text/html;q=0.8, */*;q=0.5', ...headers }, redirect: 'follow', signal: AbortSignal.timeout(FETCH_MS) });
  } catch (e) { throw new FeedError(e && e.name === 'TimeoutError' ? 'timed out' : 'could not connect'); }
  if (res.status === 304) return { url: res.url || url, text: null, res };
  if (!res.ok) { res.body && res.body.cancel().catch(() => {}); throw new FeedError('HTTP ' + res.status); }
  let charset = 'utf-8';
  const cs = (res.headers.get('content-type') || '').match(/charset=["']?([\w-]+)/i);
  if (cs) { try { new TextDecoder(cs[1]); charset = cs[1]; } catch {} }
  const dec = new TextDecoder(charset);
  // A download is read up to `max` bytes, and stops sooner once there are enough articles (little processor time).
  // What is cut off is dropped by the parser (only complete items count); see usable() for when that is acceptable.
  let out = '', size = 0, items = 0, cutOff = false;
  try {
    const rd = res.body.getReader();
    for (;;) {
      const { done, value } = await rd.read();
      if (done) break;
      size += value.length;
      const part = dec.decode(value, { stream: true });
      out += part;
      if (size > max) { cutOff = true; rd.cancel().catch(() => {}); break; }
      items += (part.match(/<\/(?:item|entry)\s*>/gi) || []).length;
      if (items >= MAX_PER_FEED && /^\s*<(?:\?xml|rss|feed|rdf:RDF)/i.test(out.slice(0, 300))) { cutOff = true; rd.cancel().catch(() => {}); break; }
    }
    if (!cutOff) out += dec.decode();
  } catch (e) {
    if (e instanceof FeedError) throw e;
    throw new FeedError(e && e.name === 'TimeoutError' ? 'timed out' : 'download failed');
  }
  if (cutOff && size > max && !usable(out)) throw new FeedError('too large');
  return { url: res.url || url, text: out, res };
}

// A download that hit the size limit is only used if its start is a feed with complete articles (RSS, Atom) or a web
// page (for finding the feeds it announces). A JSON Feed that is cut off can't be parsed, so it stays "too large".
const usable = (t) => {
  const top = t.replace(/^\uFEFF/, '').trimStart().slice(0, 4000);
  if (/<(rss|feed|rdf:RDF)[\s>]/i.test(top)) return /<\/(item|entry)\s*>/i.test(t);
  return /<html[\s>]|<!doctype html/i.test(top.slice(0, 1500));
};

// Finds the feeds for an address: the address itself if it is a feed, else the feeds the page announces,
// else a few usual paths. Returns [{url, title}].
export async function discover(input) {
  const start = normalizeUrl(input);
  const { url, text: body } = await download(start, { max: 1_500_000 });
  try { return [{ url, title: parseFeed(body).title }]; } catch {}
  const base = url, found = [], seen = new Set();
  for (const m of body.matchAll(/<link\b[^>]*>/gi)) {
    const a = attrs(m[0]);
    if (!/\balternate\b/i.test(a.rel || '') || !a.href) continue;
    const type = (a.type || '').toLowerCase().split(';')[0].trim();
    if (!(/^application\/(rss\+xml|atom\+xml|feed\+json)$/.test(type) || (/^(application|text)\/xml$/.test(type) && /feed|rss|atom/i.test(a.href)))) continue;
    let u; try { u = normalizeUrl(new URL(a.href, base).href); } catch { continue; }
    if (!seen.has(u)) { seen.add(u); found.push({ url: u, title: strip(a.title) }); }
  }
  if (found.length) return found;
  const origin = new URL(base).origin;
  const tries = await Promise.allSettled(['/feed', '/rss', '/atom.xml', '/feed.xml', '/rss.xml', '/index.xml'].map(async (p) => {
    const r = await download(origin + p, { max: 600_000 });
    return { url: r.url, title: parseFeed(r.text).title };
  }));
  for (const t of tries) if (t.status === 'fulfilled' && !seen.has(t.value.url)) { seen.add(t.value.url); found.push(t.value); }
  return found;
}
