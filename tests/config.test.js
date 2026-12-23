import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadConfig } from '../server/config.js';

function withTempDir(fn) {
  const dir = mkdtempSync(join(tmpdir(), 'phonelink-cfg-'));
  try {
    return fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const VALID_YAML = `
version: 1
server:
  host: 127.0.0.1
  port: 8080
admin:
  username: admin
  password: ""
auth:
  apiToken: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
telephony:
  stateDbPath: .data/test.db
  requestTimeoutMs: 10000
  maxAudioSeconds: 1800
  offlineNoticeDelayMs: 5000
  iceServers:
    - urls: ["stun:stun.cloudflare.com:3478"]
hosts:
  - id: demo
    name: Demo Phone
    token: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
`;

test('loadConfig loads valid YAML with empty admin.password and resolves relative stateDbPath', () => {
  withTempDir(dir => {
    writeFileSync(join(dir, 'config.yaml'), VALID_YAML);
    const cfg = loadConfig('config.yaml', dir);
    assert.equal(cfg.server.port, 8080);
    assert.equal(cfg.admin.username, 'admin');
    assert.equal(cfg.admin.configured, false);
    assert.equal(cfg.admin.passwordHash, null);
    assert.equal(cfg.telephony.stateDbPath, join(dir, '.data/test.db'));
    assert.equal(cfg.hosts.length, 1);
    assert.equal(cfg.hosts[0].id, 'demo');
  });
});

test('loadConfig rejects unknown keys without modifying original file', () => {
  withTempDir(dir => {
    const file = join(dir, 'config.yaml');
    const content = VALID_YAML + '\nextraKey: 1\n';
    writeFileSync(file, content);
    assert.throws(() => loadConfig('config.yaml', dir), /未知字段/);
    assert.equal(readFileSync(file, 'utf8'), content);
  });
});

test('loadConfig rejects YAML aliases', () => {
  withTempDir(dir => {
    const withAlias = `
version: 1
server: &srv
  host: 127.0.0.1
  port: 8080
admin:
  username: admin
  password: ""
auth:
  apiToken: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
telephony:
  stateDbPath: .data/test.db
  iceServers: []
hosts:
  - id: demo
    name: Demo
    token: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
`;
    writeFileSync(join(dir, 'config.yaml'), withAlias);
    assert.throws(() => loadConfig('config.yaml', dir), /anchor|alias/i);
  });
});

test('loadConfig rejects duplicate host ids or duplicate host tokens', () => {
  withTempDir(dir => {
    const dupToken =
      VALID_YAML +
      `
  - id: line-2
    name: Phone 2
    token: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
`;
    writeFileSync(join(dir, 'config.yaml'), dupToken);
    assert.throws(() => loadConfig('config.yaml', dir), /重复/);
  });
});

test('loadConfig validates optional server.trustedProxies (boolean or IP/CIDR/preset list)', () => {
  withTempDir(dir => {
    writeFileSync(join(dir, 'config.yaml'), VALID_YAML);
    const defaultCfg = loadConfig('config.yaml', dir);
    assert.equal(defaultCfg.server.trustedProxies, true);

    const disabledYaml = VALID_YAML.replace('  port: 8080', '  port: 8080\n  trustedProxies: false');
    writeFileSync(join(dir, 'config.yaml'), disabledYaml);
    assert.equal(loadConfig('config.yaml', dir).server.trustedProxies, false);

    const listYaml = VALID_YAML.replace(
      '  port: 8080',
      '  port: 8080\n  trustedProxies:\n    - loopback\n    - 172.20.0.0/16\n    - 2001:db8::/32'
    );
    writeFileSync(join(dir, 'config.yaml'), listYaml);
    assert.deepEqual(loadConfig('config.yaml', dir).server.trustedProxies, [
      'loopback',
      '172.20.0.0/16',
      '2001:db8::/32',
    ]);

    for (const bad of ['123', '["999.0.0.1"]', '["10.0.0.0/33"]', '["not-a-cidr"]']) {
      const badYaml = VALID_YAML.replace('  port: 8080', `  port: 8080\n  trustedProxies: ${bad}`);
      writeFileSync(join(dir, 'config.yaml'), badYaml);
      assert.throws(() => loadConfig('config.yaml', dir), /trustedProxies/);
    }
  });
});
