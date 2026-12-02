const express = require('express');
const bcrypt = require('bcryptjs');
const crypto = require('crypto');
const path = require('path');
const db = require('./db');

const app = express();
const PORT = process.env.PORT || 3000;
const PROD = process.env.NODE_ENV === 'production';
const SESSION_DAYS = 30;
const SETUP_TOKEN = process.env.SETUP_TOKEN || '';
const INVITE_MIN = 12; // applies when setting a code; shorter codes already stored keep working

app.set('view engine', 'ejs');
app.set('views', path.join(__dirname, 'views'));
if (PROD) app.set('trust proxy', 1);
app.disable('x-powered-by');
app.locals.INVITE_MIN = INVITE_MIN;
// View defaults come first so the error page can render even if a later step (body parser) fails.
app.use((req, res, next) => {
  res.locals.user = null;
  res.locals.error = null;
  res.locals.field = null; // name(s) of the form field(s) the error is about
  // aria attributes for an invalid field; describedby points at its inline message unless told otherwise
  res.locals.fa = (field, n, describedby = 'err-' + n) => ([].concat(field || []).includes(n) ? ` aria-invalid="true" aria-describedby="${describedby}"` : '');
  res.locals.path = req.path;
  res.locals.next = '';
  next();
});
app.use(express.urlencoded({ extended: false, limit: '50kb' }));
app.use('/static/fonts', express.static(path.join(__dirname, 'node_modules/@fontsource-variable/archivo/files'), { maxAge: '30d' }));
app.use('/static', express.static(path.join(__dirname, 'public')));

app.use((req, res, next) => {
  res.set({
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY',
    'Referrer-Policy': 'same-origin',
    'Content-Security-Policy': "default-src 'self'; style-src 'self'; script-src 'self'; frame-ancestors 'none'",
  });
  next();
});

// ---------- constants & small helpers ----------
const PRIORITIES = { must: 'Must-do', want: 'Want', maybe: 'If time permits' };
const PRIORITY_ORDER = `CASE p.priority WHEN 'must' THEN 0 WHEN 'want' THEN 1 ELSE 2 END`;

const hash = (t) => crypto.createHash('sha256').update(t).digest('hex');
const clean = (v, max) => String(v ?? '').trim().slice(0, max);
const getSetting = (k) => db.prepare('SELECT value FROM settings WHERE key = ?').get(k)?.value;
const setSetting = (k, v) => db.prepare('INSERT INTO settings (key,value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').run(k, v);
// Express 4 ignores rejected promises from async handlers; route them to the error handler
const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);
const wantsJson = (req) => (req.get('accept') || '').includes('application/json');

function parseCookies(header = '') {
  const out = {};
  for (const part of header.split(';')) {
    const i = part.indexOf('=');
    if (i > 0) { try { out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim()); } catch { /* ignore bad cookie */ } }
  }
  return out;
}

// only same-site relative paths may be used as a post-login destination
function safeNext(n) {
  n = String(n || '');
  return /^\/(?![/\\])[^\x00-\x1f]*$/.test(n) && n.length < 300 ? n : '/';
}

function safeBack(req, fallback) {
  try {
    const u = new URL(req.get('referer') || '');
    if (u.host === req.headers.host) return u.pathname + u.search;
  } catch { /* no usable referer */ }
  return fallback;
}

const CODE_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
function newJoinCode() {
  for (;;) {
    let c = '';
    for (let i = 0; i < 8; i++) c += CODE_ALPHABET[crypto.randomInt(CODE_ALPHABET.length)];
    if (!db.prepare('SELECT 1 FROM groups WHERE join_code = ?').get(c)) return c;
  }
}

const isDate = (s) => /^\d{4}-\d{2}-\d{2}$/.test(s) && !Number.isNaN(Date.parse(s + 'T00:00:00Z'));
const todayStr = () => new Date().toISOString().slice(0, 10);

function tripStatus(g) {
  const t = todayStr(), s = g.start_date, e = g.end_date;
  if (!s && !e) return 'planning';
  if (!s) return e < t ? 'past' : 'upcoming';
  if (s > t) return 'upcoming';
  if (e && e < t) return 'past';
  return 'ongoing';
}
const STATUS_LABEL = { planning: 'Planning', upcoming: 'Upcoming', ongoing: 'Happening now', past: 'Past' };
const STATUS_RANK = { ongoing: 0, upcoming: 1, planning: 2, past: 3 };

function fmtDate(s, withYear) {
  return new Date(s + 'T00:00:00Z').toLocaleDateString('en-GB', {
    day: 'numeric', month: 'short', ...(withYear ? { year: 'numeric' } : {}), timeZone: 'UTC',
  });
}
function fmtRange(g) {
  if (!g.start_date && !g.end_date) return 'Dates not set';
  if (g.start_date && g.end_date) {
    const sameYear = g.start_date.slice(0, 4) === g.end_date.slice(0, 4);
    return `${fmtDate(g.start_date, !sameYear)} to ${fmtDate(g.end_date, true)}`;
  }
  return g.start_date ? `From ${fmtDate(g.start_date, true)}` : `Until ${fmtDate(g.end_date, true)}`;
}

