# kubernetes3d

Kubernetes as a modular synth rack. A skeuomorphic, Teenage-Engineering-styled, Propellerhead-Reason-structured interface over [webernetes](https://github.com/ngrok/webernetes) — a real Kubernetes simulator running entirely in the browser.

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
`/concepts.html` (`landing/concepts.html`) holds four studies of the cluster as a **retro
computer system** rather than audio gear — a machine room of tape units, a minicomputer
front panel, a process-control desk, and a desk micro. All four draw the same cluster
snapshot so they can be compared; none is wired to the simulator yet.

## Project Structure
- `landing/` — Landing page application (Vite + TypeScript + Webernetes + AmbientCSS)
  - `src/widgets.ts` — the shared Braun parts (keys, knobs, switches, lamps, meters)
  - `src/concepts.ts` · `src/concepts.css` — the design-option studies
- `wrangler.toml` — Cloudflare Pages deployment configuration
- `pnpm-workspace.yaml` — Workspace package configuration
