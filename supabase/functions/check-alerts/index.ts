// The alert run. pg_cron calls it every fifteen minutes on weekdays; it
// checks each person's alerts with their own Finnhub key and sends what fired.
//
// The decisions are all in logic.js (a copy of shared/logic.js, the same code
// the app runs); this file only fetches, sends and remembers. Only the cron
// job can call it: it must carry the shared secret kept in Vault.
//
// Request body (all optional, for checks by hand through the same secret):
//   {"dry": true}            decide and report, but send and save nothing
//   {"user": "<uuid>"}       one person only (with dry: even with no device)
//   {"force": true}          run even when the market is closed
//   {"now": "<ISO time>"}    pretend it is then (dry runs only)
//   {"vapid": true}          make the Web Push key pair if there is none; answer its public key
//   {"probe": ["<url>"]}     send a throwaway message to push service URLs and report how they
//                            answered: checks that Apple, Google and Mozilla accept our signature
import { createClient } from "npm:@supabase/supabase-js@2.120.0";
import * as SL from "./logic.js";
import { cachedBars, finnhub, MarketError, toBars, twelvedata } from "./market.js";
import { b64u, loadVapid, sendPush, sendToUser, vapidPublic } from "./push.js";

const CONTACT = "https://eladnizri.github.io/Trader/";
let VAPID: { jwk: JsonWebKey; sub: string } | null = null;

const db = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!, {
  auth: { persistSession: false, autoRefreshToken: false },
});

const reply = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

type Note = { kind: string; s: string; tag: string; url: string; title: string; body: string; set: Record<string, unknown> };
type Count = { fh?: number; td?: number };

/* Sends one notification to every device the person has. Delivered if at
   least one device took it; otherwise it is not remembered, and the next run
   tries again. */
async function deliver(uid: string, note: Note): Promise<boolean> {
  VAPID ||= await loadVapid(db, CONTACT);
  const r = await sendToUser(db, uid, { title: note.title, body: note.body, tag: note.tag, url: note.url }, VAPID);
  return r.sent > 0;
}

/* Runs `fn` over `items`, `n` at a time. */
async function inBatches<T, R>(items: T[], n: number, fn: (x: T) => Promise<R>): Promise<R[]> {
  const out: R[] = [];
  for (let i = 0; i < items.length; i += n) out.push(...await Promise.all(items.slice(i, i + n).map(fn)));
  return out;
}

async function cacheGet(kind: string, symbols: string[]) {
  const map: Record<string, { data: any; checked: string }> = {};
  if (!symbols.length) return map;
  const { data } = await db.from("market_cache").select("symbol, data, checked").eq("kind", kind).in("symbol", symbols);
  (data || []).forEach((r: any) => { map[r.symbol] = { data: r.data, checked: r.checked }; });
  return map;
}
async function cachePut(kind: string, symbol: string, data: unknown, checked: string) {
  await db.from("market_cache").upsert({ kind, symbol, data, checked, updated_at: new Date().toISOString() });
}

/* One person's run. Returns what it decided and what happened. */
async function runUser(uid: string, keys: { finnhub?: string; twelvedata?: string }, now: number, opt: { dry: boolean; force: boolean }) {
  const count: Count = {};
  const out = { notes: [] as Note[], sent: 0, failed: 0, skipped: "", count };
  if (!keys.finnhub) { out.skipped = "no finnhub key"; return out; }
  const fh = finnhub(keys.finnhub, count);
  try {
    if (!opt.force && !(await fh.open())) { out.skipped = "market closed"; return out; }

    const { data: row } = await db.from("user_state").select("state").eq("user_id", uid).maybeSingle();
    const state = row?.state || {};
    const { data: rows } = await db.from("alert_state").select("key, value").eq("user_id", uid);
    const memory: Record<string, unknown> = {};
    (rows || []).forEach((r: any) => { memory[r.key] = r.value; });

    // prices: every watched symbol plus SPY and QQQ, six at a time
    const syms = SL.symbolsOf(state);
    const prices: Record<string, number> = {}, pcts: Record<string, number> = {}, prev: Record<string, number | null> = {};
    const ranges: Record<string, { h: number; l: number }> = {};
    await inBatches(syms, 6, async (s) => {
      try {
        const q = await fh.quote(s);
        if (q) {
          prices[s] = q.p; prev[s] = q.pc;
          if (q.dp != null) pcts[s] = q.dp;
          if (q.h && q.l) ranges[s] = { h: q.h, l: q.l };
        }
      } catch (e) {
        if (e instanceof MarketError && e.code === "badkey") throw e;
      }
    });

    // earnings within two days, asked at most once a day per symbol (shared cache):
    // what has a line or is held, and the first 30 of the watchlist
    const today = SL.etParts(now).day;
    const to = SL.addDays(today, SL.EARNINGS_WINDOW);
    const watched = [...new Set(SL.alertsOf(state).map((a: any) => a.s)
      .concat(SL.positionsOf(state).map((p: any) => p.s), SL.watchlistOf(state).slice(0, 30)))] as string[];
    const erCache = await cacheGet("earnings", watched);
    const calendar: Record<string, unknown> = {};
    await inBatches(watched, 6, async (s) => {
      let rec = erCache[s] && erCache[s].checked >= today ? erCache[s].data : undefined;
      if (rec === undefined) {
        try {
          rec = await fh.earnings(s, today, to);
          if (!opt.dry) await cachePut("earnings", s, rec, today);
        } catch (e) {
          if (e instanceof MarketError && e.code === "badkey") throw e;
          rec = erCache[s]?.data ?? null;
        }
      }
      if (rec && rec.d >= today && rec.d <= to) calendar[s] = rec;
    });

    // daily bars for held symbols, for the trailing stop (shared cache, one credit a session)
    const bars: Record<string, unknown[]> = {};
    const held = [...new Set(SL.positionsOf(state).map((p: any) => p.s))] as string[];
    if (held.length && keys.twelvedata) {
      const want = SL.lastSession(now);
      const barCache = await cacheGet("bars", held);
      const td = twelvedata(keys.twelvedata, count);
      for (const s of held) {
        const c = barCache[s] ? { bars: barCache[s].data as any[], checked: barCache[s].checked } : null;
        try {
          const got = await cachedBars(c, want, (size: number) => td.daily(s, size));
          if (got.fresh && !opt.dry) await cachePut("bars", s, got.bars, want);
          bars[s] = toBars(got.bars);
        } catch (_e) {
          if (c) bars[s] = toBars(c.bars);   // over the quota or a bad key: the cached bars still serve
        }
      }
    }

    const res = SL.checkUser({ state, memory, prices, pcts, calendar, bars, ranges, now });
    out.notes = res.notes;
    if (opt.dry) return out;

    const delivered: Note[] = [];
    for (const n of res.notes) {
      if (await deliver(uid, n)) { delivered.push(n); out.sent++; } else out.failed++;
    }
    const next = SL.remember(memory, delivered, res.drop, res.keep);
    if (res.drop.length) await db.from("alert_state").delete().eq("user_id", uid).in("key", res.drop);
    const changed = Object.keys(next).filter((k) => JSON.stringify(next[k]) !== JSON.stringify(memory[k]));
    if (changed.length) {
      await db.from("alert_state").upsert(changed.map((key) => ({
        user_id: uid, key, value: next[key], updated_at: new Date().toISOString(),
      })));
    }
    const at = new Date(now).toISOString();
    const quotes = Object.keys(prices).map((symbol) => ({ user_id: uid, symbol, price: prices[symbol], prev_close: prev[symbol], at }));
    if (quotes.length) await db.from("quotes").upsert(quotes);
    return out;
  } catch (e) {
    out.skipped = e instanceof MarketError ? "finnhub " + e.code : "error";
    if (!(e instanceof MarketError)) console.error("check-alerts: a run failed", String((e as Error)?.message || e).slice(0, 200));
    return out;
  }
}

