import { describe, expect, it, vi } from "vitest";
import type { ProcessContext } from "@ngrok/webernetes";
import { ApiImage, ProxyImage, WebImage127, WebImage128rc, WebImage129 } from "./images";

interface MockProcessHarness {
	ctx: ProcessContext;
	files: Map<string, string>;
	stdout: string[];
	stderr: string[];
	handlers: Map<number, (reqCtx: unknown, req: { url: URL }) => Promise<{ status: number; body: string }>>;
	resolveDns: ReturnType<typeof vi.fn>;
	fetch: ReturnType<typeof vi.fn>;
}

function makeCtx(opts: {
	dnsConfig?: { servers: string[]; searches: string[]; options: string[] } | undefined;
	pod?: unknown;
} = {}): MockProcessHarness {
	const files = new Map<string, string>();
	const stdout: string[] = [];
	const stderr: string[] = [];
	const handlers = new Map<number, (reqCtx: unknown, req: { url: URL }) => Promise<{ status: number; body: string }>>();
	const resolveDns = vi.fn();
	const fetch = vi.fn();

	const ctx = {
		fs: {
			write: (path: string, content: string) => files.set(path, content),
			read: (path: string) => files.get(path),
		},
		pod: {
			config: {
				dnsConfig: "dnsConfig" in opts ? opts.dnsConfig : {
					servers: ["10.96.0.10"],
					searches: ["default.svc.cluster.local", "svc.cluster.local", "cluster.local"],
					options: ["ndots:5"],
				},
				pod: "pod" in opts ? opts.pod : { metadata: { name: "web-abc" } },
			},
		},
		network: {
			resolveDns,
		},
		listenHttp: (port: number, handler: (reqCtx: unknown, req: { url: URL }) => Promise<{ status: number; body: string }>) => {
			handlers.set(port, handler);
		},
		fetch,
		waitUntilKilled: async () => 0,
		writeStdout: (s: string) => stdout.push(s),
		writeStderr: (s: string) => stderr.push(s),
	} as unknown as ProcessContext;

	return { ctx, files, stdout, stderr, handlers, resolveDns, fetch };
}

