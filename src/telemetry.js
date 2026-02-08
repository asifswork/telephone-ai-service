'use strict';

const EventEmitter = require('events');
const os = require('os');
const { monitorEventLoopDelay } = require('perf_hooks');
const client = require('prom-client');
const config = require('config');

const events = new EventEmitter();
events.setMaxListeners(200);

const MAX_EVENTS = Number(config.get('observability.events_max') || 500);
const EVENT_TTL_MS = 5 * 60 * 1000; // keep recent events for UI
const SESSION_TTL_MS = 10 * 60 * 1000; // keep terminated sessions briefly

const ring = [];

const stats = {
  startTime: Date.now(),
  totalConnections: 0,
  activeConnections: 0,
  totalSessions: 0,
  activeSessions: 0,
  totalCalls: 0,
  activeCalls: 0,
  errors: 0,
  rtpSessions: 0
};

const sessions = new Map();
const connections = new Map();

const loopDelay = monitorEventLoopDelay({ resolution: 20 });
loopDelay.enable();

// Prometheus metrics
client.collectDefaultMetrics({ prefix: 'mrcp_' });

const mActiveSessions = new client.Gauge({
  name: 'mrcp_active_sessions',
  help: 'Active MRCP sessions'
});
const mActiveCalls = new client.Gauge({
  name: 'mrcp_active_calls',
  help: 'Active SIP calls'
});
const mActiveConnections = new client.Gauge({
  name: 'mrcp_active_connections',
  help: 'Active MRCP TCP connections'
});
const mTotalSessions = new client.Counter({
  name: 'mrcp_sessions_total',
  help: 'Total MRCP sessions created'
});
const mTotalCalls = new client.Counter({
  name: 'mrcp_calls_total',
  help: 'Total SIP calls seen'
});
const mErrors = new client.Counter({
  name: 'mrcp_errors_total',
  help: 'Total errors recorded'
});
const mAsrLatency = new client.Histogram({
  name: 'mrcp_asr_latency_ms',
  help: 'ASR end-to-end latency in milliseconds',
  buckets: [50, 100, 200, 300, 500, 750, 1000, 1500, 2000, 3000, 5000, 7000, 10000]
});
const mAsrConfidence = new client.Histogram({
  name: 'mrcp_asr_confidence',
  help: 'ASR confidence (0..1)',
  buckets: [0.1, 0.2, 0.3, 0.5, 0.7, 0.85, 0.95, 1]
});
const mAsrPartial = new client.Counter({
  name: 'mrcp_asr_partial_total',
  help: 'ASR partial result events'
});
const mAsrFinal = new client.Counter({
  name: 'mrcp_asr_final_total',
  help: 'ASR final result events'
});
const mRtpSessions = new client.Gauge({
  name: 'mrcp_rtp_sessions',
  help: 'Allocated RTP sessions'
});

function addEvent(type, data) {
  const enriched = data ? { ...data } : {};
  if (enriched.uuid && sessions.has(enriched.uuid)) {
    const s = sessions.get(enriched.uuid);
    if (s?.traceId && !enriched.traceId) enriched.traceId = s.traceId;
  }
  const evt = { ts: Date.now(), type, data: enriched };
  ring.push(evt);
  if (ring.length > MAX_EVENTS) ring.shift();
  events.emit('event', evt);
}

function clampNonNegative(n) {
  return n < 0 ? 0 : n;
}

function getStats() {
  return {
    ...stats,
    uptimeMs: Date.now() - stats.startTime
  };
}

function getSessions() {
  return Array.from(sessions.values()).sort((a, b) => (b.startTime || 0) - (a.startTime || 0));
}

function getEvents(sinceTs) {
  if (!sinceTs) return ring.slice();
  return ring.filter(e => e.ts > sinceTs);
}

function getResources() {
  const mem = process.memoryUsage();
  const cpu = process.cpuUsage();
  return {
    timestamp: Date.now(),
    loadAvg: os.loadavg(),
    cpu: {
      userMicros: cpu.user,
      systemMicros: cpu.system
    },
    memory: {
      rss: mem.rss,
      heapTotal: mem.heapTotal,
      heapUsed: mem.heapUsed,
      external: mem.external,
      arrayBuffers: mem.arrayBuffers
    },
    eventLoopDelayMs: {
      min: Math.round(loopDelay.min / 1e6),
      max: Math.round(loopDelay.max / 1e6),
      mean: Math.round(loopDelay.mean / 1e6),
      stddev: Math.round(loopDelay.stddev / 1e6),
      p50: Math.round(loopDelay.percentile(50) / 1e6),
      p90: Math.round(loopDelay.percentile(90) / 1e6),
      p99: Math.round(loopDelay.percentile(99) / 1e6)
    }
  };
}

function onConnectionOpen({ id, peer, remoteAddress, remotePort }) {
  stats.totalConnections += 1;
  stats.activeConnections += 1;
  mActiveConnections.set(stats.activeConnections);

  connections.set(id, {
    id,
    peer,
    remoteAddress,
    remotePort,
    startTime: Date.now()
  });

  addEvent('connection_open', { id, peer, remoteAddress, remotePort });
}

