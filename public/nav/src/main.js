// Bike navigation planner: a map of only water, roads and place names. Find a destination from where you are,
// check the route, and send the plan to the watch (the watch guides the ride).
// Nothing works without the current location, so the screen asks for it first and stays on that guidance until it has one.
//
//   ?theme=dark ... night palette (default is day; ignores the device setting so it stays readable in sunlight)
//   ?perf       ... show the GPU name and frame rate at bottom left (to check the GPU is used on PC/phone)
import { bearing, distance, measure, nearestOnLine, pointAt, slice } from "./geo.js";
import { createHandoff } from "./handoff.js";
import { createLink } from "./link.js";
import { findPlaces, parseLatLon, route as findRoute, townAt } from "./router.js";
import { addRoute, buildStyle, PALETTES, setAhead, setRoute } from "./style.js";
import { toast } from "./toast.js";
import { confetti } from "./confetti.js";

const $ = (id) => document.getElementById(id);
const params = new URLSearchParams(location.search);
const theme = params.get("theme") === "dark" ? "dark" : "light";
document.documentElement.dataset.theme = theme;
document.querySelector('meta[name="theme-color"]').content = PALETTES[theme].bg;
const pal = PALETTES[theme];
const reduceMotion = matchMedia("(prefers-reduced-motion: reduce)").matches;
const show = (el, on) => (on ? (el.dataset.show = "") : delete el.dataset.show);

// The route on screen; null until one is searched
let current = null;

// ---- Map ----
const boundsOf = (coords) => coords.reduce((b, c) => b.extend(c), new maplibregl.LngLatBounds());
const ROUTE_PADDING = { top: 80, bottom: 90, left: 40, right: 80 };
const map = new maplibregl.Map({
  container: "map",
  style: buildStyle(pal),
  center: [137.7, 36.2], // Japan, until the first fix
  zoom: 4.6,
  attributionControl: false,
  maxPitch: 70,
  fadeDuration: 200,
  localIdeographFontFamily: '"Hiragino Sans", "Noto Sans JP", "Yu Gothic", "Meiryo", sans-serif',
});
map.addControl(
  new maplibregl.AttributionControl({
    compact: true,
    customAttribution: '道すじ：<a href="https://www.openstreetmap.org/copyright" target="_blank" rel="noopener">© OpenStreetMap contributors</a>',
  }),
  "bottom-left", // the search sheet holds the top
);

// If background tiles fail to load (e.g. no signal), notify once
let tileErrorShown = false;
map.on("error", (e) => {
  if (tileErrorShown || !e.sourceId || e.sourceId === "route" || e.sourceId === "route-ahead" || e.sourceId === "route-ends") return;
  tileErrorShown = true;
  toast("背景の地図を読み込めませんでした", { body: "走る道すじだけを表示しています" });
});

// ---- Plan for the watch (opened by the go button once a route is drawn) ----
const handoff = createHandoff({ toast, onOpen: () => openPlan(false), onDone: () => current && startNav() });

// ---- Watch badge: always on the screen (above the locate button) ----
createLink();

// Buttons shown when nothing else (choosing among candidates) has the screen
const idle = [$("locate"), $("link")];
function showIdle(on) {
  for (const el of idle) show(el, on);
  if (!on) handoff.close();
}

// ---- Bearing (shown only when rotated) ----
const compass = $("compass");
function updateCompass() {
  compass.style.setProperty("--bearing", `${-map.getBearing()}deg`);
  show(compass, !nav && (Math.abs(map.getBearing()) > 0.5 || map.getPitch() > 1)); // navigating turns the map on purpose
}
map.on("rotate", updateCompass);
map.on("pitch", updateCompass);
compass.addEventListener("click", () => map.easeTo({ bearing: 0, pitch: 0, duration: reduceMotion ? 0 : 500 }));

