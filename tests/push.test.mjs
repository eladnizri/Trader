/* Tests for shared/push.js: Web Push encryption and VAPID.
 *
 *   node tests/push.test.mjs [--ece /path/to/node_modules/http_ece]
 *
 * The payload is decrypted again with Node's own crypto (a separate code
 * path from the WebCrypto that encrypted it), and with --ece also with
 * http_ece, the library the web-push package itself uses. The VAPID token is
 * checked as a push service would check it.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { b64u, unb64u, encrypt, generateVapid, vapidAuth, vapidPublic, sendPush, sendToUser } from '../shared/push.js';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const argv = process.argv.slice(2);
const ECE = argv.includes('--ece') ? argv[argv.indexOf('--ece') + 1] : null;

let pass = 0, fail = 0;
function ok(cond, name, detail) {
  if (cond) { pass++; console.log('  ✓ ' + name); }
  else { fail++; console.log('  ✗ ' + name + (detail ? '\n      ' + detail : '')); }
}
const section = s => console.log('\n' + s);

/* A browser's subscription: its own key pair and auth secret. */
function browserKeys() {
  const ecdh = crypto.createECDH('prime256v1');
  ecdh.generateKeys();
  return { ecdh, p256dh: b64u(ecdh.getPublicKey()), auth: b64u(crypto.randomBytes(16)) };
}

