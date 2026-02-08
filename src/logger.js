/* ─── src/logger.js ────────────────────────────────────────────────────── */
'use strict';

const fs = require('fs');
const path = require('path');
const util = require('util');
const winston = require('winston');
const DailyRot = require('winston-daily-rotate-file');

const {
  combine, timestamp, json, printf,
  colorize, errors
} = winston.format;

/* ── env / defaults ───────────────────────────────────────────────────── */
const LOG_LEVEL = (process.env.LOG_LEVEL || 'info').toLowerCase();
const LOG_DIR = process.env.LOG_DIR || path.resolve(__dirname, '..', '..', 'logs');
const SERVICE = process.env.SERVICE || 'mrcp-sip';

// Simplified debug file filtering
const DEBUG_FILES = (process.env.DEBUG_FILES || '')
  .split(',')
  .map(s => s.trim().replace('.js', ''))
  .filter(Boolean);

const DEBUG_ALL = process.env.DEBUG_ALL === 'true';

/* ── ensure log dir exists ────────────────────────────────────────────── */
fs.mkdirSync(LOG_DIR, { recursive: true });

/* ── file-based debug filter ────────────────────────────────────────────── */
const fileDebugFilter = winston.format((info, opts) => {
  if (info.level !== 'debug') return info;
  
  if (DEBUG_ALL) return info;
  
  if (DEBUG_FILES.length === 0) {
    return LOG_LEVEL === 'debug' ? info : false;
  }
  
  const entity = info.entity || '';
  const shouldShow = DEBUG_FILES.some(file => 
    entity.toLowerCase().includes(file.toLowerCase())
  );
  
  return shouldShow ? info : false;
});

/* ── console formatter ─────────────────────────────────────────────────── */
const consoleFormatter = printf(({ timestamp: ts, level, message, entity, line, stack, ...meta }) => {
  const entityDisplay = entity && entity !== 'undefined' ? `[${entity}:${line || '?'}]` : '';
  
  // **FIX: Only show metadata for error level or debug level**
  const relevantMeta = { ...meta };
  delete relevantMeta.service;
  delete relevantMeta[Symbol.for('splat')];
  
  let metaStr = '';
  if (level === 'error' && stack) {
    // For errors, show metadata if it exists
    if (Object.keys(relevantMeta).length > 0) {
      metaStr = '\n' + util.inspect(relevantMeta, { depth: 2, colors: true, compact: false });
    }
  } else if (LOG_LEVEL === 'debug' && level === 'debug') {
    // For debug level when DEBUG is enabled, show metadata
    if (Object.keys(relevantMeta).length > 0) {
      metaStr = '\n' + util.inspect(relevantMeta, { depth: 1, colors: true, compact: true });
    }
  }
  // **FIX: For info/warn levels, don't show metadata to keep logs clean**
  
  const stackStr = stack ? `\n${stack}` : '';
  
  return `${ts} ${level.padEnd(5)} ${entityDisplay} ${message}${stackStr}${metaStr}`;
});

/* ── formats ──────────────────────────────────────────────────────────── */
const consoleFormat = combine(
  fileDebugFilter(),
  colorize(),
  timestamp({ format: 'YYYY-MM-DD HH:mm:ss.SSS' }),
  errors({ stack: true }),
  consoleFormatter
);

const fileFormat = combine(
  timestamp(),
  errors({ stack: true }),
  json()
);

/* ── transports ───────────────────────────────────────────────────────── */
const transports = [
  new winston.transports.Console({
    level: LOG_LEVEL,
    format: consoleFormat
  }),

  new DailyRot({
    dirname: LOG_DIR,
    filename: '%DATE%.log',
    datePattern: 'YYYY-MM-DD',
    zippedArchive: true,
    maxSize: '20m',
    maxFiles: '14d',
    level: 'debug',
    format: fileFormat
  })
];

/* ── create logger ────────────────────────────────────────────────────── */
const logger = winston.createLogger({
  level: 'debug',
  defaultMeta: { service: SERVICE },
  transports
});

/* ── improved helper function ─────────────────────────────────────────── */
function log(line, level, entity, msg, extra = {}) {
  let lvl = (level || 'info').toLowerCase();
  if (lvl === 'warning') lvl = 'warn';
  if (!logger.levels[lvl]) lvl = 'info';

  let cleanEntity = entity;
  if (typeof entity === 'string' && entity.includes('(') && entity.includes('.js')) {
    const match = entity.match(/\(([^)]+\.js)/);
    if (match) {
      cleanEntity = match[1];
    }
  }

  const safeExtra = typeof extra === 'object' && extra !== null ? extra : {};

  logger.log(lvl, msg, { 
    entity: cleanEntity, 
    line: typeof line === 'number' ? line : parseInt(line) || undefined, 
    ...safeExtra 
  });
}

/* ── convenience methods ──────────────────────────────────────────────── */
function debug(entity, line, msg, extra) {
  log(line, 'debug', entity, msg, extra);
}

function info(entity, line, msg, extra) {
  log(line, 'info', entity, msg, extra);
}

function warn(entity, line, msg, extra) {
  log(line, 'warn', entity, msg, extra);
}

function error(entity, line, msg, extra) {
  log(line, 'error', entity, msg, extra);
}

module.exports = { logger, log, debug, info, warn, error };