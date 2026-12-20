// The page server for videos: what it shows, and what it must refuse.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { after, test } from 'node:test';
import { sandbox, scratch as tmp } from './helpers.mjs';

process.env.PRECARIUM_HOME = tmp('home');
const viewer = await import('../src/viewer.mjs');
const evidence = await import('../src/evidence.mjs');
const { HOME_DIR, worktreeLabel, writeJson } = await import('../src/lib.mjs');

// A worktree precarium has worked in, with one recorded video.
const base = tmp('wt');
const root = path.join(base, 'ticket');
const folder = path.join(root, '.precarium', 'evidence', '20261118-1200', 'ios');
fs.mkdirSync(folder, { recursive: true });
fs.writeFileSync(path.join(folder, 'after.mp4'), '0123456789');
writeJson(path.join(folder, 'after.mp4.json'), {
  about: 'The total is <b>wrong</b>.\n\nThe second screen shows the correct total.',
  kind: 'bug',
  steps: ['Open the cart.', 'Add a <i>discount</i> code.'],
  session: 'ios-1',
  seconds: 12,
  at: Date.now(),
  branch: 'TICKET-1-total',
});
writeJson(path.join(HOME_DIR, 'registry.json'), { worktrees: {}, seen: { [root]: { commonDir: '/x', at: 1 } } });
const label = worktreeLabel(root);
const run = `/${label}/20261118-1200/ios`;

const served = await viewer.serve(0);
after(() => served.close());

function request(pathname, { headers = {}, method = 'GET' } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port: served.port, path: pathname, headers, method }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString() }));
    });
    req.on('error', reject);
    req.end();
  });
}

test('a video has a page with the browser player and its description', async () => {
  const page = await request(`${run}/after`);
  assert.equal(page.status, 200);
  assert.match(page.headers['content-type'], /text\/html/);
  assert.match(page.body, /<video controls[^>]* src="after\.mp4">/);
  assert.match(page.body, /The second screen shows the correct total\./);
  assert.match(page.body, /TICKET-1-total/);
  assert.match(page.body, /<span class="kind bug">Bug<\/span> iOS · ios-1 · 12 s/);
  assert.match(page.body, /<h2>Steps to reproduce<\/h2>\s*<ol><li>Open the cart\.<\/li><li>/);
});

