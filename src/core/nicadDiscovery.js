// Locate a NiCad installation on the user's machine without requiring them
// to type a path by hand. Checked in priority order:
//   1. NICAD_HOME / NICAD_DIR env vars
//   2. Common install prefixes (~/NiCad-*, /opt/nicad*, /usr/local/nicad*, etc.)
//   3. `which nicad6` — picks up users who put nicad on $PATH
//
// A path is considered valid if it contains an executable `nicad6` *and*
// the `config/`, `systems/`, `examples/` sibling directories.

const fs = require('fs').promises;
const path = require('path');
const os = require('os');
const { exec } = require('child_process');
const { promisify } = require('util');
const execAsync = promisify(exec);

const REQUIRED_FILES = ['nicad6', 'config', 'systems', 'examples'];

async function isValidInstall(dir) {
  if (!dir) return false;
  for (const f of REQUIRED_FILES) {
    try { await fs.access(path.join(dir, f)); } catch { return false; }
  }
  // nicad6 must be executable
  try {
    const stats = await fs.stat(path.join(dir, 'nicad6'));
    if (!(stats.mode & 0o111)) return false;
  } catch { return false; }
  return true;
}

async function expandGlob(parent, prefix) {
  try {
    const entries = await fs.readdir(parent);
    return entries
      .filter(name => name.toLowerCase().startsWith(prefix.toLowerCase()))
      .map(name => path.join(parent, name));
  } catch {
    return [];
  }
}

async function fromEnv() {
  const candidates = [];
  for (const k of ['NICAD_HOME', 'NICAD_DIR', 'NICAD_PATH']) {
    if (process.env[k]) candidates.push(process.env[k]);
  }
  return candidates;
}

async function fromCommonPrefixes() {
  const home = os.homedir();
  const desktops = [path.join(home, 'Desktop'), path.join(home, 'Desktop', 'Nicad_Updated')];
  const candidates = [];
  // Glob NiCad-* under common locations
  const roots = [home, ...desktops, '/opt', '/usr/local', '/usr/local/share', path.join(home, 'tools')];
  for (const root of roots) {
    candidates.push(...await expandGlob(root, 'NiCad'));
    candidates.push(...await expandGlob(root, 'nicad'));
  }
  return candidates;
}

async function fromPath() {
  try {
    const { stdout } = await execAsync('command -v nicad6 || which nicad6', { timeout: 2000 });
    const bin = stdout.trim().split('\n').pop();
    if (bin) {
      // resolve symlinks and grab the directory
      try {
        const { stdout: real } = await execAsync(`readlink -f ${bin}`, { timeout: 2000 });
        const realBin = real.trim() || bin;
        return [path.dirname(realBin)];
      } catch {
        return [path.dirname(bin)];
      }
    }
  } catch { /* command not found */ }
  return [];
}

/**
 * Returns the first valid NiCad install path found, or null.
 */
async function discover() {
  const ordered = [
    ...(await fromEnv()),
    ...(await fromPath()),
    ...(await fromCommonPrefixes())
  ];
  for (const candidate of ordered) {
    if (await isValidInstall(candidate)) return candidate;
  }
  return null;
}

/**
 * Returns ALL valid candidates (for showing the user a chooser).
 */
async function discoverAll() {
  const ordered = [
    ...(await fromEnv()),
    ...(await fromPath()),
    ...(await fromCommonPrefixes())
  ];
  const seen = new Set();
  const valid = [];
  for (const c of ordered) {
    const resolved = path.resolve(c);
    if (seen.has(resolved)) continue;
    if (await isValidInstall(resolved)) {
      seen.add(resolved);
      valid.push(resolved);
    }
  }
  return valid;
}

module.exports = { discover, discoverAll, isValidInstall };
