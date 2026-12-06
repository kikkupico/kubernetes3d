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
	/** When false, the scheduler strip is in manual mode: pods stay Pending until bound by hand. */
	schedAuto = true;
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

	async boot(): Promise<void> {
		// ?seed=N makes the simulation's own randomness repeatable (pod names,
		// scheduling ties), which is handy when showing the same run twice.
		const seedParam = Number(new URLSearchParams(location.search).get("seed"));
		this.cluster = new Cluster({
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
		this.cluster.registerImage(WebImage127);
		this.cluster.registerImage(WebImage128rc);
		this.cluster.registerImage(WebImage129);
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
			this.noteOutcome(false);
			this.emitChange();
			return;
		}
		try {
			await this.cluster.fetch(`http://${target}:31000/`);
		} catch {
			this.stats.err++;
			this.noteOutcome(false);
			this.emitChange();
		}
	}
}
