'use strict';

const fs = require('fs');
const path = require('path');
const config = require('config');

const LOG_DIR = process.env.LOG_DIR || path.resolve(__dirname, '..', '..', 'logs');
const ENABLED = config.get('admin.audit_enabled') !== false;
const RETENTION_DAYS = Number(config.get('admin.audit_retention_days') || 30);

fs.mkdirSync(LOG_DIR, { recursive: true });

let queue = Promise.resolve();

function dateKey(d = new Date()) {
  return d.toISOString().slice(0, 10);
}

function auditPath(d = new Date()) {
  return path.join(LOG_DIR, `audit-${dateKey(d)}.log`);
}

function append(line) {
  if (!ENABLED) return;
  queue = queue
    .then(() => fs.promises.appendFile(auditPath(), line, 'utf8'))
    .catch(() => {});
}

function log(event) {
  if (!ENABLED) return;
  const payload = {
    ts: new Date().toISOString(),
    ...event
  };
  append(`${JSON.stringify(payload)}\n`);
}

async function cleanupOldLogs() {
  if (!ENABLED || RETENTION_DAYS <= 0) return;
  const threshold = Date.now() - RETENTION_DAYS * 24 * 60 * 60 * 1000;
  try {
    const files = await fs.promises.readdir(LOG_DIR);
    const targets = files.filter(f => f.startsWith('audit-') && f.endsWith('.log'));
    await Promise.all(targets.map(async (f) => {
      const datePart = f.slice('audit-'.length, 'audit-'.length + 10);
      const ts = Date.parse(datePart);
      if (Number.isFinite(ts) && ts < threshold) {
        try { await fs.promises.unlink(path.join(LOG_DIR, f)); } catch {}
      }
    }));
  } catch {}
}

setInterval(cleanupOldLogs, 12 * 60 * 60 * 1000).unref();
cleanupOldLogs();

module.exports = { log };
