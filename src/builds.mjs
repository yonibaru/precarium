// Native build cache: one development build per native fingerprint, shared by
// every worktree and every pool device.
//
// The cache layout, the per-entry build lock, the build steps and the
// "is the installed binary the cached one" check are adapted from simfleet
// (https://github.com/entropyconquers/simfleet, MIT, © 2026 Vishesh Raheja;
// src/local-build-cache.cjs and src/native.ts). See THIRD_PARTY_NOTICES.md.
//
// The fingerprint is not simfleet's file list. It is Expo's own
// (@expo/fingerprint), resolved from the app, which also covers config plugins
// and autolinked native modules.
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { appIdOf, buildTargetOf } from './config.mjs';
import { HOME_DIR, PKG_ROOT, PrecariumError, alive, androidSdk, firstLine, run, shortHash, sleep } from './lib.mjs';
import { simctl } from './pool.mjs';

const BUILDS_DIR = path.join(HOME_DIR, 'builds');

// These values come from configuration and become folder names: no separators, and never "." or "..".
const safeSegment = (value) =>
  String(value || 'default')
    .replace(/[^a-zA-Z0-9._-]+/g, '-')
    .replace(/^\.+/, '')
    .slice(0, 80) || 'default';

/** The one architecture an emulator on this computer runs. */
const ANDROID_ABI = process.arch === 'arm64' ? 'arm64-v8a' : 'x86_64';

const toolchains = {};
/** What built the app: a build made by another Xcode, or for another architecture, is another entry. */
function toolchain(platform) {
  toolchains[platform] ??= (() => {
    if (platform === 'android') return shortHash(`android\n${ANDROID_ABI}`, 12);
    const xcode = spawnSync('xcodebuild', ['-version'], { encoding: 'utf8' }).stdout?.trim() || 'xcode-unknown';
    return shortHash(`${process.arch}\n${xcode}`, 12);
  })();
  return toolchains[platform];
}

/**
 * Hash of everything that shapes the native app, by Expo's own tool. JavaScript
 * changes do not change it. Generated native folders are left out when git
 * ignores them, so a worktree that has run prebuild hashes like one that has not.
 * The app's own copy of the tool is used when it has one, so the hash follows the
 * app's Expo version; an app without one (plain React Native) gets precarium's copy.
 */
export async function fingerprint(appDir, platform = 'ios') {
  const ignored = ['ios', 'android'].filter((dir) => spawnSync('git', ['check-ignore', '-q', dir], { cwd: appDir }).status === 0);
  const options = { platforms: [platform], ignorePaths: ignored.map((dir) => `${dir}/**`), silent: true };
  const script = `
    const fp = require(require.resolve('@expo/fingerprint', { paths: [process.cwd(), ${JSON.stringify(PKG_ROOT)}] }));
    try { require('@expo/env').load(process.cwd(), { silent: true }); } catch {}
    fp.createFingerprintAsync(process.cwd(), ${JSON.stringify(options)}).then(
      (f) => process.stdout.write(f.hash),
      (e) => { process.stderr.write(String((e && e.message) || e)); process.exit(1); });`;
  const result = await run(process.execPath, ['-e', script], { cwd: appDir });
  if (result.code !== 0 || !/^[0-9a-f]{16,}$/.test(result.stdout)) {
    throw new PrecariumError(
      `cannot compute the native fingerprint in ${appDir}: ${firstLine(result.stderr) || 'no output from @expo/fingerprint'}`,
    );
  }
  return result.stdout;
}

/** Where the build for one fingerprint lives. Different apps, toolchains and configurations never share an entry. */
export function entryDir({ appId, platform = 'ios', configuration = 'Debug', hash }) {
  return path.join(
    BUILDS_DIR,
    safeSegment(appId),
    safeSegment(platform),
    safeSegment(configuration),
    toolchain(platform),
    safeSegment(hash),
  );
}

