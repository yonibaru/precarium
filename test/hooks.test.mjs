import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { sandbox } from './helpers.mjs';

const config = { app: { dir: 'app', platforms: ['ios'] } };
const decision = (output) => (output ? JSON.parse(output).hookSpecificOutput : null);
const bash = (cwd, command) => ({ cwd, tool_name: 'Bash', tool_input: { command } });

test('session start points at precarium once the repo has adopted it, and requires nothing', () => {
  const sb = sandbox({ config });
  fs.writeFileSync(path.join(sb.main, '.precarium', 'precarium.evidence.md'), '# policy\n');
  const hint = sb.hook('session-start', { cwd: sb.ticket });
  assert.match(hint, /app is in app\. When a change there is worth seeing in the running app, lease a device/);
  assert.match(hint, /precarium\.evidence\.md says what evidence helps/);
  assert.match(hint, /Evidence is your call; nothing is required/);
  assert.doesNotMatch(hint, /already holds/);

  assert.equal(sb.precarium(sb.ticket, 'evidence', 'off').status, 0);
  assert.equal(sb.hook('session-start', { cwd: sb.ticket }), '', 'the switch silences the hint');
});

test('there is no end-of-turn evidence check', () => {
  const hooks = JSON.parse(fs.readFileSync(new URL('../hooks/hooks.json', import.meta.url), 'utf8')).hooks;
  assert.equal(hooks.Stop, undefined);
});

test('session start names the devices the worktree already holds', () => {
  const sb = sandbox({ config });
  sb.precarium(sb.ticket, 'start', '--no-app');
  assert.match(sb.hook('session-start', { cwd: sb.ticket }), /already holds ios-1 .*precarium exec/);
  assert.doesNotMatch(sb.hook('session-start', { cwd: sb.main }), /already holds/, 'another worktree hears nothing');
});

test('session start says nothing in a repo that has not adopted precarium', () => {
  const sb = sandbox();
  assert.equal(sb.hook('session-start', { cwd: sb.ticket }), '');
});

test('the accounts file cannot be read by the agent', () => {
  const sb = sandbox({ config });
  const file = path.join(sb.main, '.precarium', 'accounts.local.json');
  assert.equal(
    decision(sb.hook('pre-tool-use', { cwd: sb.ticket, tool_name: 'Read', tool_input: { file_path: file } })).permissionDecision,
    'deny',
  );
  assert.equal(decision(sb.hook('pre-tool-use', bash(sb.ticket, `cat ${file}`))).permissionDecision, 'deny');
  assert.equal(
    decision(sb.hook('pre-tool-use', { cwd: sb.ticket, tool_name: 'Grep', tool_input: { pattern: 'password', path: file } }))
      .permissionDecision,
    'deny',
  );
  assert.equal(sb.hook('pre-tool-use', { cwd: sb.ticket, tool_name: 'Grep', tool_input: { pattern: 'x', path: sb.ticket } }), '');
  assert.equal(
    sb.hook('pre-tool-use', { cwd: sb.ticket, tool_name: 'Read', tool_input: { file_path: path.join(sb.ticket, 'app', 'screen.js') } }),
    '',
  );
});

test('device tools must go through precarium once the worktree holds a device', () => {
  const sb = sandbox({ config });
  assert.equal(sb.hook('pre-tool-use', bash(sb.ticket, 'xcrun simctl list')), '', 'no session held: not our business');
  sb.precarium(sb.ticket, 'start', '--no-app');
  for (const direct of [
    'xcrun simctl io booted screenshot a.png',
    'cd app && adb shell input tap 1 2',
    'FOO=1 agent-device snapshot -i',
    'npx agent-device@latest press @e1',
  ]) {
    const d = decision(sb.hook('pre-tool-use', bash(sb.ticket, direct)));
    assert.equal(d?.permissionDecision, 'deny', direct);
    assert.match(d.permissionDecisionReason, /precarium exec --/);
  }
  for (const fine of [
    'precarium exec -- agent-device snapshot -i',
    'precarium exec -- xcrun simctl io @device screenshot a.png',
    'git log --grep adb',
    'npm test',
  ]) {
    assert.equal(sb.hook('pre-tool-use', bash(sb.ticket, fine)), '', fine);
  }
});

test('a repo that has not adopted precarium gets no hint', () => {
  const sb = sandbox();
  assert.equal(sb.hook('session-start', { cwd: sb.ticket }), '');
});

test('a screenshot is listed as a link', () => {
  const sb = sandbox({ config });
  sb.precarium(sb.ticket, 'start', '--no-app');
  const shot = sb.precarium(sb.ticket, 'shot', 'after');
  assert.match(shot.stdout, /^file:\/\/.*\/\.precarium\/evidence\/.*\/ios\/after\.png$/m);
  assert.match(sb.precarium(sb.ticket, 'evidence', 'list').stdout, /ios\/after\.png {2}file:\/\//);
});
