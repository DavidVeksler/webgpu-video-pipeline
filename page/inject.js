// Runs in the page before any of its own code (Playwright addInitScript). It takes over the page's clock, frame loop and randomness, counts work in
// flight, and reads finished frames back from a WebGPU, WebGL or 2D canvas. The page needs no change; `window.gpuVideoHooks` (docs/integration.md)
// gives it control over shots. The renderer drives everything through `window.gpuVideo`.
(config => {
  if (window.gpuVideo || window.top !== window) return;

  // ---------------------------------------------------------------- clock
  const START_MS = 1000;                          // above zero: some code treats a zero timestamp as "never ran"
  const EPOCH = Date.parse(config.date ?? '2026-01-01T12:00:00Z');
  const RealDate = Date, realNow = performance.now.bind(performance), realTimeout = window.setTimeout.bind(window), realClear = window.clearTimeout.bind(window);
  const realFetch = window.fetch.bind(window);
  const sleep = ms => new Promise(done => realTimeout(done, ms));
  let virtualMs = START_MS;
  performance.now = () => virtualMs;
  window.Date = new Proxy(RealDate, {
    construct: (target, args, self) => Reflect.construct(target, args.length ? args : [EPOCH + virtualMs - START_MS], self === window.Date ? target : self),
    apply: target => new target(EPOCH + virtualMs - START_MS).toString(),
    get: (target, key) => (key === 'now' ? () => EPOCH + virtualMs - START_MS : Reflect.get(target, key))
  });

  // Animation frames run only when the renderer draws.
  let frameId = 0, frameQueue = new Map();
  window.requestAnimationFrame = callback => { frameQueue.set(++frameId, callback); return frameId; };
  window.cancelAnimationFrame = id => { frameQueue.delete(id); };

  // Timers stay real, so loaders and libraries work. `virtualTimers` puts every delay of 5 ms or more on the virtual clock (story logic, UI timing).
  const timers = new Map();
  let timerId = 1e9;
  if (config.virtualTimers) {
    const realInterval = window.setInterval.bind(window), realClearInterval = window.clearInterval.bind(window);
    window.setTimeout = (fn, ms = 0, ...args) => {
      if (!(ms >= 5) || typeof fn !== 'function') return realTimeout(fn, ms, ...args);
      timers.set(++timerId, { at: virtualMs + ms, fn: () => fn(...args) });
      return timerId;
    };
    window.setInterval = (fn, ms = 0, ...args) => {
      if (!(ms >= 5) || typeof fn !== 'function') return realInterval(fn, ms, ...args);
      timers.set(++timerId, { at: virtualMs + ms, every: ms, fn: () => fn(...args) });
      return timerId;
    };
    window.clearTimeout = id => { if (!timers.delete(id)) realClear(id); };
    window.clearInterval = id => { if (!timers.delete(id)) realClearInterval(id); };
  }
  function setTime(ms) {
    for (;;) {
      let next = null;
      for (const [id, t] of timers) if (t.at <= ms && (!next || t.at < next[1].at)) next = [id, t];
      if (!next) break;
      const [id, timer] = next;
      virtualMs = Math.max(virtualMs, timer.at);
      if (timer.every) timer.at += timer.every; else timers.delete(id);
      timer.fn();
    }
    virtualMs = ms;
  }

  // ---------------------------------------------------------------- randomness
  let seedState = 0;
  const seedRandom = seed => { seedState = seed >>> 0; };
  Math.random = () => {                           // mulberry32
    seedState = (seedState + 0x6d2b79f5) >>> 0;
    let t = seedState;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  seedRandom(config.seed ?? 1);

  // ---------------------------------------------------------------- work in flight
  const flight = new Map(), ignore = config.ignorePending ? new RegExp(config.ignorePending) : null;
  function track(promise, name) {
    if (ignore?.test(name)) return promise;
    flight.set(name, (flight.get(name) ?? 0) + 1);
    const end = () => { const left = flight.get(name) - 1; if (left > 0) flight.set(name, left); else flight.delete(name); };
    promise.then(end, end);
    return promise;
  }
  const urlOf = input => String(input?.url ?? input).split('?')[0].slice(-80);
  window.fetch = (...args) => track(realFetch(...args), `fetch ${urlOf(args[0])}`);
  for (const method of ['arrayBuffer', 'blob', 'json', 'text']) {
    const raw = Response.prototype[method];
    Response.prototype[method] = function () { return track(raw.call(this), `body ${urlOf(this.url)}`); };
  }
  const rawBitmap = window.createImageBitmap?.bind(window);
  if (rawBitmap) window.createImageBitmap = (...args) => track(rawBitmap(...args), 'image decode');
  const src = Object.getOwnPropertyDescriptor(HTMLImageElement.prototype, 'src');
  Object.defineProperty(HTMLImageElement.prototype, 'src', { ...src, set(value) {
    if (value) track(new Promise(done => { this.addEventListener('load', done, { once: true }); this.addEventListener('error', done, { once: true }); }), `image ${String(value).slice(0, 80)}`);
    src.set.call(this, value);
  } });
  const rawSend = XMLHttpRequest.prototype.send, rawOpen = XMLHttpRequest.prototype.open;
  XMLHttpRequest.prototype.open = function (method, url, ...rest) { this.gpuVideoUrl = urlOf(url); return rawOpen.call(this, method, url, ...rest); };
  XMLHttpRequest.prototype.send = function (...args) { track(new Promise(done => this.addEventListener('loadend', done, { once: true })), `xhr ${this.gpuVideoUrl}`); return rawSend.apply(this, args); };

  // ---------------------------------------------------------------- graphics: contexts, draws, programs
  const contexts = new Map();                     // canvas -> { type, context }
  let draws = 0, programs = 0, offscreen = false;
  const rawGetContext = HTMLCanvasElement.prototype.getContext;
  HTMLCanvasElement.prototype.getContext = function (type, ...args) {
    const context = rawGetContext.call(this, type, ...args);
    if (context && !contexts.has(this)) contexts.set(this, { type: type === 'experimental-webgl' ? 'webgl' : type, context });
    return context;
  };
  const rawTransfer = HTMLCanvasElement.prototype.transferControlToOffscreen;
  if (rawTransfer) HTMLCanvasElement.prototype.transferControlToOffscreen = function () { offscreen = true; return rawTransfer.call(this); };
  const wrap = (proto, names, before) => { for (const name of names) { const raw = proto?.[name]; if (raw) proto[name] = function (...args) { before.call(this, name, args); return raw.apply(this, args); }; } };
  for (const GL of [window.WebGLRenderingContext, window.WebGL2RenderingContext]) {
    wrap(GL?.prototype, ['drawArrays', 'drawElements', 'drawArraysInstanced', 'drawElementsInstanced', 'drawRangeElements', 'clear', 'blitFramebuffer'], () => { draws++; });
    wrap(GL?.prototype, ['linkProgram'], () => { programs++; });
  }
  wrap(window.CanvasRenderingContext2D?.prototype, ['fill', 'stroke', 'fillRect', 'strokeRect', 'clearRect', 'fillText', 'strokeText', 'drawImage', 'putImageData'], () => { draws++; });
  const gpuCanvas = new Map();                    // GPUCanvasContext -> its last configuration
  if (window.GPUCanvasContext) {
    const rawConfigure = GPUCanvasContext.prototype.configure;
    GPUCanvasContext.prototype.configure = function (options) {
      const next = { ...options, usage: (options.usage ?? GPUTextureUsage.RENDER_ATTACHMENT) | GPUTextureUsage.COPY_SRC };   // so the frame can be read back
      gpuCanvas.set(this, next);
      return rawConfigure.call(this, next);
    };
    wrap(GPUCanvasContext.prototype, ['getCurrentTexture'], () => { draws++; });
    wrap(GPUDevice.prototype, ['createRenderPipeline', 'createComputePipeline'], () => { programs++; });
    for (const name of ['createRenderPipelineAsync', 'createComputePipelineAsync']) {
      const raw = GPUDevice.prototype[name];
      GPUDevice.prototype[name] = function (...args) { programs++; return track(raw.apply(this, args), 'pipeline compile'); };
    }
  }

  const hooks = () => window.gpuVideoHooks ?? {};
  function target() {
    const chosen = typeof hooks().canvas === 'function' ? hooks().canvas() : hooks().canvas;
    if (chosen) {
      const known = contexts.get(chosen);
      if (!known) throw new Error('gpuVideoHooks.canvas has no context yet');
      return { canvas: chosen, ...known };
    }
    const all = [...contexts].map(([canvas, c]) => ({ canvas, ...c })).filter(c => c.canvas.isConnected);
    const gpu = all.filter(c => c.type !== '2d' && c.type !== 'bitmaprenderer');
    return (gpu.length ? gpu : all.filter(c => c.type === '2d')).sort((a, b) => b.canvas.width * b.canvas.height - a.canvas.width * a.canvas.height)[0] ?? null;
  }

  // ---------------------------------------------------------------- readback. Each starts in the same task as the draw, while the frame still exists.
  function readGl(gl) {
    const two = window.WebGL2RenderingContext && gl instanceof WebGL2RenderingContext, width = gl.drawingBufferWidth, height = gl.drawingBufferHeight;
    const point = two ? gl.READ_FRAMEBUFFER : gl.FRAMEBUFFER, bound = gl.getParameter(two ? gl.READ_FRAMEBUFFER_BINDING : gl.FRAMEBUFFER_BINDING);
    const pack = [gl.PACK_ALIGNMENT, ...(two ? [gl.PACK_ROW_LENGTH, gl.PACK_SKIP_PIXELS, gl.PACK_SKIP_ROWS] : [])].map(p => [p, gl.getParameter(p)]);
    const buffer = two ? gl.getParameter(gl.PIXEL_PACK_BUFFER_BINDING) : null;
    const data = new Uint8Array(width * height * 4);
    gl.bindFramebuffer(point, null);
    if (buffer) gl.bindBuffer(gl.PIXEL_PACK_BUFFER, null);
    pack.forEach(([p], i) => gl.pixelStorei(p, i ? 0 : 4));
    gl.readPixels(0, 0, width, height, gl.RGBA, gl.UNSIGNED_BYTE, data);
    pack.forEach(([p, v]) => gl.pixelStorei(p, v));
    if (buffer) gl.bindBuffer(gl.PIXEL_PACK_BUFFER, buffer);
    gl.bindFramebuffer(point, bound);
    return { width, height, data, format: 'rgba', flip: true };
  }
  let gpuBuffer = null;
  async function readGpu(context) {
    const set = gpuCanvas.get(context);
    if (!set) throw new Error('the WebGPU canvas was never configured');
    const format = { bgra8unorm: 'bgra', 'bgra8unorm-srgb': 'bgra', rgba8unorm: 'rgba', 'rgba8unorm-srgb': 'rgba' }[set.format];
    if (!format) throw new Error(`cannot read a ${set.format} canvas: configure it with navigator.gpu.getPreferredCanvasFormat()`);
    const texture = context.getCurrentTexture(), { width, height } = texture, { device } = set, stride = Math.ceil(width * 4 / 256) * 256, size = stride * height;
    if (gpuBuffer?.device !== device || gpuBuffer.size !== size) {
      gpuBuffer?.buffer.destroy();
      gpuBuffer = { device, size, buffer: device.createBuffer({ size, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ }) };
    }
    const { buffer } = gpuBuffer, encoder = device.createCommandEncoder();
    encoder.copyTextureToBuffer({ texture }, { buffer, bytesPerRow: stride }, { width, height });
    device.queue.submit([encoder.finish()]);
    await buffer.mapAsync(GPUMapMode.READ);
    const mapped = new Uint8Array(buffer.getMappedRange()), data = new Uint8Array(width * height * 4);
    if (stride === width * 4) data.set(mapped);
    else for (let y = 0; y < height; y++) data.set(mapped.subarray(y * stride, y * stride + width * 4), y * width * 4);
    buffer.unmap();
    return { width, height, data, format, flip: false };
  }
  function read() {                               // not async: a synchronous read must finish in this task
    if (hooks().readPixels) return hooks().readPixels();
    const { type, context, canvas } = target();
    if (type === 'webgpu') return readGpu(context);
    if (type === '2d') return { width: canvas.width, height: canvas.height, data: new Uint8Array(context.getImageData(0, 0, canvas.width, canvas.height).data.buffer), format: 'rgba', flip: false };
    return readGl(context);
  }

  // Motion blur: subframes are averaged in linear light, as film would.
  const toLinear = Float32Array.from({ length: 256 }, (_, i) => (i / 255 <= 0.04045 ? i / 255 / 12.92 : ((i / 255 + 0.055) / 1.055) ** 2.4));
  const toSrgb = Uint8Array.from({ length: 65536 }, (_, i) => { const v = i / 65535; return Math.round(255 * (v <= 0.0031308 ? v * 12.92 : 1.055 * v ** (1 / 2.4) - 0.055)); });
  let sum = null;
  function blend(image, k, n) {
    const { data } = image;
    if (k === 0) { if (sum?.length !== data.length) sum = new Float32Array(data.length); for (let i = 0; i < data.length; i++) sum[i] = toLinear[data[i]]; }
    else for (let i = 0; i < data.length; i++) sum[i] += toLinear[data[i]];
    if (k < n - 1) return null;
    const scale = 65535 / n;
    for (let i = 0; i < data.length; i++) data[i] = toSrgb[Math.min(65535, sum[i] * scale + 0.5) | 0];
    return image;
  }

  // ---------------------------------------------------------------- frames
  let shot = null, fps = 30, opened = false;
  const openings = new Map();
  function pending() {
    const out = Object.fromEntries(flight), own = hooks().pending?.();
    if (document.fonts?.status === 'loading') out.fonts = 1;
    if (own) for (const [name, n] of Object.entries(own)) if (n) out[name] = n;
    return out;
  }
  function runFrame() {
    const callbacks = [...frameQueue.values()];
    frameQueue = new Map();
    for (const callback of callbacks) callback(virtualMs);
  }
  // Until a shot is opened the page still needs frames to load and compile. They run at a frozen time, so every load ends in the same state.
  (async () => { while (!opened) { runFrame(); await sleep(16); } })();

  /** Draws one moment. With `keep`, draws it again at the same time until nothing is loading, then reads it back. */
  async function moment(index, sub, keep) {
    const { subframes = 1, shutter = 0.5 } = config, ms = 1000 / fps, offset = subframes > 1 ? sub / subframes * shutter * ms : 0;
    setTime(START_MS + index * ms + offset);
    const info = { index, t: (index * ms + offset) / 1000, fps, shot };
    const began = realNow();
    for (let tries = 0; ; tries++) {
      const before = programs;
      draws = 0;
      const wait = hooks().frame?.(info.t, info);
      if (wait?.then) await wait;
      runFrame();
      if (!keep) return null;
      const left = pending(), busy = Object.keys(left).length > 0;
      if (!busy && (programs === before || tries >= 3) && (draws || config.allowEmptyFrames)) return read();
      const waited = realNow() - began;
      if (!busy && !draws && waited > 10_000) {
        throw new Error(`frame ${index}: nothing was drawn. ${offscreen ? 'The page draws on an OffscreenCanvas in a worker, which cannot be captured: draw on the main thread for the render.'
          : 'Is the page rendering on requestAnimationFrame? A page that draws on demand must draw in gpuVideoHooks.frame.'}`);
      }
      if (waited > (config.settleTimeoutMs ?? 300_000)) throw new Error(`frame ${index}: still waiting for ${JSON.stringify(left)}. Stuck requests can be named in "ignorePending".`);
      await sleep(busy ? 16 : 0);
    }
  }
  function hash(data) {                           // FNV-1a over 32-bit words
    const words = new Uint32Array(data.buffer, data.byteOffset, data.byteLength >> 2);
    let h = 0x811c9dc5;
    for (let i = 0; i < words.length; i++) h = Math.imul(h ^ words[i], 0x01000193);
    return (h >>> 0).toString(16).padStart(8, '0');
  }
  // Sending is the slow part: Chromium moves about 120 MB a second to localhost, and a 2560x1440 RGBA frame is 15 MB (a Blob in a POST was the fastest of the
  // ways tried; an ArrayBuffer took 6 times as long, a WebSocket 1.7 times). So a frame is made small here: supersampled pixels are averaged, alpha is dropped.
  function pack({ data, width, height, format }) {
    const s = Number.isInteger(config.supersample) && width % config.supersample === 0 && height % config.supersample === 0 ? config.supersample : 1;
    const w = width / s, h = height / s, out = new Uint8Array(w * h * 3), r = format === 'bgra' ? 2 : 0, b = 2 - r;
    if (s === 1) for (let i = 0, o = 0; o < out.length; i += 4, o += 3) { out[o] = data[i + r]; out[o + 1] = data[i + 1]; out[o + 2] = data[i + b]; }
    else {
      const sum = new Uint32Array(w * 3), scale = 1 / (s * s);
      for (let y = 0, o = 0; y < h; y++) {
        sum.fill(0);
        for (let k = 0, i = y * s * width * 4; k < s; k++) for (let x = 0; x < sum.length; x += 3) for (let j = 0; j < s; j++, i += 4) { sum[x] += data[i + r]; sum[x + 1] += data[i + 1]; sum[x + 2] += data[i + b]; }
        for (let x = 0; x < sum.length; x++) out[o++] = sum[x] * scale + 0.5;
      }
    }
    return { out, w, h };
  }
  const uploads = new Set();
  let uploadError = null;
  async function flush(room = 0) {
    while (uploads.size > room) await Promise.race(uploads);
    if (uploadError) { const error = uploadError; uploadError = null; throw error; }
  }
  async function send(url, body) {
    const reply = await realFetch(url, { method: 'POST', body });
    if (!reply.ok) throw new Error(`the frame receiver refused: ${(await reply.text()).slice(0, 400)}`);
  }

  window.gpuVideo = {
    /** Resolves when the page can open a shot. */
    async ready(timeoutMs = 300_000) {
      const began = realNow();
      for (let quiet = 0; quiet < 3;) {
        if (realNow() - began > timeoutMs) throw new Error(`the page is not ready: ${JSON.stringify({ hooks: !!window.gpuVideoHooks, canvas: contexts.size, pending: pending() })}`);
        await sleep(30);
        const have = (!config.requireHooks || window.gpuVideoHooks) && (contexts.size > 0 || hooks().readPixels);
        if (have && hooks().ready) await Promise.race([hooks().ready, sleep(timeoutMs)]);
        quiet = have && !Object.keys(pending()).length ? quiet + 1 : 0;
      }
      return this.info();
    },
    info() {
      const found = target();
      return { hooks: Object.keys(hooks()), canvas: found && { type: found.type, width: found.canvas.width, height: found.canvas.height }, canvases: contexts.size, offscreen, pending: pending() };
    },
    /** Opens a shot at its first moment. On a page that is used again, `load` has to put the page back to how it starts. */
    async open(next, rate, rehearse = 0) {
      if (next.data && !hooks().load) throw new Error(`shot ${next.id} has "data" but the page has no gpuVideoHooks.load`);
      // Every opening gets its own random sequence, the same in every run. Starting the page's sequence again would repeat values libraries take as
      // unique: three.js makes object ids from Math.random, and two objects with one id break its shader cache.
      const begin = async () => {
        const nth = (openings.get(next.id) ?? 0) + 1;
        openings.set(next.id, nth);
        seedRandom([...`${next.seed ?? config.seed ?? 1}/${next.id}/${nth}`].reduce((h, c) => Math.imul(h ^ c.charCodeAt(0), 0x01000193), 0x811c9dc5));
        timers.clear(); virtualMs = START_MS;
        await hooks().load?.(next);
      };
      shot = next; fps = rate;
      await begin();
      opened = true;
      // Some scenes are put together a piece per drawn frame. Draw the opening once and open the shot again: what was built stays.
      if (rehearse && hooks().load) { for (let k = 0; k < rehearse; k++) await moment(k, 0, k % 5 === 4 && !config.allowEmptyFrames); await begin(); }
    },
    /** Frames from..to. Kept frames go to `url`; uploads overlap the drawing of later frames. */
    async draw({ from, to, keep = true, url = null, hashes = false }) {
      const n = config.subframes ?? 1, out = [];
      for (let k = from; k < to; k++) {
        const began = realNow();
        let image = null;
        for (let s = 0; s < n; s++) { const one = await moment(k, s, keep); if (one) image = n > 1 ? blend(one, s, n) : one; }
        if (!keep) continue;
        const drawn = realNow();
        if (url) {
          const { out: small, w, h } = pack(image);
          await flush(2);                         // up to three at once; the receiver puts them in order
          const upload = send(`${url}&n=${k}&w=${w}&h=${h}&from=${image.width}x${image.height}&flip=${image.flip ? 1 : 0}`, new Blob([small]))
            .catch(error => { uploadError ??= error; }).finally(() => uploads.delete(upload));
          uploads.add(upload);
        }
        out.push({ frame: k, ms: Math.round(drawn - began), draws, ...(hashes ? { hash: hash(image.data), width: image.width, height: image.height } : {}) });
      }
      return out;
    },
    flush: () => flush(),
    /** The shot's own sound from `gpuVideoHooks.audio(shot, seconds)`: an AudioBuffer (OfflineAudioContext). */
    async sound(seconds, url) {
      const made = await hooks().audio?.(shot, seconds);
      if (!made) return false;
      const channels = Math.min(2, made.numberOfChannels), all = Array.from({ length: channels }, (_, c) => made.getChannelData(c)), data = new Float32Array(made.length * channels);
      for (let i = 0; i < made.length; i++) for (let c = 0; c < channels; c++) data[i * channels + c] = all[c][i];
      await send(`${url}&rate=${made.sampleRate}&channels=${channels}`, new Blob([data]));
      return true;
    }
  };
})(__CONFIG__);
