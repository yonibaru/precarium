// Leasing devices to the worktree, driving them, and giving them back.
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import * as accounts from '../accounts.mjs';
import * as app from '../app.mjs';
import { loadConfig } from '../config.mjs';
import { drive, isSecureField, sessionEnv, target } from '../driver.mjs';
import * as evidence from '../evidence.mjs';
import {
  PrecariumError,
  androidSdk,
  ensureIgnored,
  firstLine,
  out,
  parseArgs,
  parseDurationMs,
  readJson,
  sleep,
  warn,
  worktree,
  writeJson,
} from '../lib.mjs';
import * as pool from '../pool.mjs';
import * as slim from '../slim.mjs';
import * as sessions from '../sessions.mjs';
import { bringUpApp, requireEnvFiles } from './app.mjs';
import { DEFAULT_TTL, HANDOFF_TTL, capacityLine, forget, keepAlive, pick, releaseIfIdle, sessionLine, sharedWith } from './held.mjs';

const RETRY_MS = 5000;

function parseAccountWants(list = []) {
  return list.map((item) => {
    const [role, count = '1'] = item.split(':');
    if (!role || !/^\d+$/.test(count)) throw new PrecariumError(`bad --accounts entry "${item}"; use role:count`);
    return { role, count: Number(count) };
  });
}

async function leaseDevices(plan, { ttl, waitMs, waitText }) {
  const deadline = Date.now() + waitMs;
  for (;;) {
    // All or nothing: a partial holding is given back before waiting, so two
    // worktrees can never each sit on half of what the other needs.
    const results = await Promise.all(
      plan.map(({ platform, mode, except, device, baseline, requester }) =>
        pool.lease({ platform, mode, except, device, baseline, ttl, requester }),
      ),
    );
    if (results.every((r) => r.ok)) return results.map((r) => r.grant);
    await Promise.all(results.filter((r) => r.ok).map((r) => pool.release(r.grant.lease.id)));
    const hard = results.find((r) => !r.ok && !pool.isCapacityFailure(r));
    if (hard) throw new PrecariumError(`${hard.error.code}: ${hard.error.message}`);
    if (Date.now() >= deadline) {
      const hint = waitMs ? `still full after ${waitText}` : 'retry with --wait 10m to queue';
      throw new PrecariumError(`pool full, nothing was leased (${hint})\n${capacityLine(await pool.status())}`, 11);
    }
    await sleep(RETRY_MS);
  }
}

