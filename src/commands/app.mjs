// Getting the app up on held devices: the development build for this worktree's
// native code (from the cache, or built once), this worktree's Metro, and the app open on it.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import * as app from '../app.mjs';
import * as builds from '../builds.mjs';
import { APP_ID_KEY, PLATFORMS, PLATFORM_NAME, appDir, appIdOf, loadConfig } from '../config.mjs';
import { drive } from '../driver.mjs';
import { PRECARIUM_ENTRY, PrecariumError, lastLines, out, parseArgs, sleep, warn, worktree } from '../lib.mjs';
import * as sessions from '../sessions.mjs';
import { keepAlive, pick } from './held.mjs';

const BUILD_WAIT_MS = 8 * 60_000;
// An agent left to wait by itself watches for xcodebuild, which never ends while a session is held.
const WAIT_FOR_BUILD =
  'run `precarium launch` with a 10 minute time limit: it waits for the build, then opens the app. ' +
  'Do not wait for xcodebuild processes to end: the device driver keeps one running for each session.';
const buildLog = (wt) => path.join(wt.dir, 'build.log');
const quote = (text) => `'${text.replace(/'/g, `'\\''`)}'`;

/** Stop before a build or a launch that would use no environment values. */
export function requireEnvFiles(wt, config) {
  const missing = app.missingEnvFiles(wt, config);
  if (missing.length === 0) return;
  throw new PrecariumError(
    `this worktree has no ${missing.map((m) => path.relative(wt.root, m.to)).join(', ')}, and the main checkout has. ` +
      'Without it the app is built and run with no environment values. Copy it, then run this command again:\n' +
      missing.map((m) => `  cp ${quote(m.from)} ${quote(m.to)}`).join('\n'),
  );
}

/** Run `precarium build <args>` in the background, writing to the worktree's build log. */
function buildInBackground(wt, args) {
  fs.mkdirSync(wt.dir, { recursive: true });
  const log = fs.openSync(buildLog(wt), 'a');
  spawn(process.execPath, [PRECARIUM_ENTRY, 'build', ...args], { cwd: wt.root, detached: true, stdio: ['ignore', log, log] }).unref();
  fs.closeSync(log);
}

/** The development build for this worktree's native code: from the cache, or built once and cached. */
async function ensureBuild(wt, config, session) {
  const platform = session.platform;
  const hash = await builds.fingerprint(appDir(wt.root, config), platform);
  const entry = builds.entryFor(config, platform, hash);
  const cached = builds.cachedApp(entry);
  if (cached) return cached;

  // The build must outlive this command: an agent's shell kills a command, and every process under it, when its
  // time limit passes. `build --detach` starts the real build and exits at once, so the build is under no command.
  if (!builds.builder(entry)) buildInBackground(wt, ['--detach', '--session', session.name]);
  out(
    `no cached ${PLATFORM_NAME[platform]} build for this worktree's native code (${hash.slice(0, 8)}); building it once, which takes minutes. Log: ${buildLog(wt)}\n` +
      `This command waits for the build. If it is cut off, ${WAIT_FOR_BUILD}`,
  );
  // The builder computes the fingerprint before it takes the lock; give it time to appear.
  for (let i = 0; i < 40 && !builds.builder(entry) && !builds.cachedApp(entry); i++) await sleep(1000);
  const published = await builds.waitFor(entry, BUILD_WAIT_MS);
  if (published) return published;
  if (builds.builder(entry)) throw new PrecariumError(`the native build is still running: ${WAIT_FOR_BUILD}`, 4);
  const tail = fs.existsSync(buildLog(wt)) ? lastLines(fs.readFileSync(buildLog(wt), 'utf8'), 8) : '';
  throw new PrecariumError(`the native build failed:\n${tail}`);
}

/** Attach the driver and print the first screen, so the agent can act without a round of probing. */
async function showFirstScreen(wt, config, session) {
  const refs = (r) => r.stdout.split('\n').filter((l) => /^\s*@e\d/.test(l));
  let shown = await drive(wt, session, ['agent-device', 'open', appIdOf(config, session.platform), '--foreground']);
  // Bundle served is not yet screen drawn: wait for more than the bare application node.
  for (let i = 0; shown.code === 0 && refs(shown).length < 3 && i < 20; i++) {
    await sleep(1000);
    shown = await drive(wt, session, ['agent-device', 'snapshot', '-i']);
  }
  const screen = refs(shown).slice(0, 30);
  if (shown.code === 0 && screen.length) out(`screen on ${session.name}:\n${screen.join('\n')}`);
}

