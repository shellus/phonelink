import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import WebSocket from 'ws';
import { loadConfig } from '../server/config.js';
import { validateDeviceAudio } from '../server/diagnostics.js';
import { createApp } from '../server/index.js';
import { ICCID_RE, sameIccid, validateProfileId, validateRequest } from '../server/protocol.js';

const API_TOKEN = 'e'.repeat(64);
const HOST_TOKEN = 'f'.repeat(64);

test('validateProfileId and validateRequest accept uppercase hex-padded ICCID profileIds', () => {
  const hexProfileId = 'iccid:8986000000000000000F';
  assert.equal(validateProfileId(hexProfileId), hexProfileId);
  assert.equal(validateProfileId('iccid:898600000000000000aF'), 'iccid:898600000000000000aF');

  const dialReq = validateRequest({
    id: 'dial-hex-1',
    op: 'dial',
    args: { number: '10086', profileId: hexProfileId },
  });
  assert.equal(dialReq.args.profileId, hexProfileId);

  const sendReq = validateRequest({
    id: 'send-hex-1',
    op: 'send',
    args: { number: '10086', body: 'test', profileId: hexProfileId },
  });
  assert.equal(sendReq.args.profileId, hexProfileId);

  assert.throws(() => validateProfileId(''), /profileId 格式无效/);
  assert.throws(() => validateProfileId('iccid:bad$id'), /profileId 格式无效/);
  assert.throws(() => validateProfileId('a'.repeat(65)), /profileId 格式无效/);

  assert.equal(ICCID_RE.test('8986000000000000000F'), true);
  assert.equal(ICCID_RE.test('8986000000000000000f'), true);
  assert.equal(ICCID_RE.test('8986000000000000000G'), false);
  assert.equal(ICCID_RE.test('89860000000000000'), false);
  assert.equal(sameIccid('8986000000000000000f', '8986000000000000000F'), true);
  assert.equal(sameIccid('8986000000000000000F', '89860000000000000001'), false);
});

