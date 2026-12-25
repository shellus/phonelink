import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import WebSocket from 'ws';
import { createApp } from '../server/index.js';
import { createStore, normalizePhoneNumber, numbersMatch } from '../server/store.js';

const API_TOKEN = 'a'.repeat(64);
const HOST_TOKEN = 'b'.repeat(64);

function makeConfig(dir) {
  return {
    version: 1,
    server: { host: '127.0.0.1', port: 0 },
    admin: { username: 'admin', passwordHash: null, configured: false },
    auth: { apiToken: API_TOKEN },
    telephony: {
      stateDbPath: join(dir, 'phonelink.db'),
      requestTimeoutMs: 5000,
      maxAudioSeconds: 600,
      offlineNoticeDelayMs: 60000,
      iceServers: [],
    },
    hosts: [{ id: 'demo', name: 'Demo Phone', token: HOST_TOKEN, profiles: [] }],
  };
}

async function waitForConnected(app, hostId, expected = true) {
  const deadline = Date.now() + 4000;
  while (Date.now() < deadline) {
    if (app.hostManager.getHostState(hostId).connected === expected) return;
    await new Promise(r => setTimeout(r, 30));
  }
  throw new Error(`host ${hostId} did not reach connected=${expected} in time`);
}

test('normalizePhoneNumber and numbersMatch handle formatting, country codes, and alphanumeric senders', () => {
  assert.equal(normalizePhoneNumber('+86 138-0013-8000'), '8613800138000');
  assert.equal(normalizePhoneNumber('Google'), 'google');
  assert.equal(numbersMatch('+86 138-0013-8000', '13800138000'), true);
  assert.equal(numbersMatch('+447700900001', '07700900001'), true);
  assert.equal(numbersMatch('+8610086', '10086'), true);
  assert.equal(numbersMatch('Google', 'google'), true);
  assert.equal(numbersMatch('10086', '10010'), false);
  assert.equal(numbersMatch('10086', '86'), false);
});

