import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { test } from 'node:test';
import { _testing, bundleOutcome, launch, missingEnvFiles } from '../src/app.mjs';
import { FAKE_POOL, sandbox, scratch as dir } from './helpers.mjs';

/** A stand-in Metro that says which project it serves, listening the way Metro does (every interface). */
function fakeMetro(projectRoot) {
  return new Promise((resolve) => {
    const server = http.createServer((request, response) => {
      response.setHeader('X-React-Native-Project-Root', projectRoot);
      response.end('packager-status:running');
    });
    server.listen(0, () => resolve(server));
  });
}

test('a port that another Metro listens on is not free', async () => {
  const server = await fakeMetro(dir('other'));
  const { port } = server.address();
  assert.equal(await _testing.portFree(port), false);
  await new Promise((r) => server.close(r));
  assert.equal(await _testing.portFree(port), true);
});

test('Metro of another worktree on the same port is never taken for ours', async () => {
  const theirs = dir('theirs');
  const ours = dir('ours');
  const server = await fakeMetro(theirs);
  const { port } = server.address();
  assert.equal(await _testing.metroUp(port, ours), false, 'their Metro must not pass as ours');
  assert.equal(await _testing.metroUp(port, theirs), true);
  await new Promise((r) => server.close(r));
  assert.equal(await _testing.metroUp(port, theirs), false, 'nothing listening');
});

const appConfig = { app: { dir: 'app', ios: { bundleId: 'com.example.app' } } };

test('a worktree without an environment file of the main checkout is stopped before anything is leased or built', () => {
  const sb = sandbox({ config: appConfig });
  fs.writeFileSync(path.join(sb.main, 'app', '.env.local'), 'EXPO_PUBLIC_KEY=secret-value\n');
  const copy = `cp '${path.join(sb.main, 'app', '.env.local')}' '${path.join(sb.ticket, 'app', '.env.local')}'`;
  for (const command of ['start', 'build']) {
    const refused = sb.precarium(sb.ticket, command);
    assert.equal(refused.status, 1, command);
    assert.match(refused.stderr, /has no app\/\.env\.local, and the main checkout has/);
    assert.ok(refused.stderr.includes(copy), refused.stderr);
    assert.equal(refused.stderr.includes('secret-value'), false, 'the contents are never shown');
  }
  assert.equal(fs.existsSync(path.join(sb.ticket, '.precarium', 'sessions')), false, 'no device was leased');
  // A device without the app is still available; opening the app on it is held back the same way.
  assert.equal(sb.precarium(sb.ticket, 'start', '--no-app').status, 0);
  assert.ok(sb.precarium(sb.ticket, 'launch').stderr.includes(copy));
});

test('only environment files that git does not carry are asked for', () => {
  const sb = sandbox({ config: appConfig });
  const wt = { root: sb.ticket, mainCheckout: sb.main };
  const file = (root, name) => path.join(root, 'app', name);
  const missing = () =>
    missingEnvFiles(wt, appConfig)
      .map((m) => m.name)
      .sort();
  assert.deepEqual(missing(), []);
  // In git, but added after the branch was cut: the worktree's own history decides, not precarium.
  fs.writeFileSync(file(sb.main, '.env.example'), 'KEY=\n');
  sb.git(sb.main, 'add', 'app/.env.example');
  sb.git(sb.main, 'commit', '-q', '-m', 'example');
  fs.writeFileSync(file(sb.main, '.envrc'), '');
  fs.mkdirSync(file(sb.main, '.env.d'));
  assert.deepEqual(missing(), []);
  fs.writeFileSync(file(sb.main, '.env'), 'KEY=1\n');
  fs.writeFileSync(file(sb.main, '.env.local'), 'KEY=2\n');
  assert.deepEqual(missing(), ['.env', '.env.local']);
  fs.writeFileSync(file(sb.ticket, '.env'), ''); // the worktree's own file, even an empty one, is its decision
  assert.deepEqual(missing(), ['.env.local']);
  fs.copyFileSync(file(sb.main, '.env.local'), file(sb.ticket, '.env.local'));
  assert.deepEqual(missing(), []);
  assert.deepEqual(
    missingEnvFiles({ root: sb.main, mainCheckout: sb.main }, appConfig),
    [],
    'the main checkout is never short of its own files',
  );
});

