// Bike navigation prototype: a map of only water, roads and place names, with the route overlaid. The ride demo announces the next curve.
//
//   ?theme=dark ... night palette (default is day; ignores the device setting so it stays readable in sunlight)
//   ?perf       ... show the GPU name and frame rate at bottom left (to check the GPU is used on PC/phone)
import data from "./data/hakone-izu.js";
import branches from "./data/hakone-branches.js";
import { routerTurns } from "./plan.js";
import { createRide } from "./ride.js";
import { bearing, distance } from "./geo.js";
import { createHandoff } from "./handoff.js";
import { findPlaces, parseLatLon, route as findRoute } from "./router.js";
import { addRoute, buildStyle, PALETTES, setRoute } from "./style.js";
import { toast } from "./toast.js";

const $ = (id) => document.getElementById(id);
const params = new URLSearchParams(location.search);
const theme = params.get("theme") === "dark" ? "dark" : "light";
document.documentElement.dataset.theme = theme;
document.querySelector('meta[name="theme-color"]').content = PALETTES[theme].bg;
const pal = PALETTES[theme];
const reduceMotion = matchMedia("(prefers-reduced-motion: reduce)").matches;
const show = (el, on) => (on ? (el.dataset.show = "") : delete el.dataset.show);

// The route on screen: the bundled sample until one is searched
let current = { name: data.ride.name, coords: data.ride.coords, goal: data.ride.marks[data.ride.marks.length - 1].name, length: data.ride.length };
function showRouteName() {
  $("ride-name").textContent = current.name;
  $("ride-km").textContent = `${(current.length / 1000).toFixed(1)} km`;
}
showRouteName();

// ---- Map ----
const boundsOf = (coords) => coords.reduce((b, c) => b.extend(c), new maplibregl.LngLatBounds());
const ROUTE_PADDING = { top: 80, bottom: 170, left: 40, right: 80 };
const routeBounds = boundsOf(data.ride.coords);
const map = new maplibregl.Map({
  container: "map",
  style: buildStyle(pal),
  bounds: routeBounds,
  fitBoundsOptions: { padding: ROUTE_PADDING },
  attributionControl: false,
  maxPitch: 70,
  fadeDuration: 200,
  localIdeographFontFamily: '"Hiragino Sans", "Noto Sans JP", "Yu Gothic", "Meiryo", sans-serif',
});
map.addControl(
  new maplibregl.AttributionControl({
    compact: true,
    customAttribution: '道すじ・脇道：<a href="https://www.openstreetmap.org/copyright" target="_blank" rel="noopener">© OpenStreetMap contributors</a>',
  }),
  "top-right",
);

// If background tiles fail to load (e.g. no signal), notify once
let tileErrorShown = false;
map.on("error", (e) => {
  if (tileErrorShown || !e.sourceId || e.sourceId === "route" || e.sourceId === "route-ahead" || e.sourceId === "route-ends") return;
  tileErrorShown = true;
  toast("背景の地図を読み込めませんでした", { body: "走る道すじだけを表示しています" });
});

// ---- Plan for the watch (button above search; only for a searched route) ----
const handoff = createHandoff({ toast, onOpen: () => openPlan(false) });

// ---- Ride demo ----
const idle = [$("ride-start"), $("locate"), $("search")];
function showIdle(on) {
  for (const el of idle) show(el, on);
  handoff.showButton(on);
}
const ride = createRide({
  map,
  route: current,
  turns: branches.turns,
  toast,
  reduceMotion,
  onStart: () => {
    openPlan(false);
    showIdle(false);
    show($("compass"), false);
    // Attribution starts open; collapse it once the ride starts (the i at top right reopens it)
    const attrib = document.querySelector(".maplibregl-ctrl-attrib");
    attrib?.classList.remove("maplibregl-compact-show");
    attrib?.removeAttribute("open");
  },
  onEnd: () => {
    showIdle(true);
    updateCompass();
  },
});
$("ride-start").addEventListener("click", () => ride.start());

// ---- Bearing (shown only when rotated) ----
const compass = $("compass");
function updateCompass() {
  compass.style.setProperty("--bearing", `${-map.getBearing()}deg`);
  show(compass, !ride.active && (Math.abs(map.getBearing()) > 0.5 || map.getPitch() > 1));
}
map.on("rotate", updateCompass);
map.on("pitch", updateCompass);
compass.addEventListener("click", () => map.easeTo({ bearing: 0, pitch: 0, duration: reduceMotion ? 0 : 500 }));

