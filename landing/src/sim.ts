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
import { ApiImage, WebImage127, WebImage128rc } from "./images";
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
	/** The object the event is about, so a console can show only its own machine's. */
	object?: string;
}

const NS = "default";
const WEB_VERSIONS = ["web:1.27", "web:1.28-rc"];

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
	/** When false, the scheduler strip is in manual mode: pods stay Pending until bound by hand. */
	schedAuto = true;
	/** node → images seated in a slot with no pod (kill leaves the image cached; eject discards it). */
	imageCache = new Map<string, Set<string>>();
	activePreset = "p1";
	rps = 0;
	stats = { ok: 0, err: 0 };
	latencies: number[] = [];
	requestTimes: number[] = [];

	private changeListeners = new Set<() => void>();
	private pulseListeners = new Set<(p: PulseInfo) => void>();
	private trafficTimer: number | undefined;
	/** Nodes the scheduler must not bind to (cordoned or powered off). */
	private blockedNodes = new Set<string>();

	async boot(): Promise<void> {
		this.cluster = new Cluster({
			latencyProvider: newLatencyProvider({
				clusterNetworkRequestLatency: () => 4 + Math.random() * 18,
				clusterNetworkResponseLatency: () => 4 + Math.random() * 22,
			}),
		});
		this.cluster.registerImage(WebImage127);
		this.cluster.registerImage(WebImage128rc);
		this.cluster.registerImage(ApiImage);
		await this.cluster.init();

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
						// The pod is gone but its image stays seated in the slot (node image cache).
						if (!this.imageCache.has(node)) this.imageCache.set(node, new Set());
						this.imageCache.get(node)!.add(image);
					} else {
						// A new pod reuses the cached copy — the seated cassette becomes its tape.
						this.imageCache.get(node)?.delete(image);
					}
				}
				trackPods(type, pod);
			},
			{ namespace: NS },
		);
		this.cluster.informer("deployments", track(this.deployments), { namespace: NS });
		this.cluster.informer("services", track(this.services), { namespace: NS });
		this.cluster.informer("nodes", track(this.nodes));
		this.cluster.informer("endpointslices", track(this.endpointSlices), { namespace: NS });
		this.cluster.informer("events", (type, ev: CoreV1Event) => {
			if (type === "delete") return;
			const line = {
				reason: ev.reason ?? "",
				message: ev.message ?? "",
				object: ev.involvedObject?.name,
			};
			if (!line.message) return;
			this.events.unshift(line);
			this.events.length = Math.min(this.events.length, 24);
			const rev = Number(ev.metadata?.resourceVersion ?? 0);
			if (rev > this.etcdRev) this.etcdRev = rev;
			this.emitChange();
		});

		this.cluster.on("response", (ev: NetworkResponseEvent) => this.onNetworkResponse(ev));

		for (const server of this.cluster.servers) this.powered.set(server.name, true);
		this.installSchedulerGate();
		this.emitChange();
	}

	/**
	 * webernetes' scheduler ignores node.spec.unschedulable, so cordon/power-off
	 * are enforced here: bindings to a blocked node are redirected to the least
	 * loaded allowed node, or rejected (leaving the pod Pending) if none exists.
	 * All in-process API clients share one prototype, so patching it also covers
	 * the scheduler's own client.
	 */
	private installSchedulerGate(): void {
		const blocked = this.blockedNodes;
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
			if (!sim.schedAuto && !request?.__rackManual) {
				throw new Error("scheduler in manual mode — bind by hand");
			}
			const target = request?.body?.target?.name;
			if (target && blocked.has(target)) {
				const nodes: string[] = (await this.listNode()).items
					.map((n: { metadata?: { name?: string } }) => n.metadata?.name)
					.filter((n: string | undefined): n is string => !!n && !blocked.has(n));
				if (nodes.length === 0) {
					throw new Error(`0/${blocked.size} nodes are available: all cordoned`);
				}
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
		if (!info.internal) {
			this.stats[info.ok ? "ok" : "err"]++;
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

	podUiState(pod: V1Pod): PodUiState {
		if (pod.metadata?.deletionTimestamp) return "terminating";
		const cs = pod.status?.containerStatuses?.[0];
		const waitingReason = cs?.state?.waiting?.reason ?? "";
		if (waitingReason.includes("CrashLoop") || (cs?.restartCount ?? 0) > 1) return "crashloop";
		const ready = pod.status?.conditions?.some(
			(c) => c.type === "Ready" && c.status === "True",
		);
		return ready ? "ready" : "creating";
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

	qps(): number {
		return this.requestTimes.length / 5;
	}

	webImage(): string {
		const dep = this.deployments.get("web");
		return dep?.spec?.template?.spec?.containers?.[0]?.image ?? WEB_VERSIONS[0];
	}

	nextWebImage(): string {
		const current = this.webImage();
		const i = WEB_VERSIONS.indexOf(current);
		return WEB_VERSIONS[(i + 1) % WEB_VERSIONS.length];
	}

	// ---------------------------------------------------------------- actions

	async applyPreset(id: string): Promise<void> {
		const preset = presets.find((p) => p.id === id);
		if (!preset) return;
		this.activePreset = id;
		await this.cluster.apply(preset.resources());
	}

	async deletePreset(id: string): Promise<void> {
		const preset = presets.find((p) => p.id === id);
		if (!preset) return;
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

	setSchedAuto(on: boolean): void {
		this.schedAuto = on;
		if (on) void this.nudgePendingPods();
		this.emitChange();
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

	/** Eject a cached image copy from a node slot (image gc). */
	ejectImage(nodeName: string, image: string): void {
		this.imageCache.get(nodeName)?.delete(image);
		this.emitChange();
	}

	async setCordon(nodeName: string, cordoned: boolean): Promise<void> {
		if (cordoned) this.blockedNodes.add(nodeName);
		else this.blockedNodes.delete(nodeName);
		const node = await this.cluster.api.corev1.readNode({ name: nodeName });
		node.spec = { ...node.spec, unschedulable: cordoned };
		await this.cluster.api.corev1.replaceNode({ name: nodeName, body: node });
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
			this.emitChange();
			return;
		}
		try {
			await this.cluster.fetch(`http://${target}:31000/`);
		} catch {
			this.stats.err++;
			this.emitChange();
		}
	}
}
