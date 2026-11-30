// Hand the searched route to the watch: build the plan (src/osm.js, Overpass + plan.js) and send it.
// The sheet is one ring button: the ring fills while the plan is built and sent, and when it closes
// the paper plane folds into a check.
// Inside the phone app (WebView) window.Watch.send(json) sends to the watch and returns an id; the app answers with
// a "watchresult" event { id, ok, held, message } once the watch has saved the plan (or failed).
// In a plain browser the ring saves the plan as a file instead (send it with projects/wear-nav/scripts/watch.sh plan).

import { planCounts, planFromRoute, planWarnings } from "./osm.js";

const $ = (id) => document.getElementById(id);
const show = (el, on) => (on ? (el.dataset.show = "") : delete el.dataset.show);
const fileName = (name) => `${name.replace(/[\\/:*?"<>|\s]+/g, "")}.json`;
const calm = () => matchMedia("(prefers-reduced-motion: reduce)").matches;

// Ring segments [start, length, time constant s]: branches, network, build, send.
// Inside a step the real progress is unknown, so the ring creeps toward the step's end and never reaches it.
const SEG = [
  [0, 0.3, 4],
  [0.3, 0.45, 15],
  [0.75, 0.1, 1],
  [0.85, 0.15, 1.5],
];
const creep = ([a, l, T], since) => a + l * 0.92 * (1 - Math.exp(-since / 1000 / T));
const R = 78;
const C = 2 * Math.PI * R;

// Paper plane (5 lines) -> check. The fold becomes the long leg, the lower-left edge the short leg,
// the outer edges shrink into points on the check and fade. Both span x 3.5..20.5.
const PLANE = [[10.5, 13.5, 15.5, 8.5], [3.5, 11, 10.5, 13.5], [3.5, 11, 20.5, 3.5], [20.5, 3.5, 13, 20.5], [13, 20.5, 10.5, 13.5]];
const CHECK = [[9, 18, 20.5, 6.5], [3.5, 12.5, 9, 18], [14, 13, 14, 13], [20.5, 6.5, 20.5, 6.5], [9, 18, 9, 18]];
const MORPH_MS = 500;
const backOut = (x) => 1 + 2.2 * Math.pow(x - 1, 3) + 1.2 * Math.pow(x - 1, 2);

