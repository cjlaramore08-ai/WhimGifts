'use strict';
/**
 * Whim live server.
 *
 * - Serves the site from /public and a small JSON API.
 * - Stores wants and gifts in a libSQL/SQLite database: Turso (free hosted) in production,
 *   or a local file when TURSO_DATABASE_URL is not set.
 * - Takes payments with Stripe Checkout. A gift only counts (and only reaches the
 *   leaderboard) after Stripe's signed webhook confirms the payment.
 * - New wants wait for your approval at /admin before they appear on the site.
 * - Photo uploads are off by default (they need a persistent disk). Set PHOTOS=1 to turn them on.
 */
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const { renderLegal, businessComplete } = require('./legal');
const express = require('express');
const { createClient } = require('@libsql/client');

const CATS = ['Gaming', 'Wheels', 'Travel', 'Home', 'Style', 'Music', 'Outdoors', 'Audio', 'Other'];
const MAX_GIFT = 100000; // dollars, per gift

/**
 * Card processing fee, in cents, added on top of a gift so the want receives the full amount.
 * Solves total - (pct * total + fixed) = gift for total, rounded up to the next cent.
 * Defaults are Stripe's standard US card rate (2.9% + 30 cents). Set FEE_PERCENT=0 and FEE_FIXED=0 to turn fees off.
 */
function feeCents(amountDollars, percent, fixedDollars) {
  const gift = Math.round(amountDollars * 100), pct = percent / 100, fx = Math.round(fixedDollars * 100);
  if (!gift || (!pct && !fx)) return 0;
  return Math.ceil((gift + fx) / (1 - pct) - 1e-9) - gift;
}

/**
 * Splits what a donor pays into: the gift, Whim's service fee (a percent of the gift plus a fixed amount, kept by you),
 * and the card processing fee. The processing fee is grossed up on gift + service fee, so after Stripe takes
 * its cut you keep the gift plus the full service fee. All amounts are in cents.
 */
function splitFees(amountDollars, servicePercent, percent, fixedDollars, serviceFixedDollars) {
  const gift = Math.round(amountDollars * 100);
  if (!gift) return { service: 0, processing: 0, total: 0 };
  const sfx = Math.round((serviceFixedDollars || 0) * 100);
  const service = (servicePercent > 0 || sfx > 0) ? Math.ceil(gift * (servicePercent || 0) / 100 + sfx - 1e-9) : 0;
  const pct = percent / 100, fx = Math.round(fixedDollars * 100), base = gift + service;
  const processing = (!pct && !fx) ? 0 : Math.ceil((base + fx) / (1 - pct) - 1e-9) - base;
  return { service, processing, total: service + processing };
}

function clean(s, max) {
  return String(s == null ? '' : s).replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max);
}
/* A product link must be a plain https address on a real-looking site. Returns a cleaned string or null. */
function cleanLink(v) {
  const s = String(v == null ? '' : v).trim();
  if (!s || s.length > 300 || /\s/.test(s)) return null;
  let u; try { u = new URL(s); } catch (e) { return null; }
  if (u.protocol !== 'https:' || u.username || u.password || u.port) return null;
  const h = u.hostname.toLowerCase();
  if (!/^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(h) || /^\d+(\.\d+){3}$/.test(h) || /\.(local|internal|localhost|lan|home|test|invalid)$/.test(h)) return null;
  u.hash = '';
  const out = u.href;
  return out.length <= 500 ? out : null;
}
const DAY_MS = 86400000;
const hasLink = (s) => /https?:\/\/|www\.|\.(com|net|org|io|co)\b/i.test(s);
const escHtml = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

