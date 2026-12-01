// A short burst of paper confetti on a full-screen canvas: shot up from one point, then falling and fading (~1.6 s).
// Draws nothing when the reduced-motion setting is on.

/** canvas: a fixed full-screen <canvas>. from: [x, y] in CSS px. colors: fill colours */
export function confetti(canvas, from, colors) {
  if (matchMedia("(prefers-reduced-motion: reduce)").matches) return;
  const dpr = devicePixelRatio || 1;
  canvas.width = innerWidth * dpr;
  canvas.height = innerHeight * dpr;
  const ctx = canvas.getContext("2d");
  ctx.scale(dpr, dpr);
  canvas.dataset.show = "";

  const bits = Array.from({ length: 110 }, (_, i) => {
    const a = (-90 + (Math.random() - 0.5) * 110) * (Math.PI / 180); // mostly upward, fanned out
    const v = 7 + Math.random() * 9;
    return {
      x: from[0],
      y: from[1],
      vx: Math.cos(a) * v,
      vy: Math.sin(a) * v,
      w: 6 + Math.random() * 6,
      h: 3 + Math.random() * 4,
      rot: Math.random() * Math.PI,
      spin: (Math.random() - 0.5) * 0.4,
      flip: Math.random() * Math.PI, // paper turning over: the width shrinks and grows
      color: colors[i % colors.length],
    };
  });

  const LIFE = 1600;
  const t0 = performance.now();
  let last = t0;
  function tick(now) {
    const k = Math.min(2, (now - last) / 16.7); // frames at 60 fps
    last = now;
    const age = now - t0;
    ctx.clearRect(0, 0, innerWidth, innerHeight);
    ctx.globalAlpha = Math.max(0, Math.min(1, (LIFE - age) / 400)); // fade over the last 0.4 s
    for (const b of bits) {
      b.vy += 0.32 * k; // gravity
      b.vx *= Math.pow(0.985, k); // air
      b.vy *= Math.pow(0.985, k);
      b.x += b.vx * k;
      b.y += b.vy * k;
      b.rot += b.spin * k;
      b.flip += 0.18 * k;
      ctx.save();
      ctx.translate(b.x, b.y);
      ctx.rotate(b.rot);
      ctx.fillStyle = b.color;
      ctx.fillRect(-b.w / 2, (-b.h / 2) * Math.abs(Math.cos(b.flip)), b.w, b.h * Math.abs(Math.cos(b.flip)) + 0.5);
      ctx.restore();
    }
    if (age < LIFE) requestAnimationFrame(tick);
    else {
      ctx.clearRect(0, 0, innerWidth, innerHeight);
      delete canvas.dataset.show;
    }
  }
  requestAnimationFrame(tick);
}
