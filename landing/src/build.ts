import type { Sim } from "./sim";

/**
 * Building the cluster by hand.
 *
 * The order is chosen so that every part is missed before it is added: a
 * Deployment is stored and nothing happens, then the controllers make pods
 * nobody places, then the scheduler has nowhere to place them, and so on. None
 * of that is staged. Each part is a separate process in webernetes, so a
 * cluster without it really does behave that way, and the steps can be taken in
 * any order the cluster itself allows.
 */
export interface BuildStep {
	id: string;
	title: string;
	/** What you would type. */
	cmd: string;
	/** Why the cluster needs this next. */
	why: string;
	/** What it changed. Read off the cluster, because the steps may be taken in another order. */
	result: (sim: Sim) => string;
	/** One live line of evidence, shown on a display under the result. */
	readout: (sim: Sim) => string;
	/** The rack to look at once it is done. */
	where: "out" | "cp" | "net" | "node-1" | "node-2";
	done: (sim: Sim) => boolean;
	/** Why it cannot be done yet, if it cannot. */
	blocked: (sim: Sim) => string | undefined;
	run: (sim: Sim) => unknown;
}

const podsOf = (sim: Sim, app: string) => [...sim.pods.values()].filter((p) => p.metadata?.labels?.app === app);

function podLine(sim: Sim, app = "web"): string {
	const pods = podsOf(sim, app);
	if (pods.length === 0) return `deployment/${app}: no pods`;
	const pending = pods.filter((p) => !p.spec?.nodeName).length;
	const ready = pods.filter((p) => sim.podUiState(p) === "ready").length;
	return `${app}: ${pods.length} pods · ${pending} Pending · ${ready} ready`;
}

function nodeLine(sim: Sim): string {
	const nodes = [...sim.nodes.values()].sort((a, b) => (a.metadata?.name ?? "").localeCompare(b.metadata?.name ?? ""));
	return nodes
		.map((n) => {
			const ready = n.status?.conditions?.some((c) => c.type === "Ready" && c.status === "True");
			return `${n.metadata?.name} ${ready ? "Ready" : "NotReady"} · ${sim.podsOnNode(n.metadata?.name ?? "").length} pods`;
		})
		.join("\n");
}

function answerLine(sim: Sim): string {
	const rate = sim.successRate();
	if (rate === undefined) return "no requests in the last 10s";
	return rate === 0 ? "connection refused" : `200 · ${sim.lastBody}`;
}

const running = (sim: Sim, id: Parameters<Sim["stateOf"]>[0]) => sim.stateOf(id) === "up";

