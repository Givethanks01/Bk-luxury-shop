'use strict';
/*
 * Bk_Luxury store server.
 * Node 22.13+ only: no npm packages. Uses node:http, node:sqlite and node:crypto.
 *
 *   node server/server.js                         start the store (PORT, default 8080)
 *   node server/server.js create-admin EMAIL PASSWORD [NAME]
 *
 * Environment variables (see README.md):
 *   PORT, DATA_DIR, BASE_URL, ADMIN_EMAIL, ADMIN_PASSWORD, PAYSTACK_SECRET_KEY
 */
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
process.removeAllListeners('warning'); // hide the node:sqlite "experimental" notice
const { DatabaseSync } = require('node:sqlite');

const ROOT = path.resolve(__dirname, '..');
const DATA = path.resolve(process.env.DATA_DIR || path.join(ROOT, 'data'));
const UPLOADS = path.join(DATA, 'uploads');
const PORT = +process.env.PORT || 8080;
const BASE_URL = (process.env.BASE_URL || '').replace(/\/+$/, '');
const PAYSTACK_KEY = process.env.PAYSTACK_SECRET_KEY || '';
const PAYSTACK_API = (process.env.PAYSTACK_API || 'https://api.paystack.co').replace(/\/+$/, '');
const SESSION_DAYS = 30;
const DAY = 864e5;

fs.mkdirSync(UPLOADS, { recursive: true });
const db = new DatabaseSync(path.join(DATA, 'bk.db'));
db.exec(`PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON;
CREATE TABLE IF NOT EXISTS users(
  id INTEGER PRIMARY KEY, email TEXT UNIQUE COLLATE NOCASE NOT NULL, name TEXT NOT NULL DEFAULT '', phone TEXT NOT NULL DEFAULT '',
  pass TEXT NOT NULL, role TEXT NOT NULL DEFAULT 'customer', created_at INTEGER NOT NULL,
  member_status TEXT NOT NULL DEFAULT 'none', member_no TEXT, member_source TEXT, member_since INTEGER, member_until INTEGER, invite_code TEXT);
CREATE TABLE IF NOT EXISTS sessions(token TEXT PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE, expires_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS invites(code TEXT PRIMARY KEY, note TEXT NOT NULL DEFAULT '', max_uses INTEGER NOT NULL DEFAULT 1, uses INTEGER NOT NULL DEFAULT 0,
  expires_at INTEGER, disabled INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS invite_requests(id INTEGER PRIMARY KEY, name TEXT NOT NULL, email TEXT NOT NULL, phone TEXT NOT NULL DEFAULT '', instagram TEXT NOT NULL DEFAULT '',
  note TEXT NOT NULL DEFAULT '', status TEXT NOT NULL DEFAULT 'new', code TEXT, created_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS products(id TEXT PRIMARY KEY, data TEXT NOT NULL, sort INTEGER NOT NULL DEFAULT 0, updated_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS orders(id INTEGER PRIMARY KEY, number TEXT UNIQUE NOT NULL, token TEXT NOT NULL, user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
  customer TEXT NOT NULL, items TEXT NOT NULL, subtotal INTEGER NOT NULL, discount INTEGER NOT NULL DEFAULT 0, delivery INTEGER, total INTEGER NOT NULL,
  status TEXT NOT NULL DEFAULT 'new', pay_status TEXT NOT NULL DEFAULT 'unpaid', pay_ref TEXT, notes TEXT NOT NULL DEFAULT '', created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS payments(ref TEXT PRIMARY KEY, kind TEXT NOT NULL, target INTEGER NOT NULL, amount INTEGER NOT NULL, status TEXT NOT NULL DEFAULT 'pending', created_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS settings(key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS order_events(id INTEGER PRIMARY KEY, order_id INTEGER NOT NULL REFERENCES orders(id) ON DELETE CASCADE, status TEXT NOT NULL, at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS cam(id INTEGER PRIMARY KEY, img TEXT NOT NULL, name TEXT NOT NULL DEFAULT '', caption TEXT NOT NULL DEFAULT '', product_id TEXT,
  active INTEGER NOT NULL DEFAULT 1, sort INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS orders_created ON orders(created_at);
CREATE INDEX IF NOT EXISTS order_events_order ON order_events(order_id);`);
// columns added after the first release
for (const sql of ["ALTER TABLE orders ADD COLUMN public_note TEXT NOT NULL DEFAULT ''"]) { try { db.exec(sql) } catch { } }

const q = (sql, ...a) => db.prepare(sql).all(...a);
const q1 = (sql, ...a) => db.prepare(sql).get(...a);
const run = (sql, ...a) => db.prepare(sql).run(...a);
const now = () => Date.now();
const rand = (n = 24) => crypto.randomBytes(n).toString('base64url');
const sha = s => crypto.createHash('sha256').update(s).digest('hex');
const tx = fn => { db.exec('BEGIN IMMEDIATE'); try { const r = fn(); db.exec('COMMIT'); return r } catch (e) { db.exec('ROLLBACK'); throw e } };

// ---------- settings ----------
const DEFAULTS = {
  store_name: 'Bk_Luxury Worldwide', whatsapp: '2349165582429', email: '', announcement: '',
  rates: { USD: 1480, EUR: 1720 },
  delivery: { lagos: null, nigeria: null, international: null }, // naira; null = "to be confirmed"
  member_discount: 10, membership_price: 0, membership_months: 12,
  members_open: true, // show the Top Members join panel
};
function settings() {
  const s = { ...DEFAULTS };
  for (const r of q('SELECT key,value FROM settings')) { try { s[r.key] = JSON.parse(r.value) } catch { } }
  return s;
}
const setSetting = (k, v) => run('INSERT INTO settings(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value', k, JSON.stringify(v));

