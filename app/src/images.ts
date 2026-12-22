import {
	BaseImage,
	makeInformer,
	type HttpRequest,
	type HttpResponse,
	type Informer,
	type ProcessContext,
	type V1EndpointSlice,
	type V1Ingress,
	type V1IngressBackend,
	type V1IngressClass,
	type V1Pod,
	type V1Service,
} from "@ngrok/webernetes";
import { matchIngress } from "./ingress";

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

	/** Told to stop, it stops: exit code 0. */
	signalHandler(ctx: ProcessContext, signal: "SIGTERM" | "SIGKILL"): void {
		if (signal === "SIGTERM") ctx.setTimeout(() => ctx.exit(0), 0);
	}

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

/** How long the backup takes. */
const BACKUP_MS = 12_000;

/**
 * A job that ends: it works for a while, then exits with 0. There is no
 * database for it to read, so the work is only time passing. Its nslookup is
 * what the pod's init container runs, from this same image.
 */
export class BackupImage extends BaseImage {
	static readonly imageName = "backup";
	static readonly imageVersion = "1.0";
	readonly defaultCommand = ["backup"];

	override async exec(ctx: ProcessContext, argv: readonly string[]): Promise<number> {
		writeResolvConf(ctx);
		if (argv[0] !== "backup") return await tools((c, a) => super.exec(c, a), ctx, argv);
		await ctx.sleep(BACKUP_MS);
		return 0;
	}
}

/**
 * What a DaemonSet is for: a program about the node it runs on, such as a log
 * shipper or a metrics exporter. This one only says which node that is.
 */
export class NodeAgentImage extends BaseImage {
	static readonly imageName = "node-agent";
	static readonly imageVersion = "1.0";
	readonly defaultCommand = ["agent"];

	/** Told to stop, it stops: exit code 0. */
	signalHandler(ctx: ProcessContext, signal: "SIGTERM" | "SIGKILL"): void {
		if (signal === "SIGTERM") ctx.setTimeout(() => ctx.exit(0), 0);
	}

	override async exec(ctx: ProcessContext, argv: readonly string[]): Promise<number> {
		if (argv[0] !== "agent") return await tools((c, a) => super.exec(c, a), ctx, argv);
		writeResolvConf(ctx);
		ctx.writeStdout(`watching ${ctx.pod.config.pod?.spec?.nodeName ?? "?"}\n`);
		return await ctx.waitUntilKilled();
	}
}

/** What an IngressClass names in spec.controller for this controller to take on its Ingresses. */
export const INGRESS_CONTROLLER = "example.com/ingress-controller";
/** The label its pods carry: how they find each other's addresses. */
const CONTROLLER_LABELS = "app=ingress-controller";

/**
 * An ingress controller: a reverse proxy that is told what to do by the API.
 * Kubernetes has none of its own, so this is a program in a pod like any
 * other. It watches Ingresses, IngressClasses, Services and EndpointSlices,
 * and for each request finds the rule for its host and path, then sends it
 * straight to a ready pod's IP from the Service's EndpointSlices. As in
 * ingress-nginx or Traefik, the backend Service is only looked up: its
 * ClusterIP, and so kube-proxy's rules, are not in the path.
 *
 * In a real cluster it also needs a ServiceAccount allowed to read those
 * objects; there is no RBAC here.
 */
export class IngressControllerImage extends BaseImage {
	static readonly imageName = "ingress-controller";
	static readonly imageVersion = "1.0";
	readonly defaultCommand = ["controller"];

	private ingresses = new Map<string, V1Ingress>();
	private classes = new Map<string, V1IngressClass>();
	private services = new Map<string, V1Service>();
	private slices = new Map<string, V1EndpointSlice>();
	private pods = new Map<string, V1Pod>();
	/** Requests sent per Service, for taking its endpoints in turn. */
	private turns = new Map<string, number>();
	private syncing = false;
	private dirty = false;

	override async exec(ctx: ProcessContext, argv: readonly string[]): Promise<number> {
		if (argv[0] !== "controller") return await tools((c, a) => super.exec(c, a), ctx, argv);
		ctx.fs.write(LIVENESS_FILE, "ok\n");
		writeResolvConf(ctx);
		const { corev1, discoveryv1, networkingv1 } = ctx.api;
		const changed = () => void this.syncStatus(ctx);
		const net = "/apis/networking.k8s.io/v1";
		const informers = [
			this.follow(this.ingresses, makeInformer(ctx.kubeConfig, `${net}/ingresses`, () => networkingv1.listIngressForAllNamespaces()), changed),
			this.follow(this.classes, makeInformer(ctx.kubeConfig, `${net}/ingressclasses`, () => networkingv1.listIngressClass()), changed),
			this.follow(this.services, makeInformer(ctx.kubeConfig, "/api/v1/services", () => corev1.listServiceForAllNamespaces())),
			this.follow(this.slices, makeInformer(ctx.kubeConfig, "/apis/discovery.k8s.io/v1/endpointslices", () => discoveryv1.listEndpointSliceForAllNamespaces())),
			this.follow(
				this.pods,
				makeInformer(ctx.kubeConfig, "/api/v1/pods", () => corev1.listPodForAllNamespaces({ labelSelector: CONTROLLER_LABELS }), CONTROLLER_LABELS),
				changed,
			),
		];
		try {
			for (const informer of informers) await informer.start();
			// it listens only once it knows the rules, so its readiness probe can't pass before
			ctx.listenHttp(10254, async () => ({ status: 200, body: "ok\n" }));
			ctx.listenHttp(80, async (_reqCtx, request) => await this.route(ctx, request));
			return await ctx.waitUntilKilled();
		} finally {
			await Promise.all(informers.map((informer) => informer.stop()));
		}
	}

