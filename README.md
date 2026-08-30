# kubernetes3d

Kubernetes as a rack of studio gear: an image is a tape, a pod is a deck playing one, a node is the unit those slots live in, and a service is a mixer whose channels are its endpoints. A skeuomorphic, Braun-disciplined interface over [webernetes](https://github.com/ngrok/webernetes) — a real Kubernetes simulator running entirely in the browser.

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

## The Server Room
`/` (`landing/index.html`, `landing/src/serverroom.ts`) is the default view: **a rack is a
node and a server is a pod**. Every machine is already bolted in and powered down, so
scheduling is pressing a power button and an unscheduled pod is a boot request with no
machine against its name; every cable is a dependency and is drawn from the real port
to the real socket. The bezel buttons are wired to the simulator — shut a machine down
to delete its pod, or take the scheduler off `auto` and boot a pending pod by hand.

The header's **about** modal explains the whole project (webernetes, ambientcss); the
**?** button explains just this room. `/rack.html` (`landing/rack.html`,
`landing/src/main.ts`) is the alternate metaphor over the same live cluster — a synth
rack, where an image is a tape and a pod is a deck playing one.

Everything the cluster does to a packet is a box you can point at, and the boxes report
real state from the simulator:

- **rtr-0** — the way in. The NodePort it forwards, and the machine it forwards to.
- **fw-0** — policy. There are no NetworkPolicies, and the panel says so: default allow.
- **sw-core** — the fabric, with one route per rack and the node's real pod CIDR on it.
- **service board** — a Service as the object it has always been: a VIP port, and a
  jumper to every endpoint currently ready. Endpoints light as they serve.
- **ns-0** — CoreDNS, with the records for the services that exist.
- **sw-mgmt** — the second network. Both node agents talk to the apiserver here and
  nowhere else, because neither is in the data path.
- **the array** — a NAS: two heads, a shelf, and what it exports. Images are read across
  the fabric while a machine boots; the volume pool sits idle, because nothing in this
  cluster claims one.

Because a rack **is** a node, the per-node networking is rack furniture, and every rack
has one of each: the **`tor · cni0` bridge** its pods land on and take an address from,
the **`kube-proxy`** that programs that bridge (a dashed lead — it programs what
forwards, it does not forward), and the **`kubelet`** the control plane talks to.

Requests are followed as light through every hop they really take — demarc, router,
firewall, fabric, top-of-rack, machine, and back. The web tier calls the api tier for
every page it serves, so the room carries **east-west traffic** too, in amber: it never
goes near the router or the firewall, and it crosses the fabric only when the api pod
that answers is in another rack. Click any machine to wheel the **crash cart** to it: its pod, image, address, service and events on the screen, and the room
dims every cable except the ones that machine depends on.

## Design Options
`/concepts.html` (`landing/concepts.html`) explores the cluster as a **retro computer
system** rather than audio gear. Two families of study, both drawing the same fixed
cluster snapshot (`src/snapshot.ts`); neither is wired to the simulator. It isn't linked
from the main header anymore — it's a record of the studies, not one of the two live views.

- **same rack, no audio** — the existing rack layout, cables and cassettes kept exactly
  as they are, with only the audio parts replaced by the parts of a tape-driven home
  micro (serial bus devices, DIN sockets, datasette keys, a paddle, a blue screen).
  Four skins over one identical layout: `system 64` (words and parts only), `two-tone`
  (dark case, C64 screens and keycaps), `breadbin` (the full putty case) and `atelier`
  (the breadbin's whole-object commitment held to the Braun rules, back in charcoal —
  one material, one radius, one legend size, the accent spent on three things).
- **four machines that start over** — a machine room of tape units, a minicomputer front
  panel, a process-control desk, and a desk micro.
- **panels off** — three concepts for what is behind a plate: the hatch on a bay, the
  slide-out on a services unit, and an x-ray of the control plane board.
- **server racks** — a rack is a node and a server is a pod, at four zoom levels plus
  the boot sequence. This is the family the server room (`/`) was built from.

## Project Structure
- `landing/` — Landing page application (Vite + TypeScript + Webernetes + AmbientCSS)
  - `src/ui.ts` · `src/style.css` — the live rack (front, back, side elevation)
  - `src/serverroom.ts` · `src/serverroom.css` — the live server room
  - `src/widgets.ts` — the shared Braun parts (keys, knobs, switches, lamps, meters)
  - `src/snapshot.ts` — the fixed cluster state every study draws
  - `src/norack.ts` · `src/norack.css` — the same rack, re-parted, in four skins
  - `src/panels.ts` · `src/serverracks.ts` — the panels-off and server-rack studies
  - `src/concepts.ts` · `src/concepts.css` — the four start-over studies
- `wrangler.toml` — Cloudflare Pages deployment configuration
- `pnpm-workspace.yaml` — Workspace package configuration