// ---- Current location: required. Watched from the start; until the first fix a full-screen guidance covers the app ----
const inApp = typeof window.Watch?.send === "function";
// Words only where the rider must act (DESIGN.md): waiting shows just the pin and the spinner
const GATE = {
  wait: ["", ""],
  denied: ["位置情報を許可", inApp ? "設定 › アプリ › バイクナビ › 権限 › 位置情報" : "アドレスバーの左のマーク › 位置情報 › 許可"],
  off: ["GPS をオン", ""],
};
const gate = $("gate");
function setGate(state) {
  if (!state) return show(gate, false);
  gate.dataset.state = state;
  $("gate-title").textContent = GATE[state][0];
  gate.setAttribute("aria-label", GATE[state][0] || "現在地を探しています");
  $("gate-body").textContent = GATE[state][1];
  show(gate, true);
}

let fix = null; // { lat, lon, at }
// Where I am: a dot, or while navigating an arrow lying on the map and pointing the way
let meDot = null;
let meArrow = null;
function placeMe() {
  if (!fix) return;
  const at = [fix.lon, fix.lat];
  if (!meDot) {
    const dot = document.createElement("div");
    dot.className = "me";
    meDot = new maplibregl.Marker({ element: dot });
    const arrow = document.createElement("div");
    arrow.className = "me-arrow";
    arrow.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 2.5l7.5 18L12 16.5l-7.5 4z" fill="#1d6bf0" stroke="#fff" stroke-width="1.8" stroke-linejoin="round"/></svg>';
    meArrow = new maplibregl.Marker({ element: arrow, rotationAlignment: "map", pitchAlignment: "map" });
  }
  if (nav) {
    meDot.remove();
    meArrow.setLngLat(at).setRotation(nav.heading ?? 0).addTo(map);
  } else {
    meArrow.remove();
    meDot.setLngLat(at).addTo(map);
  }
}
let sim = null; // timer of the simulated ride on localhost
let watchId = null;
function onFix(pos) {
  const first = !fix;
  fix = { lat: pos.coords.latitude, lon: pos.coords.longitude, at: Date.now() };
  const at = [fix.lon, fix.lat];
  updateNav(false);
  placeMe();
  nameHere();
  if (first) {
    setGate(null);
    map.jumpTo({ center: at, zoom: 14 });
    // The attribution starts open; fold it to the i so it doesn't sit under the buttons (the i reopens it)
    const attrib = document.querySelector(".maplibregl-ctrl-attrib");
    attrib?.classList.remove("maplibregl-compact-show");
    attrib?.removeAttribute("open");
  }
}
// The start row says which town "現在地" is ("現在地（日田市）"); looked up again only after moving a few km
let townFix = null;
async function nameHere() {
  if (townFix && distance([townFix.lon, townFix.lat], [fix.lon, fix.lat]) < 3000) return;
  townFix = fix;
  let town = "";
  try {
    town = await townAt(fix);
  } catch {} // offline: plain "現在地"
  $("plan-from").placeholder = town ? `現在地（${town}）` : "現在地";
}
function onFixError(err) {
  // Once the app has a position, a lost fix only stops the dot moving
  if (!fix) setGate(err.code === 1 ? "denied" : "off");
}
function startLocating() {
  if (watchId !== null) navigator.geolocation.clearWatch(watchId);
  if (!navigator.geolocation) return setGate("off");
  setGate("wait");
  // Real fixes are ignored while a local ride is simulated (below)
  watchId = navigator.geolocation.watchPosition((p) => !sim && onFix(p), onFixError, { enableHighAccuracy: true, maximumAge: 5000, timeout: 20000 });
}
$("gate-retry").addEventListener("click", startLocating);
startLocating();

$("locate").addEventListener("click", () => {
  if (nav) return ((nav.follow = true), updateNav(true)); // back to the whole way ahead
  if (fix) map.flyTo({ center: [fix.lon, fix.lat], zoom: Math.max(map.getZoom(), 14), bearing: 0, pitch: 0, duration: reduceMotion ? 0 : 900, essential: true });
});

