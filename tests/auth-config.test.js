import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawn } from 'node:child_process';
import bcrypt from 'bcryptjs';
import WebSocket from 'ws';
import { loadConfig, verifyBcryptPassword } from '../server/config.js';
import { createApp } from '../server/index.js';
import { createStore } from '../server/store.js';

function withTempDir(fn) {
  const dir = mkdtempSync(join(tmpdir(), 'phonelink-auth-'));
  try {
    return fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function makeYaml(passwordYamlValue, extraComment = '# keep-this-comment') {
  return `${extraComment}
version: 1
server:
  host: 127.0.0.1
  port: 8080
admin:
  # admin comment
  username: admin
  password: ${passwordYamlValue}
auth:
  apiToken: "${'a'.repeat(64)}"
telephony:
  stateDbPath: .data/test.db
  iceServers: []
hosts:
  - id: demo
    name: Demo Phone
    token: "${'b'.repeat(64)}"
`;
}

test('Unicode plaintext upgrades to bcrypt hash, preserves comments/order, and verifies', () => {
  withTempDir(dir => {
    const file = join(dir, 'config.yaml');
    const secret = '密码🔥Test-2026!';
    writeFileSync(file, makeYaml(JSON.stringify(secret)));

    const cfg = loadConfig('config.yaml', dir, { bcryptCost: 4 });
    assert.equal(cfg.admin.configured, true);
    assert.match(cfg.admin.passwordHash, /^\$2[ab]\$04\$/);
    assert.equal(verifyBcryptPassword(secret, cfg.admin.passwordHash), true);
    assert.equal(verifyBcryptPassword('wrong', cfg.admin.passwordHash), false);

    const written = readFileSync(file, 'utf8');
    assert.ok(written.includes('# keep-this-comment'), 'top comment preserved');
    assert.ok(written.includes('# admin comment'), 'nested comment preserved');
    assert.ok(!written.includes(secret), 'plaintext removed from config file');
    assert.ok(written.indexOf('server:') < written.indexOf('admin:') && written.indexOf('admin:') < written.indexOf('auth:'));

    // Second load must NOT re-hash
    const cfg2 = loadConfig('config.yaml', dir, { bcryptCost: 4 });
    assert.equal(cfg2.admin.passwordHash, cfg.admin.passwordHash);
  });
});

test('supports all three valid bcrypt prefixes ($2a$, $2b$, $2y$) without re-hashing', () => {
  const baseHash = bcrypt.hashSync('synthetic-pass-1', 4);
  const body = baseHash.slice(4);
  for (const prefix of ['$2a$', '$2b$', '$2y$']) {
    const hash = `${prefix}${body}`;
    withTempDir(dir => {
      const file = join(dir, 'config.yaml');
      const original = makeYaml(JSON.stringify(hash));
      writeFileSync(file, original);
      const cfg = loadConfig('config.yaml', dir);
      assert.equal(cfg.admin.passwordHash, hash);
      assert.equal(readFileSync(file, 'utf8'), original, 'valid hash must not rewrite file');
      assert.equal(verifyBcryptPassword('synthetic-pass-1', cfg.admin.passwordHash), true);
    });
  }
});

test('rejects invalid $2* prefixes without falling back or leaking value', () => {
  for (const bad of ['$2x$12$invalidhashvalue', '$2b$12$short', '$2z$12$' + 'a'.repeat(53)]) {
    withTempDir(dir => {
      const file = join(dir, 'config.yaml');
      const original = makeYaml(JSON.stringify(bad));
      writeFileSync(file, original);
      let caught = null;
      try {
        loadConfig('config.yaml', dir);
      } catch (err) {
        caught = err;
      }
      assert.ok(caught, `expected error for ${bad}`);
      assert.match(caught.message, /\$2\*/);
      assert.ok(!caught.message.includes(bad), 'error message must not leak configured value');
      assert.equal(readFileSync(file, 'utf8'), original);
    });
  }
});

test('enforces 72-byte UTF-8 boundary on both config load and login verification', () => {
  const exact72 = 'a'.repeat(69) + '中'; // 69 + 3 = 72 bytes
  const over73 = 'a'.repeat(70) + '中'; // 70 + 3 = 73 bytes
  assert.equal(Buffer.byteLength(exact72, 'utf8'), 72);
  assert.equal(Buffer.byteLength(over73, 'utf8'), 73);

  withTempDir(dir => {
    writeFileSync(join(dir, 'config.yaml'), makeYaml(JSON.stringify(exact72)));
    const cfg = loadConfig('config.yaml', dir, { bcryptCost: 4 });
    assert.equal(verifyBcryptPassword(exact72, cfg.admin.passwordHash), true);
    assert.equal(verifyBcryptPassword(over73, cfg.admin.passwordHash), false);
  });

  withTempDir(dir => {
    const file = join(dir, 'config.yaml');
    const original = makeYaml(JSON.stringify(over73));
    writeFileSync(file, original);
    let caught = null;
    try {
      loadConfig('config.yaml', dir);
    } catch (err) {
      caught = err;
    }
    assert.ok(caught);
    assert.match(caught.message, /72 字节/);
    assert.ok(!caught.message.includes(over73), 'error message must not leak plaintext');
    assert.equal(readFileSync(file, 'utf8'), original);
  });
});

test('atomic rename failure preserves original file and leaves no temp/lock residue', () => {
  withTempDir(dir => {
    const file = join(dir, 'config.yaml');
    const original = makeYaml(JSON.stringify('temp-secret-123'));
    writeFileSync(file, original);
    assert.throws(
      () =>
        loadConfig('config.yaml', dir, {
          bcryptCost: 4,
          renameFn() {
            throw new Error('simulated EIO');
          },
        }),
      /原子写回失败/
    );
    assert.equal(readFileSync(file, 'utf8'), original);
    assert.deepEqual(readdirSync(dir), ['config.yaml']);
  });
});

test('concurrent first load upgrades plaintext only once and returns identical hash', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'phonelink-conc-'));
  try {
    writeFileSync(join(dir, 'config.yaml'), makeYaml(JSON.stringify('concurrent-pass-42')));
    const configJs = resolve('server/config.js');
    const runChild = () =>
      new Promise((resolveChild, rejectChild) => {
        const child = spawn(
          process.execPath,
          [
            '--input-type=module',
            '-e',
            `import { loadConfig } from ${JSON.stringify(configJs)}; const c = loadConfig('config.yaml', ${JSON.stringify(dir)}, { bcryptCost: 6 }); console.log(c.admin.passwordHash);`,
          ],
          { stdio: ['ignore', 'pipe', 'pipe'] }
        );
        let out = '';
        let err = '';
        child.stdout.on('data', d => (out += d));
        child.stderr.on('data', d => (err += d));
        child.on('exit', code => (code === 0 ? resolveChild(out.trim()) : rejectChild(new Error(err || `exit ${code}`))));
      });

    const hashes = await Promise.all([runChild(), runChild(), runChild()]);
    assert.equal(new Set(hashes).size, 1, 'all concurrent loaders must observe the single upgraded hash');
    assert.match(hashes[0], /^\$2[ab]\$06\$/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('end-to-end web session login, HttpOnly/Secure cookie, WS cookie auth, logout, expiry, and rate limit', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'phonelink-e2e-'));
  try {
    const file = join(dir, 'config.yaml');
    writeFileSync(file, makeYaml(JSON.stringify('e2e-synthetic-pass')));
    const config = loadConfig('config.yaml', dir, { bcryptCost: 4 });
    config.server.port = 0;
    const app = createApp(config, { enableWebRtc: false, sessionTtlMs: 2000 });
    await app.start();
    const port = app.server.address().port;
    const base = `http://127.0.0.1:${port}`;

    try {
      // 1. /api/auth/me before login
      const me0 = await (await fetch(`${base}/api/auth/me`)).json();
      assert.deepEqual(me0, { ok: true, authenticated: false, configured: true, username: null });

      // 2. Wrong password -> 401
      const badLogin = await fetch(`${base}/api/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: 'admin', password: 'wrong' }),
      });
      assert.equal(badLogin.status, 401);

      // 3. Valid login under X-Forwarded-Proto: https -> sets HttpOnly, SameSite=Lax, Secure cookie
      const okLogin = await fetch(`${base}/api/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Forwarded-Proto': 'https' },
        body: JSON.stringify({ username: 'admin', password: 'e2e-synthetic-pass' }),
      });
      assert.equal(okLogin.status, 200);
      const setCookie = okLogin.headers.get('set-cookie') || '';
      assert.match(setCookie, /phonelink_session=[a-f0-9]{64}/);
      assert.match(setCookie, /HttpOnly/i);
      assert.match(setCookie, /SameSite=Lax/i);
      assert.match(setCookie, /Secure/i);
      const cookiePair = setCookie.split(';')[0];

      // 4. Cookie authorizes /api/hosts
      const hostsRes = await fetch(`${base}/api/hosts`, { headers: { Cookie: cookiePair } });
      assert.equal(hostsRes.status, 200);

      // 5. Cookie auto-authenticates /ws/client without sending token frame
      const ws = new WebSocket(`ws://127.0.0.1:${port}/ws/client`, { headers: { Cookie: cookiePair } });
      const ready = await new Promise((resolveWs, rejectWs) => {
        const timer = setTimeout(() => rejectWs(new Error('WS ready timeout')), 3000);
        ws.on('message', raw => {
          const msg = JSON.parse(raw.toString());
          if (msg.t === 'ready') {
            clearTimeout(timer);
            resolveWs(msg);
          }
        });
      });
      assert.equal(ready.hosts.length, 1);

      // 6. Logout revokes session & closes WS
      const wsClosed = new Promise(r => ws.once('close', code => r(code)));
      const logoutRes = await fetch(`${base}/api/auth/logout`, { method: 'POST', headers: { Cookie: cookiePair } });
      assert.equal(logoutRes.status, 200);
      assert.equal(await wsClosed, 4003);

      // 7. Old cookie is rejected with 401
      const afterLogout = await fetch(`${base}/api/hosts`, { headers: { Cookie: cookiePair } });
      assert.equal(afterLogout.status, 401);

      // 8. Machine Bearer token still works independently
      const bearerRes = await fetch(`${base}/api/hosts`, {
        headers: { Authorization: `Bearer ${config.auth.apiToken}` },
      });
      assert.equal(bearerRes.status, 200);

      // 9. Rate limit triggers 429 after 10 failures from same IP
      for (let i = 0; i < 10; i++) {
        const r = await fetch(`${base}/api/auth/login`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': '203.0.113.9' },
          body: JSON.stringify({ username: 'admin', password: 'bad' }),
        });
        assert.equal(r.status, 401);
      }
      const limited = await fetch(`${base}/api/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': '203.0.113.9' },
        body: JSON.stringify({ username: 'admin', password: 'e2e-synthetic-pass' }),
      });
      assert.equal(limited.status, 429);
      assert.ok(Number(limited.headers.get('retry-after')) > 0);
    } finally {
      await app.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('sessions survive upgrades and restarts but not an admin password change', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'phonelink-rotate-'));
  try {
    const setPassword = value => writeFileSync(join(dir, 'config.yaml'), makeYaml(JSON.stringify(value)));
    const load = () => loadConfig('config.yaml', dir, { bcryptCost: 4 });
    const statusAfterStart = async () => {
      const config = load();
      config.server.port = 0;
      const app = createApp(config, { enableWebRtc: false });
      await app.start();
      try {
        const url = `http://127.0.0.1:${app.server.address().port}/api/hosts`;
        return (await fetch(url, { headers: { Cookie: 'phonelink_session=legacy' } })).status;
      } finally {
        await app.close();
      }
    };

    setPassword('original');
    const store = createStore(load().telephony.stateDbPath);
    store.createSession('legacy', 'admin', 60000);
    store.close();
    assert.equal(await statusAfterStart(), 200, 'first start after upgrading an existing database');
    assert.equal(await statusAfterStart(), 200, 'restart with the same password');

    setPassword('replacement');
    assert.equal(await statusAfterStart(), 401, 'restart with a new password');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('unconfigured admin.password returns 503 on login while keeping Bearer API working', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'phonelink-empty-'));
  try {
    writeFileSync(join(dir, 'config.yaml'), makeYaml('""'));
    const config = loadConfig('config.yaml', dir);
    config.server.port = 0;
    const app = createApp(config, { enableWebRtc: false });
    await app.start();
    const port = app.server.address().port;
    const base = `http://127.0.0.1:${port}`;
    try {
      const me = await (await fetch(`${base}/api/auth/me`)).json();
      assert.equal(me.configured, false);
      const loginRes = await fetch(`${base}/api/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: 'admin', password: 'any' }),
      });
      assert.equal(loginRes.status, 503);
      const body = await loginRes.json();
      assert.match(body.error, /未配置/);
      const bearerRes = await fetch(`${base}/api/hosts`, {
        headers: { Authorization: `Bearer ${config.auth.apiToken}` },
      });
      assert.equal(bearerRes.status, 200);
    } finally {
      await app.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('persistent login issues long-lived token accepted by HTTP Bearer and WS auth, and revokes on logout', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'phonelink-persist-'));
  try {
    writeFileSync(join(dir, 'config.yaml'), makeYaml('"persist-synthetic-pass"'));
    const config = loadConfig('config.yaml', dir);
    config.server.port = 0;
    const app = createApp(config, { enableWebRtc: false });
    await app.start();
    const port = app.server.address().port;
    const base = `http://127.0.0.1:${port}`;
    try {
      const loginRes = await fetch(`${base}/api/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: 'admin', password: 'persist-synthetic-pass', persistent: true }),
      });
      assert.equal(loginRes.status, 200);
      const loginBody = await loginRes.json();
      assert.equal(typeof loginBody.token, 'string');
      assert.equal(loginBody.token.length, 64);
      assert.ok(loginBody.expiresAt > Date.now() + 300 * 24 * 60 * 60 * 1000);

      // Works as HTTP Bearer token
      const hostsRes = await fetch(`${base}/api/hosts`, {
        headers: { Authorization: `Bearer ${loginBody.token}` },
      });
      assert.equal(hostsRes.status, 200);

      // Works as /ws/client first-frame auth token
      const ws = new WebSocket(`ws://127.0.0.1:${port}/ws/client`);
      const ready = await new Promise((resolveWs, rejectWs) => {
        const timer = setTimeout(() => rejectWs(new Error('WS ready timeout')), 3000);
        ws.on('open', () => ws.send(JSON.stringify({ t: 'auth', token: loginBody.token })));
        ws.on('message', raw => {
          const msg = JSON.parse(raw.toString());
          if (msg.t === 'ready') {
            clearTimeout(timer);
            resolveWs(msg);
          }
        });
      });
      assert.equal(ready.hosts.length, 1);

      // Logout via Bearer token revokes session and closes WS
      const wsClosed = new Promise(r => ws.once('close', code => r(code)));
      const logoutRes = await fetch(`${base}/api/auth/logout`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${loginBody.token}` },
      });
      assert.equal(logoutRes.status, 200);
      assert.equal(await wsClosed, 4003);

      // Revoked token is rejected
      const after = await fetch(`${base}/api/hosts`, {
        headers: { Authorization: `Bearer ${loginBody.token}` },
      });
      assert.equal(after.status, 401);
    } finally {
      await app.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
