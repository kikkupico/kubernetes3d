import type { Sim } from "./sim";

export interface ScenarioStep {
	/** Shown on the readout while this step is the current one. */
	label: string;
	run: (sim: Sim) => unknown;
	/** How long to hold before the next step, so the effect actually plays out. */
	holdMs: number;
	/** What to look at in the room while this step plays out, and why it happens. */
	watch?: string;
}

export interface Scenario {
	id: string;
	title: string;
	blurb: string;
	/** Said once it has played out: the one idea to take away. */
	summary: string;
	steps: ScenarioStep[];
	/**
	 * Called if this scenario is stopped or interrupted partway through, so its
	 * effects (a stopped node, a broken image, a scaled-up deployment) do not
	 * linger as hidden state in whatever the user does next.
	 */
	restore?: (sim: Sim) => unknown;
	/** Which kubectl readout shows it best: the board switches to it while it plays. */
	readout?: "pods" | "rs" | "events";
}

/**
 * Bring the full stack up if it isn't already — every scenario needs somewhere
 * to run, and a client to notice what happens.
 */
async function ensureStack(sim: Sim): Promise<void> {
	const up =
		sim.deployments.has("web") && sim.deployments.has("api") && sim.services.has("web-svc") && sim.services.has("api-svc");
	if (up) return;
	sim.selectPreset("p3");
	await sim.applyPreset("p3");
	await Promise.all([sim.waitForEndpoints("web-svc"), sim.waitForEndpoints("api-svc")]);
	if (sim.rps === 0) sim.setRps(2);
}

/** The first ready pod of a deployment, by name, so a step can aim at one pod. */
function firstReady(sim: Sim, app: string): string | undefined {
	return [...sim.pods.values()]
		.filter((p) => p.metadata?.name?.startsWith(`${app}-`) && sim.podUiState(p) === "ready")
		.map((p) => p.metadata!.name!)
		.sort()[0];
}

/** The ReplicaSet a Deployment is running now: the one of its own that wants pods. */
function currentRs(sim: Sim, app: string): string | undefined {
	return [...sim.replicaSets.values()]
		.filter((rs) => rs.metadata?.ownerReferences?.some((o) => o.controller && o.name === app) && (rs.spec?.replicas ?? 0) > 0)
		.map((rs) => rs.metadata!.name!)
		.sort()[0];
}

/** Pods taken aside with a label no ReplicaSet selects: nothing will delete them but us. */
function deleteTakenAside(sim: Sim): Promise<unknown> {
	return Promise.all(
		[...sim.pods.values()]
			.filter((p) => p.metadata?.labels?.app === "debug")
			.map((p) => sim.killPod(p.metadata!.name!)),
	);
}

