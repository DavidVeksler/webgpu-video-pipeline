// The film's sound: the scenes' own sound joined with equal-power dissolves, and a music bed under it, brought to one loudness.
import { existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { run } from './media.mjs';

const RATE = 48000;                               // all sound here is 48 kHz stereo, interleaved 32-bit float
const gain = db => 10 ** (db / 20);
async function read(file) {
  const { out } = await run('ffmpeg', ['-v', 'error', '-i', file, '-f', 'f32le', '-ac', '2', '-ar', String(RATE), '-']);
  return new Float32Array(out.buffer.slice(out.byteOffset, out.byteOffset + (out.length - out.length % 8)));
}
const write = (file, audio, filter) => run('ffmpeg', ['-v', 'error', '-y', '-f', 'f32le', '-ar', String(RATE), '-ac', '2', '-i', 'pipe:0', ...(filter ? ['-af', filter] : []), '-ar', String(RATE), '-c:a', 'pcm_s24le', '-rf64', 'auto', file],
  { input: Buffer.from(audio.buffer, audio.byteOffset, audio.byteLength) });
export async function loudness(file) {
  const { err } = await run('ffmpeg', ['-hide_banner', '-nostats', '-i', file, '-vn', '-af', 'ebur128=peak=true:framelog=quiet', '-f', 'null', '-']), tail = err.slice(err.lastIndexOf('Summary:'));
  return { lufs: Number(/I:\s+(-?[\d.]+)/.exec(tail)?.[1] ?? -Infinity), peak: Number(/Peak:\s+(-?[\d.]+)/.exec(tail)?.[1] ?? -Infinity) };
}
const rms = (a, from = 0, to = a.length / 2) => { let s = 0; for (let i = from * 2; i < to * 2; i++) s += a[i] * a[i]; return Math.sqrt(s / Math.max(1, (to - from) * 2)); };
/** Fades `n` samples in at the start or out at the end, equal power. */
function fade(a, n, out = false) {
  const total = a.length / 2;
  n = Math.min(n, total);
  for (let i = 0; i < n; i++) { const g = Math.sin(i / n * Math.PI / 2), at = (out ? total - 1 - i : i) * 2; a[at] *= g; a[at + 1] *= g; }
}
function add(bus, a, at, g = 1) { for (let i = Math.max(0, -at * 2), end = Math.min(a.length, bus.length - at * 2); i < end; i++) bus[at * 2 + i] += a[i] * g; }
const levels = (a, step) => Array.from({ length: Math.floor(a.length / 2 / step) }, (_, i) => rms(a, i * step, (i + 1) * step));
const middle = values => [...values].sort((x, y) => x - y)[values.length >> 1] ?? 0;
/** A track without the near silence at its ends: half seconds more than 14 dB under its usual level. */
function sounding(a) {
  const n = RATE / 2, level = levels(a, n), usual = middle(level), first = level.findIndex(v => v > usual / 5), last = level.findLastIndex(v => v > usual / 5);
  return first < 0 ? a : a.subarray(first * n * 2, (last + 1) * n * 2);
}

/** scenes: [{ id, file or null, silent, start, seconds }] in film time. sound: the film file's "sound". Writes mix.wav, stems and mix.json into `out`; returns its report. */
export async function mix({ out, seconds, dissolve, scenes, sound = {}, at = p => p }) {
  const total = Math.round(seconds * RATE), half = Math.round(dissolve / 2 * RATE), scape = new Float32Array(total * 2), music = new Float32Array(total * 2), problems = [], sceneDb = {}, played = [];
  for (const scene of scenes) {
    if (!scene.file) { if (!scene.silent) problems.push(`${scene.id}: no sound (put "silent": true on a shot that is meant to have none)`); continue; }
    const want = Math.round((scene.seconds + dissolve) * RATE), all = await read(scene.file), a = all.slice(0, want * 2), have = a.length / 2;
    if (have < want - RATE / 100) problems.push(`${scene.id}: ${(have / RATE).toFixed(2)} s of sound, ${(want / RATE).toFixed(2)} needed`);
    const level = rms(a);
    sceneDb[scene.id] = level ? Math.round(200 * Math.log10(level)) / 10 : null;
    if (!level && !scene.silent) problems.push(`${scene.id}: silent`);
    fade(a, 2 * half); fade(a, 2 * half, true);
    add(scape, a, Math.round(scene.start * RATE) - half, gain(sound.sceneGainDb ?? 0));
  }
  const m = sound.music;
  if (m) {
    const cross = Math.round((m.crossfadeSeconds ?? 4) * RATE);
    let from = Math.round((m.startSeconds ?? 0) * RATE), tracks = [];
    for (const name of m.tracks) {
      const file = at(name);
      if (!existsSync(file)) throw new Error(`no such track: ${file}`);
      const a = await read(file), g = gain((m.lufs ?? -20) - (await loudness(file)).lufs);
      for (let i = 0; i < a.length; i++) a[i] *= g;
      tracks.push({ name, a: m.fill ? sounding(a) : a });
    }
    if (m.fill) {                                 // every track gives up the same share of its end, so the last one closes with the film
      const whole = tracks.reduce((n, t) => n + t.a.length / 2, 0), spare = whole - cross * (tracks.length - 1) - (total - from);
      if (spare < 0) problems.push(`the music is ${Math.round(-spare / RATE)} s too short for the film`);
      else tracks = tracks.map(t => ({ ...t, a: t.a.subarray(0, 2 * Math.ceil(t.a.length / 2 * (1 - spare / whole))) }));
    }
    for (const { name, a: track } of tracks) {
      const a = track.slice(0, Math.max(0, total - from) * 2);
      if (a.length / 2 <= 2 * cross) { problems.push(`${name}: no room left in the film, the music ends here`); break; }
      if (played.length || !m.fill) fade(a, cross);
      fade(a, cross, true);
      add(music, a, from);
      played.push([name, from / RATE, (from + a.length / 2) / RATE].map(v => (typeof v === 'number' ? Math.round(v * 10) / 10 : v)));
      from += a.length / 2 - cross;
    }
    const level = levels(music, RATE), usual = middle(level);
    let gap = 0;
    [...level.map(v => v < usual / 10), false].forEach((low, s) => { if (!low && gap > 5) problems.push(`no music from ${s - gap} to ${s} s`); gap = low ? gap + 1 : 0; });
  }
  const ends = Math.min(2 * RATE, total >> 2);
  for (const bus of [scape, music]) { fade(bus, ends); fade(bus, ends, true); }
  await write(join(out, 'scenes.wav'), scape);
  if (m) await write(join(out, 'music.wav'), music);
  for (let i = 0; i < scape.length; i++) scape[i] += music[i];
  const mixed = join(out, 'mix.wav'), target = sound.lufs ?? -18;
  await write(mixed, scape);
  const raw = (await loudness(mixed)).lufs, up = Number.isFinite(raw) && raw > -70 ? target - raw : 0;
  if (raw <= -70 || !Number.isFinite(raw)) problems.push('the whole film is silent');
  await write(mixed, scape, `volume=${up.toFixed(2)}dB,aresample=192000,alimiter=limit=0.84:level=false:attack=5:release=100`);   // limited at 192 kHz: true peaks stay under -1 dB
  const report = { seconds: total / RATE, gainDb: Math.round(up * 100) / 100, mix: await loudness(mixed), music: played, sceneDb, problems };
  writeFileSync(join(out, 'mix.json'), JSON.stringify(report, null, 1));
  return report;
}