function createApp(opts) {
  const o = Object.assign({
    dataDir: process.env.DATA_DIR || path.join(__dirname, 'data'),
    dbUrl: process.env.TURSO_DATABASE_URL || '',
    dbToken: process.env.TURSO_AUTH_TOKEN || '',
    baseUrl: (process.env.BASE_URL || process.env.RENDER_EXTERNAL_URL || 'http://localhost:' + (process.env.PORT || 3000)).replace(/\/$/, ''),
    adminPassword: process.env.ADMIN_PASSWORD || '',
    autoApprove: process.env.AUTO_APPROVE === '1',
    photos: process.env.PHOTOS === '1',
    stripe: null,
    webhookSecret: process.env.STRIPE_WEBHOOK_SECRET || '',
    trustProxy: process.env.TRUST_PROXY === '1',
    csp: process.env.DISABLE_CSP !== '1',
    business: { name: (process.env.BUSINESS_NAME || '').trim(), email: (process.env.BUSINESS_EMAIL || '').trim(), address: (process.env.BUSINESS_ADDRESS || '').trim(), state: (process.env.BUSINESS_STATE || '').trim() },
    requireBusiness: false,
    feePercent: process.env.FEE_PERCENT != null && process.env.FEE_PERCENT !== '' ? Number(process.env.FEE_PERCENT) : 2.9,
    maxPrice: Math.max(5, Math.floor(Number(process.env.MAX_PRICE) || 2000)),
    fundingDays: Math.max(1, Math.floor(Number(process.env.FUNDING_DAYS) || 30)),
    servicePercent: process.env.SERVICE_FEE_PERCENT != null && process.env.SERVICE_FEE_PERCENT !== '' ? Math.max(0, Number(process.env.SERVICE_FEE_PERCENT) || 0) : 3,
    serviceFixed: process.env.SERVICE_FEE_FIXED != null && process.env.SERVICE_FEE_FIXED !== '' ? Math.max(0, Number(process.env.SERVICE_FEE_FIXED) || 0) : 0.2,
    feeFixed: process.env.FEE_FIXED != null && process.env.FEE_FIXED !== '' ? Number(process.env.FEE_FIXED) : 0.3,
  }, opts || {});

  if (o.photos) fs.mkdirSync(path.join(o.dataDir, 'uploads'), { recursive: true });
  if (!o.dbUrl) fs.mkdirSync(o.dataDir, { recursive: true });
  const db = createClient({ url: o.dbUrl || 'file:' + path.join(o.dataDir, 'whim.db'), authToken: o.dbToken || undefined });

  /* tiny query helpers: rows come back as plain objects */
  const all = async (sql, args = []) => {
    const r = await db.execute({ sql, args });
    return r.rows.map((row) => { const x = {}; r.columns.forEach((c) => { x[c] = row[c]; }); return x; });
  };
  const get = async (sql, args = []) => (await all(sql, args))[0];
  const run = (sql, args = []) => db.execute({ sql, args });

  const ready = (async () => {
  await db.executeMultiple(`
    CREATE TABLE IF NOT EXISTS wants (
      id TEXT PRIMARY KEY, short TEXT NOT NULL, price INTEGER NOT NULL, cat TEXT NOT NULL, tone INTEGER NOT NULL,
      wanter TEXT NOT NULL, city TEXT NOT NULL, title TEXT NOT NULL, story TEXT NOT NULL, img TEXT,
      status TEXT NOT NULL DEFAULT 'pending', created INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS gifts (
      id TEXT PRIMARY KEY, want_id TEXT NOT NULL, amount INTEGER NOT NULL, patron TEXT NOT NULL, anon INTEGER NOT NULL DEFAULT 0,
      note TEXT NOT NULL DEFAULT '', fee INTEGER NOT NULL DEFAULT 0, status TEXT NOT NULL DEFAULT 'pending', session_id TEXT, payment_intent TEXT,
      created INTEGER NOT NULL, paid_at INTEGER
    );
    CREATE INDEX IF NOT EXISTS gifts_want ON gifts(want_id, status);
    CREATE INDEX IF NOT EXISTS gifts_pi ON gifts(payment_intent);
  `);
  /* private fulfillment fields; ALTER fails harmlessly if the column already exists */
  for (const col of ["contact TEXT NOT NULL DEFAULT ''", "ship TEXT NOT NULL DEFAULT ''", 'fulfilled INTEGER NOT NULL DEFAULT 0', "img_alt TEXT NOT NULL DEFAULT ''", 'consent_at INTEGER NOT NULL DEFAULT 0', "link TEXT NOT NULL DEFAULT ''", 'approved_at INTEGER NOT NULL DEFAULT 0']) {
    try { await db.execute('ALTER TABLE wants ADD COLUMN ' + col); } catch (e) { /* already there */ }
  }
  for (const col of ['consent_at INTEGER NOT NULL DEFAULT 0', 'service_fee INTEGER NOT NULL DEFAULT 0']) {
    try { await db.execute('ALTER TABLE gifts ADD COLUMN ' + col); } catch (e) { /* already there */ }
  }
  /* wants that were live before the 30-day rule get a fresh 30 days from now */
  try { await db.execute({ sql: "UPDATE wants SET approved_at=? WHERE status='approved' AND approved_at=0", args: [Date.now()] }); } catch (e) { /* ignore */ }
  /* we no longer ask for a postal address, so remove any that were collected earlier */
  try { await db.execute("UPDATE wants SET ship='' WHERE ship <> ''"); } catch (e) { /* ignore */ }
  })();

  const stripe = o.stripe;
  const app = express();
  app.disable('x-powered-by');
  if (o.trustProxy) app.set('trust proxy', 1);

  const indexHtml = fs.readFileSync(path.join(__dirname, 'public', 'index.html'), 'utf8')
    .replace('<!--WHIM_CONFIG-->', '<script>window.WHIM_CONFIG=' + JSON.stringify({ mode: 'live', provider: 'Stripe', maxPrice: o.maxPrice, fundingDays: o.fundingDays, feePercent: o.feePercent, feeFixed: o.feeFixed, serviceFeePercent: o.servicePercent, serviceFeeFixed: o.serviceFixed, photos: o.photos, business: { name: o.business.name, email: o.business.email, address: o.business.address } }).replace(/</g, '\\u003c') + ';</script>');

  app.use((req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=(), payment=(), interest-cohort=()');
    if (o.trustProxy) res.setHeader('Strict-Transport-Security', 'max-age=15552000');
    if (o.csp) {
      res.setHeader('Content-Security-Policy',
        "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; " +
        "font-src 'self'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'self'; form-action 'self'");
    }
    next();
  });

  /* async route errors go to the error handler (Express 4 does not do this itself) */
  const ah = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

  /* ---------- tiny in-memory rate limiter ---------- */
  const hits = new Map();
  const limit = (name, max, windowMs) => (req, res, next) => {
    const key = name + ':' + req.ip, t = Date.now();
    const arr = (hits.get(key) || []).filter((x) => t - x < windowMs);
    if (arr.length >= max) return res.status(429).json({ error: 'Too many requests. Wait a bit and try again.' });
    arr.push(t); hits.set(key, arr); next();
  };
  setInterval(() => { const t = Date.now(); for (const [k, v] of hits) if (!v.some((x) => t - x < 3600000)) hits.delete(k); }, 600000).unref();

  /* ---------- Stripe webhook (needs the raw body, so it goes before express.json) ---------- */
  app.post('/api/webhook', express.raw({ type: 'application/json', limit: '1mb' }), async (req, res) => {
    if (!stripe || !o.webhookSecret) return res.status(503).json({ error: 'Webhook not configured.' });
    let event;
    try {
      event = stripe.webhooks.constructEvent(req.body, req.headers['stripe-signature'], o.webhookSecret);
    } catch (e) {
      return res.status(400).json({ error: 'Bad signature.' });
    }
    try {
      const obj = event.data && event.data.object;
      if (!obj) {
        console.warn('Webhook event ' + event.type + ' has no data object. In Stripe, make the destination payload style "Snapshot", not "Thin".');
        return res.json({ received: true, ignored: 'no data object (use Snapshot payload style)' });
      }
      if (event.type === 'checkout.session.completed' || event.type === 'checkout.session.async_payment_succeeded') {
        const giftId = obj.metadata && obj.metadata.gift_id;
        const gift = giftId && await get('SELECT * FROM gifts WHERE id = ?', [giftId]);
        if (gift && obj.payment_status === 'paid' && gift.status === 'pending'
            && obj.amount_total === gift.amount * 100 + gift.fee && String(obj.currency).toLowerCase() === 'usd') {
          await run("UPDATE gifts SET status='paid', paid_at=?, payment_intent=? WHERE id=? AND status='pending'",
            [Date.now(), typeof obj.payment_intent === 'string' ? obj.payment_intent : null, gift.id]);
        }
      } else if (event.type === 'checkout.session.expired' || event.type === 'checkout.session.async_payment_failed') {
        const giftId = obj.metadata && obj.metadata.gift_id;
        if (giftId) await run("DELETE FROM gifts WHERE id = ? AND status = 'pending'", [giftId]);
      } else if (event.type === 'charge.refunded' && obj.refunded && obj.payment_intent) {
        await run("UPDATE gifts SET status='refunded' WHERE payment_intent = ? AND status='paid'", [obj.payment_intent]);
      } else if (event.type === 'charge.dispute.created' && obj.payment_intent) {
        await run("UPDATE gifts SET status='disputed' WHERE payment_intent = ? AND status='paid'", [obj.payment_intent]);
      }
    } catch (e) {
      console.error('webhook handling failed', e);
      return res.status(500).json({ error: 'Handler failed.' });
    }
    res.json({ received: true });
  });

  /* ---------- public pages and uploads ---------- */
  app.get(['/', '/index.html'], (req, res) => { res.type('html').send(indexHtml); });
  app.use('/fonts', express.static(path.join(__dirname, 'public', 'fonts'), { maxAge: '30d', index: false, dotfiles: 'ignore' }));
  for (const slug of ['privacy', 'terms', 'cookies', 'refunds']) {
    app.get('/' + slug, (req, res) => res.type('html').send(renderLegal(slug, o.business, { servicePercent: o.servicePercent, serviceFixed: o.serviceFixed, fundingDays: o.fundingDays })));
  }
  if (o.photos) {
    app.use('/uploads', express.static(path.join(o.dataDir, 'uploads'), {
      maxAge: '7d', fallthrough: false, index: false,
      setHeaders: (res) => { res.setHeader('Content-Type', 'image/jpeg'); res.setHeader('Content-Security-Policy', "default-src 'none'"); },
    }));
  }
  app.get('/healthz', (req, res) => res.json({ ok: true }));

  /* ---------- API ---------- */
  app.get('/api/state', ah(async (req, res) => {
    const wants = await all("SELECT id, short, price, cat, tone, wanter, city, title, story, img, img_alt AS alt, link, created, approved_at + " + DAY_MS * o.fundingDays + " AS ends, CASE WHEN fulfilled > 0 THEN 1 ELSE 0 END AS bought FROM wants WHERE status='approved' ORDER BY created DESC");
    const gifts = (await all(
      "SELECT g.id, g.want_id AS wantId, g.amount, g.patron, g.anon, g.note, g.paid_at AS created FROM gifts g JOIN wants w ON w.id = g.want_id " +
      "WHERE g.status='paid' AND w.status='approved' ORDER BY g.paid_at DESC LIMIT 5000"))
      .map((g) => ({ id: g.id, wantId: g.wantId, amount: g.amount, patron: g.anon ? 'Anonymous Legend' : g.patron, anon: g.anon ? 1 : 0, note: g.note, created: g.created }));
    res.set('Cache-Control', 'no-store').json({ wants, gifts });
  }));

  app.post('/api/wants', limit('wants', 5, 3600000), express.json({ limit: '1.5mb' }), ah(async (req, res) => {
    const b = req.body || {};
    const name = clean(b.name, 24), city = clean(b.city, 30), short = clean(b.short, 22), story = clean(b.story, 220);
    const price = Number(b.price), cat = String(b.cat || '');
    const contact = clean(b.contact, 80), alt = clean(b.alt, 120);
    if (b.agree !== true) return res.status(400).json({ error: 'Please agree to the Terms and Privacy Policy to post a want.' });
    if (!/^[^\s@<>"']+@[^\s@<>"']+\.[^\s@<>"']{2,}$/.test(contact)) return res.status(400).json({ error: 'Enter an email address we can reach you at.' });
    if (!name || !short || !story) return res.status(400).json({ error: 'Fill in your name, the want and your pitch.' });
    if (!Number.isInteger(price) || price < 5 || price > o.maxPrice) return res.status(400).json({ error: 'Enter a price between $5 and $' + o.maxPrice.toLocaleString('en-US') + '.' });
    if (!CATS.includes(cat)) return res.status(400).json({ error: 'Pick a category from the list.' });
    if ([name, city, short, story, alt].some(hasLink)) return res.status(400).json({ error: 'Please leave links out of your pitch. Put the product link in the link box instead.' });
    const link = cleanLink(b.link);
    if (!link) return res.status(400).json({ error: 'Add a link to the item on a store or product page, starting with https://. It shows people the price is real.' });
    const tone = Number.isInteger(b.tone) && b.tone >= 0 && b.tone <= 5 ? b.tone : crypto.randomInt(0, 6);
    const id = crypto.randomUUID();
    let img = null;
    if (b.image) {
      if (!o.photos) return res.status(400).json({ error: 'Photos are not turned on yet. Post your want without one.' });
      const m = /^data:image\/jpeg;base64,([A-Za-z0-9+/=]+)$/.exec(String(b.image));
      if (!m) return res.status(400).json({ error: 'The photo must be a JPG, PNG or WebP image.' });
      const buf = Buffer.from(m[1], 'base64');
      if (buf.length > 700 * 1024) return res.status(400).json({ error: 'That photo is too large. Try a smaller one.' });
      if (!(buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff)) return res.status(400).json({ error: 'That file is not a valid photo.' });
      fs.writeFileSync(path.join(o.dataDir, 'uploads', id + '.jpg'), buf);
      img = '/uploads/' + id + '.jpg';
    }
    const status = o.autoApprove ? 'approved' : 'pending';
    await run('INSERT INTO wants (id, short, price, cat, tone, wanter, city, title, story, img, status, created, contact, ship, img_alt, consent_at, link, approved_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
      [id, short, price, cat, tone, name, city, 'I want a ' + short, story, img, status, Date.now(), contact, '', img ? alt : '', Date.now(), link, status === 'approved' ? Date.now() : 0]);
    res.json({ ok: true, id, status });
  }));

  app.post('/api/checkout', limit('checkout', 20, 600000), express.json({ limit: '10kb' }), ah(async (req, res) => {
    if (!stripe) return res.status(503).json({ error: 'Payments are not set up yet. Check back soon.' });
    if (o.requireBusiness && !businessComplete(o.business)) return res.status(503).json({ error: 'Payments are not available yet. Check back soon.' });
    const b = req.body || {};
    if (b.agree !== true) return res.status(400).json({ error: 'Please agree to the Terms and confirm you are 18 or older.' });
    const want = await get("SELECT * FROM wants WHERE id = ? AND status='approved'", [String(b.wantId || '')]);
    if (!want) return res.status(404).json({ error: 'That want was not found.' });
    if (Date.now() >= Number(want.approved_at) + DAY_MS * o.fundingDays) return res.status(409).json({ error: 'The ' + o.fundingDays + ' days for this want are up, so it is not taking gifts any more.' });
    let amount = Number(b.amount);
    if (!Number.isInteger(amount) || amount < 1 || amount > MAX_GIFT) return res.status(400).json({ error: 'Enter a whole-dollar amount from $1 to $' + MAX_GIFT.toLocaleString('en-US') + '.' });
    const anon = b.anon === true;
    const patron = anon ? 'Anonymous Legend' : clean(b.name, 28);
    const note = clean(b.note, 80);
    if (!patron) return res.status(400).json({ error: 'Add a name for the board, or choose anonymous.' });
    if (hasLink(patron) || hasLink(note)) return res.status(400).json({ error: 'Please leave links out of your name and note.' });
    const raised = Number((await get("SELECT COALESCE(SUM(amount),0) AS s FROM gifts WHERE want_id = ? AND status='paid'", [want.id])).s);
    const remaining = want.price - raised;
    if (remaining <= 0) return res.status(409).json({ error: 'This want is already fully funded.' });
    amount = Math.min(amount, remaining);

    const giftId = crypto.randomUUID();
    const fees = splitFees(amount, o.servicePercent, o.feePercent, o.feeFixed, o.serviceFixed);
    const fee = fees.total; /* stored total of both fees; the webhook checks amount_total = gift + fee */
    await run('INSERT INTO gifts (id, want_id, amount, patron, anon, note, fee, service_fee, status, created, consent_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)',
      [giftId, want.id, amount, patron, anon ? 1 : 0, note, fee, fees.service, 'pending', Date.now(), Date.now()]);
    try {
      const session = await stripe.checkout.sessions.create({
        mode: 'payment',
        line_items: [{ quantity: 1, price_data: { currency: 'usd', unit_amount: amount * 100, product_data: { name: 'Gift toward ' + want.wanter + "'s " + want.short } } }]
          .concat(fees.service > 0 ? [{ quantity: 1, price_data: { currency: 'usd', unit_amount: fees.service, product_data: { name: 'Whim service fee' } } }] : [])
          .concat(fees.processing > 0 ? [{ quantity: 1, price_data: { currency: 'usd', unit_amount: fees.processing, product_data: { name: 'Card processing fee' } } }] : []),
        client_reference_id: giftId,
        metadata: { gift_id: giftId, want_id: want.id },
        success_url: o.baseUrl + '/?paid=1',
        cancel_url: o.baseUrl + '/?cancelled=1',
      });
      await run('UPDATE gifts SET session_id = ? WHERE id = ?', [session.id, giftId]);
      res.json({ url: session.url });
    } catch (e) {
      console.error('stripe checkout failed', e && e.message);
      await run("DELETE FROM gifts WHERE id = ? AND status='pending'", [giftId]);
      res.status(502).json({ error: 'Could not start checkout. Try again in a moment.' });
    }
  }));

  /* ---------- admin ---------- */
  const sign = (id, action) => crypto.createHmac('sha256', o.adminPassword).update(id + ':' + action).digest('hex');
  const same = (a, b) => { const x = Buffer.from(String(a)), y = Buffer.from(String(b)); return x.length === y.length && crypto.timingSafeEqual(x, y); };
  const auth = (req, res, next) => {
    if (!o.adminPassword) return res.status(503).type('text').send('Admin is off. Set ADMIN_PASSWORD to turn it on.');
    const h = req.headers.authorization || '';
    const pw = h.startsWith('Basic ') ? Buffer.from(h.slice(6), 'base64').toString().split(':').slice(1).join(':') : '';
    if (!same(pw, o.adminPassword)) { res.set('WWW-Authenticate', 'Basic realm="Whim admin"'); return res.status(401).send('Sign in'); }
    next();
  };
  const btn = (action, id, label, cls) =>
    '<form method="post" action="/admin/' + action + '/' + escHtml(id) + '" style="display:inline"><input type="hidden" name="t" value="' + sign(id, action) + '"><button class="' + cls + '">' + label + '</button></form>';

  app.get('/admin', auth, ah(async (req, res) => {
    const money = "COALESCE((SELECT SUM(amount) FROM gifts WHERE want_id = wants.id AND status='paid'), 0) AS raised";
    const pending = await all("SELECT *, " + money + " FROM wants WHERE status='pending' ORDER BY created");
    const live = await all("SELECT *, " + money + " FROM wants WHERE status='approved' ORDER BY created DESC");
    const gifts = await all("SELECT g.*, w.short FROM gifts g JOIN wants w ON w.id=g.want_id WHERE g.status='paid' ORDER BY g.paid_at DESC LIMIT 50");
    const toBuy = live.filter((w) => Number(w.raised) >= w.price && !w.fulfilled);
    const bought = live.filter((w) => w.fulfilled);
    const now = Date.now(), win = DAY_MS * o.fundingDays, endsAt = (w) => Number(w.approved_at) + win, raisedN = (w) => Number(w.raised);
    const timeUp = live.filter((w) => !w.fulfilled && raisedN(w) < w.price && now >= endsAt(w));
    const sendPartial = timeUp.filter((w) => raisedN(w) > 0), endedEmpty = timeUp.filter((w) => raisedN(w) === 0);
    const open = live.filter((w) => !w.fulfilled && raisedN(w) < w.price && now < endsAt(w));
    const daysLeft = (w) => Math.max(0, Math.ceil((endsAt(w) - now) / DAY_MS));
    const todo = toBuy.length + sendPartial.length + endedEmpty.length;
    const reminder = (todo + pending.length) ? '<div class="warn"><b>To do today</b><ul>' +
      (toBuy.length ? '<li>' + toBuy.length + ' fully funded: send the gift card (Ready to buy, below)</li>' : '') +
      (sendPartial.length ? '<li>' + sendPartial.length + ' ran out of time with gifts: send a gift card for the amount raised (Time is up, below)</li>' : '') +
      (endedEmpty.length ? '<li>' + endedEmpty.length + ' ran out of time with nothing raised: take them down</li>' : '') +
      (pending.length ? '<li>' + pending.length + ' waiting for approval</li>' : '') + '</ul></div>' : '<p>Nothing needs you right now.</p>';
    const card = (w, actions, showPrivate, note) => '<div class="c">' + (w.img ? '<img src="' + escHtml(w.img) + '" alt="">' : '') +
      '<div><b>' + escHtml(w.short) + '</b> &middot; $' + w.price + ' &middot; ' + escHtml(w.cat) + ' &middot; raised $' + Number(w.raised) + (note ? ' &middot; ' + note : '') + '<br>' + escHtml(w.wanter) + ', ' + escHtml(w.city) + '<br><i>' + escHtml(w.story) + '</i><br>' +
      (cleanLink(w.link) ? '<b>Item link:</b> <a href="' + escHtml(cleanLink(w.link)) + '" target="_blank" rel="noopener noreferrer nofollow">' + escHtml(new URL(cleanLink(w.link)).hostname) + '</a> <small>(check that the price matches)</small><br>' : '') +
      (showPrivate ? '<div class="pv"><b>Send the gift card to this email:</b> ' + (w.contact ? escHtml(w.contact) : '<em>none on file</em>') + '</div>' : '') +
      actions + '</div></div>';
    res.type('html').send('<!DOCTYPE html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Whim Gifts admin</title>' +
      '<style>body{font:16px system-ui;max-width:860px;margin:24px auto;padding:0 16px}.c{display:flex;gap:12px;border:1px solid #ccc;border-radius:10px;padding:12px;margin:10px 0}.c img{width:140px;height:105px;object-fit:cover;border-radius:8px}button{padding:6px 12px;border-radius:8px;border:1px solid #333;background:#fff;cursor:pointer;margin-top:6px}.ok{background:#17583f;color:#fff}.no{background:#e5432a;color:#fff;border-color:#e5432a}td,th{padding:4px 10px;text-align:left;border-bottom:1px solid #eee}.warn{background:#ffe1dc;border:2px solid #e5432a;border-radius:10px;padding:10px 14px}.pv{background:#fff8d6;border-radius:8px;padding:8px 10px;margin:8px 0}.buy{border-color:#17583f;border-width:2px}</style>' +
      '<h1>Whim Gifts admin</h1>' + reminder +
      (businessComplete(o.business) ? '' : '<p class="warn"><b>Legal pages are incomplete.</b> Set BUSINESS_NAME, BUSINESS_EMAIL and BUSINESS_STATE in Render (Environment). BUSINESS_ADDRESS is optional. With a live Stripe key, payments stay off until you do.</p>') +
      '<h2>Ready to buy (' + toBuy.length + ')</h2><p>These are fully funded. Buy an e-gift card for the store in the item link, for the amount shown, email it to the address below, then press "Mark gift card sent".</p>' +
      (toBuy.map((w) => card(w, btn('bought', w.id, 'Mark gift card sent', 'ok'), true, '<b>gift card: $' + Math.min(raisedN(w), w.price) + '</b>').replace('class="c"', 'class="c buy"')).join('') || '<p>Nothing is fully funded yet.</p>') +
      '<h2>Time is up (' + sendPartial.length + ')</h2><p>These did not reach their goal in ' + o.fundingDays + ' days. Send the person a gift card for the amount raised (it is less than the price), then press "Mark gift card sent".</p>' +
      (sendPartial.map((w) => card(w, btn('bought', w.id, 'Mark gift card sent', 'ok'), true, '<b>gift card: $' + raisedN(w) + '</b>, ended ' + Math.floor((now - endsAt(w)) / DAY_MS) + ' days ago').replace('class="c"', 'class="c buy"')).join('') || '<p>None.</p>') +
      '<h2>Ended with no gifts (' + endedEmpty.length + ')</h2><p>Nothing was raised, so there is nothing to send. Take these down to clear them.</p>' +
      (endedEmpty.map((w) => card(w, btn('remove', w.id, 'Take down', 'no') + ' ' + btn('erase', w.id, 'Erase personal info', 'no'), false)).join('') || '<p>None.</p>') +
      '<h2>Waiting for approval (' + pending.length + ')</h2>' +
      (pending.map((w) => card(w, btn('approve', w.id, 'Approve', 'ok') + ' ' + btn('reject', w.id, 'Reject', 'no'), true)).join('') || '<p>Nothing waiting.</p>') +
      '<h2>Still raising (' + open.length + ')</h2><p>If you take down a want that already has paid gifts, refund those gifts in Stripe. See your Refund Policy.</p>' + (open.map((w) => card(w, btn('remove', w.id, 'Take down', 'no') + ' ' + btn('erase', w.id, 'Erase personal info', 'no'), false, daysLeft(w) + ' day' + (daysLeft(w) === 1 ? '' : 's') + ' left')).join('') || '<p>None yet.</p>') +
      '<h2>Gift card sent (' + bought.length + ')</h2>' + (bought.map((w) => card(w, btn('unbought', w.id, 'Undo', 'no') + ' ' + btn('erase', w.id, 'Erase personal info', 'no'), false)).join('') || '<p>None yet.</p>') +
      '<h2>Recent paid gifts</h2><p>Whim service fees collected on paid gifts (before any refunds you make in Stripe): <b>$' + (Number(((await get("SELECT COALESCE(SUM(service_fee),0) AS s FROM gifts WHERE status='paid'")) || {}).s || 0) / 100).toFixed(2) + '</b></p><table><tr><th>Who</th><th>Amount</th><th>Want</th><th>Note</th><th></th></tr>' +
      gifts.map((g) => '<tr><td>' + escHtml(g.patron) + (g.anon ? ' (anon)' : '') + '</td><td>$' + g.amount + '</td><td>' + escHtml(g.short) + '</td><td>' + escHtml(g.note) + '</td><td>' + btn('hide', g.id, 'Hide', 'no') + ' ' + btn('anon', g.id, 'Make anonymous', 'no') + '</td></tr>').join('') + '</table>');
  }));

  app.post('/admin/:action/:id', auth, express.urlencoded({ extended: false, limit: '5kb' }), ah(async (req, res) => {
    const { action, id } = req.params;
    if (!['approve', 'reject', 'remove', 'hide', 'bought', 'unbought', 'erase', 'anon'].includes(action) || !same(req.body && req.body.t || '', sign(id, action))) return res.status(400).send('Bad request');
    if (action === 'approve') await run("UPDATE wants SET status='approved', approved_at=? WHERE id=? AND status='pending'", [Date.now(), id]);
    if (action === 'remove') await run("UPDATE wants SET status='removed', ship='' WHERE id=?", [id]);
    if (action === 'erase') {
      const w = await get('SELECT img FROM wants WHERE id=?', [id]);
      if (w && w.img) fs.rm(path.join(o.dataDir, 'uploads', path.basename(String(w.img))), { force: true }, () => {});
      await run("UPDATE wants SET status='removed', ship='', contact='', wanter='Deleted', city='', story='Removed on request.', img=NULL, img_alt='', link='' WHERE id=?", [id]);
    }
    if (action === 'anon') await run("UPDATE gifts SET patron='Anonymous Legend', anon=1, note='' WHERE id=?", [id]);
    if (action === 'bought') await run("UPDATE wants SET fulfilled=?, ship='' WHERE id=? AND status='approved' AND fulfilled=0 AND (SELECT COALESCE(SUM(amount),0) FROM gifts WHERE want_id=wants.id AND status='paid') > 0 AND ((SELECT COALESCE(SUM(amount),0) FROM gifts WHERE want_id=wants.id AND status='paid') >= price OR approved_at + ? <= ?)", [Date.now(), id, DAY_MS * o.fundingDays, Date.now()]);
    if (action === 'unbought') await run("UPDATE wants SET fulfilled=0 WHERE id=?", [id]);
    if (action === 'hide') await run("UPDATE gifts SET status='hidden' WHERE id=? AND status='paid'", [id]);
    if (action === 'reject') {
      const w = await get('SELECT img FROM wants WHERE id=?', [id]);
      if (w && w.img) fs.rm(path.join(o.dataDir, 'uploads', path.basename(String(w.img))), { force: true }, () => {});
      await run("DELETE FROM wants WHERE id=? AND status='pending'", [id]);
    }
    res.redirect(303, '/admin');
  }));

  app.use((err, req, res, next) => {
    if (err && err.type === 'entity.too.large') return res.status(413).json({ error: 'That upload is too large.' });
    if (err && err.type === 'entity.parse.failed') return res.status(400).json({ error: 'Bad request.' });
    if (err && err.status === 404) return res.status(404).type('text').send('Not found');
    console.error(err);
    res.status(500).json({ error: 'Something went wrong.' });
  });

  return { app, db, ready, all, get, run, business: o.business };
}