export const scenarios: Scenario[] = [
	{
		id: "coldstart",
		title: "cold start",
		blurb: "empty cluster to full stack: scheduling, image pulls, first readiness",
		summary: "Nobody started a pod by hand: you declared Deployments, and controller-manager, kube-scheduler and the kubelets each did one part.",
		steps: [
			{
				label: "kubectl delete -f stack.yaml",
				watch: "the Deployments go, and with them their ReplicaSets and pods; the Services and their EndpointSlices go too",
				run: (sim) => sim.deletePreset("p3"),
				holdMs: 1800,
			},
			{
				label: "kubectl apply -f stack.yaml",
				watch: "controller-manager turns each Deployment into a ReplicaSet and pods; each pod is Pending until kube-scheduler binds it to a node, then that node's kubelet pulls the image and starts it",
				run: (sim) => {
					sim.selectPreset("p3");
					return sim.applyPreset("p3");
				},
				holdMs: 5200,
			},
			{
				label: "client: 2 req/s to NodePort 31000",
				watch: "requests arrive at a node's NodePort; the iptables rules kube-proxy wrote there send each one to a ready endpoint of web-svc. kube-proxy's own unit stays quiet: it is not in the path",
				run: (sim) => sim.setRps(2),
				holdMs: 1600,
			},
		],
		restore: ensureStack,
	},
	{
		id: "podstart",
		title: "a pod starts",
		blurb: "one more web replica: bound to a node, a sandbox with its IP, then the container inside it",
		summary: "A pod starts as a sandbox: the pause container holds its network namespace and IP, and the app container joins it.",
		steps: [
			{ label: "checking the stack is up", run: ensureStack, holdMs: 1200 },
			{
				label: "kubectl scale deployment/web --replicas=4",
				watch: "kube-scheduler binds the new pod to a node. Its kubelet has containerd start the pause container first, and CNI gives it an IP: the pause plate lights. Then the web container starts inside that sandbox, and the pod is Ready once its readiness probe passes. Click the new pod to see each step, timed",
				run: (sim) => sim.setReplicas("web", 4),
				holdMs: 8000,
			},
			{
				label: "kubectl scale deployment/web --replicas=3",
				watch: "one pod is deleted: its container and its sandbox go together, and its IP goes back to the node's podCIDR",
				run: (sim) => sim.setReplicas("web", 3),
				holdMs: 3000,
			},
		],
		restore: (sim) => sim.setReplicas("web", 3),
	},
	{
		id: "scaleout",
		title: "scale out",
		blurb: "web 3 → 8 replicas and back: new pods are scheduled, start, and join the EndpointSlice",
		summary: "Scaling changes one number in the spec; the ReplicaSet controller makes the pods match it.",
		steps: [
			{ label: "checking the stack is up", run: ensureStack, holdMs: 1200 },
			{
				label: "kubectl scale deployment/web --replicas=8",
				watch: "the ReplicaSet controller creates 5 pods, kube-scheduler spreads them over the nodes, and each becomes a ready endpoint of web-svc once its readiness probe passes",
				run: (sim) => sim.setReplicas("web", 8),
				holdMs: 6000,
			},
			{
				label: "kubectl scale deployment/web --replicas=3",
				watch: "the ReplicaSet controller deletes 5 pods; Terminating pods leave the EndpointSlice, so new requests go to the pods that stay",
				run: (sim) => sim.setReplicas("web", 3),
				holdMs: 3200,
			},
		],
		restore: (sim) => sim.setReplicas("web", 3),
	},
	{
		id: "dns",
		title: "looking up a name",
		blurb: "nslookup from a web pod: the resolver walks its search domains, and CoreDNS answers",
		summary: "A pod finds a Service by name: its resolver adds the search domains from resolv.conf, and CoreDNS answers with the ClusterIP.",
		steps: [
			{ label: "checking the stack is up", run: ensureStack, holdMs: 1200 },
			{
				label: "kubectl exec <web pod> -- nslookup api-svc",
				watch: "the pod's resolv.conf lists search domains and ndots:5. \"api-svc\" has no dots, so the first name tried is api-svc.default.svc.cluster.local, and CoreDNS answers with the Service's ClusterIP; kube-proxy's rules take it from there",
				run: (sim) => {
					const pod = firstReady(sim, "web");
					if (pod) return sim.exec(pod, ["nslookup", "api-svc"]);
				},
				holdMs: 6500,
			},
			{
				label: "kubectl exec <web pod> -- nslookup example.com",
				watch: "\"example.com\" has one dot, fewer than ndots:5, so every search domain is tried first: three NXDOMAINs, then the name as written, which this cluster cannot resolve either. Click CoreDNS to see each try",
				run: (sim) => {
					const pod = firstReady(sim, "web");
					if (pod) return sim.exec(pod, ["nslookup", "example.com"]);
				},
				holdMs: 8000,
			},
		],
	},
	{
		id: "goodrollout",
		title: "good rollout",
		blurb: "web:1.27 → web:1.29: one pod at a time, never fewer than 2 ready",
		summary: "A rollout is two ReplicaSets trading pods a few at a time, so the Service always has ready endpoints.",
		steps: [
			{ label: "checking the stack is up", run: ensureStack, holdMs: 1200 },
			{
				label: "kubectl set image deployment/web web=web:1.29",
				watch: "a new ReplicaSet scales up while the old one scales down (maxSurge 1, maxUnavailable 1): at least 2 pods stay ready, so 2xx stays near 100%",
				run: (sim) => sim.setWebImage("web:1.29"),
				holdMs: 9000,
			},
			{
				label: "kubectl set image deployment/web web=web:1.27",
				watch: "a rollback is just another rollout: the old ReplicaSet scales back up and the new one down",
				run: (sim) => sim.setWebImage("web:1.27"),
				holdMs: 6000,
			},
		],
		restore: (sim) => sim.setWebImage("web:1.27"),
	},
	{
		id: "badrollout",
		title: "bad rollout",
		blurb: "web:1.28-rc exits on start: CrashLoopBackOff, maxUnavailable keeps 1.27 serving, then rollout undo",
		summary: "maxUnavailable limits how many old pods a rollout may take down, so a broken release stalls instead of taking the app down.",
		steps: [
			{ label: "checking the stack is up", run: ensureStack, holdMs: 1200 },
			{
				label: "kubectl set image deployment/web web=web:1.28-rc",
				watch: "the new pods exit on start and go into CrashLoopBackOff; they never become ready, so the rollout stalls and the remaining 1.27 pods keep serving",
				run: (sim) => sim.setWebImage("web:1.28-rc"),
				holdMs: 8000,
			},
			{
				label: "kubectl rollout undo deployment/web",
				watch: "the previous ReplicaSet scales back up and the crashing pods are deleted",
				run: (sim) => sim.setWebImage("web:1.27"),
				holdMs: 5000,
			},
		],
		restore: (sim) => sim.setWebImage("web:1.27"),
	},
	{
		id: "recreate",
		title: "Recreate vs RollingUpdate",
		blurb: "strategy Recreate deletes every web pod before any new one starts; RollingUpdate never does",
		summary: "Recreate never runs two versions at once, at the cost of downtime; RollingUpdate keeps serving but runs both for a while.",
		steps: [
			{ label: "checking the stack is up", run: ensureStack, holdMs: 1200 },
			{
				label: "kubectl patch: strategy.type=Recreate",
				watch: "Recreate means: delete every old pod first, then create the new ones",
				run: (sim) => sim.setStrategy("web", "Recreate"),
				holdMs: 1200,
			},
			{
				label: "kubectl set image deployment/web web=web:1.29",
				watch: "every web pod is deleted at once: web-svc has no ready endpoints, and requests fail until the new pods are ready",
				run: (sim) => sim.setWebImage("web:1.29"),
				holdMs: 7000,
			},
			{
				label: "kubectl patch: strategy.type=RollingUpdate",
				watch: "back to RollingUpdate: maxSurge 1, maxUnavailable 1",
				run: (sim) => sim.setStrategy("web", "RollingUpdate"),
				holdMs: 1200,
			},
			{
				label: "kubectl set image deployment/web web=web:1.27",
				watch: "pods are replaced a few at a time, so web-svc always has ready endpoints: no failed requests this time",
				run: (sim) => sim.setWebImage("web:1.27"),
				holdMs: 7000,
			},
		],
		restore: async (sim) => {
			await sim.setStrategy("web", "RollingUpdate");
			await sim.setWebImage("web:1.27");
		},
	},
	{
		id: "rskeeps",
		title: "a ReplicaSet keeps count",
		blurb: "delete a web pod, then label one out of its selector: the ReplicaSet makes up the number each time",
		summary: "A ReplicaSet owns the pods its selector matches and keeps their number at spec.replicas. A pod that stops matching is let go, not deleted.",
		readout: "rs",
		steps: [
			{ label: "checking the stack is up", run: ensureStack, holdMs: 1200 },
			{
				label: "kubectl delete pod <web pod>",
				watch: "the ReplicaSet wants 3 pods and its selector now matches 2, so it creates one more: a new name, maybe a new node. Watch CURRENT and READY on get rs dip and come back",
				run: (sim) => {
					const pod = firstReady(sim, "web");
					if (pod) return sim.killPod(pod);
				},
				holdMs: 6500,
			},
			{
				label: "kubectl label pod <web pod> app=debug --overwrite",
				watch: "the pod no longer matches the ReplicaSet's selector, so the ReplicaSet lets it go (its ownerReference is removed) and makes a replacement. It no longer matches web-svc's selector either, so it gets no requests. It keeps running, and nothing owns it: click it, Controlled By says none",
				run: (sim) => {
					const pod = firstReady(sim, "web");
					if (pod) return sim.relabelPod(pod, "debug");
				},
				holdMs: 9000,
			},
			{
				label: "kubectl delete pod -l app=debug",
				watch: "nothing would ever delete the pod taken aside: it goes when someone deletes it",
				run: deleteTakenAside,
				holdMs: 3000,
			},
		],
		restore: deleteTakenAside,
	},
	{
		id: "rsowner",
		title: "a Deployment owns its ReplicaSet",
		blurb: "scale web's ReplicaSet by hand: the Deployment sets it straight back",
		summary: "You change the Deployment; it manages the ReplicaSets. A change made to a ReplicaSet directly is undone by the Deployment controller.",
		readout: "events",
		steps: [
			{ label: "checking the stack is up", run: ensureStack, holdMs: 1200 },
			{
				label: "kubectl scale rs/<web's ReplicaSet> --replicas=6",
				watch: "the ReplicaSet controller starts 3 more pods, but the Deployment controller sees its ReplicaSet no longer matches the Deployment's replicas (3) and sets it straight back, so the ReplicaSet deletes them again. It is over in a moment: get events shows SuccessfulCreate, then SuccessfulDelete and Killing",
				run: (sim) => {
					const rs = currentRs(sim, "web");
					if (rs) return sim.scaleReplicaSet(rs, 6);
				},
				holdMs: 6000,
			},
			{
				label: "kubectl scale deployment/web --replicas=5",
				watch: "change the Deployment instead: it sets its ReplicaSet's replicas to 5, and the ReplicaSet makes the pods. The ReplicaSet's name ends in the pod-template-hash; a new pod template, as in a rollout, makes a new ReplicaSet",
				run: (sim) => sim.setReplicas("web", 5),
				holdMs: 6000,
			},
			{
				label: "kubectl scale deployment/web --replicas=3",
				run: (sim) => sim.setReplicas("web", 3),
				holdMs: 2500,
			},
		],
		restore: (sim) => sim.setReplicas("web", 3),
	},
	{
		id: "liveness",
		title: "liveness probe failure",
		blurb: "kubectl exec rm /tmp/healthy: the probe fails and the kubelet restarts it in place",
		summary: "A liveness probe restarts a container in place. It doesn't move or replace the pod.",
		steps: [
			{ label: "checking the stack is up", run: ensureStack, holdMs: 1200 },
			{
				label: "kubectl exec <api pod> -- rm /tmp/healthy",
				watch: "the liveness probe (cat /tmp/healthy, every 2s) fails twice; the kubelet kills the container and starts it again in the same pod: same name, same node, RESTARTS +1. The pause plate keeps its IP: only the container restarted, not the sandbox",
				run: (sim) => {
					const pod = firstReady(sim, "api");
					if (pod) return sim.breakLiveness(pod);
				},
				holdMs: 9000,
			},
		],
	},
	{
		id: "sidecar",
		title: "a sidecar fails",
		blurb: "each web pod gets a proxy sidecar; kill the proxy's liveness and only it restarts, but the whole pod leaves the Service",
		summary: "The kubelet restarts each container on its own, but a pod is Ready only when every container is: a failing sidecar takes its pod out of the Service.",
		steps: [
			{ label: "checking the stack is up", run: ensureStack, holdMs: 1200 },
			{
				label: "kubectl apply -f web-sidecar.yaml · deployment/web",
				watch: "a rolling update: each new web pod has two containers, web and proxy, joined to one pause container, so they share its IP and localhost. READY reads 2/2, and each container has its own display",
				run: (sim) => sim.addWebSidecar(),
				holdMs: 2500,
			},
			{
				label: "kubectl apply -f web-sidecar.yaml · service/web-svc → :15001",
				watch: "web-svc now sends to the proxy on 15001, which passes each request to the web container on localhost:8080: the hop never leaves the pod. The Service changed after the pods, so nothing was sent to a pod without a proxy",
				run: (sim) => sim.routeWebToSidecar(),
				holdMs: 4000,
			},
			{
				label: "kubectl exec <web pod> -c proxy -- rm /tmp/healthy",
				watch: "each container has its own filesystem, so only the proxy's liveness probe fails. The kubelet restarts the proxy alone: ↻1 on its display, while web runs on with no restarts and the pause plate keeps the IP. Until the new proxy is ready the pod is 1/2 and drops out of web-svc's endpoints",
				run: (sim) => {
					const pod = firstReady(sim, "web");
					if (pod) return sim.breakLiveness(pod, "proxy");
				},
				holdMs: 10000,
			},
		],
		restore: (sim) => sim.removeWebSidecar(),
		readout: "pods",
	},
	{
		id: "nodefail",
		title: "node failure",
		blurb: "a node loses power: requests to its pods fail until the cluster notices, then new pods are made on other nodes",
		summary: "Kubernetes notices a dead node only after a timeout; until then, traffic sent to its pods is lost.",
		steps: [
			{ label: "checking the stack is up", run: ensureStack, holdMs: 1200 },
			{
				label: "a node loses power · nobody is told",
				watch: "the node's pods are gone, but nothing has reported it: they are still in the EndpointSlices, so requests sent to them fail. kube-controller-manager starts counting the seconds since its kubelet last reported",
				run: (sim) => {
					const n = [...sim.nodes.keys()].sort().find((name) => sim.isPowered(name));
					if (n) return sim.setNodePower(n, false);
				},
				holdMs: 6500,
			},
			{
				label: "NotReady · its pods leave the EndpointSlices",
				watch: "its kubelet's heartbeats have stopped: the node controller marks the node NotReady and its pods not ready, and Services stop sending them traffic",
				run: () => undefined,
				holdMs: 10000,
			},
			{
				label: "its pods are evicted · replacements start elsewhere",
				watch: "the node controller evicts its pods; their ReplicaSets create replacements, and kube-scheduler puts them on the nodes that are still up",
				run: () => undefined,
				holdMs: 7000,
			},
			{
				label: "power back · its kubelet reports in",
				watch: "the node is Ready again, but pods don't move back to it by themselves: it stays emptier until something new is scheduled",
				run: (sim) => {
					const n = [...sim.nodes.keys()].sort().find((name) => !sim.isPowered(name));
					if (n) return sim.setNodePower(n, true);
				},
				holdMs: 3500,
			},
		],
		restore: (sim) =>
			Promise.all([...sim.nodes.keys()].filter((n) => !sim.isPowered(n)).map((n) => sim.setNodePower(n, true))),
	},
	{
		id: "trafficburst",
		title: "load spike",
		blurb: "client up to 8 req/s, a burst of 25, then back down: watch latency and the 2xx rate",
		summary: "More traffic doesn't add pods. Scaling is a change to replicas, by you or by an autoscaler.",
		steps: [
			{ label: "checking the stack is up", run: ensureStack, holdMs: 1200 },
			{
				label: "client → 8 req/s",
				watch: "8 requests a second, spread over web's ready endpoints: watch req/s, latency and 2xx on the status display",
				run: (sim) => sim.setRps(8),
				holdMs: 1600,
			},
			{
				label: "burst ×25",
				watch: "25 requests at once on the same pods. Nothing scales by itself: there is no HorizontalPodAutoscaler here",
				run: (sim) => sim.burst(25),
				holdMs: 3800,
			},
			{
				label: "client → 2 req/s · settling",
				watch: "back to 2 requests a second",
				run: (sim) => sim.setRps(2),
				holdMs: 1600,
			},
		],
		restore: (sim) => sim.setRps(2),
	},
];

