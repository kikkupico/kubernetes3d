import type { Sim } from "./sim";

export interface ScenarioStep {
	/** Shown on the readout while this step is the current one. */
	label: string;
	run: (sim: Sim) => unknown;
	/** How long to hold before the next step, so the effect actually plays out. */
	holdMs: number;
	/** What to look at in the room while this step plays out, and why it happens. */
	watch?: string;
}

export interface Scenario {
	id: string;
	title: string;
	blurb: string;
	/** Said once it has played out: the one idea to take away. */
	summary: string;
	steps: ScenarioStep[];
	/**
	 * Called if this scenario is stopped or interrupted partway through, so its
	 * effects (a stopped node, a broken image, a scaled-up deployment) do not
	 * linger as hidden state in whatever the user does next.
	 */
	restore?: (sim: Sim) => unknown;
}

/**
 * Bring the full stack up if it isn't already — every scenario needs somewhere
 * to run, and a client to notice what happens.
 */
async function ensureStack(sim: Sim): Promise<void> {
	const up =
		sim.deployments.has("web") && sim.deployments.has("api") && sim.services.has("web-svc") && sim.services.has("api-svc");
	if (up) return;
	sim.selectPreset("p3");
	await sim.applyPreset("p3");
	await Promise.all([sim.waitForEndpoints("web-svc"), sim.waitForEndpoints("api-svc")]);
	if (sim.rps === 0) sim.setRps(2);
}

/** The first ready pod of a deployment, by name, so a step can aim at one pod. */
function firstReady(sim: Sim, app: string): string | undefined {
	return [...sim.pods.values()]
		.filter((p) => p.metadata?.name?.startsWith(`${app}-`) && sim.podUiState(p) === "ready")
		.map((p) => p.metadata!.name!)
		.sort()[0];
}

