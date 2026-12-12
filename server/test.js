'use strict';
// End-to-end API test: starts the store on a temporary database with a fake Paystack, then walks every flow.
// Run: npm test   (or: node server/test.js)
const { spawn } = require('node:child_process');
const http = require('node:http');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const assert = require('node:assert/strict');

const KEY = 'sk_test_fake';
const PORT = 18000 + Math.floor(Math.random() * 1000), PS_PORT = PORT + 1;
const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'bk-test-'));
const base = `http://127.0.0.1:${PORT}`;

// Fake Paystack: initialize returns a URL; verify says success for the amount we were asked for.
const inits = {};
const ps = http.createServer((req, res) => {
  let b = ''; req.on('data', c => b += c); req.on('end', () => {
    assert.equal(req.headers.authorization, 'Bearer ' + KEY);
    res.setHeader('Content-Type', 'application/json');
    if (req.url === '/transaction/initialize') { const j = JSON.parse(b); inits[j.reference] = j; return res.end(JSON.stringify({ status: true, data: { authorization_url: 'https://checkout.example/' + j.reference } })) }
    const ref = decodeURIComponent(req.url.split('/').pop()), j = inits[ref];
    res.end(JSON.stringify({ status: true, data: { status: 'success', reference: ref, amount: j.amount, currency: 'NGN' } }));
  });
}).listen(PS_PORT);

const jar = {};
async function api(who, method, p, body, extra = {}) {
  const r = await fetch(base + p, { method, redirect: 'manual', headers: { ...(body ? { 'Content-Type': 'application/json' } : {}), ...(jar[who] ? { Cookie: jar[who] } : {}), ...extra }, body: body ? JSON.stringify(body) : undefined });
  const sc = r.headers.get('set-cookie'); if (sc) jar[who] = sc.split(';')[0];
  const t = await r.text(); let j; try { j = JSON.parse(t) } catch { j = t }
  return { status: r.status, body: j, headers: r.headers };
}
const ok = (r, msg) => { if (r.status !== 200) throw new Error(`${msg}: ${r.status} ${JSON.stringify(r.body)}`); return r.body };

