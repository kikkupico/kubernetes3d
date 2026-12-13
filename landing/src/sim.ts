import {
	Cluster,
	newLatencyProvider,
	type NetworkResponseEvent,
	type V1Deployment,
	type V1EndpointSlice,
	type V1Node,
	type V1Pod,
	type V1Service,
	type CoreV1Event,
} from "@ngrok/webernetes";
import { ApiImage, WebImage127, WebImage128rc, WebImage129 } from "./images";
import { presets } from "./manifests";

export type PodUiState = "ready" | "creating" | "crashloop" | "terminating";

export interface PulseInfo {
	/** The pod that answered. */
	podName?: string;
	serviceName?: string;
	/** The node the request entered through — its NodePort is the way in. */
	nodeName?: string;
	/** The pod that called, when this was one pod talking to another. */
	fromPodName?: string;
	/** True for east-west traffic: pod to pod, inside the cluster. */
	internal: boolean;
	ok: boolean;
	latencyMs: number;
}

export interface EventLine {
	reason: string;
	message: string;
	/** "Warning" or "Normal", as the event itself says. */
	type: string;
	/** Wall-clock time the room saw it. */
	at: number;
	/** The object the event is about, so a console can show only its own machine's. */
	object?: string;
}

const NS = "default";
export const WEB_VERSIONS = ["web:1.27", "web:1.28-rc", "web:1.29"];
export type Strategy = "RollingUpdate" | "Recreate";

/** How a cluster begins: nothing at all, a running cluster with no workloads, or the full demo. */
export type StartMode = "build" | "empty" | "demo";

/** The parts a cluster is made of, besides its nodes. Each can be started on its own. */
export type ComponentId = "etcd" | "apiserver" | "controllers" | "scheduler" | "cni" | "proxy" | "dns";

/** absent: never installed. off: was running and has been stopped. */
export type ComponentState = "absent" | "starting" | "up" | "off";

/** The components that run as webernetes processes, and so can be stopped again. */
type ProcessId = "controllers" | "scheduler" | "proxy" | "dns";

/**
 * The kube-system processes behind each component. kube-controller-manager is
 * one binary in a real cluster; webernetes runs each of its controllers apart.
 */
const PROCESSES: Record<ProcessId, string[]> = {
	controllers: [
		"namespace-controller",
		"deployment-controller",
		"replicaset-controller",
		"garbage-collector",
		"endpointslice-controller",
	],
	scheduler: ["kube-scheduler"],
	proxy: ["kube-proxy"],
	dns: ["coredns"],
};

const isProcess = (id: ComponentId): id is ProcessId => id in PROCESSES;

/** The order a cluster is put together in, when nobody is doing it by hand. */
const BUILD_ORDER: ComponentId[] = ["etcd", "apiserver", "controllers", "scheduler", "cni", "proxy", "dns"];

/** The machines that can join as nodes, named the way webernetes names them. */
const WORKERS = ["node-1", "node-2", "node-3"];

/** What a kubelet reports until a CNI plugin is installed, in its own words. */
const NO_CNI = "cni plugin not initialized";

type Server = Cluster["servers"][number];
type SystemPod = NonNullable<Parameters<Cluster["api"]["corev1"]["createNamespacedPod"]>[0]["body"]>;

const sleep = (ms: number) => new Promise<void>((r) => window.setTimeout(r, ms));

/** The file every image writes at start and the liveness probe reads. Delete it and the kubelet restarts the container. */
export const LIVENESS_FILE = "/tmp/healthy";

/** How long a crashlooping container waits between restarts at most. Real clusters cap at 5m; a room you watch caps sooner. */
const MAX_BACKOFF_MS = 20_000;

export class Sim {
	cluster!: Cluster;
	pods = new Map<string, V1Pod>();
	deployments = new Map<string, V1Deployment>();
	services = new Map<string, V1Service>();
	nodes = new Map<string, V1Node>();
	endpointSlices = new Map<string, V1EndpointSlice>();
	events: EventLine[] = [];
	etcdRev = 0;

	powered = new Map<string, boolean>();
	frozen = false;
	/** Body of the last answer the client got: what the app itself says is working. */
	lastBody = "";
	/** node → images left on a node by pods that are gone: a warm copy the next pod reuses. */
	imageCache = new Map<string, Set<string>>();
	activePreset = "p1";
	rps = 0;
	stats = { ok: 0, err: 0 };
	latencies: number[] = [];
	requestTimes: number[] = [];
	/** Outcomes of front-door requests over the last few seconds, for a success rate that reflects now. */
	private recent: Array<{ t: number; ok: boolean }> = [];

