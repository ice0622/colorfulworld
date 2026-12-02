// Hand the searched route to the watch: build the plan (src/osm.js, Overpass + plan.js) and send it.
// The sheet is one ring button: the ring fills while the plan is built and sent, and when it closes
// the paper plane folds into a check. Pressing the ring on the way stops it (the plane folds into ‖); pressing again goes on.
// Inside the phone app (WebView) window.Watch.send(json) sends to the watch and returns an id; the app answers with
// a "watchresult" event { id, ok, held, message } once the watch has saved the plan (or failed).
// In a plain browser the ring saves the plan as a file instead (send it with projects/wear-nav/scripts/watch.sh plan).
//
// Two kinds of progress, kept apart (DESIGN.md "進みの見せ方"):
// - the work goes by stages (fetch, build, send). A finished stage's result is kept for the route;
//   stopping drops only the request in flight, and going on restarts that stage from its start.
// - the ring only moves forward. Stopping holds it where it is (the floor); going on creeps on from there
//   while the work catches up. It closes only when the watch has the plan.

import { corridorKeep, overpass, planFromRoute, planWarnings } from "./osm.js";
import { openRoads, rangeReader, roadsNear } from "./roads.js";
import { distance } from "./geo.js";

// On localhost the road collection and the watch are mocked, so the whole flow (ring, stop, check) can be watched
// without Overpass or a phone. Add ?real to the URL to use the real ones.
const MOCK = /^(localhost|127\.0\.0\.1)$/.test(location.hostname) && !new URLSearchParams(location.search).has("real");

const wait = (ms, signal) =>
  new Promise((resolve, reject) => {
    const t = setTimeout(resolve, ms);
    signal?.addEventListener("abort", () => (clearTimeout(t), reject(new DOMException("aborted", "AbortError"))), { once: true });
  });

// Our own road data (scripts/build-roads.py), read in parts. Routes it does not cover fall back to Overpass
const ROADS_URL = new URL("roads/kyushu.roads", document.baseURI).href; // baseURI: the site page sets <base href="/nav/">
let roadsOpen = null;

/** Roads around the route from our own data, or null when it is missing or does not cover the route */
async function fromRoads(coords) {
  try {
    roadsOpen ??= openRoads(rangeReader(ROADS_URL));
    const roads = await roadsOpen;
    const { osm, stats } = await roadsNear(roads, coords, corridorKeep(coords));
    return stats.tiles === 0 ? null : osm;
  } catch (err) {
    roadsOpen = null;
    console.warn("handoff: 道のデータを読めないので Overpass にします", err);
    return null;
  }
}

/** Stand-in for overpass: a pause per query */
const mockOverpass = (kind, signal) => wait(2500, signal).then(() => ({ elements: [] }));

/** Stand-in for planFromRoute: walks the same stages through fetchOsm (so kept stages are skipped) */
async function mockPlanFromRoute({ name, coords }, { signal, onStage, fetchOsm }) {
  let m = 0;
  for (let i = 1; i < coords.length; i++) m += distance(coords[i - 1], coords[i]);
  onStage?.(0);
  await fetchOsm("osm");
  onStage?.(1);
  await wait(500, signal);
  const kinds = [...Array(6).fill("turn"), ...Array(2).fill("hair"), ...Array(9).fill("sharp")];
  const plan = { v: 1, name, route: coords, time: [0, (m / 1000 / 40) * 3600], maneuvers: kinds.map((kind) => ({ kind })), branches: [] };
  return { plan, report: { wpts: 1, router: 1, fit: 1, clashes: [] } };
}

/** Stand-in for the phone app's window.Watch: answers "saved" after a moment */
const mockWatch = {
  send() {
    const id = `mock-${Date.now()}`;
    setTimeout(() => window.dispatchEvent(new CustomEvent("watchresult", { detail: { id, ok: true, held: false } })), 1500);
    return id;
  },
};

const $ = (id) => document.getElementById(id);
const show = (el, on) => (on ? (el.dataset.show = "") : delete el.dataset.show);
const fileName = (name) => `${name.replace(/[\\/:*?"<>|\s]+/g, "")}.json`;
const calm = () => matchMedia("(prefers-reduced-motion: reduce)").matches;

// Ring segments [start, length, time constant s]: fetch, build, send.
// Inside a step the real progress is unknown, so the ring creeps toward the step's end and never reaches it.
const SEG = [
  [0, 0.75, 15],
  [0.75, 0.1, 1],
  [0.85, 0.15, 1.5],
];
const SEND = SEG.at(-1);
const R = 78;
const C = 2 * Math.PI * R;

