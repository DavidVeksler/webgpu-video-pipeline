// A camera path at constant speed through key positions: centripetal Catmull-Rom, sampled by arc length. No dependency; for use inside a page.
//   const path = cameraPath([{ position: [0, 2, 9], target: [0, 1, 0] }, ...], { ease: 0.1 });
//   const { position, target, fov } = path.at(t / seconds);       // 0..1
const lerp = (a, b, x) => a.map((v, i) => v + (b[i] - v) * x);
const distance = (a, b) => Math.hypot(...a.map((v, i) => v - b[i]));

function spline(points, i, x) {
  const p1 = points[i], p2 = points[i + 1], p0 = points[i - 1] ?? lerp(p1, p2, -1), p3 = points[i + 2] ?? lerp(p1, p2, 2);
  const step = (a, b) => Math.max(1e-6, Math.sqrt(distance(a, b)));
  const t1 = step(p0, p1), t2 = t1 + step(p1, p2), t3 = t2 + step(p2, p3), t = t1 + (t2 - t1) * x;
  const mix = (a, b, ta, tb) => a.map((v, k) => (v * (tb - t) + b[k] * (t - ta)) / (tb - ta));
  const a1 = mix(p0, p1, 0, t1), a2 = mix(p1, p2, t1, t2), a3 = mix(p2, p3, t2, t3);
  return mix(mix(a1, a2, 0, t2), mix(a2, a3, t1, t3), t1, t2);
}

/** `ease`: the share of the path over which it starts and stops, 0 (constant speed throughout, best under a dissolve) to 0.5. */
export function cameraPath(keys, { ease = 0, samples = 200 } = {}) {
  if (keys.length < 2) throw new Error('a camera path needs two keys');
  const points = keys.map(k => k.position), table = [{ at: 0, i: 0, x: 0 }];
  let last = points[0], length = 0;
  for (let i = 0; i < keys.length - 1; i++) for (let s = 1; s <= samples; s++) {
    const p = spline(points, i, s / samples);
    length += distance(p, last); last = p;
    table.push({ at: length, i, x: s / samples });
  }
  const eased = u => {
    if (!ease) return u;
    const v = 1 / (1 - ease);
    return u < ease ? v * u * u / (2 * ease) : u > 1 - ease ? 1 - v * (1 - u) ** 2 / (2 * ease) : v * (u - ease / 2);
  };
  return {
    length,
    at(u) {
      const s = eased(Math.min(1, Math.max(0, u)));
      let i, x;
      if (length < 1e-9) { const f = s * (keys.length - 1); i = Math.min(keys.length - 2, Math.floor(f)); x = f - i; }   // a pan from one place
      else {
        let lo = 0, hi = table.length - 1;
        while (hi - lo > 1) { const mid = (lo + hi) >> 1; if (table[mid].at <= s * length) lo = mid; else hi = mid; }
        const a = table[lo], b = table[hi], from = a.i === b.i ? a.x : 0;
        i = b.i; x = from + (b.x - from) * (b.at > a.at ? (s * length - a.at) / (b.at - a.at) : 0);
      }
      const targets = keys.every(k => k.target), fov = keys.every(k => k.fov);
      return { position: spline(points, i, x), ...(targets ? { target: spline(keys.map(k => k.target), i, x) } : {}), ...(fov ? { fov: keys[i].fov + (keys[i + 1].fov - keys[i].fov) * x } : {}) };
    }
  };
}
