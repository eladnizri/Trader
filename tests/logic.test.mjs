/* Unit and parity tests for shared/logic.js.
 *
 *   node tests/logic.test.mjs [--old /path/to/old/Stocksapp]
 *
 * tests/parity.json holds what the personal app's check_alerts.py answered
 * (tests/make_parity.py writes it). Every case here must match it exactly:
 * the 33 trailing-stop cases, the earnings advice, and six whole alert runs,
 * notification wording and remembered keys included. With --old, the same
 * 33 cases are also run through the personal app's own trailFor() from its
 * app.js, so the client side is held to the same answers.
 */
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import * as SL from '../shared/logic.js';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const P = JSON.parse(fs.readFileSync(path.join(ROOT, 'tests/parity.json'), 'utf8'));
const argv = process.argv.slice(2);
const OLD = argv.includes('--old') ? argv[argv.indexOf('--old') + 1] : null;

let pass = 0, fail = 0;
function ok(cond, name, detail) {
  if (cond) { pass++; console.log('  ✓ ' + name); }
  else { fail++; console.log('  ✗ ' + name + (detail ? '\n      ' + detail : '')); }
}
const section = s => console.log('\n' + s);
const near = (a, b) => Math.abs(a - b) < 1e-6;
const toBars = rows => rows.map(b => ({ time: b[0], open: b[1], high: b[2], low: b[3], close: b[4] }));

/* ---- the 33 trailing-stop cases ---------------------------------------- */
section('trail_for parity (33 cases)');
let gaps = 0;
P.trail.forEach(c => {
  const got = SL.trailFor(c.pos, c.price, toBars(c.bars))[0] || null;
  const w = c.want;
  const same = !w ? !got
    : !!got && near(got.p, w.p) && SL.TRAIL_TEXT[got.k] === w.label
      && near((c.price - c.pos.entry) / SL.riskPS(c.pos), w.r);
  if (!same) { gaps++; console.log('    gap: ' + c.name + ' want ' + JSON.stringify(w) + ' got ' + JSON.stringify(got)); }
});
ok(P.trail.length === 33 && gaps === 0, P.trail.length + ' cases, ' + gaps + ' gaps against check_alerts.py');
ok(P.trail.filter(c => c.want).length >= 15, 'most cases make a suggestion, so the comparison is not vacuous');

if (OLD) {
  /* The personal app's own trailFor(), lifted out of its app.js. */
  const src = fs.readFileSync(path.join(OLD, 'app.js'), 'utf8');
  const fn = name => {
    const i = src.indexOf('function ' + name + '(');
    if (i < 0) throw new Error('no ' + name + ' in the old app.js');
    return src.slice(i, src.indexOf('\n}\n', i) + 2);
  };
  const line = re => (src.match(re) || [''])[0];
  const ctx = { BARS: [], PRICE: null };
  vm.createContext(ctx);
  vm.runInContext([
    line(/^const r2 = .*$/m), line(/^const riskPS = .*$/m),
    fn('atr'), fn('pivots'), fn('firstIdx'), fn('trailFor'),
    'function barsOf() { return BARS; } function priceOf() { return PRICE; }'
  ].join('\n'), ctx);
  let oldGaps = 0;
  P.trail.forEach(c => {
    ctx.BARS = toBars(c.bars); ctx.PRICE = c.price;
    const a = vm.runInContext('trailFor(' + JSON.stringify(c.pos) + ')', ctx)[0] || null;
    const b = SL.trailFor(c.pos, c.price, toBars(c.bars))[0] || null;
    if (!(a ? b && near(a.p, b.p) && a.k === b.k : !b)) {
      oldGaps++;
      console.log('    gap: ' + c.name + ' old ' + JSON.stringify(a) + ' new ' + JSON.stringify(b));
    }
  });
  ok(oldGaps === 0, '33 cases, ' + oldGaps + ' gaps against the personal app\'s trailFor()');
}

/* ---- earnings advice ---------------------------------------------------- */
section('earnings advice');
P.advice.forEach(c => {
  const got = SL.earningsAdvice(c.pos, c.price);
  ok(got === c.want, JSON.stringify(c.pos) + ' at ' + c.price, 'want "' + c.want + '"\n      got  "' + got + '"');
});

