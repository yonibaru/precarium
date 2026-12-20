// Claude Code hooks. Each takes the hook's JSON payload and returns what to
// print (a string, an object to serialize, or nothing). They never interpret
// the evidence policy. At session start the agent hears that precarium exists,
// so it can lease a device and record a "before" ahead of a change if it wants
// one. Whether a change needs evidence is the agent's call; nothing checks it.
import fs from 'node:fs';
import path from 'node:path';
import { ACCOUNTS_FILE } from './accounts.mjs';
import { loadConfig, policyFiles } from './config.mjs';
import * as evidence from './evidence.mjs';
import { PrecariumError, out, warn, worktree } from './lib.mjs';
import * as sessions from './sessions.mjs';

const DEVICE_TOOLS = /^(?:npx\s+(?:--yes\s+)?)?(?:xcrun\s+simctl|simctl|adb|agent-device(?:@\S+)?|simlock)\b/;
const SECRETS_RULE =
  'account passwords are not available to you; type one into a field with `precarium fill <target> --secret <alias>.password`';

function tryWorktree(cwd) {
  try {
    return worktree(cwd);
  } catch {
    return null;
  }
}

/** The repo's config when it has adopted precarium and the developer wants the evidence hint; otherwise null. */
function evidenceConfig(wt) {
  const config = loadConfig(wt);
  if (!config.file || !config.app?.dir) return null; // repo has not adopted precarium
  if (config.machine.requireEvidence === false || evidence.checkIsOff(wt)) return null;
  return config;
}

function evidenceHint(wt, config) {
  const policy = policyFiles(wt);
  const guide = policy.length ? policy.join(' and ') : 'the precarium skill';
  return (
    `precarium: this repo's mobile app is in ${config.app.dir}. When a change there is worth seeing in the running app, ` +
    `lease a device and record evidence with precarium (precarium skill; ${guide} says what evidence helps). ` +
    `If you want a "before", record it before you edit. Evidence is your call; nothing is required.`
  );
}

export function sessionStart(payload) {
  const wt = tryWorktree(payload.cwd);
  if (!wt) return null;
  const lines = [];
  const config = evidenceConfig(wt);
  if (config) lines.push(evidenceHint(wt, config));
  const held = sessions.list(wt);
  if (held.length > 0) {
    const names = held.map((s) => `${s.name} (${s.model})`).join(', ');
    lines.push(`precarium: this worktree already holds ${names}. Drive them with \`precarium exec\`; \`precarium status\` shows details.`);
  }
  return lines.length ? lines.join('\n') : null; // nothing worth a line of context
}

const deny = (reason) => ({
  hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: reason },
});

/** Commands of a shell line, with leading VAR=value assignments removed. */
function segments(command) {
  return command
    .split(/&&|\|\||[;|\n]/)
    .map((s) => s.trim().replace(/^(?:\w+=\S*\s+)+/, ''))
    .filter(Boolean);
}

export function preToolUse(payload) {
  const input = payload.tool_input ?? {};
  if (payload.tool_name !== 'Bash') {
    // Read names a file; Grep names a file or a folder.
    const named = [input.file_path, input.path].some((p) => String(p ?? '').endsWith(ACCOUNTS_FILE));
    return named ? deny(SECRETS_RULE) : null;
  }

  const command = String(input.command ?? '');
  if (command.includes(path.basename(ACCOUNTS_FILE))) return deny(SECRETS_RULE);

  const wt = tryWorktree(payload.cwd);
  if (!wt || sessions.list(wt).length === 0) return null;
  const direct = segments(command).find((s) => DEVICE_TOOLS.test(s));
  if (!direct) return null;
  const example = direct.split(/\s+/).slice(0, 3).join(' ');
  return deny(
    `this worktree holds leased devices; run device tools through precarium so they reach your device and no one else's: precarium exec -- ${example} …`,
  );
}

const HANDLERS = { 'session-start': sessionStart, 'pre-tool-use': preToolUse };

/** `precarium hook <event>`, with the payload on standard input. A hook must never break the session. */
export function handle([event]) {
  const handler = HANDLERS[event];
  if (!handler) throw new PrecariumError(`unknown hook "${event}"`);
  let payload = {};
  try {
    payload = JSON.parse(fs.readFileSync(0, 'utf8') || '{}');
  } catch {
    /* malformed input is treated as an empty payload */
  }
  try {
    const result = handler(payload);
    if (result) out(typeof result === 'string' ? result : JSON.stringify(result));
  } catch (error) {
    warn(`hook ${event} skipped: ${error.message}`);
  }
  return 0;
}
