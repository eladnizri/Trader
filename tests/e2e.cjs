/* End-to-end checks for Swing Plus, run with plain node (Playwright is
 * installed globally in the dev container):
 *
 *   node tests/e2e.cjs [--old /path/to/personal-app-checkout] [--shots dir]
 *
 * What it checks:
 *   1. Every screen, on a phone (402x874) and a computer (1440x900), light
 *      and dark, with and without market data: no console errors.
 *   2. With --old: the personal app and this one, side by side on one origin
 *      as on GitHub Pages, do not touch each other's storage, caches or
 *      service workers.
 *   3. The update flow: a new sw.js shows the "new version" dialog, and
 *      "update now" reloads into the new version.
 *
 * The app is served from a temporary copy so the update test can change
 * sw.js without touching the working tree.
 */
'use strict';
const { chromium } = require('playwright');
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const args = process.argv.slice(2);
const arg = k => { const i = args.indexOf(k); return i >= 0 ? args[i + 1] : null; };
const OLD = arg('--old');
const SHOTS = arg('--shots');
if (SHOTS) fs.mkdirSync(SHOTS, { recursive: true });

/* ---------------------------------------------------------------- serving */
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'swingplus-'));
const APP = path.join(TMP, 'Trader');
fs.cpSync(ROOT, APP, { recursive: true, filter: s => !/[\\/](\.git|tests|node_modules)([\\/]|$)/.test(s) });

const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.json': 'application/json', '.png': 'image/png', '.svg': 'image/svg+xml' };
const MOUNTS = { '/Trader/': APP };
if (OLD) MOUNTS['/Stocksapp/'] = path.resolve(OLD);

const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://x');
  const mount = Object.keys(MOUNTS).find(m => url.pathname.startsWith(m));
  if (!mount) { res.writeHead(404); return res.end(); }
  let file = path.join(MOUNTS[mount], decodeURIComponent(url.pathname.slice(mount.length)));
  if (file.endsWith(path.sep) || url.pathname === mount) file = path.join(file, 'index.html');
  fs.readFile(file, (err, buf) => {
    if (err) { res.writeHead(404); return res.end(); }
    res.writeHead(200, { 'Content-Type': TYPES[path.extname(file)] || 'application/octet-stream',
                         'Cache-Control': 'no-cache' });
    res.end(buf);
  });
});

/* ---------------------------------------------------------------- fixture */
/* A seeded random walk: 320 weekday bars ending yesterday. */
function fixtureBars() {
  let seed = 7;
  const rnd = () => { seed = (seed * 16807) % 2147483647; return seed / 2147483647; };
  const days = [];
  const d = new Date(Date.now() - 864e5);
  while (days.length < 320) {
    if (d.getUTCDay() % 6) days.unshift(d.toISOString().slice(0, 10));
    d.setUTCDate(d.getUTCDate() - 1);
  }
  let c = 120;
  return days.map(t => {
    const o = c * (1 + (rnd() - .5) * .02);
    c = o * (1 + (rnd() - .48) * .04);
    const h = Math.max(o, c) * (1 + rnd() * .015), l = Math.min(o, c) * (1 - rnd() * .015);
    return [t, +o.toFixed(2), +h.toFixed(2), +l.toFixed(2), +c.toFixed(2), Math.round(2e7 + rnd() * 3e7)];
  });
}
const BARS = fixtureBars();
const withMarketData = bars => {
  window.MU_TEST_MD = {
    ready: () => true,
    candles: () => Promise.resolve({ bars, er: null }),
    quotes: syms => Promise.resolve(Object.fromEntries(syms.map(s =>
      [s, { p: bars[bars.length - 1][4], c: 0.8, at: Date.now() }]))),
    logo: () => null
  };
};

/* ---------------------------------------------------------------- helpers */
let failures = 0;
const ok = (cond, msg) => { console.log((cond ? '  ✓ ' : '  ✗ ') + msg); if (!cond) failures++; };

/* Errors the page itself causes. Fonts come from Google, which this sandbox
   cannot reach; that is the network here, not the app. */
function watchErrors(page) {
  const errs = [];
  page.on('pageerror', e => errs.push('pageerror: ' + e.message));
  page.on('console', m => {
    if (m.type() !== 'error') return;
    const loc = (m.location() && m.location().url) || '';
    if (/fonts\.(googleapis|gstatic)\.com/.test(loc + m.text())) return;
    errs.push('console: ' + m.text() + (loc ? ' @ ' + loc : ''));
  });
  page.on('requestfailed', r => {
    if (/fonts\.(googleapis|gstatic)\.com/.test(r.url())) return;
    errs.push('requestfailed: ' + r.url());
  });
  return errs;
}
/* The first visit reloads once by itself, when the new worker takes
   control (controllerchange), so this rides over that navigation. */