/** A few scenarios that show one part of how a cluster works. */
export interface ScenarioGroup {
	id: string;
	title: string;
	intro: string;
	/** Scenario ids, in the order to play them. */
	scenarios: string[];
	/** The first group: a cluster to start from (the sandbox, an empty one, or built by hand). */
	start?: boolean;
}

export const scenarioGroups: ScenarioGroup[] = [
	{
		id: "start",
		title: "Start from",
		intro: "A cluster of your own to poke at: kubectl, every switch and every unit in the room are live. Building it by hand is a scenario of its own.",
		scenarios: [],
		start: true,
	},
	{
		id: "pods",
		title: "Pods come alive",
		intro: "From a manifest to a running container: who does each part, and in what order.",
		scenarios: ["coldstart", "podstart"],
	},
	{
		id: "owners",
		title: "Who owns a pod",
		intro: "A Deployment owns ReplicaSets, a ReplicaSet owns pods, and labels tie each pod to its owner. Open get rs in the kubectl panel to follow along.",
		scenarios: ["rskeeps", "rsowner"],
	},
	{
		id: "health",
		title: "Keeping pods healthy",
		intro: "Probes let the kubelet notice a broken container and restart it where it is, one container at a time.",
		scenarios: ["liveness", "sidecar"],
	},
	{
		id: "network",
		title: "Finding each other",
		intro: "Services, EndpointSlices and DNS: how a request finds a pod that can answer it.",
		scenarios: ["scaleout", "dns"],
	},
	{
		id: "rollouts",
		title: "Shipping changes",
		intro: "A new version is a new ReplicaSet. The strategy decides how the old pods make way.",
		scenarios: ["goodrollout", "badrollout", "recreate"],
	},
	{
		id: "failure",
		title: "When things break",
		intro: "Machines fail and traffic spikes: what the cluster does about it, and what it leaves to you.",
		scenarios: ["nodefail", "trafficburst"],
	},
];
