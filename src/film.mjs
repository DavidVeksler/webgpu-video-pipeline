// The film file: one JSON with the page, the picture size, the shots, the dissolves and the sound (docs/film-file.md).
import { spawn, execFileSync } from 'node:child_process';
import { createReadStream, existsSync, readFileSync, statSync } from 'node:fs';
import { createServer } from 'node:http';
import { dirname, extname, isAbsolute, join, resolve, sep } from 'node:path';

const KEYS = new Set(['$schema', 'note', 'name', 'out', 'serve', 'query', 'width', 'height', 'fps', 'supersample', 'subframes', 'shutter', 'encoder', 'quality', 'filmQuality', 'dissolveSeconds', 'reusePage', 'seekable',
  'rehearseFrames', 'requireHooks', 'virtualTimers', 'ignorePending', 'allowEmptyFrames', 'settleTimeoutMs', 'seed', 'date', 'shots', 'sound', 'endCard']);
const SHOT_KEYS = new Set(['id', 'note', 'title', 'seconds', 'path', 'query', 'seed', 'data', 'audio', 'silent', 'freshPage']);

export function readFilm(file) {
  const path = resolve(file), film = JSON.parse(readFileSync(path, 'utf8')), root = dirname(path), wrong = [];
  const need = (ok, message) => { if (!ok) wrong.push(message); };
  for (const key of Object.keys(film)) need(KEYS.has(key), `unknown key "${key}"`);
  const f = { width: 1920, height: 1080, fps: 30, supersample: 1, subframes: 1, shutter: 0.5, encoder: 'auto', quality: 14, filmQuality: 21, dissolveSeconds: 0, query: {}, ...film, root };
  need(/^[A-Za-z0-9][\w.-]*$/.test(f.name ?? ''), 'name must be a plain word (letters, digits, - _ .)');
  need(f.serve && [f.serve.dir, f.serve.url].some(Boolean), 'serve needs "dir" (a built site) or "url", with "command" when something has to be started');
  for (const key of ['width', 'height']) need(Number.isInteger(f[key]) && f[key] > 0 && f[key] % 2 === 0, `${key} must be an even whole number`);
  need(Number.isInteger(f.fps) && f.fps > 0, 'fps must be a whole number');
  need(Number.isInteger(f.subframes) && f.subframes >= 1, 'subframes must be a whole number');
  need(Array.isArray(f.shots) && f.shots.length, 'shots is empty');
  const seen = new Set();
  for (const shot of f.shots ?? []) {
    need(/^[A-Za-z0-9][\w.-]{0,95}$/.test(shot.id ?? '') && !shot.id.includes('..'), `bad shot id "${shot.id}"`);
    need(!seen.has(shot.id), `shot ${shot.id} is there twice`); seen.add(shot.id);
    need(shot.seconds > f.dissolveSeconds, `shot ${shot.id}: seconds must be more than the dissolve`);
    for (const key of Object.keys(shot)) need(SHOT_KEYS.has(key), `shot ${shot.id}: unknown key "${key}" (the page's own settings go in "data")`);
  }
  if (wrong.length) throw new Error(`${path}:\n  ${wrong.join('\n  ')}`);
  f.at = p => (isAbsolute(p) ? p : join(root, p));
  f.dir = join(f.at(f.out ?? 'gpu-video-out'), f.name);
  // A dissolve takes half its length from each side, so every scene file is one dissolve longer than its place in the film.
  f.half = Math.round(f.dissolveSeconds / 2 * f.fps);
  f.frames = shot => Math.round(shot.seconds * f.fps) + 2 * f.half;
  return f;
}
export const choose = (film, only) => {
  if (!only) return film.shots;
  const wanted = only.split(',').map(s => s.trim()).filter(Boolean), found = film.shots.filter(s => wanted.some(w => s.id === w || s.id.startsWith(`${w}-`)));
  const none = wanted.filter(w => !film.shots.some(s => s.id === w || s.id.startsWith(`${w}-`)));
  if (none.length) throw new Error(`no such shots: ${none.join(', ')}`);
  return found;
};

const TYPES = { '.html': 'text/html', '.js': 'text/javascript', '.mjs': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.wasm': 'application/wasm', '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.avif': 'image/avif', '.wgsl': 'text/plain', '.glb': 'model/gltf-binary', '.gltf': 'model/gltf+json', '.wav': 'audio/wav', '.mp3': 'audio/mpeg', '.woff2': 'font/woff2' };
/** Serves the page. Returns { base, stop }. Stops only what it started. */
export async function serve(film) {
  const { dir, url, command } = film.serve;
  if (dir) {
    const root = resolve(film.at(dir));
    if (!existsSync(root)) throw new Error(`serve.dir does not exist: ${root}. Build the site first.`);
    const server = createServer((request, response) => {
      let file = resolve(root, `.${decodeURIComponent(new URL(request.url, 'http://x').pathname)}`);
      if (file !== root && !file.startsWith(root + sep)) { response.writeHead(403).end(); return; }
      if (existsSync(file) && statSync(file).isDirectory()) file = join(file, 'index.html');
      if (!existsSync(file)) { response.writeHead(file.endsWith('favicon.ico') ? 204 : 404).end(); return; }
      response.writeHead(200, { 'content-type': TYPES[extname(file).toLowerCase()] ?? 'application/octet-stream', 'content-length': statSync(file).size, 'cache-control': 'no-cache' });
      createReadStream(file).pipe(response);
    });
    await new Promise(done => server.listen(0, '127.0.0.1', done));
    return { base: `http://127.0.0.1:${server.address().port}/`, stop: () => { server.close(); server.closeAllConnections(); } };
  }
  const up = () => fetch(url, { signal: AbortSignal.timeout(3000) }).then(r => r.ok, () => false);
  if (!command) { if (!await up()) throw new Error(`nothing answers at ${url}`); return { base: url, stop() {} }; }
  if (await up()) throw new Error(`something already answers at ${url}. Stop it or use another port, so the film is not made from the wrong build.`);
  const child = spawn(command, { cwd: film.root, shell: true, stdio: ['ignore', 'pipe', 'pipe'], detached: process.platform !== 'win32', windowsHide: true });
  let log = '';
  for (const stream of [child.stdout, child.stderr]) stream.on('data', c => { log = (log + c).slice(-2000); });
  const stop = () => {
    if (child.exitCode !== null) return;
    try { if (process.platform === 'win32') execFileSync('taskkill', ['/T', '/F', '/PID', String(child.pid)], { stdio: 'ignore' }); else process.kill(-child.pid); } catch { /* gone */ }
  };
  for (const until = Date.now() + 120_000; Date.now() < until;) {
    if (child.exitCode !== null) throw new Error(`"${command}" exited ${child.exitCode}:\n${log}`);
    if (await up()) return { base: url, stop };
    await new Promise(r => setTimeout(r, 300));
  }
  stop();
  throw new Error(`"${command}" does not answer at ${url} after 2 minutes:\n${log}`);
}
