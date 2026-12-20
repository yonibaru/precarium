// What precarium may delete or signal, and above all what it must not.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { sandbox, scratch as tmp } from './helpers.mjs';

process.env.PRECARIUM_HOME = tmp('home');
const derived = tmp('derived');
process.env.PRECARIUM_DERIVED_DATA = derived;

const builds = await import('../src/builds.mjs');
const sessions = await import('../src/sessions.mjs');
const app = await import('../src/app.mjs');
const evidence = await import('../src/evidence.mjs');
const { HOME_DIR, alive } = await import('../src/lib.mjs');

const children = [];
after(() => children.forEach((c) => c.kill('SIGKILL')));
/** A long-lived process that has nothing to do with precarium. */
function bystander(...args) {
  // The `--` matters: without it node takes the arguments as its own options and exits at once.
  const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 120000)', '--', ...args], { stdio: 'ignore', detached: true });
  children.push(child);
  return child;
}

const plist = (workspace) =>
  `<?xml version="1.0" encoding="UTF-8"?><!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd"><plist version="1.0"><dict>${workspace === null ? '' : `<key>WorkspacePath</key><string>${workspace}</string>`}</dict></plist>`;
const xcodeName = (project, letter) => `${project}-${letter.repeat(28)}`;
/** One project's build data, the way Xcode lays it out. */
function buildData(name, workspace, { withPlist = true } = {}) {
  const dir = path.join(derived, name);
  fs.mkdirSync(path.join(dir, 'Build', 'Products'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'Build', 'Products', 'App.o'), 'object code');
  if (withPlist) fs.writeFileSync(path.join(dir, 'info.plist'), plist(workspace));
  return dir;
}
const reset = () => {
  for (const entry of fs.readdirSync(derived)) fs.rmSync(path.join(derived, entry), { recursive: true, force: true });
};
const GONE = '/Volumes/work/trees/ticket-1';
const inside = (root) => `${root}/apps/mobile/ios/App.xcworkspace`;

test('only an absolute, normalized, deep path outside the home folder can be a deleted worktree', () => {
  const home = os.homedir();
  for (const bad of [
    '',
    undefined,
    null,
    42,
    'relative/path',
    './x',
    '/',
    '/Users',
    home,
    path.dirname(home),
    `${home}/`,
    '/a/b',
    '/a/b/../c/d',
    '/a/b/c/',
  ]) {
    assert.equal(builds.isSafeWorktreeRoot(bad), false, `must refuse ${JSON.stringify(bad)}`);
  }
  assert.equal(builds.isSafeWorktreeRoot(`${home}/work/trees/ticket-1`), true);
  assert.equal(builds.isSafeWorktreeRoot(GONE), true);
});

test('the build data of a deleted worktree is removed, and nothing else in DerivedData', () => {
  reset();
  const mine = buildData(xcodeName('App', 'a'), inside(GONE));
  buildData(xcodeName('App', 'b'), inside('/Volumes/work/trees/ticket-2'));
  buildData(xcodeName('Other', 'c'), '/Volumes/elsewhere/Other.xcodeproj');
  fs.mkdirSync(path.join(derived, 'ModuleCache.noindex'));
  fs.writeFileSync(path.join(derived, 'a-file.txt'), 'x');

  const removed = builds.removeBuildDataOf([GONE]);
  assert.deepEqual(removed, [mine]);
  assert.deepEqual(
    fs.readdirSync(derived).sort(),
    ['ModuleCache.noindex', xcodeName('App', 'b'), xcodeName('Other', 'c'), 'a-file.txt'].sort(),
  );
  assert.ok(fs.existsSync(derived), 'DerivedData itself stays');
});

test('a worktree that still exists keeps its build data', () => {
  reset();
  const root = path.join(tmp('alive'), 'trees', 'ticket');
  fs.mkdirSync(path.join(root, 'ios'), { recursive: true });
  const dir = buildData(xcodeName('App', 'a'), `${root}/ios/App.xcworkspace`);
  assert.deepEqual(builds.removeBuildDataOf([root]), []);
  assert.ok(fs.existsSync(path.join(dir, 'Build', 'Products', 'App.o')));
});

test('a path that could match many projects removes nothing', () => {
  reset();
  const home = os.homedir();
  const a = buildData(xcodeName('App', 'a'), `${home}/code/app/ios/App.xcworkspace`);
  const b = buildData(xcodeName('App', 'b'), '/Volumes/work/trees/ticket-1/ios/App.xcworkspace');
  for (const dangerous of [
    '',
    '/',
    '/Volumes',
    '/Volumes/work',
    home,
    path.dirname(home),
    'Volumes/work/trees/ticket-1',
    '/Volumes/work/trees/ticket-1/',
    '/Volumes/work/trees/../trees/ticket-1',
  ]) {
    assert.deepEqual(builds.removeBuildDataOf([dangerous]), [], `must remove nothing for ${JSON.stringify(dangerous)}`);
  }
  assert.ok(fs.existsSync(a) && fs.existsSync(b));
});