module.exports = { createApp, feeCents, splitFees, cleanLink };

if (require.main === module) {
  const key = process.env.STRIPE_SECRET_KEY || '';
  const stripe = key ? require('stripe')(key) : null;
  const inst = createApp({ stripe, requireBusiness: key.startsWith('sk_live_') });
  if (!businessComplete(inst.business)) console.warn('BUSINESS_NAME, BUSINESS_EMAIL and BUSINESS_STATE are not all set: your legal pages show gaps' + (key.startsWith('sk_live_') ? ', and payments are OFF until you set them.' : '.'));
  if (!stripe) console.warn('STRIPE_SECRET_KEY is not set: gifts are disabled until you add it.');
  else if (!process.env.STRIPE_WEBHOOK_SECRET) console.warn('STRIPE_WEBHOOK_SECRET is not set: payments will not be confirmed, so no gift will ever count.');
  if (!process.env.ADMIN_PASSWORD) console.warn('ADMIN_PASSWORD is not set: /admin is off, so new wants cannot be approved (unless AUTO_APPROVE=1).');
  if (!process.env.TURSO_DATABASE_URL) console.warn('TURSO_DATABASE_URL is not set: using a local file database. On a free host this is wiped on every restart.');
  const port = Number(process.env.PORT) || 3000;
  inst.ready.then(() => inst.app.listen(port, () => console.log('Whim is running on port ' + port)))
    .catch((e) => { console.error('Could not open the database:', e.message); process.exit(1); });
}
'use strict';
/**
 * Whim live server.
 *
 * - Serves the site from /public and a small JSON API.
 * - Stores wants and gifts in a libSQL/SQLite database: Turso (free hosted) in production,
 *   or a local file when TURSO_DATABASE_URL is not set.
 * - Takes payments with Stripe Checkout. A gift only counts (and only reaches the
 *   leaderboard) after Stripe's signed webhook confirms the payment.
 * - New wants wait for your approval at /admin before they appear on the site.
 * - Photo uploads are off by default (they need a persistent disk). Set PHOTOS=1 to turn them on.
 */
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const { renderLegal, businessComplete } = require('./legal');
const express = require('express');
const { createClient } = require('@libsql/client');

const CATS = ['Gaming', 'Wheels', 'Travel', 'Home', 'Style', 'Music', 'Outdoors', 'Audio', 'Other'];
const MAX_GIFT = 100000; // dollars, per gift

/**
 * Card processing fee, in cents, added on top of a gift so the want receives the full amount.
 * Solves total - (pct * total + fixed) = gift for total, rounded up to the next cent.
 * Defaults are Stripe's standard US card rate (2.9% + 30 cents). Set FEE_PERCENT=0 and FEE_FIXED=0 to turn fees off.
 */
function feeCents(amountDollars, percent, fixedDollars) {
  const gift = Math.round(amountDollars * 100), pct = percent / 100, fx = Math.round(fixedDollars * 100);
  if (!gift || (!pct && !fx)) return 0;
  return Math.ceil((gift + fx) / (1 - pct) - 1e-9) - gift;
}

