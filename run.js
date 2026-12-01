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

  const inst = createApp({ dataDir, stripe, webhookSecret: WH, adminPassword: 'hunter2', baseUrl: 'http://x.test', photos: true, dbUrl: '', feePercent: 2.9, feeFixed: 0.3 });
  await inst.ready;
  const { app, all, get, run } = inst;
  const server = app.listen(0); const base = 'http://127.0.0.1:' + server.address().port;
  const j = async (p, o) => { const r = await fetch(base + p, o); let b; try { b = await r.json(); } catch (e) {} return { s: r.status, b, r }; };
  const post = (p, body) => j(p, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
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
  const w = await post('/api/wants', { name: 'Dani R.', city: 'Tulsa, OK', short: 'PS5 Pro', price: 100, cat: 'Gaming', story: 'Because.', tone: 2, image: 'data:image/jpeg;base64,' + jpeg.toString('base64') });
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
  server.close();

  // photos off (the free-hosting default)
  const dir2 = fs.mkdtempSync(path.join(os.tmpdir(), 'whim-'));
  const inst2 = createApp({ dataDir: dir2, stripe: null, webhookSecret: '', adminPassword: 'x', photos: false, dbUrl: '' });
  await inst2.ready;
  const s2 = inst2.app.listen(0); const b2 = 'http://127.0.0.1:' + s2.address().port;
  const h2 = await (await fetch(b2 + '/')).text(); assert(h2.includes('"photos":false'));
  const r2 = await fetch(b2 + '/api/wants', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name: 'A', short: 'Hat', price: 50, cat: 'Style', story: 'x', image: 'data:image/jpeg;base64,' + jpeg.toString('base64') }) });
  assert.strictEqual(r2.status, 400);
  const r3 = await fetch(b2 + '/api/wants', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name: 'A', short: 'Hat', price: 50, cat: 'Style', story: 'x' }) });
  assert.strictEqual(r3.status, 200);
  assert.strictEqual((await fetch(b2 + '/api/checkout', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })).status, 503); ok('photos off, and checkout is off without Stripe keys');
  assert(!fs.existsSync(path.join(dir2, 'uploads'))); ok('no uploads folder is created when photos are off');
  s2.close();

  console.log('\nall tests passed');
  process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
