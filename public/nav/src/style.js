// Map styling. Draws only water, roads and place names from OpenFreeMap vector tiles (OpenMapTiles schema).
// Buildings, land-use colors and shop markers are not drawn.
//
// Roads are single lines without casing; class is shown by color and width.
//   motorway ... green (expressway sign color)
//   national road ... blue (national route sign color)
//   primary regional / prefectural / other ... gray, darker means wider
// The ride route is the only warm color (orange) on the map so it is not confused with other roads.
//
// Day (default): dark lines on a light background to read in sunlight. Night (?theme=dark): light lines on a dark background.

const TILES = "https://tiles.openfreemap.org/planet";
const GLYPHS = "https://tiles.openfreemap.org/fonts/{fontstack}/{range}.pbf";
const REGULAR = ["Noto Sans Regular"];
const BOLD = ["Noto Sans Bold"];

export const PALETTES = {
  light: {
    bg: "#f4f3ef",
    water: "#a9cbe8",
    motorway: "#0d8a4e",
    trunk: "#1d58d4",
    primary: "#2f3338",
    secondary: "#545a62",
    tertiary: "#737980",
    minor: "#999fa6",
    label: "#2a2d32",
    halo: "#ffffff",
    casing: "#ffffff",
    passed: "#b7bcc3",
  },
  dark: {
    bg: "#1c1e22",
    water: "#26405b",
    motorway: "#3ccf8a",
    trunk: "#7aa7ff",
    primary: "#d6dadf",
    secondary: "#a8aeb6",
    tertiary: "#838a93",
    minor: "#5e656e",
    label: "#d9dde2",
    halo: "#1c1e22",
    casing: "#1c1e22",
    passed: "#4b5159",
  },
};

// Road classes drawn (wider ones on top). service (private grounds), track (forest roads) and path (footpaths) are not drawn
const CLASSES = ["motorway", "trunk", "primary", "secondary", "tertiary", "minor"];
const ZOOMS = [6, 10, 13, 16, 18];
const WIDTH = {
  motorway: [1.2, 2.4, 4, 8, 13],
  trunk: [1, 2.2, 3.6, 7, 12],
  primary: [0.6, 1.6, 2.8, 5.5, 9],
  secondary: [0.4, 1.1, 2.2, 4.5, 7.5],
  tertiary: [0.3, 0.8, 1.8, 3.6, 6],
  minor: [0.2, 0.5, 1.1, 2.6, 4.5],
};
const byClass = (pick, fallback) => ["match", ["get", "class"], ...CLASSES.flatMap((c) => [c, pick(c)]), fallback];
const roadWidth = ["interpolate", ["exponential", 1.5], ["zoom"], ...ZOOMS.flatMap((z, i) => [z, byClass((c) => WIDTH[c][i], 0.5)])];
const isLine = ["match", ["geometry-type"], ["LineString", "MultiLineString"], true, false];
const isRoad = ["match", ["get", "class"], CLASSES, true, false];
const isTunnel = ["==", ["get", "brunnel"], "tunnel"];

// Japanese names first (MapLibre draws kanji/kana with the device font)
const NAME = ["coalesce", ["get", "name:ja"], ["get", "name:nonlatin"], ["get", "name"]];
// National roads show their number ("Route 1" as on signs reads better while riding than a name like Tokaido)
const ROAD_NAME = ["case", ["all", ["==", ["get", "class"], "trunk"], ["has", "ref"]], ["concat", "国道", ["get", "ref"], "号"], NAME];

