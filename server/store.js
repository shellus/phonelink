import { DatabaseSync } from 'node:sqlite';
import { createHash } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

const BROADCAST_PROVIDER_MERGE_WINDOW_MS = 5 * 60 * 1000;
const BROADCAST_DUPLICATE_WINDOW_MS = 15 * 1000;
const OUTGOING_PROVIDER_MERGE_WINDOW_MS = 15 * 60 * 1000;
const ORPHAN_SENDING_STALE_MS = 2 * 60 * 1000;

export function formatSmsResultError(resultCode, explicitError = '') {
  if (typeof explicitError === 'string' && explicitError.trim()) {
    return explicitError.trim();
  }
  switch (resultCode) {
    case -1:
      return '';
    case 0:
      return '托管机系统拦截或取消发送';
    case 1:
      return '运营商或系统发送失败(错误码1)';
    case 2:
      return '蜂窝射频已关闭';
    case 3:
      return 'PDU无效';
    case 4:
      return '当前无蜂窝服务';
    case 5:
      return '发送频率超限';
    default:
      return `发送失败(错误码${resultCode})`;
  }
}

export function normalizePhoneNumber(raw) {
  if (typeof raw !== 'string') return '';
  const trimmed = raw.trim();
  if (!trimmed) return '';
  const compact = trimmed.replace(/[\s\-().]/g, '');
  if (/[a-zA-Z]/.test(compact)) return compact.toLowerCase();
  const digits = compact.replace(/[^0-9]/g, '');
  return digits || compact.toLowerCase();
}

export function numbersMatch(rawA, rawB) {
  const a = normalizePhoneNumber(rawA);
  const b = normalizePhoneNumber(rawB);
  if (a === b) return true;
  if (!a || !b) return false;
  if (/^[0-9]+$/.test(a) && /^[0-9]+$/.test(b)) {
    const minLen = Math.min(a.length, b.length);
    if (minLen >= 7 && (a.endsWith(b) || b.endsWith(a))) return true;
    if (minLen >= 10 && a.slice(-10) === b.slice(-10)) return true;
    if (minLen >= 5 && Math.abs(a.length - b.length) <= 4 && (a.endsWith(b) || b.endsWith(a))) return true;
  }
  return false;
}

function subsCompatible(a, b) {
  return a <= 0 || b <= 0 || a === b;
}

function formatSmsRow(r) {
  let parsed = {};
  try {
    parsed = JSON.parse(r.data);
  } catch {}
  const { sentParts: _sentParts, deliveredParts: _deliveredParts, ...restParsed } = parsed;
  const sendStatus = typeof r.send_status === 'string' ? r.send_status : (restParsed.sendStatus || '');
  const sendError = typeof r.send_error === 'string' ? r.send_error : (restParsed.sendError || '');
  const commandId = typeof r.command_id === 'string' ? r.command_id : (restParsed.commandId || '');
  return {
    ...restParsed,
    id: r.id,
    deviceSmsId: r.device_sms_id ?? null,
    number: r.number,
    body: r.body,
    date: r.date,
    type: r.type,
    subscriptionId: r.subscription_id,
    localNumber: r.local_number || restParsed.localNumber || '',
    localIccid: r.local_iccid || restParsed.localIccid || '',
    localLabel: r.local_label || restParsed.localLabel || '',
    localProfileId: r.local_profile_id || restParsed.localProfileId || '',
    sendStatus,
    sendError,
    commandId,
    ...(r.type === 2
      ? {
          partsTotal: Number.isInteger(r.parts_total) && r.parts_total > 0 ? r.parts_total : 1,
          partsSent: Number.isInteger(r.parts_sent) && r.parts_sent >= 0 ? r.parts_sent : 0,
          partsDelivered: Number.isInteger(r.parts_delivered) && r.parts_delivered >= 0 ? r.parts_delivered : 0,
        }
      : {}),
  };
}

/**
 * Multi-host durable SQLite store.
 * Every record is scoped by host_id. No audio samples or captions are stored.
 */