	private changeListeners = new Set<() => void>();
	private pulseListeners = new Set<(p: PulseInfo) => void>();
	private trafficTimer: number | undefined;
	/** Nodes the scheduler must not bind to (cordoned or powered off). */
	private blockedNodes = new Set<string>();

	/** The machines that can become nodes, and the one the control plane runs on. */
	private workers: Server[] = [];
	private controlPlaneHost!: Server;
	/** What webernetes would have started by itself, kept so it can be started one piece at a time. */
	private systemPodSpecs = new Map<string, SystemPod>();
	private systemPods = new Map<string, V1Pod>();
	/** Components that should be running. The processes follow; see settle(). */
	private wanted = new Set<ComponentId>();
	private everStarted = new Set<ComponentId>();
	private settling = new Set<ProcessId>();
	private apiserverStart: Promise<void> | undefined;
	private apiserverUp = false;
	private cniInstalled = false;
	private joined = new Set<string>();
	private joining: Promise<void> | undefined;

	// ---------------------------------------------------------------- putting a cluster together

	/**
	 * Every mode takes the same path: etcd, kube-apiserver, the components, the
	 * nodes. "build" simply leaves the steps to whoever is at the keyboard.
	 */
	async boot(mode: StartMode): Promise<void> {
		if (mode !== "build") await this.complete();
	}

	/** Start whatever is missing, so the cluster is whole. */
	async complete(): Promise<void> {
		for (const id of BUILD_ORDER) await this.start(id);
		while (this.nextNode()) await this.joinNode();
	}

	isComplete(): boolean {
		return BUILD_ORDER.every((id) => this.wanted.has(id)) && this.joined.size === WORKERS.length;
	}

	stateOf(id: ComponentId): ComponentState {
		if (id === "etcd") return this.cluster ? "up" : "absent";
		if (id === "apiserver") return this.apiserverUp ? "up" : this.apiserverStart ? "starting" : "absent";
		if (id === "cni") return this.cniInstalled ? "up" : "absent";
		if (!this.wanted.has(id)) return this.everStarted.has(id) ? "off" : "absent";
		const running = PROCESSES[id].every((n) => {
			const pod = this.systemPods.get(n);
			return pod?.status?.phase === "Running" && !pod.metadata?.deletionTimestamp;
		});
		return running ? "up" : "starting";
	}

	/** Why this cannot be started yet, or undefined if it can. */
	blockedBy(id: ComponentId | "node" | "kubectl"): string | undefined {
		if (id === "etcd") return undefined;
		if (id === "apiserver") return this.cluster ? undefined : "needs etcd";
		if (!this.apiserverUp) return "needs kube-apiserver";
		if (id === "dns" && !(this.cniInstalled && this.nodes.size > 0)) return "its pods need a Ready node";
		return undefined;
	}

	async start(id: ComponentId): Promise<void> {
		if (this.blockedBy(id) && id !== "dns") return;
		this.wanted.add(id);
		this.everStarted.add(id);
		this.emitChange();
		if (id === "etcd") this.startEtcd();
		else if (id === "apiserver") await this.startApiserver();
		else if (id === "cni") await this.installCni();
		else await this.settle(id);
	}

	async stop(id: ComponentId): Promise<void> {
		if (!isProcess(id) || !this.wanted.has(id)) return;
		this.wanted.delete(id);
		this.emitChange();
		await this.settle(id);
	}

	/**
	 * Make the processes of a component match `wanted`. It re-reads what is
	 * wanted on every pass, so flipping a switch twice while the old process is
	 * still terminating ends in the right state rather than a race.
	 */
	private async settle(id: ProcessId): Promise<void> {
		if (this.settling.has(id)) return;
		this.settling.add(id);
		const corev1 = this.cluster.api.corev1;
		const namespace = "kube-system";
		try {
			for (;;) {
				const want = this.wanted.has(id);
				let settled = true;
				for (const name of PROCESSES[id]) {
					const current = await corev1.readNamespacedPod({ name, namespace }).catch(() => undefined);
					if (want === (current !== undefined && !current.metadata?.deletionTimestamp)) continue;
					if (want && !current) {
						await corev1
							.createNamespacedPod({ namespace, body: structuredClone(this.systemPodSpecs.get(name)!) })
							.catch(() => (settled = false));
					} else if (want) {
						settled = false; // the old one is still terminating
					} else if (current && !current.metadata?.deletionTimestamp) {
						await corev1.deleteNamespacedPod({ name, namespace }).catch(() => (settled = false));
					}
				}
				if (settled && want === this.wanted.has(id)) return;
				await sleep(150);
			}
		} finally {
			this.settling.delete(id);
			this.emitChange();
		}
	}