	private follow<T extends { metadata?: { name?: string; namespace?: string } }>(map: Map<string, T>, informer: Informer<T>, changed?: () => void): Informer<T> {
		const key = (o: T) => `${o.metadata?.namespace ?? ""}/${o.metadata?.name ?? ""}`;
		const set = (o: T) => {
			map.set(key(o), o);
			changed?.();
		};
		informer.on("add", set);
		informer.on("update", set);
		informer.on("delete", (o) => {
			map.delete(key(o));
			changed?.();
		});
		return informer;
	}

	/** The Ingresses whose class names this controller. Any other is somebody else's, or nobody's. */
	private mine(): V1Ingress[] {
		return [...this.ingresses.values()].filter((i) => this.classes.get(`/${i.spec?.ingressClassName ?? ""}`)?.spec?.controller === INGRESS_CONTROLLER);
	}

	private async route(ctx: ProcessContext, request: HttpRequest): Promise<HttpResponse> {
		const match = matchIngress(this.mine(), request.host, request.url.pathname);
		if (!match) return { status: 404, body: "404 Not Found: no rule for this host and path\n" };
		const namespace = match.ingress.metadata?.namespace ?? "default";
		const endpoints = this.endpointsFor(namespace, match.backend);
		if (endpoints.length === 0) return { status: 503, body: "503 Service Temporarily Unavailable\n" };
		const service = `${namespace}/${match.backend.service?.name ?? ""}`;
		const turn = this.turns.get(service) ?? 0;
		this.turns.set(service, turn + 1);
		// an endpoint that refuses the connection is passed over for the next one
		for (let i = 0; i < endpoints.length; i++) {
			const to = endpoints[(turn + i) % endpoints.length];
			try {
				return await ctx.fetch(`http://${to}${request.url.pathname}${request.url.search}`, {
					method: request.method,
					headers: { Host: request.host, "X-Forwarded-Host": request.host },
					body: request.body,
				});
			} catch {
				// try the next
			}
		}
		return { status: 502, body: "502 Bad Gateway\n" };
	}

	/** ip:port of each ready endpoint behind a backend, by way of the Service's port name. */
	private endpointsFor(namespace: string, backend: V1IngressBackend): string[] {
		const name = backend.service?.name;
		const want = backend.service?.port;
		const port = this.services.get(`${namespace}/${name}`)?.spec?.ports?.find((p) => (want?.name ? p.name === want.name : p.port === want?.number));
		if (!name || !port) return [];
		return [...this.slices.values()]
			.filter((s) => s.metadata?.namespace === namespace && s.metadata?.labels?.["kubernetes.io/service-name"] === name)
			.flatMap((s) => {
				const target = s.ports?.find((p) => (p.name ?? "") === (port.name ?? ""))?.port;
				return target ? s.endpoints.filter((e) => e.conditions?.ready !== false).map((e) => `${e.addresses[0]}:${target}`) : [];
			})
			.sort();
	}

	/**
	 * Write where the controller can be reached into each of its Ingresses: the
	 * IPs of the nodes its pods run on, the same list from every replica, so
	 * that they don't overwrite one another. One pass at a time; a change
	 * during a pass asks for another.
	 */
	private async syncStatus(ctx: ProcessContext): Promise<void> {
		this.dirty = true;
		if (this.syncing) return;
		this.syncing = true;
		try {
			while (this.dirty && !ctx.err()) {
				this.dirty = false;
				try {
					await this.writeStatus(ctx);
				} catch {
					// the API is away, or someone else wrote first: again in a moment
					await ctx.sleep(1000);
					this.dirty = true;
				}
			}
		} catch {
			// killed while it waited
		} finally {
			this.syncing = false;
		}
	}

	private async writeStatus(ctx: ProcessContext): Promise<void> {
		const running = [...this.pods.values()].filter((p) => p.status?.phase === "Running" && !p.metadata?.deletionTimestamp);
		// between two pods the old address stands, as nobody is there to change it
		if (running.length === 0) return;
		const ips = [...new Set(running.map((p) => p.status?.hostIP ?? ""))].filter(Boolean).sort();
		const want = ips.map((ip) => ({ ip }));
		for (const ingress of this.mine()) {
			if (JSON.stringify(ingress.status?.loadBalancer?.ingress ?? []) === JSON.stringify(want)) continue;
			const { name = "", namespace = "default" } = ingress.metadata ?? {};
			const latest = await ctx.api.networkingv1.readNamespacedIngress({ name, namespace }).catch(() => undefined);
			// deleted in the meantime
			if (!latest) continue;
			latest.status = { loadBalancer: { ingress: want } };
			await ctx.api.networkingv1.replaceNamespacedIngressStatus({ name, namespace, body: latest });
		}
	}
}
