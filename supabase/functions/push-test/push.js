/* Web Push, sent from the server: payload encryption (RFC 8291, aes128gcm)
 * and VAPID (RFC 8292), on WebCrypto alone so it runs unchanged in Deno
 * (the Edge Functions) and in Node (tests/push.test.mjs).
 *
 * Server-only: the app never loads this file. scripts/stamp_assets.py copies
 * it into each function that sends (check-alerts, push-test).
 *
 * The VAPID private key never leaves Supabase: it is generated inside an
 * Edge Function (generateVapid), kept in Vault, and read back only by the
 * service role. The app holds the public key.
 */

const te = new TextEncoder();

export function b64u(bytes) {
  let s = '';
  new Uint8Array(bytes).forEach(b => { s += String.fromCharCode(b); });
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
export function unb64u(str) {
  const s = String(str).replace(/-/g, '+').replace(/_/g, '/');
  const bin = atob(s + '='.repeat((4 - s.length % 4) % 4));
  return Uint8Array.from(bin, c => c.charCodeAt(0));
}
function concat(...parts) {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let i = 0;
  parts.forEach(p => { out.set(p, i); i += p.length; });
  return out;
}

async function hkdf(salt, ikm, info, bytes) {
  const key = await crypto.subtle.importKey('raw', ikm, 'HKDF', false, ['deriveBits']);
  return new Uint8Array(await crypto.subtle.deriveBits({ name: 'HKDF', hash: 'SHA-256', salt, info }, key, bytes * 8));
}

/* ---- VAPID keys ----------------------------------------------------------
   Kept as the private JWK (it carries x and y, so the public key follows). */
export async function generateVapid() {
  const kp = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
  const jwk = await crypto.subtle.exportKey('jwk', kp.privateKey);
  return { jwk: { kty: 'EC', crv: 'P-256', x: jwk.x, y: jwk.y, d: jwk.d }, publicKey: vapidPublic(jwk) };
}
/* The application server key the browser subscribes with: 0x04 || x || y. */
export const vapidPublic = jwk => b64u(concat(new Uint8Array([4]), unb64u(jwk.x), unb64u(jwk.y)));

/* Authorization header for one push service. `sub` is a contact URL or
   mailto: the push service may use if something goes wrong. */
export async function vapidAuth(endpoint, jwk, sub, now = Date.now()) {
  const key = await crypto.subtle.importKey('jwk', { ...jwk, key_ops: ['sign'], ext: true },
    { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign']);
  const head = b64u(te.encode(JSON.stringify({ typ: 'JWT', alg: 'ES256' })));
  const body = b64u(te.encode(JSON.stringify({
    aud: new URL(endpoint).origin,
    exp: Math.floor(now / 1000) + 12 * 3600,
    sub
  })));
  const sig = await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, key, te.encode(head + '.' + body));
  return 'vapid t=' + head + '.' + body + '.' + b64u(sig) + ', k=' + vapidPublic(jwk);
}

/* ---- the payload ---------------------------------------------------------
   One aes128gcm record. `salt` and `asKeys` are for the tests only. */
export async function encrypt(plain, p256dh, auth, { salt, asKeys } = {}) {
  const ua = unb64u(p256dh), secret = unb64u(auth);
  const as = asKeys || await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
  const asPub = new Uint8Array(await crypto.subtle.exportKey('raw', as.publicKey));
  const uaKey = await crypto.subtle.importKey('raw', ua, { name: 'ECDH', namedCurve: 'P-256' }, false, []);
  const shared = new Uint8Array(await crypto.subtle.deriveBits({ name: 'ECDH', public: uaKey }, as.privateKey, 256));
  const ikm = await hkdf(secret, shared, concat(te.encode('WebPush: info\0'), ua, asPub), 32);
  const s = salt || crypto.getRandomValues(new Uint8Array(16));
  const cek = await hkdf(s, ikm, te.encode('Content-Encoding: aes128gcm\0'), 16);
  const nonce = await hkdf(s, ikm, te.encode('Content-Encoding: nonce\0'), 12);
  const key = await crypto.subtle.importKey('raw', cek, 'AES-GCM', false, ['encrypt']);
  const data = concat(typeof plain === 'string' ? te.encode(plain) : plain, new Uint8Array([2]));
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv: nonce }, key, data));
  const rs = new Uint8Array([0, 0, 16, 0]);   // record size 4096
  return concat(s, rs, new Uint8Array([asPub.length]), asPub, ct);
}

/* Sends one message to one subscription ({endpoint, p256dh, auth}).
   Resolves {ok, status, gone, reason}: `gone` means the subscription no
   longer exists (404 or 410) and should be forgotten. */
export async function sendPush(sub, message, vapid, { ttl = 12 * 3600, urgency = 'high', fetchFn = fetch } = {}) {
  try {
    const body = await encrypt(JSON.stringify(message), sub.p256dh, sub.auth);
    const r = await fetchFn(sub.endpoint, {
      method: 'POST',
      headers: {
        'Authorization': await vapidAuth(sub.endpoint, vapid.jwk, vapid.sub),
        'Content-Encoding': 'aes128gcm',
        'Content-Type': 'application/octet-stream',
        'TTL': String(ttl),
        'Urgency': urgency
      },
      body
    });
    let reason = '';
    if (!r.ok) { try { reason = (await r.text()).slice(0, 200); } catch (_e) { reason = ''; } }
    return { ok: r.status >= 200 && r.status < 300, status: r.status, gone: r.status === 404 || r.status === 410, reason };
  } catch (e) {
    return { ok: false, status: 0, gone: false, reason: String((e && e.message) || e).slice(0, 200) };
  }
}

/* Sends one message to every device a person has (or only `endpoint`),
   and keeps push_subs honest: a device that is gone is deleted, one that
   failed counts a failure, one that took it is marked as working. */
export async function sendToUser(db, uid, message, vapid, endpoint) {
  let q = db.from('push_subs').select('id, endpoint, p256dh, auth').eq('user_id', uid);
  if (endpoint) q = q.eq('endpoint', endpoint);
  const { data: subs } = await q;
  const out = { devices: (subs || []).length, sent: 0, failed: 0, gone: 0, results: [] };
  for (const s of subs || []) {
    const r = await sendPush(s, message, vapid);
    out.results.push({ id: s.id, status: r.status, ok: r.ok, gone: r.gone, reason: r.reason });
    if (r.ok) {
      out.sent++;
      await db.from('push_subs').update({ last_ok_at: new Date().toISOString(), fail_count: 0 }).eq('id', s.id);
    } else if (r.gone) {
      out.gone++;
      await db.from('push_subs').delete().eq('id', s.id);
    } else {
      out.failed++;
      await db.rpc('push_sub_failed', { p_id: s.id });
    }
  }
  return out;
}

/* The VAPID key pair from Vault, made on first use. Service role only. */
export async function loadVapid(db, sub) {
  const { data } = await db.rpc('service_vapid');
  if (data) return { jwk: JSON.parse(data), sub };
  const made = await generateVapid();
  await db.rpc('service_set_vapid', { p_jwk: JSON.stringify(made.jwk), p_public: made.publicKey });
  const { data: again } = await db.rpc('service_vapid');   // whichever run stored first wins
  return { jwk: JSON.parse(again), sub };
}
