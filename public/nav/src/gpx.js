// Read a route from GPX (exported by route planners such as GraphHopper Maps, brouter-web or Kurviger).
// Pure (string in, data out) so the phone side can use it as is.
// Takes track points (trkpt); if there are none, route points (rtept). Segments are joined in order.
// Waypoints (wpt) with <type>turn-left</type> or <type>turn-right</type> are the router's turns (scripts/route.mjs writes them).
import { distance } from "./geo.js";

const MIN_GAP = 0.5; // drop points closer than this (m) to the previous one

const unescape = (s) =>
  s
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, "&")
    .trim();

function points(xml, tag) {
  const out = [];
  for (const m of xml.matchAll(new RegExp(`<${tag}\\b([^>]*)>`, "g"))) {
    const lat = /\blat\s*=\s*["']([^"']+)["']/.exec(m[1]);
    const lon = /\blon\s*=\s*["']([^"']+)["']/.exec(m[1]);
    if (!lat || !lon) continue;
    const p = [Number(lon[1]), Number(lat[1])];
    if (!Number.isFinite(p[0]) || !Number.isFinite(p[1])) continue;
    if (out.length > 0 && distance(out[out.length - 1], p) < MIN_GAP) continue;
    out.push(p);
  }
  return out;
}

/** Router turns: [{ coord: [lon, lat], dir: 1 (right) | -1 (left), name }] in file order */
function turnWaypoints(xml) {
  const out = [];
  for (const m of xml.matchAll(/<wpt\b([^>]*)>([\s\S]*?)<\/wpt>/g)) {
    const type = /<type>\s*turn-(left|right)\s*<\/type>/.exec(m[2]);
    const lat = /\blat\s*=\s*["']([^"']+)["']/.exec(m[1]);
    const lon = /\blon\s*=\s*["']([^"']+)["']/.exec(m[1]);
    if (!type || !lat || !lon) continue;
    const name = /<name>([\s\S]*?)<\/name>/.exec(m[2]);
    out.push({ coord: [Number(lon[1]), Number(lat[1])], dir: type[1] === "right" ? 1 : -1, name: name ? unescape(name[1]) : "" });
  }
  return out;
}

/**
 * { name, coords: [[lon, lat], ...], turns: [{ coord, dir, name }] }. name is null if the GPX has none;
 * turns is empty unless the GPX carries router turns. Throws if there are fewer than 2 points
 */
export function parseGpx(xml) {
  let coords = points(xml, "trkpt");
  if (coords.length < 2) coords = points(xml, "rtept");
  if (coords.length < 2) throw new Error("GPX に道すじの点（trkpt か rtept）が 2 つより少ない");
  // First <name> that is not inside a point (metadata, trk or rte)
  const stripped = xml.replace(/<(trkpt|rtept|wpt)\b[\s\S]*?<\/\1>/g, "");
  const name = /<name>([\s\S]*?)<\/name>/.exec(stripped);
  return { name: name ? unescape(name[1]) || null : null, coords, turns: turnWaypoints(xml) };
}
