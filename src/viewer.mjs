// A small web server on this computer. Each recorded video gets a page with the
// browser's own player and the description the agent wrote for it. It answers
// only to localhost, and serves only .mp4 files that are inside the evidence
// folder of a worktree precarium has worked in.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { evidenceDir, link as fileLink } from './evidence.mjs';
import { HOME_DIR, PRECARIUM_ENTRY, commandOf, readJson, readRegistry, sleep, worktreeLabel, writeJson } from './lib.mjs';

const stateFile = path.join(HOME_DIR, 'viewer.json');
const FIRST_PORT = 4780;
const PORTS = 10;
// A viewer started from an older copy of this file is replaced.
const STAMP = String(fs.statSync(fileURLToPath(import.meta.url)).mtimeMs);
const SEGMENT = /^[\w-][\w.-]*$/;

/** Worktrees precarium has worked in, from the machine registry. */
function roots() {
  const registry = readRegistry();
  return [...new Set([...Object.keys(registry.seen ?? {}), ...Object.keys(registry.worktrees ?? {})])];
}

/** The video a URL path names, or null. The path is /<worktree label>/<run>/<platform>/<name>, or the same with .mp4 for the file. */
function locate(pathname) {
  let parts;
  try {
    parts = pathname.split('/').filter(Boolean).map(decodeURIComponent);
  } catch {
    return null;
  }
  if (parts.length !== 4) return null;
  const [label, run, platform, leaf] = parts;
  if (![run, platform, leaf].every((part) => SEGMENT.test(part))) return null;
  const root = roots().find((r) => worktreeLabel(r) === label);
  if (!root) return null;
  const folder = path.join(root, '.precarium', 'evidence');
  const raw = leaf.endsWith('.mp4') && fs.existsSync(path.join(folder, run, platform, leaf));
  const name = raw ? leaf.slice(0, -4) : leaf;
  const file = path.join(folder, run, platform, `${name}.mp4`);
  try {
    // A link inside the evidence folder must not lead out of it.
    if (!fs.realpathSync(file).startsWith(fs.realpathSync(folder) + path.sep)) return null;
    if (!fs.statSync(file).isFile()) return null;
  } catch {
    return null;
  }
  return { root, label, platform, name, file, raw };
}

const escape = (text) => String(text).replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