export function createStore(dbPath) {
  mkdirSync(dirname(dbPath), { recursive: true });
  const db = new DatabaseSync(dbPath);
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA foreign_keys = ON;

    CREATE TABLE IF NOT EXISTS commands (
      host_id TEXT NOT NULL,
      id TEXT NOT NULL,
      hash TEXT NOT NULL,
      result TEXT,
      created_at INTEGER NOT NULL,
      PRIMARY KEY (host_id, id)
    );

    CREATE TABLE IF NOT EXISTS sms (
      host_id TEXT NOT NULL,
      id INTEGER NOT NULL,
      device_sms_id INTEGER,
      number TEXT NOT NULL,
      norm_number TEXT NOT NULL DEFAULT '',
      body TEXT NOT NULL,
      date INTEGER NOT NULL,
      type INTEGER NOT NULL,
      subscription_id INTEGER NOT NULL DEFAULT -1,
      notified INTEGER NOT NULL DEFAULT 0,
      source TEXT NOT NULL DEFAULT 'provider',
      data TEXT NOT NULL,
      local_number TEXT NOT NULL DEFAULT '',
      local_iccid TEXT NOT NULL DEFAULT '',
      local_label TEXT NOT NULL DEFAULT '',
      local_profile_id TEXT NOT NULL DEFAULT '',
      send_status TEXT NOT NULL DEFAULT '',
      send_error TEXT NOT NULL DEFAULT '',
      command_id TEXT NOT NULL DEFAULT '',
      parts_total INTEGER NOT NULL DEFAULT 1,
      parts_sent INTEGER NOT NULL DEFAULT 0,
      parts_delivered INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (host_id, id)
    );
    CREATE INDEX IF NOT EXISTS idx_sms_host_id ON sms(host_id, id DESC);
    CREATE INDEX IF NOT EXISTS idx_sms_host_number ON sms(host_id, number);

    CREATE TABLE IF NOT EXISTS meta (
      host_id TEXT NOT NULL,
      key TEXT NOT NULL,
      value TEXT NOT NULL,
      PRIMARY KEY (host_id, key)
    );

    CREATE TABLE IF NOT EXISTS calls (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      host_id TEXT NOT NULL,
      number TEXT NOT NULL,
      direction TEXT NOT NULL,
      started_at INTEGER NOT NULL,
      active_at INTEGER,
      ended_at INTEGER,
      phase TEXT NOT NULL,
      disconnect_cause INTEGER,
      precise_disconnect_cause INTEGER,
      ims_code INTEGER,
      subscription_id INTEGER,
      local_number TEXT NOT NULL DEFAULT '',
      local_iccid TEXT NOT NULL DEFAULT '',
      local_label TEXT NOT NULL DEFAULT '',
      local_profile_id TEXT NOT NULL DEFAULT ''
    );
    CREATE INDEX IF NOT EXISTS idx_calls_host_id ON calls(host_id, id DESC);

    CREATE TABLE IF NOT EXISTS profiles (
      host_id TEXT NOT NULL,
      profile_id TEXT NOT NULL,
      label TEXT NOT NULL DEFAULT '',
      phone_number TEXT NOT NULL DEFAULT '',
      iccid TEXT NOT NULL DEFAULT '',
      slot_hint INTEGER,
      switch_target TEXT NOT NULL DEFAULT '',
      last_sub_id INTEGER,
      updated_at INTEGER NOT NULL,
      PRIMARY KEY (host_id, profile_id)
    );
    CREATE INDEX IF NOT EXISTS idx_profiles_host ON profiles(host_id);

    CREATE TABLE IF NOT EXISTS sessions (
      id TEXT PRIMARY KEY,
      username TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      expires_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_sessions_expires ON sessions(expires_at);
  `);

  // Idempotent schema migrations for pre-existing databases (backward compatible)
  const getColumns = table => db.prepare(`PRAGMA table_info(${table})`).all().map(r => r.name);
  const ensureColumn = (table, column, definition) => {
    const cols = getColumns(table);
    if (!cols.includes(column)) {
      db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
      return true;
    }
    return false;
  };
  ensureColumn('sms', 'local_number', "TEXT NOT NULL DEFAULT ''");
  ensureColumn('sms', 'local_iccid', "TEXT NOT NULL DEFAULT ''");
  ensureColumn('sms', 'local_label', "TEXT NOT NULL DEFAULT ''");
  ensureColumn('sms', 'local_profile_id', "TEXT NOT NULL DEFAULT ''");
  ensureColumn('sms', 'send_status', "TEXT NOT NULL DEFAULT ''");
  ensureColumn('sms', 'send_error', "TEXT NOT NULL DEFAULT ''");
  ensureColumn('sms', 'command_id', "TEXT NOT NULL DEFAULT ''");
  ensureColumn('sms', 'parts_total', 'INTEGER NOT NULL DEFAULT 1');
  ensureColumn('sms', 'parts_sent', 'INTEGER NOT NULL DEFAULT 0');
  ensureColumn('sms', 'parts_delivered', 'INTEGER NOT NULL DEFAULT 0');
  ensureColumn('calls', 'subscription_id', 'INTEGER');
  ensureColumn('calls', 'local_number', "TEXT NOT NULL DEFAULT ''");
  ensureColumn('calls', 'local_iccid', "TEXT NOT NULL DEFAULT ''");
  ensureColumn('calls', 'local_label', "TEXT NOT NULL DEFAULT ''");
  ensureColumn('calls', 'local_profile_id', "TEXT NOT NULL DEFAULT ''");

  // Lossless migration from v1.0.0 sms schema (device _id as PK) to server monotonic id + device_sms_id
  const smsColsBefore = getColumns('sms');
  const needsSmsV2Migration = !smsColsBefore.includes('device_sms_id');
  if (needsSmsV2Migration) {
    db.exec('BEGIN IMMEDIATE');
    try {
      db.exec('ALTER TABLE sms ADD COLUMN device_sms_id INTEGER');
      if (!smsColsBefore.includes('norm_number')) {
        db.exec("ALTER TABLE sms ADD COLUMN norm_number TEXT NOT NULL DEFAULT ''");
      }
      if (!smsColsBefore.includes('source')) {
        db.exec("ALTER TABLE sms ADD COLUMN source TEXT NOT NULL DEFAULT 'provider'");
      }
      // Preserve every legacy row's original device _id before broadcast-only rows (device_sms_id IS NULL) can exist
      db.exec('UPDATE sms SET device_sms_id = id WHERE device_sms_id IS NULL');
      const updateNorm = db.prepare('UPDATE sms SET norm_number = ? WHERE host_id = ? AND id = ?');
      for (const r of db.prepare("SELECT host_id, id, number FROM sms WHERE norm_number = '' AND number != ''").all()) {
        updateNorm.run(normalizePhoneNumber(r.number), r.host_id, r.id);
      }
      const seedSeq = db.prepare('INSERT OR REPLACE INTO meta(host_id, key, value) VALUES(?, ?, ?)');
      for (const r of db.prepare('SELECT host_id, MAX(id) AS maxId FROM sms GROUP BY host_id').all()) {
        if (r.maxId > 0) seedSeq.run(r.host_id, 'smsServerSeq', String(r.maxId));
      }
      db.exec('COMMIT');
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  } else {
    ensureColumn('sms', 'norm_number', "TEXT NOT NULL DEFAULT ''");
    ensureColumn('sms', 'source', "TEXT NOT NULL DEFAULT 'provider'");
    const updateNorm = db.prepare('UPDATE sms SET norm_number = ? WHERE host_id = ? AND id = ?');
    for (const r of db.prepare("SELECT host_id, id, number FROM sms WHERE norm_number = '' AND number != ''").all()) {
      updateNorm.run(normalizePhoneNumber(r.number), r.host_id, r.id);
    }
  }

  db.exec(`
    CREATE INDEX IF NOT EXISTS idx_sms_host_device_id ON sms(host_id, device_sms_id);
    CREATE INDEX IF NOT EXISTS idx_sms_host_type_date ON sms(host_id, type, date DESC);
    CREATE INDEX IF NOT EXISTS idx_sms_host_command_id ON sms(host_id, command_id);
    CREATE INDEX IF NOT EXISTS idx_sms_host_local_profile ON sms(host_id, local_profile_id);
    CREATE INDEX IF NOT EXISTS idx_sms_host_local_number ON sms(host_id, local_number);
    CREATE INDEX IF NOT EXISTS idx_calls_host_local_profile ON calls(host_id, local_profile_id);
  `);

  // Converge stale (>2min) outgoing SMS stuck in 'sending' across restarts to 'failed'
  const orphanCutoff = Date.now() - ORPHAN_SENDING_STALE_MS;
  const orphanRows = db
    .prepare(
      `SELECT * FROM sms
       WHERE type = 2 AND send_status = 'sending' AND date < ?`
    )
    .all(orphanCutoff);
  if (orphanRows.length > 0) {
    const orphanErr = '服务重启前未收到托管机发送回执';
    const patchOrphan = db.prepare(
      `UPDATE sms
       SET send_status = 'failed', send_error = ?, data = ?
       WHERE host_id = ? AND id = ?`
    );
    db.exec('BEGIN IMMEDIATE');
    try {
      for (const row of orphanRows) {
        let parsed = {};
        try {
          parsed = JSON.parse(row.data);
        } catch {}
        const nextData = { ...parsed, sendStatus: 'failed', sendError: orphanErr };
        patchOrphan.run(orphanErr, JSON.stringify(nextData), row.host_id, row.id);
      }
      db.exec('COMMIT');
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  }

  function allocateSmsId(hostId) {
    const maxRow = db.prepare('SELECT COALESCE(MAX(id), 0) AS maxId FROM sms WHERE host_id = ?').get(hostId);
    const seqRow = db.prepare('SELECT value FROM meta WHERE host_id = ? AND key = ?').get(hostId, 'smsServerSeq');
    const metaSeq = Number(seqRow?.value ?? 0);
    const nextServerId = Math.max(maxRow?.maxId || 0, Number.isSafeInteger(metaSeq) ? metaSeq : 0) + 1;
    db.prepare('INSERT OR REPLACE INTO meta(host_id, key, value) VALUES(?, ?, ?)').run(
      hostId,
      'smsServerSeq',
      String(nextServerId)
    );
    return nextServerId;
  }

  const activeCalls = new Map();
  for (const row of db.prepare('SELECT id, host_id FROM calls WHERE ended_at IS NULL ORDER BY id DESC').all()) {
    if (!activeCalls.has(row.host_id)) activeCalls.set(row.host_id, row.id);
  }

  return {
    // --- Meta ---
    getMeta(hostId, key) {
      return db.prepare('SELECT value FROM meta WHERE host_id = ? AND key = ?').get(hostId, key)?.value ?? null;
    },
    setMeta(hostId, key, value) {
      db.prepare('INSERT OR REPLACE INTO meta(host_id, key, value) VALUES(?, ?, ?)').run(hostId, key, String(value));
    },

    // --- Manual SIM/Number Profiles (scoped by host_id) ---
    listProfiles(hostId) {
      return db
        .prepare(
          `SELECT profile_id AS id, label, phone_number AS phoneNumber, iccid,
                  slot_hint AS slot, switch_target AS switchTarget,
                  last_sub_id AS lastSubId, updated_at AS updatedAt
           FROM profiles
           WHERE host_id = ?
           ORDER BY updated_at ASC, profile_id ASC`
        )
        .all(hostId);
    },

    upsertProfile(hostId, profile) {
      const now = Date.now();
      db.prepare(
        `INSERT INTO profiles(host_id, profile_id, label, phone_number, iccid, slot_hint, switch_target, last_sub_id, updated_at)
         VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(host_id, profile_id) DO UPDATE SET
           label = excluded.label,
           phone_number = excluded.phone_number,
           iccid = excluded.iccid,
           slot_hint = excluded.slot_hint,
           switch_target = excluded.switch_target,
           last_sub_id = COALESCE(excluded.last_sub_id, profiles.last_sub_id),
           updated_at = excluded.updated_at`
      ).run(
        hostId,
        profile.id,
        profile.label ?? '',
        profile.phoneNumber ?? '',
        profile.iccid ?? '',
        profile.slot ?? null,
        profile.switchTarget ?? '',
        profile.lastSubId ?? null,
        now
      );
      return db
        .prepare(
          `SELECT profile_id AS id, label, phone_number AS phoneNumber, iccid,
                  slot_hint AS slot, switch_target AS switchTarget,
                  last_sub_id AS lastSubId, updated_at AS updatedAt
           FROM profiles
           WHERE host_id = ? AND profile_id = ?`
        )
        .get(hostId, profile.id);
    },

    deleteProfile(hostId, profileId) {
      const info = db.prepare('DELETE FROM profiles WHERE host_id = ? AND profile_id = ?').run(hostId, profileId);
      return info.changes > 0;
    },

    // --- Idempotent commands ---
    getCommand(hostId, id) {
      return db.prepare('SELECT host_id, id, hash, result, created_at FROM commands WHERE host_id = ? AND id = ?').get(hostId, id) ?? null;
    },
    insertCommand(hostId, id, hash) {
      db.prepare('INSERT INTO commands(host_id, id, hash, created_at) VALUES(?, ?, ?, ?)').run(hostId, id, hash, Date.now());
    },
    finishCommand(hostId, id, resultObj) {
      db.prepare('UPDATE commands SET result = ? WHERE host_id = ? AND id = ?').run(JSON.stringify(resultObj), hostId, id);
    },

    // --- SMS ---
    createOutgoingSms(hostId, row, attribution = null) {
      if (
        !row ||
        typeof row.commandId !== 'string' ||
        !row.commandId ||
        typeof row.number !== 'string' ||
        typeof row.body !== 'string'
      ) {
        throw new Error('无效外发短信参数');
      }
      const date = Number.isSafeInteger(row.date) && row.date >= 0 ? row.date : Date.now();
      const subscriptionId = Number.isInteger(row.subscriptionId) ? row.subscriptionId : -1;
      const partsTotal = Number.isInteger(row.partsTotal) && row.partsTotal > 0 ? row.partsTotal : 1;
      const normNumber = normalizePhoneNumber(row.number);
      const localNumber = attribution?.localNumber || row.localNumber || '';
      const localIccid = attribution?.localIccid || row.localIccid || '';
      const localLabel = attribution?.localLabel || row.localLabel || '';
      const localProfileId = attribution?.localProfileId || row.localProfileId || '';

      db.exec('BEGIN IMMEDIATE');
      try {
        const nextServerId = allocateSmsId(hostId);
        const payload = {
          id: nextServerId,
          deviceSmsId: null,
          number: row.number,
          body: row.body,
          date,
          type: 2,
          subscriptionId,
          source: 'outgoing',
          localNumber,
          localIccid,
          localLabel,
          localProfileId,
          sendStatus: 'sending',
          sendError: '',
          commandId: row.commandId,
          partsTotal,
          partsSent: 0,
          partsDelivered: 0,
          sentParts: [],
          deliveredParts: [],
        };
        db.prepare(
          `INSERT INTO sms(
             host_id, id, device_sms_id, number, norm_number, body, date, type,
             subscription_id, notified, source, data,
             local_number, local_iccid, local_label, local_profile_id,
             send_status, send_error, command_id, parts_total, parts_sent, parts_delivered
           )
           VALUES(?, ?, NULL, ?, ?, ?, ?, 2, ?, 1, 'outgoing', ?, ?, ?, ?, ?, 'sending', '', ?, ?, 0, 0)`
        ).run(
          hostId,
          nextServerId,
          row.number,
          normNumber,
          row.body,
          date,
          subscriptionId,
          JSON.stringify(payload),
          localNumber,
          localIccid,
          localLabel,
          localProfileId,
          row.commandId,
          partsTotal
        );
        const inserted = db.prepare('SELECT * FROM sms WHERE host_id = ? AND id = ?').get(hostId, nextServerId);
        db.exec('COMMIT');
        return formatSmsRow(inserted);
      } catch (error) {
        db.exec('ROLLBACK');
        throw error;
      }
    },

    updateOutgoingSmsAfterDispatch(hostId, commandId, { partsTotal, subscriptionId, attribution } = {}) {
      if (!commandId) return null;
      db.exec('BEGIN IMMEDIATE');
      try {
        const row = db
          .prepare('SELECT * FROM sms WHERE host_id = ? AND command_id = ? ORDER BY id DESC LIMIT 1')
          .get(hostId, commandId);
        if (!row) {
          db.exec('COMMIT');
          return null;
        }
        let parsed = {};
        try {
          parsed = JSON.parse(row.data);
        } catch {}
        const sentParts = new Set(Array.isArray(parsed.sentParts) ? parsed.sentParts.filter(Number.isInteger) : []);
        const deliveredParts = new Set(Array.isArray(parsed.deliveredParts) ? parsed.deliveredParts.filter(Number.isInteger) : []);
        const nextPartsTotal = Math.max(
          row.parts_total || 1,
          Number.isInteger(partsTotal) && partsTotal > 0 ? partsTotal : 1
        );
        const nextSubId = row.subscription_id > 0 ? row.subscription_id : (Number.isInteger(subscriptionId) && subscriptionId > 0 ? subscriptionId : row.subscription_id);
        const hasAttr = Boolean(row.local_profile_id || row.local_number || row.local_iccid);
        const nextLocalNumber = hasAttr ? row.local_number : (attribution?.localNumber || '');
        const nextLocalIccid = hasAttr ? row.local_iccid : (attribution?.localIccid || '');
        const nextLocalLabel = hasAttr ? row.local_label : (attribution?.localLabel || '');
        const nextLocalProfileId = hasAttr ? row.local_profile_id : (attribution?.localProfileId || '');

        let nextSendStatus = row.send_status || 'sending';
        let nextSendError = row.send_error || '';
        if (nextSendStatus === 'sending') {
          if (deliveredParts.size >= nextPartsTotal) {
            nextSendStatus = 'delivered';
            nextSendError = '';
          } else if (sentParts.size >= nextPartsTotal) {
            nextSendStatus = 'sent';
            nextSendError = '';
          }
        }

        const nextData = {
          ...parsed,
          subscriptionId: nextSubId,
          localNumber: nextLocalNumber,
          localIccid: nextLocalIccid,
          localLabel: nextLocalLabel,
          localProfileId: nextLocalProfileId,
          sendStatus: nextSendStatus,
          sendError: nextSendError,
          commandId: row.command_id,
          partsTotal: nextPartsTotal,
          partsSent: sentParts.size,
          partsDelivered: deliveredParts.size,
          sentParts: [...sentParts],
          deliveredParts: [...deliveredParts],
        };
        db.prepare(
          `UPDATE sms
           SET subscription_id = ?, local_number = ?, local_iccid = ?, local_label = ?, local_profile_id = ?,
               send_status = ?, send_error = ?, parts_total = ?, parts_sent = ?, parts_delivered = ?, data = ?
           WHERE host_id = ? AND id = ?`
        ).run(
          nextSubId,
          nextLocalNumber,
          nextLocalIccid,
          nextLocalLabel,
          nextLocalProfileId,
          nextSendStatus,
          nextSendError,
          nextPartsTotal,
          sentParts.size,
          deliveredParts.size,
          JSON.stringify(nextData),
          hostId,
          row.id
        );
        const updated = db.prepare('SELECT * FROM sms WHERE host_id = ? AND id = ?').get(hostId, row.id);
        db.exec('COMMIT');
        return formatSmsRow(updated);
      } catch (error) {
        db.exec('ROLLBACK');
        throw error;
      }
    },

    markOutgoingSmsFailed(hostId, commandId, errorMessage, { onlyIfSending = false } = {}) {
      if (!commandId) return null;
      db.exec('BEGIN IMMEDIATE');
      try {
        const row = db
          .prepare('SELECT * FROM sms WHERE host_id = ? AND command_id = ? ORDER BY id DESC LIMIT 1')
          .get(hostId, commandId);
        if (!row || (onlyIfSending && row.send_status !== 'sending')) {
          db.exec('COMMIT');
          return null;
        }
        let parsed = {};
        try {
          parsed = JSON.parse(row.data);
        } catch {}
        const errText = typeof errorMessage === 'string' && errorMessage.trim() ? errorMessage.trim() : '发送失败';
        const nextData = {
          ...parsed,
          sendStatus: 'failed',
          sendError: errText,
          commandId: row.command_id,
        };
        db.prepare(
          `UPDATE sms
           SET send_status = 'failed', send_error = ?, data = ?
           WHERE host_id = ? AND id = ?`
        ).run(errText, JSON.stringify(nextData), hostId, row.id);
        const updated = db.prepare('SELECT * FROM sms WHERE host_id = ? AND id = ?').get(hostId, row.id);
        db.exec('COMMIT');
        return formatSmsRow(updated);
      } catch (error) {
        db.exec('ROLLBACK');
        throw error;
      }
    },

    applySmsStatusReceipt(hostId, receipt) {
      if (!receipt || typeof receipt.id !== 'string' || !receipt.id) return null;
      db.exec('BEGIN IMMEDIATE');
      try {
        const row = db
          .prepare('SELECT * FROM sms WHERE host_id = ? AND command_id = ? ORDER BY id DESC LIMIT 1')
          .get(hostId, receipt.id);
        if (!row) {
          db.exec('COMMIT');
          return null;
        }
        let parsed = {};
        try {
          parsed = JSON.parse(row.data);
        } catch {}
        const sentParts = new Set(Array.isArray(parsed.sentParts) ? parsed.sentParts.filter(Number.isInteger) : []);
        const deliveredParts = new Set(Array.isArray(parsed.deliveredParts) ? parsed.deliveredParts.filter(Number.isInteger) : []);
        const part = Number.isInteger(receipt.part) && receipt.part >= 0 ? receipt.part : 0;
        const receiptParts = Number.isInteger(receipt.parts) && receipt.parts > 0 ? receipt.parts : 1;
        const nextPartsTotal = Math.max(row.parts_total || 1, receiptParts);

        let nextSendStatus = row.send_status || 'sending';
        let nextSendError = row.send_error || '';

        if (receipt.phase === 'sent') {
          if (receipt.resultCode !== -1) {
            nextSendStatus = 'failed';
            nextSendError = formatSmsResultError(receipt.resultCode, receipt.error);
          } else {
            sentParts.add(part);
            if (nextSendStatus !== 'failed' && nextSendStatus !== 'delivered' && sentParts.size >= nextPartsTotal) {
              nextSendStatus = 'sent';
              nextSendError = '';
            }
          }
        } else if (receipt.phase === 'delivered') {
          const deliveryOk =
            receipt.resultCode === -1 &&
            (receipt.deliveryStatus === undefined || receipt.deliveryStatus === null || receipt.deliveryStatus <= 0);
          if (deliveryOk) {
            deliveredParts.add(part);
            if (nextSendStatus !== 'failed' && deliveredParts.size >= nextPartsTotal) {
              nextSendStatus = 'delivered';
              nextSendError = '';
            }
          }
        }

        const nextData = {
          ...parsed,
          sendStatus: nextSendStatus,
          sendError: nextSendError,
          commandId: row.command_id,
          partsTotal: nextPartsTotal,
          partsSent: sentParts.size,
          partsDelivered: deliveredParts.size,
          sentParts: [...sentParts],
          deliveredParts: [...deliveredParts],
        };
        db.prepare(
          `UPDATE sms
           SET send_status = ?, send_error = ?, parts_total = ?, parts_sent = ?, parts_delivered = ?, data = ?
           WHERE host_id = ? AND id = ?`
        ).run(
          nextSendStatus,
          nextSendError,
          nextPartsTotal,
          sentParts.size,
          deliveredParts.size,
          JSON.stringify(nextData),
          hostId,
          row.id
        );
        const updated = db.prepare('SELECT * FROM sms WHERE host_id = ? AND id = ?').get(hostId, row.id);
        db.exec('COMMIT');
        return { message: formatSmsRow(updated) };
      } catch (error) {
        db.exec('ROLLBACK');
        throw error;
      }
    },

    upsertSms(hostId, row, attribution = null) {
      if (
        !row ||
        typeof row.body !== 'string' ||
        typeof row.number !== 'string' ||
        !Number.isSafeInteger(row.date) ||
        row.date < 0
      ) {
        throw new Error('无效短信事件');
      }
      const rawDeviceId = row.deviceSmsId !== undefined ? row.deviceSmsId : row.id;
      let deviceSmsId = null;
      if (rawDeviceId !== undefined && rawDeviceId !== null && rawDeviceId !== 0) {
        if (!Number.isSafeInteger(rawDeviceId) || rawDeviceId < 0) {
          throw new Error('无效短信事件');
        }
        deviceSmsId = rawDeviceId;
      }

      const type = Number.isInteger(row.type) ? row.type : 0;
      const subscriptionId = Number.isInteger(row.subscriptionId) ? row.subscriptionId : -1;
      const incomingSource =
        row.source === 'broadcast' || (deviceSmsId === null && row.source !== 'provider') ? 'broadcast' : 'provider';
      const normNumber = normalizePhoneNumber(row.number);
      const localNumber = attribution?.localNumber || row.localNumber || '';
      const localIccid = attribution?.localIccid || row.localIccid || '';
      const localLabel = attribution?.localLabel || row.localLabel || '';
      const localProfileId = attribution?.localProfileId || row.localProfileId || '';

      db.exec('BEGIN IMMEDIATE');
      try {
        // 1. Exact idempotent match for provider rows (same host, device_sms_id, date, type, body, normalized number)
        if (deviceSmsId !== null) {
          const exactCandidates = db
            .prepare(
              `SELECT * FROM sms
               WHERE host_id = ? AND device_sms_id = ? AND date = ? AND type = ? AND body = ?
               ORDER BY id DESC
               LIMIT 10`
            )
            .all(hostId, deviceSmsId, row.date, type, row.body);
          const exact = exactCandidates.find(c => numbersMatch(c.number, row.number));
          if (exact) {
            let isNewIncoming = false;
            if (exact.type === 1 && !exact.notified) {
              db.prepare('UPDATE sms SET notified = 1 WHERE host_id = ? AND id = ?').run(hostId, exact.id);
              isNewIncoming = true;
            }
            db.exec('COMMIT');
            return { isNewIncoming, isNewOutgoing: false, isUpdated: false, message: formatSmsRow(exact) };
          }
        }

        // 2a. Cross-source merge: Provider incoming row matching an earlier broadcast-only row (backfill device_sms_id)
        if (type === 1 && deviceSmsId !== null) {
          const broadcastCandidates = db
            .prepare(
              `SELECT * FROM sms
               WHERE host_id = ? AND type = 1 AND device_sms_id IS NULL AND source = 'broadcast'
                 AND body = ? AND ABS(date - ?) <= ?
               ORDER BY ABS(date - ?) ASC, id DESC
               LIMIT 10`
            )
            .all(hostId, row.body, row.date, BROADCAST_PROVIDER_MERGE_WINDOW_MS, row.date);
          const match = broadcastCandidates.find(
            c => numbersMatch(c.number, row.number) && subsCompatible(c.subscription_id, subscriptionId)
          );
          if (match) {
            const mergedSubId = match.subscription_id > 0 ? match.subscription_id : subscriptionId;
            const hasExistingAttr = Boolean(match.local_profile_id || match.local_number || match.local_iccid);
            const mergedLocalNumber = hasExistingAttr ? match.local_number : localNumber;
            const mergedLocalIccid = hasExistingAttr ? match.local_iccid : localIccid;
            const mergedLocalLabel = hasExistingAttr ? match.local_label : localLabel;
            const mergedLocalProfileId = hasExistingAttr ? match.local_profile_id : localProfileId;
            const mergedNumber = row.number || match.number;
            const mergedNormNumber = normNumber || match.norm_number;
            const mergedDate = row.date;

            let prevParsed = {};
            try {
              prevParsed = JSON.parse(match.data);
            } catch {}
            const mergedPayload = {
              ...prevParsed,
              ...row,
              id: match.id,
              deviceSmsId,
              number: mergedNumber,
              body: match.body,
              date: mergedDate,
              type: 1,
              subscriptionId: mergedSubId,
              source: 'both',
              localNumber: mergedLocalNumber,
              localIccid: mergedLocalIccid,
              localLabel: mergedLocalLabel,
              localProfileId: mergedLocalProfileId,
            };

            const isNewIncoming = !match.notified;
            db.prepare(
              `UPDATE sms
               SET device_sms_id = ?, number = ?, norm_number = ?, date = ?, subscription_id = ?,
                   source = 'both', notified = 1, data = ?,
                   local_number = ?, local_iccid = ?, local_label = ?, local_profile_id = ?
               WHERE host_id = ? AND id = ?`
            ).run(
              deviceSmsId,
              mergedNumber,
              mergedNormNumber,
              mergedDate,
              mergedSubId,
              JSON.stringify(mergedPayload),
              mergedLocalNumber,
              mergedLocalIccid,
              mergedLocalLabel,
              mergedLocalProfileId,
              hostId,
              match.id
            );
            const updated = db.prepare('SELECT * FROM sms WHERE host_id = ? AND id = ?').get(hostId, match.id);
            db.exec('COMMIT');
            return { isNewIncoming, isNewOutgoing: false, isUpdated: false, message: formatSmsRow(updated) };
          }
        }

        // 2b. Cross-source merge: Provider outgoing row (type=2) matching an earlier server-created outgoing row (backfill device_sms_id & recover status)
        if (type === 2 && deviceSmsId !== null) {
          const outgoingCandidates = db
            .prepare(
              `SELECT * FROM sms
               WHERE host_id = ? AND type = 2 AND device_sms_id IS NULL
                 AND body = ? AND ABS(date - ?) <= ?
               ORDER BY CASE WHEN send_status = 'failed' THEN 1 ELSE 0 END ASC, ABS(date - ?) ASC, id DESC
               LIMIT 10`
            )
            .all(hostId, row.body, row.date, OUTGOING_PROVIDER_MERGE_WINDOW_MS, row.date);
          const match = outgoingCandidates.find(
            c => numbersMatch(c.number, row.number) && subsCompatible(c.subscription_id, subscriptionId)
          );
          if (match) {
            const mergedSubId = match.subscription_id > 0 ? match.subscription_id : subscriptionId;
            const hasExistingAttr = Boolean(match.local_profile_id || match.local_number || match.local_iccid);
            const mergedLocalNumber = hasExistingAttr ? match.local_number : localNumber;
            const mergedLocalIccid = hasExistingAttr ? match.local_iccid : localIccid;
            const mergedLocalLabel = hasExistingAttr ? match.local_label : localLabel;
            const mergedLocalProfileId = hasExistingAttr ? match.local_profile_id : localProfileId;
            const mergedNumber = row.number || match.number;
            const mergedNormNumber = normNumber || match.norm_number;
            const mergedDate = row.date;

            const prevStatus = match.send_status || '';
            const nextSendStatus = prevStatus === 'delivered' || prevStatus === 'sent' ? prevStatus : 'sent';
            const nextSendError = '';
            const statusChanged = nextSendStatus !== prevStatus || (match.send_error || '') !== '';

            let prevParsed = {};
            try {
              prevParsed = JSON.parse(match.data);
            } catch {}
            const mergedPayload = {
              ...prevParsed,
              ...row,
              id: match.id,
              deviceSmsId,
              number: mergedNumber,
              body: match.body,
              date: mergedDate,
              type: 2,
              subscriptionId: mergedSubId,
              source: 'both',
              localNumber: mergedLocalNumber,
              localIccid: mergedLocalIccid,
              localLabel: mergedLocalLabel,
              localProfileId: mergedLocalProfileId,
              sendStatus: nextSendStatus,
              sendError: nextSendError,
              commandId: match.command_id || prevParsed.commandId || '',
              partsTotal: match.parts_total || 1,
              partsSent: match.parts_sent || 0,
              partsDelivered: match.parts_delivered || 0,
            };

            db.prepare(
              `UPDATE sms
               SET device_sms_id = ?, number = ?, norm_number = ?, date = ?, subscription_id = ?,
                   source = 'both', send_status = ?, send_error = ?, data = ?,
                   local_number = ?, local_iccid = ?, local_label = ?, local_profile_id = ?
               WHERE host_id = ? AND id = ?`
            ).run(
              deviceSmsId,
              mergedNumber,
              mergedNormNumber,
              mergedDate,
              mergedSubId,
              nextSendStatus,
              nextSendError,
              JSON.stringify(mergedPayload),
              mergedLocalNumber,
              mergedLocalIccid,
              mergedLocalLabel,
              mergedLocalProfileId,
              hostId,
              match.id
            );
            const updated = db.prepare('SELECT * FROM sms WHERE host_id = ? AND id = ?').get(hostId, match.id);
            db.exec('COMMIT');
            return { isNewIncoming: false, isNewOutgoing: false, isUpdated: statusChanged, message: formatSmsRow(updated) };
          }
        }

        // 3. Broadcast incoming row dedup:
        //    a) matches a provider row that arrived slightly earlier (race condition)
        //    b) matches an identical dual-action broadcast within short window
        if (type === 1 && deviceSmsId === null) {
          const providerCandidates = db
            .prepare(
              `SELECT * FROM sms
               WHERE host_id = ? AND type = 1 AND source = 'provider'
                 AND body = ? AND ABS(date - ?) <= ?
               ORDER BY ABS(date - ?) ASC, id DESC
               LIMIT 10`
            )
            .all(hostId, row.body, row.date, BROADCAST_PROVIDER_MERGE_WINDOW_MS, row.date);
          const providerMatch = providerCandidates.find(
            c => numbersMatch(c.number, row.number) && subsCompatible(c.subscription_id, subscriptionId)
          );
          if (providerMatch) {
            const isNewIncoming = !providerMatch.notified;
            db.prepare("UPDATE sms SET source = 'both', notified = 1 WHERE host_id = ? AND id = ?").run(
              hostId,
              providerMatch.id
            );
            db.exec('COMMIT');
            return { isNewIncoming, isNewOutgoing: false, isUpdated: false, message: formatSmsRow({ ...providerMatch, notified: 1 }) };
          }

          const dupBroadcastCandidates = db
            .prepare(
              `SELECT * FROM sms
               WHERE host_id = ? AND type = 1 AND device_sms_id IS NULL AND source = 'broadcast'
                 AND body = ? AND ABS(date - ?) <= ?
               ORDER BY ABS(date - ?) ASC, id DESC
               LIMIT 10`
            )
            .all(hostId, row.body, row.date, BROADCAST_DUPLICATE_WINDOW_MS, row.date);
          const dupBroadcast = dupBroadcastCandidates.find(
            c => numbersMatch(c.number, row.number) && subsCompatible(c.subscription_id, subscriptionId)
          );
          if (dupBroadcast) {
            const isNewIncoming = !dupBroadcast.notified;
            if (isNewIncoming) {
              db.prepare('UPDATE sms SET notified = 1 WHERE host_id = ? AND id = ?').run(hostId, dupBroadcast.id);
            }
            db.exec('COMMIT');
            return { isNewIncoming, isNewOutgoing: false, isUpdated: false, message: formatSmsRow({ ...dupBroadcast, notified: 1 }) };
          }
        }

        // 4. Allocate strictly monotonic per-host server ID and insert new SMS row
        const nextServerId = allocateSmsId(hostId);

        const isNewIncoming = type === 1;
        const isNewOutgoing = type === 2;
        const sendStatus = type === 2 ? 'sent' : '';
        const enriched = {
          ...row,
          id: nextServerId,
          deviceSmsId,
          number: row.number,
          body: row.body,
          date: row.date,
          type,
          subscriptionId,
          source: incomingSource,
          localNumber,
          localIccid,
          localLabel,
          localProfileId,
          sendStatus,
          sendError: '',
          commandId: '',
        };
        db.prepare(
          `INSERT INTO sms(
             host_id, id, device_sms_id, number, norm_number, body, date, type,
             subscription_id, notified, source, data,
             local_number, local_iccid, local_label, local_profile_id,
             send_status, send_error, command_id, parts_total, parts_sent, parts_delivered
           )
           VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '', '', 1, ?, 0)`
        ).run(
          hostId,
          nextServerId,
          deviceSmsId,
          row.number,
          normNumber,
          row.body,
          row.date,
          type,
          subscriptionId,
          isNewIncoming || isNewOutgoing ? 1 : 0,
          incomingSource,
          JSON.stringify(enriched),
          localNumber,
          localIccid,
          localLabel,
          localProfileId,
          sendStatus,
          isNewOutgoing ? 1 : 0
        );
        const inserted = db.prepare('SELECT * FROM sms WHERE host_id = ? AND id = ?').get(hostId, nextServerId);
        db.exec('COMMIT');
        return { isNewIncoming, isNewOutgoing, isUpdated: false, message: formatSmsRow(inserted) };
      } catch (error) {
        db.exec('ROLLBACK');
        throw error;
      }
    },

    getSmsById(hostId, id) {
      const row = db
        .prepare('SELECT * FROM sms WHERE host_id = ? AND id = ?')
        .get(hostId, Number(id));
      return row ? formatSmsRow(row) : null;
    },

    listSms(hostId, { limit = 30, beforeId = 0, number = '', q = '', localProfileId = '', localNumber = '' } = {}) {
      const safeLimit = Math.max(1, Math.min(100, Number(limit) || 30));
      const conditions = ['host_id = ?'];
      const params = [hostId];
      if (beforeId > 0) {
        conditions.push('id < ?');
        params.push(beforeId);
      }
      if (number) {
        const norm = normalizePhoneNumber(number);
        if (norm && /^[0-9]+$/.test(norm)) {
          const suffix = norm.length >= 10 ? norm.slice(-10) : norm.startsWith('86') && norm.length >= 7 ? norm.slice(2) : norm;
          conditions.push('(number LIKE ? OR norm_number LIKE ?)');
          params.push(`%${number}%`, `%${suffix}%`);
        } else if (norm) {
          conditions.push('(number LIKE ? OR norm_number LIKE ?)');
          params.push(`%${number}%`, `%${norm}%`);
        } else {
          conditions.push('number LIKE ?');
          params.push(`%${number}%`);
        }
      }
      if (q) {
        conditions.push('(body LIKE ? OR number LIKE ? OR local_number LIKE ? OR local_label LIKE ?)');
        params.push(`%${q}%`, `%${q}%`, `%${q}%`, `%${q}%`);
      }
      if (localProfileId) {
        conditions.push('local_profile_id = ?');
        params.push(localProfileId);
      }
      if (localNumber) {
        conditions.push('local_number = ?');
        params.push(localNumber);
      }
      params.push(safeLimit + 1);
      const rows = db
        .prepare(
          `SELECT id, device_sms_id, number, body, date, type, subscription_id, data,
                  local_number, local_iccid, local_label, local_profile_id,
                  send_status, send_error, command_id, parts_total, parts_sent, parts_delivered
           FROM sms
           WHERE ${conditions.join(' AND ')}
           ORDER BY id DESC
           LIMIT ?`
        )
        .all(...params);
      const messages = rows.slice(0, safeLimit).map(formatSmsRow);
      const nextId = rows.length > safeLimit ? messages[messages.length - 1].id : 0;
      return { messages, nextId };
    },

    /**
     * Backfill missing local attribution ONLY on legacy SMS rows whose attribution columns are completely empty.
     * Never overwrites any existing snapshot.
     */
    backfillSmsAttribution(hostId, subscriptionId, attribution) {
      if (!Number.isInteger(subscriptionId) || subscriptionId <= 0 || !attribution) return 0;
      const localNumber = attribution.localNumber || '';
      const localIccid = attribution.localIccid || '';
      const localLabel = attribution.localLabel || '';
      const localProfileId = attribution.localProfileId || '';
      if (!localProfileId && !localNumber) return 0;
      const candidates = db
        .prepare(
          `SELECT id, data FROM sms
           WHERE host_id = ? AND subscription_id = ?
             AND local_profile_id = '' AND local_number = '' AND local_iccid = ''`
        )
        .all(hostId, subscriptionId);
      let updated = 0;
      const updateStmt = db.prepare(
        `UPDATE sms
         SET local_number = ?, local_iccid = ?, local_label = ?, local_profile_id = ?, data = ?
         WHERE host_id = ? AND id = ?
           AND local_profile_id = '' AND local_number = '' AND local_iccid = ''`
      );
      for (const row of candidates) {
        let parsed;
        try {
          parsed = JSON.parse(row.data);
        } catch {
          continue;
        }
        // Double-check JSON snapshot is also empty so we never clobber an existing snapshot
        if (parsed.localProfileId || parsed.localNumber || parsed.localIccid) continue;
        const patched = {
          ...parsed,
          localNumber,
          localIccid,
          localLabel,
          localProfileId,
        };
        const info = updateStmt.run(
          localNumber,
          localIccid,
          localLabel,
          localProfileId,
          JSON.stringify(patched),
          hostId,
          row.id
        );
        updated += info.changes;
      }
      return updated;
    },

    // --- Calls ---
    currentCallId(hostId) {
      return activeCalls.get(hostId) ?? null;
    },

    observeCall(hostId, call, attribution = null) {
      const now = Date.now();
      let current = activeCalls.get(hostId) ?? null;
      const subId = attribution?.subscriptionId ?? (Number.isInteger(call.subscriptionId) && call.subscriptionId > 0 ? call.subscriptionId : null);
      const localNumber = attribution?.localNumber || '';
      const localIccid = attribution?.localIccid || '';
      const localLabel = attribution?.localLabel || '';
      const localProfileId = attribution?.localProfileId || '';

      if (!['idle', 'unknown'].includes(call.state)) {
        if (current === null) {
          current = Number(
            db
              .prepare(
                `INSERT INTO calls(
                   host_id, number, direction, started_at, phase,
                   subscription_id, local_number, local_iccid, local_label, local_profile_id
                 ) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
              )
              .run(
                hostId,
                call.number || '',
                call.state === 'ringing' ? 'incoming' : 'outgoing',
                now,
                call.phase,
                subId,
                localNumber,
                localIccid,
                localLabel,
                localProfileId
              ).lastInsertRowid
          );
          activeCalls.set(hostId, current);
        }
        db.prepare(
          `UPDATE calls
           SET number = CASE WHEN ? = '' THEN number ELSE ? END,
               phase = ?,
               active_at = CASE WHEN ? = 'active' THEN COALESCE(active_at, ?) ELSE active_at END,
               subscription_id = COALESCE(subscription_id, ?),
               local_number = CASE WHEN local_number = '' THEN ? ELSE local_number END,
               local_iccid = CASE WHEN local_iccid = '' THEN ? ELSE local_iccid END,
               local_label = CASE WHEN local_label = '' THEN ? ELSE local_label END,
               local_profile_id = CASE WHEN local_profile_id = '' THEN ? ELSE local_profile_id END
           WHERE id = ?`
        ).run(
          call.number || '',
          call.number || '',
          call.phase,
          call.foreground,
          now,
          subId,
          localNumber,
          localIccid,
          localLabel,
          localProfileId,
          current
        );
      } else if (call.state === 'idle' && current !== null) {
        db.prepare(
          `UPDATE calls
           SET ended_at = ?, phase = ?, disconnect_cause = ?, precise_disconnect_cause = ?, ims_code = ?,
               subscription_id = COALESCE(subscription_id, ?),
               local_number = CASE WHEN local_number = '' THEN ? ELSE local_number END,
               local_iccid = CASE WHEN local_iccid = '' THEN ? ELSE local_iccid END,
               local_label = CASE WHEN local_label = '' THEN ? ELSE local_label END,
               local_profile_id = CASE WHEN local_profile_id = '' THEN ? ELSE local_profile_id END
           WHERE id = ?`
        ).run(
          now,
          'idle',
          call.disconnectCause ?? null,
          call.preciseDisconnectCause ?? null,
          call.imsDisconnectCause?.code ?? null,
          subId,
          localNumber,
          localIccid,
          localLabel,
          localProfileId,
          current
        );
        activeCalls.delete(hostId);
      }
      return activeCalls.get(hostId) ?? null;
    },

    /**
     * Backfill missing caller/callee numbers ONLY on calls rows whose number is currently empty ('').
     * Matches Android CallLog entries by direction (1/3/5/6 -> incoming, 2 -> outgoing) and timestamp within 10s.
     * Never overwrites any existing non-empty number.
     */
    backfillCallNumbers(hostId, entries) {
      if (!Array.isArray(entries) || entries.length === 0) return 0;
      const CALL_LOG_WINDOW_MS = 10_000;
      const parsedEntries = [];
      for (const raw of entries) {
        if (!raw || typeof raw !== 'object') continue;
        const num = typeof raw.number === 'string' ? raw.number.trim() : '';
        if (!num || num.length > 128 || num.startsWith('-')) continue;
        const date = Number(raw.date);
        if (!Number.isSafeInteger(date) || date <= 0) continue;
        const type = Number(raw.type);
        let direction = null;
        if (type === 1 || type === 3 || type === 5 || type === 6) direction = 'incoming';
        else if (type === 2) direction = 'outgoing';
        else continue;
        const subId = Number.isInteger(raw.subscriptionId) && raw.subscriptionId > 0 ? raw.subscriptionId : null;
        parsedEntries.push({ number: num, direction, date, subscriptionId: subId });
      }
      if (parsedEntries.length === 0) return 0;

      const candidates = db
        .prepare(
          `SELECT id, direction, started_at AS startedAt, subscription_id AS subscriptionId
           FROM calls
           WHERE host_id = ? AND number = ''
           ORDER BY id DESC
           LIMIT 50`
        )
        .all(hostId);
      if (candidates.length === 0) return 0;

      // Exclude call_log entries already accounted for by an existing numbered call row within the window
      const minDate = Math.min(...parsedEntries.map(e => e.date)) - CALL_LOG_WINDOW_MS;
      const maxDate = Math.max(...parsedEntries.map(e => e.date)) + CALL_LOG_WINDOW_MS;
      const existingNumbered = db
        .prepare(
          `SELECT id, number, direction, started_at AS startedAt, subscription_id AS subscriptionId
           FROM calls
           WHERE host_id = ? AND number != '' AND started_at BETWEEN ? AND ?`
        )
        .all(hostId, minDate, maxDate);

      const usedEntryIndices = new Set();
      for (const existing of existingNumbered) {
        let bestIdx = -1;
        let bestDelta = Infinity;
        for (let i = 0; i < parsedEntries.length; i++) {
          if (usedEntryIndices.has(i)) continue;
          const entry = parsedEntries[i];
          if (entry.direction !== existing.direction) continue;
          if (!numbersMatch(existing.number, entry.number)) continue;
          if (existing.subscriptionId > 0 && entry.subscriptionId > 0 && existing.subscriptionId !== entry.subscriptionId) {
            continue;
          }
          const delta = Math.abs(existing.startedAt - entry.date);
          if (delta <= CALL_LOG_WINDOW_MS && delta < bestDelta) {
            bestDelta = delta;
            bestIdx = i;
          }
        }
        if (bestIdx >= 0) usedEntryIndices.add(bestIdx);
      }

      const updateStmt = db.prepare(
        `UPDATE calls
         SET number = ?
         WHERE host_id = ? AND id = ? AND number = ''`
      );
      let updated = 0;

      for (const row of candidates) {
        let bestIdx = -1;
        let bestDelta = Infinity;
        let ambiguous = false;
        for (let i = 0; i < parsedEntries.length; i++) {
          if (usedEntryIndices.has(i)) continue;
          const entry = parsedEntries[i];
          if (entry.direction !== row.direction) continue;
          if (row.subscriptionId > 0 && entry.subscriptionId > 0 && row.subscriptionId !== entry.subscriptionId) {
            continue;
          }
          const delta = Math.abs(row.startedAt - entry.date);
          if (delta > CALL_LOG_WINDOW_MS) continue;
          if (delta < bestDelta) {
            bestDelta = delta;
            bestIdx = i;
            ambiguous = false;
          } else if (delta === bestDelta && bestIdx >= 0 && parsedEntries[bestIdx].number !== entry.number) {
            ambiguous = true;
          }
        }
        if (bestIdx >= 0 && !ambiguous) {
          const info = updateStmt.run(parsedEntries[bestIdx].number, hostId, row.id);
          if (info.changes > 0) {
            usedEntryIndices.add(bestIdx);
            updated += info.changes;
          }
        }
      }
      return updated;
    },

    listCalls(hostId, { limit = 30, beforeId = 0, localProfileId = '', localNumber = '' } = {}) {
      const safeLimit = Math.max(1, Math.min(100, Number(limit) || 30));
      if (!Number.isSafeInteger(beforeId) || beforeId < 0) throw new Error('无效通话分页');
      const conditions = ['host_id = ?'];
      const params = [hostId];
      if (beforeId > 0) {
        conditions.push('id < ?');
        params.push(beforeId);
      }
      if (localProfileId) {
        conditions.push('local_profile_id = ?');
        params.push(localProfileId);
      }
      if (localNumber) {
        conditions.push('local_number = ?');
        params.push(localNumber);
      }
      params.push(safeLimit + 1);
      const rows = db
        .prepare(
          `SELECT id, host_id AS hostId, number, direction, started_at AS startedAt,
                  active_at AS activeAt, ended_at AS endedAt, phase,
                  disconnect_cause AS disconnectCause,
                  precise_disconnect_cause AS preciseDisconnectCause,
                  ims_code AS imsCode,
                  subscription_id AS subscriptionId,
                  local_number AS localNumber,
                  local_iccid AS localIccid,
                  local_label AS localLabel,
                  local_profile_id AS localProfileId
           FROM calls
           WHERE ${conditions.join(' AND ')}
           ORDER BY id DESC
           LIMIT ?`
        )
        .all(...params);
      const calls = rows.slice(0, safeLimit);
      const nextId = rows.length > safeLimit ? calls[calls.length - 1].id : 0;
      return { calls, nextId };
    },

    // --- Web Sessions ---
    syncSessionPassword(passwordHash) {
      // Keep the bcrypt verifier out of SQLite. An empty host ID is reserved for server-wide state.
      const marker = passwordHash ? createHash('sha256').update(passwordHash).digest('hex') : '';
      db.exec('BEGIN IMMEDIATE');
      try {
        const previous = this.getMeta('', 'sessionPassword');
        // On upgrade there is no previous marker, so keep existing logins.
        if (previous !== marker) {
          if (previous !== null) db.exec('DELETE FROM sessions');
          this.setMeta('', 'sessionPassword', marker);
        }
        db.exec('COMMIT');
      } catch (error) {
        db.exec('ROLLBACK');
        throw error;
      }
    },

    createSession(id, username, ttlMs) {
      const now = Date.now();
      db.prepare('DELETE FROM sessions WHERE expires_at <= ?').run(now);
      db.prepare('INSERT INTO sessions(id, username, created_at, expires_at) VALUES(?, ?, ?, ?)').run(
        id,
        username,
        now,
        now + ttlMs
      );
    },

    getSession(id) {
      if (typeof id !== 'string' || !id) return null;
      const now = Date.now();
      const row = db.prepare('SELECT id, username, created_at AS createdAt, expires_at AS expiresAt FROM sessions WHERE id = ?').get(id);
      if (!row) return null;
      if (row.expiresAt <= now) {
        db.prepare('DELETE FROM sessions WHERE id = ?').run(id);
        return null;
      }
      return row;
    },

    deleteSession(id) {
      if (typeof id !== 'string' || !id) return;
      db.prepare('DELETE FROM sessions WHERE id = ?').run(id);
    },

    close() {
      db.close();
    },
  };
}
