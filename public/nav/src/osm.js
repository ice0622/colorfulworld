// Roads around a route from OpenStreetMap (Overpass API), turned into side-road stubs / junction turns (branches)
// and the road network around the route (network), then into the plan for the watch (planFromRoute).
// Pure apart from fetch, so the browser and Node (scripts/make-plan.mjs etc.) share it.
import { bearing, distance, lineDistance, lineIndex, measure, nearestOnLine, pointAt, resample, routeDistance, simplify, turn } from "./geo.js";
import { buildPlan, mergeTurns, routerTurns } from "./plan.js";

// overpass-api.de answers pages on *.vercel.app with 406 and no CORS headers, so browsers move on to the mirrors
export const SERVERS = [
  "https://overpass-api.de/api/interpreter",
  "https://maps.mail.ru/osm/tools/overpass/api/interpreter",
  "https://overpass.private.coffee/api/interpreter",
];
const BUSY = [429, 502, 503, 504];
const WAITS = [15, 30, 60]; // seconds to wait before another round when every server was busy

const sleep = (ms, signal) =>
  new Promise((resolve, reject) => {
    const t = setTimeout(resolve, ms);
    signal?.addEventListener("abort", () => (clearTimeout(t), reject(signal.reason)), { once: true });
  });

/**
 * Runs an Overpass query. Tries each server in turn; when all are busy, waits and tries again.
 * opts: { headers (Node only: browsers can't set User-Agent), signal, onStatus(text) for progress }
 */
