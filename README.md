# kubernetes3d

See how Kubernetes works, component by component: a live cluster drawn as a server room, where kube-apiserver, etcd, the scheduler, the controllers, kubelet and kube-proxy do their jobs in front of you. It is for understanding Kubernetes, not for learning to drive it: make something happen and watch which component notices, what it does, and in what order. Every box, label and cable is a real Kubernetes object or component; the racks, bezels, lamps and patch cables are only the drawing style. A skeuomorphic, Braun-disciplined interface over [webernetes](https://github.com/ngrok/webernetes), a simulator that runs a subset of Kubernetes entirely in the browser (much of it ported from Kubernetes' own code; etcd is an in-memory stand-in, the scheduler and kube-proxy are simplified, and containers are small programs, not images), lit with [ambientcss](https://github.com/kikkupico/ambientcss).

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
The site opens on **the playground** (two apps running and taking requests). The first time,
the **about** dialog is over it: what this is, and how to play scenarios. Once it has been
put away it stays away (a `k3d-about` key in localStorage). The heading in the middle
of the header names what is on screen (playground, the scenario playing, build it by hand)
and opens the scenarios, whose first group starts a different cluster. The **?** button
brings back about, and how to read the room. A link to a scenario skips about and plays it.
The address always names what is on screen, so any of these can be linked to:

- `/`: **the playground** (`/playground` works too, and becomes `/`).
- `/empty-cluster`: **an empty cluster**, 3 Ready nodes with nothing deployed.
- `/build-by-hand`: **build it by hand**. Start from empty racks and add etcd,
  kube-apiserver, the controllers, a node, a CNI plugin and the rest, seeing what does not
  work until each one is there.
- `/scenarios/<slug>`: the playground with a scenario playing, the slug made from its title,
  e.g. `/scenarios/liveness-probe-failure` or `/scenarios/looking-up-a-name`. While a
  scenario plays the address is its route; when it ends it goes back to the cluster's.

Any other path opens the playground at `/`. Cloudflare Pages serves `index.html` for every path
because there is no `404.html`; keep it that way.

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
  `Ready,SchedulingDisabled`): `eth0` and its iptables rules, the `cni0` bridge, `kubelet`, `kube-proxy` and
  `containerd`, then its **Pods** as units with their real names, STATUS, READY, image,
  IP and restarts. Empty space is unlabelled blanking panel.

Every cable is a real relationship: pod veth → cni0, cni0 → pod network, kubelet and
kube-proxy watching kube-apiserver, kube-proxy writing its node's iptables rules (dashed),
containerd pulling from the registry, the client reaching the NodePort. With **requests**
shown, client requests (white) travel the eth0 NodePort → iptables rules (DNAT) → cni0 →
pod path, crossing the pod network only when the endpoint is on another node. kube-proxy
is never in that path: its unit lights up when it rewrites the rules (a pod turns Ready or
goes away), not when a request passes; web pods calling `api-svc` travel pod to pod (amber).

Click any pod for the **pod inspector**: `kubectl describe`-style fields, its events, the
owner chain, and a **`kubectl exec`** terminal (a small built-in shell). Run `rm /tmp/healthy` and the
liveness probe fails, so the kubelet restarts the container. Run `cat /etc/resolv.conf` or
`nslookup example.com` to see the pod's resolver walk its search domains; CoreDNS's inspector
shows the latest walks. Each pod face carries a **pause** plate with the pod's IP: the sandbox
holds the network namespace, so a container restart keeps it. While a pod starts, its display
steps through scheduled · sandbox · image · created · started · ready, and the inspector lists
when each happened and who did it. When a node goes quiet, kube-controller-manager counts the
seconds to NotReady and to eviction. Cordon, uncordon or drain a
node (drain cordons it first, then evicts its pods, as `kubectl drain` does); switch off its power and watch the cluster notice. Stop kube-scheduler and bind
Pending pods to a node by hand, or stop the controllers, kube-proxy or CoreDNS and see
what each was doing.

**Scenarios** (in the header) make one thing happen at a time and say what to watch, played
through the same controls you can press yourself on the **kubectl** board. They are grouped
by what they show: build a cluster by hand · pods come alive (cold start, a pod starts) ·
who owns a pod (a ReplicaSet keeps count, a Deployment owns its ReplicaSet) · keeping pods
healthy (liveness probe failure) · finding each other (scale out, looking up a name) ·
shipping changes (good and bad rollouts, Recreate vs RollingUpdate) · when things break
(node failure, load spike).
The board's screen has `get pods`, `get rs` and `get events`; a pod's inspector shows
its owner chain from its ownerReferences, with the ReplicaSet's selector.
Stopping one partway undoes its effects.

## Project Structure
- `landing/` — the app (Vite + TypeScript + webernetes + ambientcss)
  - `src/sim.ts` — boots the cluster, mirrors its state, exposes every action
  - `src/serverroom.ts` · `src/serverroom.css` — the room
  - `src/build.ts` — the steps for building a cluster by hand
  - `src/scenarios.ts` — the scenarios, and the groups they are shown in
  - `src/images.ts` · `src/manifests.ts` — the container images and the manifests
  - `src/style.css` · `src/widgets.ts` — the material and the shared parts
- `wrangler.toml` — Cloudflare Pages deployment configuration
- `pnpm-workspace.yaml` — Workspace package configuration
