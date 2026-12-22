# webgpu-video-pipeline

Turn a WebGPU or WebGL page into video, frame by frame, on your own graphics card.

**Agents: start with [AGENTS.md](AGENTS.md).** To use it from another project, tell your agent:

> Make a video of this project's page with https://github.com/DavidVeksler/webgpu-video-pipeline. Read its AGENTS.md first and follow the steps.

- **Exact frames.** The page's clock, frame loop and randomness are taken over, and a frame is kept only when nothing is still loading. Many pages need no change.
- **One file per scene.** Frames go straight into H.265 (NVENC, AMF, VideoToolbox or x265) with no picture files. Interrupted scenes resume, changed ones are made again, the rest are left alone.
- **Several browsers and cards at once.**
- **Checks.** Two renders compared, sudden jumps, black and repeated frames, contact sheets.
- **The finished film.** Dissolves, scene sound, a music bed, loudness, an end card. A revised scene costs two short encodes.

```
npm install --save-dev github:DavidVeksler/webgpu-video-pipeline
npx playwright install chromium
npx gpu-video init          # film.json: the page and the shots
npx gpu-video doctor --film film.json
npx gpu-video look          # stills of every shot
npx gpu-video render --workers nvidia:1
npx gpu-video check
npx gpu-video assemble
```

Needs Node 20 or later and ffmpeg. Rendering is tested on Windows with AMD and NVIDIA cards; Linux and macOS are untested ([details](docs/troubleshooting.md#tested-on)).

## Where it comes from

This is a general version of the renderer behind a 65-minute, 136-scene ambient film of [Concordia](https://concordia.davidveksler.com), a space habitat simulation in three.js. That film was drawn with WebGL by the simulation's own copy of this pipeline; the method and most of the lessons in the docs come from it. WebGPU capture, the zero-change mode and the hooks were added here.

MIT license.