// ---- Current location ----
let me = null;
$("locate").addEventListener("click", () => {
  if (!navigator.geolocation) return toast("この端末では現在地を使えません");
  navigator.geolocation.getCurrentPosition(
    (pos) => {
      const at = [pos.coords.longitude, pos.coords.latitude];
      if (!me) {
        const dot = document.createElement("div");
        dot.style.cssText = "width:18px;height:18px;border-radius:50%;background:#1d6bf0;border:3px solid #fff;box-shadow:0 0 0 6px rgb(29 107 240 / .22)";
        me = new maplibregl.Marker({ element: dot });
      }
      me.setLngLat(at).addTo(map);
      map.flyTo({ center: at, zoom: 14, duration: reduceMotion ? 0 : 1400, essential: true });
    },
    (err) => toast("現在地を取得できませんでした", { body: err.code === 1 ? "位置情報の利用が許可されていません" : "しばらくしてから試してください" }),
    { enableHighAccuracy: true, timeout: 10000 },
  );
});

// ---- Route search: place names (or "lat,lon"); an empty start means the current location ----
const plan = $("plan");
const searchBtn = $("search");
const goBtn = $("plan-go");
function openPlan(on) {
  show(plan, on);
  searchBtn.setAttribute("aria-expanded", String(on));
  if (on) handoff.close();
  if (on && !alt) setTimeout(() => (($("plan-from").value ? $("plan-to") : $("plan-from")).focus()), 50);
  else document.activeElement?.blur?.();
  syncSub();
}
searchBtn.addEventListener("click", () => openPlan(!("show" in plan.dataset)));
map.on("click", () => !picking && openPlan(false));
document.addEventListener("keydown", (e) => e.key === "Escape" && (picking ? picking.cancel() : (openPlan(false), handoff.close())));
$("plan-from").addEventListener("keydown", (e) => {
  if (e.key === "Enter") {
    e.preventDefault();
    $("plan-to").focus();
  }
});

const here = (opts = { enableHighAccuracy: true, timeout: 10000 }) =>
  new Promise((resolve, reject) => {
    if (!navigator.geolocation) return reject(new Error("この端末では現在地を使えません"));
    navigator.geolocation.getCurrentPosition(
      (p) => resolve({ lat: p.coords.latitude, lon: p.coords.longitude, name: "現在地" }),
      (err) => reject(new Error(err.code === 1 ? "位置情報の利用が許可されていません" : "現在地を取得できませんでした")),
      opts,
    );
  });
// Rough position to rank a typed start by: a recent fix, else the map center
const roughlyHere = () =>
  here({ maximumAge: 600_000, timeout: 3000 }).catch(() => {
    const c = map.getCenter();
    return { lat: c.lat, lon: c.lng };
  });

