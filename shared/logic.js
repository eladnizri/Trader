/* Swing Plus: the trading logic the app and the alert server share.
 *
 * One copy. app.js loads this file as a module (window.SL), and the
 * check-alerts Edge Function imports a byte-identical copy that
 * scripts/stamp_assets.py places beside it, since Supabase deploys a
 * function's own folder only. Nothing in here touches the network, storage
 * or the page: given the same inputs it gives the same answer in both places.
 *
 * The alert rules are a port of the personal app's scripts/check_alerts.py,
 * wording included; tests/logic.test.mjs holds the two side by side.
 */

/* ------------------------------------------------------------ formatting */
export const r2 = v => Math.round(v * 100) / 100;
const fmt2 = v => Number(v).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
/* Python's {v:+.1f}: a sign always, ASCII minus. */
const sgn1 = v => (v >= 0 ? '+' : '-') + Math.abs(v).toFixed(1);
/* Python's {v:g} for a price: at most six significant digits, no trailing zeros. */
const g6 = v => String(Number(Number(v).toPrecision(6)));
/* The notification's money: a sign always, the minus a real minus sign. */
export const money = v => (v >= 0 ? '+' : '−') + '$' + fmt2(Math.abs(v));

/* ------------------------------------------------------------- time */
const ZONES = {};
function zoned(ts, tz) {
  const f = ZONES[tz] || (ZONES[tz] = new Intl.DateTimeFormat('en-US', {
    timeZone: tz, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit'
  }));
  const p = {};
  f.formatToParts(new Date(ts)).forEach(x => { p[x.type] = x.value; });
  return { day: p.year + '-' + p.month + '-' + p.day, min: +p.hour * 60 + +p.minute, hm: p.hour + ':' + p.minute };
}
/* New York: the day there, and minutes since its midnight. */
export const etParts = ts => zoned(ts, 'America/New_York');
/* Israel, which is what "17:00" means to the person reading the report. */
export const ilParts = ts => zoned(ts, 'Asia/Jerusalem');

const dayNum = iso => Date.UTC(+iso.slice(0, 4), +iso.slice(5, 7) - 1, +iso.slice(8, 10)) / 864e5;
export const addDays = (iso, n) => new Date((dayNum(iso) + n) * 864e5).toISOString().slice(0, 10);
export const daysBetween = (a, b) => Math.round(dayNum(b) - dayNum(a));
const weekday = iso => new Date(dayNum(iso) * 864e5).getUTCDay();

/* The last session whose daily bar is final: today from 16:20 New York time
   on a weekday, otherwise the weekday before. */
export function lastSession(now = Date.now()) {
  const et = etParts(now);
  let d = et.day;
  if (!(weekday(d) >= 1 && weekday(d) <= 5 && et.min >= 980)) {
    do { d = addDays(d, -1); } while (weekday(d) === 0 || weekday(d) === 6);
  }
  return d;
}

/* Whether the regular session is on: weekdays 9:30-16:00 New York time,
   with ten minutes' grace so the run just after the bell sees the close.
   Holidays are not known here; the server asks the data provider. */
export function sessionHours(now = Date.now()) {
  const et = etParts(now);
  const wd = weekday(et.day);
  return wd >= 1 && wd <= 5 && et.min >= 570 && et.min <= 970;
}

/* ------------------------------------------------------------ indicators
   Bars are {time: 'YYYY-MM-DD', high, low, close}, oldest first. */
export function atr(bars, n = 14) {
  if (bars.length < 2) return null;
  let s = 0, c = 0;
  for (let i = Math.max(1, bars.length - n); i < bars.length; i++) {
    const b = bars[i], pc = bars[i - 1].close;
    s += Math.max(b.high - b.low, Math.abs(b.high - pc), Math.abs(b.low - pc));
    c++;
  }
  return c ? s / c : null;
}

/* Swing highs and lows: a bar whose high (low) beats the k bars on each
   side. The last k bars cannot qualify yet - their right side is unknown. */
