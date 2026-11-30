// Ride demo. Rides the current route (the bundled Hakone sample, or one searched on the page), slowing for curves,
// with the camera following from behind.
// The screen shows only the next curve's shape and distance, distance left, and arrival time.
//
// Speed, duration and guidance points (curves and junction turns) use the same computation as the plan for the watch (plan.js).
import { bearing, measure, pointAt, slice, turn } from "./geo.js";
import { atStep, maneuvers, speedProfile, timeProfile, V_MAX, V_MIN } from "./plan.js";
import { setRiding } from "./style.js";

const PITCH = 55;
const LOOK = 800; // distance (m) at which to start announcing the next curve; farther away it shows "straight on" and the distance to the curve
const MULTS = [1, 4, 10]; // fast-forward multipliers

const $ = (id) => document.getElementById(id);
const easeOutCubic = (t) => 1 - (1 - t) ** 3;
const lerp = (a, b, t) => a + (b - a) * t;
const toward = (current, target, rate, dt) => current + (target - current) * (1 - Math.exp(-rate * dt));
const towardAngle = (current, target, rate, dt) => (current + turn(current, target) * (1 - Math.exp(-rate * dt)) + 360) % 360;
const show = (el, on) => (on ? (el.dataset.show = "") : delete el.dataset.show);

// Round finer when near (so far-away numbers do not flicker every frame)
function formatDist(m) {
  if (m >= 1000) return `${(m / 1000).toFixed(1)}<small>km</small>`;
  const r = m >= 300 ? 50 : m >= 100 ? 10 : 5;
  return `${Math.round(m / r) * r}<small>m</small>`;
}

/**
 * route: { name, coords: [[lon, lat], ...], goal (name shown on arrival) }.
 * turns: junction turns placed on the route [{ s, dir }]. Both can be replaced with setRoute while stopped.
 */