test('loadConfig accepts 18-22 char hex-padded ICCIDs and rejects non-hex ICCIDs', () => {
  const dir = mkdtempSync(join(tmpdir(), 'phonelink-hex-cfg-'));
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
    token: "${HOST_TOKEN}"
    profiles:
      - id: CMCC-1
        label: China Mobile
        phoneNumber: "+8613800000001"
        iccid: "8986000000000000000f"
        slot: 0
`
    );
    const cfg = loadConfig(validPath, dir);
    assert.equal(cfg.hosts[0].profiles[0].id, 'CMCC-1');
    assert.equal(cfg.hosts[0].profiles[0].iccid, '8986000000000000000f');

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
    token: "${HOST_TOKEN}"
    profiles:
      - id: cmcc
        iccid: "8986000000000000000G"
`
    );
    assert.throws(() => loadConfig(badPath, dir), /18–22 位数字或十六进制字符/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('hex-padded SIM ICCID supports dial/send via iccid:...F and case-insensitive manual binding', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'phonelink-hex-e2e-'));
  const config = {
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
    hosts: [{ id: 'demo', name: 'Demo Phone', token: HOST_TOKEN, profiles: [] }],
  };

  const app = createApp(config, { enableWebRtc: false });
  await app.start();
  const port = app.server.address().port;
  const baseUrl = `http://127.0.0.1:${port}`;
  const authHeaders = { Authorization: `Bearer ${API_TOKEN}`, 'Content-Type': 'application/json' };
  const dispatched = [];

  const hostWs = new WebSocket(`ws://127.0.0.1:${port}/ws/host`);
  await new Promise(resolve => hostWs.once('open', resolve));
  hostWs.on('message', raw => {
    const msg = JSON.parse(raw.toString());
    if (msg.t !== 'request') return;
    dispatched.push({ op: msg.op, args: msg.args });
    if (msg.op === 'status') {
      hostWs.send(
        JSON.stringify({
          v: 2,
          t: 'result',
          id: msg.id,
          ok: true,
          data: {
            call: { state: 'idle', number: '', at: Date.now(), phase: 'idle', precise: true, foreground: 'idle' },
            subscriptions: [
              {
                id: 7,
                slot: 0,
                label: 'China Mobile',
                active: true,
                iccid: '8986000000000000000F',
                phoneNumber: '+8613800000007',
                phoneNumberSource: 'sub_info',
                phoneAccountId: '7',
                cellularState: 'in_service',
                cellularNetworkType: 'LTE',
              },
            ],
            highestSmsId: 0,
          },
        })
      );
    } else if (msg.op === 'history') {
      hostWs.send(JSON.stringify({ v: 2, t: 'result', id: msg.id, ok: true, data: { messages: [], nextId: 0 } }));
    } else if (msg.op === 'dial' || msg.op === 'send') {
      hostWs.send(JSON.stringify({ v: 2, t: 'result', id: msg.id, ok: true, data: { accepted: true, subscriptionId: msg.args.subscriptionId } }));
    }
  });
  hostWs.send(JSON.stringify({ v: 2, t: 'auth', hostId: 'demo', token: HOST_TOKEN }));

  try {
    for (let i = 0; i < 40; i++) {
      if (app.hostManager.getHostState('demo').connected) break;
      await new Promise(r => setTimeout(r, 50));
    }
    assert.equal(app.hostManager.getHostState('demo').connected, true);

    const profilesRes = await fetch(`${baseUrl}/api/hosts/demo/profiles`, { headers: authHeaders }).then(r => r.json());
    assert.equal(profilesRes.profiles.length, 1);
    assert.equal(profilesRes.profiles[0].id, 'iccid:8986000000000000000F');

    // 1. Dial directly using device-emitted uppercase hex profileId
    const dialRes = await fetch(`${baseUrl}/api/hosts/demo/call/dial`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ number: '10086', profileId: 'iccid:8986000000000000000F' }),
    });
    assert.equal(dialRes.status, 200);
    const dialData = await dialRes.json();
    assert.equal(dialData.ok, true);
    assert.equal(dispatched.find(d => d.op === 'dial')?.args.subscriptionId, 7);

    // 2. Bind manual profile with lowercase hex ICCID -> matches live uppercase ICCID without duplicating
    const putRes = await fetch(`${baseUrl}/api/hosts/demo/profiles/cmcc`, {
      method: 'PUT',
      headers: authHeaders,
      body: JSON.stringify({ label: '中国移动', phoneNumber: '+8613800000007', iccid: '8986000000000000000f', slot: 0 }),
    });
    assert.equal(putRes.status, 200);
    const afterBind = await fetch(`${baseUrl}/api/hosts/demo/profiles`, { headers: authHeaders }).then(r => r.json());
    assert.equal(afterBind.profiles.length, 1);
    assert.equal(afterBind.profiles[0].id, 'cmcc');
    assert.equal(afterBind.profiles[0].active, true);
    assert.equal(afterBind.profiles[0].subscriptionId, 7);

    // 3. Send SMS using bound profile with case-different ICCID succeeds
    const sendRes = await fetch(`${baseUrl}/api/hosts/demo/sms`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ number: '10086', body: 'CXLL', profileId: 'cmcc' }),
    });
    assert.equal(sendRes.status, 200);
    assert.equal((await sendRes.json()).ok, true);

    // 4. Editing a profile whose ID contains uppercase hex characters works via PUT
    const hexIdPut = await fetch(`${baseUrl}/api/hosts/demo/profiles/${encodeURIComponent('iccid:8986000000000000000F')}`, {
      method: 'PUT',
      headers: authHeaders,
      body: JSON.stringify({ label: '中国移动（原卡）', iccid: '8986000000000000000F', slot: 0 }),
    });
    assert.equal(hexIdPut.status, 200);
    assert.equal((await hexIdPut.json()).ok, true);

    // 5. Reject non-hex ICCID on profile upsert
    const badPut = await fetch(`${baseUrl}/api/hosts/demo/profiles/badsim`, {
      method: 'PUT',
      headers: authHeaders,
      body: JSON.stringify({ label: 'Bad', iccid: '8986000000000000000G' }),
    });
    assert.equal(badPut.status, 400);
    assert.match((await badPut.json()).error, /18–22 位数字或十六进制字符/);

    hostWs.close();
  } finally {
    await app.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('validateDeviceAudio and hostManager accept missing-incall-music downlink-only diagnostics without host error', async () => {
  const sample = {
    receivedFrames: 150,
    receivedNonSilent: 90,
    writtenFrames: 0,
    writtenNonSilent: 0,
    queueDrops: 150,
    receivedLevel: 0.15,
    writtenLevel: 0,
    gate: 'missing-incall-music',
    mode: 2,
    route: 18,
    output: 13,
    outputFlags: 0x2,
    profileVerified: false,
    session: 89,
    txReopens: 1,
  };
  const validated = validateDeviceAudio(sample);
  assert.equal(validated.gate, 'missing-incall-music');
  assert.equal(validated.output, 13);
  assert.equal(validated.outputFlags, 2);
  assert.equal(validated.profileVerified, false);
  assert.throws(() => validateDeviceAudio({ ...sample, gate: 'invalid-gate' }), /gate/);

  const dir = mkdtempSync(join(tmpdir(), 'phonelink-audio-diag-'));
  const app = createApp(
    {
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
      hosts: [{ id: 'demo', name: 'Demo Phone', token: HOST_TOKEN, profiles: [] }],
    },
    { enableWebRtc: false }
  );
  await app.start();
  const port = app.server.address().port;

  const hostWs = new WebSocket(`ws://127.0.0.1:${port}/ws/host`);
  await new Promise(resolve => hostWs.once('open', resolve));
  hostWs.on('message', raw => {
    const msg = JSON.parse(raw.toString());
    if (msg.t !== 'request') return;
    if (msg.op === 'status') {
      hostWs.send(
        JSON.stringify({
          v: 2,
          t: 'result',
          id: msg.id,
          ok: true,
          data: {
            call: { state: 'offhook', number: '10086', at: Date.now(), phase: 'active', precise: true, foreground: 'active' },
            subscriptions: [],
            highestSmsId: 0,
          },
        })
      );
    } else if (msg.op === 'history') {
      hostWs.send(JSON.stringify({ v: 2, t: 'result', id: msg.id, ok: true, data: { messages: [], nextId: 0 } }));
    }
  });
  hostWs.send(JSON.stringify({ v: 2, t: 'auth', hostId: 'demo', token: HOST_TOKEN }));

  try {
    for (let i = 0; i < 40; i++) {
      if (app.hostManager.getHostState('demo').connected) break;
      await new Promise(r => setTimeout(r, 50));
    }
    hostWs.send(
      JSON.stringify({
        v: 2,
        t: 'event',
        event: 'media_diagnostics',
        eventId: 'diag-missing-1',
        data: sample,
      })
    );
    await new Promise(r => setTimeout(r, 80));

    const hostState = app.hostManager.getHostState('demo');
    assert.equal(hostState.connected, true);
    assert.equal(hostState.error, null);
    const diag = app.hostManager.mediaDiagnostics('demo');
    assert.equal(diag.gate, 'missing-incall-music');
    assert.equal(diag.output, 13);
    assert.equal(diag.outputFlags, 2);
    assert.equal(diag.writtenFrames, 0);

    hostWs.close();
  } finally {
    await app.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