export function pivots(bars, k, from = 0) {
  const hi = [], lo = [];
  for (let i = Math.max(from, k); i < bars.length - k; i++) {
    let h = true, l = true;
    for (let j = i - k; j <= i + k && (h || l); j++) {
      if (j === i) continue;
      const b = bars[j];
      if (j < i ? b.high > bars[i].high : b.high >= bars[i].high) h = false;
      if (j < i ? b.low < bars[i].low : b.low <= bars[i].low) l = false;
    }
    if (h) hi.push({ i, p: bars[i].high });
    if (l) lo.push({ i, p: bars[i].low });
  }
  return { hi, lo };
}

export function firstIdx(bars, day) {
  for (let i = 0; i < bars.length; i++) if (bars[i].time >= day) return i;
  return -1;
}

/* ------------------------------------------------------------ trades */
export const riskPS = t => t.entry - t.stop0;   // initial R per share

/* Trailing stop suggestions, best first. Never below the current stop,
   never at or above the price, never closer to it than half an ATR. */
export function trailFor(t, p, bars) {
  if (!bars || !bars.length || p == null) return [];
  const R = riskPS(t);
  if (!(t.stop0 > 0) || !(R > 0) || !(t.stop > 0)) return [];
  const i0 = firstIdx(bars, t.opened);
  const since = i0 < 0 ? [] : bars.slice(i0);
  const hi = Math.max(p, t.entry, ...since.map(b => b.high));
  const a = atr(bars);
  const room = p - 0.5 * (a || 0);   // a stop closer than half an ATR is noise, not a trail
  const out = [];
  if (t.stop < t.entry && hi >= t.entry + R && t.entry < room) {
    out.push({ k: 'be', p: t.entry, label: 'Breakeven' });
  }
  if (a) {
    const c = r2(hi - 3 * a);
    if (c > t.stop && c < room) out.push({ k: 'atr', p: c, label: 'Chandelier 3ATR' });
  }
  if (a && i0 >= 0) {
    const lows = pivots(bars, 2, i0).lo;
    const last = lows[lows.length - 1];
    if (last) {
      const s = r2(last.p - 0.1 * a);
      if (s > t.stop && s < room) out.push({ k: 'swing', p: s, label: 'שפל מבני' });
    }
  }
  return out.sort((x, y) => y.p - x.p);
}
/* How the notification names each suggestion. */
export const TRAIL_TEXT = { be: 'נקודת הכניסה (Breakeven)', atr: 'Chandelier 3ATR', swing: 'שפל מבני' };

/* What to do with a position before a report. `fr` formats the R multiple:
   the app passes its own, the notification uses Python's +1.2R. */
export function earningsAdvice(t, p, fr = r => sgn1(r) + 'R') {
  if (p == null || !(t.stop0 > 0) || !(riskPS(t) > 0)) return '';
  const r = (p - t.entry) / riskPS(t);
  const at = 'כרגע ' + fr(r);
  if (t.stop >= t.entry) return at + ', הסטופ כבר מעל הכניסה. שים לב: פער בדוח יכול לדלג מעל הסטופ.';
  if (r >= 1) return at + '. שקול למכור חלק או להעלות את הסטופ לכניסה לפני הדוח.';
  if (r > 0) return at + '. שקול להקטין את הפוזיציה: פער בדוח יכול לדלג מעל הסטופ.';
  return at + '. שקול לצאת או להקטין: פער בדוח יכול לדלג מעל הסטופ ולהפסיד יותר מ-1R.';
}

/* ------------------------------------------------------------ the synced state
   What the server watches, read straight from the state the app syncs. */
const list = v => Array.isArray(v) ? v : [];
const num = v => { const n = Number(v); return isFinite(n) && n > 0 ? n : null; };
const openOf = st => list(st && st.trades).filter(t => t && t.status !== 'closed');
const sold = t => list(t.exits).reduce((a, e) => a + ((e && e.q) || 0), 0);

export const alertKey = a => a.s + '|' + a.d + '|' + a.p;

/* Every price line that should notify: a setup's entry, an open trade's stop
   and target, and the manual alerts. One per symbol, side and price. */
