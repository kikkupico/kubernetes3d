import type { ClusterApplyResource } from "@ngrok/webernetes";
import { addressOf, hostsOf } from "./ingress";
import { backupPod, batchDeployment, pinnedPod, SHOP_HOST, dbService, dbStatefulSet, diskClass, notesClaim, ingressClass, ingressControllerDeployment, ingressControllerService, job, nodeAgent, webBudget, notesDeployment, notesPod, ordersDbService, reportPod, shopIngress, webDeployment, webService } from "./manifests";
import { containerReason, readyColumn, type Sim } from "./sim";

export interface ScenarioStep {
	/** Shown on the readout while this step is the current one. */
	label: string;
	run: (sim: Sim) => unknown;
	/** How long to hold before the next step, so the effect actually plays out. */
	holdMs: number;
	/** What to look at in the room while this step plays out, and why it happens. */
	watch?: string;
	/** Where the camera goes for this step, instead of to the busiest node: the storage plate, the cluster network rack, or the whole room. */
	look?: "storage" | "net" | "room";
	/** With `look: "room"`, the pod a phone shows, where the whole room is a thumbnail. Otherwise the first with a disk. */
	pod?: string | ((sim: Sim) => string | undefined);
	/** Show what the step's command printed: `run` resolves to it. */
	output?: boolean;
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
	readout?: "pods" | "rs" | "ing" | "events";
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

const NOTES = notesPod.metadata.name;
const NOTES_CLAIM = notesClaim.metadata.name;
/** The node "a pod gets its disk" cordoned to move its pod, so it uncordons that one and no other. */
let notesCordoned: string | undefined;
/** Set when that scenario is stopped, so a step still under way does not put the pod back. */
let notesStopped = false;

async function uncordonNotes(sim: Sim): Promise<void> {
	const node = notesCordoned;
	notesCordoned = undefined;
	if (node) await sim.setCordon(node, false);
}

/** Delete the pod first, then its claim: the disk goes with the claim. */
async function deleteNotes(sim: Sim): Promise<void> {
	await sim.killPod(NOTES);
	await sim.waitUntil(() => !sim.pods.has(NOTES));
	await sim.deleteClaim(NOTES_CLAIM);
	await sim.waitUntil(() => !sim.claims.has(NOTES_CLAIM) && !sim.disks().some((pv) => pv.spec?.claimRef?.name === NOTES_CLAIM));
}

async function applyNotes(sim: Sim): Promise<void> {
	if (notesStopped) return;
	await sim.apply([notesPod]);
	await sim.waitUntil(() => {
		const pod = sim.pods.get(NOTES);
		return notesStopped || (!!pod && sim.podUiState(pod) === "ready");
	});
}

/** Set when "a StatefulSet keeps its name and disk" is stopped, so a step still under way makes nothing more. */
let dbStopped = false;

const dbPods = (sim: Sim): string[] => [...sim.pods.keys()].filter((n) => /^db-\d+$/.test(n)).sort();
const dbClaims = (sim: Sim): string[] => [...sim.claims.keys()].filter((n) => /^data-db-\d+$/.test(n)).sort();

/** Resolves once the db's pods are exactly db-0 up to db-(n-1), all ready. `not` is a pod that has to have been replaced. */
function dbReady(sim: Sim, n: number, not?: string): Promise<void> {
	return sim.waitUntil(() => {
		const pods = dbPods(sim).map((name) => sim.pods.get(name)!);
		return dbStopped || (pods.length === n && pods.every((p) => sim.podUiState(p) === "ready" && p.metadata?.uid !== not));
	});
}

/** The StatefulSet first, then the claims it leaves behind, each with its disk. */
async function deleteDb(sim: Sim): Promise<void> {
	await sim.deletePreset("p5");
	await sim.waitUntil(() => dbPods(sim).length === 0);
	await Promise.all(dbClaims(sim).map((name) => sim.deleteClaim(name)));
	await sim.waitUntil(() => dbClaims(sim).length === 0 && !sim.disks().some((pv) => pv.spec?.claimRef?.name?.startsWith("data-db-")));
}

/**
 * For a scenario whose steps wait for things: once stopped, no further step
 * starts, what is under way can see it, and a clean-up can wait for that.
 */
function stoppable() {
	let stopped = false;
	let busy: Promise<unknown> = Promise.resolve();
	return {
		get stopped() {
			return stopped;
		},
		begin(): void {
			stopped = false;
		},
		step<T>(run: () => Promise<T>): Promise<T | undefined> {
			const p = stopped ? Promise.resolve(undefined) : run();
			busy = p;
			return p;
		},
		async stop(): Promise<void> {
			stopped = true;
			await busy.catch(() => {});
		},
	};
}

/** "a pod shuts down gracefully": stopping it also ends a load test under way. */
const drain = stoppable();
/** How many web pods there were, to go back to. */
let drainReplicas = 3;

/** The web Deployment with a preStop sleep of so many seconds, or with none. */
function webWithPreStop(sim: Sim, seconds: number): ClusterApplyResource {
	const dep = webDeployment(sim.webImage(), Math.max(drainReplicas, 3));
	const { lifecycle: _lifecycle, ...web } = dep.spec.template.spec.containers[0];
	const container = seconds > 0 ? { ...web, lifecycle: { preStop: { sleep: { seconds } } } } : web;
	return { ...dep, spec: { ...dep.spec, template: { ...dep.spec.template, spec: { containers: [container] } } } } as ClusterApplyResource;
}

const webPods = (sim: Sim) => [...sim.pods.values()].filter((p) => p.metadata?.labels?.["app"] === "web");

/** Change the pod template, then wait until every pod from before is gone and the new ones are ready. */
async function replaceWebPods(sim: Sim, change: () => Promise<unknown>): Promise<void> {
	const old = new Set(webPods(sim).map((p) => p.metadata?.uid));
	await change();
	const want = () => sim.deployments.get("web")?.spec?.replicas ?? 0;
	await sim.waitUntil(() => {
		const pods = webPods(sim);
		return drain.stopped || (pods.length === want() && pods.every((p) => !old.has(p.metadata?.uid) && sim.podUiState(p) === "ready"));
	}, 40_000);
}

/** A rolling restart with a load test running, and the test's result as hey prints it. */
async function restartUnderLoad(sim: Sim): Promise<{ stdout: string }> {
	const got = await sim.load(() => replaceWebPods(sim, () => sim.rolloutRestart("web")));
	const lines = ["Status code distribution:", `  [200]\t${got.ok} responses`];
	if (got.failed) lines.push(`  [5xx]\t${got.failed} responses`);
	if (got.refused) lines.push("Error distribution:", `  [${got.refused}]\tconnect: connection refused`);
	return { stdout: lines.join("\n") };
}

/** kubectl get endpointslice, reduced to each endpoint's conditions. */
function endpointConditions(sim: Sim, service: string): { stdout: string } {
	const rows = [...sim.endpointSlices.values()]
		.filter((s) => s.metadata?.labels?.["kubernetes.io/service-name"] === service)
		.flatMap((s) => s.endpoints)
		.map((e) => [e.addresses[0], String(e.conditions?.ready), String(e.conditions?.serving), String(e.conditions?.terminating)]);
	return { stdout: [["ADDRESS", "READY", "SERVING", "TERMINATING"], ...rows].map((r) => `${r[0].padEnd(11)}${r[1].padEnd(6)}${r[2].padEnd(8)}${r[3]}`).join("\n") };
}

/** "the node is full". */
const full = stoppable();
const PINNED = "pinned";
const batchPods = (sim: Sim) => [...sim.pods.values()].filter((p) => p.metadata?.labels?.["app"] === "batch");
const batchReady = (sim: Sim, n: number) => batchPods(sim).length === n && batchPods(sim).every((p) => sim.podUiState(p) === "ready");

/** The cpu line of kubectl describe node, under Allocated resources. */
function describeAllocated(sim: Sim, node: string): { stdout: string } {
	const { requested, percent } = sim.allocated(node, "cpu");
	return { stdout: `Allocated resources:   # ${node}\n  Resource  Requests\n  cpu       ${requested} (${percent}%)` };
}

async function undoFull(sim: Sim): Promise<void> {
	await Promise.all([sim.deleteDeployment("batch"), sim.killPod(PINNED)]);
	await sim.waitUntil(() => batchPods(sim).length === 0 && !sim.pods.has(PINNED), 40_000);
}

/** "a pod starts in order". */
const order = stoppable();
const BACKUP = backupPod.metadata.name;
const ORDERS_DB = ordersDbService.metadata.name;
const backupStatus = (sim: Sim) => sim.pods.get(BACKUP)?.status;

/** What kubectl get pod prints, less RESTARTS (the pod's plates have it) and AGE. */
function getBackup(sim: Sim): { stdout: string } {
	const pod = sim.pods.get(BACKUP);
	if (!pod) return { stdout: "" };
	const rows = [["NAME", "READY", "STATUS"], [BACKUP, readyColumn(pod), containerReason(pod) ?? "Pending"]];
	return { stdout: rows.map((r) => `${r[0].padEnd(8)}${r[1].padEnd(7)}${r[2]}`).join("\n") };
}

async function undoOrder(sim: Sim): Promise<void> {
	await Promise.all([sim.killPod(BACKUP), sim.deleteService(ORDERS_DB)]);
	await sim.waitUntil(() => !sim.pods.has(BACKUP) && !sim.services.has(ORDERS_DB), 40_000);
}

/** "a pod on every node". */
const every = stoppable();
const AGENT = nodeAgent.metadata.name;
/** The node drained in it, until it is uncordoned again. */
let everyCordoned: string | undefined;
const agentPods = (sim: Sim) => [...sim.pods.values()].filter((p) => p.metadata?.labels?.["app"] === AGENT);
const agentOn = (sim: Sim, node: string) => agentPods(sim).find((p) => p.spec?.nodeName === node && !p.metadata?.deletionTimestamp);
/** The node whose agent is deleted, then drained. */
const agentNode = (sim: Sim) => [...sim.nodes.keys()].sort()[1];

/** Every agent is ready, and none of those named is left. */
async function agentsReady(sim: Sim, gone: Iterable<string | undefined> = []): Promise<void> {
	const old = new Set(gone);
	await sim.waitUntil(() => {
		const pods = agentPods(sim);
		return every.stopped || (pods.length === sim.nodes.size && pods.every((p) => !old.has(p.metadata?.uid) && sim.podUiState(p) === "ready"));
	}, 40_000);
}

/** What kubectl get pods -o wide prints about the agents, less the columns their plates have. */
function getAgents(sim: Sim): { stdout: string } {
	const rows = agentPods(sim)
		.map((p) => [p.metadata?.name ?? "", containerReason(p) ?? "Pending", p.spec?.nodeName ?? "<none>"])
		.sort((a, b) => a[2].localeCompare(b[2]));
	return { stdout: [["NAME", "STATUS", "NODE"], ...rows].map((r) => `${r[0].padEnd(18)}${r[1].padEnd(13)}${r[2]}`).join("\n") };
}

/** Delete one node's agent, and wait for the next one there. */
async function replaceAgent(sim: Sim, node: string): Promise<{ stdout: string }> {
	const old = agentOn(sim, node);
	if (old) await sim.killPod(old.metadata!.name!);
	await agentsReady(sim, [old?.metadata?.uid]);
	return getAgents(sim);
}

/** Drain the node, unless the scenario is stopped first. */
async function drainUntil(sim: Sim, node: string, stopped: () => boolean): Promise<void> {
	let done = false;
	const draining = sim.drainNode(node).finally(() => (done = true));
	await sim.waitUntil(() => done || stopped(), 40_000);
	if (!done) sim.stopDrain(node);
	await draining;
}

async function uncordonEvery(sim: Sim): Promise<void> {
	const node = everyCordoned;
	everyCordoned = undefined;
	if (node) await sim.setCordon(node, false);
}

async function undoEvery(sim: Sim): Promise<void> {
	await Promise.all([sim.deleteDaemonSet(AGENT), uncordonEvery(sim)]);
	await sim.waitUntil(() => agentPods(sim).length === 0, 40_000);
}

/** "a Job runs until it is done". */
const work = stoppable();
const JOBS = ["resize", "import", "retry"];
const jobPods = (sim: Sim, name: string) => [...sim.pods.values()].filter((p) => p.metadata?.labels?.["job-name"] === name);
const jobEnd = (sim: Sim, name: string) => sim.jobs.get(name)?.status?.conditions?.find((c) => ["Complete", "Failed"].includes(c.type) && c.status === "True");

/** What kubectl get job prints, less DURATION and AGE, and with why it failed from kubectl describe. */
function getJob(sim: Sim, name: string): { stdout: string } {
	const job = sim.jobs.get(name);
	const end = jobEnd(sim, name);
	const rows = [["NAME", "STATUS", "COMPLETIONS"], [name, end?.type ?? "Running", `${job?.status?.succeeded ?? 0}/${job?.spec?.completions ?? 1}`]];
	const table = rows.map((r) => `${r[0].padEnd(9)}${r[1].padEnd(11)}${r[2]}`);
	return { stdout: [...table, ...(end?.type === "Failed" ? [`Warning  ${end.reason}  ${end.message}`] : [])].join("\n") };
}

/** Apply a Job and follow it to its end. */
async function runJob(sim: Sim, manifest: ReturnType<typeof job>): Promise<{ stdout: string }> {
	const { name } = manifest.metadata;
	await sim.apply([manifest]);
	await sim.waitUntil(() => work.stopped || !!jobEnd(sim, name), 60_000);
	return getJob(sim, name);
}

async function undoJobs(sim: Sim): Promise<void> {
	await Promise.all(JOBS.map((name) => sim.deleteJob(name)));
	await sim.waitUntil(() => JOBS.every((name) => !sim.jobs.has(name) && jobPods(sim, name).length === 0), 40_000);
}

/** "a drain waits for the budget". */
const budget = stoppable();
const BUDGET = webBudget(3).metadata.name;
/** The node drained in it, the drain itself, and how many web pods there were. */
let budgetNode: string | undefined;
let budgetDrain: Promise<void> = Promise.resolve();
let budgetReplicas = 3;
const readyWeb = (sim: Sim) => webPods(sim).filter((p) => sim.podUiState(p) === "ready");
const webOn = (sim: Sim, node: string | undefined) => webPods(sim).find((p) => p.spec?.nodeName === node && !p.metadata?.deletionTimestamp);
/** The one drained: node-2, or another if it has no web pod. */
const nodeWithWeb = (sim: Sim) => {
	const nodes = [...sim.nodes.keys()].sort();
	return [nodes[1], ...nodes].find((n) => webOn(sim, n)) ?? nodes[1];
};

/** What kubectl get pdb prints, less the columns that only repeat the manifest. */
function getBudget(sim: Sim): { stdout: string } {
	const allowed = sim.budgets.get(BUDGET)?.status?.disruptionsAllowed ?? 0;
	return { stdout: `NAME   ALLOWED DISRUPTIONS\n${BUDGET.padEnd(7)}${allowed}` };
}

/** The disruption controller has counted this many healthy pods. */
async function budgetCounts(sim: Sim, healthy: number): Promise<void> {
	await sim.waitUntil(() => budget.stopped || sim.budgets.get(BUDGET)?.status?.currentHealthy === healthy, 40_000);
}

async function scaleWeb(sim: Sim, count: number): Promise<void> {
	await sim.setReplicas("web", count);
	await sim.waitUntil(() => budget.stopped || (webPods(sim).length === count && readyWeb(sim).length === count), 40_000);
}

async function undoBudget(sim: Sim): Promise<void> {
	const node = budgetNode;
	budgetNode = undefined;
	if (node) sim.stopDrain(node);
	await budgetDrain.catch(() => {});
	await Promise.all([sim.deleteBudget(BUDGET), node ? sim.setCordon(node, false) : undefined]);
	if (sim.deployments.has("web")) await sim.setReplicas("web", budgetReplicas);
}

/** "a pod no node will take". */
const fit = stoppable();
/** Whether node-2 was cordoned before the scenario did it. */
let fitWasCordoned = false;
const DISK_LABEL = "disktype";
const DEDICATED = "dedicated";
const REPORT = reportPod.metadata.name;
const fitNodes = (sim: Sim) => [...sim.nodes.keys()].sort();

/** The last line of kubectl describe pod's events: what the scheduler said about it. */
const schedulerEvent = (sim: Sim) => sim.events.find((x) => x.object === REPORT && (x.reason === "FailedScheduling" || x.reason === "Scheduled"));
function schedulerSaid(sim: Sim): { stdout: string } {
	const e = schedulerEvent(sim);
	return { stdout: e ? `${e.type}  ${e.reason}  ${e.message}` : "" };
}

/** Make a change and wait for the scheduler's next event about the pod. */
async function untilSaidAnew(sim: Sim, change: () => Promise<unknown>): Promise<{ stdout: string }> {
	const before = schedulerEvent(sim);
	await change();
	await sim.waitUntil(() => fit.stopped || schedulerEvent(sim) !== before, 8000);
	return schedulerSaid(sim);
}

async function undoFit(sim: Sim): Promise<void> {
	await sim.killPod(REPORT);
	const [first, second] = fitNodes(sim);
	await sim.taintNode(first, DEDICATED);
	await sim.labelNode(first, DISK_LABEL);
	if (!fitWasCordoned) await sim.setCordon(second, false);
	await sim.waitUntil(() => !sim.pods.has(REPORT), 40_000);
}

/** Set when "routing by host and path" is stopped, so a step still under way makes nothing more. */
let shopStopped = false;
/** The apply under way, which goes through its resources one by one: a clean-up has to wait for the last. */
let shopApplying: Promise<unknown> = Promise.resolve();

function applyShop(sim: Sim, resources: Parameters<Sim["apply"]>[0]): Promise<unknown> {
	shopApplying = sim.apply(resources);
	return shopApplying;
}

const controllerPod = (sim: Sim): string | undefined => {
	const pods = [...sim.pods.values()].filter((p) => p.metadata?.labels?.["app"] === "ingress-controller");
	return (pods.find((p) => !p.metadata?.deletionTimestamp) ?? pods[0])?.metadata?.name;
};

/** What kubectl get ingress prints. */
function getIngress(sim: Sim): { stdout: string } {
	const rows = [["NAME", "CLASS", "HOSTS", "ADDRESS"], ...[...sim.ingresses.values()].map((i) => [i.metadata?.name ?? "", i.spec?.ingressClassName ?? "<none>", hostsOf(i), addressOf(i)])];
	const widths = [0, 1, 2].map((c) => Math.max(...rows.map((r) => r[c].length)) + 2);
	return { stdout: rows.map((r) => r.map((cell, c) => cell.padEnd(widths[c] ?? 0)).join("").trimEnd()).join("\n") };
}

/** The client back on web-svc's NodePort first, so that nothing calls a door that is being taken away. */
async function deleteShop(sim: Sim): Promise<void> {
	sim.setFront("nodeport");
	await sim.deletePreset("p6");
	await sim.waitUntil(() => !controllerPod(sim) && !sim.ingresses.has(shopIngress.metadata.name));
}

/** The node "a node dies holding a disk" cut the power of. */
let deadNode: string | undefined;
/** Set when that scenario is stopped, so a step still under way changes nothing more. */
let deadStopped = false;

const notesPods = (sim: Sim) => [...sim.pods.values()].filter((p) => p.metadata?.labels?.["app"] === "notes");
/** The Deployment's pod that is not on its way out. */
const liveNotes = (sim: Sim) => notesPods(sim).find((p) => !p.metadata?.deletionTimestamp);
const liveNotesName = (sim: Sim) => liveNotes(sim)?.metadata?.name;
/** Its replacement, once it has been given another node than the dead one. */
const movedNotesName = (sim: Sim) => {
	const pod = liveNotes(sim);
	return pod?.spec?.nodeName && pod.spec.nodeName !== deadNode ? pod.metadata?.name : undefined;
};
const multiAttach = (sim: Sim) => sim.events.find((e) => e.reason === "FailedAttachVolume" && e.object === movedNotesName(sim));

function notesReady(sim: Sim): Promise<void> {
	return sim.waitUntil(() => {
		const pod = liveNotes(sim);
		return deadStopped || (!!pod && sim.podUiState(pod) === "ready");
	});
}

/** Power first, then the taint: it says the node is off. */
async function reviveNode(sim: Sim): Promise<void> {
	const node = deadNode;
	if (!node) return;
	await sim.setNodePower(node, true);
	await sim.waitUntil(() => !sim.isLost(node));
	await sim.setOutOfService(node, false);
	deadNode = undefined;
}

async function deleteNotesDeployment(sim: Sim): Promise<void> {
	await sim.deleteDeployment(notesDeployment.metadata.name);
	await sim.waitUntil(() => notesPods(sim).every((p) => p.metadata?.name === NOTES));
	await deleteNotes(sim);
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
		id: "podorder",
		title: "a pod starts in order",
		blurb: "init containers run before the app, one at a time; one of them is a sidecar that stays on until the app is done",
		summary: "The kubelet works down the list of init containers and goes on only when the last one has finished, or, for a sidecar, started. A sidecar stops after the app, so a pod that has work to finish can finish.",
		readout: "pods",
		steps: [
			{
				label: "kubectl apply -f backup.yaml · initContainers: wait-for-db, proxy",
				look: "room",
				pod: BACKUP,
				watch: "wait-for-db looks up the name orders-db. There is no such Service, so it exits with 1, and the kubelet runs it again, after a longer wait each time. Its turn is not over until it exits with 0, so proxy and backup have not been created: no error of theirs, just PodInitializing",
				output: true,
				run: async (sim) => {
					order.begin();
					await ensureStack(sim);
					return await order.step(async () => {
						await sim.apply([backupPod]);
						await sim.waitUntil(() => order.stopped || (backupStatus(sim)?.initContainerStatuses?.[0]?.state?.waiting?.reason ?? "") === "CrashLoopBackOff", 15_000);
						return getBackup(sim);
					});
				},
				holdMs: 10000,
			},
			{
				label: "kubectl apply -f orders-db.yaml · service/orders-db",
				look: "room",
				pod: BACKUP,
				watch: "nothing tells the pod. The kubelet's next try, when its back-off is over, finds the name and exits with 0. (The name is all it checked: this Service has no pods behind it.) Then proxy, with restartPolicy: Always: a sidecar, so the kubelet waits for its startup probe and not for its end. Last the app, backup, with the proxy already running beside it",
				output: true,
				run: (sim) =>
					order.step(async () => {
						await sim.apply([ordersDbService]);
						await sim.waitUntil(() => order.stopped || !!backupStatus(sim)?.containerStatuses?.[0]?.state?.running, 40_000);
						return getBackup(sim);
					}),
				holdMs: 6000,
			},
			{
				label: "kubectl wait pod/backup --for=jsonpath='{.status.phase}'=Succeeded",
				look: "room",
				pod: BACKUP,
				watch: "backup finishes its work and exits with 0. Only then does the kubelet stop the proxy, and the pod is Completed. If proxy were an ordinary second container, nothing would tell it to stop, and the pod would run on with its work done",
				output: true,
				run: (sim) =>
					order.step(async () => {
						await sim.waitUntil(() => order.stopped || backupStatus(sim)?.phase === "Succeeded", 40_000);
						return getBackup(sim);
					}),
				holdMs: 9000,
			},
			{
				label: "kubectl delete pod backup · kubectl delete service orders-db",
				watch: "a completed pod stays in the API, so its logs and exit codes can be read, until someone deletes it",
				run: (sim) => order.step(() => undoOrder(sim)),
				holdMs: 3000,
			},
		],
		restore: async (sim) => {
			await order.stop();
			await undoOrder(sim);
		},
	},
	{
		id: "unschedulable",
		title: "a pod no node will take",
		blurb: "a pod stays Pending, and kube-scheduler says why: how many nodes each of its filters ruled out",
		summary: "kube-scheduler puts every node through its filters and counts one reason per node: the first filter that said no. Fix that, and the next one may still say no.",
		readout: "events",
		steps: [
			{
				label: "kubectl taint nodes node-1 dedicated=batch:NoSchedule · kubectl cordon node-2",
				look: "room",
				watch: "a taint keeps out every pod that doesn't tolerate it, and a cordon marks the node unschedulable. Both are only about new pods: the ones already running there stay",
				run: async (sim) => {
					fit.begin();
					await ensureStack(sim);
					const [first, second] = fitNodes(sim);
					fitWasCordoned = sim.isCordoned(second);
					await fit.step(async () => {
						await sim.taintNode(first, DEDICATED, "batch");
						await sim.setCordon(second, true);
					});
				},
				holdMs: 7000,
			},
			{
				label: "kubectl apply -f report.yaml · nodeSelector: disktype=ssd",
				look: "room",
				watch: "the pod is in etcd but on no node: Pending. kube-scheduler put each node through its filters and none was left. It gives one reason per node, from the first filter that said no: node-1 has the taint, node-2 is cordoned, and node-3 has no label disktype=ssd",
				output: true,
				run: (sim) => fit.step(() => untilSaidAnew(sim, () => sim.apply([reportPod]))),
				holdMs: 11000,
			},
			{
				label: "kubectl uncordon node-2",
				look: "room",
				watch: "nobody has to try again by hand: kube-scheduler watches the nodes, and a change to one makes it look at the pod again. node-2 gets past the first filter now, and fails a later one: it has no label either",
				output: true,
				run: (sim) => fit.step(() => untilSaidAnew(sim, () => sim.setCordon(fitNodes(sim)[1], false))),
				holdMs: 9000,
			},
			{
				label: "kubectl label nodes node-1 disktype=ssd",
				look: "room",
				watch: "node-1 has the label the pod asks for, and still nothing changes. The taint is checked before the label, so for node-1 the reason was the taint all along, and the message said nothing about the label",
				output: true,
				run: (sim) =>
					fit.step(async () => {
						const node = fitNodes(sim)[0];
						await sim.labelNode(node, DISK_LABEL, "ssd");
						// long enough for the scheduler to have looked again, and to have nothing new to say
						await new Promise((r) => setTimeout(r, 600));
						return schedulerSaid(sim);
					}),
				holdMs: 9000,
			},
			{
				label: "kubectl taint nodes node-1 dedicated-",
				look: "room",
				pod: REPORT,
				watch: "the taint is gone and node-1 passes every filter. The pod is bound to it at once, and the kubelet there starts it. A toleration in the pod would have done too: it lets the pod past the taint, and leaves the taint there for others",
				output: true,
				run: (sim) => fit.step(() => untilSaidAnew(sim, () => sim.taintNode(fitNodes(sim)[0], DEDICATED))),
				holdMs: 9000,
			},
			{
				label: "kubectl label nodes node-1 disktype-",
				look: "room",
				pod: REPORT,
				watch: "node-1 no longer has the label, and the pod runs on. The scheduler decides once, when it binds the pod; nothing checks a nodeSelector again after that",
				run: (sim) => fit.step(() => sim.labelNode(fitNodes(sim)[0], DISK_LABEL)),
				holdMs: 7000,
			},
			{
				label: "kubectl delete pod report",
				watch: "a pod with no controller: nothing replaces it",
				run: (sim) => fit.step(() => undoFit(sim)),
				holdMs: 2500,
			},
		],
		restore: async (sim) => {
			await fit.stop();
			await undoFit(sim);
		},
	},	{
		id: "nodefull",
		title: "the node is full",
		blurb: "kube-scheduler adds up what pods request, not what they use, so a node with nothing to do can be full",
		summary: "A node is full when the requests of its pods add up to what it has. What they really use doesn't come into it, and neither does room left on other nodes: a pod has to fit on one.",
		readout: "events",
		steps: [
			{
				label: "kubectl apply -f batch.yaml · 3 replicas · requests: cpu 2500m",
				look: "room",
				watch: "each node has 4 CPUs, and each of these pods requests two and a half: so one per node. The mark beside a node's name is the sum of its pods' requests, which is all kube-scheduler goes by. These pods do nothing at all, and that changes nothing",
				output: true,
				run: async (sim) => {
					full.begin();
					await ensureStack(sim);
					return await full.step(async () => {
						await sim.apply([batchDeployment(3, "2500m")]);
						await sim.waitUntil(() => full.stopped || batchReady(sim, 3), 15_000);
						return describeAllocated(sim, fitNodes(sim)[0]);
					});
				},
				holdMs: 11000,
			},
			{
				label: "kubectl scale deployment batch --replicas=4",
				look: "room",
				watch: "the fourth pod stays Pending. Every node has 1500m of CPU left, 4500m between them, but a pod runs on one node and none of them has 2500m",
				output: true,
				run: (sim) =>
					full.step(async () => {
						await sim.setReplicas("batch", 4);
						const said = () => batchPods(sim).map((p) => (p.spec?.nodeName ? undefined : sim.schedulingFailure(p.metadata?.name ?? ""))).find(Boolean);
						await sim.waitUntil(() => full.stopped || !!said(), 8000);
						return { stdout: said() ? `Warning  FailedScheduling  ${said()}` : "" };
					}),
				holdMs: 9000,
			},
			{
				label: "kubectl apply -f pinned.yaml · nodeName: node-1",
				look: "room",
				pod: PINNED,
				watch: "this pod requests 2500m too, but names its node itself, so kube-scheduler never looks at it. The kubelet does the same sum before it takes a pod, in thousandths of a CPU, and refuses: the pod is Failed, with no container ever made. With no controller behind it, nobody tries again",
				output: true,
				run: (sim) =>
					full.step(async () => {
						await sim.apply([pinnedPod(fitNodes(sim)[0], "2500m")]);
						const refused = () => sim.events.find((e) => e.object === PINNED && e.reason.startsWith("OutOf"));
						await sim.waitUntil(() => full.stopped || !!refused(), 8000);
						const e = refused();
						return { stdout: e ? `${e.type}  ${e.reason}  ${e.message}` : "" };
					}),
				holdMs: 11000,
			},
			{
				label: "kubectl set resources deployment batch --requests=cpu=1",
				look: "room",
				watch: "the same containers, doing the same nothing, and now all four fit: only the number they ask for has changed. It is part of the pod template, so the Deployment rolls out new pods to change it",
				output: true,
				run: (sim) =>
					full.step(async () => {
						await sim.setCpuRequest("batch", "1");
						await sim.waitUntil(() => full.stopped || (batchReady(sim, 4) && batchPods(sim).every((p) => p.spec?.containers[0].resources?.requests?.cpu === "1")), 40_000);
						return describeAllocated(sim, fitNodes(sim)[0]);
					}),
				holdMs: 10000,
			},
			{
				label: "kubectl delete deployment batch · kubectl delete pod pinned",
				watch: "once a pod is gone, what it requested is free again",
				run: (sim) => full.step(() => undoFull(sim)),
				holdMs: 3000,
			},
		],
		restore: async (sim) => {
			await full.stop();
			await undoFull(sim);
		},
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
		id: "ingress",
		title: "routing by host and path",
		blurb: "one hostname for two apps: an Ingress has the rules, and a proxy in a pod, the ingress controller, follows them",
		summary: "An Ingress is only a list of rules. The work is done by an ingress controller, a proxy in an ordinary pod that you install: it watches the Ingresses, and every request goes through it.",
		readout: "ing",
		steps: [
			{ label: "checking the stack is up", run: ensureStack, holdMs: 1200 },
			{
				label: "kubectl apply -f shop-ingress.yaml",
				look: "net",
				watch: `the rules: for ${SHOP_HOST}, /api goes to api-svc and everything else to web-svc. They are stored in etcd, and that is all that happens. kube-controller-manager has no controller for Ingresses, so nothing reads them and ADDRESS stays empty`,
				output: true,
				run: async (sim) => {
					shopStopped = false;
					await deleteShop(sim);
					if (shopStopped) return;
					await applyShop(sim, [shopIngress]);
					await sim.waitUntil(() => sim.ingresses.has(shopIngress.metadata.name));
					return getIngress(sim);
				},
				holdMs: 10000,
			},
			{
				label: "kubectl apply -f ingress-controller.yaml",
				watch: "an ingress controller is a proxy that you install yourself: a Deployment, a Service to reach it by, and an IngressClass that says which Ingresses are its own. Its pod is scheduled and started like any other. Then it watches kube-apiserver, finds the Ingress of its class and writes the address of its node into it",
				output: true,
				run: async (sim) => {
					if (shopStopped) return;
					await applyShop(sim, [ingressClass, ingressControllerDeployment, ingressControllerService]);
					await sim.waitUntil(() => shopStopped || sim.endpointsOf("ingress-svc").some((e) => e.ready));
					await sim.waitUntil(() => shopStopped || !!addressOf(sim.ingresses.get(shopIngress.metadata.name)));
					return getIngress(sim);
				},
				holdMs: 9000,
			},
			{
				label: `client → http://${SHOP_HOST}`,
				look: "room",
				pod: controllerPod,
				watch: "the client now asks for / and /api in turn. Each request arrives at the controller's NodePort and goes to the controller's pod. That reads the host and path, picks the Service, and sends the request on to one of its pods. Turn on requests to see both legs",
				run: (sim) => {
					if (!shopStopped) sim.setFront("ingress");
				},
				holdMs: 10000,
			},
			{
				label: `curl http://${SHOP_HOST}/api`,
				look: "room",
				pod: controllerPod,
				watch: "the api answers, although api-svc is a ClusterIP Service that can't be reached from outside. The controller is inside. It takes the pod's IP from api-svc's EndpointSlice and calls it directly, so api-svc's ClusterIP and kube-proxy's rules for it are not in the path",
				output: true,
				run: (sim) => sim.curl(SHOP_HOST, "/api"),
				holdMs: 9000,
			},
			{
				label: "curl http://blog.example.com/",
				look: "room",
				pod: controllerPod,
				watch: "the same node, port and pod, but another name in the Host header. No rule has this host, so the controller answers 404 itself and no app sees the request",
				output: true,
				run: (sim) => sim.curl("blog.example.com", "/"),
				holdMs: 8000,
			},
			{
				label: "kubectl delete pod <ingress controller>",
				watch: "every web and api pod is still Ready, and the rules are still there, but requests fail: the only way in was this pod. Its ReplicaSet makes another, which reads the same Ingress and carries on. Real setups run two or more",
				run: async (sim) => {
					const pod = controllerPod(sim);
					if (pod && !shopStopped) await sim.killPod(pod);
				},
				holdMs: 10000,
			},
			{
				label: "kubectl delete -f ingress.yaml",
				look: "net",
				watch: "the client goes back to web-svc's own NodePort, and the Ingress, its class and its controller are deleted. web and api never changed",
				run: deleteShop,
				holdMs: 4500,
			},
		],
		restore: async (sim) => {
			shopStopped = true;
			await shopApplying.catch(() => {});
			await deleteShop(sim);
		},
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
		id: "graceful",
		title: "a pod shuts down gracefully",
		blurb: "a rolling restart under load refuses a few requests, until each pod is told to wait a moment before it stops",
		summary: "Deleting a pod tells it to stop and takes it out of the Service at the same moment. The second takes a little longer, so a pod should go on serving for a few seconds first: that is what a preStop sleep is for.",
		readout: "pods",
		steps: [
			{
				label: "kubectl apply -f web.yaml · no preStop hook",
				watch: "web's manifest has a preStop hook here. This takes it out, which is how most Deployments start. The pod template changed, so the pods are replaced",
				run: async (sim) => {
					drain.begin();
					await ensureStack(sim);
					drainReplicas = sim.deployments.get("web")?.spec?.replicas ?? 3;
					sim.setFront("nodeport");
					await drain.step(async () => {
						if (webPods(sim).some((p) => p.spec?.containers?.some((c) => c.name === "proxy"))) await sim.apply([webService]);
						await replaceWebPods(sim, () => sim.apply([webWithPreStop(sim, 0)]));
					});
				},
				holdMs: 2500,
			},
			{
				label: "hey http://node:31000/ & kubectl rollout restart deployment/web",
				watch: "about 200 requests a second while every pod is replaced. A few are usually refused. When a pod is deleted, its kubelet sends SIGTERM and the server exits at once. At the same moment the EndpointSlice controller takes the pod out of the EndpointSlice and each kube-proxy rewrites its rules, but that takes some milliseconds longer. Until then the rules still send requests to a pod that is gone",
				output: true,
				run: (sim) => drain.step(() => restartUnderLoad(sim)),
				holdMs: 11000,
			},
			{
				label: "kubectl apply -f web.yaml · preStop: sleep 5s",
				watch: "now each container has a preStop hook. The kubelet runs it before it sends SIGTERM, so the server goes on answering for five more seconds",
				run: (sim) => drain.step(() => replaceWebPods(sim, () => sim.apply([webWithPreStop(sim, 5)]))),
				holdMs: 3000,
			},
			{
				label: "kubectl delete pod <web pod> · kubectl get endpointslice",
				watch: "the pod is Terminating, but its container still runs. Its endpoint is no longer ready, so kube-proxy has stopped choosing it, yet it is still serving: a request already on its way there gets an answer. After five seconds comes SIGTERM, and then the endpoint is gone",
				output: true,
				pod: (sim) => webPods(sim).find((p) => p.metadata?.deletionTimestamp)?.metadata?.name,
				look: "room",
				run: (sim) =>
					drain.step(async () => {
						const pod = firstReady(sim, "web");
						if (!pod) return;
						await sim.killPod(pod);
						await sim.waitUntil(() => drain.stopped || [...sim.endpointSlices.values()].some((s) => s.metadata?.labels?.["kubernetes.io/service-name"] === "web-svc" && s.endpoints.some((e) => e.conditions?.terminating)), 4000);
						return endpointConditions(sim, "web-svc");
					}),
				holdMs: 9000,
			},
			{
				label: "hey http://node:31000/ & kubectl rollout restart deployment/web",
				watch: "the same restart under the same load, and nothing is refused: by the time each old server stops, no rule points at it any more. The price is that each pod takes five seconds longer to go",
				output: true,
				run: (sim) => drain.step(() => restartUnderLoad(sim)),
				holdMs: 9000,
			},
			{
				label: "kubectl apply -f web.yaml",
				watch: "back to web's own manifest, whose preStop sleep is one second. That is plenty in a cluster this small; real ones often use five to fifteen",
				run: (sim) => drain.step(() => replaceWebPods(sim, () => sim.apply([webDeployment(sim.webImage(), drainReplicas)]))),
				holdMs: 3000,
			},
		],
		restore: async (sim) => {
			await drain.stop();
			await sim.apply([webDeployment(sim.webImage(), drainReplicas)]);
		},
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
		id: "poddisk",
		title: "a pod gets its disk",
		blurb: "a claim waits for a pod, gets a disk, and keeps it: the pod is deleted and comes back on another node with its data",
		summary: "A pod only names a claim. The disk belongs to the claim, so it outlives the pod and is attached to whichever node the next one runs on.",
		readout: "events",
		steps: [
			{
				label: "kubectl apply -f notes-claim.yaml",
				look: "storage",
				watch: "a PersistentVolumeClaim asks for 1Gi from the StorageClass network-disk, and stays Pending. The class says WaitForFirstConsumer: no disk is made until a pod uses the claim, because only then is it known which node has to reach it. The bays in storage are empty",
				run: async (sim) => {
					notesStopped = false;
					await deleteNotes(sim);
					if (!notesStopped) await sim.apply([diskClass, notesClaim]);
				},
				holdMs: 9000,
			},
			{
				label: "kubectl apply -f notes-pod.yaml",
				look: "room",
				watch: "kube-scheduler picks a node first. Then the class's driver makes the disk, and the attach-detach controller has it attached to that node: the violet cable. Only then does the kubelet mount it and start the pod. A real disk takes seconds to make and attach; here it is instant",
				run: applyNotes,
				holdMs: 10000,
			},
			{
				label: "kubectl delete pod notes",
				look: "storage",
				watch: "the container and its own filesystem are gone for good. The disk is not: the kubelet unmounts it, the attach-detach controller detaches it, and it stays in its bay, because the claim still holds it",
				run: async (sim) => {
					const node = sim.pods.get(NOTES)?.spec?.nodeName;
					await sim.killPod(NOTES);
					await sim.waitUntil(() => !sim.pods.has(NOTES) && !sim.disks().some((pv) => pv.spec?.claimRef?.name === NOTES_CLAIM && sim.attachedTo(pv.metadata?.name ?? "").length > 0));
					// the next step moves the pod: keep it off the node it was on
					if (node && !notesStopped && !sim.isCordoned(node)) {
						notesCordoned = node;
						await sim.setCordon(node, true);
					}
				},
				holdMs: 7000,
			},
			{
				label: "kubectl apply -f notes-pod.yaml",
				look: "room",
				watch: "the node it ran on is cordoned, so the new pod has to go to another. It names the same claim, so it gets the same disk: nothing is copied, the disk is attached to the new node instead",
				run: applyNotes,
				holdMs: 8000,
			},
			{
				label: "kubectl exec notes -- cat /data/starts.log",
				look: "room",
				watch: "each start adds a line to this file. The new pod sees the line the first one wrote, on another node: the data came with the disk",
				output: true,
				run: async (sim) => {
					await uncordonNotes(sim);
					return await sim.exec(NOTES, ["cat", "/data/starts.log"]);
				},
				holdMs: 9000,
			},
			{
				label: "kubectl delete pod/notes pvc/notes-disk",
				look: "storage",
				watch: "now the claim goes too, and this class's reclaim policy is Delete, so the disk and its data go with it. With Retain, the disk would be kept",
				run: deleteNotes,
				holdMs: 6000,
			},
		],
		restore: async (sim) => {
			notesStopped = true;
			await uncordonNotes(sim);
			await deleteNotes(sim);
			// the class goes too, unless something else here uses it
			if (sim.claims.size === 0 && !sim.statefulSets.has("db")) await sim.deleteStorageClass(diskClass.metadata.name);
		},
	},
	{
		id: "job",
		title: "a Job runs until it is done",
		blurb: "four pods' worth of work, two at a time; then a Job that keeps failing, tried again by its controller or by the kubelet",
		summary: "A Deployment keeps pods running; a Job wants them to end. It counts the pods that exit with 0, tries again after a failure, waiting longer each time, and gives up at backoffLimit.",
		readout: "pods",
		steps: [
			{
				label: "kubectl apply -f resize.yaml · completions: 4 · parallelism: 2",
				look: "room",
				pod: (sim) => jobPods(sim, "resize")[0]?.metadata?.name,
				watch: "each pod works for 4 seconds and exits with 0, and that is what the Job counts. It wants four, and never has more than two running: when a pair is done, the next pair starts. The finished pods stay, so that you can still read their logs",
				output: true,
				run: async (sim) => {
					work.begin();
					return await work.step(async () => {
						await undoJobs(sim);
						return await runJob(sim, job("resize", ["sleep", "4"], { completions: 4, parallelism: 2 }));
					});
				},
				holdMs: 8000,
			},
			{
				label: "kubectl apply -f import.yaml · restartPolicy: Never",
				look: "room",
				pod: (sim) => jobPods(sim, "import")[0]?.metadata?.name,
				watch: "this one exits with 1. With restartPolicy Never the kubelet leaves it at that, and the Job controller makes another pod: after 10 seconds here, then it would be 20, then 40. backoffLimit is 1, so the second failure is the last. Both pods stay, to look into",
				output: true,
				run: (sim) => work.step(() => runJob(sim, job("import", ["sh", "-c", "sleep 1 && false"], { backoffLimit: 1 }))),
				holdMs: 9000,
			},
			{
				label: "kubectl apply -f retry.yaml · restartPolicy: OnFailure",
				look: "room",
				pod: (sim) => jobPods(sim, "retry")[0]?.metadata?.name,
				watch: "the same failure, but now the kubelet tries again, inside the same pod: watch RESTARTS go up. The Job controller only adds up the restarts. At backoffLimit, 2 here, it gives up and deletes the pod, and its logs go with it",
				output: true,
				run: (sim) => work.step(() => runJob(sim, job("retry", ["sh", "-c", "sleep 1 && false"], { backoffLimit: 2 }, "OnFailure"))),
				holdMs: 9000,
			},
			{
				label: "kubectl delete job resize import retry",
				look: "room",
				watch: "nothing else would clean up: a finished Job stays, with its pods, until someone deletes it, or until ttlSecondsAfterFinished has passed if it has one",
				run: (sim) => work.step(() => undoJobs(sim)),
				holdMs: 3000,
			},
		],
		restore: async (sim) => {
			await work.stop();
			await undoJobs(sim);
		},
	},
	{
		id: "daemonset",
		title: "a pod on every node",
		blurb: "a DaemonSet gives each node one pod: delete it and it comes back to the same node, even a cordoned one",
		summary: "A DaemonSet has no replicas to set: it keeps one pod on every node its pods can run on. Log collectors and network plugins run this way, and in most clusters so does kube-proxy.",
		readout: "pods",
		steps: [
			{
				label: "kubectl apply -f node-agent.yaml",
				look: "room",
				pod: (sim) => agentOn(sim, agentNode(sim))?.metadata?.name,
				watch: "nothing in the manifest says how many pods. There are three nodes, so the DaemonSet controller makes three, each with a node affinity that names one node. kube-scheduler still binds them, but has no choice left to make. A node that joins later gets its pod the same way",
				output: true,
				run: async (sim) => {
					every.begin();
					await ensureStack(sim);
					return await every.step(async () => {
						await sim.apply([nodeAgent]);
						await agentsReady(sim);
						return getAgents(sim);
					});
				},
				holdMs: 9000,
			},
			{
				label: "kubectl delete pod <node-agent on node-2>",
				look: "room",
				pod: (sim) => agentOn(sim, agentNode(sim))?.metadata?.name,
				watch: "a ReplicaSet's replacement can go to any node. This one can only go back to node-2: that is the node without a pod. The controller waits for the old one to be gone first, so there are never two on a node",
				output: true,
				run: (sim) => every.step(() => replaceAgent(sim, agentNode(sim))),
				holdMs: 8000,
			},
			{
				label: "kubectl drain node-2 --ignore-daemonsets",
				look: "room",
				pod: (sim) => agentOn(sim, agentNode(sim))?.metadata?.name,
				watch: "drain cordons node-2 and removes its pods, and their ReplicaSets make new ones on other nodes. The agent stays. Without that flag kubectl refuses to drain a node with a DaemonSet's pod on it, because removing the pod is pointless: see the next step",
				output: true,
				run: (sim) =>
					every.step(async () => {
						const node = agentNode(sim);
						if (!sim.isCordoned(node)) everyCordoned = node;
						await drainUntil(sim, node, () => every.stopped);
						return getAgents(sim);
					}),
				holdMs: 8000,
			},
			{
				label: "kubectl delete pod <node-agent on node-2>",
				look: "room",
				pod: (sim) => agentOn(sim, agentNode(sim))?.metadata?.name,
				watch: "node-2 is still cordoned, and the new pod goes there all the same. A cordon is a taint, node.kubernetes.io/unschedulable, and the DaemonSet controller gives all its pods a toleration for it. Click the new pod to see the others: they stay on a node that is NotReady, too",
				output: true,
				run: (sim) => every.step(() => replaceAgent(sim, agentNode(sim))),
				holdMs: 9000,
			},
			{
				label: "kubectl uncordon node-2 · kubectl rollout restart daemonset/node-agent",
				look: "room",
				pod: (sim) => agentOn(sim, agentNode(sim))?.metadata?.name,
				watch: "the update goes one node at a time, and the old pod stops before the new one starts: maxUnavailable is 1 and maxSurge 0. For a moment a node has no agent. A Deployment would start the new pod first",
				output: true,
				run: (sim) =>
					every.step(async () => {
						await uncordonEvery(sim);
						const old = agentPods(sim).map((p) => p.metadata?.uid);
						await sim.restartDaemonSet(AGENT);
						await agentsReady(sim, old);
						return getAgents(sim);
					}),
				holdMs: 6000,
			},
			{
				label: "kubectl delete daemonset node-agent",
				look: "room",
				watch: "its pods go with it: the garbage collector deletes what the DaemonSet owned",
				run: (sim) => every.step(() => undoEvery(sim)),
				holdMs: 3000,
			},
		],
		restore: async (sim) => {
			await every.stop();
			await undoEvery(sim);
		},
	},
	{
		id: "statefulset",
		title: "a StatefulSet keeps names and disks",
		blurb: "db-0 and db-1 start in order, each with its own disk; delete one or scale it away, and it comes back as itself",
		summary: "A Deployment's pods are interchangeable. A StatefulSet's are not: each has a number, and the number keeps its name, its DNS name and its disk.",
		readout: "pods",
		steps: [
			{
				label: "kubectl apply -f db.yaml",
				look: "room",
				watch: "the pods are numbered, not given random names, and start in order: db-1 is created only once db-0 is Ready. The StatefulSet makes a claim for each from its volumeClaimTemplates, data-db-0 and data-db-1, so each pod has a disk of its own",
				run: async (sim) => {
					dbStopped = false;
					await deleteDb(sim);
					if (!dbStopped) await sim.apply([diskClass, dbService, dbStatefulSet()]);
					await dbReady(sim, 2);
				},
				holdMs: 8000,
			},
			{
				label: "kubectl delete pod db-0",
				look: "room",
				watch: "a ReplicaSet would make a pod with a new name. The StatefulSet waits until the old db-0 is completely gone, then makes db-0 again, with the claim data-db-0: never two of them, so never two pods writing to one disk",
				run: async (sim) => {
					const old = sim.pods.get("db-0")?.metadata?.uid;
					await sim.killPod("db-0");
					if (old) await dbReady(sim, 2, old);
				},
				holdMs: 7000,
			},
			{
				label: "kubectl exec db-1 -- nslookup db-0.db-svc",
				look: "room",
				watch: "the new db-0 has a new IP, shown on its pause plate, but the same name. db-svc is headless: it has no IP of its own, and CoreDNS answers with the pod's. Other pods find db-0 by name, whatever its IP is now",
				output: true,
				run: (sim) => sim.exec("db-1", ["nslookup", "db-0.db-svc"]),
				holdMs: 9000,
			},
			{
				label: "kubectl exec db-0 -- cat /data/starts.log",
				look: "room",
				watch: "a line for each start on this disk: the first db-0's, and this one's",
				output: true,
				run: (sim) => sim.exec("db-0", ["cat", "/data/starts.log"]),
				holdMs: 6500,
			},
			{
				label: "kubectl scale statefulset/db --replicas=1",
				look: "storage",
				watch: "scaling down takes the highest number first, so db-1 goes. Its claim and its disk stay, attached to nothing: a StatefulSet doesn't delete data unless it is told to",
				run: async (sim) => {
					await sim.scaleStatefulSet("db", 1);
					await sim.waitUntil(() => dbStopped || (!sim.pods.has("db-1") && sim.disks().filter((pv) => sim.attachedTo(pv.metadata?.name ?? "").length > 0).length <= 1));
				},
				holdMs: 7000,
			},
			{
				label: "scale back to 2 · kubectl exec db-1 -- cat /data/starts.log",
				look: "room",
				pod: "db-1",
				watch: "db-1 is made again, finds the claim data-db-1 already there, and carries on with the disk it left",
				output: true,
				run: async (sim) => {
					if (dbStopped) return;
					await sim.scaleStatefulSet("db", 2);
					await dbReady(sim, 2);
					return await sim.exec("db-1", ["cat", "/data/starts.log"]);
				},
				holdMs: 7500,
			},
			{
				label: "kubectl delete -f db.yaml · kubectl delete pvc -l app=db",
				look: "room",
				watch: "deleting the StatefulSet deletes its pods, but not the claims. Those are deleted here by hand, and only then do the disks go",
				run: deleteDb,
				holdMs: 5000,
			},
		],
		restore: (sim) => {
			dbStopped = true;
			return deleteDb(sim);
		},
	},
	{
		id: "deaddisk",
		title: "a node dies holding a disk",
		blurb: "the replacement pod is made, but can't start: its disk is still attached to the dead node, until someone says that the node is really off",
		summary: "A silent node may be dead, or only cut off and still writing. Kubernetes can't tell which, so it keeps the disk where it is until the node is back or someone vouches that it is off.",
		readout: "pods",
		steps: [
			{
				label: "kubectl apply -f notes.yaml",
				look: "room",
				pod: liveNotesName,
				watch: "a Deployment with one pod, and a claim for its disk. The disk is attached to the node the pod runs on: the violet cable",
				run: async (sim) => {
					deadStopped = false;
					await deleteNotesDeployment(sim);
					if (!deadStopped) await sim.apply([diskClass, notesClaim, notesDeployment]);
					await notesReady(sim);
				},
				holdMs: 6000,
			},
			{
				label: "that node loses power",
				look: "storage",
				watch: "the disk is not inside the machine, so it and its data are fine. But it is still attached to the dead node: attaching and detaching is up to the cluster, and the cluster hasn't noticed yet",
				run: async (sim) => {
					const node = liveNotes(sim)?.spec?.nodeName;
					if (!node || deadStopped) return;
					deadNode = node;
					await sim.setNodePower(node, false);
				},
				holdMs: 6000,
			},
			{
				label: "NotReady · evicted · a replacement is made",
				look: "room",
				pod: movedNotesName,
				watch: "the node is marked NotReady, and later its pods are evicted. The ReplicaSet makes a new notes pod and kube-scheduler gives it another node, but it doesn't start: its volume stays at \"not attached\"",
				run: (sim) => sim.waitUntil(() => deadStopped || !!multiAttach(sim), 30_000),
				holdMs: 7000,
			},
			{
				label: "kubectl describe pod · its last event",
				look: "storage",
				watch: "the old pod stays Terminating: only its own kubelet can confirm that it stopped. The node may be dead, or only cut off and still writing, and two nodes writing to one disk would ruin it. So the disk stays where it is",
				output: true,
				run: async (sim) => {
					const e = multiAttach(sim);
					return { stdout: e ? `${e.reason}: ${e.message}` : "" };
				},
				holdMs: 12000,
			},
			{
				label: "kubectl taint nodes · out-of-service",
				look: "room",
				pod: movedNotesName,
				watch: "you can see what the cluster can't: the machine is off. The taint node.kubernetes.io/out-of-service says so. kube-controller-manager then deletes the node's pods without waiting for its kubelet, and detaches the disk without waiting for an unmount. It is attached to the new node, and the pod starts",
				run: async (sim) => {
					if (!deadNode || deadStopped) return;
					await sim.setOutOfService(deadNode, true);
					await notesReady(sim);
				},
				holdMs: 10000,
			},
			{
				label: "kubectl exec deploy/notes -- cat /data/starts.log",
				look: "room",
				pod: movedNotesName,
				watch: "the line the first pod wrote before its node died is still there",
				output: true,
				run: async (sim) => {
					const pod = liveNotesName(sim);
					return pod ? await sim.exec(pod, ["cat", "/data/starts.log"]) : undefined;
				},
				holdMs: 7000,
			},
			{
				label: "power back · the taint is taken off",
				look: "room",
				watch: "nothing removes that taint for you: until you do, no new pod is put on the node. The notes pod and its disk stay where they are now",
				run: reviveNode,
				holdMs: 6000,
			},
			{
				label: "kubectl delete deploy/notes pvc/notes-disk",
				look: "storage",
				watch: "the pod goes, then the claim, and the disk with it",
				run: deleteNotesDeployment,
				holdMs: 4000,
			},
		],
		restore: async (sim) => {
			deadStopped = true;
			await reviveNode(sim);
			await deleteNotesDeployment(sim);
			if (sim.claims.size === 0 && !sim.statefulSets.has("db")) await sim.deleteStorageClass(diskClass.metadata.name);
		},
	},
	{
		id: "budget",
		title: "a drain waits for the budget",
		blurb: "a PodDisruptionBudget refuses an eviction, and kubectl drain keeps asking until there is a pod to spare",
		summary: "A drain evicts pods, and an eviction asks the PodDisruptionBudget first. Only evictions do: kubectl delete, a rolling update and a node that loses power never ask it.",
		readout: "pods",
		steps: [
			{
				label: "kubectl apply -f web-pdb.yaml · minAvailable: 3",
				look: "room",
				watch: "a PodDisruptionBudget says how many of the web pods must stay Ready. The disruption controller counts them: three are, three must be, so none may be evicted now. It writes that number into the budget's status and does nothing else",
				output: true,
				run: async (sim) => {
					budget.begin();
					budgetReplicas = sim.deployments.get("web")?.spec?.replicas ?? 3;
					await ensureStack(sim);
					return await budget.step(async () => {
						await scaleWeb(sim, 3);
						await sim.apply([webBudget(3)]);
						await budgetCounts(sim, 3);
						return getBudget(sim);
					});
				},
				holdMs: 8000,
			},
			{
				label: "kubectl drain node-2 --ignore-daemonsets",
				look: "room",
				pod: (sim) => webOn(sim, budgetNode ?? nodeWithWeb(sim))?.metadata?.name,
				watch: "no budget covers the api pods, so they are evicted. For the web pod the API server answers 429, Too Many Requests: it stays, still serving, and kubectl asks again every 5 seconds",
				output: true,
				run: (sim) =>
					budget.step(async () => {
						const node = nodeWithWeb(sim);
						if (!sim.isCordoned(node)) budgetNode = node;
						const pod = webOn(sim, node)?.metadata?.name ?? "";
						budgetDrain = sim.drainNode(node);
						await sim.waitUntil(() => budget.stopped || (sim.refusedEvictions(node).has(pod) && sim.drainablePods(node).length === 1), 40_000);
						return { stdout: `error when evicting pods/"${pod}" -n "default" (will retry after 5s): ${sim.refusedEvictions(node).get(pod) ?? ""}` };
					}),
				holdMs: 9000,
			},
			{
				label: "kubectl scale deployment/web --replicas=4",
				look: "room",
				pod: (sim) => webOn(sim, budgetNode)?.metadata?.name,
				watch: "a fourth web pod starts on another node. Once it is Ready there is one to spare, and the next time kubectl asks, the API server takes one off the number allowed and deletes the pod. The drain is done, and there were never fewer than three Ready",
				output: true,
				run: (sim) =>
					budget.step(async () => {
						const node = budgetNode ?? nodeWithWeb(sim);
						const pod = webOn(sim, node)?.metadata?.name ?? "";
						await sim.setReplicas("web", 4);
						await sim.waitUntil(() => budget.stopped || !sim.isDraining(node), 60_000);
						return { stdout: sim.isDraining(node) ? "" : `pod/${pod} evicted\nnode/${node} drained` };
					}),
				holdMs: 9000,
			},
			{
				label: "kubectl uncordon node-2 · kubectl delete pdb web",
				look: "room",
				watch: "node-2 takes pods again, but nothing moves back by itself: the scheduler places new pods and never moves running ones. web goes back to its number of replicas",
				run: (sim) =>
					budget.step(async () => {
						await undoBudget(sim);
						await scaleWeb(sim, budgetReplicas);
					}),
				holdMs: 3000,
			},
		],
		restore: async (sim) => {
			await budget.stop();
			await undoBudget(sim);
		},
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
				watch: "its kubelet has stopped renewing its Lease: the node lifecycle controller marks the node NotReady, taints it unreachable, and marks its pods not ready, so Services stop sending them traffic",
				run: () => undefined,
				holdMs: 10000,
			},
			{
				label: "its pods are evicted · replacements start elsewhere",
				watch: "every pod tolerates that taint for a while. When the time is up, the taint eviction controller deletes the node's pods; their ReplicaSets create replacements, and kube-scheduler puts them on the nodes that are still up",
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
		scenarios: ["coldstart", "podstart", "podorder", "unschedulable", "nodefull"],
	},
	{
		id: "owners",
		title: "Who owns a pod",
		intro: "A Deployment owns ReplicaSets, a ReplicaSet owns pods, and labels tie each pod to its owner. A DaemonSet and a Job own theirs directly. Open get rs in the kubectl panel to follow along.",
		scenarios: ["rskeeps", "rsowner", "daemonset", "job"],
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
		intro: "Services, EndpointSlices, DNS and Ingress: how a request finds a pod that can answer it.",
		scenarios: ["scaleout", "dns", "ingress"],
	},
	{
		id: "rollouts",
		title: "Shipping changes",
		intro: "A new version is a new ReplicaSet. The strategy decides how the old pods make way.",
		scenarios: ["goodrollout", "graceful", "badrollout", "recreate"],
	},
	{
		id: "storage",
		title: "Keeping data",
		intro: "A container's files go when it does. A claim gets a pod a disk that stays, wherever the pod runs next.",
		scenarios: ["poddisk", "statefulset", "deaddisk"],
	},
	{
		id: "failure",
		title: "When things break",
		intro: "Machines fail or need work, and traffic spikes: what the cluster does about it, and what it leaves to you.",
		scenarios: ["budget", "nodefail", "trafficburst"],
	},
];
