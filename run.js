'use strict';
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const Stripe = require('stripe');
const { createApp, feeCents } = require('../server');

(async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'whim-'));
  const stripe = Stripe('sk_test_dummy');
  const WH = 'whsec_test123';
  let created = 0, lastParams = null;
  stripe.checkout.sessions.create = async (p) => { created++; lastParams = p; return { id: 'cs_test_' + created, url: 'https://checkout.stripe.com/c/pay/cs_test_' + created }; };

  const inst = createApp({ dataDir, stripe, webhookSecret: WH, adminPassword: 'hunter2', baseUrl: 'http://x.test', photos: true, dbUrl: '', feePercent: 2.9, feeFixed: 0.3, business: { name: 'Acme Gifts LLC', email: 'help@acme.test', address: '1 Main St, Austin, TX 78701', state: 'Texas' } });
  await inst.ready;
  const { app, all, get, run } = inst;
  const server = app.listen(0); const base = 'http://127.0.0.1:' + server.address().port;
  const j = async (p, o) => { const r = await fetch(base + p, o); let b; try { b = await r.json(); } catch (e) {} return { s: r.status, b, r }; };
  const post = (p, body) => j(p, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body && body.__raw ? body.__raw : Object.assign({ agree: true }, body)) });
  const adminH = { authorization: 'Basic ' + Buffer.from('a:hunter2').toString('base64') };
  const hook = (event, secret = WH) => {
    const payload = JSON.stringify(event);
    const sig = stripe.webhooks.generateTestHeaderString({ payload, secret });
    return j('/api/webhook', { method: 'POST', headers: { 'content-type': 'application/json', 'stripe-signature': sig }, body: payload });
  };
  const ok = (n) => console.log('ok -', n);

  // empty state + index config
  let st = await j('/api/state'); assert.deepStrictEqual(st.b, { wants: [], gifts: [] }); ok('empty state');
  const html = await (await fetch(base + '/')).text(); assert(html.includes('"mode":"live"')); assert(html.includes('"photos":true')); ok('index served in live mode');

  // validation
  assert.strictEqual((await post('/api/wants', { name: 'A', short: 'X', price: 2, cat: 'Gaming', story: 'hi' })).s, 400); ok('rejects low price');
  assert.strictEqual((await post('/api/wants', { name: 'A', short: 'X', price: 50, cat: 'Gaming', story: 'visit www.spam.com' })).s, 400); ok('rejects links');
  assert.strictEqual((await post('/api/wants', { name: 'A', short: 'X', price: 50, cat: 'Nope', story: 'hi' })).s, 400); ok('rejects bad category');
  assert.strictEqual((await post('/api/wants', { name: 'A', short: 'X', price: 50, cat: 'Gaming', story: 'hi', image: 'data:image/jpeg;base64,AAAA' })).s, 400); ok('rejects non-jpeg bytes');

  // create want with a photo -> pending -> approve
  const jpeg = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), crypto.randomBytes(300)]);
  const w = await post('/api/wants', { name: 'Dani R.', city: 'Tulsa, OK', short: 'PS5 Pro', price: 100, cat: 'Gaming', story: 'Because.', tone: 2, contact: 'dani@example.com', ship: '12 Main St, Tulsa, OK 74103',  image: 'data:image/jpeg;base64,' + jpeg.toString('base64') });
  assert.strictEqual(w.s, 200); assert.strictEqual(w.b.status, 'pending'); const wid = w.b.id;
  st = await j('/api/state'); assert.strictEqual(st.b.wants.length, 0); ok('pending want is hidden');

  assert.strictEqual((await j('/admin')).s, 401); ok('admin needs auth');
  const page = await (await fetch(base + '/admin', { headers: adminH })).text(); assert(page.includes('PS5 Pro')); assert(page.includes('Approve'));
  const tok = crypto.createHmac('sha256', 'hunter2').update(wid + ':approve').digest('hex');
  assert.strictEqual((await fetch(base + '/admin/approve/' + wid, { method: 'POST', headers: { ...adminH, 'content-type': 'application/x-www-form-urlencoded' }, body: 't=bad', redirect: 'manual' })).status, 400); ok('admin action needs csrf token');
  const ap = await fetch(base + '/admin/approve/' + wid, { method: 'POST', headers: { ...adminH, 'content-type': 'application/x-www-form-urlencoded' }, body: 't=' + tok, redirect: 'manual' });
  assert.strictEqual(ap.status, 303);
  st = await j('/api/state'); assert.strictEqual(st.b.wants.length, 1); assert(/^\/uploads\/[a-z0-9-]+\.jpg$/.test(st.b.wants[0].img));
  const img = await fetch(base + st.b.wants[0].img); assert.strictEqual(img.status, 200); assert.strictEqual(img.headers.get('content-type'), 'image/jpeg'); ok('approve publishes want and photo');
  assert.strictEqual((await fetch(base + '/uploads/nope.jpg')).status, 404);

  // checkout
  assert.strictEqual((await post('/api/checkout', { wantId: wid, amount: 0, name: 'Bob' })).s, 400);
  assert.strictEqual((await post('/api/checkout', { wantId: 'nope', amount: 5, name: 'Bob' })).s, 404);
  assert.strictEqual((await post('/api/checkout', { wantId: wid, amount: 5, name: '' })).s, 400); ok('checkout validation');
  const co = await post('/api/checkout', { wantId: wid, amount: 40, name: 'Bryce the Great', note: 'Run it back.' });
  assert.strictEqual(co.s, 200); assert(co.b.url.startsWith('https://checkout.stripe.com/'));
  st = await j('/api/state'); assert.strictEqual(st.b.gifts.length, 0); ok('unpaid gift does not count');
  const gift = await get("SELECT * FROM gifts WHERE status='pending'"); assert.strictEqual(gift.amount, 40);
  assert.strictEqual(gift.fee, 151); assert.strictEqual(lastParams.line_items.length, 2);
  assert.strictEqual(lastParams.line_items.reduce((a, l) => a + l.price_data.unit_amount, 0), 4151); ok('fee is added as its own line item');
  assert.strictEqual(feeCents(10, 2.9, 0.3), 61); assert.strictEqual(feeCents(1, 2.9, 0.3), 34); assert.strictEqual(feeCents(10, 0, 0), 0); ok('fee formula');
  for (const amt of [1, 5, 10, 25, 99, 500, 2500]) { const f = feeCents(amt, 2.9, 0.3), tot = amt * 100 + f; assert(tot - Math.round(tot * 0.029 + 30) >= amt * 100); } ok('want always nets the full gift after Stripe fee');

  // webhooks
  const evt = (type, obj) => ({ id: 'evt_' + crypto.randomBytes(4).toString('hex'), object: 'event', type, data: { object: obj } });
  const session = (g, extra) => Object.assign({ id: 'cs_x', object: 'checkout.session', payment_status: 'paid', amount_total: g.amount * 100 + g.fee, currency: 'usd', payment_intent: 'pi_1', metadata: { gift_id: g.id } }, extra);
  assert.strictEqual((await hook(evt('checkout.session.completed', session(gift)), 'whsec_wrong')).s, 400); ok('bad signature rejected');
  const thin = await hook({ id: 'evt_thin', object: 'event', type: 'checkout.session.completed' }); assert.strictEqual(thin.s, 200); ok('thin events without data do not crash the webhook');
  await hook(evt('checkout.session.completed', session(gift, { amount_total: 100 }))); st = await j('/api/state'); assert.strictEqual(st.b.gifts.length, 0); ok('wrong amount ignored');
  await hook(evt('checkout.session.completed', session(gift, { payment_status: 'unpaid' }))); st = await j('/api/state'); assert.strictEqual(st.b.gifts.length, 0); ok('unpaid session ignored');
  assert.strictEqual((await hook(evt('checkout.session.completed', session(gift)))).s, 200);
  await hook(evt('checkout.session.completed', session(gift)));
  st = await j('/api/state'); assert.strictEqual(st.b.gifts.length, 1); assert.strictEqual(st.b.gifts[0].patron, 'Bryce the Great'); assert.strictEqual(st.b.gifts[0].amount, 40); ok('paid gift counts once');

  // clamp to remaining + anonymous
  const co2 = await post('/api/checkout', { wantId: wid, amount: 500, anon: true });
  assert.strictEqual(co2.s, 200);
  const g2 = await get("SELECT * FROM gifts WHERE status='pending'"); assert.strictEqual(g2.amount, 60); assert.strictEqual(g2.anon, 1); ok('amount clamps to remaining');
  await hook(evt('checkout.session.completed', session(g2, { payment_intent: 'pi_2' })));
  st = await j('/api/state'); assert.strictEqual(st.b.gifts.find((g) => g.amount === 60).patron, 'Anonymous Legend');
  assert.strictEqual((await post('/api/checkout', { wantId: wid, amount: 5, name: 'Late' })).s, 409); ok('fully granted want rejects more gifts');

  // refund and dispute remove a gift from the board
  await hook(evt('charge.refunded', { id: 'ch_1', refunded: true, payment_intent: 'pi_1' }));
  st = await j('/api/state'); assert.strictEqual(st.b.gifts.length, 1);
  await hook(evt('charge.dispute.created', { id: 'dp_1', payment_intent: 'pi_2' }));
  st = await j('/api/state'); assert.strictEqual(st.b.gifts.length, 0); ok('refunds and disputes drop gifts');

  // admin can hide a gift
  const w3 = 'w-hide';
  await run("INSERT INTO wants (id, short, price, cat, tone, wanter, city, title, story, img, status, created) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)", [w3, 'Hat', 50, 'Style', 1, 'C', '', 'I want a Hat', 'x', null, 'approved', 1]);
  await run("INSERT INTO gifts (id, want_id, amount, patron, anon, note, fee, status, created, paid_at) VALUES ('g-hide', ?, 5, 'Rude Name', 0, '', 0, 'paid', 1, 2)", [w3]);
  st = await j('/api/state'); assert.strictEqual(st.b.gifts.length, 1);
  const htok = crypto.createHmac('sha256', 'hunter2').update('g-hide:hide').digest('hex');
  await fetch(base + '/admin/hide/g-hide', { method: 'POST', headers: { ...adminH, 'content-type': 'application/x-www-form-urlencoded' }, body: 't=' + htok, redirect: 'manual' });
  st = await j('/api/state'); assert.strictEqual(st.b.gifts.length, 0); ok('admin can hide a gift');

  // stripe failure cleans up the pending row
  stripe.checkout.sessions.create = async () => { throw new Error('boom'); };
  const before = Number((await get('SELECT COUNT(*) AS c FROM gifts')).c);
  assert.strictEqual((await post('/api/checkout', { wantId: w3, amount: 5, name: 'X' })).s, 502);
  assert.strictEqual(Number((await get('SELECT COUNT(*) AS c FROM gifts')).c), before); ok('stripe failure leaves no pending row');
  assert.strictEqual((await post('/api/wants', { name: 'B', short: 'Neon', price: 150, cat: 'Home', story: 'Walls.' })).s, 429); ok('listing rate limit');

  // photos off (the free-hosting default)
  const dir2 = fs.mkdtempSync(path.join(os.tmpdir(), 'whim-'));
  const inst2 = createApp({ dataDir: dir2, stripe: null, webhookSecret: '', adminPassword: 'x', photos: false, dbUrl: '' });
  await inst2.ready;
  const s2 = inst2.app.listen(0); const b2 = 'http://127.0.0.1:' + s2.address().port;
  const h2 = await (await fetch(b2 + '/')).text(); assert(h2.includes('"photos":false'));
  const r2 = await fetch(b2 + '/api/wants', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ agree: true, name: 'A', short: 'Hat', price: 50, cat: 'Style', story: 'x', image: 'data:image/jpeg;base64,' + jpeg.toString('base64') }) });
  assert.strictEqual(r2.status, 400);
  const r3 = await fetch(b2 + '/api/wants', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ agree: true, name: 'A', short: 'Hat', price: 50, cat: 'Style', story: 'x', contact: 'dani@example.com', ship: '12 Main St, Tulsa, OK 74103', }) });
  assert.strictEqual(r3.status, 200);
  const bad = (extra) => fetch(b2 + '/api/wants', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(Object.assign({ agree: true, name: 'A', short: 'Hat', price: 50, cat: 'Style', story: 'x' }, extra)) }).then((r) => r.status);
  assert.strictEqual(await bad({ contact: 'not-an-email', ship: '12 Main St, Tulsa, OK' }), 400); assert.strictEqual(await bad({ contact: 'a@b.co', ship: 'hi' }), 400); ok('listing needs a valid email and an address');
  assert.strictEqual(await bad({ agree: false, contact: 'a@b.co', ship: '12 Main St, Tulsa, OK' }), 400); ok('server refuses a listing without consent');
  assert.strictEqual((await fetch(b2 + '/api/checkout', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ agree: true }) })).status, 503); ok('photos off, and checkout is off without Stripe keys');
  assert(!fs.existsSync(path.join(dir2, 'uploads'))); ok('no uploads folder is created when photos are off');
  s2.close();

  // consent is enforced by the server, not just the page
  const noAgreeCo = await post('/api/checkout', { __raw: { wantId: wid, amount: 5, name: 'Nope' } }); assert.strictEqual(noAgreeCo.s, 400); assert(/agree/i.test(noAgreeCo.b.error));
  ok('server refuses a payment without consent');
  const cr = await all('SELECT consent_at FROM gifts WHERE consent_at > 0 LIMIT 1'); assert.strictEqual(cr.length, 1);
  const wr = await all('SELECT consent_at FROM wants WHERE id = ?', [wid]); assert(wr[0].consent_at > 0); ok('the time of consent is recorded');

  // legal pages and page hygiene
  for (const slug of ['privacy', 'terms', 'cookies', 'refunds']) {
    const r = await fetch(base + '/' + slug); const t = await r.text();
    assert.strictEqual(r.status, 200); assert(t.includes('lang="en"') && t.includes('<h1>') && t.includes('Last updated')); assert(!t.includes('fonts.googleapis'));
  }
  const priv = await (await fetch(base + '/privacy')).text();
  assert(priv.includes('Acme Gifts LLC') && priv.includes('help@acme.test') && priv.includes('1 Main St')); ok('legal pages show your business details');
  const home = await (await fetch(base + '/')).text();
  assert(!/fonts\.(googleapis|gstatic)\.com/.test(home)); assert(home.includes('/privacy') && home.includes('/terms') && home.includes('/refunds') && home.includes('/cookies')); ok('home page links the policies and loads no Google fonts');
  assert(home.includes('"business":{"name":"Acme Gifts LLC"')); ok('business details reach the page');
  const font = await fetch(base + '/fonts/dm-sans-latin-400-normal.woff2'); assert.strictEqual(font.status, 200); ok('fonts are served from this site');
  const csp = (await fetch(base + '/')).headers.get('content-security-policy'); assert(csp.includes("font-src 'self'") && !csp.includes('googleapis')); ok('CSP no longer allows Google');
  assert((await fetch(base + '/', { headers: {} })).headers.get('set-cookie') === null); assert((await fetch(base + '/api/state')).headers.get('set-cookie') === null); ok('the server sets no cookies');

  // fulfillment: private info stays private, admin queue, mark bought
  const wf = 'w-fulfil', fp = (a, b) => ({ ...adminH, 'content-type': 'application/x-www-form-urlencoded' });
  await run("INSERT INTO wants (id, short, price, cat, tone, wanter, city, title, story, img, status, created, contact, ship) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)", [wf, 'Drone', 20, 'Tech', 1, 'Eli', '', 'I want a Drone', 'x', null, 'approved', 2, 'eli@example.com', '9 Oak Ave, Reno, NV 89501']);
  const tk = (act) => crypto.createHmac('sha256', 'hunter2').update(wf + ':' + act).digest('hex');
  let adm = await (await fetch(base + '/admin', { headers: adminH })).text();
  assert(!adm.includes('9 Oak Ave') && !adm.includes('/admin/bought/')); ok('underfunded want is not in the buy queue');
  await fetch(base + '/admin/bought/' + wf, { method: 'POST', headers: fp(), body: 't=' + tk('bought'), redirect: 'manual' });
  st = await j('/api/state'); assert.strictEqual(st.b.wants.find((x) => x.id === wf).bought, 0); ok('cannot mark an underfunded want as bought');
  await run("INSERT INTO gifts (id, want_id, amount, patron, anon, note, fee, status, created, paid_at) VALUES (?,?,?,?,?,?,?,?,?,?)", ['g-f', wf, 20, 'Zed', 0, '', 0, 'paid', 3, 3]);
  adm = await (await fetch(base + '/admin', { headers: adminH })).text();
  assert(adm.includes('Ready to buy (1)') && adm.includes('9 Oak Ave, Reno') && adm.includes('eli@example.com') && adm.includes('/admin/bought/')); ok('funded want shows address and email in admin');
  const pub = await (await fetch(base + '/api/state')).text();
  assert(!pub.includes('9 Oak Ave') && !pub.includes('eli@example.com') && !pub.includes('"ship"') && !pub.includes('"contact"')); ok('address and email never appear in the public API');
  assert.strictEqual((await fetch(base + '/admin/bought/' + wf, { method: 'POST', headers: fp(), body: 't=bad', redirect: 'manual' })).status, 400);
  await fetch(base + '/admin/bought/' + wf, { method: 'POST', headers: fp(), body: 't=' + tk('bought'), redirect: 'manual' });
  st = await j('/api/state'); assert.strictEqual(st.b.wants.find((x) => x.id === wf).bought, 1);
  adm = await (await fetch(base + '/admin', { headers: adminH })).text(); assert(adm.includes('Ready to buy (0)') && adm.includes('Bought and shipped (1)')); ok('mark as bought updates site and admin');
  assert.strictEqual((await get('SELECT ship FROM wants WHERE id = ?', [wf])).ship, ''); ok('shipping address is deleted once the want is marked bought');
  await fetch(base + '/admin/unbought/' + wf, { method: 'POST', headers: fp(), body: 't=' + tk('unbought'), redirect: 'manual' });
  st = await j('/api/state'); assert.strictEqual(st.b.wants.find((x) => x.id === wf).bought, 0); ok('undo works');
  await fetch(base + '/admin/anon/g-f', { method: 'POST', headers: fp(), body: 't=' + crypto.createHmac('sha256', 'hunter2').update('g-f:anon').digest('hex'), redirect: 'manual' });
  const ag = await get("SELECT patron, anon, note FROM gifts WHERE id='g-f'"); assert.strictEqual(ag.patron, 'Anonymous Legend'); assert.strictEqual(Number(ag.anon), 1); ok('a gift can be made anonymous on request');
  const tk2 = crypto.createHmac('sha256', 'hunter2').update(wf + ':erase').digest('hex');
  await fetch(base + '/admin/erase/' + wf, { method: 'POST', headers: fp(), body: 't=' + tk2, redirect: 'manual' });
  const er = await get('SELECT contact, ship, wanter, status FROM wants WHERE id = ?', [wf]); assert.strictEqual(er.contact, ''); assert.strictEqual(er.ship, ''); assert.strictEqual(er.wanter, 'Deleted'); assert.strictEqual(er.status, 'removed'); ok('erase removes a person\'s personal info');

  server.close();
  // old databases get the new columns
  const dir3 = fs.mkdtempSync(path.join(os.tmpdir(), 'whim-'));
  const { createClient } = require('@libsql/client');
  const old = createClient({ url: 'file:' + path.join(dir3, 'whim.db') });
  await old.execute("CREATE TABLE wants (id TEXT PRIMARY KEY, short TEXT NOT NULL, price INTEGER NOT NULL, cat TEXT NOT NULL, tone INTEGER NOT NULL, wanter TEXT NOT NULL, city TEXT NOT NULL, title TEXT NOT NULL, story TEXT NOT NULL, img TEXT, status TEXT NOT NULL DEFAULT 'pending', created INTEGER NOT NULL)");
  await old.execute("INSERT INTO wants VALUES ('old1','Old','50','Gaming',1,'Connor','Houston','t','s',NULL,'approved',1)");
  old.close();
  const inst3 = createApp({ dataDir: dir3, stripe: null, webhookSecret: '', adminPassword: 'x', photos: false, dbUrl: '' });
  await inst3.ready; await inst3.ready;
  const s3 = inst3.app.listen(0); const o3 = await (await fetch('http://127.0.0.1:' + s3.address().port + '/api/state')).json();
  assert.strictEqual(o3.wants.length, 1); assert.strictEqual(o3.wants[0].bought, 0); ok('existing database upgrades without losing wants'); s3.close();

  console.log('\nall tests passed');
  process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