export function alertsOf(state) {
  const out = [], seen = new Set();
  const add = (s, d, p, m) => {
    s = String(s || '').trim().toUpperCase();
    p = num(p);
    if (!s || (d !== 'above' && d !== 'below') || !p) return;
    const a = { s, d, p, m };
    if (seen.has(alertKey(a))) return;
    seen.add(alertKey(a));
    out.push(a);
  };
  list(state && state.setups).forEach(x => { if (x && x.alert !== false) add(x.s, x.dir || 'above', x.entry, 'כניסה לסטאפ'); });
  openOf(state).forEach(t => {
    add(t.s, 'below', t.stop, 'סטופ');
    if (t.target) add(t.s, 'above', t.target, 'יעד');
  });
  list(state && state.alerts).forEach(a => { if (a) add(a.s, a.d, a.p, 'התראת מחיר'); });
  return out;
}

/* The watchlist's symbols, as the app keeps them. */
export function watchlistOf(state) {
  return [...new Set(list(state && state.watchlist).map(x => String(x || '').trim().toUpperCase())
    .filter(x => /^[A-Z][A-Z0-9.\-]{0,9}$/.test(x)))];
}

/* Open trades, as much of each as the report and the advice need. */
export function positionsOf(state) {
  return openOf(state).map(t => {
    const s = String(t.s || '').trim().toUpperCase();
    const stop = num(t.stop);
    const qty = num(t.qty) ? Math.max(0, num(t.qty) - sold(t)) : null;
    return {
      id: String(t.id != null ? t.id : s), s, entry: num(t.entry), qty: qty || null,
      stop, stop0: num(t.stop0) || stop, opened: String(t.opened || '')
    };
  }).filter(p => p.s && p.entry);
}

/* ------------------------------------------------------------ the alert run */
export const REARM_PCT = 1;   // how far back past the line before it can fire again
export const REPORT_HOUR = 17;   // Israel time
export const EARNINGS_WINDOW = 2;   // days out; 0, 1 and 2 all count as coming up
export const MAX_FIRES_PER_DAY = 2;   // one price line notifies at most this often a day
export const BUNDLE_AT = 3;   // this many price alerts in one run arrive as one notification

export const fired = (a, p) => a.d === 'above' ? p >= a.p : p <= a.p;
export function rearmed(a, p) {
  const m = a.p * REARM_PCT / 100;
  return a.d === 'above' ? p < a.p - m : p > a.p + m;
}

/* A touch between two runs: the line was crossed and the price came back
   before the run looked. Seen from the day's high or low, and only from a
   NEW extreme since the last run looked (memory obs|SYM), so a low made
   earlier never speaks again. The line must have been watched at that last
   run (seen|key): a line drawn after a dip is not told about the dip. A line
   watched since a session before today counts the whole of today. Returns
   the extreme that touched, or null. */
function touched(a, range, mem, key, today) {
  const seen = mem['seen|' + key];
  if (!seen || !range) return null;
  const ext = a.d === 'above' ? range.h : range.l;
  if (!(ext > 0)) return null;
  const o = mem['obs|' + a.s];
  let base;
  if (o && o.d === today) base = a.d === 'above' ? o.hi : o.lo;
  else if (seen.d < today) base = null;
  else return null;
  if (a.d === 'above') return ext >= a.p && (base == null || ext > base) ? ext : null;
  return ext <= a.p && (base == null || ext < base) ? ext : null;
}

export function earningsWhen(d, today) {
  const n = daysBetween(today, d);
  return n <= 0 ? 'היום' : n === 1 ? 'מחר' : 'בעוד ' + n + ' ימים';
}

