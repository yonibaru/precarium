// The command line. Each command lives in src/commands/; this file routes to it.
import { buildCommand, launchCommand, logs } from './commands/app.mjs';
import { exec, fill, get, handoff, show, start, status, stop } from './commands/devices.mjs';
import { evidenceCommand, record, shot, viewerCommand } from './commands/evidence.mjs';
import { accountsCommand, doctor, init, sweep, sweepCommand } from './commands/setup.mjs';
import * as hooks from './hooks.mjs';
import { PrecariumError, worktree } from './lib.mjs';
import * as sessions from './sessions.mjs';

const HELP = `precarium: simulator and emulator sessions owned by the git worktree you are in

Sessions
  precarium status                          what this worktree holds, and free capacity
  precarium start [--ios N] [--android N] [--accounts role:N,...] [--except a,b] [--stock]
              [--device <model>] [--wait 10m] [--ttl 30m] [--no-app]
                                        lease devices and accounts, all or nothing;
                                        start Metro and open the app on this worktree's code
  precarium get [name] [--json]             details of held sessions
  precarium stop [name...]                  release sessions (default: everything held here)

Driving
  precarium exec [--session name] -- <command...>
                                        run any command against a session's device:
                                        agent-device, simctl and adb are pointed at it;
                                        the literal argument @device becomes its id
  precarium fill <target> --secret <alias>.password [--session name]
                                        type a leased account's secret into a secure field

Evidence
  precarium record start <name>             raw video of a session, into the evidence folder
  precarium record stop --kind bug|works --about "<text>" [--steps "<one step on each line>"]
                                        end it; a bug needs its reproduction steps.
                                        The text is shown beside the video on its page
  precarium shot <name>                     a screenshot, into the evidence folder
  precarium evidence list | new | open      links to this run's files; start a run; open the folder
  precarium evidence off | on               turn the session-start evidence hint off or on here
  precarium viewer                          start the local page server for videos; print its address

Help from the developer
  precarium handoff [--session name] --reason "<what blocks you>"
  precarium show [name]                     for the developer: a live view of a session's device

Setup
  precarium init [--app-dir d] [--ios-bundle-id id] [--android-package id] [--commit]
  precarium launch [--session name]         install the right build and reopen the app on held sessions
  precarium build [--platform ios|android]  build and cache the development build for this worktree's native code
  precarium accounts [list]                 accounts held here, or all on file (never passwords)
  precarium accounts add --alias a --username u [--role r]
                                        the developer adds an account; the password is prompted, not echoed
  precarium accounts remove --alias a
  precarium logs                            recent Metro errors and warnings
  precarium doctor                          what is missing on this computer and in this repository
  precarium sweep [--dry-run]               release what deleted worktrees left behind
`;

const COMMANDS = {
  start,
  exec,
  fill,
  stop,
  status,
  get,
  record,
  shot,
  evidence: evidenceCommand,
  handoff,
  show,
  init,
  launch: launchCommand,
  build: buildCommand,
  accounts: accountsCommand,
  logs,
  doctor,
};
// These skip the sweep: a hook must stay fast, the page server answers on its own, and sweep is the sweep.
const UNSWEPT = { hook: hooks.handle, viewer: viewerCommand, sweep: sweepCommand };
// These leave things outside the worktree (a device, Xcode build data); precarium remembers where to clean up later.
const LASTING = new Set(['start', 'launch', 'build']);

export async function main(argv) {
  const [command, ...rest] = argv;
  if (!command || ['help', '--help', '-h'].includes(command)) {
    process.stdout.write(HELP);
    return 0;
  }
  if (UNSWEPT[command]) return UNSWEPT[command](rest);
  if (!COMMANDS[command]) throw new PrecariumError(`unknown command "${command}"; see \`precarium help\``);
  await sweep();
  if (LASTING.has(command)) {
    try {
      sessions.noteWorktree(worktree());
    } catch {
      /* not in a worktree: the command reports that itself */
    }
  }
  return COMMANDS[command](rest);
}
