// Evidence lives inside the worktree, so deleting the worktree deletes it.
// Recording is done by precarium with the platform's own recorder, independent of
// whichever driver the agent uses.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { PrecariumError, alive, commandOf, git, lastLines, sleep, tool, writeJson } from './lib.mjs';
import { adb } from './pool.mjs';
import * as sessions from './sessions.mjs';

export const evidenceDir = (wt) => path.join(wt.dir, 'evidence');
const currentFile = (wt) => path.join(evidenceDir(wt), 'current');
const offFile = (wt) => path.join(evidenceDir(wt), 'off');

export const link = (file) => `file://${encodeURI(file)}`;

/** Whether the developer turned the session-start evidence hint off for this worktree. */
export const checkIsOff = (wt) => fs.existsSync(offFile(wt));

export function setCheck(wt, on) {
  if (on) return fs.rmSync(offFile(wt), { force: true });
  fs.mkdirSync(evidenceDir(wt), { recursive: true });
  return fs.writeFileSync(offFile(wt), '');
}

export function newRun(wt) {
  const id = new Date().toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 15);
  fs.mkdirSync(path.join(evidenceDir(wt), id), { recursive: true });
  fs.writeFileSync(currentFile(wt), `${id}\n`);
  return path.join(evidenceDir(wt), id);
}

export function currentRun(wt, { create = true } = {}) {
  if (fs.existsSync(currentFile(wt))) {
    const dir = path.join(evidenceDir(wt), fs.readFileSync(currentFile(wt), 'utf8').trim());
    if (fs.existsSync(dir)) return dir;
  }
  return create ? newRun(wt) : null;
}

function target(wt, session, name, extension) {
  if (!/^[\w.-]+$/.test(name)) throw new PrecariumError(`bad name "${name}"; use letters, digits, dot, dash, underscore`);
  const dir = path.join(currentRun(wt), session.platform);
  fs.mkdirSync(dir, { recursive: true });
  return path.join(dir, `${name}.${extension}`);
}

async function startIos(session, file) {
  const set = session.environment.SIMLOCK_IOS_DEVICE_SET;
  const logFile = `${file}.log`;
  const log = fs.openSync(logFile, 'w');
  const args = ['simctl', ...(set ? ['--set', set] : []), 'io', session.address, 'recordVideo', '--codec=h264', '--force', file];
  const child = spawn('xcrun', args, { detached: true, stdio: ['ignore', log, log] });
  child.unref();
  fs.closeSync(log);
  // simctl says "Recording started" once it has the first frame; before that a stop loses the file.
  for (let i = 0; !fs.readFileSync(logFile, 'utf8').includes('Recording started'); i++) {
    if (child.exitCode !== null || i > 80)
      throw new PrecariumError(`recording did not start: ${lastLines(fs.readFileSync(logFile, 'utf8'))}`);
    await sleep(250);
  }
  return { pid: child.pid };
}

async function startAndroid(session, name) {
  // /sdcard is not writable right after boot; this path always is.
  const remote = `/data/local/tmp/precarium-${name}.mp4`;
  const child = spawn(tool('simlock'), ['adb', '-s', session.address, 'shell', 'screenrecord', remote], {
    detached: true,
    stdio: 'ignore',
    env: { ...process.env, ...session.environment },
  });
  child.unref();
  await sleep(1500);
  if (child.exitCode !== null) throw new PrecariumError('recording did not start on the emulator');
  return { pid: child.pid, remote };
}

export async function recordStart(wt, session, name) {
  if (session.recording)
    throw new PrecariumError(`${session.name} is already recording "${session.recording.name}"; run \`precarium record stop\` first`);
  const file = target(wt, session, name, 'mp4');
  const started = session.platform === 'ios' ? await startIos(session, file) : await startAndroid(session, name);
  const recording = { name, file, ...started, startedAt: Date.now() };
  sessions.save(wt, { ...session, recording });
  return recording;
}

const KINDS = ['bug', 'works'];
const STYLE = 'Write Simplified Technical English: short sentences, active voice, present tense, one action in each step.';

/** What the page of a video says. Checked before the recording is touched, so a refusal loses nothing. */
export function describe({ kind, about, steps } = {}) {
  if (!KINDS.includes(kind) || !about?.trim()) {
    throw new PrecariumError(
      'say what the video shows:\n' +
        '  precarium record stop --kind bug --about "<what is wrong>" --steps "<how to reproduce it, one step on each line>"\n' +
        '  precarium record stop --kind works --about "<the correct behavior it shows>"\n' +
        STYLE,
    );
  }
  const list = (steps ?? '')
    .split(/\r?\n|\\n/)
    .map((step) => step.replace(/^\s*(?:\d+[.)]|[-*•])\s+/, '').trim())
    .filter(Boolean);
  if (kind === 'bug' && list.length === 0)
    throw new PrecariumError(`a bug needs its reproduction steps: add --steps "<one step on each line>"\n${STYLE}`);
  return { kind, about: about.trim(), steps: list };
}

export async function recordStop(wt, session, details = {}) {
  const { recording, ...rest } = session;
  if (!recording) throw new PrecariumError(`${session.name} is not recording`);
  // A process id is reused after its owner dies: signal it only if it is still our recorder.
  const ours = () => alive(recording.pid) && /recordVideo|screenrecord/.test(commandOf(recording.pid));
  if (session.platform === 'ios') {
    // SIGINT lets simctl finalize the file; any harder signal leaves it unplayable.
    if (ours()) process.kill(recording.pid, 'SIGINT');
  } else await adb(session, ['shell', 'pkill', '-INT', 'screenrecord']);
  for (let i = 0; ours() && i < 120; i++) await sleep(250);
  if (session.platform === 'android') {
    await adb(session, ['pull', recording.remote, recording.file]);
    await adb(session, ['shell', 'rm', '-f', recording.remote]);
  }
  fs.rmSync(`${recording.file}.log`, { force: true });
  sessions.save(wt, rest);
  const bytes = fs.statSync(recording.file, { throwIfNoEntry: false })?.size ?? 0;
  if (bytes === 0) throw new PrecariumError(`recording "${recording.name}" produced no file`);
  const seconds = Math.round((Date.now() - recording.startedAt) / 1000);
  // What the video's page shows beside the player.
  const branch = git(['branch', '--show-current'], wt.root) || undefined;
  writeJson(`${recording.file}.json`, { ...details, session: session.name, platform: session.platform, branch, seconds, at: Date.now() });
  return { file: recording.file, bytes, seconds };
}

export const screenshotPath = (wt, session, name) => target(wt, session, name, 'png');

function walk(dir) {
  if (!fs.existsSync(dir)) return [];
  return fs
    .readdirSync(dir, { withFileTypes: true })
    .flatMap((e) => (e.isDirectory() ? walk(path.join(dir, e.name)) : [path.join(dir, e.name)]));
}

// A handoff screenshot shows where the agent got stuck; it is not evidence that a change works.
const isMedia = (file) => /\.(mp4|mov|png|jpg)$/.test(file) && !path.basename(file).startsWith('handoff-');

/** Clips and screenshots of one run, oldest first. */
export function media(wt, runDir = currentRun(wt, { create: false })) {
  if (!runDir) return [];
  return walk(runDir)
    .filter(isMedia)
    .map((file) => ({ file, at: fs.statSync(file).mtimeMs }))
    .sort((a, b) => a.at - b.at)
    .map(({ file }) => file);
}