/* ---- whole runs --------------------------------------------------------- */
section('alert runs against check_alerts.py');
const bars = {};
Object.keys(P.bars).forEach(s => { bars[s] = toBars(P.bars[s]); });
const normKey = k => k.replace(/\|(\d+)\.0$/, '|$1');   // Python wrote 150.0 where JS writes 150
let memory = {};
const counts = [];
P.runs.forEach(r => {
  const res = SL.checkUser({ state: r.state, memory, prices: r.prices, pcts: r.pcts, calendar: r.calendar, bars, now: Date.parse(r.now) });
  const got = res.notes.map(n => n.title + '\n' + n.body);
  const want = r.sent.map(n => n.title + '\n' + n.body);
  const diff = got.length !== want.length ? 'count ' + got.length + ' vs ' + want.length
    : got.map((g, i) => g === want[i] ? '' : 'want ' + JSON.stringify(want[i]) + '\n      got  ' + JSON.stringify(g)).filter(Boolean)[0];
  ok(!diff, r.name + ': ' + want.length + ' notification(s), word for word', diff);
  memory = SL.remember(memory, res.notes, res.drop);
  // fires|, seen| and obs| are this engine's own (the daily cap and touches);
  // the old engine had none, so they are left out of the comparison.
  const keys = Object.keys(memory).filter(k => !/^(fires|seen|obs)\|/.test(k)).sort();
  const wantKeys = r.keys.map(normKey).sort();
  ok(JSON.stringify(keys) === JSON.stringify(wantKeys), r.name + ': the same memory afterwards',
    'want ' + wantKeys.join(', ') + '\n      got  ' + keys.join(', '));
  res.notes.forEach(n => {
    if (!n.tag || !n.url || !/^\.\/(\?s=[A-Z.-]+)?$/.test(n.url)) ok(false, r.name + ': every notification has a tag and a chart link', JSON.stringify(n));
  });
  counts.push(res.notes.length);
});
ok(counts[0] > 0 && counts[1] === 0, 'simulated: the first run sends ' + counts[0] + ', the same run again sends 0');

/* A notification that could not be delivered is tried again next run. */
{
  const r = P.runs[0];
  const first = SL.checkUser({ state: r.state, memory: {}, prices: r.prices, pcts: r.pcts, calendar: r.calendar, bars, now: Date.parse(r.now) });
  const kept = first.notes.slice(1);   // the first one failed to send
  const mem = SL.remember({}, kept, first.drop);
  const again = SL.checkUser({ state: r.state, memory: mem, prices: r.prices, pcts: r.pcts, calendar: r.calendar, bars, now: Date.parse(r.now) + 15 * 60e3 });
  ok(again.notes.length === 1 && again.notes[0].tag === first.notes[0].tag, 'an undelivered notification is tried again, and only it');
}

