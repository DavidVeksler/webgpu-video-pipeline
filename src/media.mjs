// ffmpeg helpers and encoder settings.
import { spawn } from 'node:child_process';
import { constants as osConstants, setPriority } from 'node:os';

export function run(program, args, { input, cwd } = {}) {
  return new Promise((done, reject) => {
    const child = spawn(program, args, { cwd, stdio: [input ? 'pipe' : 'ignore', 'pipe', 'pipe'], windowsHide: true });
    const out = [];
    let err = '';
    child.stdout.on('data', c => { out.push(c); }); child.stderr.on('data', c => { err += c; });
    child.on('error', e => reject(new Error(`${program}: ${e.message}`)));
    child.on('close', code => (code === 0 ? done({ out: Buffer.concat(out), err }) : reject(new Error(`${program} exited ${code}: ${err.trim().slice(-800)}`))));
    if (input) { child.stdin.on('error', () => undefined); feed(child.stdin, input); }
  });
}
/** Writes a large buffer in pieces: one write over 2 GB fails on Windows. */
async function feed(stream, data) {
  const PIECE = 1 << 26;
  for (let at = 0; at < data.length && !stream.destroyed; at += PIECE) if (!stream.write(data.subarray(at, at + PIECE))) await new Promise(r => { stream.once('drain', r); stream.once('close', r); });
  stream.end();
}
export const lowPriority = child => { try { setPriority(child.pid, osConstants.priority.PRIORITY_BELOW_NORMAL); } catch { /* exited already */ } };
export const text = async (program, args) => (await run(program, args)).out.toString('utf8');
export const countFrames = async file => Number((await text('ffprobe', ['-v', 'error', '-select_streams', 'v:0', '-count_packets', '-show_entries', 'stream=nb_read_packets', '-of', 'csv=p=0', file])).replace(/[^0-9]/g, ''));
export async function pool(items, size, work) {
  const next = items.entries(), out = [];
  await Promise.all(Array.from({ length: Math.min(size, items.length) }, async () => { for (const [i, item] of next) out[i] = await work(item, i); }));
  return out;
}

// 10-bit 4:2:0. `quality` is a constant quantizer: 14 for scenes (near transparent, they are encoded once more after the dissolves), 21 for the film.
const CODECS = {
  nvenc: q => ['-c:v', 'hevc_nvenc', '-preset', 'p7', '-tune', 'hq', '-profile:v', 'main10', '-rc', 'constqp', '-qp', String(q), '-spatial-aq', '1', '-pix_fmt', 'p010le'],
  amf: q => ['-c:v', 'hevc_amf', '-quality', 'quality', '-profile:v', 'main10', '-rc', 'cqp', '-qp_i', String(q), '-qp_p', String(q), '-pix_fmt', 'p010le'],
  videotoolbox: q => ['-c:v', 'hevc_videotoolbox', '-profile:v', 'main10', '-q:v', String(Math.round(100 - q * 1.8)), '-pix_fmt', 'p010le'],
  x265: q => ['-c:v', 'libx265', '-preset', 'medium', '-crf', String(q - 2), '-x265-params', 'log-level=error:open-gop=0', '-pix_fmt', 'yuv420p10le']
};
export const ENCODERS = Object.keys(CODECS);
export function encoderArgs(encoder, quality, fps) {
  if (!CODECS[encoder]) throw new Error(`no encoder "${encoder}" (${ENCODERS.join(', ')})`);
  return [...CODECS[encoder](quality), '-g', String(fps * 5), '-color_range', 'tv', '-colorspace', 'bt709', '-color_primaries', 'bt709', '-color_trc', 'bt709', '-tag:v', 'hvc1'];
}
/** Encoders that really work here: being compiled into ffmpeg says nothing about the card or its driver. */
export async function workingEncoders(names = ENCODERS) {
  const tried = await Promise.all(names.map(async name => {
    try { await run('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'color=c=gray:s=1280x720:r=30:d=0.2', ...encoderArgs(name, 20, 30), '-f', 'null', '-']); return name; } catch { return null; }
  }));
  return tried.filter(Boolean);
}
export async function chooseEncoder(wanted = 'auto') {
  if (wanted !== 'auto') { encoderArgs(wanted, 20, 30); return wanted; }
  const found = await workingEncoders();
  if (!found.length) throw new Error('ffmpeg has no working H.265 encoder; run `gpu-video doctor`');
  return found[0];
}
