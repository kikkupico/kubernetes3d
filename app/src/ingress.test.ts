import { describe, expect, it } from "vitest";
import type { V1Ingress } from "@ngrok/webernetes";
import { addressOf, hostsOf, matchIngress } from "./ingress";

const backend = (name: string) => ({ service: { name, port: { number: 80 } } });
const ingress = (name: string, rules: Array<[host: string | undefined, path: string, type: string, service: string]>, fallback?: string): V1Ingress => ({
	metadata: { name },
	spec: {
		rules: rules.map(([host, path, pathType, service]) => ({ host, http: { paths: [{ path, pathType, backend: backend(service) }] } })),
		...(fallback ? { defaultBackend: backend(fallback) } : {}),
	},
});

describe("matchIngress", () => {
	const to = (ings: V1Ingress[], host: string, path: string) => matchIngress(ings, host, path)?.backend.service?.name;

	it("takes the longest path, by whole path elements", () => {
		const shop = [ingress("shop", [["shop.example.com", "/", "Prefix", "web"], ["shop.example.com", "/api", "Prefix", "api"]])];
		expect(to(shop, "shop.example.com", "/")).toBe("web");
		expect(to(shop, "shop.example.com:30080", "/api")).toBe("api");
		expect(to(shop, "SHOP.example.com", "/api/v1")).toBe("api");
		expect(to(shop, "shop.example.com", "/apiary")).toBe("web");
		expect(to(shop, "blog.example.com", "/")).toBeUndefined();
	});

	it("prefers Exact to Prefix for the same path, and matches Exact only exactly", () => {
		const ings = [ingress("a", [[undefined, "/x", "Prefix", "prefix"], [undefined, "/x", "Exact", "exact"]])];
		expect(to(ings, "any", "/x")).toBe("exact");
		expect(to(ings, "any", "/x/")).toBe("prefix");
	});

	it("prefers an exact host to a wildcard, and a wildcard to no host", () => {
		const ings = [ingress("a", [[undefined, "/", "Prefix", "any"], ["*.example.com", "/", "Prefix", "wild"]]), ingress("b", [["shop.example.com", "/", "Prefix", "shop"]])];
		expect(to(ings, "shop.example.com", "/")).toBe("shop");
		expect(to(ings, "blog.example.com", "/")).toBe("wild");
		expect(to(ings, "a.blog.example.com", "/")).toBe("any");
		expect(to(ings, "example.com", "/")).toBe("any");
	});

	it("falls back to a default backend", () => {
		expect(to([ingress("a", [["shop.example.com", "/", "Prefix", "web"]], "fallback")], "other", "/")).toBe("fallback");
	});

	it("prints hosts and addresses as kubectl does", () => {
		const ing = ingress("a", [["a.example.com", "/", "Prefix", "x"], ["a.example.com", "/y", "Prefix", "y"], [undefined, "/", "Prefix", "z"]]);
		expect(hostsOf(ing)).toBe("a.example.com,*");
		expect(addressOf(ing)).toBe("");
		expect(addressOf({ ...ing, status: { loadBalancer: { ingress: [{ ip: "192.0.2.1" }, { hostname: "lb" }] } } })).toBe("192.0.2.1,lb");
	});
});
