import test from 'node:test';
import assert from 'node:assert/strict';
import { connect } from 'node:net';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import bcrypt from 'bcryptjs';
import { createApp } from '../server/index.js';
import { clientIp, createAuthManager, isSecureRequest, parseCookies } from '../server/auth.js';
import { verifyBcryptPasswordAsync } from '../server/config.js';

async function withApp(fn, { serverOverrides = {} } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'phonelink-hardening-'));
  const app = createApp(
    {
      server: { host: '127.0.0.1', port: 0, trustedProxies: true, ...serverOverrides },
      admin: { username: 'admin', passwordHash: bcrypt.hashSync('synthetic-pass', 4), configured: true },
      auth: { apiToken: 'a'.repeat(64) },
      telephony: {
        stateDbPath: join(dir, 'state.db'),
        requestTimeoutMs: 1000,
        maxAudioSeconds: 60,
        offlineNoticeDelayMs: 1000,
        iceServers: [],
      },
      hosts: [{ id: 'demo', name: 'Demo', token: 'b'.repeat(64), profiles: [] }],
    },
    { enableWebRtc: false }
  );
  await app.start();
  try {
    await fn(app.server.address().port);
  } finally {
    await app.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

// Raw socket: WebSocket/fetch clients refuse to send these malformed requests.
function rawUpgrade(port, { path = '/ws/client', host = '127.0.0.1', headers = [], frame } = {}) {
  return new Promise((resolve, reject) => {
    const socket = connect(port, '127.0.0.1');
    let response = '';
    const timer = setTimeout(() => socket.destroy(), 1000);
    socket.on('connect', () => {
      socket.write(
        [
          `GET ${path} HTTP/1.1`,
          `Host: ${host}`,
          'Connection: Upgrade',
          'Upgrade: websocket',
          'Sec-WebSocket-Version: 13',
          'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==',
          ...headers,
          '',
          '',
        ].join('\r\n')
      );
    });
    socket.on('data', chunk => {
      const first = !response;
      response += chunk.toString('latin1');
      if (first && frame) socket.write(frame);
      else if (first) socket.end();
    });
    socket.on('error', err => {
      if (err.code !== 'ECONNRESET') reject(err);
    });
    socket.on('close', () => {
      clearTimeout(timer);
      resolve(response);
    });
  });
}

async function assertHealthy(port) {
  const res = await fetch(`http://127.0.0.1:${port}/health`);
  assert.equal(res.status, 200);
}

test('malformed cookie encoding is treated as unauthenticated instead of crashing the process', async () => {
  assert.equal(parseCookies('phonelink_session=%; theme=dark').theme, 'dark');
  assert.equal(parseCookies('phonelink_session=%').phonelink_session, undefined);
  await withApp(async port => {
    const response = await rawUpgrade(port, { headers: ['Cookie: phonelink_session=%'] });
    assert.match(response, /^HTTP\/1\.1 101 /);
    await assertHealthy(port);
    const res = await fetch(`http://127.0.0.1:${port}/api/hosts`, { headers: { Cookie: 'phonelink_session=%' } });
    assert.equal(res.status, 401);
  });
});

test('WebSocket upgrade with malformed Host is rejected without crashing the process', async () => {
  await withApp(async port => {
    assert.equal(await rawUpgrade(port, { host: 'a b' }), '');
    await assertHealthy(port);
  });
});

test('protocol errors on client and host WebSockets do not crash the process', async () => {
  await withApp(async port => {
    // Unmasked client frame: invalid per RFC 6455, surfaces as an 'error' event in ws.
    const frame = Buffer.from([0x81, 0x01, 0x61]);
    for (const path of ['/ws/client', '/ws/host']) {
      assert.match(await rawUpgrade(port, { path, frame }), /^HTTP\/1\.1 101 /);
      await assertHealthy(port);
    }
  });
});

test('login rate limit cannot be bypassed by prepending X-Forwarded-For entries', async () => {
  assert.equal(
    clientIp({ headers: { 'x-forwarded-for': '203.0.113.9' }, socket: { remoteAddress: '127.0.0.1' } }),
    '203.0.113.9'
  );
  assert.equal(
    clientIp({ headers: { 'x-forwarded-for': '1.2.3.4, 203.0.113.9' }, socket: { remoteAddress: '127.0.0.1' } }),
    '203.0.113.9'
  );
  await withApp(async port => {
    const login = i =>
      fetch(`http://127.0.0.1:${port}/api/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': `198.51.100.${i}, 203.0.113.9` },
        body: JSON.stringify({ username: 'admin', password: 'bad' }),
      });
    for (let i = 0; i < 10; i++) assert.equal((await login(i)).status, 401);
    assert.equal((await login(10)).status, 429);
  });
});

test('untrusted direct peers cannot spoof X-Forwarded-For, X-Real-IP, or X-Forwarded-Proto', async () => {
  const publicPeerReq = {
    headers: {
      'x-forwarded-for': '1.2.3.4',
      'x-real-ip': '5.6.7.8',
      'x-forwarded-proto': 'https',
    },
    socket: { remoteAddress: '::ffff:198.51.100.42' },
  };
  assert.equal(clientIp(publicPeerReq, true), '198.51.100.42');
  assert.equal(isSecureRequest(publicPeerReq, true), false);

  // Default single-hop local proxy mode does not peel L4 private gateway appended by Nginx
  assert.equal(
    clientIp(
      {
        headers: { 'x-forwarded-for': '8.8.8.8, 172.20.0.1' },
        socket: { remoteAddress: '172.20.0.3' },
      },
      true
    ),
    '172.20.0.1'
  );

  // Explicit multi-hop CIDR list peels trusted proxies right-to-left and stops at real client IP
  const explicitTrusted = ['172.20.0.0/16', '203.0.113.0/24'];
  assert.equal(
    clientIp(
      {
        headers: { 'x-forwarded-for': '1.1.1.1, 198.51.100.77, 203.0.113.5' },
        socket: { remoteAddress: '172.20.0.3' },
      },
      explicitTrusted
    ),
    '198.51.100.77'
  );

  // When trustedProxies is false, even loopback forwarded headers are ignored
  await withApp(
    async port => {
      for (let i = 0; i < 10; i++) {
        const res = await fetch(`http://127.0.0.1:${port}/api/auth/login`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': `203.0.113.${i}` },
          body: JSON.stringify({ username: 'admin', password: 'bad' }),
        });
        assert.equal(res.status, 401);
      }
      const blocked = await fetch(`http://127.0.0.1:${port}/api/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': '203.0.113.250' },
        body: JSON.stringify({ username: 'admin', password: 'bad' }),
      });
      assert.equal(blocked.status, 429);
    },
    { serverOverrides: { trustedProxies: false } }
  );
});

test('scheme-relative double-slash WebSocket upgrade URLs are rejected', async () => {
  await withApp(async port => {
    assert.equal(await rawUpgrade(port, { path: '//evil.example/ws/client' }), '');
    assert.equal(await rawUpgrade(port, { path: '//[invalid' }), '');
    await assertHealthy(port);
  });
});

test('async login verification caps tracked IP map size and throttles distributed brute force', async () => {
  const hash = bcrypt.hashSync('correct-horse', 4);
  assert.equal(await verifyBcryptPasswordAsync('correct-horse', hash), true);
  assert.equal(await verifyBcryptPasswordAsync('wrong-horse', hash), false);

  const fakeStore = {
    sessions: new Map(),
    createSession(id, username, ttlMs) {
      this.sessions.set(id, { id, username, expiresAt: Date.now() + ttlMs });
    },
    getSession(id) {
      return this.sessions.get(id) ?? null;
    },
    deleteSession(id) {
      this.sessions.delete(id);
    },
  };
  const cfg = {
    server: { trustedProxies: true },
    admin: { username: 'admin', passwordHash: hash, configured: true },
    auth: { apiToken: 'a'.repeat(64) },
  };

  // 1. Bounded IP failure map (maxTrackedIps = 3) evicts oldest LRU entry while keeping active ones
  const boundedAuth = createAuthManager(cfg, fakeStore, {
    maxTrackedIps: 3,
    globalMaxFailures: 1000,
  });
  const reqFrom = ip => ({ headers: { 'x-forwarded-for': ip }, socket: { remoteAddress: '127.0.0.1' } });
  for (let i = 0; i < 9; i++) {
    assert.equal((await boundedAuth.login(reqFrom('198.51.100.1'), { username: '', password: '' })).status, 400);
  }
  for (const ip of ['198.51.100.2', '198.51.100.3', '198.51.100.4']) {
    assert.equal((await boundedAuth.login(reqFrom(ip), { username: '', password: '' })).status, 400);
  }
  // 198.51.100.4 is still tracked: 9 more failures reach 10 -> next attempt is 429
  for (let i = 0; i < 9; i++) {
    assert.equal((await boundedAuth.login(reqFrom('198.51.100.4'), { username: '', password: '' })).status, 400);
  }
  assert.equal((await boundedAuth.login(reqFrom('198.51.100.4'), { username: '', password: '' })).status, 429);
  // 198.51.100.1 was evicted when capacity (3) was exceeded, so its next failure starts fresh (400, not 429)
  assert.equal((await boundedAuth.login(reqFrom('198.51.100.1'), { username: '', password: '' })).status, 400);

  // 2. Global short-window failure gate blocks distributed proxy-pool brute force
  const globalAuth = createAuthManager(cfg, fakeStore, {
    globalWindowMs: 5000,
    globalMaxFailures: 4,
  });
  for (let i = 0; i < 4; i++) {
    const res = await globalAuth.login(
      { headers: { 'x-forwarded-for': `203.0.113.${i}` }, socket: { remoteAddress: '127.0.0.1' } },
      { username: 'admin', password: 'wrong' }
    );
    assert.equal(res.status, 401);
  }
  const throttled = await globalAuth.login(
    { headers: { 'x-forwarded-for': '203.0.113.99' }, socket: { remoteAddress: '127.0.0.1' } },
    { username: 'admin', password: 'wrong' }
  );
  assert.equal(throttled.status, 429);
  assert.ok(throttled.retryAfter >= 1 && throttled.retryAfter <= 5);

  // Queued and running checks share the same limits. A success must release its slot.
  const concurrent = createAuthManager(cfg, fakeStore, { globalMaxFailures: 12 });
  const login = (ip, password = 'wrong') => concurrent.login(reqFrom(ip), { username: 'admin', password });
  assert.ok((await login('198.51.100.1', 'correct-horse')).ok);
  const burst = await Promise.all([
    ...Array.from({ length: 11 }, () => login('198.51.100.1')),
    login('198.51.100.2'), login('198.51.100.3'), login('198.51.100.4'),
  ]);
  assert.deepEqual(burst.map(r => r.status), [...Array(10).fill(401), 429, 401, 401, 429]);
  assert.ok(burst[10].retryAfter > 0 && burst[13].retryAfter > 0);
});
