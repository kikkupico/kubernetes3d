#!/usr/bin/env node
/**
 * AmbientCSS baker for kubernetes3d.
 *
 * Loads the real @ambientcss/css and @ambientcss/components stylesheets into a
 * real Chromium browser (Playwright), sets kubernetes3d's exact Night (t=0) and
 * Day (t=1) lighting parameters on :root, probes every ambient component and
 * surface shade used in the app via getComputedStyle, prunes no-op shadow
 * layers and normalizes colors to compact hex literals (matching ambientcss's
 * Bake engine), and emits static zero-calc CSS to app/src/ambient-baked.css.
 */

import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const APP_DIR = path.resolve(__dirname, "..");
const require = createRequire(import.meta.url);
const { chromium } = require(path.join(APP_DIR, "node_modules", "@playwright/test"));

const ambientCss = readFileSync(path.join(APP_DIR, "node_modules/@ambientcss/css/src/ambient.css"), "utf8");
const compCss = readFileSync(path.join(APP_DIR, "node_modules/@ambientcss/components/dist/styles.css"), "utf8");
const version = (pkg) => JSON.parse(readFileSync(path.join(APP_DIR, `node_modules/@ambientcss/${pkg}/package.json`), "utf8")).version;

// The parts are ambientcss 4's: one lamp, and solids of a stated height, depth
// and edge. `metal` is the shade of the cabinet they sit in; a switch's cap is
// the same pale paint day and night.
const PILL = "color(srgb-linear .74 .72 .68)";
const PARTS = {
  night: { metal: 0.7112, pill: PILL, distance: 0.5 },
  day: { metal: 0.92, pill: PILL, distance: 0.5 },
};
const WELL = "--amb-albedo:color(srgb-linear .004 .0043 .0055);--amb-bounce:0;";

function lightingVars(t) {
  const c = Math.max(0, Math.min(1, t));
  const arc = Math.sin(Math.PI * c);
  const lx = 0.72 + (-1.0 - 0.72) * c;
  const ly = -0.82 - 0.18 * c - 0.28 * arc;
  const key = 0.46 + (0.92 - 0.46) * c;
  const fill = 0.30 + (0.76 - 0.30) * c;
  const hue = 34 + (40 - 34) * c;
  const sat = 4 + (6 - 4) * c;
  const sr = 0.249 + (0.822 - 0.249) * c;
  const sg = 0.239 + (0.808 - 0.239) * c;
  const sb = 0.225 + (0.784 - 0.225) * c;
  const toLin = (v) => Math.pow(v, 2.2);
  return {
    "--amb-light-x": lx.toFixed(3),
    "--amb-light-y": ly.toFixed(3),
    "--amb-key-light-intensity": key.toFixed(3),
    "--amb-fill-light-intensity": fill.toFixed(3),
    "--amb-light-hue": hue.toFixed(1),
    "--amb-light-saturation": `${sat.toFixed(1)}%`,
    "--amb-albedo": `color(srgb-linear ${toLin(sr).toFixed(4)} ${toLin(sg).toFixed(4)} ${toLin(sb).toFixed(4)})`,
    "--amb-highlight-color": c >= 0.5 ? "#d95a1c" : "#e0611f",
    "--amb-lume-hue": "26",
  };
}

