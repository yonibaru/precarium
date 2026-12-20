#!/usr/bin/env node
// Stand-in for simlock in tests. State lives in $FAKE_SIMLOCK_DIR:
//   capacity   number of devices that may be leased at once (default 2)
//   leases.json, calls.log
//   adb.json   what the stand-in emulator has installed; prefs.xml is what was written into the app
import fs from 'node:fs';
import path from 'node:path';

const dir = process.env.FAKE_SIMLOCK_DIR;
const file = (name) => path.join(dir, name);
const read = (name, fallback) => (fs.existsSync(file(name)) ? JSON.parse(fs.readFileSync(file(name), 'utf8')) : fallback);
const args = process.argv.slice(2);
const flag = (name) => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined);
fs.appendFileSync(file('calls.log'), `${args.join(' ')}\n`);

// Real simlock serializes requests in its daemon; parallel callers must not lose updates here either.
const lock = file('lock');
for (let tries = 0; ; tries++) {
  try {
    fs.mkdirSync(lock);
    break;
  } catch {
    if (tries > 2000) throw new Error('fake simlock lock stuck');
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5);
  }
}
process.on('exit', () => fs.rmSync(lock, { recursive: true, force: true }));

const leases = read('leases.json', []);
const save = () => fs.writeFileSync(file('leases.json'), JSON.stringify(leases));
const fail = (code, message, exit) => {
  process.stderr.write(`${JSON.stringify({ error: { code, message } })}\n`);
  process.exit(exit);
};