/**
 * Splits what a donor pays into: the gift, Whim's service fee (a percent of the gift plus a fixed amount, kept by you),
 * and the card processing fee. The processing fee is grossed up on gift + service fee, so after Stripe takes
 * its cut you keep the gift plus the full service fee. All amounts are in cents.
 */
function splitFees(amountDollars, servicePercent, percent, fixedDollars, serviceFixedDollars) {
  const gift = Math.round(amountDollars * 100);
  if (!gift) return { service: 0, processing: 0, total: 0 };
  const sfx = Math.round((serviceFixedDollars || 0) * 100);
  const service = (servicePercent > 0 || sfx > 0) ? Math.ceil(gift * (servicePercent || 0) / 100 + sfx - 1e-9) : 0;
  const pct = percent / 100, fx = Math.round(fixedDollars * 100), base = gift + service;
  const processing = (!pct && !fx) ? 0 : Math.ceil((base + fx) / (1 - pct) - 1e-9) - base;
  return { service, processing, total: service + processing };
}

function clean(s, max) {
  return String(s == null ? '' : s).replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max);
}
/* A product link must be a plain https address on a real-looking site. Returns a cleaned string or null. */
function cleanLink(v) {
  const s = String(v == null ? '' : v).trim();
  if (!s || s.length > 300 || /\s/.test(s)) return null;
  let u; try { u = new URL(s); } catch (e) { return null; }
  if (u.protocol !== 'https:' || u.username || u.password || u.port) return null;
  const h = u.hostname.toLowerCase();
  if (!/^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(h) || /^\d+(\.\d+){3}$/.test(h) || /\.(local|internal|localhost|lan|home|test|invalid)$/.test(h)) return null;
  u.hash = '';
  const out = u.href;
  return out.length <= 500 ? out : null;
}
const hasLink = (s) => /https?:\/\/|www\.|\.(com|net|org|io|co)\b/i.test(s);
const escHtml = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

