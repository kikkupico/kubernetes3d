# cluster rack

Kubernetes as a modular synth rack. A skeuomorphic, Teenage-Engineering-styled,
Propellerhead-Reason-structured interface over [webernetes](https://github.com/ngrok/webernetes) —
a real Kubernetes simulator running entirely in the browser (pods, ReplicaSets,
Deployments, Services, EndpointSlices, events, probes, DNS, round-robin routing).

```bash
pnpm install
pnpm dev
```

## The metaphor

- **The rack is the cluster.** Fixed width, unlimited vertical scroll, wooden-rail-free
  TE plastic. Every device is a full-width rack unit with thumbscrews.
- **Nodes are instruments.** Each node unit has a power rocker, kubelet heartbeat LED,
  cpu/mem meters, cordon/drain buttons, and six **integral pod channels** — pods are
  not plugged in from outside; the node fabricates them, and channels switch on and
  off as the scheduler works.
- **Every wire is a network connection.** Ready pods are patched into the services
  mixer (orange = web, blue = api); the traffic generator feeds `req in` with a green
  cable. Requests travel the cables as pulses of light. Unready pods hang unwired.
- **Three views**, on a segmented switch in the masthead — `front` (the interface),
  `back` (the patchbay), `cutaway` (the covers off).
- **Back** is the internals view: etcd raft heartbeat, kube-apiserver watch jacks,
  kube-proxy's live nat table, per-node kubelet / containerd / CNI blocks with real pod
  CIDRs, spinning fans, a CSI storage unit with disk platters, and an infrastructure
  power strip ("the cloud provider"). Thin light cables are watch connections; black
  cords are node power.
- **Cutaway** takes the covers off the two mechanisms nobody ever sees, and wires them
  into each other:
  - **The reconcile loop is a capstan servo.** A tape machine holds speed by comparing
    tach pulses against a reference and driving the error to zero — forever, whether or
    not anything asked it to. So does a controller. `spec.replicas` is the reference
    oscillator, ready pods are the tach, the centre-zero meter is the error (left =
    delete, right = create), `maxUnavailable`/`maxSurge` is the slew limit and the
    rate-limited workqueue is the damping, and the ReplicaSet is the drive amp. Servo
    lock = converged. Kill a pod on the front panel and watch the needle deflect.
  - **The scheduler is an auto-patch crossbar.** Rows are pods, columns are nodes,
    crosspoints are relays. Hard predicates mechanically lock out a whole column (a
    cordoned or powered-off node is hatched red and no score can rescue it); the
    survivors are ranked on faders (least-allocated + image locality); exactly one
    crosspoint closes, and closing it writes one field — `pod.spec.nodeName`.
  - **The cabling is the control loop.** Drive out → scheduler queue → node bind in →
    tach out → back to the comparator. Orange carries command, sage carries feedback,
    and the tach pulses stream up the loom while pods are running.

## Things to try

| Control | k8s operation |
| --- | --- |
| `deployments` − / + | scale the ReplicaSet; watch channels light up |
| `img → 1.28-rc` | rolling update to a broken image → CrashLoopBackOff, blocked rollout (maxUnavailable) |
| `img → 1.27` | roll back; the mixer re-cables itself |
| `roll` | rollout restart (template annotation bump) |
| pod channel `kill` | delete the pod; the ReplicaSet relights the channel with a fresh pod |
| node power rocker | node failure: cordon + drain, panel dims, pods reschedule to live nodes |
| `cordon` / `drain` | mark unschedulable / evict pods |
| traffic knob (drag) | 0–20 req/s through the NodePort service, round-robin across ready endpoints |
| `burst ×25` | request burst; watch 2xx/err counters and the latency bar |
| `freeze` / mains rocker (back) | pause the simulated world clock |
| kubectl `p1–p3` + `apply -f` / `delete -f` | apply/delete manifest presets (web stack, api stack, full stack) |
| scale, then `cutaway` | error deflects the servo needle, the flywheel rings amber, the drive amp fires pulses down the cable to the scheduler queue |
| cordon 2 nodes, then scale up | two crossbar columns lock out, `filters 1/3 passed`, and the head of the queue can only land in one place |
| cordon everything, then scale up | `filters 0/3 · no crosspoint available` — the pod stays Pending, the servo never reaches lock, and the error just sits there |

## Architecture

- `src/sim.ts` — the engine: boots a 3-node webernetes cluster, wires informers for
  pods/deployments/services/nodes/events/endpointslices, exposes actions (scale,
  rolling update, kill, cordon, drain, power, traffic). Includes a small scheduler
  gate: webernetes' scheduler ignores `unschedulable`, so pod bindings to blocked
  nodes are redirected/rejected at `createNamespacedPodBinding`.
- `src/images.ts` — container images the simulator runs: `web:1.27` (healthy),
  `web:1.28-rc` (exits 1 → crashloop), `go-api:2.4`.
- `src/manifests.ts` — Deployments/Services and the kubectl presets.
- `src/ui.ts` — renders the rack (front + back + cutaway) from live cluster state, draws
  sagging patch cables between real jack positions, and animates request pulses
  along them from the cluster's network events. The cutaway face adds no simulation of
  its own: the servo reads `spec.replicas` against live pod readiness, and the crossbar's
  predicates, scores and latched crosspoints all come from real node state and real
  bindings, so it can never disagree with the front panel.
- `src/style.css` — the TE skin: warm grey plastic, one loud orange, dot-matrix LCDs.

Design lineage (prototypes as Claude artifacts): four hardware directions →
Playfield×Eurorack hybrid → Reason vertical rack → TE skin with front/back views.
