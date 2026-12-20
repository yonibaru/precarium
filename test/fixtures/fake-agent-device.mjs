#!/usr/bin/env node
// Stand-in for agent-device in tests. Records what it was called with in
// $FAKE_AD_DIR so tests can assert where a secret did and did not travel.
import fs from 'node:fs';
import path from 'node:path';

const dir = process.env.FAKE_AD_DIR;
const args = process.argv.slice(2);
fs.appendFileSync(path.join(dir, 'argv.log'), `${args.join(' ')}\n`);

if (args[0] === 'get' && args[1] === 'attrs') {
  process.stdout.write(`${JSON.stringify({ ref: args[2], type: args[2] === '@plain' ? 'textfield' : 'securetextfield' })}\n`);
} else if (args[0] === 'fill' && args.includes('--text-stdin')) {
  fs.writeFileSync(path.join(dir, 'stdin'), fs.readFileSync(0, 'utf8'));
  process.stdout.write('Filled\n');
} else if (args[0] === 'screenshot') {
  fs.writeFileSync(args[1], 'png');
  process.stdout.write(`${args[1]}\n`);
}
