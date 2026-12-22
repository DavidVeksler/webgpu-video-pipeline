// Renders shots, each into its own file. Several workers share the list; each is its own process with a browser on one card.
import { fork } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, statfsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { choose, readFilm, serve } from './film.mjs';
import { openBrowser } from './gpu.mjs';
import { chooseEncoder } from './media.mjs';
import { startReceiver, writeSound, writeStill } from './receiver.mjs';
import { SceneFile, estimateBytes } from './scene-file.mjs';

const self = fileURLToPath(import.meta.url), BATCH = 30;
const inject = readFileSync(new URL('../page/inject.js', import.meta.url), 'utf8');

/** What the injected script needs from the film. */
const pageConfig = (film, shot) => Object.fromEntries(['subframes', 'shutter', 'virtualTimers', 'ignorePending', 'allowEmptyFrames', 'settleTimeoutMs', 'date', 'requireHooks', 'supersample'].map(k => [k, film[k]]).concat([['seed', shot.seed ?? film.seed ?? 1]]));
const shotFor = (film, shot) => ({ ...shot, fps: film.fps, frames: film.frames(shot), fileSeconds: film.frames(shot) / film.fps });
/** Everything about the film that changes a scene's picture, so a change renders it again. */
const identity = (film, shot) => ({ ...pageConfig(film, shot), shot: { ...shot, note: undefined, title: undefined }, query: { ...film.query, ...shot.query }, supersample: film.supersample, rehearse: film.rehearseFrames ?? 0 });

export async function openPage(film, context, base, shot, log = console.log) {
  const page = await context.newPage(), said = new Set();
  await page.addInitScript({ content: inject.replace('__CONFIG__', () => JSON.stringify(pageConfig(film, shot))) });
  const say = message => { const line = message.slice(0, 300); if (!said.has(line) && said.size < 20) { said.add(line); log(`page: ${line}`); } };
  page.on('pageerror', e => say(e.message));
  page.on('console', m => { if (m.type() === 'error') say(m.text()); });
  const url = new URL(shot.path ?? '', base);
  for (const [k, v] of Object.entries({ ...film.query, ...shot.query })) url.searchParams.set(k, String(v));
  await page.goto(url.href, { timeout: 180_000, waitUntil: 'load' });
  const info = await page.evaluate(() => window.gpuVideo.ready());
  return { page, info, key: url.href };
}

export async function render(file, { only, workers = 'auto:1', restart = false, look = false, size, frames: limit, allowSoftware = false } = {}) {
  const film = readFilm(file), shots = choose(film, only), [width, height] = size ? size.split('x').map(Number) : look ? [960, Math.round(960 * film.height / film.width / 2) * 2] : [film.width, film.height];
  const out = join(film.dir, look ? 'look' : 'scenes'), stop = join(film.dir, 'STOP');
  mkdirSync(out, { recursive: true });
  if (existsSync(stop)) throw new Error(`${stop} exists: remove it to render`);
  const jobs = shots.map(shot => ({ id: shot.id, frames: limit ? Math.min(limit, film.frames(shot)) : film.frames(shot), tries: 0 }));
  if (!look) {
    const need = jobs.reduce((n, j) => n + estimateBytes({ width, height, frames: j.frames }), 0), disk = statfsSync(out), free = disk.bavail * disk.bsize;
    if (free < need * 0.4 + 2e9) throw new Error(`${out} has ${(free / 1e9).toFixed(1)} GB free; ${jobs.length} scenes may need up to ${(need / 1e9).toFixed(1)} GB`);
  }
  const encoder = look ? null : await chooseEncoder(film.encoder), queue = [...jobs], done = [], failed = [], began = Date.now(), children = new Set();
  const plan = workers.split(',').flatMap(w => { const [gpu, n = '1'] = w.split(':'); return Array(Number(n)).fill(gpu); }).slice(0, jobs.length);
  const server = await serve(film);
  const quit = () => { for (const c of children) c.kill(); server.stop(); process.exit(1); };
  process.once('SIGINT', quit); process.once('SIGTERM', quit);
  console.log(`${look ? 'look' : 'render'}: ${jobs.length} shots, ${jobs.reduce((n, j) => n + j.frames, 0)} frames, ${width}x${height}${look ? '' : `, ${encoder}`}, workers ${plan.join(' ')} -> ${out}`);
  try {
    await Promise.all(plan.map(async (gpu, index) => {
      for (let crashes = 0; queue.length && crashes < 3 && !existsSync(stop);) {
        const child = fork(self, ['worker'], { stdio: ['ignore', 'inherit', 'inherit', 'ipc'] });
        children.add(child);
        const exited = new Promise(r => child.once('exit', r));
        child.send({ setup: { file, gpu, name: `${gpu}${index}`, base: server.base, out, stop, width, height, encoder, look, allowSoftware } });
        while (queue.length && !existsSync(stop)) {
          const job = queue.shift();
          const reply = await new Promise(r => { child.once('message', r); exited.then(code => r({ crashed: true, error: `the worker exited (${code})` })); child.send({ job: { ...job, restart: restart && !job.tries } }); });
          if (reply.stopped) { queue.unshift(job); break; }
          if (reply.error) {
            console.log(`FAIL ${job.id} on ${gpu}${index}: ${reply.error}`);
            if (++job.tries < 2) queue.unshift(job); else failed.push({ id: job.id, error: reply.error });
          } else {
            done.push({ id: job.id, worker: `${gpu}${index}`, ...reply });
            console.log(`done ${job.id} ${gpu}${index}: ${reply.rendered ? `opened in ${(reply.openMs / 1000).toFixed(1)} s, ${reply.rendered} frames at ${Math.round(reply.drawMs / reply.rendered)} ms` : 'already whole'} (${done.length} of ${jobs.length}, ${((Date.now() - began) / 60000).toFixed(1)} min)`);
          }
          if (reply.crashed) { crashes++; break; }
        }
        if (child.connected) child.send({ end: true });
        await exited;
        children.delete(child);
      }
    }));
  } finally { for (const c of children) c.kill(); server.stop(); process.off('SIGINT', quit); process.off('SIGTERM', quit); }
  for (const f of failed) console.log(`NOT RENDERED ${f.id}: ${f.error}`);
  writeFileSync(join(out, 'render-log.json'), JSON.stringify({ workers: plan, width, height, encoder, seconds: (Date.now() - began) / 1000, done, failed, left: queue.map(j => j.id) }, null, 1));
  console.log(`${look ? 'look' : 'render'}: ${done.length} of ${jobs.length} shots in ${((Date.now() - began) / 60000).toFixed(1)} min${queue.length ? `, ${queue.length} left` : ''}`);
  return { ok: done.length === jobs.length, out, ids: done.map(d => d.id) };
}

