import { randomBytes, timingSafeEqual } from 'node:crypto';
import { compileTrustedProxies, normalizeIp, verifyBcryptPasswordAsync } from './config.js';

export const SESSION_COOKIE_NAME = 'phonelink_session';
export const SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000; // 7 days
export const PERSISTENT_SESSION_TTL_MS = 365 * 24 * 60 * 60 * 1000; // 365 days

const RATE_WINDOW_MS = 15 * 60 * 1000;
const RATE_MAX_FAILURES = 10;
const DEFAULT_MAX_TRACKED_IPS = 4096;
const DEFAULT_GLOBAL_WINDOW_MS = 10 * 1000;
const DEFAULT_GLOBAL_MAX_FAILURES = 30;
const MAX_CONCURRENT_HASH_CHECKS = 2;

function safeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const bufA = Buffer.from(a);
  const bufB = Buffer.from(b);
  return bufA.length === bufB.length && timingSafeEqual(bufA, bufB);
}

export function parseCookies(cookieHeader) {
  const result = Object.create(null);
  if (typeof cookieHeader !== 'string' || !cookieHeader) return result;
  for (const part of cookieHeader.split(';')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    const key = part.slice(0, idx).trim();
    const val = part.slice(idx + 1).trim();
    if (!key) continue;
    try {
      result[key] = decodeURIComponent(val);
    } catch {
      // Malformed percent-encoding: ignore this cookie.
    }
  }
  return result;
}

export function isSecureRequest(req, trustedProxies = true) {
  if (req.socket?.encrypted) return true;
  const policy = compileTrustedProxies(trustedProxies);
  const peerIp = normalizeIp(req.socket?.remoteAddress);
  if (!peerIp || !policy.matches(peerIp)) return false;
  const proto = String(req.headers['x-forwarded-proto'] || '').split(',').at(-1).trim().toLowerCase();
  return proto === 'https';
}

export function buildSessionCookie(value, { maxAgeSeconds, secure }) {
  const parts = [
    `${SESSION_COOKIE_NAME}=${encodeURIComponent(value)}`,
    'Path=/',
    'HttpOnly',
    'SameSite=Lax',
    `Max-Age=${Math.max(0, Math.floor(maxAgeSeconds))}`,
  ];
  if (secure) parts.push('Secure');
  return parts.join('; ');
}

export function clientIp(req, trustedProxies = true) {
  const policy = compileTrustedProxies(trustedProxies);
  const peerIp = normalizeIp(req.socket?.remoteAddress);
  if (!peerIp) {
    return String(req.socket?.remoteAddress || '').trim() || 'unknown';
  }
  if (!policy.matches(peerIp)) {
    return peerIp;
  }
  const xffIps = String(req.headers['x-forwarded-for'] || '')
    .split(',')
    .map(part => normalizeIp(part))
    .filter(Boolean);
  if (xffIps.length > 0) {
    if (policy.mode === 'explicit') {
      for (let i = xffIps.length - 1; i >= 0; i--) {
        if (!policy.matches(xffIps[i])) return xffIps[i];
      }
      return xffIps[0];
    }
    return xffIps.at(-1);
  }
  const real = normalizeIp(req.headers['x-real-ip']);
  return real || peerIp;
}

function createConcurrencyGate(limit) {
  let active = 0;
  const waiters = [];
  return async fn => {
    if (active >= limit) {
      await new Promise(resolve => waiters.push(resolve));
    }
    active++;
    try {
      return await fn();
    } finally {
      active--;
      const next = waiters.shift();
      if (next) next();
    }
  };
}