function page(found) {
  const meta = readJson(`${found.file}.json`) ?? {};
  const when = new Date(meta.at ?? fs.statSync(found.file).mtimeMs).toLocaleString('en-GB', { dateStyle: 'medium', timeStyle: 'short' });
  const kind = { bug: 'Bug', works: 'Works' }[meta.kind];
  const badge = kind ? `<span class="kind ${meta.kind}">${kind}</span> ` : '';
  const steps =
    Array.isArray(meta.steps) && meta.steps.length
      ? `<h2>${meta.kind === 'bug' ? 'Steps to reproduce' : 'Steps'}</h2>
      <ol>${meta.steps.map((step) => `<li>${escape(step)}</li>`).join('')}</ol>`
      : '';
  const facts = [
    found.platform === 'ios' ? 'iOS' : 'Android',
    meta.session,
    meta.seconds != null ? `${meta.seconds} s` : null,
    when,
  ].filter(Boolean);
  const about = meta.about?.trim()
    ? meta.about
        .trim()
        .split(/\n\s*\n/)
        .map((paragraph) => `<p>${escape(paragraph.trim())}</p>`)
        .join('\n      ')
    : '<p class="quiet">No description was recorded for this video.</p>';
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escape(found.name)} · ${escape(meta.branch || found.label)}</title>
<style>
  :root { color-scheme: light dark; --quiet: color-mix(in srgb, CanvasText 58%, Canvas); }
  * { box-sizing: border-box; }
  body { margin: 0; background: Canvas; color: CanvasText; font: 16px/1.6 -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; }
  main { display: flex; flex-wrap: wrap; gap: 40px; align-items: flex-start; justify-content: center; max-width: 1080px; margin: 0 auto; padding: 40px 24px; }
  video { flex: 0 1 auto; max-width: 100%; max-height: calc(100vh - 80px); border-radius: 14px; background: #000; }
  section { flex: 1 1 320px; max-width: 520px; }
  h1 { margin: 0 0 4px; font-size: 26px; line-height: 1.25; overflow-wrap: anywhere; }
  .quiet { color: var(--quiet); font-size: 14px; margin: 0; }
  .kind { display: inline-block; margin-right: 6px; padding: 1px 10px; border-radius: 999px; font-weight: 600; }
  .bug { background: color-mix(in srgb, #d92d20 16%, Canvas); color: color-mix(in srgb, #d92d20 72%, CanvasText); }
  .works { background: color-mix(in srgb, #12824a 16%, Canvas); color: color-mix(in srgb, #12824a 72%, CanvasText); }
  .about { margin: 24px 0; font-size: 17px; }
  h2 { margin: 24px 0 8px; font-size: 15px; }
  ol { margin: 0 0 24px; padding-left: 24px; font-size: 17px; }
  li { margin-bottom: 6px; }
  .about p { margin: 0 0 12px; white-space: pre-line; }
  .file { font: 12px/1.5 ui-monospace, Menlo, monospace; overflow-wrap: anywhere; }
</style>
</head>
<body>
  <main>
    <video controls playsinline preload="auto" src="${encodeURIComponent(found.name)}.mp4"></video>
    <section>
      <p class="quiet">${escape(meta.branch || found.label)}</p>
      <h1>${escape(found.name)}</h1>
      <p class="quiet">${badge}${escape(facts.join(' · '))}</p>
      <div class="about">
      ${about}
      </div>
      ${steps}
      <p class="quiet file">${escape(found.file)}</p>
    </section>
  </main>
</body>
</html>
`;
}

/** The file, or the byte range the player asks for: a browser cannot seek in a video without ranges. */
function sendVideo(req, res, file) {
  const size = fs.statSync(file).size;
  const headers = {
    'Content-Type': 'video/mp4',
    'Accept-Ranges': 'bytes',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  };
  const range = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range ?? '');
  if (!range || (range[1] === '' && range[2] === '')) {
    res.writeHead(200, { ...headers, 'Content-Length': size });
    return req.method === 'HEAD' ? res.end() : fs.createReadStream(file).pipe(res);
  }
  const start = range[1] === '' ? Math.max(0, size - Number(range[2])) : Number(range[1]);
  const end = range[1] === '' || range[2] === '' ? size - 1 : Math.min(Number(range[2]), size - 1);
  if (start > end || start >= size) {
    res.writeHead(416, { 'Content-Range': `bytes */${size}` });
    return res.end();
  }
  res.writeHead(206, { ...headers, 'Content-Range': `bytes ${start}-${end}/${size}`, 'Content-Length': end - start + 1 });
  return req.method === 'HEAD' ? res.end() : fs.createReadStream(file, { start, end }).pipe(res);
}

function handler(port) {
  return (req, res) => {
    const send = (code, type, body) => {
      res.writeHead(code, {
        'Content-Type': `${type}; charset=utf-8`,
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
        'Content-Security-Policy': "default-src 'none'; media-src 'self'; style-src 'unsafe-inline'",
      });
      res.end(req.method === 'HEAD' ? undefined : body);
    };
    // A page on another site can make the browser call this port under its own name; only localhost is answered.
    if (![`localhost:${port()}`, `127.0.0.1:${port()}`, `[::1]:${port()}`].includes(req.headers.host ?? ''))
      return send(403, 'text/plain', 'precarium viewer answers only to localhost\n');
    if (req.method !== 'GET' && req.method !== 'HEAD') return send(405, 'text/plain', 'read only\n');
    let pathname;
    try {
      ({ pathname } = new URL(req.url, 'http://localhost'));
    } catch {
      return send(400, 'text/plain', 'bad address\n');
    }
    if (pathname === '/health')
      return send(200, 'application/json', JSON.stringify({ precarium: 'viewer', home: HOME_DIR, stamp: STAMP, pid: process.pid }));
    const found = locate(pathname);
    if (!found)
      return send(
        404,
        'text/plain',
        'precarium viewer: no such video. Run `precarium evidence list` in the worktree for the current links.\n',
      );
    return found.raw ? sendVideo(req, res, found.file) : send(200, 'text/html', page(found));
  };
}

/** Listen on this computer only. Port 0 takes any free port. */
export function serve(port) {
  const server = http.createServer(handler(() => server.address().port));
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => {
      const bound = server.address().port;
      // A browser may look up "localhost" as ::1 first.
      const v6 = http.createServer(handler(() => bound));
      v6.on('error', () => {});
      v6.listen(bound, '::1');
      const close = () => [server, v6].forEach((s) => (s.closeAllConnections(), s.close()));
      resolve({ port: bound, close });
    });
  });
}

/** The viewer process itself: `precarium viewer --serve --port N`. Runs until it is stopped. */
export async function runForeground(port) {
  const { port: bound } = await serve(port);
  writeJson(stateFile, { pid: process.pid, port: bound });
  await new Promise(() => {});
}

async function health(port) {
  try {
    const answer = await fetch(`http://127.0.0.1:${port}/health`, { signal: AbortSignal.timeout(700) });
    return answer.ok ? await answer.json() : null;
  } catch {
    return null;
  }
}

const ours = (seen) => seen?.precarium === 'viewer' && seen.home === HOME_DIR;

async function start(port) {
  const child = spawn(process.execPath, [PRECARIUM_ENTRY, 'viewer', '--serve', '--port', String(port)], {
    detached: true,
    stdio: 'ignore',
  });
  let exited = false;
  child.once('exit', () => (exited = true));
  child.unref();
  for (let i = 0; i < 50 && !exited; i++) {
    if (ours(await health(port))) return true;
    await sleep(100);
  }
  return false;
}

async function retire(pid, port) {
  // A process id is reused after its owner dies: signal it only if it is still the viewer.
  if (!/precarium\.mjs viewer --serve/.test(commandOf(pid))) return;
  try {
    process.kill(pid, 'SIGTERM');
  } catch {
    return;
  }
  for (let i = 0; i < 30 && (await health(port)); i++) await sleep(100);
}

/** Port of the running viewer, started if necessary. Null when it cannot run: callers then give a file link. */
export async function ensure() {
  if (process.env.PRECARIUM_VIEWER === 'off') return null;
  // The last port first, so that links given earlier keep working.
  const ports = [...new Set([readJson(stateFile)?.port, ...Array.from({ length: PORTS }, (_, i) => FIRST_PORT + i)].filter(Boolean))];
  for (const port of ports) {
    const seen = await health(port);
    if (ours(seen) && seen.stamp === STAMP) return port;
    if (ours(seen)) await retire(seen.pid, port);
    else if (seen) continue; // the viewer of another precarium home
    if (await start(port)) return port;
  }
  return null;
}

/** The link to give for a piece of evidence: a page for a video, the file itself for anything else. */
export async function link(wt, file) {
  const port = file.endsWith('.mp4') ? await ensure() : null;
  if (!port) return fileLink(file);
  const inside = path.relative(evidenceDir(wt), file).slice(0, -4).split(path.sep);
  return `http://localhost:${port}/${[wt.label, ...inside].map(encodeURIComponent).join('/')}`;
}
