// Expo dev-client model: one native build serves every pool device; each
// worktree runs one Metro that serves its own code to all the devices it holds.
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { installedMatches } from './builds.mjs';
import { appDir, isPackageName } from './config.mjs';
import { PrecariumError, alive, commandOf, lastLines, readJson, sleep, writeJson } from './lib.mjs';
import { adb, simctl } from './pool.mjs';

const metroFile = (wt) => path.join(wt.dir, 'metro.json');
export const metroLog = (wt) => path.join(wt.dir, 'metro.log');

/** Whether anything accepts connections on the port. */
function listening(port, host) {
  return new Promise((resolve) => {
    const socket = net.connect({ port, host });
    const done = (answer) => {
      socket.destroy();
      resolve(answer);
    };
    socket.setTimeout(400, () => done(false));
    socket.once('connect', () => done(true));
    socket.once('error', () => done(false));
  });
}

/**
 * Metro listens on every interface. Binding one address can succeed while another
 * Metro already owns the port, so ask whether anyone answers before trying to bind.
 */
async function portFree(port) {
  if ((await listening(port, '127.0.0.1')) || (await listening(port, '::1'))) return false;
  return new Promise((resolve) => {
    const server = net.createServer();
    server.once('error', () => resolve(false));
    server.listen(port, () => server.close(() => resolve(true)));
  });
}

async function freePort(from = 8100, to = 8199) {
  for (let port = from; port <= to; port++) if (await portFree(port)) return port;
  throw new PrecariumError(`no free Metro port between ${from} and ${to}`);
}

/**
 * Whether Metro on this port is up and serves this app folder. Metro names its
 * project in a response header; another worktree's Metro on the same port must
 * never be taken for ours, or the device would show that worktree's code.
 */
async function metroUp(port, projectDir) {
  try {
    const response = await fetch(`http://127.0.0.1:${port}/status`, { signal: AbortSignal.timeout(2000) });
    const root = response.headers.get('x-react-native-project-root');
    if (root && fs.realpathSync(root) !== fs.realpathSync(projectDir)) return false;
    return (await response.text()).includes('packager-status:running');
  } catch {
    return false;
  }
}

/**
 * Whether this process is the Metro we started. A process id is reused after its
 * owner dies, so "alive" alone could point at someone else's process.
 */
function isOurMetro(state) {
  return Boolean(state) && alive(state.pid) && commandOf(state.pid).includes(String(state.port));
}

export const metroState = (wt) => {
  const state = readJson(metroFile(wt));
  return isOurMetro(state) ? state : null;
};

/** Record that this Metro has built the bundle of a platform. It builds a bundle once, and logs it once. */
export function markBundled(wt, platform) {
  const state = metroState(wt);
  if (state && !state.bundled?.includes(platform)) writeJson(metroFile(wt), { ...state, bundled: [...(state.bundled ?? []), platform] });
}

export function stopMetro(wt) {
  const state = readJson(metroFile(wt));
  if (isOurMetro(state)) {
    // Metro runs under a shell in its own process group; signal the whole group.
    try {
      process.kill(-state.pid, 'SIGTERM');
    } catch {
      process.kill(state.pid, 'SIGTERM');
    }
  }
  fs.rmSync(metroFile(wt), { force: true });
  return Boolean(state);
}

/**
 * Environment files (.env, .env.local, …) that the main checkout's app folder has and this worktree's lacks.
 * They are not in git, so a new worktree starts without them; the app then builds and runs with no values.
 */
export function missingEnvFiles(wt, config) {
  const from = appDir(wt.mainCheckout, config);
  const here = appDir(wt.root, config);
  if (from === here || !fs.existsSync(from)) return [];
  return (
    fs
      .readdirSync(from)
      .filter((name) => /^\.env(\..+)?$/.test(name) && fs.statSync(path.join(from, name), { throwIfNoEntry: false })?.isFile())
      // A file in git comes with the worktree; if it is absent there, the branch removed it on purpose.
      .filter((name) => spawnSync('git', ['ls-files', '--error-unmatch', name], { cwd: from, stdio: 'ignore' }).status !== 0)
      .filter((name) => !fs.existsSync(path.join(here, name)))
      .map((name) => ({ name, from: path.join(from, name), to: path.join(here, name) }))
  );
}

