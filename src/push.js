// Web Push without a payload: the Worker signs a VAPID token and POSTs an empty message to the browser's push
// service; the service worker then asks /api/push/latest what to show. No encryption is needed and no secret is
// stored in the repo or in CI: the VAPID key pair is made on first use and kept in D1 (table meta).
const b64u = (buf) => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const te = new TextEncoder();
const SUBJECT = 'https://reader.kmverburg.nl'; // the contact URL of the VAPID token (no personal data)

export async function vapidKeys(D) {
  let row = await D.prepare("SELECT v FROM meta WHERE k = 'vapid'").first();
  if (!row) {
    const kp = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign']);
    const v = JSON.stringify({ priv: await crypto.subtle.exportKey('jwk', kp.privateKey), pub: b64u(await crypto.subtle.exportKey('raw', kp.publicKey)) });
    await D.prepare("INSERT OR IGNORE INTO meta (k, v) VALUES ('vapid', ?)").bind(v).run(); // a concurrent request may have won
    row = await D.prepare("SELECT v FROM meta WHERE k = 'vapid'").first();
  }
  return JSON.parse(row.v);
}

// Only https push services (plain http only for a local test server).
export function checkEndpoint(s) {
  let u;
  try { u = new URL(s); } catch { return null; }
  const local = u.protocol === 'http:' && (u.hostname === '127.0.0.1' || u.hostname === 'localhost');
  return (u.protocol === 'https:' || local) && s.length <= 1000 ? u.href : null;
}

// Sends one empty push. Returns 'ok', 'gone' (the subscription is dead) or 'fail'.
export async function sendPush(keys, endpoint) {
  const key = await crypto.subtle.importKey('jwk', keys.priv, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign']);
  const head = b64u(te.encode(JSON.stringify({ typ: 'JWT', alg: 'ES256' })));
  const claims = b64u(te.encode(JSON.stringify({ aud: new URL(endpoint).origin, exp: Math.floor(Date.now() / 1000) + 12 * 3600, sub: SUBJECT })));
  const sig = await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, key, te.encode(head + '.' + claims));
  try {
    const r = await fetch(endpoint, { method: 'POST', headers: { Authorization: `vapid t=${head}.${claims}.${b64u(sig)}, k=${keys.pub}`, TTL: '86400', Urgency: 'normal', 'Content-Length': '0' } });
    return r.ok ? 'ok' : r.status === 404 || r.status === 410 ? 'gone' : 'fail';
  } catch { return 'fail'; }
}
