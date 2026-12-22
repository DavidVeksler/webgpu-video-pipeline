// Joins the scenes into the film: dissolves, sound, an optional end card. One piece is made per scene (the dissolve into it, then its body) and the pieces
// are joined without encoding again, so a revised scene costs two pieces and not the whole film.
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { choose, readFilm } from './film.mjs';
import { chooseEncoder, countFrames, encoderArgs, pool, run, text } from './media.mjs';
import { mix } from './mix.mjs';

const time = file => (existsSync(file) ? statSync(file).mtimeMs : 0);
/** The end card as a transparent picture: `image`, or `text` lines (the last one largest) near the bottom. */
async function endCard(film, card, file) {
  if (card.image) return film.at(card.image);
  const { chromium } = await import('playwright'), browser = await chromium.launch({ channel: 'chromium' });
  try {
    const page = await browser.newPage({ viewport: { width: film.width, height: film.height } }), unit = film.height / 1080;
    const escape = s => s.replace(/[&<>]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]));
    await page.setContent(`<body style="margin:0;height:100vh;display:flex;flex-direction:column;justify-content:flex-end;align-items:center;padding-bottom:${70 * unit}px;box-sizing:border-box;color:#fff;font-family:${escape(card.font ?? 'system-ui, sans-serif')};text-shadow:0 0 ${12 * unit}px #000">
      ${[card.text].flat().map((line, i, all) => `<div style="font-size:${(i === all.length - 1 ? 46 : 22) * unit}px;margin-top:${10 * unit}px">${escape(line)}</div>`).join('')}</body>`);
    await page.screenshot({ path: file, omitBackground: true });
  } finally { await browser.close(); }
  return file;
}

