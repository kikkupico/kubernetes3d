import {
	Cluster,
	type ClusterApplyResource,
	newLatencyProvider,
	type NetworkResponseEvent,
	parseQuantity,
	podRequests,
	Quantity,
	type V1DaemonSet,
	type V1Deployment,
	type V1ReplicaSet,
	type V1EndpointSlice,
	type V1Ingress,
	type V1IngressClass,
	type V1Job,
	type V1Lease,
	type V1Node,
	type V1Pod,
	type V1PodDisruptionBudget,
	type V1PersistentVolume,
	type V1PersistentVolumeClaim,
	type V1Service,
	type V1StatefulSet,
	type V1StorageClass,
	type V1VolumeAttachment,
	type CoreV1Event,
} from "@ngrok/webernetes";
import { ApiImage, BackupImage, DbImage, IngressControllerImage, NodeAgentImage, ProxyImage, WebImage127, WebImage128rc, WebImage129 } from "./images";
import { INGRESS_NODE_PORT, SHOP_HOST, presets, webDeployment, webService, webSidecarDeployment, webSidecarService } from "./manifests";

/** The web app's own container in a web pod: the one named web, else the first. */
function webContainer<T extends { name?: string }>(containers: T[] | undefined): T | undefined {
	return containers?.find((c) => c.name === "web") ?? containers?.[0];
}

/** What every node's machine has. */
const NODE_CAPACITY = { cpu: "4", memory: "8Gi" };

export type PodUiState = "ready" | "creating" | "crashloop" | "terminating" | "failed" | "completed";

/** How much of a node's cpu or memory its pods have requested, as kubectl describe node adds it up. */
export type Allocated = { requested: string; allocatable: string; percent: number };

export interface PulseInfo {
	/** The pod that answered. */
	podName?: string;
	/** The Service it was sent to. None when a pod calls another pod's IP itself, as an ingress controller does. */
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
	/** For a pod's event about one of its containers: that container, from fieldPath spec.containers{name}. */
	container?: string;
	/** That container is one of the pod's initContainers. */
	init?: boolean;
}

type V1Container = NonNullable<NonNullable<V1Pod["spec"]>["containers"]>[number];
type V1ContainerStatus = NonNullable<NonNullable<V1Pod["status"]>["containerStatuses"]>[number];

/**
 * The pod's main container: the first in its spec, which is the one kubectl
 * exec and logs default to. Not containerStatuses[0]: the kubelet lists those
 * by name, so in a pod with a sidecar that can be the sidecar.
 */
export function mainContainer(pod: V1Pod | undefined): V1Container | undefined {
	return pod?.spec?.containers?.[0];
}

/** A container's status, found by its name. */
export function containerStatus(pod: V1Pod | undefined, name: string | undefined): V1ContainerStatus | undefined {
	return [...(pod?.status?.containerStatuses ?? []), ...(pod?.status?.initContainerStatuses ?? [])].find((c) => c.name === name);
}

/** A native sidecar: an init container that is not waited for to finish, and keeps running. */
export const isSidecar = (c: V1Container): boolean => c.restartPolicy === "Always";

/** What a container is to its pod: one of its containers, an init container that runs to its end, or a native sidecar. */
export type ContainerKind = "container" | "init" | "sidecar";

/** Every container in the pod's spec, in the order the kubelet starts them, each with its status if the kubelet has posted one. */
export function containersOf(pod: V1Pod | undefined): Array<{ spec: V1Container; status: V1ContainerStatus | undefined; kind: ContainerKind }> {
	const of = (c: V1Container, kind: ContainerKind) => ({ spec: c, status: containerStatus(pod, c.name), kind });
	return [
		...(pod?.spec?.initContainers ?? []).map((c) => of(c, isSidecar(c) ? "sidecar" : "init")),
		...(pod?.spec?.containers ?? []).map((c) => of(c, "container")),
	];
}

/** Every image the pod's containers run, in spec order. */
export function imagesOf(pod: V1Pod | undefined): string[] {
	return containersOf(pod).map((c) => c.spec.image ?? "").filter(Boolean);
}

/** The READY column: ready containers / containers. Native sidecars count, other init containers do not. */
export function readyColumn(pod: V1Pod): string {
	const all = containersOf(pod).filter((c) => c.kind !== "init");
	return `${all.filter((c) => c.status?.ready).length}/${all.length || 1}`;
}

const isInitialized = (pod: V1Pod | undefined): boolean =>
	!!pod?.status?.conditions?.some((c) => c.type === "Initialized" && c.status === "True");

/**
 * The reason kubectl puts in a pod's STATUS column, from its containers: a
 * container that is waiting or has stopped names the pod's state, whichever
 * container it is, so a crashing sidecar shows as CrashLoopBackOff although
 * the app beside it runs. Until the init containers are done it is about the
 * one the pod has got to: Init:1/2, or Init: and why that one is not running.
 * Undefined when no container gives a reason.
 */
export function containerReason(pod: V1Pod | undefined): string | undefined {
	const inits = containersOf(pod).filter((c) => c.kind !== "container");
	// models printPod in kubernetes/pkg/printers/internalversion/printers.go
	const at = inits.findIndex(({ status: cs, kind }) => cs?.state?.terminated?.exitCode !== 0 && !(kind === "sidecar" && cs?.started));
	if (at !== -1 && !isInitialized(pod)) {
		const state = inits[at].status?.state;
		if (state?.terminated) return `Init:${state.terminated.reason ?? `ExitCode:${state.terminated.exitCode}`}`;
		const why = state?.waiting?.reason;
		return why && why !== "PodInitializing" ? `Init:${why}` : `Init:${at}/${inits.length}`;
	}
	const statuses = pod?.status?.containerStatuses ?? [];
	for (const cs of statuses) {
		if (cs.state?.waiting?.reason) return cs.state.waiting.reason;
		if (cs.state?.terminated?.reason) return cs.state.terminated.reason;
	}
	return statuses.some((cs) => cs.state?.running) ? "Running" : undefined;
}

/**
 * The steps a pod's start goes through, in the order the kubelet takes them:
 * bound to a node, its sandbox made (the pause container, holding the network
 * namespace, with an IP from CNI), the image on the node, the container
 * created and started inside the sandbox, then Ready.
 */
export const STARTUP_STEPS = ["scheduled", "sandbox", "image", "created", "started", "ready"] as const;
export type StartupStep = (typeof STARTUP_STEPS)[number];

/** What has been seen of one pod's start, on the cluster's clock (ms). */
export interface Startup {
	/** When the attach-detach controller attached the pod's network disk to its node. Unset if it already was. */
	attachedAt?: number;
	at: Partial<Record<StartupStep, number>>;
	/** When containerd began pulling; absent when the image was already on the node. */
	pullingAt?: number;
	/** The image was already on the node: Pulled came with no Pulling. */
	cached?: boolean;
	/** The pod came with its node in its spec: kube-scheduler had no part in it. */
	namedNode?: boolean;
}

/** One name a pod's resolver tried, and what CoreDNS said. */
export interface DnsTry {
	name: string;
	/** NOERROR, NXDOMAIN, SERVFAIL, or "no answer" when nothing listens on the kube-dns IP. */
	rcode: string;
	address?: string;
}