async function untilControlled(page) {
  for (let i = 0; i < 20; i++) {
    try {
      await page.waitForLoadState('load');
      if (await page.evaluate(() => !!navigator.serviceWorker.controller)) {
        await page.waitForTimeout(300);
        if (await page.evaluate(() => !!navigator.serviceWorker.controller)) return;
      }
    } catch (e) { /* navigated mid-check */ }
    await page.waitForTimeout(300);
  }
  throw new Error('never controlled by the service worker');
}
const shot = async (page, name) => { if (SHOTS) await page.screenshot({ path: path.join(SHOTS, name + '.png') }); };
const tab = (page, name) => page.click(`.tab[data-tab="${name}"]`);

/* ---------------------------------------------------------------- 1: screens */
async function screens(browser, base) {
  const sizes = { phone: { width: 402, height: 874 }, desktop: { width: 1440, height: 900 } };
  for (const [sizeName, viewport] of Object.entries(sizes)) {
    for (const scheme of ['light', 'dark']) {
      for (const data of [true, false]) {
        const label = `${sizeName}/${scheme}/${data ? 'data' : 'no-data'}`;
        const ctx = await browser.newContext({ viewport, colorScheme: scheme, hasTouch: sizeName === 'phone',
                                               isMobile: sizeName === 'phone', locale: 'he-IL' });
        if (data) await ctx.addInitScript(withMarketData, BARS);
        const page = await ctx.newPage();
        const errs = watchErrors(page);
        await page.goto(base);
        await page.waitForSelector('.tab[data-tab="chart"]');
        await shot(page, `${label.replace(/\//g, '-')}-home`);

        // Open a symbol from the search box.
        await page.fill('#q', 'nvda');
        await page.press('#q', 'Enter');
        if (data) {
          await page.waitForSelector('#chart canvas');
          await page.waitForTimeout(300);
          ok(await page.$eval('#cSym', e => e.textContent) === 'NVDA', `${label}: chart opens for NVDA`);
          // An alert line, the averages menu and a drawing tool.
          await page.click('button.tool:has-text("התראה")');
          await page.click('#maMenu summary');
          await page.click('#maMenu summary');
          await page.click('#drawMenu summary');
          await page.click('#drawMenu button:has-text("קו מגמה")');
          await page.click('.draw-hint button');
        } else {
          await page.waitForSelector('#chartMsg:not([hidden])');
          ok(/נתוני שוק/.test(await page.textContent('#chartMsg')), `${label}: explains that market data is missing`);
        }
        await shot(page, `${label.replace(/\//g, '-')}-chart`);
        for (const t of ['active', 'review', 'settings']) {
          await tab(page, t);
          await page.waitForTimeout(250);
          await shot(page, `${label.replace(/\//g, '-')}-${t}`);
        }
        ok(/סווינג פלוס/.test(await page.title()), `${label}: title`);
        ok(!errs.length, `${label}: no console errors` + (errs.length ? '\n      ' + errs.join('\n      ') : ''));
        await ctx.close();
      }
    }
  }
}