test('lossless migration from v1.0.0 multi-host sms schema preserves ids, attribution, notified flags, and monotonic sequence', () => {
  const dir = mkdtempSync(join(tmpdir(), 'phonelink-migrate-'));
  const dbPath = join(dir, 'v1.db');
  try {
    // Build exact v1.0.0 schema with overlapping per-host IDs across two hosts
    const rawDb = new DatabaseSync(dbPath);
    rawDb.exec(`
      CREATE TABLE sms (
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
      CREATE TABLE meta (
        host_id TEXT NOT NULL,
        key TEXT NOT NULL,
        value TEXT NOT NULL,
        PRIMARY KEY (host_id, key)
      );
    `);
    const insertLegacy = rawDb.prepare(
      `INSERT INTO sms(host_id, id, number, body, date, type, subscription_id, notified, data, local_number, local_iccid, local_label, local_profile_id)
       VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    );
    insertLegacy.run(
      'host-a',
      10,
      '10086',
      'Legacy A10',
      1700000001000,
      1,
      1,
      1,
      JSON.stringify({ id: 10, number: '10086', body: 'Legacy A10', date: 1700000001000, type: 1, subscriptionId: 1 }),
      '+8613800000001',
      '89000000000000000001',
      '主卡',
      'sim1'
    );
    insertLegacy.run(
      'host-a',
      50,
      '10010',
      'Legacy A50 (will be deleted on phone)',
      1700000002000,
      1,
      1,
      1,
      JSON.stringify({ id: 50, number: '10010', body: 'Legacy A50 (will be deleted on phone)', date: 1700000002000, type: 1, subscriptionId: 1 }),
      '+8613800000001',
      '89000000000000000001',
      '主卡',
      'sim1'
    );
    insertLegacy.run(
      'host-b',
      10,
      '10000',
      'Legacy B10',
      1700000003000,
      1,
      2,
      1,
      JSON.stringify({ id: 10, number: '10000', body: 'Legacy B10', date: 1700000003000, type: 1, subscriptionId: 2 }),
      '+8613800000002',
      '89000000000000000002',
      '副卡',
      'sim2'
    );
    rawDb.close();

    // First open runs lossless migration
    const store1 = createStore(dbPath);
    const a50 = store1.getSmsById('host-a', 50);
    assert.ok(a50);
    assert.equal(a50.id, 50);
    assert.equal(a50.deviceSmsId, 50);
    assert.equal(a50.localNumber, '+8613800000001');
    assert.equal(a50.localProfileId, 'sim1');

    const b10 = store1.getSmsById('host-b', 10);
    assert.ok(b10);
    assert.equal(b10.id, 10);
    assert.equal(b10.deviceSmsId, 10);
    assert.equal(b10.localLabel, '副卡');

    // Re-syncing existing legacy row must be idempotent and MUST NOT re-notify
    const dupRes = store1.upsertSms('host-a', {
      id: 50,
      number: '10010',
      body: 'Legacy A50 (will be deleted on phone)',
      date: 1700000002000,
      type: 1,
      subscriptionId: 1,
    });
    assert.equal(dupRes.isNewIncoming, false);
    assert.equal(dupRes.message.id, 50);

    // Reused device_sms_id = 50 with new content allocates server id = 51 and preserves id = 50
    const reusedRes = store1.upsertSms('host-a', {
      id: 50,
      number: '10690000',
      body: 'New OTP 888999 after delete',
      date: 1700000099000,
      type: 1,
      subscriptionId: 1,
    });
    assert.equal(reusedRes.isNewIncoming, true);
    assert.equal(reusedRes.message.id, 51);
    assert.equal(reusedRes.message.deviceSmsId, 50);
    assert.equal(store1.getSmsById('host-a', 50).body, 'Legacy A50 (will be deleted on phone)');
    assert.equal(store1.getSmsById('host-a', 51).body, 'New OTP 888999 after delete');

    // Broadcast-only SMS has deviceSmsId = null and gets server id = 52
    const hiddenOtp = store1.upsertSms('host-a', {
      id: 0,
      number: '10699999',
      body: 'Hidden OTP 334455',
      date: 1700000150000,
      type: 1,
      subscriptionId: 1,
      source: 'broadcast',
    });
    assert.equal(hiddenOtp.isNewIncoming, true);
    assert.equal(hiddenOtp.message.id, 52);
    assert.equal(hiddenOtp.message.deviceSmsId, null);
    store1.close();

    // Second open must be strictly idempotent (must NOT overwrite NULL device_sms_id on id=52)
    const store2 = createStore(dbPath);
    const reloadedHidden = store2.getSmsById('host-a', 52);
    assert.equal(reloadedHidden.deviceSmsId, null);
    assert.equal(reloadedHidden.body, 'Hidden OTP 334455');

    const nextInsert = store2.upsertSms('host-a', {
      id: 12,
      number: '10086',
      body: 'Smaller reused id',
      date: 1700000200000,
      type: 1,
      subscriptionId: 1,
    });
    assert.equal(nextInsert.message.id, 53);
    assert.equal(nextInsert.message.deviceSmsId, 12);
    store2.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('broadcast PDU and content://sms provider merge idempotently across skew, number format, and arrival order', () => {
  const dir = mkdtempSync(join(tmpdir(), 'phonelink-dedup-'));
  try {
    const store = createStore(join(dir, 'dedup.db'));
    const t0 = 1710000000000;

    // 1. Broadcast arrives first without device_sms_id or subscriptionId; provider arrives 90s later (SCTS skew)
    const b1 = store.upsertSms('demo', {
      id: 0,
      number: '+86 1069-0001',
      body: '验证码 123456，5分钟内有效',
      date: t0,
      type: 1,
      subscriptionId: -1,
      source: 'broadcast',
    });
    assert.equal(b1.isNewIncoming, true);
    assert.equal(b1.message.id, 1);
    assert.equal(b1.message.deviceSmsId, null);

    // Dual-action duplicate broadcast (e.g. OppoSpeechAssist + Telephony.SMS_RECEIVED 200ms later) must not duplicate
    const b1Dup = store.upsertSms('demo', {
      id: 0,
      number: '10690001',
      body: '验证码 123456，5分钟内有效',
      date: t0 + 200,
      type: 1,
      subscriptionId: 1,
      source: 'broadcast',
    });
    assert.equal(b1Dup.isNewIncoming, false);
    assert.equal(b1Dup.message.id, 1);

    // Provider row arrives with device_sms_id = 77 and canonical date + attribution -> merges & backfills
    const p1 = store.upsertSms(
      'demo',
      {
        id: 77,
        number: '10690001',
        body: '验证码 123456，5分钟内有效',
        date: t0 + 90_000,
        type: 1,
        subscriptionId: 1,
      },
      { localNumber: '+8613800000001', localIccid: '89000000000000000001', localLabel: '主卡', localProfileId: 'sim1' }
    );
    assert.equal(p1.isNewIncoming, false);
    assert.equal(p1.message.id, 1);
    assert.equal(p1.message.deviceSmsId, 77);
    assert.equal(p1.message.subscriptionId, 1);
    assert.equal(p1.message.localProfileId, 'sim1');
    assert.equal(store.listSms('demo').messages.length, 1);

    // Re-syncing provider row 77 is completely idempotent
    const p1Resync = store.upsertSms('demo', {
      id: 77,
      number: '10690001',
      body: '验证码 123456，5分钟内有效',
      date: t0 + 90_000,
      type: 1,
      subscriptionId: 1,
    });
    assert.equal(p1Resync.isNewIncoming, false);
    assert.equal(store.listSms('demo').messages.length, 1);

    // 2. Genuine second SMS with identical body 2 minutes later MUST NOT be suppressed because row 1 is already linked ('both')
    const b2 = store.upsertSms('demo', {
      id: 0,
      number: '10690001',
      body: '验证码 123456，5分钟内有效',
      date: t0 + 180_000,
      type: 1,
      subscriptionId: 1,
      source: 'broadcast',
    });
    assert.equal(b2.isNewIncoming, true);
    assert.equal(b2.message.id, 2);

    const p2 = store.upsertSms('demo', {
      id: 78,
      number: '10690001',
      body: '验证码 123456，5分钟内有效',
      date: t0 + 180_500,
      type: 1,
      subscriptionId: 1,
    });
    assert.equal(p2.isNewIncoming, false);
    assert.equal(p2.message.id, 2);
    assert.equal(p2.message.deviceSmsId, 78);
    assert.equal(store.listSms('demo').messages.length, 2);

    // 3. Reverse race: Provider arrives first, delayed Broadcast arrives 2 seconds later -> single row, single notification
    const p3 = store.upsertSms('demo', {
      id: 79,
      number: '+8613900139000',
      body: 'Reverse race message',
      date: t0 + 300_000,
      type: 1,
      subscriptionId: 1,
    });
    assert.equal(p3.isNewIncoming, true);
    assert.equal(p3.message.id, 3);

    const b3 = store.upsertSms('demo', {
      id: 0,
      number: '13900139000',
      body: 'Reverse race message',
      date: t0 + 298_000,
      type: 1,
      subscriptionId: 1,
      source: 'broadcast',
    });
    assert.equal(b3.isNewIncoming, false);
    assert.equal(b3.message.id, 3);
    assert.equal(store.listSms('demo').messages.length, 3);

    store.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('E2E Issue #9: reused/smaller _id via event, sync=1, reconnect syncHost, and hidden broadcast-only OTP SMS', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'phonelink-issue9-e2e-'));
  const app = createApp(makeConfig(dir), { enableWebRtc: false });
  await app.start();
  const port = app.server.address().port;
  const baseUrl = `http://127.0.0.1:${port}`;
  const authHeaders = { Authorization: `Bearer ${API_TOKEN}` };

  // Simulated Android mmssms.db table (ordered by _id)
  let deviceSmsRows = [
    { id: 10, number: '10086', body: 'Initial old SMS', date: 1710000001000, type: 1, subscriptionId: 1 },
    { id: 50, number: '10010', body: 'Initial max-id 50 SMS', date: 1710000002000, type: 1, subscriptionId: 1 },
  ];

  function queryDeviceHistory(args = {}) {
    const limit = args.limit ?? 50;
    const beforeId = args.beforeId ?? Number.MAX_SAFE_INTEGER;
    const afterId = args.afterId ?? 0;
    const asc = args.afterId !== undefined;
    const filtered = deviceSmsRows
      .filter(r => r.id < beforeId && r.id > afterId)
      .sort((a, b) => (asc ? a.id - b.id : b.id - a.id));
    const slice = filtered.slice(0, limit);
    const nextId = filtered.length > limit ? slice[slice.length - 1].id : 0;
    return { messages: slice, nextId };
  }

  function connectMockHost() {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws/host`);
    ws.on('message', raw => {
      const msg = JSON.parse(raw.toString());
      if (msg.t !== 'request') return;
      if (msg.op === 'status') {
        const highestSmsId = deviceSmsRows.reduce((max, r) => Math.max(max, r.id), 0);
        ws.send(
          JSON.stringify({
            v: 2,
            t: 'result',
            id: msg.id,
            ok: true,
            data: {
              call: { state: 'idle', number: '', at: Date.now(), phase: 'idle', precise: true, foreground: 'idle' },
              subscriptions: [{ id: 1, slot: 0, label: 'SIM1', active: true, iccid: '89000000000000000001', phoneNumber: '+8613800000001' }],
              highestSmsId,
            },
          })
        );
      } else if (msg.op === 'history') {
        ws.send(JSON.stringify({ v: 2, t: 'result', id: msg.id, ok: true, data: queryDeviceHistory(msg.args) }));
      }
    });
    return new Promise(resolve => {
      ws.once('open', () => {
        ws.send(JSON.stringify({ v: 2, t: 'auth', hostId: 'demo', token: HOST_TOKEN }));
        resolve(ws);
      });
    });
  }

  const clientEvents = [];
  const clientWs = new WebSocket(`ws://127.0.0.1:${port}/ws/client`);
  await new Promise(resolve => clientWs.once('open', resolve));
  const readyDone = new Promise(resolve => {
    clientWs.on('message', raw => {
      const msg = JSON.parse(raw.toString());
      clientEvents.push(msg);
      if (msg.t === 'ready') resolve();
    });
  });
  clientWs.send(JSON.stringify({ t: 'auth', token: API_TOKEN }));
  await readyDone;

  let hostWs = await connectMockHost();
  try {
    await waitForConnected(app, 'demo', true);

    // Verify initial 2 SMS loaded
    const initList = await fetch(`${baseUrl}/api/hosts/demo/sms`, { headers: authHeaders }).then(r => r.json());
    assert.equal(initList.messages.length, 2);

    // 1. Delete max _id=50 on phone; new SMS reuses _id=50 and arrives via broadcast PDU first, then provider event
    deviceSmsRows = [
      deviceSmsRows[0],
      { id: 50, number: '10690088', body: 'Reused id 50 OTP 112233', date: 1710000050000, type: 1, subscriptionId: 1 },
    ];
    hostWs.send(
      JSON.stringify({
        v: 2,
        t: 'event',
        event: 'sms',
        eventId: 'evt-pdu-1',
        data: { id: 0, number: '+8610690088', body: 'Reused id 50 OTP 112233', date: 1710000049000, type: 1, subscriptionId: -1, source: 'broadcast' },
      })
    );
    await new Promise(r => setTimeout(r, 80));
    hostWs.send(
      JSON.stringify({
        v: 2,
        t: 'event',
        event: 'sms',
        eventId: 'evt-poll-1',
        data: deviceSmsRows[1],
      })
    );
    await new Promise(r => setTimeout(r, 80));

    const smsAlertsAfterReused = clientEvents.filter(e => e.t === 'alert' && e.kind === 'sms');
    assert.equal(smsAlertsAfterReused.length, 1, 'Broadcast + provider for same SMS must trigger exactly one alert');
    assert.match(smsAlertsAfterReused[0].body, /112233/);

    const listAfterReused = await fetch(`${baseUrl}/api/hosts/demo/sms`, { headers: authHeaders }).then(r => r.json());
    assert.equal(listAfterReused.messages.length, 3, 'Old deleted-on-phone SMS must be preserved alongside reused-_id SMS');
    assert.equal(listAfterReused.messages[0].body, 'Reused id 50 OTP 112233');
    assert.equal(listAfterReused.messages[0].deviceSmsId, 50);
    assert.equal(listAfterReused.messages[1].body, 'Initial max-id 50 SMS');

    // 2. Delete all rows >= 10 on phone; new SMS gets SMALLER _id=12 and is pulled via manual GET ?sync=1
    deviceSmsRows = [
      { id: 12, number: '10690099', body: 'Smaller id 12 via sync=1', date: 1710000100000, type: 1, subscriptionId: 1 },
    ];
    const syncedList = await fetch(`${baseUrl}/api/hosts/demo/sms?sync=1`, { headers: authHeaders }).then(r => r.json());
    assert.equal(syncedList.messages.length, 4);
    assert.equal(syncedList.messages[0].body, 'Smaller id 12 via sync=1');
    assert.equal(syncedList.messages[0].deviceSmsId, 12);

    // 3. Disconnect & reconnect host after deleting _id=12 and receiving another new SMS reusing _id=12 -> syncHost() catches it
    hostWs.close();
    await waitForConnected(app, 'demo', false);
    deviceSmsRows = [
      { id: 12, number: '10690100', body: 'Reused id 12 caught on reconnect syncHost', date: 1710000200000, type: 1, subscriptionId: 1 },
    ];
    hostWs = await connectMockHost();
    await waitForConnected(app, 'demo', true);
    await new Promise(r => setTimeout(r, 80));

    const listAfterReconnect = await fetch(`${baseUrl}/api/hosts/demo/sms`, { headers: authHeaders }).then(r => r.json());
    assert.equal(listAfterReconnect.messages.length, 5);
    assert.equal(listAfterReconnect.messages[0].body, 'Reused id 12 caught on reconnect syncHost');
    const reconnectAlert = clientEvents.filter(e => e.t === 'alert' && e.kind === 'sms').at(-1);
    assert.match(reconnectAlert.body, /reconnect syncHost/);

    // 4. Hidden ROM OTP SMS (broadcast-only, NEVER present in content://sms)
    hostWs.send(
      JSON.stringify({
        v: 2,
        t: 'event',
        event: 'sms',
        eventId: 'evt-hidden-otp',
        data: { id: 0, number: '10698888', body: '您的登录验证码为 654321', date: 1710000300000, type: 1, subscriptionId: 1, source: 'broadcast' },
      })
    );
    await new Promise(r => setTimeout(r, 80));

    const hiddenAlert = clientEvents.filter(e => e.t === 'alert' && e.kind === 'sms').at(-1);
    assert.ok(hiddenAlert.smsId > 0, 'Hidden OTP alert must carry monotonic server smsId');
    assert.match(hiddenAlert.body, /654321/);

    // Deep-link GET /api/hosts/demo/sms/:id works for broadcast-only hidden OTP SMS
    const singleRes = await fetch(`${baseUrl}/api/hosts/demo/sms/${hiddenAlert.smsId}`, { headers: authHeaders });
    assert.equal(singleRes.status, 200);
    const singleBody = await singleRes.json();
    assert.equal(singleBody.ok, true);
    assert.equal(singleBody.message.id, hiddenAlert.smsId);
    assert.equal(singleBody.message.deviceSmsId, null);
    assert.equal(singleBody.message.body, '您的登录验证码为 654321');

    // Manual sync=1 preserves the broadcast-only hidden OTP SMS without duplication
    const finalList = await fetch(`${baseUrl}/api/hosts/demo/sms?sync=1`, { headers: authHeaders }).then(r => r.json());
    assert.equal(finalList.messages.length, 6);
    assert.equal(finalList.messages[0].id, hiddenAlert.smsId);
    assert.equal(finalList.messages[0].deviceSmsId, null);
  } finally {
    hostWs.close();
    clientWs.close();
    await app.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