if (args[0] === 'lease' && args[1] === 'renew') {
  const lease = leases.find((l) => l.id === args[2]);
  if (!lease) fail('LEASE_NOT_FOUND', 'no such lease', 1);
  lease.ttlDeadline = Date.now() + 1_800_000;
  save();
  process.stdout.write(`${JSON.stringify(lease)}\n`);
} else if (args[0] === 'baseline' && args[1] === 'list') {
  process.stdout.write(`${JSON.stringify({ baselines: read('baselines.json', []) })}\n`);
} else if (args[0] === 'baseline' && args[1] === 'save') {
  // Like the pool: the device is turned off as it is, its disk is kept under the name, and the lease ends.
  const index = leases.findIndex((l) => l.id === flag('--lease'));
  if (index < 0 || fs.existsSync(file('baseline-save-fails'))) fail('BASELINE_SAVE_FAILED', 'the device could not be saved', 1);
  const device = read('adb.json', {});
  const kept = read('baselines.json', []).filter((b) => b.name !== args[2]);
  // What is on the disk is what the emulator had written, not what it was told.
  fs.writeFileSync(
    file('baselines.json'),
    JSON.stringify([
      ...kept,
      { name: args[2], platform: 'android', mode: 'full', note: flag('--note'), packagesOff: device.written ? device.disabled : [] },
    ]),
  );
  fs.rmSync(file('stale-baselines'), { force: true });
  leases.splice(index, 1);
  save();
  process.stdout.write(`Saved baseline ${args[2]}. Lease ${flag('--lease')} ended.\n`);
} else if (args[0] === 'lease') {
  const capacity = Number(read('capacity', 2));
  const requester = flag('--agent-id');
  const baseline = flag('--baseline');
  if (baseline && !read('baselines.json', []).some((b) => b.name === baseline))
    fail('UNKNOWN_BASELINE', `no baseline named "${baseline}" on this worker`, 12);
  if (baseline && flag('--mode') !== 'full')
    fail('BASELINE_MISMATCH', `baseline ${baseline} is full, the request asks for ${flag('--mode')}`, 2);
  if (baseline && fs.existsSync(file('stale-baselines'))) fail('DRIVER_CRASH', 'source baseline_1 is stale: the emulator was updated', 1);
  if (leases.some((l) => l.requesterId === requester)) fail('REQUESTER_ALREADY_LEASED', 'already holds a lease', 13);
  if (leases.length >= capacity) fail('NO_CAPACITY', 'pool is full', 11);
  const n = Number(read('counter', 0)) + 1;
  fs.writeFileSync(file('counter'), String(n));
  const platform = flag('--platform');
  const lease = { id: `lse_${n}`, deviceId: `dev_${n}`, requesterId: requester, ttlDeadline: Date.now() + 1_800_000 };
  leases.push({ ...lease, platform });
  save();
  process.stdout.write(
    `${JSON.stringify({
      device: {
        id: `dev_${n}`,
        address: `UDID-${n}`,
        mode: flag('--mode'),
        except: flag('--except')?.split(',') ?? [],
        spec: { platform, model: 'Test Phone', osVersion: '1.0' },
      },
      environment: platform === 'ios' ? { SIMLOCK_IOS_DEVICE_SET: '/fake/set' } : {},
      lease,
    })}\n`,
  );
} else if (args[0] === 'release') {
  const index = leases.findIndex((l) => l.id === args[1]);
  if (index >= 0) leases.splice(index, 1);
  save();
  process.stdout.write(`${JSON.stringify({ leaseId: args[1] })}\n`);
} else if (args[0] === 'adb') {
  const command = args.slice(3).join(' '); // after: adb -s <serial>
  const device = read('adb.json', {});
  const remember = () => fs.writeFileSync(file('adb.json'), JSON.stringify(device));
  if (command.startsWith('install ')) {
    device.installed = args.at(-1);
    remember();
    process.stdout.write('Performing Streamed Install\nSuccess\n');
  } else if (command.startsWith('shell pm path')) process.stdout.write(device.installed ? 'package:/data/app/base.apk\n' : '');
  else if (command === 'shell getprop sys.boot_completed') process.stdout.write('1\n');
  else if (command === 'shell pm list packages')
    process.stdout.write(
      ['android', 'com.google.android.gms', 'com.google.android.apps.photos', 'com.google.android.apps.maps', 'com.google.android.youtube']
        .map((name) => `package:${name}\n`)
        .join(''),
    );
  else if (command.startsWith('shell pm disable-user')) {
    device.disabled = [...command.matchAll(/pm disable-user --user 0 (\S+?)(;|$)/g)].map((m) => m[1]);
    device.written = false;
    device.statCalls = 0;
    remember();
  } else if (command === 'shell date +%s') process.stdout.write('2000\n');
  else if (command.startsWith('shell su 0 stat -c %Y')) {
    // The emulator writes the package states to its disk a few seconds after the change.
    device.statCalls = (device.statCalls ?? 0) + 1;
    device.written = device.statCalls >= 3;
    remember();
    process.stdout.write(device.written ? '2001\n' : '1000\n');
  } else if (command.startsWith('shell cat /data/local/tmp/precarium-')) process.stdout.write(device.marker ?? '');
  else if (/^shell echo (\S+) > \/data\/local\/tmp\/precarium-/.test(command)) {
    device.marker = /^shell echo (\S+)/.exec(command)[1];
    remember();
  } else if (command.startsWith('shell run-as')) fs.writeFileSync(file('prefs.xml'), fs.readFileSync(0, 'utf8'));
  else if (command.includes('resolve-activity'))
    process.stdout.write('priority=0 preferredOrder=0 match=0x108000 specificIndex=-1 isDefault=true\ncom.example.app/.MainActivity\n');
  else if (command.startsWith('shell am start')) process.stdout.write('Starting: Intent { cmp=com.example.app/.MainActivity }\n');
} else if (args[0] === 'status') {
  const count = (p) => leases.filter((l) => l.platform === p).length;
  process.stdout.write(
    `${JSON.stringify({
      leases,
      devices: leases.map((l) => ({ id: l.deviceId, spec: { platform: l.platform } })),
      capacity: { ios: { limit: 7, running: count('ios') }, android: { limit: 3, running: count('android') } },
      queueDepth: 0,
    })}\n`,
  );
}