/* ---------------------------------------------------------------- 2: side by side */
async function sideBySide(browser, origin) {
  const ctx = await browser.newContext({ viewport: { width: 402, height: 874 } });
  const page = await ctx.newPage();
  const errs = watchErrors(page);
  const storage = () => page.evaluate(() => Object.fromEntries(Object.keys(localStorage).map(k => [k, localStorage.getItem(k)])));
  const cacheNames = () => page.evaluate(() => caches.keys());
  const controlled = async url => {
    await page.goto(url);
    await untilControlled(page);
  };

  // The personal app first, with data of its own.
  await controlled(origin + '/Stocksapp/');
  await page.evaluate(() => {
    localStorage.setItem('sw_watchlist', JSON.stringify(['AAPL', 'MSFT']));
    localStorage.setItem('sw_theme', JSON.stringify('dark'));
    localStorage.setItem('sa_risk', JSON.stringify({ acct: 10000, pct: 1 }));
  });
  await page.reload();
  const oldBefore = await storage();
  const oldCaches = await cacheNames();
  ok(oldCaches.some(n => n.startsWith('swings-')), 'personal app has its cache');

  // Then this app, used for a while.
  await ctx.addInitScript(withMarketData, BARS);
  await controlled(origin + '/Trader/');
  await page.fill('#q', 'NVDA');
  await page.press('#q', 'Enter');
  await page.waitForSelector('#chart canvas');
  await tab(page, 'settings');
  await page.fill('#s-acct', '25000');
  await page.dispatchEvent('#s-acct', 'change');
  await page.click('#themeSeg button[data-v="light"]');
  await page.reload();
  await page.waitForSelector('.tab');

  const after = await storage();
  const mine = Object.keys(after).filter(k => !(k in oldBefore));
  ok(mine.length > 0 && mine.every(k => k.startsWith('mu_')), 'this app writes only mu_ keys: ' + mine.join(', '));
  ok(Object.keys(oldBefore).every(k => after[k] === oldBefore[k]), "the personal app's keys are untouched");
  ok(JSON.parse(after.mu_watchlist).includes('NVDA') && !JSON.parse(after.mu_watchlist).includes('AAPL'),
     'each app keeps its own watchlist');
  const names = await cacheNames();
  ok(oldCaches.every(n => names.includes(n)), "this app's worker left the personal app's cache alone");
  ok(names.some(n => n.startsWith('swingplus-')), 'this app has its own cache');
  const scopes = await page.evaluate(() => navigator.serviceWorker.getRegistrations().then(r => r.map(x => x.scope).sort()));
  ok(scopes.length === 2 && scopes[0].endsWith('/Stocksapp/') && scopes[1].endsWith('/Trader/'),
     'two service workers, each scoped to its own app: ' + scopes.join(', '));
  ok(await page.evaluate(() => document.documentElement.dataset.theme) === 'light', 'this app uses its own theme');

  // And the personal app again: same data, still dark.
  await page.goto(origin + '/Stocksapp/');
  await page.waitForSelector('.tab');
  ok(await page.evaluate(() => document.documentElement.dataset.theme) === 'dark', "the personal app keeps its own theme");
  const oldAfter = await storage();
  ok(Object.keys(oldBefore).every(k => oldAfter[k] === oldBefore[k]), "the personal app's data is the same after");
  const ours = errs.filter(e => e.includes('/Trader/'));
  ok(!ours.length, 'no errors from this app' + (ours.length ? '\n      ' + ours.join('\n      ') : ''));
  await ctx.close();
}

/* ---------------------------------------------------------------- 3: update flow */
async function updateFlow(browser, base) {
  const ctx = await browser.newContext({ viewport: { width: 402, height: 874 } });
  const page = await ctx.newPage();
  const errs = watchErrors(page);
  await page.goto(base);
  await untilControlled(page);
  ok(await page.isHidden('#update-modal'), 'no update dialog while nothing changed');

  // A new build: sw.js changes by its VERSION, as stamp_assets.py does.
  const swPath = path.join(APP, 'sw.js');
  const src = fs.readFileSync(swPath, 'utf8');
  fs.writeFileSync(swPath, src.replace(/const VERSION = "[^"]*"/, 'const VERSION = "testupdate"'));
  await page.evaluate(() => navigator.serviceWorker.getRegistration().then(r => r.update()));
  await page.waitForSelector('#update-modal:not([hidden])', { timeout: 10000 });
  ok(true, 'a new sw.js shows the update dialog');
  await shot(page, 'update-dialog');

  await page.click('#update-later');
  ok(await page.isHidden('#update-modal'), '"later" closes it');

  await page.reload();     // the waiting worker is offered again on the next load
  await page.waitForSelector('#update-modal:not([hidden])', { timeout: 10000 });
  await Promise.all([page.waitForEvent('load'), page.click('#update-btn')]);
  await page.waitForFunction(() => !!navigator.serviceWorker.controller);
  const names = await page.evaluate(() => caches.keys());
  ok(names.includes('swingplus-testupdate') && !names.some(n => n.startsWith('swingplus-') && n !== 'swingplus-testupdate'),
     '"update now" reloads into the new version and drops the old cache');
  fs.writeFileSync(swPath, src);
  ok(!errs.length, 'update flow: no console errors' + (errs.length ? '\n      ' + errs.join('\n      ') : ''));
  await ctx.close();
}

(async () => {
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  // localhost, not 127.0.0.1: both are secure contexts, but this reads like Pages.
  const origin = 'http://localhost:' + server.address().port;
  const browser = await chromium.launch();
  try {
    console.log('Screens'); await screens(browser, origin + '/Trader/');
    if (OLD) { console.log('Side by side with the personal app'); await sideBySide(browser, origin); }
    else console.log('Side by side: skipped (no --old)');
    console.log('Update flow'); await updateFlow(browser, origin + '/Trader/');
  } finally {
    await browser.close();
    server.close();
    fs.rmSync(TMP, { recursive: true, force: true });
  }
  console.log(failures ? `\n${failures} failed` : '\nall passed');
  process.exit(failures ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
