// Poster particles: the poster flies together out of a cloud of tiny pieces,
// breaks apart again as it scrolls away, and ripples away from the finger or
// mouse. When it is still, the real (sharp) poster image is shown and the
// animation stops, so it costs nothing while the customer reads.
(function () {
  "use strict";
  if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) {
    document.querySelectorAll(".poster-motion").forEach((el) => el.classList.add("pm-done"));
    return;
  }

  const INTRO_SECONDS = 2.4;
  const easeOut = (t) => 1 - Math.pow(1 - t, 3);
  const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));

  document.querySelectorAll(".poster-motion").forEach(setup);

  function setup(wrap) {
    const img = wrap.querySelector("img");
    const canvas = document.createElement("canvas");
    canvas.className = "pm-canvas";
    canvas.setAttribute("aria-hidden", "true");
    wrap.appendChild(canvas);
    const ctx = canvas.getContext("2d");
    if (!ctx || !img) return wrap.classList.add("pm-done");

    let parts = null; // particle data, built from the poster's pixels
    let box = null; // where the poster sits inside the wrapper
    let start = 0;
    let running = false;
    let pointer = null;

    const ready = () => {
      try {
        build();
      } catch {
        return wrap.classList.add("pm-done");
      }
      start = performance.now();
      wrap.classList.add("pm-live");
      kick();
    };
    if (img.complete && img.naturalWidth) ready();
    else {
      img.addEventListener("load", ready, { once: true });
      img.addEventListener("error", () => wrap.classList.add("pm-done"), { once: true });
    }

    function build() {
      const target = img.closest(".hero-poster") || img;
      const w = target.offsetWidth;
      const h = target.offsetHeight;
      const bleed = Math.round(w * 0.45);
      box = { x: target.offsetLeft, y: target.offsetTop, w, h, bleed };

      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      canvas.style.left = box.x - bleed + "px";
      canvas.style.top = box.y - bleed + "px";
      canvas.style.width = w + bleed * 2 + "px";
      canvas.style.height = h + bleed * 2 + "px";
      canvas.width = Math.round((w + bleed * 2) * dpr);
      canvas.height = Math.round((h + bleed * 2) * dpr);
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

      // Sample the poster as the page shows it (object-fit: cover, centred).
      const cols = w < 380 ? 58 : 76;
      const rows = Math.round((cols * h) / w);
      const sample = document.createElement("canvas");
      sample.width = cols;
      sample.height = rows;
      const sctx = sample.getContext("2d", { willReadFrequently: true });
      const iw = img.naturalWidth;
      const ih = img.naturalHeight;
      const scale = Math.max(cols / iw, rows / ih);
      const dw = iw * scale;
      const dh = ih * scale;
      // Whole-image form: a source rectangle is unreliable for SVG posters.
      sctx.drawImage(img, (cols - dw) / 2, (rows - dh) / 2, dw, dh);
      const px = sctx.getImageData(0, 0, cols, rows).data;

      const cell = w / cols;
      const list = [];
      for (let r = 0; r < rows; r++) {
        for (let c = 0; c < cols; c++) {
          const i = (r * cols + c) * 4;
          if (px[i + 3] < 20) continue;
          // A random point in a lumpy sphere, pushed a little to the right,
          // gives the drifting cloud the poster forms out of.
          const u = Math.random() * 2 - 1;
          const a = Math.random() * Math.PI * 2;
          const rad = Math.cbrt(Math.random()) * w * (0.55 + 0.35 * Math.random());
          const ring = Math.sqrt(1 - u * u);
          list.push({
            hx: c * cell,
            hy: r * cell,
            sx: ring * Math.cos(a) * rad + w * 0.25,
            sy: u * rad * 0.8,
            sz: ring * Math.sin(a) * rad,
            delay: (c / cols) * 0.7 + (r / rows) * 0.2 + Math.random() * 0.45,
            seed: Math.random(),
            color: `rgb(${px[i]},${px[i + 1]},${px[i + 2]})`,
            dx: 0,
            dy: 0,
            vx: 0,
            vy: 0,
          });
        }
      }
      parts = { list, cell };
    }

    function scrollAmount() {
      const rect = wrap.getBoundingClientRect();
      if (rect.bottom < 0) return 1;
      return clamp(-rect.top / (rect.height * 0.9), 0, 1);
    }

    function kick() {
      if (!running && parts) {
        running = true;
        requestAnimationFrame(frame);
      }
    }

    function frame(now) {
      const t = (now - start) / 1000;
      const scroll = scrollAmount();
      const { list, cell } = parts;
      const { w, h, bleed } = box;
      const cx = w / 2;
      const cy = h / 2;
      const focal = w * 2.2;
      let moving = t < INTRO_SECONDS + 0.2 || scroll > 0 || pointer !== null;

      ctx.clearRect(0, 0, w + bleed * 2, h + bleed * 2);
      for (const p of list) {
        // How scattered this piece is: 1 = out in the cloud, 0 = in place.
        const intro = 1 - easeOut(clamp((t - p.delay) / 1.25, 0, 1));
        const amount = Math.max(intro, clamp(scroll * (0.7 + p.seed * 0.9), 0, 1));

        // Finger / mouse ripple: pushed away, then springs back.
        if (pointer) {
          const ddx = p.hx + p.dx - pointer.x;
          const ddy = p.hy + p.dy - pointer.y;
          const d2 = ddx * ddx + ddy * ddy;
          const reach = w * 0.22;
          if (d2 < reach * reach) {
            const d = Math.sqrt(d2) || 1;
            const force = (1 - d / reach) * 2.2;
            p.vx += (ddx / d) * force;
            p.vy += (ddy / d) * force;
          }
        }
        p.vx = (p.vx - p.dx * 0.06) * 0.86;
        p.vy = (p.vy - p.dy * 0.06) * 0.86;
        p.dx += p.vx;
        p.dy += p.vy;
        if (Math.abs(p.dx) + Math.abs(p.dy) > 0.3) moving = true;

        let x = p.hx + p.sx * amount - cx;
        let y = p.hy + p.sy * amount - cy;
        let z = p.sz * amount;
        // The cloud turns as it gathers, so it reads as 3D.
        const turn = amount * amount * 1.6 + amount * t * 0.25;
        const cos = Math.cos(turn);
        const sin = Math.sin(turn);
        const rx = x * cos - z * sin;
        z = x * sin + z * cos;
        x = rx;
        const s = focal / (focal - z);
        const size = cell * s * (amount > 0.02 ? 0.78 : 1.04);
        ctx.fillStyle = p.color;
        ctx.fillRect(bleed + cx + (x + p.dx) * s, bleed + cy + (y + p.dy) * s, size, size);
      }

      if (moving) {
        wrap.classList.add("pm-live");
        requestAnimationFrame(frame);
      } else {
        // Settled: the last frame fades out as the sharp poster fades in.
        running = false;
        wrap.classList.remove("pm-live");
        wrap.classList.add("pm-done");
      }
    }

    wrap.addEventListener("pointermove", (e) => {
      if (!box) return;
      const rect = wrap.getBoundingClientRect();
      pointer = { x: e.clientX - rect.left - box.x, y: e.clientY - rect.top - box.y };
      kick();
    });
    wrap.addEventListener("pointerleave", () => (pointer = null));
    wrap.addEventListener("pointercancel", () => (pointer = null));
    wrap.addEventListener("pointerup", (e) => e.pointerType !== "mouse" && (pointer = null));
    window.addEventListener("scroll", () => scrollAmount() > 0 && kick(), { passive: true });
    let resizeTimer = 0;
    window.addEventListener("resize", () => {
      clearTimeout(resizeTimer);
      resizeTimer = setTimeout(() => {
        if (!parts) return;
        build();
        kick();
      }, 200);
    });
  }
})();
