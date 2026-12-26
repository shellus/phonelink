import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import WebSocket from 'ws';
import { createApp } from '../server/index.js';
import { createStore } from '../server/store.js';

const API_TOKEN = 'c'.repeat(64);
const HOST_TOKEN = 'd'.repeat(64);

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
    hosts: [{ id: 'sim-host', name: 'Dual-SIM Host', token: HOST_TOKEN, profiles: [] }],
  };
}

async function waitFor(predicate, timeoutMs = 4000, label = 'condition') {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise(r => setTimeout(r, 25));
  }
  throw new Error(`Timed out waiting for ${label}`);
}

test('store.observeCall preserves SQLite number when idle clears call.number, and backfillCallNumbers fills only empty rows by direction+window', () => {
  const dir = mkdtempSync(join(tmpdir(), 'phonelink-caller-id-store-'));
  try {
    const store = createStore(join(dir, 'calls.db'));
    const t0 = Date.now();

    // 1. Ringing starts with empty number, updates mid-ringing, answers, then ends with empty number on idle
    store.observeCall('sim-host', { state: 'ringing', number: '', at: t0, phase: 'incoming', foreground: 'idle', subscriptionId: 1 });
    assert.equal(store.listCalls('sim-host').calls[0].number, '');

    store.observeCall('sim-host', {
      state: 'ringing',
      number: '+8613800138000',
      at: t0 + 60,
      phase: 'incoming',
      foreground: 'idle',
      subscriptionId: 1,
    });
    assert.equal(store.listCalls('sim-host').calls[0].number, '+8613800138000');

    store.observeCall('sim-host', {
      state: 'offhook',
      number: '+8613800138000',
      at: t0 + 1000,
      phase: 'active',
      foreground: 'active',
      subscriptionId: 1,
    });
    store.observeCall('sim-host', {
      state: 'idle',
      number: '',
      at: t0 + 5000,
      phase: 'idle',
      foreground: 'idle',
      disconnectCause: 2,
      subscriptionId: 1,
    });
    const call1 = store.listCalls('sim-host').calls[0];
    assert.equal(call1.number, '+8613800138000', 'idle with empty number MUST NOT wipe recorded SQLite number');
    assert.equal(call1.direction, 'incoming');
    assert.ok(call1.endedAt > 0);

    // 2. Un-numbered incoming call (e.g. missed call on secondary SIM) + un-numbered screen-dialed outgoing call
    store.observeCall('sim-host', { state: 'ringing', number: '', at: Date.now(), phase: 'incoming', foreground: 'idle', subscriptionId: 1 });
    store.observeCall('sim-host', { state: 'idle', number: '', at: Date.now() + 200, phase: 'idle', foreground: 'idle', subscriptionId: 1 });
    const unnumberedIncoming = store.listCalls('sim-host').calls[0];
    assert.equal(unnumberedIncoming.number, '');
    assert.equal(unnumberedIncoming.direction, 'incoming');

    store.observeCall('sim-host', { state: 'offhook', number: '', at: Date.now(), phase: 'dialing', foreground: 'dialing', subscriptionId: 4 });
    store.observeCall('sim-host', { state: 'idle', number: '', at: Date.now() + 300, phase: 'idle', foreground: 'idle', subscriptionId: 4 });
    const unnumberedOutgoing = store.listCalls('sim-host').calls[0];
    assert.equal(unnumberedOutgoing.number, '');
    assert.equal(unnumberedOutgoing.direction, 'outgoing');

    // Backfill with mixed call_log entries:
    // - call1's own log entry (+8613800138000) is already claimed by call1 and must NOT bleed into adjacent empty call
    // - wrong direction or outside 10s window or sentinel "-1" must be ignored
    // - existing non-empty call1 must NEVER be overwritten
    const updated = store.backfillCallNumbers('sim-host', [
      { number: '+8613800138000', type: 1, date: call1.startedAt, duration: 4, subscriptionId: 1 },
      { number: '-1', type: 3, date: unnumberedIncoming.startedAt, duration: 0, subscriptionId: 1 },
      { number: '+8617700001111', type: 3, date: unnumberedIncoming.startedAt + 1200, duration: 0, subscriptionId: 1 },
      { number: '+8610010', type: 2, date: unnumberedOutgoing.startedAt - 800, duration: 15, subscriptionId: 4 },
      { number: '+8618888888888', type: 1, date: unnumberedIncoming.startedAt + 60_000, duration: 5, subscriptionId: 1 },
    ]);
    assert.equal(updated, 2, 'only the two empty-number calls within direction+10s window are backfilled');

    const rows = store.listCalls('sim-host').calls;
    const byId = new Map(rows.map(r => [r.id, r]));
    assert.equal(byId.get(call1.id).number, '+8613800138000', 'existing non-empty number must never be overwritten');
    assert.equal(byId.get(unnumberedIncoming.id).number, '+8617700001111', 'missed incoming call (type 3) backfilled');
    assert.equal(byId.get(unnumberedOutgoing.id).number, '+8610010', 'screen-dialed outgoing call (type 2) backfilled');

    // Attempt to overwrite existing non-empty call with a different number at exact timestamp -> 0 changes
    assert.equal(
      store.backfillCallNumbers('sim-host', [
        { number: '+8699999999999', type: 1, date: call1.startedAt, duration: 4, subscriptionId: 1 },
      ]),
      0,
      'must never modify any row that already has a non-empty number'
    );
    assert.equal(store.listCalls('sim-host').calls.find(r => r.id === call1.id).number, '+8613800138000');

    // Re-running backfill is idempotent (0 changes)
    assert.equal(
      store.backfillCallNumbers('sim-host', [
        { number: '+8617700001111', type: 3, date: unnumberedIncoming.startedAt + 1200, duration: 0, subscriptionId: 1 },
      ]),
      0
    );

    store.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('E2E: delayed ringing caller ID emits updateOnly alert, idle clears live number without clobbering DB, call_log & status.recentCallLog backfill empty calls', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'phonelink-caller-id-e2e-'));
  const app = createApp(makeConfig(dir), { enableWebRtc: false });
  await app.start();
  const port = app.server.address().port;
  const baseUrl = `http://127.0.0.1:${port}`;
  const authHeaders = { Authorization: `Bearer ${API_TOKEN}` };

  let statusRecentCallLog = undefined; // First connect simulates legacy host without recentCallLog

  function connectMockHost() {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws/host`);
    ws.on('message', raw => {
      const msg = JSON.parse(raw.toString());
      if (msg.t !== 'request') return;
      if (msg.op === 'status') {
        const data = {
          call: { state: 'idle', number: '', at: Date.now(), phase: 'idle', precise: true, foreground: 'idle', ringing: 'idle', background: 'idle' },
          subscriptions: [
            { id: 1, slot: 0, label: '中国电信', active: true, iccid: '89860300000000000001', phoneNumber: '+8618900000001' },
            { id: 4, slot: 1, label: 'VOXI', active: true, iccid: '89441000000000000004', phoneNumber: '+447700900004' },
          ],
          highestSmsId: 0,
        };
        if (statusRecentCallLog !== undefined) {
          data.recentCallLog = statusRecentCallLog;
        }
        ws.send(JSON.stringify({ v: 2, t: 'result', id: msg.id, ok: true, data }));
      } else if (msg.op === 'history') {
        ws.send(JSON.stringify({ v: 2, t: 'result', id: msg.id, ok: true, data: { messages: [], nextId: 0 } }));
      }
    });
    return new Promise(resolve => {
      ws.once('open', () => {
        ws.send(JSON.stringify({ v: 2, t: 'auth', hostId: 'sim-host', token: HOST_TOKEN }));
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
    await waitFor(() => app.hostManager.getHostState('sim-host').connected, 4000, 'host connected (legacy status)');

    // 1. Incoming call: precise ringing arrives first with number="", 50ms later real number arrives
    const tRing = Date.now();
    hostWs.send(
      JSON.stringify({
        v: 2,
        t: 'event',
        event: 'call',
        eventId: 'call-1-ring-empty',
        data: { state: 'ringing', number: '', at: tRing, subscriptionId: 1, phase: 'incoming', precise: true, ringing: 'incoming', foreground: 'idle', background: 'idle' },
      })
    );
    await waitFor(() => clientEvents.some(e => e.t === 'alert' && e.kind === 'incoming_call'), 3000, 'initial incoming alert');

    hostWs.send(
      JSON.stringify({
        v: 2,
        t: 'event',
        event: 'call',
        eventId: 'call-1-ring-number',
        data: { state: 'ringing', number: '+8613800138000', at: tRing + 50, subscriptionId: 1, phase: 'incoming', precise: true, ringing: 'incoming', foreground: 'idle', background: 'idle' },
      })
    );
    await waitFor(
      () => clientEvents.filter(e => e.t === 'alert' && e.kind === 'incoming_call').length === 2,
      3000,
      'updated incoming alert'
    );

    const callAlerts = clientEvents.filter(e => e.t === 'alert' && e.kind === 'incoming_call');
    assert.equal(callAlerts[0].number, '');
    assert.equal(callAlerts[0].updateOnly, undefined);
    assert.match(callAlerts[0].title, /未知号码/);
    assert.equal(callAlerts[1].number, '+8613800138000');
    assert.equal(callAlerts[1].updateOnly, true);
    assert.match(callAlerts[1].title, /\+8613800138000/);

    // Duplicate ringing with same number must NOT emit a 3rd alert
    hostWs.send(
      JSON.stringify({
        v: 2,
        t: 'event',
        event: 'call',
        eventId: 'call-1-ring-dup',
        data: { state: 'ringing', number: '+8613800138000', at: tRing + 90, subscriptionId: 1, phase: 'incoming', precise: true, ringing: 'incoming', foreground: 'idle', background: 'idle' },
      })
    );
    await new Promise(r => setTimeout(r, 80));
    assert.equal(clientEvents.filter(e => e.t === 'alert' && e.kind === 'incoming_call').length, 2);

    // Call ends with idle and empty number -> live host.call.number becomes "" while DB preserves "+8613800138000"
    hostWs.send(
      JSON.stringify({
        v: 2,
        t: 'event',
        event: 'call',
        eventId: 'call-1-idle',
        data: { state: 'idle', number: '', at: tRing + 3000, subscriptionId: 1, phase: 'idle', precise: true, ringing: 'idle', foreground: 'idle', background: 'idle', disconnectCause: 2 },
      })
    );
    await waitFor(() => app.hostManager.getHostState('sim-host').call.state === 'idle', 3000, 'call 1 idle');
    assert.equal(app.hostManager.getHostState('sim-host').call.number, '');

    const callsAfter1 = await fetch(`${baseUrl}/api/hosts/sim-host/calls`, { headers: authHeaders }).then(r => r.json());
    assert.equal(callsAfter1.calls.length, 1);
    assert.equal(callsAfter1.calls[0].number, '+8613800138000');

    // 2. Screen-dialed outgoing call (number="") ends -> host sends call_log event -> server backfills number
    const tOut = Date.now();
    hostWs.send(
      JSON.stringify({
        v: 2,
        t: 'event',
        event: 'call',
        eventId: 'call-2-dial',
        data: { state: 'offhook', number: '', at: tOut, subscriptionId: 4, phase: 'dialing', precise: true, ringing: 'idle', foreground: 'dialing', background: 'idle' },
      })
    );
    await waitFor(() => app.hostManager.getHostState('sim-host').call.state === 'offhook', 3000, 'call 2 offhook');
    hostWs.send(
      JSON.stringify({
        v: 2,
        t: 'event',
        event: 'call',
        eventId: 'call-2-idle',
        data: { state: 'idle', number: '', at: tOut + 1500, subscriptionId: 4, phase: 'idle', precise: true, ringing: 'idle', foreground: 'idle', background: 'idle' },
      })
    );
    await waitFor(() => app.hostManager.getHostState('sim-host').call.state === 'idle', 3000, 'call 2 idle');

    const callsBeforeLog = await fetch(`${baseUrl}/api/hosts/sim-host/calls`, { headers: authHeaders }).then(r => r.json());
    const call2Row = callsBeforeLog.calls[0];
    assert.equal(call2Row.number, '');
    assert.equal(call2Row.direction, 'outgoing');

    hostWs.send(
      JSON.stringify({
        v: 2,
        t: 'event',
        event: 'call_log',
        eventId: 'call-log-1',
        data: {
          entries: [{ number: '+447700900999', type: 2, date: call2Row.startedAt + 400, duration: 1, subscriptionId: 4 }],
        },
      })
    );
    await waitFor(() => app.hostManager.listCalls('sim-host').calls[0].number === '+447700900999', 3000, 'call 2 backfilled');

    // 3. Un-numbered missed call followed by reconnect syncHost carrying status.recentCallLog
    const tMissed = Date.now();
    hostWs.send(
      JSON.stringify({
        v: 2,
        t: 'event',
        event: 'call',
        eventId: 'call-3-ring',
        data: { state: 'ringing', number: '', at: tMissed, subscriptionId: 1, phase: 'incoming', precise: true, ringing: 'incoming', foreground: 'idle', background: 'idle' },
      })
    );
    await waitFor(() => app.hostManager.getHostState('sim-host').call.state === 'ringing', 3000, 'call 3 ringing');
    hostWs.send(
      JSON.stringify({
        v: 2,
        t: 'event',
        event: 'call',
        eventId: 'call-3-idle',
        data: { state: 'idle', number: '', at: tMissed + 900, subscriptionId: 1, phase: 'idle', precise: true, ringing: 'idle', foreground: 'idle', background: 'idle' },
      })
    );
    await waitFor(() => app.hostManager.getHostState('sim-host').call.state === 'idle', 3000, 'call 3 idle');
    const call3Row = app.hostManager.listCalls('sim-host').calls[0];
    assert.equal(call3Row.number, '');

    hostWs.close();
    await waitFor(() => !app.hostManager.getHostState('sim-host').connected, 3000, 'host disconnected');

    statusRecentCallLog = [
      { number: '+8615500001234', type: 3, date: call3Row.startedAt + 200, duration: 0, subscriptionId: 1 },
      { number: '+8699999999999', type: 1, date: callsAfter1.calls[0].startedAt, duration: 3, subscriptionId: 1 },
    ];
    hostWs = await connectMockHost();
    await waitFor(() => app.hostManager.getHostState('sim-host').connected, 4000, 'host reconnected with recentCallLog');

    const finalCalls = app.hostManager.listCalls('sim-host').calls;
    assert.equal(finalCalls[0].number, '+8615500001234', 'status.recentCallLog backfilled empty missed call');
    assert.equal(finalCalls[1].number, '+447700900999', 'call 2 number preserved');
    assert.equal(finalCalls[2].number, '+8613800138000', 'call 1 existing number NOT overwritten by recentCallLog');

    // Ensure recentCallLog is NOT leaked into public host_state payload
    const hostState = app.hostManager.getHostState('sim-host');
    assert.equal('recentCallLog' in hostState, false, 'recentCallLog must not bloat host_state');
  } finally {
    hostWs.close();
    clientWs.close();
    await app.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
