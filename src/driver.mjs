// The agent drives a session's device with agent-device, simctl or adb, through
// `precarium exec`. This points each of them at that device and at nothing else.
import path from 'node:path';
import { BIN_DIR, HOME_DIR, run, tool } from './lib.mjs';

// The driver binds a session name to one device. A new lease is a new device, so
// the name carries the lease: a reused "ios-1" must not inherit the old binding.
const driverSession = (wt, session) => `precarium-${wt.key.slice(0, 6)}-${session.name}-${String(session.leaseId ?? '').slice(-6)}`;

/** The environment of a command run for a session. */
export function sessionEnv(session) {
  return {
    ...process.env,
    ...session.environment,
    PATH: `${BIN_DIR}${path.delimiter}${process.env.PATH}`,
    PRECARIUM_SESSION: session.name,
    PRECARIUM_DEVICE: session.address,
    PRECARIUM_PLATFORM: session.platform,
    // Pool emulators live on the pool's own adb server. The driver's daemon keeps the
    // environment it was started with, so Android gets a daemon of its own that knows that server.
    ...(session.platform === 'android'
      ? { ANDROID_SERIAL: session.address, AGENT_DEVICE_STATE_DIR: path.join(HOME_DIR, 'agent-device', 'android') }
      : {}),
  };
}

/** The program and arguments that run `command` against the session's device. */
export function target(command, session, wt) {
  let argv = command.map((a) => (a === '@device' ? session.address : a));
  if (argv[0] === 'xcrun' && argv[1] === 'simctl') argv = argv.slice(1);
  const head = path.basename(argv[0]);
  if (head === 'simctl') return [tool('simlock'), argv];
  if (head === 'adb') return [tool('simlock'), ['adb', '-s', session.address, ...argv.slice(1)]];
  if (head === 'agent-device') {
    const extra = [];
    const add = (flag, value) => argv.includes(flag) || extra.push(flag, value);
    add('--session', driverSession(wt, session));
    add('--platform', session.platform);
    if (session.platform === 'ios') {
      add('--udid', session.address);
      if (session.environment.SIMLOCK_IOS_DEVICE_SET) add('--ios-simulator-device-set', session.environment.SIMLOCK_IOS_DEVICE_SET);
    } else add('--serial', session.address);
    return [tool('agent-device'), [...argv.slice(1), ...extra]];
  }
  return [argv[0], argv.slice(1)];
}

/** Run a command against a session's device and capture its output. */
export function drive(wt, session, command, options = {}) {
  const [cmd, args] = target(command, session, wt);
  return run(cmd, args, { env: sessionEnv(session), ...options });
}

/** End the driver's session on the device. */
export const closeDriver = (wt, session) =>
  run(tool('agent-device'), ['close', '--session', driverSession(wt, session)], { env: sessionEnv(session), timeoutMs: 20_000 });

/**
 * Whether the driver's description of an element says the OS masks what is typed.
 * iOS reports the type `securetextfield`; Android reports an EditText with `password: true`.
 * Labels and placeholders are ignored: a plain field captioned "Password" is not secure.
 */
export function isSecureField(attrsJson) {
  let node;
  try {
    const parsed = JSON.parse(attrsJson);
    node = parsed?.data?.node ?? parsed?.node ?? parsed;
  } catch {
    return false;
  }
  if (!node || typeof node !== 'object') return false;
  const describesType = ['type', 'kind', 'role', 'elementType', 'className'].map((key) => String(node[key] ?? ''));
  return node.password === true || node.secure === true || describesType.some((text) => /secure/i.test(text));
}