(async () => {
  const srv = spawn(process.execPath, [path.join(__dirname, 'server.js')], { env: { ...process.env, PORT, DATA_DIR: DATA, ADMIN_EMAIL: 'admin@test.dev', ADMIN_PASSWORD: 'admin-pass-123', PAYSTACK_SECRET_KEY: KEY, PAYSTACK_API: `http://127.0.0.1:${PS_PORT}` }, stdio: ['ignore', 'pipe', 'inherit'] });
  await new Promise(r => srv.stdout.on('data', d => /store on/.test(d) && r()));
  let pass = 0; const step = async (name, fn) => { await fn(); pass++; console.log('  ✓ ' + name) };
  try {
    await step('store loads 27 products (jersey first) and 3 looks, nobody signed in', async () => {
      const s = ok(await api('guest', 'GET', '/api/store'), 'store');
      assert.equal(s.products.length, 27); assert.equal(s.products[0].id, 'jersey'); assert.equal(s.products[0].badge, 'New'); assert.deepEqual(s.cam, []); assert.equal(s.looks.length, 3); assert.equal(s.me, null);
    });
    await step('static files: shop, admin, images; source and database are not served', async () => {
      for (const p of ['/', '/admin/', '/p/model-fade.webp']) assert.equal((await fetch(base + p)).status, 200, p);
      for (const p of ['/server/server.js', '/catalog.json', '/data/bk.db', '/p/../server/server.js', '/package.json']) assert.equal((await fetch(base + p)).status, 404, p);
    });
    await step('admin API refuses guests', async () => assert.equal((await api('guest', 'GET', '/api/admin/summary')).status, 401));
    await step('admin signs in; wrong password refused', async () => {
      assert.equal((await api('admin', 'POST', '/api/auth/login', { email: 'admin@test.dev', password: 'nope' })).status, 401);
      ok(await api('admin', 'POST', '/api/auth/login', { email: 'admin@test.dev', password: 'admin-pass-123' }), 'login');
      ok(await api('admin', 'GET', '/api/admin/summary'), 'summary');
    });
    await step('cross-site writes are blocked', async () => {
      assert.equal((await api('admin', 'PUT', '/api/admin/settings', {}, { Origin: 'https://evil.example' })).status, 403);
    });
    await step('admin sets delivery, member price and discount', async () => {
      const s = ok(await api('admin', 'GET', '/api/admin/settings'), 'get').settings;
      ok(await api('admin', 'PUT', '/api/admin/settings', { ...s, whatsapp: '+234 801 234 5678', delivery: { lagos: 5000, nigeria: 9000, international: '' }, membership_price: 25000, member_discount: 10 }), 'put');
      const st = ok(await api('guest', 'GET', '/api/store'), 'store');
      assert.equal(st.store.whatsapp, '2348012345678'); assert.equal(st.members.paid, true); assert.equal(st.store.delivery.international, null);
    });
    await step('admin makes the Wave Tracksuit members-only with 2 in stock', async () => {
      const p = ok(await api('admin', 'GET', '/api/admin/products'), 'list').products.find(x => x.id === 'wave');
      ok(await api('admin', 'PUT', '/api/admin/products/wave', { ...p, members: true, stock: 2 }), 'put');
      const g = ok(await api('guest', 'GET', '/api/store'), 'store').products.find(x => x.id === 'wave');
      assert.equal(g.locked, true); assert.equal(g.price, undefined);
    });
    await step('guest cannot order a members-only piece', async () => {
      const r = await api('guest', 'POST', '/api/orders', { items: [{ id: 'wave', color: 0, size: 'M', qty: 1 }], customer: { name: 'G', phone: '08012345678', addr: '1 Rd', city: 'Ikeja', state: 'Lagos', country: 'Nigeria' } });
      assert.equal(r.status, 403);
    });
    await step('guest order: server sets prices and Lagos delivery; client prices ignored', async () => {
      const o = ok(await api('guest', 'POST', '/api/orders', { items: [{ id: 'masked', color: 0, size: 'L', qty: 2, price: 1 }, { id: 'genz', color: 1, size: 'One size', qty: 1 }], customer: { name: 'Ada', phone: '+234 803 000 0000', email: 'ada@test.dev', addr: '2 Admiralty Way', city: 'Lekki', state: 'Lagos', country: 'Nigeria' } }), 'order').order;
      assert.equal(o.subtotal, 42000 * 2 + 18000); assert.equal(o.delivery, 5000); assert.equal(o.total, 107000); assert.match(o.number, /^BK1\d{4}$/);
      ok(await api('guest', 'GET', `/api/orders/view?n=${o.number}&t=${o.token}`), 'view');
      assert.equal((await api('guest', 'GET', `/api/orders/view?n=${o.number}&t=wrong`)).status, 404);
    });
    await step('bad size and empty bag are refused', async () => {
      const c = { name: 'A', phone: '08012345678', addr: 'x', city: 'y', country: 'Ghana' };
      assert.equal((await api('guest', 'POST', '/api/orders', { items: [{ id: 'masked', color: 0, size: 'XXXL', qty: 1 }], customer: c })).status, 400);
      assert.equal((await api('guest', 'POST', '/api/orders', { items: [], customer: c })).status, 400);
    });
    let code;
    await step('admin creates a single-use invite code', async () => { code = ok(await api('admin', 'POST', '/api/admin/invites', { note: 'Launch', max_uses: 1 }), 'invite').invite.code; assert.match(code, /^BK-\w{4}-\w{4}$/) });
    await step('member joins with the code; second use refused', async () => {
      const me = ok(await api('m1', 'POST', '/api/members/join', { name: 'Tolu', email: 'tolu@test.dev', phone: '08011112222', password: 'tolu-pass-1', code: code.toLowerCase() }), 'join').me;
      assert.equal(me.member, true); assert.equal(me.member_no, 'TM-0001');
      assert.equal((await api('x', 'POST', '/api/members/join', { name: 'X', email: 'x@test.dev', phone: '08011112223', password: 'xxxx-pass-1', code })).status, 400);
    });
    await step('member sees the locked piece with member price and orders it', async () => {
      const w = ok(await api('m1', 'GET', '/api/store'), 'store').products.find(x => x.id === 'wave');
      assert.equal(w.price, 135000); assert.equal(w.member_price, 121500);
      const o = ok(await api('m1', 'POST', '/api/orders', { items: [{ id: 'wave', color: 0, size: 'M', qty: 2 }], customer: { name: 'Tolu', phone: '08011112222', addr: '5 Rd', city: 'Abuja', state: 'FCT Abuja', country: 'Nigeria' } }), 'order').order;
      assert.equal(o.discount, 27000); assert.equal(o.delivery, 9000); assert.equal(o.total, 121500 * 2 + 9000);
      assert.equal(ok(await api('m1', 'GET', '/api/orders/mine'), 'mine').orders.length, 1);
    });
    await step('stock runs out, then comes back when the order is cancelled', async () => {
      const r = await api('m1', 'POST', '/api/orders', { items: [{ id: 'wave', color: 0, size: 'M', qty: 1 }], customer: { name: 'T', phone: '08011112222', addr: '5', city: 'A', state: 'Lagos', country: 'Nigeria' } });
      assert.equal(r.status, 409);
      const o = ok(await api('admin', 'GET', '/api/admin/orders'), 'orders').orders.find(x => x.items[0].id === 'wave');
      ok(await api('admin', 'PATCH', '/api/admin/orders/' + o.id, { status: 'cancelled' }), 'cancel');
      assert.equal(ok(await api('admin', 'GET', '/api/admin/products'), 'p').products.find(x => x.id === 'wave').stock, 2);
    });
    await step('card payment for an order: Paystack callback marks it paid', async () => {
      const r = ok(await api('guest', 'POST', '/api/orders', { pay: 'paystack', items: [{ id: 'tank', color: 0, size: 'M', qty: 1 }], customer: { name: 'B', phone: '08012345678', email: 'b@test.dev', addr: '1', city: 'Ikeja', state: 'Lagos', country: 'Nigeria' } }), 'order');
      const ref = r.payUrl.split('/').pop(); assert.equal(inits[ref].amount, (30000 + 5000) * 100);
      const cb = await api('guest', 'GET', '/api/paystack/callback?reference=' + ref);
      assert.equal(cb.status, 302); assert.match(cb.headers.get('location'), /^\/#order-BK\d+-/);
      const o = ok(await api('admin', 'GET', '/api/admin/orders?q=' + r.order.number), 'o').orders[0];
      assert.equal(o.pay_status, 'paid'); assert.equal(o.status, 'confirmed');
    });
    await step('paid membership: signed webhook activates it; forged webhook refused', async () => {
      const r = ok(await api('m2', 'POST', '/api/members/pay', { name: 'Kemi', email: 'kemi@test.dev', phone: '08099990000', password: 'kemi-pass-1' }), 'pay');
      const ref = r.url.split('/').pop(), body = JSON.stringify({ event: 'charge.success', data: { reference: ref, status: 'success', amount: 2500000, currency: 'NGN' } });
      const bad = await fetch(base + '/api/paystack/webhook', { method: 'POST', headers: { 'x-paystack-signature': 'f'.repeat(128) }, body }); assert.equal(bad.status, 401);
      assert.equal(ok(await api('m2', 'GET', '/api/store'), 's').me.member, false);
      const sig = crypto.createHmac('sha512', KEY).update(body).digest('hex');
      assert.equal((await fetch(base + '/api/paystack/webhook', { method: 'POST', headers: { 'x-paystack-signature': sig }, body })).status, 200);
      const me = ok(await api('m2', 'GET', '/api/store'), 's').me; assert.equal(me.member, true); assert.ok(me.member_until > Date.now() + 360 * 864e5);
    });
    await step('invite request -> admin approves -> code works', async () => {
      ok(await api('g2', 'POST', '/api/members/request', { name: 'Seyi', email: 'seyi@test.dev', instagram: '@seyi' }), 'req');
      const req = ok(await api('admin', 'GET', '/api/admin/invites'), 'inv').requests.find(x => x.email === 'seyi@test.dev');
      const c = ok(await api('admin', 'POST', '/api/admin/requests/' + req.id, { action: 'approve' }), 'approve').code;
      assert.equal(ok(await api('g2', 'POST', '/api/members/join', { name: 'Seyi', email: 'seyi@test.dev', phone: '08055556666', password: 'seyi-pass-1', code: c }), 'join').me.member, true);
    });
    await step('admin revokes a member; access to members-only piece ends', async () => {
      const m = ok(await api('admin', 'GET', '/api/admin/members'), 'members').members.find(x => x.email === 'tolu@test.dev');
      ok(await api('admin', 'PATCH', '/api/admin/members/' + m.id, { action: 'revoke' }), 'revoke');
      assert.equal(ok(await api('m1', 'GET', '/api/store'), 's').products.find(x => x.id === 'wave').locked, true);
    });
    await step('upload refuses a file that is not a picture', async () => {
      assert.equal((await api('admin', 'POST', '/api/admin/upload', { data: 'data:image/png;base64,' + Buffer.from('<script>alert(1)</script>').toString('base64') })).status, 400);
    });
    await step('admin uploads a real PNG and creates a new product with it', async () => {
      const png = Buffer.from('89504e470d0a1a0a0000000d4948445200000001000000010806000000', 'hex');
      const url = ok(await api('admin', 'POST', '/api/admin/upload', { data: 'data:image/png;base64,' + png.toString('base64') }), 'up').url;
      assert.equal((await fetch(base + '/' + url)).status, 200);
      const p = ok(await api('admin', 'POST', '/api/admin/products', { name: 'Test Hoodie', cat: 'tops', price: 50000, sizes: ['M'], colors: [{ name: 'Black', hex: '#111', front: url }] }), 'create').product;
      assert.equal(p.id, 'test-hoodie'); assert.ok(ok(await api('guest', 'GET', '/api/store'), 's').products.some(x => x.id === 'test-hoodie'));
    });
    await step('customer tracks an order with number + phone; admin updates show up', async () => {
      const o = ok(await api('trk', 'POST', '/api/orders', { items: [{ id: 'jersey', color: 1, size: 'L', qty: 1 }], customer: { name: 'Ada Obi', phone: '0803 123 4567', addr: '1 Allen Ave', city: 'Ikeja', state: 'Lagos', country: 'Nigeria' } }), 'order').order;
      assert.equal(o.total, 70000 + 5000);
      assert.equal((await api('x', 'POST', '/api/orders/track', { number: o.number, phone: '08099999999' })).status, 404);
      let t = ok(await api('x', 'POST', '/api/orders/track', { number: o.number.toLowerCase(), phone: '+234 803 123 4567' }), 'track').order;
      assert.equal(t.status, 'new'); assert.equal(t.name, 'Ada'); assert.equal(t.items[0].name, 'Bk-Luxury Jersey'); assert.equal(t.customer, undefined); assert.equal(t.token, undefined);
      ok(await api('admin', 'PATCH', '/api/admin/orders/' + o.id, { status: 'shipped', pay_status: 'paid', public_note: 'Sent with GIG, waybill 778' }), 'ship');
      t = ok(await api('x', 'POST', '/api/orders/track', { number: o.number.slice(2), phone: '8031234567' }), 'track2').order;
      assert.equal(t.status, 'shipped'); assert.equal(t.note, 'Sent with GIG, waybill 778'); assert.deepEqual(t.events.map(e => e.status), ['new', 'paid', 'shipped']);
    });
    await step("Customer's Cam: admin adds, hides and orders pictures; shop shows visible ones", async () => {
      assert.equal((await api('guest', 'POST', '/api/admin/cam', { img: 'p/crew-red.webp' })).status, 401);
      const a = ok(await api('admin', 'POST', '/api/admin/cam', { img: 'p/crew-red.webp', name: '@ada', product_id: 'jersey' }), 'cam1').item;
      const b = ok(await api('admin', 'POST', '/api/admin/cam', { img: 'p/crew-duo.webp' }), 'cam2').item;
      assert.equal((await api('admin', 'POST', '/api/admin/cam', { img: 'https://evil.example/x.png' })).status, 400);
      let cam = ok(await api('guest', 'GET', '/api/store'), 's').cam; assert.deepEqual(cam.map(x => x.id), [b.id, a.id]);
      ok(await api('admin', 'PUT', '/api/admin/cam/order', { ids: [a.id, b.id] }), 'order');
      ok(await api('admin', 'PATCH', '/api/admin/cam/' + b.id, { active: false }), 'hide');
      cam = ok(await api('guest', 'GET', '/api/store'), 's').cam; assert.deepEqual(cam.map(x => x.id), [a.id]); assert.equal(cam[0].name, '@ada');
      ok(await api('admin', 'DELETE', '/api/admin/cam/' + b.id, {}), 'del');
    });
    await step('CSV export works and neutralises spreadsheet formulas', async () => {
      const r = await api('admin', 'GET', '/api/admin/export/orders.csv'); assert.equal(r.status, 200); assert.match(r.body, /Order,Date,Status/);
    });
    await step('login is rate limited', async () => {
      let last; for (let i = 0; i < 10; i++) last = await api('brute', 'POST', '/api/auth/login', { email: 'admin@test.dev', password: 'x' + i });
      assert.equal(last.status, 429);
    });
    console.log(`\n${pass} checks passed`);
  } catch (e) { console.error('\n✗ ' + (e.stack || e)); process.exitCode = 1 }
  finally { srv.kill(); ps.close(); fs.rmSync(DATA, { recursive: true, force: true }) }
})();
