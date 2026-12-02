// Lat/lon math (distance, bearing, curves, slicing, thinning). Used by the browser and scripts/fetch-roads.mjs.
// Coordinates are GeoJSON-style [lon, lat]. Bearings are degrees clockwise from north.

const EARTH = 6371008.8;
const toRad = (d) => (d * Math.PI) / 180;
const toDeg = (r) => (r * 180) / Math.PI;

export function distance(a, b) {
  const dLat = toRad(b[1] - a[1]);
  const dLon = toRad(b[0] - a[0]);
  const s = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(a[1])) * Math.cos(toRad(b[1])) * Math.sin(dLon / 2) ** 2;
  return 2 * EARTH * Math.asin(Math.min(1, Math.sqrt(s)));
}

export function bearing(a, b) {
  const p1 = toRad(a[1]);
  const p2 = toRad(b[1]);
  const dl = toRad(b[0] - a[0]);
  const y = Math.sin(dl) * Math.cos(p2);
  const x = Math.cos(p1) * Math.sin(p2) - Math.sin(p1) * Math.cos(p2) * Math.cos(dl);
  return (toDeg(Math.atan2(y, x)) + 360) % 360;
}

// Angle turning from heading a to heading b (-180 to 180, clockwise positive)
export const turn = (a, b) => ((b - a + 540) % 360) - 180;

const lerp = (a, b, t) => [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t];

// Make a line addressable by distance from its start
export function measure(coords) {
  const cum = [0];
  for (let i = 1; i < coords.length; i++) cum.push(cum[i - 1] + distance(coords[i - 1], coords[i]));
  return { coords, cum, length: cum[cum.length - 1] };
}

// Point s meters from the start. i is the start of the segment holding it; pass it back as hint on the next call for a faster search
export function pointAt(line, s, hint = 0) {
  const { coords, cum, length } = line;
  if (coords.length < 2) return { coord: coords[0], i: 0 };
  s = Math.max(0, Math.min(length, s));
  let i = Math.max(0, Math.min(hint, cum.length - 2));
  while (i > 0 && cum[i] > s) i--;
  while (i < cum.length - 2 && cum[i + 1] < s) i++;
  const seg = cum[i + 1] - cum[i];
  return { coord: lerp(coords[i], coords[i + 1], seg > 0 ? (s - cum[i]) / seg : 0), i };
}

// Slice the part from s0 to s1 meters
export function slice(line, s0, s1) {
  const a = pointAt(line, s0);
  const b = pointAt(line, s1, a.i);
  return [a.coord, ...line.coords.slice(a.i + 1, b.i + 1), b.coord];
}

// Resample at even spacing (step meters)
export function resample(coords, step) {
  const line = measure(coords);
  const n = Math.max(1, Math.floor(line.length / step));
  const out = [];
  let hint = 0;
  for (let k = 0; k <= n; k++) {
    const p = pointAt(line, k * step, hint);
    hint = p.i;
    out.push(p.coord);
  }
  if (line.length - n * step > step * 0.3) out.push(coords[coords.length - 1]);
  return out;
}

// Cumulative heading change at each point, every step meters (clockwise positive; keeps counting past 180 degrees)
export function turnProfile(coords, step = 5) {
  const pts = resample(coords, step);
  const cum = [0];
  let prev = null;
  for (let i = 0; i < pts.length - 1; i++) {
    const h = bearing(pts[i], pts[i + 1]);
    if (i > 0) cum.push(cum[cum.length - 1] + turn(prev, h));
    prev = h;
  }
  cum.push(cum[cum.length - 1]);
  return { pts, step, cum };
}

// Heading change within half meters either side of point i (right positive)
export function turnAround(profile, i, half = 20) {
  const k = Math.max(1, Math.round(half / profile.step));
  const n = profile.cum.length - 1;
  return profile.cum[Math.min(n, i + k)] - profile.cum[Math.max(0, i - k)];
}

// Curve radius (m) estimated from the heading change; arc is the length it was measured over
export const radiusOf = (turnDeg, arc) => arc / Math.max(1e-6, toRad(Math.abs(turnDeg)));

