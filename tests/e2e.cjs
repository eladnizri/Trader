/* End-to-end checks for Swing Plus, run with plain node (Playwright is
 * installed globally in the dev container):
 *
 *   node tests/e2e.cjs --users users.json [--old dir] [--shots dir] [--delete-b]
 *
 * users.json holds two test accounts that exist in the Supabase project:
 *   {"a": {"email": "...", "pw": "..."}, "b": {"email": "...", "pw": "..."}}
 * It is never committed. --delete-b deletes account b through the app, so it
 * has to be created again before the next run with that flag.
 *
 * What it checks:
 *   1. The sign-in screen: shown when signed out, errors in plain Hebrew.
 *      Creating an account from the link signs straight in; the test then
 *      deletes that account through the app.
 *   2. Every screen, on a phone (402x874) and a computer (1440x900), light
 *      and dark, with and without market data: no console errors.
 *   3. Two devices of one person stay in sync, including edits made on both
 *      at once; another person sees none of it; signing out leaves nothing
 *      of the person on the device; deleting the account works.
 *   4. With --old: the personal app and this one, side by side on one origin
 *      as on GitHub Pages, do not touch each other's storage, caches or
 *      service workers.
 *   5. The update flow: a new sw.js shows the "new version" dialog, and
 *      "update now" reloads into the new version.
 *   6. Market data: connecting keys in Settings, a bad key, a spent quota
 *      (simulated), and with --live real Twelve Data and Finnhub calls.
 *      --live expects the network to add the real keys itself (the cloud
 *      environment's network secrets): the test types placeholders and
 *      strips them from each request.
 *
 * The app is served from a temporary copy so the update test can change
 * sw.js without touching the working tree.
 */
'use strict';
const { chromium, devices } = require('playwright');
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

const ROOT = path.resolve(__dirname, '..');
const args = process.argv.slice(2);
const arg = k => { const i = args.indexOf(k); return i >= 0 ? args[i + 1] : null; };
const OLD = arg('--old');
const SHOTS = arg('--shots');
const USERS = arg('--users') ? JSON.parse(fs.readFileSync(arg('--users'), 'utf8')) : null;
const DELETE_B = args.includes('--delete-b');
const LIVE = args.includes('--live');
if (SHOTS) fs.mkdirSync(SHOTS, { recursive: true });
if (!USERS) { console.error('--users is required: the app cannot be used signed out'); process.exit(2); }

/* ---------------------------------------------------------------- serving */
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'swingplus-'));
const APP = path.join(TMP, 'Trader');
fs.cpSync(ROOT, APP, { recursive: true, filter: s => !/[\\/](\.git|tests|node_modules|supabase)([\\/]|$)/.test(s) });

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
const PHONE = { width: 402, height: 874 };

/* Errors the page itself causes. Fonts come from Google, which this sandbox
   cannot reach; that is the network here, not the app. A wrong password is
   a 400 from the auth server, which the browser logs; the sign-in test
   expects exactly that. */
function watchErrors(page, { allow400 } = {}) {
  const errs = [];
  const ignore = s => /fonts\.(googleapis|gstatic)\.com/.test(s) ||
    (allow400 && /status of (400|422)/.test(s));
  page.on('pageerror', e => errs.push('pageerror: ' + e.message));
  page.on('console', m => {
    if (m.type() !== 'error') return;
    const loc = (m.location() && m.location().url) || '';
    if (ignore(loc + ' ' + m.text())) return;
    errs.push('console: ' + m.text() + (loc ? ' @ ' + loc : ''));
  });
  page.on('requestfailed', r => {
    if (ignore(r.url())) return;
    errs.push('requestfailed: ' + r.url() + ' ' + (r.failure() || {}).errorText);
  });
  return errs;
}
const noErrors = (errs, label) =>
  ok(!errs.length, label + ': no console errors' + (errs.length ? '\n      ' + errs.join('\n      ') : ''));
const shot = async (page, name) => { if (SHOTS) await page.screenshot({ path: path.join(SHOTS, name + '.png') }); };
const tab = (page, name) => page.click(`.tab[data-tab="${name}"]`);

/* The first visit reloads once by itself, when the new worker takes
   control (controllerchange), so this rides over that navigation. */