// Every surface shade used in serverroom.css for Night (t=0) and Day (t=1)
const SHADES = {
  "lit-slab":        { night: 0.74,   day: 0.74 },
  "lit-lip-fz":      { night: 0.52,   day: 0.52 },
  "lit-lip-fx":      { night: 0.42,   day: 0.42 },
  "lit-front":       { night: 0.74,   day: 0.88 },
  "lit-front-b":     { night: 0.7112, day: 0.92 },
  "lit-front-l":     { night: 0.7688, day: 0.84 },
  "lit-top":         { night: 1.1,    day: 1.1 },
  "lit-top-hover":   { night: 1.2,    day: 1.2 },
  "lit-top-dark":    { night: 0.92,   day: 0.92 },
  "lit-side":        { night: 0.78,   day: 0.78 },
  "lit-side-b":      { night: 0.832,  day: 0.66 },
  "lit-side-l":      { night: 0.688,  day: 0.86 },
  "lit-post":        { night: 0.76,   day: 0.76 },
  "lit-mgr":         { night: 0.72,   day: 0.72 },
  "lit-tor":         { night: 1.1,    day: 0.94 },
  "lit-srv":         { night: 1.2112, day: 1.08 },
  "lit-srv-off":     { night: 0.98,   day: 0.86 },
  "lit-blank":       { night: 0.74,   day: 0.74 },
  "lit-blank-slot":  { night: 0.88,   day: 0.89 },
  "lit-ear":         { night: 0.88,   day: 0.88 },
  "lit-plinth":      { night: 0.62,   day: 0.62 },
  "lit-plinth-foot": { night: 0.5,    day: 0.5 },
  "lit-latch":       { night: 0.6,    day: 0.6 },
  "lit-wdstrip":     { night: 0.98,   day: 0.98 },
};