// Tight curve locations: where heading changes by more than minTurn degrees within 20m either side, reduced to one per gap meters
export function findCurves(coords, { minTurn = 45, half = 20, gap = 60 } = {}) {
  const profile = turnProfile(coords, 5);
  const cands = [];
  for (let i = 0; i < profile.pts.length; i++) {
    const t = turnAround(profile, i, half);
    if (Math.abs(t) >= minTurn) cands.push({ i, t });
  }
  cands.sort((a, b) => Math.abs(b.t) - Math.abs(a.t));
  const taken = [];
  for (const c of cands) {
    if (taken.some((o) => Math.abs(o.i - c.i) * profile.step < gap)) continue;
    taken.push(c);
  }
  return taken
    .sort((a, b) => a.i - b.i)
    .map(({ i, t }) => ({
      coord: profile.pts[i],
      s: i * profile.step,
      turn: t,
      radius: radiusOf(t, half * 2),
    }));
}

// Project the line to planar meters and drop points that deviate less than tolerance meters (Douglas-Peucker)
export function simplify(coords, tolerance) {
  if (coords.length <= 2) return coords;
  const lat0 = toRad(coords[0][1]);
  const xy = coords.map(([lon, lat]) => [lon * 111320 * Math.cos(lat0), lat * 110540]);
  const keep = new Uint8Array(coords.length);
  keep[0] = keep[coords.length - 1] = 1;
  const stack = [[0, coords.length - 1]];
  const tol2 = tolerance * tolerance;
  while (stack.length) {
    const [a, b] = stack.pop();
    const [ax, ay] = xy[a];
    const [bx, by] = xy[b];
    const dx = bx - ax;
    const dy = by - ay;
    const len2 = dx * dx + dy * dy || 1;
    let worst = -1;
    let worstD = tol2;
    for (let i = a + 1; i < b; i++) {
      const t = Math.max(0, Math.min(1, ((xy[i][0] - ax) * dx + (xy[i][1] - ay) * dy) / len2));
      const ex = ax + dx * t - xy[i][0];
      const ey = ay + dy * t - xy[i][1];
      const d = ex * ex + ey * ey;
      if (d > worstD) {
        worstD = d;
        worst = i;
      }
    }
    if (worst > 0) {
      keep[worst] = 1;
      stack.push([a, worst], [worst, b]);
    }
  }
  return coords.filter((_, i) => keep[i]);
}

// Nearest point on the line to point p. s is the distance from the start, d the distance from p (m).
// Can search only the from-to meter range (e.g. matching a GPS fix near the previous match)
export function nearestOnLine(line, p, from = -Infinity, to = Infinity) {
  const { coords, cum } = line;
  const kx = 111320 * Math.cos(toRad(p[1]));
  const ky = 110540;
  let best = { s: 0, d: Infinity };
  for (let i = 0; i < coords.length - 1; i++) {
    if (cum[i + 1] < from || cum[i] > to) continue;
    const ax = (coords[i][0] - p[0]) * kx;
    const ay = (coords[i][1] - p[1]) * ky;
    const dx = (coords[i + 1][0] - coords[i][0]) * kx;
    const dy = (coords[i + 1][1] - coords[i][1]) * ky;
    const len2 = dx * dx + dy * dy;
    const t = len2 > 0 ? Math.max(0, Math.min(1, -(ax * dx + ay * dy) / len2)) : 0;
    const d = Math.hypot(ax + dx * t, ay + dy * t);
    if (d < best.d) best = { s: cum[i] + t * (cum[i + 1] - cum[i]), d };
  }
  return best;
}

/**
 * Fast distance (m) to the route for many points: the route sampled every `step` m, binned in a grid of `cell` m.
 * Off by at most step/2; points farther than `cell` get Infinity. Returns (lon, lat) => d.
 */
