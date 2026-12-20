// A session is one leased device, owned by a worktree. Its record lives in the
// worktree (so it dies with it) and is mirrored in the machine registry (so a
// later sweep can release the device after the worktree is gone).
import fs from 'node:fs';
import path from 'node:path';
import { git, readJson, withRegistry, writeJson } from './lib.mjs';

const dirOf = (wt) => path.join(wt.dir, 'sessions');
const fileOf = (wt, name) => path.join(dirOf(wt), `${name}.json`);
/** Present while the agent waits for the developer to act on a device. */
export const handoffFile = (wt) => path.join(wt.dir, 'handoff.json');

export function list(wt) {
  if (!fs.existsSync(dirOf(wt))) return [];
  return fs
    .readdirSync(dirOf(wt))
    .filter((f) => f.endsWith('.json'))
    .map((f) => readJson(path.join(dirOf(wt), f)))
    .filter(Boolean)
    .sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }));
}

export const get = (wt, name) => readJson(fileOf(wt, name));

export function nextNames(wt, platform, count) {
  const taken = new Set(list(wt).map((s) => s.name));
  const names = [];
  for (let n = 1; names.length < count; n++) {
    const name = `${platform}-${n}`;
    if (!taken.has(name)) names.push(name);
  }
  return names;
}

export function save(wt, session) {
  writeJson(fileOf(wt, session.name), session);
  withRegistry((reg) => {
    const entry = (reg.worktrees[wt.root] ??= { key: wt.key, sessions: {} });
    entry.sessions[session.name] = session.leaseId;
  });
}

export function remove(wt, name) {
  fs.rmSync(fileOf(wt, name), { force: true });
  withRegistry((reg) => {
    const entry = reg.worktrees[wt.root];
    if (!entry) return;
    delete entry.sessions[name];
    if (Object.keys(entry.sessions).length === 0) delete reg.worktrees[wt.root];
  });
}

/** Lease ids recorded for worktrees whose directory no longer exists. */
export function takeOrphans() {
  return withRegistry((reg) => {
    const orphans = [];
    for (const [root, entry] of Object.entries(reg.worktrees)) {
      if (fs.existsSync(root)) continue;
      for (const [name, leaseId] of Object.entries(entry.sessions)) orphans.push({ root, name, leaseId });
      delete reg.worktrees[root];
    }
    return orphans;
  });
}

/** Remember that precarium made lasting things for this worktree (a build, a device), and which repository it belongs to. */
export function noteWorktree(wt) {
  withRegistry((reg) => {
    (reg.seen ??= {})[wt.root] = { commonDir: wt.commonDir, at: Date.now() };
  });
}

function gitStillLists(commonDir, root) {
  const listed = git(['--git-dir', commonDir, 'worktree', 'list', '--porcelain']);
  if (listed === null) return true; // cannot ask git: assume it is still a worktree
  return listed.split('\n').some((line) => line === `worktree ${root}`);
}

/**
 * Worktrees precarium worked in that are gone. A missing folder is not enough: a
 * disk that is not mounted looks the same. The repository must still be there
 * and must no longer list the worktree. Anything unproven is kept for later.
 */
export function takeDeletedWorktrees({ dryRun = false } = {}) {
  return withRegistry((reg) => {
    const gone = [];
    for (const [root, entry] of Object.entries(reg.seen ?? {})) {
      if (fs.existsSync(root)) continue;
      const commonDir = entry?.commonDir;
      if (!commonDir || !fs.existsSync(commonDir) || gitStillLists(commonDir, root)) continue;
      gone.push(root);
      if (!dryRun) delete reg.seen[root];
    }
    return gone;
  });
}