async function worker() {
  let setup, film, receiver, browser, held = null;
  const setUp = async () => {
    film = readFilm(setup.file);
    if (setup.look) film.supersample = 1;
    receiver = await startReceiver();
    browser = await openBrowser({ gpu: setup.gpu, width: setup.width, height: setup.height, supersample: film.supersample, allowSoftware: setup.allowSoftware });
    console.log(`[${setup.name}] ${browser.renderer.webgl}${browser.renderer.webgpu ? `; WebGPU: ${browser.renderer.webgpu}` : '; no WebGPU'}`);
  };
  const closePage = async () => { await held?.page.close().catch(() => undefined); held = null; };
  const pageFor = async (shot, fresh) => {
    const key = JSON.stringify([shot.path ?? '', { ...film.query, ...shot.query }]);
    if (held?.shotKey === key && film.reusePage && !shot.freshPage && !fresh) return held.page;
    await closePage();
    held = { ...await openPage(film, browser.context, setup.base, shot, line => console.log(`[${setup.name}] ${shot.id} ${line}`)), shotKey: key };
    if (film.reusePage && !held.info.hooks.includes('load')) throw new Error('reusePage needs gpuVideoHooks.load, which puts the page back to the start of a shot');
    return held.page;
  };
  const open = (page, shot) => page.evaluate(([s, fps, n]) => window.gpuVideo.open(s, fps, n), [shotFor(film, shot), film.fps, film.rehearseFrames ?? 0]);
  const draw = (page, options) => page.evaluate(o => window.gpuVideo.draw(o), options);
  const skipTo = async (page, from, to) => { if (!film.seekable) for (let k = from; k < to; k += 300) await draw(page, { from: k, to: Math.min(to, k + 300), keep: false }); };

  async function video(job, shot) {
    const dir = join(setup.out, shot.id), meta = { width: setup.width, height: setup.height, fps: film.fps, frames: job.frames, encoder: setup.encoder, quality: film.quality, shot: identity(film, shot) };
    const scene = new SceneFile(shot.id, dir, meta, { restart: job.restart });
    if (scene.whole) return { rendered: 0 };
    const url = receiver.open(shot.id, { sound: writeSound(join(dir, 'audio.wav')), frame: (n, data, form, canvas) => {
      const need = `${setup.width * film.supersample}x${setup.height * film.supersample}`;
      if (canvas !== need) throw new Error(`the canvas is ${canvas}, the film needs ${need}: size it from innerWidth, innerHeight and devicePixelRatio`);
      return scene.push(n, data, form);
    } });
    try {
      const t0 = Date.now(), page = await pageFor(shot, job.tries > 0);
      await open(page, shot);
      await skipTo(page, 0, scene.resumeFrom);
      const t1 = Date.now(), from = scene.resumeFrom, frames = [];
      for (let k = from; k < job.frames; k += BATCH) {
        if (existsSync(setup.stop)) { await page.evaluate(() => window.gpuVideo.flush()); await scene.end(); return { stopped: true }; }
        frames.push(...await draw(page, { from: k, to: Math.min(job.frames, k + BATCH), url: url.frame }));
      }
      await page.evaluate(() => window.gpuVideo.flush());
      const sound = await page.evaluate(([s, u]) => window.gpuVideo.sound(s, u), [job.frames / film.fps, url.sound]);
      const whole = await scene.end();
      if (whole !== job.frames) throw new Error(`${whole} of ${job.frames} frames are whole`);
      writeFileSync(join(dir, 'frames.json'), JSON.stringify({ renderer: browser.renderer, sound, frames }));
      return { openMs: t1 - t0, drawMs: Date.now() - t1, rendered: frames.length };
    } catch (error) { await scene.end().catch(() => undefined); throw error; } finally { receiver.close(shot.id); if (!film.reusePage || shot.freshPage) await closePage(); }
  }
  async function stills(job, shot) {
    const t0 = Date.now(), page = await pageFor(shot, job.tries > 0), at = [0, Math.floor(job.frames / 2), job.frames - 1];
    await open(page, shot);
    const openMs = Date.now() - t0;
    for (const [i, k] of at.entries()) {
      const save = writeStill(join(setup.out, `${shot.id}-${'abc'[i]}.png`), setup.width, setup.height), url = receiver.open(shot.id, { frame: (n, data, form) => save(data, form) });
      await skipTo(page, i ? at[i - 1] + 1 : 0, k);
      await draw(page, { from: k, to: k + 1, url: url.frame });
      await page.evaluate(() => window.gpuVideo.flush());
      receiver.close(shot.id);
    }
    if (!film.reusePage || shot.freshPage) await closePage();
    return { openMs, drawMs: Date.now() - t0 - openMs, rendered: 3 };
  }
  process.on('message', async message => {
    if (message.end) { await browser?.close(); await receiver?.stop(); process.exit(0); }
    if (message.setup) { setup = message.setup; return; }
    try {
      if (!browser) await setUp();
      const shot = film.shots.find(s => s.id === message.job.id);
      process.send(await (setup.look ? stills(message.job, shot) : video(message.job, shot)));
    } catch (error) {
      await closePage();
      process.send({ error: error.message.replace(/^page\.\w+: (Error: )?/, '').split('\n    at ')[0].slice(0, 800) });
    }
  });
}