/* ---- touches, the daily cap, bundling, watchlist reports ------------------ */
section('touches between runs, and no flood');
{
  // Monday 2026-12-14, New York 11:00, 11:15 ... (18:00 in Israel: no daily report)
  const t = m => Date.parse('2026-12-14T16:00:00Z') + m * 60e3;
  const st = { alerts: [{ id: 1, s: 'NVDA', p: 126, d: 'below' }] };
  const run = (mem, m, price, l, h, extra = {}) => SL.checkUser({ state: extra.state || st, memory: mem, prices: { NVDA: price, ...(extra.prices || {}) },
    ranges: { NVDA: { l, h }, ...(extra.ranges || {}) }, calendar: extra.calendar || {}, now: t(m) });
  const step = (mem, res, deliver = true) => SL.remember(mem, deliver ? res.notes : [], res.drop, res.keep);

  // First sight: the low of 125 was made before the line existed. Silent.
  let mem = {};
  let r = run(mem, 0, 127, 125, 128);
  ok(r.notes.length === 0, 'a line drawn after a dip is not told about the dip');
  mem = step(mem, r);
  ok(mem['seen|NVDA|below|126'] && mem['obs|NVDA'].lo === 125, 'the run remembers the line and the day\'s low it saw');
  // Next run: price back above, no new low. Silent.
  r = run(mem, 15, 127.2, 125, 128);
  ok(r.notes.length === 0, 'no new low since the last run: nothing');
  mem = step(mem, r);
  // A new low of 124.5 made between runs, price back at 126.8: a touch.
  r = run(mem, 30, 126.8, 124.5, 128);
  ok(r.notes.length === 1 && /נגעה ב־\$126 \(שפל היום \$124\.50\)/.test(r.notes[0].body) && /כעת \$126\.80/.test(r.notes[0].body),
    'a new low past the line between runs: "נגעה" with the day\'s low', r.notes.map(n => n.body).join(' | '));
  // Not delivered: found again next run (the low it saw is kept with the note).
  const undelivered = step(mem, r, false);
  const retry = run(undelivered, 45, 126.9, 124.5, 128);
  ok(retry.notes.length === 1, 'a touch that could not be delivered is found again');
  mem = step(mem, r);
  // Same low again, and lower too, while still fired: silent until re-armed.
  r = run(mem, 45, 126.5, 124, 128);
  ok(r.notes.length === 0, 'once it spoke, a lower low says nothing until the price is 1% back');
  mem = step(mem, r);
  // Back above 126 * 1.01 = 127.26: re-armed. The old low does not speak again.
  r = run(mem, 60, 127.5, 124, 128);
  mem = step(mem, r);
  r = run(mem, 75, 127.4, 124, 128);
  ok(r.notes.length === 0 && !('NVDA|below|126' in mem), 're-armed, and the morning\'s low does not speak again');
  mem = step(mem, r);
  // A crossing now: the second of the day.
  r = run(mem, 90, 125.9, 124, 128);
  ok(r.notes.length === 1 && /ירדה מתחת/.test(r.notes[0].body), 'a crossing still speaks as before');
  mem = step(mem, r);
  ok(mem['fires|NVDA|below|126|2026-12-14'] === 2, 'the day\'s count is 2');
  // Re-armed and crossed once more: the third of the day is held back.
  mem = step(mem, run(mem, 105, 127.5, 124, 128));
  r = run(mem, 120, 125.5, 124, 128);
  ok(r.notes.length === 0, 'at most ' + SL.MAX_FIRES_PER_DAY + ' a day per line');
  // The next session: the count starts again, and a line watched since
  // yesterday counts the whole new day (a dip at the open).
  mem = step(mem, r);
  const tomorrow = m => Date.parse('2026-12-15T16:00:00Z') + m * 60e3;
  const nd = SL.checkUser({ state: st, memory: mem, prices: { NVDA: 127.6 }, ranges: { NVDA: { l: 127.1, h: 128 } }, now: tomorrow(0) });
  ok(nd.drop.includes('fires|NVDA|below|126|2026-12-14'), 'yesterday\'s count is forgotten');
  mem = step(mem, nd);
  const dip = SL.checkUser({ state: st, memory: mem, prices: { NVDA: 127.4 }, ranges: { NVDA: { l: 125.7, h: 128 } }, now: tomorrow(15) });
  ok(dip.notes.length === 1 && /שפל היום \$125\.70/.test(dip.notes[0].body), 'a dip between runs the next day speaks');
  // Deleting the line forgets everything about it.
  const gone = SL.checkUser({ state: { alerts: [] }, memory: mem, prices: {}, ranges: {}, now: tomorrow(30) });
  ok(['seen|NVDA|below|126', 'obs|NVDA'].every(k => gone.drop.includes(k)), 'a deleted line leaves nothing behind');

  // Many at once (a gap at the open): one notification.
  const many = { alerts: ['AAA', 'BBB', 'CCC', 'DDD'].map((s, i) => ({ id: i, s, p: 10, d: 'below' })) };
  const prices = { AAA: 9, BBB: 9.5, CCC: 9.9, DDD: 11 };
  const b = SL.checkUser({ state: many, memory: {}, prices, now: t(0) });
  ok(b.notes.length === 1 && b.notes[0].title === '3 התראות מחיר' && b.notes[0].body.split('\n').length === 3 && b.notes[0].url === './',
    SL.BUNDLE_AT + ' or more at once arrive as one notification', b.notes.map(n => n.title).join(' | '));
  const bm = SL.remember({}, b.notes, b.drop, b.keep);
  ok(['AAA', 'BBB', 'CCC'].every(s => (s + '|below|10') in bm) && !('DDD|below|10' in bm), 'and each of them is remembered');
  const two = SL.checkUser({ state: many, memory: {}, prices: { AAA: 9, BBB: 9.5, CCC: 11, DDD: 11 }, now: t(0) });
  ok(two.notes.length === 2 && two.notes.every(n => /^\.\/\?s=/.test(n.url)), 'two at once still come one by one, each opening its chart');

  // Watchlist reports: one each, or together.
  const wl = { watchlist: ['AAPL', 'msft', 'NVDA'], alerts: [{ id: 1, s: 'NVDA', p: 100, d: 'below' }] };
  const cal = { AAPL: { d: '2026-12-15', t: 'post' }, MSFT: { d: '2026-12-16' }, NVDA: { d: '2026-12-16' } };
  const w = SL.checkUser({ state: wl, memory: {}, prices: { NVDA: 120 }, calendar: cal, now: t(0) });
  const titles = w.notes.map(n => n.title);
  ok(titles.includes('דוחות ברשימת המעקב') && titles.includes('NVDA מדווחת בעוד 2 ימים') && w.notes.length === 2,
    'watchlist reports arrive together; a stock with a line keeps its own', titles.join(' | '));
  const wb = w.notes.find(n => n.title === 'דוחות ברשימת המעקב').body;
  ok(/AAPL מדווחת מחר \(אחרי הנעילה\)/.test(wb) && /MSFT מדווחת בעוד 2 ימים/.test(wb), 'with when, for each');
  const wm = SL.remember({}, w.notes, w.drop, w.keep);
  const w2 = SL.checkUser({ state: wl, memory: wm, prices: { NVDA: 120 }, calendar: cal, now: t(15) });
  ok(w2.notes.length === 0, 'and once only');
  const one = SL.checkUser({ state: { watchlist: ['AAPL'] }, memory: {}, prices: {}, calendar: { AAPL: cal.AAPL }, now: t(0) });
  ok(one.notes.length === 1 && /ברשימת המעקב שלך/.test(one.notes[0].body) && one.notes[0].url === './?s=AAPL', 'a single one opens its chart');
}

