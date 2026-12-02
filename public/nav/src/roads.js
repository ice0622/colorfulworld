// Roads around a route from our own tiled archive (scripts/build-roads.py), read with HTTP Range instead of Overpass.
// Returns the same shape as an Overpass answer ({ elements }), so extractBranches / extractNetwork / fitOf stay as they are.
// Pure apart from the read function passed in, so the browser (fetch + Range) and Node (file) share it.
import { lineDistance, resample, routeDistance } from "./geo.js";

const MERGE_GAP = 32 * 1024; // tiles closer than this in the file are read in one request

/** read(start, end) -> Uint8Array of bytes [start, end). For a URL: fetch with a Range header */
export const rangeReader = (url, opts = {}) => async (start, end) => {
  const res = await fetch(url, { ...opts, headers: { ...opts.headers, Range: `bytes=${start}-${end - 1}` } });
  if (res.status !== 206) throw new Error(`道のデータを部分で読めませんでした（${res.status}）`);
  return new Uint8Array(await res.arrayBuffer());
};

async function gunzip(bytes) {
  const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream("gzip"));
  return new Response(stream).text();
}

/** Reads the archive header and index. Returns { z, made, source, kinds, tiles: Map("x/y" -> [offset, length]), base, read } */
export async function openRoads(read) {
  const head = await read(0, 8);
  if (String.fromCharCode(...head.subarray(0, 4)) !== "RDS1") throw new Error("道のデータの形が違います");
  const len = new DataView(head.buffer, head.byteOffset).getUint32(4, true);
  const meta = JSON.parse(await gunzip(await read(8, 8 + len)));
  const tiles = new Map();
  for (let i = 0; i < meta.tiles.length; i += 4) tiles.set(`${meta.tiles[i]}/${meta.tiles[i + 1]}`, [meta.tiles[i + 2], meta.tiles[i + 3]]);
  return { ...meta, tiles, base: 8 + len, read };
}

const tileX = (lon, z) => Math.floor(((lon + 180) / 360) * 2 ** z);
const tileY = (lat, z) => Math.floor(((1 - Math.asinh(Math.tan((lat * Math.PI) / 180)) / Math.PI) / 2) * 2 ** z);

/**
 * Roads near the route as an Overpass-like answer.
 * keep(kind, noEntry, d): whether a way of this kind whose nearest point is d meters from the route is wanted.
 * reach: the largest distance keep can accept (m), which decides the tiles to read.
 * Returns { osm: { elements }, stats: { tiles, requests, bytes } }
 */
export async function roadsNear(roads, coords, { keep, reach }) {
  const { z, kinds, tiles, base, read } = roads;
  const lat0 = coords.reduce((s, c) => s + c[1], 0) / coords.length;
  const kx = 111320 * Math.cos((lat0 * Math.PI) / 180);
  const ky = 110540;

  // Tiles within reach of the route
  const want = new Set();
  const dLon = reach / kx;
  const dLat = reach / ky;
  for (const [lon, lat] of resample(coords, 200)) {
    for (let x = tileX(lon - dLon, z); x <= tileX(lon + dLon, z); x++) {
      for (let y = tileY(lat + dLat, z); y <= tileY(lat - dLat, z); y++) want.add(`${x}/${y}`);
    }
  }
  const parts = [...want].map((k) => tiles.get(k)).filter(Boolean).sort((a, b) => a[0] - b[0]);

  // Neighbouring tiles in the file are read together
  const runs = [];
  for (const [off, len] of parts) {
    const last = runs[runs.length - 1];
    if (last && off - last.end <= MERGE_GAP) {
      last.end = off + len;
      last.parts.push([off, len]);
    } else runs.push({ start: off, end: off + len, parts: [[off, len]] });
  }
  let bytes = 0;
  const texts = await Promise.all(
    runs.map(async (r) => {
      const buf = await read(base + r.start, base + r.end);
      bytes += buf.length;
      return Promise.all(r.parts.map(([off, len]) => gunzip(buf.subarray(off - r.start, off - r.start + len))));
    }),
  );

  const dist = routeDistance(coords, Math.max(reach, 50));

  const seen = new Set();
  const nodeId = new Map(); // "x,y" (1e-7 deg) -> id; equal coordinates are the same OSM node
  const elements = [];
  for (const list of texts) {
    for (const text of list) {
      for (const [id, kind, ow, ne, ...flat] of JSON.parse(text)) {
        if (seen.has(id)) continue;
        seen.add(id);
        const xs = [];
        const ys = [];
        let x = 0;
        let y = 0;
        for (let i = 0; i < flat.length; i += 2) {
          x += flat[i];
          y += flat[i + 1];
          xs.push(x);
          ys.push(y);
        }
        const d = lineDistance(dist, xs.map((xx, i) => [xx / 1e7, ys[i] / 1e7]));
        if (!keep(kind, !!ne, d)) continue;
        const nodes = xs.map((xx, i) => {
          const key = `${xx},${ys[i]}`;
          let nid = nodeId.get(key);
          if (nid === undefined) {
            nid = nodeId.size + 1;
            nodeId.set(key, nid);
            elements.push({ type: "node", id: nid, lon: xx / 1e7, lat: ys[i] / 1e7 });
          }
          return nid;
        });
        const tags = { highway: kinds[kind], oneway: ow === 1 ? "yes" : ow === -1 ? "-1" : "no" };
        if (ne) tags.access = "no";
        elements.push({ type: "way", id, nodes, tags });
      }
    }
  }
  return { osm: { elements }, stats: { tiles: parts.length, requests: runs.length, bytes } };
}