export function createRide({ map, route, turns, toast, onStart, onEnd, reduceMotion }) {
  let R, line, v, t, curves;
  function load(r, tr) {
    R = r;
    line = measure(r.coords);
    v = speedProfile(r.coords);
    t = timeProfile(v);
    curves = maneuvers(r.coords, tr).map((m) => ({ s: m.s, dir: m.dir === "R" ? "right" : "left", kind: m.kind }));
  }
  load(route, turns);

  const turnEl = $("turn");
  const ridebar = $("ridebar");
  const recenter = $("recenter");
  const multBtn = $("ride-mult");
  const el = { dist: $("turn-dist"), left: $("ride-left"), eta: $("ride-eta") };
  // called every frame, so touch the DOM only on change
  const last = {};
  const put = (key, value, write) => {
    if (last[key] === value) return;
    last[key] = value;
    write(value);
  };

  const riderEl = document.createElement("div");
  riderEl.className = "rider";
  riderEl.innerHTML = `<svg viewBox="0 0 36 36" aria-hidden="true"><circle cx="18" cy="18" r="14" style="fill:var(--puck)" stroke="#fff" stroke-width="3"/><path d="M18 8.5l6.5 14-6.5-3.4-6.5 3.4z" style="fill:var(--puck-ink)"/></svg>`;
  const marker = new maplibregl.Marker({ element: riderEl, rotationAlignment: "map", pitchAlignment: "map" });

  let mult = 4;
  let run = null;

  const padding = () => ({ top: Math.round(window.innerHeight * 0.4), bottom: 0, left: 0, right: 0 });

  function start() {
    if (run) return;
    run = { s: 0, hint: 0, follow: true, catchup: 0, from: null, raf: 0, last: 0, lastData: 0, cam: null, heading: 0 };
    onStart();
    setRiding(map, true);
    const p0 = R.coords[0];
    const b0 = bearing(p0, pointAt(line, 80).coord);
    run.heading = b0;
    marker.setLngLat(p0).setRotation(b0).addTo(map);
    for (const k in last) delete last[k];
    update(0);
    show(turnEl, true);
    show(ridebar, true);
    const cam = { center: p0, zoom: 16.6, bearing: reduceMotion ? 0 : b0, pitch: reduceMotion ? 0 : PITCH, padding: padding() };
    run.cam = { zoom: cam.zoom, bearing: cam.bearing };
    const go = () => {
      if (!run || run.raf) return;
      run.last = performance.now();
      run.raf = requestAnimationFrame(frame);
    };
    if (reduceMotion) {
      map.jumpTo(cam);
      go();
    } else {
      // Fly over the map to the start point (a one-time motion to show where it is)
      map.flyTo({ ...cam, duration: 2000, curve: 1.6, essential: true });
      map.once("moveend", go);
    }
  }

  function frame(now) {
    if (!run) return;
    const dt = Math.min(0.1, (now - run.last) / 1000); // avoid a big jump when the tab returns, etc.
    run.last = now;
    const sp = Math.max(V_MIN, atStep(v, run.s, line.length));
    run.s = Math.min(line.length, run.s + sp * dt * mult);
    const p = pointAt(line, run.s, run.hint);
    run.hint = p.i;
    const at = (d) => pointAt(line, Math.max(0, Math.min(line.length, run.s + d)), p.i).coord;

    // Marker heading comes from the feet, camera heading from slightly ahead; both are eased
    const fast = Math.sqrt(mult);
    run.heading = towardAngle(run.heading, bearing(at(-4), at(8)), 10 * fast, dt);
    run.cam.bearing = reduceMotion ? 0 : towardAngle(run.cam.bearing, bearing(at(-15), at(60)), 2.2 * fast, dt);
    run.cam.zoom = toward(run.cam.zoom, 17.1 - (sp / V_MAX) * 0.9 - (mult >= 10 ? 0.6 : mult >= 4 ? 0.25 : 0), 1.2, dt);
    marker.setLngLat(p.coord).setRotation(run.heading);

    if (run.follow) {
      let center = p.coord;
      let b = run.cam.bearing;
      let z = run.cam.zoom;
      let pitch = reduceMotion ? 0 : PITCH;
      if (run.catchup > 0) {
        // "Back to follow": ease from the stopped camera to the current-position camera over 0.6s
        run.catchup = Math.min(1, run.catchup + dt / 0.6);
        const k = easeOutCubic(run.catchup);
        const f = run.from;
        center = [lerp(f.center[0], p.coord[0], k), lerp(f.center[1], p.coord[1], k)];
        b = (f.bearing + turn(f.bearing, b) * k + 360) % 360;
        z = lerp(f.zoom, z, k);
        pitch = lerp(f.pitch, pitch, k);
        if (run.catchup >= 1) run.catchup = 0;
      }
      map.jumpTo({ center, bearing: b, zoom: z, pitch });
    }

    if (now - run.lastData > 150) {
      run.lastData = now;
      if (run.s < line.length - 1) map.getSource("route-ahead").setData({ type: "Feature", properties: {}, geometry: { type: "LineString", coordinates: slice(line, run.s, line.length) } });
    }
    update(run.s);

    if (run.s >= line.length) finish(true);
    else run.raf = requestAnimationFrame(frame);
  }

  function update(s) {
    const c = curves.find((x) => x.s > s - 3);
    const dist = c ? Math.max(0, c.s - s) : null;
    const near = c && dist <= LOOK;
    put("kind", near ? c.kind : "straight", (x) => (turnEl.dataset.kind = x));
    put("dir", near ? c.dir : "", (x) => (turnEl.dataset.dir = x));
    put("dist", dist === null ? "—" : formatDist(dist), (x) => (el.dist.innerHTML = x));
    put("left", formatDist(line.length - s), (x) => (el.left.innerHTML = x));
    // Arrival time is computed from the remaining time, including fast-forward
    const rest = (t[t.length - 1] - atStep(t, s, line.length)) / mult;
    const eta = new Date(Date.now() + rest * 1000).toLocaleTimeString("ja-JP", { hour: "2-digit", minute: "2-digit" });
    put("eta", eta, (x) => (el.eta.textContent = x));
  }

  function finish(arrived) {
    if (!run) return;
    cancelAnimationFrame(run.raf);
    run = null;
    show(turnEl, false);
    show(ridebar, false);
    show(recenter, false);
    marker.remove();
    setRiding(map, false);
    map.getSource("route-ahead").setData({ type: "Feature", properties: {}, geometry: { type: "LineString", coordinates: R.coords } });
    map.easeTo({ padding: { top: 0, bottom: 0, left: 0, right: 0 }, pitch: 0, bearing: 0, zoom: Math.min(map.getZoom(), 14.5), duration: reduceMotion ? 0 : 900 });
    onEnd();
    if (arrived) {
      toast(`${R.goal}に着きました`, { body: `${R.name} · ${(line.length / 1000).toFixed(1)} km` });
    }
  }

  // If the map is moved by hand mid-ride, stop following and show "Back to follow"
  const userMoved = (e) => {
    if (!run || !e.originalEvent || !run.follow) return;
    run.follow = false;
    show(recenter, true);
  };
  for (const ev of ["dragstart", "rotatestart", "pitchstart", "zoomstart"]) map.on(ev, userMoved);
  recenter.addEventListener("click", () => {
    if (!run) return;
    run.follow = true;
    run.catchup = 0.0001;
    run.from = { center: map.getCenter().toArray(), bearing: map.getBearing(), zoom: map.getZoom(), pitch: map.getPitch() };
    show(recenter, false);
  });

  multBtn.addEventListener("click", () => {
    mult = MULTS[(MULTS.indexOf(mult) + 1) % MULTS.length];
    multBtn.textContent = `×${mult}`;
  });
  $("ride-stop").addEventListener("click", () => finish(false));

  return {
    start,
    setRoute(r, tr) {
      if (!run) load(r, tr);
    },
    get active() {
      return run !== null;
    },
  };
}