export async function start(argv) {
  const { flags } = parseArgs(argv, {
    ios: 'count',
    android: 'count',
    except: 'list',
    stock: 'bool',
    device: 'string',
    ttl: 'string',
    wait: 'string',
    accounts: 'list',
    'no-app': 'bool',
  });
  const wt = worktree();
  const config = loadConfig(wt);
  const ttl = flags.ttl ?? DEFAULT_TTL;
  parseDurationMs(ttl);
  const waitMs = flags.wait ? parseDurationMs(flags.wait) : 0;
  const mode = flags.stock || config.slim === false ? 'full' : 'slim';
  const withApp = Boolean(config.app) && !flags['no-app'];
  if (withApp) requireEnvFiles(wt, config);

  let wants = [
    ['ios', flags.ios ?? 0],
    ['android', flags.android ?? 0],
  ].filter(([, n]) => n > 0);
  // No device asked for: take one, unless this worktree already has a device and only wants accounts.
  if (wants.length === 0 && !(flags.accounts && sessions.list(wt).length > 0)) wants = [[config.app?.platforms?.[0] ?? 'ios', 1]];
  const plan = wants.flatMap(([platform, count]) =>
    sessions.nextNames(wt, platform, count).map((name) => ({
      name,
      platform,
      requester: `precarium:${wt.label}:${name}`,
      // The pool slims iOS only. A slim Android emulator comes from the baseline that Precarium keeps (slim.mjs).
      mode: platform === 'android' ? 'full' : mode,
      except: platform === 'android' ? [] : (flags.except ?? config.slim?.ios?.except ?? []),
      // Each platform has its own device model: an iPhone model means nothing to the Android pool.
      device: flags.device ?? config.app?.[platform]?.device,
    })),
  );

  ensureIgnored(wt);
  fs.rmSync(sessions.handoffFile(wt), { force: true });

  // Accounts first: they are cheap to take and to give back if the devices fall through.
  const granted = flags.accounts
    ? accounts.lease(wt, parseAccountWants(flags.accounts), { shared: config.accounts?.shared !== false })
    : [];
  const androidKeep = config.slim?.android?.keep ?? [];
  const androidPlan = plan.filter((p) => p.platform === 'android');
  const slimAndroid = mode === 'slim' && androidPlan.length > 0;
  const useSlimAndroid = async (remake) => {
    const baseline = await slim.ensureBaseline({ keep: androidKeep, device: androidPlan[0].device, remake, say: warn });
    if (!baseline) warn('the slim Android emulator could not be prepared; leasing a standard one');
    for (const p of androidPlan) p.baseline = baseline ?? undefined;
  };
  let grants;
  try {
    if (slimAndroid) await useSlimAndroid(false);
    try {
      grants = await leaseDevices(plan, { ttl, waitMs, waitText: flags.wait });
    } catch (error) {
      // An update of the emulator or of the system image makes the saved baseline stale, and the pool refuses it. Make it again, once.
      if (!slimAndroid || !/baseline|stale/i.test(error.message)) throw error;
      await useSlimAndroid(true);
      grants = await leaseDevices(plan, { ttl, waitMs, waitText: flags.wait });
    }
  } catch (error) {
    accounts.release(
      wt,
      granted.filter((a) => a.fresh),
    );
    throw error;
  }

  const fresh = grants.map((g, i) => ({
    name: plan[i].name,
    platform: plan[i].platform,
    leaseId: g.lease.id,
    address: g.device.address,
    model: g.device.spec.model,
    os: g.device.spec.osVersion,
    mode: plan[i].baseline ? 'slim' : (g.device.mode ?? plan[i].mode),
    except: plan[i].baseline ? androidKeep : (g.device.except ?? []),
    ...(plan[i].baseline ? { baseline: plan[i].baseline } : {}),
    environment: g.environment ?? {},
    requester: plan[i].requester,
    ttl,
    ttlDeadline: g.lease.ttlDeadline,
  }));
  for (const session of fresh) {
    sessions.save(wt, session);
    out(sessionLine(session));
  }
  for (const account of granted)
    out(`account ${account.alias}  ${account.username}  (${account.role}; password via precarium fill)${sharedWith(account)}`);

  if (withApp && fresh.length) {
    try {
      await bringUpApp(wt, config, fresh);
    } catch (error) {
      // The devices are leased and usable; only the app step needs another try.
      warn(`devices are ready but the app did not start: ${error.message}`);
      return error.exitCode === 4 ? 4 : 3;
    }
  }
  return 0;
}

export async function exec(argv) {
  const { flags, positional, rest } = parseArgs(argv, { session: 'string' });
  const command = rest.length ? rest : positional;
  if (command.length === 0) throw new PrecariumError('usage: precarium exec [--session name] -- <command...>');
  const wt = worktree();
  const session = await keepAlive(wt, pick(wt, flags.session));
  const [cmd, args] = target(command, session, wt);
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { env: sessionEnv(session), stdio: 'inherit' });
    child.on('error', (e) => reject(new PrecariumError(`cannot run ${command[0]}: ${e.message}`, 127)));
    child.on('close', (code) => resolve(code ?? 1));
  });
}

export async function fill(argv) {
  const { flags, positional } = parseArgs(argv, { secret: 'string', session: 'string' });
  const [field] = positional;
  if (!field || !flags.secret) throw new PrecariumError('usage: precarium fill <target> --secret <alias>.password [--session name]');
  const wt = worktree();
  const session = await keepAlive(wt, pick(wt, flags.session));
  const value = accounts.secret(wt, flags.secret);

  // A secret typed into an ordinary field would be readable in the next snapshot.
  const attrs = await drive(wt, session, ['agent-device', 'get', 'attrs', field, '--json']);
  if (attrs.code !== 0) throw new PrecariumError(`cannot inspect ${field}: ${firstLine(attrs.stderr) || 'driver error'}`);
  if (!isSecureField(attrs.stdout))
    throw new PrecariumError(`refusing: ${field} is not a secure text field. Point at the password field itself.`);

  const typed = await drive(wt, session, ['agent-device', 'fill', field, '--text-stdin'], { input: value });
  if (typed.code !== 0) throw new PrecariumError(`fill failed: ${firstLine(typed.stderr) || 'driver error'}`);
  out(`filled ${field} with ${flags.secret} (not echoed)`);
  return 0;
}

export async function stop(argv) {
  const { positional } = parseArgs(argv, {});
  const wt = worktree();
  const chosen = positional.length ? positional.map((name) => pick(wt, name)) : sessions.list(wt);
  await Promise.all(
    chosen.map(async (session) => {
      if (session.recording) await evidence.recordStop(wt, session).catch(() => {});
      await forget(wt, session, { release: true });
      out(`released ${session.name}`);
    }),
  );
  releaseIfIdle(wt);
  if (chosen.length === 0) out('nothing held');
  return 0;
}

