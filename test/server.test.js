// Spawns the real server on a free port with a throwaway DATA_DIR and drives it over HTTP.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { DatabaseSync } = require('node:sqlite');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');

const SERVER = path.join(__dirname, '..', 'server.js');
const INVITE = 'correct-horse-battery';
const PASSWORD = 'password123';

const freePort = () => new Promise((resolve, reject) => {
  const s = net.createServer().unref().on('error', reject);
  s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); });
});

async function startServer(env = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'waylist-test-'));
  const port = await freePort();
  const proc = spawn(process.execPath, [SERVER], {
    env: { ...process.env, NODE_ENV: '', SETUP_TOKEN: '', ...env, DATA_DIR: dir, PORT: String(port) },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let log = '';
  proc.stdout.on('data', (d) => { log += d; });
  proc.stderr.on('data', (d) => { log += d; });
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('server did not start:\n' + log)), 10000);
    proc.on('exit', () => { clearTimeout(timer); reject(new Error('server exited early:\n' + log)); });
    const poll = setInterval(() => {
      if (log.includes('running on')) { clearInterval(poll); clearTimeout(timer); resolve(); }
    }, 50);
  });
  const base = `http://127.0.0.1:${port}`;
  return {
    base, dir, alive: () => proc.exitCode === null, log: () => log,
    async stop() {
      proc.kill();
      await new Promise((r) => (proc.exitCode === null ? proc.once('exit', r) : r()));
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

// POST a form. Same-origin Origin header by default; pass headers to override or add.
const post = (base, url, form, headers = { Origin: base }) => fetch(base + url, {
  method: 'POST', redirect: 'manual', headers, body: new URLSearchParams(form),
});
const sid = (res) => /sid=([^;]+)/.exec(res.headers.get('set-cookie') || '')?.[1];
const setup = (srv, extra = {}) => post(srv.base, '/setup', { username: 'admin', password: PASSWORD, invite: INVITE, ...extra });

// run fn against a fresh server, always stopping it afterwards
async function withServer(env, fn) {
  const srv = await startServer(env);
  try { await fn(srv); } finally { await srv.stop(); }
}

test('concurrent duplicate /register does not crash the server', () => withServer({}, async (srv) => {
  assert.equal((await setup(srv)).status, 302);
  const form = { username: 'dupe', password: PASSWORD, invite: INVITE };
  const results = await Promise.all([post(srv.base, '/register', form), post(srv.base, '/register', form)]);
  const bodies = await Promise.all(results.map((r) => r.text()));
  assert.ok(srv.alive(), 'server process must still be running:\n' + srv.log());
  assert.deepEqual(results.map((r) => r.status).sort(), [302, 400]);
  assert.match(bodies[results.findIndex((r) => r.status === 400)], /That username is taken\./);
  assert.equal((await fetch(srv.base + '/login')).status, 200);
}));

test('concurrent /setup creates exactly one admin', () => withServer({}, async (srv) => {
  const results = await Promise.all(['alice', 'bobby'].map((username) => setup(srv, { username })));
  assert.ok(srv.alive(), srv.log());
  assert.equal(results.filter((r) => sid(r)).length, 1, 'only one request may start a session');
  const logins = await Promise.all(['alice', 'bobby'].map((username) => post(srv.base, '/login', { username, password: PASSWORD })));
  assert.deepEqual(logins.map((r) => r.status).sort(), [302, 401]);
}));

test('setup outside production: loopback works, other addresses are refused', () => withServer({}, async (srv) => {
  const lan = Object.values(os.networkInterfaces()).flat().find((i) => i.family === 'IPv4' && !i.internal);
  if (lan) {
    const base = srv.base.replace('127.0.0.1', lan.address);
    assert.equal((await fetch(base + '/setup')).status, 403);
    assert.equal((await post(base, '/setup', { username: 'admin', password: PASSWORD, invite: INVITE })).status, 403);
  }
  assert.equal((await fetch(srv.base + '/setup')).status, 200);
  assert.ok(sid(await setup(srv)));
}));

test('setup in production needs SETUP_TOKEN', async () => {
  await withServer({ NODE_ENV: 'production' }, async (srv) => {
    assert.equal((await fetch(srv.base + '/setup')).status, 403);
    assert.equal((await setup(srv, { token: '' })).status, 403);
    assert.equal((await setup(srv, { token: 'anything' })).status, 403);
  });
  await withServer({ NODE_ENV: 'production', SETUP_TOKEN: 'launch-token-1' }, async (srv) => {
    const page = await fetch(srv.base + '/setup');
    assert.equal(page.status, 200);
    assert.match(await page.text(), /name="token"/);
    assert.equal((await setup(srv, { token: 'wrong' })).status, 403);
    assert.equal((await setup(srv)).status, 403, 'missing token');
    const ok = await setup(srv, { token: 'launch-token-1' });
    assert.equal(ok.status, 302);
    assert.ok(sid(ok));
  });
});

test('setup is throttled', () => withServer({ NODE_ENV: 'production', SETUP_TOKEN: 'launch-token-1' }, async (srv) => {
  for (let i = 0; i < 10; i++) assert.equal((await setup(srv, { token: 'guess' + i })).status, 403);
  assert.equal((await setup(srv, { token: 'launch-token-1' })).status, 429);
}));

test('POST without Origin or Referer is rejected; same-origin POST works', () => withServer({}, async (srv) => {
  assert.equal((await setup(srv)).status, 302);
  const creds = { username: 'admin', password: PASSWORD };
  assert.equal((await post(srv.base, '/login', creds, {})).status, 403, 'no Origin, no Referer');
  assert.equal((await post(srv.base, '/login', creds, { Origin: 'http://evil.example' })).status, 403, 'foreign Origin');
  assert.equal((await post(srv.base, '/login', creds, { Origin: 'null' })).status, 403, 'opaque Origin');
  assert.equal((await post(srv.base, '/login', creds, { Referer: 'http://evil.example/x' })).status, 403, 'foreign Referer');
  assert.equal((await post(srv.base, '/login', creds, { Origin: srv.base })).status, 302, 'same Origin');
  assert.equal((await post(srv.base, '/login', creds, { Referer: srv.base + '/login' })).status, 302, 'same-host Referer');
}));

test('invite codes need 12+ characters when set; shorter stored codes still work', () => withServer({}, async (srv) => {
  const short = await setup(srv, { invite: 'elevenchars' });
  assert.equal(short.status, 400);
  assert.match(await short.text(), /at least 12 characters/);
  const ok = await setup(srv);
  assert.equal(ok.status, 302);
  const cookie = { Origin: srv.base, Cookie: 'sid=' + sid(ok) };

  const tooShort = await post(srv.base, '/admin/invite', { invite: 'elevenchars' }, cookie);
  assert.match(tooShort.headers.get('location'), /at\+least\+12/);
  const updated = await post(srv.base, '/admin/invite', { invite: 'twelve-chars' }, cookie);
  assert.match(updated.headers.get('location'), /updated/);

  // a code stored by an older version (4 chars) must keep working for sign-up
  const db = new DatabaseSync(path.join(srv.dir, 'app.db'));
  db.prepare("UPDATE settings SET value = 'abcd' WHERE key = 'invite_code'").run();
  db.close();
  const reg = await post(srv.base, '/register', { username: 'friend', password: PASSWORD, invite: 'abcd' });
  assert.equal(reg.status, 302);
  assert.ok(sid(reg));
}));

test('failed logins are throttled per username across IPs', () => withServer({ NODE_ENV: 'production', SETUP_TOKEN: 't' }, async (srv) => {
  assert.equal((await setup(srv, { token: 't' })).status, 302);
  const attempt = (n, password) => post(srv.base, '/login', { username: 'Admin', password },
    { Origin: srv.base, 'X-Forwarded-For': '10.1.0.' + n });
  for (let i = 1; i <= 10; i++) assert.equal((await attempt(i, 'wrong-password')).status, 401);
  assert.equal((await attempt(11, PASSWORD)).status, 429, 'fresh IP, right password, still locked');
  assert.equal((await post(srv.base, '/login', { username: 'someone-else', password: 'x' },
    { Origin: srv.base, 'X-Forwarded-For': '10.1.0.12' })).status, 401, 'other usernames unaffected');
}));

test('failed invite codes are throttled globally across IPs', () => withServer({ NODE_ENV: 'production', SETUP_TOKEN: 't' }, async (srv) => {
  assert.equal((await setup(srv, { token: 't' })).status, 302);
  const register = (n, invite) => post(srv.base, '/register', { username: 'guest' + n, password: PASSWORD, invite },
    { Origin: srv.base, 'X-Forwarded-For': '10.2.0.' + n });
  for (let i = 1; i <= 50; i++) assert.equal((await register(i, 'wrong')).status, 403);
  assert.equal((await register(51, INVITE)).status, 429);
}));

test('smoke: setup, register, login, create group, add place', () => withServer({}, async (srv) => {
  const admin = await setup(srv);
  assert.equal(admin.status, 302);
  const reg = await post(srv.base, '/register', { username: 'friend', password: PASSWORD, invite: INVITE });
  assert.equal(reg.status, 302);
  const login = await post(srv.base, '/login', { username: 'friend', password: PASSWORD });
  assert.equal(login.status, 302);
  const headers = { Origin: srv.base, Cookie: 'sid=' + sid(login) };
  const group = await post(srv.base, '/groups', { name: 'Japan 2027', country: 'Japan', cities: 'Tokyo, Kyoto' }, headers);
  assert.equal(group.status, 302);
  const groupUrl = group.headers.get('location');
  assert.match(groupUrl, /^\/groups\/\d+/);
  const place = await post(srv.base, groupUrl.replace(/\/?$/, '/places'), { name: 'Senso-ji', city: 'Tokyo', priority: 'must' }, headers);
  assert.equal(place.status, 302);
  const page = await fetch(srv.base + groupUrl, { headers: { Cookie: headers.Cookie } });
  assert.match(await page.text(), /Senso-ji/);
}));
