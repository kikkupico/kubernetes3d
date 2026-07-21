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
- **Flip the rack** (button, instant) for the internals view: etcd raft heartbeat,
  kube-apiserver watch jacks, kube-proxy's live nat table, per-node kubelet /
  containerd / CNI blocks with real pod CIDRs, spinning fans, a CSI storage unit with
  disk platters, and an infrastructure power strip ("the cloud provider"). Thin light
  cables are watch connections; black cords are node power.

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

## Architecture

- `src/sim.ts` — the engine: boots a 3-node webernetes cluster, wires informers for
  pods/deployments/services/nodes/events/endpointslices, exposes actions (scale,
  rolling update, kill, cordon, drain, power, traffic). Includes a small scheduler
  gate: webernetes' scheduler ignores `unschedulable`, so pod bindings to blocked
  nodes are redirected/rejected at `createNamespacedPodBinding`.
- `src/images.ts` — container images the simulator runs: `web:1.27` (healthy),
  `web:1.28-rc` (exits 1 → crashloop), `go-api:2.4`.
- `src/manifests.ts` — Deployments/Services and the kubectl presets.
- `src/ui.ts` — renders the rack (front + back) from live cluster state, draws
  sagging patch cables between real jack positions, and animates request pulses
  along them from the cluster's network events.
- `src/style.css` — the TE skin: warm grey plastic, one loud orange, dot-matrix LCDs.

Design lineage (prototypes as Claude artifacts): four hardware directions →
Playfield×Eurorack hybrid → Reason vertical rack → TE skin with front/back views.