app.locals.PRIORITIES = PRIORITIES;
app.locals.STATUS_LABEL = STATUS_LABEL;
app.locals.fmtRange = fmtRange;
app.locals.tripStatus = tripStatus;
app.locals.theme = (g) => 'theme-' + ((g && Number.isInteger(g.color) ? g.color : 0) % 8);
app.locals.SWATCH_NAMES = ['Red', 'Blue', 'Green', 'Purple', 'Amber', 'Teal', 'Magenta', 'Indigo'];
app.locals.initials =(name) => String(name || '?').slice(0, 2).toUpperCase();
app.locals.hue = (id) => 'av' + ((Number(id) || 0) % 6);

// ---------- sessions ----------
function startSession(res, userId) {
  const token = crypto.randomBytes(32).toString('hex');
  const exp = Date.now() + SESSION_DAYS * 864e5;
  db.prepare('INSERT INTO sessions (token,user_id,expires_at) VALUES (?,?,?)').run(hash(token), userId, exp);
  res.cookie('sid', token, { httpOnly: true, sameSite: 'lax', secure: PROD, maxAge: SESSION_DAYS * 864e5, path: '/' });
}

function safeEqual(a, b) {
  return crypto.timingSafeEqual(Buffer.from(hash(a)), Buffer.from(hash(b)));
}

// in-memory throttles for login / register / setup / join-code guessing
const MAX_ATTEMPTS = 10;            // failed attempts per IP
// Per-username cap across all IPs. Kept well above the per-IP cap so that one client cannot lock
// someone else out with a handful of requests; it only stops guessing spread over many IPs.
const USERNAME_MAX_ATTEMPTS = 100;
const INVITE_MAX_ATTEMPTS = 50;     // failed invite codes, all IPs combined (only while the stored code is short)
const ATTEMPT_WINDOW = 15 * 60e3;   // ms
const attempts = new Map();         // key -> timestamps of recent failures
function recent(key) {
  const now = Date.now();
  const rec = (attempts.get(key) || []).filter((t) => now - t < ATTEMPT_WINDOW);
  if (rec.length) attempts.set(key, rec); else attempts.delete(key);
  return rec;
}
const limited = (key, max = MAX_ATTEMPTS) => recent(key).length >= max;
const addAttempt = (key) => { const rec = recent(key); rec.push(Date.now()); attempts.set(key, rec); };
const throttled = (req) => limited('ip:' + req.ip);
const recordAttempt = (req) => addAttempt('ip:' + req.ip);
const userKey = (username) => 'user:' + username.toLowerCase();
const INVITE_KEY = 'invite';
setInterval(() => { for (const key of [...attempts.keys()]) recent(key); }, ATTEMPT_WINDOW).unref();

app.use((req, res, next) => {
  req.user = null;
  const token = parseCookies(req.headers.cookie).sid;
  if (token) {
    const s = db.prepare('SELECT user_id, expires_at FROM sessions WHERE token = ?').get(hash(token));
    if (s && s.expires_at > Date.now()) req.user = db.prepare('SELECT id, username, is_admin FROM users WHERE id = ?').get(s.user_id) || null;
  }
  next();
});

// The host the browser used. Behind the one trusted proxy (production) that is X-Forwarded-Host when
// the proxy sets it, because many proxies rewrite Host to the upstream name.
const requestHost = (req) => (PROD && String(req.headers['x-forwarded-host'] || '').split(',')[0].trim()) || req.headers.host;

// CSRF: SameSite=Lax cookie plus an Origin (or same-host Referer) check on state-changing requests
app.use((req, res, next) => {
  if (req.method !== 'POST') return next();
  const source = req.headers.origin || req.headers.referer;
  if (!source) return res.status(403).send('Bad origin');
  try { if (new URL(source).host !== requestHost(req)) return res.status(403).send('Bad origin'); }
  catch { return res.status(403).send('Bad origin'); }
  next();
});

app.use((req, res, next) => {
  res.locals.user = req.user;
  next();
});

const needsSetup = () => db.prepare('SELECT COUNT(*) AS n FROM users').get().n === 0;
const requireLogin = (req, res, next) => {
  if (needsSetup()) return res.redirect('/setup');
  if (!req.user) {
    const back = req.method === 'GET' ? '?next=' + encodeURIComponent(req.originalUrl) : '';
    return res.redirect('/login' + back);
  }
  next();
};
const requireAdmin = (req, res, next) =>
  req.user?.is_admin ? next() : res.status(403).render('error', { message: 'Only the site admin can open this page.' });

// ---------- groups: access helpers ----------
// A group is visible to its members and the site admin only; everyone else gets a 404.
function groupCtx(req, res, groupId) {
  const g = db.prepare('SELECT * FROM groups WHERE id = ?').get(Number(groupId));
  const member = g && db.prepare('SELECT 1 FROM group_members WHERE group_id = ? AND user_id = ?').get(g.id, req.user.id);
  if (!g || !(member || req.user.is_admin)) {
    res.status(404).render('error', { message: 'Group not found.' });
    return null;
  }
  return { g, isMember: !!member, isOwner: g.owner_id === req.user.id || !!req.user.is_admin };
}

function ownerCtx(req, res) {
  const ctx = groupCtx(req, res, req.params.id);
  if (!ctx) return null;
  if (!ctx.isOwner) { res.status(403).render('error', { message: 'Only the group owner can do that.' }); return null; }
  return ctx;
}

