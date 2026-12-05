// The watch badge: how the phone and the watch are linked right now, drawn as an icon only (DESIGN.md).
// Pressing it does the fix when there is one (open the app on the watch, open Bluetooth settings).
//
// The phone app (WebView) tells the page:
//   window.Watch.status()      -> current state (string, one of STATES)
//   "watchstatus" event        -> { state } whenever it changes
//   window.Watch.openOnWatch() -> opens this app on the watch (closed)
//   window.Watch.bluetooth()   -> opens the phone's Bluetooth settings (btoff)
// On localhost the link is mocked, with a switcher at the bottom left to try each state (?real for the real one).

const MOCK = /^(localhost|127\.0\.0\.1)$/.test(location.hostname) && !new URLSearchParams(location.search).has("real");

// Icons on the 24 grid (stroke 2.2, round ends)
const WATCH = '<circle cx="12" cy="12" r="5.5"/><path d="M9 7.3L9.8 3h4.4l.8 4.3M9 16.7l.8 4.3h4.4l.8-4.3"/>';
const LIT = '<circle class="link-fill" cx="12" cy="12" r="3"/>'; // the screen is on: the app is open
const RIDE = '<path class="link-fill" d="M12 8.4l2.4 5.8L12 13l-2.4 1.2z" transform="rotate(45 12 12)"/>'; // the nav arrow inside the dial
const RUNE = '<path d="M7 7.5l10 9-5 4.5V3l5 4.5-10 9"/>';
const SLASH = '<path class="link-cut" d="M4 4l16 16"/><path class="link-slash" d="M4 4l16 16"/>';
const svg = (body) => `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${body}</svg>`;

/** state -> icon, what pressing does, and the label read aloud */
export const STATES = {
  checking: { icon: WATCH, label: "時計を確かめています" },
  ready: { icon: WATCH + LIT, label: "時計とつながっています" },
  closed: { icon: WATCH, act: "openOnWatch", label: "時計でアプリを開く" },
  riding: { icon: WATCH + RIDE, label: "時計は案内中" },
  away: { icon: WATCH + SLASH, label: "時計が見つかりません" },
  btoff: { icon: RUNE + SLASH, act: "bluetooth", label: "Bluetooth をオンにする" },
};

// Mock only: what sending does in each state (the phone app's answers, as src/handoff.js hears them)
const MOCK_STATES = [
  ["ready", "つながる"],
  ["closed", "閉じている"],
  ["riding", "案内中"],
  ["away", "見えない"],
  ["btoff", "BT オフ"],
  ["silent", "返事なし"], // looks ready, but the watch never answers
];

let state = "checking";
let mockState = "closed";
const listeners = new Set();

function set(s) {
  state = s === "silent" ? "ready" : STATES[s] ? s : "checking";
  for (const fn of listeners) fn(state);
}

/** Stand-in for window.Watch on localhost: answers the send the way the phone app would in the mocked state */
export const mockWatch = {
  status: () => state,
  send() {
    const id = `mock-${Date.now()}`;
    const answer = (detail, ms) => setTimeout(() => window.dispatchEvent(new CustomEvent("watchresult", { detail: { id, ...detail } })), ms);
    const s = mockState;
    if (s === "away") answer({ ok: false, message: "時計が見つかりません" }, 600);
    else if (s === "btoff") answer({ ok: false, message: "Bluetooth がオフ" }, 300);
    else if (s === "silent") answer({ ok: false, message: "時計から返事がありません" }, 4000); // the app waits 20 s
    else answer({ ok: true, held: s === "riding" }, 1500);
    // The app opens the watch's app after a send that landed while it was closed
    if (s === "closed") setTimeout(() => setMock("ready"), 2000);
    return id;
  },
  openOnWatch: () => setTimeout(() => setMock("ready"), 800),
  bluetooth: () => setTimeout(() => setMock("ready"), 1200),
};

function setMock(s) {
  mockState = s;
  set(s);
  for (const b of document.querySelectorAll(".devlink button")) b.toggleAttribute("data-on", b.dataset.s === s);
}

/** The link's source: the phone app, the mock, or none (a plain browser saves the plan as a file) */
export const watchApi = typeof window.Watch?.send === "function" ? window.Watch : MOCK ? mockWatch : null;
const live = typeof watchApi?.status === "function"; // an older phone app has no status: no badge

/** Draw the state into every [data-link] button and wire their presses. Returns { state(), on(fn) } */
export function createLink() {
  const buttons = [...document.querySelectorAll("[data-link]")];
  if (!live) {
    for (const b of buttons) b.hidden = true;
    return { state: () => null, on() {} };
  }
  const draw = (s) => {
    const { icon, act, label } = STATES[s];
    for (const b of buttons) {
      b.dataset.state = s;
      b.innerHTML = svg(icon);
      b.setAttribute("aria-label", label);
      b.toggleAttribute("aria-disabled", !act);
    }
  };
  listeners.add(draw);
  for (const b of buttons)
    b.addEventListener("click", () => {
      const act = STATES[state].act;
      if (act) watchApi[act]?.();
    });
  window.addEventListener("watchstatus", (e) => set(e.detail?.state));

  if (watchApi === mockWatch) {
    const panel = document.createElement("div");
    panel.className = "devlink panel";
    panel.setAttribute("aria-label", "時計の状態（手元だけ）");
    panel.innerHTML = MOCK_STATES.map(([s, text]) => `<button data-s="${s}">${svg(STATES[s === "silent" ? "ready" : s].icon)}${text}</button>`).join("");
    panel.addEventListener("click", (e) => {
      const b = e.target.closest("button");
      if (b) setMock(b.dataset.s);
    });
    document.body.append(panel);
    const initial = new URLSearchParams(location.search).get("watch");
    setTimeout(() => setMock(MOCK_STATES.some(([s]) => s === initial) ? initial : mockState), 600); // as if the app answered
  } else {
    let s = "checking";
    try {
      s = watchApi.status();
    } catch {}
    set(s);
  }
  draw(state);
  return { state: () => state, on: (fn) => listeners.add(fn) };
}