export async function status() {
  const wt = worktree();
  const st = await pool.status();
  const live = new Set((st?.leases ?? []).map((l) => l.id));
  const held = sessions.list(wt);
  for (const session of held) {
    if (st && !live.has(session.leaseId)) {
      await forget(wt, session);
      out(`${session.name}  expired and was reclaimed by the pool`);
    } else out(sessionLine(session));
  }
  releaseIfIdle(wt);
  if (held.length === 0) out('no sessions held by this worktree');
  const metro = app.metroState(wt);
  if (metro) out(`app: Metro :${metro.port}`);
  const handoff = readJson(sessions.handoffFile(wt));
  if (handoff) out(`waiting for the developer on ${handoff.session}: ${handoff.reason}`);
  out(capacityLine(st));
  return 0;
}

export function get(argv) {
  const { flags, positional } = parseArgs(argv, { json: 'bool' });
  const wt = worktree();
  const chosen = positional.length ? [pick(wt, positional[0])] : sessions.list(wt);
  if (flags.json) out(JSON.stringify(chosen, null, 2));
  else if (chosen.length === 0) out('no sessions held by this worktree');
  else chosen.forEach((s) => out(sessionLine(s)));
  return 0;
}

export async function handoff(argv) {
  const { flags } = parseArgs(argv, { session: 'string', reason: 'string' });
  if (!flags.reason?.trim()) throw new PrecariumError('usage: precarium handoff [--session name] --reason "<what blocks you>"');
  const wt = worktree();
  const session = pick(wt, flags.session);
  const file = evidence.screenshotPath(wt, session, `handoff-${Date.now()}`);
  await drive(wt, session, ['agent-device', 'screenshot', file]);
  // Held for the developer: no idle expiry while they are away, up to the pool's maximum.
  const renewed = await pool.renew(session.leaseId, HANDOFF_TTL);
  if (renewed.ok) sessions.save(wt, { ...session, ttl: HANDOFF_TTL, ttlDeadline: renewed.lease.ttlDeadline });
  writeJson(sessions.handoffFile(wt), { session: session.name, reason: flags.reason.trim(), at: Date.now() });
  out(`${session.name} is held for the developer (up to ${HANDOFF_TTL}).`);
  if (fs.existsSync(file)) out(`screenshot: ${evidence.link(file)}`);
  out(`The developer can open this device with: precarium show ${session.name}`);
  out('Now ask your question and stop. Take a fresh snapshot before acting again.');
  return 0;
}

/** For the developer: a live, clickable window on a session's device. Does not touch the agent's state. */
export function show(argv) {
  const { positional } = parseArgs(argv, {});
  const wt = worktree();
  const session = pick(wt, positional[0]);
  if (session.platform === 'ios') {
    // Apple's viewer lists only Xcode's own device set, so the pool must keep its simulators there.
    if (session.environment.SIMLOCK_IOS_DEVICE_SET) {
      throw new PrecariumError(
        "this simulator is in the pool's private device set, which Device Hub cannot show; run `simlock config set drivers.ios.deviceSet default`",
      );
    }
    const listed = JSON.parse(spawnSync('xcrun', ['simctl', 'list', 'devices', '-j'], { encoding: 'utf8' }).stdout || '{}');
    const device = Object.values(listed.devices ?? {})
      .flat()
      .find((d) => d.udid === session.address);
    spawnSync('open', ['-a', 'Device Hub']);
    out(`Device Hub is open. Pick the device named "${device?.name ?? session.address}" (${session.model}).`);
    out('Tap and type in it; tell the agent when you are done.');
    return 0;
  }
  // scrcpy must talk to the pool's own adb server with the pool's own adb binary:
  // a client of another version would restart that server and drop every pool emulator.
  const adb = path.join(androidSdk(), 'platform-tools', 'adb');
  return new Promise((resolve, reject) => {
    const child = spawn('scrcpy', ['-s', session.address, '--window-title', `precarium ${session.name} · ${path.basename(wt.root)}`], {
      detached: true,
      stdio: 'ignore',
      env: { ...process.env, ...session.environment, ADB: adb },
    });
    child.on('error', () => reject(new PrecariumError('scrcpy is not installed; run: brew install scrcpy')));
    child.on('spawn', () => {
      child.unref();
      out(`opened a window on ${session.name}. Click and type in it; close it when you are done.`);
      resolve(0);
    });
  });
}