// ---------- seed catalogue on first run ----------
if (!q1('SELECT COUNT(*) n FROM products').n) {
  const cat = JSON.parse(fs.readFileSync(path.join(ROOT, 'catalog.json'), 'utf8'));
  tx(() => {
    cat.products.forEach((p, i) => run('INSERT INTO products(id,data,sort,updated_at) VALUES(?,?,?,?)', p.id, JSON.stringify(p), i, now()));
    setSetting('categories', cat.categories); setSetting('ring', cat.ring); setSetting('looks', cat.looks);
  });
  console.log(`Seeded ${cat.products.length} products from catalog.json`);
}
// ---------- bring in pieces added to catalog.json after the first run ----------
// Only pieces never seen before are added, so a piece the admin deleted stays deleted and admin edits are kept.
(function syncCatalog() {
  let cat; try { cat = JSON.parse(fs.readFileSync(path.join(ROOT, 'catalog.json'), 'utf8')) } catch { return }
  const s = settings(), have = new Set(q('SELECT id FROM products').map(r => r.id));
  const seen = new Set(Array.isArray(s.catalog_seen) ? s.catalog_seen : have);
  tx(() => {
    const top = q1('SELECT MIN(sort) n FROM products').n ?? 0; let added = 0; const newIds = new Set();
    cat.products.forEach((p, i) => {
      if (!seen.has(p.id) && !have.has(p.id)) { run('INSERT INTO products(id,data,sort,updated_at) VALUES(?,?,?,?)', p.id, JSON.stringify(p), p.badge ? top - 1 - i : 1000 + i, now()); added++; newIds.add(p.id) }
      if (have.has(p.id)) { // fill in back pictures that were added to the catalogue later (same front picture, no back yet)
        const r = q1('SELECT data FROM products WHERE id=?', p.id), d = JSON.parse(r.data); let ch = false;
        for (const c of d.colors) { const k = p.colors.find(x => x.front === c.front); if (k && k.back && !c.back) { c.back = k.back; ch = true } }
        if (ch) { d.details = (d.details || []).filter(x => x !== 'Picture shows front and back'); run('UPDATE products SET data=? WHERE id=?', JSON.stringify(d), p.id) }
      }
      seen.add(p.id);
    });
    const cats = s.categories || [], keys = new Set(cats.map(c => c[0]));
    const missing = (cat.categories || []).filter(c => !keys.has(c[0]));
    if (missing.length) setSetting('categories', [...missing, ...cats]);
    const ringAdd = (cat.ring || []).filter(r => newIds.has(r[0]));
    if (ringAdd.length && Array.isArray(s.ring)) setSetting('ring', [...ringAdd, ...s.ring]);
    setSetting('catalog_seen', [...seen]);
    if (added) console.log(`Added ${added} new piece(s) from catalog.json`);
  });
})();

// ---------- passwords and sessions ----------
function hashPass(pw) { const salt = crypto.randomBytes(16); return 's1$' + salt.toString('hex') + '$' + crypto.scryptSync(pw, salt, 64).toString('hex') }
function checkPass(pw, stored) {
  const [v, salt, h] = String(stored).split('$'); if (v !== 's1' || !salt || !h) return false;
  const a = crypto.scryptSync(pw, Buffer.from(salt, 'hex'), 64), b = Buffer.from(h, 'hex');
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}
function newSession(res, req, uid) {
  const t = rand(32); run('INSERT INTO sessions(token,user_id,expires_at) VALUES(?,?,?)', sha(t), uid, now() + SESSION_DAYS * DAY);
  run('DELETE FROM sessions WHERE expires_at<?', now());
  res.setHeader('Set-Cookie', cookie('bk_sid', t, SESSION_DAYS * 86400, req));
}
function cookie(k, v, maxAge, req) {
  const secure = BASE_URL.startsWith('https') || req.headers['x-forwarded-proto'] === 'https';
  return `${k}=${v}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${secure ? '; Secure' : ''}`;
}
function currentUser(req) {
  const m = /(?:^|;\s*)bk_sid=([\w-]+)/.exec(req.headers.cookie || ''); if (!m) return null;
  const s = q1('SELECT user_id FROM sessions WHERE token=? AND expires_at>?', sha(m[1]), now()); if (!s) return null;
  return q1('SELECT * FROM users WHERE id=?', s.user_id) || null;
}
const isMember = u => !!u && u.member_status === 'active' && (!u.member_until || u.member_until > now());
const publicUser = u => u && ({
  id: u.id, name: u.name, email: u.email, phone: u.phone, role: u.role,
  member: isMember(u), member_status: isMember(u) ? 'active' : (u.member_status === 'active' ? 'expired' : u.member_status),
  member_no: u.member_no, member_since: u.member_since, member_until: u.member_until,
});
function nextMemberNo() { const r = q1("SELECT COUNT(*) n FROM users WHERE member_no IS NOT NULL"); return 'TM-' + String(r.n + 1).padStart(4, '0') }
function activateMember(uid, source, months, code) {
  const u = q1('SELECT * FROM users WHERE id=?', uid); if (!u) return;
  const base = isMember(u) && u.member_until ? u.member_until : now();
  const until = months ? new Date(base).setMonth(new Date(base).getMonth() + months) : (isMember(u) ? u.member_until : null);
  run(`UPDATE users SET member_status='active', member_source=?, member_no=COALESCE(member_no,?), member_since=COALESCE(member_since,?), member_until=?, invite_code=COALESCE(?,invite_code) WHERE id=?`,
    source, nextMemberNo(), now(), until, code || null, uid);
}

// ---------- catalogue ----------
function allProducts() { return q('SELECT data,sort FROM products ORDER BY sort,id').map(r => JSON.parse(r.data)) }
const membersOnly = p => !!p.members || (!!p.early_until && Date.parse(p.early_until) > now());
const soldOut = p => p.stock !== null && p.stock !== undefined && p.stock <= 0;
function storeProducts(user) {
  const m = isMember(user);
  return allProducts().filter(p => p.active !== false).map(p => {
    const lock = membersOnly(p);
    const out = { ...p, members_only: lock, early: lock && !p.members, sold_out: soldOut(p) };
    delete out.stock;
    if (lock && !m) return { id: p.id, name: p.name, cat: p.cat, locked: true, members_only: true, early_until: p.early_until || null, colors: p.colors.slice(0, 1).map(c => ({ name: c.name, hex: c.hex, front: c.front })) };
    if (m && settings().member_discount > 0) out.member_price = memberPrice(p.price);
    return out;
  });
}
const memberPrice = n => Math.round(n * (100 - settings().member_discount) / 100 / 100) * 100;
function deliveryFee(c, s) {
  const d = s.delivery || {};
  if (c.country !== 'Nigeria') return d.international ?? null;
  return /lagos/i.test(c.state || '') ? d.lagos ?? null : d.nigeria ?? null;
}