describe("container images", () => {
	it("WebImage127 writes liveness & resolv.conf and serves /healthz and /", async () => {
		const img = new WebImage127();
		const h = makeCtx();
		h.fetch.mockResolvedValueOnce({ status: 200, body: '{"api":"2.4"}\n' });
		h.fetch.mockResolvedValueOnce({ status: 503, body: "err" });
		h.fetch.mockRejectedValueOnce(new Error("no endpoint"));

		const code = await img.exec(h.ctx, ["server"]);
		expect(code).toBe(0);
		expect(h.files.get("/tmp/healthy")).toBe("ok\n");
		expect(h.files.get("/etc/resolv.conf")).toBe(
			"nameserver 10.96.0.10\nsearch default.svc.cluster.local svc.cluster.local cluster.local\noptions ndots:5\n",
		);

		const handler = h.handlers.get(8080)!;
		expect(await handler({}, { url: new URL("http://localhost:8080/healthz") })).toEqual({ status: 200, body: "ok\n" });
		expect(await handler({}, { url: new URL("http://localhost:8080/") })).toEqual({
			status: 200,
			body: 'web 1.27 ok · {"api":"2.4"}\n',
		});
		expect(await handler({}, { url: new URL("http://localhost:8080/") })).toEqual({
			status: 200,
			body: "web 1.27 ok · api 503\n",
		});
		expect(await handler({}, { url: new URL("http://localhost:8080/") })).toEqual({
			status: 200,
			body: "web 1.27 ok · api unavailable\n",
		});
	});

	it("WebImage129 serves version 1.29 and handles missing dnsConfig", async () => {
		const img = new WebImage129();
		const h = makeCtx({ dnsConfig: undefined });
		h.fetch.mockRejectedValueOnce(new Error("down"));

		const code = await img.exec(h.ctx, ["server"]);
		expect(code).toBe(0);
		expect(h.files.has("/etc/resolv.conf")).toBe(false);

		const handler = h.handlers.get(8080)!;
		expect(await handler({}, { url: new URL("http://localhost:8080/") })).toEqual({
			status: 200,
			body: "web 1.29 ok · api unavailable\n",
		});
	});

	it("WebImage128rc exits with 1 and writes panic to stderr", async () => {
		const img = new WebImage128rc();
		const h = makeCtx();
		const code = await img.exec(h.ctx, ["server"]);
		expect(code).toBe(1);
		expect(h.stderr.join("")).toContain("panic: bad config in 1.28-rc");
	});

	it("ApiImage writes liveness & resolv.conf and serves /healthz and /", async () => {
		const img = new ApiImage();
		const h = makeCtx();
		const code = await img.exec(h.ctx, ["server"]);
		expect(code).toBe(0);
		expect(h.files.get("/tmp/healthy")).toBe("ok\n");
		expect(h.files.has("/etc/resolv.conf")).toBe(true);

		const handler = h.handlers.get(8080)!;
		expect(await handler({}, { url: new URL("http://localhost:8080/healthz") })).toEqual({ status: 200, body: "ok\n" });
		expect(await handler({}, { url: new URL("http://localhost:8080/") })).toEqual({
			status: 200,
			body: '{"api":"2.4"}\n',
		});
	});

	it("supports nslookup tool across success, NXDOMAIN, timeout, missing arg, and missing origin", async () => {
		const img = new WebImage127();

		// Missing argument
		const h1 = makeCtx();
		expect(await img.exec(h1.ctx, ["nslookup"])).toBe(1);
		expect(h1.stderr.join("")).toContain("usage: nslookup NAME");

		// Missing origin
		const h2 = makeCtx({ pod: undefined });
		expect(await img.exec(h2.ctx, ["nslookup", "api-svc"])).toBe(1);
		expect(h2.stdout.join("")).toContain("10.96.0.10");

		// Success
		const h3 = makeCtx();
		h3.resolveDns.mockResolvedValue({
			rcode: "NOERROR",
			answers: [{ type: "A", name: "api-svc.default.svc.cluster.local", address: "10.96.0.42" }],
		});
		expect(await img.exec(h3.ctx, ["nslookup", "api-svc"])).toBe(0);
		expect(h3.stdout.join("")).toContain("Name:\tapi-svc.default.svc.cluster.local");
		expect(h3.stdout.join("")).toContain("Address:\t10.96.0.42");

		// NXDOMAIN
		const h4 = makeCtx();
		h4.resolveDns.mockResolvedValue({ rcode: "NXDOMAIN", answers: [] });
		expect(await img.exec(h4.ctx, ["nslookup", "nope"])).toBe(1);
		expect(h4.stderr.join("")).toContain("can't find nope: NXDOMAIN");

		// Timeout / error
		const h5 = makeCtx();
		h5.resolveDns.mockRejectedValue(new Error("timeout"));
		expect(await img.exec(h5.ctx, ["nslookup", "api-svc"])).toBe(1);
		expect(h5.stderr.join("")).toContain("connection timed out");
	});

	it("ProxyImage answers /ready itself and forwards the rest to the app on localhost:8080", async () => {
		const img = new ProxyImage();
		const h = makeCtx();
		expect(await img.exec(h.ctx, ["proxy"])).toBe(0);
		expect(h.files.get("/tmp/healthy")).toBe("ok\n");
		const handler = h.handlers.get(15001)!;
		expect(await handler({}, { url: new URL("http://10.244.1.5:15001/ready") })).toEqual({ status: 200, body: "ok\n" });
		expect(h.fetch).not.toHaveBeenCalled();

		h.fetch.mockResolvedValueOnce({ status: 200, body: "web 1.27 ok\n" });
		expect(await handler({}, { url: new URL("http://10.244.1.5:15001/?x=1") })).toEqual({ status: 200, body: "web 1.27 ok\n" });
		expect(h.fetch).toHaveBeenCalledWith("http://localhost:8080/?x=1");

		// the app container is down: nothing listens on localhost:8080
		h.fetch.mockRejectedValueOnce(new Error("connection refused"));
		expect((await handler({}, { url: new URL("http://10.244.1.5:15001/") })).status).toBe(503);
	});

	it("delegates other commands to BaseImage.exec", async () => {
		const img = new ApiImage();
		const h = makeCtx();
		expect(await img.exec(h.ctx, ["true"])).toBe(0);
		expect(await img.exec(h.ctx, ["false"])).toBe(1);
	});
});
