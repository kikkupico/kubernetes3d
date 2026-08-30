# cluster rack

Kubernetes as a rack of studio gear. A skeuomorphic, Braun-disciplined interface over
[webernetes](https://github.com/ngrok/webernetes) — a real Kubernetes simulator running
entirely in the browser (pods, ReplicaSets, Deployments, Services, EndpointSlices,
events, probes, DNS, round-robin routing).

```bash
pnpm install
pnpm dev
```

Three pages:

| page | what it is |
| --- | --- |
| `/` | the server room — a rack is a node, a server is a pod, live (default) |
| `/rack.html` | the same cluster as the audio metaphor, live — the header's alternate |
| `/concepts.html` | the design studies, frozen on a fixed snapshot — not linked from the header |

Each live page's header carries an **about** modal explaining the whole project
(webernetes, ambientcss, the two metaphors); the server room's **?** button is separate
and explains just that room.

## The metaphor

- **The rack is the cluster.** One case, fixed width, unlimited vertical scroll. Every
  component is a full-width unit bolted into it.
- **An image is a tape; a pod is a deck playing one.** The registry up top holds the
  masters — a pull copies a tape, and the masters never leave. Each node is a unit of
  eight **pod slots**, and a slot's four keys are the four things you can do to a pod:
  `run`, `rst` (restart), `kill` (delete) and `ejc` (image gc).
- **A service is a mixer.** Its endpoints are numbered channel strips — `ch 1`–`ch 4`
  for web, `ch 5`–`ch 7` for api — each with a jack, a lamp and the pod on the other
  end of it. The traffic generator feeds `req in`.
- **Every wire is a network connection.** Ready pods are patched from their channel
  jack down to the slot they live in, and requests travel those leads as pulses of
  light. Unready pods hang unwired.
- **The two tiers really talk.** The web image calls `api-svc` by name for the data it
  serves, so an api channel lights whenever a web channel does — one request in at the
  front produces one pod-to-pod call inside. It is best effort: with no api deployed the
  front end degrades and still answers.
- **Flip the rack** for the back, which is the one place the metaphor is switched off:
  etcd raft heartbeat, kube-apiserver watches, kube-proxy's live nat table, per-node
  kubelet / containerd / CNI blocks with real pod CIDRs, spinning fans, a CSI storage
  unit and the mains strip ("the cloud provider"). Flip again for the **side
  elevation**: the panels off, each unit drawn as the mechanism it would have to
  contain, with the two vertical runs — signal and mains — dressed down the rear post.

## The rules the panel is held to

Braun's, applied literally. One graphite material. One radius. One legend size in one
grey. Colour reports **state**, never category — a channel number is a number, and the
lamp beside it carries what is happening. The accent is spent on three things only: the
primary key of a group, a running transport, and the leads.

## Things to try

| Control | k8s operation |
| --- | --- |
| `deployments` replicas knob | scale the ReplicaSet; watch slots fill and start running |
| `img → 1.28-rc` | rolling update to a broken image → CrashLoopBackOff, blocked rollout (maxUnavailable) |
| `img → 1.27` | roll back; the mixer re-cables itself |
| `roll` | rollout restart (template annotation bump) |
| slot `kill` | delete the pod; the ReplicaSet loads a fresh one into the slot |
| `api` replicas → 0 | the web tier's upstream disappears: it degrades instead of failing, the api channels unpatch, and the room's amber traffic stops |
| scheduler `auto` / `man` + `bind →` | schedule pending pods by hand |
| node power rocker | node failure: cordon + drain, panel dims, pods reschedule to live nodes |
| `cordon` / `drain` | mark unschedulable / evict pods |
| traffic knob (drag) | 0–20 req/s through the NodePort service, round-robin across ready endpoints |
| `burst ×25` | request burst; watch the 2xx/err counters and the latency bar |
| `freeze` / mains rocker (back) | pause the simulated world clock |
| kubectl `p1–p3` + `apply -f` / `delete -f` | apply/delete manifest presets (web stack, api stack, full stack) |

## The server room

`/` is the same simulator under the other metaphor the studies turned
up: **a rack is a node and a server is a pod**. It is barely a metaphor — Kubernetes
really does run on racks of servers — and the only liberty it takes is scale, which
promotes a pod from a process to a box you can put your hands on. Three rules do the
work:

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

**The crash cart.** Click any machine to park it there: pod, image, address inside the
rack's pod CIDR, the service it is patched into, restart count and that pod's own
events, plus the four dependencies as lines. The room dims every cable except the ones
that machine depends on, which is the fastest way to see what "unscheduled", "not
ready" or "cordoned" actually cost it.

Two things in the room are not really boxes, and both say so where they are drawn:
kube-proxy is a rule table on every machine rather than the panel it is given here, and
the zones are the room's own arrangement, since the simulator's nodes carry no topology
labels.

## Architecture

- `src/sim.ts` — the engine: boots a 3-node webernetes cluster, wires informers for
  pods/deployments/services/nodes/events/endpointslices, exposes actions (scale,
  rolling update, kill, cordon, drain, power, traffic). Includes a small scheduler
  gate: webernetes' scheduler ignores `unschedulable`, so pod bindings to blocked
  nodes are redirected/rejected at `createNamespacedPodBinding`.
- `src/images.ts` — container images the simulator runs: `web:1.27` (healthy, and it
  calls `api-svc` for the data it serves, which is where east-west traffic comes from),
  `web:1.28-rc` (exits 1 → crashloop), `go-api:2.4`.
- `src/manifests.ts` — Deployments/Services and the kubectl presets.
- `src/ui.ts` — renders the rack (front, back, side) from live cluster state, draws
  sagging leads between real jack positions, and animates request pulses along them
  from the cluster's network events.
- `src/style.css` — the material: graphite, one accent, lit readouts, DIN sockets and
  edge connectors. Also the tokens every other page is built from.
- `src/serverroom.ts` · `src/serverroom.css` — the server room: the same cluster as a
  row of racks, wired to the same simulator. Its own file and its own material, kept
  apart from the study it grew out of.
- `src/widgets.ts` — the Braun parts: keys, knobs, switches, lamps, meters.
- `src/schematic.ts` — the vocabulary for anything behind a plate: substrate, traces,
  chips, pads, silkscreen.
- `concepts.html` + `src/concepts.ts` / `src/norack.ts` / `src/panels.ts` /
  `src/serverracks.ts` — the design studies. Frozen on purpose, on a fixed snapshot
  (`src/snapshot.ts`): they are a record of the options, so they do not follow the app.

Design lineage: four hardware directions → Eurorack hybrid → vertical rack → Braun
charcoal skin. The retro-computer studies (tape micro, machine room, front panel,
control desk, server racks) are on the concepts page; the server room is the one of
them that has been built.
