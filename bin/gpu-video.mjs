#!/usr/bin/env node
import { existsSync, writeFileSync } from 'node:fs';

const [command, ...argv] = process.argv.slice(2), KNOWN = new Set(['film', 'only', 'workers', 'restart', 'size', 'frames', 'gpu', 'name', 'sound-only', 'look', 'allow-software']), BARE = new Set(['restart', 'sound-only', 'look', 'allow-software']);
const HELP = `gpu-video: render WebGPU and WebGL pages to video. Every command takes --film <film.json> (default ./film.json).

  init                     write a film.json to start from
  doctor                   check ffmpeg, encoders, cards and the browser; with a film: open its first shot twice and compare the frames
  look                     first, middle and last frame of every shot as contact sheets; minutes instead of hours
  render                   every shot into its own H.265 file; finished shots are skipped, changed ones made again, interrupted ones resumed
  check                    jumps, black frames and repeated frames in the scenes; contact sheets
  assemble                 dissolves, sound, end card: the film

  --only A,B               these shots (an id, or its part before a "-")
  --workers amd:2,nvidia:1 browsers per card (Windows); auto:2 anywhere (default auto:1)
  --gpu nvidia             the card for doctor
  --restart                render whole shots again (when the page changed; a changed shot in the film file is noticed by itself)
  --size 1280x720  --frames 60        a test render into the same scenes folder
  --name cut2  --sound-only           assemble: another file name; the mix alone
  --allow-software         accept drawing on the CPU
  Stop a render: create a file named STOP in the film's output folder. It stops after the current batch and resumes when the file is gone.`;
const options = {};
for (let i = 0; i < argv.length; i++) {
  const name = argv[i].replace(/^--/, '');
  if (!argv[i].startsWith('--') || !KNOWN.has(name)) fail(`unknown argument ${argv[i]}\n\n${HELP}`);
  options[name] = BARE.has(name) ? true : argv[++i] ?? fail(`--${name} needs a value`);
}
function fail(message) { console.error(message); process.exit(2); }
const film = options.film ?? 'film.json', shared = { only: options.only, allowSoftware: options['allow-software'] };

async function doctor() {
  const { run, workingEncoders } = await import('../src/media.mjs'), { listGpus, openBrowser } = await import('../src/gpu.mjs');
  let ok = true;
  const say = (good, line) => { if (!good) ok = false; console.log(`${good ? 'ok  ' : 'FAIL'} ${line}`); };
  for (const tool of ['ffmpeg', 'ffprobe']) await run(tool, ['-version']).then(r => say(true, r.out.toString().split('\n')[0].slice(0, 60)), () => say(false, `${tool} is not on the PATH`));
  const encoders = await workingEncoders();
  say(encoders.length > 0, `H.265 encoders that work: ${encoders.join(', ') || 'none'}`);
  for (const [i, g] of listGpus().entries()) console.log(`     card ${i}: ${g.name}, ${g.vramGB} GB (${g.vendor})`);
  if (!existsSync(film)) {
    if (options.film) return say(false, `no film file ${film}`), false;
    try { const b = await openBrowser({ gpu: options.gpu, width: 640, height: 360, ...shared }); say(true, `browser: ${b.renderer.webgl}; WebGPU: ${b.renderer.webgpu ?? 'none'}`); await b.close(); } catch (e) { say(false, `browser: ${e.message.split('\n')[0]}`); }
    return ok;
  }
  const { verify } = await import('../src/render.mjs');
  try {
    const r = await verify(film, { ...shared, gpu: options.gpu });
    console.log(`     ${r.shot} on ${r.renderer.webgl}; WebGPU: ${r.renderer.webgpu ?? 'none'}\n     page: ${JSON.stringify(r.page)}`);
    say(r.sizeOk, `canvas ${r.size.join('x')}, film ${r.wanted.join('x')}${r.sizeOk ? '' : ': size the canvas from innerWidth, innerHeight and devicePixelRatio'}`);
    say(!r.differ.length, r.differ.length ? `two renders differ in frames ${r.differ.slice(0, 10).join(', ')} of ${r.frames}: see "Not the same twice" in docs/troubleshooting.md` : `two renders of ${r.frames} frames are identical`);
    say(r.distinct > 1, r.distinct > 1 ? `the picture moves (${r.distinct} different frames); ${r.frameMs} ms a frame` : 'all frames are the same: the page does not follow the clock');
  } catch (e) { say(false, e.message.split('\n')[0]); }
  return ok;
}

try {
  let ok = true;
  if (command === 'init') {
    if (existsSync(film)) fail(`${film} exists`);
    writeFileSync(film, `${JSON.stringify({ name: 'my-film', serve: { dir: 'dist' }, width: 1920, height: 1080, fps: 30, dissolveSeconds: 1, shots: [{ id: 'S01-opening', seconds: 5, silent: true }, { id: 'S02-next', seconds: 5, silent: true }] }, null, 2)}\n`);
    console.log(`${film} written. Next: gpu-video doctor --film ${film}`);
  } else if (command === 'doctor') ok = await doctor();
  else if (command === 'look' || command === 'render') {
    const { render } = await import('../src/render.mjs');
    const r = await render(film, { ...shared, workers: options.workers, restart: options.restart, size: options.size, frames: options.frames && Number(options.frames), look: command === 'look' });
    ok = r.ok;
    if (command === 'look') await (await import('../src/check.mjs')).sheet(film, { only: options.only, look: true });
  } else if (command === 'check') {
    const { check, sheet } = await import('../src/check.mjs');
    ok = !(await check(film, shared)).missing;                 // jumps are for the eye to judge, not a failure
    await sheet(film, shared);
  } else if (command === 'assemble') await (await import('../src/assemble.mjs')).assemble(film, { ...shared, name: options.name, soundOnly: options['sound-only'] });
  else { console.log(HELP); ok = !command || command === 'help' || command === '--help'; }
  process.exitCode = ok ? 0 : 1;
} catch (error) { console.error(`gpu-video: ${error.message}`); process.exitCode = 1; }