const browser = await chromium.launch({ headless: true });
try {
  const page = await browser.newPage();

  async function bakeMode(modeName, t) {
    const vars = lightingVars(t);
    await page.setContent(`<!doctype html><html><head><style>${ambientCss}\n${compCss}\n:root{${Object.entries(vars).map(([k, v]) => `${k}:${v};`).join("")}}</style></head><body></body></html>`);

    return await page.evaluate(({ shades, modeName, part, well }) => {
      const clamp01 = (v) => Math.max(0, Math.min(1, v));
      const lin2srgb = (c) => (c <= 0.0031308 ? 12.92 * c : 1.055 * Math.pow(c, 1 / 2.4) - 0.055);
      const hex = (r, g, b, a = 1) => {
        const to = (v) => Math.round(clamp01(v) * 255);
        const parts = [to(r), to(g), to(b)];
        const A = to(a);
        if (A < 255) parts.push(A);
        const hx = parts.map((p) => p.toString(16).padStart(2, "0"));
        if (hx.every((h) => h[0] === h[1])) return "#" + hx.map((h) => h[0]).join("");
        return "#" + hx.join("");
      };
      const parseNum = (tok, scale = 1) => {
        if (tok === undefined || tok === "none") return 0;
        if (tok.endsWith("%")) return (parseFloat(tok) / 100) * scale;
        return parseFloat(tok);
      };
      const oklabToRgb = (L, A, B) => {
        const l_ = L + 0.3963377774 * A + 0.2158037573 * B;
        const m_ = L - 0.1055613458 * A - 0.0638541728 * B;
        const s_ = L - 0.0894841775 * A - 1.291485548 * B;
        const l = l_ ** 3, m = m_ ** 3, s = s_ ** 3;
        return [
          lin2srgb(4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s),
          lin2srgb(-1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s),
          lin2srgb(-0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s),
        ];
      };
      const colorToHex = (fn, body) => {
        const [chan, alphaTok] = body.split("/").map((s) => s.trim());
        let toks = chan.split(/[\s,]+/).filter(Boolean);
        let a = 1;
        if (alphaTok !== undefined) a = parseNum(alphaTok, 1);
        if (fn === "rgb" || fn === "rgba") {
          if (alphaTok === undefined && toks.length === 4) a = parseNum(toks[3], 1);
          const [r, g, b] = toks.slice(0, 3).map((t) => parseNum(t, 255) / 255);
          return hex(r, g, b, a);
        }
        if (fn === "color") {
          const space = toks[0];
          toks = toks.slice(1);
          const [r, g, b] = toks.map((t) => parseNum(t, 1));
          if (space === "srgb") return hex(r, g, b, a);
          if (space === "srgb-linear") return hex(lin2srgb(r), lin2srgb(g), lin2srgb(b), a);
          return null;
        }
        if (fn === "oklab") {
          const [L, A, B] = [parseNum(toks[0], 1), parseNum(toks[1], 0.4), parseNum(toks[2], 0.4)];
          const [r, g, b] = oklabToRgb(L, A, B);
          return hex(r, g, b, a);
        }
        return null;
      };
      const isZeroAlphaHex = (h) => (h.length === 5 && h[4] === "0") || (h.length === 9 && h.endsWith("00"));
      const roundNum = (n, u) => {
        const v = parseFloat(n);
        const dp = u === "px" ? 2 : 3;
        let s = (Math.round(v * 10 ** dp) / 10 ** dp).toString();
        if (s === "-0") s = "0";
        return s + u;
      };
      const norm = (v) =>
        v
          .replace(/\b(rgba?|color|oklab)\(([^()]*)\)/g, (m, fn, body) => colorToHex(fn, body) ?? m)
          .replace(/\btransparent\b/g, "#0000")
          .replace(/(?<![#\w.-])(-?(?:\d+\.\d+|\.\d+|\d+)(?:e[-+]?\d+)?)([a-z%]*)/gi, (_m, n, u) => roundNum(n, u));

      const splitTop = (v) => {
        const out = [];
        let depth = 0, cur = "";
        for (const ch of v) {
          if (ch === "(") depth++;
          else if (ch === ")") depth--;
          else if (ch === "," && depth === 0) { out.push(cur.trim()); cur = ""; continue; }
          cur += ch;
        }
        if (cur.trim()) out.push(cur.trim());
        return out;
      };
      const pruneShadow = (v) => {
        if (!v || v === "none") return "none";
        const kept = splitTop(norm(v)).filter((layer) => {
          const cols = layer.match(/#[0-9a-f]{3,8}\b/gi) ?? [];
          if (cols.length && cols.every(isZeroAlphaHex)) return false;
          const rest = layer.replace(/#[0-9a-f]{3,8}\b/gi, "").trim().split(/\s+/);
          const inset = rest.includes("inset");
          const lens = rest.filter((t) => t !== "inset").map((t) => parseFloat(t));
          return !(inset && lens.every((n) => n === 0));
        });
        return kept.length ? kept.join(", ") : "none";
      };
      const pruneBgImg = (v) => {
        if (!v || v === "none") return "none";
        const kept = splitTop(norm(v)).filter((layer) => {
          const cols = layer.match(/#[0-9a-f]{3,8}\b/gi) ?? [];
          return !(cols.length && cols.every(isZeroAlphaHex));
        });
        return kept.length ? kept.join(", ") : "none";
      };

      const probe = (cls, style = "", props = ["background-color", "box-shadow", "background-image", "color", "backdrop-filter"], pseudo = null) => {
        const el = document.createElement("div");
        el.className = cls;
        el.style.cssText = `width:160px;height:60px;${style}`;
        document.body.appendChild(el);
        const cs = getComputedStyle(el, pseudo);
        const out = {};
        for (const p of props) {
          const val = cs.getPropertyValue(p);
          if (p === "box-shadow") out[p] = pruneShadow(val);
          else if (p === "background-image") out[p] = pruneBgImg(val);
          else out[p] = norm(val);
        }
        el.remove();
        return out;
      };

      // 1. Bake all surface shades
      const shadeHex = {};
      for (const [token, spec] of Object.entries(shades)) {
        const val = spec[modeName];
        const res = probe("amb-surface", `--amb-shade:${val};`, ["background-color"]);
        shadeHex[token] = res["background-color"];
      }

      // 2. Bake components
      // A class the library no longer has bakes to nothing, without an error: stop there.
      // (amb-scope: the lamp is worked out there, so a part with its own needs it.)
      const solid = (classes, style) => {
        const cls = `amb-scope ${classes}`;
        const out = probe(cls, `--amb-light-distance:${part.distance};${style}`, ["box-shadow", "--_tone"]);
        const el = document.createElement("div");
        el.className = cls;
        el.style.cssText = `--amb-light-distance:${part.distance};${style}background:var(--_tone);`;
        document.body.appendChild(el);
        const face = norm(getComputedStyle(el).backgroundColor);
        el.remove();
        if (out["box-shadow"] === "none" || isZeroAlphaHex(face)) throw new Error(`nothing to bake for "${cls}": is it still in @ambientcss/css?`);
        return { face, shadow: out["box-shadow"] };
      };
      const cs0 = getComputedStyle(document.documentElement);
      const L = ["--amb-light-x", "--amb-light-y"].map((p) => parseFloat(cs0.getPropertyValue(p)));
      const light = (x, y) => `--amb-light-x:${x};--amb-light-y:${y};`;
      // A unit's switch is the same part turned a quarter left, so its lamp is
      // turned a quarter right: shadows fall the same way all over the room.
      const turned = light(-L[1], L[0]);
      const metal = `--amb-albedo:color(from ${cs0.getPropertyValue("--amb-albedo")} srgb-linear calc(r * ${part.metal}) calc(g * ${part.metal}) calc(b * ${part.metal}));`;
      const key = (h) => solid("amb-raised amb-edge", `${metal}--amb-height:${h};--amb-gap:1.5;--amb-edge-width:.9;`);
      const cap = key(2), capDown = key(0.4);
      const track = (l) => solid("amb-sunk", `${well}${l}--amb-depth:6;`);
      const pill = (l) => solid("amb-raised amb-edge", `${l}--amb-albedo:${part.pill};--amb-height:4;--amb-bounce:0;--amb-edge-width:.9;`);
      const parts = { cap, capDown, track: track(""), trackV: track(turned), pill: pill(""), pillV: pill(turned) };
      // The round-over of a unit's front, without a shadow: units touch.
      parts.unit = solid("amb-edge", `--amb-edge-width:.8;`).shadow;

      // The lamp's fade across a unit, as the library's own law has it for a far
      // lamp (distance 1): the unit's colour in the middle, t = .5, and more or
      // less light to the sides.
      const light1 = (t) => {
        const el = document.createElement("div");
        el.className = "amb-scope amb-raised";
        el.style.cssText = `--amb-light-distance:1;--amb-light-saturation:0%;--amb-albedo:color(srgb-linear .5 .5 .5);--_end-t:${t};background:var(--_tone);`;
        document.body.appendChild(el);
        const v = parseFloat(getComputedStyle(el).backgroundColor.match(/srgb-linear ([\d.]+)/)[1]);
        el.remove();
        return v;
      };
      const across = (Math.abs(L[0]) / Math.hypot(...L)) * 0.7;
      const lin = (h) => { const v = parseInt(h, 16) / 255; return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; };
      const fade = (hx) => {
        const rgb = hx.slice(1).match(hx.length === 4 ? /./g : /../g).map((c) => lin(c.length === 1 ? c + c : c));
        const stops = [0, 0.25, 0.5, 0.75, 1].map((p) => {
          const g = light1(0.5 + (p - 0.5) * across) / light1(0.5);
          return `${hex(...rgb.map((c) => lin2srgb(c * g)))} ${p * 100}%`;
        });
        return `linear-gradient(${L[0] < 0 ? 90 : 270}deg, ${stops.join(", ")})`;
      };
      parts.fade = fade(shadeHex["lit-srv"]);
      parts.fadeOff = fade(shadeHex["lit-srv-off"]);
      const ledOff = probe("amb-led amb-led-off", "", ["background-color"]);
      const glass = probe("ambient amb-mat-glass amb-elevation-3", "", ["background-color", "background-image", "box-shadow", "backdrop-filter"]);
      const glassAfter = probe("ambient amb-mat-glass amb-elevation-3", "", ["border-top-width", "border-top-color", "border-right-color", "border-bottom-color", "border-left-color", "filter", "transform", "box-shadow"], "::after");

      return {
        shadeHex,
        parts,
        ledOff,
        glass,
        glassAfter,
      };
    }, { shades: SHADES, modeName, part: PARTS[modeName], well: WELL });
  }

  const night = await bakeMode("night", 0);
  const day = await bakeMode("day", 1);

  const css = `/* ==========================================================================
   Baked Ambient CSS for kubernetes3d (Night & Day)
   Generated by scripts/bake-ambient.mjs from @ambientcss/css ${version("css")} +
   @ambientcss/components ${version("components")} using real browser computed styles.
   Zero universal (*) rules, zero runtime color(from ...) / color-mix() /
   calc() lighting evaluations.
   ========================================================================== */

:root {
  --ambx-grid: 4px;
  --ambx-grid-half: 2px;
  --ambx-grid-quarter: 1px;
  --ambx-radius-sm: 4px;
  --ambx-radius-md: 8px;
  --ambx-radius-lg: 12px;
  --amb-highlight-color: #e0611f;
${Object.entries(night.shadeHex).map(([k, v]) => `  --${k}: ${v};`).join("\n")}
  --unit-edge: ${night.parts.unit};
  --lit-srv-fade: ${night.parts.fade};
  --lit-srv-off-fade: ${night.parts.fadeOff};
}

body[data-theme="day"] {
  --amb-highlight-color: #d95a1c;
${Object.entries(day.shadeHex).map(([k, v]) => `  --${k}: ${v};`).join("\n")}
  --unit-edge: ${day.parts.unit};
  --lit-srv-fade: ${day.parts.fade};
  --lit-srv-off-fade: ${day.parts.fadeOff};
}

/* ---------- Switch / Latch mechanism (from @ambientcss/components) ---------- */
@property --ambx-percent {
  syntax: "<number>";
  inherits: true;
  initial-value: 0;
}

.ambx-control {
  position: relative;
  --ambx-percent: 0;
}
.ambx-control:focus-visible { outline-offset: 2px; }
.ambx-frame { display: contents; }
.ambx-latch > .ambx-frame {
  display: block;
  position: absolute;
  inset: 0;
}
.ambx-control[data-animate="ease"] > .ambx-frame-actuator {
  transition: transform 120ms ease-out;
}
@media (prefers-reduced-motion: reduce) {
  .ambx-control > .ambx-frame-actuator { transition: none; }
}

.ambx-latch {
  position: relative;
  cursor: pointer;
  border: none;
  padding: 0;
  margin: 0;
  background: none;
  display: block;
  width: 48px;
  height: 24px;
  --ambx-switch-w: 48px;
  --ambx-switch-h: 24px;
  --ambx-latch-thumb-w: 24.96px;
  --ambx-latch-thumb-h: 18.72px;
  --ambx-latch-inset: 2.64px;
}
.ambx-latch-sm {
  width: 40px;
  height: 20px;
  --ambx-switch-w: 40px;
  --ambx-switch-h: 20px;
  --ambx-latch-thumb-w: 20.8px;
  --ambx-latch-thumb-h: 15.6px;
  --ambx-latch-inset: 2.2px;
}
.ambx-latch-md {
  width: 48px;
  height: 24px;
  --ambx-switch-w: 48px;
  --ambx-switch-h: 24px;
  --ambx-latch-thumb-w: 24.96px;
  --ambx-latch-thumb-h: 18.72px;
  --ambx-latch-inset: 2.64px;
}
.ambx-latch > .ambx-frame-actuator {
  inset: auto;
  top: 50%;
  left: 0;
  width: var(--ambx-latch-thumb-w);
  height: var(--ambx-latch-thumb-h);
  transform: translateY(-50%) translateX(calc(var(--ambx-latch-inset) + var(--ambx-percent) * (var(--ambx-switch-w) - var(--ambx-latch-thumb-w) - 2 * var(--ambx-latch-inset))));
}

/* ---------- Baked Switch: a cap in a dark well, with a light when on ---------- */
.amb-switch-track, .amb-switch-pill {
  position: absolute;
  inset: 0;
  border-radius: 9999px;
}
.amb-switch-track { overflow: hidden; }
.amb-switch-track::after {
  content: "";
  position: absolute;
  top: calc(50% - 1px);
  left: 17%;
  width: 22%;
  height: 2px;
  border-radius: 1px;
  background: var(--amb-highlight-color);
  opacity: var(--ambx-percent);
}
.amb-switch-track { background-color: ${night.parts.track.face}; box-shadow: ${night.parts.track.shadow}; }
.unitsw .amb-switch-track { box-shadow: ${night.parts.trackV.shadow}; }
.amb-switch-pill { background-color: ${night.parts.pill.face}; box-shadow: ${night.parts.pill.shadow}; }
.unitsw .amb-switch-pill { box-shadow: ${night.parts.pillV.shadow}; }
body[data-theme="day"] .amb-switch-track { background-color: ${day.parts.track.face}; box-shadow: ${day.parts.track.shadow}; }
body[data-theme="day"] .unitsw .amb-switch-track { box-shadow: ${day.parts.trackV.shadow}; }
body[data-theme="day"] .amb-switch-pill { background-color: ${day.parts.pill.face}; box-shadow: ${day.parts.pill.shadow}; }
body[data-theme="day"] .unitsw .amb-switch-pill { box-shadow: ${day.parts.pillV.shadow}; }

/* ---------- Baked Button: a cap in an opening, a little proud of the panel ---------- */
.amb-button {
  cursor: pointer;
  border: none;
  padding: 2px;
  background: none;
  border-radius: 14px;
}
.amb-button-cap {
  display: grid;
  place-items: center;
  width: 100%;
  border-radius: 12px;
  text-transform: uppercase;
  font-weight: 600;
}
.amb-button:hover .amb-button-cap { color: var(--amb-highlight-color); }
.amb-button-cap { background-color: ${night.parts.cap.face}; box-shadow: ${night.parts.cap.shadow}; }
.amb-button:active .amb-button-cap, .te-btn.is-on .amb-button-cap { box-shadow: ${night.parts.capDown.shadow}; }
body[data-theme="day"] .amb-button-cap { background-color: ${day.parts.cap.face}; box-shadow: ${day.parts.cap.shadow}; }
body[data-theme="day"] .amb-button:active .amb-button-cap, body[data-theme="day"] .te-btn.is-on .amb-button-cap { box-shadow: ${day.parts.capDown.shadow}; }

/* ---------- Baked LED ---------- */
.amb-led {
  width: 8px;
  height: 8px;
  border-radius: 50%;
  background-color: var(--amb-led-color, #0f0);
  box-shadow: 0 0 1px var(--amb-led-color, #0f0);
  transition: background-color 150ms ease, box-shadow 150ms ease;
}
.amb-led-off {
  background-color: ${night.ledOff["background-color"]};
  box-shadow: none;
}
body[data-theme="day"] .amb-led-off {
  background-color: ${day.ledOff["background-color"]};
  box-shadow: none;
}

/* ---------- Baked Frosted Glass Modal ---------- */
.modal.amb-mat-glass {
  background-color: rgba(30, 28, 25, .82);
  background-image: ${night.glass["background-image"]};
  box-shadow: ${night.glass["box-shadow"]};
  backdrop-filter: ${night.glass["backdrop-filter"]};
  isolation: isolate;
}
body[data-theme="day"] .modal.amb-mat-glass {
  background-color: rgba(242, 238, 230, .84);
  background-image: ${day.glass["background-image"]};
  box-shadow: ${day.glass["box-shadow"]};
  backdrop-filter: ${day.glass["backdrop-filter"]};
}
`;

  const outFile = path.join(APP_DIR, "src", "ambient-baked.css");
  writeFileSync(outFile, css);
  console.log(`Baked ${outFile} (${css.length} bytes)`);
  console.log("Night shades sample:", { slab: night.shadeHex["lit-slab"], frontB: night.shadeHex["lit-front-b"], srv: night.shadeHex["lit-srv"] });
  console.log("Day shades sample:", { slab: day.shadeHex["lit-slab"], frontB: day.shadeHex["lit-front-b"], srv: day.shadeHex["lit-srv"] });
} finally {
  await browser.close();
}
