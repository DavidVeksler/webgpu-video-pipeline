// Looks for faults in finished scenes: sudden jumps (a wrong frame, detail popping in), repeated frames, black frames. And contact sheets for the eye.
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { choose, readFilm } from './film.mjs';
import { countFrames, pool, run } from './media.mjs';

const W = 320, H = 180, BX = 16, BY = 9;           // compared in 16 x 9 blocks, so a pop in one part of the picture counts
/** Mean change of every block from each frame to the next, and every frame's mean brightness. */
function changes(file) {
  return new Promise((done, reject) => {
    const child = spawn('ffmpeg', ['-v', 'error', '-hwaccel', 'auto', '-i', file, '-vf', `scale=${W}:${H}:flags=area,format=gray`, '-f', 'rawvideo', '-'], { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    const size = W * H, frame = Buffer.alloc(size), steps = [], means = [];
    let filled = 0, last = null, err = '';
    child.stderr.on('data', c => { err += c; });
    child.stdout.on('data', chunk => {
      for (let at = 0; at < chunk.length;) {
        const n = Math.min(size - filled, chunk.length - at);
        chunk.copy(frame, filled, at, at + n); filled += n; at += n;
        if (filled < size) break;
        filled = 0;
        let sum = 0;
        for (let i = 0; i < size; i++) sum += frame[i];
        means.push(sum / size);
        if (last) {
          const blocks = new Float32Array(BX * BY);
          for (let y = 0; y < H; y++) for (let x = 0, i = y * W, row = Math.floor(y / (H / BY)) * BX; x < W; x++, i++) blocks[row + Math.floor(x / (W / BX))] += Math.abs(frame[i] - last[i]);
          steps.push(blocks.map(v => v / (size / (BX * BY))));
        }
        last = Buffer.from(frame);
      }
    });
    child.on('error', reject);
    child.on('close', code => (code === 0 ? done({ steps, means }) : reject(new Error(err.trim().slice(-400)))));
  });
}
const median = values => { const s = [...values].sort((a, b) => a - b), m = s.length >> 1; return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; };

export async function inspect(file) {
  const { steps, means } = await changes(file), jumps = [];
  for (let i = 0; i < steps.length; i++) {
    const near = [...steps.slice(Math.max(0, i - 8), i), ...steps.slice(i + 1, i + 9)];
    if (!near.length) continue;
    const excess = Array.from(steps[i], (v, b) => v - median(near.map(s => s[b])) * 2), worst = [...excess].sort((a, b) => b - a).slice(0, 4);
    const score = (worst[0] + worst[1] + worst[2] + worst[3]) / 4;
    if (score > 5) jumps.push({ frame: i + 1, score: Math.round(score * 10) / 10, blocks: excess.filter(v => v > 5).length });
  }
  const moving = steps.map(s => s.reduce((a, b) => a + b, 0) / s.length), typical = moving.length ? [...moving].sort((a, b) => a - b)[Math.floor(moving.length * 0.75)] : 0;   // the upper quarter: half the frames may be repeats
  return { frames: means.length, jumps, black: means.flatMap((m, i) => (m < 17 ? [i] : [])), repeats: typical > 0.05 ? moving.flatMap((m, i) => { const near = Math.max(moving[i - 1] ?? 0, moving[i + 1] ?? 0) && [...moving.slice(Math.max(0, i - 4), i), ...moving.slice(i + 1, i + 5)].sort((a, b) => b - a)[2] || 0; return near > 0.05 && m < near * 0.12 ? [i + 1] : []; }) : [], still: typical <= 0.05 };
}

const some = (list, n = 6) => `${list.slice(0, n).join(', ')}${list.length > n ? ` and ${list.length - n} more` : ''}`;
export async function check(file, { only } = {}) {
  const film = readFilm(file), shots = choose(film, only), dir = join(film.dir, 'scenes'), out = join(film.dir, 'check');
  mkdirSync(out, { recursive: true });
  let faults = 0, missing = 0;
  await pool(shots, 3, async shot => {
    const video = join(dir, shot.id, `${shot.id}.mp4`);
    if (!existsSync(video)) { missing++; console.log(`${shot.id}: not rendered`); return; }
    const r = await inspect(video), said = [], want = film.frames(shot);
    if (r.frames !== want) said.push(`${r.frames} frames, not ${want}`);
    if (r.black.length) said.push(`${r.black.length} black frames (${some(r.black)})`);
    if (r.still) said.push('hardly anything moves'); else if (r.repeats.length) said.push(`${r.repeats.length} frames repeat the one before (${some(r.repeats)})`);
    if (r.jumps.length) {
      said.push(`jumps at ${some(r.jumps.map(j => `frame ${j.frame} (${j.score}, ${j.blocks} of ${BX * BY} blocks)`))}`);
      const worst = [...r.jumps].sort((a, b) => b.score - a.score).slice(0, 3), sheet = join(out, `${shot.id}-jumps.jpg`), graph = [];
      worst.forEach((j, i) => graph.push(`[0:v]trim=start_frame=${j.frame - 1}:end_frame=${j.frame + 1},setpts=N/30/TB,scale=640:-2,tile=2x1[r${i}]`));
      graph.push(worst.length > 1 ? `${worst.map((_, i) => `[r${i}]`).join('')}vstack=${worst.length}[v]` : '[r0]copy[v]');
      await run('ffmpeg', ['-v', 'error', '-y', '-i', video, '-filter_complex', graph.join(';'), '-map', '[v]', '-frames:v', '1', '-q:v', '3', '-update', '1', sheet]);
      said.push(`see ${sheet} (each row: before, after)`);
    }
    if (said.length) faults++;
    console.log(`${shot.id}: ${said.join('; ') || 'ok'}`);
  });
  console.log(`check: ${shots.length - missing} scenes, ${faults} to look at, ${missing} not rendered`);
  return { faults, missing };
}

/** Contact sheets: one row a shot, its first, middle and last frame. `look`: from the stills of the look pass. */
export async function sheet(file, { only, look = false } = {}) {
  const film = readFilm(file), out = join(film.dir, 'sheets'), made = [];
  mkdirSync(out, { recursive: true });
  const source = s => (look ? 'abc'.split('').map(k => join(film.dir, 'look', `${s.id}-${k}.png`)) : [join(film.dir, 'scenes', s.id, `${s.id}.mp4`)]);
  const shots = choose(film, only).filter(s => source(s).every(f => existsSync(f)));
  for (let k = 0; k < shots.length; k += 6) {
    const group = shots.slice(k, k + 6), inputs = [], graph = [];
    for (const [g, shot] of group.entries()) {
      const files = source(shot), frames = look ? 1 : await countFrames(files[0]);
      [0, 0.5, 1].forEach((x, n) => {
        // Just inside the dissolves: what the film shows.
        if (look) inputs.push('-i', files[n]); else inputs.push('-ss', String(Math.max(0, film.half + x * (frames - 2 * film.half - 2)) / film.fps), '-i', files[0]);
        graph.push(`[${g * 3 + n}:v]trim=end_frame=1,setpts=0,scale=640:-2,format=yuv420p[c${g * 3 + n}]`);
      });
      graph.push(`[c${g * 3}][c${g * 3 + 1}][c${g * 3 + 2}]hstack=3[r${g}]`);
    }
    graph.push(group.length > 1 ? `${group.map((_, g) => `[r${g}]`).join('')}vstack=${group.length}[v]` : '[r0]copy[v]');
    const name = join(out, `${look ? 'look' : 'scenes'}-${String(k / 6 + 1).padStart(2, '0')}.jpg`);
    await run('ffmpeg', ['-v', 'error', '-y', ...inputs, '-filter_complex', graph.join(';'), '-map', '[v]', '-frames:v', '1', '-q:v', '3', '-update', '1', name]);
    console.log(`${name}: rows ${group.map(s => s.id).join(', ')}`);
    made.push(name);
  }
  return made;
}