export function buildStyle(pal) {
  const road = (id, filter, opacity = 1) => ({
    id, type: "line", source: "omt", "source-layer": "transportation",
    filter: ["all", isLine, isRoad, filter],
    layout: { "line-cap": "round", "line-join": "round", "line-sort-key": byClass((c) => CLASSES.length - CLASSES.indexOf(c), 0) },
    paint: { "line-color": byClass((c) => pal[c], pal.minor), "line-width": roadWidth, "line-opacity": opacity },
  });
  const label = (id, layer, minzoom, filter, layout, color) => ({
    id, type: "symbol", source: "omt", "source-layer": layer, minzoom, filter, layout,
    paint: { "text-color": color, "text-halo-color": pal.halo, "text-halo-width": 2 },
  });
  return {
    version: 8,
    glyphs: GLYPHS,
    sources: { omt: { type: "vector", url: TILES } },
    layers: [
      { id: "background", type: "background", paint: { "background-color": pal.bg } },
      { id: "water", type: "fill", source: "omt", "source-layer": "water", filter: ["!", isTunnel], paint: { "fill-color": pal.water } },
      // thin out tunnels
      road("roads-tunnel", isTunnel, 0.35),
      road("roads", ["!", isTunnel]),
      label("road-name-major", "transportation_name", 10, ["match", ["get", "class"], ["motorway", "trunk"], true, false],
        { "symbol-placement": "line", "text-field": ROAD_NAME, "text-font": BOLD, "text-size": ["interpolate", ["linear"], ["zoom"], 10, 11, 16, 13], "symbol-spacing": 400, "text-max-angle": 30 },
        ["match", ["get", "class"], "motorway", pal.motorway, pal.trunk]),
      label("road-name-primary", "transportation_name", 12, ["==", ["get", "class"], "primary"],
        { "symbol-placement": "line", "text-field": NAME, "text-font": BOLD, "text-size": 11, "symbol-spacing": 400, "text-max-angle": 30 },
        pal.primary),
      label("place-town", "place", 7, ["match", ["get", "class"], ["city", "town"], true, false],
        { "text-field": NAME, "text-font": REGULAR, "text-size": ["match", ["get", "class"], "city", 14, 13], "text-max-width": 8, "text-padding": 8 },
        pal.label),
      label("place-village", "place", 12, ["==", ["get", "class"], "village"],
        { "text-field": NAME, "text-font": REGULAR, "text-size": 12, "text-max-width": 8, "text-padding": 8 },
        pal.label),
    ],
  };
}

// The ride route. Passed sections gray, upcoming orange. Above place names, below road names
const routeWidth = (add) => ["interpolate", ["exponential", 1.5], ["zoom"], 8, 3 + add, 12, 5 + add, 14, 7 + add, 16, 10 + add, 18, 15 + add];

// An empty route (nothing searched yet) draws nothing
const NONE = { type: "FeatureCollection", features: [] };
const lineOf = (coords) => (coords.length < 2 ? NONE : { type: "Feature", properties: {}, geometry: { type: "LineString", coordinates: coords } });
const endsOf = (coords) =>
  coords.length < 2
    ? NONE
    : {
        type: "FeatureCollection",
        features: [
          { type: "Feature", properties: { end: "start" }, geometry: { type: "Point", coordinates: coords[0] } },
          { type: "Feature", properties: { end: "goal" }, geometry: { type: "Point", coordinates: coords[coords.length - 1] } },
        ],
      };

export function addRoute(map, coords, pal, color) {
  map.addSource("route", { type: "geojson", data: lineOf(coords) });
  map.addSource("route-ahead", { type: "geojson", data: lineOf(coords) });
  map.addSource("route-ends", { type: "geojson", data: endsOf(coords) });
  const before = "place-town";
  const layout = { "line-cap": "round", "line-join": "round" };
  map.addLayer({ id: "route-casing", type: "line", source: "route", layout, paint: { "line-color": pal.casing, "line-width": routeWidth(4) } }, before);
  // The whole route in grey under the part still ahead in orange; while navigating, what's behind shows grey
  map.addLayer({ id: "route-passed", type: "line", source: "route", layout, paint: { "line-color": pal.passed, "line-width": routeWidth(0) } }, before);
  map.addLayer({ id: "route-ahead", type: "line", source: "route-ahead", layout, paint: { "line-color": color, "line-width": routeWidth(0) } }, before);
  map.addLayer({
    id: "route-ends", type: "circle", source: "route-ends",
    paint: {
      "circle-radius": ["interpolate", ["linear"], ["zoom"], 8, 4, 14, 7],
      "circle-color": ["match", ["get", "end"], "goal", pal.label, pal.casing],
      "circle-stroke-color": ["match", ["get", "end"], "goal", pal.casing, color],
      "circle-stroke-width": ["interpolate", ["linear"], ["zoom"], 8, 2, 14, 3],
    },
  }, before);
}

/** Redraws only the part still ahead (navigating); the rest of the route shows grey */
export function setAhead(map, coords) {
  map.getSource("route-ahead")?.setData(lineOf(coords));
}

/** Replaces the drawn route (after addRoute) */
export function setRoute(map, coords) {
  map.getSource("route").setData(lineOf(coords));
  map.getSource("route-ahead").setData(lineOf(coords));
  map.getSource("route-ends").setData(endsOf(coords));
}

