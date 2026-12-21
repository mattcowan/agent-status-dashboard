'use strict';

const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const DATA_DIR = path.join(ROOT, 'data');
const PORT_FILE = path.join(DATA_DIR, 'server.port');

const HOST = '127.0.0.1';
const DEFAULT_PORT = 4787;

function resolvePort() {
  if (process.env.PORT && /^\d+$/.test(process.env.PORT)) {
    return parseInt(process.env.PORT, 10);
  }
  try {
    if (fs.existsSync(PORT_FILE)) {
      const raw = fs.readFileSync(PORT_FILE, 'utf8').trim();
      if (/^\d+$/.test(raw)) return parseInt(raw, 10);
    }
  } catch (_) { /* ignore */ }
  return DEFAULT_PORT;
}

// Where extensions live (issue #68): extensions/ beside server.js, which the
// repository ignores, so each extension can be its own repository or a plain
// folder. AGENT_STATUS_EXTENSIONS names another folder: a scratch copy of the
// dashboard on another port can then run the extensions of the real one, and
// a worktree can test against a folder outside it. Read once per server
// start, like PORT. A relative value would depend on whichever folder the
// hook that spawned the server ran in, so only an absolute path is used.
function extensionsDir() {
  const fromEnv = process.env.AGENT_STATUS_EXTENSIONS;
  if (fromEnv && path.isAbsolute(fromEnv)) return path.resolve(fromEnv);
  return path.join(ROOT, 'extensions');
}

module.exports = {
  ROOT: ROOT,
  extensionsDir: extensionsDir,
  DATA_DIR: DATA_DIR,
  PORT_FILE: PORT_FILE,
  HOST: HOST,
  DEFAULT_PORT: DEFAULT_PORT,
  resolvePort: resolvePort,
  baseUrl: function () { return 'http://' + HOST + ':' + resolvePort(); },
  serverPath: path.join(ROOT, 'server.js'),
  logFile: path.join(DATA_DIR, 'server.log'),
  pidFile: path.join(DATA_DIR, 'server.pid'),
};