/** One Metro per worktree, on its own port. */
export async function ensureMetro(wt, config) {
  const cwd = appDir(wt.root, config);
  if (!fs.existsSync(cwd)) throw new PrecariumError(`app directory ${cwd} does not exist (precarium.json app.dir)`);
  const running = metroState(wt);
  if (running && (await metroUp(running.port, cwd))) return running;
  stopMetro(wt);

  const port = await freePort();
  const template = config.app?.metro ?? 'npx expo start --dev-client --port {port}';
  fs.mkdirSync(wt.dir, { recursive: true });
  const log = fs.openSync(metroLog(wt), 'w');
  const child = spawn('sh', ['-c', template.replaceAll('{port}', String(port))], {
    cwd,
    detached: true,
    stdio: ['ignore', log, log],
    env: { ...process.env, CI: '1', REACT_NATIVE_PACKAGER_HOSTNAME: '127.0.0.1', EXPO_NO_TELEMETRY: '1' },
  });
  child.unref();
  fs.closeSync(log);
  const state = { pid: child.pid, port, startedAt: Date.now() };
  writeJson(metroFile(wt), state);

  for (let i = 0; !(await metroUp(port, cwd)); i++) {
    if (child.exitCode !== null || i > 180) {
      stopMetro(wt);
      throw new PrecariumError(`Metro did not come up on port ${port}:\n${lastLines(fs.readFileSync(metroLog(wt), 'utf8'), 6)}`);
    }
    await sleep(1000);
  }
  return state;
}

export const metroLogSize = (wt) => fs.statSync(metroLog(wt), { throwIfNoEntry: false })?.size ?? 0;

/** What a file gained after a byte offset. */
function readFrom(file, offset) {
  const fd = fs.openSync(file, 'r');
  try {
    const gained = Buffer.alloc(Math.max(0, fs.fstatSync(fd).size - offset));
    fs.readSync(fd, gained, 0, gained.length, offset);
    return gained.toString('utf8');
  } finally {
    fs.closeSync(fd);
  }
}

// eslint-disable-next-line no-control-regex
const COLORS = /\u001b\[[0-9;]*m/g;

/**
 * Whether the log says an app's request for the bundle has been served. Expo's Metro logs
 * "iOS Bundled 2987ms …". Plain Metro logs " BUNDLE  ./index.js" when a bundle is done, and
 * the same line after an error, so there the line counts only without an error before it.
 */
export function bundleOutcome(log) {
  const text = log.replace(COLORS, '');
  const failed = /Bundling failed|SyntaxError|Unable to resolve/.test(text);
  if (/Bundled \d+ms/.test(text) || (!failed && /^\s*BUNDLE\s+\S/m.test(text))) return true;
  return failed ? false : null;
}

export async function waitForBundle(wt, fromOffset, timeoutMs = 240_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const outcome = bundleOutcome(readFrom(metroLog(wt), fromOffset));
    if (outcome !== null) return outcome;
    await sleep(1000);
  }
  return false;
}

const EXPO_DEV_CLIENT_DEFAULTS = {
  EXDevMenuIsOnboardingFinished: true,
  EXDevMenuShowsAtLaunch: false,
  EXDevMenuShowFloatingActionButton: false,
};

// The same three settings as on iOS, in the place the Android dev menu reads them.
const ANDROID_DEV_MENU_PREFERENCES = `<?xml version='1.0' encoding='utf-8' standalone='yes' ?>
<map>
    <boolean name="isOnboardingFinished" value="true" />
    <boolean name="showsAtLaunch" value="false" />
    <boolean name="showFab" value="false" />
</map>
`;

const buildIds = new Map();
/** A short id of a build's bytes. An .apk cannot be compared with what is installed, so the device is told this id. */
function buildIdOf(file) {
  const { size, mtimeMs } = fs.statSync(file);
  const key = `${file}:${size}:${mtimeMs}`;
  if (!buildIds.has(key)) {
    const hash = createHash('sha1');
    const done = new Promise((resolve, reject) => {
      fs.createReadStream(file)
        .on('data', (chunk) => hash.update(chunk))
        .on('error', reject)
        .on('end', () => resolve(hash.digest('hex').slice(0, 16)));
    });
    buildIds.set(key, done);
  }
  return buildIds.get(key);
}