	private startEtcd(): void {
		if (this.cluster) return;
		// ?seed=N makes the simulation's own randomness repeatable (pod names,
		// scheduling ties), which is handy when showing the same run twice.
		const seedParam = Number(new URLSearchParams(location.search).get("seed"));
		const cluster = new Cluster({
			nodes: WORKERS.length + 1,
			...(Number.isFinite(seedParam) && seedParam > 0 ? { seed: seedParam } : {}),
			kubeletConfiguration: {
				crashLoopBackOff: { maxContainerRestartPeriodMs: MAX_BACKOFF_MS },
				// nothing here changes only a running pod's annotations in a way the
				// kubelet must act on, so skip those syncs and save the cycles
				syncOnAnnotationOnlyChanges: false,
			},
			latencyProvider: newLatencyProvider({
				clusterNetworkRequestLatency: () => 4 + Math.random() * 18,
				clusterNetworkResponseLatency: () => 4 + Math.random() * 22,
			}),
		});
		for (const image of [WebImage127, WebImage128rc, WebImage129, ApiImage]) cluster.registerImage(image);
		this.cluster = cluster;
		this.emitChange();
	}

	/**
	 * webernetes' init() sets up storage and the namespaces, then joins every
	 * node and starts every component in one go. Here it only does the first
	 * half: it is run with no servers, and the components it asks for are written
	 * down instead of started, so that each can be started later, on its own.
	 *
	 * The last server is kept back as the control plane host. It never registers
	 * as a Node, the way a managed control plane does not show up in
	 * `kubectl get nodes`.
	 */
	private startApiserver(): Promise<void> {
		this.apiserverStart ??= (async () => {
			const servers = this.cluster.servers.splice(0);
			this.controlPlaneHost = servers.pop()!;
			this.workers = servers;
			const nodeName = this.controlPlaneHost.name;
			// eslint-disable-next-line @typescript-eslint/no-explicit-any
			(this.cluster as any).createControlPlanePod = async (
				name: string,
				image: string,
				labels: Record<string, string> = {},
				ports: Array<{ containerPort: number }> = [],
			) => {
				this.systemPodSpecs.set(name, {
					metadata: {
						name,
						namespace: "kube-system",
						labels: { component: name, tier: "control-plane", ...labels },
					},
					spec: { nodeName, containers: [{ name, image, ports }] },
				});
			};
			// A name the cluster cannot resolve would otherwise go out as a real
			// request from the visitor's browser. This cluster has no way out.
			// eslint-disable-next-line @typescript-eslint/no-explicit-any
			(this.cluster.network as any).fetchDefault = async () => {
				throw new TypeError("fetch failed");
			};
			await this.cluster.init();
			this.cluster.servers.push(...servers);
			await this.controlPlaneHost.boot(this.cluster.ctx);
			this.watchCluster();
			this.installSchedulerGate();
			this.apiserverUp = true;
			this.emitChange();
		})();
		return this.apiserverStart;
	}

	/** The next machine that has not joined yet. */
	nextNode(): string | undefined {
		return WORKERS.find((n) => !this.joined.has(n));
	}

	/** Join the next machine. One at a time: a second click while one is joining is the same click. */
	joinNode(): Promise<void> {
		const server = this.workers.find((s) => s.name === this.nextNode());
		if (!server || !this.apiserverUp) return Promise.resolve();
		this.joining ??= this.join(server).finally(() => (this.joining = undefined));
		return this.joining;
	}

	/** kubeadm join: the kubelet registers its Node object and starts watching for pods. */
	private async join(server: Server): Promise<void> {
		// the kubelet asks its runtime whether the pod network is ready, and
		// refuses to start pods until it is
		const status = server.runtime.status.bind(server.runtime);
		server.runtime.status = async (ctx, verbose) => {
			const [response, err] = await status(ctx, verbose);
			const network = response.status?.conditions?.find((c) => c.type === "NetworkReady");
			if (network && !this.cniInstalled) {
				Object.assign(network, { status: false, reason: "NetworkPluginNotReady", message: NO_CNI });
			}
			return [response, err];
		};
		const body = structuredClone(server.node);
		this.setReadyCondition(body);
		await this.cluster.api.corev1.createNode({ body });
		await server.boot(this.cluster.ctx);
		this.joined.add(server.name);
		this.emitChange();
		// a CNI plugin installed while this node was joining will have missed it
		if (this.cniInstalled) await this.updateNode(server.name, (node) => this.setReadyCondition(node));
		await this.nudgePendingPods();
	}