/* The 17:00 summary: how the positions stand, and how the market moved. */
export function reportText(positions, prices, pcts, now = Date.now()) {
  const lines = [];
  if (positions.length) {
    let total = 0, counted = false;
    positions.forEach(pos => {
      const price = prices[pos.s];
      if (price == null) { lines.push(pos.s + ': אין מחיר'); return; }
      const per = price - pos.entry;
      const pct = per / pos.entry * 100;
      if (pos.qty) {
        const dollars = per * pos.qty;
        total += dollars;
        counted = true;
        lines.push(pos.s + ': ' + money(dollars) + ' (' + sgn1(pct) + '%)');
      } else {
        lines.push(pos.s + ': ' + sgn1(pct) + '% למניה');
      }
    });
    if (counted && positions.length > 1) lines.push('סה״כ ' + money(total));
  } else {
    lines.push('אין עסקאות פתוחות');
  }
  const market = [];
  [['SPY', 'S&P'], ['QQQ', 'נאסד״ק']].forEach(([sym, label]) => {
    if (pcts[sym] != null) market.push(label + ' ' + sgn1(pcts[sym]) + '%');
    else if (prices[sym] != null) market.push(label + ' $' + fmt2(prices[sym]));
  });
  if (market.length) lines.push(market.join(' · '));
  return { title: 'סיכום ' + ilParts(now).hm, body: lines.join('\n') };
}

/* Symbols one run needs a price for. */
export function symbolsOf(state) {
  const set = new Set(['SPY', 'QQQ']);
  alertsOf(state).forEach(a => set.add(a.s));
  positionsOf(state).forEach(p => set.add(p.s));
  return [...set].sort();
}

/* One person's run. Pure: it decides, the caller sends.
 *
 *   state      the synced app state (user_state.state)
 *   memory     what already fired: {key: value}, the alert_state rows
 *   prices     {SYM: price}; pcts {SYM: day change %}
 *   calendar   {SYM: {d, eps?, t?}} reports within EARNINGS_WINDOW days
 *   bars       {SYM: daily bars} for held symbols, completed sessions only
 *   ranges     {SYM: {h, l}} the day's high and low so far, for touches
 *   now        a timestamp; today is its New York date
 *
 * Returns {notes, drop, keep}. Each note carries `set`: the memory to record
 * once it was delivered, so one that failed is tried again on the next run.
 * `drop` is memory to forget whatever happens (re-armed and stale keys);
 * `keep` is memory to record whatever happens (what this run looked at).
 *
 * Against a flood: a line speaks once, then not again until the price is
 * back 1% on the other side (as before); at most MAX_FIRES_PER_DAY times a
 * day; a touch only from a new high or low since the last run; and
 * BUNDLE_AT or more price alerts in one run arrive as one notification. */