export const scenarios: Scenario[] = [
	{
		id: "coldstart",
		title: "cold start",
		blurb: "empty cluster to full stack: scheduling, image pulls, first readiness",
		summary: "Nobody started a pod by hand: you declared Deployments, and controller-manager, kube-scheduler and the kubelets each did one part.",
		steps: [
			{
				label: "kubectl delete -f stack.yaml",
				watch: "the Deployments go, and with them their ReplicaSets and pods; the Services and their EndpointSlices go too",
				run: (sim) => sim.deletePreset("p3"),
				holdMs: 1800,
			},
			{
				label: "kubectl apply -f stack.yaml",
				watch: "controller-manager turns each Deployment into a ReplicaSet and pods; each pod is Pending until kube-scheduler binds it to a node, then that node's kubelet pulls the image and starts it",
				run: (sim) => {
					sim.selectPreset("p3");
					return sim.applyPreset("p3");
				},
				holdMs: 5200,
			},
			{
				label: "client: 2 req/s to NodePort 31000",
				watch: "requests arrive at a node's NodePort; kube-proxy's rules send each one to a ready endpoint of web-svc",
				run: (sim) => sim.setRps(2),
				holdMs: 1600,
			},
		],
		restore: ensureStack,
	},
	{
		id: "scaleout",
		title: "scale out",
		blurb: "web 3 → 8 replicas and back: new pods are scheduled, start, and join the EndpointSlice",
		summary: "Scaling changes one number in the spec; the ReplicaSet controller makes the pods match it.",
		steps: [
			{ label: "checking the stack is up", run: ensureStack, holdMs: 1200 },
			{
				label: "kubectl scale deployment/web --replicas=8",
				watch: "the ReplicaSet controller creates 5 pods, kube-scheduler spreads them over the nodes, and each becomes a ready endpoint of web-svc once its readiness probe passes",
				run: (sim) => sim.setReplicas("web", 8),
				holdMs: 6000,
			},
			{
				label: "kubectl scale deployment/web --replicas=3",
				watch: "the ReplicaSet controller deletes 5 pods; Terminating pods leave the EndpointSlice, so new requests go to the pods that stay",
				run: (sim) => sim.setReplicas("web", 3),
				holdMs: 3200,
			},
		],
		restore: (sim) => sim.setReplicas("web", 3),
	},
	{
		id: "goodrollout",
		title: "good rollout",
		blurb: "web:1.27 → web:1.29: one pod at a time, never fewer than 2 ready",
		summary: "A rollout is two ReplicaSets trading pods a few at a time, so the Service always has ready endpoints.",
		steps: [
			{ label: "checking the stack is up", run: ensureStack, holdMs: 1200 },
			{
				label: "kubectl set image deployment/web web=web:1.29",
				watch: "a new ReplicaSet scales up while the old one scales down (maxSurge 1, maxUnavailable 1): at least 2 pods stay ready, so 2xx stays near 100%",
				run: (sim) => sim.setWebImage("web:1.29"),
				holdMs: 9000,
			},
			{
				label: "kubectl set image deployment/web web=web:1.27",
				watch: "a rollback is just another rollout: the old ReplicaSet scales back up and the new one down",
				run: (sim) => sim.setWebImage("web:1.27"),
				holdMs: 6000,
			},
		],
		restore: (sim) => sim.setWebImage("web:1.27"),
	},
	{
		id: "badrollout",
		title: "bad rollout",
		blurb: "web:1.28-rc exits on start: CrashLoopBackOff, maxUnavailable keeps 1.27 serving, then rollout undo",
		summary: "maxUnavailable limits how many old pods a rollout may take down, so a broken release stalls instead of taking the app down.",
		steps: [
			{ label: "checking the stack is up", run: ensureStack, holdMs: 1200 },
			{
				label: "kubectl set image deployment/web web=web:1.28-rc",
				watch: "the new pods exit on start and go into CrashLoopBackOff; they never become ready, so the rollout stalls and the remaining 1.27 pods keep serving",
				run: (sim) => sim.setWebImage("web:1.28-rc"),
				holdMs: 8000,
			},
			{
				label: "kubectl rollout undo deployment/web",
				watch: "the previous ReplicaSet scales back up and the crashing pods are deleted",
				run: (sim) => sim.setWebImage("web:1.27"),
				holdMs: 5000,
			},
		],
		restore: (sim) => sim.setWebImage("web:1.27"),
	},
	{
		id: "recreate",
		title: "Recreate vs RollingUpdate",
		blurb: "strategy Recreate deletes every web pod before any new one starts; RollingUpdate never does",
		summary: "Recreate never runs two versions at once, at the cost of downtime; RollingUpdate keeps serving but runs both for a while.",
		steps: [
			{ label: "checking the stack is up", run: ensureStack, holdMs: 1200 },
			{
				label: "kubectl patch: strategy.type=Recreate",
				watch: "Recreate means: delete every old pod first, then create the new ones",
				run: (sim) => sim.setStrategy("web", "Recreate"),
				holdMs: 1200,
			},
			{
				label: "kubectl set image deployment/web web=web:1.29",
				watch: "every web pod is deleted at once: web-svc has no ready endpoints, and requests fail until the new pods are ready",
				run: (sim) => sim.setWebImage("web:1.29"),
				holdMs: 7000,
			},
			{
				label: "kubectl patch: strategy.type=RollingUpdate",
				watch: "back to RollingUpdate: maxSurge 1, maxUnavailable 1",
				run: (sim) => sim.setStrategy("web", "RollingUpdate"),
				holdMs: 1200,
			},
			{
				label: "kubectl set image deployment/web web=web:1.27",
				watch: "pods are replaced a few at a time, so web-svc always has ready endpoints: no failed requests this time",
				run: (sim) => sim.setWebImage("web:1.27"),
				holdMs: 7000,
			},
		],
		restore: async (sim) => {
			await sim.setStrategy("web", "RollingUpdate");
			await sim.setWebImage("web:1.27");
		},
	},
	{
		id: "liveness",
		title: "liveness probe failure",
		blurb: "kubectl exec rm /tmp/healthy: the probe fails and the kubelet restarts it in place",
		summary: "A liveness probe restarts a container in place. It doesn't move or replace the pod.",
		steps: [
			{ label: "checking the stack is up", run: ensureStack, holdMs: 1200 },
			{
				label: "kubectl exec <api pod> -- rm /tmp/healthy",
				watch: "the liveness probe (cat /tmp/healthy, every 2s) fails twice; the kubelet kills the container and starts it again in the same pod: same name, same node, RESTARTS +1",
				run: (sim) => {
					const pod = firstReady(sim, "api");
					if (pod) return sim.breakLiveness(pod);
				},
				holdMs: 9000,
			},
		],
	},
	{
		id: "nodefail",
		title: "node failure",
		blurb: "a node loses power: requests to its pods fail until the cluster notices, then new pods are made on other nodes",
		summary: "Kubernetes notices a dead node only after a timeout; until then, traffic sent to its pods is lost.",
		steps: [
			{ label: "checking the stack is up", run: ensureStack, holdMs: 1200 },
			{
				label: "a node loses power · nobody is told",
				watch: "the node's pods are gone, but nothing has reported it: they are still in the EndpointSlices, so requests sent to them fail",
				run: (sim) => {
					const n = [...sim.nodes.keys()].sort().find((name) => sim.isPowered(name));
					if (n) return sim.setNodePower(n, false);
				},
				holdMs: 6500,
			},
			{
				label: "NotReady · its pods leave the EndpointSlices",
				watch: "its kubelet's heartbeats have stopped: the node controller marks the node NotReady and its pods not ready, and Services stop sending them traffic",
				run: () => undefined,
				holdMs: 10000,
			},
			{
				label: "its pods are evicted · replacements start elsewhere",
				watch: "the node controller evicts its pods; their ReplicaSets create replacements, and kube-scheduler puts them on the nodes that are still up",
				run: () => undefined,
				holdMs: 7000,
			},
			{
				label: "power back · its kubelet reports in",
				watch: "the node is Ready again, but pods don't move back to it by themselves: it stays emptier until something new is scheduled",
				run: (sim) => {
					const n = [...sim.nodes.keys()].sort().find((name) => !sim.isPowered(name));
					if (n) return sim.setNodePower(n, true);
				},
				holdMs: 3500,
			},
		],
		restore: (sim) =>
			Promise.all([...sim.nodes.keys()].filter((n) => !sim.isPowered(n)).map((n) => sim.setNodePower(n, true))),
	},
	{
		id: "trafficburst",
		title: "load spike",
		blurb: "client up to 8 req/s, a burst of 25, then back down: watch latency and the 2xx rate",
		summary: "More traffic doesn't add pods. Scaling is a change to replicas, by you or by an autoscaler.",
		steps: [
			{ label: "checking the stack is up", run: ensureStack, holdMs: 1200 },
			{
				label: "client → 8 req/s",
				watch: "8 requests a second, spread over web's ready endpoints: watch req/s, latency and 2xx on the wall display",
				run: (sim) => sim.setRps(8),
				holdMs: 1600,
			},
			{
				label: "burst ×25",
				watch: "25 requests at once on the same pods. Nothing scales by itself: there is no HorizontalPodAutoscaler here",
				run: (sim) => sim.burst(25),
				holdMs: 3800,
			},
			{
				label: "client → 2 req/s · settling",
				watch: "back to 2 requests a second",
				run: (sim) => sim.setRps(2),
				holdMs: 1600,
			},
		],
		restore: (sim) => sim.setRps(2),
	},
];