/* RFC 8291 decryption with node:crypto, as the browser does it. */
function decrypt(body, ua) {
  const buf = Buffer.from(body);
  const salt = buf.subarray(0, 16), rs = buf.readUInt32BE(16), idlen = buf[20];
  const asPub = buf.subarray(21, 21 + idlen), ct = buf.subarray(21 + idlen);
  const shared = ua.ecdh.computeSecret(asPub);
  const uaPub = ua.ecdh.getPublicKey();
  const info = Buffer.concat([Buffer.from('WebPush: info\0'), uaPub, asPub]);
  const ikm = Buffer.from(crypto.hkdfSync('sha256', shared, unb64u(ua.auth), info, 32));
  const cek = Buffer.from(crypto.hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: aes128gcm\0'), 16));
  const nonce = Buffer.from(crypto.hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: nonce\0'), 12));
  const d = crypto.createDecipheriv('aes-128-gcm', cek, nonce);
  d.setAuthTag(ct.subarray(ct.length - 16));
  const plain = Buffer.concat([d.update(ct.subarray(0, ct.length - 16)), d.final()]);
  let end = plain.length - 1;
  while (end >= 0 && plain[end] === 0) end--;   // padding
  return { rs, delimiter: plain[end], text: plain.subarray(0, end).toString('utf8') };
}

section('payload encryption (RFC 8291, aes128gcm)');
{
  const ua = browserKeys();
  const msg = JSON.stringify({ title: 'NVDA · כניסה לסטאפ', body: 'NVDA עלתה מעל $150\nכעת $151.20', tag: 'NVDA|above|150', url: './?s=NVDA' });
  const body = await encrypt(msg, ua.p256dh, ua.auth);
  const d = decrypt(body, ua);
  ok(d.text === msg, 'Node\'s own crypto decrypts it to the same Hebrew text');
  ok(d.delimiter === 2 && d.rs === 4096, 'one final record (delimiter 2), record size 4096');
  const again = await encrypt(msg, ua.p256dh, ua.auth);
  ok(Buffer.compare(Buffer.from(body.subarray(0, 16)), Buffer.from(again.subarray(0, 16))) !== 0, 'a fresh salt and key every message');
  const other = browserKeys();
  let refused = false;
  try { decrypt(body, other); } catch (e) { refused = true; }
  ok(refused, 'another browser\'s keys cannot read it');
  ok(body.length < 4096, 'the message fits a push service\'s 4 KB limit (' + body.length + ' bytes)');

  if (ECE) {
    const ece = createRequire(import.meta.url)(ECE);
    const text = ece.decrypt(Buffer.from(body), {
      version: 'aes128gcm', privateKey: ua.ecdh, authSecret: Buffer.from(unb64u(ua.auth))
    }).toString('utf8');
    ok(text === msg, 'http_ece (the web-push library\'s own decryptor) reads it too');
  } else {
    console.log('  - http_ece: skipped (no --ece)');
  }
}

section('VAPID (RFC 8292)');
{
  const v = await generateVapid();
  ok(v.jwk.d && v.jwk.x && v.jwk.y && unb64u(v.publicKey).length === 65 && unb64u(v.publicKey)[0] === 4,
    'a P-256 key pair; the public key is the 65-byte point browsers subscribe with');
  const endpoint = 'https://web.push.apple.com/QGuQyavXutnMHQ1Kd8LuJ3e3_Fq1a';
  const now = Date.parse('2026-12-10T12:00:00Z');
  const hdr = await vapidAuth(endpoint, v.jwk, 'https://eladnizri.github.io/Trader/', now);
  const m = hdr.match(/^vapid t=([^.]+)\.([^.]+)\.([^,]+), k=(.+)$/);
  ok(!!m, 'Authorization: vapid t=<JWT>, k=<public key>');
  const head = JSON.parse(Buffer.from(unb64u(m[1])).toString());
  const claims = JSON.parse(Buffer.from(unb64u(m[2])).toString());
  ok(head.alg === 'ES256' && head.typ === 'JWT', 'ES256 JWT header');
  ok(claims.aud === 'https://web.push.apple.com', 'aud is the push service\'s origin');
  ok(claims.exp - now / 1000 <= 24 * 3600 && claims.exp > now / 1000, 'exp within 24 hours, as push services require');
  ok(/^(https:|mailto:)/.test(claims.sub), 'sub is a contact URL');
  ok(m[4] === v.publicKey && m[4] === vapidPublic(v.jwk), 'k is the same public key the app subscribes with');
  const pub = crypto.createPublicKey({ key: { kty: 'EC', crv: 'P-256', x: v.jwk.x, y: v.jwk.y }, format: 'jwk' });
  const good = crypto.verify('sha256', Buffer.from(m[1] + '.' + m[2]), { key: pub, dsaEncoding: 'ieee-p1363' }, Buffer.from(unb64u(m[3])));
  ok(good, 'the signature verifies against the public key');
  const forged = crypto.verify('sha256', Buffer.from(m[1] + '.' + m[2] + 'x'), { key: pub, dsaEncoding: 'ieee-p1363' }, Buffer.from(unb64u(m[3])));
  ok(!forged, 'and fails for anything else');
}

section('sending');
{
  const v = await generateVapid();
  const vapid = { jwk: v.jwk, sub: 'https://eladnizri.github.io/Trader/' };
  const ua = browserKeys();
  const sub = { endpoint: 'https://fcm.googleapis.com/fcm/send/abc', p256dh: ua.p256dh, auth: ua.auth };
  let seen = null;
  const fake = status => async (url, init) => { seen = { url, init }; return new Response(status === 201 ? '' : 'nope', { status }); };
  const r201 = await sendPush(sub, { title: 't', body: 'b' }, vapid, { fetchFn: fake(201) });
  ok(r201.ok && !r201.gone, '201 from the push service: delivered');
  ok(seen.init.method === 'POST' && seen.init.headers['Content-Encoding'] === 'aes128gcm' && +seen.init.headers.TTL > 0
    && /^vapid t=/.test(seen.init.headers.Authorization), 'POST with aes128gcm, a TTL and the VAPID header');
  ok(JSON.parse(decrypt(seen.init.body, ua).text).title === 't', 'the body is the encrypted message');
  const r410 = await sendPush(sub, { title: 't' }, vapid, { fetchFn: fake(410) });
  const r404 = await sendPush(sub, { title: 't' }, vapid, { fetchFn: fake(404) });
  ok(r410.gone && r404.gone && !r410.ok, '404 and 410: the subscription is gone');
  const r500 = await sendPush(sub, { title: 't' }, vapid, { fetchFn: fake(500) });
  ok(!r500.ok && !r500.gone && r500.reason === 'nope', 'anything else: a failure, with the reason');
  const rNet = await sendPush(sub, { title: 't' }, vapid, { fetchFn: async () => { throw new Error('offline'); } });
  ok(!rNet.ok && rNet.status === 0, 'a network error is a failure, not a crash');

  /* sendToUser keeps push_subs honest. */
  const calls = [];
  const rows = [
    { id: 1, endpoint: 'https://a.example/ok', p256dh: ua.p256dh, auth: ua.auth },
    { id: 2, endpoint: 'https://a.example/gone', p256dh: ua.p256dh, auth: ua.auth },
    { id: 3, endpoint: 'https://a.example/fail', p256dh: ua.p256dh, auth: ua.auth }
  ];
  const q = (table) => {
    const st = { table, op: 'select', filters: [] };
    const b = {
      select() { return b; },
      update(v) { st.op = 'update'; st.v = v; return b; },
      delete() { st.op = 'delete'; return b; },
      eq(k, v) { st.filters.push([k, v]); return b; },
      then(res) { calls.push(st); return Promise.resolve(st.op === 'select' ? { data: rows } : {}).then(res); }
    };
    return b;
  };
  const db = { from: q, rpc: (name, args) => { calls.push({ rpc: name, args }); return Promise.resolve({}); } };
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url) => new Response('', { status: url.endsWith('/ok') ? 201 : url.endsWith('/gone') ? 410 : 503 });
  const out = await sendToUser(db, 'u1', { title: 't' }, vapid);
  globalThis.fetch = realFetch;
  ok(out.devices === 3 && out.sent === 1 && out.gone === 1 && out.failed === 1, 'three devices: one took it, one is gone, one failed');
  ok(calls.some(c => c.op === 'update' && c.v.fail_count === 0 && c.filters.some(f => f[1] === 1)), 'the working device is marked as working');
  ok(calls.some(c => c.op === 'delete' && c.filters.some(f => f[1] === 2)), 'the gone device is deleted');
  ok(calls.some(c => c.rpc === 'push_sub_failed' && c.args.p_id === 3), 'the failing device counts a failure');
}

section('one source of truth');
['check-alerts', 'push-test'].forEach(fn => {
  const copy = path.join(ROOT, 'supabase/functions', fn, 'push.js');
  ok(fs.existsSync(copy) && fs.readFileSync(copy, 'utf8') === fs.readFileSync(path.join(ROOT, 'shared/push.js'), 'utf8'),
    fn + '/push.js is a byte-identical copy of shared/push.js');
});

console.log('\n' + (fail ? fail + ' failed, ' + pass + ' passed' : 'all ' + pass + ' passed'));
process.exit(fail ? 1 : 0);