/** A lookup as the pod's resolver made it: the name asked for, then each name it tried in turn. */
export interface DnsLookup {
	from: string;
	name: string;
	tries: DnsTry[];
	at: number;
}

/** A pod's volume that comes from a claim. */
export interface PodVolume {
	/** Its name in the pod's spec. */
	name: string;
	claimName: string;
	claim: V1PersistentVolumeClaim | undefined;
	/** The volume the claim is bound to, if it is. */
	pv: V1PersistentVolume | undefined;
	mountPath: string | undefined;
	/** A network disk, which has to be attached to the pod's node first. */
	network: boolean;
	/** On the pod's node: attached there, or there all along if it is the node's own. */
	attached: boolean;
}

/** What a pod's /etc/resolv.conf says, as the kubelet wrote it. */
export interface ResolvConf {
	nameservers: string[];
	searches: string[];
	options: string[];
}

const NS = "default";
export const WEB_VERSIONS = ["web:1.27", "web:1.28-rc", "web:1.29"];
export type Strategy = "RollingUpdate" | "Recreate";

/** How the client gets in: web-svc's own NodePort, or the hostname an Ingress has rules for. */
export type Front = "nodeport" | "ingress";
/** The Service in front of the ingress controller. */
const INGRESS_SERVICE = "ingress-svc";
/** What the client asks the Ingress for, in turn: one path for each of its rules. */
const SHOP_PATHS = ["/", "/api"];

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
		"daemonset-controller",
		"job-controller",
		"disruption-controller",
		"ttl-after-finished-controller",
		"statefulset-controller",
		"pv-controller",
		"attach-detach-controller",
		"garbage-collector",
		"endpointslice-controller",
		"node-lifecycle-controller",
		"taint-eviction-controller",
		"pod-garbage-collector",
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

/**
 * How long a silent node goes unnoticed, and how long its pods are then left
 * alone. Real clusters take 50s and 5m; a room you watch is quicker.
 */
export const NODE_GRACE_MS = 5_000;
export const NODE_TOLERATION_MS = 10_000;
/** The rest of what looks after nodes, quickened to match. */
const NODE_CONTROLLERS = {
	nodeMonitorPeriodMs: 1_000,
	nodeMonitorGracePeriodMs: NODE_GRACE_MS,
	nodeStartupGracePeriodMs: NODE_GRACE_MS + 1_000,
	// one failed node's pods, then the next one's: 10s apart in a real cluster
	nodeEvictionRate: 0.5,
	podGCPeriodMs: 2_000,
	// the control plane's pods run on a machine that is no Node, and would be taken for orphans
	podGCQuarantineMs: Infinity,
};

/** Put on a node by a person, who has made sure that it is off. */
const OUT_OF_SERVICE = "node.kubernetes.io/out-of-service";
/** Kept on a node by the node lifecycle controller, after its Ready condition: False, or Unknown. */
const NOT_READY = "node.kubernetes.io/not-ready";
const UNREACHABLE = "node.kubernetes.io/unreachable";

type Server = Cluster["servers"][number];
type SystemPod = NonNullable<Parameters<Cluster["api"]["corev1"]["createNamespacedPod"]>[0]["body"]>;

/** How long kubectl drain waits before it asks again. */
const EVICTION_RETRY_MS = 5000;

interface Drain {
	/** By pod: what the API server answered last. */
	refused: Map<string, string>;
	stopped: boolean;
}

const sleep = (ms: number) => new Promise<void>((r) => window.setTimeout(r, ms));

/** The file every image writes at start and the liveness probe reads. Delete it and the kubelet restarts the container. */
export const LIVENESS_FILE = "/tmp/healthy";

/** How long a crashlooping container waits between restarts at most. Real clusters cap at 5m; a room you watch caps sooner. */
const MAX_BACKOFF_MS = 20_000;

/** What webernetes gives the kubelets it makes itself, for the ones made here when a node starts again. */
const KUBELET_CONFIGURATION = {
	syncFrequencyMs: 60_000,
	clusterDNS: ["10.96.0.10"],
	registryPullQPS: 5,
	registryBurst: 10,
	serializeImagePulls: true,
	maxParallelImagePulls: undefined,
	minimumGCAgeMs: 0,
	maxPerPodContainerCount: 1,
	maxContainerCount: -1,
	nodeStatusMaxImages: 50,
	nodeStatusUpdateFrequencyMs: 10_000,
	nodeStatusReportFrequencyMs: 5 * 60_000,
	// renewed four times as often: every second
	nodeLeaseDurationSeconds: 4,
	clusterDomain: "cluster.local",
	crashLoopBackOff: { maxContainerRestartPeriodMs: MAX_BACKOFF_MS },
	// nothing here changes only a running pod's annotations in a way the
	// kubelet must act on, so skip those syncs and save the cycles
	syncOnAnnotationOnlyChanges: false,
	manuallyTriggerReadinessProbeOnPodReconcile: true,
};

export class Sim {
	cluster!: Cluster;
	pods = new Map<string, V1Pod>();
	deployments = new Map<string, V1Deployment>();
	replicaSets = new Map<string, V1ReplicaSet>();
	services = new Map<string, V1Service>();
	statefulSets = new Map<string, V1StatefulSet>();
	daemonSets = new Map<string, V1DaemonSet>();
	jobs = new Map<string, V1Job>();
	budgets = new Map<string, V1PodDisruptionBudget>();
	/** The kubectl drain running for a node, if there is one. */
	private drains = new Map<string, Drain>();
	storageClasses = new Map<string, V1StorageClass>();
	claims = new Map<string, V1PersistentVolumeClaim>();
	volumes = new Map<string, V1PersistentVolume>();
	attachments = new Map<string, V1VolumeAttachment>();
	nodes = new Map<string, V1Node>();
	endpointSlices = new Map<string, V1EndpointSlice>();
	ingresses = new Map<string, V1Ingress>();
	ingressClasses = new Map<string, V1IngressClass>();
	events: EventLine[] = [];
	/**
	 * pod name → its start, built from what the cluster says: the pod's own
	 * fields (nodeName, podIP, the Ready condition) and the kubelet's events
	 * (Pulling, Pulled, Created, Started). Kept apart from `events`, which only
	 * holds the latest few for the whole cluster.
	 */
	startups = new Map<string, Startup>();
	/** The latest name lookups pods made, newest first, one per pod and name. */
	dnsLookups: DnsLookup[] = [];
	/**
	 * node → how long the node lifecycle controller has heard nothing from its
	 * kubelet (ms). Only while it is counting: it needs the API and itself running.
	 */
	silence = new Map<string, number>();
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
	/** Nodes whose kubelet and containers are really running. Follows `powered`; see settlePower(). */
	private alive = new Set<string>();
	private settlingPower = new Set<string>();
	/** The Lease each kubelet renews to show that it is alive. */
	private leases = new Map<string, V1Lease>();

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

	/** Whether the API answers: it takes kube-apiserver, and etcd behind it. */
	get apiOk(): boolean {
		return this.apiserverUp && this.wanted.has("etcd") && this.wanted.has("apiserver");
	}

