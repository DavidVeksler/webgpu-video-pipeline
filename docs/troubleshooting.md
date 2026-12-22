# Troubleshooting

| Symptom | Cause and cure |
| --- | --- |
| "the browser draws on the CPU" | No driver, a remote session, or a virtual machine without a card. Software rendering is refused, since it is slow and looks different |
| "nothing was drawn" | The page draws on demand or stopped its loop: draw in `gpuVideoHooks.frame`. Or it draws in a worker |
| "still waiting for {...}" | The named work never ends. A stream or an analytics call: `ignorePending`. Your own counter: it is not going down |
| "the canvas is AxB, the film needs CxD" | Size it from `innerWidth`, `innerHeight` and `devicePixelRatio`, and look for a cap on the pixel ratio |
| "something already answers at ..." | An old server on that port would be filmed instead of your build. Stop it if it is yours, or choose another port |
| All frames are the same | The page takes its time from somewhere else (a worker, `AudioContext.currentTime`, a video). Use `t` |
| Detail pops in during the first second | `rehearseFrames`, or report the work in `pending()` |
| Frames repeat, `check` says so | The page moves only every second frame: an asynchronous readback or a fixed simulation step. Interpolate, or wait for it in `frame` |
| One black or wrong frame | Render that shot again with `--restart`. If it is always the same frame, something arrives after the page called itself ready |
| Colors differ from the browser window | The video is BT.709 limited range from 8-bit sRGB. A translucent canvas is filmed over black: make it opaque |
| The scene is fine alone, wrong after another shot | `load` does not put everything back. Find it by rendering the two shots in both orders, or set `freshPage` on that shot |
| The first load takes minutes | Cold shader cache. Profiles are kept in `~/.cache/gpu-video`, so the second run is much faster |

## Not the same twice

`doctor --film` names the first frames that differ. In order of likelihood:

1. Motion that adds up per call. Derive it from `t`.
2. `Math.random()` used while loading, in an order set by the network. Give each user its own seeded generator.
3. Time budgets ("upload textures for 4 ms, then go on") and results from workers or GPU readbacks that arrive a frame early or late. Wait for them, or report them in `pending()`.
4. Real timers. Try `virtualTimers`.

Differences that cannot be seen are harmless for a film, except that a resumed scene continues with them.

## Speed

A shot's line shows ms a frame; `scenes/<id>/frames.json` has the drawing time of each. When drawing is much shorter than the total, sending is the limit: Chromium moves about 120 MB a second out of a page, which is around 90 ms for a 2560x1440 frame. Drawing overlaps it, and a second worker has its own path. Supersampled frames are averaged in the page, so they cost no more to send. NVENC limits how many encodes run at once on consumer cards; `amf` or `x265` take the rest.

## Tested on

Windows 11, Radeon R9700 and GeForce RTX 3060, Chromium through Playwright 1.63, ffmpeg 8.1, three.js r180. The unit tests also run on Linux. Rendering on Linux and macOS is written but has not been tried; there, `--workers auto:N` is the only choice of card.
