// Graphics cards and the browser. A plain headless Chromium may draw on the CPU: this picks a real card, checks it, and refuses software rendering.
import { chromium } from 'playwright';
import { execFileSync } from 'node:child_process';
import { closeSync, mkdirSync, openSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { lowPriority } from './media.mjs';

const SOFTWARE = /swiftshader|microsoft basic|llvmpipe|software|warp|subzero/i;

/** Windows adapters, largest memory first: { name, vendor, vramGB, luid }. The LUID changes when a driver reloads, so it is read every time. */
export function listGpus() {
  if (process.platform !== 'win32') return [];
  const script = `$r = foreach ($k in Get-ChildItem 'HKLM:\\SOFTWARE\\Microsoft\\DirectX') { $p = Get-ItemProperty $k.PSPath
    if ($p.Description -and $p.AdapterLuid) { $l = [int64]$p.AdapterLuid; [pscustomobject]@{ name = $p.Description; vendor = [int]$p.VendorId; vram = [uint64]$p.DedicatedVideoMemory; hi = [int64]($l -shr 32); lo = [int64]($l -band [int64]4294967295) } } }
    ConvertTo-Json -Compress @($r)`;
  let rows;
  try { rows = [JSON.parse(execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { encoding: 'utf8', timeout: 30_000, windowsHide: true }))].flat(); } catch { return []; }
  const seen = new Set();
  return rows.map(r => ({ name: r.name, vendor: { 0x1002: 'amd', 0x10de: 'nvidia', 0x8086: 'intel', 0x1414: 'microsoft' }[r.vendor] ?? 'other', vramGB: Math.round(r.vram / 2 ** 30 * 10) / 10, luid: `${r.hi},${r.lo}` }))
    .filter(g => g.luid !== '0,0' && g.vendor !== 'microsoft' && !SOFTWARE.test(g.name) && !seen.has(g.luid) && seen.add(g.luid))
    .sort((a, b) => b.vramGB - a.vramGB);
}
/** `auto` (the browser's own choice), `amd`, `nvidia`, `intel`, part of a name, or an index into listGpus(). */
export function pickGpu(spec = 'auto', gpus = listGpus()) {
  if (spec === 'auto') return null;
  const found = /^\d+$/.test(spec) ? gpus[Number(spec)] : gpus.find(g => g.vendor === spec.toLowerCase() || g.name.toLowerCase().includes(spec.toLowerCase()));
  if (!found) throw new Error(process.platform === 'win32' ? `no card "${spec}": ${gpus.map((g, i) => `${i} ${g.name}`).join(', ')}` : `choosing a card by name works on Windows only; use "auto" and your system's own selection (DRI_PRIME, CUDA/VK device variables)`);
  return found;
}

const claims = new Set(), drop = file => { try { unlinkSync(file); } catch { /* gone */ } claims.delete(file); };
process.once('exit', () => { for (const file of claims) drop(file); });
const alive = pid => { try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } };
/** A browser profile nobody else is using. It is kept between runs: its shader cache makes later loads several times faster. */
function claimProfile(name) {
  const root = process.env.GPU_VIDEO_PROFILES || join(homedir(), '.cache', 'gpu-video');
  mkdirSync(root, { recursive: true });
  for (let slot = 0; slot < 32; slot++) {
    const dir = join(root, `${name.toLowerCase().replace(/[^a-z0-9]+/g, '-')}-${slot}`), claim = `${dir}.claim`;
    for (let tries = 0; tries < 2; tries++) {
      try { const fd = openSync(claim, 'wx'); writeFileSync(fd, String(process.pid)); closeSync(fd); claims.add(claim); return { dir, claim }; } catch (error) {
        if (error.code !== 'EEXIST') throw error;
        let owner = 0;
        try { owner = Number(readFileSync(claim, 'utf8')); } catch { /* just removed */ }
        if (!owner || alive(owner)) break;
        drop(claim);
      }
    }
  }
  throw new Error(`no free browser profile under ${root}`);
}

/** Opens Chromium on a card. Returns { context, renderer: { webgl, webgpu }, close }. */
export async function openBrowser({ gpu = 'auto', width, height, supersample = 1, allowSoftware = false }) {
  const card = pickGpu(gpu), profile = claimProfile(card?.name ?? 'auto');
  const angle = { win32: 'd3d11', darwin: 'metal', linux: 'vulkan' }[process.platform];
  const args = ['--enable-gpu', '--ignore-gpu-blocklist', '--enable-unsafe-webgpu', '--mute-audio', '--autoplay-policy=no-user-gesture-required', ...(angle ? [`--use-angle=${angle}`] : []),
    ...(process.platform === 'linux' ? ['--enable-features=Vulkan'] : []), ...(card ? [`--use-adapter-luid=${card.luid}`] : [])];
  // `channel: chromium` is the full browser in its new headless mode; the smaller headless shell has no WebGPU.
  const context = await chromium.launchPersistentContext(profile.dir, { channel: 'chromium', headless: true, args, viewport: { width, height }, deviceScaleFactor: supersample, bypassCSP: true })
    .catch(error => { drop(profile.claim); throw new Error(/Executable doesn't exist/.test(error.message) ? 'this Playwright has no browser yet: npx playwright install chromium' : error.message); });
  const close = async () => { await Promise.race([context.close().catch(() => undefined), new Promise(r => setTimeout(r, 15_000).unref())]); drop(profile.claim); };
  try {
    const page = await context.newPage();
    await page.route('http://localhost/gpu-video-probe', route => route.fulfill({ contentType: 'text/html', body: '<canvas></canvas>' }));
    await page.goto('http://localhost/gpu-video-probe');   // WebGPU needs a secure origin, which about:blank is not
    const renderer = await page.evaluate(async () => {
      const gl = document.querySelector('canvas').getContext('webgl2'), ext = gl?.getExtension('WEBGL_debug_renderer_info');
      const adapter = await navigator.gpu?.requestAdapter({ powerPreference: 'high-performance' }).catch(() => null);
      return { webgl: gl ? String(gl.getParameter(ext ? ext.UNMASKED_RENDERER_WEBGL : gl.RENDERER)) : null, webgpu: adapter ? [adapter.info.vendor, adapter.info.architecture, adapter.info.description].filter(Boolean).join(' ') : null };
    });
    await page.close();
    if ((!renderer.webgl || SOFTWARE.test(renderer.webgl)) && !allowSoftware) throw new Error(`the browser draws on the CPU (${renderer.webgl ?? 'no WebGL'}); --allow-software accepts that`);
    if (card && renderer.webgl && !renderer.webgl.toLowerCase().includes(card.vendor)) throw new Error(`asked for ${card.name}, got ${renderer.webgl}`);
    // The browser starts at above normal priority and a cold load compiles shaders on every core.
    const session = await context.browser()?.newBrowserCDPSession().catch(() => null);
    if (session) { const { processInfo } = await session.send('SystemInfo.getProcessInfo').catch(() => ({ processInfo: [] })); for (const { id } of processInfo) lowPriority({ pid: id }); await session.detach().catch(() => undefined); }
    return { context, renderer, card, close };
  } catch (error) { await close(); throw error; }
}
