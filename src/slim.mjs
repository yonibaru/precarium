// The pool slims iOS simulators and has no slim mode for Android. Precarium makes one:
// an emulator with the background packages that most apps do not use turned off,
// saved once in the pool as a baseline. Each later lease starts from a copy of it.
// The packages must be off before the emulator boots. Turned off on a running
// emulator they give no memory back to the Mac: the emulator keeps what it took.
import { isPackageName } from './config.mjs';
import { shortHash, sleep } from './lib.mjs';
import * as pool from './pool.mjs';

// The standard package list of avdslim 1.0.16 (see THIRD_PARTY_NOTICES.md). Play services,
// WebView, Chrome and the system photo picker are not in it.
export const ANDROID_OFF = [
  'com.android.DeviceAsWebcam',
  'com.android.bips',
  'com.android.bluetoothmidiservice',
  'com.android.calculator2',
  'com.android.calendar',
  'com.android.camera2',
  'com.android.cameraextensions',
  'com.android.carrierdefaultapp',
  'com.android.cellbroadcastreceiver',
  'com.android.contacts',
  'com.android.deskclock',
  'com.android.dialer',
  'com.android.dreams.basic',
  'com.android.dreams.phototable',
  'com.android.emergency',
  'com.android.emulator.multidisplay',
  'com.android.gallery3d',
  'com.android.imsserviceentitlement',
  'com.android.mms',
  'com.android.music',
  'com.android.printspooler',
  'com.android.stk',
  'com.android.traceur',
  'com.android.wallpaper.livepicker',
  'com.google.android.adservices.api',
  'com.google.android.apps.accessibility.voiceaccess',
  'com.google.android.apps.bard',
  'com.google.android.apps.docs',
  'com.google.android.apps.maps',
  'com.google.android.apps.messaging',
  'com.google.android.apps.photos',
  'com.google.android.apps.pulse',
  'com.google.android.apps.restore',
  'com.google.android.apps.safetyhub',
  'com.google.android.apps.wallpaper',
  'com.google.android.apps.wellbeing',
  'com.google.android.apps.youtube.music',
  'com.google.android.as',
  'com.google.android.as.oss',
  'com.google.android.calculator',
  'com.google.android.calendar',
  'com.google.android.cellbroadcastservice',
  'com.google.android.configupdater',
  'com.google.android.contacts',
  'com.google.android.deskclock',
  'com.google.android.dialer',
  'com.google.android.federatedcompute',
  'com.google.android.feedback',
  'com.google.android.glasses.companion',
  'com.google.android.glasses.core',
  'com.google.android.gm',
  'com.google.android.googlequicksearchbox',
  'com.google.android.healthconnect.controller',
  'com.google.android.markup',
  'com.google.android.marvin.talkback',
  'com.google.android.music',
  'com.google.android.ondevicepersonalization.services',
  'com.google.android.printservice.recommendation',
  'com.google.android.projection.gearhead',
  'com.google.android.settings.intelligence',
  'com.google.android.telephony.satellite',
  'com.google.android.tts',
  'com.google.android.videos',
  'com.google.android.youtube',
  'com.google.mainline.adservices',
];

const STATE_FILE = '/data/system/users/0/package-restrictions.xml';
const BOOT_WAIT_S = 240;
const WRITE_WAIT_S = 30;

/** The packages to turn off: the list, less the ones the developer keeps. */
export const packagesOff = (keep = []) => ANDROID_OFF.filter((name) => !keep.includes(name));

/** One baseline for each list and device model: the pool refuses a baseline of another model. */
export const baselineName = (off, device) => `precarium-slim-${shortHash([device ?? '', ...off].join('\n'))}`;

async function make(name, off, device) {
  const leased = await pool.lease({
    platform: 'android',
    mode: 'full',
    device,
    ttl: '15m',
    requester: `precarium:slim-baseline:${process.pid}`,
  });
  if (!leased.ok) return false;
  const target = { address: leased.grant.device.address, environment: leased.grant.environment ?? {} };
  const shell = async (command) => (await pool.adb(target, ['shell', command])).stdout.trim();
  try {
    for (let i = 0; i < BOOT_WAIT_S && (await shell('getprop sys.boot_completed')) !== '1'; i++) await sleep(1000);
    const listed = (await shell('pm list packages')).split('\n').map((line) => line.trim().replace(/^package:/, ''));
    const installed = new Set(listed.filter(Boolean));
    if (installed.size === 0) throw new Error('the emulator did not list its packages');
    const targets = off.filter((name) => isPackageName(name) && installed.has(name));
    if (targets.length) await shell(targets.map((name) => `pm disable-user --user 0 ${name}`).join('; '));
    // The package manager writes the change to disk some seconds later. A device saved before that boots with every package on.
    const changed = Number(await shell('date +%s'));
    for (let i = 0; i < WRITE_WAIT_S && !(Number(await shell(`su 0 stat -c %Y ${STATE_FILE}`)) >= changed); i++) await sleep(1000);
    // The save ends the lease.
    if (await pool.saveBaseline(name, leased.grant.lease.id, `Precarium slim Android: ${targets.length} packages off`)) return true;
  } catch {
    /* the lease is given back below */
  }
  await pool.release(leased.grant.lease.id);
  return false;
}

/**
 * The name of the slim baseline, made first when the pool does not have it or when `remake` is set.
 * Null when it cannot be made: the caller then leases a standard emulator.
 */
export async function ensureBaseline({ keep, device, remake = false, say }) {
  const off = packagesOff(keep);
  const name = baselineName(off, device);
  if (!remake && (await pool.baselines()).some((b) => b.name === name)) return name;
  say?.('preparing the slim Android emulator for this computer; this is done once and takes about a minute');
  return (await make(name, off, device)) ? name : null;
}
