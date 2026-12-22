// The local receiver of raw frames: 127.0.0.1 only, and every request carries a key, since any web page may send requests to localhost.
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { run } from './media.mjs';

export async function startReceiver() {
  const key = randomUUID(), targets = new Map();
  const body = request => new Promise((done, reject) => {
    const chunks = [];
    let size = 0;
    request.on('data', c => { size += c.length; if (size > 1 << 30) { reject(new Error('body over 1 GB')); request.destroy(); } else chunks.push(c); });
    request.on('end', () => done(Buffer.concat(chunks)));
    request.on('error', reject);
  });
  const server = createServer(async (request, response) => {
    const url = new URL(request.url, 'http://127.0.0.1'), q = name => url.searchParams.get(name);
    const reply = (status, message = '') => { response.writeHead(status, { 'content-type': 'text/plain', 'access-control-allow-origin': '*', 'access-control-allow-headers': 'content-type', 'access-control-allow-private-network': 'true' }); response.end(message); };
    try {
      if (request.method === 'OPTIONS') return reply(204);
      if (request.method !== 'POST' || q('key') !== key) return reply(403, 'no');
      const target = targets.get(q('id'));
      if (!target) return reply(409, `no open target ${q('id')}`);
      const data = await body(request);
      if (url.pathname === '/frame') {
        const form = { width: Number(q('w')), height: Number(q('h')), format: 'rgb24', flip: q('flip') === '1' };
        if (data.length !== form.width * form.height * 3) throw new Error(`frame of ${data.length} bytes, expected ${form.width}x${form.height}x3`);
        await target.frame(Number(q('n')), data, form, q('from'));
      } else if (url.pathname === '/sound') await target.sound(data, Number(q('rate')), Number(q('channels')));
      else return reply(404);
      reply(200);
    } catch (error) { reply(500, error.message); }
  });
  await new Promise((done, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', done); });
  const base = `http://127.0.0.1:${server.address().port}`;
  return {
    /** target: { frame(n, data, form, canvasSize), sound(data, rate, channels) } */
    open(id, target) { targets.set(id, target); const query = `?key=${key}&id=${encodeURIComponent(id)}`; return { frame: `${base}/frame${query}`, sound: `${base}/sound${query}` }; },
    close(id) { targets.delete(id); },
    stop: () => new Promise(done => { server.close(done); server.closeAllConnections(); })
  };
}
export const writeStill = (file, width, height) => (data, form) => run('ffmpeg', ['-v', 'error', '-y', '-f', 'rawvideo', '-pix_fmt', form.format, '-s', `${form.width}x${form.height}`, '-i', 'pipe:0',
  '-vf', `${form.flip ? 'vflip,' : ''}scale=${width}:${height}:flags=area`, '-frames:v', '1', '-update', '1', '-pix_fmt', 'rgb24', file], { input: data });
export const writeSound = file => (data, rate, channels) => run('ffmpeg', ['-v', 'error', '-y', '-f', 'f32le', '-ar', String(rate), '-ac', String(channels), '-i', 'pipe:0', '-ar', '48000', '-ac', '2', '-c:a', 'pcm_f32le', file], { input: data });
