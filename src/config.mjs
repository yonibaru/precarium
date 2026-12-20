// Trusted settings come from the main checkout, never from the branch under work:
// a pull-request branch must not be able to change what precarium runs or what the
// agent is told to follow.
import fs from 'node:fs';
import path from 'node:path';
import { HOME_DIR, readJson } from './lib.mjs';

export const PLATFORMS = ['ios', 'android'];
export const PLATFORM_NAME = { ios: 'iOS', android: 'Android' };
/** The precarium.json setting that names the app on each platform. */
export const APP_ID_KEY = { ios: 'app.ios.bundleId', android: 'app.android.package' };

const firstExisting = (files) => files.find((f) => fs.existsSync(f)) ?? null;

/** `precarium.json`, committed at the repo root, or kept uncommitted in the main checkout's `.precarium/`. */
export function loadConfig(wt) {
  const file = firstExisting([path.join(wt.mainCheckout, 'precarium.json'), path.join(wt.mainCheckout, '.precarium', 'precarium.json')]);
  return {
    file,
    ...(file ? readJson(file, {}) : {}),
    machine: readJson(path.join(HOME_DIR, 'config.json'), {}),
  };
}

/** The evidence policy, then the developer's personal additions. */
export function policyFiles(wt) {
  return [
    firstExisting([path.join(wt.mainCheckout, 'precarium.evidence.md'), path.join(wt.mainCheckout, '.precarium', 'precarium.evidence.md')]),
    firstExisting([path.join(wt.mainCheckout, '.precarium', 'evidence.local.md')]),
  ].filter(Boolean);
}

/** Whether a value can be an Android package name. Such names go into commands that an emulator's shell reads. */
export const isPackageName = (id) => /^[A-Za-z][\w.]*$/.test(id ?? '');

/** The app folder inside a checkout. */
export const appDir = (root, config) => path.join(root, config.app?.dir ?? '.');

/** What the app is called on a platform; without it precarium cannot install or open the app there. */
export const appIdOf = (config, platform) => (platform === 'ios' ? config.app?.ios?.bundleId : config.app?.android?.package);

/** What precarium builds on a platform when it is not the default: the Xcode scheme, or the Gradle variant. */
export const buildTargetOf = (config, platform) => (platform === 'ios' ? config.app?.ios?.scheme : config.app?.android?.variant) || null;