function createApp(opts) {
  const o = Object.assign({
    dataDir: process.env.DATA_DIR || path.join(__dirname, 'data'),
    dbUrl: process.env.TURSO_DATABASE_URL || '',
    dbToken: process.env.TURSO_AUTH_TOKEN || '',
    baseUrl: (process.env.BASE_URL || process.env.RENDER_EXTERNAL_URL || 'http://localhost:' + (process.env.PORT || 3000)).replace(/\/$/, ''),
    adminPassword: process.env.ADMIN_PASSWORD || '',
    autoApprove: process.env.AUTO_APPROVE === '1',
    photos: process.env.PHOTOS === '1',
    stripe: null,
    webhookSecret: process.env.STRIPE_WEBHOOK_SECRET || '',
    trustProxy: process.env.TRUST_PROXY === '1',
    csp: process.env.DISABLE_CSP !== '1',
    business: { name: (process.env.BUSINESS_NAME || '').trim(), email: (process.env.BUSINESS_EMAIL || '').trim(), address: (process.env.BUSINESS_ADDRESS || '').trim(), state: (process.env.BUSINESS_STATE || '').trim() },
    requireBusiness: false,
    feePercent: process.env.FEE_PERCENT != null && process.env.FEE_PERCENT !== '' ? Number(process.env.FEE_PERCENT) : 2.9,
    maxPrice: Math.max(5, Math.floor(Number(process.env.MAX_PRICE) || 2000)),
    servicePercent: process.env.SERVICE_FEE_PERCENT != null && process.env.SERVICE_FEE_PERCENT !== '' ? Math.max(0, Number(process.env.SERVICE_FEE_PERCENT) || 0) : 3,
    serviceFixed: process.env.SERVICE_FEE_FIXED != null && process.env.SERVICE_FEE_FIXED !== '' ? Math.max(0, Number(process.env.SERVICE_FEE_FIXED) || 0) : 0.2,
    feeFixed: process.env.FEE_FIXED != null && process.env.FEE_FIXED !== '' ? Number(process.env.FEE_FIXED) : 0.3,
  }, opts || {});

  if (o.photos) fs.mkdirSync(path.join(o.dataDir, 'uploads'), { recursive: true });
  if (!o.dbUrl) fs.mkdirSync(o.dataDir, { recursive: true });
  const db = createClient({ url: o.dbUrl || 'file:' + path.join(o.dataDir, 'whim.db'), authToken: o.dbToken || undefined });

  /* tiny query helpers: rows come back as plain objects */
  const all = async (sql, args = []) => {
    const r = await db.execute({ sql, args });
    return r.rows.map((row) => { const x = {}; r.columns.forEach((c) => { x[c] = row[c]; }); return x; });
  };
  const get = async (sql, args = []) => (await all(sql, args))[0];
  const run = (sql, args = []) => db.execute({ sql, args });

  const ready = (async () => {
  await db.executeMultiple(`
    CREATE TABLE IF NOT EXISTS wants (
      id TEXT PRIMARY KEY, short TEXT NOT NULL, price INTEGER NOT NULL, cat TEXT NOT NULL, tone INTEGER NOT NULL,
      wanter TEXT NOT NULL, city TEXT NOT NULL, title TEXT NOT NULL, story TEXT NOT NULL, img TEXT,
      status TEXT NOT NULL DEFAULT 'pending', created INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS gifts (
      id TEXT PRIMARY KEY, want_id TEXT NOT NULL, amount INTEGER NOT NULL, patron TEXT NOT NULL, anon INTEGER NOT NULL DEFAULT 0,
      note TEXT NOT NULL DEFAULT '', fee INTEGER NOT NULL DEFAULT 0, status TEXT NOT NULL DEFAULT 'pending', session_id TEXT, payment_intent TEXT,
      created INTEGER NOT NULL, paid_at INTEGER
    );
    CREATE INDEX IF NOT EXISTS gifts_want ON gifts(want_id, status);
    CREATE INDEX IF NOT EXISTS gifts_pi ON gifts(payment_intent);
  `);
  /* private fulfillment fields; ALTER fails harmlessly if the column already exists */
  for (const col of ["contact TEXT NOT NULL DEFAULT ''", "ship TEXT NOT NULL DEFAULT ''", 'fulfilled INTEGER NOT NULL DEFAULT 0', "img_alt TEXT NOT NULL DEFAULT ''", 'consent_at INTEGER NOT NULL DEFAULT 0', "link TEXT NOT NULL DEFAULT ''"]) {
    try { await db.execute('ALTER TABLE wants ADD COLUMN ' + col); } catch (e) { /* already there */ }
  }
  for (const col of ['consent_at INTEGER NOT NULL DEFAULT 0', 'service_fee INTEGER NOT NULL DEFAULT 0']) {
    try { await db.execute('ALTER TABLE gifts ADD COLUMN ' + col); } catch (e) { /* already there */ }
  }
  /* we no longer ask for a postal address, so remove any that were collected earlier */
  try { await db.execute("UPDATE wants SET ship='' WHERE ship <> ''"); } catch (e) { /* ignore */ }
  })();

  const stripe = o.stripe;
  const app = express();
  app.disable('x-powered-by');
  if (o.trustProxy) app.set('trust proxy', 1);

  const indexHtml = fs.readFileSync(path.join(__dirname, 'public', 'index.html'), 'utf8')
    .replace('<!--WHIM_CONFIG-->', '<script>window.WHIM_CONFIG=' + JSON.stringify({ mode: 'live', provider: 'Stripe', maxPrice: o.maxPrice, feePercent: o.feePercent, feeFixed: o.feeFixed, serviceFeePercent: o.servicePercent, serviceFeeFixed: o.serviceFixed, photos: o.photos, business: { name: o.business.name, email: o.business.email, address: o.business.address } }).replace(/</g, '\\u003c') + ';</script>');

  app.use((req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=(), payment=(), interest-cohort=()');
    if (o.trustProxy) res.setHeader('Strict-Transport-Security', 'max-age=15552000');
    if (o.csp) {
      res.setHeader('Content-Security-Policy',
        "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; " +
        "font-src 'self'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'self'; form-action 'self'");
    }
    next();
  });

  /* async route errors go to the error handler (Express 4 does not do this itself) */
  const ah = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

  /* ---------- tiny in-memory rate limiter ---------- */
  const hits = new Map();
  const limit = (name, max, windowMs) => (req, res, next) => {
    const key = name + ':' + req.ip, t = Date.now();
    const arr = (hits.get(key) || []).filter((x) => t - x < windowMs);
    if (arr.length >= max) return res.status(429).json({ error: 'Too many requests. Wait a bit and try again.' });
    arr.push(t); hits.set(key, arr); next();
  };
  setInterval(() => { const t = Date.now(); for (const [k, v] of hits) if (!v.some((x) => t - x < 3600000)) hits.delete(k); }, 600000).unref();

  /* ---------- Stripe webhook (needs the raw body, so it goes before express.json) ---------- */
  app.post('/api/webhook', express.raw({ type: 'application/json', limit: '1mb' }), async (req, res) => {
    if (!stripe || !o.webhookSecret) return res.status(503).json({ error: 'Webhook not configured.' });
    let event;
    try {
      event = stripe.webhooks.constructEvent(req.body, req.headers['stripe-signature'], o.webhookSecret);
    } catch (e) {
      return res.status(400).json({ error: 'Bad signature.' });
    }
    try {
      const obj = event.data && event.data.object;
      if (!obj) {
        console.warn('Webhook event ' + event.type + ' has no data object. In Stripe, make the destination payload style "Snapshot", not "Thin".');
        return res.json({ received: true, ignored: 'no data object (use Snapshot payload style)' });
      }
      if (event.type === 'checkout.session.completed' || event.type === 'checkout.session.async_payment_succeeded') {
        const giftId = obj.metadata && obj.metadata.gift_id;
        const gift = giftId && await get('SELECT * FROM gifts WHERE id = ?', [giftId]);
        if (gift && obj.payment_status === 'paid' && gift.status === 'pending'
            && obj.amount_total === gift.amount * 100 + gift.fee && String(obj.currency).toLowerCase() === 'usd') {
          await run("UPDATE gifts SET status='paid', paid_at=?, payment_intent=? WHERE id=? AND status='pending'",
            [Date.now(), typeof obj.payment_intent === 'string' ? obj.payment_intent : null, gift.id]);
        }
      } else if (event.type === 'checkout.session.expired' || event.type === 'checkout.session.async_payment_failed') {
        const giftId = obj.metadata && obj.metadata.gift_id;
        if (giftId) await run("DELETE FROM gifts WHERE id = ? AND status = 'pending'", [giftId]);
      } else if (event.type === 'charge.refunded' && obj.refunded && obj.payment_intent) {
        await run("UPDATE gifts SET status='refunded' WHERE payment_intent = ? AND status='paid'", [obj.payment_intent]);
      } else if (event.type === 'charge.dispute.created' && obj.payment_intent) {
        await run("UPDATE gifts SET status='disputed' WHERE payment_intent = ? AND status='paid'", [obj.payment_intent]);
      }
    } catch (e) {
      console.error('webhook handling failed', e);
      return res.status(500).json({ error: 'Handler failed.' });
    }
    res.json({ received: true });
  });

  /* ---------- public pages and uploads ---------- */
  app.get(['/', '/index.html'], (req, res) => { res.type('html').send(indexHtml); });
  app.use('/fonts', express.static(path.join(__dirname, 'public', 'fonts'), { maxAge: '30d', index: false, dotfiles: 'ignore' }));
  for (const slug of ['privacy', 'terms', 'cookies', 'refunds']) {
    app.get('/' + slug, (req, res) => res.type('html').send(renderLegal(slug, o.business, { servicePercent: o.servicePercent, serviceFixed: o.serviceFixed })));
  }
  if (o.photos) {
    app.use('/uploads', express.static(path.join(o.dataDir, 'uploads'), {
      maxAge: '7d', fallthrough: false, index: false,
      setHeaders: (res) => { res.setHeader('Content-Type', 'image/jpeg'); res.setHeader('Content-Security-Policy', "default-src 'none'"); },
    }));
  }
  app.get('/healthz', (req, res) => res.json({ ok: true }));

  /* ---------- API ---------- */
  app.get('/api/state', ah(async (req, res) => {
    const wants = await all("SELECT id, short, price, cat, tone, wanter, city, title, story, img, img_alt AS alt, link, created, CASE WHEN fulfilled > 0 THEN 1 ELSE 0 END AS bought FROM wants WHERE status='approved' ORDER BY created DESC");
    const gifts = (await all(
      "SELECT g.id, g.want_id AS wantId, g.amount, g.patron, g.anon, g.note, g.paid_at AS created FROM gifts g JOIN wants w ON w.id = g.want_id " +
      "WHERE g.status='paid' AND w.status='approved' ORDER BY g.paid_at DESC LIMIT 5000"))
      .map((g) => ({ id: g.id, wantId: g.wantId, amount: g.amount, patron: g.anon ? 'Anonymous Legend' : g.patron, anon: g.anon ? 1 : 0, note: g.note, created: g.created }));
    res.set('Cache-Control', 'no-store').json({ wants, gifts });
  }));

  app.post('/api/wants', limit('wants', 5, 3600000), express.json({ limit: '1.5mb' }), ah(async (req, res) => {
    const b = req.body || {};
    const name = clean(b.name, 24), city = clean(b.city, 30), short = clean(b.short, 22), story = clean(b.story, 220);
    const price = Number(b.price), cat = String(b.cat || '');
    const contact = clean(b.contact, 80), alt = clean(b.alt, 120);
    if (b.agree !== true) return res.status(400).json({ error: 'Please agree to the Terms and Privacy Policy to post a want.' });
    if (!/^[^\s@<>"']+@[^\s@<>"']+\.[^\s@<>"']{2,}$/.test(contact)) return res.status(400).json({ error: 'Enter an email address we can reach you at.' });
    if (!name || !short || !story) return res.status(400).json({ error: 'Fill in your name, the want and your pitch.' });
    if (!Number.isInteger(price) || price < 5 || price > o.maxPrice) return res.status(400).json({ error: 'Enter a price between $5 and $' + o.maxPrice.toLocaleString('en-US') + '.' });
    if (!CATS.includes(cat)) return res.status(400).json({ error: 'Pick a category from the list.' });
    if ([name, city, short, story, alt].some(hasLink)) return res.status(400).json({ error: 'Please leave links out of your pitch. Put the product link in the link box instead.' });
    const link = cleanLink(b.link);
    if (!link) return res.status(400).json({ error: 'Add a link to the item on a store or product page, starting with https://. It shows people the price is real.' });
    const tone = Number.isInteger(b.tone) && b.tone >= 0 && b.tone <= 5 ? b.tone : crypto.randomInt(0, 6);
    const id = crypto.randomUUID();
    let img = null;
    if (b.image) {
      if (!o.photos) return res.status(400).json({ error: 'Photos are not turned on yet. Post your want without one.' });
      const m = /^data:image\/jpeg;base64,([A-Za-z0-9+/=]+)$/.exec(String(b.image));
      if (!m) return res.status(400).json({ error: 'The photo must be a JPG, PNG or WebP image.' });
      const buf = Buffer.from(m[1], 'base64');
      if (buf.length > 700 * 1024) return res.status(400).json({ error: 'That photo is too large. Try a smaller one.' });
      if (!(buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff)) return res.status(400).json({ error: 'That file is not a valid photo.' });
      fs.writeFileSync(path.join(o.dataDir, 'uploads', id + '.jpg'), buf);
      img = '/uploads/' + id + '.jpg';
    }
    const status = o.autoApprove ? 'approved' : 'pending';
    await run('INSERT INTO wants (id, short, price, cat, tone, wanter, city, title, story, img, status, created, contact, ship, img_alt, consent_at, link) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
      [id, short, price, cat, tone, name, city, 'I want a ' + short, story, img, status, Date.now(), contact, '', img ? alt : '', Date.now(), link]);
    res.json({ ok: true, id, status });
  }));

  app.post('/api/checkout', limit('checkout', 20, 600000), express.json({ limit: '10kb' }), ah(async (req, res) => {
    if (!stripe) return res.status(503).json({ error: 'Payments are not set up yet. Check back soon.' });
    if (o.requireBusiness && !businessComplete(o.business)) return res.status(503).json({ error: 'Payments are not available yet. Check back soon.' });
    const b = req.body || {};
    if (b.agree !== true) return res.status(400).json({ error: 'Please agree to the Terms and confirm you are 18 or older.' });
    const want = await get("SELECT * FROM wants WHERE id = ? AND status='approved'", [String(b.wantId || '')]);
    if (!want) return res.status(404).json({ error: 'That want was not found.' });
    let amount = Number(b.amount);
    if (!Number.isInteger(amount) || amount < 1 || amount > MAX_GIFT) return res.status(400).json({ error: 'Enter a whole-dollar amount from $1 to $' + MAX_GIFT.toLocaleString('en-US') + '.' });
    const anon = b.anon === true;
    const patron = anon ? 'Anonymous Legend' : clean(b.name, 28);
    const note = clean(b.note, 80);
    if (!patron) return res.status(400).json({ error: 'Add a name for the board, or choose anonymous.' });
    if (hasLink(patron) || hasLink(note)) return res.status(400).json({ error: 'Please leave links out of your name and note.' });
    const raised = Number((await get("SELECT COALESCE(SUM(amount),0) AS s FROM gifts WHERE want_id = ? AND status='paid'", [want.id])).s);
    const remaining = want.price - raised;
    if (remaining <= 0) return res.status(409).json({ error: 'This want is already fully funded.' });
    amount = Math.min(amount, remaining);

    const giftId = crypto.randomUUID();
    const fees = splitFees(amount, o.servicePercent, o.feePercent, o.feeFixed, o.serviceFixed);
    const fee = fees.total; /* stored total of both fees; the webhook checks amount_total = gift + fee */
    await run('INSERT INTO gifts (id, want_id, amount, patron, anon, note, fee, service_fee, status, created, consent_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)',
      [giftId, want.id, amount, patron, anon ? 1 : 0, note, fee, fees.service, 'pending', Date.now(), Date.now()]);
    try {
      const session = await stripe.checkout.sessions.create({
        mode: 'payment',
        line_items: [{ quantity: 1, price_data: { currency: 'usd', unit_amount: amount * 100, product_data: { name: 'Gift toward ' + want.wanter + "'s " + want.short } } }]
          .concat(fees.service > 0 ? [{ quantity: 1, price_data: { currency: 'usd', unit_amount: fees.service, product_data: { name: 'Whim service fee' } } }] : [])
          .concat(fees.processing > 0 ? [{ quantity: 1, price_data: { currency: 'usd', unit_amount: fees.processing, product_data: { name: 'Card processing fee' } } }] : []),
        client_reference_id: giftId,
        metadata: { gift_id: giftId, want_id: want.id },
        success_url: o.baseUrl + '/?paid=1',
        cancel_url: o.baseUrl + '/?cancelled=1',
      });
      await run('UPDATE gifts SET session_id = ? WHERE id = ?', [session.id, giftId]);
      res.json({ url: session.url });
    } catch (e) {
      console.error('stripe checkout failed', e && e.message);
      await run("DELETE FROM gifts WHERE id = ? AND status='pending'", [giftId]);
      res.status(502).json({ error: 'Could not start checkout. Try again in a moment.' });
    }
  }));

  /* ---------- admin ---------- */
  const sign = (id, action) => crypto.createHmac('sha256', o.adminPassword).update(id + ':' + action).digest('hex');
  const same = (a, b) => { const x = Buffer.from(String(a)), y = Buffer.from(String(b)); return x.length === y.length && crypto.timingSafeEqual(x, y); };
  const auth = (req, res, next) => {
    if (!o.adminPassword) return res.status(503).type('text').send('Admin is off. Set ADMIN_PASSWORD to turn it on.');
    const h = req.headers.authorization || '';
    const pw = h.startsWith('Basic ') ? Buffer.from(h.slice(6), 'base64').toString().split(':').slice(1).join(':') : '';
    if (!same(pw, o.adminPassword)) { res.set('WWW-Authenticate', 'Basic realm="Whim admin"'); return res.status(401).send('Sign in'); }
    next();
  };
  const btn = (action, id, label, cls) =>
    '<form method="post" action="/admin/' + action + '/' + escHtml(id) + '" style="display:inline"><input type="hidden" name="t" value="' + sign(id, action) + '"><button class="' + cls + '">' + label + '</button></form>';

  app.get('/admin', auth, ah(async (req, res) => {
    const money = "COALESCE((SELECT SUM(amount) FROM gifts WHERE want_id = wants.id AND status='paid'), 0) AS raised";
    const pending = await all("SELECT *, " + money + " FROM wants WHERE status='pending' ORDER BY created");
    const live = await all("SELECT *, " + money + " FROM wants WHERE status='approved' ORDER BY created DESC");
    const gifts = await all("SELECT g.*, w.short FROM gifts g JOIN wants w ON w.id=g.want_id WHERE g.status='paid' ORDER BY g.paid_at DESC LIMIT 50");
    const toBuy = live.filter((w) => Number(w.raised) >= w.price && !w.fulfilled);
    const bought = live.filter((w) => w.fulfilled);
    const open = live.filter((w) => Number(w.raised) < w.price);
    const card = (w, actions, showPrivate) => '<div class="c">' + (w.img ? '<img src="' + escHtml(w.img) + '" alt="">' : '') +
      '<div><b>' + escHtml(w.short) + '</b> &middot; $' + w.price + ' &middot; ' + escHtml(w.cat) + ' &middot; raised $' + Number(w.raised) + '<br>' + escHtml(w.wanter) + ', ' + escHtml(w.city) + '<br><i>' + escHtml(w.story) + '</i><br>' +
      (cleanLink(w.link) ? '<b>Item link:</b> <a href="' + escHtml(cleanLink(w.link)) + '" target="_blank" rel="noopener noreferrer nofollow">' + escHtml(new URL(cleanLink(w.link)).hostname) + '</a> <small>(check that the price matches)</small><br>' : '') +
      (showPrivate ? '<div class="pv"><b>Send the gift card to this email:</b> ' + (w.contact ? escHtml(w.contact) : '<em>none on file</em>') + '</div>' : '') +
      actions + '</div></div>';
    res.type('html').send('<!DOCTYPE html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Whim Gifts admin</title>' +
      '<style>body{font:16px system-ui;max-width:860px;margin:24px auto;padding:0 16px}.c{display:flex;gap:12px;border:1px solid #ccc;border-radius:10px;padding:12px;margin:10px 0}.c img{width:140px;height:105px;object-fit:cover;border-radius:8px}button{padding:6px 12px;border-radius:8px;border:1px solid #333;background:#fff;cursor:pointer;margin-top:6px}.ok{background:#17583f;color:#fff}.no{background:#e5432a;color:#fff;border-color:#e5432a}td,th{padding:4px 10px;text-align:left;border-bottom:1px solid #eee}.warn{background:#ffe1dc;border:2px solid #e5432a;border-radius:10px;padding:10px 14px}.pv{background:#fff8d6;border-radius:8px;padding:8px 10px;margin:8px 0}.buy{border-color:#17583f;border-width:2px}</style>' +
      '<h1>Whim Gifts admin</h1>' +
      (businessComplete(o.business) ? '' : '<p class="warn"><b>Legal pages are incomplete.</b> Set BUSINESS_NAME, BUSINESS_EMAIL and BUSINESS_STATE in Render (Environment). BUSINESS_ADDRESS is optional. With a live Stripe key, payments stay off until you do.</p>') +
      '<h2>Ready to buy (' + toBuy.length + ')</h2><p>These are fully funded. Buy an e-gift card for the store in the item link, for the full price shown (the card can be sent to the email below), then press "Mark gift card sent".</p>' +
      (toBuy.map((w) => card(w, btn('bought', w.id, 'Mark gift card sent', 'ok'), true).replace('class="c"', 'class="c buy"')).join('') || '<p>Nothing is fully funded yet.</p>') +
      '<h2>Waiting for approval (' + pending.length + ')</h2>' +
      (pending.map((w) => card(w, btn('approve', w.id, 'Approve', 'ok') + ' ' + btn('reject', w.id, 'Reject', 'no'), true)).join('') || '<p>Nothing waiting.</p>') +
      '<h2>Still raising (' + open.length + ')</h2><p>If you take down a want that already has paid gifts, refund those gifts in Stripe. See your Refund Policy.</p>' + (open.map((w) => card(w, btn('remove', w.id, 'Take down', 'no') + ' ' + btn('erase', w.id, 'Erase personal info', 'no'), false)).join('') || '<p>None yet.</p>') +
      '<h2>Gift card sent (' + bought.length + ')</h2>' + (bought.map((w) => card(w, btn('unbought', w.id, 'Undo', 'no') + ' ' + btn('erase', w.id, 'Erase personal info', 'no'), false)).join('') || '<p>None yet.</p>') +
      '<h2>Recent paid gifts</h2><p>Whim service fees collected on paid gifts (before any refunds you make in Stripe): <b>$' + (Number(((await get("SELECT COALESCE(SUM(service_fee),0) AS s FROM gifts WHERE status='paid'")) || {}).s || 0) / 100).toFixed(2) + '</b></p><table><tr><th>Who</th><th>Amount</th><th>Want</th><th>Note</th><th></th></tr>' +
      gifts.map((g) => '<tr><td>' + escHtml(g.patron) + (g.anon ? ' (anon)' : '') + '</td><td>$' + g.amount + '</td><td>' + escHtml(g.short) + '</td><td>' + escHtml(g.note) + '</td><td>' + btn('hide', g.id, 'Hide', 'no') + ' ' + btn('anon', g.id, 'Make anonymous', 'no') + '</td></tr>').join('') + '</table>');
  }));

  app.post('/admin/:action/:id', auth, express.urlencoded({ extended: false, limit: '5kb' }), ah(async (req, res) => {
    const { action, id } = req.params;
    if (!['approve', 'reject', 'remove', 'hide', 'bought', 'unbought', 'erase', 'anon'].includes(action) || !same(req.body && req.body.t || '', sign(id, action))) return res.status(400).send('Bad request');
    if (action === 'approve') await run("UPDATE wants SET status='approved' WHERE id=? AND status='pending'", [id]);
    if (action === 'remove') await run("UPDATE wants SET status='removed', ship='' WHERE id=?", [id]);
    if (action === 'erase') {
      const w = await get('SELECT img FROM wants WHERE id=?', [id]);
      if (w && w.img) fs.rm(path.join(o.dataDir, 'uploads', path.basename(String(w.img))), { force: true }, () => {});
      await run("UPDATE wants SET status='removed', ship='', contact='', wanter='Deleted', city='', story='Removed on request.', img=NULL, img_alt='', link='' WHERE id=?", [id]);
    }
    if (action === 'anon') await run("UPDATE gifts SET patron='Anonymous Legend', anon=1, note='' WHERE id=?", [id]);
    if (action === 'bought') await run("UPDATE wants SET fulfilled=?, ship='' WHERE id=? AND status='approved' AND fulfilled=0 AND (SELECT COALESCE(SUM(amount),0) FROM gifts WHERE want_id=wants.id AND status='paid') >= price", [Date.now(), id]);
    if (action === 'unbought') await run("UPDATE wants SET fulfilled=0 WHERE id=?", [id]);
    if (action === 'hide') await run("UPDATE gifts SET status='hidden' WHERE id=? AND status='paid'", [id]);
    if (action === 'reject') {
      const w = await get('SELECT img FROM wants WHERE id=?', [id]);
      if (w && w.img) fs.rm(path.join(o.dataDir, 'uploads', path.basename(String(w.img))), { force: true }, () => {});
      await run("DELETE FROM wants WHERE id=? AND status='pending'", [id]);
    }
    res.redirect(303, '/admin');
  }));

  app.use((err, req, res, next) => {
    if (err && err.type === 'entity.too.large') return res.status(413).json({ error: 'That upload is too large.' });
    if (err && err.type === 'entity.parse.failed') return res.status(400).json({ error: 'Bad request.' });
    if (err && err.status === 404) return res.status(404).type('text').send('Not found');
    console.error(err);
    res.status(500).json({ error: 'Something went wrong.' });
  });

  return { app, db, ready, all, get, run, business: o.business };
}