	/** Installing a CNI plugin is what turns joined nodes Ready. */
	private async installCni(): Promise<void> {
		if (this.cniInstalled) return;
		this.cniInstalled = true;
		for (const server of this.workers.filter((s) => this.joined.has(s.name))) {
			await server.kubelet.updateRuntimeUp(this.cluster.ctx);
			await this.updateNode(server.name, (node) => this.setReadyCondition(node));
		}
		this.emitChange();
		await this.nudgePendingPods();
	}

	private setReadyCondition(node: V1Node): void {
		const ready = node.status?.conditions?.find((c) => c.type === "Ready");
		if (!ready) return;
		const on = this.cniInstalled;
		Object.assign(ready, {
			status: on ? "True" : "False",
			reason: on ? "KubeletReady" : "KubeletNotReady",
			message: on
				? "kubelet is posting ready status"
				: `container runtime network not ready: NetworkReady=false reason:NetworkPluginNotReady message:Network plugin returns error: ${NO_CNI}`,
			lastTransitionTime: this.cluster.clock.now(),
		});
	}

	/** Read, change, write back: again if someone else wrote in between. */
	private async updateNode(name: string, change: (node: V1Node) => void): Promise<void> {
		for (let attempt = 0; ; attempt++) {
			const node = await this.cluster.api.corev1.readNode({ name });
			change(node);
			try {
				await this.cluster.api.corev1.replaceNode({ name, body: node });
				return;
			} catch (err) {
				if (attempt >= 4) throw err;
			}
		}
	}

	/** Mirror the objects the room draws, the way any controller keeps its own cache. */
	private watchCluster(): void {

		const track = <T extends { metadata?: { name?: string; namespace?: string; resourceVersion?: string } }>(
			map: Map<string, T>,
		) => {
			return (type: "add" | "update" | "delete", obj: T) => {
				const name = obj.metadata?.name;
				if (!name) return;
				const rev = Number(obj.metadata?.resourceVersion ?? 0);
				if (rev > this.etcdRev) this.etcdRev = rev;
				if (type === "delete") map.delete(name);
				else map.set(name, obj);
				this.emitChange();
			};
		};

		const trackPods = track(this.pods);
		this.cluster.informer(
			"pods",
			(type: "add" | "update" | "delete", pod: V1Pod) => {
				const node = pod.spec?.nodeName;
				const image = pod.spec?.containers?.[0]?.image;
				if (node && image) {
					if (type === "delete") {
						// The pod is gone but its image stays on the node (image cache).
						if (!this.imageCache.has(node)) this.imageCache.set(node, new Set());
						this.imageCache.get(node)!.add(image);
					} else {
						// A new pod reuses the cached copy.
						this.imageCache.get(node)?.delete(image);
					}
				}
				trackPods(type, pod);
			},
			{ namespace: NS },
		);
		this.cluster.informer("pods", track(this.systemPods), { namespace: "kube-system" });
		this.cluster.informer("deployments", track(this.deployments), { namespace: NS });
		this.cluster.informer("services", track(this.services), { namespace: NS });
		this.cluster.informer("nodes", track(this.nodes));
		this.cluster.informer("endpointslices", track(this.endpointSlices), { namespace: NS });
		this.cluster.informer("events", (type, ev: CoreV1Event) => {
			if (type === "delete") return;
			const line: EventLine = {
				reason: ev.reason ?? "",
				message: ev.message ?? "",
				type: ev.type ?? "Normal",
				at: Date.now(),
				object: ev.involvedObject?.name,
			};
			if (!line.message) return;
			this.events.unshift(line);
			this.events.length = Math.min(this.events.length, 60);
			const rev = Number(ev.metadata?.resourceVersion ?? 0);
			if (rev > this.etcdRev) this.etcdRev = rev;
			this.emitChange();
		});

		this.cluster.on("response", (ev: NetworkResponseEvent) => this.onNetworkResponse(ev));
	}

