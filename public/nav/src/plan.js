// The ride plan. The phone computes it before departure and hands it to the watch once (pure computation, no UI).
// The watch stores it and, while riding, matches its own GPS to the route to guide.
// Guidance keeps working even if the phone-watch link drops midway.
//
// Speed: cap at sqrt(A_LAT*R) from curve radius R so lateral acceleration stays under A_LAT.
// Then smooth the caps forward/backward so braking (A_BRAKE) and acceleration (A_ACC) are not abrupt.
import { bearing, distance, findCurves, lineIndex, measure, nearestOnLine, pointAt, radiusOf, turn, turnAround, turnProfile } from "./geo.js";

export const STEP = 5; // spacing of speed points (m)
export const V_MIN = 1.5; // minimum speed so we never stall (m/s)
export const V_MAX = 45 / 3.6;
const A_LAT = 2.5;
const A_BRAKE = 2.0;
const A_ACC = 1.3;
const TURN_OVER_CURVE = 40; // curves within this distance (m) of a junction turn are merged into the turn

/** Speed (m/s) at each STEP point */
export function speedProfile(coords) {
  const prof = turnProfile(coords, STEP);
  const n = prof.pts.length;
  const v = new Float64Array(n);
  for (let i = 0; i < n; i++) v[i] = Math.min(V_MAX, Math.sqrt(A_LAT * radiusOf(turnAround(prof, i, 15), 30)));
  v[0] = 0;
  v[n - 1] = 0;
  for (let i = n - 2; i >= 0; i--) v[i] = Math.min(v[i], Math.sqrt(v[i + 1] ** 2 + 2 * A_BRAKE * STEP));
  for (let i = 1; i < n; i++) v[i] = Math.min(v[i], Math.sqrt(v[i - 1] ** 2 + 2 * A_ACC * STEP));
  return v;
}

/** Time (s) from the start to each STEP point */
export function timeProfile(v) {
  const t = new Float64Array(v.length);
  for (let i = 1; i < v.length; i++) t[i] = t[i - 1] + STEP / Math.max(V_MIN, (v[i - 1] + v[i]) / 2);
  return t;
}

/** Look up a STEP-spaced value at s meters. The last interval is shorter than STEP, so divide by the actual length */
export function atStep(arr, s, length) {
  const i = Math.max(0, Math.min(arr.length - 2, Math.floor(s / STEP)));
  const seg = Math.min(STEP, length - i * STEP);
  const k = seg > 0 ? Math.max(0, Math.min(1, (s - i * STEP) / seg)) : 1;
  return arr[i] + (arr[i + 1] - arr[i]) * k;
}

/** Curve severity: radius under 20m is a hairpin, under 35m is sharp */
export const kindOf = (radius) => (radius < 20 ? "hair" : radius < 35 ? "sharp" : "curve");

/**
 * Guidance points, ordered by distance from the start.
 * kind is curve/sharp/hair (curve severity) or turn (turn at a junction). dir is "L" or "R".
 * Curves near a junction turn are merged into the turn (never announce the same spot twice).
 */
export function maneuvers(coords, turns = []) {
  const list = turns.map((t) => ({ s: t.s, kind: "turn", dir: t.dir > 0 ? "R" : "L" }));
  for (const c of findCurves(coords)) {
    if (turns.some((t) => Math.abs(t.s - c.s) <= TURN_OVER_CURVE)) continue;
    list.push({ s: c.s, kind: kindOf(c.radius), dir: c.turn > 0 ? "R" : "L" });
  }
  return list.sort((a, b) => a.s - b.s);
}

const ROUTER_BACK = 50; // a router turn is searched from this far (m) before the previous one onward (turns come in route order)
const TURN_MERGE = 30; // junction turns found from OSM within this distance (m) of a router turn are the same turn

/**
 * Turns from the route planner (GPX waypoints from scripts/route.mjs: { coord, dir }), placed on the route as { s, dir, angle }.
 * The planner knows every junction where the route leaves the road (T-junctions, forks), which the OSM side-road rule
 * ("going straight would enter a side road") misses. Searched in order along the route, so a route passing a spot twice is fine.
 */
