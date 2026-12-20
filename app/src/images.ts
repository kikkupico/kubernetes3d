import { BaseImage, type ProcessContext } from "@ngrok/webernetes";

/** The api the front end asks for its data — by name, through the Service. */
const API_URL = "http://api-svc.default.svc.cluster.local:8080/";

/**
 * Every healthy image writes this at start, and the liveness probe in the
 * manifests reads it with `cat`. `kubectl exec <pod> -- rm /tmp/healthy` is the
 * classic way to watch a liveness failure: the kubelet restarts the container,
 * which writes the file again on its way up.
 */
const LIVENESS_FILE = "/tmp/healthy";

/**
 * /etc/resolv.conf as the kubelet gives it to the pod: the kube-dns Service IP,
 * the search domains for its namespace, ndots. Written from the sandbox's own
 * DNS config, so `cat /etc/resolv.conf` shows what the resolver really uses.
 */
function writeResolvConf(ctx: ProcessContext): void {
	const dns = ctx.pod.config.dnsConfig;
	if (!dns) return;
	const lines = [
		...dns.servers.map((s) => `nameserver ${s}`),
		...(dns.searches.length ? [`search ${dns.searches.join(" ")}`] : []),
		...(dns.options.length ? [`options ${dns.options.join(" ")}`] : []),
	];
	ctx.fs.write("/etc/resolv.conf", `${lines.join("\n")}\n`);
}

/**
 * nslookup NAME: one lookup through the pod's resolver, which walks the search
 * list exactly as the app's own requests do, then prints the answer the way
 * busybox nslookup does.
 */
async function nslookup(ctx: ProcessContext, argv: readonly string[]): Promise<number> {
	const name = argv[1];
	if (!name) {
		ctx.writeStderr("usage: nslookup NAME\n");
		return 1;
	}
	const origin = ctx.pod.config.pod;
	const server = ctx.pod.config.dnsConfig?.servers[0] ?? "";
	ctx.writeStdout(`Server:\t\t${server}\nAddress:\t${server}:53\n\n`);
	if (!origin) return 1;
	let res;
	try {
		res = await ctx.network.resolveDns(origin, name, "A");
	} catch {
		ctx.writeStderr(`;; connection timed out; no servers could be reached\n`);
		return 1;
	}
	const a = res.answers.find((x) => x.type === "A");
	if (!a || a.type !== "A") {
		ctx.writeStderr(`** server can't find ${name}: ${res.rcode}\n`);
		return 1;
	}
	ctx.writeStdout(`Name:\t${a.name}\nAddress:\t${a.address}\n`);
	return 0;
}

/** What every image here runs besides its server: nslookup, then the base image's tools. */
async function tools(base: (ctx: ProcessContext, argv: readonly string[]) => Promise<number>, ctx: ProcessContext, argv: readonly string[]): Promise<number> {
	if (argv[0] === "nslookup") return await nslookup(ctx, argv);
	return await base(ctx, argv);
}

/** The web server both healthy releases run; only the version it reports differs. */
async function serveWeb(ctx: ProcessContext, version: string): Promise<number> {
	ctx.fs.write(LIVENESS_FILE, "ok\n");
	writeResolvConf(ctx);
	ctx.listenHttp(8080, async (_reqCtx, request) => {
		if (request.url.pathname === "/healthz") {
			return { status: 200, body: "ok\n" };
		}
		let upstream = "api unavailable";
		try {
			const res = await ctx.fetch(API_URL);
			upstream = res.status < 400 ? res.body.trim() : `api ${res.status}`;
		} catch {
			// no ready endpoint behind api-svc: serve the page without it
		}
		return { status: 200, body: `web ${version} ok · ${upstream}\n` };
	});
	return await ctx.waitUntilKilled();
}

/**
 * Healthy web server. Serves / and /healthz on 8080, and calls the api tier for
 * the data it serves — which is the east-west traffic a two-tier app makes, and
 * the reason there is a Service in front of the api pods at all.
 *
 * The call is best effort: with no api deployed (the web-only preset) the front
 * end degrades and still answers, rather than failing because a dependency it
 * can live without is missing. Probes never call it, because a readiness check
 * that cascades takes out the whole app the moment one tier wobbles.
 */
export class WebImage127 extends BaseImage {
	static readonly imageName = "web";
	static readonly imageVersion = "1.27";
	readonly defaultCommand = ["server"];

	override async exec(ctx: ProcessContext, argv: readonly string[]): Promise<number> {
		if (argv[0] !== "server") return await tools((c, a) => super.exec(c, a), ctx, argv);
		return await serveWeb(ctx, "1.27");
	}
}

