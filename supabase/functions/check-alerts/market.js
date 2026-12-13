/* Market data for the alert run, always with the person's own keys.
 *
 * Server side, so the keys travel in headers, never in a URL that could end
 * up in a log. Every call is counted (`count`), and the run's log reports the
 * counts: Finnhub calls (60 a minute on the free plan) and Twelve Data
 * credits (800 a day, shared with the app). */

const TD = 'https://api.twelvedata.com/';
const FH = 'https://finnhub.io/api/v1/';

/* Why a provider refused: 'badkey' (the key is wrong or revoked), 'quota'
   (over the daily or per-minute limit) or 'http' (anything else). */
export class MarketError extends Error {
  constructor(code, msg) { super(msg || code); this.code = code; }
}

async function getJson(url, headers, ms = 15000) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), ms);
  try {
    const r = await fetch(url, { headers, signal: ctrl.signal });
    if (r.status === 401) throw new MarketError('badkey', 'HTTP 401');
    if (r.status === 429) throw new MarketError('quota', 'HTTP 429');
    if (!r.ok) throw new MarketError('http', 'HTTP ' + r.status);
    return await r.json();
  } finally {
    clearTimeout(timer);
  }
}

export function finnhub(key, count) {
  const call = (path, q) => {
    count.fh = (count.fh || 0) + 1;
    return getJson(FH + path + '?' + new URLSearchParams(q), { 'X-Finnhub-Token': key });
  };
  return {
    /* Whether the US market is in its regular session now: holidays too. */
    async open() {
      const j = await call('stock/market-status', { exchange: 'US' });
      return !!(j && j.isOpen && (!j.session || j.session === 'regular'));
    },
    /* {p, pc, dp, h, l}, or null for a symbol Finnhub does not know. h and l
       are the session's high and low so far (null when Finnhub has none). */
    async quote(sym) {
      const j = await call('quote', { symbol: sym });
      if (!j || !(j.c > 0)) return null;
      return { p: j.c, pc: j.pc > 0 ? j.pc : null, dp: typeof j.dp === 'number' && isFinite(j.dp) ? j.dp : null,
               h: j.h > 0 ? j.h : null, l: j.l > 0 ? j.l : null };
    },
    /* The soonest report from `from` to `to`, as {d, eps?, t?}, or null. */
    async earnings(sym, from, to) {
      const j = await call('calendar/earnings', { symbol: sym, from, to });
      const rows = ((j && j.earningsCalendar) || [])
        .filter(x => x && x.symbol === sym && x.date >= from && x.date <= to)
        .sort((a, b) => a.date.localeCompare(b.date));
      return rows.length ? earningsRec(rows[0]) : null;
    }
  };
}

/* One Finnhub calendar row in the shape the notification reads. */
export function earningsRec(x) {
  const rec = { d: x.date };
  const eps = x.epsEstimate;
  if (typeof eps === 'number' && isFinite(eps)) rec.eps = (eps < 0 ? '-$' : '$') + Math.abs(eps).toFixed(2);
  if (x.hour === 'bmo') rec.t = 'pre';
  else if (x.hour === 'amc') rec.t = 'post';
  return rec;
}

export function twelvedata(key, count) {
  return {
    /* Daily bars [day, high, low, close], oldest first, or null. */
    async daily(sym, size) {
      count.td = (count.td || 0) + 1;
      const q = new URLSearchParams({ symbol: sym, interval: '1day', outputsize: String(size), order: 'ASC' });
      const j = await getJson(TD + 'time_series?' + q, { Authorization: 'apikey ' + key });
      if (j && j.status === 'error') {
        if (j.code === 401) throw new MarketError('badkey', 'HTTP 401');
        if (j.code === 429) throw new MarketError('quota', 'HTTP 429');
        return null;
      }
      return ((j && j.values) || [])
        .map(v => [String(v.datetime).slice(0, 10), +v.high, +v.low, +v.close])
        .filter(b => isFinite(b[1]) && isFinite(b[2]) && isFinite(b[3]));
    }
  };
}

/* Bars for a symbol, through the shared cache: fetched at most once per
   finished session (`want`), topped up with a short request when the cache
   is deep, and never including a session still in progress. */
export async function cachedBars(cached, want, td) {
  if (cached && cached.checked >= want) return { bars: cached.bars, fresh: false };
  const deep = cached && cached.bars.length >= 250;
  const got = await td(deep ? 30 : 320);
  if (!got) return { bars: (cached && cached.bars) || [], fresh: true };
  const done = got.filter(b => b[0] <= want);
  let bars = done;
  if (deep && done.length) bars = cached.bars.filter(b => b[0] < done[0][0]).concat(done);
  return { bars: bars.slice(-400), fresh: true };
}

export const toBars = rows => rows.map(b => ({ time: b[0], high: b[1], low: b[2], close: b[3] }));