test('a description cannot put markup on the page', async () => {
  const page = await request(`${run}/after`);
  assert.equal(page.body.includes('<b>wrong</b>'), false);
  assert.match(page.body, /&#60;b&#62;wrong&#60;\/b&#62;/);
  assert.equal(page.body.includes('<i>discount</i>'), false);
  assert.match(page.headers['content-security-policy'], /default-src 'none'/);
});

test('a video without a description still has a page', async () => {
  fs.writeFileSync(path.join(folder, 'bare.mp4'), 'video');
  const page = await request(`${run}/bare`);
  assert.equal(page.status, 200);
  assert.match(page.body, /No description was recorded/);
});

test('the player gets the whole file, or the part it asks for', async () => {
  const whole = await request(`${run}/after.mp4`);
  assert.equal(whole.status, 200);
  assert.equal(whole.headers['content-type'], 'video/mp4');
  assert.equal(whole.headers['accept-ranges'], 'bytes');
  assert.equal(whole.body, '0123456789');
  const part = await request(`${run}/after.mp4`, { headers: { Range: 'bytes=2-5' } });
  assert.equal(part.status, 206);
  assert.equal(part.headers['content-range'], 'bytes 2-5/10');
  assert.equal(part.body, '2345');
  assert.equal((await request(`${run}/after.mp4`, { headers: { Range: 'bytes=7-' } })).body, '789');
  assert.equal((await request(`${run}/after.mp4`, { headers: { Range: 'bytes=-3' } })).body, '789');
  assert.equal((await request(`${run}/after.mp4`, { headers: { Range: 'bytes=50-60' } })).status, 416);
});

test('nothing outside a known evidence folder is served', async () => {
  // Files an attacker would want, placed where a careless server would reach them.
  fs.writeFileSync(path.join(root, 'secret.mp4'), 'secret');
  fs.writeFileSync(path.join(root, '.precarium', 'accounts.mp4'), 'secret');
  fs.symlinkSync(path.join(root, 'secret.mp4'), path.join(folder, 'leak.mp4'));
  const stranger = path.join(base, 'stranger', '.precarium', 'evidence', 'r', 'ios');
  fs.mkdirSync(stranger, { recursive: true });
  fs.writeFileSync(path.join(stranger, 'after.mp4'), 'secret');
  const refused = [
    '/',
    run,
    `${run}/missing`,
    `${run}/leak`,
    `${run}/leak.mp4`,
    `${run}/after.mp4.json`,
    `${run}/..%2f..%2f..%2f..%2fsecret`,
    `${run}/..%2f..%2f..%2f..%2fsecret.mp4`,
    `${run}/%2e%2e/accounts.mp4`,
    `/${label}/20261118-1200/..%2f..%2faccounts/ios/after`,
    `/${label}/../../../../etc/hosts`,
    `/${worktreeLabel(path.join(base, 'stranger'))}/r/ios/after`,
    `/${encodeURIComponent(root)}/20261118-1200/ios/after`,
    `${run}/%E0%A4%A`,
  ];
  for (const pathname of refused) {
    const got = await request(pathname);
    assert.ok([400, 404].includes(got.status), `${pathname} -> ${got.status}`);
    assert.equal(got.body.includes('secret'), false, pathname);
  }
});

test('a request under another name, or one that is not a read, is refused', async () => {
  assert.equal((await request(`${run}/after`, { headers: { Host: 'evil.example' } })).status, 403);
  assert.equal((await request(`${run}/after`, { headers: { Host: `evil.example:${served.port}` } })).status, 403);
  assert.equal((await request(`${run}/after`, { headers: { Host: `localhost:${served.port}` } })).status, 200);
  assert.equal((await request(`${run}/after`, { method: 'POST' })).status, 405);
  assert.equal((await request(`${run}/after.mp4`, { method: 'DELETE' })).status, 405);
  assert.equal(fs.existsSync(path.join(folder, 'after.mp4')), true);
});

test('every video says what it shows, and a bug gives its reproduction steps', () => {
  assert.throws(() => evidence.describe({}), /--kind bug/);
  assert.throws(() => evidence.describe({ kind: 'bug' }), /--about/);
  assert.throws(() => evidence.describe({ kind: 'maybe', about: 'The total is wrong.' }), /--kind works/);
  assert.throws(() => evidence.describe({ kind: 'works', about: '  ' }), /Simplified Technical English/);
  assert.throws(() => evidence.describe({ kind: 'bug', about: 'The total is wrong.' }), /reproduction steps/);
  assert.throws(() => evidence.describe({ kind: 'bug', about: 'The total is wrong.', steps: ' \n ' }), /reproduction steps/);
  assert.deepEqual(evidence.describe({ kind: 'works', about: ' The total is correct. ' }), {
    kind: 'works',
    about: 'The total is correct.',
    steps: [],
  });
  // One step on each line; a number or a dash in front is dropped, and a sentence can be as long as it needs.
  const long = `Open the cart ${'and wait '.repeat(30)}.`;
  assert.deepEqual(
    evidence.describe({
      kind: 'bug',
      about: 'The total is wrong.',
      steps: `1. Open the cart.\n- Add a code.\\n3) ${long}\n3.5 seconds later, look at the total.`,
    }).steps,
    ['Open the cart.', 'Add a code.', long, '3.5 seconds later, look at the total.'],
  );
});

// A session whose recorder already ended, with its file on disk.
function recorded(sb, name = 'clip') {
  assert.equal(sb.precarium(sb.ticket, 'start', '--no-app').status, 0);
  const file = path.join(sb.ticket, '.precarium', 'evidence', 'r1', 'ios', `${name}.mp4`);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, 'video');
  fs.writeFileSync(path.join(sb.ticket, '.precarium', 'evidence', 'current'), 'r1\n');
  const record = path.join(sb.ticket, '.precarium', 'sessions', 'ios-1.json');
  const session = JSON.parse(fs.readFileSync(record, 'utf8'));
  fs.writeFileSync(record, JSON.stringify({ ...session, recording: { name, file, pid: 999999, startedAt: Date.now() - 4000 } }));
  return { file, record };
}

