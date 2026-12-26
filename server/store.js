import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

const BROADCAST_PROVIDER_MERGE_WINDOW_MS = 5 * 60 * 1000;
const BROADCAST_DUPLICATE_WINDOW_MS = 15 * 1000;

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
  return {
    ...parsed,
    id: r.id,
    deviceSmsId: r.device_sms_id ?? null,
    number: r.number,
    body: r.body,
    date: r.date,
    type: r.type,
    subscriptionId: r.subscription_id,
    localNumber: r.local_number || parsed.localNumber || '',
    localIccid: r.local_iccid || parsed.localIccid || '',
    localLabel: r.local_label || parsed.localLabel || '',
    localProfileId: r.local_profile_id || parsed.localProfileId || '',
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
    CREATE INDEX IF NOT EXISTS idx_sms_host_local_profile ON sms(host_id, local_profile_id);
    CREATE INDEX IF NOT EXISTS idx_sms_host_local_number ON sms(host_id, local_number);
    CREATE INDEX IF NOT EXISTS idx_calls_host_local_profile ON calls(host_id, local_profile_id);
  `);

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
            return { isNewIncoming, message: formatSmsRow(exact) };
          }
        }

        // 2. Cross-source merge: Provider incoming row matching an earlier broadcast-only row (backfill device_sms_id)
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
            db.exec('COMMIT');
            return { isNewIncoming, message: mergedPayload };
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
            return { isNewIncoming, message: formatSmsRow({ ...providerMatch, notified: 1 }) };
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
            return { isNewIncoming, message: formatSmsRow({ ...dupBroadcast, notified: 1 }) };
          }
        }

        // 4. Allocate strictly monotonic per-host server ID and insert new SMS row
        const maxRow = db.prepare('SELECT COALESCE(MAX(id), 0) AS maxId FROM sms WHERE host_id = ?').get(hostId);
        const seqRow = db.prepare('SELECT value FROM meta WHERE host_id = ? AND key = ?').get(hostId, 'smsServerSeq');
        const metaSeq = Number(seqRow?.value ?? 0);
        const nextServerId = Math.max(maxRow?.maxId || 0, Number.isSafeInteger(metaSeq) ? metaSeq : 0) + 1;
        db.prepare('INSERT OR REPLACE INTO meta(host_id, key, value) VALUES(?, ?, ?)').run(
          hostId,
          'smsServerSeq',
          String(nextServerId)
        );

        const isNewIncoming = type === 1;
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
        };
        db.prepare(
          `INSERT INTO sms(
             host_id, id, device_sms_id, number, norm_number, body, date, type,
             subscription_id, notified, source, data,
             local_number, local_iccid, local_label, local_profile_id
           )
           VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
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
          isNewIncoming ? 1 : 0,
          incomingSource,
          JSON.stringify(enriched),
          localNumber,
          localIccid,
          localLabel,
          localProfileId
        );
        db.exec('COMMIT');
        return { isNewIncoming, message: enriched };
      } catch (error) {
        db.exec('ROLLBACK');
        throw error;
      }
    },

    getSmsById(hostId, id) {
      const row = db
        .prepare(
          `SELECT id, device_sms_id AS deviceSmsId, number, body, date, type,
                  subscription_id AS subscriptionId,
                  local_number AS localNumber, local_iccid AS localIccid,
                  local_label AS localLabel, local_profile_id AS localProfileId
           FROM sms WHERE host_id = ? AND id = ?`
        )
        .get(hostId, Number(id));
      return row ?? null;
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
        conditions.push('number LIKE ?');
        params.push(`%${number}%`);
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
                  local_number, local_iccid, local_label, local_profile_id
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
