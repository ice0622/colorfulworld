// Place search (Nominatim) and motorcycle routing (Valhalla), both public OpenStreetMap services.
// Pure apart from fetch, so the browser and Node (scripts/route.mjs) share it. Checked from the browser in
// colorfulworld.jp/admin/check: both send CORS headers.
// Fair use: free community servers. A few requests by hand are fine; don't loop over them or search as the user types.

import { distance } from "./geo.js";

const NOMINATIM = "https://nominatim.openstreetmap.org";
const VALHALLA = "https://valhalla1.openstreetmap.de/route";
const NOMINATIM_GAP = 1100; // Nominatim allows 1 request per second

// Valhalla maneuver types that leave the road at a junction, by side: slight/normal/sharp turns, U-turns, ramps, exits, forks.
// Not turns: start/destination, continue, straight ramps and forks, merges, roundabouts (rare in Japan; left to the curves).
const RIGHT = new Set([9, 10, 11, 12, 18, 20, 23]);
const LEFT = new Set([13, 14, 15, 16, 19, 21, 24]);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let lastNominatim = 0;

/** "lat,lon" -> { lat, lon }, otherwise null */
export function parseLatLon(q) {
  const m = /^\s*(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?)\s*$/.exec(q);
  return m ? { lat: Number(m[1]), lon: Number(m[2]) } : null;
}

// ISO 3166-2 JP-01..47 -> prefecture (Nominatim leaves Tokyo's out of the address)
const PREFS = "北海道 青森県 岩手県 宮城県 秋田県 山形県 福島県 茨城県 栃木県 群馬県 埼玉県 千葉県 東京都 神奈川県 新潟県 富山県 石川県 福井県 山梨県 長野県 岐阜県 静岡県 愛知県 三重県 滋賀県 京都府 大阪府 兵庫県 奈良県 和歌山県 鳥取県 島根県 岡山県 広島県 山口県 徳島県 香川県 愛媛県 高知県 福岡県 佐賀県 長崎県 熊本県 大分県 宮崎県 鹿児島県 沖縄県".split(" ");

async function nominatim(path, params, { headers, signal }) {
  const wait = lastNominatim + NOMINATIM_GAP - Date.now();
  if (wait > 0) await sleep(wait);
  lastNominatim = Date.now();
  const res = await fetch(`${NOMINATIM}/${path}?${new URLSearchParams({ format: "jsonv2", "accept-language": "ja", ...params })}`, { headers, signal });
  if (!res.ok) throw new Error(`地名探しのサービスが ${res.status} を返しました`);
  return res.json();
}

// Municipality of a Nominatim address ("日田市", "世田谷区")
const townIn = (a) => a.city ?? a.town ?? a.village ?? a.county;

/** Nominatim reverse hit -> municipality name, or "" */
export const townOf = (hit) => townIn(hit?.address ?? {}) ?? "";

/** Municipality at { lat, lon } ("日田市"), or "" outside one. opts: { headers, signal } */
export async function townAt({ lat, lon }, opts = {}) {
  return townOf(await nominatim("reverse", { lat: String(lat), lon: String(lon), zoom: "10" }, opts));
}

/**
 * Nominatim jsonv2 hits (with addressdetails) -> [{ lat, lon, name, area, label }].
 * name: "府中" at a station becomes "府中駅". area: "府中市・東京都". Same name within 1 km (station + stop) is kept once.
 */
export function toPlaces(hits) {
  const out = [];
  for (const h of hits) {
    const a = h.address ?? {};
    let name = h.name || h.display_name.split(",")[0].trim();
    if (h.category === "railway" && !name.endsWith("駅")) name += "駅";
    const pref = PREFS[Number(/^JP-(\d+)$/.exec(a["ISO3166-2-lvl4"] ?? "")?.[1]) - 1] ?? a.province ?? a.state;
    const town = townIn(a);
    const area = [town !== name ? town : null, pref].filter(Boolean).join("・");
    const p = { lat: Number(h.lat), lon: Number(h.lon), name, area, label: area ? `${name}（${area}）` : name };
    if (!out.some((o) => o.name === p.name && distance([o.lon, o.lat], [p.lon, p.lat]) < 1000)) out.push(p);
  }
  return out;
}

/**
 * Candidates for a place name, nearest to `near` ({ lat, lon }) first. "lat,lon" gives that point.
 * By default only about 150 km around `near` (nationwide if nothing is there). wide: also the best-known ones nationwide
 * (Nominatim's viewbox drops far hits, so the same name elsewhere needs a second request).
 * opts: { near, wide, limit, headers, signal }. Browsers can't set User-Agent, so pass headers only from Node.
 */