// ---- Route search (always at the top): place names (or "lat,lon"); an empty start means the current location ----
// The go button searches; once a route is drawn it turns into the start mark, which starts the ride:
// the sheet below builds the plan and sends it to the watch.
const plan = $("plan");
const goBtn = $("plan-go");
function openPlan(on) {
  if (on) {
    handoff.close();
    setTimeout(() => $("plan-to").focus(), 50); // the start defaults to where you are
  } else {
    document.activeElement?.blur?.();
    if (nav) showNavBar(true); // leaving the search while navigating goes back to the bar
  }
  syncSub();
}
function setReady(on) {
  if (on) goBtn.dataset.ready = "";
  else delete goBtn.dataset.ready;
  goBtn.setAttribute("aria-label", on ? "ナビを始める（時計に送る）" : "経路を引く");
}
map.on("click", () => !picking && openPlan(false));
document.addEventListener("keydown", (e) => e.key === "Escape" && (picking ? picking.cancel() : (openPlan(false), handoff.close())));
$("plan-from").addEventListener("keydown", (e) => {
  if (e.key === "Enter") {
    e.preventDefault();
    $("plan-to").focus();
  }
});

// The watched position (the screen can't be used without one)
const here = async () => {
  if (!fix) throw new Error("現在地がまだわかりません");
  return { lat: fix.lat, lon: fix.lon, name: "現在地" };
};
// Position to rank a typed start by
const roughlyHere = async () => (fix ? { lat: fix.lat, lon: fix.lon } : { lat: map.getCenter().lat, lon: map.getCenter().lng });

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
const ROUTE_LAYERS = ["route-casing", "route-passed", "route-ahead", "route-ends"];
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
    // First view: everything up to the second farthest from ref (the farthest one alone would zoom far out)
    const near = ref && places.length >= 2 ? [...places].sort((a, b) => distance(ll(ref), ll(a)) - distance(ll(ref), ll(b))).slice(0, -1) : places;
    frame(near.map(ll).concat(ref ? [ll(ref)] : []), 14);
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
    setReady(false);
    syncSub();
  });
}

// ---- Under the search sheet: where the destination went, the trip, and "other candidates" ----
const sub = $("plan-sub");
function syncSub() {
  show(sub, !!alt?.trip && !picking && "show" in plan.dataset);
}
const hm = (s) => (s < 3600 ? `${Math.round(s / 60)}分` : `${Math.floor(s / 3600)}時間${Math.round((s % 3600) / 60)}分`);

async function drawRoute(from, to) {
  const r = await findRoute([from, to]);
  // A new route while navigating ends the old ride; the start button begins the new one
  if (nav) (nav = null), show(navbar, false), show($("arrive"), false), show(plan, true), map.setPadding({ top: 0, bottom: 0, left: 0, right: 0 }), updateCompass();
  current = { name: `${from.name} → ${to.name}`, coords: r.coords, goal: to.name, length: r.length, time: r.time };
  handoff.setRoute({ name: current.name, coords: r.coords, turns: r.turns });
  if (map.getSource("route")) setRoute(map, r.coords); // otherwise drawn on load
  showIdle(true);
  setReady(true);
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
  const top = ("show" in sub.dataset ? sub : plan).getBoundingClientRect().bottom + 30;
  map.fitBounds(boundsOf(r.coords), { padding: { ...ROUTE_PADDING, top }, duration: reduceMotion ? 0 : 900 });
}

