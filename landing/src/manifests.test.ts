import { describe, expect, it } from "vitest";
import { apiDeployment, apiService, presets, webDeployment, webService } from "./manifests";

describe("manifests", () => {
	it("builds webDeployment with defaults and custom parameters", () => {
		const def = webDeployment();
		expect(def.kind).toBe("Deployment");
		expect(def.metadata.name).toBe("web");
		expect(def.spec.replicas).toBe(3);
		expect(def.spec.template.spec.containers[0].image).toBe("web:1.27");
		expect(def.spec.template.spec.containers[0].readinessProbe.httpGet.path).toBe("/healthz");
		expect(def.spec.template.spec.containers[0].livenessProbe.exec.command).toEqual(["cat", "/tmp/healthy"]);

		const custom = webDeployment("web:1.29", 5);
		expect(custom.spec.replicas).toBe(5);
		expect(custom.spec.template.spec.containers[0].image).toBe("web:1.29");
	});

	it("builds apiDeployment with defaults and custom replicas", () => {
		const def = apiDeployment();
		expect(def.kind).toBe("Deployment");
		expect(def.metadata.name).toBe("api");
		expect(def.spec.replicas).toBe(2);
		expect(def.spec.template.spec.containers[0].image).toBe("go-api:2.4");

		expect(apiDeployment(4).spec.replicas).toBe(4);
	});

	it("defines webService as NodePort 31000 and apiService as ClusterIP 8080", () => {
		expect(webService.spec.type).toBe("NodePort");
		expect(webService.spec.ports[0].nodePort).toBe(31000);
		expect(webService.spec.selector).toEqual({ app: "web" });

		expect(apiService.spec.type).toBe("ClusterIP");
		expect(apiService.spec.ports[0].port).toBe(8080);
		expect(apiService.spec.selector).toEqual({ app: "api" });
	});

	it("keeps presets resources and owns aligned", () => {
		const ids = presets.map((p) => p.id);
		expect(ids).toEqual(["web-deploy", "web-svc", "p1", "p2", "p3"]);

		for (const p of presets) {
			const res = p.resources();
			expect(res.length).toBe(p.owns.length);
			const pairs = res.map((r) => [r.kind, r.metadata?.name]);
			expect(pairs).toEqual(p.owns);
		}
	});
});