module.exports = { createApp, feeCents, splitFees, cleanLink };

if (require.main === module) {
  const key = process.env.STRIPE_SECRET_KEY || '';
  const stripe = key ? require('stripe')(key) : null;
  const inst = createApp({ stripe, requireBusiness: key.startsWith('sk_live_') });
  if (!businessComplete(inst.business)) console.warn('BUSINESS_NAME, BUSINESS_EMAIL and BUSINESS_STATE are not all set: your legal pages show gaps' + (key.startsWith('sk_live_') ? ', and payments are OFF until you set them.' : '.'));
  if (!stripe) console.warn('STRIPE_SECRET_KEY is not set: gifts are disabled until you add it.');
  else if (!process.env.STRIPE_WEBHOOK_SECRET) console.warn('STRIPE_WEBHOOK_SECRET is not set: payments will not be confirmed, so no gift will ever count.');
  if (!process.env.ADMIN_PASSWORD) console.warn('ADMIN_PASSWORD is not set: /admin is off, so new wants cannot be approved (unless AUTO_APPROVE=1).');
  if (!process.env.TURSO_DATABASE_URL) console.warn('TURSO_DATABASE_URL is not set: using a local file database. On a free host this is wiped on every restart.');
  const port = Number(process.env.PORT) || 3000;
  inst.ready.then(() => inst.app.listen(port, () => console.log('Whim is running on port ' + port)))
    .catch((e) => { console.error('Could not open the database:', e.message); process.exit(1); });
}
'use strict';
/**
 * Whim live server.
 *
 * - Serves the site from /public and a small JSON API.
 * - Stores wants and gifts in a libSQL/SQLite database: Turso (free hosted) in production,
 *   or a local file when TURSO_DATABASE_URL is not set.
 * - Takes payments with Stripe Checkout. A gift only counts (and only reaches the
 *   leaderboard) after Stripe's signed webhook confirms the payment.
 * - New wants wait for your approval at /admin before they appear on the site.
 * - Photo uploads are off by default (they need a persistent disk). Set PHOTOS=1 to turn them on.
 */
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const { renderLegal, businessComplete } = require('./legal');
const express = require('express');
const { createClient } = require('@libsql/client');

const CATS = ['Gaming', 'Wheels', 'Travel', 'Home', 'Style', 'Music', 'Outdoors', 'Audio', 'Other'];
const MAX_GIFT = 100000; // dollars, per gift

/**
 * Card processing fee, in cents, added on top of a gift so the want receives the full amount.
 * Solves total - (pct * total + fixed) = gift for total, rounded up to the next cent.
 * Defaults are Stripe's standard US card rate (2.9% + 30 cents). Set FEE_PERCENT=0 and FEE_FIXED=0 to turn fees off.
 */
function feeCents(amountDollars, percent, fixedDollars) {
  const gift = Math.round(amountDollars * 100), pct = percent / 100, fx = Math.round(fixedDollars * 100);
  if (!gift || (!pct && !fx)) return 0;
  return Math.ceil((gift + fx) / (1 - pct) - 1e-9) - gift;
}

/**
 * Splits what a donor pays into: the gift, Whim's service fee (a percent of the gift plus a fixed amount, kept by you),
 * and the card processing fee. The processing fee is grossed up on gift + service fee, so after Stripe takes
 * its cut you keep the gift plus the full service fee. All amounts are in cents.
 */
function splitFees(amountDollars, servicePercent, percent, fixedDollars, serviceFixedDollars) {
  const gift = Math.round(amountDollars * 100);
  if (!gift) return { service: 0, processing: 0, total: 0 };
  const sfx = Math.round((serviceFixedDollars || 0) * 100);
  const service = (servicePercent > 0 || sfx > 0) ? Math.ceil(gift * (servicePercent || 0) / 100 + sfx - 1e-9) : 0;
  const pct = percent / 100, fx = Math.round(fixedDollars * 100), base = gift + service;
  const processing = (!pct && !fx) ? 0 : Math.ceil((base + fx) / (1 - pct) - 1e-9) - base;
  return { service, processing, total: service + processing };
}

function clean(s, max) {
  return String(s == null ? '' : s).replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max);
}
/* A product link must be a plain https address on a real-looking site. Returns a cleaned string or null. */
function cleanLink(v) {
  const s = String(v == null ? '' : v).trim();
  if (!s || s.length > 300 || /\s/.test(s)) return null;
  let u; try { u = new URL(s); } catch (e) { return null; }
  if (u.protocol !== 'https:' || u.username || u.password || u.port) return null;
  const h = u.hostname.toLowerCase();
  if (!/^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(h) || /^\d+(\.\d+){3}$/.test(h) || /\.(local|internal|localhost|lan|home|test|invalid)$/.test(h)) return null;
  u.hash = '';
  const out = u.href;
  return out.length <= 500 ? out : null;
}
const hasLink = (s) => /https?:\/\/|www\.|\.(com|net|org|io|co)\b/i.test(s);
const escHtml = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

