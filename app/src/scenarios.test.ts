import { describe, expect, it, vi } from "vitest";
import { scenarioGroups, scenarios } from "./scenarios";
import type { Sim } from "./sim";

function createMockSim(): Sim {
	const pods = new Map<string, unknown>([
		["web-1", { metadata: { name: "web-1", labels: { app: "web" } } }],
		["api-1", { metadata: { name: "api-1", labels: { app: "api" } } }],
		["web-debug", { metadata: { name: "web-debug", labels: { app: "debug" } } }],
	]);
	const replicaSets = new Map<string, unknown>([
		[
			"web-rs-1",
			{
				metadata: { name: "web-rs-1", ownerReferences: [{ controller: true, name: "web" }] },
				spec: { replicas: 3 },
			},
		],
	]);
	const nodes = new Map<string, unknown>([
		["node-1", { metadata: { name: "node-1" } }],
		["node-2", { metadata: { name: "node-2" } }],
	]);
	const powered = new Map<string, boolean>([
		["node-1", true],
		["node-2", true],
	]);

	const sim = {
		deployments: new Map<string, unknown>(),
		services: new Map<string, unknown>(),
		pods,
		replicaSets,
		nodes,
		rps: 0,
		selectPreset: vi.fn(),
		applyPreset: vi.fn(async () => {
			sim.deployments.set("web", {});
			sim.deployments.set("api", {});
			sim.services.set("web-svc", {});
			sim.services.set("api-svc", {});
		}),
		deletePreset: vi.fn(async () => {
			sim.deployments.clear();
			sim.services.clear();
		}),
		waitForEndpoints: vi.fn(async () => {}),
		setRps: vi.fn((r: number) => {
			sim.rps = r;
		}),
		setReplicas: vi.fn(async () => {}),
		events: [],
		deleteDeployment: vi.fn(async () => {}),
		deleteService: vi.fn(async () => {}),
		deleteDaemonSet: vi.fn(async () => {}),
		deleteJob: vi.fn(async () => {}),
		jobs: new Map<string, unknown>(),
		restartDaemonSet: vi.fn(async () => {}),
		drainNode: vi.fn(async () => {}),
		stopDrain: vi.fn(() => {}),
		isDraining: vi.fn(() => false),
		refusedEvictions: vi.fn(() => new Map<string, string>()),
		deleteBudget: vi.fn(async () => {}),
		budgets: new Map<string, unknown>(),
		drainablePods: vi.fn(() => []),
		setOutOfService: vi.fn(async () => {}),
		isLost: vi.fn(() => false),
		scaleStatefulSet: vi.fn(async () => {}),
		setWebImage: vi.fn(async () => {}),
		setStrategy: vi.fn(async () => {}),
		exec: vi.fn(async () => ({ exitCode: 0, stdout: "", stderr: "" })),
		killPod: vi.fn(async () => {}),
		relabelPod: vi.fn(async () => {}),
		scaleReplicaSet: vi.fn(async () => {}),
		breakLiveness: vi.fn(async () => ({ exitCode: 0, stdout: "", stderr: "" })),
		addWebSidecar: vi.fn(async () => {}),
		routeWebToSidecar: vi.fn(async () => {}),
		removeWebSidecar: vi.fn(async () => {}),
		isPowered: vi.fn((n: string) => powered.get(n) !== false),
		setNodePower: vi.fn(async (n: string, on: boolean) => {
			powered.set(n, on);
		}),
		ingresses: new Map<string, unknown>(),
		load: vi.fn(async (during: () => Promise<unknown>) => {
			await during();
			return { ok: 1, failed: 0, refused: 0 };
		}),
		labelNode: vi.fn(async () => {}),
		taintNode: vi.fn(async () => {}),
		setCpuRequest: vi.fn(async () => {}),
		schedulingFailure: vi.fn(() => undefined),
		allocated: vi.fn(() => ({ requested: "0", allocatable: "4", percent: 0 })),
		rolloutRestart: vi.fn(async () => {}),
		webImage: () => "web:1.27",
		endpointSlices: new Map<string, unknown>(),
		setFront: vi.fn(),
		curl: vi.fn(async () => ({ stdout: "" })),
		claims: new Map<string, unknown>(),
		statefulSets: new Map<string, unknown>(),
		apply: vi.fn(async () => {}),
		waitUntil: vi.fn(async () => {}),
		deleteClaim: vi.fn(async () => {}),
		deleteStorageClass: vi.fn(async () => {}),
		setCordon: vi.fn(async () => {}),
		isCordoned: vi.fn(() => false),
		disks: vi.fn(() => []),
		attachedTo: vi.fn(() => []),
		burst: vi.fn(),
		podUiState: vi.fn(() => "ready"),
	};

	return sim as unknown as Sim;
}