// ---- Choosing among same-named places, as car navigation does: numbered pins on the map + a list with direction and distance ----
const FAR = 300_000; // m; candidates this far from the reference show their distance in red
const CANCEL = Symbol("cancel");
let picking = null; // { cancel, choose }
let alt = null; // the last named destination: { q, from, to }, for "other candidates"
const ll = (p) => [p.lon, p.lat];
const km = (m) => (m < 10_000 ? (m / 1000).toFixed(1) : Math.round(m / 1000).toLocaleString("ja-JP"));
const arrow = '<svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M12 3l7 17-7-4-7 4z"/></svg>';
const esc = (t) => String(t).replace(/[&<>"]/g, (c) => `&#${c.charCodeAt(0)};`);

// While choosing, the route on screen belongs to the current destination; hide it when another place is selected
const ROUTE_LAYERS = ["route-casing", "route-ahead", "route-ends"];
function showRouteLayers(on) {
  for (const id of ROUTE_LAYERS) if (map.getLayer(id)) map.setLayoutProperty(id, "visibility", on ? "visible" : "none");
}

/**
 * places -> the one chosen. Tapping a row or pin only selects it (pin turns orange, the map moves to it);
 * the check button decides. ref: { lat, lon } distances are measured from. now: the place chosen so far
 */
function pick(places, ref, which, now) {
  return new Promise((resolve, reject) => {
    const markers = [];
    const from = which === "from" ? " data-from" : "";
    let sel = Math.max(0, now ? places.findIndex((p) => distance(ll(now), ll(p)) < 50) : 0);
    const done = (fn) => {
      for (const m of markers) m.remove();
      showRouteLayers(true);
      show($("pick"), false);
      delete plan.dataset.picking;
      showIdle(true);
      picking = null;
      syncSub();
      fn();
    };
    picking = { cancel: () => done(() => reject(CANCEL)), confirm: () => done(() => resolve(places[sel])) };

    $("pick-list").innerHTML = places
      .map((p, i) => {
        const d = ref && distance(ll(ref), ll(p));
        const dist = ref
          ? `<span class="pick-dist num"${d > FAR ? " data-far" : ""} style="--deg:${bearing(ll(ref), ll(p)).toFixed(0)}deg">${arrow}${km(d)}<small>km</small></span>`
          : "";
        return `<li><button class="pick-row" data-i="${i}"><span class="no"${from}>${i + 1}</span><span class="pick-text"><b>${esc(p.name)}</b><small>${esc(p.area)}</small></span>${dist}</button></li>`;
      })
      .join("");
    $("pick-list").scrollTop = 0;
    plan.dataset.picking = which;
    document.activeElement?.blur?.();
    showIdle(false);
    show($("pick"), true);
    syncSub();

    places.forEach((p, i) => {
      const el = document.createElement("div");
      el.className = "cand";
      el.innerHTML = `<span class="no"${from}>${i + 1}</span>`;
      el.addEventListener("click", (e) => (e.stopPropagation(), select(i, true)));
      markers.push(new maplibregl.Marker({ element: el, anchor: "bottom" }).setLngLat(ll(p)).addTo(map));
    });
    if (ref) {
      const el = document.createElement("div");
      el.className = "ref";
      markers.push(new maplibregl.Marker({ element: el }).setLngLat(ll(ref)).addTo(map));
    }

    // Frame points between the search sheet and the list
    const frame = (pts, maxZoom) => {
      const top = ("show" in plan.dataset ? plan.getBoundingClientRect().bottom : 0) + 50;
      const bottom = innerHeight - $("pick").getBoundingClientRect().top + 16;
      const camera = { bearing: 0, pitch: 0, duration: reduceMotion ? 0 : 700 };
      if (pts.length === 1) map.easeTo({ ...camera, center: pts[0], zoom: 13, padding: { top, bottom, left: 0, right: 0 } });
      else map.fitBounds(boundsOf(pts), { ...camera, maxZoom, padding: { top, bottom, left: 50, right: 50 } });
    };
    function select(i, preview) {
      sel = i;
      $("pick-list").querySelectorAll(".pick-row").forEach((r, j) => r.setAttribute("aria-selected", String(j === i)));
      markers.slice(0, places.length).forEach((m, j) => {
        const el = m.getElement();
        el.style.zIndex = j === i ? "2" : "1";
        if (j === i) (el.dataset.on = ""), delete el.dataset.off;
        else (el.dataset.off = ""), delete el.dataset.on;
      });
      showRouteLayers(!!now && distance(ll(now), ll(places[i])) < 50);
      if (preview) frame([ll(places[i])].concat(ref ? [ll(ref)] : []), 12);
    }
    picking.select = select;
    select(sel, false);
    frame(places.map(ll).concat(ref ? [ll(ref)] : []), 14);
  });
}
$("pick-list").addEventListener("click", (e) => {
  const row = e.target.closest(".pick-row");
  if (row && picking) picking.select(Number(row.dataset.i), true);
});
$("pick-close").addEventListener("click", () => picking?.cancel());
$("pick-ok").addEventListener("click", () => picking?.confirm());
// Editing a stop goes back to typing; the shown result no longer matches
for (const id of ["plan-from", "plan-to"]) {
  $(id).addEventListener("focus", () => picking?.cancel());
  $(id).addEventListener("input", () => {
    alt = null;
    syncSub();
  });
}

// ---- Under the search sheet: where the destination went, the trip, and "other candidates" ----
const sub = $("plan-sub");
function syncSub() {
  show(sub, "show" in plan.dataset && !!alt?.trip && !picking);
}
const hm = (s) => (s < 3600 ? `${Math.round(s / 60)}分` : `${Math.floor(s / 3600)}時間${Math.round((s % 3600) / 60)}分`);

async function drawRoute(from, to) {
  const r = await findRoute([from, to]);
  current = { name: `${from.name} → ${to.name}`, coords: r.coords, goal: to.name, length: r.length };
  ride.setRoute(current, routerTurns(r.coords, r.turns));
  handoff.setRoute({ name: current.name, coords: r.coords, turns: r.turns });
  if (map.getSource("route")) setRoute(map, r.coords); // otherwise drawn on load
  showRouteName();
  showIdle(true);
  // The search sheet stays open with the result under it; the map shows the route below them
  const trip = `${(r.length / 1000).toFixed(1)} km · ${hm(r.time)}${r.highway ? " · 高速あり" : ""}${r.toll ? " · 有料あり" : ""}`;
  if (alt) {
    alt.trip = trip;
    $("sub-place").innerHTML = `${esc(to.name)}<span>${esc(to.area)}</span>`;
    $("sub-trip").textContent = trip;
    document.activeElement?.blur?.();
    syncSub();
  } else {
    openPlan(false);
    toast(current.name, { body: trip });
  }
  const top = "show" in plan.dataset ? sub.getBoundingClientRect().bottom + 30 : ROUTE_PADDING.top;
  map.fitBounds(boundsOf(r.coords), { padding: { ...ROUTE_PADDING, top }, duration: reduceMotion ? 0 : 900 });
}

// A search goes straight to the nearest match; the others are one tap away ("他の候補")
plan.addEventListener("submit", async (e) => {
  e.preventDefault();
  if ("busy" in goBtn.dataset || ride.active || picking) return;
  const fromQ = $("plan-from").value.trim();
  const toQ = $("plan-to").value.trim();
  if (!toQ) return $("plan-to").focus();
  goBtn.dataset.busy = "";
  try {
    const from = fromQ ? (await findPlaces(fromQ, { near: await roughlyHere() }))[0] : await here();
    const to = (await findPlaces(toQ, { near: from }))[0];
    alt = parseLatLon(toQ) ? null : { q: toQ, from, to, trip: "" };
    await drawRoute(from, to);
  } catch (err) {
    toast("経路を引けませんでした", { body: err.message });
  } finally {
    delete goBtn.dataset.busy;
  }
});

const altBtn = $("alt");
altBtn.addEventListener("click", async () => {
  if (!alt || "busy" in altBtn.dataset || ride.active || picking) return;
  altBtn.dataset.busy = "";
  try {
    const places = await findPlaces(alt.q, { near: alt.from, wide: true });
    delete altBtn.dataset.busy;
    const to = await pick(places, alt.from, "to", alt.to);
    if (distance(ll(to), ll(alt.to)) < 50) return;
    altBtn.dataset.busy = "";
    alt.to = to;
    await drawRoute(alt.from, to);
  } catch (err) {
    if (err !== CANCEL) toast("経路を引けませんでした", { body: err.message });
  } finally {
    delete altBtn.dataset.busy;
  }
});

map.on("load", () => {
  addRoute(map, current.coords, pal, getComputedStyle(document.documentElement).getPropertyValue("--route").trim());
});

// ---- ?perf: GPU name and frame rate ----
if (params.has("perf")) {
  const box = document.createElement("div");
  box.className = "perf";
  document.body.append(box);
  const canvas = map.getCanvas();
  const gl = canvas.getContext("webgl2") ?? canvas.getContext("webgl");
  const ext = gl?.getExtension("WEBGL_debug_renderer_info");
  const gpu = gl ? gl.getParameter(ext ? ext.UNMASKED_RENDERER_WEBGL : gl.RENDERER) : "WebGL なし";
  let frames = 0;
  let t0 = performance.now();
  const tick = (now) => {
    frames++;
    if (now - t0 >= 500) {
      box.textContent = `GPU: ${gpu}\n${Math.round((frames * 1000) / (now - t0))} コマ/秒`;
      frames = 0;
      t0 = now;
    }
    requestAnimationFrame(tick);
  };
  requestAnimationFrame(tick);
}