const config = { app: { dir: 'app', ios: { bundleId: 'com.example.app' } } };

test('a recording is not stopped without its description, and keeps it once given', () => {
  const sb = sandbox({ config });
  const { file, record } = recorded(sb);
  for (const args of [[], ['--about', 'The total is wrong.'], ['--kind', 'bug', '--about', 'The total is wrong.']]) {
    const refused = sb.precarium(sb.ticket, 'record', 'stop', ...args);
    assert.equal(refused.status, 1, args.join(' '));
    assert.match(refused.stderr, args.length === 4 ? /reproduction steps/ : /--kind bug/);
    assert.ok(JSON.parse(fs.readFileSync(record, 'utf8')).recording, 'the recording goes on');
    assert.equal(fs.existsSync(`${file}.json`), false);
  }
  const done = sb.precarium(
    sb.ticket,
    'record',
    'stop',
    '--kind',
    'bug',
    '--about',
    'The total is wrong after a discount.',
    '--steps',
    'Open the cart.\nAdd a discount code.',
  );
  assert.equal(done.status, 0, done.stderr);
  assert.match(done.stdout, /^file:\/\/.*clip\.mp4 /, 'without the viewer the link is the file');
  const meta = JSON.parse(fs.readFileSync(`${file}.json`, 'utf8'));
  assert.equal(meta.about, 'The total is wrong after a discount.');
  assert.equal(meta.kind, 'bug');
  assert.deepEqual(meta.steps, ['Open the cart.', 'Add a discount code.']);
  assert.equal(meta.session, 'ios-1');
  assert.equal(meta.branch, 'ticket');
  assert.equal(JSON.parse(fs.readFileSync(record, 'utf8')).recording, undefined);
  assert.match(
    sb.precarium(sb.ticket, 'evidence', 'list').stdout,
    /ios\/clip\.mp4 {2}file:\/\//,
    'the description file is not listed as evidence',
  );
});

test('with the viewer on, a video gets a localhost link that opens its page', async () => {
  const sb = sandbox({ config, env: { PRECARIUM_VIEWER: '' } });
  const state = () => JSON.parse(fs.readFileSync(path.join(sb.base, 'home', 'viewer.json'), 'utf8'));
  after(() => {
    try {
      process.kill(state().pid);
    } catch {
      /* never started */
    }
  });
  recorded(sb, 'after');
  const done = sb.precarium(sb.ticket, 'record', 'stop', '--kind', 'works', '--about', 'The total is correct after a discount.');
  assert.equal(done.status, 0, done.stderr);
  const url = /^(http:\/\/localhost:\d+\/\S+\/r1\/ios\/after) /.exec(done.stdout)?.[1];
  assert.ok(url, done.stdout);
  const page = await fetch(url.replace('localhost', '127.0.0.1'));
  assert.equal(page.status, 200);
  assert.match(await page.text(), /The total is correct after a discount\./);
  // A second command uses the same viewer and gives the same link.
  const pid = state().pid;
  assert.ok(sb.precarium(sb.ticket, 'evidence', 'list').stdout.includes(url));
  assert.equal(state().pid, pid);
  assert.equal(sb.precarium(sb.ticket, 'viewer').stdout.trim(), `http://localhost:${state().port}/`);
});
