// Renders the examples on a real card and reads the frame numbers back out of the videos. GPU_VIDEO_TEST_WORKERS chooses the cards (default auto:1).
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { assemble } from '../src/assemble.mjs';
import { check } from '../src/check.mjs';
import { run, text } from '../src/media.mjs';
import { render, verify } from '../src/render.mjs';

const root = fileURLToPath(new URL('..', import.meta.url)), tmp = join(root, '.tmp'), workers = process.env.GPU_VIDEO_TEST_WORKERS ?? 'auto:1';
mkdirSync(tmp, { recursive: true });
/** A copy of an example's film file with changes; its scenes go to .tmp. */
function film(example, name, change) {
  const dir = join(root, 'examples', example), made = { ...JSON.parse(readFileSync(join(dir, 'film.json'), 'utf8')), name, out: tmp, ...change };
  made.serve = { dir: resolve(dir, made.serve.dir) };
  const file = join(tmp, `${name}.json`);
  writeFileSync(file, JSON.stringify(made));
  if (!change?.keep) rmSync(join(tmp, name), { recursive: true, force: true });
  return file;
}
/** Frame numbers from the 16 squares along the top, and the color of the square at the bottom right. */
async function numbers(file) {
  const { out } = await run('ffmpeg', ['-v', 'error', '-i', file, '-vf', 'scale=64:40:flags=area:in_color_matrix=bt709,format=rgb24', '-f', 'rawvideo', '-']), size = 64 * 40 * 3;
  return Array.from({ length: out.length / size }, (_, f) => {
    let n = 0;
    for (let bit = 0; bit < 16; bit++) if (out[f * size + (1 * 64 + bit * 4 + 1) * 3] > 128) n |= 1 << bit;
    const c = f * size + (38 * 64 + 60) * 3;
    return { n, corner: [out[c], out[c + 1], out[c + 2]] };
  });
}
const isRed = ([r, g, b]) => r > 235 && g < 20 && b < 20;

test('WebGL page without any change: every frame in order, late texture in the first frame', async () => {
  const file = film('webgl', 't-webgl');
  assert.ok((await render(file, { workers })).ok);
  for (const id of ['S01-first', 'S02-second']) {
    const seen = await numbers(join(tmp, 't-webgl/scenes', id, `${id}.mp4`));
    assert.deepEqual(seen.map(s => s.n), Array.from({ length: 150 }, (_, i) => i));
    assert.ok(seen.every(s => isRed(s.corner)), `corner ${seen.find(s => !isRed(s.corner))?.corner}`);
  }
  assert.equal((await check(file)).missing, 0);   // it reports the number squares as jumps, and they are
});

test('WebGPU page with hooks: frames, sound, dissolve, end card, and a second join that changes nothing', async () => {
  const file = film('webgpu', 't-webgpu');
  assert.ok((await render(file, { workers })).ok);
  const seen = await numbers(join(tmp, 't-webgpu/scenes/S02-high/S02-high.mp4'));
  assert.deepEqual(seen.map(s => s.n), Array.from({ length: 150 }, (_, i) => i));
  assert.ok(seen.every(s => isRed(s.corner)));
  const { out } = await assemble(file), whole = await numbers(out);
  // Scene files start half a dissolve early: the film opens at frame 15 and the second scene has the picture to itself 15 frames after the cut.
  assert.equal(whole.length, 240);
  assert.deepEqual(whole.slice(35, 105).map(s => s.n), Array.from({ length: 70 }, (_, i) => i + 50));
  assert.deepEqual(whole.slice(135, 190).map(s => s.n), Array.from({ length: 55 }, (_, i) => i + 30));
  const info = JSON.parse(await text('ffprobe', ['-v', 'error', '-show_entries', 'stream=codec_name,duration', '-of', 'json', out]));
  assert.deepEqual(info.streams.map(s => [s.codec_name, Number(s.duration)]), [['hevc', 8], ['aac', 8]]);
  const piece = JSON.stringify(readFileSync(join(tmp, 't-webgpu/join/t-webgpu/S01-low.mp4.json'), 'utf8'));
  await assemble(file);
  assert.equal(JSON.stringify(readFileSync(join(tmp, 't-webgpu/join/t-webgpu/S01-low.mp4.json'), 'utf8')), piece);
});

test('a stopped render resumes, seeking or not, and motion blur and supersampling keep the order', async () => {
  for (const [name, example, change] of [['t-resume', 'webgl', { shots: [{ id: 'S01-long', seconds: 13 }], dissolveSeconds: 0 }], ['t-blur', 'webgpu', { shots: [{ id: 'S01-long', seconds: 7, data: { hue: 0, note: 200 } }], dissolveSeconds: 0, subframes: 2, shutter: 0.4, supersample: 2 }]]) {
    const file = film(example, name, change), stop = join(tmp, name, 'STOP'), list = join(tmp, name, 'scenes/S01-long/segments.jsonl');
    const watch = setInterval(() => { if (existsSync(list)) { clearInterval(watch); writeFileSync(stop, ''); } }, 5);
    const first = await render(file, { workers });
    clearInterval(watch);
    assert.equal(first.ok, false, 'it was not stopped in time');
    rmSync(stop);
    assert.ok((await render(file, { workers })).ok);
    const frames = change.shots[0].seconds * 30;
    assert.deepEqual((await numbers(join(tmp, name, 'scenes/S01-long/S01-long.mp4'))).map(s => s.n), Array.from({ length: frames }, (_, i) => i));
  }
});

test('three.js, both backends: two renders are identical', { skip: !existsSync(join(root, 'node_modules/three')) }, async () => {
  const results = await Promise.all(['S01', 'S02'].map(only => verify(film('three', `t-three-${only}`), { only, gpu: workers.split(':')[0], frames: 12 })));
  for (const r of results) assert.deepEqual([r.differ, r.sizeOk, r.distinct], [[], true, 12]);
});

test('a plain 2D canvas, and a page that never draws', async () => {
  const site = join(tmp, 'site'), ball = "const g=c.getContext('2d');(function f(t){g.fillStyle='#234';g.fillRect(0,0,640,360);g.fillStyle='#fc6';g.fillRect(200+100*Math.sin(t/900),100,80,80);requestAnimationFrame(f)})(performance.now())";
  mkdirSync(site, { recursive: true });
  for (const [name, code] of [['moving', ball], ['idle', "c.getContext('webgl2')"]]) writeFileSync(join(site, `${name}.html`), `<body style="margin:0"><canvas id="c" width="640" height="360" style="display:block"></canvas><script>${code}</script>`);
  const file = film('webgl', 't-2d', { serve: { dir: site }, shots: [{ id: 'moving', path: 'moving.html', seconds: 3 }, { id: 'idle', path: 'idle.html', seconds: 3 }] });
  const r = await verify(file, { only: 'moving', gpu: workers.split(':')[0], frames: 10 });
  assert.deepEqual([r.differ, r.sizeOk, r.distinct], [[], true, 10]);
  await assert.rejects(verify(file, { only: 'idle', gpu: workers.split(':')[0] }), /nothing was drawn/);
});
