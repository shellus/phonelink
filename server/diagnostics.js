// Scalar diagnostics only: no audio samples, SDP, credentials or business data retained.
export class PcmMeter {
  constructor() {
    this.frames = 0;
    this.nonSilentFrames = 0;
    this.count = 0;
    this.energy = 0;
    this.peak = 0;
  }

  push(samples) {
    let energy = 0;
    let peak = 0;
    for (const value of samples) {
      energy += value * value;
      peak = Math.max(peak, Math.abs(value));
    }
    this.frames++;
    if (energy / Math.max(1, samples.length) > 1024) this.nonSilentFrames++;
    this.count += samples.length;
    this.energy += energy;
    this.peak = Math.max(this.peak, peak);
  }

  read() {
    const rms = this.count ? Math.sqrt(this.energy / this.count) / 32768 : 0;
    const result = {
      frames: this.frames,
      nonSilentFrames: this.nonSilentFrames,
      rms,
      peak: this.peak / 32768,
      dbfs: Math.max(-120, 20 * Math.log10(rms || 1e-6)),
    };
    this.count = 0;
    this.energy = 0;
    this.peak = 0;
    return result;
  }
}

export function inboundAudioStats(stats) {
  const reports = [...stats.values()].filter(
    s => s.type === 'inbound-rtp' && (s.kind === 'audio' || s.mediaType === 'audio')
  );
  return {
    packets: reports.reduce((n, s) => n + (s.packetsReceived ?? 0), 0),
    bytes: reports.reduce((n, s) => n + (s.bytesReceived ?? 0), 0),
    lost: reports.reduce((n, s) => n + (s.packetsLost ?? 0), 0),
    audioLevel: reports.some(s => Number.isFinite(s.audioLevel))
      ? Math.max(...reports.map(s => s.audioLevel ?? 0))
      : null,
  };
}

const CAPTURE_FIELDS = {
  trackEnabled: 'boolean',
  trackMuted: 'boolean',
  trackState: ['live', 'ended', 'absent'],
  senderBound: 'boolean',
  direction: ['sendrecv', 'sendonly', 'recvonly', 'inactive', 'stopped', 'unknown'],
  packets: 'counter',
  bytes: 'counter',
  audioLevel: 'level',
  captureLevel: 'level',
  processing: 'boolean',
};

export function validateCapture(raw) {
  if (
    !raw ||
    typeof raw !== 'object' ||
    Array.isArray(raw) ||
    Object.keys(raw).length !== Object.keys(CAPTURE_FIELDS).length ||
    Object.keys(raw).some(k => !Object.hasOwn(CAPTURE_FIELDS, k))
  ) {
    throw new Error('无效麦克风诊断字段');
  }
  for (const [key, rule] of Object.entries(CAPTURE_FIELDS)) {
    const value = raw[key];
    const valid = Array.isArray(rule)
      ? rule.includes(value)
      : rule === 'boolean'
        ? typeof value === 'boolean'
        : rule === 'counter'
          ? Number.isSafeInteger(value) && value >= 0
          : value === null || (typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 1);
    if (!valid) throw new Error(`无效麦克风诊断 ${key}`);
  }
  return { ...raw };
}

const DEVICE_FIELDS = [
  'receivedFrames',
  'receivedNonSilent',
  'writtenFrames',
  'writtenNonSilent',
  'queueDrops',
  'receivedLevel',
  'writtenLevel',
  'gate',
  'mode',
  'route',
];
const OPTIONAL_DEVICE_FIELDS = ['output', 'outputFlags', 'profileVerified', 'session', 'txReopens'];

export function validateDeviceAudio(raw) {
  if (
    !raw ||
    typeof raw !== 'object' ||
    DEVICE_FIELDS.some(k => !Object.hasOwn(raw, k)) ||
    Object.keys(raw).some(k => ![...DEVICE_FIELDS, ...OPTIONAL_DEVICE_FIELDS].includes(k))
  ) {
    throw new Error('无效设备音频诊断字段');
  }
  for (const key of Object.keys(raw)) {
    const value = raw[key];
    const valid =
      key === 'profileVerified'
        ? typeof value === 'boolean'
        : key === 'gate'
          ? ['open', 'waiting-active', 'waiting-route', 'waiting-profile', 'missing-incall-music', 'stopped'].includes(value)
          : key === 'outputFlags'
            ? Number.isSafeInteger(value) && value >= -0x80000000 && value <= 0xffffffff
            : key.endsWith('Level')
              ? Number.isFinite(value) && value >= 0 && value <= 1
              : Number.isSafeInteger(value) && value >= (['route', 'output', 'session'].includes(key) ? -1 : 0);
    if (!valid) throw new Error(`无效设备音频诊断 ${key}`);
  }
  return { ...raw };
}