export async function overpass(query, { headers, signal, onStatus } = {}) {
  let last = "";
  for (let round = 0; round <= WAITS.length; round++) {
    let busy = false;
    for (const url of SERVERS) {
      let res;
      try {
        // form-urlencoded is a CORS-safelisted type, so the browser sends no preflight
        res = await fetch(url, { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded", ...headers }, body: new URLSearchParams({ data: query }), signal });
      } catch (e) {
        if (signal?.aborted) throw e;
        last = `${new URL(url).host} につながりません`; // network error or refused CORS
        continue;
      }
      if (res.ok) {
        const json = await res.json().catch(() => null);
        // A query that ran out of time still answers 200, with a remark
        if (json && !/runtime error/i.test(json.remark ?? "")) return json;
        busy = true;
        last = `${new URL(url).host} が途中で止まりました`;
      } else if (BUSY.includes(res.status)) {
        busy = true;
        last = `${new URL(url).host} が混んでいます（${res.status}）`;
      } else {
        last = `${new URL(url).host} が ${res.status} を返しました`;
        if (res.status === 400) throw new Error(`Overpass が問い合わせを受け付けませんでした（400）`);
      }
    }
    if (!busy || round === WAITS.length) break;
    onStatus?.(`${last}。${WAITS[round]} 秒待って取り直します`);
    await sleep(WAITS[round] * 1000, signal);
  }
  throw new Error(`OpenStreetMap の道を取れませんでした：${last}`);
}

// Overpass "around" takes lat,lon pairs. Thinned because too many points make it slow
const aroundOf = (coords, tolerance) => simplify(coords, tolerance).flatMap(([lon, lat]) => [lat.toFixed(5), lon.toFixed(5)]).join(",");

// ---- Side roads and junction turns ----

const ON = 6; // distance (m) within which a point counts as on the route
export const NEAR = 25; // side roads are looked for among the roads within this distance (m) of the route
const STUB = 150; // length to cut each side road (m)
const AWAY = 15; // only lines that leave the route by at least this much (m) count as side roads (excludes lines running along the route)
// Roads to draw. service (private grounds), track (forest roads) and path (footpaths) are excluded
const BRANCH_KINDS = "motorway|trunk|primary|secondary|tertiary|unclassified|residential|living_street|motorway_link|trunk_link|primary_link|secondary_link|tertiary_link";

const branchWays = (coords) => `way["highway"~"^(${BRANCH_KINDS})$"](around:${NEAR},${aroundOf(coords, 10)});`;

/** Query for roads within 25m of the route */
export const branchesQuery = (coords) => `[out:json][timeout:120];${branchWays(coords)}(._;>;);out body qt;`;

/**
 * Side roads touching the route, cut STUB meters from each junction, and junction turns.
 * - branches: side road stubs. Lines heading out from a junction point (sequences of [lon, lat])
 * - turns   : where the route bends more than 35 degrees and going straight would enter the side road
 * Junction: an OSM node within ON meters of the route shared by 2 or more fetched ways.
 * Grade-separated crossings (bridge/tunnel) share no node, so they are not junctions.
 */
export function extractBranches(coords, osm) {
  const line = measure(coords);
  const nodes = new Map();
  for (const e of osm.elements) if (e.type === "node") nodes.set(e.id, [e.lon, e.lat]);
  const ways = osm.elements.filter((e) => e.type === "way");
  const shared = new Map();
  for (const w of ways) for (const id of new Set(w.nodes)) shared.set(id, (shared.get(id) ?? 0) + 1);
  const index = lineIndex([line]); // exact within 50m, Infinity beyond (every threshold here is smaller)
  const near = new Map(); // nearest route position for each node
  const nearOf = (id) => {
    if (!near.has(id)) near.set(id, index.nearest(nodes.get(id)));
    return near.get(id);
  };
  const isJunction = (id) => nodes.has(id) && nearOf(id).d < ON && shared.get(id) >= 2;

  // From a junction, cut STUB meters outward along the road
  function stubFrom(w, i, step) {
    const out = [nodes.get(w.nodes[i])];
    let len = 0;
    let far = 0;
    for (let j = i + step; j >= 0 && j < w.nodes.length; j += step) {
      const p = nodes.get(w.nodes[j]);
      if (!p) break;
      const d = distance(out[out.length - 1], p);
      if (len + d >= STUB) {
        const t = (STUB - len) / d;
        const a = out[out.length - 1];
        out.push([a[0] + (p[0] - a[0]) * t, a[1] + (p[1] - a[1]) * t]);
        far = Math.max(far, index.nearest(out[out.length - 1]).d);
        break;
      }
      out.push(p);
      len += d;
      const n = nearOf(w.nodes[j]);
      far = Math.max(far, n.d);
      if (n.d < ON) break; // back on the route
    }
    return out.length >= 2 && far >= AWAY ? out : null;
  }

  const branches = [];
  const junctions = []; // { s, stub }
  for (const w of ways) {
    for (let i = 0; i < w.nodes.length; i++) {
      if (!isJunction(w.nodes[i])) continue;
      for (const step of [1, -1]) {
        const stub = stubFrom(w, i, step);
        if (!stub) continue;
        branches.push(stub);
        junctions.push({ s: nearOf(w.nodes[i]).s, stub });
      }
    }
  }

  const turns = [];
  for (const { s, stub } of junctions) {
    if (s < 30 || s > line.length - 30) continue;
    const inB = bearing(pointAt(line, s - 30).coord, pointAt(line, s).coord);
    const outB = bearing(pointAt(line, s).coord, pointAt(line, s + 30).coord);
    const angle = turn(inB, outB);
    const ahead = stub.find((p, k) => k > 0 && distance(stub[0], p) >= 20) ?? stub[stub.length - 1];
    if (Math.abs(angle) >= 35 && Math.abs(turn(inB, bearing(stub[0], ahead))) <= 30 && !turns.some((t) => Math.abs(t.s - s) < 30)) {
      turns.push({ s: Math.round(s), dir: angle > 0 ? 1 : -1, angle: Math.round(angle) });
    }
  }
  turns.sort((a, b) => a.s - b.s);

  const round = (n) => Math.round(n * 1e5) / 1e5;
  return { branches: branches.map((b) => b.map(([x, y]) => [round(x), round(y)])), turns, ways: ways.length };
}

// ---- Road network around the route ----

// How far each side of the route to include roads (m): half the route length, kept within these bounds.
// Minor roads (unclassified/residential) are the bulk of a town's roads, so they get a narrower band.
export const CORRIDOR = 1000;
export const CORRIDOR_MIN = 300;
export const MINOR_CORRIDOR = 300;
const TOLERANCE = 3; // tolerance when thinning road shapes (m)
// Road classes. The watch estimates travel time by index in this order (NETWORK_SPEEDS in src/plan.js)
export const CLASSES = [
  ["motorway", "trunk", "motorway_link", "trunk_link"],
  ["primary", "primary_link"],
  ["secondary", "secondary_link"],
  ["tertiary", "tertiary_link"],
  ["unclassified"],
  ["residential", "living_street"],
];
const MAJOR_KINDS = CLASSES.slice(0, 4).flat().join("|");
const MINOR_KINDS = CLASSES.slice(4).flat().join("|");
const DRIVE = `["access"!~"^(no|private)$"]["motor_vehicle"!~"^(no|private)$"]`;
const NO_ENTRY = /^(no|private)$/;
/** Same rule as DRIVE, for ways already fetched (the single plan query also brings private roads near the route) */
const drivable = (t = {}) => !NO_ENTRY.test(t.access ?? "") && !NO_ENTRY.test(t.motor_vehicle ?? "");

/** Corridor half-widths (m) for this route: { major, minor } */
export function corridorOf(coords) {
  const major = Math.round(Math.min(CORRIDOR, Math.max(CORRIDOR_MIN, measure(coords).length / 2)));
  return { major, minor: Math.min(MINOR_CORRIDOR, major) };
}

/**
 * The same choice as planQuery, for roads already at hand (src/roads.js): { keep(kind, noEntry, d), reach }.
 * kind is the index in CLASSES.flat(); d the way's distance (m) from the route
 */
export function corridorKeep(coords) {
  const { major, minor } = corridorOf(coords);
  const majorKinds = CLASSES.slice(0, 4).flat().length;
  return { keep: (kind, noEntry, d) => d <= NEAR || (!noEntry && d <= (kind < majorKinds ? major : minor)), reach: major };
}

const networkWays = (coords) => {
  const { major, minor } = corridorOf(coords);
  const around = aroundOf(coords, 30);
  return `way["highway"~"^(${MAJOR_KINDS})$"]${DRIVE}(around:${major},${around});way["highway"~"^(${MINOR_KINDS})$"]${DRIVE}(around:${minor},${around});`;
};

/** Query for drivable roads around the route (service, track, footpaths and access=no/private excluded) */
export const networkQuery = (coords) => `[out:json][timeout:180];(${networkWays(coords)});(._;>;);out body qt;`;

/** One query for both: the network roads plus every road within 25m (side roads). Overpass waits are per query, so one beats two */
export const planQuery = (coords) => `[out:json][timeout:180];(${networkWays(coords)}${branchWays(coords)});(._;>;);out body qt;`;

// oneway: 1 = only along the way (OSM node order), -1 = only against it, 0 = both
function onewayOf(t) {
  if (t.oneway === "no") return 0;
  if (t.oneway === "-1" || t.oneway === "reverse") return -1;
  if (["yes", "1", "true"].includes(t.oneway)) return 1;
  if (t.junction === "roundabout" || t.junction === "circular" || t.highway === "motorway") return 1;
  return 0;
}

/**
 * A graph split at junctions.
 * - nodes: junctions and dead-end points [lon, lat]
 * - edges: roads joining nodes [a, b, oneway, roadClass, [intermediate points...]]. oneway 1 means a to b only
 * Grade-separated crossings share no OSM node, so they are not connected.
 * Fragments not connected to the largest network (the one containing the route) are dropped.
 */
export function extractNetwork(osm) {
  const coord = new Map();
  for (const e of osm.elements) if (e.type === "node") coord.set(e.id, [e.lon, e.lat]);
  const ways = osm.elements.filter((e) => e.type === "way" && drivable(e.tags) && e.nodes.every((id) => coord.has(id)));

  // Split at nodes shared by 2 or more ways (junctions) and at way ends
  const uses = new Map();
  for (const w of ways) for (const id of w.nodes) uses.set(id, (uses.get(id) ?? 0) + 1);
  const raw = []; // { a, b, oneway, cls, pts }
  for (const w of ways) {
    const cls = CLASSES.findIndex((c) => c.includes(w.tags.highway));
    const ow = onewayOf(w.tags);
    const ids = ow === -1 ? [...w.nodes].reverse() : w.nodes;
    let start = 0;
    for (let i = 1; i < ids.length; i++) {
      if (i < ids.length - 1 && uses.get(ids[i]) < 2) continue;
      const pts = simplify(ids.slice(start, i + 1).map((id) => coord.get(id)), TOLERANCE).slice(1, -1);
      if (ids[start] !== ids[i] || pts.length > 0) raw.push({ a: ids[start], b: ids[i], oneway: ow !== 0 ? 1 : 0, cls, pts });
      start = i;
    }
  }

  // Keep only the largest connected network (the route lies in it)
  const parent = new Map();
  const find = (x) => {
    while (parent.get(x) !== x) {
      parent.set(x, parent.get(parent.get(x)));
      x = parent.get(x);
    }
    return x;
  };
  for (const e of raw) for (const id of [e.a, e.b]) if (!parent.has(id)) parent.set(id, id);
  for (const e of raw) parent.set(find(e.a), find(e.b));
  const size = new Map();
  for (const e of raw) size.set(find(e.a), (size.get(find(e.a)) ?? 0) + 1);
  const main = [...size.entries()].sort((x, y) => y[1] - x[1])[0][0];
  const kept = raw.filter((e) => find(e.a) === main);

  const index = new Map();
  const nodes = [];
  const round = (n) => Math.round(n * 1e5) / 1e5;
  const r5 = ([x, y]) => [round(x), round(y)];
  const idx = (id) => {
    if (!index.has(id)) {
      index.set(id, nodes.length);
      nodes.push(r5(coord.get(id)));
    }
    return index.get(id);
  };
  const edges = kept.map((e) => [idx(e.a), idx(e.b), e.oneway, e.cls, e.pts.map(r5)]);
  return { nodes, edges, ways: ways.length, dropped: raw.length - kept.length };
}

// ---- The plan for the watch ----

const FIT = 6; // a route point within this distance (m) of an OSM road counts as on it (same as junction detection)
export const START_CLASH = 60; // the watch searches the whole route within this distance (m) on its first fix (RouteMatcher.OFF_ROUTE)

/** Share of the route (sampled every 20m) lying within FIT meters of a fetched OSM road */
export function fitOf(coords, osm) {
  const at = new Map();
  for (const e of osm.elements) if (e.type === "node") at.set(e.id, [e.lon, e.lat]);
  const roads = osm.elements
    .filter((e) => e.type === "way")
    .map((w) => w.nodes.map((id) => at.get(id)).filter(Boolean))
    .filter((c) => c.length >= 2)
    .map(measure);
  const index = lineIndex(roads);
  const samples = resample(coords, 20);
  const near = samples.filter((p) => index.nearest(p).d <= FIT).length;
  return near / samples.length;
}

/** Parts of the route (away from the start) passing within START_CLASH m of the start, in km. The watch may take the start for them */
export function startClashes(coords) {
  const line = measure(coords);
  const out = [];
  // Walk the route and collect stretches near the start, excluding the first 300m
  let inside = false;
  for (let s = 300; s <= line.length; s += 10) {
    const d = nearestOnLine(line, coords[0], s, Math.min(line.length, s + 10)).d;
    if (d <= START_CLASH && !inside) out.push(s / 1000);
    inside = d <= START_CLASH;
  }
  return out;
}

/**
 * The ways within `dist` m of the route (all nodes kept). extractBranches and fitOf compare every node with the
 * whole route, so they get only these; handing them the whole corridor took seconds on a 100km route
 */
export function nearWays(coords, osm, dist = NEAR) {
  const at = new Map();
  for (const e of osm.elements) if (e.type === "node") at.set(e.id, [e.lon, e.lat]);
  const d = routeDistance(coords, Math.max(dist, 50));
  const keep = (w) => {
    const line = w.nodes.map((id) => at.get(id)).filter(Boolean);
    return line.length > 0 && lineDistance(d, line) <= dist;
  };
  return { elements: osm.elements.filter((e) => e.type !== "way" || keep(e)) };
}

/**
 * Route -> the plan for the watch, fetching the roads around it from Overpass in one query (planQuery).
 * Side roads come from the same answer: extractBranches only looks at nodes within ON m of the route, and every way
 * touching one lies within the 25m clause, so the wider roads change nothing there.
 * route: { name, coords, turns } where turns are the planner's [{ coord, dir }] (router.js route or a GPX from scripts/route.mjs).
 * opts: { headers, signal, onStatus(text), onStage(i) at each step (0 fetch, 1 build), fetchOsm(kind, query) to replace the fetch (Node's cache) }.
 * Returns { plan, report } where report feeds planWarnings.
 */
export async function planFromRoute({ name, coords, turns: wpts = [] }, opts = {}) {
  const { onStatus, onStage } = opts;
  const fetchOsm = opts.fetchOsm ?? ((kind, q) => overpass(q, opts));
  onStage?.(0);
  onStatus?.("まわりの道を集めています");
  const osm = await fetchOsm("osm", planQuery(coords));
  onStage?.(1);
  onStatus?.("計画を計算しています");
  const near = nearWays(coords, osm);
  const { branches, turns: junction } = extractBranches(coords, near);
  const router = routerTurns(coords, wpts);
  const turns = mergeTurns(router, junction);
  const { nodes, edges } = extractNetwork(osm);
  const plan = buildPlan({ name, coords, turns, branches, network: { nodes, edges } });
  const report = { wpts: wpts.length, router: router.length, added: turns.length - router.length, fit: fitOf(coords, near), clashes: startClashes(coords) };
  return { plan, report };
}

/** Warnings that matter on the watch, as sentences for the screen or the console */
export function planWarnings({ wpts, router, fit, clashes }) {
  const out = [];
  if (wpts === 0) {
    out.push("経路を作るサービスの曲がる所がない。脇道から見つけるので、T 字路や Y 字路の曲がり角を見落とします。scripts/route.mjs か画面で作った経路を使うと入ります");
  } else if (router < wpts) {
    out.push(`経路を作るサービスの曲がる所のうち ${wpts - router} か所が道すじの上にありません`);
  }
  if (fit < 0.9) {
    out.push(
      `道すじの ${Math.round((1 - fit) * 100)}% が OpenStreetMap の道から離れています。交差点の曲がり角や脇道を見落とします。` +
        "走った記録ではなく、OpenStreetMap の道で経路を作るサービス（GraphHopper Maps・brouter-web など）で作った GPX を使ってください",
    );
  }
  if (clashes.length > 0) {
    out.push(
      `道すじが、走りはじめの所の ${START_CLASH}m 以内をもう一度通ります（${clashes.map((k) => `${k.toFixed(1)} km`).join("・")}）。` +
        "時計は走りはじめにどちらにいるか取り違え、逆向きと出ることがあります。始まりと終わりを別の所にするか、道すじを 2 つに分けてください",
    );
  }
  return out;
}

/** One-line counts of a plan, e.g. for the console or a toast */
export function planCounts(plan) {
  const count = (k) => plan.maneuvers.filter((m) => m.kind === k).length;
  return {
    minutes: Math.round(plan.time.at(-1) / 60),
    branches: plan.branches.length,
    turns: count("turn"),
    hair: count("hair"),
    sharp: count("sharp"),
    curve: count("curve"),
  };
}