// The icon is 5 lines that fold between shapes, on the 24 grid.
// Plane -> check: the fold becomes the long leg, the lower-left edge the short leg, the outer edges shrink into points and fade.
// Plane -> ‖: the plane is mirror-symmetric about x + y = 24. Its two long outer edges (equal length) become the bars:
// the whole icon turns -45° (nose up) while the two edges close by the same angle each way into parallels,
// keeping their length. The three short lines shrink where they are and fade.
// Shapes are drawn at 0.7 so the plane's edges make bars of a pause's length (13); the check matches.
const SCALE = 0.7;
const scaled = (lines) => lines.map((l) => l.map((v) => 12 + (v - 12) * SCALE));
const PLANE = scaled([[10.5, 13.5, 15.5, 8.5], [3.5, 11, 10.5, 13.5], [3.5, 11, 20.5, 3.5], [20.5, 3.5, 13, 20.5], [13, 20.5, 10.5, 13.5]]);
const EDGE = Math.hypot(17, 7.5) * SCALE; // the long outer edges' length, kept by the bars
// A bar at x = 12 + dx, drawn turned +45° so the icon's -45° stands it upright. Bars sit half their length apart
const bar = (dx) => {
  const c = Math.SQRT1_2, cx = 12 + dx * c, cy = 12 + dx * c, h = EDGE / 2;
  return [cx + c * h, cy - c * h, cx - c * h, cy + c * h];
};
const dot = ([x1, y1, x2, y2]) => [(x1 + x2) / 2, (y1 + y2) / 2, (x1 + x2) / 2, (y1 + y2) / 2];
const SHAPES = {
  plane: { lines: PLANE, alpha: [1, 1, 1, 1, 1], tilt: 0 },
  check: { lines: scaled([[9, 18, 20.5, 6.5], [3.5, 12.5, 9, 18], [14, 13, 14, 13], [20.5, 6.5, 20.5, 6.5], [9, 18, 9, 18]]), alpha: [1, 1, 0, 0, 0], tilt: 0 },
  pause: { lines: [dot(PLANE[0]), dot(PLANE[1]), bar(-EDGE / 4), bar(EDGE / 4), dot(PLANE[4])], alpha: [0, 0, 1, 1, 0], tilt: -45 },
};

// A line as a rigid stick: centre, angle and length move, so a stick that keeps its length never shrinks on the way.
// It turns the short way (lines have no direction); a line that is a point takes the other end's angle.
const stick = ([x1, y1, x2, y2]) => ({ x: (x1 + x2) / 2, y: (y1 + y2) / 2, a: Math.atan2(y2 - y1, x2 - x1), l: Math.hypot(x2 - x1, y2 - y1) });
function turnLine(p, q, e) {
  const A = stick(p), B = stick(q);
  const a0 = A.l > 1e-6 ? A.a : B.a;
  const a1 = B.l > 1e-6 ? B.a : a0;
  const d = ((((a1 - a0 + Math.PI / 2) % Math.PI) + Math.PI) % Math.PI) - Math.PI / 2;
  const a = a0 + d * e, l = Math.max(0, A.l + (B.l - A.l) * e) / 2;
  const x = A.x + (B.x - A.x) * e, y = A.y + (B.y - A.y) * e;
  return [x - Math.cos(a) * l, y - Math.sin(a) * l, x + Math.cos(a) * l, y + Math.sin(a) * l];
}
const MORPH_MS = { check: 500, pause: 300, plane: 300 }; // the check is a reward (slower); ‖ and back answer a press
const backOut = (x) => 1 + 2.2 * Math.pow(x - 1, 3) + 1.2 * Math.pow(x - 1, 2);

