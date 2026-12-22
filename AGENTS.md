# AGENTS.md

| Task | Read this |
| --- | --- |
| Make a video of a WebGPU or WebGL page in another project | This file, top to bottom |
| Connect the page: shots, camera, sound, what is still loading | [docs/integration.md](docs/integration.md) |
| Every key of `film.json` | [docs/film-file.md](docs/film-file.md) |
| Something looks wrong, hangs, is slow, or differs between renders | [docs/troubleshooting.md](docs/troubleshooting.md) |
| Working examples to copy | [examples/webgl](examples/webgl) (page unchanged), [examples/webgpu](examples/webgpu) (hooks, sound), [examples/three](examples/three) (three.js, both backends) |
| Change this repository | [Working on this repository](#working-on-this-repository) |

`gpu-video` opens a page in Chromium on a real graphics card, takes over its clock, draws it frame by frame, and writes H.265. It is not a screen recording: a frame may take a second to draw and the video is still smooth. Nothing runs in real time and no picture files are written.

## Make a video, step by step

Run these in the project whose page you are filming.

1. **Install.** Needs Node 20 or later, and `ffmpeg` and `ffprobe` on the PATH.
   ```
   npm install --save-dev github:DavidVeksler/webgpu-video-pipeline
   npx playwright install chromium
   npx gpu-video doctor
   ```
   `doctor` must show a working encoder and a real card.
2. **Write `film.json`** (`npx gpu-video init`). Point `serve.dir` at the *built* site. A dev server reloads the page when a source file changes, in the middle of a render.
3. **Connect the page.** A page that draws in `requestAnimationFrame` and takes its time from `performance.now()`, `Date` or the frame's timestamp needs no change. For more than one shot, add hooks where the page starts:
   ```js
   if (window.gpuVideo) window.gpuVideoHooks = {
     ready: assetsLoaded,                        // optional promise
     load(shot) { setUpScene(shot.data); },      // optional; may be async
     frame(t, { shot }) {                        // t: seconds from the start of the scene file
       placeCamera(shot.data, t / shot.fileSeconds);
       renderer.render(scene, camera);
     },
     pending: () => ({ chunks: chunksStillLoading })
   };
   else startNormally();
   ```
   Derive motion from `t`. Do not add up per-frame steps: a frame may be drawn more than once at the same `t`.
4. **`npx gpu-video doctor --film film.json`.** It draws the first shot twice on fresh pages. Go on only when it says the canvas size is right, the picture moves, and the two renders are identical.
5. **`npx gpu-video look`.** First, middle and last frame of every shot. Open the sheets it names (rows are listed in the output) and fix the framing here, where a change costs seconds.
6. **`npx gpu-video render --workers nvidia:1`**, in the background. Rerun it at any time: whole scenes are skipped, changed ones made again, interrupted ones resumed.
7. **`npx gpu-video check`.** Look at every jump sheet it names and at the contact sheets. Something passing close to the camera is also reported as a run of jumps; a fault is one isolated jump over many blocks. A repeated frame or two where a movement turns around is real stillness; every second frame is a fault.
8. **`npx gpu-video assemble`.** The film is `<out>/<name>/final/<name>.mp4`. It checks its own frame count and length.

**Revising a shot:** change it in `film.json`, then `render` and `assemble`. Only that scene and the pieces it touches are made again. If the *page* changed and the shot did not, name the shots: `render --only S03,S07 --restart`.

## What to know before a long render

- One scene is one file. Keep shots under a minute, so a revision stays cheap.
- Render time is about frames × ms a frame (printed for every shot) ÷ workers. Try `--workers nvidia:1`, then `nvidia:2`, on a few shots with `--frames 60`; more browsers on one card help only while the card is not full.
- Give a slow page `load` and set `"reusePage": true`: it loads once per worker, not once per shot.
- Two cards draw slightly different pixels. Put shots that must match on one card.
- To stop: create a file named `STOP` in `<out>/<name>/`. Delete it and rerun to go on.
- Judge the result by its frames, not by the exit code. No check here can tell that a scene is badly lit or that a texture is wrong.

## Working on this repository

| Part | File |
| --- | --- |
| Virtual clock, work in flight, readback, motion blur (runs in the page; plain script, no imports) | `page/inject.js` |
| Camera path at constant speed, for pages | `page/camera-path.js` |
| Cards, browser, refusal of software rendering | `src/gpu.mjs` |
| Shots, workers, retries, resume, look, verify | `src/render.mjs` |
| Frame receiver (127.0.0.1, keyed) / segmented encoder | `src/receiver.mjs`, `src/scene-file.mjs` |
| Jumps, black and repeated frames, contact sheets | `src/check.mjs` |
| Dissolves, end card / sound | `src/assemble.mjs`, `src/mix.mjs` |

`npm run test:unit` needs ffmpeg only and runs in CI. `npm test` also renders the examples on a real card (about a minute) and reads every frame's number back out of the videos: run it before pushing. `GPU_VIDEO_TEST_WORKERS=nvidia:1` picks the card.
