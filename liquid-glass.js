/* =====================================================================
   LIQUID GLASS FX
   - real refraction in Chromium: SVG displacement maps fed to backdrop-filter
     (frosted-glass fallback everywhere else)
   - WebGL domain-warped "liquid" background that reacts to the cursor
   - cursor glass lens, hero glass orbs, liquid nav pill, tilt + glare,
     scroll-velocity jelly, click ripples
   ===================================================================== */
(() => {
  "use strict";

  const html = document.documentElement;
  const mq = (q) => window.matchMedia(q).matches;
  const REDUCED = mq("(prefers-reduced-motion: reduce)");
  const FINE = mq("(hover: hover) and (pointer: fine)");
  const UA = navigator.userAgent;
  // SVG filters inside backdrop-filter only render in Chromium browsers
  const REFRACT = /Chrome\/\d+/.test(UA) && !/Firefox|FxiOS/.test(UA) &&
    window.CSS && CSS.supports("backdrop-filter", "url(#a)");

  html.classList.add("lg-on");
  if (REFRACT) html.classList.add("lg-refract");

  const $ = (s, r = document) => r.querySelector(s);
  const $$ = (s, r = document) => Array.from(r.querySelectorAll(s));
  const clamp = (v, a, b) => Math.min(b, Math.max(a, v));
  const elastic = (t) => (t <= 0 ? 0 : t >= 1 ? 1 :
    Math.pow(2, -10 * t) * Math.sin((t * 10 - 0.75) * (2 * Math.PI / 3)) + 1);

  let BOOM = null;   // performance.now() of the intro explosion (hero orbs + bg shock key off it)
  let FX = null;     // particle system (shards / droplets)
  let SFX = { play() {} };   // synthesized sound effects (replaced in boot)

  // Low-power mode: weak/data-saving devices start "lite"; others drop to it if the
  // frame rate after the intro is poor (see the fps probe in boot).
  let LITE = false;
  const goLite = () => {
    if (LITE) return;
    LITE = true;
    html.classList.add("lg-lite");
  };
  if ((navigator.connection && navigator.connection.saveData) || (navigator.hardwareConcurrency || 8) <= 2) goLite();

  const pointer = { x: innerWidth / 2, y: innerHeight / 2, active: false, mouse: false };
  addEventListener("pointermove", (e) => {
    pointer.x = e.clientX;
    pointer.y = e.clientY;
    pointer.active = true;
    pointer.mouse = e.pointerType === "mouse";
  }, { passive: true });

  /* ------------------------------------------------------------------
     Refraction: per-element displacement map (rounded-rect SDF lens)
     ------------------------------------------------------------------ */
  const SVGNS = "http://www.w3.org/2000/svg";
  let defs = null;
  let fid = 0;

  const svgEl = (tag, attrs) => {
    const n = document.createElementNS(SVGNS, tag);
    for (const k in attrs) n.setAttribute(k, attrs[k]);
    return n;
  };

  function ensureDefs() {
    if (defs) return defs;
    const svg = svgEl("svg", { width: 0, height: 0, "aria-hidden": "true" });
    svg.style.cssText = "position:absolute;width:0;height:0;overflow:hidden;pointer-events:none";
    defs = svgEl("defs", {});
    svg.appendChild(defs);
    document.body.appendChild(svg);
    return defs;
  }

  // Encodes, per pixel, where the glass "bends" the backdrop from.
  // R/G = x/y displacement (128 = none). Near the rim content is pulled
  // inward (convex bezel); `zoom` adds whole-lens magnification.
  function buildMap(w, h, r, o) {
    const cvs = document.createElement("canvas");
    cvs.width = w;
    cvs.height = h;
    const ctx = cvs.getContext("2d");
    const im = ctx.createImageData(w, h);
    const d = im.data;
    const hw = w / 2;
    const hh = h / 2;
    const m = Math.min(w, h);
    const bez = Math.max(2, Math.min(o.bezelF ? o.bezelF * m : o.bezel, Math.max(r, 2), hw, hh));
    const edge = o.edgeF ? o.edgeF * m : o.edge;
    const zoom = o.zoom || 0;
    const maxD = edge + zoom * Math.max(hw, hh) + 1;

    for (let y = 0; y < h; y++) {
      const py = y + 0.5 - hh;
      const qy = Math.abs(py) - (hh - r);
      const sy = py < 0 ? -1 : 1;
      for (let x = 0; x < w; x++) {
        const px = x + 0.5 - hw;
        const qx = Math.abs(px) - (hw - r);
        const sx = px < 0 ? -1 : 1;
        let nx = 0;
        let ny = 0;
        let sd;
        if (qx > 0 && qy > 0) {
          const L = Math.hypot(qx, qy);
          sd = L - r;
          nx = (sx * qx) / L;
          ny = (sy * qy) / L;
        } else if (qx > qy) {
          sd = qx - r;
          nx = sx;
        } else {
          sd = qy - r;
          ny = sy;
        }
        const t = clamp(-sd / bez, 0, 1);
        const k = edge * (1 - t) * (1 - t);
        let dx = -nx * k;
        let dy = -ny * k;
        if (zoom) {
          dx -= px * zoom;
          dy -= py * zoom;
        }
        const i = (y * w + x) * 4;
        d[i] = 128 + (127 * dx) / maxD;
        d[i + 1] = 128 + (127 * dy) / maxD;
        d[i + 2] = 128;
        d[i + 3] = 255;
      }
    }
    ctx.putImageData(im, 0, 0);
    return { url: cvs.toDataURL(), scale: maxD * 2 };
  }

  const CHANNEL = [
    "1 0 0 0 0  0 0 0 0 0  0 0 0 0 0  0 0 0 1 0",
    "0 0 0 0 0  0 1 0 0 0  0 0 0 0 0  0 0 0 1 0",
    "0 0 0 0 0  0 0 0 0 0  0 0 1 0 0  0 0 0 1 0",
  ];

  // o: { bezel | bezelF, edge | edgeF, zoom, chroma }
  function refract(target, o) {
    if (!REFRACT || !target || !window.ResizeObserver) return;
    const id = "lg-f" + ++fid;
    const f = svgEl("filter", {
      id, x: 0, y: 0, width: 1, height: 1,
      filterUnits: "userSpaceOnUse",
      primitiveUnits: "userSpaceOnUse",
      "color-interpolation-filters": "sRGB",
    });
    const img = svgEl("feImage", { x: 0, y: 0, width: 1, height: 1, preserveAspectRatio: "none", result: "map" });
    f.appendChild(img);
    const disp = [];
    const passes = o.chroma ? 3 : 1;
    for (let i = 0; i < passes; i++) {
      const dm = svgEl("feDisplacementMap", {
        in: "SourceGraphic", in2: "map", xChannelSelector: "R", yChannelSelector: "G", result: "d" + i,
      });
      f.appendChild(dm);
      disp.push(dm);
      if (o.chroma) f.appendChild(svgEl("feColorMatrix", { in: "d" + i, type: "matrix", values: CHANNEL[i], result: "c" + i }));
    }
    if (o.chroma) {
      f.appendChild(svgEl("feBlend", { in: "c0", in2: "c1", mode: "screen", result: "rg" }));
      f.appendChild(svgEl("feBlend", { in: "rg", in2: "c2", mode: "screen" }));
    }
    ensureDefs().appendChild(f);

    let last = "";
    const update = () => {
      const w = Math.round(target.offsetWidth);
      const h = Math.round(target.offsetHeight);
      if (w < 4 || h < 4) return;
      const br = getComputedStyle(target).borderTopLeftRadius;
      const rad = Math.min(br.endsWith("%") ? (parseFloat(br) / 100) * Math.min(w, h) : parseFloat(br) || 0, w / 2, h / 2);
      const key = w + "x" + h + ":" + rad;
      if (key === last) return;
      last = key;
      const map = buildMap(w, h, rad, o);
      for (const n of [f, img]) {
        n.setAttribute("width", w);
        n.setAttribute("height", h);
      }
      img.setAttribute("href", map.url);
      disp.forEach((dm, i) => dm.setAttribute("scale", (map.scale * (1 - i * (o.chroma || 0))).toFixed(2)));
      // only switch the filter on once the map is decoded (avoids a one-frame jump)
      const pre = new Image();
      pre.src = map.url;
      (pre.decode ? pre.decode() : Promise.resolve()).catch(() => {}).then(() => {
        target.style.setProperty("--lg-refract", `url(#${id})`);
        target.classList.add("lg-refr");
      });
    };
    new ResizeObserver(update).observe(target);
    update();
  }

  /* ------------------------------------------------------------------
     WebGL liquid background (falls back to the CSS gradient on .lg-bg)
     ------------------------------------------------------------------ */
  const FRAG = `
    precision mediump float;
    #ifdef GL_FRAGMENT_PRECISION_HIGH
    precision highp float;
    #endif
    uniform vec2 uRes; uniform float uTime; uniform vec2 uMouse; uniform float uScroll; uniform float uBoom; uniform float uDark;
    float hash(vec2 p){ p = fract(p * vec2(123.34, 456.21)); p += dot(p, p + 45.32); return fract(p.x * p.y); }
    float noise(vec2 p){
      vec2 i = floor(p), f = fract(p), u = f * f * (3. - 2. * f);
      return mix(mix(hash(i), hash(i + vec2(1., 0.)), u.x), mix(hash(i + vec2(0., 1.)), hash(i + vec2(1., 1.)), u.x), u.y);
    }
    float fbm(vec2 p){
      float v = 0., a = .5;
      for (int i = 0; i < 4; i++) { v += a * noise(p); p = mat2(1.6, 1.2, -1.2, 1.6) * p; a *= .5; }
      return v;
    }
    void main(){
      vec2 uv = gl_FragCoord.xy / uRes;
      float asp = uRes.x / uRes.y;
      vec2 p = vec2(uv.x * asp, uv.y - uScroll * .35);
      vec2 m = vec2(uMouse.x * asp, uMouse.y - uScroll * .35);
      vec2 d = p - m;
      p += d * .45 * exp(-dot(d, d) * 9.);            /* liquid bulge under the cursor */
      float ring = 0.;
      if (uBoom > 0.) {                                /* intro shockwave rippling the liquid */
        vec2 e = p - vec2(.5 * asp, .5 - uScroll * .35);
        float rr = length(e), w = rr - uBoom * 1.3;
        ring = exp(-w * w * 140.) * exp(-uBoom * 1.3);
        p += e / max(rr, .001) * .16 * ring;
      }
      float t = uTime * .06;
      vec2 q = vec2(fbm(p * 1.6 + vec2(0., t)), fbm(p * 1.6 + vec2(5.2, 1.3) - t));
      vec2 r = vec2(fbm(p * 1.6 + 3.2 * q + vec2(1.7, 9.2) + t * 1.4),
                    fbm(p * 1.6 + 3.2 * q + vec2(8.3, 2.8) - t * 1.1));
      float f = fbm(p * 1.6 + 3. * r);
      vec3 base = vec3(.918, .933, .953);
      vec3 col = mix(vec3(.60, .68, 1.), vec3(.99, .68, .86), smoothstep(.25, .75, q.x));
      col = mix(col, vec3(.56, .90, .88), smoothstep(.35, .85, r.y));
      col = mix(col, vec3(1., .84, .66), smoothstep(.6, .95, f) * .55);
      col = mix(base, col, .42 + .3 * f);
      col += pow(1. - abs(f * 2. - 1.), 7.) * .12;      /* thin caustic filaments */
      col += ring * .35;
      /* night palette: deep ink with neon liquid */
      vec3 dc = mix(vec3(.22, .26, .95), vec3(.85, .22, .65), smoothstep(.25, .75, q.x));
      dc = mix(dc, vec3(.08, .75, .8), smoothstep(.35, .85, r.y));
      dc = mix(dc, vec3(.95, .6, .2), smoothstep(.6, .95, f) * .4);
      dc = mix(vec3(.025, .03, .07), dc, .16 + .3 * f);
      dc += pow(1. - abs(f * 2. - 1.), 7.) * vec3(.35, .4, .9) * .4;
      dc += ring * vec3(.5, .55, 1.) * .5;
      col = mix(col, dc, uDark);
      gl_FragColor = vec4(col, 1.);
    }`;

  function initBackground() {
    const wrap = document.createElement("div");
    wrap.className = "lg-bg";
    wrap.setAttribute("aria-hidden", "true");
    document.body.prepend(wrap);
    const canvas = document.createElement("canvas");
    wrap.appendChild(canvas);
    const gl = canvas.getContext("webgl", { alpha: false, antialias: false, depth: false, powerPreference: "low-power" });
    if (!gl) return null;

    const shader = (type, src) => {
      const s = gl.createShader(type);
      gl.shaderSource(s, src);
      gl.compileShader(s);
      return gl.getShaderParameter(s, gl.COMPILE_STATUS) ? s : null;
    };
    const vs = shader(gl.VERTEX_SHADER, "attribute vec2 p;void main(){gl_Position=vec4(p,0.,1.);}");
    const fs = shader(gl.FRAGMENT_SHADER, FRAG);
    if (!vs || !fs) return null;
    const prog = gl.createProgram();
    gl.attachShader(prog, vs);
    gl.attachShader(prog, fs);
    gl.linkProgram(prog);
    if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) return null;
    gl.useProgram(prog);

    gl.bindBuffer(gl.ARRAY_BUFFER, gl.createBuffer());
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW);
    const loc = gl.getAttribLocation(prog, "p");
    gl.enableVertexAttribArray(loc);
    gl.vertexAttribPointer(loc, 2, gl.FLOAT, false, 0, 0);
    const u = (n) => gl.getUniformLocation(prog, n);
    const uRes = u("uRes"), uTime = u("uTime"), uMouse = u("uMouse"), uScroll = u("uScroll"), uBoom = u("uBoom"), uDark = u("uDark");

    let dirty = true;
    const resize = () => {
      const k = innerWidth < 800 ? 0.3 : 0.4;              // soft image → render small, upscale
      canvas.width = Math.max(2, Math.round(innerWidth * k));
      canvas.height = Math.max(2, Math.round(innerHeight * k));
      gl.viewport(0, 0, canvas.width, canvas.height);
      dirty = true;
    };
    resize();
    addEventListener("resize", resize);

    let mx = 0.5, my = 0.5, last = -1e9, ready = false;
    let dk = html.classList.contains("lg-dark") ? 1 : 0;
    return (t) => {
      const want = html.classList.contains("lg-dark") ? 1 : 0;
      if (Math.abs(want - dk) > 0.002) {
        dk = REDUCED ? want : dk + (want - dk) * 0.12;
        dirty = true;
      }
      if (REDUCED || (LITE && ready) ? !dirty : t - last < 32) return;   // lite: frozen frame; else ~30fps
      gl.uniform1f(uDark, dk);
      last = t;
      dirty = false;
      mx += (pointer.x / innerWidth - mx) * 0.08;
      my += (1 - pointer.y / innerHeight - my) * 0.08;
      gl.uniform2f(uRes, canvas.width, canvas.height);
      gl.uniform1f(uTime, REDUCED ? 20 : t / 1000);
      gl.uniform2f(uMouse, mx, my);
      gl.uniform1f(uScroll, scrollY / Math.max(1, innerHeight));
      const sinceBoom = BOOM == null ? -1 : (t - BOOM) / 1000;
      gl.uniform1f(uBoom, sinceBoom > 0 && sinceBoom < 4 ? sinceBoom : -1);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
      if (!ready) {
        ready = true;
        canvas.classList.add("is-ready");
      }
    };
  }

  /* ------------------------------------------------------------------
     Particles: glass shards + droplets on a 2D canvas above everything
     ------------------------------------------------------------------ */
  function initFX() {
    const cvs = document.createElement("canvas");
    cvs.className = "lg-fx";
    cvs.setAttribute("aria-hidden", "true");
    document.body.appendChild(cvs);
    const ctx = cvs.getContext("2d");
    let W = 0, H = 0, parts = [], dirty = false, last = 0;
    const size = () => {
      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      W = innerWidth;
      H = innerHeight;
      cvs.width = W * dpr;
      cvs.height = H * dpr;
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    };
    size();
    addEventListener("resize", size);
    const R = (v) => (Array.isArray(v) ? v[0] + Math.random() * (v[1] - v[0]) : v);
    const HUES = [232, 330, 175, 45, 265];

    function burst(x, y, o) {
      const n = Math.round(o.n * (innerWidth < 700 ? 0.6 : 1) * (LITE ? 0.45 : 1));
      for (let i = 0; i < n; i++) {
        const a = Math.random() * Math.PI * 2;
        const sp = R(o.speed);
        let pts = null;
        if (Math.random() < (o.shard || 0)) {
          const nv = 3 + ((Math.random() * 2) | 0);
          pts = [];
          for (let k = 0; k < nv; k++) {
            const an = (k / nv) * Math.PI * 2 + Math.random() * 0.8;
            const rr = 0.45 + Math.random() * 0.55;
            pts.push(Math.cos(an) * rr, Math.sin(an) * rr);
          }
        }
        parts.push({
          x, y, vx: Math.cos(a) * sp, vy: Math.sin(a) * sp, s: R(o.size), pts,
          rot: Math.random() * 6.3, vr: (Math.random() - 0.5) * (o.spin || 0.15),
          life: R(o.life), age: 0, g: o.g ?? 0.15,
          grow: o.grow && pts && Math.random() < 0.25 ? 1.025 : 1,   // some shards fly "towards the camera"
          hue: HUES[(Math.random() * HUES.length) | 0],
        });
      }
    }

    function step(t) {
      const real = last ? t - last : 16;          // lifetimes use wall-clock time…
      const dt = Math.min(48, real);              // …physics uses a capped step
      last = t;
      if (!parts.length) {
        if (dirty) { ctx.clearRect(0, 0, W, H); dirty = false; }
        return;
      }
      dirty = true;
      ctx.clearRect(0, 0, W, H);
      const k = dt / 16.67;
      const drag = Math.pow(0.985, k);
      parts = parts.filter((p) => (p.age += real) < p.life);
      for (const p of parts) {
        p.vx *= drag;
        p.vy = p.vy * drag + p.g * k;
        p.x += p.vx * k;
        p.y += p.vy * k;
        p.rot += p.vr * k;
        if (p.grow > 1) p.s *= Math.pow(p.grow, k);
        ctx.save();
        ctx.translate(p.x, p.y);
        ctx.globalAlpha = 1 - p.age / p.life;
        if (p.pts) {
          ctx.rotate(p.rot);
          ctx.beginPath();
          ctx.moveTo(p.pts[0] * p.s, p.pts[1] * p.s);
          for (let j = 2; j < p.pts.length; j += 2) ctx.lineTo(p.pts[j] * p.s, p.pts[j + 1] * p.s);
          ctx.closePath();
          ctx.fillStyle = `hsla(${p.hue},95%,88%,.38)`;
          ctx.fill();
          ctx.lineWidth = 1.2;
          ctx.strokeStyle = "rgba(255,255,255,.95)";
          ctx.stroke();
          ctx.beginPath();
          ctx.moveTo(p.pts[0] * p.s * 0.55, p.pts[1] * p.s * 0.55);
          ctx.lineTo(p.pts[2] * p.s * 0.55, p.pts[3] * p.s * 0.55);
          ctx.strokeStyle = "rgba(255,255,255,.75)";
          ctx.stroke();
        } else {
          const sp = Math.hypot(p.vx, p.vy);           // droplets stretch along their flight
          ctx.rotate(Math.atan2(p.vy, p.vx));
          ctx.scale(1 + Math.min(sp * 0.05, 0.9), 1);
          ctx.beginPath();
          ctx.arc(0, 0, p.s, 0, Math.PI * 2);
          ctx.fillStyle = `hsla(${p.hue},95%,90%,.4)`;
          ctx.fill();
          ctx.lineWidth = 1;
          ctx.strokeStyle = "rgba(80,90,170,.35)";
          ctx.stroke();
          ctx.beginPath();
          ctx.arc(-p.s * 0.3, -p.s * 0.35, p.s * 0.3, 0, Math.PI * 2);
          ctx.fillStyle = "rgba(255,255,255,.95)";
          ctx.fill();
        }
        ctx.restore();
      }
    }
    return { burst, step };
  }

  /* ------------------------------------------------------------------
     Intro: a glass core charges up (00→100) … then detonates
     ------------------------------------------------------------------ */
  function initIntro() {
    const markBoom = () => { BOOM = performance.now(); };
    if (!html.classList.contains("lg-intro-on") || REDUCED) {
      html.classList.remove("lg-intro-on");
      markBoom();
      return null;
    }
    const intro = document.createElement("div");
    intro.className = "lg-intro";
    intro.setAttribute("aria-hidden", "true");
    const name = "TEPAMORN KOETTHONG";
    intro.innerHTML =
      '<i class="lg-intro__blob" style="--c:#6d74f5"></i>' +
      '<i class="lg-intro__blob" style="--c:#ec5fae;animation-delay:-1.7s"></i>' +
      '<i class="lg-intro__blob" style="--c:#22c7b4;animation-delay:-3.4s"></i>' +
      '<div class="lg-intro__name">' +
      [...name].map((ch, i) => `<span style="--i:${i}">${ch === " " ? "&nbsp;" : ch}</span>`).join("") +
      "</div>" +
      '<div class="lg-intro__core"><span class="lg-intro__count">00</span></div>' +
      '<div class="lg-intro__hint">click to skip</div>';
    document.body.appendChild(intro);
    const core = $(".lg-intro__core", intro);
    const count = $(".lg-intro__count", intro);
    refract(core, { bezelF: 0.5, edgeF: 0.14, zoom: 0.28, chroma: 0.05 });

    const DUR = 2100, CHARGE = 450;
    let t0 = null, boomAt = 0, boomed = false, done = false;
    const skip = () => { if (t0 != null && !boomed) t0 = Math.min(t0, performance.now() - DUR); };
    addEventListener("pointerdown", skip);
    addEventListener("keydown", skip);

    const once = (cls, extra) => {
      const n = document.createElement("div");
      n.className = cls;
      if (extra) n.style.cssText = extra;
      document.body.appendChild(n);
      n.addEventListener("animationend", () => n.remove());
    };

    function boom() {
      intro.classList.add("is-boom");
      html.classList.remove("lg-intro-on");
      html.classList.add("lg-boom");
      const cx = innerWidth / 2, cy = innerHeight / 2;
      const d = Math.hypot(innerWidth, innerHeight) * 1.1;
      once("lg-flash");
      once("lg-shock", `--d:${d}px`);
      once("lg-shock lg-shock--2", `--d:${d}px`);
      FX.burst(cx, cy, { n: 130, shard: 0.7, speed: [8, 32], size: [6, 30], life: [900, 1900], g: 0.1, spin: 0.35, grow: true });
      FX.burst(cx, cy, { n: 60, shard: 0, speed: [4, 20], size: [3, 10], life: [900, 1600], g: 0.25 });
      SFX.play("boom");
      try { sessionStorage.setItem("lg-intro", "1"); } catch (err) { /* storage blocked */ }
      markBoom();
      setTimeout(() => html.classList.remove("lg-boom"), 1600);
    }

    return (t) => {
      if (done) return;
      if (t0 == null) t0 = t;
      const e = t - t0;
      if (!boomed) {
        const p = clamp(e / DUR, 0, 1);
        const ease = p < 0.5 ? 2 * p * p : 1 - Math.pow(-2 * p + 2, 2) / 2;
        count.textContent = String(Math.round(ease * 100)).padStart(2, "0");
        core.style.setProperty("--charge", ease.toFixed(3));
        let s = (0.2 + 0.8 * elastic(clamp(e / 1100, 0, 1))) * (1 + Math.sin(e * 0.012) * 0.035);
        let sx = 0, sy = 0;
        if (e > DUR) {                                       // overcharge: implode + violent shake
          const c = clamp((e - DUR) / CHARGE, 0, 1);
          s *= 1 - 0.32 * c * c;
          sx = (Math.random() - 0.5) * (4 + 16 * c);
          sy = (Math.random() - 0.5) * (4 + 16 * c);
          intro.classList.add("is-charging");
        }
        core.style.transform = `translate(${sx.toFixed(1)}px, ${sy.toFixed(1)}px) scale(${s.toFixed(3)})`;
        if (e > DUR + CHARGE) {
          boomed = true;
          boomAt = t;
          boom();
        }
        return;
      }
      const b = clamp((t - boomAt) / 850, 0, 1);              // punch a hole out to the site
      const maxR = Math.hypot(innerWidth, innerHeight) / 2 + 40;
      intro.style.setProperty("--hole", (maxR * (1 - Math.pow(1 - b, 3))).toFixed(1) + "px");
      if (b >= 1) {
        done = true;
        intro.remove();
        removeEventListener("pointerdown", skip);
        removeEventListener("keydown", skip);
      }
    };
  }

  /* ------------------------------------------------------------------
     Boxes: tilt + inner parallax layers, cursor light that spills onto
     neighbouring cards, liquid wave fill
     ------------------------------------------------------------------ */
  const TILT = ".status-card, .timeline-content, .experience-content, .project-info-display, .skill-card, .tech-icon, .contact-btn";
  const GLASS = TILT + ", .nav-links, .back-to-top";

  function initTilt() {
    if (!FINE || REDUCED) return;
    $$(TILT).forEach((node) => {
      const max = node.matches(".tech-icon") ? 16 : node.matches(".contact-btn") ? 3 : 7;
      let raf = 0;
      let ev = null;
      const set = (rx, ry, px, py) => {
        node.style.setProperty("--rx", rx.toFixed(2) + "deg");
        node.style.setProperty("--ry", ry.toFixed(2) + "deg");
        node.style.setProperty("--px", px.toFixed(3));
        node.style.setProperty("--py", py.toFixed(3));
      };
      node.addEventListener("pointermove", (e) => {
        ev = e;
        if (raf) return;
        raf = requestAnimationFrame(() => {
          raf = 0;
          const r = node.getBoundingClientRect();
          const x = clamp((ev.clientX - r.left) / r.width, 0, 1) - 0.5;
          const y = clamp((ev.clientY - r.top) / r.height, 0, 1) - 0.5;
          set(-y * max, x * max, x, y);
        });
      });
      node.addEventListener("pointerleave", () => set(0, 0, 0, 0));
    });
  }

  // light spill (all glass) + magnetic pull (buttons)
  const MAG = ".contact-btn, .tech-icon, .github-btn, .back-to-top, .swiper-button-next, .swiper-button-prev, .lg-theme, .stat";

  function initProximity() {
    if (!FINE) return;
    const els = $$(GLASS + ", .stat, .lg-theme");
    const mag = REDUCED ? [] : $$(MAG);
    let raf = 0;
    const update = () => {
      raf = 0;
      const rects = els.map((n) => n.getBoundingClientRect());      // read all, then write
      const mrects = mag.map((n) => n.getBoundingClientRect());
      els.forEach((n, i) => {
        const r = rects[i];
        if (r.bottom < -200 || r.top > innerHeight + 200) return;
        n.style.setProperty("--mx", Math.round(pointer.x - r.left) + "px");
        n.style.setProperty("--my", Math.round(pointer.y - r.top) + "px");
      });
      mag.forEach((n, i) => {
        const r = mrects[i];
        const dx = pointer.x - (r.left + r.width / 2);
        const dy = pointer.y - (r.top + r.height / 2);
        const reach = Math.max(r.width, r.height) / 2 + 70;
        const k = clamp(1 - Math.hypot(dx, dy) / reach, 0, 1);
        const max = n.matches(".contact-btn") ? 8 : 16;
        const x = (clamp(dx * 0.35, -max, max) * Math.min(1, k * 2.5)).toFixed(1) + "px";
        const y = (clamp(dy * 0.35, -max, max) * Math.min(1, k * 2.5)).toFixed(1) + "px";
        if (n._mg === x + y) return;
        n._mg = x + y;
        n.style.setProperty("--mgx", x);
        n.style.setProperty("--mgy", y);
      });
    };
    const req = () => { if (!raf) raf = requestAnimationFrame(update); };
    addEventListener("pointermove", req, { passive: true });
    addEventListener("scroll", req, { passive: true });
  }

  function initWaves() {
    $$(".contact-btn, .tech-icon").forEach((n) => {
      const w = document.createElement("span");
      w.className = "lg-wave";
      w.setAttribute("aria-hidden", "true");
      n.prepend(w);
    });
  }

  /* ------------------------------------------------------------------
     Scroll reveal: blurred droplet → glass, staggered, springy
     ------------------------------------------------------------------ */
  function initReveal() {
    if (REDUCED || !window.IntersectionObserver) return;
    const io = new IntersectionObserver((entries) => {
      entries.filter((en) => en.isIntersecting).forEach((en, k) => {
        const n = en.target;
        io.unobserve(n);
        n.style.transitionDelay = k * 90 + "ms";
        n.classList.add("lg-in");
        setTimeout(() => (n.style.transitionDelay = ""), 1400 + k * 90);
      });
    }, { threshold: 0.12, rootMargin: "0px 0px -6% 0px" });

    $$(TILT + ", .about-img, .mySwiper, .stat").forEach((n) => {
      const r = n.getBoundingClientRect();
      if (r.top < innerHeight && r.bottom > 0) return;     // already on screen: leave it
      n.style.setProperty("--rr", (Math.random() * 12 - 6).toFixed(1) + "deg");
      n.classList.add("lg-reveal");
      io.observe(n);
    });
  }

  /* ------------------------------------------------------------------
     Press: liquid ripple + jelly squash
     ------------------------------------------------------------------ */
  function initPress() {
    const SEL = ".contact-btn, .github-btn, .back-to-top, .tech-icon, .status-card, .swiper-button-next, .swiper-button-prev, .lg-theme, .stat";
    document.addEventListener("pointerdown", (e) => {
      const n = e.target.closest(SEL);
      if (!n) return;
      const r = n.getBoundingClientRect();
      const s = document.createElement("span");
      s.className = "lg-ripple";
      s.style.left = e.clientX - r.left + "px";
      s.style.top = e.clientY - r.top + "px";
      s.style.setProperty("--rs", (Math.hypot(r.width, r.height) / 8).toFixed(1));
      n.appendChild(s);
      s.addEventListener("animationend", () => s.remove());
      SFX.play("tap");
      if (REDUCED) return;
      FX.burst(e.clientX, e.clientY, { n: 14, shard: 0.25, speed: [2, 8], size: [2.5, 6], life: [500, 950], g: 0.24 });
      n.classList.remove("lg-jelly");
      void n.offsetWidth;                                   // restart the animation
      n.classList.add("lg-jelly");
    });
    document.addEventListener("animationend", (e) => {
      if (e.animationName === "lg-jelly") e.target.classList.remove("lg-jelly");
    });
  }

  /* ------------------------------------------------------------------
     Nav: liquid pill — leading edge springs faster than the trailing
     edge, so it stretches like a droplet between links
     ------------------------------------------------------------------ */
  function initNav() {
    const nav = $(".nav-links");
    if (!nav) return null;
    const links = $$("a[href^='#']", nav);
    const pill = document.createElement("span");
    pill.className = "lg-pill";
    pill.setAttribute("aria-hidden", "true");
    nav.prepend(pill);

    const S = { l: 0, r: 0, vl: 0, vr: 0, tl: 0, tr: 0, top: 0, h: 0, ready: false };
    let hover = null;
    let active = null;

    const retarget = () => {
      const a = hover || active;
      links.forEach((x) => x.classList.toggle("is-active", x === active));
      pill.classList.toggle("is-on", !!a);
      if (!a) return;
      S.tl = a.offsetLeft;
      S.tr = a.offsetLeft + a.offsetWidth;
      S.top = a.offsetTop;
      S.h = a.offsetHeight;
      if (!S.ready || REDUCED) {
        S.l = S.tl;
        S.r = S.tr;
        S.ready = true;
      }
    };

    links.forEach((a) => a.addEventListener("pointerenter", () => { hover = a; retarget(); }));
    nav.addEventListener("pointerleave", () => { hover = null; retarget(); });

    const byId = new Map(links.map((a) => [a.getAttribute("href").slice(1), a]));
    if (window.IntersectionObserver) {
      const io = new IntersectionObserver((entries) => {
        entries.forEach((en) => {
          if (en.isIntersecting) {
            active = byId.get(en.target.id) || null;
            retarget();
          }
        });
      }, { rootMargin: "-45% 0px -50% 0px" });
      byId.forEach((_, id) => {
        const sec = document.getElementById(id);
        if (sec) io.observe(sec);
      });
    }
    addEventListener("scroll", () => {
      if (active && scrollY < innerHeight * 0.4) { active = null; retarget(); }
    }, { passive: true });
    addEventListener("resize", retarget);
    if (document.fonts) document.fonts.ready.then(retarget);

    return () => {
      if (!S.ready) return;
      const right = S.tr + S.tl - S.r - S.l > 0;
      const kr = right ? 0.17 : 0.085;
      const kl = right ? 0.085 : 0.17;
      S.vr = (S.vr + (S.tr - S.r) * kr) * 0.72;
      S.vl = (S.vl + (S.tl - S.l) * kl) * 0.72;
      S.r += S.vr;
      S.l += S.vl;
      const w = Math.max(8, S.r - S.l);
      const stretch = clamp(w / Math.max(1, S.tr - S.tl) - 1, 0, 1);
      pill.style.width = w.toFixed(2) + "px";
      pill.style.height = S.h + "px";
      pill.style.transform = `translate3d(${S.l.toFixed(2)}px, ${S.top}px, 0) scaleY(${(1 - stretch * 0.25).toFixed(3)})`;
    };
  }

  /* ------------------------------------------------------------------
     Cursor lens: a refracting glass droplet with squash & stretch
     ------------------------------------------------------------------ */
  function initLens() {
    if (!FINE || REDUCED) return null;
    const lens = document.createElement("div");
    lens.className = "lg-lens";
    lens.setAttribute("aria-hidden", "true");
    document.body.appendChild(lens);
    refract(lens, { bezel: 34, edge: 12, zoom: 0.22, chroma: 0.035 });

    const L = { x: 0, y: 0, vx: 0, vy: 0, s: 0.2, vs: 0, ts: 1, on: false };
    const HOT = "a, button, .tech-icon, .swiper-slide, .swiper-button-next, .swiper-button-prev";
    document.addEventListener("pointerover", (e) => { L.ts = e.target.closest(HOT) ? 1.55 : 1; });
    document.addEventListener("pointerdown", () => { L.vs -= 0.3; });
    document.addEventListener("mouseout", (e) => {
      if (e.relatedTarget) return;
      L.on = false;
      lens.classList.remove("is-on");
    });

    return () => {
      if (!pointer.active || !pointer.mouse) return;
      if (!L.on) {
        L.on = true;
        L.x = pointer.x;
        L.y = pointer.y;
        lens.classList.add("is-on");
      }
      L.vx = (L.vx + (pointer.x - L.x) * 0.2) * 0.66;
      L.vy = (L.vy + (pointer.y - L.y) * 0.2) * 0.66;
      L.x += L.vx;
      L.y += L.vy;
      L.vs = (L.vs + (L.ts - L.s) * 0.12) * 0.78;
      L.s += L.vs;
      const st = Math.min(Math.hypot(L.vx, L.vy) / 45, 0.45);
      const a = (Math.atan2(L.vy, L.vx) * 180) / Math.PI;
      lens.style.transform =
        `translate3d(${L.x.toFixed(1)}px, ${L.y.toFixed(1)}px, 0) rotate(${a.toFixed(1)}deg) ` +
        `scale(${(L.s * (1 + st)).toFixed(3)}, ${(L.s * (1 - st * 0.55)).toFixed(3)}) rotate(${(-a).toFixed(1)}deg)`;
    };
  }

  /* ------------------------------------------------------------------
     Hero: glass orbs floating over the scrolling name — they refract it,
     dodge the cursor, wobble with their own momentum
     ------------------------------------------------------------------ */
  function initOrbs() {
    const hero = $(".hero-section");
    if (!hero) return null;
    const specs = [
      { x: 0.14, y: 0.58, s: 0.34, f: 0.9, ph: 0 },
      { x: 0.85, y: 0.36, s: 0.22, f: 1.2, ph: 2.1 },
      { x: 0.27, y: 0.2, s: 0.12, f: 1.5, ph: 4.2 },
      { x: 0.73, y: 0.8, s: 0.16, f: 1.1, ph: 1.3 },
    ];
    const t0 = performance.now();
    const orbs = specs.map((sp, i) => {
      const n = document.createElement("div");
      n.className = "lg-orb" + (i >= 2 ? " lg-orb--minor" : "");   // minor orbs are dropped in lite mode
      n.setAttribute("aria-hidden", "true");
      hero.appendChild(n);
      return { n, sp, size: 0, ox: 0, oy: 0, vx: 0, vy: 0, born: t0 + 350 + i * 170 };
    });
    const layout = () => {
      const base = Math.min(innerWidth, innerHeight) * (innerWidth < 700 ? 1.2 : 1);
      orbs.forEach((o) => {
        o.size = Math.round(o.sp.s * base);
        o.n.style.width = o.n.style.height = o.size + "px";
      });
    };
    layout();
    addEventListener("resize", layout);
    orbs.forEach((o) => refract(o.n, { bezelF: 0.5, edgeF: 0.16, zoom: 0.18, chroma: 0.04 }));

    let visible = true;
    if (window.IntersectionObserver) {
      new IntersectionObserver(([en]) => { visible = en.isIntersecting; }).observe(hero);
    }

    return (t) => {
      if (!visible) return;
      const W = hero.clientWidth;
      const H = hero.clientHeight;
      const rect = hero.getBoundingClientRect();
      orbs.forEach((o, i) => {
        const p = o.sp;
        const R = o.size / 2;
        const fx = REDUCED ? 0 : Math.sin(t * 0.00042 * p.f + p.ph) * 26;
        const fy = REDUCED ? 0 : Math.cos(t * 0.00035 * p.f + p.ph * 1.3) * 22;
        const bx = p.x * W + fx;
        const by = p.y * H + fy - scrollY * (0.25 + i * 0.12);   // depth parallax
        let tx = 0;
        let ty = 0;
        if (!REDUCED && pointer.active) {
          const dx = bx + o.ox - (pointer.x - rect.left);
          const dy = by + o.oy - (pointer.y - rect.top);
          const dist = Math.hypot(dx, dy) || 1;
          const reach = R + 140;
          if (dist < reach) {
            const force = (1 - dist / reach) ** 2 * 90;
            tx = (dx / dist) * force;
            ty = (dy / dist) * force;
          }
        }
        o.vx = (o.vx + (tx - o.ox) * 0.05) * 0.86;
        o.vy = (o.vy + (ty - o.oy) * 0.05) * 0.86;
        o.ox += o.vx;
        o.oy += o.vy;
        const st = Math.min(Math.hypot(o.vx, o.vy) / 30, 0.22);
        const a = (Math.atan2(o.vy, o.vx) * 180) / Math.PI;
        const pop = REDUCED ? 1 : BOOM == null ? 0 : elastic((t - BOOM - 120 - i * 140) / 1300);
        const s = pop * (1 + (REDUCED ? 0 : Math.sin(t * 0.0012 + p.ph) * 0.025));
        o.n.style.transform =
          `translate3d(${(bx + o.ox - R).toFixed(1)}px, ${(by + o.oy - R).toFixed(1)}px, 0) rotate(${a.toFixed(1)}deg) ` +
          `scale(${(s * (1 + st)).toFixed(3)}, ${(s * (1 - st * 0.6)).toFixed(3)}) rotate(${(-a).toFixed(1)}deg)`;
      });
    };
  }

  /* ------------------------------------------------------------------
     Scroll: velocity "jelly" lean + back-to-top progress ring
     ------------------------------------------------------------------ */
  function initScrollFx() {
    const btt = $("#backToTop");
    if (!REDUCED) $$(".timeline, .experience-timeline, .status-container, .skills-container, .contact-links")
      .forEach((g) => g.classList.add("lg-skew"));
    let lastY = scrollY;
    let skew = 0;
    let vel = 0;
    let shown = null;
    return () => {
      const y = scrollY;
      const dy = y - lastY;
      lastY = y;
      if (!REDUCED) {
        vel = (vel + (clamp(dy * 0.07, -3, 3) - skew) * 0.1) * 0.75;
        skew += vel;
        const v = Math.abs(skew) < 0.01 ? "0deg" : skew.toFixed(3) + "deg";
        if (v !== shown) {
          shown = v;
          html.style.setProperty("--lg-skew", v);
        }
      }
      if (btt && dy !== 0) {
        const max = html.scrollHeight - innerHeight;
        btt.style.setProperty("--p", (max > 0 ? (y / max) * 100 : 0).toFixed(1) + "%");
      }
    };
  }

  /* ------------------------------------------------------------------
     Scramble text: random glyphs that lock into the real letters
     ------------------------------------------------------------------ */
  const UPPER = "ABCDEFGHIJKLMNOPQRSTUVWXYZ#%&*+=?";
  const LOWER = "abcdefghijklmnopqrstuvwxyz";
  function scramble(el, text) {
    if (REDUCED) { el.textContent = text; return; }
    const id = (el._scr = (el._scr || 0) + 1);
    const chars = [...text];
    const ends = chars.map((_, i) => 200 + i * 45 + Math.random() * 320);
    let t0 = null;
    const tick = (t) => {
      if (el._scr !== id) return;                       // a newer scramble took over
      if (t0 == null) t0 = t;
      const e = t - t0;
      let out = "";
      let done = true;
      chars.forEach((c, i) => {
        if (c === " " || e >= ends[i]) { out += c; return; }
        done = false;
        const set = c !== c.toUpperCase() ? LOWER : UPPER;
        out += set[(Math.random() * set.length) | 0];
      });
      el.textContent = out;
      if (!done) requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  }

  function initScramble() {
    if (!window.IntersectionObserver) return;
    const targets = $$(".about-details h2, .about-details h3");
    const io = new IntersectionObserver((entries) => {
      entries.forEach((en) => {
        if (!en.isIntersecting) return;
        const el = en.target;
        el._orig = el._orig || el.textContent;
        scramble(el, el._orig);
      });
    }, { threshold: 0.6 });
    targets.forEach((t) => io.observe(t));
  }

  /* ------------------------------------------------------------------
     Stat counters
     ------------------------------------------------------------------ */
  function initCounters() {
    const nums = $$(".stat-num[data-count]");
    if (!nums.length) return;
    const show = (n, v) => (n.textContent = v + (n.dataset.suffix || ""));
    const run = (n) => {
      const to = parseFloat(n.dataset.count) || 0;
      if (REDUCED) return show(n, to);
      let t0 = null;
      const tick = (t) => {
        if (t0 == null) t0 = t;
        const p = clamp((t - t0) / 1800, 0, 1);
        show(n, Math.round(to * (p >= 1 ? 1 : 1 - Math.pow(2, -10 * p))));
        if (p < 1) requestAnimationFrame(tick);
        else n.closest(".stat")?.classList.add("lg-jelly");
      };
      requestAnimationFrame(tick);
    };
    if (!window.IntersectionObserver) return;
    nums.forEach((n) => show(n, 0));
    const io = new IntersectionObserver((entries) => {
      entries.forEach((en) => {
        if (!en.isIntersecting) return;
        io.unobserve(en.target);
        run(en.target);
      });
    }, { threshold: 0.5 });
    nums.forEach((n) => io.observe(n));
  }

  /* ------------------------------------------------------------------
     Gallery: melt-in captions, scrambled titles, glass lightbox
     ------------------------------------------------------------------ */
  function initGallery(tries = 0) {
    const el = $(".mySwiper");
    if (!el) return;
    const sw = el.swiper;
    if (!sw) {                                          // Swiper initialises on DOMContentLoaded
      if (tries < 50) setTimeout(() => initGallery(tries + 1), 100);
      return;
    }
    const info = $(".project-info-display");
    const title = $("#display-title");
    sw.on("slideChangeTransitionStart", () => {
      if (info && !REDUCED) {
        info.classList.remove("lg-melt");
        void info.offsetWidth;
        info.classList.add("lg-melt");
      }
      if (title) scramble(title, title.textContent);
    });
    el.addEventListener("click", (e) => {
      const slide = e.target.closest(".swiper-slide");
      if (!slide) return;
      const idx = Array.prototype.indexOf.call(sw.slides, slide);
      if (idx !== sw.activeIndex) sw.slideTo(idx);
      else openLightbox(slide, sw);
    });
  }

  function openLightbox(slide, sw) {
    const img = $("img", slide);
    if (!img || $(".lg-lightbox")) return;
    const box = document.createElement("div");
    box.className = "lg-lightbox";
    box.setAttribute("role", "dialog");
    box.setAttribute("aria-modal", "true");
    box.innerHTML =
      '<button class="lg-lightbox__close" type="button" aria-label="Close"><i class="fa-solid fa-xmark"></i></button>' +
      '<img class="lg-lightbox__img" alt="">' +
      '<div class="lg-lightbox__cap"><h3></h3><p></p>' +
      '<a class="github-btn" target="_blank" rel="noopener"><i class="fa-brands fa-github"></i> View on GitHub</a></div>';
    const big = $(".lg-lightbox__img", box);
    big.src = img.currentSrc || img.src;
    big.alt = img.alt;
    $("h3", box).textContent = slide.dataset.title || "";
    $("p", box).textContent = slide.dataset.desc || "";
    $("a", box).href = slide.dataset.link || "#";
    document.body.appendChild(box);
    html.classList.add("lg-lock");
    SFX.play("open");

    // FLIP: fly from the slide into place
    const flip = (from, to) =>
      `translate(${(from.left + from.width / 2 - to.left - to.width / 2).toFixed(1)}px, ` +
      `${(from.top + from.height / 2 - to.top - to.height / 2).toFixed(1)}px) ` +
      `scale(${(from.width / to.width).toFixed(3)}, ${(from.height / to.height).toFixed(3)})`;
    const to = big.getBoundingClientRect();
    if (!REDUCED && to.width) {
      big.animate([{ transform: flip(img.getBoundingClientRect(), to) }, { transform: "none" }],
        { duration: 700, easing: "cubic-bezier(.2,1.25,.3,1)" });
    }
    $(".lg-lightbox__close", box).focus({ preventScroll: true });

    const onKey = (e) => { if (e.key === "Escape") close(); };
    function close() {
      if (box.classList.contains("is-closing")) return;
      box.classList.add("is-closing");
      removeEventListener("keydown", onKey);
      const home = $("img", sw.slides[sw.activeIndex]) || img;
      const done = () => { box.remove(); html.classList.remove("lg-lock"); };
      if (REDUCED) return done();
      big.animate([{ transform: "none" }, { transform: flip(home.getBoundingClientRect(), big.getBoundingClientRect()) }],
        { duration: 450, easing: "cubic-bezier(.5,0,.2,1)", fill: "forwards" }).finished.then(done, done);
    }
    box.addEventListener("click", (e) => {
      if (e.target === box || e.target.closest(".lg-lightbox__close")) close();
    });
    addEventListener("keydown", onKey);
  }

  /* ------------------------------------------------------------------
     Section change: gooey liquid floods the screen, then drains away
     ------------------------------------------------------------------ */
  function initCurtain() {
    if (REDUCED) return;
    const f = svgEl("filter", { id: "lg-goo", x: "-10%", y: "-10%", width: "120%", height: "120%" });
    f.appendChild(svgEl("feGaussianBlur", { in: "SourceGraphic", stdDeviation: 18, result: "b" }));
    f.appendChild(svgEl("feColorMatrix", { in: "b", type: "matrix", values: "1 0 0 0 0  0 1 0 0 0  0 0 1 0 0  0 0 0 28 -11", result: "g" }));
    f.appendChild(svgEl("feComposite", { in: "SourceGraphic", in2: "g", operator: "atop" }));
    ensureDefs().appendChild(f);

    let busy = false;
    $$(".nav-links a[href^='#']").forEach((a) => a.addEventListener("click", (e) => {
      const target = document.getElementById(a.getAttribute("href").slice(1));
      if (!target) return;
      e.preventDefault();
      if (!busy) flood(target, a.textContent.trim(), e.clientX || innerWidth / 2, e.clientY || 40);
    }));

    async function flood(target, label, x, y) {
      busy = true;
      const wrap = document.createElement("div");
      wrap.className = "lg-curtain";
      wrap.setAttribute("aria-hidden", "true");
      wrap.innerHTML = '<div class="lg-curtain__goo"></div><div class="lg-curtain__label"></div>';
      const goo = wrap.firstChild;
      const lab = wrap.lastChild;
      lab.textContent = label;
      document.body.appendChild(wrap);
      SFX.play("whoosh");
      const W = innerWidth, H = innerHeight, R = Math.hypot(W, H);
      const drops = [];
      const mk = (cx, cy, r) => {
        const d = document.createElement("i");
        d.style.cssText = `left:${cx - r}px;top:${cy - r}px;width:${2 * r}px;height:${2 * r}px`;
        goo.appendChild(d);
        drops.push(d);
        return d;
      };
      const anims = [mk(x, y, R).animate([{ transform: "scale(0)" }, { transform: "scale(1)" }],
        { duration: 720, easing: "cubic-bezier(.6,0,.3,1)", fill: "forwards" })];
      for (let i = 0; i < 6; i++) {                     // drips pouring from the top edge
        const d = mk((W * (i + 0.5)) / 6 + (Math.random() - 0.5) * 80, -40, R * 0.42);
        anims.push(d.animate([{ transform: "translateY(-30%) scale(.05)" }, { transform: "translateY(70%) scale(1)" }],
          { duration: 640, delay: i * 45, easing: "cubic-bezier(.5,0,.3,1)", fill: "forwards" }));
      }
      lab.animate([{ opacity: 0, transform: "scale(.8)", filter: "blur(12px)" }, { opacity: 1, transform: "none", filter: "blur(0)" }],
        { duration: 450, delay: 280, easing: "cubic-bezier(.2,1,.3,1)", fill: "forwards" });
      await Promise.all(anims.map((a) => a.finished));
      scrollTo({ top: target.getBoundingClientRect().top + scrollY, behavior: "instant" });
      await new Promise((r) => setTimeout(r, 200));
      SFX.play("drain");
      lab.animate([{ opacity: 1 }, { opacity: 0, transform: "translateY(40px)", filter: "blur(10px)" }],
        { duration: 350, fill: "forwards" });
      const out = drops.map((d, i) => d.animate(
        [{ transform: getComputedStyle(d).transform }, { transform: `translateY(${(H * 1.7).toFixed(0)}px) scale(.25)` }],
        { duration: 800, delay: i * 35, easing: "cubic-bezier(.6,0,.4,1)", fill: "forwards" }));
      await Promise.all(out.map((a) => a.finished));
      wrap.remove();
      busy = false;
    }
  }

  /* ------------------------------------------------------------------
     Night mode: glass toggle + circular reveal (View Transitions)
     ------------------------------------------------------------------ */
  function initTheme() {
    const btn = document.createElement("button");
    btn.className = "lg-theme";
    btn.type = "button";
    btn.setAttribute("aria-label", "Toggle dark mode");
    btn.innerHTML = '<i class="fa-solid fa-moon"></i><i class="fa-solid fa-sun"></i>';
    document.body.appendChild(btn);
    refract(btn, { bezel: 20, edge: 8, zoom: 0.12 });
    const apply = (dark) => {
      html.classList.toggle("lg-dark", dark);
      try { localStorage.setItem("lg-theme", dark ? "dark" : "light"); } catch (e) { /* storage blocked */ }
    };
    btn.addEventListener("click", () => {
      const dark = !html.classList.contains("lg-dark");
      SFX.play(dark ? "night" : "day");
      if (!document.startViewTransition || REDUCED) return apply(dark);
      const r = btn.getBoundingClientRect();
      const x = r.left + r.width / 2, y = r.top + r.height / 2;
      const R = Math.hypot(Math.max(x, innerWidth - x), Math.max(y, innerHeight - y));
      document.startViewTransition(() => apply(dark)).ready.then(() => {
        html.animate({ clipPath: [`circle(0px at ${x}px ${y}px)`, `circle(${R}px at ${x}px ${y}px)`] },
          { duration: 800, easing: "cubic-bezier(.7,0,.2,1)", pseudoElement: "::view-transition-new(root)" });
      });
    });
  }

  /* ------------------------------------------------------------------
     Sound: everything is synthesized with Web Audio (no audio files).
     Off by default; the choice is remembered.
     ------------------------------------------------------------------ */
  function initSound() {
    const AC = window.AudioContext || window.webkitAudioContext;
    let on = false;
    try { on = localStorage.getItem("lg-sound") === "on"; } catch (e) { /* storage blocked */ }
    let gestured = false;                    // browsers only start audio after a user gesture
    const mark = () => { gestured = true; };
    addEventListener("pointerdown", mark, true);
    addEventListener("keydown", mark, true);

    let ctx = null, master = null, noise = null;
    const ensure = () => {
      if (!AC || !gestured) return false;
      if (!ctx) {
        ctx = new AC();
        const comp = ctx.createDynamicsCompressor();
        comp.connect(ctx.destination);
        master = ctx.createGain();
        master.gain.value = 0.55;
        master.connect(comp);
        noise = ctx.createBuffer(1, ctx.sampleRate * 1.6, ctx.sampleRate);
        const d = noise.getChannelData(0);
        for (let i = 0; i < d.length; i++) d[i] = Math.random() * 2 - 1;
      }
      if (ctx.state === "suspended") ctx.resume();
      return true;
    };
    const env = (g, t, peak, dur) => {
      g.gain.setValueAtTime(0.0001, t);
      g.gain.exponentialRampToValueAtTime(peak, t + 0.006);
      g.gain.exponentialRampToValueAtTime(0.0001, t + dur);
    };
    const tone = (f, t, dur, vol, type = "sine", f2) => {
      const o = ctx.createOscillator(), g = ctx.createGain();
      o.type = type;
      o.frequency.setValueAtTime(f, t);
      if (f2) o.frequency.exponentialRampToValueAtTime(f2, t + dur);
      env(g, t, vol, dur);
      o.connect(g);
      g.connect(master);
      o.start(t);
      o.stop(t + dur + 0.05);
    };
    const hiss = (t, dur, vol, type, f1, f2, q) => {
      const s = ctx.createBufferSource(), f = ctx.createBiquadFilter(), g = ctx.createGain();
      s.buffer = noise;
      f.type = type;
      f.Q.value = q;
      f.frequency.setValueAtTime(f1, t);
      f.frequency.exponentialRampToValueAtTime(f2, t + dur);
      env(g, t, vol, dur);
      s.connect(f);
      f.connect(g);
      g.connect(master);
      s.start(t);
      s.stop(t + dur + 0.05);
    };
    const R = (a, b) => a + Math.random() * (b - a);
    const ping = (t, f, vol) => { tone(f, t, 0.35, vol); tone(f * 2.76, t, 0.16, vol * 0.35); };   // glass partials
    const SOUNDS = {
      tap: (t) => ping(t, R(1900, 2600), 0.1),
      open: (t) => [1320, 1760, 2350].forEach((f, i) => ping(t + i * 0.07, f, 0.09)),
      whoosh: (t) => {
        hiss(t, 0.7, 0.22, "bandpass", 300, 2400, 1.2);
        [0.15, 0.28, 0.4].forEach((d) => tone(R(300, 500), t + d, 0.18, 0.08, "sine", R(900, 1400)));   // bubbles
      },
      drain: (t) => {
        hiss(t, 0.8, 0.16, "bandpass", 2200, 260, 1.2);
        [0.05, 0.2, 0.33].forEach((d) => tone(R(700, 1000), t + d, 0.16, 0.06, "sine", R(250, 380)));
      },
      night: (t) => [1568, 1175, 784].forEach((f, i) => ping(t + i * 0.09, f, 0.09)),
      day: (t) => [784, 1175, 1568].forEach((f, i) => ping(t + i * 0.09, f, 0.09)),
      on: (t) => { ping(t, 1760, 0.1); ping(t + 0.08, 2637, 0.08); },
      boom: (t) => {
        tone(95, t, 1.2, 0.9, "sine", 28);                       // thump
        hiss(t, 1.6, 0.7, "lowpass", 5200, 110, 0.7);            // blast
        for (let i = 0; i < 14; i++) ping(t + 0.05 + Math.random() * 0.75, R(1800, 4200), R(0.03, 0.08));   // shards
      },
    };
    const api = {
      play(name) {
        if (!on || !SOUNDS[name] || !ensure()) return;
        SOUNDS[name](ctx.currentTime + 0.01);
      },
    };

    const btn = document.createElement("button");
    btn.className = "lg-theme lg-sound";
    btn.type = "button";
    btn.innerHTML = '<i class="fa-solid fa-volume-xmark"></i><i class="fa-solid fa-volume-high"></i>';
    const sync = () => {
      btn.classList.toggle("is-on", on);
      btn.setAttribute("aria-pressed", String(on));
      btn.setAttribute("aria-label", on ? "Mute sound effects" : "Turn on sound effects");
    };
    sync();
    if (!AC) btn.hidden = true;
    document.body.appendChild(btn);
    refract(btn, { bezel: 20, edge: 8, zoom: 0.12 });
    btn.addEventListener("click", () => {
      on = !on;
      try { localStorage.setItem("lg-sound", on ? "on" : "off"); } catch (e) { /* storage blocked */ }
      sync();
      api.play("on");
    });
    return api;
  }

  /* ------------------------------------------------------------------ */
  function boot() {
    const bg = initBackground();
    FX = initFX();
    SFX = initSound();
    const intro = initIntro();
    initWaves();
    initTheme();
    initTilt();
    initProximity();
    initReveal();
    initPress();
    initScramble();
    initCounters();
    initCurtain();
    if (document.readyState === "complete") initGallery();
    else document.addEventListener("DOMContentLoaded", () => initGallery());
    const steps = [intro, FX.step, initNav(), initLens(), initOrbs(), initScrollFx()].filter(Boolean);

    refract($(".nav-links"), { bezel: 24, edge: 10 });
    refract($("#backToTop"), { bezel: 22, edge: 9, zoom: 0.1 });
    $$(".swiper-button-next, .swiper-button-prev").forEach((b) => refract(b, { bezel: 20, edge: 8, zoom: 0.12 }));

    // fps probe: measure ~3s right after the intro; if the device can't keep up, go lite
    const probe = { frames: 0, start: 0, done: LITE || REDUCED };
    document.addEventListener("visibilitychange", () => { if (document.hidden) probe.done = true; });
    const measure = (t) => {
      if (probe.done || BOOM == null || t - BOOM < 1200) return;
      if (!probe.start) probe.start = t;
      probe.frames++;
      if (t - probe.start >= 3000) {
        probe.done = true;
        if ((probe.frames * 1000) / (t - probe.start) < 38) goLite();
      }
    };

    const loop = (t) => {
      measure(t);
      for (const s of steps) s(t);
      if (bg) bg(t);
      requestAnimationFrame(loop);
    };
    requestAnimationFrame(loop);
  }

  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", boot);
  else boot();
})();