	/**
	 * webernetes' scheduler ignores node.spec.unschedulable and the not-ready
	 * taint, so both are enforced here: bindings to a blocked node are redirected
	 * to the least loaded allowed node, or rejected (leaving the pod Pending) if
	 * none exists. It also holds a scheduler that is still shutting down to having
	 * been stopped. A Binding made by hand goes straight through, as it would.
	 * All in-process API clients share one prototype, so patching it also covers
	 * the scheduler's own client.
	 */
	private installSchedulerGate(): void {
		// eslint-disable-next-line @typescript-eslint/no-explicit-any
		const proto = Object.getPrototypeOf(this.cluster.api.corev1) as any;
		if (proto.__rackGate) return;
		proto.__rackGate = true;
		const origBind = proto.createNamespacedPodBinding;
		// eslint-disable-next-line @typescript-eslint/no-this-alias
		const sim = this;
		proto.createNamespacedPodBinding = async function (request: {
			body?: { target?: { name?: string } };
			__rackManual?: boolean;
		}) {
			if (request?.__rackManual) return origBind.call(this, request);
			if (!sim.wanted.has("scheduler")) throw new Error("kube-scheduler is stopped");
			const blocked = (n: string) => !sim.cniInstalled || sim.blockedNodes.has(n);
			const target = request?.body?.target?.name;
			if (target && blocked(target)) {
				const nodes: string[] = (await this.listNode()).items
					.map((n: { metadata?: { name?: string } }) => n.metadata?.name)
					.filter((n: string | undefined): n is string => !!n && !blocked(n));
				if (nodes.length === 0) throw new Error("no nodes are available");
				const pods = (await this.listPodForAllNamespaces()).items;
				const counts = new Map<string, number>(nodes.map((n) => [n, 0]));
				for (const p of pods) {
					const nn = p.spec?.nodeName;
					if (nn && counts.has(nn)) counts.set(nn, (counts.get(nn) ?? 0) + 1);
				}
				let best = nodes[0];
				for (const n of nodes) {
					if ((counts.get(n) ?? 0) < (counts.get(best) ?? 0)) best = n;
				}
				request = { ...request, body: { ...request.body, target: { ...request.body?.target, name: best } } };
			}
			return origBind.call(this, request);
		};
	}

	/** Re-trigger scheduling for Pending pods (e.g. after an uncordon). */
	private async nudgePendingPods(): Promise<void> {
		for (const pod of [...this.pods.values()].filter((p) => !p.spec?.nodeName)) {
			const name = pod.metadata?.name;
			if (!name) continue;
			try {
				const current = await this.cluster.api.corev1.readNamespacedPod({ name, namespace: NS });
				current.metadata!.annotations = {
					...current.metadata!.annotations,
					"rack.webernetes.dev/nudge": String(Date.now()),
				};
				await this.cluster.api.corev1.replaceNamespacedPod({ name, namespace: NS, body: current });
			} catch {
				// pod vanished; nothing to nudge
			}
		}
	}

	// ---------------------------------------------------------------- state helpers

	onChange(cb: () => void): void {
		this.changeListeners.add(cb);
	}

	onPulse(cb: (p: PulseInfo) => void): void {
		this.pulseListeners.add(cb);
	}

	private emitChange(): void {
		for (const cb of this.changeListeners) cb();
	}

	/**
	 * A response event's hop chain is the request's, reversed: it reads from the
	 * pod that answered back to whatever asked. So the first pod hop is the
	 * responder, and a second one is the caller — which is how a web pod calling
	 * the api Service is told apart from a request arriving from outside.
	 */
	private onNetworkResponse(ev: NetworkResponseEvent): void {
		const info: PulseInfo = {
			ok: !ev.error && (ev.response?.status ?? 500) < 400,
			latencyMs: ev.latencyMs,
			internal: false,
		};
		for (const hop of ev.chain) {
			if (hop.type === "pod") {
				const name = hop.resource.metadata?.name;
				if (!info.podName) info.podName = name;
				else if (name !== info.podName) info.fromPodName = name;
			}
			if (hop.type === "service") info.serviceName = hop.resource.metadata?.name;
			if (hop.type === "node") info.nodeName = hop.resource.metadata?.name;
		}
		if (!info.serviceName) return; // probes and node-only hops stay silent
		info.internal = info.fromPodName !== undefined;
		// Only top-level traffic is counted: east-west calls are a consequence of
		// the request that caused them, not extra load arriving at the front door.
		// A connection that failed outright is counted where the fetch throws.
		if (!info.internal && !ev.error) {
			this.stats[info.ok ? "ok" : "err"]++;
			this.noteOutcome(info.ok);
			this.latencies.push(ev.latencyMs);
			if (this.latencies.length > 12) this.latencies.shift();
			this.requestTimes.push(Date.now());
			while (this.requestTimes.length > 0 && this.requestTimes[0] < Date.now() - 5000) {
				this.requestTimes.shift();
			}
		}
		for (const cb of this.pulseListeners) cb(info);
		this.emitChange();
	}

