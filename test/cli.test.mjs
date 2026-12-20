import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { target } from '../src/driver.mjs';
import { FAKE_POOL, sandbox, scratch } from './helpers.mjs';

test('start leases every requested device and records it in the worktree', () => {
  const sb = sandbox();
  const r = sb.precarium(sb.ticket, 'start', '--ios', '2', '--except', 'photos,web');
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /ios-1 .*slim, kept: photos,web/);
  assert.deepEqual(fs.readdirSync(path.join(sb.ticket, '.precarium', 'sessions')).sort(), ['ios-1.json', 'ios-2.json']);
  assert.equal(sb.leases().length, 2);
  assert.deepEqual(Object.keys(sb.registry().worktrees[sb.ticket].sessions).sort(), ['ios-1', 'ios-2']);
});

test('sessions are invisible to git and do not block removing the worktree', () => {
  const sb = sandbox();
  assert.equal(sb.precarium(sb.ticket, 'start').status, 0);
  assert.equal(spawnSync('git', ['status', '--porcelain'], { cwd: sb.ticket, encoding: 'utf8' }).stdout, '');
  sb.git(sb.main, 'worktree', 'remove', '../ticket');
  assert.equal(fs.existsSync(sb.ticket), false);
});

test('start is all or nothing when the pool cannot serve the whole request', () => {
  const sb = sandbox({ capacity: 2 });
  const r = sb.precarium(sb.ticket, 'start', '--ios', '3');
  assert.equal(r.status, 11);
  assert.match(r.stderr, /pool full, nothing was leased/);
  assert.equal(sb.leases().length, 0, 'partial leases must be given back');
  assert.equal(fs.existsSync(path.join(sb.ticket, '.precarium', 'sessions')), false);
});

test('two worktrees get distinct devices and a later request adds to the first', () => {
  const sb = sandbox({ capacity: 3 });
  assert.equal(sb.precarium(sb.ticket, 'start').status, 0);
  assert.equal(sb.precarium(sb.main, 'start').status, 0);
  assert.match(sb.precarium(sb.ticket, 'start').stdout, /^ios-2 /);
  assert.equal(new Set(sb.leases().map((l) => l.deviceId)).size, 3);
});

test('exec needs a session name only when several are held', () => {
  const sb = sandbox({ capacity: 3 });
  sb.precarium(sb.ticket, 'start');
  const one = sb.precarium(sb.ticket, 'exec', '--', 'sh', '-c', 'echo $PRECARIUM_SESSION:$PRECARIUM_DEVICE:$SIMLOCK_IOS_DEVICE_SET');
  assert.equal(one.stdout.trim(), 'ios-1:UDID-1:/fake/set');
  sb.precarium(sb.ticket, 'start');
  const many = sb.precarium(sb.ticket, 'exec', '--', 'true');
  assert.equal(many.status, 1);
  assert.match(many.stderr, /several sessions held \(ios-1, ios-2\)/);
  assert.equal(sb.precarium(sb.ticket, 'exec', '--session', 'ios-2', '--', 'sh', '-c', 'exit 7').status, 7);
});

test('stop releases what the worktree holds and nothing else', () => {
  const sb = sandbox({ capacity: 3 });
  sb.precarium(sb.ticket, 'start', '--ios', '2');
  sb.precarium(sb.main, 'start');
  const stopped = sb.precarium(sb.ticket, 'stop');
  assert.equal(stopped.status, 0, stopped.stderr);
  assert.equal(sb.leases().length, 1);
  assert.equal(sb.registry().worktrees[sb.ticket], undefined);
});

test('sweep releases the devices of a worktree that was deleted', () => {
  const sb = sandbox();
  sb.precarium(sb.ticket, 'start', '--ios', '2');
  sb.git(sb.main, 'worktree', 'remove', '../ticket');
  const r = sb.precarium(sb.main, 'status');
  assert.match(r.stderr, /swept 2 session/);
  assert.equal(sb.leases().length, 0);
  assert.deepEqual(sb.registry().worktrees, {});
});

test('status drops a session whose lease the pool has reclaimed', () => {
  const sb = sandbox();
  sb.precarium(sb.ticket, 'start');
  spawnSync(process.execPath, [FAKE_POOL, 'release', 'lse_1'], { env: { ...process.env, FAKE_SIMLOCK_DIR: sb.fake } });
  assert.match(sb.precarium(sb.ticket, 'status').stdout, /ios-1 {2}expired and was reclaimed/);
  assert.match(sb.precarium(sb.ticket, 'status').stdout, /no sessions held/);
});

test('commands are pointed at the session device', () => {
  const wt = { key: 'abcdef1234' };
  const ios = { name: 'ios-1', platform: 'ios', address: 'UDID-1', leaseId: 'lse_aaa111', environment: { SIMLOCK_IOS_DEVICE_SET: '/set' } };
  const android = { name: 'android-1', platform: 'android', address: 'emulator-5554', leaseId: 'lse_bbb222', environment: {} };
  const args = (session, ...command) => target(command, session, wt)[1];

  assert.deepEqual(args(ios, 'agent-device', 'snapshot', '-i'), [
    'snapshot',
    '-i',
    '--session',
    'precarium-abcdef-ios-1-aaa111',
    '--platform',
    'ios',
    '--udid',
    'UDID-1',
    '--ios-simulator-device-set',
    '/set',
  ]);
  assert.deepEqual(args(android, 'agent-device', 'back'), [
    'back',
    '--session',
    'precarium-abcdef-android-1-bbb222',
    '--platform',
    'android',
    '--serial',
    'emulator-5554',
  ]);
  assert.deepEqual(args(ios, 'xcrun', 'simctl', 'io', '@device', 'screenshot', 'a.png'), ['simctl', 'io', 'UDID-1', 'screenshot', 'a.png']);
  assert.deepEqual(args(android, 'adb', 'shell', 'input', 'keyevent', '4'), [
    'adb',
    '-s',
    'emulator-5554',
    'shell',
    'input',
    'keyevent',
    '4',
  ]);
  assert.deepEqual(target(['echo', '@device'], ios, wt), ['echo', ['UDID-1']]);
});

test('deleting a worktree that precarium worked in also removes its Xcode build data', () => {
  const derived = scratch('derived');
  const sb = sandbox({ env: { PRECARIUM_DERIVED_DATA: derived } });
  const mine = path.join(derived, `App-${'a'.repeat(28)}`);
  const other = path.join(derived, `App-${'b'.repeat(28)}`);
  for (const [dir, workspace] of [
    [mine, path.join(sb.ticket, 'ios', 'App.xcworkspace')],
    [other, path.join(sb.main, 'ios', 'App.xcworkspace')],
  ]) {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(
      path.join(dir, 'info.plist'),
      `<?xml version="1.0" encoding="UTF-8"?><plist version="1.0"><dict><key>WorkspacePath</key><string>${workspace}</string></dict></plist>`,
    );
  }
  assert.equal(sb.precarium(sb.ticket, 'start').status, 0);
  sb.precarium(sb.ticket, 'stop');
  assert.ok(fs.existsSync(mine), 'kept while the worktree exists');
  sb.git(sb.main, 'worktree', 'remove', '../ticket');
  const swept = sb.precarium(sb.main, 'status');
  assert.match(swept.stderr, /1 Xcode build folder\(s\) of deleted worktrees/);
  assert.equal(fs.existsSync(mine), false);
  assert.ok(fs.existsSync(other), "another worktree's build data is untouched");
});