function memberCtx(req, res, groupId) {
  const ctx = groupCtx(req, res, groupId);
  if (!ctx) return null;
  if (!ctx.isMember) { res.status(403).render('error', { message: 'Join this group to do that.' }); return null; }
  return ctx;
}

function placeCtx(req, res) {
  const place = db.prepare('SELECT * FROM places WHERE id = ?').get(Number(req.params.pid));
  if (!place) { res.status(404).render('error', { message: 'Place not found.' }); return null; }
  const ctx = groupCtx(req, res, place.group_id);
  return ctx ? { ...ctx, place } : null;
}

// Same member-only rule as memberCtx, for routes addressed by place id.
function placeMemberCtx(req, res) {
  const ctx = placeCtx(req, res);
  if (!ctx) return null;
  if (!ctx.isMember) { res.status(403).render('error', { message: 'Join this group to do that.' }); return null; }
  return ctx;
}

// Drop a member and their "want" marks for places in that group.
function removeMember(groupId, userId) {
  db.transaction(() => {
    db.prepare('DELETE FROM group_members WHERE group_id = ? AND user_id = ?').run(groupId, userId);
    db.prepare('DELETE FROM wants WHERE user_id = ? AND place_id IN (SELECT id FROM places WHERE group_id = ?)').run(userId, groupId);
  });
}

const canEditPlace = (user, ctx, place) => ctx.isOwner || place.user_id === user.id;

function parseCities(raw) {
  const seen = new Set(), out = [];
  for (const c of String(raw || '').split(/[\n,]/)) {
    const name = c.trim().slice(0, 60);
    if (name && !seen.has(name.toLowerCase())) { seen.add(name.toLowerCase()); out.push(name); }
  }
  return out.slice(0, 30);
}

function groupForm(body) {
  const f = {
    name: clean(body.name, 80), country: clean(body.country, 60),
    cities: parseCities(body.cities), start_date: clean(body.start_date, 10),
    end_date: clean(body.end_date, 10), description: clean(body.description, 500),
  };
  // no swatch picked: derive a colour from the name so every group has one
  const c = parseInt(body.color, 10);
  f.color = Number.isInteger(c) && c >= 0 && c < 8 ? c : db.colorFor(f.name);
  let error = null, field = null;
  if (!f.name || !f.country) { error = 'Give the group a name and a country.'; field = ['name', 'country'].filter((k) => !f[k]); }
  else if (f.start_date && !isDate(f.start_date)) { error = 'Start date is not a valid date.'; field = 'start_date'; }
  else if (f.end_date && !isDate(f.end_date)) { error = 'End date is not a valid date.'; field = 'end_date'; }
  else if (f.start_date && f.end_date && f.end_date < f.start_date) { error = 'The end date is before the start date.'; field = 'end_date'; }
  return { f, error, field };
}

function saveCities(groupId, cities) {
  db.prepare('DELETE FROM group_cities WHERE group_id = ?').run(groupId);
  const ins = db.prepare('INSERT INTO group_cities (group_id,name,position) VALUES (?,?,?)');
  cities.forEach((c, i) => ins.run(groupId, c, i));
}

const citiesOf = (gid) => db.prepare('SELECT name FROM group_cities WHERE group_id = ? ORDER BY position').all(gid).map((r) => r.name);
const membersOf = (gid) => db.prepare(`SELECT u.id, u.username, gm.joined_at FROM group_members gm JOIN users u ON u.id = gm.user_id
  WHERE gm.group_id = ? ORDER BY gm.joined_at, u.id`).all(gid);

// ---------- setup / auth ----------
// Returns { error, field } (field = the input the message is about) or null when valid.
function validateNewUser(username, password) {
  if (!/^[A-Za-z0-9_.-]{3,30}$/.test(username)) return { error: 'Username must be 3 to 30 characters: letters, numbers, _ . -', field: 'username' };
  if (password.length < 8) return { error: 'Password must be at least 8 characters.', field: 'password' };
  return null;
}

// First-run setup. If SETUP_TOKEN is set (any environment) it must be entered on the form. Production
// without a token refuses setup. Outside production without a token, only a direct local request is
// allowed: loopback peer, loopback Host and no proxy headers, because a proxy or tunnel running on this
// machine also connects from loopback and would otherwise open setup to the internet.
const LOOPBACK = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);
const PROXY_HEADERS = ['x-forwarded-for', 'x-forwarded-host', 'x-forwarded-proto', 'x-real-ip', 'forwarded', 'cf-connecting-ip'];
const isLoopbackHost = (host) => /^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/i.test(String(host || ''));
function setupRefusal(req) {
  if (SETUP_TOKEN) return null;
  if (PROD) return 'Setup is disabled: set the SETUP_TOKEN environment variable and restart the server.';
  if (!LOOPBACK.has(req.socket.remoteAddress)) return 'Setup can only be opened from the machine the server runs on.';
  if (PROXY_HEADERS.some((h) => req.headers[h]) || !isLoopbackHost(req.headers.host)) {
    return 'Setup cannot be opened through a proxy or tunnel. Set SETUP_TOKEN and restart the server, or open http://localhost directly.';
  }
  return null;
}
const setupForm = (res, code, form, error, field) => res.status(code).render('setup', { form, needToken: !!SETUP_TOKEN, error, field });