test('a similar worktree name is not the same worktree', () => {
  reset();
  const ten = buildData(xcodeName('App', 'a'), inside('/Volumes/work/trees/ticket-10'));
  const sibling = buildData(xcodeName('App', 'b'), inside('/Volumes/work/trees/ticket-1-copy'));
  assert.deepEqual(builds.removeBuildDataOf([GONE]), []);
  assert.ok(fs.existsSync(ten) && fs.existsSync(sibling));
});

test('folders that are not Xcode build data are left alone even if they name the worktree', () => {
  reset();
  const oddName = buildData('my-backup', inside(GONE));
  const noPlist = buildData(xcodeName('App', 'c'), inside(GONE), { withPlist: false });
  const noKey = buildData(xcodeName('App', 'd'), null);
  const relative = buildData(xcodeName('App', 'e'), 'trees/ticket-1/ios/App.xcworkspace');
  assert.deepEqual(builds.removeBuildDataOf([GONE]), []);
  for (const dir of [oddName, noPlist, noKey, relative]) assert.ok(fs.existsSync(dir), dir);
});

test('a link is never followed and never removed', () => {
  reset();
  const precious = path.join(tmp('precious'), 'data');
  fs.mkdirSync(precious);
  fs.writeFileSync(path.join(precious, 'thesis.txt'), 'irreplaceable');
  fs.writeFileSync(path.join(precious, 'info.plist'), plist(inside(GONE)));
  // A link in DerivedData, named like build data, pointing at a folder that even carries a matching info.plist.
  const link = path.join(derived, xcodeName('App', 'a'));
  fs.symlinkSync(precious, link);
  // Real build data that contains a link to something outside it.
  const real = buildData(xcodeName('App', 'b'), inside(GONE));
  fs.symlinkSync(precious, path.join(real, 'link-out'));

  assert.deepEqual(builds.removeBuildDataOf([GONE]), [real]);
  assert.ok(fs.lstatSync(link).isSymbolicLink(), 'the link itself stays');
  assert.equal(fs.readFileSync(path.join(precious, 'thesis.txt'), 'utf8'), 'irreplaceable');
});

test('a dry run reports and removes nothing', () => {
  reset();
  const dir = buildData(xcodeName('App', 'a'), inside(GONE));
  assert.deepEqual(builds.removeBuildDataOf([GONE], { dryRun: true }), [dir]);
  assert.ok(fs.existsSync(path.join(dir, 'Build', 'Products', 'App.o')));
});

test('a missing folder alone does not make a worktree deleted', () => {
  const registry = path.join(HOME_DIR, 'registry.json');
  const liveRepo = tmp('repo');
  const stillHere = tmp('here');
  fs.mkdirSync(HOME_DIR, { recursive: true });
  fs.writeFileSync(
    registry,
    JSON.stringify({
      worktrees: {},
      seen: {
        '/Volumes/unmounted/trees/ticket-1': { commonDir: '/Volumes/unmounted/repo/.git', at: 1 }, // repository unreachable too: a disk that is not mounted
        '/Volumes/work/trees/legacy': 12345, // an old record with no repository
        '/Volumes/work/trees/no-repo': { at: 1 },
        '/Volumes/work/trees/not-a-repo': { commonDir: liveRepo, at: 1 }, // folder exists but git cannot answer
        [stillHere]: { commonDir: liveRepo, at: 1 },
      },
    }),
  );
  assert.deepEqual(sessions.takeDeletedWorktrees(), []);
  assert.equal(Object.keys(JSON.parse(fs.readFileSync(registry, 'utf8')).seen).length, 5, 'unproven records are kept for later');
});

const config = { app: { dir: 'app', platforms: ['ios'] } };
const withBuildData = (sb, letter, root) => {
  const dir = path.join(sb.env.PRECARIUM_DERIVED_DATA, xcodeName('App', letter));
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'info.plist'), plist(`${root}/ios/App.xcworkspace`));
  fs.writeFileSync(path.join(dir, 'App.o'), 'object code');
  return dir;
};

test('git must agree that the worktree is gone', () => {
  const sb = sandbox({ config, env: { PRECARIUM_DERIVED_DATA: tmp('cli-derived') } });
  const mine = withBuildData(sb, 'a', sb.ticket);
  const mainData = withBuildData(sb, 'b', sb.main);
  assert.equal(sb.precarium(sb.ticket, 'start', '--no-app').status, 0);
  sb.precarium(sb.ticket, 'stop');

  // Deleted by hand: git still lists it, exactly as it would for a disk that is not mounted.
  fs.rmSync(sb.ticket, { recursive: true, force: true });
  assert.doesNotMatch(sb.precarium(sb.main, 'status').stderr, /Xcode build folder/);
  assert.ok(fs.existsSync(mine), 'kept: git has not confirmed the worktree is gone');
  assert.match(sb.precarium(sb.main, 'sweep', '--dry-run').stdout, /no Xcode build data of deleted worktrees/);

  // Once git no longer lists it, a dry run shows the folder and removes nothing.
  sb.git(sb.main, 'worktree', 'prune');
  assert.match(sb.precarium(sb.main, 'sweep', '--dry-run').stdout, new RegExp(`would remove:\\n${mine}`));
  assert.ok(fs.existsSync(mine));

  assert.match(sb.precarium(sb.main, 'status').stderr, /1 Xcode build folder\(s\) of deleted worktrees/);
  assert.equal(fs.existsSync(mine), false);
  assert.ok(fs.existsSync(mainData), 'the main checkout keeps its build data');
  assert.ok(fs.existsSync(path.join(sb.main, 'app', 'screen.js')), 'no source file is touched');
});