test("on Android the cached build is installed once, then the app is opened on this worktree's Metro", async () => {
  const pool = dir('pool');
  process.env.PRECARIUM_TOOL_SIMLOCK = FAKE_POOL;
  process.env.FAKE_SIMLOCK_DIR = pool;
  const calls = () =>
    fs
      .readFileSync(path.join(pool, 'calls.log'), 'utf8')
      .trim()
      .split('\n')
      .map((line) => line.replace(/^adb -s emulator-5554 /, ''));
  const session = { name: 'android-1', platform: 'android', address: 'emulator-5554', environment: {} };
  const config = { app: { dir: 'app', android: { package: 'com.example.app' } } };
  const apk = (contents) => {
    const file = path.join(dir('cache'), 'app-debug.apk');
    fs.writeFileSync(file, contents);
    return file;
  };
  const first = apk('build one');
  const mark = createHash('sha1').update('build one').digest('hex').slice(0, 16);

  await launch(session, config, { port: 8123 }, first);
  assert.deepEqual(calls(), [
    'shell pm path com.example.app',
    `install -r -t -d ${first}`,
    `shell echo ${mark} > /data/local/tmp/precarium-com.example.app.build`,
    'shell am force-stop com.example.app',
    "shell run-as com.example.app sh -c 'mkdir -p shared_prefs && cat > shared_prefs/expo.modules.devmenu.sharedpreferences.xml'",
    'reverse tcp:8123 tcp:8123',
    'reverse tcp:8081 tcp:8123',
    'shell cmd package resolve-activity --brief com.example.app',
    "shell am start -n com.example.app/.MainActivity -d 'precarium://expo-development-client/?url=http%3A%2F%2F127.0.0.1%3A8123'",
  ]);
  const preferences = fs.readFileSync(path.join(pool, 'prefs.xml'), 'utf8');
  assert.match(preferences, /name="isOnboardingFinished" value="true"/);
  assert.match(preferences, /name="showsAtLaunch" value="false"/);

  // The same build again is not installed again, wherever the cache keeps it; a different build is.
  fs.rmSync(path.join(pool, 'calls.log'));
  await launch(session, config, { port: 8123 }, first);
  assert.equal(
    calls().some((call) => call.startsWith('install')),
    false,
  );
  fs.rmSync(path.join(pool, 'calls.log'));
  await launch(session, config, { port: 8123 }, apk('build one'));
  assert.equal(
    calls().some((call) => call.startsWith('install')),
    false,
    'the same bytes under another fingerprint',
  );
  assert.equal(calls().at(-1).startsWith('shell am start -n com.example.app/.MainActivity'), true);
  fs.rmSync(path.join(pool, 'calls.log'));
  const second = apk('build two');
  await launch(session, config, { port: 8123 }, second);
  assert.equal(calls().filter((call) => call.startsWith('install')).length, 1);

  // A plain React Native build has no dev client: no link, and no dev-menu settings.
  fs.rmSync(path.join(pool, 'calls.log'));
  await launch(session, { app: { ...config.app, expo: false } }, { port: 8123 }, second);
  assert.equal(calls().at(-1), 'shell am start -n com.example.app/.MainActivity');
  assert.equal(
    calls().some((call) => call.includes('run-as')),
    false,
  );
});

test("a package name that is not one never reaches the emulator's shell", async () => {
  const session = { name: 'android-1', platform: 'android', address: 'emulator-5554', environment: {} };
  for (const id of ['com.example; rm -rf /', '$(reboot)', '', undefined, 'a b']) {
    await assert.rejects(launch(session, { app: { android: { package: id } } }, { port: 8123 }, '/x/aaaa/app.apk'), /not a package name/);
  }
});