app.get('/setup', (req, res) => {
  if (!needsSetup()) return res.redirect('/');
  const refusal = setupRefusal(req);
  if (refusal) return res.status(403).render('error', { message: refusal });
  setupForm(res, 200, {}, null);
});

app.post('/setup', wrap(async (req, res) => {
  if (!needsSetup()) return res.redirect('/');
  const refusal = setupRefusal(req);
  if (refusal) return res.status(403).render('error', { message: refusal });
  const username = clean(req.body.username, 30), password = String(req.body.password || ''), invite = clean(req.body.invite, 60);
  if (throttled(req)) return setupForm(res, 429, { username, invite }, 'Too many attempts. Try again in 15 minutes.');
  if (SETUP_TOKEN && !safeEqual(String(req.body.token || ''), SETUP_TOKEN)) {
    recordAttempt(req);
    return setupForm(res, 403, { username, invite }, 'That setup token is not right.', 'token');
  }
  const bad = validateNewUser(username, password) || (invite.length < INVITE_MIN ? { error: `The invite code must be at least ${INVITE_MIN} characters.`, field: 'invite' } : null);
  if (bad) return setupForm(res, 400, { username, invite }, bad.error, bad.field);
  const passwordHash = await bcrypt.hash(password, 11);
  // re-check after the await: another request may have finished setup meanwhile
  const userId = db.transaction(() => {
    if (!needsSetup()) return null;
    const info = db.prepare('INSERT INTO users (username, password_hash, is_admin) VALUES (?,?,1)').run(username, passwordHash);
    setSetting('invite_code', invite);
    return Number(info.lastInsertRowid);
  });
  if (userId === null) return res.redirect('/');
  startSession(res, userId);
  res.redirect('/');
}));

app.get('/login', (req, res) => {
  if (needsSetup()) return res.redirect('/setup');
  const next = safeNext(req.query.next);
  if (req.user) return res.redirect(next);
  res.render('login', { form: {}, next });
});

const DUMMY_HASH = bcrypt.hashSync('dummy-password', 11);
app.post('/login', wrap(async (req, res) => {
  const username = clean(req.body.username, 30), password = String(req.body.password || '').slice(0, 200);
  const next = safeNext(req.body.next);
  if (throttled(req) || limited(userKey(username), USERNAME_MAX_ATTEMPTS)) return res.status(429).render('login', { form: { username }, next, error: 'Too many attempts. Try again in 15 minutes.' });
  const u = db.prepare('SELECT * FROM users WHERE username = ?').get(username);
  const ok = await bcrypt.compare(password, u ? u.password_hash : DUMMY_HASH);
  if (!u || !ok) {
    recordAttempt(req);
    addAttempt(userKey(username));
    return res.status(401).render('login', { form: { username }, next, error: 'Wrong username or password.', field: ['username', 'password'] });
  }
  startSession(res, u.id);
  res.redirect(next);
}));

app.get('/register', (req, res) => {
  if (needsSetup()) return res.redirect('/setup');
  res.render('register', { form: {}, next: safeNext(req.query.next) });
});

app.post('/register', wrap(async (req, res) => {
  if (needsSetup()) return res.redirect('/setup');
  const username = clean(req.body.username, 30), password = String(req.body.password || ''), invite = String(req.body.invite || '');
  const next = safeNext(req.body.next);
  const fail = (code, error, field) => res.status(code).render('register', { form: { username }, next, error, field });
  // A code of INVITE_MIN+ characters cannot be guessed in practice, so the all-IPs failure cap only applies
  // while a short legacy code is stored. That way spreading bad guesses across IPs cannot block valid sign-ups.
  const stored = getSetting('invite_code') || '';
  const guessable = stored.length < INVITE_MIN;
  if (throttled(req) || (guessable && limited(INVITE_KEY, INVITE_MAX_ATTEMPTS))) return fail(429, 'Too many attempts. Try again in 15 minutes.');
  if (!safeEqual(invite, stored)) { recordAttempt(req); if (guessable) addAttempt(INVITE_KEY); return fail(403, 'That site invite code is not right.', 'invite'); }
  const bad = validateNewUser(username, password);
  if (bad) return fail(400, bad.error, bad.field);
  const passwordHash = await bcrypt.hash(password, 11);
  // no await between the check and the INSERT, so concurrent requests cannot both pass the check
  if (db.prepare('SELECT 1 FROM users WHERE username = ?').get(username)) return fail(400, 'That username is taken.', 'username');
  const info = db.prepare('INSERT INTO users (username, password_hash, is_admin) VALUES (?,?,0)').run(username, passwordHash);
  startSession(res, Number(info.lastInsertRowid));
  res.redirect(next);
}));

app.post('/logout', (req, res) => {
  const token = parseCookies(req.headers.cookie).sid;
  if (token) db.prepare('DELETE FROM sessions WHERE token = ?').run(hash(token));
  res.clearCookie('sid', { path: '/' });
  res.redirect('/login');
});

