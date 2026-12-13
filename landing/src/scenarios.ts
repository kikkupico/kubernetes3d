import type { Sim } from "./sim";

export interface ScenarioStep {
	/** Shown on the readout while this step is the current one. */
	label: string;
	run: (sim: Sim) => unknown;
	/** How long to hold before the next step, so the effect actually plays out. */
	holdMs: number;
}

export interface Scenario {
	id: string;
	title: string;
	blurb: string;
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
		steps: [
			{ label: "kubectl delete -f stack.yaml", run: (sim) => sim.deletePreset("p3"), holdMs: 1800 },
			{
				label: "kubectl apply -f stack.yaml",
				run: (sim) => {
					sim.selectPreset("p3");
					return sim.applyPreset("p3");
				},
				holdMs: 5200,
			},
			{ label: "client: 2 req/s to NodePort 31000", run: (sim) => sim.setRps(2), holdMs: 1600 },
		],
		restore: ensureStack,
	},
	{
		id: "scaleout",
		title: "scale out",
		blurb: "web 3 → 8 replicas and back: new pods are scheduled, start, and join the EndpointSlice",
		steps: [
			{ label: "checking the stack is up", run: ensureStack, holdMs: 1200 },
			{ label: "kubectl scale deployment/web --replicas=8", run: (sim) => sim.setReplicas("web", 8), holdMs: 6000 },
			{ label: "kubectl scale deployment/web --replicas=3", run: (sim) => sim.setReplicas("web", 3), holdMs: 3200 },
		],
		restore: (sim) => sim.setReplicas("web", 3),
	},
	{
		id: "goodrollout",
		title: "good rollout",
		blurb: "web:1.27 → web:1.29: one pod at a time, never fewer than 2 ready",
		steps: [
			{ label: "checking the stack is up", run: ensureStack, holdMs: 1200 },
			{ label: "kubectl set image deployment/web web=web:1.29", run: (sim) => sim.setWebImage("web:1.29"), holdMs: 9000 },
			{ label: "kubectl set image deployment/web web=web:1.27", run: (sim) => sim.setWebImage("web:1.27"), holdMs: 6000 },
		],
		restore: (sim) => sim.setWebImage("web:1.27"),
	},
	{
		id: "badrollout",
		title: "bad rollout",
		blurb: "web:1.28-rc exits on start: CrashLoopBackOff, maxUnavailable keeps 1.27 serving, then rollout undo",
		steps: [
			{ label: "checking the stack is up", run: ensureStack, holdMs: 1200 },
			{ label: "kubectl set image deployment/web web=web:1.28-rc", run: (sim) => sim.setWebImage("web:1.28-rc"), holdMs: 8000 },
			{ label: "kubectl rollout undo deployment/web", run: (sim) => sim.setWebImage("web:1.27"), holdMs: 5000 },
		],
		restore: (sim) => sim.setWebImage("web:1.27"),
	},
	{
		id: "recreate",
		title: "Recreate vs RollingUpdate",
		blurb: "strategy Recreate deletes every web pod before any new one starts; RollingUpdate never does",
		steps: [
			{ label: "checking the stack is up", run: ensureStack, holdMs: 1200 },
			{ label: "kubectl patch: strategy.type=Recreate", run: (sim) => sim.setStrategy("web", "Recreate"), holdMs: 1200 },
			{ label: "kubectl set image deployment/web web=web:1.29 · watch the errors", run: (sim) => sim.setWebImage("web:1.29"), holdMs: 7000 },
			{ label: "kubectl patch: strategy.type=RollingUpdate", run: (sim) => sim.setStrategy("web", "RollingUpdate"), holdMs: 1200 },
			{ label: "kubectl set image deployment/web web=web:1.27 · no gap this time", run: (sim) => sim.setWebImage("web:1.27"), holdMs: 7000 },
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
		steps: [
			{ label: "checking the stack is up", run: ensureStack, holdMs: 1200 },
			{
				label: "kubectl exec <api pod> -- rm /tmp/healthy",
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
		steps: [
			{ label: "checking the stack is up", run: ensureStack, holdMs: 1200 },
			{
				label: "a node loses power · nobody is told",
				run: (sim) => {
					const n = [...sim.nodes.keys()].sort().find((name) => sim.isPowered(name));
					if (n) return sim.setNodePower(n, false);
				},
				holdMs: 6500,
			},
			{ label: "NotReady · its pods leave the EndpointSlices", run: () => undefined, holdMs: 10000 },
			{ label: "its pods are evicted · replacements start elsewhere", run: () => undefined, holdMs: 7000 },
			{
				label: "power back · its kubelet reports in",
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
		steps: [
			{ label: "checking the stack is up", run: ensureStack, holdMs: 1200 },
			{ label: "client → 8 req/s", run: (sim) => sim.setRps(8), holdMs: 1600 },
			{ label: "burst ×25", run: (sim) => sim.burst(25), holdMs: 3800 },
			{ label: "client → 2 req/s · settling", run: (sim) => sim.setRps(2), holdMs: 1600 },
		],
		restore: (sim) => sim.setRps(2),
	},
];