/** The entry of this app's build on a platform. A chosen scheme or variant is its own entry; the default keeps the plain one. */
export function entryFor(config, platform, hash) {
  const target = buildTargetOf(config, platform);
  return entryDir({ appId: appIdOf(config, platform), platform, configuration: target ? `Debug-${target}` : 'Debug', hash });
}

/** A build that can be installed: an iOS simulator .app folder, or an Android .apk file. */
function isArtifact(file) {
  const stat = fs.statSync(file, { throwIfNoEntry: false });
  if (file.endsWith('.app')) return Boolean(stat?.isDirectory());
  return file.endsWith('.apk') && Boolean(stat?.isFile());
}

export function cachedApp(entry) {
  try {
    const metadata = JSON.parse(fs.readFileSync(path.join(entry, 'artifact.json'), 'utf8'));
    const appPath = path.join(entry, metadata.appDirectory);
    return isArtifact(appPath) ? appPath : null;
  } catch {
    return null;
  }
}

const lockOwner = (lockPath) => {
  try {
    const pid = Number(JSON.parse(fs.readFileSync(lockPath, 'utf8')).pid);
    return pid && alive(pid) ? pid : 0;
  } catch {
    return 0; // a missing, partial or stale lock is abandoned
  }
};

/** Take a lock file for this process, or say who holds it. A dead holder's lock is cleared. */
function tryLock(lockPath) {
  fs.mkdirSync(path.dirname(lockPath), { recursive: true });
  for (;;) {
    try {
      const handle = fs.openSync(lockPath, 'wx');
      fs.writeFileSync(handle, `${JSON.stringify({ pid: process.pid, startedAt: Date.now() })}\n`);
      fs.closeSync(handle);
      return 0;
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
    }
    const owner = lockOwner(lockPath);
    if (owner) return owner;
    fs.rmSync(lockPath, { force: true });
  }
}

function unlock(lockPath) {
  try {
    if (Number(JSON.parse(fs.readFileSync(lockPath, 'utf8')).pid) === process.pid) fs.rmSync(lockPath, { force: true });
  } catch {
    /* already released */
  }
}

const entryLock = (entry) => path.join(entry, 'build.lock');
// CocoaPods and Xcode share machine-wide caches: two native builds at once corrupt them.
const MACHINE_LOCK = path.join(BUILDS_DIR, 'machine.lock');

/** The process building this entry now, or 0. */
export const builder = (entry) => lockOwner(entryLock(entry));

/** Wait for another process to publish this entry. Null when it gave up or the time ran out. */
export async function waitFor(entry, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const hit = cachedApp(entry);
    if (hit) return hit;
    if (!builder(entry) || Date.now() >= deadline) return cachedApp(entry);
    await sleep(1000);
  }
}

/** Publish a built .app or .apk under this entry. */
export function store(entry, appPath, extra = {}) {
  const appName = path.basename(appPath);
  if (!isArtifact(appPath)) throw new PrecariumError(`expected an iOS simulator .app bundle or an Android .apk file, got ${appPath}`);
  fs.mkdirSync(entry, { recursive: true });
  const temporary = path.join(entry, `${appName}.storing-${process.pid}`);
  const final = path.join(entry, appName);
  try {
    fs.rmSync(temporary, { recursive: true, force: true });
    // -c clones on APFS: instant, and no extra disk until either copy changes.
    if (spawnSync('cp', ['-Rc', appPath, temporary]).status !== 0) throw new PrecariumError(`could not copy ${appPath}`);
    fs.rmSync(final, { recursive: true, force: true });
    fs.renameSync(temporary, final);
    fs.writeFileSync(
      path.join(entry, 'artifact.json'),
      `${JSON.stringify({ appDirectory: appName, createdAt: new Date().toISOString(), ...extra }, null, 2)}\n`,
    );
  } finally {
    fs.rmSync(temporary, { recursive: true, force: true });
  }
  return final;
}

