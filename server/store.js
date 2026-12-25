import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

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
      number TEXT NOT NULL,
      body TEXT NOT NULL,
      date INTEGER NOT NULL,
      type INTEGER NOT NULL,
      subscription_id INTEGER NOT NULL DEFAULT -1,
      notified INTEGER NOT NULL DEFAULT 0,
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
  const ensureColumn = (table, column, definition) => {
    const cols = db.prepare(`PRAGMA table_info(${table})`).all().map(r => r.name);
    if (!cols.includes(column)) {
      db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
    }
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

  db.exec(`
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
        !Number.isSafeInteger(row.id) ||
        row.id <= 0 ||
        typeof row.body !== 'string' ||
        typeof row.number !== 'string' ||
        !Number.isSafeInteger(row.date)
      ) {
        throw new Error('无效短信事件');
      }
      const localNumber = attribution?.localNumber || row.localNumber || '';
      const localIccid = attribution?.localIccid || row.localIccid || '';
      const localLabel = attribution?.localLabel || row.localLabel || '';
      const localProfileId = attribution?.localProfileId || row.localProfileId || '';
      const enriched = {
        ...row,
        localNumber,
        localIccid,
        localLabel,
        localProfileId,
      };
      // Android's `content://sms` _id is INTEGER PRIMARY KEY without AUTOINCREMENT, so it gets
      // reused once the row holding the highest _id is deleted on the phone. A plain
      // INSERT OR IGNORE would then silently drop the genuinely new message because its id
      // collides with the old one already stored here. Detect that case by comparing content
      // and UPDATE instead, so the new message replaces the stale one and still gets notified.
      const existing = db
        .prepare('SELECT number, body, date FROM sms WHERE host_id = ? AND id = ?')
        .get(hostId, row.id);
      const type = Number.isInteger(row.type) ? row.type : 0;
      const subscriptionId = Number.isInteger(row.subscriptionId) ? row.subscriptionId : -1;
      const changed = Boolean(
        existing && (existing.number !== row.number || existing.body !== row.body || existing.date !== row.date)
      );
      if (!existing) {
        db.prepare(
          `INSERT INTO sms(
             host_id, id, number, body, date, type, subscription_id, notified, data,
             local_number, local_iccid, local_label, local_profile_id
           )
           VALUES(?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?, ?)`
        ).run(hostId, row.id, row.number, row.body, row.date, type, subscriptionId, JSON.stringify(enriched), localNumber, localIccid, localLabel, localProfileId);
      } else if (changed) {
        db.prepare(
          `UPDATE sms SET number = ?, body = ?, date = ?, type = ?, subscription_id = ?, notified = 0, data = ?,
             local_number = ?, local_iccid = ?, local_label = ?, local_profile_id = ?
           WHERE host_id = ? AND id = ?`
        ).run(row.number, row.body, row.date, type, subscriptionId, JSON.stringify(enriched), localNumber, localIccid, localLabel, localProfileId, hostId, row.id);
      }
      if (row.type === 1 && (!existing || changed)) {
        const stored = db.prepare('SELECT notified FROM sms WHERE host_id = ? AND id = ?').get(hostId, row.id);
        if (stored && !stored.notified) {
          db.prepare('UPDATE sms SET notified = 1 WHERE host_id = ? AND id = ?').run(hostId, row.id);
          return { isNewIncoming: true, message: enriched };
        }
      }
      return { isNewIncoming: false, message: enriched };
    },

    getSmsById(hostId, id) {
      const row = db
        .prepare(
          `SELECT id, number, body, date, type, subscription_id AS subscriptionId,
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
          `SELECT data, local_number AS localNumber, local_iccid AS localIccid,
                  local_label AS localLabel, local_profile_id AS localProfileId
           FROM sms
           WHERE ${conditions.join(' AND ')}
           ORDER BY id DESC
           LIMIT ?`
        )
        .all(...params);
      const messages = rows.slice(0, safeLimit).map(r => {
        const parsed = JSON.parse(r.data);
        return {
          ...parsed,
          localNumber: parsed.localNumber || r.localNumber || '',
          localIccid: parsed.localIccid || r.localIccid || '',
          localLabel: parsed.localLabel || r.localLabel || '',
          localProfileId: parsed.localProfileId || r.localProfileId || '',
        };
      });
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
