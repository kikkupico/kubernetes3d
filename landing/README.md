# cluster rack

Kubernetes as a tape-driven computer. A skeuomorphic, Braun-disciplined interface over
[webernetes](https://github.com/ngrok/webernetes) — a real Kubernetes simulator running
entirely in the browser (pods, ReplicaSets, Deployments, Services, EndpointSlices,
events, probes, DNS, round-robin routing).

```bash
pnpm install
pnpm dev
```

## The metaphor

- **The machine is the cluster.** One case, fixed width, unlimited vertical scroll.
  Every component is a full-width unit bolted into it.
- **An image is a tape; a pod is a tape playing.** The tape library up top is the
  registry — a load copies a tape, and the masters never leave. Each node is an
  **expansion unit** of eight **datasette bays**, and a bay's four keys are the four
  things you can do to a pod: `play` (the kubelet holds it down while the container
  runs), `rew` (rewind and play again — a restart), `stop` (stop the transport; the
  tape stays seated — a delete), `ejct` (image gc). The three digits beside them were
  always a tape counter.
- **A service is a serial bus.** Its endpoints are numbered devices — `dev 8`–`dev 11`
  for web, `dev 12`–`dev 14` for api — sitting on one rail rather than in seven boxes.
  The scheduler is the **loader**: which unit the next tape goes into. The traffic
  generator is the **user port**, and load is turned up on a **paddle**.
- **Every wire is a network connection.** Ready pods are cabled from their device
  socket on the bus down to the bay they live in — orange for web, steel for api —
  and requests travel those leads as pulses of light. Unready pods hang unwired.
- **The plates come off.** Two captive screws on a bay: undo them and the plate
  lifts away in place, the bay widens to make room, and behind it is the pod —
  the sandbox holding the network namespace, the container and its rootfs
  layers, the cgroup clamped around it, volumes mounted in from outside, the
  veth that gives it an address, and the readiness probe wired to the backoff
  timer. One bay at a time, so the rack never turns into a workshop bench. The
  services unit pulls forward on its runners instead, and folds its board out
  above as a plan: kube-proxy's nat table drawn as the crossbar it is, with a
  contact at every service × endpoint crossing, closed only where the endpoint
  is ready.
- **Flip the machine** for the back, which is the one place the metaphor is switched
  off: etcd raft heartbeat, kube-apiserver watches, kube-proxy's live nat table,
  per-node kubelet / containerd / CNI blocks with real pod CIDRs, cassette ports,
  spinning fans, a CSI storage unit, and the mains strip ("the cloud provider").
  Front says tape and bay because that is what operating it feels like; round the
  back everything has its real name.

## The rules the panel is held to

Braun's, applied literally. One graphite material. One radius. One legend size in one
grey. Colour reports **state**, never category — a device number is a number, and the
lamp beside it carries what is happening. The accent is spent on three things only:
the `play` key of a running bay, the primary key of a group, and the leads. The single
element allowed a colour of its own is the screen, because it is the only part of the
machine that emits light — and what it emits is amber.

## Things to try

| Control | k8s operation |
| --- | --- |
| `deployments` replicas knob | scale the ReplicaSet; watch bays load and start playing |
| `img → 1.28-rc` | rolling update to a broken image → CrashLoopBackOff, blocked rollout (maxUnavailable) |
| `img → 1.27` | roll back; the bus re-cables itself |
| `roll` | rollout restart (template annotation bump) |
| bay `stop` | delete the pod; the ReplicaSet loads a fresh tape into the bay |
| node power rocker | node failure: cordon + drain, panel dims, pods reschedule to live nodes |
| `cordon` / `drain` | mark unschedulable / evict pods |
| paddle (drag) | 0–20 req/s through the NodePort service, round-robin across ready endpoints |
| `load ×25` | request burst; watch the 2xx/err counters and the raster bar |
| `freeze` / mains rocker (back) | pause the simulated world clock |
| kubectl `p1–p3` + `apply -f` / `delete -f` | apply/delete manifest presets (web stack, api stack, full stack) |

## Architecture

- `src/sim.ts` — the engine: boots a 3-node webernetes cluster, wires informers for
  pods/deployments/services/nodes/events/endpointslices, exposes actions (scale,
  rolling update, kill, cordon, drain, power, traffic). Includes a small scheduler
  gate: webernetes' scheduler ignores `unschedulable`, so pod bindings to blocked
  nodes are redirected/rejected at `createNamespacedPodBinding`.
- `src/images.ts` — container images the simulator runs: `web:1.27` (healthy),
  `web:1.28-rc` (exits 1 → crashloop), `go-api:2.4`.
- `src/manifests.ts` — Deployments/Services and the kubectl presets.
- `src/ui.ts` — renders the machine (front + back) from live cluster state, draws
  sagging leads between real socket positions, and animates request pulses along them
  from the cluster's network events.
- `src/widgets.ts` — the Braun parts: keys, knobs, switches, lamps, meters.
- `src/style.css` — the material: graphite, one accent, the blue screen, DIN sockets
  and edge connectors.
- `concepts.html` + `src/concepts.ts` / `src/norack.ts` — the design studies the
  current direction was chosen from. Frozen on purpose: they are a record of the
  options, so they do not follow the app.
- `src/schematic.ts` — the vocabulary for anything behind a plate: substrate,
  traces, chips, pads, silkscreen. Shared by the app and the studies.
- `src/panels.ts` — the studies the two built gestures were chosen from. The
  third (x-ray, the control plane board) is drawn but deliberately not built:
  it shows no mechanism, and the control plane has none to show.
- `src/serverracks.ts` — a separate metaphor, unbuilt: a rack is a node and a
  server is a pod. Every server is already racked, so scheduling is pressing a
  power button, and every cable is a drawn dependency — link to the switch, lead
  to the array, uplink to the control plane, power to the PDU. Five concepts:
  the floor in plan, the row in elevation, one rack close up, the boot sequence,
  and one server with its lid off.

Design lineage: four hardware directions → Eurorack hybrid → vertical rack → Braun
charcoal skin → a tape-driven computer (the audio metaphor dropped, the layout kept).