// ---------- Paystack ----------
async function paystack(method, p, body) {
  const r = await fetch(PAYSTACK_API + p, { method, headers: { Authorization: 'Bearer ' + PAYSTACK_KEY, 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
  const j = await r.json().catch(() => ({}));
  if (!r.ok || !j.status) throw httpErr(502, 'Payment provider error: ' + (j.message || r.status));
  return j.data;
}
const origin = req => BASE_URL || `${req.headers['x-forwarded-proto'] || 'http'}://${req.headers.host}`;
async function startPayment(req, kind, target, amount, email, meta) {
  const ref = `bk_${kind[0]}${target}_${rand(6)}`;
  run('INSERT INTO payments(ref,kind,target,amount,status,created_at) VALUES(?,?,?,?,?,?)', ref, kind, target, amount, 'pending', now());
  const d = await paystack('POST', '/transaction/initialize', { email, amount: amount * 100, currency: 'NGN', reference: ref, callback_url: origin(req) + '/api/paystack/callback', metadata: meta });
  return d.authorization_url;
}
// Apply a verified payment once. Returns {kind, target}.
function applyPayment(ref, data) {
  const pay = q1('SELECT * FROM payments WHERE ref=?', ref); if (!pay) return null;
  if (pay.status === 'success') return pay;
  if (!data || data.status !== 'success' || data.currency !== 'NGN' || +data.amount !== pay.amount * 100) return pay;
  tx(() => {
    run("UPDATE payments SET status='success' WHERE ref=?", ref);
    if (pay.kind === 'order') run("UPDATE orders SET pay_status='paid', pay_ref=?, status=CASE WHEN status='new' THEN 'confirmed' ELSE status END, updated_at=? WHERE id=?", ref, now(), pay.target);
    if (pay.kind === 'membership') activateMember(pay.target, 'paid', settings().membership_months || 12);
  });
  return { ...pay, status: 'success' };
}

// ---------- http helpers ----------
function httpErr(status, msg) { const e = new Error(msg); e.status = status; return e }
function send(res, status, body, headers = {}) {
  const b = typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body);
  res.writeHead(status, { 'Content-Type': typeof body === 'object' && !Buffer.isBuffer(body) ? 'application/json; charset=utf-8' : 'text/plain; charset=utf-8', 'Cache-Control': 'no-store', ...headers });
  res.end(b);
}
function readBody(req, limit = 1e6) {
  return new Promise((ok, no) => {
    const chunks = []; let n = 0;
    req.on('data', c => { n += c.length; if (n > limit) { no(httpErr(413, 'Too large')); req.destroy() } else chunks.push(c) });
    req.on('end', () => ok(Buffer.concat(chunks))); req.on('error', no);
  });
}
async function json(req, limit) {
  const raw = await readBody(req, limit); if (!raw.length) return {};
  try { const j = JSON.parse(raw); if (j && typeof j === 'object') return j } catch { }
  throw httpErr(400, 'Bad JSON');
}
const str = (v, max = 200) => String(v ?? '').trim().slice(0, max);
const emailOk = e => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e);
const phoneOk = p => /^[+\d][\d\s()-]{6,}$/.test(p);
const hits = new Map();
function limit(key, max, ms) {
  const t = now(), a = (hits.get(key) || []).filter(x => x > t - ms); a.push(t); hits.set(key, a);
  if (a.length > max) throw httpErr(429, 'Too many attempts. Wait a few minutes and try again.');
}
const ip = req => (req.headers['x-forwarded-for'] || '').split(',')[0].trim() || req.socket.remoteAddress;
function needAdmin(u) { if (!u || u.role !== 'admin') throw httpErr(401, 'Admin sign-in required') }
function normInviteCode(c) { return str(c, 40).toUpperCase().replace(/[^A-Z0-9-]/g, '') }
function newInviteCode() { const a = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789'; let s = 'BK-'; for (let i = 0; i < 8; i++) { if (i === 4) s += '-'; s += a[crypto.randomInt(a.length)] } return s }
function useInvite(code) {
  const inv = q1('SELECT * FROM invites WHERE code=?', code);
  if (!inv || inv.disabled || inv.uses >= inv.max_uses || (inv.expires_at && inv.expires_at < now())) throw httpErr(400, 'That invite code is not valid or has been used up.');
  run('UPDATE invites SET uses=uses+1 WHERE code=?', code);
}
const orderOut = o => o && ({ ...o, customer: JSON.parse(o.customer), items: JSON.parse(o.items) });
const csv = rows => rows.map(r => r.map(v => { const s = String(v ?? ''); return /[",\n]/.test(s) || /^[=+\-@]/.test(s) ? '"' + s.replace(/^([=+\-@])/, "'$1").replace(/"/g, '""') + '"' : s }).join(',')).join('\r\n');
function cleanProduct(b, id) {
  const p = {
    id, name: str(b.name, 80), cat: str(b.cat, 30), price: Math.max(0, Math.round(+b.price || 0)),
    sizes: (Array.isArray(b.sizes) ? b.sizes : []).map(s => str(s, 20)).filter(Boolean).slice(0, 12),
    details: (Array.isArray(b.details) ? b.details : []).map(s => str(s, 200)).filter(Boolean).slice(0, 10),
    parts: (Array.isArray(b.parts) ? b.parts : []).map(s => str(s, 100)).filter(Boolean).slice(0, 6),
    colors: (Array.isArray(b.colors) ? b.colors : []).slice(0, 12).map(c => ({
      name: str(c.name, 30), hex: /^#[0-9a-f]{3,8}$/i.test(c.hex) ? c.hex : '#888888',
      front: imgPath(c.front), back: imgPath(c.back) || null,
      model: c.model && imgPath(c.model.front) ? { front: imgPath(c.model.front), back: imgPath(c.model.back) || null } : null,
    })).filter(c => c.name && c.front),
    members: !!b.members, early_until: b.early_until && !isNaN(Date.parse(b.early_until)) ? new Date(b.early_until).toISOString() : null,
    stock: b.stock === null || b.stock === '' || b.stock === undefined ? null : Math.max(0, Math.round(+b.stock || 0)),
    active: b.active !== false,
    badge: str(b.badge, 20),
  };
  if (!p.name) throw httpErr(400, 'Add a product name.');
  if (!p.colors.length) throw httpErr(400, 'Add at least one colour with a front picture.');
  if (!p.sizes.length) throw httpErr(400, 'Add at least one size.');
  return p;
}
const imgPath = v => { const s = str(v, 200); return /^(p|uploads)\/[\w.-]+\.(webp|png|jpe?g)$/i.test(s) ? s : '' };

// ---------- routes ----------
const routes = [];
const route = (m, p, fn) => routes.push([m, new RegExp('^' + p.replace(/:(\w+)/g, '(?<$1>[^/]+)') + '$'), fn]);

route('GET', '/api/store', (req, res, { user }) => {
  const s = settings();
  return {
    store: { name: s.store_name, whatsapp: s.whatsapp, email: s.email, announcement: s.announcement, rates: s.rates, delivery: s.delivery },
    members: { open: !!s.members_open, discount: s.member_discount, price: s.membership_price, months: s.membership_months, paid: s.membership_price > 0 && (!!PAYSTACK_KEY || !!String(s.whatsapp || '').replace(/\D/g, '')) },
    payments: { paystack: !!PAYSTACK_KEY },
    categories: s.categories, ring: s.ring, looks: s.looks,
    products: storeProducts(user), me: publicUser(user), tracking: true,
    cam: q('SELECT id,img,name,caption,product_id FROM cam WHERE active=1 ORDER BY sort,id DESC'),
  };
});

route('POST', '/api/auth/login', async (req, res) => {
  const b = await json(req); const email = str(b.email, 120).toLowerCase();
  limit('login:' + ip(req), 20, 15 * 60e3); limit('login:' + email, 8, 15 * 60e3);
  const u = q1('SELECT * FROM users WHERE email=?', email);
  if (!u || !checkPass(String(b.password || ''), u.pass)) throw httpErr(401, 'Email or password is wrong.');
  newSession(res, req, u.id); return { me: publicUser(u) };
});
route('POST', '/api/auth/logout', (req, res) => {
  const m = /(?:^|;\s*)bk_sid=([\w-]+)/.exec(req.headers.cookie || ''); if (m) run('DELETE FROM sessions WHERE token=?', sha(m[1]));
  res.setHeader('Set-Cookie', cookie('bk_sid', '', 0, req)); return { ok: true };
});
route('POST', '/api/auth/password', async (req, res, { user }) => {
  if (!user) throw httpErr(401, 'Sign in first.');
  const b = await json(req);
  if (!checkPass(String(b.old || ''), user.pass)) throw httpErr(400, 'Current password is wrong.');
  if (String(b.new || '').length < 8) throw httpErr(400, 'Use at least 8 characters.');
  run('UPDATE users SET pass=? WHERE id=?', hashPass(String(b.new)), user.id);
  run('DELETE FROM sessions WHERE user_id=?', user.id); newSession(res, req, user.id); return { ok: true };
});

function newAccount(b) {
  const name = str(b.name, 80), email = str(b.email, 120).toLowerCase(), phone = str(b.phone, 30), pw = String(b.password || '');
  if (!name) throw httpErr(400, 'Add your name.');
  if (!emailOk(email)) throw httpErr(400, 'Add a valid email address.');
  if (!phoneOk(phone)) throw httpErr(400, 'Add a phone number we can reach you on.');
  if (pw.length < 8) throw httpErr(400, 'Choose a password with at least 8 characters.');
  if (q1('SELECT id FROM users WHERE email=?', email)) throw httpErr(409, 'There is already an account with that email. Sign in first, then use your code.');
  return Number(run('INSERT INTO users(email,name,phone,pass,created_at) VALUES(?,?,?,?,?)', email, name, phone, hashPass(pw), now()).lastInsertRowid);
}
route('POST', '/api/members/join', async (req, res, { user }) => {
  const b = await json(req); limit('join:' + ip(req), 10, 15 * 60e3);
  const code = normInviteCode(b.code); if (!code) throw httpErr(400, 'Enter your invite code.');
  const uid = tx(() => { useInvite(code); const id = user ? user.id : newAccount(b); activateMember(id, 'invite', 0, code); return id });
  if (!user) newSession(res, req, uid);
  return { me: publicUser(q1('SELECT * FROM users WHERE id=?', uid)) };
});
route('POST', '/api/members/request', async (req) => {
  const b = await json(req); limit('req:' + ip(req), 5, 60 * 60e3);
  const name = str(b.name, 80), email = str(b.email, 120).toLowerCase();
  if (!name || !emailOk(email)) throw httpErr(400, 'Add your name and a valid email.');
  if (q1("SELECT id FROM invite_requests WHERE email=? AND status='new'", email)) return { ok: true };
  run('INSERT INTO invite_requests(name,email,phone,instagram,note,created_at) VALUES(?,?,?,?,?,?)', name, email, str(b.phone, 30), str(b.instagram, 60), str(b.note, 500), now());
  return { ok: true };
});
route('POST', '/api/members/pay', async (req, res, { user }) => {
  const s = settings(); if (!PAYSTACK_KEY || !(s.membership_price > 0)) throw httpErr(400, 'Paid membership is not open right now.');
  const b = await json(req); limit('pay:' + ip(req), 10, 15 * 60e3);
  let uid = user && user.id;
  if (!uid) { uid = newAccount(b); newSession(res, req, uid) }
  const u = q1('SELECT * FROM users WHERE id=?', uid);
  return { url: await startPayment(req, 'membership', uid, s.membership_price, u.email, { purpose: 'Top Members', user: uid }) };
});

route('POST', '/api/orders', async (req, res, { user }) => {
  const b = await json(req); limit('order:' + ip(req), 20, 15 * 60e3);
  const s = settings(), m = isMember(user), byId = Object.fromEntries(allProducts().map(p => [p.id, p]));
  const c = b.customer || {};
  const customer = { name: str(c.name, 80), phone: str(c.phone, 30), email: str(c.email, 120).toLowerCase(), addr: str(c.addr, 300), city: str(c.city, 60), state: str(c.state, 40), country: str(c.country, 40) || 'Nigeria', note: str(c.note, 300) };
  if (!customer.name) throw httpErr(400, 'Add your full name.');
  if (!phoneOk(customer.phone)) throw httpErr(400, 'Add a phone number we can reach you on.');
  if (customer.email && !emailOk(customer.email)) throw httpErr(400, 'That email address doesn’t look right.');
  if (!customer.addr || !customer.city) throw httpErr(400, 'Add your delivery address and city.');
  if (customer.country !== 'Nigeria') customer.state = '';
  const lines = (Array.isArray(b.items) ? b.items : []).slice(0, 30).map(it => {
    const p = byId[it.id], col = p && p.colors[+it.color], qty = Math.min(20, Math.max(1, Math.round(+it.qty || 1)));
    if (!p || p.active === false || !col) throw httpErr(400, 'A piece in your bag is no longer available. Remove it and try again.');
    if (!p.sizes.includes(it.size)) throw httpErr(400, `Pick a size for ${p.name}.`);
    if (membersOnly(p) && !m) throw httpErr(403, `${p.name} is for Top Members only.`);
    const unit = m && s.member_discount > 0 ? memberPrice(p.price) : p.price;
    return { id: p.id, name: p.name, color: col.name, color_i: +it.color, size: it.size, qty, price: p.price, unit, img: col.front };
  });
  if (!lines.length) throw httpErr(400, 'Your bag is empty.');
  const order = tx(() => {
    for (const l of lines) { // stock check and take
      const p = JSON.parse(q1('SELECT data FROM products WHERE id=?', l.id).data);
      if (p.stock !== null && p.stock !== undefined) {
        const need = lines.filter(x => x.id === l.id).reduce((a, x) => a + x.qty, 0);
        if (p.stock < need) throw httpErr(409, p.stock ? `Only ${p.stock} left of ${p.name}.` : `${p.name} just sold out.`);
      }
    }
    for (const id of new Set(lines.map(l => l.id))) {
      const r = q1('SELECT data FROM products WHERE id=?', id), p = JSON.parse(r.data);
      if (p.stock !== null && p.stock !== undefined) { p.stock -= lines.filter(x => x.id === id).reduce((a, x) => a + x.qty, 0); run('UPDATE products SET data=?,updated_at=? WHERE id=?', JSON.stringify(p), now(), id) }
    }
    const subtotal = lines.reduce((a, l) => a + l.price * l.qty, 0), total0 = lines.reduce((a, l) => a + l.unit * l.qty, 0);
    const delivery = deliveryFee(customer, s), total = total0 + (delivery || 0);
    const id = Number(run(`INSERT INTO orders(number,token,user_id,customer,items,subtotal,discount,delivery,total,created_at,updated_at) VALUES('tmp',?,?,?,?,?,?,?,?,?,?)`,
      rand(12), user ? user.id : null, JSON.stringify(customer), JSON.stringify(lines), subtotal, subtotal - total0, delivery, total, now(), now()).lastInsertRowid);
    run('UPDATE orders SET number=? WHERE id=?', 'BK' + (10000 + id), id);
    run('INSERT INTO order_events(order_id,status,at) VALUES(?,?,?)', id, 'new', now());
    return q1('SELECT * FROM orders WHERE id=?', id);
  });
  let payUrl = null;
  if (b.pay === 'paystack' && PAYSTACK_KEY) {
    if (order.delivery === null) throw httpErr(400, 'Delivery to this address is confirmed by message, so pay after we confirm.');
    const email = customer.email || (user && user.email); if (!email) throw httpErr(400, 'Add your email to pay by card.');
    payUrl = await startPayment(req, 'order', order.id, order.total, email, { order: order.number });
  }
  return { order: orderOut(order), payUrl };
});
route('GET', '/api/orders/mine', (req, res, { user }) => {
  if (!user) throw httpErr(401, 'Sign in first.');
  return { orders: q('SELECT * FROM orders WHERE user_id=? ORDER BY id DESC LIMIT 50', user.id).map(orderOut).map(o => (delete o.token, o)) };
});
// order tracking: anyone with the order number and the phone number on it
const digits = v => String(v || '').replace(/\D/g, '');
function trackOut(o) {
  const c = JSON.parse(o.customer), ev = q('SELECT status,at FROM order_events WHERE order_id=? ORDER BY at,id', o.id);
  if (!ev.length) ev.push({ status: 'new', at: o.created_at });
  return { number: o.number, created_at: o.created_at, updated_at: o.updated_at, status: o.status, pay_status: o.pay_status, total: o.total, delivery: o.delivery,
    city: c.city, name: c.name.split(' ')[0], note: o.public_note || '', events: ev,
    items: JSON.parse(o.items).map(l => ({ name: l.name, color: l.color, size: l.size, qty: l.qty, img: l.img })) };
}
route('POST', '/api/orders/track', async (req, res) => {
  const b = await json(req); limit('track:' + ip(req), 20, 15 * 60e3);
  const n = str(b.number, 20).toUpperCase().replace(/[^A-Z0-9]/g, ''), ph = digits(b.phone);
  if (!n) throw httpErr(400, 'Add your order number. It starts with BK.');
  if (ph.length < 7) throw httpErr(400, 'Add the phone number you ordered with.');
  const o = q1('SELECT * FROM orders WHERE number=?', n.startsWith('BK') ? n : 'BK' + n);
  if (!o || digits(JSON.parse(o.customer).phone).slice(-7) !== ph.slice(-7)) throw httpErr(404, 'We couldn’t find that order. Check the order number and use the phone number you ordered with.');
  return { order: trackOut(o) };
});
route('GET', '/api/orders/view', (req, res, { url }) => {
  const o = q1('SELECT * FROM orders WHERE number=? AND token=?', str(url.searchParams.get('n'), 20), str(url.searchParams.get('t'), 40));
  if (!o) throw httpErr(404, 'Order not found.'); return { order: orderOut(o) };
});

route('GET', '/api/paystack/callback', async (req, res, { url }) => {
  const ref = str(url.searchParams.get('reference') || url.searchParams.get('trxref'), 80);
  let pay = q1('SELECT * FROM payments WHERE ref=?', ref);
  if (pay && pay.status !== 'success' && PAYSTACK_KEY) { try { pay = applyPayment(ref, await paystack('GET', '/transaction/verify/' + encodeURIComponent(ref))) } catch (e) { console.error(e.message) } }
  let to = '/';
  if (pay && pay.kind === 'order') { const o = q1('SELECT number,token FROM orders WHERE id=?', pay.target); if (o) to = `/#order-${o.number}-${o.token}` }
  if (pay && pay.kind === 'membership') to = '/#members';
  res.writeHead(302, { Location: to }); res.end(); return null;
});
route('POST', '/api/paystack/webhook', async (req) => {
  const raw = await readBody(req, 2e5);
  const sig = String(req.headers['x-paystack-signature'] || ''), want = crypto.createHmac('sha512', PAYSTACK_KEY).update(raw).digest('hex');
  if (!PAYSTACK_KEY || sig.length !== want.length || !crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(want))) throw httpErr(401, 'Bad signature');
  const ev = JSON.parse(raw);
  if (ev.event === 'charge.success' && ev.data && ev.data.reference) applyPayment(ev.data.reference, ev.data);
  return { ok: true };
});

// ---------- admin ----------
route('GET', '/api/admin/summary', (req, res, { user }) => {
  needAdmin(user);
  const live = "status!='cancelled'", t0 = new Date(); t0.setHours(0, 0, 0, 0); const from = t0.getTime() - 29 * DAY;
  const days = Array.from({ length: 30 }, (_, i) => { const d = new Date(from + i * DAY); return { day: d.toISOString().slice(0, 10), orders: 0, revenue: 0 } });
  for (const o of q(`SELECT created_at,total,pay_status FROM orders WHERE ${live} AND created_at>=?`, from)) {
    const i = Math.floor((o.created_at - from) / DAY); if (days[i]) { days[i].orders++; if (o.pay_status === 'paid') days[i].revenue += o.total }
  }
  const top = {}; for (const o of q(`SELECT items FROM orders WHERE ${live}`)) for (const l of JSON.parse(o.items)) { top[l.name] = (top[l.name] || 0) + l.qty }
  return {
    revenue: q1(`SELECT COALESCE(SUM(total),0) n FROM orders WHERE ${live} AND pay_status='paid'`).n,
    unpaid: q1(`SELECT COALESCE(SUM(total),0) n FROM orders WHERE ${live} AND pay_status!='paid'`).n,
    orders: q1(`SELECT COUNT(*) n FROM orders WHERE ${live}`).n,
    open: q1("SELECT COUNT(*) n FROM orders WHERE status IN ('new','confirmed','paid')").n,
    members: q1("SELECT COUNT(*) n FROM users WHERE member_status='active' AND (member_until IS NULL OR member_until>?)", now()).n,
    requests: q1("SELECT COUNT(*) n FROM invite_requests WHERE status='new'").n,
    sold_out: allProducts().filter(soldOut).map(p => p.name),
    days, top: Object.entries(top).sort((a, b) => b[1] - a[1]).slice(0, 6),
    recent: q('SELECT * FROM orders ORDER BY id DESC LIMIT 6').map(orderOut),
  };
});
const STATUSES = ['new', 'confirmed', 'shipped', 'delivered', 'cancelled'];
route('GET', '/api/admin/orders', (req, res, { user, url }) => {
  needAdmin(user); const st = url.searchParams.get('status'), s = str(url.searchParams.get('q'), 60).toLowerCase();
  let rows = q('SELECT * FROM orders ORDER BY id DESC LIMIT 500').map(orderOut);
  if (st === 'unpaid') rows = rows.filter(o => o.pay_status !== 'paid' && o.status !== 'cancelled'); else if (STATUSES.includes(st)) rows = rows.filter(o => o.status === st);
  if (s) rows = rows.filter(o => (o.number + ' ' + o.customer.name + ' ' + o.customer.phone + ' ' + o.customer.email).toLowerCase().includes(s));
  return { orders: rows };
});
route('PATCH', '/api/admin/orders/:id', async (req, res, { user, params }) => {
  needAdmin(user); const b = await json(req);
  const o = q1('SELECT * FROM orders WHERE id=?', +params.id); if (!o) throw httpErr(404, 'Order not found');
  const status = STATUSES.includes(b.status) ? b.status : o.status, pay = ['paid', 'unpaid'].includes(b.pay_status) ? b.pay_status : o.pay_status;
  const delivery = b.delivery === undefined ? o.delivery : (b.delivery === null || b.delivery === '' ? null : Math.max(0, Math.round(+b.delivery || 0)));
  tx(() => {
    if (status === 'cancelled' && o.status !== 'cancelled') restock(o, +1); if (o.status === 'cancelled' && status !== 'cancelled') restock(o, -1);
    run('UPDATE orders SET status=?,pay_status=?,delivery=?,total=?,notes=?,public_note=?,updated_at=? WHERE id=?', status, pay, delivery, o.subtotal - o.discount + (delivery || 0), b.notes === undefined ? o.notes : str(b.notes, 2000), b.public_note === undefined ? o.public_note : str(b.public_note, 300), now(), o.id);
    if (pay === 'paid' && o.pay_status !== 'paid') run('INSERT INTO order_events(order_id,status,at) VALUES(?,?,?)', o.id, 'paid', now());
    if (status !== o.status) run('INSERT INTO order_events(order_id,status,at) VALUES(?,?,?)', o.id, status, now());
  });
  return { order: orderOut(q1('SELECT * FROM orders WHERE id=?', o.id)) };
});
function restock(o, sign) {
  for (const l of JSON.parse(o.items)) { const r = q1('SELECT data FROM products WHERE id=?', l.id); if (!r) continue; const p = JSON.parse(r.data); if (p.stock !== null && p.stock !== undefined) { p.stock = Math.max(0, p.stock + sign * l.qty); run('UPDATE products SET data=? WHERE id=?', JSON.stringify(p), l.id) } }
}
route('GET', '/api/admin/products', (req, res, { user }) => { needAdmin(user); return { products: allProducts(), categories: settings().categories } });
route('POST', '/api/admin/products', async (req, res, { user }) => {
  needAdmin(user); const b = await json(req);
  let id = str(b.id || b.name, 40).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'item';
  while (q1('SELECT id FROM products WHERE id=?', id)) id += '-' + crypto.randomInt(10, 99);
  const p = cleanProduct(b, id), sort = q1('SELECT COALESCE(MAX(sort),0)+1 n FROM products').n;
  run('INSERT INTO products(id,data,sort,updated_at) VALUES(?,?,?,?)', id, JSON.stringify(p), sort, now()); return { product: p };
});
route('PUT', '/api/admin/products/:id', async (req, res, { user, params }) => {
  needAdmin(user); if (!q1('SELECT id FROM products WHERE id=?', params.id)) throw httpErr(404, 'Not found');
  const p = cleanProduct(await json(req), params.id); run('UPDATE products SET data=?,updated_at=? WHERE id=?', JSON.stringify(p), now(), params.id); return { product: p };
});
route('DELETE', '/api/admin/products/:id', (req, res, { user, params }) => { needAdmin(user); run('DELETE FROM products WHERE id=?', params.id); return { ok: true } });
route('POST', '/api/admin/products/order', async (req, res, { user }) => {
  needAdmin(user); const b = await json(req); tx(() => (b.ids || []).forEach((id, i) => run('UPDATE products SET sort=? WHERE id=?', i, String(id)))); return { ok: true };
});
route('POST', '/api/admin/upload', async (req, res, { user }) => {
  needAdmin(user); const b = await json(req, 12e6);
  const m = /^data:image\/(png|jpeg|webp);base64,([A-Za-z0-9+/=]+)$/.exec(String(b.data || '')); if (!m) throw httpErr(400, 'Upload a PNG, JPG or WebP picture.');
  const buf = Buffer.from(m[2], 'base64'), sig = buf.subarray(0, 12).toString('hex');
  const kind = sig.startsWith('89504e47') ? 'png' : sig.startsWith('ffd8ff') ? 'jpg' : (sig.startsWith('52494646') && sig.slice(16, 24) === '57454250') ? 'webp' : null;
  if (!kind) throw httpErr(400, 'That file is not a picture.'); if (buf.length > 8e6) throw httpErr(413, 'Pictures must be under 8 MB.');
  const name = `${Date.now().toString(36)}-${rand(6)}.${kind}`; fs.writeFileSync(path.join(UPLOADS, name), buf); return { url: 'uploads/' + name };
});
// ---------- Customer's Cam: photos sent in by customers ----------
const camClean = (b, old = {}) => ({ img: b.img === undefined ? old.img : imgPath(b.img), name: b.name === undefined ? old.name : str(b.name, 60), caption: b.caption === undefined ? old.caption : str(b.caption, 200),
  product_id: b.product_id === undefined ? old.product_id : (str(b.product_id, 60) || null), active: b.active === undefined ? old.active : (b.active ? 1 : 0) });
route('GET', '/api/admin/cam', (req, res, { user }) => { needAdmin(user); return { cam: q('SELECT * FROM cam ORDER BY sort,id DESC') } });
route('POST', '/api/admin/cam', async (req, res, { user }) => {
  needAdmin(user); const c = camClean(await json(req), { active: 1, name: '', caption: '', product_id: null }); if (!c.img) throw httpErr(400, 'Add a picture.');
  const top = q1('SELECT MIN(sort) n FROM cam').n ?? 0;
  const id = Number(run('INSERT INTO cam(img,name,caption,product_id,active,sort,created_at) VALUES(?,?,?,?,?,?,?)', c.img, c.name, c.caption, c.product_id, c.active, top - 1, now()).lastInsertRowid);
  return { item: q1('SELECT * FROM cam WHERE id=?', id) };
});
route('PUT', '/api/admin/cam/order', async (req, res, { user }) => {
  needAdmin(user); const ids = (await json(req)).ids; if (!Array.isArray(ids)) throw httpErr(400, 'Send the new order.');
  tx(() => ids.forEach((id, i) => run('UPDATE cam SET sort=? WHERE id=?', i, +id))); return { ok: true };
});
route('PATCH', '/api/admin/cam/:id', async (req, res, { user, params }) => {
  needAdmin(user); const old = q1('SELECT * FROM cam WHERE id=?', +params.id); if (!old) throw httpErr(404, 'Not found');
  const c = camClean(await json(req), old); if (!c.img) throw httpErr(400, 'Add a picture.');
  run('UPDATE cam SET img=?,name=?,caption=?,product_id=?,active=? WHERE id=?', c.img, c.name, c.caption, c.product_id, c.active, old.id);
  return { item: q1('SELECT * FROM cam WHERE id=?', old.id) };
});
route('DELETE', '/api/admin/cam/:id', (req, res, { user, params }) => { needAdmin(user); run('DELETE FROM cam WHERE id=?', +params.id); return { ok: true } });
route('GET', '/api/admin/members', (req, res, { user }) => {
  needAdmin(user);
  return { members: q("SELECT * FROM users WHERE member_status!='none' OR role='customer' ORDER BY COALESCE(member_since,created_at) DESC").map(u => ({ ...publicUser(u), source: u.member_source, invite_code: u.invite_code, created_at: u.created_at, orders: q1('SELECT COUNT(*) n FROM orders WHERE user_id=?', u.id).n })) };
});
route('PATCH', '/api/admin/members/:id', async (req, res, { user, params }) => {
  needAdmin(user); const b = await json(req), u = q1('SELECT * FROM users WHERE id=?', +params.id); if (!u) throw httpErr(404, 'Not found');
  if (b.action === 'revoke') run("UPDATE users SET member_status='revoked' WHERE id=?", u.id);
  else if (b.action === 'activate') activateMember(u.id, u.member_source || 'admin', 0);
  else if (b.action === 'extend') activateMember(u.id, u.member_source || 'admin', Math.min(60, Math.max(1, +b.months || 12)));
  else if (b.action === 'lifetime') { activateMember(u.id, u.member_source || 'admin', 0); run('UPDATE users SET member_until=NULL WHERE id=?', u.id) }
  else throw httpErr(400, 'Unknown action');
  return { member: publicUser(q1('SELECT * FROM users WHERE id=?', u.id)) };
});
route('GET', '/api/admin/invites', (req, res, { user }) => { needAdmin(user); return { invites: q('SELECT * FROM invites ORDER BY created_at DESC'), requests: q('SELECT * FROM invite_requests ORDER BY id DESC LIMIT 300') } });
route('POST', '/api/admin/invites', async (req, res, { user }) => {
  needAdmin(user); const b = await json(req), code = normInviteCode(b.code) || newInviteCode();
  if (q1('SELECT code FROM invites WHERE code=?', code)) throw httpErr(409, 'That code already exists.');
  const days = +b.days > 0 ? Math.min(3650, +b.days) : 0;
  run('INSERT INTO invites(code,note,max_uses,expires_at,created_at) VALUES(?,?,?,?,?)', code, str(b.note, 120), Math.min(1000, Math.max(1, Math.round(+b.max_uses || 1))), days ? now() + days * DAY : null, now());
  return { invite: q1('SELECT * FROM invites WHERE code=?', code) };
});
route('PATCH', '/api/admin/invites/:code', async (req, res, { user, params }) => { needAdmin(user); const b = await json(req); run('UPDATE invites SET disabled=? WHERE code=?', b.disabled ? 1 : 0, params.code); return { ok: true } });
route('POST', '/api/admin/requests/:id', async (req, res, { user, params }) => {
  needAdmin(user); const b = await json(req), r = q1('SELECT * FROM invite_requests WHERE id=?', +params.id); if (!r) throw httpErr(404, 'Not found');
  if (b.action === 'decline') { run("UPDATE invite_requests SET status='declined' WHERE id=?", r.id); return { ok: true } }
  const code = newInviteCode();
  tx(() => { run('INSERT INTO invites(code,note,max_uses,expires_at,created_at) VALUES(?,?,?,?,?)', code, 'For ' + r.name, 1, now() + 30 * DAY, now()); run("UPDATE invite_requests SET status='approved', code=? WHERE id=?", code, r.id) });
  return { code };
});
route('GET', '/api/admin/settings', (req, res, { user }) => { needAdmin(user); return { settings: settings(), paystack: !!PAYSTACK_KEY, base_url: BASE_URL } });
route('PUT', '/api/admin/settings', async (req, res, { user }) => {
  needAdmin(user); const b = await json(req), n = v => v === null || v === '' || v === undefined ? null : Math.max(0, Math.round(+v || 0));
  const s = {
    store_name: str(b.store_name, 80) || DEFAULTS.store_name, whatsapp: str(b.whatsapp, 20).replace(/\D/g, ''), email: emailOk(str(b.email, 120)) ? str(b.email, 120) : '',
    announcement: str(b.announcement, 160), rates: { USD: Math.max(1, +b.rates?.USD || DEFAULTS.rates.USD), EUR: Math.max(1, +b.rates?.EUR || DEFAULTS.rates.EUR) },
    delivery: { lagos: n(b.delivery?.lagos), nigeria: n(b.delivery?.nigeria), international: n(b.delivery?.international) },
    member_discount: Math.min(90, Math.max(0, Math.round(+b.member_discount || 0))), membership_price: n(b.membership_price) || 0,
    membership_months: Math.min(60, Math.max(1, Math.round(+b.membership_months || 12))), members_open: b.members_open !== false,
  };
  tx(() => Object.entries(s).forEach(([k, v]) => setSetting(k, v))); return { settings: settings() };
});
route('GET', '/api/admin/admins', (req, res, { user }) => { needAdmin(user); return { admins: q("SELECT id,name,email,created_at FROM users WHERE role='admin'") } });
route('POST', '/api/admin/admins', async (req, res, { user }) => {
  needAdmin(user); const b = await json(req), email = str(b.email, 120).toLowerCase();
  if (!emailOk(email) || String(b.password || '').length < 8) throw httpErr(400, 'Add an email and a password of at least 8 characters.');
  const ex = q1('SELECT id FROM users WHERE email=?', email);
  if (ex) run("UPDATE users SET role='admin' WHERE id=?", ex.id); else run("INSERT INTO users(email,name,pass,role,created_at) VALUES(?,?,?,'admin',?)", email, str(b.name, 80), hashPass(String(b.password)), now());
  return { ok: true };
});
route('DELETE', '/api/admin/admins/:id', (req, res, { user, params }) => {
  needAdmin(user); if (+params.id === user.id) throw httpErr(400, 'You cannot remove yourself.');
  run("UPDATE users SET role='customer' WHERE id=?", +params.id); run('DELETE FROM sessions WHERE user_id=?', +params.id); return { ok: true };
});
route('GET', '/api/admin/export/orders.csv', (req, res, { user }) => {
  needAdmin(user);
  const rows = [['Order', 'Date', 'Status', 'Payment', 'Name', 'Phone', 'Email', 'Address', 'City', 'State', 'Country', 'Items', 'Subtotal', 'Discount', 'Delivery', 'Total', 'Notes']]
    .concat(q('SELECT * FROM orders ORDER BY id').map(orderOut).map(o => [o.number, new Date(o.created_at).toISOString(), o.status, o.pay_status, o.customer.name, o.customer.phone, o.customer.email, o.customer.addr, o.customer.city, o.customer.state, o.customer.country,
      o.items.map(l => `${l.qty}x ${l.name} (${l.color}, ${l.size})`).join('; '), o.subtotal, o.discount, o.delivery ?? '', o.total, o.notes]));
  send(res, 200, '﻿' + csv(rows), { 'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': 'attachment; filename="bk-orders.csv"' }); return null;
});
route('GET', '/api/admin/export/members.csv', (req, res, { user }) => {
  needAdmin(user);
  const rows = [['Member no', 'Name', 'Email', 'Phone', 'Status', 'Source', 'Since', 'Until']].concat(q("SELECT * FROM users WHERE member_status!='none' ORDER BY member_since").map(u => [u.member_no, u.name, u.email, u.phone, publicUser(u).member_status, u.member_source, u.member_since ? new Date(u.member_since).toISOString().slice(0, 10) : '', u.member_until ? new Date(u.member_until).toISOString().slice(0, 10) : 'No end']));
  send(res, 200, '﻿' + csv(rows), { 'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': 'attachment; filename="bk-members.csv"' }); return null;
});

// ---------- static files ----------
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.json': 'application/json', '.webp': 'image/webp', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.svg': 'image/svg+xml', '.ico': 'image/x-icon' };
function serveStatic(req, res, pathname) {
  let file;
  if (pathname === '/' || pathname === '/index.html') file = path.join(ROOT, 'index.html');
  else if (pathname === '/admin' || pathname === '/admin/') file = path.join(ROOT, 'admin', 'index.html');
  else if (/^\/p\/[\w.-]+$/.test(pathname)) file = path.join(ROOT, pathname);
  else if (/^\/uploads\/[\w.-]+$/.test(pathname)) file = path.join(UPLOADS, path.basename(pathname));
  if (!file || !fs.existsSync(file) || !fs.statSync(file).isFile()) return send(res, 404, 'Not found');
  const ext = path.extname(file).toLowerCase(), isHtml = ext === '.html';
  const h = { 'Content-Type': TYPES[ext] || 'application/octet-stream', 'X-Content-Type-Options': 'nosniff', 'Cache-Control': isHtml ? 'no-cache' : 'public, max-age=604800' };
  if (isHtml) Object.assign(h, { 'Referrer-Policy': 'strict-origin-when-cross-origin', 'X-Frame-Options': pathname.startsWith('/admin') ? 'DENY' : 'SAMEORIGIN' });
  if (req.method === 'HEAD') { res.writeHead(200, h); return res.end() }
  res.writeHead(200, h); fs.createReadStream(file).pipe(res);
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  try {
    if (!url.pathname.startsWith('/api/')) {
      if (req.method !== 'GET' && req.method !== 'HEAD') return send(res, 405, 'Method not allowed');
      return serveStatic(req, res, decodeURIComponent(url.pathname));
    }
    // Block cross-site writes (CSRF): a browser always sends Origin on these.
    if (req.method !== 'GET' && url.pathname !== '/api/paystack/webhook') {
      const o = req.headers.origin; let oh = ''; try { oh = o ? new URL(o).host : '' } catch { }
      if (o && oh !== req.headers.host) throw httpErr(403, 'Cross-site request blocked');
      if (!/json/.test(req.headers['content-type'] || '') && !['/api/auth/logout'].includes(url.pathname)) throw httpErr(415, 'Send JSON');
    }
    for (const [m, re, fn] of routes) {
      const hit = m === req.method && re.exec(url.pathname); if (!hit) continue;
      const out = await fn(req, res, { user: currentUser(req), url, params: hit.groups || {} });
      if (out !== null && !res.headersSent) send(res, 200, out);
      return;
    }
    throw httpErr(404, 'Not found');
  } catch (e) {
    if (!e.status) console.error(e);
    if (!res.headersSent) send(res, e.status || 500, { error: e.status ? e.message : 'Something went wrong on our side. Try again.' });
  }
});