// ---------- home: my groups ----------
app.get('/', requireLogin, (req, res) => {
  const rows = db.prepare(`
    SELECT g.*, (SELECT COUNT(*) FROM group_members m WHERE m.group_id = g.id) AS member_count,
      (SELECT COUNT(*) FROM places p WHERE p.group_id = g.id) AS place_count
    FROM groups g JOIN group_members me ON me.group_id = g.id AND me.user_id = ?`).all(req.user.id);
  const groups = rows.map((g) => ({ ...g, status: tripStatus(g), cities: citiesOf(g.id) }))
    .sort((a, b) => STATUS_RANK[a.status] - STATUS_RANK[b.status] || (a.start_date || '9').localeCompare(b.start_date || '9'));
  res.render('home', { groups });
});

app.get('/join', requireLogin, (req, res) => {
  const code = clean(req.query.code, 20).toUpperCase().replace(/[^A-Z0-9]/g, '');
  res.redirect(code ? '/join/' + code : '/');
});

app.get('/join/:code', requireLogin, (req, res) => {
  if (throttled(req)) return res.status(429).render('error', { message: 'Too many attempts. Try again in 15 minutes.' });
  const g = db.prepare('SELECT * FROM groups WHERE join_code = ?').get(req.params.code.toUpperCase());
  if (!g) { recordAttempt(req); return res.status(404).render('error', { message: 'That join code does not match any group. Ask the owner for a fresh link.' }); }
  if (db.prepare('SELECT 1 FROM group_members WHERE group_id = ? AND user_id = ?').get(g.id, req.user.id)) return res.redirect('/groups/' + g.id);
  const owner = db.prepare('SELECT username FROM users WHERE id = ?').get(g.owner_id);
  res.render('join', { g, owner, cities: citiesOf(g.id), members: db.prepare('SELECT COUNT(*) AS n FROM group_members WHERE group_id = ?').get(g.id).n });
});

app.post('/join/:code', requireLogin, (req, res) => {
  const g = db.prepare('SELECT id FROM groups WHERE join_code = ?').get(req.params.code.toUpperCase());
  if (!g) return res.status(404).render('error', { message: 'That join code does not match any group.' });
  db.prepare('INSERT OR IGNORE INTO group_members (group_id,user_id) VALUES (?,?)').run(g.id, req.user.id);
  res.redirect('/groups/' + g.id);
});

// ---------- groups ----------
app.get('/groups/new', requireLogin, (req, res) => {
  res.render('group_form', { f: { cities: [] }, action: '/groups', title: 'New group', ctx: null });
});

app.post('/groups', requireLogin, (req, res) => {
  const { f, error, field } = groupForm(req.body);
  if (error) return res.status(400).render('group_form', { f, action: '/groups', title: 'New group', ctx: null, error, field });
  const id = db.transaction(() => {
    const gid = Number(db.prepare('INSERT INTO groups (name,country,start_date,end_date,description,owner_id,join_code,color) VALUES (?,?,?,?,?,?,?,?)')
      .run(f.name, f.country, f.start_date, f.end_date, f.description, req.user.id, newJoinCode(), f.color).lastInsertRowid);
    db.prepare('INSERT INTO group_members (group_id,user_id) VALUES (?,?)').run(gid, req.user.id);
    saveCities(gid, f.cities);
    return gid;
  });
  res.redirect('/groups/' + id);
});

app.get('/groups/:id', requireLogin, (req, res) => {
  const ctx = groupCtx(req, res, req.params.id);
  if (!ctx) return;
  const { g } = ctx;
  const filters = {
    q: clean(req.query.q, 60),
    priority: PRIORITIES[req.query.priority] ? req.query.priority : '',
    type: ['place', 'restaurant'].includes(req.query.type) ? req.query.type : '',
    status: ['want', 'visited'].includes(req.query.status) ? req.query.status : '',
    by: clean(req.query.by, 30),
  };
  const where = ['p.group_id = ?'], params = [req.user.id, g.id];
  if (filters.q) {
    const like = `%${filters.q.replace(/[%_]/g, '')}%`;
    where.push('(p.name LIKE ? OR p.notes LIKE ? OR p.address LIKE ? OR p.cuisine LIKE ?)');
    params.push(like, like, like, like);
  }
  if (filters.priority) { where.push('p.priority = ?'); params.push(filters.priority); }
  if (filters.type) { where.push('p.type = ?'); params.push(filters.type); }
  if (filters.status) { where.push('p.status = ?'); params.push(filters.status); }
  if (filters.by) { where.push('p.author_name = ?'); params.push(filters.by); }

  const places = db.prepare(`
    SELECT p.*,
      (SELECT COUNT(*) FROM wants w WHERE w.place_id = p.id) AS want_count,
      EXISTS(SELECT 1 FROM wants w WHERE w.place_id = p.id AND w.user_id = ?) AS i_want,
      (SELECT group_concat(u.username, ', ') FROM wants w JOIN users u ON u.id = w.user_id WHERE w.place_id = p.id) AS wanters
    FROM places p WHERE ${where.join(' AND ')}
    ORDER BY ${PRIORITY_ORDER}, p.created_at DESC, p.id DESC`).all(...params);

  // sections follow the owner's city order; unknown cities collect under "Other"
  const cities = citiesOf(g.id);
  const lower = new Map(cities.map((c) => [c.toLowerCase(), c]));
  const buckets = new Map(cities.map((c) => [c, []]));
  const other = [];
  for (const p of places) {
    const key = lower.get(p.city.toLowerCase());
    (key ? buckets.get(key) : other).push(p);
  }
  const sections = [...buckets].map(([name, items]) => ({ name, items }));
  if (other.length) sections.push({ name: 'Other', items: other, other: true });

  const members = membersOf(g.id);
  const total = db.prepare('SELECT COUNT(*) AS n, SUM(status = \'visited\') AS v FROM places WHERE group_id = ?').get(g.id);
  const filtering = Object.values(filters).some(Boolean);

  const chipUrl = (key, val) => {
    const q = { ...filters };
    q[key] = q[key] === val ? '' : val;
    const s = new URLSearchParams(Object.entries(q).filter(([, v]) => v)).toString();
    return `/groups/${g.id}${s ? '?' + s : ''}`;
  };

  res.render('group', {
    g, ctx, sections, members, filters, filtering, chipUrl, canEditPlace: (p) => canEditPlace(req.user, ctx, p),
    status: tripStatus(g), total: { all: total.n, visited: total.v || 0 },
    joinUrl: `${req.protocol}://${req.get('host')}/join/${g.join_code}`,
  });
});