export function createAuthManager(
  config,
  store,
  {
    sessionTtlMs = SESSION_TTL_MS,
    maxTrackedIps = DEFAULT_MAX_TRACKED_IPS,
    globalWindowMs = DEFAULT_GLOBAL_WINDOW_MS,
    globalMaxFailures = DEFAULT_GLOBAL_MAX_FAILURES,
  } = {}
) {
  const proxyPolicy = compileTrustedProxies(config.server?.trustedProxies ?? true);
  const runHashCheck = createConcurrencyGate(MAX_CONCURRENT_HASH_CHECKS);
  const failures = new Map(); // ip -> timestamp[] (insertion order = LRU)
  let globalFailures = [];
  const pendingByIp = new Map();
  let pendingTotal = 0;

  function pruneFailures(ip, now) {
    const list = failures.get(ip);
    if (!list) return [];
    const active = list.filter(ts => now - ts < RATE_WINDOW_MS);
    failures.delete(ip);
    if (active.length > 0) failures.set(ip, active);
    return active;
  }

  function recordFailure(ip, activeList, now) {
    activeList.push(now);
    failures.delete(ip);
    if (failures.size >= maxTrackedIps) {
      for (const [trackedIp, timestamps] of failures) {
        if (!timestamps.length || now - timestamps[timestamps.length - 1] >= RATE_WINDOW_MS) {
          failures.delete(trackedIp);
        }
      }
      while (failures.size >= maxTrackedIps) {
        const oldestKey = failures.keys().next().value;
        if (oldestKey === undefined) break;
        failures.delete(oldestKey);
      }
    }
    failures.set(ip, activeList);
    globalFailures.push(now);
  }

  return {
    isConfigured() {
      return Boolean(config.admin.configured && config.admin.passwordHash);
    },

    verifyBearer(req) {
      const auth = req.headers.authorization || '';
      if (!auth.startsWith('Bearer ')) return false;
      const token = auth.slice(7).trim();
      return Boolean(this.verifyClientToken(token));
    },

    verifyApiToken(token) {
      return safeEqual(token, config.auth.apiToken);
    },

    verifyClientToken(token) {
      if (typeof token !== 'string' || !token) return null;
      if (safeEqual(token, config.auth.apiToken)) {
        return { kind: 'bearer', username: null, sessionId: null };
      }
      const session = store.getSession(token);
      if (session) {
        return { kind: 'session', username: session.username, sessionId: session.id };
      }
      return null;
    },

    getSessionFromRequest(req) {
      const cookies = parseCookies(req.headers.cookie);
      const sid = cookies[SESSION_COOKIE_NAME];
      if (!sid) return null;
      return store.getSession(sid);
    },

    authorizeRequest(req) {
      const authHeader = req.headers.authorization || '';
      if (authHeader.startsWith('Bearer ')) {
        const verified = this.verifyClientToken(authHeader.slice(7).trim());
        if (verified) return { ok: true, ...verified };
      }
      const session = this.getSessionFromRequest(req);
      if (session) return { ok: true, kind: 'session', username: session.username, sessionId: session.id };
      return { ok: false };
    },

    async login(req, { username, password, persistent = false }) {
      if (!this.isConfigured()) {
        return {
          ok: false,
          status: 503,
          error: '管理员密码未配置，请在 config.yaml 填写 admin.password 并重启服务',
        };
      }
      const ip = clientIp(req, proxyPolicy);
      const now = Date.now();
      const recent = pruneFailures(ip, now);
      if (recent.length >= RATE_MAX_FAILURES) {
        const retryAfter = Math.ceil((RATE_WINDOW_MS - (now - recent[0])) / 1000);
        return {
          ok: false,
          status: 429,
          retryAfter,
          error: `登录失败次数过多，请 ${Math.max(1, Math.ceil(retryAfter / 60))} 分钟后再试`,
        };
      }
      globalFailures = globalFailures.filter(ts => now - ts < globalWindowMs);
      const pending = pendingByIp.get(ip) ?? 0;
      if (recent.length + pending >= RATE_MAX_FAILURES || globalFailures.length + pendingTotal >= globalMaxFailures) {
        // A pending check may succeed and free its slot before the window expires.
        const retryAfter = globalFailures.length >= globalMaxFailures
          ? Math.ceil((globalWindowMs - (now - globalFailures[0])) / 1000)
          : 1;
        return {
          ok: false,
          status: 429,
          retryAfter,
          error: `登录请求过于频繁，请 ${retryAfter} 秒后再试`,
        };
      }
      if (typeof username !== 'string' || typeof password !== 'string' || !username || !password) {
        recordFailure(ip, recent, now);
        return { ok: false, status: 400, error: '请输入用户名和密码' };
      }
      if (Buffer.byteLength(password, 'utf8') > 72) {
        recordFailure(ip, recent, now);
        return { ok: false, status: 401, error: '用户名或密码错误' };
      }
      const userOk = safeEqual(username.trim(), config.admin.username);
      // Reserve both slots before queuing for bcrypt, even if the queue outlives a window.
      pendingByIp.set(ip, pending + 1);
      pendingTotal++;
      let passOk;
      try {
        passOk = await runHashCheck(() => verifyBcryptPasswordAsync(password, config.admin.passwordHash));
      } finally {
        pendingTotal--;
        const remaining = pendingByIp.get(ip) - 1;
        if (remaining) pendingByIp.set(ip, remaining);
        else pendingByIp.delete(ip);
      }
      if (!userOk || !passOk) {
        const failedAt = Date.now();
        const latestRecent = pruneFailures(ip, failedAt);
        recordFailure(ip, latestRecent, failedAt);
        return { ok: false, status: 401, error: '用户名或密码错误' };
      }
      failures.delete(ip);
      const ttlMs = persistent ? PERSISTENT_SESSION_TTL_MS : sessionTtlMs;
      const sessionId = randomBytes(32).toString('hex');
      store.createSession(sessionId, config.admin.username, ttlMs);
      return {
        ok: true,
        username: config.admin.username,
        token: persistent ? sessionId : undefined,
        expiresAt: Date.now() + ttlMs,
        cookie: buildSessionCookie(sessionId, {
          maxAgeSeconds: ttlMs / 1000,
          secure: isSecureRequest(req, proxyPolicy),
        }),
      };
    },

    logout(req) {
      const cookies = parseCookies(req.headers.cookie);
      let sid = cookies[SESSION_COOKIE_NAME];
      if (!sid) {
        const authHeader = req.headers.authorization || '';
        if (authHeader.startsWith('Bearer ')) {
          const verified = this.verifyClientToken(authHeader.slice(7).trim());
          if (verified?.sessionId) sid = verified.sessionId;
        }
      }
      if (sid) store.deleteSession(sid);
      return {
        sessionId: sid ?? null,
        cookie: buildSessionCookie('', {
          maxAgeSeconds: 0,
          secure: isSecureRequest(req, proxyPolicy),
        }),
      };
    },
  };
}
