import {
  readFileSync,
  openSync,
  writeFileSync,
  fsyncSync,
  closeSync,
  renameSync,
  unlinkSync,
  statSync,
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { randomBytes } from 'node:crypto';
import { BlockList, isIP } from 'node:net';
import { parseDocument } from 'yaml';
import bcrypt from 'bcryptjs';

const MAX_CONFIG_BYTES = 1024 * 1024;
const DANGEROUS_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const HOST_ID_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/;
const PROFILE_ID_RE = /^[a-z0-9][a-z0-9_:-]{0,63}$/;
const PHONE_NUMBER_RE = /^\+?[0-9]{3,20}$/;
const ICCID_RE = /^[0-9]{18,22}$/;
const HEX64_RE = /^[a-f0-9]{64}$/;
const BCRYPT_HASH_RE = /^\$2[aby]\$(?:0[4-9]|[12]\d|3[01])\$[./A-Za-z0-9]{53}$/;
const BCRYPT_COST = 12;
const BCRYPT_MAX_BYTES = 72;

function assertPlainObject(value, path) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`配置项 ${path} 必须是对象`);
  }
  for (const key of Object.keys(value)) {
    if (DANGEROUS_KEYS.has(key)) throw new Error(`配置项 ${path} 包含非法键名`);
  }
}

function assertAllowedKeys(obj, allowed, path) {
  assertPlainObject(obj, path);
  for (const key of Object.keys(obj)) {
    if (!allowed.includes(key)) throw new Error(`配置项 ${path} 包含未知字段: ${key}`);
  }
}

function inspectYamlNode(node) {
  if (!node || typeof node !== 'object') return;
  if (node.type === 'ALIAS') throw new Error('配置文件不支持 YAML alias');
  if (node.anchor) throw new Error('配置文件不支持 YAML anchor');
  if (Array.isArray(node.items)) {
    for (const item of node.items) {
      if (item && typeof item === 'object' && 'key' in item) {
        const keyText = String(item.key?.value ?? '');
        if (keyText === '<<') throw new Error('配置文件不支持 YAML merge key');
        if (DANGEROUS_KEYS.has(keyText)) throw new Error(`配置文件包含非法键名: ${keyText}`);
        inspectYamlNode(item.key);
        inspectYamlNode(item.value);
      } else {
        inspectYamlNode(item);
      }
    }
  }
}

function validateIceServers(list) {
  if (!Array.isArray(list)) throw new Error('配置项 telephony.iceServers 必须是数组');
  return list.map((item, index) => {
    const path = `telephony.iceServers[${index}]`;
    assertAllowedKeys(item, ['urls', 'username', 'credential'], path);
    const urls = typeof item.urls === 'string' ? [item.urls] : item.urls;
    if (!Array.isArray(urls) || urls.length === 0 || urls.some(u => typeof u !== 'string' || !/^(stuns?|turns?):/.test(u))) {
      throw new Error(`配置项 ${path}.urls 必须是有效的 STUN/TURN URI`);
    }
    const server = { urls };
    if (item.username !== undefined) {
      if (typeof item.username !== 'string' || !item.username) throw new Error(`配置项 ${path}.username 无效`);
      server.username = item.username;
    }
    if (item.credential !== undefined) {
      if (typeof item.credential !== 'string' || !item.credential) throw new Error(`配置项 ${path}.credential 无效`);
      server.credential = item.credential;
    }
    return server;
  });
}

function classifyAdminPassword(raw) {
  if (raw === null || raw === undefined || raw === '') {
    return { kind: 'empty' };
  }
  if (typeof raw !== 'string') {
    throw new Error('admin.password 必须是字符串');
  }
  if (raw.startsWith('$2')) {
    if (!BCRYPT_HASH_RE.test(raw)) {
      throw new Error('admin.password 使用了非法或不完整的 $2* bcrypt 前缀');
    }
    return { kind: 'hash', hash: raw };
  }
  if (Buffer.byteLength(raw, 'utf8') > BCRYPT_MAX_BYTES) {
    throw new Error('admin.password 明文超过 bcrypt 72 字节 UTF-8 上限');
  }
  return { kind: 'plaintext', plaintext: raw };
}