app.get('/groups/:id/settings', requireLogin, (req, res) => {
  const ctx = ownerCtx(req, res);
  if (!ctx) return;
  res.render('group_form', {
    f: { ...ctx.g, cities: citiesOf(ctx.g.id) }, action: `/groups/${ctx.g.id}`, title: 'Group settings',
    ctx, members: membersOf(ctx.g.id), joinUrl: `${req.protocol}://${req.get('host')}/join/${ctx.g.join_code}`, msg: req.query.msg || null,
  });
});

function renderSettingsError(req, res, ctx, f, error, field) {
  res.status(400).render('group_form', {
    f: { ...f, id: ctx.g.id, join_code: ctx.g.join_code, owner_id: ctx.g.owner_id }, action: `/groups/${ctx.g.id}`, title: 'Group settings',
    ctx, members: membersOf(ctx.g.id), joinUrl: `${req.protocol}://${req.get('host')}/join/${ctx.g.join_code}`, error, field,
  });
}

app.post('/groups/:id', requireLogin, (req, res) => {
  const ctx = ownerCtx(req, res);
  if (!ctx) return;
  const { f, error, field } = groupForm(req.body);
  if (error) return renderSettingsError(req, res, ctx, f, error, field);
  db.transaction(() => {
    db.prepare('UPDATE groups SET name=?,country=?,start_date=?,end_date=?,description=?,color=? WHERE id=?')
      .run(f.name, f.country, f.start_date, f.end_date, f.description, f.color, ctx.g.id);
    saveCities(ctx.g.id, f.cities);
  });
  res.redirect(`/groups/${ctx.g.id}/settings?msg=Saved`);
});

// Move a city one step earlier or later in the route.
app.post('/groups/:id/cities/move', requireLogin, (req, res) => {
  const ctx = ownerCtx(req, res);
  if (!ctx) return;
  const cities = citiesOf(ctx.g.id);
  const i = parseInt(req.body.index, 10);
  const j = req.body.dir === 'up' ? i - 1 : i + 1;
  if (Number.isInteger(i) && i >= 0 && i < cities.length && j >= 0 && j < cities.length) {
    [cities[i], cities[j]] = [cities[j], cities[i]];
    db.transaction(() => saveCities(ctx.g.id, cities));
  }
  res.redirect(`/groups/${ctx.g.id}/settings#route-order`);
});

app.post('/groups/:id/regenerate', requireLogin, (req, res) => {
  const ctx = ownerCtx(req, res);
  if (!ctx) return;
  db.prepare('UPDATE groups SET join_code = ? WHERE id = ?').run(newJoinCode(), ctx.g.id);
  res.redirect(`/groups/${ctx.g.id}/settings?msg=New+join+link+created.+The+old+one+no+longer+works`);
});

app.post('/groups/:id/transfer', requireLogin, (req, res) => {
  const ctx = ownerCtx(req, res);
  if (!ctx) return;
  const uid = Number(req.body.user_id);
  if (!db.prepare('SELECT 1 FROM group_members WHERE group_id = ? AND user_id = ?').get(ctx.g.id, uid)) {
    return res.redirect(`/groups/${ctx.g.id}/settings?msg=Pick+a+member+of+this+group`);
  }
  db.prepare('UPDATE groups SET owner_id = ? WHERE id = ?').run(uid, ctx.g.id);
  res.redirect(req.user.is_admin || uid === req.user.id ? `/groups/${ctx.g.id}/settings?msg=Ownership+transferred` : `/groups/${ctx.g.id}`);
});

app.post('/groups/:id/members/:uid/remove', requireLogin, (req, res) => {
  const ctx = ownerCtx(req, res);
  if (!ctx) return;
  const uid = Number(req.params.uid);
  if (uid === ctx.g.owner_id) return res.redirect(`/groups/${ctx.g.id}/settings?msg=The+owner+cannot+be+removed.+Transfer+ownership+first`);
  removeMember(ctx.g.id, uid);
  res.redirect(`/groups/${ctx.g.id}/settings?msg=Member+removed`);
});

