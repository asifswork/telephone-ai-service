'use strict';

const path = require('path');
const crypto = require('crypto');
const fastify = require('fastify');
const staticPlugin = require('@fastify/static');
const websocketPlugin = require('@fastify/websocket');
const ipaddr = require('ipaddr.js');
const { dispatch } = require('nact');

const telemetry = require('../telemetry.js');
const runtimeConfig = require('../runtime_config.js');
const config = require('config');
const MT = require('../message_types.js');
const u = require('../utils.js');
const { log } = require('../logger.js');
const audit = require('./audit.js');

const FILE = u.filename();

function normalizeIp(ip) {
  if (!ip) return '';
  if (ip.startsWith('::ffff:')) return ip.replace('::ffff:', '');
  return ip;
}

function ipAllowed(ip, allowedList) {
  if (!allowedList || allowedList.length === 0) return true;
  const remote = normalizeIp(ip);
  if (!remote) return false;
  try {
    const addr = ipaddr.parse(remote);
    for (const entry of allowedList) {
      const cidr = entry.includes('/') ? entry : `${entry}/32`;
      const [range, bits] = cidr.split('/');
      const parsed = ipaddr.parse(range);
      if (addr.kind() === parsed.kind()) {
        if (addr.match(parsed, parseInt(bits, 10))) return true;
      }
    }
  } catch {
    return false;
  }
  return false;
}

function getToken(req) {
  const hdr = req.headers['authorization'] || '';
  if (hdr.startsWith('Bearer ')) return hdr.slice(7).trim();
  return req.headers['x-admin-token'] || req.query?.token || '';
}

function hashToken(token) {
  return crypto.createHash('sha256').update(token).digest('hex');
}

const ROLE_RANK = { viewer: 1, operator: 2, admin: 3 };

function normalizeRoles(roles) {
  if (!Array.isArray(roles) || roles.length === 0) return ['viewer'];
  return roles.filter(r => ROLE_RANK[r]);
}

function maxRoleRank(roles) {
  return Math.max(...roles.map(r => ROLE_RANK[r] || 0), 0);
}

function buildUserIndex(users = []) {
  return users.map((u) => {
    const roles = normalizeRoles(u.roles);
    const tokenHash = u.token_hash || (u.token ? hashToken(u.token) : null);
    if (u.token && !u.token_hash) {
      log(1, 'warn', FILE, `Admin user ${u.name || 'user'} is using a plaintext token. Use token_hash for production.`);
    }
    return {
      name: u.name || 'user',
      roles,
      tokenHash
    };
  }).filter(u => u.tokenHash);
}

function resolvePrincipal(token, adminCfg, userIndex) {
  if (!token) return null;
  if (adminCfg.auth_token && token === adminCfg.auth_token) {
    return { name: 'root', roles: ['admin'] };
  }
  const tokenHash = hashToken(token);
  const match = userIndex.find(u => u.tokenHash === tokenHash);
  if (match) return { name: match.name, roles: match.roles };
  return null;
}

function requireRole(req, reply, minRole) {
  const principal = req.adminUser;
  if (!principal) {
    reply.code(401).send({ error: 'unauthorized' });
    return false;
  }
  const rank = maxRoleRank(principal.roles || []);
  if (rank >= (ROLE_RANK[minRole] || 0)) return true;
  reply.code(403).send({ error: 'forbidden' });
  return false;
}

