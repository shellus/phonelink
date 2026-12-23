import { randomBytes, timingSafeEqual } from 'node:crypto';
import { verifyBcryptPassword } from './config.js';

export const SESSION_COOKIE_NAME = 'phonelink_session';
export const SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000; // 7 days
export const PERSISTENT_SESSION_TTL_MS = 365 * 24 * 60 * 60 * 1000; // 365 days

const RATE_WINDOW_MS = 15 * 60 * 1000;
const RATE_MAX_FAILURES = 10;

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

export function isSecureRequest(req) {
  const proto = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim().toLowerCase();
  return proto === 'https' || Boolean(req.socket?.encrypted);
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

export function clientIp(req) {
  // Only the last entry is written by the nearest proxy; earlier ones are client-controlled.
  const xff = String(req.headers['x-forwarded-for'] || '').split(',').at(-1).trim();
  const real = String(req.headers['x-real-ip'] || '').trim();
  return xff || real || req.socket?.remoteAddress || 'unknown';
}

export function createAuthManager(config, store, { sessionTtlMs = SESSION_TTL_MS } = {}) {
  const failures = new Map(); // ip -> timestamp[]

  function pruneFailures(ip, now) {
    const list = failures.get(ip);
    if (!list) return [];
    const active = list.filter(ts => now - ts < RATE_WINDOW_MS);
    if (active.length === 0) failures.delete(ip);
    else failures.set(ip, active);
    return active;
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

    login(req, { username, password, persistent = false }) {
      if (!this.isConfigured()) {
        return {
          ok: false,
          status: 503,
          error: '管理员密码未配置，请在 config.yaml 填写 admin.password 并重启服务',
        };
      }
      const ip = clientIp(req);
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
      if (typeof username !== 'string' || typeof password !== 'string' || !username || !password) {
        recent.push(now);
        failures.set(ip, recent);
        return { ok: false, status: 400, error: '请输入用户名和密码' };
      }
      if (Buffer.byteLength(password, 'utf8') > 72) {
        recent.push(now);
        failures.set(ip, recent);
        return { ok: false, status: 401, error: '用户名或密码错误' };
      }
      const userOk = safeEqual(username.trim(), config.admin.username);
      const passOk = verifyBcryptPassword(password, config.admin.passwordHash);
      if (!userOk || !passOk) {
        recent.push(now);
        failures.set(ip, recent);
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
          secure: isSecureRequest(req),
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
          secure: isSecureRequest(req),
        }),
      };
    },
  };
}
