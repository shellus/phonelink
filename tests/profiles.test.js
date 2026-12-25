import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import WebSocket from 'ws';
import { loadConfig } from '../server/config.js';
import { createApp } from '../server/index.js';
import { createStore } from '../server/store.js';

const TOKEN_A = 'a'.repeat(64);
const TOKEN_B = 'b'.repeat(64);
const API_TOKEN = 'c'.repeat(64);

function makeConfig(dir) {
  return {
    version: 1,
    server: { host: '127.0.0.1', port: 0 },
    admin: { username: 'admin', passwordHash: null, configured: false },
    auth: { apiToken: API_TOKEN },
    telephony: {
      stateDbPath: join(dir, 'state.db'),
      requestTimeoutMs: 5000,
      maxAudioSeconds: 600,
      offlineNoticeDelayMs: 60000,
      iceServers: [],
    },
    hosts: [
      {
        id: 'host-a',
        name: 'Device A',
        token: TOKEN_A,
        profiles: [
          {
            id: 'voxi',
            label: 'VOXI',
            phoneNumber: '+447000000001',
            iccid: '89000000000000000004',
            slot: 1,
            switchTarget: 'VOXI',
          },
          {
            id: 'dito1',
            label: 'DITO1',
            phoneNumber: '+639000000001',
            iccid: '89000000000000000002',
            slot: 1,
            switchTarget: 'DITO1',
          },
        ],
      },
      {
        id: 'host-b',
        name: 'Device B',
        token: TOKEN_B,
        profiles: [],
      },
    ],
  };
}