export async function assemble(file, { only, name, soundOnly = false } = {}) {
  const film = readFilm(file), shots = choose(film, only), { fps, half } = film, over = 2 * half;
  name ??= film.name;
  const work = join(film.dir, 'join', name), out = join(film.dir, 'final', `${name}.mp4`);
  mkdirSync(work, { recursive: true }); mkdirSync(join(film.dir, 'final'), { recursive: true });
  let start = 0;
  const scenes = shots.map(shot => {
    const dir = join(film.dir, 'scenes', shot.id), own = join(dir, 'audio.wav'), seconds = Math.round(shot.seconds * fps) / fps, at = start;
    start += seconds;
    return { id: shot.id, seconds, start: at, frames: film.frames(shot), silent: shot.silent, video: join(dir, `${shot.id}.mp4`), whole: existsSync(join(dir, 'complete.json')), file: shot.audio ? film.at(shot.audio) : existsSync(own) ? own : null };
  });
  const missing = scenes.filter(s => !s.whole || !existsSync(s.video));
  if (missing.length) throw new Error(`not rendered: ${missing.map(s => s.id).join(', ')}`);
  for (const s of scenes) if (s.file && !existsSync(s.file)) throw new Error(`${s.id}: no such sound: ${s.file}`);

  const hasSound = !!film.sound?.music || scenes.some(s => s.file);
  if (hasSound) {
    const report = await mix({ out: work, seconds: start, dissolve: over / fps, scenes, sound: film.sound, at: film.at });
    console.log(`sound: ${report.mix.lufs} LUFS, peak ${report.mix.peak} dB; music ${JSON.stringify(report.music)}`);
    for (const p of report.problems) console.log(`sound: PROBLEM ${p}`);
  }
  if (soundOnly) return { out: join(work, 'mix.wav') };

  const encoder = await chooseEncoder(film.encoder), encode = [...encoderArgs(encoder, film.filmQuality, fps), '-video_track_timescale', String(fps * 512)], card = film.endCard;
  const cardFile = card && await endCard(film, card, join(work, 'end-card.png')), pieces = scenes.map(s => join(work, `${s.id}.mp4`));
  let made = 0;
  await pool(scenes, 2, async (s, i) => {
    const prev = scenes[i - 1], last = i === scenes.length - 1, from = prev ? over : half, to = s.frames - (last ? half : over), count = to - from + (prev ? over : 0);
    const key = JSON.stringify([s.frames, time(s.video), prev && [prev.id, prev.frames, time(prev.video)], last, last && card, over, encode]), keyFile = `${pieces[i]}.json`;
    if (existsSync(pieces[i]) && existsSync(keyFile) && readFileSync(keyFile, 'utf8') === key) return;
    for (const x of prev ? [s, prev] : [s]) { const have = await countFrames(x.video); if (have !== x.frames) throw new Error(`${x.id}: ${have} frames, not ${x.frames}. Render it again.`); }
    const reset = `settb=1/${fps},setpts=N,fps=${fps}`, graph = [], inputs = ['-i', s.video], cardIn = prev && over ? 2 : 1;
    if (prev && over) {
      inputs.push('-ss', String((prev.frames - over) / fps), '-i', prev.video);
      graph.push('[0:v]split[h][b]', `[h]trim=end_frame=${over},${reset}[in]`, `[1:v]trim=end_frame=${over},${reset}[gone]`, `[gone][in]xfade=transition=fade:duration=${over / fps}:offset=0,${reset}[x]`,
        `[b]trim=start_frame=${from}:end_frame=${to},${reset}[body]`, '[x][body]concat=n=2:v=1[v]');
    } else graph.push(`[0:v]trim=start_frame=${from}:end_frame=${to},${reset}${prev ? '' : ',fade=t=in:d=1'}[v]`);
    let end = '[v]';
    if (last) {
      const seconds = count / fps;
      if (card) { inputs.push('-loop', '1', '-framerate', String(fps), '-i', cardFile); graph.push(`[${cardIn}:v]format=rgba,fade=t=in:st=${Math.max(0, seconds - (card.seconds ?? 6))}:d=1:alpha=1[t]`, `[v][t]overlay=format=yuv420p10:shortest=1,fade=t=out:st=${seconds - 1.5}:d=1.5[e]`); }
      else graph.push(`[v]fade=t=out:st=${seconds - 1.5}:d=1.5[e]`);
      end = '[e]';
    }
    await run('ffmpeg', ['-v', 'error', '-nostdin', '-y', ...inputs, '-filter_complex', graph.join(';'), '-map', end, '-frames:v', String(count), ...encode, pieces[i]]);
    const have = await countFrames(pieces[i]);
    if (have !== count) throw new Error(`${s.id}: the piece has ${have} frames, not ${count}`);
    writeFileSync(keyFile, key);
    if (++made % 10 === 0) console.log(`assemble: ${made} pieces made`);
  });
  writeFileSync(join(work, 'pieces.txt'), pieces.map(p => `file '${p.replaceAll('\\', '/').replaceAll("'", "'\\''")}'`).join('\n'));
  const draft = join(work, 'film.mp4');
  await run('ffmpeg', ['-v', 'error', '-nostdin', '-y', '-f', 'concat', '-safe', '0', '-i', join(work, 'pieces.txt'), ...(hasSound ? ['-i', join(work, 'mix.wav'), '-map', '0:v', '-map', '1:a', '-c:a', 'aac', '-b:a', '320k'] : []), '-c:v', 'copy', '-tag:v', 'hvc1', '-movflags', '+faststart', draft]);
  const info = JSON.parse(await text('ffprobe', ['-v', 'error', '-show_entries', 'stream=codec_type,nb_frames,duration:format=duration,size', '-of', 'json', draft])), video = info.streams.find(s => s.codec_type === 'video'), audio = info.streams.find(s => s.codec_type === 'audio'), want = Math.round(start * fps);
  if (Number(video.nb_frames) !== want || Math.abs(video.duration - start) > 0.05 || (hasSound && Math.abs(audio.duration - start) > 0.1)) throw new Error(`the film has ${video.nb_frames} frames, ${video.duration} s of picture and ${audio?.duration} s of sound; expected ${want} frames, ${start} s`);
  rmSync(out, { force: true }); renameSync(draft, out);
  console.log(`film: ${out}, ${scenes.length} scenes, ${start.toFixed(1)} s, ${(info.format.size / 1e6).toFixed(1)} MB${made ? '' : ' (no picture changed)'}`);
  return { out, scenes: scenes.map(s => ({ id: s.id, start: s.start })) };
}
