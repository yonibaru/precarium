import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
export const PRECARIUM = path.join(here, '..', 'bin', 'precarium.mjs');
export const FAKE_POOL = path.join(here, 'fixtures', 'fake-simlock.mjs');
export const FAKE_DRIVER = path.join(here, 'fixtures', 'fake-agent-device.mjs');

// Test files must not import precarium modules here: a test sets PRECARIUM_HOME before its own imports.
const scratchDirs = [];
process.on('exit', () => scratchDirs.forEach((dir) => fs.rmSync(dir, { recursive: true, force: true })));

/** A new temporary folder, removed when the test process ends. */
export function scratch(name = 'test') {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), `precarium-${name}-`)));
  scratchDirs.push(dir);
  return dir;
}

/** A scratch repo with a main checkout and one linked worktree, a private registry, and stand-in tools. */
export function sandbox({ capacity = 2, config, accounts, env: extraEnv = {} } = {}) {
  const base = scratch();
  const main = path.join(base, 'main');
  const git = (cwd, ...args) => {
    const r = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd, encoding: 'utf8' });
    assert.equal(r.status, 0, `git ${args.join(' ')}: ${r.stderr}`);
    return r.stdout;
  };
  fs.mkdirSync(path.join(main, 'app'), { recursive: true });
  fs.writeFileSync(path.join(main, 'app', 'screen.js'), 'export default 1;\n');
  git(main, 'init', '-q', '-b', 'main');
  git(main, 'add', '.');
  git(main, 'commit', '-q', '-m', 'init');
  git(main, 'worktree', 'add', '-q', '../ticket', '-b', 'ticket');
  if (config) {
    fs.mkdirSync(path.join(main, '.precarium'), { recursive: true });
    fs.writeFileSync(path.join(main, '.precarium', 'precarium.json'), JSON.stringify(config));
  }
  if (accounts) {
    fs.mkdirSync(path.join(main, '.precarium'), { recursive: true });
    fs.writeFileSync(path.join(main, '.precarium', 'accounts.local.json'), JSON.stringify(accounts));
  }
  const fake = path.join(base, 'fake');
  const driver = path.join(base, 'driver');
  fs.mkdirSync(fake);
  fs.mkdirSync(driver);
  fs.writeFileSync(path.join(fake, 'capacity'), String(capacity));
  const env = {
    ...process.env,
    PRECARIUM_HOME: path.join(base, 'home'),
    PRECARIUM_TOOL_SIMLOCK: FAKE_POOL,
    PRECARIUM_TOOL_AGENT_DEVICE: FAKE_DRIVER,
    FAKE_SIMLOCK_DIR: fake,
    FAKE_AD_DIR: driver,
    PRECARIUM_VIEWER: 'off',
    ...extraEnv,
  };
  const precarium = (cwd, ...args) => spawnSync(process.execPath, [PRECARIUM, ...args], { cwd, env, encoding: 'utf8' });
  const hook = (event, payload) => {
    const r = spawnSync(process.execPath, [PRECARIUM, 'hook', event], {
      cwd: payload.cwd,
      env,
      encoding: 'utf8',
      input: JSON.stringify(payload),
    });
    assert.equal(r.status, 0, r.stderr);
    return r.stdout.trim();
  };
  return {
    env,
    base,
    main,
    fake,
    driver,
    ticket: path.join(base, 'ticket'),
    precarium,
    hook,
    git,
    leases: () => JSON.parse(fs.readFileSync(path.join(fake, 'leases.json'), 'utf8')),
    /** What the stand-in pool was asked, one call on each line. */
    calls: () => fs.readFileSync(path.join(fake, 'calls.log'), 'utf8').trim().split('\n'),
    registry: () => JSON.parse(fs.readFileSync(path.join(base, 'home', 'registry.json'), 'utf8')),
  };
}
