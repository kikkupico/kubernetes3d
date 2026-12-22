# kubernetes3d

**See how Kubernetes works: a live cluster, drawn as a server room.**

<picture>
<source media="(prefers-color-scheme: light)" srcset="https://media.kubernetes3d.com/tour-day.gif?v=20261218" />
<img src="https://media.kubernetes3d.com/tour-night.gif?v=20261218" alt="The whole server room: the control-plane rack (kube-apiserver, etcd, kube-scheduler, kube-controller-manager), the cluster network rack, and three node racks with their kubelet, kube-proxy, containerd and pods, lamps blinking as traffic flows." width="640" />
</picture>

**[Try it live](https://kubernetes3d.com)**. It runs in your browser, with nothing to
install and no account.

Every box, label and cable here is a real Kubernetes object or component, named the way
kubectl names it:
- kube-apiserver, etcd, the scheduler and the controllers in the control-plane rack;
- kubelet, kube-proxy, containerd and the pods in each node's rack;
- Services as patch panels wired to their endpoints.

The racks, lamps and patch cables are only the drawing style. Make something happen and watch
which component notices, what it does, and in what order.

It's for understanding Kubernetes, not for learning to drive it.

## Things to try
- **[Switch off a node](https://kubernetes3d.com/scenarios/node-failure)** and watch
  kube-controller-manager count down to NotReady. Then watch it evict the pods and the
  scheduler place their replacements.
- **[Kill a container from the inside](https://kubernetes3d.com/scenarios/liveness-probe-failure)**:
  run `rm /tmp/healthy` in a pod's `kubectl exec` terminal and watch the liveness probe fail
  and the kubelet restart it.
- **[Build a cluster by hand](https://kubernetes3d.com/build-by-hand)**. Start from
  empty racks and add etcd, kube-apiserver, the controllers, a node and a CNI plugin one at a
  time, seeing what doesn't work until each one is there.
- **Roll out**:
  - a good image;
  - a bad image;
  - Recreate vs RollingUpdate.
- **Send a burst of requests**, or stop CoreDNS, the scheduler or kube-proxy to see what each
  was doing.

There are about two dozen scenarios in all, in the menu at the top. Each makes one thing happen and
says what to watch.

## How it works
The cluster is [**webernetes**](https://github.com/ngrok/webernetes), ngrok's simulator that
runs a subset of Kubernetes entirely in the browser. Much of it is ported from Kubernetes'
own code. Not everything is real:
- etcd is an in-memory stand-in;
- the scheduler and kube-proxy are simplified;
- containers are small programs, not images.

kubernetes3d mirrors the cluster's state and draws it. The cables and lamps light up when the
real components act. The room is lit with [**Ambient CSS**](https://github.com/kikkupico/ambientcss),
physically based lighting in plain CSS.

If it helped Kubernetes click for you, a ⭐ helps other people find it.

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
`/` (`app/index.html`, `app/src/serverroom.ts`) is the only page. It is accurate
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
by what they show: build a cluster by hand · pods come alive (cold start, a pod starts, a pod starts
in order: init containers and sidecars) ·
who owns a pod (a ReplicaSet keeps count, a Deployment owns its ReplicaSet) · keeping pods
healthy (liveness probe failure) · finding each other (scale out, looking up a name) ·
shipping changes (good and bad rollouts, Recreate vs RollingUpdate) · when things break
(node failure, load spike).
The board's screen has `get pods`, `get rs` and `get events`; a pod's inspector shows
its owner chain from its ownerReferences, with the ReplicaSet's selector.
Stopping one partway undoes its effects.

## Development

### Run locally
webernetes is built from [our fork](https://github.com/kikkupico/webernetes), which adds
volumes and StatefulSets. It is a git submodule in `vendor/webernetes`; `pnpm dev`,
`pnpm build` and the `pnpm test` commands install and build it first.

Start the dev server:
```bash
git submodule update --init
pnpm install
pnpm dev
# or: npm run dev
```

### Build
Build for deployment:
```bash
pnpm build
# or: npm run build
```
Output directory: `app/dist`

### Record the README tour
After a visible change to the room, record the README GIFs again (needs ffmpeg). Each is a few
seconds of the whole room, cropped to its viewport, so changes to the panels and header around it
don't need one:
```bash
pnpm record:tour
```
It starts its own dev server and uploads `tour-night.gif` and `tour-day.gif` to the
`kubernetes3d-media` R2 bucket, served at `media.kubernetes3d.com`, which the README shows.
It needs Wrangler logged in to the Cloudflare account; `--no-upload` only records them.

### Deploy
Cloudflare Pages is connected to this repository: every push to `main` builds it and publishes it
at [kubernetes3d.com](https://kubernetes3d.com).

To upload a build by hand instead (needs Wrangler logged in to the Cloudflare account):
```bash
pnpm run deploy
# or: npm run deploy
```
Write `run`: plain `pnpm deploy` is a command of pnpm's own.

## Project Structure
- `app/` — the app (Vite + TypeScript + webernetes + ambientcss)
  - `src/sim.ts` — boots the cluster, mirrors its state, exposes every action
  - `src/serverroom.ts` · `src/serverroom.css` — the room
  - `src/build.ts` — the steps for building a cluster by hand
  - `src/scenarios.ts` — the scenarios, and the groups they are shown in
  - `src/images.ts` · `src/manifests.ts` — the container images and the manifests
  - `src/style.css` · `src/widgets.ts` — the material and the shared parts
- `wrangler.toml` — Cloudflare Pages deployment configuration
- `pnpm-workspace.yaml` — Workspace package configuration
