// Telephone business data is never a command, argv, environment value or shell input.
export const SIDE_EFFECTS = new Set(['send', 'dial', 'answer', 'hangup']);
const HOST_ID_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/;
export const PROFILE_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9_:-]{0,63}$/;
export const ICCID_RE = /^[0-9A-Fa-f]{18,22}$/;

export function sameIccid(a, b) {
  return Boolean(a && b) && String(a).trim().toUpperCase() === String(b).trim().toUpperCase();
}

const isObject = v => v && typeof v === 'object' && !Array.isArray(v);

function assertFields(value, allowed) {
  if (!isObject(value) || Object.keys(value).some(k => !allowed.includes(k))) {
    throw new Error('不接受未知字段');
  }
}

function assertInteger(value, name, min, max) {
  if (value !== undefined && (!Number.isSafeInteger(value) || value < min || value > max)) {
    throw new Error(`${name} 超出范围`);
  }
}

export function validateHostId(hostId) {
  if (typeof hostId !== 'string' || !HOST_ID_RE.test(hostId)) {
    throw new Error('hostId 格式无效');
  }
  return hostId;
}

export function validateProfileId(profileId) {
  if (typeof profileId !== 'string' || !PROFILE_ID_RE.test(profileId)) {
    throw new Error('profileId 格式无效');
  }
  return profileId;
}

export function validateRequest(raw, websocket = false) {
  assertFields(raw, websocket ? ['t', 'id', 'hostId', 'op', 'args'] : ['id', 'op', 'args']);
  if (websocket && raw.t !== 'request') throw new Error('消息类型无效');
  if (websocket) validateHostId(raw.hostId);
  if (typeof raw.id !== 'string' || !/^[a-zA-Z0-9-]{1,100}$/.test(raw.id)) {
    throw new Error('id 格式无效');
  }
  const allowed = {
    status: [],
    history: ['limit', 'beforeId', 'afterId'],
    send: ['number', 'body', 'subscriptionId', 'profileId'],
    dial: ['number', 'subscriptionId', 'profileId'],
    answer: [],
    hangup: [],
  };
  if (typeof raw.op !== 'string' || !Object.hasOwn(allowed, raw.op)) {
    throw new Error('未知电话操作');
  }
  assertFields(raw.args, allowed[raw.op]);
  const args = raw.args;
  if (['send', 'dial'].includes(raw.op)) {
    if (typeof args.number !== 'string' || !/^\+?[0-9]{3,20}$/.test(args.number)) {
      throw new Error('号码需为 3–20 位数字，可带前导 +');
    }
    assertInteger(args.subscriptionId, 'subscriptionId', 1, 2147483647);
    if (args.profileId !== undefined && args.profileId !== null && args.profileId !== '') {
      validateProfileId(args.profileId);
    }
  }
  if (raw.op === 'send') {
    if (
      typeof args.body !== 'string' ||
      !args.body.trim() ||
      args.body.length > 2000 ||
      /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/.test(args.body) ||
      /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/u.test(args.body)
    ) {
      throw new Error('短信需为 1–2000 字符，不能含无效字符');
    }
  }
  if (raw.op === 'history') {
    assertInteger(args.limit, 'limit', 1, 100);
    assertInteger(args.beforeId, 'beforeId', 1, Number.MAX_SAFE_INTEGER);
    assertInteger(args.afterId, 'afterId', 0, Number.MAX_SAFE_INTEGER);
    if (args.beforeId !== undefined && args.afterId !== undefined) {
      throw new Error('beforeId 与 afterId 不能同时使用');
    }
  }
  return {
    id: raw.id,
    ...(websocket ? { hostId: raw.hostId } : {}),
    op: raw.op,
    args: { ...args },
  };
}