export function checkUser({ state, memory, prices, pcts = {}, calendar = {}, bars = {}, ranges = {}, now = Date.now() }) {
  const mem = memory || {};
  const today = etParts(now).day;
  const at = new Date(now).toISOString().slice(0, 19) + '+00:00';
  const alerts = alertsOf(state);
  const positions = positionsOf(state);
  const held = new Set(positions.map(p => p.s));
  const notes = [], drop = [], keep = {};
  ranges = ranges || {};

  /* price alerts */
  const alertNotes = [];
  alerts.forEach(a => {
    const key = alertKey(a);
    const price = prices[a.s];
    if (price == null) return;
    const range = ranges[a.s];
    if (range && !(('seen|' + key) in mem)) keep['seen|' + key] = { d: today };
    if (key in mem) {
      if (rearmed(a, price)) drop.push(key);
      return;
    }
    const crossed = fired(a, price);
    const ext = crossed ? null : touched(a, range, mem, key, today);
    if (!crossed && ext == null) return;
    const fk = 'fires|' + key + '|' + today;
    const times = +mem[fk] || 0;
    if (times >= MAX_FIRES_PER_DAY) return;
    const line = crossed
      ? a.s + ' ' + (a.d === 'above' ? 'עלתה מעל' : 'ירדה מתחת ל־') + ' $' + g6(a.p)
      : a.s + ' נגעה ב־$' + g6(a.p) + ' (' + (a.d === 'above' ? 'שיא' : 'שפל') + ' היום $' + fmt2(ext) + ')';
    alertNotes.push({
      kind: 'alert', s: a.s, tag: key, url: './?s=' + a.s,
      title: a.m ? a.s + ' · ' + a.m : a.s + ' ' + g6(a.p) + '$',
      body: line + '\nכעת $' + fmt2(price),
      line: line + ' · כעת $' + fmt2(price),
      touch: !crossed,
      set: { [key]: { fired: at, price }, [fk]: times + 1 }
    });
  });
  /* The day's high and low as this run saw them, for the next run's touches.
     Only for symbols with a line on them. Kept with a touch it found, so a
     touch that could not be delivered is found again. */
  const lined = new Set(alerts.map(a => a.s));
  Object.keys(ranges).sort().forEach(sym => {
    const r = ranges[sym];
    if (!lined.has(sym) || !(r && r.h > 0 && r.l > 0)) return;
    const o = mem['obs|' + sym];
    const same = o && o.d === today;
    const obs = { d: today, lo: same ? Math.min(o.lo, r.l) : r.l, hi: same ? Math.max(o.hi, r.h) : r.h };
    const mine = alertNotes.filter(n => n.touch && n.s === sym);
    if (mine.length) mine.forEach(n => { n.set['obs|' + sym] = obs; });
    else keep['obs|' + sym] = obs;
  });
  if (alertNotes.length >= BUNDLE_AT) {
    notes.push({
      kind: 'alerts', s: '', tag: 'alerts|' + at, url: './',
      title: alertNotes.length + ' התראות מחיר',
      body: alertNotes.map(n => n.line).join('\n'),
      set: Object.assign({}, ...alertNotes.map(n => n.set))
    });
  } else {
    alertNotes.forEach(n => { delete n.line; delete n.touch; notes.push(n); });
  }

  /* earnings coming up, for anything alerted on, held or on the watchlist.
     Keyed by the report date, so it speaks once per report; a held position
     gets one more on the eve (or the day itself), while there is still a
     session to act in. Watchlist-only reports in one run arrive together. */
  const alerted = new Set(alerts.map(a => a.s));
  const listed = new Set(watchlistOf(state));
  const mine = new Set([...alerted, ...held, ...listed]);
  const wlNotes = [];
  Object.keys(calendar).sort((x, y) => (calendar[x].d || '').localeCompare(calendar[y].d || '') || x.localeCompare(y))
    .forEach(sym => {
      const er = calendar[sym];
      if (!mine.has(sym) || !er || !er.d) return;
      let key = 'earnings|' + sym + '|' + er.d;
      const out = daysBetween(today, er.d);
      if (key in mem) {
        if (!held.has(sym) || out > 1) return;
        key = 'earnings|' + sym + '|eve|' + er.d;
        if (key in mem) return;
      }
      const when = earningsWhen(er.d, today);
      const session = er.t === 'pre' ? ' (לפני הפתיחה)' : er.t === 'post' ? ' (אחרי הנעילה)' : '';
      const eps = er.eps ? '\nתחזית EPS: ' + er.eps : '';
      const advice = positions.filter(p => p.s === sym).map(p => earningsAdvice(p, prices[sym])).filter(Boolean).join('\n');
      const set = { [key]: { fired: at, d: er.d } };
      if (out <= 1) set['earnings|' + sym + '|eve|' + er.d] = { fired: at, d: er.d };
      if (!held.has(sym) && !alerted.has(sym)) {
        wlNotes.push({
          kind: 'earnings', s: sym, tag: key, url: './?s=' + sym,
          title: sym + ' מדווחת ' + when,
          body: sym + ' מדווחת רבעון ' + when + session + '\nברשימת המעקב שלך' + eps,
          line: sym + ' מדווחת ' + when + session,
          set
        });
        return;
      }
      notes.push({
        kind: 'earnings', s: sym, tag: key, url: './?s=' + sym,
        title: sym + ' מדווחת ' + when,
        body: sym + ' מדווחת רבעון ' + when + session + '\n'
          + (held.has(sym) ? 'יש לך פוזיציה פתוחה' : 'יש לך סטאפ פתוח') + eps + (advice ? '\n' + advice : ''),
        set
      });
    });

  if (wlNotes.length > 1) {
    notes.push({
      kind: 'earnings', s: '', tag: 'earnings-wl|' + today, url: './',
      title: 'דוחות ברשימת המעקב',
      body: wlNotes.map(n => n.line).join('\n'),
      set: Object.assign({}, ...wlNotes.map(n => n.set))
    });
  } else wlNotes.forEach(n => { delete n.line; notes.push(n); });

  /* a higher stop to trail to, per open trade. Speaks again only once the
     suggestion has climbed half an ATR past the last one it made. */
  positions.forEach(pos => {
    const price = prices[pos.s];
    const b = bars[pos.s];
    const best = trailFor(pos, price, b)[0];
    if (!best) return;
    const a = atr(b) || 0;
    const key = 'trail|' + pos.id;
    const prev = mem[key];
    if (prev && typeof prev === 'object' && best.p < (prev.p || 0) + 0.5 * a) return;
    const r = (price - pos.entry) / riskPS(pos);
    const gain = pos.qty ? ' · נועל ' + money((best.p - pos.entry) * pos.qty) : '';
    notes.push({
      kind: 'trail', s: pos.s, tag: key, url: './?s=' + pos.s,
      title: pos.s + ' · סטופ נגרר',
      body: 'אפשר להזיז את הסטופ ל-$' + fmt2(best.p) + ' (' + TRAIL_TEXT[best.k] + ')' + gain + '\n'
        + 'סטופ נוכחי $' + fmt2(pos.stop) + ' · כעת $' + fmt2(price) + ' (' + sgn1(r) + 'R)',
      set: { [key]: { p: best.p, fired: at } }
    });
  });

  /* the daily report, on whichever run lands first in the 17:00 hour */
  const il = ilParts(now);
  const rkey = 'report|' + il.day;
  if (Math.floor(il.min / 60) === REPORT_HOUR && !(rkey in mem)) {
    const rep = reportText(positions, prices, pcts, now);
    notes.push({ kind: 'report', s: '', tag: rkey, url: './', title: rep.title, body: rep.body, set: { [rkey]: { sent: at } } });
  }

  /* forget what no longer applies: alerts that were deleted, trades that
     closed, and dated keys older than a week */
  const live = new Set(alerts.map(alertKey));
  const ids = new Set(positions.map(p => p.id));
  const DATED = ['move|', 'report|', 'earnings|'];
  const cutoff = addDays(today, -7);
  Object.keys(mem).forEach(key => {
    if (drop.includes(key)) return;
    if (key.startsWith('seen|')) { if (!live.has(key.slice(5))) drop.push(key); return; }
    if (key.startsWith('obs|')) { if (!lined.has(key.slice(4))) drop.push(key); return; }
    if (key.startsWith('fires|')) { if (key.slice(key.lastIndexOf('|') + 1) < today) drop.push(key); return; }
    if (key.startsWith('trail|')) { if (!ids.has(key.slice(6))) drop.push(key); return; }
    if (DATED.some(d => key.startsWith(d))) {
      if (key.slice(key.lastIndexOf('|') + 1) < cutoff) drop.push(key);
      return;
    }
    if (key.includes('|') && !live.has(key)) drop.push(key);
  });
  return { notes, drop, keep };
}

/* The memory after a run: what was dropped forgotten, what the run looked at
   and what was delivered kept. */
export function remember(memory, delivered, drop, keep) {
  const m = { ...(memory || {}) };
  (drop || []).forEach(k => { delete m[k]; });
  Object.assign(m, keep || {});
  (delivered || []).forEach(n => Object.assign(m, n.set));
  return m;
}

/* The app reads these from window.SL; the server imports them. */
if (typeof document !== 'undefined') {
  globalThis.SL = {
    r2, money, etParts, ilParts, addDays, daysBetween, lastSession, sessionHours,
    atr, pivots, firstIdx, riskPS, trailFor, TRAIL_TEXT, earningsAdvice,
    alertKey, alertsOf, positionsOf, watchlistOf, symbolsOf, fired, rearmed, earningsWhen, reportText,
    checkUser, remember
  };
}
