// Setting a repository up, checking the computer, test accounts, and cleaning
// up after deleted worktrees.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import * as accounts from '../accounts.mjs';
import * as builds from '../builds.mjs';
import { PLATFORMS, PLATFORM_NAME, appDir, appIdOf, loadConfig, policyFiles } from '../config.mjs';
import { PKG_ROOT, PrecariumError, ensureIgnored, firstLine, out, parseArgs, run, tool, warn, worktree, writeJson } from '../lib.mjs';
import * as pool from '../pool.mjs';
import * as sessions from '../sessions.mjs';
import { capacityLine, sharedWith } from './held.mjs';

const DEFAULT_POLICY = path.join(PKG_ROOT, 'templates', 'precarium.evidence.md');

/** Release what deleted worktrees left behind: devices, accounts and Xcode build data. Runs before most commands. */
export async function sweep({ quiet = true } = {}) {
  const orphans = sessions.takeOrphans();
  await Promise.all(orphans.map((o) => pool.release(o.leaseId)));
  const freedAccounts = accounts.releaseOrphans();
  const buildData = builds.removeBuildDataOf(sessions.takeDeletedWorktrees());
  if (orphans.length || freedAccounts || buildData.length || !quiet) {
    warn(
      `swept ${orphans.length} session(s), ${freedAccounts} account(s) and ${buildData.length} Xcode build folder(s) of deleted worktrees`,
    );
  }
}

export async function sweepCommand(argv) {
  const { flags } = parseArgs(argv, { 'dry-run': 'bool' });
  if (!flags['dry-run']) {
    await sweep({ quiet: false });
    return 0;
  }
  const folders = builds.removeBuildDataOf(sessions.takeDeletedWorktrees({ dryRun: true }), { dryRun: true });
  out(folders.length ? `would remove:\n${folders.join('\n')}` : 'no Xcode build data of deleted worktrees to remove');
  return 0;
}

export function init(argv) {
  const { flags } = parseArgs(argv, { 'app-dir': 'string', 'ios-bundle-id': 'string', 'android-package': 'string', commit: 'bool' });
  const wt = worktree();
  // Uncommitted by default (kept in the main checkout's ignored .precarium/), so a
  // repo can be tried without adding files to it; --commit writes to the repo root.
  const base = flags.commit ? wt.mainCheckout : path.join(wt.mainCheckout, '.precarium');
  const configFile = path.join(base, 'precarium.json');
  const policyFile = path.join(base, 'precarium.evidence.md');
  if (!flags.commit) ensureIgnored(wt);
  if (fs.existsSync(configFile)) throw new PrecariumError(`${configFile} already exists`);
  const iosId = flags['ios-bundle-id'];
  const androidId = flags['android-package'];
  const platforms = [iosId && 'ios', androidId && 'android'].filter(Boolean);
  writeJson(configFile, {
    app: {
      dir: flags['app-dir'] ?? '.',
      platforms: platforms.length ? platforms : ['ios'],
      ...(iosId ? { ios: { bundleId: iosId } } : {}),
      ...(androidId ? { android: { package: androidId } } : {}),
    },
    slim: { ios: { except: [] }, android: { keep: [] } },
    accounts: { shared: true },
  });
  if (!fs.existsSync(policyFile)) fs.copyFileSync(DEFAULT_POLICY, policyFile);
  const accountsFile = accounts.accountsFile(wt);
  if (!fs.existsSync(accountsFile)) {
    writeJson(accountsFile, [{ alias: 'member-1', role: 'member', username: 'you@example.test', password: '' }]);
    fs.chmodSync(accountsFile, 0o600);
  }
  out(`wrote ${configFile}`);
  out(`wrote ${policyFile}`);
  out(`accounts: fill in ${accountsFile} yourself (mode 600; never shown to agents)`);
  return 0;
}