/** opts: { toast, onOpen } (onOpen: close other sheets) */
export function createHandoff({ toast, onOpen }) {
  const btn = $("handoff");
  const sheet = $("watch");
  const facts = $("watch-facts");
  const status = $("watch-status");
  const warn = $("watch-warn");
  const ring = $("watch-send");
  const fill = $("watch-fill");
  const lines = [...$("watch-icon").querySelectorAll("line")];
  const native = typeof window.Watch?.send === "function";

  let route = null; // { name, coords, turns }
  let job = null; // { route, abort, stage, stageAt, plan?, warnings?, error? }
  let phase = "idle"; // idle | work | send | done | error
  let sendId = null;
  let sendAt = 0;
  let acked = false;
  let shown = 0; // drawn ring fill, chases the target
  let morph = { from: 0, to: 0, at: 0 }; // 0 plane, 1 check
  let raf = 0;
  let last = 0;

  function label() {
    const send = native ? "時計に送る" : "計画を保存";
    const text = { idle: send, error: send, work: "計画を作っています", send: native ? "時計に送っています" : "保存しています", done: native ? "時計が受け取りました" : "保存しました" }[phase];
    ring.setAttribute("aria-label", text);
  }

  function setStatus(text, bad = false) {
    status.textContent = text ?? "";
    status.toggleAttribute("data-bad", bad);
  }

  function renderPlan() {
    if (job?.plan) {
      const c = planCounts(job.plan);
      facts.textContent = `${c.minutes} 分 · 曲がり角 ${c.turns} · ヘアピン ${c.hair} · 急カーブ ${c.sharp}`;
    } else facts.textContent = "";
    warn.replaceChildren(
      ...(job?.warnings ?? []).map((w) => {
        const li = document.createElement("li");
        li.textContent = w;
        return li;
      }),
    );
  }

  async function make() {
    job?.abort.abort();
    const abort = new AbortController();
    const me = (job = { route, abort, stage: 0, stageAt: performance.now() });
    renderPlan();
    try {
      const { plan, report } = await planFromRoute(route, {
        signal: abort.signal,
        onStage: (i) => job === me && ((me.stage = i), (me.stageAt = performance.now())),
        // Stage texts are shown by the ring; only waits and retries reach the line
        onStatus: (t) => job === me && /待って/.test(t) && setStatus(t),
      });
      if (job !== me) return;
      me.plan = plan;
      me.warnings = planWarnings(report);
      if (phase === "work") setStatus("");
    } catch (err) {
      if (job !== me || abort.signal.aborted) return;
      me.error = err;
      setStatus(err.message, true);
      if (phase === "work") setPhase("error");
    }
    renderPlan();
  }

  function setPhase(p) {
    phase = p;
    ring.toggleAttribute("data-done", p === "done");
    if (p !== "done" && morph.to === 1) setMorph(0);
    label();
  }

  function setMorph(to) {
    const now = performance.now();
    morph = { from: morphValue(now), to, at: now };
  }

  function morphValue(now) {
    if (calm()) return morph.to;
    const k = Math.min(1, (now - morph.at) / MORPH_MS);
    return morph.from + (morph.to - morph.from) * (morph.to > morph.from ? backOut(k) : 1 - Math.pow(1 - k, 3));
  }

  function target(now) {
    if (phase === "idle" || phase === "error") return 0;
    if (phase === "done") return 1;
    if (phase === "send") return acked ? 1 : creep(SEG[3], now - sendAt);
    if (job?.plan) return SEG[3][0];
    return creep(SEG[job?.stage ?? 0], now - (job?.stageAt ?? now));
  }

  function send() {
    phase = "send";
    sendAt = performance.now();
    acked = false;
    label();
    const json = JSON.stringify(job.plan);
    if (native) {
      try {
        sendId = String(window.Watch.send(json));
      } catch (err) {
        fail(`時計に送れませんでした：${err.message}`);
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

  function fail(message) {
    setStatus(message, true);
    setPhase("error");
  }

  // The phone app's answer to Watch.send
  window.addEventListener("watchresult", (e) => {
    const { id, ok, held, message } = e.detail ?? {};
    if (phase !== "send" || String(id) !== sendId) return;
    if (!ok) return fail(message || "時計に送れませんでした");
    acked = true;
    if (held) setStatus("走っているので、止まってから時計で切り替えます");
  });

  function frame(now) {
    const dt = Math.min(1000, now - (last || now)); // frames can be sparse (throttled WebView)
    last = now;
    const t = target(now);
    // Ease toward the target; fast when emptying after an error
    const tau = t < shown ? 120 : phase === "done" || (phase === "send" && acked) ? 260 : 450;
    shown += (t - shown) * (1 - Math.exp(-dt / tau));
    if (calm()) shown = t;
    if (phase === "work" && job?.plan && shown > SEG[3][0] - 0.01) send();
    if (phase === "send" && acked && shown > 0.995) {
      shown = 1;
      setPhase("done");
      setMorph(1);
      if (!native) navigator.vibrate?.(24);
    }
    fill.style.strokeDashoffset = String(C * (1 - shown));

    const m = morphValue(now);
    lines.forEach((ln, i) => {
      const p = PLANE[i], q = CHECK[i];
      const at = (j) => (p[j] + (q[j] - p[j]) * m).toFixed(2);
      ln.setAttribute("x1", at(0));
      ln.setAttribute("y1", at(1));
      ln.setAttribute("x2", at(2));
      ln.setAttribute("y2", at(3));
      if (i >= 2) ln.style.opacity = String(Math.max(0, Math.min(1, 1 - m * 1.6)));
    });
    const tilt = calm() ? 0 : -10 * Math.sin(Math.PI * Math.max(0, Math.min(1, m)));
    lines[0].parentNode.style.transform = `rotate(${tilt.toFixed(2)}deg)`;

    raf = requestAnimationFrame(frame);
  }

  function reset() {
    phase = "idle";
    sendId = null;
    acked = false;
    shown = 0;
    morph = { from: 0, to: 0, at: 0 };
    ring.removeAttribute("data-done");
    setStatus("");
    label();
  }

  ring.addEventListener("click", () => {
    if (phase === "work" || phase === "send") return;
    if (phase === "done") {
      // Send again: the check folds back into the plane
      const m = morphValue(performance.now());
      reset();
      morph = { from: m, to: 0, at: performance.now() };
    }
    setStatus("");
    if (!job || job.route !== route || job.error) make();
    setPhase("work");
  });

  function open(on) {
    show(sheet, on);
    btn.setAttribute("aria-expanded", String(on));
    if (!on) {
      cancelAnimationFrame(raf);
      raf = 0;
      // Closing while still fetching stops it; a finished plan is kept for this route
      if (job && !job.plan) (job.abort.abort(), (job = null));
      reset();
      return;
    }
    onOpen?.();
    $("watch-name").textContent = route.name;
    reset();
    // Start collecting roads right away so the press has less to wait for
    if (!job || job.route !== route || job.error) make();
    else renderPlan();
    fill.style.strokeDasharray = `${C} ${C}`;
    last = 0;
    if (!raf) raf = requestAnimationFrame(frame);
  }

  btn.addEventListener("click", () => open(!("show" in sheet.dataset)));
  $("watch-close").addEventListener("click", () => open(false));

  return {
    /** The searched route ({ name, coords, turns }), or null for the bundled demo (its plan is already in the watch app) */
    setRoute(r) {
      open(false);
      job?.abort.abort();
      job = null;
      route = r;
    },
    /** Show or hide the button (hidden while riding and when there is no searched route) */
    showButton(on) {
      show(btn, on && !!route);
      if (!on) open(false);
    },
    close: () => open(false),
  };
}