test('a worktree precarium never worked in is never cleaned', () => {
  const sb = sandbox({ config, env: { PRECARIUM_DERIVED_DATA: tmp('cli-derived') } });
  const untouched = withBuildData(sb, 'a', sb.ticket);
  sb.git(sb.main, 'worktree', 'remove', '../ticket');
  sb.precarium(sb.main, 'status');
  sb.precarium(sb.main, 'sweep');
  assert.ok(fs.existsSync(untouched));
});

test('stopping Metro never signals a process that only shares its old process id', () => {
  const dir = tmp('wt');
  const wt = { dir };
  const innocent = bystander();
  fs.writeFileSync(path.join(dir, 'metro.json'), JSON.stringify({ pid: innocent.pid, port: 8123 }));
  assert.equal(app.metroState(wt), null, 'not recognised as our Metro');
  app.stopMetro(wt);
  assert.equal(alive(innocent.pid), true, 'the unrelated process must survive');
  assert.equal(fs.existsSync(path.join(dir, 'metro.json')), false, 'the stale record is cleared');
});

test('stopping Metro does stop the Metro it started', async () => {
  const dir = tmp('wt');
  const wt = { dir };
  const metro = bystander('--port', '8124');
  fs.writeFileSync(path.join(dir, 'metro.json'), JSON.stringify({ pid: metro.pid, port: 8124 }));
  assert.equal(app.metroState(wt)?.port, 8124);
  app.stopMetro(wt);
  for (let i = 0; alive(metro.pid) && i < 40; i++) await new Promise((r) => setTimeout(r, 50));
  assert.equal(alive(metro.pid), false);
});

test('a Metro that built the bundle of a platform is not waited on for it again, and a new Metro is', async () => {
  const dir = tmp('wt');
  const wt = { dir };
  const metro = bystander('--port', '8126');
  // The process list shows a new process a moment after it starts.
  const state = () => app.metroState(wt);
  fs.writeFileSync(path.join(dir, 'metro.json'), JSON.stringify({ pid: metro.pid, port: 8126 }));
  for (let i = 0; !state() && i < 40; i++) await new Promise((r) => setTimeout(r, 50));
  assert.equal(state().bundled, undefined);
  app.markBundled(wt, 'android');
  app.markBundled(wt, 'android');
  app.markBundled(wt, 'ios');
  assert.deepEqual(state().bundled, ['android', 'ios']);
  // A Metro that starts later has built nothing: its state is written without the list.
  app.stopMetro(wt);
  for (let i = 0; alive(metro.pid) && i < 40; i++) await new Promise((r) => setTimeout(r, 50));
  assert.equal(state(), null);
  app.markBundled(wt, 'android');
  assert.equal(fs.existsSync(path.join(dir, 'metro.json')), false);
});

test('stopping a recording never signals a process that is not the recorder', async () => {
  const dir = tmp('wt');
  const root = path.dirname(dir);
  const wt = { root, dir, key: 'k' };
  const innocent = bystander();
  const file = path.join(dir, 'clip.mp4');
  fs.writeFileSync(file, 'video');
  const session = {
    name: 'ios-1',
    platform: 'ios',
    leaseId: 'lse_1',
    environment: {},
    recording: { name: 'clip', file, pid: innocent.pid, startedAt: Date.now() },
  };
  const done = await evidence.recordStop(wt, session);
  assert.equal(done.file, file);
  assert.equal(alive(innocent.pid), true, 'the unrelated process must survive');
});

test('an app id from configuration cannot point a folder outside the precarium home', () => {
  for (const id of ['../../../Documents', '/etc', '..', 'a/../../b', '.', '']) {
    const dir = builds.entryDir({ appId: id, hash: 'cafe0001' });
    assert.ok(dir.startsWith(path.join(HOME_DIR, 'builds') + path.sep), `${JSON.stringify(id)} -> ${dir}`);
    assert.equal(path.relative(path.join(HOME_DIR, 'builds'), dir).split(path.sep).includes('..'), false);
  }
});

test('an evidence name cannot leave the evidence folder', () => {
  const sb = sandbox({ config });
  sb.precarium(sb.ticket, 'start', '--no-app');
  for (const name of ['../../escape', '/tmp/x', 'a/b', '..\\x']) {
    const r = sb.precarium(sb.ticket, 'shot', name);
    assert.equal(r.status, 1, name);
    assert.match(r.stderr, /bad name/);
  }
  assert.equal(fs.existsSync(path.join(sb.ticket, '..', 'escape.png')), false);
});