function createApp(opts) {
  const o = Object.assign({
    dataDir: process.env.DATA_DIR || path.join(__dirname, 'data'),
    dbUrl: process.env.TURSO_DATABASE_URL || '',
    dbToken: process.env.TURSO_AUTH_TOKEN || '',
    baseUrl: (process.env.BASE_URL || process.env.RENDER_EXTERNAL_URL || 'http://localhost:' + (process.env.PORT || 3000)).replace(/\/$/, ''),
    adminPassword: process.env.ADMIN_PASSWORD || '',
    autoApprove: process.env.AUTO_APPROVE === '1',
    photos: process.env.PHOTOS === '1',
    stripe: null,
    webhookSecret: process.env.STRIPE_WEBHOOK_SECRET || '',
    trustProxy: process.env.TRUST_PROXY === '1',
    csp: process.env.DISABLE_CSP !== '1',
    business: { name: (process.env.BUSINESS_NAME || '').trim(), email: (process.env.BUSINESS_EMAIL || '').trim(), address: (process.env.BUSINESS_ADDRESS || '').trim(), state: (process.env.BUSINESS_STATE || '').trim() },
    requireBusiness: false,
    feePercent: process.env.FEE_PERCENT != null && process.env.FEE_PERCENT !== '' ? Number(process.env.FEE_PERCENT) : 2.9,
    maxPrice: Math.max(5, Math.floor(Number(process.env.MAX_PRICE) || 2000)),
    servicePercent: process.env.SERVICE_FEE_PERCENT != null && process.env.SERVICE_FEE_PERCENT !== '' ? Math.max(0, Number(process.env.SERVICE_FEE_PERCENT) || 0) : 3,
    serviceFixed: process.env.SERVICE_FEE_FIXED != null && process.env.SERVICE_FEE_FIXED !== '' ? Math.max(0, Number(process.env.SERVICE_FEE_FIXED) || 0) : 0.2,
    feeFixed: process.env.FEE_FIXED != null && process.env.FEE_FIXED !== '' ? Number(process.env.FEE_FIXED) : 0.3,
  }, opts || {});

  if (o.photos) fs.mkdirSync(path.join(o.dataDir, 'uploads'), { recursive: true });
  if (!o.dbUrl) fs.mkdirSync(o.dataDir, { recursive: true });
  const db = createClient({ url: o.dbUrl || 'file:' + path.join(o.dataDir, 'whim.db'), authToken: o.dbToken || undefined });

  /* tiny query helpers: rows come back as plain objects */
  const all = async (sql, args = []) => {
    const r = await db.execute({ sql, args });
    return r.rows.map((row) => { const x = {}; r.columns.forEach((c) => { x[c] = row[c]; }); return x; });
  };
  const get = async (sql, args = []) => (await all(sql, args))[0];
  const run = (sql, args = []) => db.execute({ sql, args });

  const ready = (async () => {
  await db.executeMultiple(`
    CREATE TABLE IF NOT EXISTS wants (
      id TEXT PRIMARY KEY, short TEXT NOT NULL, price INTEGER NOT NULL, cat TEXT NOT NULL, tone INTEGER NOT NULL,
      wanter TEXT NOT NULL, city TEXT NOT NULL, title TEXT NOT NULL, story TEXT NOT NULL, img TEXT,
      status TEXT NOT NULL DEFAULT 'pending', created INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS gifts (
      id TEXT PRIMARY KEY, want_id TEXT NOT NULL, amount INTEGER NOT NULL, patron TEXT NOT NULL, anon INTEGER NOT NULL DEFAULT 0,
      note TEXT NOT NULL DEFAULT '', fee INTEGER NOT NULL DEFAULT 0, status TEXT NOT NULL DEFAULT 'pending', session_id TEXT, payment_intent TEXT,
      created INTEGER NOT NULL, paid_at INTEGER
    );
    CREATE INDEX IF NOT EXISTS gifts_want ON gifts(want_id, status);
    CREATE INDEX IF NOT EXISTS gifts_pi ON gifts(payment_intent);
  `);
  /* private fulfillment fields; ALTER fails harmlessly if the column already exists */
  for (const col of ["contact TEXT NOT NULL DEFAULT ''", "ship TEXT NOT NULL DEFAULT ''", 'fulfilled INTEGER NOT NULL DEFAULT 0', "img_alt TEXT NOT NULL DEFAULT ''", 'consent_at INTEGER NOT NULL DEFAULT 0', "link TEXT NOT NULL DEFAULT ''"]) {
    try { await db.execute('ALTER TABLE wants ADD COLUMN ' + col); } catch (e) { /* already there */ }
  }
  for (const col of ['consent_at INTEGER NOT NULL DEFAULT 0', 'service_fee INTEGER NOT NULL DEFAULT 0']) {
    try { await db.execute('ALTER TABLE gifts ADD COLUMN ' + col); } catch (e) { /* already there */ }
  }
  /* we no longer ask for a postal address, so remove any that were collected earlier */
  try { await db.execute("UPDATE wants SET ship='' WHERE ship <> ''"); } catch (e) { /* ignore */ }
  })();

  const stripe = o.stripe;
  const app = express();
  app.disable('x-powered-by');
  if (o.trustProxy) app.set('trust proxy', 1);

  const indexHtml = fs.readFileSync(path.join(__dirname, 'public', 'index.html'), 'utf8')
    .replace('<!--WHIM_CONFIG-->', '<script>window.WHIM_CONFIG=' + JSON.stringify({ mode: 'live', provider: 'Stripe', maxPrice: o.maxPrice, feePercent: o.feePercent, feeFixed: o.feeFixed, serviceFeePercent: o.servicePercent, serviceFeeFixed: o.serviceFixed, photos: o.photos, business: { name: o.business.name, email: o.business.email, address: o.business.address } }).replace(/</g, '\\u003c') + ';</script>');

  app.use((req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=(), payment=(), interest-cohort=()');
    if (o.trustProxy) res.setHeader('Strict-Transport-Security', 'max-age=15552000');
    if (o.csp) {
      res.setHeader('Content-Security-Policy',
        "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; " +
        "font-src 'self'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'self'; form-action 'self'");
    }
    next();
  });

  /* async route errors go to the error handler (Express 4 does not do this itself) */
  const ah = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

  /* ---------- tiny in-memory rate limiter ---------- */
  const hits = new Map();
  const limit = (name, max, windowMs) => (req, res, next) => {
    const key = name + ':' + req.ip, t = Date.now();
    const arr = (hits.get(key) || []).filter((x) => t - x < windowMs);
    if (arr.length >= max) return res.status(429).json({ error: 'Too many requests. Wait a bit and try again.' });
    arr.push(t); hits.set(key, arr); next();
  };
  setInterval(() => { const t = Date.now(); for (const [k, v] of hits) if (!v.some((x) => t - x < 3600000)) hits.delete(k); }, 600000).unref();

  /* ---------- Stripe webhook (needs the raw body, so it goes before express.json) ---------- */
  app.post('/api/webhook', express.raw({ type: 'application/json', limit: '1mb' }), async (req, res) => {
    if (!stripe || !o.webhookSecret) return res.status(503).json({ error: 'Webhook not configured.' });
    let event;
    try {
      event = stripe.webhooks.constructEvent(req.body, req.headers['stripe-signature'], o.webhookSecret);
    } catch (e) {
      return res.status(400).json({ error: 'Bad signature.' });
    }
    try {
      const obj = event.data && event.data.object;
      if (!obj) {
        console.warn('Webhook event ' + event.type + ' has no data object. In Stripe, make the destination payload style "Snapshot", not "Thin".');
        return res.json({ received: true, ignored: 'no data object (use Snapshot payload style)' });
      }
      if (event.type === 'checkout.session.completed' || event.type === 'checkout.session.async_payment_succeeded') {
        const giftId = obj.metadata && obj.metadata.gift_id;
        const gift = giftId && await get('SELECT * FROM gifts WHERE id = ?', [giftId]);
        if (gift && obj.payment_status === 'paid' && gift.status === 'pending'
            && obj.amount_total === gift.amount * 100 + gift.fee && String(obj.currency).toLowerCase() === 'usd') {
          await run("UPDATE gifts SET status='paid', paid_at=?, payment_intent=? WHERE id=? AND status='pending'",
            [Date.now(), typeof obj.payment_intent === 'string' ? obj.payment_intent : null, gift.id]);
        }
      } else if (event.type === 'checkout.session.expired' || event.type === 'checkout.session.async_payment_failed') {
        const giftId = obj.metadata && obj.metadata.gift_id;
        if (giftId) await run("DELETE FROM gifts WHERE id = ? AND status = 'pending'", [giftId]);
      } else if (event.type === 'charge.refunded' && obj.refunded && obj.payment_intent) {
        await run("UPDATE gifts SET status='refunded' WHERE payment_intent = ? AND status='paid'", [obj.payment_intent]);
      } else if (event.type === 'charge.dispute.created' && obj.payment_intent) {
        await run("UPDATE gifts SET status='disputed' WHERE payment_intent = ? AND status='paid'", [obj.payment_intent]);
      }
    } catch (e) {
      console.error('webhook handling failed', e);
      return res.status(500).json({ error: 'Handler failed.' });
    }
    res.json({ received: true });
  });

  /* ---------- public pages and uploads ---------- */
  app.get(['/', '/index.html'], (req, res) => { res.type('html').send(indexHtml); });
  app.use('/fonts', express.static(path.join(__dirname, 'public', 'fonts'), { maxAge: '30d', index: false, dotfiles: 'ignore' }));
  for (const slug of ['privacy', 'terms', 'cookies', 'refunds']) {
    app.get('/' + slug, (req, res) => res.type('html').send(renderLegal(slug, o.business, { servicePercent: o.servicePercent, serviceFixed: o.serviceFixed })));
  }
  if (o.photos) {
    app.use('/uploads', express.static(path.join(o.dataDir, 'uploads'), {
      maxAge: '7d', fallthrough: false, index: false,
      setHeaders: (res) => { res.setHeader('Content-Type', 'image/jpeg'); res.setHeader('Content-Security-Policy', "default-src 'none'"); },
    }));
  }
  app.get('/healthz', (req, res) => res.json({ ok: true }));

  /* ---------- API ---------- */
  app.get('/api/state', ah(async (req, res) => {
    const wants = await all("SELECT id, short, price, cat, tone, wanter, city, title, story, img, img_alt AS alt, link, created, CASE WHEN fulfilled > 0 THEN 1 ELSE 0 END AS bought FROM wants WHERE status='approved' ORDER BY created DESC");
    const gifts = (await all(
      "SELECT g.id, g.want_id AS wantId, g.amount, g.patron, g.anon, g.note, g.paid_at AS created FROM gifts g JOIN wants w ON w.id = g.want_id " +
      "WHERE g.status='paid' AND w.status='approved' ORDER BY g.paid_at DESC LIMIT 5000"))
      .map((g) => ({ id: g.id, wantId: g.wantId, amount: g.amount, patron: g.anon ? 'Anonymous Legend' : g.patron, anon: g.anon ? 1 : 0, note: g.note, created: g.created }));
    res.set('Cache-Control', 'no-store').json({ wants, gifts });
  }));

  app.post('/api/wants', limit('wants', 5, 3600000), express.json({ limit: '1.5mb' }), ah(async (req, res) => {
    const b = req.body || {};
    const name = clean(b.name, 24), city = clean(b.city, 30), short = clean(b.short, 22), story = clean(b.story, 220);
    const price = Number(b.price), cat = String(b.cat || '');
    const contact = clean(b.contact, 80), alt = clean(b.alt, 120);
    if (b.agree !== true) return res.status(400).json({ error: 'Please agree to the Terms and Privacy Policy to post a want.' });
    if (!/^[^\s@<>"']+@[^\s@<>"']+\.[^\s@<>"']{2,}$/.test(contact)) return res.status(400).json({ error: 'Enter an email address we can reach you at.' });
    if (!name || !short || !story) return res.status(400).json({ error: 'Fill in your name, the want and your pitch.' });
    if (!Number.isInteger(price) || price < 5 || price > o.maxPrice) return res.status(400).json({ error: 'Enter a price between $5 and $' + o.maxPrice.toLocaleString('en-US') + '.' });
    if (!CATS.includes(cat)) return res.status(400).json({ error: 'Pick a category from the list.' });
    if ([name, city, short, story, alt].some(hasLink)) return res.status(400).json({ error: 'Please leave links out of your pitch. Put the product link in the link box instead.' });
    const link = cleanLink(b.link);
    if (!link) return res.status(400).json({ error: 'Add a link to the item on a store or product page, starting with https://. It shows people the price is real.' });
    const tone = Number.isInteger(b.tone) && b.tone >= 0 && b.tone <= 5 ? b.tone : crypto.randomInt(0, 6);
    const id = crypto.randomUUID();
    let img = null;
    if (b.image) {
      if (!o.photos) return res.status(400).json({ error: 'Photos are not turned on yet. Post your want without one.' });
      const m = /^data:image\/jpeg;base64,([A-Za-z0-9+/=]+)$/.exec(String(b.image));
      if (!m) return res.status(400).json({ error: 'The photo must be a JPG, PNG or WebP image.' });
      const buf = Buffer.from(m[1], 'base64');
      if (buf.length > 700 * 1024) return res.status(400).json({ error: 'That photo is too large. Try a smaller one.' });
      if (!(buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff)) return res.status(400).json({ error: 'That file is not a valid photo.' });
      fs.writeFileSync(path.join(o.dataDir, 'uploads', id + '.jpg'), buf);
      img = '/uploads/' + id + '.jpg';
    }
    const status = o.autoApprove ? 'approved' : 'pending';
    await run('INSERT INTO wants (id, short, price, cat, tone, wanter, city, title, story, img, status, created, contact, ship, img_alt, consent_at, link) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
      [id, short, price, cat, tone, name, city, 'I want a ' + short, story, img, status, Date.now(), contact, '', img ? alt : '', Date.now(), link]);
    res.json({ ok: true, id, status });
  }));

  app.post('/api/checkout', limit('checkout', 20, 600000), express.json({ limit: '10kb' }), ah(async (req, res) => {
    if (!stripe) return res.status(503).json({ error: 'Payments are not set up yet. Check back soon.' });
    if (o.requireBusiness && !businessComplete(o.business)) return res.status(503).json({ error: 'Payments are not available yet. Check back soon.' });
    const b = req.body || {};
    if (b.agree !== true) return res.status(400).json({ error: 'Please agree to the Terms and confirm you are 18 or older.' });
    const want = await get("SELECT * FROM wants WHERE id = ? AND status='approved'", [String(b.wantId || '')]);
    if (!want) return res.status(404).json({ error: 'That want was not found.' });
    let amount = Number(b.amount);
    if (!Number.isInteger(amount) || amount < 1 || amount > MAX_GIFT) return res.status(400).json({ error: 'Enter a whole-dollar amount from $1 to $' + MAX_GIFT.toLocaleString('en-US') + '.' });
    const anon = b.anon === true;
    const patron = anon ? 'Anonymous Legend' : clean(b.name, 28);
    const note = clean(b.note, 80);
    if (!patron) return res.status(400).json({ error: 'Add a name for the board, or choose anonymous.' });
    if (hasLink(patron) || hasLink(note)) return res.status(400).json({ error: 'Please leave links out of your name and note.' });
    const raised = Number((await get("SELECT COALESCE(SUM(amount),0) AS s FROM gifts WHERE want_id = ? AND status='paid'", [want.id])).s);
    const remaining = want.price - raised;
    if (remaining <= 0) return res.status(409).json({ error: 'This want is already fully funded.' });
    amount = Math.min(amount, remaining);

    const giftId = crypto.randomUUID();
    const fees = splitFees(amount, o.servicePercent, o.feePercent, o.feeFixed, o.serviceFixed);
    const fee = fees.total; /* stored total of both fees; the webhook checks amount_total = gift + fee */
    await run('INSERT INTO gifts (id, want_id, amount, patron, anon, note, fee, service_fee, status, created, consent_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)',
      [giftId, want.id, amount, patron, anon ? 1 : 0, note, fee, fees.service, 'pending', Date.now(), Date.now()]);
    try {
      const session = await stripe.checkout.sessions.create({
        mode: 'payment',
        line_items: [{ quantity: 1, price_data: { currency: 'usd', unit_amount: amount * 100, product_data: { name: 'Gift toward ' + want.wanter + "'s " + want.short } } }]
          .concat(fees.service > 0 ? [{ quantity: 1, price_data: { currency: 'usd', unit_amount: fees.service, product_data: { name: 'Whim service fee' } } }] : [])
          .concat(fees.processing > 0 ? [{ quantity: 1, price_data: { currency: 'usd', unit_amount: fees.processing, product_data: { name: 'Card processing fee' } } }] : []),
        client_reference_id: giftId,
        metadata: { gift_id: giftId, want_id: want.id },
        success_url: o.baseUrl + '/?paid=1',
        cancel_url: o.baseUrl + '/?cancelled=1',
      });
      await run('UPDATE gifts SET session_id = ? WHERE id = ?', [session.id, giftId]);
      res.json({ url: session.url });
    } catch (e) {
      console.error('stripe checkout failed', e && e.message);
      await run("DELETE FROM gifts WHERE id = ? AND status='pending'", [giftId]);
      res.status(502).json({ error: 'Could not start checkout. Try again in a moment.' });
    }
  }));

  /* ---------- admin ---------- */
  const sign = (id, action) => crypto.createHmac('sha256', o.adminPassword).update(id + ':' + action).digest('hex');
  const same = (a, b) => { const x = Buffer.from(String(a)), y = Buffer.from(String(b)); return x.length === y.length && crypto.timingSafeEqual(x, y); };
  const auth = (req, res, next) => {
    if (!o.adminPassword) return res.status(503).type('text').send('Admin is off. Set ADMIN_PASSWORD to turn it on.');
    const h = req.headers.authorization || '';
    const pw = h.startsWith('Basic ') ? Buffer.from(h.slice(6), 'base64').toString().split(':').slice(1).join(':') : '';
    if (!same(pw, o.adminPassword)) { res.set('WWW-Authenticate', 'Basic realm="Whim admin"'); return res.status(401).send('Sign in'); }
    next();
  };
  const btn = (action, id, label, cls) =>
    '<form method="post" action="/admin/' + action + '/' + escHtml(id) + '" style="display:inline"><input type="hidden" name="t" value="' + sign(id, action) + '"><button class="' + cls + '">' + label + '</button></form>';

  app.get('/admin', auth, ah(async (req, res) => {
    const money = "COALESCE((SELECT SUM(amount) FROM gifts WHERE want_id = wants.id AND status='paid'), 0) AS raised";
    const pending = await all("SELECT *, " + money + " FROM wants WHERE status='pending' ORDER BY created");
    const live = await all("SELECT *, " + money + " FROM wants WHERE status='approved' ORDER BY created DESC");
    const gifts = await all("SELECT g.*, w.short FROM gifts g JOIN wants w ON w.id=g.want_id WHERE g.status='paid' ORDER BY g.paid_at DESC LIMIT 50");
    const toBuy = live.filter((w) => Number(w.raised) >= w.price && !w.fulfilled);
    const bought = live.filter((w) => w.fulfilled);
    const open = live.filter((w) => Number(w.raised) < w.price);
    const card = (w, actions, showPrivate) => '<div class="c">' + (w.img ? '<img src="' + escHtml(w.img) + '" alt="">' : '') +
      '<div><b>' + escHtml(w.short) + '</b> &middot; $' + w.price + ' &middot; ' + escHtml(w.cat) + ' &middot; raised $' + Number(w.raised) + '<br>' + escHtml(w.wanter) + ', ' + escHtml(w.city) + '<br><i>' + escHtml(w.story) + '</i><br>' +
      (cleanLink(w.link) ? '<b>Item link:</b> <a href="' + escHtml(cleanLink(w.link)) + '" target="_blank" rel="noopener noreferrer nofollow">' + escHtml(new URL(cleanLink(w.link)).hostname) + '</a> <small>(check that the price matches)</small><br>' : '') +
      (showPrivate ? '<div class="pv"><b>Send the gift card to this email:</b> ' + (w.contact ? escHtml(w.contact) : '<em>none on file</em>') + '</div>' : '') +
      actions + '</div></div>';
    res.type('html').send('<!DOCTYPE html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Whim Gifts admin</title>' +
      '<style>body{font:16px system-ui;max-width:860px;margin:24px auto;padding:0 16px}.c{display:flex;gap:12px;border:1px solid #ccc;border-radius:10px;padding:12px;margin:10px 0}.c img{width:140px;height:105px;object-fit:cover;border-radius:8px}button{padding:6px 12px;border-radius:8px;border:1px solid #333;background:#fff;cursor:pointer;margin-top:6px}.ok{background:#17583f;color:#fff}.no{background:#e5432a;color:#fff;border-color:#e5432a}td,th{padding:4px 10px;text-align:left;border-bottom:1px solid #eee}.warn{background:#ffe1dc;border:2px solid #e5432a;border-radius:10px;padding:10px 14px}.pv{background:#fff8d6;border-radius:8px;padding:8px 10px;margin:8px 0}.buy{border-color:#17583f;border-width:2px}</style>' +
      '<h1>Whim Gifts admin</h1>' +
      (businessComplete(o.business) ? '' : '<p class="warn"><b>Legal pages are incomplete.</b> Set BUSINESS_NAME, BUSINESS_EMAIL and BUSINESS_STATE in Render (Environment). BUSINESS_ADDRESS is optional. With a live Stripe key, payments stay off until you do.</p>') +
      '<h2>Ready to buy (' + toBuy.length + ')</h2><p>These are fully funded. Buy an e-gift card for the store in the item link, for the full price shown (the card can be sent to the email below), then press "Mark gift card sent".</p>' +
      (toBuy.map((w) => card(w, btn('bought', w.id, 'Mark gift card sent', 'ok'), true).replace('class="c"', 'class="c buy"')).join('') || '<p>Nothing is fully funded yet.</p>') +
      '<h2>Waiting for approval (' + pending.length + ')</h2>' +
      (pending.map((w) => card(w, btn('approve', w.id, 'Approve', 'ok') + ' ' + btn('reject', w.id, 'Reject', 'no'), true)).join('') || '<p>Nothing waiting.</p>') +
      '<h2>Still raising (' + open.length + ')</h2><p>If you take down a want that already has paid gifts, refund those gifts in Stripe. See your Refund Policy.</p>' + (open.map((w) => card(w, btn('remove', w.id, 'Take down', 'no') + ' ' + btn('erase', w.id, 'Erase personal info', 'no'), false)).join('') || '<p>None yet.</p>') +
      '<h2>Gift card sent (' + bought.length + ')</h2>' + (bought.map((w) => card(w, btn('unbought', w.id, 'Undo', 'no') + ' ' + btn('erase', w.id, 'Erase personal info', 'no'), false)).join('') || '<p>None yet.</p>') +
      '<h2>Recent paid gifts</h2><p>Whim service fees collected on paid gifts (before any refunds you make in Stripe): <b>$' + (Number(((await get("SELECT COALESCE(SUM(service_fee),0) AS s FROM gifts WHERE status='paid'")) || {}).s || 0) / 100).toFixed(2) + '</b></p><table><tr><th>Who</th><th>Amount</th><th>Want</th><th>Note</th><th></th></tr>' +
      gifts.map((g) => '<tr><td>' + escHtml(g.patron) + (g.anon ? ' (anon)' : '') + '</td><td>$' + g.amount + '</td><td>' + escHtml(g.short) + '</td><td>' + escHtml(g.note) + '</td><td>' + btn('hide', g.id, 'Hide', 'no') + ' ' + btn('anon', g.id, 'Make anonymous', 'no') + '</td></tr>').join('') + '</table>');
  }));

  app.post('/admin/:action/:id', auth, express.urlencoded({ extended: false, limit: '5kb' }), ah(async (req, res) => {
    const { action, id } = req.params;
    if (!['approve', 'reject', 'remove', 'hide', 'bought', 'unbought', 'erase', 'anon'].includes(action) || !same(req.body && req.body.t || '', sign(id, action))) return res.status(400).send('Bad request');
    if (action === 'approve') await run("UPDATE wants SET status='approved' WHERE id=? AND status='pending'", [id]);
    if (action === 'remove') await run("UPDATE wants SET status='removed', ship='' WHERE id=?", [id]);
    if (action === 'erase') {
      const w = await get('SELECT img FROM wants WHERE id=?', [id]);
      if (w && w.img) fs.rm(path.join(o.dataDir, 'uploads', path.basename(String(w.img))), { force: true }, () => {});
      await run("UPDATE wants SET status='removed', ship='', contact='', wanter='Deleted', city='', story='Removed on request.', img=NULL, img_alt='', link='' WHERE id=?", [id]);
    }
    if (action === 'anon') await run("UPDATE gifts SET patron='Anonymous Legend', anon=1, note='' WHERE id=?", [id]);
    if (action === 'bought') await run("UPDATE wants SET fulfilled=?, ship='' WHERE id=? AND status='approved' AND fulfilled=0 AND (SELECT COALESCE(SUM(amount),0) FROM gifts WHERE want_id=wants.id AND status='paid') >= price", [Date.now(), id]);
    if (action === 'unbought') await run("UPDATE wants SET fulfilled=0 WHERE id=?", [id]);
    if (action === 'hide') await run("UPDATE gifts SET status='hidden' WHERE id=? AND status='paid'", [id]);
    if (action === 'reject') {
      const w = await get('SELECT img FROM wants WHERE id=?', [id]);
      if (w && w.img) fs.rm(path.join(o.dataDir, 'uploads', path.basename(String(w.img))), { force: true }, () => {});
      await run("DELETE FROM wants WHERE id=? AND status='pending'", [id]);
    }
    res.redirect(303, '/admin');
  }));

  app.use((err, req, res, next) => {
    if (err && err.type === 'entity.too.large') return res.status(413).json({ error: 'That upload is too large.' });
    if (err && err.type === 'entity.parse.failed') return res.status(400).json({ error: 'Bad request.' });
    if (err && err.status === 404) return res.status(404).type('text').send('Not found');
    console.error(err);
    res.status(500).json({ error: 'Something went wrong.' });
  });

  return { app, db, ready, all, get, run, business: o.business };
}

