/*
 * Copyright 2026 Saillogger LLC <info@saillogger.com>
 * Licensed under the Apache License, Version 2.0 (see LICENSE).
 *
 * The numeric readings the boat offers, for the owner's sensor pickers on
 * saillogger.com: every Signal K path under the boat with a number for a
 * value, and its unit.
 */

'use strict';

const MAX_KEYS = 2000;
const SKIP = new Set(['notifications', 'meta', 'values']);

function availableKeys(selfTree) {
  const keys = [];
  const walk = (node, prefix, depth) => {
    if (!node || typeof node !== 'object' || depth > 12 || keys.length >= MAX_KEYS) return;
    for (const name of Object.keys(node)) {
      if (SKIP.has(name)) continue;
      const child = node[name];
      if (!child || typeof child !== 'object') continue;
      const path = prefix ? `${prefix}.${name}` : name;
      if (Object.prototype.hasOwnProperty.call(child, 'value') &&
          (child.$source !== undefined || child.timestamp !== undefined)) {
        if (typeof child.value === 'number' && Number.isFinite(child.value)) {
          const entry = { key: path };
          const units = child.meta && typeof child.meta.units === 'string' ? child.meta.units : null;
          if (units) entry.unit = units;
          keys.push(entry);
          if (keys.length >= MAX_KEYS) return;
        }
      } else {
        walk(child, path, depth + 1);
      }
    }
  };
  walk(selfTree, '', 0);
  keys.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
  return keys;
}

/** Counts up whenever a key appears that was not offered before. */
class KeyTracker {
  constructor() {
    this._seen = new Set();
    this.version = 0;
  }

  update(keys) {
    let grew = false;
    for (const { key } of keys) {
      if (!this._seen.has(key)) {
        this._seen.add(key);
        grew = true;
      }
    }
    if (grew) this.version += 1;
    return grew;
  }
}

module.exports = { availableKeys, KeyTracker };