Deno.serve(async (req) => {
  if (req.method !== "POST") return reply(405, { error: "method" });
  const secret = req.headers.get("x-cron-secret") || "";
  const { data: allowed } = secret ? await db.rpc("cron_secret_ok", { p: secret }) : { data: false };
  if (!allowed) return reply(403, { error: "forbidden" });

  let body: any = {};
  try { body = await req.json(); } catch (_e) { body = {}; }
  if (body.vapid === true) {
    const v = await loadVapid(db, CONTACT);
    return reply(200, { publicKey: vapidPublic(v.jwk) });
  }
  if (Array.isArray(body.probe)) {
    const v = await loadVapid(db, CONTACT);
    const kp = await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"]);
    const p256dh = b64u(await crypto.subtle.exportKey("raw", kp.publicKey));
    const auth = b64u(crypto.getRandomValues(new Uint8Array(16)));
    const out = [];
    for (const endpoint of body.probe.slice(0, 5)) {
      const r = await sendPush({ endpoint: String(endpoint), p256dh, auth }, { title: "probe" }, v, { ttl: 0 });
      out.push({ host: new URL(String(endpoint)).host, status: r.status, reason: r.reason });
    }
    return reply(200, { probe: out });
  }

  const dry = body.dry === true, force = body.force === true;
  const now = dry && body.now ? Date.parse(body.now) : Date.now();
  if (!isFinite(now)) return reply(400, { error: "bad now" });

  // Outside the regular session there is nothing to check: no calls at all.
  if (!force && !SL.sessionHours(now)) return reply(200, { skipped: "outside market hours" });

  // Whose alerts: everyone with a device to send to, or the one asked for.
  let users: string[];
  if (typeof body.user === "string") users = [body.user];
  else {
    const { data } = await db.from("push_subs").select("user_id");
    users = [...new Set((data || []).map((r: any) => r.user_id as string))];
  }
  const keyMap: Record<string, Record<string, string>> = {};
  if (users.length) {
    const { data } = await db.rpc("service_market_keys");
    (data || []).forEach((r: any) => { (keyMap[r.user_id] ||= {})[r.provider] = r.key; });
  }

  const t0 = Date.now();
  const sum = { users: users.length, checked: 0, skipped: {} as Record<string, number>, notes: 0, sent: 0, failed: 0, finnhub_calls: 0, twelvedata_credits: 0 };
  const notes: unknown[] = [];
  for (const uid of users) {
    const r = await runUser(uid, keyMap[uid] || {}, now, { dry, force });
    if (r.skipped) sum.skipped[r.skipped] = (sum.skipped[r.skipped] || 0) + 1;
    else sum.checked++;
    sum.notes += r.notes.length;
    sum.sent += r.sent;
    sum.failed += r.failed;
    sum.finnhub_calls += r.count.fh || 0;
    sum.twelvedata_credits += r.count.td || 0;
    if (dry) r.notes.forEach((n) => notes.push({ kind: n.kind, tag: n.tag, url: n.url, title: n.title, body: n.body }));
  }
  // One line per run: counts only, never a key, an address or a symbol.
  console.log("check-alerts", JSON.stringify({ ...sum, dry, ms: Date.now() - t0 }));
  return reply(200, dry ? { ...sum, notes } : sum);
});