/** The fixed release: what 1.28 should have been. A rollout to it succeeds. */
export class WebImage129 extends BaseImage {
	static readonly imageName = "web";
	static readonly imageVersion = "1.29";
	readonly defaultCommand = ["server"];

	override async exec(ctx: ProcessContext, argv: readonly string[]): Promise<number> {
		if (argv[0] !== "server") return await tools((c, a) => super.exec(c, a), ctx, argv);
		return await serveWeb(ctx, "1.29");
	}
}

/** Broken release candidate: exits immediately, so pods crashloop. */
export class WebImage128rc extends BaseImage {
	static readonly imageName = "web";
	static readonly imageVersion = "1.28-rc";
	readonly defaultCommand = ["server"];

	override async exec(ctx: ProcessContext, argv: readonly string[]): Promise<number> {
		if (argv[0] !== "server") return await tools((c, a) => super.exec(c, a), ctx, argv);
		ctx.writeStderr("panic: bad config in 1.28-rc\n");
		return 1;
	}
}

/** Healthy api server on 8080. */
export class ApiImage extends BaseImage {
	static readonly imageName = "go-api";
	static readonly imageVersion = "2.4";
	readonly defaultCommand = ["server"];

	override async exec(ctx: ProcessContext, argv: readonly string[]): Promise<number> {
		if (argv[0] !== "server") return await tools((c, a) => super.exec(c, a), ctx, argv);
		ctx.fs.write(LIVENESS_FILE, "ok\n");
		writeResolvConf(ctx);
		ctx.listenHttp(8080, async (_reqCtx, request) => {
			if (request.url.pathname === "/healthz") {
				return { status: 200, body: "ok\n" };
			}
			return { status: 200, body: '{"api":"2.4"}\n' };
		});
		return await ctx.waitUntilKilled();
	}
}

/**
 * A sidecar proxy. It runs in the web pod next to the app and takes the
 * Service's traffic on 15001, then passes each request to the app on
 * localhost:8080 and its answer back. localhost reaches the app because both
 * containers joined the pause container's network namespace.
 *
 * It answers /ready itself, so its readiness probe is about the proxy alone,
 * and it writes its own /tmp/healthy: each container has its own filesystem,
 * so removing the app's file leaves this one alone, and the reverse.
 */
export class ProxyImage extends BaseImage {
	static readonly imageName = "proxy";
	static readonly imageVersion = "1.0";
	readonly defaultCommand = ["proxy"];

	override async exec(ctx: ProcessContext, argv: readonly string[]): Promise<number> {
		if (argv[0] !== "proxy") return await tools((c, a) => super.exec(c, a), ctx, argv);
		ctx.fs.write(LIVENESS_FILE, "ok\n");
		writeResolvConf(ctx);
		ctx.listenHttp(15001, async (_reqCtx, request) => {
			if (request.url.pathname === "/ready") {
				return { status: 200, body: "ok\n" };
			}
			try {
				const res = await ctx.fetch(`http://localhost:8080${request.url.pathname}${request.url.search}`);
				return { status: res.status, body: res.body };
			} catch {
				// nothing listens on the app's port: the app container is down
				return { status: 503, body: "upstream connect error: localhost:8080\n" };
			}
		});
		return await ctx.waitUntilKilled();
	}
}

/** Where the db keeps its data: the mount path of its volume. */
const DB_DIR = "/data";
/** A line for every time the db has started on this disk, so the file shows what the disk has been through. */
export const DB_LOG = `${DB_DIR}/starts.log`;

/**
 * A small database, for what it leaves behind: each start adds a line to a
 * file on its volume. The container's own filesystem is new every time, the
 * volume is not, so the lines of earlier pods are still there.
 */
export class DbImage extends BaseImage {
	static readonly imageName = "db";
	static readonly imageVersion = "1.0";
	readonly defaultCommand = ["server"];

	override async exec(ctx: ProcessContext, argv: readonly string[]): Promise<number> {
		if (argv[0] !== "server") return await tools((c, a) => super.exec(c, a), ctx, argv);
		ctx.fs.write(LIVENESS_FILE, "ok\n");
		writeResolvConf(ctx);
		const before = (ctx.fs.exists(DB_LOG) && ctx.fs.read(DB_LOG)) || "";
		const starts = before.split("\n").filter(Boolean).length + 1;
		const pod = ctx.pod.config.pod;
		ctx.fs.write(DB_LOG, `${before}start ${starts}: ${pod?.metadata?.name ?? "db"} on ${pod?.spec?.nodeName ?? "?"}\n`);
		ctx.listenHttp(5432, async (_reqCtx, request) => {
			if (request.url.pathname === "/healthz") {
				return { status: 200, body: "ok\n" };
			}
			return { status: 200, body: `{"db":"1.0","starts":${starts}}\n` };
		});
		return await ctx.waitUntilKilled();
	}
}
