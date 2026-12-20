import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const PKG_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const BIN_DIR = path.join(PKG_ROOT, 'node_modules', '.bin');
/** The CLI entry point, for the background precarium processes that precarium starts itself. */
export const PRECARIUM_ENTRY = path.join(PKG_ROOT, 'bin', 'precarium.mjs');
export const HOME_DIR = process.env.PRECARIUM_HOME || path.join(os.homedir(), '.precarium');
const REGISTRY_FILE = path.join(HOME_DIR, 'registry.json');
const REGISTRY_LOCK = path.join(HOME_DIR, 'registry.lock');

/** The Android SDK: where the developer's shell says, else where Android Studio puts it. */
export const androidSdk = () =>
  process.env.ANDROID_HOME || process.env.ANDROID_SDK_ROOT || path.join(os.homedir(), 'Library', 'Android', 'sdk');

export class PrecariumError extends Error {
  constructor(message, exitCode = 1) {
    super(message);
    this.exitCode = exitCode;
  }
}

export const out = (text) => process.stdout.write(`${text}\n`);
export const warn = (text) => process.stderr.write(`precarium: ${text}\n`);

/**
 * Command-line options. `spec` maps each option to its kind: 'bool', 'string',
 * 'count' (a whole number) or 'list' (comma-separated). What follows `--` is `rest`.
 */
export function parseArgs(argv, spec) {
  const flags = {};
  const positional = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--') return { flags, positional, rest: argv.slice(i + 1) };
    if (!arg.startsWith('--')) {
      positional.push(arg);
      continue;
    }
    const name = arg.slice(2);
    const kind = spec[name];
    if (!kind) throw new PrecariumError(`unknown option ${arg}`);
    if (kind === 'bool') {
      flags[name] = true;
      continue;
    }
    const value = argv[++i];
    if (value === undefined) throw new PrecariumError(`${arg} needs a value`);
    if (kind === 'count') {
      if (!/^\d+$/.test(value)) throw new PrecariumError(`${arg} needs a number`);
      flags[name] = Number(value);
    } else flags[name] = kind === 'list' ? value.split(',').filter(Boolean) : value;
  }
  return { flags, positional, rest: [] };
}

export const firstLine = (text) =>
  String(text ?? '')
    .trim()
    .split('\n')[0];
/** The last lines of a text, such as the end of a log. */
export const lastLines = (text, count = 1) =>
  String(text ?? '')
    .trim()
    .split('\n')
    .slice(-count)
    .join('\n');

/** Pinned tool from this package's dependencies, else whatever PATH has. */
export function tool(name) {
  const override = process.env[`PRECARIUM_TOOL_${name.toUpperCase().replace(/-/g, '_')}`];
  if (override) return override;
  const pinned = path.join(BIN_DIR, name);
  return fs.existsSync(pinned) ? pinned : name;
}

export function run(cmd, args, { input, env, cwd, timeoutMs } = {}) {
  return new Promise((resolve) => {
    const child = spawn(cmd, args, { cwd, env: env ?? process.env, stdio: ['pipe', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    const timer = timeoutMs ? setTimeout(() => child.kill('SIGTERM'), timeoutMs) : null;
    child.stdout.on('data', (d) => (stdout += d));
    child.stderr.on('data', (d) => (stderr += d));
    child.on('error', (e) => resolve({ code: 127, stdout, stderr: String(e.message) }));
    child.on('close', (code) => {
      if (timer) clearTimeout(timer);
      resolve({ code: code ?? 1, stdout, stderr });
    });
    // A tool that exits without reading its input closes the pipe first; that is not a failure.
    child.stdin.on('error', () => {});
    child.stdin.end(input ?? '');
  });
}

export function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** The command line of a process, or ''. A process id is reused after its owner dies: check it before a signal. */
export const commandOf = (pid) => spawnSync('ps', ['-p', String(pid), '-o', 'command='], { encoding: 'utf8' }).stdout ?? '';

export function git(args, cwd = process.cwd()) {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8' });
  return r.status === 0 ? r.stdout.trim() : null;
}

/** A short, stable id for a text. */
export const shortHash = (text, length = 10) => createHash('sha1').update(text).digest('hex').slice(0, length);

const worktreeKey = (root) => shortHash(root);
/** A short readable name for a worktree, unique on this computer. */
export const worktreeLabel = (root) => `${path.basename(root).slice(0, 24)}-${worktreeKey(root).slice(0, 6)}`;

/** The git worktree the caller is in: the unit that owns sessions, accounts and evidence. */
export function worktree(cwd = process.cwd()) {
  const root = git(['rev-parse', '--show-toplevel'], cwd);
  if (!root) throw new PrecariumError('not inside a git worktree; precarium sessions belong to a worktree');
  const commonDir = git(['rev-parse', '--path-format=absolute', '--git-common-dir'], cwd);
  const key = worktreeKey(root);
  return {
    root,
    commonDir,
    mainCheckout: path.basename(commonDir) === '.git' ? path.dirname(commonDir) : root,
    key,
    label: worktreeLabel(root),
    dir: path.join(root, '.precarium'),
  };
}

/** Keep `.precarium/` out of git without touching the repo's .gitignore. */
export function ensureIgnored(wt) {
  const exclude = path.join(wt.commonDir, 'info', 'exclude');
  const current = fs.existsSync(exclude) ? fs.readFileSync(exclude, 'utf8') : '';
  if (current.split('\n').some((l) => l.trim() === '.precarium/')) return;
  fs.mkdirSync(path.dirname(exclude), { recursive: true });
  fs.appendFileSync(exclude, `${current.endsWith('\n') || current === '' ? '' : '\n'}.precarium/\n`);
}

export function readJson(file, fallback = null) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return fallback;
  }
}

export function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`);
  fs.renameSync(tmp, file);
}

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const sleepSync = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

/** The machine-wide registry of what precarium holds, for a reader. Writers go through withRegistry. */
export const readRegistry = () => readJson(REGISTRY_FILE, { worktrees: {} });

/** Serialize writers of the machine-wide registry across concurrent precarium processes. */
export function withRegistry(fn) {
  fs.mkdirSync(HOME_DIR, { recursive: true });
  const deadline = Date.now() + 10_000;
  for (;;) {
    try {
      fs.mkdirSync(REGISTRY_LOCK);
      break;
    } catch {
      // A holder that died leaves the directory behind; it is never legitimately held this long.
      const age = Date.now() - (fs.statSync(REGISTRY_LOCK, { throwIfNoEntry: false })?.mtimeMs ?? Date.now());
      if (age > 30_000) fs.rmSync(REGISTRY_LOCK, { recursive: true, force: true });
      else if (Date.now() > deadline) throw new PrecariumError('registry is locked by another precarium process');
      else sleepSync(50);
    }
  }
  try {
    const registry = readRegistry();
    const result = fn(registry);
    writeJson(REGISTRY_FILE, registry);
    return result;
  } finally {
    fs.rmSync(REGISTRY_LOCK, { recursive: true, force: true });
  }
}

export function parseDurationMs(text) {
  const m = /^(\d+)(s|m|h)$/.exec(text ?? '');
  if (!m) throw new PrecariumError(`bad duration "${text}"; use forms like 45s, 30m, 2h`);
  return Number(m[1]) * { s: 1000, m: 60_000, h: 3_600_000 }[m[2]];
}

export function formatRemaining(ms) {
  if (ms <= 0) return 'expired';
  const min = Math.round(ms / 60_000);
  return min >= 60 ? `${Math.floor(min / 60)}h${String(min % 60).padStart(2, '0')}m` : `${min}m`;
}