	stateOf(id: ComponentId): ComponentState {
		if (id === "etcd") return !this.cluster ? "absent" : this.wanted.has(id) ? "up" : "off";
		if (id === "apiserver") {
			if (!this.apiserverStart) return "absent";
			return !this.wanted.has(id) ? "off" : this.apiserverUp ? "up" : "starting";
		}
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
		if (!this.apiOk) return this.apiserverUp && !this.wanted.has("etcd") ? "needs etcd" : "needs kube-apiserver";
		if (id === "dns" && !(this.cniInstalled && this.nodes.size > 0)) return "its pods need a Ready node";
		return undefined;
	}

	async start(id: ComponentId): Promise<void> {
		if (!this.everStarted.has(id) && id !== "dns" && this.blockedBy(id)) return;
		this.wanted.add(id);
		this.everStarted.add(id);
		this.emitChange();
		if (id === "etcd") this.startEtcd();
		else if (id === "apiserver") await this.startApiserver();
		else if (id === "cni") await this.installCni();
		else await this.settle(id);
		// a scheduler that could not bind while the API was away does not try again by itself
		if (!isProcess(id) && this.apiOk) await this.nudgePendingPods();
	}

	/**
	 * Stopping etcd or kube-apiserver cuts off storage (see cutOffStorage), so
	 * every request to the API fails while whatever is running runs on. The
	 * others are processes, and are deleted.
	 */
	async stop(id: ComponentId): Promise<void> {
		if (id === "cni" || !this.wanted.has(id)) return;
		if (!isProcess(id) && !this.apiserverUp) return;
		this.wanted.delete(id);
		this.emitChange();
		if (isProcess(id)) await this.settle(id);
	}

	/**
	 * Record each lookup a pod's resolver makes, name by name. webernetes'
	 * resolveDns walks the pod's search list the way glibc does: a name with
	 * fewer dots than ndots is tried with each search domain first, then as it
	 * is; it stops at the first answer. This is the same walk, step for step,
	 * with each try written down. Keep it in step with
	 * cluster/cni/network.ts resolveDns and dnsLookupCandidates.
	 */
	private watchDns(): void {
		// eslint-disable-next-line @typescript-eslint/no-explicit-any
		const net = this.cluster.network as any;
		net.resolveDns = async (origin: V1Pod | V1Node, name: string, type: "A" | "AAAA" | "CNAME" | "SRV" = "A") => {
			const conf = net.dnsConfigForOrigin(origin) as ResolvConf & { servers: string[] } | undefined;
			const server = conf?.servers[0];
			if (!server) return { rcode: "NXDOMAIN", answers: [] };
			const lookup: DnsLookup = { from: origin.metadata?.name ?? "", name, tries: [], at: Date.now() };
			if (origin.kind !== "Node" && origin.metadata?.namespace === NS) this.noteLookup(lookup);
			for (const candidate of lookupCandidates(name, conf.searches, conf.options)) {
				let response: { rcode: string; answers: Array<{ type: string; address?: string }> };
				try {
					response = await net.sendDns(`${server}:53`, { name: candidate, type });
				} catch (err) {
					lookup.tries.push({ name: candidate, rcode: "no answer" });
					throw err;
				}
				const a = response.answers.find((x) => x.type === "A");
				lookup.tries.push({ name: candidate, rcode: response.rcode, address: a?.address });
				if (response.rcode !== "NXDOMAIN" || response.answers.length > 0) return response;
			}
			return { rcode: "NXDOMAIN", answers: [] };
		};
	}

	private noteLookup(lookup: DnsLookup): void {
		this.dnsLookups = [lookup, ...this.dnsLookups.filter((l) => l.from !== lookup.from || l.name !== lookup.name)].slice(0, 8);
	}

	/** A pod's resolver settings: the kube-dns Service IP, its search domains, ndots. */
	resolvConfOf(pod: V1Pod | undefined): ResolvConf | undefined {
		const uid = pod?.metadata?.uid;
		// eslint-disable-next-line @typescript-eslint/no-explicit-any
		const conf = uid ? ((this.cluster.network as any).podDnsConfigsByUid?.get(uid) as (ResolvConf & { servers: string[] }) | undefined) : undefined;
		return conf ? { nameservers: [...conf.servers], searches: [...conf.searches], options: [...conf.options] } : undefined;
	}

