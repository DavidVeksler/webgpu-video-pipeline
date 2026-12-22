# film.json

Paths are relative to the file. Unknown keys are errors.

```json
{
  "name": "tour",
  "serve": { "dir": "dist" },
  "width": 2560, "height": 1440, "fps": 30,
  "dissolveSeconds": 2,
  "requireHooks": true, "reusePage": true, "seekable": true,
  "shots": [
    { "id": "S01-lake", "title": "The lake", "seconds": 30, "data": { "hour": 6, "camera": [] } },
    { "id": "S02-orbit", "seconds": 25, "silent": true, "query": { "scene": "orbit" } }
  ],
  "sound": { "lufs": -18, "music": { "tracks": ["music/a.wav", "music/b.wav"], "fill": true, "crossfadeSeconds": 6, "lufs": -20 } },
  "endCard": { "text": ["VISIT", "example.com"], "seconds": 6 }
}
```

| Key | Default | Meaning |
| --- | --- | --- |
| `name`, `out` | none, `gpu-video-out` | Output goes to `<out>/<name>/`: `scenes`, `look`, `sheets`, `check`, `join`, `final`. Keep it out of Git |
| `serve` | | `{ dir }` a built site, `{ url }` something already running, or `{ command, url }` to start it and stop it afterwards |
| `width`, `height`, `fps` | 1920, 1080, 30 | Even sizes, whole frame rates |
| `query` | `{}` | Added to every shot's address |
| `dissolveSeconds` | 0 | Between all scenes. 0 cuts |
| `supersample` | 1 | Draws 2 or 3 times larger each way and averages. The best cure for flicker on thin lines; costs GPU time |
| `subframes`, `shutter` | 1, 0.5 | Motion blur: that many moments per frame over that share of it, averaged in linear light |
| `reusePage` | false | One page for all shots of a worker with the same address. Needs `load` |
| `seekable` | false | Any `t` can be drawn directly, so `look` and resuming skip ahead. Only for pages without history |
| `rehearseFrames` | 0 | Draws that many frames, then opens the shot again: for scenes built a piece per frame. Needs `load` |
| `requireHooks`, `virtualTimers`, `allowEmptyFrames` | false | See [integration.md](integration.md). The last keeps frames in which nothing was drawn |
| `ignorePending` | | Pattern for requests that never end (`"fetch .*/events"`) |
| `settleTimeoutMs` | 300000 | How long one frame may wait |
| `seed`, `date` | 1, `2026-01-01T12:00:00Z` | Randomness and what `new Date()` says at frame 0 |
| `encoder` | `auto` | `nvenc`, `amf`, `videotoolbox`, `x265`; auto takes the first that works |
| `quality`, `filmQuality` | 14, 21 | Quantizer of the scenes and of the film; lower is better |

**Shot:** `id` (letters, digits, `-`; `--only S01` finds `S01-lake`), `seconds` in the film, `path` and `query` for the address, `data` for the page, `seed`, `audio` (a sound file, over the page's own), `silent` (no sound is meant), `freshPage`, `title`, `note`. Any change except `title` and `note` renders the shot again.

**Sound:** the scenes' sound is joined with equal-power dissolves, music goes under it, and the whole is brought to `lufs` (default -18; streaming sites use about -14) with true peaks under -1 dB. `sceneGainDb` shifts the scenes against the music. `fill` trims the tracks' ends evenly so the last one closes with the film. Problems (silence, music too short, gaps) are printed and kept in `join/<name>/mix.json`.