/** Whether the app on the device is byte for byte the cached build. */
export async function installedMatches(session, bundleId, artifactPath) {
  const container = await simctl(session, ['get_app_container', session.address, bundleId, 'app']);
  if (container.code !== 0) return false;
  const name = spawnSync('plutil', ['-extract', 'CFBundleExecutable', 'raw', '-o', '-', path.join(artifactPath, 'Info.plist')], {
    encoding: 'utf8',
  }).stdout?.trim();
  if (!name) return false;
  const cached = path.join(artifactPath, name);
  const installed = path.join(container.stdout.trim(), name);
  if (!fs.existsSync(cached) || !fs.existsSync(installed)) return false;
  return spawnSync('cmp', ['-s', cached, installed]).status === 0;
}

function step(log, cwd, env, command, args) {
  return new Promise((resolve) => {
    fs.writeSync(log, `\n$ ${command} ${args.join(' ')}\n`);
    const child = spawn(command, args, { cwd, env, stdio: ['ignore', log, log] });
    child.on('error', (e) => {
      fs.writeSync(log, `${e.message}\n`);
      resolve(127);
    });
    child.on('close', (code) => resolve(code ?? 1));
  });
}

/**
 * Build the development build for this entry and publish it. Returns the cached
 * artifact. If another process is already building the same entry, waits for it.
 * `steps` does the platform's work and returns the stored artifact.
 */
async function buildOnce({ entry, logFile, waitMs = 45 * 60_000 }, steps) {
  const existing = cachedApp(entry);
  if (existing) return existing;
  if (tryLock(entryLock(entry)) !== 0) {
    const published = await waitFor(entry, waitMs);
    if (!published) throw new PrecariumError('another process was building this entry and did not finish');
    return published;
  }
  fs.mkdirSync(path.dirname(logFile), { recursive: true });
  const log = fs.openSync(logFile, 'a');
  const say = (text) => fs.writeSync(log, `\n== ${text}\n`);
  try {
    // One native build at a time: CocoaPods, Xcode and Gradle share machine-wide caches, and one build already takes every core.
    for (let waited = false; tryLock(MACHINE_LOCK) !== 0; waited = true) {
      if (!waited) say('waiting for another native build on this machine to finish');
      await sleep(2000);
    }
    const env = {
      ...process.env,
      NODE_ENV: 'development',
      CI: '1',
      EXPO_NO_INTERACTIVE: '1',
      RCT_NO_LAUNCH_PACKAGER: '1', // the build must not open its own Metro window
    };
    const fail = (what, code) => new PrecariumError(`${what} failed with exit ${code}; see ${logFile}`);
    return await steps({ log, say, env, fail });
  } finally {
    unlock(MACHINE_LOCK);
    unlock(entryLock(entry));
    fs.closeSync(log);
  }
}

/** A cache miss regenerates the managed native project and runs the config plugins. A committed one is built as it is. */
async function prebuildIfGenerated(platform, appDir, { log, say, env, fail }) {
  const generated =
    spawnSync('git', ['check-ignore', '-q', platform], { cwd: appDir }).status === 0 || !fs.existsSync(path.join(appDir, platform));
  if (!generated) return;
  say(`expo prebuild (${platform})`);
  const expo = path.join(appDir, 'node_modules', '.bin', 'expo');
  const args = ['prebuild', '--platform', platform, '--no-install'];
  const code = await step(log, appDir, env, fs.existsSync(expo) ? expo : 'npx', fs.existsSync(expo) ? args : ['expo', ...args]);
  if (code !== 0) throw fail('expo prebuild', code);
}

/** The scheme to build: the one configured, else the shared scheme named like the project, else the first shared one. */
export function schemeOf(iosDir, project, configured) {
  if (configured) return configured;
  const folder = path.join(iosDir, `${project}.xcodeproj`, 'xcshareddata', 'xcschemes');
  const shared = (fs.existsSync(folder) ? fs.readdirSync(folder) : [])
    .filter((e) => e.endsWith('.xcscheme'))
    .map((e) => e.replace(/\.xcscheme$/, ''))
    .sort();
  return shared.includes(project) ? project : (shared[0] ?? project);
}