/** Opens a shot twice, on fresh pages, and compares the frames. What differs here would also differ between two renders of the film. */
export async function verify(file, { only, gpu = 'auto', frames = 20, allowSoftware = false } = {}) {
  const film = readFilm(file), shot = choose(film, only)[0], server = await serve(film), result = { shot: shot.id };
  const browser = await openBrowser({ gpu, width: film.width, height: film.height, supersample: film.supersample, allowSoftware }).catch(e => { server.stop(); throw e; });
  try {
    const runs = [];
    for (let i = 0; i < 2; i++) {
      const { page, info } = await openPage(film, browser.context, server.base, shot);
      await page.evaluate(([s, fps]) => window.gpuVideo.open(s, fps), [shotFor(film, shot), film.fps]);
      const made = await page.evaluate(n => window.gpuVideo.draw({ from: 0, to: n, hashes: true }), Math.min(frames, film.frames(shot)));
      runs.push(made); result.page = info;
      await page.close();
    }
    const [a, b] = runs, differ = a.filter((f, i) => f.hash !== b[i].hash).map(f => f.frame), want = [film.width * film.supersample, film.height * film.supersample];
    return Object.assign(result, { renderer: browser.renderer, size: [a[0].width, a[0].height], sizeOk: a[0].width === want[0] && a[0].height === want[1], wanted: want, frames: a.length, differ,
      distinct: new Set(a.map(f => f.hash)).size, frameMs: Math.round(a.slice(1).reduce((n, f) => n + f.ms, 0) / Math.max(1, a.length - 1)) });
  } finally { await browser.close(); server.stop(); }
}

if (process.argv[2] === 'worker' && process.send) await worker();
