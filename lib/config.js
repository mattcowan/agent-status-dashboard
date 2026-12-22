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
// start, like PORT. A relative value would depend on the folder the server
// was started in, so only an absolute path is used.
function extensionsDir() {
  const fromEnv = process.env.AGENT_STATUS_EXTENSIONS;
  if (fromEnv && path.isAbsolute(fromEnv)) return path.resolve(fromEnv);
  return path.join(ROOT, 'extensions');
}

// How the CLI starts the server. The folder it runs in matters: with no `cwd`
// it was the folder of whichever hook found the server down, so one project's
// folder, for as long as the server ran.
//   * Windows looks in the current folder before PATH for a program named
//     without a path, so a git.exe in that project would have run in place of
//     git, for every project on the board (issue #49 made such calls regular).
//   * Windows does not delete a folder that is some process's current folder,
//     so that project could not be moved or deleted.
function serverSpawnOptions(out) {
  return { cwd: ROOT, detached: true, windowsHide: true, stdio: ['ignore', out, out] };
}

module.exports = {
  ROOT: ROOT,
  serverSpawnOptions: serverSpawnOptions,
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
