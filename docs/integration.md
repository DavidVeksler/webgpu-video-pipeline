# Connecting a page

`page/inject.js` runs before the page's own code. `window.gpuVideo` exists only during a render, so the page can test for it.

## What is taken over

| In the page | During a render |
| --- | --- |
| `performance.now()`, `Date`, the `requestAnimationFrame` timestamp | Virtual time. It stands still while the page loads, is 1000 ms at frame 0 of a shot, and moves by exactly one frame |
| `requestAnimationFrame` | Runs when the renderer draws |
| `Math.random()` | Seeded by the shot's `seed` and id |
| `setTimeout`, `setInterval` | Real, so loaders work. `"virtualTimers": true` puts delays of 5 ms or more on virtual time |
| `fetch`, `XMLHttpRequest`, images, `createImageBitmap`, fonts, async pipelines | Counted. A frame is kept only when none is in flight and it linked no new shader program |
| WebGPU canvas `configure` | `COPY_SRC` is added, so the frame can be read |
| CSS animations, `<video>`, live audio | Not taken over. Only the canvas is filmed; DOM over it is not |

## Hooks

Set `window.gpuVideoHooks` when the page starts. All are optional. With `"requireHooks": true` the renderer waits for the object.

| Hook | Use |
| --- | --- |
| `ready` | A promise: the page can open a shot |
| `load(shot)` | Set up a shot from `shot.data`; may be async. With `reusePage` it is called again on the same page and must reset *everything* that has a history, including "time of the last frame", which jumps back |
| `frame(t, { index, fps, shot })` | Draw moment `t`, in seconds. Called before the page's `requestAnimationFrame` callbacks. Use it for pages that draw on demand |
| `pending()` | `{ name: count }` of work this script cannot see: workers, streaming, shaders compiling. Anything not zero holds the frame and is named if it never ends |
| `canvas` | The canvas, or a function returning it. Default: the largest WebGPU or WebGL canvas |
| `readPixels()` | Your own readback: `{ width, height, data, format: 'rgba' or 'bgra', flip }`, `flip` for rows from the bottom up |
| `audio(shot, seconds)` | An `AudioBuffer` with the shot's sound, from an `OfflineAudioContext` |

`shot` is the entry from `film.json` plus `fps`, `frames` and `fileSeconds`. A scene file is one dissolve longer than `seconds`; `t` runs from 0 to `fileSeconds`, and the first and last half dissolve overlap the neighbors.

## Rules that make a page film well

1. **Motion comes from `t`,** not from adding up steps. A frame is drawn again at the same `t` while something loads. Code that uses the difference between two times sees 0 then, which is right. Code that moves a fixed step per call does not.
2. **Size the canvas** from `innerWidth`, `innerHeight` and `devicePixelRatio`. `supersample` raises `devicePixelRatio`; a page that caps it at 2 cannot go higher.
3. **Finish work in the frame.** Turn off per-frame time budgets for streaming, or report the rest in `pending()`. Otherwise detail pops in.
4. **Turn off anything that adapts to frame rate:** dynamic resolution, quality steps, "skip if slow".
5. **Draw on the main thread.** A canvas moved to a worker cannot be read.
6. **Simulations** (physics, particles) with a history: leave `seekable` off, step them by `t`, and use a fresh page or a real reset per shot.
7. Smoothed values such as auto exposure start from their rest state. Set them settled in `load`, or the shot opens with a fade.

## Camera

`page/camera-path.js` has no dependency and works in any page (`import { cameraPath } from 'webgpu-video-pipeline/camera-path'`):

```js
const path = cameraPath([{ position: [0, 1, 10], target: [0, 0, 0], fov: 50 }, { position: [6, 2, 6], target: [0, 0, 0], fov: 40 }]);
const { position, target, fov } = path.at(t / shot.fileSeconds);   // constant speed along the curve
```

Constant speed suits dissolves; `{ ease: 0.15 }` starts and stops gently for hard cuts. Check that the path passes through nothing: sample it and test the distance to the scene's geometry before rendering.
