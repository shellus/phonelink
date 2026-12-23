import test from 'node:test';
import assert from 'node:assert/strict';
import { connect } from 'node:net';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import bcrypt from 'bcryptjs';
import { createApp } from '../server/index.js';
import { clientIp, parseCookies } from '../server/auth.js';

async function withApp(fn) {
  const dir = mkdtempSync(join(tmpdir(), 'phonelink-hardening-'));
  const app = createApp(
    {
      server: { host: '127.0.0.1', port: 0 },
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
  assert.equal(clientIp({ headers: { 'x-forwarded-for': '203.0.113.9' } }), '203.0.113.9');
  assert.equal(clientIp({ headers: { 'x-forwarded-for': '1.2.3.4, 203.0.113.9' } }), '203.0.113.9');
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
