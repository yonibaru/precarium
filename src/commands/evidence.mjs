// Recording evidence, listing it, and the page server that shows the videos.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { drive } from '../driver.mjs';
import * as evidence from '../evidence.mjs';
import { PrecariumError, firstLine, out, parseArgs, worktree } from '../lib.mjs';
import * as viewer from '../viewer.mjs';
import { keepAlive, pick } from './held.mjs';

export async function record(argv) {
  const { flags, positional } = parseArgs(argv, { session: 'string', kind: 'string', about: 'string', steps: 'string' });
  const [action, name] = positional;
  const wt = worktree();
  const session = await keepAlive(wt, pick(wt, flags.session));
  if (action === 'start') {
    if (!name) throw new PrecariumError('usage: precarium record start <name> [--session name]');
    await evidence.recordStart(wt, session, name);
    out(
      `recording ${session.name} as "${name}"; drive the path, then \`precarium record stop --kind bug|works --about "<what the video shows>"\``,
    );
    return 0;
  }
  if (action === 'stop') {
    const details = evidence.describe(flags);
    const done = await evidence.recordStop(wt, session, details);
    out(`${await viewer.link(wt, done.file)}  (${done.seconds}s, ${(done.bytes / 1_048_576).toFixed(1)} MB)`);
    return 0;
  }
  throw new PrecariumError('usage: precarium record start <name> | stop --kind bug|works --about "<what the video shows>"');
}

export async function shot(argv) {
  const { flags, positional } = parseArgs(argv, { session: 'string' });
  if (!positional[0]) throw new PrecariumError('usage: precarium shot <name> [--session name]');
  const wt = worktree();
  const session = await keepAlive(wt, pick(wt, flags.session));
  const file = evidence.screenshotPath(wt, session, positional[0]);
  const taken = await drive(wt, session, ['agent-device', 'screenshot', file]);
  if (taken.code !== 0 || !fs.existsSync(file)) throw new PrecariumError(`screenshot failed: ${firstLine(taken.stderr) || 'driver error'}`);
  out(evidence.link(file));
  return 0;
}

export async function evidenceCommand(argv) {
  const { positional } = parseArgs(argv, {});
  const wt = worktree();
  switch (positional[0] ?? 'list') {
    case 'list': {
      const files = evidence.media(wt);
      const run = evidence.currentRun(wt, { create: false });
      for (const file of files) out(`${path.relative(run, file)}  ${await viewer.link(wt, file)}`);
      if (files.length === 0) out('no evidence recorded in this worktree');
      return 0;
    }
    case 'new':
      out(evidence.newRun(wt));
      return 0;
    case 'open': {
      const run = evidence.currentRun(wt, { create: false });
      if (!run) throw new PrecariumError('no evidence recorded in this worktree');
      spawnSync('open', [run]);
      return 0;
    }
    case 'off':
    case 'on':
      evidence.setCheck(wt, positional[0] === 'on');
      out(`session-start evidence hint is ${positional[0]} for this worktree`);
      return 0;
    default:
      throw new PrecariumError('usage: precarium evidence list | new | open | off | on');
  }
}

/** Print the address of the page server, starting it if needed. `--serve` is the server process itself. */
export async function viewerCommand(argv) {
  const { flags } = parseArgs(argv, { serve: 'bool', port: 'count' });
  if (flags.serve) return viewer.runForeground(flags.port ?? 0);
  const port = await viewer.ensure();
  if (!port) throw new PrecariumError('the video viewer did not start');
  out(`http://localhost:${port}/`);
  return 0;
}