	/**
	 * Every read and write any component makes ends in etcd's state, so refusing
	 * there is the API being down for all of them at once. Nothing is written
	 * meanwhile, so no watch misses anything, and they carry on afterwards.
	 */
	private cutOffStorage(): void {
		// eslint-disable-next-line @typescript-eslint/no-explicit-any
		const state = (this.cluster.etcd as any).stateRef;
		for (const op of ["range", "put", "delete", "txn"]) {
			const real = state[op].bind(state);
			state[op] = (...args: unknown[]) => {
				if (this.apiserverUp && !this.apiOk) {
					throw new Error(this.wanted.has("apiserver") ? "etcdserver: request timed out" : "connection refused");
				}
				return real(...args);
			};
		}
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
				if (!this.apiOk) {
					await sleep(300);
					continue;
				}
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
			kubeletConfiguration: KUBELET_CONFIGURATION,
			nodeCapacity: NODE_CAPACITY,
			nodeControllerConfiguration: NODE_CONTROLLERS,
			defaultTolerationSeconds: NODE_TOLERATION_MS / 1000,
			latencyProvider: newLatencyProvider({
				clusterNetworkRequestLatency: () => 4 + Math.random() * 18,
				clusterNetworkResponseLatency: () => 4 + Math.random() * 22,
			}),
		});
		for (const image of [WebImage127, WebImage128rc, WebImage129, ApiImage, ProxyImage, DbImage, BackupImage, NodeAgentImage, IngressControllerImage]) cluster.registerImage(image);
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
			this.cutOffStorage();
			this.watchDns();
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
		if (!server || !this.apiOk) return Promise.resolve();
		this.joining ??= this.join(server).finally(() => (this.joining = undefined));
		return this.joining;
	}

	/** kubeadm join: the kubelet registers its Node object and starts watching for pods. */
	private async join(server: Server): Promise<void> {
		this.reportNetwork(server);
		await server.register(this.cluster.ctx);
		await server.boot(this.cluster.ctx);
		this.joined.add(server.name);
		this.alive.add(server.name);
		this.powered.set(server.name, true);
		this.emitChange();
		if (this.cniInstalled) await this.waitUntil(() => this.isNodeReady(server.name));
	}

	/** The kubelet asks its runtime whether the pod network is ready, and refuses to start pods until it is. */
	private reportNetwork(server: Server): void {
		const status = server.runtime.status.bind(server.runtime);
		server.runtime.status = async (ctx, verbose) => {
			const [response, err] = await status(ctx, verbose);
			const network = response.status?.conditions?.find((c) => c.type === "NetworkReady");
			if (network && !this.cniInstalled) {
				Object.assign(network, { status: false, reason: "NetworkPluginNotReady", message: NO_CNI });
			}
			return [response, err];
		};
	}

	/** Installing a CNI plugin is what turns joined nodes Ready. */
	private async installCni(): Promise<void> {
		if (this.cniInstalled) return;
		this.cniInstalled = true;
		for (const server of this.workers.filter((s) => this.alive.has(s.name))) {
			await server.kubelet.updateRuntimeUp(this.cluster.ctx);
			await server.kubelet.syncNodeStatus(this.cluster.ctx);
		}
		this.emitChange();
	}

	private isNodeReady(nodeName: string): boolean {
		return this.nodes.get(nodeName)?.status?.conditions?.find((c) => c.type === "Ready")?.status === "True";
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
				if (node) {
					for (const image of imagesOf(pod)) {
						if (type === "delete") {
							// The pod is gone but its images stay on the node (image cache).
							if (!this.imageCache.has(node)) this.imageCache.set(node, new Set());
							this.imageCache.get(node)!.add(image);
						} else {
							// A new pod reuses the cached copy.
							this.imageCache.get(node)?.delete(image);
						}
					}
				}
				this.noteStartupFromPod(type, pod);
				trackPods(type, pod);
			},
			{ namespace: NS },
		);
		this.cluster.informer("pods", track(this.systemPods), { namespace: "kube-system" });
		this.cluster.informer("deployments", track(this.deployments), { namespace: NS });
		this.cluster.informer("replicasets", track(this.replicaSets), { namespace: NS });
		this.cluster.informer("services", track(this.services), { namespace: NS });
		this.cluster.informer("statefulsets", track(this.statefulSets), { namespace: NS });
		this.cluster.informer("daemonsets", track(this.daemonSets), { namespace: NS });
		this.cluster.informer("jobs", track(this.jobs), { namespace: NS });
		this.cluster.informer("poddisruptionbudgets", track(this.budgets), { namespace: NS });
		this.cluster.informer("storageclasses", track(this.storageClasses));
		this.cluster.informer("persistentvolumeclaims", track(this.claims), { namespace: NS });
		this.cluster.informer("persistentvolumes", track(this.volumes));
		this.cluster.informer("volumeattachments", track(this.attachments));
		const trackNodes = track(this.nodes);
		this.cluster.informer("nodes", (type: "add" | "update" | "delete", node: V1Node) => {
			const name = node.metadata?.name ?? "";
			const roomFor = (n: V1Node | undefined) => JSON.stringify([n?.spec?.unschedulable === true, n?.spec?.taints ?? []]);
			const changed = roomFor(node) !== roomFor(this.nodes.get(name));
			trackNodes(type, node);
			// a node that takes pods again is the scheduler's cue to try the pending ones
			if (changed && type !== "delete") void this.nudgePendingPods();
		});
		// Renewed every second by every kubelet, and drawn only when one stops: no render of its own.
		this.cluster.informer("leases", (type: "add" | "update" | "delete", lease: V1Lease) => {
			const name = lease.metadata?.name ?? "";
			if (type === "delete") this.leases.delete(name);
			else this.leases.set(name, lease);
			this.etcdRev = Math.max(this.etcdRev, Number(lease.metadata?.resourceVersion ?? 0));
		}, { namespace: "kube-node-lease" });
		this.cluster.informer("endpointslices", track(this.endpointSlices), { namespace: NS });
		this.cluster.informer("ingresses", track(this.ingresses), { namespace: NS });
		this.cluster.informer("ingressclasses", track(this.ingressClasses));
		this.cluster.informer("events", (type, ev: CoreV1Event) => {
			if (type === "delete") return;
			const line: EventLine = {
				reason: ev.reason ?? "",
				message: ev.message ?? "",
				type: ev.type ?? "Normal",
				at: Date.now(),
				object: ev.involvedObject?.name,
				container: /^spec\.(?:initC|c)ontainers\{(.+)\}$/.exec(ev.involvedObject?.fieldPath ?? "")?.[1],
				init: ev.involvedObject?.fieldPath?.startsWith("spec.initContainers"),
			};
			if (!line.message) return;
			if (ev.involvedObject?.kind === "Pod" && ev.involvedObject.namespace === NS) this.noteStartupFromEvent(line);
			this.events.unshift(line);
			this.events.length = Math.min(this.events.length, 60);
			const rev = Number(ev.metadata?.resourceVersion ?? 0);
			if (rev > this.etcdRev) this.etcdRev = rev;
			this.emitChange();
		});

		this.cluster.on("response", (ev: NetworkResponseEvent) => this.onNetworkResponse(ev));
	}

	/**
	 * Holds a scheduler that is still shutting down to having been stopped: its
	 * Bindings are refused. A Binding made by hand goes straight through, as it
	 * would. Which node a pod may go to is the scheduler's own business: it reads
	 * cordons, taints and volume node affinity from the API.
	 * All in-process API clients share one prototype, so patching it also covers
	 * the scheduler's own client.
	 */
	private installSchedulerGate(): void {
		// eslint-disable-next-line @typescript-eslint/no-explicit-any
		const proto = Object.getPrototypeOf(this.cluster.api.corev1) as any;
		if (proto.__rackGate) return;
		proto.__rackGate = true;
		// a component that cannot record an event drops it and carries on; here the
		// failure would otherwise stop what it was in the middle of
		const origEvent = proto.createNamespacedEvent;
		proto.createNamespacedEvent = function (request: { body: unknown }, ...rest: unknown[]) {
			return Promise.resolve(origEvent.call(this, request, ...rest)).catch(() => request.body);
		};
		const origBind = proto.createNamespacedPodBinding;
		// eslint-disable-next-line @typescript-eslint/no-this-alias
		const sim = this;
		proto.createNamespacedPodBinding = async function (request: { __rackManual?: boolean }) {
			if (request?.__rackManual) return origBind.call(this, request);
			if (!sim.wanted.has("scheduler")) throw new Error("kube-scheduler is stopped");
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
		// probes and node-only hops stay silent; a pod calling a pod's IP directly is traffic
		if (!info.serviceName && !info.fromPodName) return;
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
		// a load test is too much to draw: a request every so often stands for the rest
		const now = Date.now();
		if (!this.loading || now - this.drawnAt > 60) {
			this.drawnAt = now;
			for (const cb of this.pulseListeners) cb(info);
		}
		this.emitChange();
	}

	private startupOf(podName: string): Startup {
		let s = this.startups.get(podName);
		if (!s) this.startups.set(podName, (s = { at: {} }));
		return s;
	}

	/** Only the first time counts: a restart creates and starts the container again, in the same sandbox. */
	private markStartup(s: Startup, step: StartupStep): void {
		if (s.at[step] === undefined) s.at[step] = this.cluster.clock.now().getTime();
	}

	private noteStartupFromPod(type: "add" | "update" | "delete", pod: V1Pod): void {
		const name = pod.metadata?.name;
		if (!name) return;
		if (type === "delete") {
			this.startups.delete(name);
			return;
		}
		const s = this.startupOf(name);
		if (type === "add" && pod.spec?.nodeName && s.at.scheduled === undefined) s.namedNode = true;
		if (pod.spec?.nodeName) this.markStartup(s, "scheduled");
		// the IP is the sandbox's: CNI gave it to the pause container's network namespace
		if (pod.status?.podIP) this.markStartup(s, "sandbox");
		if (pod.status?.conditions?.some((c) => c.type === "Ready" && c.status === "True")) this.markStartup(s, "ready");
	}

	private noteStartupFromEvent(e: EventLine): void {
		if (!e.object) return;
		const s = this.startupOf(e.object);
		const now = this.cluster.clock.now().getTime();
		if (e.init) {
			// the steps are the app container's; an init container's event only says there is a sandbox
			if (["Pulling", "Pulled", "Created", "Started"].includes(e.reason)) this.markStartup(s, "sandbox");
			return;
		}
		switch (e.reason) {
			case "Scheduled":
				s.namedNode = false;
				this.markStartup(s, "scheduled");
				break;
			case "SuccessfulAttachVolume":
				s.attachedAt ??= now;
				break;
			case "Pulling":
				// the kubelet pulls only once the sandbox exists, so it is there by now
				this.markStartup(s, "sandbox");
				s.pullingAt ??= now;
				break;
			case "Pulled":
				this.markStartup(s, "sandbox");
				if (s.at.image === undefined) s.cached = s.pullingAt === undefined;
				this.markStartup(s, "image");
				break;
			case "Created":
				this.markStartup(s, "created");
				break;
			case "Started":
				this.markStartup(s, "started");
				break;
		}
	}

	/** The step a pod is on: the first one not yet seen, or undefined once it has been Ready. */
	startupStep(podName: string): StartupStep | undefined {
		const s = this.startups.get(podName);
		return STARTUP_STEPS.find((step) => s?.at[step] === undefined);
	}

	/** The kubelet would not take the pod: it is Failed, and no sandbox was ever made for it. */
	refused(pod: V1Pod): boolean {
		return this.podUiState(pod) === "failed" && !pod.status?.podIP && !pod.status?.containerStatuses?.length;
	}

	/**
	 * A restart count alone does not make a pod faulty: a liveness restart that
	 * comes back up is a pod that recovered. It is a crashloop while the
	 * container is not running and has already been restarted, or is backing off.
	 */
	podUiState(pod: V1Pod): PodUiState {
		if (pod.metadata?.deletionTimestamp) return "terminating";
		// it will not run again, or, like a pod its kubelet refused, never did
		if (pod.status?.phase === "Failed") return "failed";
		// every container has done its work and stopped, and none will run again
		if (pod.status?.phase === "Succeeded") return "completed";
		// any one container backing off makes the pod a crashloop, sidecar or not
		for (const cs of [...(pod.status?.initContainerStatuses ?? []), ...(pod.status?.containerStatuses ?? [])]) {
			if ((cs.state?.waiting?.reason ?? "").includes("CrashLoop")) return "crashloop";
			// an init container that got there after a few tries is done, not failing
			if (cs.state?.terminated?.exitCode === 0) continue;
			if ((cs.restartCount ?? 0) > 0 && !cs.state?.running) return "crashloop";
		}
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
	livenessFailing(podName: string, container?: string): boolean {
		const recent = Date.now() - 6_000;
		for (const e of this.events) {
			if (e.object !== podName) continue;
			if (container !== undefined && e.container !== undefined && e.container !== container) continue;
			if (e.reason === "Started") return false;
			if (e.reason === "Unhealthy" && e.message.startsWith("Liveness")) return e.at >= recent;
		}
		return false;
	}

	/**
	 * The RESTARTS column: kubectl adds up every container's restarts. While a
	 * pod initializes that is its init containers'; after, its containers' and sidecars'.
	 */
	restartsOf(pod: V1Pod | undefined): number {
		const sidecars = new Set((pod?.spec?.initContainers ?? []).filter(isSidecar).map((c) => c.name));
		const inits = pod?.status?.initContainerStatuses ?? [];
		const counted = inits.length > 0 && !isInitialized(pod) ? inits : [...inits.filter((cs) => sidecars.has(cs.name)), ...(pod?.status?.containerStatuses ?? [])];
		return counted.reduce((n, cs) => n + (cs.restartCount ?? 0), 0);
	}

	/**
	 * Why a container last stopped, e.g. "Error (exit 1)": what kubectl describe
	 * shows as its Last State. The main container's unless one is named.
	 */
	lastTermination(pod: V1Pod | undefined, container = mainContainer(pod)?.name): string | undefined {
		// with no spec to name the main container, a lone status is the one
		const statuses = pod?.status?.containerStatuses ?? [];
		const cs = container !== undefined ? containerStatus(pod, container) : statuses.length === 1 ? statuses[0] : undefined;
		const t = cs?.lastState?.terminated;
		if (!t) return undefined;
		return `${t.reason ?? "Terminated"} (exit ${t.exitCode ?? "?"})`;
	}

	podsOnNode(nodeName: string): V1Pod[] {
		return [...this.pods.values()]
			.filter((p) => p.spec?.nodeName === nodeName)
			.sort((a, b) => (a.metadata?.name ?? "").localeCompare(b.metadata?.name ?? ""));
	}

	/** Requests on a node, against what it has. A pod that has finished no longer counts; one still Terminating does. */
	allocated(nodeName: string, resource: "cpu" | "memory"): Allocated {
		const [has] = parseQuantity(this.nodes.get(nodeName)?.status?.allocatable?.[resource] ?? "0");
		let sum: Quantity | undefined;
		for (const pod of this.podsOnNode(nodeName)) {
			if (["Succeeded", "Failed"].includes(pod.status?.phase ?? "")) continue;
			const asks = podRequests(pod).get(resource);
			if (asks) sum = sum?.add(asks) ?? asks;
		}
		const total = has?.milliValue() ?? 0;
		return {
			requested: sum?.toString() ?? "0",
			allocatable: has?.toString() ?? "0",
			percent: total > 0 ? Math.floor(((sum?.milliValue() ?? 0) / total) * 100) : 0,
		};
	}

	/** The network disks: volumes a driver keeps outside the cluster. A node-local volume is not one. */
	disks(): V1PersistentVolume[] {
		return [...this.volumes.values()]
			.filter((pv) => !!pv.spec?.csi)
			.sort((a, b) => (a.spec?.claimRef?.name ?? "").localeCompare(b.spec?.claimRef?.name ?? ""));
	}

	/** The nodes a volume is attached to now, from its VolumeAttachments. */
	attachedTo(pvName: string): string[] {
		return [...this.attachments.values()]
			.filter((va) => va.spec.source.persistentVolumeName === pvName && va.status?.attached)
			.map((va) => va.spec.nodeName)
			.sort();
	}

	/** Pods that use a claim, Terminating ones included: until a pod is gone its volume is still its. */
	podsUsingClaim(claim: string): V1Pod[] {
		return [...this.pods.values()].filter((p) => p.spec?.volumes?.some((v) => v.persistentVolumeClaim?.claimName === claim));
	}

	/** The pod's volumes that come from claims, followed to the PersistentVolume each is bound to. */
	claimVolumesOf(pod: V1Pod | undefined): PodVolume[] {
		return (pod?.spec?.volumes ?? []).flatMap((v) => {
			const claimName = v.persistentVolumeClaim?.claimName;
			if (!claimName) return [];
			const claim = this.claims.get(claimName);
			const pv = claim?.spec?.volumeName ? this.volumes.get(claim.spec.volumeName) : undefined;
			const mountPath = pod?.spec?.containers.flatMap((c) => c.volumeMounts ?? []).find((m) => m.name === v.name)?.mountPath;
			const node = pod?.spec?.nodeName;
			const network = !!pv?.spec?.csi;
			const attached = !!node && !!pv && (!network || this.attachedTo(pv.metadata?.name ?? "").includes(node));
			return [{ name: v.name, claimName, claim, pv, mountPath, network, attached }];
		});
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
		return webContainer(dep?.spec?.template?.spec?.containers)?.image ?? WEB_VERSIONS[0];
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
				} else if (kind === "StatefulSet") {
					await this.cluster.api.appsv1.deleteNamespacedStatefulSet({ name, namespace: NS });
				} else if (kind === "StorageClass") {
					await this.cluster.api.storagev1.deleteStorageClass({ name });
				} else if (kind === "Ingress") {
					await this.cluster.api.networkingv1.deleteNamespacedIngress({ name, namespace: NS });
				} else if (kind === "IngressClass") {
					await this.cluster.api.networkingv1.deleteIngressClass({ name });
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

	/** kubectl scale statefulset. */
	async scaleStatefulSet(name: string, count: number): Promise<void> {
		const set = await this.cluster.api.appsv1.readNamespacedStatefulSet({ name, namespace: NS });
		set.spec!.replicas = Math.max(0, Math.round(count));
		await this.cluster.api.appsv1.replaceNamespacedStatefulSet({ name, namespace: NS, body: set });
	}

	/** kubectl set resources deployment NAME --requests=cpu=N. Part of the pod template, so it makes a new rollout. */
	async setCpuRequest(name: string, cpu: string): Promise<void> {
		const dep = await this.cluster.api.appsv1.readNamespacedDeployment({ name, namespace: NS });
		for (const c of dep.spec!.template!.spec!.containers) c.resources = { ...c.resources, requests: { ...c.resources?.requests, cpu } };
		await this.cluster.api.appsv1.replaceNamespacedDeployment({ name, namespace: NS, body: dep });
	}

	async setWebImage(image: string): Promise<void> {
		const dep = await this.cluster.api.appsv1.readNamespacedDeployment({ name: "web", namespace: NS });
		// the app's container, by name: with the sidecar there is more than one
		webContainer(dep.spec!.template!.spec!.containers)!.image = image;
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
	async exec(podName: string, argv: string[], container?: string): Promise<{ exitCode: number; stdout: string; stderr: string }> {
		try {
			// like kubectl, default to the pod's first container when none is named
			const name = container ?? mainContainer(this.pods.get(podName))?.name;
			return await this.cluster.exec(NS, podName, name, argv);
		} catch (err) {
			return { exitCode: 126, stdout: "", stderr: `${err instanceof Error ? err.message : String(err)}\n` };
		}
	}

	/** Remove the file the liveness probe reads, so the kubelet sees the container fail and restarts it. */
	breakLiveness(podName: string, container?: string): Promise<{ exitCode: number; stdout: string; stderr: string }> {
		return this.exec(podName, ["rm", LIVENESS_FILE], container);
	}

	/**
	 * Give each web pod a proxy sidecar, the safe way round: the Deployment
	 * first, so every pod has the proxy before anything sends to it, and only
	 * then web-svc, pointed at the proxy's port. kubectl apply -f with both in
	 * one file would switch the Service while old pods still had no proxy.
	 */
	async addWebSidecar(): Promise<void> {
		this.selectPreset("p4");
		await this.cluster.apply([webSidecarDeployment(this.webImage())]);
		await this.waitForRollout("web", (c) => c.some((x) => x.name === "proxy"));
	}

	/** Point web-svc at the proxy sidecar: the second half of addWebSidecar. */
	async routeWebToSidecar(): Promise<void> {
		await this.cluster.apply([webSidecarService]);
	}

	/** Back to web.yaml, the other way round: the Service off the proxy first, then the pods without it. */
	async removeWebSidecar(): Promise<void> {
		this.selectPreset("p3");
		await this.cluster.apply([webService]);
		await this.cluster.apply([webDeployment(this.webImage())]);
	}

	/**
	 * Resolves once every pod of an app runs the new template, as `has` tells
	 * it from the pod's containers, is ready, and the old ones are gone; or
	 * after the timeout. Read from the pods, not the Deployment's status:
	 * straight after a write that status still describes the last rollout.
	 */
	async waitForRollout(
		name: string,
		has: (containers: Array<{ name: string; image?: string }>) => boolean = () => true,
		timeoutMs = 40_000,
	): Promise<void> {
		const t0 = Date.now();
		while (Date.now() - t0 < timeoutMs) {
			const want = this.deployments.get(name)?.spec?.replicas ?? 0;
			const pods = [...this.pods.values()].filter((p) => p.metadata?.labels?.app === name);
			if (pods.length === want && pods.every((p) => has(p.spec?.containers ?? []) && this.podUiState(p) === "ready")) return;
			await new Promise((r) => window.setTimeout(r, 200));
		}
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

	/** kubectl rollout restart daemonset/NAME. */
	async restartDaemonSet(name: string): Promise<void> {
		const set = await this.cluster.api.appsv1.readNamespacedDaemonSet({ name, namespace: NS });
		const tmeta = (set.spec!.template.metadata ??= {});
		tmeta.annotations = { ...tmeta.annotations, "kubectl.kubernetes.io/restartedAt": new Date().toISOString() };
		await this.cluster.api.appsv1.replaceNamespacedDaemonSet({ name, namespace: NS, body: set });
	}

	/** kubectl delete daemonset NAME; its pods go with it. */
	async deleteDaemonSet(name: string): Promise<void> {
		try {
			await this.cluster.api.appsv1.deleteNamespacedDaemonSet({ name, namespace: NS });
		} catch {
			// already gone
		}
	}

	/** kubectl delete pdb NAME */
	async deleteBudget(name: string): Promise<void> {
		try {
			await this.cluster.api.policyv1.deleteNamespacedPodDisruptionBudget({ name, namespace: NS });
		} catch {
			// already gone
		}
	}

	/** kubectl delete job NAME. kubectl asks for its pods to go too; the API by itself would leave them. */
	async deleteJob(name: string): Promise<void> {
		try {
			await this.cluster.api.batchv1.deleteNamespacedJob({ name, namespace: NS, propagationPolicy: "Background" });
		} catch {
			// already gone
		}
	}

	/** kubectl scale rs: change a ReplicaSet's replicas directly, behind its Deployment's back. */
	async scaleReplicaSet(name: string, count: number): Promise<void> {
		const rs = await this.cluster.api.appsv1.readNamespacedReplicaSet({ name, namespace: NS });
		rs.spec!.replicas = Math.max(0, Math.min(8, Math.round(count)));
		await this.cluster.api.appsv1.replaceNamespacedReplicaSet({ name, namespace: NS, body: rs });
	}

	/**
	 * kubectl label pod NAME app=VALUE --overwrite: a pod whose labels no longer
	 * match its ReplicaSet's selector is released by it (and left running).
	 */
	async relabelPod(name: string, app: string): Promise<void> {
		const pod = await this.cluster.api.corev1.readNamespacedPod({ name, namespace: NS });
		pod.metadata!.labels = { ...pod.metadata?.labels, app };
		await this.cluster.api.corev1.replaceNamespacedPod({ name, namespace: NS, body: pod });
	}

	async killPod(name: string): Promise<void> {
		try {
			await this.cluster.api.corev1.deleteNamespacedPod({ name, namespace: NS });
		} catch {
			// already gone
		}
	}

	/** kubectl apply -f, for objects that are not one of the board's manifests. */
	async apply(resources: ClusterApplyResource[]): Promise<void> {
		if (this.apiserverUp) await this.cluster.apply(resources);
	}

	/** Resolves once `done` holds, or after the timeout. */
	async waitUntil(done: () => boolean, timeoutMs = 20_000): Promise<void> {
		const t0 = Date.now();
		while (!done() && Date.now() - t0 < timeoutMs) await sleep(100);
	}

	/** kubectl delete service. */
	async deleteService(name: string): Promise<void> {
		try {
			await this.cluster.api.corev1.deleteNamespacedService({ name, namespace: NS });
		} catch {
			// already gone
		}
	}

	/** kubectl delete deployment. */
	async deleteDeployment(name: string): Promise<void> {
		try {
			await this.cluster.api.appsv1.deleteNamespacedDeployment({ name, namespace: NS });
		} catch {
			// already gone
		}
	}

	/** kubectl delete storageclass. Disks already made from it stay. */
	async deleteStorageClass(name: string): Promise<void> {
		try {
			await this.cluster.api.storagev1.deleteStorageClass({ name });
		} catch {
			// already gone
		}
	}

	/** kubectl delete pvc. A claim a pod still uses stays, Terminating, until no pod does. */
	async deleteClaim(name: string): Promise<void> {
		try {
			await this.cluster.api.corev1.deleteNamespacedPersistentVolumeClaim({ name, namespace: NS });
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
		await this.updateNode(nodeName, (node) => {
			node.spec = { ...node.spec, unschedulable: cordoned };
		});
	}

	isCordoned(nodeName: string): boolean {
		return this.nodes.get(nodeName)?.spec?.unschedulable === true;
	}

	/** kubectl label nodes <node> key=value, or key- without a value. */
	async labelNode(nodeName: string, key: string, value?: string): Promise<void> {
		await this.updateNode(nodeName, (node) => {
			const { [key]: _old, ...labels } = node.metadata?.labels ?? {};
			node.metadata = { ...node.metadata, labels: value === undefined ? labels : { ...labels, [key]: value } };
		});
	}

	/** kubectl taint nodes <node> key=value:NoSchedule, or key- without a value. */
	async taintNode(nodeName: string, key: string, value?: string): Promise<void> {
		await this.updateNode(nodeName, (node) => {
			const taints = (node.spec?.taints ?? []).filter((t) => t.key !== key);
			if (value !== undefined) taints.push({ key, value, effect: "NoSchedule" });
			node.spec = { ...node.spec, taints: taints.length > 0 ? taints : undefined };
		});
	}

	/** Taints put on a node by hand: not those the control plane keeps for its state. */
	taintsOf(nodeName: string): string[] {
		return this.allTaintsOf(nodeName).filter((t) => !t.startsWith("node.kubernetes.io/"));
	}

	/** Every taint on a node, as kubectl describe writes them. */
	allTaintsOf(nodeName: string): string[] {
		return (this.nodes.get(nodeName)?.spec?.taints ?? []).map((t) => `${t.key}${t.value ? `=${t.value}` : ""}:${t.effect}`);
	}

	/** What kube-scheduler last said about a pod it found no node for, from its FailedScheduling event. */
	schedulingFailure(podName: string): string | undefined {
		return this.events.find((e) => e.object === podName && e.reason === "FailedScheduling")?.message;
	}

	/** kubectl taint nodes <node> node.kubernetes.io/out-of-service=nodeshutdown:NoExecute, or the same with a - to take it off. */
	async setOutOfService(nodeName: string, on: boolean): Promise<void> {
		await this.updateNode(nodeName, (node) => {
			const taints = (node.spec?.taints ?? []).filter((t) => t.key !== OUT_OF_SERVICE);
			if (on) taints.push({ key: OUT_OF_SERVICE, value: "nodeshutdown", effect: "NoExecute" });
			node.spec = { ...node.spec, taints: taints.length > 0 ? taints : undefined };
		});
	}

	isOutOfService(nodeName: string): boolean {
		return this.nodes.get(nodeName)?.spec?.taints?.some((t) => t.key === OUT_OF_SERVICE) === true;
	}

	/**
	 * What kubectl drain --ignore-daemonsets would remove. A DaemonSet's pods stay:
	 * a cordon doesn't keep them out, so their controller would put them straight back.
	 */
	drainablePods(nodeName: string): V1Pod[] {
		return this.podsOnNode(nodeName).filter((p) => !p.metadata?.ownerReferences?.some((o) => o.controller && o.kind === "DaemonSet"));
	}

	/**
	 * kubectl drain --ignore-daemonsets: cordon first, then evict. Without the cordon the
	 * ReplicaSet's replacements could be scheduled straight back onto the node being drained.
	 * An eviction, unlike a delete, can be refused by a PodDisruptionBudget. kubectl then
	 * tries again every 5 seconds, for as long as it takes. Resolves when the pods are gone,
	 * or when the drain is stopped.
	 */
	async drainNode(nodeName: string): Promise<void> {
		this.stopDrain(nodeName);
		const drain: Drain = { refused: new Map(), stopped: false };
		this.drains.set(nodeName, drain);
		this.emitChange();
		try {
			if (!this.isCordoned(nodeName)) await this.setCordon(nodeName, true);
			await Promise.all(this.drainablePods(nodeName).map((pod) => this.evictPod(pod, drain)));
		} finally {
			if (this.drains.get(nodeName) === drain) this.drains.delete(nodeName);
			this.emitChange();
		}
	}

	/** Ctrl-C on a kubectl drain. The node stays cordoned, and what was evicted stays evicted. */
	stopDrain(nodeName: string): void {
		const drain = this.drains.get(nodeName);
		if (!drain) return;
		drain.stopped = true;
		this.drains.delete(nodeName);
		this.emitChange();
	}

	isDraining(nodeName: string): boolean {
		return this.drains.has(nodeName);
	}

	/** The pods a drain is waiting to evict, and what the API server said about each. */
	refusedEvictions(nodeName: string): ReadonlyMap<string, string> {
		return this.drains.get(nodeName)?.refused ?? new Map();
	}

	private async evictPod(pod: V1Pod, drain: Drain): Promise<void> {
		const name = pod.metadata?.name ?? "";
		const isThere = () => this.pods.get(name)?.metadata?.uid === pod.metadata?.uid;
		while (!drain.stopped && isThere()) {
			try {
				await this.cluster.api.corev1.createNamespacedPodEviction({ name, namespace: NS, body: { metadata: { name, namespace: NS } } });
				break;
			} catch (err) {
				const { code, body } = err as { code?: number; body?: { message?: string } };
				// already gone, or nobody to ask: only "too many requests" is worth another try
				if (code !== 429) return;
				drain.refused.set(name, body?.message ?? "");
				this.emitChange();
			}
			const next = Date.now() + EVICTION_RETRY_MS;
			while (!drain.stopped && isThere() && Date.now() < next) await sleep(100);
		}
		if (drain.refused.delete(name)) this.emitChange();
		while (!drain.stopped && isThere()) await sleep(100);
	}

	/**
	 * Cut a node's power, or give it back. Nobody is told: the kubelet and every
	 * container on it are gone in the same moment, and what the cluster does
	 * about it is up to the cluster.
	 */
	async setNodePower(nodeName: string, on: boolean): Promise<void> {
		this.powered.set(nodeName, on);
		this.emitChange();
		if (this.settlingPower.has(nodeName)) return;
		this.settlingPower.add(nodeName);
		try {
			while (this.alive.has(nodeName) !== this.isPowered(nodeName)) {
				if (this.isPowered(nodeName)) await this.bootNode(nodeName);
				else {
					this.alive.delete(nodeName);
					await this.workers.find((s) => s.name === nodeName)!.close();
					void this.countSilence(nodeName);
				}
			}
		} finally {
			this.settlingPower.delete(nodeName);
			this.emitChange();
		}
	}

	/** A machine that starts again has a new kubelet and no containers, but the same Node. */
	private async bootNode(nodeName: string): Promise<void> {
		// its kubelet has to list its pods before it can do anything
		if (!this.apiOk) {
			await sleep(300);
			return;
		}
		const index = this.workers.findIndex((s) => s.name === nodeName);
		const old = this.workers[index];
		const ServerClass = old.constructor as new (cluster: Cluster, options: object) => Server;
		const server = new ServerClass(this.cluster, {
			name: old.name,
			podCIDR: old.podCIDR,
			ipAddresses: old.ipAddresses,
			dnsConfig: old.dnsConfig,
			kubeletConfiguration: KUBELET_CONFIGURATION,
			// the same machine: what was on its disk is still there
			hostFs: old.hostFs,
			capacity: old.capacity,
		});
		this.reportNetwork(server);
		this.workers[index] = server;
		this.cluster.servers[this.cluster.servers.indexOf(old)] = server;
		await server.boot(this.cluster.ctx);
		this.alive.add(nodeName);
		this.silence.delete(nodeName);
		await this.waitUntil(() => !this.isPowered(nodeName) || this.isNodeReady(nodeName));
	}

	/**
	 * How long the node lifecycle controller has heard nothing from a node, for
	 * the room to show. It counts from the last renewal of the node's Lease. It
	 * is part of kube-controller-manager: stopped and started again, it counts
	 * from the start. While the API is down nobody can renew a Lease, and it
	 * does not hold that against the node.
	 */
	private async countSilence(nodeName: string): Promise<void> {
		const step = 250;
		const renewed = this.leases.get(nodeName)?.spec?.renewTime;
		let silent = renewed ? Math.max(0, this.cluster.clock.nowMs() - new Date(renewed).getTime()) : 0;
		while (!this.alive.has(nodeName)) {
			if (this.stateOf("controllers") !== "up") {
				silent = 0;
				if (this.silence.delete(nodeName)) this.emitChange();
			} else if (!this.frozen && this.apiOk) {
				const second = Math.floor(silent / 1000);
				this.silence.set(nodeName, silent);
				silent += step;
				if (Math.floor(silent / 1000) !== second) this.emitChange();
			}
			await sleep(step);
		}
		this.silence.delete(nodeName);
	}

	/**
	 * When the taint eviction controller deletes the pods of a failed node: they
	 * tolerate its NoExecute taint for a while after it was put there. Undefined
	 * without that taint. In milliseconds from now, and never less than 0.
	 */
	evictsIn(nodeName: string): number | undefined {
		const taint = this.nodes
			.get(nodeName)
			?.spec?.taints?.find((t) => t.effect === "NoExecute" && (t.key === UNREACHABLE || t.key === NOT_READY));
		if (!taint?.timeAdded) return undefined;
		return Math.max(0, new Date(taint.timeAdded).getTime() + NODE_TOLERATION_MS - this.cluster.clock.nowMs());
	}

	/** Whether the cluster knows yet that a node without power is gone. */
	isLost(nodeName: string): boolean {
		return this.nodes.get(nodeName)?.status?.conditions?.find((c) => c.type === "Ready")?.status === "Unknown";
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

	/** Which door the client was told to use; see front. */
	private wantedFront: Front = "nodeport";
	/** Requests made through the Ingress, to take its paths in turn. */
	private shopTurn = 0;

	/** Point the client at web-svc's NodePort, or at the Ingress's hostname. */
	setFront(front: Front): void {
		this.wantedFront = front;
		this.emitChange();
	}

	/** The door the client uses now: the hostname only while there is a Service in front of an ingress controller. */
	get front(): Front {
		return this.wantedFront === "ingress" && this.services.has(INGRESS_SERVICE) ? "ingress" : "nodeport";
	}

	/** The Service the client's requests arrive at. */
	get frontService(): string {
		return this.front === "ingress" ? INGRESS_SERVICE : "web-svc";
	}

	/** curl from outside: DNS would point the hostname at a node, and the Host header says which name was asked for. */
	async curl(host: string, path: string): Promise<{ stdout: string }> {
		const target = this.ingressNode();
		try {
			if (!target) throw new Error("no node");
			const res = await this.cluster.fetch(`http://${target}:${INGRESS_NODE_PORT}${path}`, { headers: { Host: host } });
			return { stdout: res.body.trim() };
		} catch {
			return { stdout: `curl: (7) Failed to connect to ${host} port ${INGRESS_NODE_PORT}: Connection refused` };
		}
	}

	/** While a load test runs, only some of its requests are drawn: see load. */
	private loading = false;
	private drawnAt = 0;

	/**
	 * A load test from outside, as hey or wrk would do: about 200 requests a
	 * second to web-svc's NodePort for as long as `during` takes. Counts what
	 * really came back. They count in the room's numbers too.
	 */
	async load(during: () => Promise<unknown>): Promise<{ ok: number; failed: number; refused: number }> {
		const got = { ok: 0, failed: 0, refused: 0 };
		const sent: Promise<unknown>[] = [];
		let on = true;
		const one = async (url: string) => {
			try {
				const res = await this.cluster.fetch(url);
				got[res.status < 400 ? "ok" : "failed"]++;
			} catch {
				got.refused++;
				this.stats.err++;
				this.noteOutcome(false);
				this.emitChange();
			}
		};
		const sending = (async () => {
			while (on) {
				const target = this.ingressNode();
				if (target && !this.frozen) sent.push(one(`http://${target}:31000/`));
				await new Promise((r) => window.setTimeout(r, 5));
			}
		})();
		this.loading = true;
		try {
			await during();
		} finally {
			on = false;
			await sending;
			await Promise.all(sent);
			this.loading = false;
		}
		return got;
	}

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
		if (!target || !this.services.has(this.frontService)) {
			this.stats.err++;
			this.noteOutcome(false);
			this.emitChange();
			return;
		}
		try {
			const res =
				this.front === "ingress"
					? await this.cluster.fetch(`http://${target}:${INGRESS_NODE_PORT}${SHOP_PATHS[this.shopTurn++ % SHOP_PATHS.length]}`, { headers: { Host: SHOP_HOST } })
					: await this.cluster.fetch(`http://${target}:31000/`);
			this.lastBody = res.body?.trim() ?? "";
		} catch {
			this.stats.err++;
			this.noteOutcome(false);
			this.emitChange();
		}
	}
}

/** The names a resolver tries for `name`, in order: as glibc and webernetes do it. */
function lookupCandidates(name: string, searches: readonly string[], options: readonly string[]): string[] {
	const trimmed = name.trim();
	if (trimmed.endsWith(".")) return [trimmed.slice(0, -1)];
	const ndots = Number(options.map((o) => /^ndots:(\d+)$/.exec(o)?.[1]).find(Boolean) ?? 1);
	const dots = [...trimmed].filter((c) => c === ".").length;
	const searched = searches.map((s) => `${trimmed}.${s.replace(/\.$/, "")}`);
	return [...new Set(dots >= ndots ? [trimmed, ...searched] : [...searched, trimmed])];
}