// ---------- admin bootstrap ----------
function createAdmin(email, password, name = 'Admin') {
  email = String(email || '').toLowerCase();
  if (!emailOk(email) || String(password || '').length < 8) throw new Error('Give an email and a password of at least 8 characters.');
  const ex = q1('SELECT id FROM users WHERE email=?', email);
  if (ex) run("UPDATE users SET role='admin', pass=? WHERE id=?", hashPass(password), ex.id);
  else run("INSERT INTO users(email,name,pass,role,created_at) VALUES(?,?,?,'admin',?)", email, name, hashPass(password), now());
}
if (process.argv[2] === 'create-admin') {
  try { createAdmin(process.argv[3], process.argv[4], process.argv[5]); console.log('Admin ready: ' + process.argv[3]) } catch (e) { console.error(e.message); process.exitCode = 1 }
} else {
  if (!q1("SELECT id FROM users WHERE role='admin'")) {
    if (process.env.ADMIN_EMAIL && process.env.ADMIN_PASSWORD) { createAdmin(process.env.ADMIN_EMAIL, process.env.ADMIN_PASSWORD); console.log('Created admin ' + process.env.ADMIN_EMAIL) }
    else console.warn('No admin yet. Run: node server/server.js create-admin you@example.com "a-strong-password"');
  }
  if (!PAYSTACK_KEY) console.log('PAYSTACK_SECRET_KEY not set: card payments are off; orders are confirmed by message.');
  server.listen(PORT, () => console.log(`Bk_Luxury store on http://localhost:${PORT}  (admin: /admin/)`));
}
module.exports = { server };