function onConnectionClose(id, reason) {
  const info = connections.get(id);
  if (info) {
    info.endTime = Date.now();
    info.durationMs = info.endTime - info.startTime;
    connections.delete(id);
  }

  stats.activeConnections = clampNonNegative(stats.activeConnections - 1);
  mActiveConnections.set(stats.activeConnections);

  addEvent('connection_close', { id, reason, durationMs: info?.durationMs });
}

function onSessionCreated(data) {
  const existing = sessions.get(data.uuid);
  if (!existing) {
    stats.totalSessions += 1;
    stats.activeSessions += 1;
    mTotalSessions.inc();
  } else if (existing.status !== 'active') {
    stats.activeSessions += 1;
  }
  stats.activeSessions = clampNonNegative(stats.activeSessions);
  mActiveSessions.set(stats.activeSessions);

  sessions.set(data.uuid, {
    uuid: data.uuid,
    traceId: data.traceId,
    resource: data.resource,
    peer: data.peer,
    remoteIp: data.remoteIp,
    codec: data.codec,
    language: data.language,
    model: data.model,
    status: 'active',
    startTime: data.startTime || Date.now(),
    lastRtpTs: data.lastRtpTs || 0,
    asrStartTs: data.asrStartTs || 0
  });

  addEvent('session_created', { uuid: data.uuid, resource: data.resource, traceId: data.traceId });
}

function onSessionTerminated(uuid, reason) {
  const s = sessions.get(uuid);
  if (s) {
    s.status = 'terminated';
    s.endTime = Date.now();
    s.durationMs = s.endTime - (s.startTime || s.endTime);
    s.terminatedReason = reason || 'unknown';
    s.expiresAt = Date.now() + SESSION_TTL_MS;
    stats.activeSessions = clampNonNegative(stats.activeSessions - 1);
    mActiveSessions.set(stats.activeSessions);
  }

  addEvent('session_terminated', { uuid, reason });
}

function updateSession(uuid, patch = {}) {
  const s = sessions.get(uuid);
  if (!s) return;
  Object.assign(s, patch);
}

function onCallStart(data) {
  stats.totalCalls += 1;
  stats.activeCalls += 1;
  mTotalCalls.inc();
  mActiveCalls.set(stats.activeCalls);
  addEvent('call_start', { uuid: data.uuid, from: data.from, traceId: data.traceId });
}

function onCallEnd(uuid, reason) {
  stats.activeCalls = clampNonNegative(stats.activeCalls - 1);
  mActiveCalls.set(stats.activeCalls);
  addEvent('call_end', { uuid, reason });
}

function setRtpSessionTotal(total) {
  stats.rtpSessions = total;
  mRtpSessions.set(total);
}

function onError(where, err) {
  stats.errors += 1;
  mErrors.inc();
  addEvent('error', { where, message: err?.message || String(err) });
}

function onRtpActivity(uuid, ts) {
  const s = sessions.get(uuid);
  if (!s) return;
  const now = ts || Date.now();
  if (s.lastRtpTs && (now - s.lastRtpTs) < 500) return;
  updateSession(uuid, { lastRtpTs: now });
}

function onAsrStart(uuid, data = {}) {
  updateSession(uuid, {
    asrStartTs: Date.now(),
    language: data.language,
    model: data.model
  });
  addEvent('asr_start', { uuid, language: data.language, model: data.model });
}

function onAsrPartial(uuid, data = {}) {
  mAsrPartial.inc();
  updateSession(uuid, { lastAsrPartialTs: Date.now() });
  if (data.confidence != null) mAsrConfidence.observe(Number(data.confidence) || 0);
}

function onAsrFinal(uuid, data = {}) {
  mAsrFinal.inc();
  updateSession(uuid, { lastAsrFinalTs: Date.now() });

  const s = sessions.get(uuid);
  if (s?.asrStartTs) {
    const latency = Date.now() - s.asrStartTs;
    mAsrLatency.observe(latency);
  }
  if (data.confidence != null) mAsrConfidence.observe(Number(data.confidence) || 0);

  addEvent('asr_final', { uuid, confidence: data.confidence, cause: data.cause });
}

function onAsrError(uuid, err) {
  onError('asr', err);
  addEvent('asr_error', { uuid, message: err?.message || String(err) });
}

function metrics() {
  return client.register.metrics();
}

function onEvent(listener) {
  events.on('event', listener);
  return () => events.off('event', listener);
}

// Cleanup loop for stale sessions/events
setInterval(() => {
  const now = Date.now();
  for (const [uuid, s] of sessions.entries()) {
    if (s.status === 'terminated' && s.expiresAt && s.expiresAt <= now) {
      sessions.delete(uuid);
    }
  }
  // Drop stale events beyond TTL
  while (ring.length && (now - ring[0].ts) > EVENT_TTL_MS) ring.shift();
}, 30000).unref();

module.exports = {
  getStats,
  getSessions,
  getEvents,
  getResources,
  metrics,
  onEvent,
  updateSession,
  onConnectionOpen,
  onConnectionClose,
  onSessionCreated,
  onSessionTerminated,
  onCallStart,
  onCallEnd,
  onError,
  onRtpActivity,
  onAsrStart,
  onAsrPartial,
  onAsrFinal,
  onAsrError,
  setRtpSessionTotal
};