async function launchAndroid(session, config, metro, artifactPath) {
  const id = config.app?.android?.package;
  if (!isPackageName(id)) throw new PrecariumError(`precarium.json app.android.package is not a package name: ${JSON.stringify(id)}`);
  const build = await buildIdOf(artifactPath);
  const marker = `/data/local/tmp/precarium-${id}.build`;
  const present = (await adb(session, ['shell', 'pm', 'path', id])).stdout.includes('package:');
  if (!present || (await adb(session, ['shell', 'cat', marker])).stdout.trim() !== build) {
    const result = await adb(session, ['install', '-r', '-t', '-d', artifactPath]);
    if (result.code !== 0 || !/Success/.test(result.stdout)) {
      throw new PrecariumError(`installing the development build failed: ${lastLines(result.stderr || result.stdout)}`);
    }
    await adb(session, ['shell', `echo ${build} > ${marker}`]);
  }
  await adb(session, ['shell', 'am', 'force-stop', id]);
  const expo = config.app?.expo !== false;
  // A fresh Expo dev client opens its developer menu over the app; see the iOS note below.
  if (expo)
    await adb(
      session,
      ['shell', `run-as ${id} sh -c 'mkdir -p shared_prefs && cat > shared_prefs/expo.modules.devmenu.sharedpreferences.xml'`],
      ANDROID_DEV_MENU_PREFERENCES,
    );
  // The emulator's own 127.0.0.1 must lead to Metro on this computer. 8081 is where a plain React Native build looks.
  for (const port of [metro.port, 8081]) await adb(session, ['reverse', `tcp:${port}`, `tcp:${metro.port}`]);
  const activity = lastLines((await adb(session, ['shell', 'cmd', 'package', 'resolve-activity', '--brief', id])).stdout).trim();
  if (!activity?.startsWith(`${id}/`)) throw new PrecariumError(`${id} is installed but has no activity to open`);
  // The dev client takes its Metro address from the link it is opened with; it reads the host of the link, not the scheme.
  const link = `precarium://expo-development-client/?url=${encodeURIComponent(`http://127.0.0.1:${metro.port}`)}`;
  const started = await adb(session, ['shell', 'am', 'start', '-n', activity, ...(expo ? ['-d', `'${link}'`] : [])]);
  if (started.code !== 0 || /^Error/m.test(started.stdout + started.stderr)) {
    throw new PrecariumError(`launching ${id} failed: ${lastLines(started.stderr || started.stdout)}`);
  }
}

/** The type flag and value that `defaults write` takes for a JSON value. */
function defaultsValue(value) {
  if (typeof value === 'boolean') return ['-bool', value ? 'YES' : 'NO'];
  if (Number.isInteger(value)) return ['-int', String(value)];
  if (typeof value === 'number') return ['-float', String(value)];
  if (typeof value === 'string') return ['-string', value];
  throw new PrecariumError(`precarium.json app.ios.defaults: ${JSON.stringify(value)} is not a boolean, a number or a string`);
}

/** Put this build on the device unless it is already there, then open it on this worktree's Metro. */
export async function launch(session, config, metro, artifactPath) {
  if (session.platform === 'android') return launchAndroid(session, config, metro, artifactPath);
  const bundleId = config.app?.ios?.bundleId;
  if (!(await installedMatches(session, bundleId, artifactPath))) {
    const result = await simctl(session, ['install', session.address, artifactPath]);
    if (result.code !== 0) throw new PrecariumError(`installing the development build failed: ${lastLines(result.stderr)}`);
  }
  // A fresh Expo dev client opens its developer menu over the app on first launch,
  // which hides the screen from the agent and from every screenshot. An app without the
  // dev client asks React Native's own setting for Metro's address, or it would try port 8081.
  const expo = config.app?.expo !== false;
  const defaults = {
    ...(expo ? EXPO_DEV_CLIENT_DEFAULTS : { RCT_jsLocation: `127.0.0.1:${metro.port}` }),
    ...(config.app?.ios?.defaults ?? {}),
  };
  for (const [key, value] of Object.entries(defaults)) {
    await simctl(session, ['spawn', session.address, 'defaults', 'write', bundleId, key, ...defaultsValue(value)]);
  }
  await simctl(session, ['terminate', session.address, bundleId]);
  const started = await simctl(session, ['launch', session.address, bundleId, '--initialUrl', `http://127.0.0.1:${metro.port}`]);
  if (started.code !== 0) throw new PrecariumError(`launching ${bundleId} failed: ${lastLines(started.stderr)}`);
}

export const _testing = { portFree, metroUp };
