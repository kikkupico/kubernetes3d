# kubernetes3d

A live Kubernetes cluster drawn as a server room: a rack is a node, a server is a pod, and scheduling is pressing a power button. A skeuomorphic, Braun-disciplined interface over [webernetes](https://github.com/ngrok/webernetes), a real Kubernetes simulator running entirely in the browser, lit with [ambientcss](https://github.com/kikkupico/ambientcss).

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

The header's **about** modal explains the whole project (webernetes, ambientcss), and
**how to read the room** explains the room itself. The status bar across the top shows
the cluster's vitals, any boot requests, and the scheduler, packets and clock switches.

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
that answers is in another rack. Click any machine to wheel the **crash cart** to it. You get its pod, image, address,
probe status, restarts and events. The room dims every cable except the ones that
machine depends on. The cart also has a real **`kubectl exec`** terminal into the pod.
Run `rm /tmp/healthy` and the liveness probe fails, so the kubelet restarts the container.

The whiteboard's **runbook** plays out scenarios through the same controls you can press
yourself: cold start, scale out, good and bad rollouts, recreate vs rolling, liveness
failure, node failure and a traffic burst. Stopping one partway undoes its effects.

## Project Structure
- `landing/` — the app (Vite + TypeScript + webernetes + ambientcss)
  - `src/sim.ts` — boots the cluster, mirrors its state, exposes every action
  - `src/serverroom.ts` · `src/serverroom.css` — the room
  - `src/scenarios.ts` — the whiteboard's runbook
  - `src/images.ts` · `src/manifests.ts` — the container images and the work orders
  - `src/style.css` · `src/widgets.ts` — the material and the shared parts
- `wrangler.toml` — Cloudflare Pages deployment configuration
- `pnpm-workspace.yaml` — Workspace package configuration
