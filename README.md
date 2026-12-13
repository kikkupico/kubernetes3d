# kubernetes3d

A live Kubernetes cluster illustrated as a server room. Every box, label and cable is a real Kubernetes object or component; the racks, bezels, lamps and patch cables are only the drawing style. A skeuomorphic, Braun-disciplined interface over [webernetes](https://github.com/ngrok/webernetes), a real Kubernetes simulator running entirely in the browser, lit with [ambientcss](https://github.com/kikkupico/ambientcss).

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

## Starting a cluster
Choose how to begin, or link straight to it:

- `/?start=build`: **build it by hand**. Start from empty racks and add etcd,
  kube-apiserver, the controllers, a node, a CNI plugin and the rest, seeing what does not
  work until each one is there.
- `/?start=empty`: **an empty cluster**, 3 Ready nodes with nothing deployed.
- `/?start=demo`: **the demo**, two apps running and taking requests.

## The Server Room
`/` (`landing/index.html`, `landing/src/serverroom.ts`) is the only page. It is accurate
to Kubernetes terminology, and the server room is only how it is drawn:

- **Outside the cluster**: the **client** sending requests to the NodePort, and the
  **container registry** containerd pulls images from.
- **control plane** rack: `kube-apiserver` (one port per watcher), `etcd` (live
  revision), `kube-scheduler` and `kube-controller-manager`.
- **cluster network** rack: the **pod network** (one route per node podCIDR), each
  **Service** as a patch panel with a jumper to every ready endpoint in its
  EndpointSlice, and CoreDNS behind the `kube-dns` Service.
- One rack per **Node**, with its status as kubectl prints it (`Ready`,
  `Ready,SchedulingDisabled`): the `cni0` bridge, `kubelet`, `kube-proxy` and
  `containerd`, then its **Pods** as units with their real names, STATUS, READY, image,
  IP and restarts. Empty space is unlabelled blanking panel.

Every cable is a real relationship: pod veth → cni0, cni0 → pod network, kubelet and
kube-proxy watching kube-apiserver, containerd pulling from the registry, the client
reaching the NodePort. With **requests** shown, client requests (white) travel the
NodePort → kube-proxy rules → cni0 → pod path, crossing the pod network only when the
endpoint is on another node; web pods calling `api-svc` travel pod to pod (amber).

Click any pod for the **pod inspector**: `kubectl describe`-style fields, its events, the
owner chain, and a real **`kubectl exec`** terminal. Run `rm /tmp/healthy` and the
liveness probe fails, so the kubelet restarts the container. Cordon, uncordon or drain a
node; stop it to simulate a node failure (cordon + drain). Stop kube-scheduler and bind
Pending pods to a node by hand, or stop the controllers, kube-proxy or CoreDNS and see
what each was doing.

The **kubectl** board on the left plays out **scenarios** through the same controls you
can press yourself: cold start, scale out, good and bad rollouts, Recreate vs
RollingUpdate, liveness probe failure, node failure and a load spike. Stopping one
partway undoes its effects.

## Project Structure
- `landing/` — the app (Vite + TypeScript + webernetes + ambientcss)
  - `src/sim.ts` — boots the cluster, mirrors its state, exposes every action
  - `src/serverroom.ts` · `src/serverroom.css` — the room
  - `src/build.ts` — the steps for building a cluster by hand
  - `src/scenarios.ts` — the scenarios
  - `src/images.ts` · `src/manifests.ts` — the container images and the manifests
  - `src/style.css` · `src/widgets.ts` — the material and the shared parts
- `wrangler.toml` — Cloudflare Pages deployment configuration
- `pnpm-workspace.yaml` — Workspace package configuration