test('each platform is leased with its own device model', () => {
  const sb = sandbox({
    capacity: 4,
    config: {
      app: {
        dir: 'app',
        platforms: ['ios', 'android'],
        ios: { bundleId: 'com.example.app', device: 'iPhone 18 Pro' },
        android: { package: 'com.example.app' },
      },
    },
  });
  const r = sb.precarium(sb.ticket, 'start', '--no-app', '--ios', '1', '--android', '1');
  assert.equal(r.status, 0, r.stderr);
  const leases = sb.calls().filter((line) => line.startsWith('lease '));
  const ios = leases.find((line) => line.includes('--platform ios'));
  const android = leases.find((line) => line.includes('--platform android'));
  assert.match(ios, /--device iPhone 18 Pro/);
  assert.doesNotMatch(android, /--device/, 'the iOS model is not asked of the Android pool');
});

test("on iOS the app is told this worktree's Metro, with or without the Expo dev client", async () => {
  const pool = dir('pool');
  process.env.PRECARIUM_TOOL_SIMLOCK = FAKE_POOL;
  process.env.FAKE_SIMLOCK_DIR = pool;
  const calls = () =>
    fs
      .readFileSync(path.join(pool, 'calls.log'), 'utf8')
      .trim()
      .split('\n')
      .filter((line) => !line.startsWith('simctl get_app_container'));
  const session = { name: 'ios-1', platform: 'ios', address: 'UDID-1', environment: {} };
  const app = path.join(dir('cache'), 'App.app');
  fs.mkdirSync(app);
  const write = 'simctl spawn UDID-1 defaults write com.example.app';

  await launch(session, appConfig, { port: 8123 }, app);
  assert.deepEqual(calls(), [
    `simctl install UDID-1 ${app}`,
    `${write} EXDevMenuIsOnboardingFinished -bool YES`,
    `${write} EXDevMenuShowsAtLaunch -bool NO`,
    `${write} EXDevMenuShowFloatingActionButton -bool NO`,
    'simctl terminate UDID-1 com.example.app',
    'simctl launch UDID-1 com.example.app --initialUrl http://127.0.0.1:8123',
  ]);

  // Plain React Native reads the address of Metro from its own setting; without it, it asks port 8081.
  fs.rmSync(path.join(pool, 'calls.log'));
  const plain = { app: { ...appConfig.app, expo: false, ios: { ...appConfig.app.ios, defaults: { Flag: true, Count: 3, Name: 'qa' } } } };
  await launch(session, plain, { port: 8123 }, app);
  const written = calls().filter((line) => line.startsWith(write));
  assert.deepEqual(written, [
    `${write} RCT_jsLocation -string 127.0.0.1:8123`,
    `${write} Flag -bool YES`,
    `${write} Count -int 3`,
    `${write} Name -string qa`,
  ]);

  const bad = { app: { ...appConfig.app, ios: { ...appConfig.app.ios, defaults: { List: [1] } } } };
  await assert.rejects(launch(session, bad, { port: 8123 }, app), /app\.ios\.defaults: \[1\] is not a boolean, a number or a string/);
});

test('a served bundle is recognized in the log of Expo and of plain Metro', () => {
  assert.equal(bundleOutcome('Waiting on http://localhost:8123\n'), null, 'nothing yet');
  assert.equal(bundleOutcome('iOS Bundled 2987ms index.js (1234 modules)\n'), true);
  assert.equal(bundleOutcome('iOS Bundling failed 120ms index.js\nUnable to resolve module ./x\n'), false);
  // Plain Metro, with its colors: the done line, and the same line after an error.
  assert.equal(
    bundleOutcome('\u001b[32m\u001b[7m\u001b[1m BUNDLE \u001b[22m\u001b[27m\u001b[39m\u001b[2m ./\u001b[22m\u001b[1mindex.js\u001b[22m\n'),
    true,
  );
  assert.equal(bundleOutcome('error: Unable to resolve module ./missing from index.js\n BUNDLE  ./index.js\n'), false);
});
