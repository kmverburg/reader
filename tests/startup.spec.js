// Database preparation at start: how many calls, older databases, concurrent requests. Runs the Worker module
// in Node against a fake D1 that records every call (the real Worker is covered by the other specs).
const { test, expect } = require('@playwright/test');
const { TEAM, AUD, keys, token } = require('../scripts/keys');
const { pathToFileURL } = require('url');
const path = require('path'), fs = require('fs'), os = require('os');

const VERSION_ROW = { v: '2' }; // SCHEMA_VERSION in src/worker.js
// state: { meta: version row or undefined/throws, cols: columns the feeds/articles tables lack }
function fakeDb({ version, noMeta, missing = [] }) {
  const calls = [], state = { version, noMeta, missing: new Set(missing) };
  const stmt = (q, args = []) => ({
    bind: (...a) => stmt(q, a),
    q, args,
    run: async () => { calls.push(q); return exec(q, args); },
    all: async () => { calls.push(q); return { results: allRows(q) }; },
    first: async () => { calls.push(q); return firstRow(q); },
  });
  const exec = async (q, args) => {
    const m = q.match(/^ALTER TABLE (\w+) ADD COLUMN (\w+)/);
    if (m) { if (!state.missing.has(m[2])) throw new Error('duplicate column name: ' + m[2]); state.missing.delete(m[2]); }
    if (/INSERT OR REPLACE INTO meta .*'schema'/.test(q)) { state.version = args[0]; state.noMeta = false; }
    return { meta: { changes: 0, last_row_id: 0 }, results: [] };
  };
  const allRows = (q) => {
    const all = ['first_failed', 'last_ok', 'notify', 'notified_id', 'notified_at', 'categories', 'hidden_by'];
    if (/table_info\(feeds\)/.test(q)) return ['id', 'url', ...all.filter((c) => !state.missing.has(c) || false)].map((name) => ({ name }));
    if (/table_info\('articles'\)/.test(q)) return ['id', ...all.filter((c) => !state.missing.has(c))].map((name) => ({ name }));
    return [];
  };
  const firstRow = (q) => {
    if (/FROM meta WHERE k = 'schema'/.test(q)) {
      if (state.noMeta) throw new Error('D1_ERROR: no such table: meta');
      return state.version ? { v: state.version } : null;
    }
    return null;
  };
  return { calls, state, prepare: (q) => stmt(q), batch: async (l) => { calls.push(l[0].q && l[0].q.startsWith('CREATE TABLE IF NOT EXISTS folders') ? 'SCHEMA' : 'BATCH'); return l.map(() => ({ results: [] })); } };
}

// Each test needs a Worker with a fresh start (its module state is the point), and the runner's loader caches
// modules by path, so every load gets its own copy of src/.
let copies = 0;
async function load() {
  const dir = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'worker-copy-')), 'src' + ++copies);
  fs.cpSync(path.join(__dirname, '../src'), dir, { recursive: true });
  const m = (await new Function('u', 'return import(u)')(pathToFileURL(path.join(dir, 'worker.js')).href)).default;
  return m.fetch ? m : m.default; // the runner's loader may wrap the module once more
}
const env = (DB) => ({ DB, ACCESS_TEAM_DOMAIN: TEAM, ACCESS_AUD: AUD, ACCESS_JWKS: keys().jwks });
const get = (w, e, p) => w.fetch(new Request('http://x' + p, { headers: { 'Cf-Access-Jwt-Assertion': token() } }), e);
const lines = async (fn) => {
  const out = [], real = console.info;
  console.info = (s) => { try { out.push(JSON.parse(s)); } catch {} };
  try { await fn(); } finally { console.info = real; }
  return out.filter((l) => l.event === 'request');
};
// Every call after the schema check is the request's own query.
const own = (calls) => calls.filter((q) => !/FROM meta WHERE k = 'schema'/.test(q));

test('an up-to-date database costs one extra call on the first request and none on the second', async () => {
  const DB = fakeDb({ version: VERSION_ROW.v }), w = await load(), e = env(DB);
  const first = await lines(() => get(w, e, '/api/feeds'));
  expect(DB.calls.filter((q) => /FROM meta WHERE k = 'schema'/.test(q)).length).toBe(1);
  expect(DB.calls.includes('SCHEMA')).toBe(false);
  expect(DB.calls.some((q) => /ALTER|PRAGMA|pragma|CREATE/.test(q))).toBe(false);
  const n1 = DB.calls.length, own1 = own(DB.calls).length;
  expect(n1).toBe(own1 + 1);
  const l2 = await lines(() => get(w, e, '/api/feeds'));
  expect(DB.calls.length - n1).toBe(own1); // no schema check any more
  expect(first[0].first).toBe(true);
  expect(first[0].db_calls).toBe(n1);
  expect(l2[0].first).toBe(false);
  expect(l2[0].db_calls).toBe(own1);
});

test('the request log has the timings and no addresses, text or email', async () => {
  const DB = fakeDb({ version: VERSION_ROW.v }), w = await load();
  const [l] = await lines(() => get(w, env(DB), '/api/feeds'));
  for (const k of ['access_ms', 'db_ms', 'handler_ms', 'ms']) expect(typeof l[k]).toBe('number');
  expect(JSON.stringify(l)).not.toMatch(/tester@example|http/);
});

test('an older database without a version gets all its tables and columns, and the version', async () => {
  const DB = fakeDb({ missing: ['first_failed', 'last_ok', 'notify', 'categories', 'hidden_by'] }), w = await load();
  await lines(() => get(w, env(DB), '/api/feeds'));
  expect(DB.calls.includes('SCHEMA')).toBe(true);
  for (const c of ['first_failed', 'last_ok', 'notify', 'categories', 'hidden_by']) expect(DB.calls.some((q) => q.startsWith('ALTER TABLE') && q.includes(' ' + c + ' '))).toBe(true);
  expect(DB.state.version).toBe(VERSION_ROW.v);
});

test('a database without the meta table is set up too', async () => {
  const DB = fakeDb({ noMeta: true }), w = await load();
  const [l] = await lines(() => get(w, env(DB), '/api/feeds'));
  expect(l.status).toBe(200);
  expect(DB.calls.includes('SCHEMA')).toBe(true);
  expect(DB.state.version).toBe(VERSION_ROW.v);
});

test('requests that arrive together prepare the database once, and a login failure reads nothing', async () => {
  const DB = fakeDb({ noMeta: true }), w = await load(), e = env(DB);
  const ls = await lines(() => Promise.all([get(w, e, '/api/feeds'), get(w, e, '/api/articles'), get(w, e, '/api/rules')]));
  expect(ls.map((l) => l.status)).toEqual([200, 200, 200]);
  expect(DB.calls.filter((q) => q === 'SCHEMA').length).toBe(1);
  expect(DB.state.version).toBe(VERSION_ROW.v);
  // No login header: no database work at all.
  const DB2 = fakeDb({ version: VERSION_ROW.v }), w2 = await load();
  const r = await w2.fetch(new Request('http://x/api/feeds'), env(DB2));
  expect(r.status).toBe(403);
  expect(DB2.calls.length).toBe(0);
});
