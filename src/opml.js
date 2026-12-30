// OPML import and export. Folders are outlines with children; a feed is an outline with xmlUrl.
// Only one folder level is kept: a feed lands in its closest folder.
import { attrs } from './feeds.js';

export const MAX_OPML_FEEDS = 500;

// -> [{ url, title, folder }] (folder is a name or '')
export function parseOpml(xml) {
  const out = [], stack = [];
  for (const m of xml.matchAll(/<outline\b([^>]*?)(\/?)>|<\/outline\s*>/gi)) {
    if (m[0][1] === '/') { stack.pop(); continue; }
    const a = attrs(m[1]);
    const name = (a.title || a.text || '').trim();
    if (a.xmlurl) {
      if (/^https?:\/\//i.test(a.xmlurl.trim())) out.push({ url: a.xmlurl.trim(), title: name, folder: [...stack].reverse().find(Boolean) || '' });
      if (!m[2]) stack.push('');
    } else if (!m[2]) stack.push(name);
  }
  return out;
}

const x = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

export function buildOpml(folders, feeds) {
  const line = (f, ind) => `${ind}<outline type="rss" text="${x(f.title)}" title="${x(f.title)}" xmlUrl="${x(f.url)}"${f.site_url ? ` htmlUrl="${x(f.site_url)}"` : ''}/>`;
  const body = [];
  for (const fo of folders) {
    body.push(`    <outline text="${x(fo.name)}" title="${x(fo.name)}">`);
    for (const f of feeds.filter((f) => f.folder_id === fo.id)) body.push(line(f, '      '));
    body.push('    </outline>');
  }
  for (const f of feeds.filter((f) => !f.folder_id || !folders.some((fo) => fo.id === f.folder_id))) body.push(line(f, '    '));
  return `<?xml version="1.0" encoding="UTF-8"?>\n<opml version="2.0">\n  <head><title>reader</title></head>\n  <body>\n${body.join('\n')}\n  </body>\n</opml>\n`;
}
