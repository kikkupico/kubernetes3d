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
	/** Called if this scenario is stopped or interrupted partway through, so its effects don't linger into whatever runs next. */
	restore?: (sim: Sim) => unknown;
}

/** Bring the full stack up if it isn't already — every scenario needs somewhere to run. */
function ensureStack(sim: Sim): unknown {
	if (sim.deployments.has("web") && sim.deployments.has("api")) return;
	sim.selectPreset("p3");
	return sim.applyPreset("p3");
}

export const scenarios: Scenario[] = [
	{
		id: "coldstart",
		title: "cold start",
		blurb: "empty cluster to full stack — scheduling, image pulls, first readiness",
		steps: [
			{ label: "delete -f — clearing the cluster", run: (sim) => sim.deletePreset("p3"), holdMs: 1400 },
			{
				label: "apply -f stack.yaml",
				run: (sim) => {
					sim.selectPreset("p3");
					return sim.applyPreset("p3");
				},
				holdMs: 5200,
			},
			{ label: "req/s → 2 — traffic starts flowing", run: (sim) => sim.setRps(2), holdMs: 1600 },
		],
		restore: ensureStack,
	},
	{
		id: "scaleout",
		title: "scale out",
		blurb: "web deployment 3 → 8 replicas and back — more pods join the same service",
		steps: [
			{ label: "checking the stack is up", run: ensureStack, holdMs: 1600 },
			{ label: "scaling web to 8 replicas", run: (sim) => sim.setReplicas("web", 8), holdMs: 5500 },
			{ label: "scaling web back to 3", run: (sim) => sim.setReplicas("web", 3), holdMs: 3200 },
		],
		restore: (sim) => sim.setReplicas("web", 3),
	},
	{
		id: "badrollout",
		title: "bad rollout",
		blurb: "web ships 1.28-rc — it crashloops, rollingUpdate keeps 1.27 serving, then rolls back",
		steps: [
			{ label: "checking the stack is up", run: ensureStack, holdMs: 1600 },
			{ label: "kubectl set image web=web:1.28-rc", run: (sim) => sim.setWebImage("web:1.28-rc"), holdMs: 7000 },
			{ label: "rolling back to web:1.27", run: (sim) => sim.setWebImage("web:1.27"), holdMs: 4200 },
		],
		restore: (sim) => sim.setWebImage("web:1.27"),
	},
	{
		id: "nodefail",
		title: "node failure",
		blurb: "a node goes dark — its pods reschedule elsewhere, the cluster keeps serving",
		steps: [
			{ label: "checking the stack is up", run: ensureStack, holdMs: 1600 },
			{
				label: "powering off a node",
				run: (sim) => {
					const n = [...sim.nodes.keys()].sort().find((name) => sim.isPowered(name));
					if (n) return sim.setNodePower(n, false);
				},
				holdMs: 5500,
			},
			{
				label: "powering the node back on",
				run: (sim) => {
					const n = [...sim.nodes.keys()].sort().find((name) => !sim.isPowered(name));
					if (n) return sim.setNodePower(n, true);
				},
				holdMs: 3500,
			},
		],
		restore: (sim) => Promise.all([...sim.nodes.keys()].filter((n) => !sim.isPowered(n)).map((n) => sim.setNodePower(n, true))),
	},
	{
		id: "trafficburst",
		title: "traffic burst",
		blurb: "a sudden spike in req/s hits the services mixer",
		steps: [
			{ label: "checking the stack is up", run: ensureStack, holdMs: 1600 },
			{ label: "req/s → 8", run: (sim) => sim.setRps(8), holdMs: 1600 },
			{ label: "burst ×25", run: (sim) => sim.burst(25), holdMs: 3800 },
			{ label: "req/s → 2 — settling", run: (sim) => sim.setRps(2), holdMs: 1600 },
		],
		restore: (sim) => sim.setRps(2),
	},
];
