import { describe, expect, it, vi } from "vitest";
import { buildSteps, takeApart } from "./build";
import type { ComponentState, Sim } from "./sim";

function createFakeSim(overrides: Partial<Record<string, unknown>> = {}): Sim {
	const states = new Map<string, ComponentState>();
	const deployments = new Map<string, { spec?: { replicas?: number } }>();
	const services = new Map<string, { spec?: { clusterIP?: string } }>();
	const nodes = new Map<string, { metadata?: { name?: string }; status?: { conditions?: Array<{ type: string; status: string }> } }>();
	const pods = new Map<string, { metadata?: { labels?: Record<string, string> }; spec?: { nodeName?: string } }>();

	const fake = {
		deployments,
		services,
		nodes,
		pods,
		rps: 0,
		lastBody: "",
		stateOf: vi.fn((id: string) => states.get(id) ?? "absent"),
		blockedBy: vi.fn(() => undefined),
		start: vi.fn(async (id: string) => {
			states.set(id, "up");
		}),
		joinNode: vi.fn(async () => {
			const name = `node-${nodes.size + 1}`;
			nodes.set(name, {
				metadata: { name },
				status: { conditions: [{ type: "Ready", status: states.get("cni") === "up" ? "True" : "False" }] },
			});
		}),
		nextNode: vi.fn(() => (nodes.size < 3 ? `node-${nodes.size + 1}` : undefined)),
		selectPreset: vi.fn(),
		applyPreset: vi.fn(async (id: string) => {
			if (id === "web-deploy") deployments.set("web", { spec: { replicas: 3 } });
			if (id === "web-svc") services.set("web-svc", { spec: { clusterIP: "10.96.0.100" } });
			if (id === "p2") {
				deployments.set("api", { spec: { replicas: 2 } });
				services.set("api-svc", { spec: { clusterIP: "10.96.0.101" } });
			}
		}),
		setRps: vi.fn((r: number) => {
			fake.rps = r;
		}),
		setReplicas: vi.fn(async (name: string, n: number) => {
			deployments.set(name, { spec: { replicas: n } });
		}),
		podUiState: vi.fn(() => "ready"),
		podsOnNode: vi.fn(() => []),
		endpointsOf: vi.fn(() => []),
		successRate: vi.fn(() => undefined as number | undefined),
		...overrides,
	};

	return fake as unknown as Sim;
}

describe("buildSteps", () => {
	it("defines 14 unique build steps and non-empty takeApart prompts", () => {
		expect(buildSteps).toHaveLength(14);
		const ids = buildSteps.map((s) => s.id);
		expect(new Set(ids).size).toBe(ids.length);
		expect(takeApart.length).toBeGreaterThan(0);
		for (const step of buildSteps) {
			expect(step.title.length).toBeGreaterThan(0);
			expect(step.cmd.length).toBeGreaterThan(0);
			expect(step.why.length).toBeGreaterThan(0);
		}
	});

	it("walks through all 14 build steps in order and reports done, result, and readout", async () => {
		const sim = createFakeSim();

		for (const step of buildSteps) {
			expect(step.done(sim)).toBe(false);
			// Exercise blocked, result, and readout before running
			step.blocked(sim);
			expect(typeof step.result(sim)).toBe("string");
			expect(typeof step.readout(sim)).toBe("string");

			await step.run(sim);
			expect(step.done(sim)).toBe(true);
			expect(step.result(sim).length).toBeGreaterThan(0);
			expect(step.readout(sim).length).toBeGreaterThan(0);
		}
	});

	it("handles alternate states for result, readout, and blocked", () => {
		const sim = createFakeSim();
		// client blocked when no nodes
		const clientStep = buildSteps.find((s) => s.id === "client")!;
		expect(clientStep.blocked(sim)).toBe("needs a node to call");
		// scale blocked when no web deployment
		const scaleStep = buildSteps.find((s) => s.id === "scale")!;
		expect(scaleStep.blocked(sim)).toBe("needs deployment/web");

		// answerLine branches: 0% vs >0%
		(sim.successRate as ReturnType<typeof vi.fn>).mockReturnValue(0);
		expect(clientStep.readout(sim)).toBe("connection refused");
		expect(clientStep.result(sim)).toContain("refused");

		sim.lastBody = "web 1.27 ok";
		(sim.successRate as ReturnType<typeof vi.fn>).mockReturnValue(1);
		expect(clientStep.readout(sim)).toBe("200 · web 1.27 ok");
		expect(clientStep.result(sim)).toContain("reach a ready web pod");

		// podLine with pods (some pending, some ready)
		sim.pods.set("web-1", { metadata: { labels: { app: "web" } }, spec: {} } as never);
		sim.pods.set("web-2", { metadata: { labels: { app: "web" } }, spec: { nodeName: "node-1" } } as never);
		const webStep = buildSteps.find((s) => s.id === "web")!;
		expect(webStep.readout(sim)).toBe("web: 2 pods · 1 Pending · 2 ready");

		// controllers result when a pod has nodeName
		const ctrlStep = buildSteps.find((s) => s.id === "controllers")!;
		expect(ctrlStep.result(sim)).not.toContain("Pending");
	});
});