/** Metro for the worktree, the right build on each device, the app open on this worktree's code. */
export async function bringUpApp(wt, config, targets) {
  const metro = await app.ensureMetro(wt, config);
  for (const session of targets.filter((s) => !appIdOf(config, s.platform))) {
    warn(`${session.name}: precarium.json has no ${APP_ID_KEY[session.platform]}, so the app was not installed or opened on it`);
  }
  const launched = targets.filter((s) => appIdOf(config, s.platform));
  let bundled = true;
  for (const platform of PLATFORMS) {
    const devices = launched.filter((s) => s.platform === platform);
    if (devices.length === 0) continue;
    const artifact = await ensureBuild(wt, config, devices[0]);
    const logOffset = app.metroLogSize(wt);
    await Promise.all(devices.map((s) => app.launch(s, config, metro, artifact)));
    // Metro builds the bundle of a platform once and logs it once. A later device of that platform gets the bundle
    // with no log line, so only the first launch waits for the line.
    if (!app.metroState(wt)?.bundled?.includes(platform)) {
      const done = await app.waitForBundle(wt, logOffset);
      if (done) app.markBundled(wt, platform);
      bundled = done && bundled;
    }
  }
  out(`app: this worktree's code on Metro :${metro.port}${bundled ? '' : ' · the bundle did not finish; see `precarium logs`'}`);
  for (const session of launched) await showFirstScreen(wt, config, session);
}

export async function launchCommand(argv) {
  const { flags } = parseArgs(argv, { session: 'string' });
  const wt = worktree();
  const config = loadConfig(wt);
  if (!config.app) throw new PrecariumError('precarium.json has no app; run `precarium init`');
  const targets = flags.session ? [pick(wt, flags.session)] : sessions.list(wt);
  if (targets.length === 0) throw new PrecariumError('no session held by this worktree; run `precarium start`');
  requireEnvFiles(wt, config);
  const live = [];
  for (const session of targets) live.push(await keepAlive(wt, session));
  await bringUpApp(wt, config, live);
  return 0;
}

/** Build and cache the development build for this worktree's native code. Long; `precarium start` runs it detached. */
export async function buildCommand(argv) {
  const { flags } = parseArgs(argv, { session: 'string', detach: 'bool', platform: 'string' });
  const wt = worktree();
  const config = loadConfig(wt);
  const named = flags.session ? sessions.get(wt, flags.session) : null;
  const platform = flags.platform ?? named?.platform ?? (config.app?.ios?.bundleId || !config.app?.android?.package ? 'ios' : 'android');
  if (!PLATFORMS.includes(platform)) throw new PrecariumError('usage: precarium build [--platform ios|android]');
  const appId = appIdOf(config, platform);
  if (!appId) throw new PrecariumError(`precarium.json has no ${APP_ID_KEY[platform]}`);
  requireEnvFiles(wt, config);
  if (flags.detach) {
    // Start the real build and leave at once, so it is adopted by the system and survives whoever called us.
    buildInBackground(wt, ['--platform', platform, ...(flags.session ? ['--session', flags.session] : [])]);
    return 0;
  }
  const dir = appDir(wt.root, config);
  const hash = await builds.fingerprint(dir, platform);
  const options = { appDir: dir, entry: builds.entryFor(config, platform, hash), logFile: buildLog(wt), source: wt.root };
  const session = named ?? sessions.list(wt).find((s) => s.platform === platform);
  const artifact =
    platform === 'ios'
      ? await builds.buildIos({ ...options, udid: session?.address, scheme: config.app?.ios?.scheme })
      : await builds.buildAndroid({ ...options, variant: config.app?.android?.variant });
  if (platform === 'android') {
    // The first Gradle build rewrites library manifests inside node_modules (the React Native plugin removes their
    // `package` attribute), which moves the fingerprint of this worktree. The build that did it is the build for both.
    const after = await builds.fingerprint(dir, platform);
    if (after !== hash) builds.store(builds.entryFor(config, platform, after), artifact, { source: wt.root, sameBuildAs: hash });
  }
  out(`${PLATFORM_NAME[platform]} development build for native code ${hash.slice(0, 8)}: ${artifact}`);
  return 0;
}

/** Recent Metro errors and warnings. */
export function logs() {
  const wt = worktree();
  const file = app.metroLog(wt);
  if (!fs.existsSync(file)) throw new PrecariumError('no Metro log in this worktree');
  // Logs are untrusted text and can be large: errors and warnings only, capped.
  const lines = fs
    .readFileSync(file, 'utf8')
    .split('\n')
    .filter((l) => /error|warn|fail|exception/i.test(l));
  out(
    lines
      .slice(-30)
      .map((l) => l.slice(0, 300))
      .join('\n') || 'no errors or warnings in the Metro log',
  );
  return 0;
}
