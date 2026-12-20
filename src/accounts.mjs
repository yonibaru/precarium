// Test accounts. Several worktrees may use the same account at the same time,
// unless precarium.json says `"accounts": { "shared": false }`: an account is then
// leased like a device, to one worktree at a time. Either way a request is all
// or nothing. Passwords stay in a file the agent's tools are barred from, and
// reach a device only through `precarium fill`, on standard input.
import fs from 'node:fs';
import path from 'node:path';
import { PrecariumError, readJson, readRegistry, withRegistry, writeJson } from './lib.mjs';

/** Where the accounts file is, inside the main checkout. */
export const ACCOUNTS_FILE = path.join('.precarium', 'accounts.local.json');
export const accountsFile = (wt) => path.join(wt.mainCheckout, ACCOUNTS_FILE);

/** The accounts on file. With `required`, a missing file is an error instead of an empty list. */
function onFile(wt, { required = false } = {}) {
  const content = readJson(accountsFile(wt));
  if (content === null) {
    if (required) throw new PrecariumError('no accounts on file; the developer adds one with `precarium accounts add`');
    return [];
  }
  if (!Array.isArray(content)) throw new PrecariumError(`${accountsFile(wt)} must be a list of accounts`);
  return content;
}

function save(wt, list) {
  writeJson(accountsFile(wt), list);
  fs.chmodSync(accountsFile(wt), 0o600);
}

/** Every account on file, without secrets. */
export function listAll(wt) {
  return onFile(wt).map((a) => ({ alias: a.alias, role: a.role, username: a.username, hasPassword: Boolean(a.password) }));
}

export function add(wt, { alias, role, username, password }) {
  if (!password) throw new PrecariumError('an account needs a password');
  const list = onFile(wt);
  const entry = { alias, role, username, password };
  const index = list.findIndex((a) => a.alias === alias);
  if (index >= 0) list[index] = entry;
  else list.push(entry);
  save(wt, list);
  return index >= 0 ? 'updated' : 'added';
}

export function remove(wt, alias) {
  const list = onFile(wt);
  const kept = list.filter((a) => a.alias !== alias);
  if (kept.length === list.length) return false;
  save(wt, kept);
  return true;
}

/** Which worktrees hold each account of a repository: alias -> worktree roots. */
const holdersOf = (reg, repo) => new Map(Object.entries(reg.accounts?.[repo] ?? {}));

function record(reg, repo, holders) {
  (reg.accounts ??= {})[repo] = Object.fromEntries([...holders].filter(([, roots]) => roots.length));
}

const othersIn = (roots, wt) => roots.filter((root) => root !== wt.root).length;

/** wants: [{ role, count }]. Returns the accounts without their secrets, each with the number of other worktrees that hold it. */
export function lease(wt, wants, { shared = true } = {}) {
  const available = onFile(wt, { required: true });
  return withRegistry((reg) => {
    const holders = holdersOf(reg, wt.mainCheckout);
    const users = (account) => holders.get(account.alias) ?? [];
    const mineAlready = (account) => users(account).includes(wt.root);
    const granted = [];
    const fresh = new Set();
    for (const { role, count } of wants) {
      const ofRole = available.filter((a) => a.role === role);
      // Asking again for what this worktree already holds is not a second request.
      const mine = ofRole.filter(mineAlready).slice(0, count);
      // Shared: any account, the least used first. Not shared: only an account that nobody holds.
      const open = ofRole
        .filter((a) => !mineAlready(a) && (shared || users(a).length === 0))
        .sort((a, b) => users(a).length - users(b).length);
      const missing = count - mine.length;
      if (open.length < missing) {
        const free = open.length + mine.length;
        throw new PrecariumError(
          `need ${count} "${role}" account(s), ${free} available to you of ${ofRole.length}; nothing was leased`,
          12,
        );
      }
      granted.push(...mine);
      for (const account of open.slice(0, missing)) {
        holders.set(account.alias, [...users(account), wt.root]);
        granted.push(account);
        fresh.add(account.alias);
      }
    }
    record(reg, wt.mainCheckout, holders);
    return granted.map((account) => ({
      alias: account.alias,
      role: account.role,
      username: account.username,
      fresh: fresh.has(account.alias),
      others: othersIn(users(account), wt),
    }));
  });
}

export function held(wt) {
  const mine = [...holdersOf(readRegistry(), wt.mainCheckout)].filter(([, roots]) => roots.includes(wt.root));
  if (mine.length === 0) return [];
  const all = onFile(wt, { required: true });
  return mine.map(([alias, roots]) => {
    const account = all.find((a) => a.alias === alias);
    return { alias, role: account?.role, username: account?.username, others: othersIn(roots, wt) };
  });
}

/** Give back this worktree's accounts: all of them, or only the listed ones. Other worktrees keep theirs. */
export function release(wt, only) {
  const wanted = only && new Set(only.map((a) => a.alias));
  return withRegistry((reg) => {
    const holders = holdersOf(reg, wt.mainCheckout);
    let freed = 0;
    for (const [alias, roots] of holders) {
      if (!roots.includes(wt.root) || (wanted && !wanted.has(alias))) continue;
      holders.set(
        alias,
        roots.filter((root) => root !== wt.root),
      );
      freed++;
    }
    record(reg, wt.mainCheckout, holders);
    return freed;
  });
}

/** Free accounts whose worktree no longer exists. */
export function releaseOrphans() {
  return withRegistry((reg) => {
    let freed = 0;
    for (const repo of Object.keys(reg.accounts ?? {})) {
      const holders = holdersOf(reg, repo);
      for (const [alias, roots] of holders) {
        const alive = roots.filter((root) => fs.existsSync(root));
        freed += roots.length - alive.length;
        holders.set(alias, alive);
      }
      record(reg, repo, holders);
    }
    return freed;
  });
}

/** `alias.field` for an account this worktree holds. Never printed by the caller. */
export function secret(wt, reference) {
  const [alias, field = 'password'] = reference.split('.');
  if (!held(wt).some((a) => a.alias === alias)) {
    throw new PrecariumError(`this worktree does not hold account "${alias}"; lease it with \`precarium start --accounts <role>:1\``);
  }
  const value = onFile(wt, { required: true }).find((a) => a.alias === alias)?.[field];
  if (typeof value !== 'string' || value === '') throw new PrecariumError(`account "${alias}" has no "${field}"`);
  return value;
}