// A search goes straight to the nearest match; the others are one tap away ("他の候補")
let goAfterPick = false; // the go button was pressed while choosing: start the ride to the selected one
plan.addEventListener("submit", async (e) => {
  e.preventDefault();
  if (picking) return (goAfterPick = true), picking.confirm();
  if ("busy" in goBtn.dataset) return;
  if ("ready" in goBtn.dataset) return handoff.start(); // the ride starts once the watch has it (onDone)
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
  if (!alt || "busy" in altBtn.dataset || picking) return;
  altBtn.dataset.busy = "";
  try {
    const places = await findPlaces(alt.q, { near: alt.from, wide: true });
    delete altBtn.dataset.busy;
    const to = await pick(places, alt.from, "to", alt.to);
    const start = goAfterPick;
    if (distance(ll(to), ll(alt.to)) >= 50) {
      altBtn.dataset.busy = "";
      if (start) goBtn.dataset.busy = "";
      alt.to = to;
      await drawRoute(alt.from, to);
    }
    if (start) handoff.start();
  } catch (err) {
    if (err !== CANCEL) toast("経路を引けませんでした", { body: err.message });
  } finally {
    goAfterPick = false;
    delete altBtn.dataset.busy;
    delete goBtn.dataset.busy;
  }
});

// ---- Navigating (after the start button): a tilted, heading-up view that follows me, like car navigation,
// with distance left and arrival time. The watch does the turn-by-turn; the phone is for checking and searching again. ----
const navbar = $("navbar");
let nav = null; // { line, time, s, follow }
const NAV_PITCH = 60;
const NAV_ZOOM = 16;
function showNavBar(on) {
  show(navbar, on);
  show(plan, !on);
  syncSub();
}
function startNav() {
  nav = { line: measure(current.coords), time: current.time, s: 0, follow: true, startedAt: Date.now(), goal: current.goal, arrived: null };
  $("nav-goal").textContent = current.goal;
  showNavBar(true);
  updateNav(true);
  placeMe();
  simulate(true);
}
// On localhost the position never moves, so after the start the ride is simulated along the route,
// reaching the end in about a minute (at least 50 m each second), to check the navigating view and the arrival. ?real turns it off
const LOCAL = /^(localhost|127\.0\.0\.1)$/.test(location.hostname) && !params.has("real");
function simulate(on) {
  clearInterval(sim);
  sim = null;
  if (!on || !LOCAL || !nav) return;
  const line = nav.line;
  const step = Math.max(50, line.length / 60);
  let s = 0;
  sim = setInterval(() => {
    if (!nav || nav.line !== line || s >= line.length) return simulate(false);
    s = Math.min(line.length, s + step);
    const { coord } = pointAt(line, s);
    onFix({ coords: { latitude: coord[1], longitude: coord[0] } });
  }, 1000);
}
function endNav() {
  nav = null;
  show($("arrive"), false);
  simulate(false);
  placeMe();
  if (current) setAhead(map, current.coords);
  showNavBar(false);
  // Back to the flat, north-up map of the whole route (and drop the follow view's padding, which the map keeps)
  map.setPadding({ top: 0, bottom: 0, left: 0, right: 0 });
  const camera = { bearing: 0, pitch: 0, duration: reduceMotion ? 0 : 900 };
  if (current) map.fitBounds(boundsOf(current.coords), { ...camera, padding: { ...ROUTE_PADDING, top: plan.getBoundingClientRect().bottom + 30 } });
  else map.easeTo({ ...camera, ...(fix && { center: [fix.lon, fix.lat], zoom: 14 }) }); // the first view: where I am
  updateCompass();
}
// Done after arriving: back to the first screen (empty search, no route, the map at where I am).
// The × while riding keeps the route, so the ride can be started again.
function finishNav() {
  current = null;
  alt = null;
  handoff.setRoute(null);
  setRoute(map, []);
  setReady(false);
  $("plan-from").value = "";
  $("plan-to").value = "";
  endNav();
}
const clock = (t) => new Date(t).toLocaleTimeString("ja-JP", { hour: "2-digit", minute: "2-digit" });
function updateNav(refit) {
  if (!nav) return;
  const { line } = nav;
  if (fix) nav.s = nearestOnLine(line, [fix.lon, fix.lat]).s;
  const left = Math.max(0, line.length - nav.s);
  $("nav-left").textContent = left < 10_000 ? (left / 1000).toFixed(1) : Math.round(left / 1000).toLocaleString("ja-JP");
  $("nav-eta").textContent = clock(Date.now() + (nav.time * left) / Math.max(1, line.length) * 1000);
  $("nav-bar").style.width = `${((nav.s / Math.max(1, line.length)) * 100).toFixed(1)}%`;
  setAhead(map, left > 1 ? slice(line, nav.s, line.length) : []);
  // Arrived: within 50 m of the end along the route, or 60 m from the goal itself
  if (!nav.arrived && fix && (left <= 50 || distance([fix.lon, fix.lat], line.coords[line.coords.length - 1]) <= 60)) arrive();
  // The way I'm heading: the route 40 m ahead (GPS heading wobbles)
  const a = pointAt(line, nav.s);
  const b = pointAt(line, Math.min(line.length, nav.s + 40), a.i);
  const heading = left > 1 ? bearing(a.coord, b.coord) : (nav.heading ?? map.getBearing());
  nav.heading = heading;
  // Follow me, tilted, with the way ahead pointing up
  if (!nav.follow || !fix) return;
  map.easeTo({
    center: [fix.lon, fix.lat],
    bearing: heading,
    pitch: NAV_PITCH,
    zoom: refit ? NAV_ZOOM : map.getZoom(),
    // Me in the lower part of the screen so more of the way ahead shows
    padding: { top: Math.round(innerHeight * 0.45), bottom: 40, left: 0, right: 0 },
    duration: reduceMotion ? 0 : refit ? 1400 : 1000,
    // Steady between fixes; the default ease only when entering. (Passing easing: undefined breaks MapLibre's animation)
    ...(refit ? {} : { easing: (t) => t }),
  });
}
map.on("dragstart", () => nav && (nav.follow = false));

