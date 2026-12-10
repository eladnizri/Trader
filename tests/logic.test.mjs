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
  const keys = Object.keys(memory).sort();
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
