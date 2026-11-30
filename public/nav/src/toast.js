// Short notices at the top. They enter and leave in the same direction (up).
// Beyond 3, the oldest is removed. While the tab is in the background, the dismiss timer is paused.

const root = document.getElementById("toasts");
const MAX = 3;
const live = [];

function remove(item) {
  const i = live.indexOf(item);
  if (i < 0) return;
  live.splice(i, 1);
  clearTimeout(item.timer);
  item.el.dataset.leaving = "";
  item.el.addEventListener("transitionend", () => item.el.remove(), { once: true });
  setTimeout(() => item.el.remove(), 400); // fallback for when transitionend never fires (e.g. reduced-motion setting)
}

function arm(item) {
  clearTimeout(item.timer);
  item.started = performance.now();
  item.timer = setTimeout(() => remove(item), item.left);
}

document.addEventListener("visibilitychange", () => {
  for (const item of live) {
    if (document.hidden) {
      clearTimeout(item.timer);
      if (item.started) item.left = Math.max(800, item.left - (performance.now() - item.started));
      item.started = 0;
    } else arm(item);
  }
});

/**
 * @param {string} title
 * @param {{ body?: string, duration?: number }} [opts]
 */
export function toast(title, { body = "", duration = 3600 } = {}) {
  const el = document.createElement("div");
  el.className = "toast panel";
  el.dataset.entering = "";
  el.innerHTML = `<b class="toast-title"></b>${body ? '<span class="toast-body"></span>' : ""}`;
  el.querySelector(".toast-title").textContent = title;
  if (body) el.querySelector(".toast-body").textContent = body;
  root.append(el);
  // Draw one frame, then remove the marker so the transition plays
  requestAnimationFrame(() => requestAnimationFrame(() => delete el.dataset.entering));
  const item = { el, left: duration, timer: 0, started: 0 };
  live.push(item);
  el.addEventListener("click", () => remove(item));
  if (!document.hidden) arm(item);
  while (live.length > MAX) remove(live[0]);
}