export function routeDistance(coords, cell, step = 20) {
  const lat0 = coords.reduce((s, c) => s + c[1], 0) / coords.length;
  const kx = 111320 * Math.cos(toRad(lat0));
  const ky = 110540;
  const grid = new Map();
  for (const [lon, lat] of resample(coords, step)) {
    const x = lon * kx;
    const y = lat * ky;
    const k = `${Math.floor(x / cell)},${Math.floor(y / cell)}`;
    if (!grid.has(k)) grid.set(k, []);
    grid.get(k).push(x, y);
  }
  return (lon, lat) => {
    const x = lon * kx;
    const y = lat * ky;
    const cx = Math.floor(x / cell);
    const cy = Math.floor(y / cell);
    let best = Infinity;
    for (let i = -1; i <= 1; i++) {
      for (let j = -1; j <= 1; j++) {
        const pts = grid.get(`${cx + i},${cy + j}`);
        if (pts) for (let k = 0; k < pts.length; k += 2) best = Math.min(best, (pts[k] - x) ** 2 + (pts[k + 1] - y) ** 2);
      }
    }
    return Math.sqrt(best);
  };
}

/** Nearest distance (m) of a polyline to the route, given dist from routeDistance; long segments are sampled every `step` m */
export function lineDistance(dist, line, step = 20) {
  let d = Infinity;
  for (let i = 0; i < line.length && d > 0; i++) {
    d = Math.min(d, dist(line[i][0], line[i][1]));
    if (i === 0) continue;
    const [ax, ay] = line[i - 1];
    const [bx, by] = line[i];
    const n = Math.floor(distance(line[i - 1], line[i]) / step);
    for (let j = 1; j <= n; j++) d = Math.min(d, dist(ax + ((bx - ax) * j) / (n + 1), ay + ((by - ay) * j) / (n + 1)));
  }
  return d;
}

/**
 * Grid index of polyline segments (cell m), for nearest-point queries near the lines.
 * lines: measured lines (measure()). nearest(p) -> { d, s, k } like nearestOnLine, k = which line.
 * Only segments in the 3x3 cells around p are tried, so a point farther than `cell` m from every line gets d = Infinity.
 */
export function lineIndex(lines, cell = 50) {
  const all = lines.flatMap((l) => l.coords);
  const lat0 = all.reduce((s, c) => s + c[1], 0) / Math.max(1, all.length);
  const kx = 111320 * Math.cos(toRad(lat0));
  const ky = 110540;
  const grid = new Map();
  lines.forEach((l, k) => {
    for (let i = 0; i < l.coords.length - 1; i++) {
      const [ax, ay] = l.coords[i];
      const [bx, by] = l.coords[i + 1];
      const x0 = Math.floor((Math.min(ax, bx) * kx) / cell);
      const x1 = Math.floor((Math.max(ax, bx) * kx) / cell);
      const y0 = Math.floor((Math.min(ay, by) * ky) / cell);
      const y1 = Math.floor((Math.max(ay, by) * ky) / cell);
      for (let x = x0; x <= x1; x++) {
        for (let y = y0; y <= y1; y++) {
          const key = `${x},${y}`;
          if (!grid.has(key)) grid.set(key, []);
          grid.get(key).push(k, i);
        }
      }
    }
  });
  const nearest = (p) => {
    const cx = Math.floor((p[0] * kx) / cell);
    const cy = Math.floor((p[1] * ky) / cell);
    let best = { s: 0, d: Infinity, k: -1 };
    for (let gx = cx - 1; gx <= cx + 1; gx++) {
      for (let gy = cy - 1; gy <= cy + 1; gy++) {
        const segs = grid.get(`${gx},${gy}`);
        if (!segs) continue;
        for (let j = 0; j < segs.length; j += 2) {
          const { coords, cum } = lines[segs[j]];
          const i = segs[j + 1];
          const ax = (coords[i][0] - p[0]) * kx;
          const ay = (coords[i][1] - p[1]) * ky;
          const dx = (coords[i + 1][0] - coords[i][0]) * kx;
          const dy = (coords[i + 1][1] - coords[i][1]) * ky;
          const len2 = dx * dx + dy * dy;
          const t = len2 > 0 ? Math.max(0, Math.min(1, -(ax * dx + ay * dy) / len2)) : 0;
          const d = Math.hypot(ax + dx * t, ay + dy * t);
          if (d < best.d) best = { s: cum[i] + t * (cum[i + 1] - cum[i]), d, k: segs[j] };
        }
      }
    }
    return best;
  };
  return { nearest };
}