describe("scenarios and scenarioGroups", () => {
	it("has unique scenario ids and every scenario belongs to a group", () => {
		const ids = scenarios.map((s) => s.id);
		expect(new Set(ids).size).toBe(ids.length);

		const groupedIds = scenarioGroups.flatMap((g) => g.scenarios);
		expect(new Set(groupedIds).size).toBe(groupedIds.length);
		expect([...groupedIds].sort()).toEqual([...ids].sort());

		for (const s of scenarios) {
			expect(s.title.length).toBeGreaterThan(0);
			expect(s.blurb.length).toBeGreaterThan(0);
			expect(s.summary.length).toBeGreaterThan(0);
			expect(s.steps.length).toBeGreaterThan(0);
			for (const step of s.steps) {
				expect(step.label.length).toBeGreaterThan(0);
				expect(step.holdMs).toBeGreaterThan(0);
			}
		}
	});

	it("executes every scenario step and restore cleanly against a mock Sim", async () => {
		for (const scenario of scenarios) {
			const sim = createMockSim();
			for (const step of scenario.steps) {
				await step.run(sim);
			}
			if (scenario.restore) {
				await scenario.restore(sim);
			}
		}
	});

	it("verifies key scenario actions invoke expected Sim methods", async () => {
		const sim = createMockSim();
		const liveness = scenarios.find((s) => s.id === "liveness")!;
		for (const step of liveness.steps) await step.run(sim);
		expect(sim.breakLiveness).toHaveBeenCalledWith("api-1");

		const sidecar = scenarios.find((s) => s.id === "sidecar")!;
		for (const step of sidecar.steps) await step.run(sim);
		await sidecar.restore!(sim);
		expect(sim.addWebSidecar).toHaveBeenCalled();
		expect(sim.routeWebToSidecar).toHaveBeenCalled();
		expect(sim.breakLiveness).toHaveBeenCalledWith("web-1", "proxy");
		expect(sim.removeWebSidecar).toHaveBeenCalled();

		const dns = scenarios.find((s) => s.id === "dns")!;
		for (const step of dns.steps) await step.run(sim);
		expect(sim.exec).toHaveBeenCalledWith("web-1", ["nslookup", "api-svc"]);
		expect(sim.exec).toHaveBeenCalledWith("web-1", ["nslookup", "example.com"]);

		const rsowner = scenarios.find((s) => s.id === "rsowner")!;
		for (const step of rsowner.steps) await step.run(sim);
		expect(sim.scaleReplicaSet).toHaveBeenCalledWith("web-rs-1", 6);
		expect(sim.setReplicas).toHaveBeenCalledWith("web", 5);
		expect(sim.setReplicas).toHaveBeenCalledWith("web", 3);

		const nodefail = scenarios.find((s) => s.id === "nodefail")!;
		for (const step of nodefail.steps) await step.run(sim);
		expect(sim.setNodePower).toHaveBeenCalledWith("node-1", false);
		expect(sim.setNodePower).toHaveBeenCalledWith("node-1", true);
	});
});
