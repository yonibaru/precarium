import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { isSecureField } from '../src/driver.mjs';
import { sandbox } from './helpers.mjs';

const SECRET = 'hunter2-not-real';
const accounts = [
  { alias: 'member-1', role: 'member', username: 'one@example.test', password: SECRET },
  { alias: 'member-2', role: 'member', username: 'two@example.test', password: 'other-secret' },
  { alias: 'admin-1', role: 'admin', username: 'admin@example.test', password: 'admin-secret' },
];
const config = { app: { dir: 'app', platforms: ['ios'] } };
// The developer's choice that an account goes to one worktree at a time.
const leased = { ...config, accounts: { shared: false } };
const start = (sb, cwd, ...args) => sb.precarium(cwd, 'start', '--no-app', ...args);

test('accounts are leased with the devices and shown without their passwords', () => {
  const sb = sandbox({ config, accounts });
  const r = start(sb, sb.ticket, '--accounts', 'member:1,admin:1');
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /account member-1 {2}one@example\.test/);
  assert.match(r.stdout, /account admin-1 {2}admin@example\.test/);
  assert.doesNotMatch(r.stdout + r.stderr, /hunter2|admin-secret/);
  assert.doesNotMatch(sb.precarium(sb.ticket, 'accounts').stdout, /hunter2|admin-secret/);
});

test('worktrees use the same account at the same time, unless the developer disallows it', () => {
  const sb = sandbox({ capacity: 4, config, accounts: accounts.slice(0, 1) });
  const first = start(sb, sb.ticket, '--accounts', 'member:1');
  assert.match(
    first.stdout,
    /account member-1 {2}one@example\.test {2}\(member; password via precarium fill\)$/m,
    'alone: nothing said about others',
  );
  const second = start(sb, sb.main, '--accounts', 'member:1');
  assert.equal(second.status, 0, second.stderr);
  assert.match(second.stdout, /account member-1 .* in use by 1 other worktree\(s\) also$/m);
  assert.match(sb.precarium(sb.ticket, 'accounts').stdout, /^member-1 .* in use by 1 other worktree\(s\) also$/m);
  assert.deepEqual(sb.registry().accounts[sb.main], { 'member-1': [sb.ticket, sb.main] });
  // Each of them can type the password; one that stops does not take the account from the other.
  assert.equal(sb.precarium(sb.main, 'fill', '@e5', '--secret', 'member-1.password').status, 0);
  assert.equal(sb.precarium(sb.main, 'stop').status, 0);
  assert.match(sb.precarium(sb.main, 'accounts').stdout, /no accounts held/);
  assert.equal(sb.precarium(sb.main, 'fill', '@e5', '--secret', 'member-1.password').status, 1);
  assert.match(sb.precarium(sb.ticket, 'accounts').stdout, /^member-1 {2}one@example\.test {2}\(member\)$/m);
  assert.equal(sb.precarium(sb.ticket, 'fill', '@e5', '--secret', 'member-1.password').status, 0);
  assert.equal(fs.readFileSync(path.join(sb.driver, 'stdin'), 'utf8'), SECRET);
});

test('a shared account that nobody uses is given first, and one request never gets the same account twice', () => {
  const sb = sandbox({ capacity: 4, config, accounts });
  assert.match(start(sb, sb.ticket, '--accounts', 'member:1').stdout, /account member-1 /);
  const other = start(sb, sb.main, '--accounts', 'member:1');
  assert.match(other.stdout, /account member-2 /);
  assert.doesNotMatch(other.stdout, /in use by/);
  const both = start(sb, sb.main, '--accounts', 'member:2');
  assert.equal(both.status, 0, both.stderr);
  assert.match(both.stdout, /account member-2 .*fill\)\naccount member-1 .* in use by 1 other worktree\(s\) also\n/);
  // There are two member accounts: three users in one test cannot be served.
  const many = start(sb, sb.ticket, '--accounts', 'member:3');
  assert.equal(many.status, 12);
  assert.match(many.stderr, /need 3 "member" account\(s\), 2 available to you of 2; nothing was leased/);
  assert.equal(sb.precarium(sb.ticket, 'accounts').stdout.trim().split('\n').length, 1, 'the failed request took nothing');
});

test('with sharing disallowed, an account is held by one worktree at a time', () => {
  const sb = sandbox({ capacity: 4, config: leased, accounts });
  assert.match(start(sb, sb.ticket, '--accounts', 'member:1').stdout, /member-1/);
  assert.match(start(sb, sb.main, '--accounts', 'member:1').stdout, /member-2/);
  assert.equal(sb.precarium(sb.ticket, 'stop').status, 0);
  sb.precarium(sb.main, 'stop');
  assert.match(start(sb, sb.main, '--accounts', 'member:2').stdout, /member-1[\s\S]*member-2/);
});