// ---- Arrival: the card stays until ended. The confetti plays once, when the screen is actually seen:
// right away if it is visible, else the next time the phone is looked at (in a pocket the page is hidden) ----
const hm2 = (ms) => {
  const m = Math.max(1, Math.round(ms / 60_000));
  return m < 60 ? `${m}<small>分</small>` : `${Math.floor(m / 60)}<small>時間</small>${m % 60}<small>分</small>`;
};
function arrive() {
  nav.arrived = { at: Date.now(), m: nav.line.length, ms: Date.now() - nav.startedAt, shown: false };
  $("arrive-goal").textContent = nav.goal;
  $("arrive-km").textContent = (nav.arrived.m / 1000).toFixed(1);
  $("arrive-time").innerHTML = hm2(nav.arrived.ms);
  $("arrive-at").textContent = clock(nav.arrived.at);
  show($("arrive"), true);
  celebrate();
}
function celebrate() {
  if (!nav?.arrived || nav.arrived.shown || document.visibilityState !== "visible") return;
  nav.arrived.shown = true;
  const r = $("arrive-mark").getBoundingClientRect();
  const css = getComputedStyle(document.documentElement);
  const colors = ["--route", "--sev-turn", "--sev-sharp", "--text"].map((v) => css.getPropertyValue(v).trim()).concat("#0d8a4e", "#f2c230");
  confetti($("confetti"), [r.left + r.width / 2, r.top + r.height / 2], colors);
  navigator.vibrate?.([30, 60, 30]);
}
document.addEventListener("visibilitychange", celebrate);
$("arrive-end").addEventListener("click", finishNav);
$("nav-main").addEventListener("click", () => {
  showNavBar(false);
  openPlan(true);
});
$("nav-end").addEventListener("click", endNav);

map.on("load", () => {
  addRoute(map, current?.coords ?? [], pal, getComputedStyle(document.documentElement).getPropertyValue("--route").trim());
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