async function untilControlled(page) {
  for (let i = 0; i < 30; i++) {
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

/* Signs in through the form and waits for the first sync. */
async function signIn(page, u) {
  await page.waitForSelector('#auth', { state: 'visible' });
  await page.fill('#authEmail', u.email);
  await page.fill('#authPw', u.pw);
  await page.click('#authBtn');
  await page.waitForFunction(() => !document.documentElement.classList.contains('signed-out'), null, { timeout: 15000 });
  await synced(page);
}
async function synced(page) {
  await page.waitForFunction(() => typeof SST !== 'undefined' && SST.state === 'ok' && !SST_RUN, null, { timeout: 15000 });
}
/* A focused field holds back the other device's changes (the app does not
   rewrite the screen under someone typing), so leave the field first, as a
   person does when done typing. */
async function syncNow(page) {
  await page.evaluate(() => { if (document.activeElement) document.activeElement.blur(); return syncState(); });
  await synced(page);
}
async function openSym(page, sym) {
  await tab(page, 'chart');
  if (await page.isVisible('#chartBox')) await page.evaluate(() => backToList());
  await page.fill('#q', sym);
  await page.press('#q', 'Enter');
  await page.waitForFunction(s => WATCHLIST.includes(s), sym);
}
const watchlist = page => page.evaluate(() => WATCHLIST.slice());

/* ---------------------------------------------------------------- 1: sign-in */
async function signInScreen(browser, base) {
  const ctx = await browser.newContext({ viewport: PHONE, locale: 'he-IL' });
  const page = await ctx.newPage();
  const errs = watchErrors(page, { allow400: true });
  await page.goto(base);
  await page.waitForSelector('#auth', { state: 'visible' });
  ok(await page.evaluate(() => getComputedStyle(document.querySelector('.app')).visibility) === 'hidden',
     'signed out: the app is hidden behind the sign-in screen');
  await shot(page, 'signin');
  await page.click('#authBtn');
  ok(/מייל וסיסמה/.test(await page.textContent('#authErr')), 'empty form: asks for email and password');
  await page.fill('#authEmail', USERS.a.email);
  await page.fill('#authPw', 'not-the-password');
  await page.waitForTimeout(1600);     // the button is held for 1.5s after a tap
  await page.click('#authBtn');
  await page.waitForFunction(() => /לא נכונים/.test(document.querySelector('#authErr').textContent), null, { timeout: 15000 });
  ok(true, 'wrong password: "המייל או הסיסמה לא נכונים"');
  await shot(page, 'signin-error');
  noErrors(errs, 'sign-in screen');
  await ctx.close();
}

/* Open sign-up: a new account is in at once, and a taken email is refused.
   Skipped while the project still asks for email confirmation. */
async function signUpFlow(browser, base) {
  const ctx = await browser.newContext({ viewport: PHONE, locale: 'he-IL' });
  const page = await ctx.newPage();
  const errs = watchErrors(page, { allow400: true });
  await page.goto(base);
  await page.waitForSelector('#auth', { state: 'visible' });
  const st = await page.evaluate(() => fetch(SB_URL + '/auth/v1/settings', { headers: { apikey: SB_KEY } }).then(r => r.json()));
  if (st.disable_signup || !st.mailer_autoconfirm) {
    console.log(`  - sign-up: skipped (project settings: sign-up ${st.disable_signup ? 'off' : 'on'}, ` +
                `confirm email ${st.mailer_autoconfirm ? 'off' : 'on'})`);
    await ctx.close();
    return;
  }
  await page.click('#authSwitch');
  ok(await page.textContent('#authBtn') === 'יצירת חשבון', 'the form switches to "create account"');
  await shot(page, 'signup');

  // A taken email.
  await page.fill('#authEmail', USERS.a.email);
  await page.fill('#authPw', 'some-long-password');
  await page.click('#authBtn');
  await page.waitForFunction(() => /כבר יש חשבון/.test(document.querySelector('#authErr').textContent), null, { timeout: 15000 });
  ok(true, 'an email that already has an account: "כבר יש חשבון"');

  // A new one: straight in.
  const email = `swingplus-signup-${Date.now()}@example.com`;
  await page.waitForTimeout(1600);
  await page.fill('#authEmail', email);
  await page.fill('#authPw', 'pw-' + Math.random().toString(36).slice(2) + '-x');
  await page.click('#authBtn');
  await page.waitForFunction(() => !document.documentElement.classList.contains('signed-out'), null, { timeout: 15000 });
  await synced(page);
  ok(true, 'a new account is signed in at once, with no confirmation email');

  // First steps: the real settings cards, one at a time, each skippable.
  await page.waitForSelector('#onb:not([hidden])', { timeout: 10000 });
  ok(/ברוך הבא/.test(await page.textContent('#onbT')), 'a new account gets the first steps');
  await shot(page, 'onb-1-hello');
  await page.click('#onbFoot button');
  ok(await page.isVisible('#onb #mdCard #mdIn-td') && await page.isVisible('#onb #mdIn-fh'), 'step 1: connect market data (the settings card itself)');
  await shot(page, 'onb-2-md');
  await page.click('#onbFoot button');
  // (This headless browser answers "blocked" to every site, so the card says that.)
  ok(await page.isVisible('#onb #pushCard #pushBox .badge') &&
     /הפעל התראות|חסום/.test(await page.textContent('#onb #pushBox')), 'step 2: notifications (the settings card itself)');
  await shot(page, 'onb-3-push');
  await page.click('#onbFoot button');
  await page.fill('#onb #s-acct', '30000');
  await page.fill('#onb #s-pct', '0.5');
  ok(/\$150/.test(await page.evaluate(() => { document.activeElement.blur(); return document.querySelector('#riskHint').textContent; })),
    'step 3: risk, with the amount per trade');
  await shot(page, 'onb-4-risk');
  await page.click('#onbFoot button');
  ok(/הכל מוכן/.test(await page.textContent('#onbT')) && /הוסף מניה ראשונה/.test(await page.textContent('#onbFoot')), 'last: "add a first stock"');
  await shot(page, 'onb-5-done');
  await page.click('#onbFoot button');
  ok(await page.isHidden('#onb') && await page.evaluate(() => TAB === 'chart' && document.activeElement.id === 'q'),
    'it closes on the search box, ready to type a symbol');
  ok(await page.evaluate(() => JSON.stringify(store.get(K.risk))) === JSON.stringify({ acct: 30000, pct: 0.5 }), 'the risk typed in step 3 is saved');
  const order = await page.evaluate(() => [...document.querySelectorAll('#p-settings > .card')].map(c => c.id || c.querySelector('.card-t').textContent.trim().split(' ')[0]));
  ok(order.join() === 'חשבון,mdCard,pushCard,riskCard,ערכת', 'the cards are back in settings, in order: ' + order.join(', '));
  await page.waitForFunction(() => SB.auth.getUser().then(r => r.data.user.user_metadata.onboarded === true), null, { timeout: 10000, polling: 1000 });
  ok(true, 'the account is marked, so the first steps are not offered again');
  await page.evaluate(() => { document.activeElement.blur(); });
  ok(await page.isVisible('#chartEmpty button:has-text("הוסף מניה ראשונה")'), 'the empty watchlist offers one action: "הוסף מניה ראשונה"');
  await shot(page, 'empty-watchlist');
  await page.reload();
  await page.waitForSelector('.tab[data-tab="chart"]');
  await synced(page);
  await page.waitForTimeout(1500);
  ok(await page.isHidden('#onb'), 'not offered again after a reload');
  // Skipping all of it leaves everything where it was.
  await page.evaluate(() => startOnboarding());
  await page.click('#onbFoot button');
  await page.click('#onbSkip');
  ok(await page.isHidden('#onb') && await page.evaluate(() => !!document.querySelector('#p-settings > #mdCard')), '"דלג על הכל" closes it and puts the card back');
  await tab(page, 'settings');
  ok((await page.textContent('#acctBox')).includes(email), 'settings shows the new account');

  // And gone again, through the app.
  await page.click('#acctBox button.danger');
  await Promise.all([page.waitForEvent('load', { timeout: 20000 }), page.click('#acctBox button.confirm')]);
  await page.waitForSelector('#auth', { state: 'visible' });
  ok(true, 'the new account deleted itself through settings');
  noErrors(errs, 'sign-up');
  await ctx.close();
}

/* An iPhone in Safari: install first, or go on in the browser. */
async function installGuide(browser, base) {
  const ctx = await browser.newContext({ ...devices['iPhone 13'], locale: 'he-IL' });
  const page = await ctx.newPage();
  const errs = watchErrors(page);
  await page.goto(base);
  await page.waitForSelector('#auth', { state: 'visible' });
  ok(await page.isVisible('#authInstall') && await page.isHidden('#authEmail'), 'iPhone in Safari: the install guide comes before the sign-in');
  await shot(page, 'install-guide');
  await page.click('#authInstall button');
  ok(await page.isHidden('#authInstall') && await page.isVisible('#authEmail'), '"המשך בדפדפן" shows the sign-in');
  await page.reload();
  await page.waitForSelector('#auth', { state: 'visible' });
  ok(await page.isVisible('#authEmail'), 'and remembers the choice');
  noErrors(errs, 'install guide');
  await ctx.close();
}

/* ---------------------------------------------------------------- 2: screens */
async function screens(browser, base, storageState) {
  const sizes = { phone: PHONE, desktop: { width: 1440, height: 900 } };
  for (const [sizeName, viewport] of Object.entries(sizes)) {
    for (const scheme of ['light', 'dark']) {
      for (const data of [true, false]) {
        const label = `${sizeName}/${scheme}/${data ? 'data' : 'no-data'}`;
        const ctx = await browser.newContext({ viewport, colorScheme: scheme, hasTouch: sizeName === 'phone',
                                               isMobile: sizeName === 'phone', locale: 'he-IL', storageState });
        if (data) await ctx.addInitScript(withMarketData, BARS);
        const page = await ctx.newPage();
        const errs = watchErrors(page);
        await page.goto(base);
        await page.waitForSelector('.tab[data-tab="chart"]');
        await synced(page);
        await tab(page, 'chart');
        await shot(page, `${label.replace(/\//g, '-')}-home`);

        await page.fill('#q', 'nvda');
        await page.press('#q', 'Enter');
        if (data) {
          await page.waitForSelector('#chart canvas');
          await page.waitForTimeout(300);
          ok(await page.$eval('#cSym', e => e.textContent) === 'NVDA', `${label}: chart opens for NVDA`);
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
        ok(/swingplus-test-a/.test(await page.textContent('#acctBox')), `${label}: settings shows the account`);
        if (data) {
          await page.evaluate(() => startOnboarding());
          for (let i = 0; i < 5; i++) {
            await shot(page, `${label.replace(/\//g, '-')}-onb-${i + 1}`);
            if (i < 4) await page.click('#onbFoot button');
          }
          await page.click('#onbFoot button');
          ok(await page.isHidden('#onb'), `${label}: first steps open and close`);
        }
        noErrors(errs, label);
        await ctx.close();
      }
    }
  }
}

/* The app's trailing stop and earnings advice come from shared/logic.js,
   the same module the alert server runs. */
async function sharedLogic(browser, base, storageState) {
  const ctx = await browser.newContext({ viewport: PHONE, storageState });
  await ctx.addInitScript(withMarketData, BARS);
  const page = await ctx.newPage();
  const errs = watchErrors(page);
  await page.goto(base);
  await page.waitForSelector('.tab[data-tab="chart"]');
  await page.fill('#q', 'nvda');
  await page.press('#q', 'Enter');
  await page.waitForSelector('#chart canvas');
  const r = await page.evaluate(() => {
    const bars = barsOf('NVDA'), p = priceOf('NVDA');
    for (let back = 15; back < 200; back += 5) {
      const b = bars[bars.length - back];
      const t = { s: 'NVDA', entry: b.close, stop: +(b.close * 0.92).toFixed(2), stop0: +(b.close * 0.92).toFixed(2), opened: b.time };
      const app = trailFor(t);
      if (app.length) {
        return { loaded: typeof SL === 'object', app, shared: SL.trailFor(t, p, bars),
                 advice: earningsAdvice(t, p), plain: SL.earningsAdvice(t, p) };
      }
    }
    return { loaded: typeof SL === 'object', app: [] };
  });
  ok(r.loaded, 'the shared logic module is loaded (window.SL)');
  ok(r.app.length > 0 && JSON.stringify(r.app) === JSON.stringify(r.shared),
    'the app\'s trailing-stop suggestion is the shared one: ' + (r.app[0] ? r.app[0].label + ' $' + r.app[0].p : 'none'));
  ok(r.advice && r.advice.replace(/<[^>]+>/g, '').replace('\u2212', '-').replace(/^כרגע ([+-]?)([\d.]+)R/, 'כרגע $1$2R')
    .slice(-30) === r.plain.slice(-30), 'the earnings advice wording is the server\'s');
  noErrors(errs, 'shared logic');
  await ctx.close();
}

/* ---------------------------------------------------------------- 3: accounts */
async function accounts(browser, base) {
  const device = async () => {
    const ctx = await browser.newContext({ viewport: PHONE, locale: 'he-IL' });
    await ctx.addInitScript(withMarketData, BARS);
    const page = await ctx.newPage();
    const errs = watchErrors(page);
    await page.goto(base);
    return { ctx, page, errs };
  };

  // Device 1: a fresh start for user A.
  const d1 = await device();
  await signIn(d1.page, USERS.a);
  await d1.page.evaluate(async () => {
    await SB.from('user_state').delete().eq('user_id', USER.id);
    clearLocal();
    store.set(K.uid, USER.id);
  });
  await d1.page.reload();
  await synced(d1.page);
  await openSym(d1.page, 'NVDA');
  await tab(d1.page, 'settings');
  await d1.page.fill('#s-acct', '25000');
  await d1.page.fill('#s-pct', '1');
  await d1.page.dispatchEvent('#s-acct', 'change');
  await d1.page.evaluate(() => document.activeElement.blur());
  await d1.page.waitForTimeout(1800);         // queueState waits 1.5s
  await synced(d1.page);
  ok(await d1.page.textContent('#syncBadge') === 'מסונכרן', 'device 1: badge says synced');

  // Device 2, same person: gets it all at sign-in.
  const d2 = await device();
  await signIn(d2.page, USERS.a);
  ok((await watchlist(d2.page)).includes('NVDA'), 'device 2 sees the watchlist from device 1');
  ok((await d2.page.evaluate(() => riskCfg().acct)) === 25000, 'device 2 sees the risk settings from device 1');

  // A change on device 2 reaches device 1.
  await openSym(d2.page, 'AAPL');
  await d2.page.waitForTimeout(1800);
  await synced(d2.page);
  await syncNow(d1.page);
  ok((await watchlist(d1.page)).includes('AAPL'), 'a symbol added on device 2 appears on device 1');

  // Both edit at once: each adds its own alert before either syncs.
  await Promise.all([
    d1.page.evaluate(() => { ALERTS.push({ id: 1001, s: 'NVDA', p: 100, d: 'below' }); store.set(K.alerts, ALERTS); }),
    d2.page.evaluate(() => { ALERTS.push({ id: 2002, s: 'AAPL', p: 300, d: 'above' }); store.set(K.alerts, ALERTS); })
  ]);
  await Promise.all([syncNow(d1.page), syncNow(d2.page)]);
  await Promise.all([syncNow(d1.page), syncNow(d2.page)]);
  const ids = p => p.evaluate(() => ALERTS.map(a => a.id).sort());
  const [a1, a2] = [await ids(d1.page), await ids(d2.page)];
  ok(JSON.stringify(a1) === JSON.stringify([1001, 2002]) && JSON.stringify(a2) === JSON.stringify([1001, 2002]),
     'edits made on both devices at once are both kept: ' + JSON.stringify(a1) + ' / ' + JSON.stringify(a2));

  // A delete travels too.
  await d1.page.evaluate(() => removeFromWatchlist('AAPL'));
  await d1.page.waitForTimeout(1800);
  await synced(d1.page);
  await syncNow(d2.page);
  ok(!(await watchlist(d2.page)).includes('AAPL'), 'a symbol removed on device 1 is gone on device 2');

  // A quiet sync writes nothing.
  const v0 = await d1.page.evaluate(async () => (await SB.from('user_state').select('version').single()).data.version);
  await syncNow(d1.page);
  await syncNow(d2.page);
  const v1 = await d1.page.evaluate(async () => (await SB.from('user_state').select('version').single()).data.version);
  ok(v0 === v1, `syncing with nothing changed does not write (version ${v0} → ${v1})`);

  // Another person: sees nothing of A's, and cannot reach A's row.
  const d3 = await device();
  await signIn(d3.page, USERS.b);
  ok(!(await watchlist(d3.page)).includes('NVDA'), "user B does not see user A's watchlist");
  const leak = await d3.page.evaluate(async () => {
    const all = await SB.from('user_state').select('user_id');
    const upd = await SB.from('user_state').update({ state: {} }).neq('user_id', USER.id).select('user_id');
    return { rows: (all.data || []).filter(r => r.user_id !== USER.id).length, upd: (upd.data || []).length };
  });
  ok(leak.rows === 0 && leak.upd === 0, "user B can neither read nor change user A's row");

  // Sign out on device 1: two taps, and nothing of A's is left on it.
  await tab(d1.page, 'settings');
  await d1.page.click('#acctBox button:has-text("התנתק")');
  await Promise.all([d1.page.waitForEvent('load'), d1.page.click('#acctBox button.confirm')]);
  await d1.page.waitForSelector('#auth', { state: 'visible' });
  const left = await d1.page.evaluate(() => ['mu_watchlist', 'mu_alerts', 'mu_risk', 'mu_sbase', 'mu_uid', 'mu_auth']
    .filter(k => localStorage.getItem(k) != null));
  ok(!left.length, 'signing out leaves none of the person\'s data on the device' + (left.length ? ': ' + left : ''));

  // B on the device A just left: none of A's.
  await signIn(d1.page, USERS.b);
  ok(!(await watchlist(d1.page)).includes('NVDA'), "user B on user A's old device sees none of A's data");
  await shot(d1.page, 'account-b');

  if (DELETE_B) {
    await tab(d1.page, 'settings');
    await d1.page.click('#acctBox button.danger');
    await Promise.all([d1.page.waitForEvent('load', { timeout: 20000 }), d1.page.click('#acctBox button.confirm')]);
    await d1.page.waitForSelector('#auth', { state: 'visible' });
    ok(true, 'deleting the account returns to the sign-in screen');
    await d1.page.waitForTimeout(500);
    await d1.page.fill('#authEmail', USERS.b.email);
    await d1.page.fill('#authPw', USERS.b.pw);
    d1.errs.length = 0;
    await d1.page.click('#authBtn');
    await d1.page.waitForFunction(() => /לא נכונים/.test(document.querySelector('#authErr').textContent), null, { timeout: 15000 });
    ok(true, 'a deleted account can no longer sign in');
    d1.errs.splice(0, d1.errs.length, ...d1.errs.filter(e => !/status of 400/.test(e)));
  } else console.log('  - account deletion: skipped (no --delete-b)');

  for (const [n, d] of [['device 1', d1], ['device 2', d2], ['device 3', d3]]) { noErrors(d.errs, n); await d.ctx.close(); }
}

/* ---------------------------------------------------------------- 4: side by side */
async function sideBySide(browser, origin, storageState) {
  const ctx = await browser.newContext({ viewport: PHONE, storageState });
  const page = await ctx.newPage();
  const errs = watchErrors(page);
  const storage = () => page.evaluate(() => Object.fromEntries(Object.keys(localStorage).map(k => [k, localStorage.getItem(k)])));
  const cacheNames = () => page.evaluate(() => caches.keys());
  const controlled = async url => { await page.goto(url); await untilControlled(page); };

  await controlled(origin + '/Stocksapp/');
  await page.evaluate(() => {
    localStorage.setItem('sw_watchlist', JSON.stringify(['AAPL', 'MSFT']));
    localStorage.setItem('sw_theme', JSON.stringify('dark'));
    localStorage.setItem('sa_risk', JSON.stringify({ acct: 10000, pct: 1 }));
  });
  await page.reload();
  const oldBefore = Object.fromEntries(Object.entries(await storage()).filter(([k]) => !k.startsWith('mu_')));
  const oldCaches = await cacheNames();
  ok(oldCaches.some(n => n.startsWith('swings-')), 'personal app has its cache');

  await ctx.addInitScript(withMarketData, BARS);
  await controlled(origin + '/Trader/');
  await synced(page);
  await openSym(page, 'NVDA');
  await tab(page, 'settings');
  await page.click('#themeSeg button[data-v="light"]');
  await page.reload();
  await page.waitForSelector('.tab');

  const after = await storage();
  const mine = Object.keys(after).filter(k => !(k in oldBefore));
  ok(mine.length > 0 && mine.every(k => k.startsWith('mu_')), 'this app writes only mu_ keys: ' + mine.join(', '));
  ok(Object.keys(oldBefore).every(k => after[k] === oldBefore[k]), "the personal app's keys are untouched");
  ok(JSON.parse(after.mu_watchlist).includes('NVDA') && !JSON.parse(after.mu_watchlist).includes('MSFT'),
     'each app keeps its own watchlist');
  const names = await cacheNames();
  ok(oldCaches.every(n => names.includes(n)), "this app's worker left the personal app's cache alone");
  ok(names.some(n => n.startsWith('swingplus-')), 'this app has its own cache');
  const scopes = await page.evaluate(() => navigator.serviceWorker.getRegistrations().then(r => r.map(x => x.scope).sort()));
  ok(scopes.length === 2 && scopes[0].endsWith('/Stocksapp/') && scopes[1].endsWith('/Trader/'),
     'two service workers, each scoped to its own app: ' + scopes.join(', '));
  ok(await page.evaluate(() => document.documentElement.dataset.theme) === 'light', 'this app uses its own theme');

  await page.goto(origin + '/Stocksapp/');
  await page.waitForSelector('.tab');
  ok(await page.evaluate(() => document.documentElement.dataset.theme) === 'dark', 'the personal app keeps its own theme');
  const oldAfter = await storage();
  ok(Object.keys(oldBefore).every(k => oldAfter[k] === oldBefore[k]), "the personal app's data is the same after");
  const ours = errs.filter(e => e.includes('/Trader/') || e.includes('supabase'));
  ok(!ours.length, 'no errors from this app' + (ours.length ? '\n      ' + ours.join('\n      ') : ''));
  await ctx.close();
}

/* ---------------------------------------------------------------- 5: update flow */
async function updateFlow(browser, base, storageState) {
  const ctx = await browser.newContext({ viewport: PHONE, storageState });
  const page = await ctx.newPage();
  const errs = watchErrors(page);
  await page.goto(base);
  await untilControlled(page);
  ok(await page.isHidden('#update-modal'), 'no update dialog while nothing changed');

  const swPath = path.join(APP, 'sw.js');
  const src = fs.readFileSync(swPath, 'utf8');
  fs.writeFileSync(swPath, src.replace(/const VERSION = "[^"]*"/, 'const VERSION = "testupdate"'));
  await page.evaluate(() => navigator.serviceWorker.getRegistration().then(r => r.update()));
  await page.waitForSelector('#update-modal:not([hidden])', { timeout: 10000 });
  ok(true, 'a new sw.js shows the update dialog');
  await shot(page, 'update-dialog');

  await page.click('#update-later');
  ok(await page.isHidden('#update-modal'), '"later" closes it');

  await page.reload();
  await page.waitForSelector('#update-modal:not([hidden])', { timeout: 10000 });
  await Promise.all([page.waitForEvent('load'), page.click('#update-btn')]);
  await untilControlled(page);
  const names = await page.evaluate(() => caches.keys());
  ok(names.includes('swingplus-testupdate') && !names.some(n => n.startsWith('swingplus-') && n !== 'swingplus-testupdate'),
     '"update now" reloads into the new version and drops the old cache');
  ok(await page.evaluate(() => !document.documentElement.classList.contains('signed-out')), 'still signed in after the update');
  fs.writeFileSync(swPath, src);
  noErrors(errs, 'update flow');
  await ctx.close();
}

/* ---------------------------------------------------------------- 6: market data */
async function connectKeys(page, td, fh) {
  await tab(page, 'settings');
  for (const [p, key] of [['td', td], ['fh', fh]]) {
    if (!key) continue;
    await page.fill('#mdIn-' + p, key);
    await page.click(`#mdIn-${p} >> xpath=ancestor::div[contains(@class,"md-row")]//button[contains(.,"חבר")]`);
  }
}
async function removeKeys(page) {
  await tab(page, 'settings');
  for (let i = 0; i < 2; i++) {
    const b = page.locator('#mdBox button:has-text("הסר")').first();
    if (!(await b.count())) break;
    await b.click();
    await page.locator('#mdBox button.confirm').click();
    await page.waitForTimeout(1500);
  }
}

/* Twelve Data and Finnhub answered by the test: a bad key and a spent quota. */
async function marketDataErrors(browser, base, storageState) {
  const ctx = await browser.newContext({ viewport: PHONE, locale: 'he-IL', storageState });
  let usageAsks = 0;
  await ctx.route('https://api.twelvedata.com/**', route => {
    const u = new URL(route.request().url());
    const key = u.searchParams.get('apikey');
    if (key !== 'bad-key-0000' && u.pathname === '/api_usage') usageAsks++;
    const body = key === 'bad-key-0000'
      ? { code: 401, message: 'apikey parameter is incorrect', status: 'error' }
      : u.pathname === '/api_usage' ? { daily_usage: 795, plan_daily_limit: 800, plan_category: 'basic' }
      : u.pathname === '/time_series'
        ? { code: 429, message: 'You have run out of API credits for the day.', status: 'error' }
        : { data: [] };
    route.fulfill({ status: 200, contentType: 'application/json', headers: { 'access-control-allow-origin': '*' }, body: JSON.stringify(body) });
  });
  await ctx.route('https://finnhub.io/**', route => route.fulfill({ status: 401, contentType: 'application/json',
    headers: { 'access-control-allow-origin': '*' }, body: '{"error":"Invalid API key."}' }));
  const page = await ctx.newPage();
  const errs = watchErrors(page);
  await page.goto(base);
  await synced(page);
  await page.evaluate(() => { localStorage.removeItem('mu_mdkeys'); renderMd(true); });

  await connectKeys(page, 'bad-key-0000', 'bad-fh-key-0000');
  await page.waitForFunction(() => /לא תקין/.test(document.querySelector('#mdErr-td').textContent) &&
                                   /לא תקין/.test(document.querySelector('#mdErr-fh').textContent));
  ok(true, 'a bad key, either provider: "המפתח לא תקין"');
  await shot(page, 'md-badkey');

  // A good key, then a day with no credits left: the chart says so plainly.
  await page.fill('#mdIn-td', 'good-key-0000');
  await page.click('#mdBox .md-row:first-child button:has-text("חבר")');
  await page.waitForFunction(() => !!mdKeys().td, null, { timeout: 15000 });
  ok(/נוצלו היום/.test(await page.textContent('#mdBox')), 'connected: settings shows the day\'s usage');
  await tab(page, 'chart');
  await page.fill('#q', 'ZZZT');
  await page.press('#q', 'Enter');
  await page.waitForFunction(() => /מכסה היומית/.test(document.querySelector('#chartMsg').textContent), null, { timeout: 15000 });
  ok(true, 'a spent quota: "הגעת למכסה היומית של Twelve Data"');
  await shot(page, 'md-quota');
  // Asking Twelve Data for the usage costs a credit: not on every visit.
  for (let i = 0; i < 2; i++) { await tab(page, 'settings'); await page.waitForTimeout(300); await tab(page, 'chart'); }
  await page.reload();
  await synced(page);
  await tab(page, 'settings');
  await page.waitForTimeout(1000);
  const shown = +((await page.textContent('#tdUse')).match(/\d+/) || [0])[0];
  ok(usageAsks === 1 && shown >= 795,
    `the usage is asked once (at connect), not on each visit or launch (asked ${usageAsks}, shows ${shown})`);
  await removeKeys(page);
  noErrors(errs.filter(e => !/status of 401/.test(e)), 'market-data errors');
  await ctx.close();
}

/* The real providers, through the environment's injected keys. */
async function marketDataLive(browser, base, storageState) {
  const ctx = await browser.newContext({ viewport: PHONE, locale: 'he-IL', storageState });
  const calls = {};
  for (const [host, param] of [['https://api.twelvedata.com/**', 'apikey'], ['https://finnhub.io/**', 'token']]) {
    await ctx.route(host, route => {
      const u = new URL(route.request().url());
      u.searchParams.delete(param);
      calls[u.pathname] = (calls[u.pathname] || 0) + 1;
      route.continue({ url: u.toString() });
    });
  }
  const page = await ctx.newPage();
  const errs = watchErrors(page);
  await page.goto(base);
  await synced(page);
  await page.evaluate(() => { localStorage.removeItem('mu_mdkeys'); localStorage.removeItem('mu_logos'); renderMd(true); });
  await connectKeys(page, 'proxy-injected-td', 'proxy-injected-fh');
  await page.waitForFunction(() => mdKeys().td && mdKeys().fh, null, { timeout: 20000 });
  ok(true, 'both real keys connect');
  const server = await page.evaluate(async () => (await SB.from('market_keys').select('provider, hint')).data);
  ok(server.length === 2 && !JSON.stringify(server).includes('proxy-injected'), 'the server keeps the keys, showing only their last characters');

  // Search, then the chart from real candles.
  await tab(page, 'chart');
  if (await page.isVisible('#chartBox')) await page.evaluate(() => backToList());
  await page.fill('#q', 'AAP');
  await page.waitForSelector('#sugg:not([hidden]) .sugg-i', { timeout: 15000 });
  ok((await page.textContent('#sugg')).includes('AAPL'), 'search suggests AAPL for "AAP"');
  await page.click('#sugg .sugg-i:has-text("AAPL")');
  await page.waitForSelector('#chart canvas', { timeout: 30000 });
  await page.waitForFunction(() => CANDLES.AAPL && CANDLES.AAPL.bars.length > 200, null, { timeout: 30000 });
  const info = await page.evaluate(() => ({ n: CANDLES.AAPL.bars.length, last: CANDLES.AAPL.bars.at(-1).time,
    px: document.querySelector('#cPx').textContent, er: CANDLES.AAPL.er, want: lastSession() }));
  ok(info.n > 200 && info.last <= info.want, `real candles: ${info.n} days, the last ${info.last} (no unfinished day)`);
  await page.waitForFunction(() => /\$/.test(document.querySelector('#cPx').textContent), null, { timeout: 20000 });
  ok(true, 'a live price from Finnhub: ' + (await page.textContent('#cPx')));
  ok(!!(info.er && info.er.d), 'earnings date from Finnhub: ' + JSON.stringify(info.er));
  await shot(page, 'live-chart');

  // Opening it again uses the cache: no new candle call.
  const before = calls['/time_series'] || 0;
  await page.reload();
  await synced(page);
  await openSym(page, 'AAPL');
  await page.waitForSelector('#chart canvas');
  await page.waitForFunction(() => CANDLES.AAPL && CANDLES.AAPL.bars.length > 200);
  ok((calls['/time_series'] || 0) === before, 'the second open comes from the cache, no credit spent');

  // The logo's address comes from Finnhub; the image host itself is not
  // reachable from this sandbox, so only the address is checked here.
  await page.evaluate(() => backToList());
  await page.waitForFunction(() => /^https:\/\//.test((store.get(K.logos, {}) || {}).AAPL || ''), null, { timeout: 20000 }).catch(() => {});
  ok(/^https:\/\//.test(await page.evaluate(() => (store.get(K.logos, {}) || {}).AAPL || '')), 'the company logo address comes from Finnhub');
  await shot(page, 'live-watchlist');
  await tab(page, 'settings');
  await page.waitForTimeout(1500);
  ok(/נוצלו היום/.test(await page.textContent('#mdBox')), 'settings: ' + (await page.textContent('#tdUse')));
  await shot(page, 'live-settings');
  console.log('    calls made: ' + JSON.stringify(calls));
  await removeKeys(page);
  ok(await page.evaluate(() => !mdKeys().td && !mdKeys().fh), 'keys removed');
  noErrors(errs.filter(e => !/static\d*\.finnhub\.io/.test(e)), 'live market data');
  await ctx.close();
}

/* ---------------------------------------------------------------- 5: notifications */
/* A stand-in for the browser's push service: the app talks to it exactly as
   to PushManager, and the subscription it hands out has real-looking keys,
   so the server accepts it. State lives in localStorage to survive reloads. */
function fakeKeys(tag) {
  const ecdh = crypto.createECDH('prime256v1');
  ecdh.generateKeys();
  return { endpoint: 'https://fcm.googleapis.com/fcm/send/swingplus-e2e-' + tag + '-' + crypto.randomBytes(6).toString('hex'),
           p256dh: ecdh.getPublicKey().toString('base64url'), auth: crypto.randomBytes(16).toString('base64url') };
}
const withFakePush = cfg => {
  const S = () => JSON.parse(localStorage.getItem('e2e_push') || 'null') ||
    { perm: cfg.perm, sub: false, subscribed: 0, unsubscribed: 0, keyLen: 0 };
  const put = s => localStorage.setItem('e2e_push', JSON.stringify(s));
  const b64 = s => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/') + '=='.slice(0, (4 - s.length % 4) % 4)), c => c.charCodeAt(0));
  const sub = () => ({
    endpoint: cfg.keys.endpoint,
    options: { applicationServerKey: S().key ? b64(S().key).buffer : null },
    toJSON: () => ({ endpoint: cfg.keys.endpoint, keys: { p256dh: cfg.keys.p256dh, auth: cfg.keys.auth } }),
    unsubscribe: async () => { const s = S(); s.sub = false; s.unsubscribed++; put(s); return true; }
  });
  window.MU_TEST_PUSH = {
    support: () => cfg.support,
    permission: () => S().perm,
    request: async () => { const s = S(); if (s.perm === 'default') s.perm = cfg.answer; put(s); return s.perm; },
    reg: { pushManager: {
      getSubscription: async () => S().sub ? sub() : null,
      subscribe: async o => {
        const s = S(); const k = new Uint8Array(o.applicationServerKey);
        s.sub = true; s.subscribed++; s.keyLen = k.length;
        s.key = btoa(String.fromCharCode(...k)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
        put(s); return sub();
      } } }
  };
};
const pushState = page => page.evaluate(() => JSON.parse(localStorage.getItem('e2e_push') || 'null'));
const myRows = page => page.evaluate(async () => {
  const { data } = await SB.from('push_subs').select('id, endpoint, ua, fail_count'); return data || [];
});
const clearRows = page => page.evaluate(async () => { await SB.from('push_subs').delete().gte('id', 0); });
const badge = page => page.$eval('#pushBox .md-h .badge', e => e.textContent).catch(() => '');

async function notifications(browser, base, storageState) {
  const keys = fakeKeys('a');
  const open = async (cfg, { url = base, data = false } = {}) => {
    const ctx = await browser.newContext({ viewport: PHONE, storageState, hasTouch: true, isMobile: true, locale: 'he-IL' });
    await ctx.addInitScript(withFakePush, { keys, perm: 'default', answer: 'granted', support: 'ok', ...cfg });
    if (data) await ctx.addInitScript(withMarketData, BARS);
    const page = await ctx.newPage();
    const errs = watchErrors(page);
    await page.goto(url);
    await page.waitForSelector('.tab[data-tab="chart"]');
    await synced(page);
    return { ctx, page, errs };
  };
  const settings = async page => {
    await tab(page, 'settings');
    await page.waitForFunction(() => PUSH.devices !== null, null, { timeout: 10000 });
    await page.evaluate(() => renderPush(true));
    await page.locator('#pushBox').scrollIntoViewIfNeeded();
  };

  // Off, then on.
  let { ctx, page, errs } = await open({});
  await clearRows(page);
  await page.evaluate(() => { localStorage.removeItem('mu_push'); return loadDevices(); });
  await settings(page);
  ok(await badge(page) === 'כבוי' && await page.isVisible('#pushBox button:has-text("הפעל התראות")'),
    'notifications start off, with a "turn on" button');
  await shot(page, 'push-off');
  await page.click('#pushBox button:has-text("הפעל התראות")');
  await page.waitForFunction(() => /מופעל/.test(document.querySelector('#pushBox').textContent), null, { timeout: 10000 });
  let st = await pushState(page), rows = await myRows(page);
  ok(st.subscribed === 1 && st.keyLen === 65, 'subscribes once, with the server\'s 65-byte public key');
  ok(rows.length === 1 && rows[0].endpoint === keys.endpoint, 'the device is saved on the server for this account');
  ok(await page.evaluate(() => JSON.parse(localStorage.getItem('mu_push'))) === keys.endpoint, 'this device remembers its endpoint (mu_push)');
  await shot(page, 'push-on');
  await ctx.close();

  // A new launch keeps it on without asking again, and does not duplicate the row.
  ({ ctx, page, errs } = await open({}));
  await page.evaluate(() => localStorage.setItem('e2e_push', JSON.stringify({ perm: 'granted', sub: true, subscribed: 1, unsubscribed: 0 })));
  await page.reload();
  await page.waitForSelector('.tab[data-tab="chart"]');
  await synced(page);
  await settings(page);
  rows = await myRows(page);
  ok(await badge(page) === 'מופעל' && rows.length === 1, 'still on after a relaunch, one row on the server');

  // The test button goes through the real push-test function and the real
  // push service. The endpoint is made up, so the service refuses it: the
  // app must say so plainly and forget the device.
  await page.click('#pushBox button:has-text("שלח התראת בדיקה")');
  await page.waitForSelector('#pushBox .push-msg', { timeout: 20000 });
  const msg = await page.textContent('#pushBox .push-msg');
  ok(!/השליחה נכשלה/.test(msg), 'push-test answered (' + msg.trim() + ')');
  if (/לא רשום/.test(msg)) {
    ok((await myRows(page)).length === 0 && await badge(page) === 'כבוי', 'a device the push service no longer knows is dropped');
  }
  await shot(page, 'push-test');
  noErrors(errs.filter(e => !/push-test/.test(e)), 'notifications: turn on and test');
  await ctx.close();

  // Turn off: two taps, the browser and the server both forget it.
  ({ ctx, page, errs } = await open({}));
  await page.evaluate(() => localStorage.setItem('e2e_push', JSON.stringify({ perm: 'granted', sub: false, subscribed: 0, unsubscribed: 0 })));
  await settings(page);
  if (await badge(page) !== 'מופעל') {
    await page.click('#pushBox button:has-text("הפעל התראות")');
    await page.waitForFunction(() => /מופעל/.test(document.querySelector('#pushBox').textContent), null, { timeout: 10000 });
  }
  await page.click('#pushBox button:has-text("כבה")');
  ok(await page.isVisible('#pushBox button:has-text("לכבות? לחץ שוב")'), 'turning off asks for a second tap');
  ok((await myRows(page)).length === 1, 'one tap changes nothing');
  await page.click('#pushBox button:has-text("לכבות? לחץ שוב")');
  await page.waitForFunction(() => /כבוי/.test(document.querySelector('#pushBox .md-h').textContent), null, { timeout: 10000 });
  st = await pushState(page);
  ok(st.unsubscribed === 1 && (await myRows(page)).length === 0 && !(await page.evaluate(() => localStorage.getItem('mu_push'))),
    'turned off: unsubscribed, removed from the server and from this device');

  // Another device of the same account shows in the list, and can be removed.
  const other = fakeKeys('other');
  await page.evaluate(k => SB.rpc('save_push_sub', { p_endpoint: k.endpoint, p_p256dh: k.p256dh, p_auth: k.auth, p_ua: 'iPhone · מסך הבית' }), other);
  await page.evaluate(() => loadDevices());
  await settings(page);
  ok(/iPhone · מסך הבית/.test(await page.textContent('#pushBox .devs')), 'other devices are listed by name');
  await shot(page, 'push-devices');
  await page.click('#pushBox .devs button:has-text("הסר")');
  await page.click('#pushBox .devs button:has-text("להסיר? לחץ שוב")');
  await page.waitForFunction(() => !document.querySelector('#pushBox .devs'), null, { timeout: 10000 });
  ok((await myRows(page)).length === 0, 'removing another device deletes it on the server');
  // A malformed subscription is refused by the server.
  const bad = await page.evaluate(() => SB.rpc('save_push_sub', { p_endpoint: 'http://x', p_p256dh: 'a', p_auth: 'b', p_ua: '' }).then(r => !!r.error));
  ok(bad, 'the server refuses a malformed subscription');
  noErrors(errs.filter(e => !/save_push_sub/.test(e) || !/400/.test(e)), 'notifications: turn off and devices');
  await ctx.close();

  // Blocked, iPhone outside the home screen, and no support at all.
  for (const [cfg, want, re, name] of [
    [{ perm: 'denied' }, 'חסום', /המנעול/, 'push-denied'],
    [{ support: 'install' }, 'צריך להוסיף למסך הבית', /הוסף למסך הבית/, 'push-install'],
    [{ support: 'none' }, 'לא נתמך', /לא תומך/, 'push-none']]) {
    ({ ctx, page, errs } = await open(cfg));
    await settings(page);
    ok(await badge(page) === want && re.test(await page.textContent('#pushBox')), `"${want}" is explained`);
    await shot(page, name);
    noErrors(errs, 'notifications: ' + want);
    await ctx.close();
  }

  // A tapped notification opens its chart: by link (?s=) on a cold start,
  // or by message from the service worker when the app is already open.
  // (The first visit reloads once when the worker takes over; a tapped
  // notification finds the worker already in charge, so start from there.)
  ({ ctx, page, errs } = await open({}, { data: true }));
  await untilControlled(page);
  await page.goto(base + '?s=nvda');
  await page.waitForSelector('#chart canvas');
  ok(await page.$eval('#cSym', e => e.textContent) === 'NVDA' && !/\?s=/.test(page.url()), '?s=NVDA opens the NVDA chart and cleans the address');
  await tab(page, 'settings');
  await page.evaluate(() => navigator.serviceWorker.dispatchEvent(new MessageEvent('message', { data: { type: 'open', url: location.href + '?s=AAPL' } })));
  await page.waitForFunction(() => document.querySelector('#cSym') && document.querySelector('#cSym').textContent === 'AAPL', null, { timeout: 10000 });
  ok(true, 'a message from the service worker opens AAPL');
  noErrors(errs, 'notifications: links');
  await clearRows(page);
  await ctx.close();
}

/* The service worker itself: a push from the server becomes a notification
   with the alert's title, body, tag and link. Chromium's DevTools protocol
   delivers the push, as the push service would. The old headless mode
   refuses every notification, so this one runs in the full browser. */
async function workerPush(_browser, base, storageState) {
  const browser = await chromium.launch({ channel: 'chromium' });
  const ctx = await browser.newContext({ viewport: PHONE, storageState });
  await ctx.addInitScript(withMarketData, BARS);
  await ctx.grantPermissions(['notifications'], { origin: new URL(base).origin });
  let page = await ctx.newPage();
  const errs = watchErrors(page);
  const cdp = await ctx.newCDPSession(page);
  const regs = [];
  cdp.on('ServiceWorker.workerRegistrationUpdated', e => regs.push(...e.registrations));
  await cdp.send('ServiceWorker.enable');
  await page.goto(base);
  await untilControlled(page);
  const reg = regs.find(r => r.scopeURL === base && !r.isDeleted);
  const payload = { title: 'NVDA · כניסה', body: 'NVDA הגיעה ל-$130.00 (כניסה)', tag: 'e2e-tag', url: './?s=NVDA' };
  await cdp.send('ServiceWorker.deliverPushMessage', { origin: new URL(base).origin, registrationId: reg.registrationId, data: JSON.stringify(payload) });
  let shown = [];
  for (let i = 0; i < 20 && !shown.length; i++) {
    await page.waitForTimeout(250);
    shown = await page.evaluate(async () => (await (await navigator.serviceWorker.ready).getNotifications())
      .map(n => ({ title: n.title, body: n.body, tag: n.tag, url: n.data && n.data.url, dir: n.dir })));
  }
  const n = shown[0] || {};
  ok(n.title === payload.title && n.body === payload.body && n.tag === payload.tag && n.url === './?s=NVDA' && n.dir === 'rtl',
    'the service worker shows a pushed alert (title, body, tag, link, RTL)');

  // A tap, run through the worker's own code. Without a real tap the browser
  // refuses focus() and openWindow(), much as the iPhone did with the
  // message: the link left in Cache Storage must still open the chart.
  const sw = ctx.serviceWorkers().find(w => w.url().startsWith(base));
  const sym = () => page.evaluate(() => (document.querySelector('#cSym') || {}).textContent);
  await synced(page);
  await tab(page, 'review');
  await sw.evaluate(() => openFromNotification('./?s=AAPL'));
  await page.waitForFunction(() => (document.querySelector('#cSym') || {}).textContent === 'AAPL', null, { timeout: 10000 }).catch(() => {});
  ok(await sym() === 'AAPL' && await page.evaluate(() => TAB) === 'chart',
    'a tap while the app is open (on another tab) opens the chart');
  ok(!(await page.evaluate(() => caches.has('swingplus-open'))), 'the stored link is taken once, and its cache removed');
  // In the background: the message is lost, the app takes the link on its return.
  await tab(page, 'review');
  await page.evaluate(() => {   // as if the message never arrived
    window.E2E_KEEP = [openFromLink, takeOpening];
    openFromLink = () => {}; takeOpening = async () => {};
  });
  await sw.evaluate(() => openFromNotification('./?s=MSFT'));
  await page.waitForTimeout(500);
  ok(await sym() !== 'MSFT', '(the message is held back)');
  await page.evaluate(() => { [openFromLink, takeOpening] = window.E2E_KEEP; });
  await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
  await page.waitForTimeout(800);
  ok(await sym() === 'MSFT', 'a tap while the app is in the background: it opens the chart on return');
  // Closed: the next start takes the link.
  await page.close();
  await sw.evaluate(() => openFromNotification('./?s=AMD'));
  page = await ctx.newPage();
  errs.push(...watchErrors(page));
  await page.goto(base);
  await page.waitForFunction(() => (document.querySelector('#cSym') || {}).textContent === 'AMD', null, { timeout: 10000 }).catch(() => {});
  ok(await sym() === 'AMD', 'a tap while the app is closed: it starts on that chart');
  noErrors(errs, 'service worker push');
  await browser.close();
}

/* Sideways swipes between tabs, as a finger makes them (DevTools touch
   events), and the places where a sideways drag means something else. */
async function tabSwipe(browser, base, storageState) {
  const ctx = await browser.newContext({ viewport: PHONE, storageState, hasTouch: true, isMobile: true, locale: 'he-IL' });
  await ctx.addInitScript(withMarketData, BARS);
  const page = await ctx.newPage();
  const errs = watchErrors(page);
  await page.goto(base);
  await page.waitForSelector('.tab[data-tab="chart"]');
  await synced(page);
  const cdp = await ctx.newCDPSession(page);
  const swipe = async (x0, y, dx, ms = 250, steps = 10) => {
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: x0, y }] });
    for (let i = 1; i <= steps; i++) {
      if (ms) await page.waitForTimeout(ms / steps);
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: x0 + dx * i / steps, y: y + i }] });
    }
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
    await page.waitForTimeout(450);
  };
  const tabNow = () => page.evaluate(() => TAB);
  await page.evaluate(() => goTab('active'));
  await page.waitForTimeout(300);
  await swipe(100, 400, 220);
  ok(await tabNow() === 'review', 'swipe right: the next tab (סטאפים → תחקור)');
  await shot(page, 'swipe-review');
  await swipe(300, 400, -220);
  ok(await tabNow() === 'active', 'swipe left: the tab before (תחקור → סטאפים)');
  await swipe(150, 400, 50, 400);
  ok(await tabNow() === 'active', 'a short, slow drag springs back');
  ok(await page.evaluate(() => { const p = document.querySelector('.page.on'); return !p.style.transform && !p.style.opacity; }),
    'and leaves the page where it was');
  await swipe(150, 400, 70, 0, 4);
  ok(await tabNow() === 'review', 'a quick flick is enough');
  await page.evaluate(() => goTab('settings'));
  await page.waitForTimeout(300);
  await swipe(100, 400, 220);
  ok(await tabNow() === 'settings', 'nothing past the last tab');
  // The chart pans sideways: a swipe on it stays on the chart.
  await page.evaluate(() => goTab('chart'));
  await page.fill('#q', 'nvda');
  await page.press('#q', 'Enter');
  await page.waitForSelector('#chart canvas');
  const box = await page.$eval('#chartWrap', e => { const r = e.getBoundingClientRect(); return { x: r.x, y: r.y, w: r.width, h: r.height }; });
  await swipe(box.x + 60, box.y + box.h / 2, 220);
  ok(await tabNow() === 'chart', 'a swipe on the chart pans it and stays on the chart');
  // The watchlist rows swipe to show "remove", not to change tab.
  await page.evaluate(() => backToList());
  await page.waitForSelector('#watchlistCards .wl-row');
  const row = await page.$eval('#watchlistCards .wl-row', e => { const r = e.getBoundingClientRect(); return { x: r.x, y: r.y + r.height / 2 }; });
  await swipe(row.x + 40, row.y, 120);
  ok(await tabNow() === 'chart' && await page.evaluate(() => !!document.querySelector('.wl-row.open')),
    'a swipe on a watchlist row opens its "remove", the tab stays');
  noErrors(errs, 'tab swipe');
  await ctx.close();
}