export function routerTurns(coords, wpts) {
  const line = measure(coords);
  const out = [];
  let from = 0;
  for (const w of wpts) {
    const n = nearestOnLine(line, w.coord, from - ROUTER_BACK);
    if (n.d > 10) continue; // not on this route
    from = n.s;
    const inB = bearing(pointAt(line, n.s - 30).coord, pointAt(line, n.s).coord);
    const outB = bearing(pointAt(line, n.s).coord, pointAt(line, n.s + 30).coord);
    out.push({ s: Math.round(n.s), dir: w.dir, angle: Math.round(turn(inB, outB)) });
  }
  return out;
}

/** Router turns plus the OSM junction turns that are not near one of them, in route order */
export function mergeTurns(router, junction) {
  const extra = junction.filter((t) => !router.some((r) => Math.abs(r.s - t.s) <= TURN_MERGE));
  return [...router, ...extra].sort((a, b) => a.s - b.s);
}

/**
 * The plan handed to the watch. It can guide from this alone (no network, no phone link while riding).
 *   route     ... route [[lon, lat], ...]
 *   time      ... expected time (s) to reach each route point; used for the arrival time
 *   maneuvers ... guidance points { s, kind, dir }
 *   branches  ... stubs of side roads at junctions (drawn thin on the map so turns are recognizable)
 *   network   ... road network around the route (when off route, the watch draws nearby roads and searches them for a way back).
 *                { nodes: [[lon, lat], ...], edges: [[a, b, oneway, roadClass, [intermediate points...]], ...], onRoute: [[node, s], ...] }.
 *                onRoute: nodes lying on the route and their position along it (candidate rejoin points for the watch)
 */
export function buildPlan({ name, coords, turns = [], branches = [], network = null }) {
  // Round the route to 0.1m and compute on the rounded line (so the watch's distances match the maneuver positions)
  const r6 = ([x, y]) => [Math.round(x * 1e6) / 1e6, Math.round(y * 1e6) / 1e6];
  const r5 = ([x, y]) => [Math.round(x * 1e5) / 1e5, Math.round(y * 1e5) / 1e5]; // side roads are only drawn, so 1m precision is enough
  const route = coords.map(r6);
  const line = measure(route);
  const t = timeProfile(speedProfile(route));
  const r1 = (n) => Math.round(n * 10) / 10;
  return {
    v: 1,
    name,
    route,
    time: line.cum.map((s) => r1(atStep(t, s, line.length))),
    maneuvers: maneuvers(route, turns).map((m) => ({ ...m, s: Math.round(m.s) })),
    branches: branches.map((b) => b.map(r5)),
    ...(network ? { network: { ...network, onRoute: onRoute(line, network) } } : {}),
  };
}

const ON_ROUTE = 3; // distance (m) within which a network node counts as on the route
const ALONG = 25; // a node counts as on the route only if a road within this angle (deg) of the route's incoming or outgoing heading connects to it

/**
 * Network nodes on the route, with their position s along it (0.1m units).
 * Only nodes joined by a road running along the route, so bridges/tunnels merely crossing over it are not picked up
 */
export function onRoute(line, network) {
  const out = [];
  const dirs = network.nodes.map(() => []); // outgoing headings of the roads connected to each node
  for (const [a, b, , , pts] of network.edges) {
    const path = [network.nodes[a], ...pts, network.nodes[b]];
    const away = (from, list) => list.find((p) => distance(from, p) >= 5) ?? list[list.length - 1];
    dirs[a].push(bearing(path[0], away(path[0], path.slice(1))));
    dirs[b].push(bearing(path[path.length - 1], away(path[path.length - 1], path.slice(0, -1).reverse())));
  }
  const index = lineIndex([line]); // exact within 50m; only nodes within ON_ROUTE matter
  network.nodes.forEach((p, i) => {
    const n = index.nearest(p);
    if (n.d > ON_ROUTE) return;
    // heading back toward the route start and heading onward (at a turn junction these two differ)
    const here = pointAt(line, n.s).coord;
    const back = bearing(here, pointAt(line, n.s - 10).coord);
    const ahead = bearing(here, pointAt(line, n.s + 10).coord);
    const along = dirs[i].some((d) => Math.abs(turn(back, d)) <= ALONG || Math.abs(turn(ahead, d)) <= ALONG);
    if (along) out.push([i, Math.round(n.s * 10) / 10]);
  });
  return out;
}