export const buildSteps: BuildStep[] = [
	{
		id: "etcd",
		where: "cp",
		title: "etcd",
		cmd: "start etcd",
		why: "A cluster is a list of objects: what you asked for, and what is there now. etcd is the database that holds the list.",
		result: () => "An empty database. Only kube-apiserver talks to it, so nothing can use it yet.",
		readout: () => "etcd: 0 objects",
		done: (sim) => running(sim, "etcd"),
		blocked: (sim) => sim.blockedBy("etcd"),
		run: (sim) => sim.start("etcd"),
	},
	{
		id: "apiserver",
		where: "cp",
		title: "kube-apiserver",
		cmd: "start kube-apiserver",
		why: "The front door. kubectl and every other component read and write objects through kube-apiserver, and only through it.",
		result: () => "kubectl works now. The cluster can remember things, but nothing in it acts on them yet.",
		readout: () => "namespaces: default, kube-system",
		done: (sim) => running(sim, "apiserver"),
		blocked: (sim) => sim.blockedBy("apiserver"),
		run: (sim) => sim.start("apiserver"),
	},
	{
		id: "web",
		where: "cp",
		title: "a Deployment",
		cmd: "kubectl apply -f web-deployment.yaml",
		why: "This Deployment says: keep 3 web pods running. Ask for it now, and see how far the request gets.",
		result: (sim) =>
			running(sim, "controllers")
				? "The controllers saw it and made a ReplicaSet, which made 3 pods."
				: "It is stored, and that is all. kube-apiserver saves what you want; it does not make pods.",
		readout: (sim) => podLine(sim),
		done: (sim) => sim.deployments.has("web"),
		blocked: (sim) => sim.blockedBy("kubectl"),
		run: (sim) => {
			sim.selectPreset("web-deploy");
			return sim.applyPreset("web-deploy");
		},
	},
	{
		id: "controllers",
		where: "cp",
		title: "kube-controller-manager",
		cmd: "start kube-controller-manager",
		why: "Controllers compare what you asked for with what exists, and close the gap. This one process runs the Deployment, ReplicaSet and EndpointSlice controllers, and more.",
		result: (sim) =>
			podsOf(sim, "web").some((p) => p.spec?.nodeName)
				? "The Deployment made a ReplicaSet, and the ReplicaSet made 3 pods."
				: "The Deployment made a ReplicaSet, and the ReplicaSet made 3 pods. They are Pending: no node has been chosen for them.",
		readout: (sim) => podLine(sim),
		done: (sim) => running(sim, "controllers"),
		blocked: (sim) => sim.blockedBy("controllers"),
		run: (sim) => sim.start("controllers"),
	},
	{
		id: "scheduler",
		where: "cp",
		title: "kube-scheduler",
		cmd: "start kube-scheduler",
		why: "Something has to pick a node for each Pending pod. That is all kube-scheduler does: it writes a node's name on the pod.",
		result: (sim) =>
			sim.nodes.size === 0
				? "Still Pending. The scheduler is running, but there are no nodes to pick from."
				: "The scheduler now picks a node for every Pending pod, if a node is Ready.",
		readout: (sim) => podLine(sim),
		done: (sim) => running(sim, "scheduler"),
		blocked: (sim) => sim.blockedBy("scheduler"),
		run: (sim) => sim.start("scheduler"),
	},
	{
		id: "node",
		where: "node-1",
		title: "a node",
		cmd: "kubeadm join",
		why: "A node is a machine with a kubelet and a container runtime. Joining registers it with kube-apiserver, and its kubelet starts watching for pods to run.",
		result: (sim) =>
			running(sim, "cni")
				? "The node is Ready, so the scheduler can use it."
				: "It joined, but it is NotReady. It has no pod network, so the scheduler will not use it.",
		readout: nodeLine,
		done: (sim) => sim.nodes.size >= 1,
		blocked: (sim) => sim.blockedBy("node"),
		run: (sim) => sim.joinNode(),
	},
	{
		id: "cni",
		where: "node-1",
		title: "a pod network",
		cmd: "kubectl apply -f cni.yaml",
		why: "Kubernetes leaves pod networking to a CNI plugin. The plugin gives each node a bridge, and each pod an IP address.",
		result: (sim) =>
			sim.nodes.size === 0
				? "Installed. A node that joins now will be Ready straight away."
				: "The node is Ready. The scheduler binds the pods to it, and its kubelet has containerd pull the image and start them.",
		readout: (sim) => `${nodeLine(sim) || "no nodes"}\n${podLine(sim)}`,
		done: (sim) => running(sim, "cni"),
		blocked: (sim) => sim.blockedBy("cni"),
		run: (sim) => sim.start("cni"),
	},
	{
		id: "service",
		where: "net",
		title: "a Service",
		cmd: "kubectl apply -f web-service.yaml",
		why: "Pods come and go, and their IPs go with them. A Service is one address that stays, for whichever web pods are ready.",
		result: (sim) =>
			running(sim, "proxy")
				? "It has an IP and a list of ready pods, its EndpointSlice. kube-proxy has written rules for it on every node."
				: "It has an IP and a list of ready pods, its EndpointSlice. But it is only a record: no node acts on it yet.",
		readout: (sim) =>
			`web-svc: ${sim.services.get("web-svc")?.spec?.clusterIP ?? "no IP"} · ${sim.endpointsOf("web-svc").filter((e) => e.ready).length} ready endpoints`,
		done: (sim) => sim.services.has("web-svc"),
		blocked: (sim) => sim.blockedBy("kubectl"),
		run: (sim) => {
			sim.selectPreset("web-svc");
			return sim.applyPreset("web-svc");
		},
	},
	{
		id: "client",
		where: "out",
		title: "a client",
		cmd: "send 2 req/s to the NodePort",
		why: "web-svc is type NodePort, so a client outside the cluster should reach it on port 31000 of any node. Try it.",
		result: (sim) =>
			sim.successRate()
				? "Requests to port 31000 reach a ready web pod."
				: "Every request is refused. Nothing on the node knows what to do with port 31000.",
		readout: answerLine,
		done: (sim) => sim.rps > 0,
		blocked: (sim) => (sim.nodes.size === 0 ? "needs a node to call" : undefined),
		run: (sim) => sim.setRps(2),
	},
	{
		id: "proxy",
		where: "node-1",
		title: "kube-proxy",
		cmd: "kubectl apply -f kube-proxy.yaml",
		why: "kube-proxy runs on every node. It watches Services and EndpointSlices, and turns them into iptables rules.",
		result: () => "The rules send each request for port 31000 on to a ready web pod, whichever node it is on.",
		readout: answerLine,
		done: (sim) => running(sim, "proxy"),
		blocked: (sim) => sim.blockedBy("proxy"),
		run: (sim) => sim.start("proxy"),
	},
	{
		id: "nodes",
		where: "node-2",
		title: "two more nodes",
		cmd: "kubeadm join",
		why: "With one node, losing it loses everything. Join two more.",
		result: () => "Both are Ready. Kubernetes does not move pods that are already running, so only new pods will land on them.",
		readout: nodeLine,
		done: (sim) => sim.nodes.size >= 3,
		blocked: (sim) => sim.blockedBy("node"),
		run: async (sim) => {
			while (sim.nextNode()) await sim.joinNode();
		},
	},
	{
		id: "scale",
		where: "node-2",
		title: "more replicas",
		cmd: "kubectl scale deployment/web --replicas=6",
		why: "Ask for 6 web pods instead of 3, and watch where the new ones go.",
		result: () => "The ReplicaSet made 3 more pods, and the scheduler put them on the nodes with the fewest.",
		readout: nodeLine,
		done: (sim) => (sim.deployments.get("web")?.spec?.replicas ?? 0) >= 6,
		blocked: (sim) => (sim.deployments.has("web") ? undefined : "needs deployment/web"),
		run: (sim) => sim.setReplicas("web", 6),
	},
	{
		id: "api",
		where: "net",
		title: "a second app",
		cmd: "kubectl apply -f api.yaml",
		why: "For each request, web asks api-svc for data. So far there is no api. Add its Deployment, and a ClusterIP Service that only pods can reach.",
		result: (sim) =>
			running(sim, "dns")
				? "web looks up api-svc by name, and reaches a ready api pod."
				: "api is running, but web cannot find it. web asks for api-svc by name, and nothing in the cluster answers DNS.",
		readout: answerLine,
		done: (sim) => sim.deployments.has("api") && sim.services.has("api-svc"),
		blocked: (sim) => sim.blockedBy("kubectl"),
		run: (sim) => {
			sim.selectPreset("p2");
			return sim.applyPreset("p2");
		},
	},
	{
		id: "dns",
		where: "node-2",
		title: "CoreDNS",
		cmd: "kubectl apply -f coredns.yaml",
		why: "CoreDNS gives every Service a name that pods can look up, like api-svc.default.svc.cluster.local.",
		result: () => "web finds api by name. The amber dots in the room are web pods calling api pods.",
		readout: answerLine,
		done: (sim) => running(sim, "dns"),
		blocked: (sim) => sim.blockedBy("dns"),
		run: (sim) => sim.start("dns"),
	},
];

/** Once it is whole, the quickest way to learn what a part does is to take it away. */
export const takeApart: string[] = [
	"Stop kube-controller-manager and delete a pod. Nothing replaces it.",
	"Stop kube-scheduler and scale up. The new pods wait until you bind them to a node.",
	"Stop CoreDNS. web still answers, but without api.",
	"Switch off a node's power. It takes the cluster a while to notice, and then it makes new pods elsewhere.",
	"Stop kube-apiserver. The apps keep answering, but nothing can be changed or repaired.",
	"Stop kube-proxy and delete a web pod. Some requests still go to its old address.",
];