(async () => {
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const origin = 'http://localhost:' + server.address().port;
  const base = origin + '/Trader/';
  const browser = await chromium.launch();
  try {
    const ONLY = arg('--only');
    if (ONLY) {
      const ctx = await browser.newContext({ viewport: PHONE });
      const page = await ctx.newPage();
      await page.goto(base);
      await signIn(page, USERS.a);
      const storageState = await ctx.storageState();
      await ctx.close();
      for (const name of ONLY.split(',')) { console.log(name); await ({ notifications, workerPush, screens, signUpFlow, installGuide, marketDataErrors, tabSwipe })[name](browser, base, storageState); }
    } else {
    console.log('Sign-in screen'); await signInScreen(browser, base);
    await installGuide(browser, base);
    await signUpFlow(browser, base);

    // One sign-in for the screens, side-by-side and update checks: the auth
    // server limits how often one address may sign in.
    const ctx = await browser.newContext({ viewport: PHONE });
    const page = await ctx.newPage();
    await page.goto(base);
    await signIn(page, USERS.a);
    // No market-data keys left over from an earlier run.
    await page.evaluate(async () => {
      await SB.rpc('delete_market_key', { p_provider: 'twelvedata' });
      await SB.rpc('delete_market_key', { p_provider: 'finnhub' });
      localStorage.removeItem('mu_mdkeys');
    });
    const storageState = await ctx.storageState();
    await ctx.close();

    console.log('Screens'); await screens(browser, base, storageState);
    console.log('Shared logic'); await sharedLogic(browser, base, storageState);
    console.log('Accounts and sync'); await accounts(browser, base);
    if (OLD) { console.log('Side by side with the personal app'); await sideBySide(browser, origin, storageState); }
    else console.log('Side by side: skipped (no --old)');
    console.log('Update flow'); await updateFlow(browser, base, storageState);
    console.log('Market data'); await marketDataErrors(browser, base, storageState);
    if (LIVE) await marketDataLive(browser, base, storageState);
    else console.log('  - live providers: skipped (no --live)');
    console.log('Swipe between tabs'); await tabSwipe(browser, base, storageState);
    console.log('Notifications'); await notifications(browser, base, storageState);
    console.log('Service worker push'); await workerPush(browser, base, storageState);
    }
  } finally {
    await browser.close();
    server.close();
    fs.rmSync(TMP, { recursive: true, force: true });
  }
  console.log(failures ? `\n${failures} failed` : '\nall passed');
  process.exit(failures ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