app.post('/groups/:id/leave', requireLogin, (req, res) => {
  const ctx = memberCtx(req, res, req.params.id);
  if (!ctx) return;
  if (ctx.g.owner_id === req.user.id) {
    return res.status(400).render('error', { message: 'You own this group. Transfer ownership to another member in the group settings, or delete the group.' });
  }
  removeMember(ctx.g.id, req.user.id);
  res.redirect('/');
});

app.post('/groups/:id/delete', requireLogin, (req, res) => {
  const ctx = ownerCtx(req, res);
  if (!ctx) return;
  if (clean(req.body.confirm_name, 80) !== ctx.g.name) {
    return res.redirect(`/groups/${ctx.g.id}/settings?msg=Group+not+deleted.+The+name+you+typed+did+not+match`);
  }
  db.prepare('DELETE FROM groups WHERE id = ?').run(ctx.g.id);
  res.redirect('/');
});

// ---------- places ----------
function placeForm(body) {
  const f = {
    name: clean(body.name, 120), type: body.type === 'restaurant' ? 'restaurant' : 'place',
    city: clean(body.city, 60), address: clean(body.address, 200), map_url: clean(body.map_url, 500),
    cuisine: clean(body.cuisine, 60), notes: clean(body.notes, 2000),
    priority: PRIORITIES[body.priority] ? body.priority : 'want',
    status: body.status === 'visited' ? 'visited' : 'want', rating: null,
  };
  const r = parseInt(body.rating, 10);
  if (f.status === 'visited' && r >= 1 && r <= 5) f.rating = r;
  if (f.type !== 'restaurant') f.cuisine = '';
  let error = null, field = null;
  if (!f.name || !f.city) { error = 'Name and city are required.'; field = ['name', 'city'].filter((k) => !f[k]); }
  else if (f.map_url && !/^https?:\/\//i.test(f.map_url)) { error = 'The map link must start with http:// or https://'; field = 'map_url'; }
  return { f, error, field };
}

app.get('/groups/:id/places/new', requireLogin, (req, res) => {
  const ctx = memberCtx(req, res, req.params.id);
  if (!ctx) return;
  const cities = citiesOf(ctx.g.id);
  const city = cities.includes(req.query.city) ? req.query.city : '';
  res.render('place_form', { g: ctx.g, cities, place: { type: 'place', status: 'want', priority: 'want', city }, action: `/groups/${ctx.g.id}/places`, title: 'Add a place' });
});

app.post('/groups/:id/places', requireLogin, (req, res) => {
  const ctx = memberCtx(req, res, req.params.id);
  if (!ctx) return;
  const { f, error, field } = placeForm(req.body);
  if (error) return res.status(400).render('place_form', { g: ctx.g, cities: citiesOf(ctx.g.id), place: f, action: `/groups/${ctx.g.id}/places`, title: 'Add a place', error, field });
  db.prepare(`INSERT INTO places (group_id,user_id,author_name,name,type,city,address,map_url,cuisine,notes,priority,status,rating)
              VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`)
    .run(ctx.g.id, req.user.id, req.user.username, f.name, f.type, f.city, f.address, f.map_url, f.cuisine, f.notes, f.priority, f.status, f.rating);
  res.redirect('/groups/' + ctx.g.id);
});

function editableCtx(req, res) {
  const ctx = placeCtx(req, res);
  if (!ctx) return null;
  if (!canEditPlace(req.user, ctx, ctx.place)) {
    res.status(403).render('error', { message: 'Only the person who added this place, or the group owner, can change it.' });
    return null;
  }
  return ctx;
}

app.get('/places/:pid/edit', requireLogin, (req, res) => {
  const ctx = editableCtx(req, res);
  if (!ctx) return;
  res.render('place_form', { g: ctx.g, cities: citiesOf(ctx.g.id), place: ctx.place, action: `/places/${ctx.place.id}`, title: 'Edit place' });
});

app.post('/places/:pid', requireLogin, (req, res) => {
  const ctx = editableCtx(req, res);
  if (!ctx) return;
  const { f, error, field } = placeForm(req.body);
  if (error) return res.status(400).render('place_form', { g: ctx.g, cities: citiesOf(ctx.g.id), place: { ...f, id: ctx.place.id }, action: `/places/${ctx.place.id}`, title: 'Edit place', error, field });
  db.prepare(`UPDATE places SET name=?,type=?,city=?,address=?,map_url=?,cuisine=?,notes=?,priority=?,status=?,rating=? WHERE id=?`)
    .run(f.name, f.type, f.city, f.address, f.map_url, f.cuisine, f.notes, f.priority, f.status, f.rating, ctx.place.id);
  res.redirect('/groups/' + ctx.g.id);
});

// Quick priority change from the pill; same permission as editing the place.
app.post('/places/:pid/priority', requireLogin, (req, res) => {
  const ctx = editableCtx(req, res);
  if (!ctx) return;
  const priority = PRIORITIES[req.body.priority] ? req.body.priority : null;
  if (!priority) return res.status(400).render('error', { message: 'Pick Must-do, Want or If time permits.' });
  db.prepare('UPDATE places SET priority = ? WHERE id = ?').run(priority, ctx.place.id);
  res.redirect(`/groups/${ctx.g.id}#place-${ctx.place.id}`);
});

app.post('/places/:pid/delete', requireLogin, (req, res) => {
  const ctx = editableCtx(req, res);
  if (!ctx) return;
  db.prepare('DELETE FROM places WHERE id = ?').run(ctx.place.id);
  res.redirect('/groups/' + ctx.g.id);
});

// "I want to go": per-member interest. Returns JSON for fetch(), redirects otherwise.
app.post('/places/:pid/want', requireLogin, (req, res) => {
  const ctx = placeMemberCtx(req, res);
  if (!ctx) return;
  const del = db.prepare('DELETE FROM wants WHERE user_id = ? AND place_id = ?').run(req.user.id, ctx.place.id);
  if (!del.changes) db.prepare('INSERT INTO wants (user_id,place_id) VALUES (?,?)').run(req.user.id, ctx.place.id);
  if (!wantsJson(req)) return res.redirect(safeBack(req, '/groups/' + ctx.g.id));
  const wanters = db.prepare('SELECT u.username FROM wants w JOIN users u ON u.id = w.user_id WHERE w.place_id = ? ORDER BY u.username').all(ctx.place.id).map((r) => r.username);
  res.json({ i_want: !del.changes, want_count: wanters.length, wanters: wanters.join(', ') });
});

// Visited is one shared value per place, so any member can flip it on the trip.
app.post('/places/:pid/visited', requireLogin, (req, res) => {
  const ctx = placeMemberCtx(req, res);
  if (!ctx) return;
  const next = ctx.place.status === 'visited' ? 'want' : 'visited';
  db.prepare('UPDATE places SET status = ?, rating = CASE WHEN ? = \'visited\' THEN rating ELSE NULL END WHERE id = ?').run(next, next, ctx.place.id);
  if (!wantsJson(req)) return res.redirect(safeBack(req, '/groups/' + ctx.g.id));
  res.json({ status: next });
});

// ---------- admin ----------
app.get('/admin', requireLogin, requireAdmin, (req, res) => {
  const users = db.prepare(`SELECT u.id, u.username, u.is_admin,
    (SELECT COUNT(*) FROM group_members m WHERE m.user_id = u.id) AS groups FROM users u ORDER BY u.id`).all();
  const groups = db.prepare(`SELECT g.id, g.name, g.country, o.username AS owner,
    (SELECT COUNT(*) FROM group_members m WHERE m.group_id = g.id) AS members,
    (SELECT COUNT(*) FROM places p WHERE p.group_id = g.id) AS places
    FROM groups g JOIN users o ON o.id = g.owner_id ORDER BY g.id DESC`).all();
  res.render('admin', { users, groups, invite: getSetting('invite_code'), msg: req.query.msg || null });
});

app.post('/admin/invite', requireLogin, requireAdmin, (req, res) => {
  const invite = clean(req.body.invite, 60);
  if (invite.length < INVITE_MIN) return res.redirect(`/admin?msg=Invite+code+must+be+at+least+${INVITE_MIN}+characters`);
  setSetting('invite_code', invite);
  res.redirect('/admin?msg=Site+invite+code+updated');
});

app.post('/admin/users/:id/reset', requireLogin, requireAdmin, wrap(async (req, res) => {
  const pw = String(req.body.password || '');
  if (pw.length < 8) return res.redirect('/admin?msg=Password+must+be+at+least+8+characters');
  const id = Number(req.params.id);
  db.prepare('UPDATE users SET password_hash = ? WHERE id = ?').run(await bcrypt.hash(pw, 11), id);
  db.prepare('DELETE FROM sessions WHERE user_id = ?').run(id);
  res.redirect('/admin?msg=Password+reset');
}));

app.post('/admin/users/:id/delete', requireLogin, requireAdmin, (req, res) => {
  const id = Number(req.params.id);
  if (id === req.user.id) return res.redirect('/admin?msg=You+cannot+remove+yourself');
  db.transaction(() => {
    // groups this person owned move to the admin so they are never orphaned
    const owned = db.prepare('SELECT id FROM groups WHERE owner_id = ?').all(id);
    for (const g of owned) {
      db.prepare('INSERT OR IGNORE INTO group_members (group_id,user_id) VALUES (?,?)').run(g.id, req.user.id);
      db.prepare('UPDATE groups SET owner_id = ? WHERE id = ?').run(req.user.id, g.id);
    }
    db.prepare('DELETE FROM users WHERE id = ?').run(id);
  });
  res.redirect('/admin?msg=User+removed.+Their+places+stay+and+any+groups+they+owned+moved+to+you');
});

app.use((req, res) => res.status(404).render('error', { message: 'Page not found.' }));
app.use((err, req, res, next) => {
  if (res.headersSent) return next(err);
  if (err.type === 'entity.too.large') return res.status(413).render('error', { message: 'That request was too large. Shorten your text and try again.' });
  console.error(err);
  res.status(500).render('error', { message: 'Something went wrong on our side. Try again.' });
});

db.prepare('DELETE FROM sessions WHERE expires_at < ?').run(Date.now());
setInterval(() => db.prepare('DELETE FROM sessions WHERE expires_at < ?').run(Date.now()), 6 * 3600e3).unref();

app.listen(PORT, () => console.log(`Waylist running on http://localhost:${PORT}`));
