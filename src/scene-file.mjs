// One scene as an H.265 file, straight from raw frames; no picture files on disk.
// It is encoded in segments (5 s, each its own ffmpeg, starting on a key frame) that are joined without encoding again. A segment is renamed into place and
// listed only after its frames are counted, so a crash loses at most the open segment and the next run starts there. Segments are MP4: Matroska rounds
// times to 1 ms, which gives the joined scene uneven frames.
import { spawn } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { countFrames, encoderArgs, lowPriority, run } from './media.mjs';

/** Upper estimate of a scene on disk: half a byte a pixel. */
export const estimateBytes = ({ width, height, frames }) => width * height * 0.5 * frames;

export class SceneFile {
  /** meta: { width, height, fps, frames, encoder, quality, shot }. `shot` is part of the identity: a changed shot is rendered again. */
  constructor(id, dir, meta, { restart = false } = {}) {
    mkdirSync(dir, { recursive: true });
    this.id = id; this.dir = dir; this.meta = meta;
    this.codec = encoderArgs(meta.encoder, meta.quality ?? 14, meta.fps);
    this.size = meta.fps * 5;
    this.final = join(dir, `${id}.mp4`);
    this.list = join(dir, 'segments.jsonl');
    this.error = null; this.open = null;
    this.key = JSON.stringify([meta.width, meta.height, meta.fps, meta.frames, this.codec, meta.shot ?? null]);
    const keyFile = join(dir, 'scene.json'), old = existsSync(keyFile) ? JSON.parse(readFileSync(keyFile, 'utf8')) : null;
    if (restart || old?.key !== this.key) this.forget();
    writeFileSync(keyFile, JSON.stringify({ key: this.key, id, frames: meta.frames, fps: meta.fps }));
    this.segments = new Map();
    if (existsSync(this.list)) for (const line of readFileSync(this.list, 'utf8').split('\n').filter(Boolean)) { try { const s = JSON.parse(line); this.segments.set(s.index, s); } catch { /* a line cut by a crash */ } }
    this.whole = existsSync(this.final) && existsSync(join(dir, 'complete.json'));
    this.next = this.want = this.resumeFrom = this.complete();
    this.early = new Map();
  }
  segment(index) { return join(this.dir, `seg_${String(index).padStart(4, '0')}.mp4`); }
  forget() {
    const listed = existsSync(this.list) ? readFileSync(this.list, 'utf8').split('\n').length : 0;
    for (let i = 0; i < listed; i++) rmSync(this.segment(i), { force: true });
    if (existsSync(this.final) && existsSync(join(this.dir, 'complete.json'))) renameSync(this.final, join(this.dir, `${this.id}.previous.mp4`));   // the last whole version stays until the new one is whole
    for (const f of [this.list, join(this.dir, 'complete.json'), join(this.dir, 'audio.wav')]) rmSync(f, { force: true });
  }
  /** Frames safely on disk, counted from the first. */
  complete() {
    if (this.whole) return this.meta.frames;
    let frames = 0;
    for (let i = 0; this.segments.has(i); i++) {
      const s = this.segments.get(i), file = this.segment(i);
      if (!existsSync(file) || statSync(file).size !== s.bytes) break;
      frames += s.frames;
    }
    return frames;
  }
  /** Frames may arrive a few out of order: an early one waits here for those before it. `form`: { width, height, format, flip } of the raw picture, which may
   *  be larger than the scene (supersampling). Resolves when the frame is with the encoder, so a slow encoder holds the page back. */
  push(n, data, form) {
    if (n < this.want || n > this.want + 16 || this.early.has(n)) return Promise.reject(this.error ??= new Error(`frame ${n} out of order: expected ${this.want}`));
    const taken = new Promise((done, reject) => this.early.set(n, { data, form, done, reject }));
    for (let next; (next = this.early.get(this.want)); this.want++) {
      const { data, form, done, reject } = next, n = this.want;
      this.early.delete(n);
      this.turn = (this.turn ?? Promise.resolve()).then(() => this.write(n, data, form)).then(done, reject);
    }
    return taken;
  }
  async write(n, data, form) {
    if (this.error) throw this.error;
    try {
      const shape = JSON.stringify(form);
      this.open ??= this.start(Math.floor(n / this.size), n, form, shape);
      const { child, closed } = this.open;
      if (this.open.shape !== shape) throw new Error(`the picture changed from ${this.open.shape} to ${shape}`);
      if (!child.stdin.write(data)) {
        let drained;
        await Promise.race([new Promise(r => { drained = r; child.stdin.once('drain', r); }), closed]);
        child.stdin.off('drain', drained);
      }
      if (this.open.code !== undefined) throw new Error(`ffmpeg exited ${this.open.code}: ${this.open.stderr.trim().slice(-600)}`);   // stop now, not at the segment's end
      this.open.frames++;
      this.next = n + 1;
      if (this.next % this.size === 0 || this.next === this.meta.frames) await this.finish();
    } catch (error) { this.error ??= new Error(`frame ${n}: ${error.message}`); throw this.error; }
  }
  start(index, first, form, shape) {
    const { width, height, fps } = this.meta, part = `${this.segment(index)}.part`;
    const scale = `${form.width === width && form.height === height ? '' : `${width}:${height}:`}in_range=pc:out_range=tv:out_color_matrix=bt709:flags=${form.width > width ? 'area' : 'lanczos'}+accurate_rnd+full_chroma_int`;
    const child = spawn('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'rawvideo', '-pix_fmt', form.format, '-s', `${form.width}x${form.height}`, '-framerate', String(fps), '-i', 'pipe:0',
      '-vf', `${form.flip ? 'vflip,' : ''}scale=${scale}`, ...this.codec, '-video_track_timescale', String(fps * 512), '-f', 'mp4', part], { stdio: ['pipe', 'ignore', 'pipe'], windowsHide: true });
    lowPriority(child);
    const open = { index, first, part, child, shape, frames: 0, stderr: '' };
    child.stderr.on('data', c => { open.stderr += c; });
    child.stdin.on('error', () => undefined);
    open.closed = new Promise(done => { child.on('close', code => { open.code = code; done(code); }); child.on('error', e => { open.stderr += e.message; open.code = -1; done(-1); }); });
    return open;
  }
  async finish() {
    const open = this.open;
    this.open = null;
    open.child.stdin.end();
    if (await open.closed !== 0) throw new Error(`ffmpeg exited ${open.code}: ${open.stderr.trim().slice(-600)}`);
    const counted = await countFrames(open.part);
    if (counted !== open.frames) throw new Error(`segment ${open.index} holds ${counted} frames, not ${open.frames}`);
    renameSync(open.part, this.segment(open.index));
    const entry = { index: open.index, first: open.first, frames: open.frames, bytes: statSync(this.segment(open.index)).size };
    appendFileSync(this.list, `${JSON.stringify(entry)}\n`);
    this.segments.set(open.index, entry);
  }
  /** Ends a run (SIGKILL: on a softer signal ffmpeg waits for the end of its input): joins the scene when every frame is there; the open segment of a stopped run is dropped and made again next time. */
  async end() {
    await this.turn;
    for (const { reject } of this.early.values()) reject(new Error('the scene ended before the frames in front of this one came'));
    this.early.clear();
    const open = this.open;
    this.open = null;
    if (open) { open.child.kill('SIGKILL'); await open.closed; rmSync(open.part, { force: true }); }
    if (this.error) throw this.error;
    if (this.whole || this.complete() !== this.meta.frames) return this.complete();
    const names = join(this.dir, 'segments.txt'), part = `${this.final}.part`, count = this.segments.size;
    writeFileSync(names, Array.from({ length: count }, (_, i) => `file 'seg_${String(i).padStart(4, '0')}.mp4'`).join('\n'));
    await run('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'concat', '-safe', '0', '-i', names, '-c', 'copy', '-tag:v', 'hvc1', '-movflags', '+faststart', '-f', 'mp4', part]);
    const counted = await countFrames(part);
    if (counted !== this.meta.frames) throw new Error(`the joined scene holds ${counted} frames, not ${this.meta.frames}`);
    renameSync(part, this.final);
    rmSync(join(this.dir, `${this.id}.previous.mp4`), { force: true });
    writeFileSync(join(this.dir, 'complete.json'), JSON.stringify({ frames: counted, bytes: statSync(this.final).size }));
    this.whole = true;
    for (let i = 0; i < count; i++) rmSync(this.segment(i), { force: true });
    rmSync(names, { force: true });
    return counted;
  }
}