module.exports = { createApp, feeCents, splitFees, cleanLink };

if (require.main === module) {
  const key = process.env.STRIPE_SECRET_KEY || '';
  const stripe = key ? require('stripe')(key) : null;
  const inst = createApp({ stripe, requireBusiness: key.startsWith('sk_live_') });
  if (!businessComplete(inst.business)) console.warn('BUSINESS_NAME, BUSINESS_EMAIL and BUSINESS_STATE are not all set: your legal pages show gaps' + (key.startsWith('sk_live_') ? ', and payments are OFF until you set them.' : '.'));
  if (!stripe) console.warn('STRIPE_SECRET_KEY is not set: gifts are disabled until you add it.');
  else if (!process.env.STRIPE_WEBHOOK_SECRET) console.warn('STRIPE_WEBHOOK_SECRET is not set: payments will not be confirmed, so no gift will ever count.');
  if (!process.env.ADMIN_PASSWORD) console.warn('ADMIN_PASSWORD is not set: /admin is off, so new wants cannot be approved (unless AUTO_APPROVE=1).');
  if (!process.env.TURSO_DATABASE_URL) console.warn('TURSO_DATABASE_URL is not set: using a local file database. On a free host this is wiped on every restart.');
  const port = Number(process.env.PORT) || 3000;
  inst.ready.then(() => inst.app.listen(port, () => console.log('Whim is running on port ' + port)))
    .catch((e) => { console.error('Could not open the database:', e.message); process.exit(1); });
}
