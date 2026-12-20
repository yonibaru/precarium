// Slim Android emulators: the pool has no slim mode for them, so Precarium keeps a baseline with the unused packages off.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { sandbox } from './helpers.mjs';
import { ANDROID_OFF, baselineName, packagesOff } from '../src/slim.mjs';

const config = {
  app: { dir: 'app', platforms: ['android'], android: { package: 'com.example.app' } },
  slim: { android: { keep: ['com.google.android.apps.photos'] } },
};
const name = baselineName(packagesOff(config.slim.android.keep));
const saved = (sb) => JSON.parse(fs.readFileSync(path.join(sb.fake, 'baselines.json'), 'utf8'));
const start = (sb, cwd, ...args) => sb.precarium(cwd, 'start', '--no-app', '--android', '1', ...args);

test('the first Android lease prepares the slim emulator once, and every lease starts from it', () => {
  const sb = sandbox({ capacity: 4, config });
  const first = start(sb, sb.ticket);
  assert.equal(first.status, 0, first.stderr);
  assert.match(first.stderr, /preparing the slim Android emulator/);
  assert.match(first.stdout, /android-1 .* slim, kept: com\.google\.android\.apps\.photos /);
  // Only packages that are on the emulator are turned off, and not the one the developer keeps.
  assert.deepEqual(saved(sb), [
    {
      name,
      platform: 'android',
      mode: 'full',
      note: 'Precarium slim Android: 2 packages off',
      packagesOff: ['com.google.android.apps.maps', 'com.google.android.youtube'],
    },
  ]);
  const log = sb.calls();
  const made = log.findIndex((line) => line.startsWith(`baseline save ${name} --lease lse_1`));
  const leased = log.findIndex((line) => line.startsWith('lease ') && line.includes(`--baseline ${name}`));
  assert.ok(made > 0 && leased > made, log.join('\n'));
  assert.match(log[leased], /--mode full/, 'the pool refuses a slim request for a baseline');
  assert.equal(sb.leases().length, 1, 'the emulator that was saved is not held');

  const second = start(sb, sb.main);
  assert.equal(second.status, 0, second.stderr);
  assert.doesNotMatch(second.stderr, /preparing/);
  assert.equal(sb.calls().filter((line) => line.startsWith('baseline save')).length, 1);
  assert.equal(sb.calls().filter((line) => line.includes(`--baseline ${name}`)).length, 2);
});

test('the emulator is saved only after it wrote the change to its disk', () => {
  const sb = sandbox({ capacity: 4, config });
  assert.equal(start(sb, sb.ticket).status, 0);
  const log = sb.calls();
  const waits = log
    .slice(
      0,
      log.findIndex((line) => line.startsWith('baseline save')),
    )
    .filter((line) => line.includes('stat -c %Y'));
  assert.equal(waits.length, 3, 'two reads see the old file; the third sees the new one');
  assert.equal(saved(sb)[0].packagesOff.length, 2, 'a save before the write keeps every package on');
});

test('a baseline that the pool calls stale is made again', () => {
  const sb = sandbox({ capacity: 4, config });
  assert.equal(start(sb, sb.ticket).status, 0);
  // An update of the emulator: the pool refuses every baseline saved before it.
  fs.writeFileSync(path.join(sb.fake, 'stale-baselines'), '');
  const r = start(sb, sb.main);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stderr, /preparing the slim Android emulator/);
  assert.equal(sb.calls().filter((line) => line.startsWith('baseline save')).length, 2);
  assert.match(r.stdout, /android-1 .* slim, kept/);
});

test('when the slim emulator cannot be prepared, a standard one is leased', () => {
  const sb = sandbox({ capacity: 4, config });
  fs.writeFileSync(path.join(sb.fake, 'baseline-save-fails'), '');
  const r = start(sb, sb.ticket);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stderr, /could not be prepared; leasing a standard one/);
  assert.match(r.stdout, /android-1 .* full /);
  assert.equal(sb.leases().length, 1, 'the emulator leased for the baseline is given back');
  assert.equal(
    sb.calls().some((line) => line.includes('--baseline')),
    false,
  );
});

test('a standard Android emulator is leased when slim mode is off', () => {
  const stock = sandbox({ capacity: 4, config });
  assert.match(start(stock, stock.ticket, '--stock').stdout, /android-1 .* full /);
  const off = sandbox({ capacity: 4, config: { ...config, slim: false } });
  assert.match(start(off, off.ticket).stdout, /android-1 .* full /);
  for (const sb of [stock, off])
    assert.equal(
      sb.calls().some((line) => line.includes('baseline')),
      false,
    );
});

test('the list and the baseline name follow the packages that the developer keeps', () => {
  assert.equal(packagesOff().length, ANDROID_OFF.length);
  assert.equal(packagesOff(['com.google.android.apps.photos']).includes('com.google.android.apps.photos'), false);
  assert.notEqual(baselineName(packagesOff()), name);
  assert.notEqual(baselineName(packagesOff(), 'Pixel 8'), baselineName(packagesOff()));
  // A boot needs this package: an emulator without it does not start on Android 16 and later.
  assert.equal(ANDROID_OFF.includes('com.google.android.bluetooth'), false);
  assert.equal(new Set(ANDROID_OFF).size, ANDROID_OFF.length);
});