export function normalizeIp(raw) {
  if (typeof raw !== 'string') return '';
  const trimmed = raw.trim();
  if (!trimmed) return '';
  if (/^::ffff:/i.test(trimmed)) {
    const v4 = trimmed.slice(7);
    if (isIP(v4) === 4) return v4;
  }
  return isIP(trimmed) ? trimmed : '';
}

function addProxyEntryToBlockList(blockList, entry) {
  if (entry === 'loopback') {
    blockList.addSubnet('127.0.0.0', 8, 'ipv4');
    blockList.addAddress('::1', 'ipv6');
    return;
  }
  if (entry === 'private') {
    blockList.addSubnet('10.0.0.0', 8, 'ipv4');
    blockList.addSubnet('172.16.0.0', 12, 'ipv4');
    blockList.addSubnet('192.168.0.0', 16, 'ipv4');
    blockList.addSubnet('169.254.0.0', 16, 'ipv4');
    blockList.addSubnet('fc00::', 7, 'ipv6');
    blockList.addSubnet('fe80::', 10, 'ipv6');
    return;
  }
  const slashIdx = entry.indexOf('/');
  if (slashIdx !== -1) {
    const addr = normalizeIp(entry.slice(0, slashIdx));
    const prefixStr = entry.slice(slashIdx + 1);
    const family = isIP(addr);
    if (!family || !/^\d+$/.test(prefixStr)) {
      throw new Error(`配置项 server.trustedProxies 包含无效 CIDR: ${entry}`);
    }
    const prefix = Number(prefixStr);
    const maxPrefix = family === 4 ? 32 : 128;
    if (prefix < 0 || prefix > maxPrefix) {
      throw new Error(`配置项 server.trustedProxies CIDR 前缀超出范围: ${entry}`);
    }
    blockList.addSubnet(addr, prefix, family === 4 ? 'ipv4' : 'ipv6');
    return;
  }
  const addr = normalizeIp(entry);
  const family = isIP(addr);
  if (!family) {
    throw new Error(`配置项 server.trustedProxies 包含无效地址或预设: ${entry}`);
  }
  blockList.addAddress(addr, family === 4 ? 'ipv4' : 'ipv6');
}

export function compileTrustedProxies(spec = true) {
  if (spec && typeof spec === 'object' && typeof spec.matches === 'function') {
    return spec;
  }
  if (spec === false || (Array.isArray(spec) && spec.length === 0)) {
    return { mode: 'none', matches: () => false };
  }
  if (spec === undefined || spec === true) {
    const blockList = new BlockList();
    addProxyEntryToBlockList(blockList, 'loopback');
    addProxyEntryToBlockList(blockList, 'private');
    return {
      mode: 'single-local',
      matches(ip) {
        const norm = normalizeIp(ip);
        const family = isIP(norm);
        return family ? blockList.check(norm, family === 4 ? 'ipv4' : 'ipv6') : false;
      },
    };
  }
  if (!Array.isArray(spec) || spec.some(item => typeof item !== 'string' || !item.trim())) {
    throw new Error('配置项 server.trustedProxies 必须是布尔值或非空字符串数组');
  }
  const blockList = new BlockList();
  const normalizedList = spec.map(item => item.trim());
  for (const entry of normalizedList) {
    addProxyEntryToBlockList(blockList, entry);
  }
  return {
    mode: 'explicit',
    entries: normalizedList,
    matches(ip) {
      const norm = normalizeIp(ip);
      const family = isIP(norm);
      return family ? blockList.check(norm, family === 4 ? 'ipv4' : 'ipv6') : false;
    },
  };
}

