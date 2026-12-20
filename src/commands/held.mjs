// What a worktree holds, as the commands see it: sessions kept alive while they
// are driven, and everything else let go once the last session is gone.
import fs from 'node:fs';
import * as accounts from '../accounts.mjs';
import * as app from '../app.mjs';
import { closeDriver } from '../driver.mjs';
import { PrecariumError, formatRemaining, out, parseDurationMs } from '../lib.mjs';
import * as pool from '../pool.mjs';
import * as sessions from '../sessions.mjs';

export const DEFAULT_TTL = '30m';
export const HANDOFF_TTL = '4h';

/** With its last session gone, a worktree keeps no Metro, no accounts and no pending handoff. */
export function releaseIfIdle(wt) {
  if (sessions.list(wt).length > 0) return;
  if (app.stopMetro(wt)) out('stopped Metro');
  const freed = accounts.release(wt);
  if (freed) out(`released ${freed} account(s)`);
  fs.rmSync(sessions.handoffFile(wt), { force: true });
}

/** Drop a session's record, giving its device back to the pool first when `release` is set. */
export async function forget(wt, session, { release = false } = {}) {
  // Best effort: frees the driver's runner on the device before the device is handed on.
  await closeDriver(wt, session);
  if (release) await pool.release(session.leaseId);
  sessions.remove(wt, session.name);
}

/** The session a command acts on: the one named, or the only one held. */
export function pick(wt, name) {
  const held = sessions.list(wt);
  if (held.length === 0) throw new PrecariumError('no session held by this worktree; run `precarium start`');
  const names = held.map((s) => s.name).join(', ');
  if (name) {
    const found = held.find((s) => s.name === name);
    if (!found) throw new PrecariumError(`no session "${name}" here; held: ${names}`);
    return found;
  }
  if (held.length > 1) throw new PrecariumError(`several sessions held (${names}); pass --session <name>`);
  return held[0];
}

/** Driving keeps a lease alive: renew once less than half of it remains. */
export async function keepAlive(wt, session) {
  fs.rmSync(sessions.handoffFile(wt), { force: true });
  if (session.ttlDeadline - Date.now() > parseDurationMs(session.ttl) / 2) return session;
  // The developer is back once the agent drives again: a handoff's long lease goes back to the default.
  const ttl = session.ttl === HANDOFF_TTL ? DEFAULT_TTL : session.ttl;
  const renewed = await pool.renew(session.leaseId, ttl);
  if (!renewed.ok) {
    await forget(wt, session);
    releaseIfIdle(wt);
    throw new PrecariumError(`session ${session.name} is gone (${renewed.error.code}); run \`precarium start\` again`, 14);
  }
  const next = { ...session, ttl, ttlDeadline: renewed.lease.ttlDeadline };
  sessions.save(wt, next);
  return next;
}

/** One line about a session. */
export function sessionLine(session) {
  const kept = session.mode === 'slim' && session.except.length ? `slim, kept: ${session.except.join(',')}` : session.mode;
  const recording = session.recording ? ` · recording "${session.recording.name}"` : '';
  const lease = formatRemaining(session.ttlDeadline - Date.now());
  return `${session.name}  ${session.model} · ${session.platform} ${session.os} · ${kept} · ${session.address} · lease ${lease}${recording}`;
}

/** One line about the pool's capacity. */
export function capacityLine(st) {
  if (!st?.capacity) return 'pool: unavailable (is simlock running?)';
  // A released device stays booted for a while and is handed to the next lease,
  // so "leased" (not "running") is what tells an agent whether it can get one.
  const platformOf = new Map((st.devices ?? []).map((d) => [d.id, d.spec?.platform]));
  const part = (name) => {
    const leased = (st.leases ?? []).filter((l) => platformOf.get(l.deviceId) === name).length;
    const idle = Math.max(0, (st.capacity[name].running ?? 0) - leased);
    return `${name} ${leased}/${st.capacity[name].limit} leased${idle ? `, ${idle} idle and reusable` : ''}`;
  };
  return `pool: ${part('ios')} · ${part('android')} · ${st.queueDepth ?? 0} waiting`;
}

/** Said with a shared account: another agent can change what this one sees in it. */
export const sharedWith = (account) => (account.others ? `  in use by ${account.others} other worktree(s) also` : '');