	/**
	 * A restart count alone does not make a pod faulty: a liveness restart that
	 * comes back up is a pod that recovered. It is a crashloop while the
	 * container is not running and has already been restarted, or is backing off.
	 */
	podUiState(pod: V1Pod): PodUiState {
		if (pod.metadata?.deletionTimestamp) return "terminating";
		const cs = pod.status?.containerStatuses?.[0];
		const waitingReason = cs?.state?.waiting?.reason ?? "";
		if (waitingReason.includes("CrashLoop")) return "crashloop";
		if ((cs?.restartCount ?? 0) > 0 && !cs?.state?.running) return "crashloop";
		const ready = pod.status?.conditions?.some(
			(c) => c.type === "Ready" && c.status === "True",
		);
		return ready ? "ready" : "creating";
	}

	/**
	 * Whether the kubelet is currently failing this pod's liveness probe, read
	 * from its own events: an Unhealthy "Liveness probe failed" in the last few
	 * seconds with no container Started since. The status object carries no
	 * liveness result, so the events are the honest source.
	 */
	livenessFailing(podName: string): boolean {
		const recent = Date.now() - 6_000;
		for (const e of this.events) {
			if (e.object !== podName) continue;
			if (e.reason === "Started") return false;
			if (e.reason === "Unhealthy" && e.message.startsWith("Liveness")) return e.at >= recent;
		}
		return false;
	}

	restartsOf(pod: V1Pod | undefined): number {
		return pod?.status?.containerStatuses?.[0]?.restartCount ?? 0;
	}

	/** Why the container last stopped, e.g. "Error (exit 1)" — what kubectl describe shows as Last State. */
	lastTermination(pod: V1Pod | undefined): string | undefined {
		const t = pod?.status?.containerStatuses?.[0]?.lastState?.terminated;
		if (!t) return undefined;
		return `${t.reason ?? "Terminated"} (exit ${t.exitCode ?? "?"})`;
	}

	podsOnNode(nodeName: string): V1Pod[] {
		return [...this.pods.values()]
			.filter((p) => p.spec?.nodeName === nodeName)
			.sort((a, b) => (a.metadata?.name ?? "").localeCompare(b.metadata?.name ?? ""));
	}

	/** Ready endpoint pod names for a service, from its EndpointSlices. */
	endpointsOf(serviceName: string): Array<{ podName: string; ip: string; ready: boolean }> {
		const out: Array<{ podName: string; ip: string; ready: boolean }> = [];
		for (const slice of this.endpointSlices.values()) {
			const owner = slice.metadata?.ownerReferences?.[0]?.name ?? slice.metadata?.labels?.["kubernetes.io/service-name"];
			if (owner !== serviceName) continue;
			for (const ep of slice.endpoints ?? []) {
				out.push({
					podName: ep.targetRef?.name ?? "",
					ip: ep.addresses?.[0] ?? "",
					ready: ep.conditions?.ready === true,
				});
			}
		}
		return out.sort((a, b) => a.podName.localeCompare(b.podName));
	}

	pendingPodCount(): number {
		return [...this.pods.values()].filter((p) => !p.spec?.nodeName).length;
	}

	pendingPods(): V1Pod[] {
		return [...this.pods.values()]
			.filter((p) => !p.spec?.nodeName && !p.metadata?.deletionTimestamp)
			.sort((a, b) => (a.metadata?.name ?? "").localeCompare(b.metadata?.name ?? ""));
	}

	cachedImages(nodeName: string): string[] {
		return [...(this.imageCache.get(nodeName) ?? [])].sort();
	}

	avgLatency(): number {
		if (this.latencies.length === 0) return 0;
		return this.latencies.reduce((a, b) => a + b, 0) / this.latencies.length;
	}

	private noteOutcome(ok: boolean): void {
		const now = Date.now();
		this.recent.push({ t: now, ok });
		while (this.recent.length > 0 && this.recent[0].t < now - 10_000) this.recent.shift();
	}

	/** Share of front-door requests answered OK in the last 10 seconds, or undefined if there were none. */
	successRate(): number | undefined {
		const cutoff = Date.now() - 10_000;
		const live = this.recent.filter((r) => r.t >= cutoff);
		if (live.length === 0) return undefined;
		return live.filter((r) => r.ok).length / live.length;
	}