export async function doctor() {
  const wt = worktree();
  const config = loadConfig(wt);
  const check = (ok, label, fix) => out(`${ok ? 'ok  ' : 'MISS'} ${label}${ok || !fix ? '' : ` — ${fix}`}`);
  const version = async (name) => firstLine((await run(tool(name), ['--version'])).stdout);
  const [simlock, driver, findings, poolStatus] = await Promise.all([
    version('simlock'),
    version('agent-device'),
    run(tool('simlock'), ['doctor']),
    pool.status(),
  ]);
  check(Boolean(simlock), `simlock ${simlock}`, 'npm install in the precarium folder');
  check(Boolean(driver), `agent-device ${driver}`, 'npm install in the precarium folder');
  check(spawnSync('xcrun', ['simctl', 'help'], { stdio: 'ignore' }).status === 0, 'Xcode command-line tools');
  check(Boolean(config.file), `precarium.json ${config.file ?? ''}`, 'run `precarium init`');
  check(policyFiles(wt).length > 0, 'evidence policy', 'run `precarium init`');
  const accountsFile = accounts.accountsFile(wt);
  const mode = fs.statSync(accountsFile, { throwIfNoEntry: false })?.mode;
  check(
    mode !== undefined && (mode & 0o077) === 0,
    `accounts file ${accountsFile}`,
    mode === undefined ? 'create it (see `precarium init`)' : 'chmod 600',
  );
  for (const platform of PLATFORMS.filter((p) => appIdOf(config, p))) {
    let cached = false;
    let label = `${PLATFORM_NAME[platform]} development build for this worktree's native code`;
    let fix = '`precarium start` builds it once (minutes)';
    try {
      const hash = await builds.fingerprint(appDir(wt.root, config), platform);
      label += ` (${hash.slice(0, 8)})`;
      cached = Boolean(builds.cachedApp(builds.entryFor(config, platform, hash)));
    } catch (error) {
      fix = error.message;
    }
    check(cached, label, fix);
  }
  for (const line of findings.stderr.split('\n').filter((l) => /^Missing/.test(l))) out(`MISS ${line.slice(8, 200)}`);
  out(capacityLine(poolStatus));
  return 0;
}

/** Read a secret from a terminal without echoing it, or from a pipe. */
function readSecret(prompt) {
  if (!process.stdin.isTTY) return Promise.resolve(fs.readFileSync(0, 'utf8').replace(/\r?\n$/, ''));
  return new Promise((resolve) => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: true });
    process.stdout.write(prompt);
    rl._writeToOutput = () => {}; // typed characters are not echoed
    rl.question('', (answer) => {
      rl.close();
      process.stdout.write('\n');
      resolve(answer);
    });
  });
}

export async function accountsCommand(argv) {
  const { flags, positional } = parseArgs(argv, { alias: 'string', role: 'string', username: 'string' });
  const wt = worktree();
  switch (positional[0] ?? 'held') {
    case 'held': {
      const held = accounts.held(wt);
      if (held.length === 0) out('no accounts held by this worktree');
      for (const a of held) out(`${a.alias}  ${a.username}  (${a.role})${sharedWith(a)}`);
      return 0;
    }
    case 'list': {
      const all = accounts.listAll(wt);
      if (all.length === 0) out('no accounts on file; add one with `precarium accounts add`');
      for (const a of all) out(`${a.alias}  ${a.username}  (${a.role})${a.hasPassword ? '' : '  NO PASSWORD'}`);
      return 0;
    }
    case 'add': {
      if (!flags.alias || !flags.username)
        throw new PrecariumError('usage: precarium accounts add --alias member-1 --username <login> [--role member]');
      const password = await readSecret(`password for ${flags.username} (not shown): `);
      const done = accounts.add(wt, { alias: flags.alias, role: flags.role ?? 'member', username: flags.username, password });
      out(`${done} ${flags.alias}`);
      return 0;
    }
    case 'remove':
      if (!flags.alias) throw new PrecariumError('usage: precarium accounts remove --alias <alias>');
      out(accounts.remove(wt, flags.alias) ? `removed ${flags.alias}` : `no account ${flags.alias}`);
      return 0;
    default:
      throw new PrecariumError('usage: precarium accounts [list | add | remove]');
  }
}