test('loadConfig validates hosts[].profiles strictly', () => {
  const dir = mkdtempSync(join(tmpdir(), 'phonelink-prof-cfg-'));
  try {
    const validPath = join(dir, 'valid.yaml');
    writeFileSync(
      validPath,
      `version: 1
server: { host: 127.0.0.1, port: 8080 }
admin: { username: admin, password: "" }
auth: { apiToken: "${API_TOKEN}" }
telephony: { stateDbPath: state.db, iceServers: [] }
hosts:
  - id: demo
    name: Demo
    token: "${TOKEN_A}"
    profiles:
      - id: voxi
        label: VOXI
        phoneNumber: "+447000000001"
        iccid: "89000000000000000004"
        slot: 1
        switchTarget: VOXI
`
    );
    const cfg = loadConfig(validPath, dir);
    assert.equal(cfg.hosts[0].profiles.length, 1);
    assert.equal(cfg.hosts[0].profiles[0].iccid, '89000000000000000004');

    const badPath = join(dir, 'bad.yaml');
    writeFileSync(
      badPath,
      `version: 1
server: { host: 127.0.0.1, port: 8080 }
admin: { username: admin, password: "" }
auth: { apiToken: "${API_TOKEN}" }
telephony: { stateDbPath: state.db, iceServers: [] }
hosts:
  - id: demo
    name: Demo
    token: "${TOKEN_A}"
    profiles:
      - id: voxi
        unknownKey: 123
`
    );
    assert.throws(() => loadConfig(badPath, dir), /未知字段/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('multi-host profiles isolation, strict anti-fallback dial/send, explicit switch, and SMS/call attribution snapshots', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'phonelink-prof-e2e-'));
  const app = createApp(makeConfig(dir), { enableWebRtc: false });
  await app.start();
  const port = app.server.address().port;
  const baseUrl = `http://127.0.0.1:${port}`;
  const authHeaders = { Authorization: `Bearer ${API_TOKEN}`, 'Content-Type': 'application/json' };

  const dispatched = [];
  let activeSlot1Iccid = '89000000000000000004';
  let activeSlot1SubId = 4;

  const hostWs = new WebSocket(`ws://127.0.0.1:${port}/ws/host`);
  await new Promise(resolve => hostWs.once('open', resolve));
  hostWs.send(JSON.stringify({ v: 2, t: 'auth', hostId: 'host-a', token: TOKEN_A }));

  hostWs.on('message', raw => {
    const msg = JSON.parse(raw.toString());
    if (msg.t !== 'request') return;
    dispatched.push({ op: msg.op, args: msg.args });
    if (msg.op === 'status') {
      const subs = [
        {
          id: 1,
          slot: 0,
          label: '中国电信',
          active: true,
          iccid: '89000000000000000001',
          phoneNumber: '+8613800000001',
          phoneNumberSource: 'subscription_manager',
          phoneAccountId: '1',
          cellularState: 'power_off',
          cellularNetworkType: 'UNKNOWN',
          iwlanRegistered: false,
          imsRegistered: false,
          imsRegistrationTech: 'none',
          wifiCallingEnabled: false,
          wifiCallingRegistered: false,
        },
        {
          id: 4,
          slot: activeSlot1Iccid === '89000000000000000004' ? 1 : -1,
          label: 'vodafone UK',
          active: activeSlot1Iccid === '89000000000000000004',
          iccid: '89000000000000000004',
          phoneNumber: '+447000000001',
          phoneNumberSource: 'subscription_manager',
          phoneAccountId: activeSlot1Iccid === '89000000000000000004' ? '4' : null,
          cellularState: activeSlot1Iccid === '89000000000000000004' ? 'power_off' : 'inactive',
          cellularNetworkType: activeSlot1Iccid === '89000000000000000004' ? 'IWLAN' : 'UNKNOWN',
          iwlanRegistered: activeSlot1Iccid === '89000000000000000004',
          imsRegistered: activeSlot1Iccid === '89000000000000000004',
          imsRegistrationTech: activeSlot1Iccid === '89000000000000000004' ? 'iwlan' : 'none',
          wifiCallingEnabled: true,
          wifiCallingRegistered: activeSlot1Iccid === '89000000000000000004',
        },
        {
          id: 2,
          slot: activeSlot1Iccid === '89000000000000000002' ? 1 : -1,
          label: 'DITO',
          active: activeSlot1Iccid === '89000000000000000002',
          iccid: '89000000000000000002',
          phoneNumber: '+639000000001',
          phoneNumberSource: 'sub_info',
          phoneAccountId: activeSlot1Iccid === '89000000000000000002' ? '2' : null,
          cellularState: activeSlot1Iccid === '89000000000000000002' ? 'in_service' : 'inactive',
          cellularNetworkType: activeSlot1Iccid === '89000000000000000002' ? 'LTE' : 'UNKNOWN',
          iwlanRegistered: false,
          imsRegistered: false,
          imsRegistrationTech: 'none',
          wifiCallingEnabled: false,
          wifiCallingRegistered: false,
        },
      ];
      hostWs.send(
        JSON.stringify({
          v: 2,
          t: 'result',
          id: msg.id,
          ok: true,
          data: {
            call: { state: 'idle', number: '', at: Date.now(), phase: 'idle', precise: true, foreground: 'idle', background: 'idle', ringing: 'idle', subscriptionId: null },
            subscriptions: subs,
            highestSmsId: 10,
            switchCapability: { method: 'stk_ui', available: true, locked: false, reason: 'ok' },
          },
        })
      );
    } else if (msg.op === 'history') {
      const messages = msg.args.afterId < 10
        ? [{ id: 10, number: '+15551234567', body: 'VOXI code 1234', date: Date.now(), type: 1, subscriptionId: activeSlot1SubId }]
        : [];
      hostWs.send(JSON.stringify({ v: 2, t: 'result', id: msg.id, ok: true, data: { messages, nextId: 0 } }));
    } else if (msg.op === 'switch_profile') {
      if (msg.args.targetLabel === 'DITO1') {
        activeSlot1Iccid = '89000000000000000002';
        activeSlot1SubId = 2;
      }
      hostWs.send(JSON.stringify({ v: 2, t: 'result', id: msg.id, ok: true, data: { accepted: true, matched: true, detail: 'switched' } }));
    } else if (msg.op === 'dial' || msg.op === 'send') {
      hostWs.send(JSON.stringify({ v: 2, t: 'result', id: msg.id, ok: true, data: { accepted: true, subscriptionId: msg.args.subscriptionId } }));
    }
  });

  try {
    // Wait for host-a sync
    for (let i = 0; i < 40; i++) {
      const st = await fetch(`${baseUrl}/api/hosts/host-a/status`, { headers: authHeaders }).then(r => r.json());
      if (st.host?.connected) break;
      await new Promise(r => setTimeout(r, 50));
    }

    // 1. Check profiles merge & host isolation
    const pA = await fetch(`${baseUrl}/api/hosts/host-a/profiles`, { headers: authHeaders }).then(r => r.json());
    const pB = await fetch(`${baseUrl}/api/hosts/host-b/profiles`, { headers: authHeaders }).then(r => r.json());
    assert.equal(pA.profiles.length, 3);
    assert.equal(pB.profiles.length, 0);

    const voxi = pA.profiles.find(p => p.id === 'voxi');
    const dito1 = pA.profiles.find(p => p.id === 'dito1');
    assert.equal(voxi.active, true);
    assert.equal(voxi.wifiCallingRegistered, true);
    assert.equal(dito1.active, false);

    // 2. Manual profile binding on host-b does NOT leak to host-a
    const putRes = await fetch(`${baseUrl}/api/hosts/host-b/profiles/custom1`, {
      method: 'PUT',
      headers: authHeaders,
      body: JSON.stringify({ label: 'Custom B', phoneNumber: '+8613800138000', slot: 0 }),
    }).then(r => r.json());
    assert.equal(putRes.ok, true);
    const pA2 = await fetch(`${baseUrl}/api/hosts/host-a/profiles`, { headers: authHeaders }).then(r => r.json());
    assert.equal(pA2.profiles.some(p => p.id === 'custom1'), false);

    // 3. Attempting to dial or send SMS on INACTIVE profile dito1 MUST FAIL (no silent fallback!)
    const badDial = await fetch(`${baseUrl}/api/hosts/host-a/call/dial`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ number: '+15559990000', profileId: 'dito1' }),
    });
    assert.equal(badDial.status, 400);
    const badDialBody = await badDial.json();
    assert.match(badDialBody.error, /未激活/);

    const badSms = await fetch(`${baseUrl}/api/hosts/host-a/sms`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ number: '+15559990000', body: 'hi', profileId: 'dito1' }),
    });
    assert.equal(badSms.status, 400);

    // 4. Dialing active profile voxi passes exact subscriptionId=4
    const okDial = await fetch(`${baseUrl}/api/hosts/host-a/call/dial`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ number: '+15559990000', profileId: 'voxi' }),
    }).then(r => r.json());
    assert.equal(okDial.ok, true);
    const lastDial = dispatched.filter(d => d.op === 'dial').at(-1);
    assert.equal(lastDial.args.subscriptionId, 4);

    // Emit call events and verify call history keeps attribution snapshot
    hostWs.send(
      JSON.stringify({
        v: 2,
        t: 'event',
        event: 'call',
        eventId: 'e1',
        data: { state: 'offhook', number: '+15559990000', at: Date.now(), phase: 'active', precise: true, foreground: 'active', background: 'idle', ringing: 'idle', subscriptionId: 4 },
      })
    );
    hostWs.send(
      JSON.stringify({
        v: 2,
        t: 'event',
        event: 'call',
        eventId: 'e2',
        data: { state: 'idle', number: '+15559990000', at: Date.now(), phase: 'idle', precise: true, foreground: 'idle', background: 'idle', ringing: 'idle', subscriptionId: 4 },
      })
    );
    await new Promise(r => setTimeout(r, 80));
    const callsRes = await fetch(`${baseUrl}/api/hosts/host-a/calls?localProfileId=voxi`, { headers: authHeaders }).then(r => r.json());
    assert.equal(callsRes.calls.length, 1);
    assert.equal(callsRes.calls[0].localNumber, '+447000000001');
    assert.equal(callsRes.calls[0].localProfileId, 'voxi');

    // 5. SMS attribution snapshot & filter by localProfileId
    const smsVoxi = await fetch(`${baseUrl}/api/hosts/host-a/sms?localProfileId=voxi`, { headers: authHeaders }).then(r => r.json());
    assert.equal(smsVoxi.messages.length, 1);
    assert.equal(smsVoxi.messages[0].localNumber, '+447000000001');
    assert.equal(smsVoxi.messages[0].localLabel, 'VOXI');

    const smsDito = await fetch(`${baseUrl}/api/hosts/host-a/sms?localProfileId=dito1`, { headers: authHeaders }).then(r => r.json());
    assert.equal(smsDito.messages.length, 0);

    // 6. Switch requires explicit confirm=true
    const noConfirm = await fetch(`${baseUrl}/api/hosts/host-a/profiles/dito1/switch`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({}),
    });
    assert.equal(noConfirm.status, 400);

    const doSwitch = await fetch(`${baseUrl}/api/hosts/host-a/profiles/dito1/switch`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ confirm: true }),
    }).then(r => r.json());
    assert.equal(doSwitch.ok, true);
    assert.equal(doSwitch.switched, true);
    assert.equal(doSwitch.profile.active, true);
    assert.equal(doSwitch.profile.subscriptionId, 2);
  } finally {
    hostWs.close();
    await app.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('store remains backward-compatible with legacy SMS and call rows without attribution snapshots', () => {
  const dir = mkdtempSync(join(tmpdir(), 'phonelink-legacy-'));
  try {
    const store = createStore(join(dir, 'legacy.db'));
    store.upsertSms('demo', { id: 1, number: '+10086', body: 'legacy', date: 1000, type: 1, subscriptionId: 1 });
    const sms = store.listSms('demo');
    assert.equal(sms.messages.length, 1);
    assert.equal(sms.messages[0].localNumber, '');
    assert.equal(sms.messages[0].localProfileId, '');

    // Existing snapshot row must NEVER be overwritten by backfill
    store.upsertSms(
      'demo',
      { id: 2, number: '+10086', body: 'with snapshot', date: 2000, type: 1, subscriptionId: 1 },
      { localNumber: '+15559998888', localIccid: '89000000000000000099', localLabel: 'OldCard', localProfileId: 'old_card' }
    );

    const changed = store.backfillSmsAttribution('demo', 1, {
      localNumber: '+8613800000001',
      localIccid: '89000000000000000001',
      localLabel: '中国电信',
      localProfileId: 'ct',
    });
    assert.equal(changed, 1);

    const ctList = store.listSms('demo', { localProfileId: 'ct' });
    assert.equal(ctList.messages.length, 1);
    assert.equal(ctList.messages[0].id, 1);
    assert.equal(ctList.messages[0].localNumber, '+8613800000001');
    assert.equal(ctList.messages[0].localLabel, '中国电信');

    const oldList = store.listSms('demo', { localProfileId: 'old_card' });
    assert.equal(oldList.messages.length, 1);
    assert.equal(oldList.messages[0].id, 2);
    assert.equal(oldList.messages[0].localNumber, '+15559998888');
    store.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('upsertSms updates a row instead of dropping it when Android reuses the same SMS _id', () => {
  const dir = mkdtempSync(join(tmpdir(), 'phonelink-sms-id-reuse-'));
  try {
    const store = createStore(join(dir, 'reuse.db'));

    // Message A arrives and is stored under _id 115, already read (notified).
    store.upsertSms('demo', { id: 115, number: '+10086', body: 'message A', date: 1000, type: 1, subscriptionId: 1 });
    const beforeB = store.listSms('demo');
    assert.equal(beforeB.messages[0].body, 'message A');

    // The phone deletes message A, then a genuinely different message B arrives and
    // Android's non-AUTOINCREMENT sms._id reuses 115 for it.
    const result = store.upsertSms('demo', { id: 115, number: '+447000000002', body: 'message B', date: 2000, type: 1, subscriptionId: 1 });

    assert.equal(result.isNewIncoming, true, 'message B must be treated as a new incoming SMS, not silently dropped');
    assert.equal(result.message.body, 'message B');

    const afterB = store.listSms('demo');
    assert.equal(afterB.messages.length, 1, 'id 115 must now hold message B, not both A and B');
    assert.equal(afterB.messages[0].body, 'message B');
    assert.equal(afterB.messages[0].number, '+447000000002');

    // Re-delivering the exact same message B again (e.g. a retried sync) must stay a no-op:
    // it is a true duplicate, not a reused id, so it must not re-trigger a notification.
    const redelivered = store.upsertSms('demo', { id: 115, number: '+447000000002', body: 'message B', date: 2000, type: 1, subscriptionId: 1 });
    assert.equal(redelivered.isNewIncoming, false, 'an identical re-delivery of the same message must not notify again');

    store.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('switch_profile uses independent timeout budget, rejects missing ICCID, and separates activation from IWLAN-only non-registered state', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'phonelink-switch-budget-'));
  const cfg = makeConfig(dir);
  // Intentionally set normal requestTimeoutMs to 300ms (< switch delay 500ms) to prove independent switch budget works
  cfg.telephony.requestTimeoutMs = 300;
  cfg.hosts[0].profiles.push({
    id: 'no-iccid',
    label: 'NoICCID',
    phoneNumber: '+639000000002',
    iccid: '',
    slot: 1,
    switchTarget: 'NoICCID',
  });

  const app = createApp(cfg, { enableWebRtc: false });
  await app.start();
  const port = app.server.address().port;
  const baseUrl = `http://127.0.0.1:${port}`;
  const authHeaders = { Authorization: `Bearer ${API_TOKEN}`, 'Content-Type': 'application/json' };

  let activeIccid = '89000000000000000004';
  const hostWs = new WebSocket(`ws://127.0.0.1:${port}/ws/host`);
  await new Promise(resolve => hostWs.once('open', resolve));
  hostWs.send(JSON.stringify({ v: 2, t: 'auth', hostId: 'host-a', token: TOKEN_A }));

  hostWs.on('message', raw => {
    const msg = JSON.parse(raw.toString());
    if (msg.t !== 'request') return;
    if (msg.op === 'status') {
      const subs = [
        {
          id: 4,
          slot: activeIccid === '89000000000000000004' ? 1 : -1,
          label: 'VOXI',
          active: activeIccid === '89000000000000000004',
          iccid: '89000000000000000004',
          phoneNumber: '+447000000001',
          phoneAccountId: activeIccid === '89000000000000000004' ? '4' : null,
          cellularState: activeIccid === '89000000000000000004' ? 'power_off' : 'inactive',
          iwlanRegistered: activeIccid === '89000000000000000004',
          imsRegistered: false,
          imsRegistrationTech: 'none',
          wifiCallingEnabled: true,
          wifiCallingRegistered: false,
        },
        {
          id: 2,
          slot: activeIccid === '89000000000000000002' ? 1 : -1,
          label: 'DITO1',
          active: activeIccid === '89000000000000000002',
          iccid: '89000000000000000002',
          phoneNumber: '+639000000001',
          phoneAccountId: activeIccid === '89000000000000000002' ? '2' : null,
          cellularState: activeIccid === '89000000000000000002' ? 'power_off' : 'inactive',
          // IWLAN connected, IMS NOT registered -> MUST NOT be treated as serviceReady!
          iwlanRegistered: activeIccid === '89000000000000000002',
          imsRegistered: false,
          imsRegistrationTech: 'none',
          wifiCallingEnabled: true,
          wifiCallingRegistered: false,
        },
      ];
      hostWs.send(
        JSON.stringify({
          v: 2,
          t: 'result',
          id: msg.id,
          ok: true,
          data: {
            call: { state: 'idle', number: '', at: Date.now(), phase: 'idle', precise: true, foreground: 'idle', background: 'idle', ringing: 'idle', subscriptionId: null },
            subscriptions: subs,
            highestSmsId: 0,
            switchCapability: { method: 'stk_ui', available: true, locked: false, reason: 'ok' },
          },
        })
      );
    } else if (msg.op === 'history') {
      hostWs.send(JSON.stringify({ v: 2, t: 'result', id: msg.id, ok: true, data: { messages: [], nextId: 0 } }));
    } else if (msg.op === 'switch_profile') {
      // Delay 500ms (> 300ms default requestTimeoutMs) to verify independent switch timeout budget
      setTimeout(() => {
        activeIccid = msg.args.expectedIccid;
        hostWs.send(
          JSON.stringify({
            v: 2,
            t: 'result',
            id: msg.id,
            ok: true,
            data: { accepted: true, matched: true, slot: msg.args.slot, activeSubId: 2, activeIccid, detail: 'switched' },
          })
        );
      }, 500);
    }
  });

  try {
    for (let i = 0; i < 40; i++) {
      const st = await fetch(`${baseUrl}/api/hosts/host-a/status`, { headers: authHeaders }).then(r => r.json());
      if (st.host?.connected) break;
      await new Promise(r => setTimeout(r, 30));
    }

    // 1. Missing ICCID must be rejected
    const noIccidRes = await fetch(`${baseUrl}/api/hosts/host-a/profiles/no-iccid/switch`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ confirm: true }),
    });
    assert.equal(noIccidRes.status, 400);
    const noIccidBody = await noIccidRes.json();
    assert.match(noIccidBody.error, /ICCID/);

    // 2. Switch exceeds default 300ms timeout but succeeds under independent budget; IWLAN-only reports not serviceReady
    const switchPromise = fetch(`${baseUrl}/api/hosts/host-a/profiles/dito1/switch`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ confirm: true, timeoutMs: 10000, registrationWaitMs: 150 }),
    });

    // While switching is in progress, dialing must be rejected
    await new Promise(r => setTimeout(r, 80));
    const midDial = await fetch(`${baseUrl}/api/hosts/host-a/call/dial`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ number: '+15559990000', profileId: 'voxi' }),
    });
    assert.equal(midDial.status, 400);
    const midDialBody = await midDial.json();
    assert.match(midDialBody.error, /正在切换/);

    const swRes = await switchPromise.then(r => r.json());
    assert.equal(swRes.ok, true);
    assert.equal(swRes.activated, true);
    assert.equal(swRes.serviceReady, false);
    assert.equal(swRes.registrationState, 'iwlan_only');
    assert.equal(swRes.registrationTimedOut, true);
  } finally {
    hostWs.close();
    await app.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