	qps(): number {
		return this.requestTimes.length / 5;
	}

	webImage(): string {
		const dep = this.deployments.get("web");
		return dep?.spec?.template?.spec?.containers?.[0]?.image ?? WEB_VERSIONS[0];
	}

	strategyOf(name: string): Strategy {
		return (this.deployments.get(name)?.spec?.strategy?.type as Strategy | undefined) ?? "RollingUpdate";
	}

	/** Rollout progress, as kubectl rollout status reads it off the Deployment's status. */
	rolloutOf(name: string): { desired: number; updated: number; ready: number; available: number; done: boolean } | undefined {
		const dep = this.deployments.get(name);
		if (!dep) return undefined;
		const desired = dep.spec?.replicas ?? 0;
		const st = dep.status ?? {};
		const updated = st.updatedReplicas ?? 0;
		const ready = st.readyReplicas ?? 0;
		const available = st.availableReplicas ?? 0;
		const total = st.replicas ?? 0;
		const observed = (st.observedGeneration ?? 0) >= (dep.metadata?.generation ?? 0);
		const done = observed && updated === desired && total === desired && available === desired;
		return { desired, updated, ready, available, done };
	}

	// ---------------------------------------------------------------- actions

	async applyPreset(id: string): Promise<void> {
		const preset = presets.find((p) => p.id === id);
		if (!preset) return;
		this.activePreset = id;
		if (!this.apiserverUp) return;
		await this.cluster.apply(preset.resources());
	}

	async deletePreset(id: string): Promise<void> {
		const preset = presets.find((p) => p.id === id);
		if (!preset || !this.apiserverUp) return;
		for (const [kind, name] of preset.owns) {
			try {
				if (kind === "Deployment") {
					await this.cluster.api.appsv1.deleteNamespacedDeployment({ name, namespace: NS });
				} else {
					await this.cluster.api.corev1.deleteNamespacedService({ name, namespace: NS });
				}
			} catch {
				// already gone
			}
		}
	}

	selectPreset(id: string): void {
		this.activePreset = id;
		this.emitChange();
	}

	async setReplicas(name: string, count: number): Promise<void> {
		const next = Math.max(0, Math.min(8, Math.round(count)));
		const dep = await this.cluster.api.appsv1.readNamespacedDeployment({ name, namespace: NS });
		if ((dep.spec?.replicas ?? 0) === next) return;
		dep.spec!.replicas = next;
		await this.cluster.api.appsv1.replaceNamespacedDeployment({ name, namespace: NS, body: dep });
	}

	async setWebImage(image: string): Promise<void> {
		const dep = await this.cluster.api.appsv1.readNamespacedDeployment({ name: "web", namespace: NS });
		dep.spec!.template!.spec!.containers![0].image = image;
		await this.cluster.api.appsv1.replaceNamespacedDeployment({ name: "web", namespace: NS, body: dep });
	}

	async setStrategy(name: string, type: Strategy): Promise<void> {
		const dep = await this.cluster.api.appsv1.readNamespacedDeployment({ name, namespace: NS });
		dep.spec!.strategy =
			type === "Recreate" ? { type: "Recreate" } : { type: "RollingUpdate", rollingUpdate: { maxSurge: 1, maxUnavailable: 1 } };
		await this.cluster.api.appsv1.replaceNamespacedDeployment({ name, namespace: NS, body: dep });
	}

	/**
	 * kubectl exec: run a command inside a pod's container. The commands are the
	 * image's own — every image here has the base set (cat, env, printenv, rm,
	 * sh -c, sleep, test, touch, true, false).
	 */
	async exec(podName: string, argv: string[]): Promise<{ exitCode: number; stdout: string; stderr: string }> {
		try {
			return await this.cluster.exec(NS, podName, undefined, argv);
		} catch (err) {
			return { exitCode: 126, stdout: "", stderr: `${err instanceof Error ? err.message : String(err)}\n` };
		}
	}

	/** Remove the file the liveness probe reads, so the kubelet sees the container fail and restarts it. */
	breakLiveness(podName: string): Promise<{ exitCode: number; stdout: string; stderr: string }> {
		return this.exec(podName, ["rm", LIVENESS_FILE]);
	}