/* ---- reading the synced state -------------------------------------------- */
section('reading the app state');
{
  const st = P.runs[0].state;
  const al = SL.alertsOf(st);
  ok(!al.some(a => a.s === 'AMD'), 'a setup with its alert off is not watched');
  ok(al.filter(a => a.s === 'NVDA').length === 1 && al.find(a => a.s === 'NVDA').m === 'כניסה לסטאפ',
    'a manual alert on a setup\'s entry is one alert, named for the setup');
  ok(al.some(a => a.s === 'NFLX'), 'symbols are upper-cased');
  ok(!al.some(a => a.s === 'TSLA') && !SL.positionsOf(st).some(p => p.s === 'TSLA'), 'a closed trade is not watched');
  ok(SL.positionsOf(st).find(p => p.s === 'AAPL').qty === 40, 'a partial sale leaves the rest of the position');
  ok(JSON.stringify(SL.symbolsOf(st)) === JSON.stringify(['AAPL', 'META', 'MSFT', 'NFLX', 'NVDA', 'QQQ', 'SPY']), 'the run prices exactly what it watches, plus SPY and QQQ');
  ok(SL.alertsOf(null).length === 0 && SL.positionsOf({ trades: 'x' }).length === 0, 'an empty or broken state watches nothing');
}

/* ---- the clock ----------------------------------------------------------- */
section('time');
const T = s => Date.parse(s);
ok(SL.sessionHours(T('2026-12-14T14:30:00Z')) && !SL.sessionHours(T('2026-12-14T14:29:00Z')), 'winter: the session opens 14:30 UTC');
ok(SL.sessionHours(T('2026-07-14T13:30:00Z')) && !SL.sessionHours(T('2026-07-14T13:29:00Z')), 'summer: the session opens 13:30 UTC');
ok(SL.sessionHours(T('2026-12-14T21:10:00Z')) && !SL.sessionHours(T('2026-12-14T21:11:00Z')), 'ten minutes\' grace after the bell');
ok(!SL.sessionHours(T('2026-12-12T16:00:00Z')), 'no session on Saturday');
['2026-01-12', '2026-03-20', '2026-03-30', '2026-07-14', '2026-10-28', '2026-11-12'].forEach(d => {
  let hit = null;
  for (let m = 0; m < 24 * 60; m += 15) {
    const ts = T(d + 'T00:00:00Z') + m * 60e3;
    if (Math.floor(SL.ilParts(ts).min / 60) === 17) { hit = ts; break; }
  }
  ok(hit && SL.sessionHours(hit), d + ': 17:00 in Israel (' + SL.etParts(hit).hm + ' New York) falls in the session');
});
ok(SL.lastSession(T('2026-12-14T21:19:00Z')) === '2026-12-11' && SL.lastSession(T('2026-12-14T21:20:00Z')) === '2026-12-14',
  'the last finished session turns over at 16:20 New York time');
ok(SL.lastSession(T('2026-12-13T12:00:00Z')) === '2026-12-11', 'on Sunday the last session is Friday');

/* ---- one source --------------------------------------------------------- */
section('one source of truth');
const copy = path.join(ROOT, 'supabase/functions/check-alerts/logic.js');
ok(fs.existsSync(copy) && fs.readFileSync(copy, 'utf8') === fs.readFileSync(path.join(ROOT, 'shared/logic.js'), 'utf8'),
  'the Edge Function\'s logic.js is a byte-identical copy (scripts/stamp_assets.py)');

console.log('\n' + (fail ? fail + ' failed, ' + pass + ' passed' : 'all ' + pass + ' passed'));
process.exit(fail ? 1 : 0);