test('with sharing disallowed, a request for more accounts than are free leases nothing, devices included', () => {
  const sb = sandbox({ capacity: 4, config: leased, accounts });
  start(sb, sb.main, '--accounts', 'member:1');
  const r = start(sb, sb.ticket, '--accounts', 'member:2');
  assert.equal(r.status, 12);
  assert.match(r.stderr, /need 2 "member" account\(s\), 1 available to you of 2; nothing was leased/);
  assert.equal(sb.leases().length, 1, 'no device may be taken for the failed request');
  assert.match(sb.precarium(sb.ticket, 'accounts').stdout, /no accounts held/);
});

test('accounts are given back when the devices cannot be leased', () => {
  const sb = sandbox({ capacity: 1, config, accounts });
  const r = start(sb, sb.ticket, '--ios', '2', '--accounts', 'member:1');
  assert.equal(r.status, 11);
  assert.match(sb.precarium(sb.ticket, 'accounts').stdout, /no accounts held/);
});

test('asking again for accounts already held does not take more', () => {
  const sb = sandbox({ capacity: 4, config, accounts });
  start(sb, sb.ticket, '--accounts', 'member:1');
  const again = start(sb, sb.ticket, '--accounts', 'member:1');
  assert.equal(again.status, 0, again.stderr);
  assert.equal(sb.leases().length, 1, 'accounts only: no second device');
  assert.equal(sb.precarium(sb.ticket, 'accounts').stdout.trim().split('\n').length, 1);
});

test('accounts of a deleted worktree are freed by the sweep', () => {
  const sb = sandbox({ capacity: 4, config: leased, accounts });
  start(sb, sb.ticket, '--accounts', 'member:2');
  sb.git(sb.main, 'worktree', 'remove', '../ticket');
  assert.match(start(sb, sb.main, '--accounts', 'member:2').stdout, /member-1[\s\S]*member-2/);
});

test('a shared account does not count a deleted worktree as a user', () => {
  const sb = sandbox({ capacity: 4, config, accounts: accounts.slice(0, 1) });
  start(sb, sb.ticket, '--accounts', 'member:1');
  start(sb, sb.main, '--accounts', 'member:1');
  sb.git(sb.main, 'worktree', 'remove', '--force', '../ticket');
  assert.match(sb.precarium(sb.main, 'accounts').stdout, /^member-1 {2}one@example\.test {2}\(member\)$/m);
  assert.deepEqual(sb.registry().accounts[sb.main], { 'member-1': [sb.main] });
});

test('fill sends the secret on standard input only, and only into a secure field of a held account', () => {
  const sb = sandbox({ config, accounts });
  start(sb, sb.ticket, '--accounts', 'member:1');

  const ok = sb.precarium(sb.ticket, 'fill', '@e5', '--secret', 'member-1.password');
  assert.equal(ok.status, 0, ok.stderr);
  assert.equal(fs.readFileSync(path.join(sb.driver, 'stdin'), 'utf8'), SECRET);
  assert.doesNotMatch(ok.stdout + ok.stderr, new RegExp(SECRET));
  assert.doesNotMatch(fs.readFileSync(path.join(sb.driver, 'argv.log'), 'utf8'), new RegExp(SECRET), 'never on a command line');

  const plain = sb.precarium(sb.ticket, 'fill', '@plain', '--secret', 'member-1.password');
  assert.equal(plain.status, 1);
  assert.match(plain.stderr, /not a secure text field/);

  const foreign = sb.precarium(sb.ticket, 'fill', '@e5', '--secret', 'member-2.password');
  assert.equal(foreign.status, 1);
  assert.match(foreign.stderr, /does not hold account "member-2"/);
});

test('a field is secure by what the OS says about it, not by its caption', () => {
  const android = (node) => JSON.stringify({ success: true, data: { selector: 'id="x"', node } });
  assert.equal(isSecureField(android({ type: 'android.widget.EditText', kind: 'text-field', password: true, label: 'סיסמה' })), true);
  assert.equal(
    isSecureField(
      android({
        type: 'android.widget.EditText',
        kind: 'text-field',
        label: 'Password',
        placeholder: 'Password',
        identifier: 'password-input',
      }),
    ),
    false,
  );
  assert.equal(isSecureField(JSON.stringify({ data: { node: { type: 'securetextfield', label: 'Password' } } })), true);
  assert.equal(isSecureField(JSON.stringify({ data: { node: { type: 'XCUIElementTypeSecureTextField' } } })), true);
  assert.equal(isSecureField(JSON.stringify({ data: { node: { type: 'textfield', value: 'secure' } } })), false);
  assert.equal(isSecureField('not json'), false);
});

test('an accounts file must be a list', () => {
  const sb = sandbox({ config, accounts: { member: accounts } });
  const r = start(sb, sb.ticket, '--accounts', 'member:1');
  assert.equal(r.status, 1);
  assert.match(r.stderr, /must be a list of accounts/);
  assert.equal(fs.existsSync(path.join(sb.fake, 'leases.json')), false, 'nothing was leased');
});
