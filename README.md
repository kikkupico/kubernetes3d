# kubernetes3d

Kubernetes as a tape-driven computer: an image is a tape, a pod is a tape playing in a bay, a node is the expansion unit those bays live in, and a service is a serial bus with its endpoints numbered as devices. A skeuomorphic, Braun-disciplined interface over [webernetes](https://github.com/ngrok/webernetes) — a real Kubernetes simulator running entirely in the browser.

## Getting Started

### Development
Start the dev server for the landing page:
```bash
pnpm dev
# or: npm run dev
```

### Production Build
Build the landing page for deployment:
```bash
pnpm build
# or: npm run build
```
Output directory: `landing/dist`

### Deployment
Deploy to Cloudflare Pages via Wrangler:
```bash
pnpm deploy
# or: npm run deploy
```

## Design Options
`/concepts.html` (`landing/concepts.html`) explores the cluster as a **retro computer
system** rather than audio gear. Two families of study, both drawing the same fixed
cluster snapshot (`src/snapshot.ts`); neither is wired to the simulator yet.

- **same rack, no audio** — the existing rack layout, cables and cassettes kept exactly
  as they are, with only the audio parts replaced by the parts of a tape-driven home
  micro (serial bus devices, DIN sockets, datasette keys, a paddle, a blue screen).
  Four skins over one identical layout: `system 64` (words and parts only), `two-tone`
  (dark case, C64 screens and keycaps), `breadbin` (the full putty case) and `atelier`
  (the breadbin's whole-object commitment held to the Braun rules, back in charcoal —
  one material, one radius, one legend size, the accent spent on three things).
- **four machines that start over** — a machine room of tape units, a minicomputer front
  panel, a process-control desk, and a desk micro.

## Project Structure
- `landing/` — Landing page application (Vite + TypeScript + Webernetes + AmbientCSS)
  - `src/widgets.ts` — the shared Braun parts (keys, knobs, switches, lamps, meters)
  - `src/snapshot.ts` — the fixed cluster state every study draws
  - `src/norack.ts` · `src/norack.css` — the same rack, re-parted, in four skins
  - `src/concepts.ts` · `src/concepts.css` — the four start-over studies
- `wrangler.toml` — Cloudflare Pages deployment configuration
- `pnpm-workspace.yaml` — Workspace package configuration
