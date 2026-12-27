'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');

/** A fresh temporary directory, removed when the test ends. */
function tmpdir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'saillogger-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

module.exports = { tmpdir };
