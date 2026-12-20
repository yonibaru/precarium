import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { scratch } from './helpers.mjs';

// The cache lives under PRECARIUM_HOME, which is read when the module loads.
const home = scratch('builds');
process.env.PRECARIUM_HOME = home;
const builds = await import('../src/builds.mjs');

function fakeApp(name = 'Demo.app') {
  const dir = path.join(scratch('app'), name);
  fs.mkdirSync(dir);
  fs.writeFileSync(path.join(dir, 'Demo'), 'binary');
  return dir;
}

test('each app and each native fingerprint has its own cache entry', () => {
  const a = builds.entryDir({ appId: 'com.example.a', hash: 'aaaa1111' });
  assert.notEqual(a, builds.entryDir({ appId: 'com.example.a', hash: 'bbbb2222' }));
  assert.notEqual(a, builds.entryDir({ appId: 'com.example.b', hash: 'aaaa1111' }));
  assert.equal(a, builds.entryDir({ appId: 'com.example.a', hash: 'aaaa1111' }));
  assert.ok(a.startsWith(path.join(home, 'builds')));
});

test('a stored build is found again, and an empty entry is a miss', () => {
  const entry = builds.entryDir({ appId: 'com.example.store', hash: 'cafe0001' });
  assert.equal(builds.cachedApp(entry), null);
  const stored = builds.store(entry, fakeApp(), { source: 'test' });
  assert.equal(builds.cachedApp(entry), stored);
  assert.equal(fs.readFileSync(path.join(stored, 'Demo'), 'utf8'), 'binary');
  assert.equal(JSON.parse(fs.readFileSync(path.join(entry, 'artifact.json'), 'utf8')).source, 'test');
});

test('an Android .apk is cached beside the iOS build, never in its place', () => {
  const ios = builds.entryDir({ appId: 'com.example.both', hash: 'cafe0010' });
  const android = builds.entryDir({ appId: 'com.example.both', platform: 'android', hash: 'cafe0010' });
  assert.notEqual(ios, android);
  assert.ok(android.startsWith(path.join(home, 'builds', 'com.example.both', 'android', 'Debug')));
  const apk = path.join(scratch('apk'), 'app-debug.apk');
  fs.writeFileSync(apk, 'apk bytes');
  assert.equal(builds.cachedApp(android), null);
  const stored = builds.store(android, apk, { source: 'test' });
  assert.equal(builds.cachedApp(android), stored);
  assert.equal(fs.readFileSync(stored, 'utf8'), 'apk bytes');
  assert.equal(builds.cachedApp(ios), null);
  // A folder named like an .apk, or a file named like an .app, is not a build.
  const folder = path.join(scratch('fake'), 'folder.apk');
  fs.mkdirSync(folder, { recursive: true });
  assert.throws(() => builds.store(android, folder), /expected an iOS simulator \.app bundle or an Android \.apk file/);
});

test('only an .app bundle can be stored', () => {
  const entry = builds.entryDir({ appId: 'com.example.bad', hash: 'cafe0002' });
  const file = path.join(scratch('not-app'), 'Demo');
  fs.mkdirSync(file, { recursive: true });
  assert.throws(() => builds.store(entry, file), /expected an iOS simulator \.app bundle/);
});

test('a lock left by a dead process does not count as a running build', () => {
  const entry = builds.entryDir({ appId: 'com.example.lock', hash: 'cafe0003' });
  fs.mkdirSync(entry, { recursive: true });
  fs.writeFileSync(path.join(entry, 'build.lock'), JSON.stringify({ pid: 999999, startedAt: Date.now() }));
  assert.equal(builds.builder(entry), 0);
});

test('a waiter gets the build that another live process publishes', async () => {
  const entry = builds.entryDir({ appId: 'com.example.wait', hash: 'cafe0004' });
  fs.mkdirSync(entry, { recursive: true });
  // A stand-in builder: holds the lock while it lives, then publishes.
  const app = fakeApp();
  const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { stdio: 'ignore' });
  fs.writeFileSync(path.join(entry, 'build.lock'), JSON.stringify({ pid: child.pid, startedAt: Date.now() }));
  assert.equal(builds.builder(entry), child.pid);
  setTimeout(() => builds.store(entry, app), 300);
  const got = await builds.waitFor(entry, 10_000);
  child.kill();
  assert.equal(got, path.join(entry, 'Demo.app'));
});

test('a waiter stops when the builder dies without publishing', async () => {
  const entry = builds.entryDir({ appId: 'com.example.dies', hash: 'cafe0005' });
  fs.mkdirSync(entry, { recursive: true });
  const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 400)'], { stdio: 'ignore' });
  fs.writeFileSync(path.join(entry, 'build.lock'), JSON.stringify({ pid: child.pid, startedAt: Date.now() }));
  const started = Date.now();
  assert.equal(await builds.waitFor(entry, 30_000), null);
  assert.ok(Date.now() - started < 10_000, 'must not wait out the full timeout for a dead builder');
});

test('a chosen scheme or variant has its own cache entry, and the default keeps the plain one', () => {
  const config = { app: { ios: { bundleId: 'com.example.t' }, android: { package: 'com.example.t' } } };
  assert.equal(builds.entryFor(config, 'ios', 'cafe0006'), builds.entryDir({ appId: 'com.example.t', hash: 'cafe0006' }));
  const staging = {
    app: { ios: { bundleId: 'com.example.t', scheme: 'Staging' }, android: { package: 'com.example.t', variant: 'stagingDebug' } },
  };
  assert.notEqual(builds.entryFor(staging, 'ios', 'cafe0006'), builds.entryFor(config, 'ios', 'cafe0006'));
  assert.notEqual(builds.entryFor(staging, 'android', 'cafe0006'), builds.entryFor(config, 'android', 'cafe0006'));
});

test('the app scheme is built, not the first scheme in the folder', () => {
  const ios = scratch('ios');
  const schemes = path.join(ios, 'Demo.xcodeproj', 'xcshareddata', 'xcschemes');
  assert.equal(builds.schemeOf(ios, 'Demo'), 'Demo', 'no shared scheme');
  fs.mkdirSync(schemes, { recursive: true });
  for (const name of ['ADemoWidget', 'Demo', 'Demo-Staging']) fs.writeFileSync(path.join(schemes, `${name}.xcscheme`), '');
  assert.equal(builds.schemeOf(ios, 'Demo'), 'Demo');
  assert.equal(builds.schemeOf(ios, 'Demo', 'Demo-Staging'), 'Demo-Staging');
  fs.rmSync(path.join(schemes, 'Demo.xcscheme'));
  assert.equal(builds.schemeOf(ios, 'Demo'), 'ADemoWidget', 'else the first shared scheme');
});

test('the .apk of a variant is looked for where Gradle puts it', () => {
  const outputs = scratch('apk');
  assert.equal(builds.apkFolder(outputs, 'debug'), path.join(outputs, 'debug'));
  for (const dir of ['debug', 'staging/debug', 'staging/release', 'freeProd/debug'])
    fs.mkdirSync(path.join(outputs, dir), { recursive: true });
  assert.equal(builds.apkFolder(outputs, 'debug'), path.join(outputs, 'debug'));
  assert.equal(builds.apkFolder(outputs, 'stagingDebug'), path.join(outputs, 'staging', 'debug'));
  assert.equal(builds.apkFolder(outputs, 'freeProdDebug'), path.join(outputs, 'freeProd', 'debug'));
});