function startAdminServer({ sip_server }) {
  const adminCfg = config.get('admin') || {};
  const obsCfg = config.get('observability') || {};
  const userIndex = buildUserIndex(adminCfg.users || []);
  const authConfigured = !!adminCfg.auth_token || userIndex.length > 0;

  const app = fastify({ logger: false });

  app.register(websocketPlugin);
  app.register(staticPlugin, {
    root: path.join(__dirname, 'public'),
    prefix: '/',
    index: ['index.html']
  });

  app.addHook('onRequest', async (req, reply) => {
    if (!req.url.startsWith('/api') && !req.url.startsWith('/ws')) return;

    const ip = req.ip || req.socket?.remoteAddress;
    if (!ipAllowed(ip, adminCfg.allowed_ips)) {
      reply.code(403).send({ error: 'forbidden' });
      return;
    }

    req.adminStart = Date.now();
    const token = getToken(req);
    const principal = resolvePrincipal(token, adminCfg, userIndex);

    if (authConfigured && !principal) {
      reply.code(401).send({ error: 'unauthorized' });
      audit.log({
        action: 'auth_failed',
        ip: normalizeIp(ip),
        method: req.method,
        path: req.url
      });
      return;
    }

    req.adminUser = principal || { name: 'anonymous', roles: ['admin'] };
  });

  app.addHook('onResponse', async (req, reply) => {
    if (!req.url.startsWith('/api')) return;
    const durationMs = req.adminStart ? (Date.now() - req.adminStart) : undefined;
    audit.log({
      action: req.auditAction || 'api_request',
      user: req.adminUser?.name || 'unknown',
      roles: req.adminUser?.roles || [],
      ip: normalizeIp(req.ip || req.socket?.remoteAddress),
      method: req.method,
      path: req.url,
      status: reply.statusCode,
      durationMs
    });
  });

  app.get('/api/health', async () => ({
    ok: true,
    uptimeMs: telemetry.getStats().uptimeMs,
    version: process.env.npm_package_version || 'unknown'
  }));

  app.get('/api/stats', async (req, reply) => {
    if (!requireRole(req, reply, 'viewer')) return;
    return telemetry.getStats();
  });

  app.get('/api/sessions', async (req, reply) => {
    if (!requireRole(req, reply, 'viewer')) return;
    return telemetry.getSessions();
  });

  app.get('/api/events', async (req, reply) => {
    if (!requireRole(req, reply, 'viewer')) return;
    const since = req.query?.since ? Number(req.query.since) : undefined;
    return telemetry.getEvents(since);
  });
  app.get('/api/resources', async (req, reply) => {
    if (!requireRole(req, reply, 'viewer')) return;
    return telemetry.getResources();
  });

  app.get('/api/config', async (req, reply) => {
    if (!requireRole(req, reply, 'admin')) return;
    const merged = runtimeConfig.mergeBaseWithOverrides(config.util.toObject());
    if (merged.admin) delete merged.admin.auth_token;
    return {
      config: merged,
      overrides: runtimeConfig.list()
    };
  });

  app.post('/api/asr/model', async (req, reply) => {
    if (!requireRole(req, reply, 'admin')) return;
    const body = req.body || {};
    const model = String(body.model || '').trim();
    const language = body.language ? String(body.language).trim() : undefined;

    if (!model) {
      reply.code(400).send({ error: 'model_required' });
      return;
    }

    const supported = runtimeConfig.get('speech_recognition.supported_models', []);
    if (Array.isArray(supported) && supported.length > 0 && !supported.includes(model)) {
      reply.code(400).send({ error: 'unsupported_model', supported });
      return;
    }

    runtimeConfig.set('speech_recognition.default_model', model);
    if (language) runtimeConfig.set('speech_recognition.default_language', language);

    req.auditAction = 'set_asr_model';
    audit.log({
      action: 'set_asr_model',
      user: req.adminUser?.name,
      roles: req.adminUser?.roles,
      model,
      language
    });

    return { ok: true, model, language };
  });

  app.post('/api/sessions/:uuid/terminate', async (req, reply) => {
    if (!requireRole(req, reply, 'operator')) return;
    const uuid = req.params?.uuid;
    if (!uuid) {
      reply.code(400).send({ error: 'uuid_required' });
      return;
    }
    if (!sip_server) {
      reply.code(500).send({ error: 'sip_server_unavailable' });
      return;
    }

    dispatch(sip_server, { type: MT.ADMIN_TERMINATE, data: { uuid, reason: 'admin_request' } });

    req.auditAction = 'terminate_session';
    audit.log({
      action: 'terminate_session',
      user: req.adminUser?.name,
      roles: req.adminUser?.roles,
      uuid
    });
    return { ok: true };
  });

  app.get('/api/metrics', async (req, reply) => {
    if (!requireRole(req, reply, 'viewer')) return;
    if (!obsCfg.enable_metrics) {
      reply.code(404).send({ error: 'metrics_disabled' });
      return;
    }
    reply.type('text/plain; version=0.0.4; charset=utf-8');
    return telemetry.metrics();
  });

  if (obsCfg.enable_events_ws) {
    app.get('/ws/events', { websocket: true }, (connection, req) => {
      const token = getToken(req);
      const principal = resolvePrincipal(token, adminCfg, userIndex) || (authConfigured ? null : { name: 'anonymous', roles: ['admin'] });
      if (authConfigured && !principal) {
        connection.socket.close();
        return;
      }
      const rank = maxRoleRank(principal.roles || []);
      if (rank < ROLE_RANK.viewer) {
        connection.socket.close();
        return;
      }
      audit.log({
        action: 'ws_connect',
        user: principal?.name,
        roles: principal?.roles,
        ip: normalizeIp(req.ip || req.socket?.remoteAddress)
      });

      const unsub = telemetry.onEvent((evt) => {
        try { connection.socket.send(JSON.stringify(evt)); } catch {}
      });

      connection.socket.on('close', () => {
        try { unsub(); } catch {}
        audit.log({
          action: 'ws_close',
          user: principal?.name,
          roles: principal?.roles,
          ip: normalizeIp(req.ip || req.socket?.remoteAddress)
        });
      });
    });
  }

  const host = adminCfg.host || '0.0.0.0';
  const port = Number(adminCfg.port || 9090);

  app.listen({ host, port }).then(() => {
    log(1, 'info', FILE, `Admin UI listening on ${host}:${port}`);
  }).catch((err) => {
    log(1, 'error', FILE, `Admin UI failed to start: ${err.message}`, { stack: err.stack });
  });

  if (!authConfigured) {
    log(1, 'warn', FILE, 'No admin auth is configured. Admin API is unsecured.');
  }

  return app;
}

module.exports = { startAdminServer };