export function buildIos({ appDir, entry, udid, scheme: configured, logFile, source, waitMs }) {
  return buildOnce({ entry, logFile, waitMs }, async (tools) => {
    const { log, say, env, fail } = tools;
    const iosDir = path.join(appDir, 'ios');
    await prebuildIfGenerated('ios', appDir, tools);
    say('pod install');
    const pods = await step(log, iosDir, env, 'pod', ['install']);
    if (pods !== 0) throw fail('pod install', pods);

    const project = fs
      .readdirSync(iosDir)
      .find((e) => e.endsWith('.xcodeproj') && !e.startsWith('Pods'))
      ?.replace(/\.xcodeproj$/, '');
    if (!project) throw new PrecariumError(`no app project found in ${iosDir}`);
    const workspace = path.join(iosDir, `${project}.xcworkspace`);
    const scheme = schemeOf(iosDir, project, configured);
    if (!fs.existsSync(workspace)) throw new PrecariumError(`no workspace at ${workspace}`);
    const arch = process.arch === 'arm64' ? 'arm64' : 'x86_64';
    const xcodeArgs = [
      '-workspace',
      workspace,
      '-scheme',
      scheme,
      '-configuration',
      'Debug',
      '-destination',
      udid ? `id=${udid}` : 'generic/platform=iOS Simulator',
      'ONLY_ACTIVE_ARCH=YES',
      `ARCHS=${arch}`,
    ];
    say('xcodebuild');
    const built = await step(log, appDir, env, 'xcodebuild', [...xcodeArgs, 'build']);
    if (built !== 0) throw fail('xcodebuild', built);

    const settings = spawnSync('xcodebuild', [...xcodeArgs, '-showBuildSettings', '-json'], {
      cwd: appDir,
      env,
      encoding: 'utf8',
      maxBuffer: 64 * 1024 * 1024,
    });
    const target = JSON.parse(settings.stdout || '[]').find((s) =>
      String(s.buildSettings?.FULL_PRODUCT_NAME ?? '').endsWith('.app'),
    )?.buildSettings;
    const product = target ? path.join(target.TARGET_BUILD_DIR, target.FULL_PRODUCT_NAME) : null;
    if (!product || !fs.existsSync(product)) throw new PrecariumError(`the build succeeded but its .app was not found; see ${logFile}`);
    say(`publishing ${product}`);
    return store(entry, product, { source });
  });
}

const capital = (text) => text.charAt(0).toUpperCase() + text.slice(1);

/** Where Gradle puts the .apk of a variant: apk/<build type>, or apk/<flavor>/<build type> for "<flavor><Build type>". */
export function apkFolder(outputs, variant) {
  const folders = (dir) =>
    fs.existsSync(dir)
      ? fs
          .readdirSync(dir, { withFileTypes: true })
          .filter((e) => e.isDirectory())
          .map((e) => e.name)
      : [];
  for (const flavor of folders(outputs)) {
    const type = folders(path.join(outputs, flavor)).find((name) => `${flavor}${capital(name)}` === variant);
    if (type) return path.join(outputs, flavor, type);
  }
  return path.join(outputs, variant);
}

