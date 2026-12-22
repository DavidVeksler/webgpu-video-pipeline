// No browser and no graphics card needed (ffmpeg is).
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { cameraPath } from '../page/camera-path.js';
import { inspect } from '../src/check.mjs';
import { readFilm } from '../src/film.mjs';
import { run, text } from '../src/media.mjs';
import { mix } from '../src/mix.mjs';
import { SceneFile } from '../src/scene-file.mjs';

const dir = mkdtempSync(join(tmpdir(), 'gpu-video-'));
after(() => rmSync(dir, { recursive: true, force: true }));

test('a camera path has constant speed and meets its ends', () => {
  const path = cameraPath([{ position: [0, 0, 0], target: [0, 0, 1], fov: 40 }, { position: [1, 0, 0], target: [0, 0, 1], fov: 50 }, { position: [9, 4, 0], target: [0, 0, 1], fov: 60 }]);
  const points = Array.from({ length: 101 }, (_, i) => path.at(i / 100).position), steps = points.slice(1).map((p, i) => Math.hypot(...p.map((v, k) => v - points[i][k])));
  assert.deepEqual(path.at(0).position, [0, 0, 0]);
  path.at(1).position.forEach((v, i) => assert.ok(Math.abs(v - [9, 4, 0][i]) < 1e-6));
  assert.ok(Math.max(...steps) / Math.min(...steps) < 1.03, `speed varies ${Math.min(...steps)} to ${Math.max(...steps)}`);
  assert.equal(cameraPath([{ position: [1, 1, 1], target: [0, 0, 0] }, { position: [1, 1, 1], target: [2, 0, 0] }]).at(0.5).position[0], 1);
});

test('a film file with mistakes names all of them', () => {
  const file = join(dir, 'bad.json');
  writeFileSync(file, JSON.stringify({ name: 'x', serve: { dir: '.' }, widht: 3, width: 641, shots: [{ id: 'a', seconds: 2, hue: 1 }, { id: 'a', seconds: 2 }] }));
  assert.throws(() => readFilm(file), e => ['widht', 'width must', 'twice', '"hue"'].every(x => e.message.includes(x)));
});

test('a scene file resumes at its last whole segment, and starts again when the shot changed', async () => {
  const meta = { width: 64, height: 64, fps: 10, frames: 120, encoder: 'x265', shot: { a: 1 } }, form = { width: 64, height: 64, format: 'rgba', flip: false }, picture = n => Buffer.alloc(64 * 64 * 4, n);
  const first = new SceneFile('s', join(dir, 's'), meta);
  for (let n = 0; n < 70; n++) await first.push(n, picture(n), form);
  assert.equal(await first.end(), 50);
  const second = new SceneFile('s', join(dir, 's'), meta);
  assert.equal(second.resumeFrom, 50);
  await assert.rejects(new SceneFile('t', join(dir, 't'), meta).push(30, picture(0), form), /out of order/);
  // Uploads overlap, so frames come a few out of order.
  for (let n = 50; n < 120; n += 5) await Promise.all([3, 1, 0, 4, 2].map(k => second.push(n + k, picture(n + k), form)));
  assert.equal(await second.end(), 120);
  assert.ok(new SceneFile('s', join(dir, 's'), meta).whole);
  const { out } = await run('ffmpeg', ['-v', 'error', '-i', second.final, '-vf', 'scale=1:1,format=gray', '-f', 'rawvideo', '-']);
  assert.equal(out.length, 120);
  for (let n = 1; n < 120; n++) assert.ok(out[n] >= out[n - 1] && Math.abs(out[n] - n) < 3, `frame ${n} is ${out[n]}`);
  assert.equal(new SceneFile('s', join(dir, 's'), { ...meta, shot: { a: 2 } }).resumeFrom, 0);
});

test('check finds a wrong frame, a black frame and repeated frames, and passes a clean scene', async () => {
  const source = 'gradients=s=640x360:r=30:d=3:speed=0.02:seed=3:nb_colors=3:c0=white:c1=red:c2=blue', make = (name, graph) => run('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', source, '-filter_complex', graph, '-c:v', 'libx264', '-qp', '10', join(dir, name)]).then(() => inspect(join(dir, name)));
  const [clean, wrong, black, repeat, halfRate] = await Promise.all([make('clean.mp4', 'null'), make('wrong.mp4', "negate=enable='eq(n,40)'"), make('black.mp4', "drawbox=t=fill:c=black:enable='eq(n,40)'"),
    make('repeat.mp4', "select='not(eq(n,40))',setpts=N/30/TB,loop=1:1:39,setpts=N/30/TB"), make('half.mp4', 'fps=15,fps=30')]);
  assert.deepEqual([clean.jumps.length, clean.black.length, clean.repeats.length], [0, 0, 0]);
  assert.ok(wrong.jumps.some(j => j.frame === 40 || j.frame === 41));
  assert.deepEqual(black.black, [40]);
  assert.deepEqual(repeat.repeats, [39]);
  assert.ok(halfRate.repeats.length > 40, `${halfRate.repeats.length} of 45 found`);   // a page that moves only every second frame
});

test('the mix has the film length, the wanted loudness, and names what is missing', async () => {
  const tone = (name, hz, seconds) => run('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', `sine=f=${hz}:r=48000:d=${seconds}`, join(dir, name)]).then(() => join(dir, name));
  const [a, b, m, n] = await Promise.all([tone('a.wav', 300, 11), tone('b.wav', 500, 11), tone('m.wav', 200, 14), tone('n.wav', 250, 14)]), out = join(dir, 'mix');
  mkdirSync(out);
  const scenes = [{ id: 'A', file: a, start: 0, seconds: 10 }, { id: 'B', file: null, start: 10, seconds: 3 }, { id: 'C', file: b, start: 13, seconds: 10 }];
  const r = await mix({ out, seconds: 23, dissolve: 1, scenes, sound: { lufs: -18, music: { tracks: [m, n], crossfadeSeconds: 2, fill: true } } });
  assert.ok(Math.abs(r.mix.lufs + 18) < 0.6 && r.mix.peak <= -1, JSON.stringify(r.mix));
  assert.equal(r.problems.length, 1);
  assert.match(r.problems[0], /^B: no sound/);
  assert.ok(Math.abs(r.music.at(-1)[2] - 23) < 0.1, JSON.stringify(r.music));
  assert.ok(Math.abs(Number(await text('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', join(out, 'mix.wav')])) - 23) < 0.01);
});
