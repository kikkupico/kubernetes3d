# kubernetes3d · a live cluster, illustrated

A live Kubernetes cluster illustrated as a server room. Every box, label and cable is a
real Kubernetes object or component, named the way kubectl names it; racks, bezels,
lamps and patch cables are only the drawing style. It runs on
[webernetes](https://github.com/ngrok/webernetes), a real Kubernetes simulator running
entirely in the browser, and is lit with [ambientcss](https://github.com/kikkupico/ambientcss).

```bash
pnpm install
pnpm dev
```

One page, `/`. Its header has **how to read it** (the legend and cable key) and
**about**. Both, and the pod inspector, float over the room on ambientcss's frosted
`.amb-mat-glass`.

## Starting a cluster

The first visit asks how to begin, and **new cluster** in the header asks again. The answer
goes in the URL, so it can be linked to and survives a reload.

| mode | URL | what you get |
| --- | --- | --- |
| build it by hand | `?start=build` | empty racks and a 14-step guide on the board |
| empty cluster | `?start=empty` | every component and 3 Ready nodes, nothing deployed |
| demo | `?start=demo` | web ×3 and api ×2 behind their Services, taking 2 req/s |

**Building by hand** (`src/build.ts`) adds each part after you have seen what is missing
without it: a Deployment is stored but makes no pods until kube-controller-manager runs;
the pods stay Pending until there is a kube-scheduler and a Ready node; a joined node is
NotReady until a CNI plugin is installed; the NodePort refuses connections until
kube-proxy writes its rules; web cannot find `api-svc` until CoreDNS answers. The guide
suggests an order, but the same keys are on the racks and any order the cluster allows
works. Steps tick themselves off from cluster state.

None of that is scripted. `Sim` (`src/sim.ts`) runs webernetes' `init()` with no servers
and records the kube-system pods it asks for instead of creating them. `start()` and
`stop()` then create and delete those pods, `joinNode()` registers a Node and boots its
kubelet, and until a CNI plugin is installed the node's runtime reports `NetworkReady=false`,
so the kubelet itself refuses to start pods. All three modes take this path. The control
plane runs on a fourth server that never registers as a Node.

Once installed, kube-scheduler, kube-controller-manager, kube-proxy and CoreDNS each have
a run/stop switch on their own unit, in every mode; kube-proxy's, on any node, stops it
on all of them. Stopping kube-proxy leaves its last rules
in place, as in a real cluster. The CNI plugin cannot be removed.

etcd and kube-apiserver have switches too. Every request any component makes ends in
webernetes' etcd, so `Sim` refuses there: kubectl and the controllers get errors, while
running pods, and the rules and names they use, carry on. The room shows the last known
state until the API is back.

## The layout

- **Status bar.** Nodes Ready, pods Running, Pending, CrashLoopBackOff, req/s to the
  NodePort, 2xx rate over the last 10s, average latency. Then the Pending pods with the
  reason (kube-scheduler binding them, stopped, or no schedulable node), and three switches:
  **kube-scheduler** run/stop, **requests** shown/hidden, **cluster clock** run/stop.
- **The kubectl board** on the left wall:
  - the **build guide**, when building by hand: what the last step changed, the next one
    and why, and the whole list;
  - **scenarios**, while every part of the cluster is running;
  - **manifests**: `kubectl apply -f` / `delete -f` for web.yaml, api.yaml, stack.yaml, db.yaml, ingress.yaml, and
    outside the demo also web-deployment.yaml and web-service.yaml on their own;
  - **deployment/web|api**: replicas, the web image (`web:1.27` healthy, `web:1.28-rc`
    exits on start, `web:1.29` healthy), strategy RollingUpdate or Recreate, the
    `kubectl rollout status` line, and `kubectl rollout restart`;
  - **client**: req/s to the NodePort, burst ×25, latency, counters;
  - a screen that flips between `get pods` and `get events` (click a row to inspect it).
- **The room**: outside the cluster, the client and the container registry; inside the
  dashed cluster boundary, the control plane rack, the cluster network rack and one rack
  per node.
- **The jump strip** has one button per rack; the one nearest the middle of the view is
  lit, and a node with CrashLoopBackOff pods shows a count.

On screens up to 900px wide the room and the kubectl board become two views behind a
bottom tab bar (**cluster** / **kubectl**). Racks scroll one at a time and snap. While a
scenario plays, the status bar shows its step and a stop button, and starting one
switches to the cluster view. Modals become bottom sheets.

## Scenarios

Each is a list of steps that call the same `Sim` methods the board's own controls call.
Starting one stops whatever was running; stopping one partway runs its `restore()`, so a
stopped node or a broken image never lingers.

| scenario | what it shows |
| --- | --- |
| cold start | empty cluster → full stack: scheduling, image pulls, first readiness |
| a pod no node will take | a taint, a cordon and a missing label keep a pod Pending; kube-scheduler's own message changes as each is put right |
| the node is full | the scheduler adds up what pods request, not what they use; the kubelet does the same sum for a pod that skipped the scheduler |
| scale out | web 3 → 8 → 3; new pods schedule, start and join the EndpointSlice |
| good rollout | web:1.27 → web:1.29 one pod at a time, and back |
| a pod shuts down gracefully | a rolling restart at 200 req/s refuses a few requests, because a pod stops before kube-proxy's rules change; with a `preStop` sleep it refuses none |
| bad rollout | web:1.28-rc goes CrashLoopBackOff; maxUnavailable keeps 1.27 serving; rollout undo |
| Recreate vs RollingUpdate | the same image change under Recreate (errors), then RollingUpdate (none) |
| a pod on every node | a DaemonSet's pod comes back to its own node, even a cordoned one; `kubectl drain` leaves it there; an update goes node by node |
| a Job runs until it is done | four completions, two at a time; a failing pod replaced by the Job controller (`Never`) or restarted by the kubelet (`OnFailure`), up to `backoffLimit` |
| liveness probe failure | `kubectl exec <api pod> -- rm /tmp/healthy`, then the kubelet restarts it |
| a pod gets its disk | a claim waits for its first pod, gets a disk, and keeps it when the pod is deleted and comes back on another node; then the claim is deleted and the disk with it |
| a StatefulSet keeps names and disks | db-0 and db-1 start in order, each with its own disk; deleted or scaled away, each comes back with its name, its DNS name and its disk |
| a node dies holding a disk | the replacement pod can't start while its disk is attached to the dead node; tainting the node `out-of-service` lets the disk move |
| a drain waits for the budget | a PodDisruptionBudget refuses an eviction with 429; `kubectl drain` asks again every 5 s, and succeeds once a fourth pod is Ready |
| node failure | a node loses power; its pods are errors, then not endpoints, then replaced elsewhere; then it comes back |
| routing by host and path | an Ingress alone does nothing; then an ingress controller, a proxy in a pod, follows its rules, and is deleted to show that everything goes through it |
| load spike | req/s up, a burst of 25, back down |

## The room

| rack | units | what they show |
| --- | --- | --- |
| control plane | kube-apiserver, etcd, kube-scheduler, kube-controller-manager | open watches, etcd revision, Pending pods, the controllers that run |
| cluster network | pod network, one panel per Service, CoreDNS | podCIDR routes, ClusterIP/NodePort and a jumper per ready endpoint, DNS records |
| node-N | cni0, kubelet, kube-proxy, containerd, then pods | pod IPs in use, probes and back-off, Services and the NodePort, images on the node, each pod's STATUS/READY/image/IP/restarts |

Cables, by colour: white is the client reaching the NodePort; pale green is Service
traffic leaving kube-proxy's rules into cni0; green is pod veth → cni0 and cni0 → pod
network; orange is a watch on kube-apiserver; steel is containerd pulling from the
registry, and etcd ↔ kube-apiserver. Requests (white from the client, amber pod to pod)
are drawn along the cables they really take; a request crosses the pod network only
when the pod that answers is on another node, and the kube-proxy lamp on the node whose
rules chose the endpoint flashes.

**Ingress.** `ingress.yaml` gives web and api one hostname, `shop.example.com`. The Ingress has a
unit in the cluster network rack with its rules; its lamp is amber until a controller of its class
is ready, and the address is what that controller writes into it. The controller is an ordinary pod
(`IngressControllerImage`), reached at NodePort 30080. It watches the API and sends each request to a
pod's own IP, so only ingress-svc's ClusterIP and rules are used, not the backends'. The board's
**calls** switch points the client at either door. There is no TLS, no RBAC and no Gateway API.

**Disks.** `db.yaml` is a StatefulSet of two pods, each with a claim for a network disk. A
StorageClass brings up the **storage** plate, outside the cluster beside the registry and the
client: a drive per PersistentVolume, lit while attached. The violet cable from it to a node's
kubelet is a VolumeAttachment; the disk never moves, the cable does. The pod has a plate for
the volume, between its containers and its sandbox: Pending, not attached, attached, mounted.
`delete -f` leaves the claims and their disks, as Kubernetes does; click a drive to delete its
claim. The db adds a line to `/data/starts.log` each time it starts, so
`cat /data/starts.log` shows every pod that has used that disk.

**The pod inspector.** Click any pod. It shows Status, Node, Controlled By, Image, IP in
the node's podCIDR, readiness and liveness probes, Restart Count and Last State, the
Service it is an endpoint of, its events and the owner chain, and dims every cable but
the ones it depends on. Below is a real **`kubectl exec`** terminal (`cluster.exec`). It
runs the base image's commands: `cat`, `env`, `printenv`, `rm`, `sh -c`, `sleep`,
`test`, `touch`. Every healthy image writes `/tmp/healthy` at start, and its liveness
probe is `exec: cat /tmp/healthy`. Run `rm /tmp/healthy` and the probe fails twice, the
kubelet restarts the container (exit 143, restarts +1), and the new container writes
the file again.

**Power.** The switch at the top of a node's rack cuts its power: its kubelet and every
container end at once and nobody is told. The rest is webernetes' own node controllers, translated from
kube-controller-manager and quickened. Each kubelet renews its Lease every second; 5s after
the last renewal the node goes NotReady, is tainted `unreachable`, and its pods stop being
endpoints. The pods tolerate that taint for 10s and are then evicted, and they stay Terminating
until the node is back or is tainted `out-of-service`. A real cluster takes 50s and 5 minutes. As
there, if every node goes quiet nothing is evicted: it is likelier that the control plane is cut off.

The rack units a pod is drawn in are the page's own layout; nothing in Kubernetes picks a
unit.

## Simulator settings

`src/sim.ts` uses the webernetes 0.6 `Cluster` options:

- `kubeletConfiguration.crashLoopBackOff.maxContainerRestartPeriodMs` = 20s, so a
  crashloop is watchable. Real clusters cap the backoff at 5 minutes.
- `kubeletConfiguration.syncOnAnnotationOnlyChanges` = false. Nothing here changes only
  a running pod's annotations in a way the kubelet must act on, so those syncs are
  skipped. The scheduler nudge still works: it targets pending pods, which have no
  kubelet yet.
- `seed`: add `?seed=N` to the URL for repeatable simulation randomness (pod names,
  scheduling ties).

webernetes' scheduler passes over cordoned and tainted nodes by itself. It has no node
lifecycle controller, so `sim.ts` sets the `not-ready` and `unreachable` taints along with
the Ready condition. A small gate on `createNamespacedPodBinding` (`installSchedulerGate`)
refuses Bindings from a scheduler that has been stopped but is still shutting down.

## Architecture

- `src/sim.ts` — the engine. It boots a 3-node webernetes cluster and mirrors pods,
  deployments, services, nodes, events and endpointslices through informers. It exposes
  every action: scale, set image, strategy, rollout restart, delete pod, bind, cordon,
  drain, node stop, traffic, `exec`.
- `src/images.ts` — the container images. `web:1.27` and `web:1.29` are healthy and
  call `api-svc` for every page (the east-west traffic). `web:1.28-rc` exits 1, so it
  crashloops. `go-api:2.4` is the api. `ingress-controller:1.0` is the ingress controller;
  `src/ingress.ts` has its host and path matching.
- `src/manifests.ts` — the Deployments, Services and manifest presets, with readiness
  (`httpGet /healthz`) and liveness (`exec cat /tmp/healthy`) probes. web and api also have a
  one-second `preStop` sleep, so that a pod being deleted serves until kube-proxy's rules change.
- `src/scenarios.ts` — the scenarios.
- `src/serverroom.ts` · `src/serverroom.css` — the room, cabling measured off the DOM,
  request animation, the pod inspector and terminal, the kubectl board and the status bar.
- `src/light.css` — the room's light, handed to ambientcss: the lamp and the paint by night
  and by day, the cabinet tones that follow from them, and the shape of keys, switches,
  unit fronts and screens (`amb-mat-shiny`). It is all worked out live; nothing is baked.
- `src/style.css` — tokens, type scale, chrome, readouts.
- `src/widgets.ts` — the ambientcss-based parts: keys, switches, lamps, meters.
