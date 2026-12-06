# kubernetes3d · the server room

A live Kubernetes cluster drawn as the room it would run in. It is a skeuomorphic,
Braun-disciplined interface over [webernetes](https://github.com/ngrok/webernetes), a real
Kubernetes simulator running entirely in the browser (pods, ReplicaSets, Deployments,
Services, EndpointSlices, events, readiness and liveness probes, DNS, round-robin
routing). It is lit with [ambientcss](https://github.com/kikkupico/ambientcss).

```bash
pnpm install
pnpm dev
```

One page, `/`. Its header has **how to read the room** (the room's own legend and cable
key) and **about** (the project). Both modals, and the crash cart, float over the room
on ambientcss's frosted `.amb-mat-glass`.

## The layout

- **Status bar.** Racks schedulable, pods running, crashlooping, req/s, success rate over
  the last 10s, and average latency. Then the boot requests (pods with no machine yet),
  and three switches: **scheduler** auto/man, **packets** on/off, **clock** run/stop.
- **The whiteboard** on the left wall is not part of the cluster. It is where the
  cluster's state is read and written:
  - the **runbook** of scenarios;
  - **work orders** (`kubectl apply -f` / `delete -f` presets);
  - **deployments**: replicas, the web image (`1.27` healthy, `1.28-rc` crashes on
    start, `1.29` healthy), the rollout strategy (rolling or recreate), live rollout
    status, and `kubectl rollout restart`;
  - **load**: req/s, burst ×25, latency, counters;
  - a screen that flips between `get pods` and `get events`.
- **The room**: the demarc, the network rack, the control plane, one rack per node,
  and the storage array.
- **The jump strip** above the room has one button per rack. The rack nearest the
  middle of the view is lit, and a rack with crashlooping pods shows a count.

On screens up to 900px wide (phones, small tablets) the room and the whiteboard become
two views behind a bottom tab bar. The racks scroll one at a time and snap into place.
The status bar folds into a swipeable row of vitals. While a runbook entry plays, the
status bar shows its step and a stop button, and starting one switches to the room so
you can watch it. Modals become bottom sheets. Phones held sideways get a one-row
status bar.

## The runbook

Each entry is a list of steps that call the same `Sim` methods the whiteboard's own
controls call. Starting one stops whatever was running, and stopping one partway runs
its `restore()`, so a dark rack or a broken image never lingers.

| scenario | what it shows |
| --- | --- |
| cold start | empty cluster → full stack: scheduling, image reads, first readiness |
| scale out | web 3 → 8 → 3; idle machines boot and join the service |
| good rollout | web 1.27 → 1.29 one machine at a time, and back |
| bad rollout | web → 1.28-rc crashloops; maxUnavailable keeps 1.27 serving; rollback |
| recreate vs rolling | the same image change under Recreate (errors) then RollingUpdate (none) |
| liveness failure | `kubectl exec <api pod> -- rm /tmp/healthy`, then the kubelet restarts it |
| node failure | a rack loses mains, its pods reschedule, then it comes back |
| traffic burst | req/s up, a burst of 25, back down |

## The room

- **Every server is already racked.** Capacity is hardware, bolted in and powered down,
  so scheduling is pressing a power button and an unscheduled pod is a boot request
  with no machine against its name. The buttons on the bezels are wired: press one on a
  running machine and the pod is deleted; hand the scheduler over to `man`, ask for a
  replica, and press one on an idle machine to bind the boot request to that rack.
- **Every cable is a dependency, and it is drawn** from the real port to the real
  socket. Leads that stay in a rack are dressed through its vertical manager; leads that
  leave run on the overhead ladder, one tier per fabric.
- **Everything done to a packet is done by a box you can point at**, and every box
  reports live state:

In the network rack, once for the cluster:

| appliance | what it is | what it shows |
| --- | --- | --- |
| `rtr-0` | edge router | the published NodePort, and the machine it forwards to |
| `fw-0` | firewall | NetworkPolicy: there are none, so default allow, and it says so |
| `sw-core` | l3 fabric | one route per rack, at the node's real pod CIDR |
| service board | endpointslices | a VIP port and a jumper to every ready endpoint |
| `ns-0` | coredns | the records for the services that exist |
| `sw-mgmt` | management net | both node agents ↔ apiserver, deliberately off the data path |
| the array | nas + shelf | image reads across the fabric; an idle volume pool |

And in **every rack**, because a rack is a node and there is one of each on every
node:

| unit | what it is | what it shows |
| --- | --- | --- |
| `tor · cni0` | the pod bridge | every pod on this node lands here and takes an address; how much of the /24 is out |
| `kube-proxy` | the rule table | services and targets programmed *on this machine*, and the NodePort it opens |
| `kubelet` | the node agent | pods, probes, sync, cordon — and the box the management cable is really plugged into |

kube-proxy's lead to the bridge is drawn **dashed**: it programs the thing that
forwards, it does not forward. The service board in the network rack is what the
control plane says is ready; the copy that actually moves a packet is the kube-proxy
in the rack, which is why the board has no leads out of it.

Requests are followed as light through every hop they really take — demarc, router,
firewall, fabric, top-of-rack, machine, and back — and a pod in a different rack from
the one traffic entered gets the extra fabric hop drawn, because it is a real one.

**East-west traffic.** The web tier calls the api tier for every page it serves, by
name, through `api-svc` — so the room carries pod-to-pod traffic as well, in amber.
It never goes near the router or the firewall, because east-west traffic does not: it
leaves the calling machine, hits that rack's bridge, and crosses the fabric only if the
api pod that answers is in another rack. Two pods on the same node never leave the
bridge at all, which is the cheapest hop in Kubernetes and looks it. The rule that chose
the endpoint is programmed on the *calling* pod's machine, so that rack's kube-proxy
lamp is what flashes. The call is best effort: with no api deployed, the front end
degrades and still answers — scale `api` to zero and watch the amber stop while the
white keeps flowing.

**The crash cart.** Click any machine to park it there. The screen shows the pod, image,
address inside the rack's pod CIDR, readiness and liveness, restarts and last exit, the
service it is patched into, and that pod's own events. The room dims every cable except
the ones that machine depends on. Below the screen is a real **`kubectl exec`** terminal
into the pod's container (`cluster.exec`). It runs the base image's commands: `cat`,
`env`, `printenv`, `rm`, `sh -c`, `sleep`, `test`, `touch`. Every healthy image writes
`/tmp/healthy` at start, and its liveness probe is `exec: cat /tmp/healthy`. Run
`rm /tmp/healthy` and the probe fails twice, the kubelet restarts the container
(exit 143, restarts +1), and the new container writes the file again.

Two things in the room are not really boxes, and both say so where they are drawn:
kube-proxy is a rule table on every machine rather than the panel it is given here, and
the zones are the room's own arrangement, since the simulator's nodes carry no topology
labels.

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

webernetes' scheduler ignores `node.spec.unschedulable`, so cordon and power-off are
enforced by a small gate on `createNamespacedPodBinding` (`installSchedulerGate`).

## Architecture

- `src/sim.ts` — the engine. It boots a 3-node webernetes cluster and mirrors pods,
  deployments, services, nodes, events and endpointslices through informers. It exposes
  every action: scale, set image, strategy, rollout restart, delete pod, bind, cordon,
  drain, power, traffic, `exec`.
- `src/images.ts` — the container images. `web:1.27` and `web:1.29` are healthy and
  call `api-svc` for every page (the east-west traffic). `web:1.28-rc` exits 1, so it
  crashloops. `go-api:2.4` is the api.
- `src/manifests.ts` — the Deployments, Services and work-order presets, with readiness
  (`httpGet /healthz`) and liveness (`exec cat /tmp/healthy`) probes.
- `src/scenarios.ts` — the runbook.
- `src/serverroom.ts` · `src/serverroom.css` — the room, cabling measured off the DOM,
  packet animation, the crash cart and terminal, the whiteboard and the status bar.
- `src/style.css` — the material: tokens, type scale, chrome, readouts, keys. The
  graphite is an ambientcss 3 `--amb-albedo`, so every key and well is lit from it.
- `src/widgets.ts` — the ambientcss-based parts: keys, switches, lamps, meters.
