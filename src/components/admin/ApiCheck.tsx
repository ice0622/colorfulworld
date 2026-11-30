"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { motion, useReducedMotion } from "framer-motion";
import { Check, Clock3, MapPin, Route, RotateCw, Split, X, type LucideIcon } from "lucide-react";
import { cn } from "@/lib/utils";

// Checks that this page can call the public services the bike-nav planner uses
// (CORS + a valid reply). State is shown by shape and text, not hue (design-system.md).

type State = "run" | "ok" | "busy" | "fail";
type Result = { kind: Exclude<State, "run">; code: string };
type Check = {
  id: string;
  label: string;
  icon: LucideIcon;
  req: (signal: AbortSignal, n: number) => Promise<Response>;
  ok: (j: unknown) => boolean;
  tries?: number;
};

const EASE = [0.19, 1, 0.22, 1] as const; // ease-out-expo
const A = { lat: 35.2329, lon: 139.1055 }; // Hakone-Yumoto
const B = { lat: 35.2045, lon: 139.0247 }; // Lake Ashi
const OVERPASS = [
  "https://overpass-api.de/api/interpreter",
  "https://maps.mail.ru/osm/tools/overpass/api/interpreter",
  "https://overpass.private.coffee/api/interpreter",
];
const BUSY = [429, 502, 503, 504];
const WAITS = [15, 30]; // back-off after every server was busy
const TIMEOUT = 20000;

const CHECKS: Check[] = [
  {
    id: "place",
    label: "地名探し（Nominatim）",
    icon: MapPin,
    req: (signal) =>
      fetch(
        "https://nominatim.openstreetmap.org/search?" +
          new URLSearchParams({ q: "箱根湯本駅", format: "json", limit: "1", countrycodes: "jp" }),
        { signal }
      ),
    ok: (j) => Array.isArray(j) && j.length > 0,
  },
  {
    id: "route",
    label: "経路（Valhalla）",
    icon: Route,
    req: (signal) =>
      fetch("https://valhalla1.openstreetmap.de/route", {
        method: "POST",
        signal,
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ locations: [A, B], costing: "motorcycle", language: "ja-JP" }),
      }),
    ok: (j) => Boolean((j as { trip?: { legs?: unknown } })?.trip?.legs),
  },
  {
    id: "roads",
    label: "まわりの道（Overpass）",
    icon: Split,
    // Form POST = CORS simple request, no preflight. Falls through to mirrors when busy.
    req: (signal, n) =>
      fetch(OVERPASS[n % OVERPASS.length], {
        method: "POST",
        signal,
        body: new URLSearchParams({
          data: `[out:json][timeout:15];way(around:60,${A.lat},${A.lon})[highway];out ids 5;`,
        }),
      }),
    ok: (j) => Array.isArray((j as { elements?: unknown })?.elements),
    tries: OVERPASS.length,
  },
];

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function once(c: Check, n: number): Promise<Result> {
  const t0 = performance.now();
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), TIMEOUT);
  let res: Response;
  try {
    res = await c.req(ac.signal, n);
  } catch {
    // abort = timeout; anything else is network/CORS (indistinguishable from JS)
    return ac.signal.aborted ? { kind: "busy", code: "timeout" } : { kind: "fail", code: "CORS" };
  } finally {
    clearTimeout(timer);
  }
  if (BUSY.includes(res.status)) return { kind: "busy", code: String(res.status) };
  try {
    const j: unknown = await res.json();
    if (res.ok && c.ok(j)) return { kind: "ok", code: `${Math.round(performance.now() - t0)}ms` };
  } catch {}
  return { kind: "fail", code: String(res.status) };
}

// Tries each server in turn without waiting. overpass-api.de answers 406 without CORS headers
// to pages on *.vercel.app (seen as a CORS error), so that also moves on.
async function attempt(c: Check): Promise<Result> {
  let r: Result = { kind: "fail", code: "" };
  let busy = false;
  for (let n = 0; n < (c.tries ?? 1); n++) {
    r = await once(c, n);
    if (r.kind === "ok") return r;
    if (r.kind === "busy") busy = true;
    else if (r.code !== "CORS") return r;
  }
  return busy ? { kind: "busy", code: r.code } : r;
}

type View = { s: State; code: string; wait: number; seq: number };
const INITIAL: View = { s: "run", code: "", wait: 0, seq: 0 };

