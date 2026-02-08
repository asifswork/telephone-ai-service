'use strict';

const config = require('config');
const _ = require('lodash');

const overrides = new Map();

function get(path, fallback) {
  if (overrides.has(path)) return overrides.get(path);
  try {
    return config.get(path);
  } catch {
    return fallback;
  }
}

function set(path, value) {
  overrides.set(path, value);
  return value;
}

function clear(path) {
  overrides.delete(path);
}

function list() {
  const obj = {};
  for (const [k, v] of overrides.entries()) obj[k] = v;
  return obj;
}

function mergeBaseWithOverrides(base) {
  const merged = _.cloneDeep(base);
  for (const [k, v] of overrides.entries()) {
    _.set(merged, k, v);
  }
  return merged;
}

module.exports = {
  get,
  set,
  clear,
  list,
  mergeBaseWithOverrides
};
