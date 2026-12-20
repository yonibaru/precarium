// The device pool is simlock: it leases, queues, slims (iOS), warms and reclaims devices.
// Precarium adds the worktree as owner and several devices per owner on top of it.
import { lastLines, run, tool } from './lib.mjs';

function lastJsonLine(text) {
  const lines = (text ?? '').trim().split('\n');
  for (let i = lines.length - 1; i >= 0; i--) {
    try {
      return JSON.parse(lines[i]);
    } catch {
      /* progress or plain text line */
    }
  }
  return null;
}

function failure(r, fallback) {
  const error = lastJsonLine(r.stderr)?.error ?? lastJsonLine(r.stdout)?.error;
  return { code: error?.code ?? `EXIT_${r.code}`, message: error?.message ?? (lastLines(r.stderr) || fallback) };
}

const simlock = (args, options) => run(tool('simlock'), args, options);
const deviceEnv = (device) => ({ ...process.env, ...device.environment });

/** simlock exits 11 when the pool is full and 10 when the wait timed out. */
export const isCapacityFailure = (result) =>
  result.exit === 11 || result.exit === 10 || /CAPACITY|TIMEOUT|QUEUE/.test(result.error?.code ?? '');

export async function lease({ platform, mode, except, device, baseline, ttl, requester }) {
  const args = ['lease', '--platform', platform, '--detach', '--ttl', ttl, '--agent-id', requester, '--no-wait'];
  if (mode) args.push('--mode', mode);
  if (mode === 'slim' && except?.length) args.push('--except', except.join(','));
  if (device) args.push('--device', device);
  if (baseline) args.push('--baseline', baseline);
  const r = await simlock(args);
  const grant = lastJsonLine(r.stdout);
  if (r.code === 0 && grant?.lease?.id) return { ok: true, grant };
  return { ok: false, exit: r.code, error: failure(r, 'lease failed') };
}

export async function release(leaseId) {
  return (await simlock(['release', leaseId])).code === 0;
}

export async function renew(leaseId, ttl) {
  const r = await simlock(['lease', 'renew', leaseId, '--ttl', ttl]);
  const lease = lastJsonLine(r.stdout);
  return r.code === 0 && lease?.ttlDeadline ? { ok: true, lease } : { ok: false, error: failure(r, 'renew failed') };
}

/** adb for one pool emulator, through the pool's own adb server. */
export const adb = (device, args, input) => simlock(['adb', '-s', device.address, ...args], { env: deviceEnv(device), input });

/** simctl in the pool's device set. simctl takes the device's id among `args`. */
export const simctl = (device, args) => simlock(['simctl', ...args], { env: deviceEnv(device) });

/** The saved device states that a lease can start from. */
export async function baselines() {
  const r = await simlock(['baseline', 'list', '--json']);
  return (r.code === 0 && lastJsonLine(r.stdout)?.baselines) || [];
}

/** Keep a leased device as a baseline. The pool turns it off, copies its disk, and ends the lease. */
export async function saveBaseline(name, leaseId, note) {
  return (await simlock(['baseline', 'save', name, '--lease', leaseId, '--note', note])).code === 0;
}

export async function status() {
  const r = await simlock(['status', '--json']);
  return r.code === 0 ? lastJsonLine(r.stdout) : null;
}