/** opts: { toast, onOpen, onDone } (onDone: the watch has it and the modal has closed: start the ride) */
export function createHandoff({ toast, onOpen, onDone }) {
  const sheet = $("watch");
  const status = $("watch-status");
  const warn = $("watch-warn");
  const ring = $("watch-send");
  const caption = $("watch-phase");
  const fill = $("watch-fill");
  const icon = $("watch-icon");
  const lines = [...icon.querySelectorAll("line")];
  const watch = typeof window.Watch?.send === "function" ? window.Watch : MOCK ? mockWatch : null;
  const native = !!watch;
  if (MOCK && watch === mockWatch) console.info("handoff: 手元なので時計をモックにしています。道は roads/ のデータ、ないときはモック（?real で本物）");

  let route = null; // { name, coords, turns }
  let job = null; // { route, abort, memo: { osm? }, stage, stageAt, plan?, warnings? }
  let phase = "idle"; // idle | work | paused | send | done
  let failed = false; // paused by a failure, not by a press
  let sendId = null;
  let sendAt = 0;
  let acked = false;
  let shown = 0; // drawn ring fill, chases the target
  let floor = 0; // the ring never goes below what it has shown (set when stopped)
  let morph = { from: SHAPES.plane, to: "plane", at: 0, turn: false };
  let raf = 0;
  let last = 0;

  function label() {
    const send = native ? "時計に送る" : "計画を保存";
    const text = {
      idle: send,
      work: "止める",
      paused: native ? "続きから送る" : "続きから作る",
      send: native ? "時計に送っています" : "保存しています",
      done: native ? "時計が受け取りました" : "保存しました",
    }[phase];
    ring.setAttribute("aria-label", text);
    // Under the ring: what is happening now (the reason for a failure goes to the status line)
    caption.textContent = {
      idle: "",
      work: native ? "時計に送信中" : "計画を作っています",
      send: native ? "時計に送信中" : "計画を作っています",
      paused: failed ? "止まりました" : "止めています",
      done: native ? "時計が受け取りました" : "保存しました",
    }[phase];
    caption.toggleAttribute("data-done", phase === "done");
  }

  function setStatus(text, bad = false) {
    status.textContent = text ?? "";
    status.toggleAttribute("data-bad", bad);
  }

  function renderPlan() {
    warn.replaceChildren(
      ...(job?.warnings ?? []).map((w) => {
        const li = document.createElement("li");
        li.textContent = w;
        return li;
      }),
    );
  }

  // Build the plan, skipping the stages already fetched for this route
  async function make() {
    job?.abort.abort();
    const abort = new AbortController();
    const memo = job?.route === route ? job.memo : {};
    const me = (job = { route, abort, memo, stage: 0, stageAt: performance.now() });
    // Stage texts are shown by the ring; only waits and retries reach the line
    const onStatus = (t) => job === me && /待って/.test(t) && setStatus(t);
    renderPlan();
    try {
      const roads = memo.osm ? null : await fromRoads(route.coords);
      if (job !== me) return;
      // On localhost without our data, the whole build is a stand-in (Overpass is not asked)
      const real = roads || memo.osm?.elements.length || !MOCK;
      const { plan, report } = await (real ? planFromRoute : mockPlanFromRoute)(route, {
        signal: abort.signal,
        onStage: (i) => job === me && ((me.stage = i), (me.stageAt = performance.now())),
        onStatus,
        fetchOsm: async (kind, q) => (memo[kind] ??= roads ?? (await (MOCK ? mockOverpass(kind, abort.signal) : overpass(q, { signal: abort.signal, onStatus })))),
      });
      if (job !== me) return;
      me.plan = plan;
      me.warnings = planWarnings(report);
      if (phase === "work") setStatus("");
    } catch (err) {
      if (job !== me || abort.signal.aborted) return;
      if (phase === "work") stop(err.message);
    }
    renderPlan();
  }

  function setPhase(p) {
    phase = p;
    ring.toggleAttribute("data-done", p === "done");
    ring.toggleAttribute("data-paused", p === "paused");
    setMorph(p === "paused" ? "pause" : p === "done" ? "check" : "plane");
    label();
  }

  // Stop where it is. The request in flight is dropped; fetched stages and a built plan stay. reason: a failure's message
  function stop(reason = "") {
    floor = Math.max(floor, shown);
    if (job && !job.plan) job.abort.abort();
    failed = !!reason;
    setStatus(reason, failed);
    setPhase("paused");
  }

  // The icon's lines right now: from the shape it was in when the change began, toward the target shape
  function iconAt(now) {
    const to = SHAPES[morph.to];
    const k = calm() ? 1 : Math.min(1, (now - morph.at) / MORPH_MS[morph.to]);
    const e = morph.to === "plane" ? 1 - Math.pow(1 - k, 3) : backOut(k);
    const a = Math.min(1, k * 1.6); // the outer edges fade out early and come back early
    const { from, turn } = morph;
    return {
      // To and from ‖ the lines turn as sticks; the check keeps its straight fold with a small sway
      lines: to.lines.map((q, i) => (turn ? turnLine(from.lines[i], q, e) : q.map((v, j) => from.lines[i][j] + (v - from.lines[i][j]) * e))),
      alpha: to.alpha.map((v, i) => from.alpha[i] + (v - from.alpha[i]) * a),
      tilt: calm() ? to.tilt : from.tilt + (to.tilt - from.tilt) * e - (turn ? 0 : 10 * Math.sin(Math.PI * k)),
    };
  }

  function setMorph(to) {
    if (morph.to === to) return;
    const now = performance.now();
    // A change mid-way starts from where the lines are
    morph = { from: iconAt(now), to, at: now, turn: to === "pause" || morph.to === "pause" };
  }

  // Inside a stage the ring creeps toward the stage's end, from the stage's start or from where it was stopped
  function creep([a, l, T], since) {
    const from = Math.max(a, floor);
    return Math.max(floor, from + (a + l - from) * 0.92 * (1 - Math.exp(-since / 1000 / T)));
  }

  function target(now) {
    if (phase === "idle") return 0;
    if (phase === "done") return 1;
    if (phase === "paused") return floor;
    if (phase === "send") return acked ? 1 : creep(SEND, now - sendAt);
    if (job?.plan) return Math.max(floor, SEND[0]);
    return creep(SEG[job?.stage ?? 0], now - (job?.stageAt ?? now));
  }

  function send() {
    sendAt = performance.now();
    acked = false;
    setPhase("send");
    const json = JSON.stringify(job.plan);
    if (native) {
      try {
        sendId = String(watch.send(json));
      } catch (err) {
        stop(`時計に送れませんでした：${err.message}`);
      }
      return;
    }
    const a = document.createElement("a");
    a.href = URL.createObjectURL(new Blob([json], { type: "application/json" }));
    a.download = fileName(job.plan.name);
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
    acked = true;
    toast("計画を保存しました", { body: `${a.download}（watch.sh plan で時計に送る）` });
  }

  // The phone app's answer to Watch.send. A failure stops like a press: the plan is kept, pressing sends it again
  window.addEventListener("watchresult", (e) => {
    const { id, ok, held, message } = e.detail ?? {};
    if (phase !== "send" || String(id) !== sendId) return;
    if (!ok) return stop(message || "時計に送れませんでした");
    acked = true;
    if (held) setStatus("走っているので、止まってから時計で切り替えます");
  });

  function frame(now) {
    const dt = Math.min(1000, now - (last || now)); // frames can be sparse (throttled WebView)
    last = now;
    const t = target(now);
    // Ease toward the target; fast when emptying for a resend
    const tau = t < shown ? 120 : phase === "done" || (phase === "send" && acked) ? 260 : 450;
    shown += (t - shown) * (1 - Math.exp(-dt / tau));
    if (calm()) shown = t;
    if (phase === "work" && job?.plan && shown > SEND[0] - 0.01) send();
    if (phase === "send" && acked && shown > 0.995) {
      shown = 1;
      setPhase("done");
      // The ride has started behind the sheet; get out of the way once the check has landed
      setTimeout(() => phase === "done" && "show" in sheet.dataset && open(false), MORPH_MS.check + 1500);
      if (!native) navigator.vibrate?.(24);
    }
    fill.style.strokeDashoffset = String(C * (1 - shown));

    const { lines: at, alpha, tilt } = iconAt(now);
    lines.forEach((ln, i) => {
      ln.setAttribute("x1", at[i][0].toFixed(2));
      ln.setAttribute("y1", at[i][1].toFixed(2));
      ln.setAttribute("x2", at[i][2].toFixed(2));
      ln.setAttribute("y2", at[i][3].toFixed(2));
      ln.style.opacity = String(Math.max(0, Math.min(1, alpha[i])));
    });
    icon.style.transform = `rotate(${tilt.toFixed(2)}deg)`;

    raf = requestAnimationFrame(frame);
  }

  function reset() {
    sendId = null;
    acked = false;
    failed = false;
    shown = 0;
    floor = 0;
    setStatus("");
    setPhase("idle");
  }

  // The ring: start, stop, go on from where it stopped, or send again after the check
  function go() {
    if (phase === "send") return; // handed to the phone app: it can't be called back
    if (phase === "work") return stop();
    if (phase === "done") reset(); // send again: the check folds back into the plane
    setStatus("");
    failed = false;
    if (!job || job.route !== route || !job.plan) make();
    setPhase("work");
  }
  ring.addEventListener("click", go);

  function open(on) {
    if (on && !route) return;
    show(sheet, on);
    if (!on) {
      const sent = phase === "done";
      cancelAnimationFrame(raf);
      raf = 0;
      // Closing on the way stops it; the ring and the fetched roads wait for this route's next start
      if (phase === "work") stop();
      else if (phase !== "paused") reset();
      if (sent) onDone?.();
      return;
    }
    onOpen?.();
    $("watch-name").textContent = route.name;
    if (phase !== "paused" || job?.route !== route) reset();
    renderPlan();
    fill.style.strokeDasharray = `${C} ${C}`;
    last = 0;
    if (!raf) raf = requestAnimationFrame(frame);
  }

  // Not while sending: the plan is already on its way (the phone app answers within its timeout)
  $("watch-close").addEventListener("click", () => phase !== "send" && open(false));

  return {
    /** The searched route ({ name, coords, turns }) */
    setRoute(r) {
      open(false);
      job?.abort.abort();
      job = null;
      route = r;
      reset();
    },
    /** Start the ride: open the sheet and begin (or go on) building and sending at once (no-op while one is under way) */
    start() {
      if ("show" in sheet.dataset && (phase === "work" || phase === "send")) return;
      open(true);
      if ("show" in sheet.dataset) go();
    },
    close: () => open(false),
  };
}