function normalizeBcryptVerifyArgs(plaintext, hash) {
  if (typeof plaintext !== 'string' || typeof hash !== 'string') return null;
  if (!BCRYPT_HASH_RE.test(hash)) return null;
  if (Buffer.byteLength(plaintext, 'utf8') > BCRYPT_MAX_BYTES) return null;
  // bcryptjs supports $2a$ and $2b$; normalize valid PHP $2y$ prefix to $2a$ for verification.
  return hash.startsWith('$2y$') ? `$2a$${hash.slice(4)}` : hash;
}

export function verifyBcryptPassword(plaintext, hash) {
  const normalized = normalizeBcryptVerifyArgs(plaintext, hash);
  return normalized ? bcrypt.compareSync(plaintext, normalized) : false;
}

export async function verifyBcryptPasswordAsync(plaintext, hash) {
  const normalized = normalizeBcryptVerifyArgs(plaintext, hash);
  return normalized ? bcrypt.compare(plaintext, normalized) : false;
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function withFileLock(targetPath, fn, { timeoutMs = 15000, staleMs = 30000 } = {}) {
  const lockPath = `${targetPath}.lock`;
  const deadline = Date.now() + timeoutMs;
  let fd = null;

  while (fd === null) {
    try {
      fd = openSync(lockPath, 'wx', 0o600);
      writeFileSync(fd, JSON.stringify({ pid: process.pid, at: Date.now() }), 'utf8');
      fsyncSync(fd);
      closeSync(fd);
    } catch (err) {
      if (err?.code !== 'EEXIST') {
        throw new Error(`无法获取配置文件锁: ${err.code || 'IO_ERROR'}`);
      }
      // Check stale lock
      try {
        const content = readFileSync(lockPath, 'utf8');
        const info = JSON.parse(content);
        const age = Date.now() - (Number(info.at) || 0);
        if ((info.pid && !isPidAlive(info.pid)) || age > staleMs) {
          try { unlinkSync(lockPath); } catch {}
          continue;
        }
      } catch {
        try {
          const st = statSync(lockPath);
          if (Date.now() - st.mtimeMs > staleMs) {
            try { unlinkSync(lockPath); } catch {}
            continue;
          }
        } catch {}
      }
      if (Date.now() >= deadline) {
        throw new Error('等待配置文件锁超时');
      }
      sleepSync(25);
    }
  }

  try {
    return fn();
  } finally {
    try {
      unlinkSync(lockPath);
    } catch {}
  }
}

function atomicWriteYaml(targetPath, content, renameFn = renameSync) {
  const dir = dirname(targetPath);
  const tmpPath = join(dir, `.config-${process.pid}-${randomBytes(8).toString('hex')}.tmp`);
  let fd = null;
  try {
    fd = openSync(tmpPath, 'wx', 0o600);
    writeFileSync(fd, content, 'utf8');
    fsyncSync(fd);
    closeSync(fd);
    fd = null;
    renameFn(tmpPath, targetPath);
  } catch (err) {
    if (fd !== null) {
      try { closeSync(fd); } catch {}
    }
    try { unlinkSync(tmpPath); } catch {}
    throw new Error(`配置文件原子写回失败: ${err.code || err.message}`);
  }
}

function parseAndValidateDocument(absolutePath, projectRoot) {
  const raw = readFileSync(absolutePath, 'utf8');
  if (Buffer.byteLength(raw, 'utf8') > MAX_CONFIG_BYTES) {
    throw new Error('配置文件超过 1 MiB 限制');
  }
  const doc = parseDocument(raw, {
    strict: true,
    uniqueKeys: true,
    merge: false,
    version: '1.2',
  });
  if (doc.errors.length > 0) {
    throw new Error(`配置 YAML 解析失败: ${doc.errors[0].message}`);
  }
  inspectYamlNode(doc.contents);
  const data = doc.toJS({ maxAliasCount: 0 });
  assertAllowedKeys(data, ['version', 'server', 'admin', 'auth', 'telephony', 'hosts'], 'root');
  if (data.version !== 1) throw new Error('配置 version 必须为 1');

  assertAllowedKeys(data.server, ['host', 'port', 'trustedProxies'], 'server');
  const host = typeof data.server.host === 'string' && data.server.host.trim() ? data.server.host.trim() : '0.0.0.0';
  const port = data.server.port;
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('server.port 必须为 1–65535 整数');
  const rawTrustedProxies = data.server.trustedProxies === undefined ? true : data.server.trustedProxies;
  const compiledProxies = compileTrustedProxies(rawTrustedProxies);
  const trustedProxies =
    compiledProxies.mode === 'none'
      ? false
      : compiledProxies.mode === 'single-local'
        ? true
        : compiledProxies.entries;

  assertAllowedKeys(data.admin, ['username', 'password'], 'admin');
  if (typeof data.admin.username !== 'string' || !data.admin.username.trim() || data.admin.username.length > 64) {
    throw new Error('admin.username 必须为 1–64 字符');
  }
  const adminUsername = data.admin.username.trim();
  const passwordInfo = classifyAdminPassword(data.admin.password);

  assertAllowedKeys(data.auth, ['apiToken'], 'auth');
  if (typeof data.auth.apiToken !== 'string' || data.auth.apiToken.length < 32 || /\s/.test(data.auth.apiToken)) {
    throw new Error('auth.apiToken 长度至少 32 字符且不能含空白');
  }

  assertAllowedKeys(
    data.telephony,
    ['stateDbPath', 'requestTimeoutMs', 'maxAudioSeconds', 'offlineNoticeDelayMs', 'iceServers'],
    'telephony'
  );
  if (typeof data.telephony.stateDbPath !== 'string' || !data.telephony.stateDbPath.trim()) {
    throw new Error('telephony.stateDbPath 不能为空');
  }
  const requestTimeoutMs = data.telephony.requestTimeoutMs ?? 15000;
  const maxAudioSeconds = data.telephony.maxAudioSeconds ?? 3600;
  const offlineNoticeDelayMs = data.telephony.offlineNoticeDelayMs ?? 30000;
  if (!Number.isInteger(requestTimeoutMs) || requestTimeoutMs < 1000 || requestTimeoutMs > 120000) {
    throw new Error('telephony.requestTimeoutMs 需为 1000–120000');
  }
  if (!Number.isInteger(maxAudioSeconds) || maxAudioSeconds < 60 || maxAudioSeconds > 86400) {
    throw new Error('telephony.maxAudioSeconds 需为 60–86400');
  }
  if (!Number.isInteger(offlineNoticeDelayMs) || offlineNoticeDelayMs < 1000 || offlineNoticeDelayMs > 600000) {
    throw new Error('telephony.offlineNoticeDelayMs 需为 1000–600000');
  }
  const iceServers = validateIceServers(data.telephony.iceServers ?? []);

  if (!Array.isArray(data.hosts) || data.hosts.length === 0) {
    throw new Error('hosts 必须是非空数组');
  }
  const seenIds = new Set();
  const seenTokens = new Set();
  const hosts = data.hosts.map((entry, index) => {
    const path = `hosts[${index}]`;
    assertAllowedKeys(entry, ['id', 'name', 'token', 'profiles'], path);
    if (typeof entry.id !== 'string' || !HOST_ID_RE.test(entry.id)) {
      throw new Error(`${path}.id 格式无效（需为小写字母数字与 -/_，1–32 字符）`);
    }
    if (seenIds.has(entry.id)) throw new Error(`重复的 host id: ${entry.id}`);
    seenIds.add(entry.id);
    if (typeof entry.name !== 'string' || !entry.name.trim() || entry.name.length > 64) {
      throw new Error(`${path}.name 无效`);
    }
    if (typeof entry.token !== 'string' || !HEX64_RE.test(entry.token)) {
      throw new Error(`${path}.token 必须是 64 位小写十六进制`);
    }
    if (seenTokens.has(entry.token)) throw new Error(`${path}.token 与其他线路重复`);
    seenTokens.add(entry.token);

    const profiles = [];
    if (entry.profiles !== undefined) {
      if (!Array.isArray(entry.profiles)) throw new Error(`${path}.profiles 必须是数组`);
      const seenProfileIds = new Set();
      entry.profiles.forEach((p, pIdx) => {
        const pPath = `${path}.profiles[${pIdx}]`;
        assertAllowedKeys(p, ['id', 'label', 'phoneNumber', 'iccid', 'slot', 'switchTarget'], pPath);
        if (typeof p.id !== 'string' || !PROFILE_ID_RE.test(p.id)) {
          throw new Error(`${pPath}.id 格式无效`);
        }
        if (seenProfileIds.has(p.id)) throw new Error(`${path} 中存在重复的 profile id: ${p.id}`);
        seenProfileIds.add(p.id);
        const label = p.label === undefined ? '' : String(p.label).trim();
        if (label.length > 64) throw new Error(`${pPath}.label 长度不能超过 64`);
        const phoneNumber = p.phoneNumber === undefined || p.phoneNumber === null ? '' : String(p.phoneNumber).trim();
        if (phoneNumber && !PHONE_NUMBER_RE.test(phoneNumber)) {
          throw new Error(`${pPath}.phoneNumber 格式无效`);
        }
        const iccid = p.iccid === undefined || p.iccid === null ? '' : String(p.iccid).trim();
        if (iccid && !ICCID_RE.test(iccid)) {
          throw new Error(`${pPath}.iccid 必须是 18–22 位数字`);
        }
        let slot = null;
        if (p.slot !== undefined && p.slot !== null) {
          if (!Number.isInteger(p.slot) || p.slot < 0 || p.slot > 1) {
            throw new Error(`${pPath}.slot 必须为 0 或 1`);
          }
          slot = p.slot;
        }
        const switchTarget = p.switchTarget === undefined || p.switchTarget === null ? '' : String(p.switchTarget).trim();
        if (switchTarget.length > 64) throw new Error(`${pPath}.switchTarget 长度不能超过 64`);
        profiles.push({ id: p.id, label, phoneNumber, iccid, slot, switchTarget });
      });
    }

    return { id: entry.id, name: entry.name.trim(), token: entry.token, profiles };
  });

  return {
    doc,
    passwordInfo,
    config: {
      version: 1,
      configPath: absolutePath,
      server: { host, port, trustedProxies },
      admin: {
        username: adminUsername,
        passwordHash: passwordInfo.kind === 'hash' ? passwordInfo.hash : null,
        configured: passwordInfo.kind === 'hash',
      },
      auth: { apiToken: data.auth.apiToken },
      telephony: {
        stateDbPath: resolve(projectRoot, data.telephony.stateDbPath),
        requestTimeoutMs,
        maxAudioSeconds,
        offlineNoticeDelayMs,
        iceServers,
      },
      hosts,
    },
  };
}

export function loadConfig(configPath, projectRoot = process.cwd(), { renameFn = renameSync, bcryptCost = BCRYPT_COST } = {}) {
  const absolutePath = resolve(projectRoot, configPath);
  const initial = parseAndValidateDocument(absolutePath, projectRoot);
  if (initial.passwordInfo.kind !== 'plaintext') {
    return initial.config;
  }

  // Plaintext admin.password detected: acquire cross-process lock, re-read & validate,
  // upgrade once to bcrypt hash via AST edit, and atomically replace target file.
  return withFileLock(absolutePath, () => {
    const latest = parseAndValidateDocument(absolutePath, projectRoot);
    if (latest.passwordInfo.kind !== 'plaintext') {
      return latest.config;
    }
    const hash = bcrypt.hashSync(latest.passwordInfo.plaintext, bcryptCost);
    latest.doc.setIn(['admin', 'password'], hash);
    atomicWriteYaml(absolutePath, String(latest.doc), renameFn);
    return {
      ...latest.config,
      admin: {
        username: latest.config.admin.username,
        passwordHash: hash,
        configured: true,
      },
    };
  });
}