export function buildAndroid({ appDir, entry, variant = 'debug', logFile, source, waitMs }) {
  return buildOnce({ entry, logFile, waitMs }, async (tools) => {
    const { log, say, env, fail } = tools;
    const androidDir = path.join(appDir, 'android');
    await prebuildIfGenerated('android', appDir, tools);
    const gradlew = path.join(androidDir, 'gradlew');
    if (!fs.existsSync(gradlew)) throw new PrecariumError(`no Gradle project at ${androidDir}`);
    const task = `assemble${capital(variant)}`;
    say(`gradle ${task}`);
    // One architecture, the emulator's: the other three would multiply the native compile for nothing.
    // No daemon: a Gradle daemon would stay in memory for hours after a build that happens once.
    const args = [
      `app:${task}`,
      '-x',
      'lint',
      '-x',
      'test',
      '--configure-on-demand',
      '--build-cache',
      '--no-daemon',
      `-PreactNativeArchitectures=${ANDROID_ABI}`,
    ];
    const built = await step(log, androidDir, { ...env, ANDROID_HOME: androidSdk() }, gradlew, args);
    if (built !== 0) throw fail(`gradle ${task}`, built);

    const outputs = apkFolder(path.join(androidDir, 'app', 'build', 'outputs', 'apk'), variant);
    const apks = fs.existsSync(outputs) ? fs.readdirSync(outputs).filter((name) => name.endsWith('.apk')) : [];
    const apk = apks.find((name) => name.includes(ANDROID_ABI)) ?? apks.find((name) => name.includes('universal')) ?? apks[0];
    if (!apk) throw new PrecariumError(`the build succeeded but no .apk was found in ${outputs}; see ${logFile}`);
    say(`publishing ${path.join(outputs, apk)}`);
    return store(entry, path.join(outputs, apk), { source });
  });
}

const derivedDataDir = () => process.env.PRECARIUM_DERIVED_DATA || path.join(os.homedir(), 'Library', 'Developer', 'Xcode', 'DerivedData');

// How Xcode names one project's build data: "<Project>-<28 lowercase letters>".
const XCODE_ENTRY = /^.+-[a-z]{28}$/;

/**
 * A path that may be treated as a deleted worktree. Refuses anything that could
 * match more than one worktree's files: relative or unnormalized paths, the home
 * folder and everything above it, and paths fewer than three folders deep.
 */
export function isSafeWorktreeRoot(root) {
  if (typeof root !== 'string' || root === '' || !path.isAbsolute(root)) return false;
  if (path.normalize(root) !== root || root.endsWith(path.sep)) return false;
  const home = os.homedir();
  if (root === home || home.startsWith(`${root}${path.sep}`)) return false;
  return root.split(path.sep).filter(Boolean).length >= 3;
}

/**
 * Xcode keeps several gigabytes of build data per project folder, outside the
 * folder, and never removes it. This removes the build data of worktrees that
 * are gone. It is the only code in precarium that deletes outside its own folders,
 * so every condition must hold before anything is removed:
 *
 *   - the worktree path passes isSafeWorktreeRoot and does not exist;
 *   - the entry is a real folder (not a link) directly inside DerivedData,
 *     named the way Xcode names a project's build data;
 *   - its info.plist names a workspace inside that worktree;
 *   - that workspace does not exist either.
 *
 * What it removes is a build cache: Xcode rebuilds it on demand.
 */
export function removeBuildDataOf(deletedRoots, { dryRun = false } = {}) {
  const removed = [];
  const base = derivedDataDir();
  const roots = deletedRoots.filter((root) => isSafeWorktreeRoot(root) && !fs.existsSync(root));
  if (roots.length === 0 || !fs.existsSync(base)) return removed;
  for (const name of fs.readdirSync(base)) {
    if (!XCODE_ENTRY.test(name)) continue;
    const dir = path.join(base, name);
    const info = path.join(dir, 'info.plist');
    if (!fs.lstatSync(dir).isDirectory()) continue; // a link is never followed or removed
    if (!fs.lstatSync(info, { throwIfNoEntry: false })?.isFile()) continue;
    const workspace = spawnSync('plutil', ['-extract', 'WorkspacePath', 'raw', '-o', '-', info], { encoding: 'utf8' }).stdout?.trim();
    if (!workspace || !path.isAbsolute(workspace) || fs.existsSync(workspace)) continue;
    if (!roots.some((root) => workspace.startsWith(`${root}${path.sep}`))) continue;
    if (!dryRun) fs.rmSync(dir, { recursive: true, force: true });
    removed.push(dir);
  }
  return removed;
}