	/** Resolves once the given service has a ready endpoint, or after the timeout. */
	async waitForEndpoints(serviceName: string, timeoutMs = 15_000): Promise<void> {
		const t0 = Date.now();
		while (Date.now() - t0 < timeoutMs) {
			if (this.endpointsOf(serviceName).some((e) => e.ready)) return;
			await new Promise((r) => window.setTimeout(r, 200));
		}
	}

	async rolloutRestart(name: string): Promise<void> {
		const dep = await this.cluster.api.appsv1.readNamespacedDeployment({ name, namespace: NS });
		const tmeta = (dep.spec!.template!.metadata ??= {});
		tmeta.annotations = {
			...tmeta.annotations,
			"kubectl.kubernetes.io/restartedAt": new Date().toISOString(),
		};
		await this.cluster.api.appsv1.replaceNamespacedDeployment({ name, namespace: NS, body: dep });
	}

	async killPod(name: string): Promise<void> {
		try {
			await this.cluster.api.corev1.deleteNamespacedPod({ name, namespace: NS });
		} catch {
			// already gone
		}
	}

	/** Manual scheduler: bind a Pending pod to a node by hand. */
	async bindPod(podName: string, nodeName: string): Promise<void> {
		try {
			const request = {
				name: podName,
				namespace: NS,
				body: {
					metadata: { name: podName },
					target: { apiVersion: "v1", kind: "Node", name: nodeName },
				},
				__rackManual: true,
			};
			// eslint-disable-next-line @typescript-eslint/no-explicit-any
			await (this.cluster.api.corev1 as any).createNamespacedPodBinding(request);
		} catch {
			// pod was scheduled or deleted in the meantime
		}
	}

	async setCordon(nodeName: string, cordoned: boolean): Promise<void> {
		if (cordoned) this.blockedNodes.add(nodeName);
		else this.blockedNodes.delete(nodeName);
		await this.updateNode(nodeName, (node) => {
			node.spec = { ...node.spec, unschedulable: cordoned };
		});
		if (!cordoned) await this.nudgePendingPods();
	}

	isCordoned(nodeName: string): boolean {
		return this.nodes.get(nodeName)?.spec?.unschedulable === true;
	}

	async drainNode(nodeName: string): Promise<void> {
		for (const pod of this.podsOnNode(nodeName)) {
			await this.killPod(pod.metadata?.name ?? "");
		}
	}

	async setNodePower(nodeName: string, on: boolean): Promise<void> {
		this.powered.set(nodeName, on);
		if (on) {
			await this.setCordon(nodeName, false);
		} else {
			await this.setCordon(nodeName, true);
			await this.drainNode(nodeName);
		}
		this.emitChange();
	}

	isPowered(nodeName: string): boolean {
		return this.powered.get(nodeName) !== false;
	}

	toggleFreeze(): void {
		if (!this.cluster) return;
		this.frozen = !this.frozen;
		if (this.frozen) this.cluster.pause();
		else this.cluster.resume();
		this.emitChange();
	}

	// ---------------------------------------------------------------- traffic

	setRps(rps: number): void {
		this.rps = Math.max(0, Math.min(20, Math.round(rps)));
		this.restartTrafficLoop();
		this.emitChange();
	}

	burst(count = 25): void {
		for (let i = 0; i < count; i++) {
			window.setTimeout(() => void this.sendRequest(), i * 45);
		}
	}

	private restartTrafficLoop(): void {
		if (this.trafficTimer !== undefined) {
			window.clearTimeout(this.trafficTimer);
			this.trafficTimer = undefined;
		}
		const tick = () => {
			if (this.rps <= 0) {
				this.trafficTimer = undefined;
				return;
			}
			void this.sendRequest();
			this.trafficTimer = window.setTimeout(tick, 1000 / this.rps);
		};
		if (this.rps > 0) this.trafficTimer = window.setTimeout(tick, 1000 / this.rps);
	}

	/** The node external traffic is sent to: a NodePort is open on every one of them. */
	ingressNode(): string | undefined {
		return [...this.nodes.keys()].sort().find((n) => this.isPowered(n));
	}

	private async sendRequest(): Promise<void> {
		if (this.frozen) return;
		const target = this.ingressNode();
		if (!target || !this.services.has("web-svc")) {
			this.stats.err++;
			this.noteOutcome(false);
			this.emitChange();
			return;
		}
		try {
			const res = await this.cluster.fetch(`http://${target}:31000/`);
			this.lastBody = res.body?.trim() ?? "";
		} catch {
			this.stats.err++;
			this.noteOutcome(false);
			this.emitChange();
		}
	}
}