export async function findPlaces(q, { near, wide = false, limit = 5, headers, signal } = {}) {
  const ll = parseLatLon(q);
  if (ll) return [{ ...ll, name: q.trim(), area: "", label: q.trim() }];
  const base = { q, limit: String(limit), addressdetails: "1", countrycodes: "jp" };
  const hits = near
    ? await nominatim("search", { ...base, viewbox: [near.lon - 1.6, near.lat + 1.3, near.lon + 1.6, near.lat - 1.3].join(",") }, { headers, signal })
    : [];
  if (!near || wide || !hits.length) hits.push(...(await nominatim("search", base, { headers, signal })));
  const places = toPlaces(hits);
  if (!places.length) throw new Error(`見つかりません：${q}`);
  if (near) {
    const d = (p) => distance([near.lon, near.lat], [p.lon, p.lat]);
    places.sort((a, b) => d(a) - d(b));
  }
  return places.slice(0, limit + 2);
}

/** A place name (first match in Japan) or "lat,lon" -> { lat, lon, label } */
export async function findPlace(q, opts) {
  return (await findPlaces(q, { ...opts, limit: 1 }))[0];
}

/** Valhalla's encoded polyline (precision 6) -> [[lon, lat], ...] */
export function decodePolyline(str) {
  const out = [];
  let i = 0, lat = 0, lon = 0;
  const next = () => {
    let result = 0, shift = 0, b;
    do {
      b = str.charCodeAt(i++) - 63;
      result |= (b & 0x1f) << shift;
      shift += 5;
    } while (b >= 0x20);
    return result & 1 ? ~(result >> 1) : result >> 1;
  };
  while (i < str.length) {
    lat += next();
    lon += next();
    out.push([lon / 1e6, lat / 1e6]);
  }
  return out;
}

/**
 * Valhalla trip -> { coords, turns, length, time, highway, toll }.
 * turns: [{ coord, dir: 1 (right) | -1 (left), name }], the same shape parseGpx (gpx.js) returns,
 * so plan.js routerTurns places them on the route. length in m, time in s.
 */
export function fromTrip(trip) {
  const coords = [];
  const turns = [];
  for (const leg of trip.legs) {
    const shape = decodePolyline(leg.shape);
    for (const m of leg.maneuvers) {
      const dir = RIGHT.has(m.type) ? 1 : LEFT.has(m.type) ? -1 : 0;
      if (dir) turns.push({ coord: shape[m.begin_shape_index], dir, name: m.instruction });
    }
    coords.push(...(coords.length ? shape.slice(1) : shape));
  }
  const s = trip.summary;
  return { coords, turns, length: s.length * 1000, time: s.time, highway: !!s.has_highway, toll: !!s.has_toll };
}

/**
 * Motorcycle route through stops [{ lat, lon }, ...] (first = start, last = goal, others = via).
 * opts: { highways: 0..1 (0 avoids expressways, as when touring), headers, signal }
 */
export async function route(stops, { highways = 0, headers, signal } = {}) {
  const locations = stops.map((p, i) => ({ lat: p.lat, lon: p.lon, type: i === 0 || i === stops.length - 1 ? "break" : "through" }));
  const res = await fetch(VALHALLA, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...headers },
    signal,
    body: JSON.stringify({
      locations,
      costing: "motorcycle",
      costing_options: { motorcycle: { use_highways: highways } },
      language: "ja-JP",
      directions_options: { units: "kilometers" },
    }),
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok || !body.trip) throw new Error(`経路のサービスが経路を返しませんでした：${body.error ?? res.status}`);
  return fromTrip(body.trip);
}

const esc = (s) => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

/** { name, coords, turns } -> GPX text. Turns become <wpt> with <type>turn-left|right</type> (read back by gpx.js) */
export function toGpx({ name, coords, turns }, creator) {
  return (
    `<?xml version="1.0" encoding="UTF-8"?>\n` +
    `<gpx version="1.1" creator="${esc(creator)}" xmlns="http://www.topografix.com/GPX/1/1">\n` +
    `<metadata><name>${esc(name)}</name><desc>経路：Valhalla（FOSSGIS）。道：© OpenStreetMap contributors（ODbL）</desc></metadata>\n` +
    turns.map((w) => `<wpt lat="${w.coord[1]}" lon="${w.coord[0]}"><name>${esc(w.name)}</name><type>turn-${w.dir > 0 ? "right" : "left"}</type></wpt>\n`).join("") +
    `<trk><name>${esc(name)}</name><trkseg>\n` +
    coords.map(([lon, lat]) => `<trkpt lat="${lat}" lon="${lon}"/>`).join("\n") +
    `\n</trkseg></trk>\n</gpx>\n`
  );
}
