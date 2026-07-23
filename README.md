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

## Project Structure
- `landing/` — Landing page application (Vite + TypeScript + Webernetes + AmbientCSS)
- `wrangler.toml` — Cloudflare Pages deployment configuration
- `pnpm-workspace.yaml` — Workspace package configuration