export function ApiCheck() {
  const reduce = useReducedMotion();
  const [views, setViews] = useState<Record<string, View>>(() =>
    Object.fromEntries(CHECKS.map((c) => [c.id, INITIAL]))
  );
  const running = useRef(new Set<string>());
  const [busyCount, setBusyCount] = useState(0);

  const show = (id: string, s: State, code = "", wait = 0) =>
    setViews((v) => ({ ...v, [id]: { s, code, wait, seq: v[id].seq + 1 } }));

  const run = useCallback(async (c: Check) => {
    if (running.current.has(c.id)) return;
    running.current.add(c.id);
    setBusyCount(running.current.size);
    for (let i = 0; ; i++) {
      show(c.id, "run");
      const r = await attempt(c);
      if (r.kind !== "busy" || i >= WAITS.length) {
        show(c.id, r.kind === "busy" ? "fail" : r.kind, r.code);
        break;
      }
      show(c.id, "busy", r.code, WAITS[i]);
      await sleep(WAITS[i] * 1000);
    }
    running.current.delete(c.id);
    setBusyCount(running.current.size);
  }, []);

  const runAll = useCallback(() => CHECKS.forEach(run), [run]);
  useEffect(runAll, [runAll]);

  const enter = (i: number) =>
    reduce
      ? { initial: { opacity: 0 }, animate: { opacity: 1 }, transition: { duration: 0.3 } }
      : {
          initial: { opacity: 0, y: 8, filter: "blur(4px)" },
          animate: { opacity: 1, y: 0, filter: "blur(0px)" },
          transition: { duration: 0.6, ease: EASE, delay: i * 0.07 },
        };

  return (
    <div className="flex min-h-[60vh] flex-col items-center justify-center gap-14">
      <div className="flex gap-5 sm:gap-8">
        {CHECKS.map((c, i) => (
          <motion.div key={c.id} {...enter(i)}>
            <Node check={c} view={views[c.id]} reduce={!!reduce} onPress={() => run(c)} />
          </motion.div>
        ))}
      </div>
      <motion.button
        {...enter(CHECKS.length)}
        type="button"
        onClick={runAll}
        disabled={busyCount > 0}
        aria-label="もう一度"
        title="もう一度"
        className="group grid h-12 w-12 place-items-center rounded-full border border-border text-foreground transition-[transform,background-color,opacity] duration-150 ease-out active:scale-[0.97] disabled:opacity-30 [@media(hover:hover)]:hover:enabled:bg-muted"
      >
        <RotateCw
          className="h-5 w-5 transition-transform duration-500 [transition-timing-function:cubic-bezier(0.19,1,0.22,1)] [@media(hover:hover)]:group-hover:group-enabled:rotate-[60deg]"
        />
      </motion.button>
    </div>
  );
}

function Node({
  check,
  view,
  reduce,
  onPress,
}: {
  check: Check;
  view: View;
  reduce: boolean;
  onPress: () => void;
}) {
  const Icon = check.icon;
  const { s, code, wait, seq } = view;
  const settled = s === "ok" || s === "fail";

  return (
    <button
      type="button"
      onClick={onPress}
      aria-label={`${check.label}：${{ run: "確認中", ok: "通った", busy: "混雑", fail: "失敗" }[s]} ${code}`}
      title={check.label}
      className="group grid justify-items-center gap-3"
    >
      <motion.span
        // re-key on settle so the pop replays on every result
        key={settled ? `${s}-${seq}` : "live"}
        initial={settled && !reduce ? { scale: 0.94 } : false}
        animate={{ scale: 1 }}
        transition={{ duration: 0.4, ease: EASE }}
        className={cn(
          "relative grid h-[76px] w-[76px] place-items-center rounded-full transition-colors duration-300 group-active:scale-[0.97] sm:h-[88px] sm:w-[88px]",
          s === "ok" && "bg-primary text-primary-foreground",
          (s === "run" || s === "busy") && "bg-card text-muted-foreground",
          s === "fail" && "border border-dashed border-border text-muted-foreground"
        )}
      >
        <Icon className="h-8 w-8" strokeWidth={1.75} />
        {(s === "run" || s === "busy") && <Ring s={s} wait={wait} seq={seq} reduce={reduce} />}
        {settled && (
          <span
            className={cn(
              "absolute -right-0.5 -top-0.5 grid h-6 w-6 place-items-center rounded-full border-2 border-background",
              s === "ok" ? "bg-primary text-primary-foreground" : "bg-muted text-foreground"
            )}
          >
            {s === "ok" ? <Check className="h-3.5 w-3.5" strokeWidth={3} /> : <X className="h-3.5 w-3.5" strokeWidth={3} />}
          </span>
        )}
      </motion.span>
      <span
        className={cn(
          "flex h-4 items-center gap-1 font-mono text-xs tabular-nums transition-opacity duration-200",
          s === "run" ? "opacity-0" : "opacity-100",
          s === "ok" ? "text-foreground" : "text-muted-foreground"
        )}
      >
        {s === "busy" && <Clock3 className="h-3 w-3" />}
        {code}
      </span>
    </button>
  );
}

// run: a short spinning arc. busy: an arc that drains while waiting to retry (a timer, so linear).
function Ring({ s, wait, seq, reduce }: { s: "run" | "busy"; wait: number; seq: number; reduce: boolean }) {
  return (
    <svg viewBox="0 0 100 100" className="pointer-events-none absolute -inset-1.5 h-[calc(100%+12px)] w-[calc(100%+12px)] -rotate-90">
      <circle cx="50" cy="50" r="48" fill="none" strokeWidth="2.5" className="stroke-border" />
      {s === "run" ? (
        <g className={reduce ? "animate-pulse" : "origin-center animate-spin [animation-duration:900ms]"}>
          <circle
            cx="50"
            cy="50"
            r="48"
            fill="none"
            strokeWidth="2.5"
            strokeLinecap="round"
            pathLength={100}
            strokeDasharray="25 75"
            className="stroke-muted-foreground"
          />
        </g>
      ) : (
        <motion.circle
          key={seq}
          cx="50"
          cy="50"
          r="48"
          fill="none"
          strokeWidth="2.5"
          strokeLinecap="round"
          className="stroke-foreground"
          initial={{ pathLength: 1 }}
          animate={{ pathLength: 0 }}
          transition={{ duration: wait, ease: "linear" }}
        />
      )}
    </svg>
  );
}
