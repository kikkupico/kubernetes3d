import { describe, expect, it, vi } from "vitest";
import type { ClusterApplyResource, V1Pod } from "@ngrok/webernetes";
import { addressOf } from "./ingress";
import { SHOP_HOST, shopIngress, webDeployment } from "./manifests";
import { scenarios } from "./scenarios";
import { LIVENESS_FILE, NODE_GRACE_MS, Sim, WEB_VERSIONS, containerReason, containerStatus, mainContainer, readyColumn } from "./sim";

async function waitUntil(pred: () => boolean | Promise<boolean>, timeoutMs = 15_000): Promise<void> {
	const t0 = Date.now();
	while (Date.now() - t0 < timeoutMs) {
		if (await pred()) return;
		await new Promise((r) => setTimeout(r, 50));
	}
	throw new Error("waitUntil timed out");
}

async function retryConflict<T>(fn: () => Promise<T>): Promise<T> {
	for (let i = 0; ; i++) {
		try {
			return await fn();
		} catch (err) {
			if (i >= 5 || !String(err).includes("409")) throw err;
			await new Promise((r) => setTimeout(r, 50));
		}
	}
}

describe("Sim unit helpers", () => {
	it("computes podUiState, restartsOf, lastTermination, and livenessFailing", () => {
		const sim = new Sim();

		const creatingPod = { metadata: { name: "p1" }, status: {} } as V1Pod;
		expect(sim.podUiState(creatingPod)).toBe("creating");

		const readyPod = {
			metadata: { name: "p2" },
			status: { conditions: [{ type: "Ready", status: "True" }] },
		} as V1Pod;
		expect(sim.podUiState(readyPod)).toBe("ready");

		const terminatingPod = {
			metadata: { name: "p3", deletionTimestamp: new Date() },
			status: { conditions: [{ type: "Ready", status: "True" }] },
		} as V1Pod;
		expect(sim.podUiState(terminatingPod)).toBe("terminating");

		const crashWaitingPod = {
			metadata: { name: "p4" },
			status: {
				containerStatuses: [{ name: "web", restartCount: 2, state: { waiting: { reason: "CrashLoopBackOff" } } }],
			},
		} as V1Pod;
		expect(sim.podUiState(crashWaitingPod)).toBe("crashloop");
		expect(sim.restartsOf(crashWaitingPod)).toBe(2);

		const restartedNotRunningPod = {
			metadata: { name: "p5" },
			status: {
				containerStatuses: [
					{
						name: "web",
						restartCount: 1,
						state: {},
						lastState: { terminated: { reason: "Error", exitCode: 1 } },
					},
				],
			},
		} as V1Pod;
		expect(sim.podUiState(restartedNotRunningPod)).toBe("crashloop");
		expect(sim.lastTermination(restartedNotRunningPod)).toBe("Error (exit 1)");
		expect(sim.lastTermination(undefined)).toBeUndefined();
		expect(sim.restartsOf(undefined)).toBe(0);

		// livenessFailing checks recent Unhealthy Liveness event without subsequent Started
		expect(sim.livenessFailing("api-1")).toBe(false);
		sim.events.unshift({
			reason: "Unhealthy",
			message: "Liveness probe failed: cat /tmp/healthy",
			type: "Warning",
			at: Date.now(),
			object: "api-1",
		});
		expect(sim.livenessFailing("api-1")).toBe(true);
		sim.events.unshift({
			reason: "Started",
			message: "Started container api",
			type: "Normal",
			at: Date.now(),
			object: "api-1",
		});
		expect(sim.livenessFailing("api-1")).toBe(false);
	});

	it("reports initial build-mode states, blockedBy, defaults, and metrics", async () => {
		const sim = new Sim();
		await sim.boot("build");

		expect(sim.isComplete()).toBe(false);
		expect(sim.apiOk).toBe(false);
		expect(sim.stateOf("etcd")).toBe("absent");
		expect(sim.stateOf("apiserver")).toBe("absent");
		expect(sim.stateOf("cni")).toBe("absent");
		expect(sim.stateOf("scheduler")).toBe("absent");
		expect(sim.blockedBy("etcd")).toBeUndefined();
		expect(sim.blockedBy("apiserver")).toBe("needs etcd");
		expect(sim.blockedBy("controllers")).toBe("needs kube-apiserver");
		expect(sim.nextNode()).toBe("node-1");

		expect(sim.webImage()).toBe(WEB_VERSIONS[0]);
		expect(sim.strategyOf("web")).toBe("RollingUpdate");
		expect(sim.rolloutOf("web")).toBeUndefined();
		expect(sim.avgLatency()).toBe(0);
		expect(sim.successRate()).toBeUndefined();
		expect(sim.qps()).toBe(0);
		expect(sim.cachedImages("node-1")).toEqual([]);
		expect(sim.pendingPodCount()).toBe(0);
		expect(sim.pendingPods()).toEqual([]);
		expect(sim.ingressNode()).toBeUndefined();
		expect(sim.isLost("node-1")).toBe(false);
		expect(sim.isPowered("node-1")).toBe(true);

		const onChange = vi.fn();
		sim.onChange(onChange);
		sim.selectPreset("p2");
		expect(sim.activePreset).toBe("p2");
		expect(onChange).toHaveBeenCalledTimes(1);

		sim.latencies.push(10, 20, 30);
		expect(sim.avgLatency()).toBe(20);
		sim.requestTimes.push(Date.now(), Date.now());
		expect(sim.qps()).toBe(0.4);
	});
});

// a cluster of its own for each test, paused when the test ends
const simIt = it.extend<{ sim: Sim }>({
	sim: async ({}, use) => {
		const sim = new Sim();
		await use(sim);
		sim.setRps(0);
		if (sim.cluster) sim.cluster.pause();
	},
});

// These mostly wait for the cluster, so they all run at once (maxConcurrency in vitest.config.ts).
// scenarios.ts keeps some state per scenario: play each scenario in one test only.
describe.concurrent("Sim integration with webernetes", () => {
	simIt("boots a complete cluster, applies presets, serves traffic, runs exec/nslookup, scales, cordons, and stops/starts components", async ({ sim }) => {
		const pulses: unknown[] = [];
		sim.onPulse((p) => pulses.push(p));

		await sim.boot("empty");
		expect(sim.isComplete()).toBe(true);
		expect(sim.apiOk).toBe(true);
		expect(sim.nodes.size).toBe(3);
		expect(sim.nextNode()).toBeUndefined();
		expect(sim.ingressNode()).toBe("node-1");

		// Apply full stack (web + api)
		await sim.applyPreset("p3");
		await Promise.all([sim.waitForEndpoints("web-svc"), sim.waitForEndpoints("api-svc")]);

		expect(sim.deployments.has("web")).toBe(true);
		expect(sim.deployments.has("api")).toBe(true);
		expect(sim.services.has("web-svc")).toBe(true);
		expect(sim.services.has("api-svc")).toBe(true);

		const webEndpoints = sim.endpointsOf("web-svc");
		expect(webEndpoints.some((e) => e.ready)).toBe(true);

		// Verify startup tracking & resolvConf on a ready web pod
		const readyWebPod = [...sim.pods.values()].find(
			(p) => p.metadata?.labels?.app === "web" && sim.podUiState(p) === "ready",
		)!;
		expect(readyWebPod).toBeDefined();
		const podName = readyWebPod.metadata!.name!;
		expect(sim.startupStep(podName)).toBeUndefined();
		const resolv = sim.resolvConfOf(readyWebPod);
		expect(resolv?.nameservers).toContain("10.96.0.10");

		// kubectl exec: cat /tmp/healthy and nslookup api-svc
		const catRes = await sim.exec(podName, ["cat", LIVENESS_FILE]);
		expect(catRes.exitCode).toBe(0);
		expect(catRes.stdout).toContain("ok");

		const dnsRes = await sim.exec(podName, ["nslookup", "api-svc"]);
		expect(dnsRes.exitCode).toBe(0);
		expect(dnsRes.stdout).toContain("api-svc.default.svc.cluster.local");
		expect(sim.dnsLookups.some((l) => l.name === "api-svc" && l.from === podName)).toBe(true);

		// exec on missing pod returns exitCode 126
		const errRes = await sim.exec("does-not-exist", ["true"]);
		expect(errRes.exitCode).toBe(126);

		// Send traffic via setRps and verify 200 responses
		sim.setRps(5);
		await waitUntil(() => sim.stats.ok > 0 && sim.lastBody.includes("web 1.27 ok"), 10_000);
		expect(sim.successRate()).toBeGreaterThan(0);
		expect(pulses.length).toBeGreaterThan(0);
		sim.setRps(0);

		// Scale web replicas, change strategy & image
		await retryConflict(() => sim.setReplicas("web", 4));
		await waitUntil(() => sim.deployments.get("web")?.spec?.replicas === 4, 5_000);
		await retryConflict(() => sim.setStrategy("web", "Recreate"));
		await waitUntil(() => sim.strategyOf("web") === "Recreate", 5_000);
		await retryConflict(() => sim.setStrategy("web", "RollingUpdate"));
		await waitUntil(() => sim.strategyOf("web") === "RollingUpdate", 5_000);
		await retryConflict(() => sim.setWebImage("web:1.29"));
		await waitUntil(() => sim.webImage() === "web:1.29", 5_000);
		await retryConflict(() => sim.rolloutRestart("web"));
		expect(sim.rolloutOf("web")?.desired).toBe(4);

		// Cordon and uncordon node-1
		await sim.setCordon("node-1", true);
		expect(sim.isCordoned("node-1")).toBe(true);
		await sim.setCordon("node-1", false);
		expect(sim.isCordoned("node-1")).toBe(false);

		// Freeze & unfreeze
		sim.toggleFreeze();
		expect(sim.frozen).toBe(true);
		sim.toggleFreeze();
		expect(sim.frozen).toBe(false);

		// Stop and restart scheduler
		await sim.stop("scheduler");
		expect(sim.stateOf("scheduler")).toBe("off");
		await sim.start("scheduler");
		await waitUntil(() => sim.stateOf("scheduler") === "up", 10_000);

		// Stop and restart apiserver
		await sim.stop("apiserver");
		expect(sim.apiOk).toBe(false);
		expect(sim.stateOf("apiserver")).toBe("off");
		await sim.start("apiserver");
		expect(sim.apiOk).toBe(true);

		// Delete preset
		await sim.deletePreset("p3");
		await waitUntil(() => !sim.deployments.has("web") && !sim.services.has("web-svc"), 10_000);
	}, 25_000);

	simIt("runs a pod with a proxy sidecar: one IP and localhost, but each container fails and restarts on its own", async ({ sim }) => {
		await sim.boot("empty");
		await sim.applyPreset("p4");
		await sim.waitForEndpoints("web-svc");
		await waitUntil(() => [...sim.pods.values()].some((p) => sim.podUiState(p) === "ready"), 10_000);
		const pod = [...sim.pods.values()].find((p) => sim.podUiState(p) === "ready")!;
		const name = pod.metadata!.name!;

		// the kubelet lists statuses by name, so the sidecar's comes first: never read [0] as the app's
		expect(pod.status?.containerStatuses?.map((c) => c.name)).toEqual(["proxy", "web"]);
		expect(mainContainer(pod)?.name).toBe("web");

		// traffic goes Service → proxy :15001 → localhost:8080 → the web container
		sim.setRps(5);
		await waitUntil(() => sim.lastBody.includes("web 1.27 ok"), 10_000);
		sim.setRps(0);

		// exec with no -c lands in the first container in the spec, as kubectl does
		const env = await sim.exec(name, ["cat", LIVENESS_FILE]);
		expect(env.exitCode).toBe(0);

		// each container has its own filesystem: break only the proxy's liveness file
		expect((await sim.breakLiveness(name, "proxy")).exitCode).toBe(0);
		expect((await sim.exec(name, ["cat", LIVENESS_FILE])).exitCode).toBe(0);
		await waitUntil(() => (containerStatus(sim.pods.get(name), "proxy")?.restartCount ?? 0) > 0, 15_000);
		const after = sim.pods.get(name)!;
		expect(containerStatus(after, "web")?.restartCount ?? 0).toBe(0);
		expect(sim.restartsOf(after)).toBe(containerStatus(after, "proxy")?.restartCount);
		// the same pod: same name, same sandbox IP
		expect(after.status?.podIP).toBe(pod.status?.podIP);
		expect(containerReason(after)).toBeDefined();
	}, 30_000);

	simIt("adds the sidecar Deployment first and the Service after, so no request fails on the way", async ({ sim }) => {
		await sim.boot("empty");
		await sim.applyPreset("p1");
		await sim.waitForEndpoints("web-svc");
		await sim.waitForRollout("web");
		sim.setRps(5);
		await waitUntil(() => sim.stats.ok > 3, 10_000);
		await sim.addWebSidecar();
		expect(sim.deployments.get("web")?.spec?.template?.spec?.containers?.map((c) => c.name)).toEqual(["web", "proxy"]);
		expect([...sim.pods.values()].every((p) => p.spec?.containers?.length === 2)).toBe(true);
		await sim.routeWebToSidecar();
		const before = sim.stats.ok;
		await waitUntil(() => sim.stats.ok > before + 5, 10_000);
		expect(sim.stats.err).toBe(0);
		await sim.removeWebSidecar();
		await sim.waitForRollout("web", (c) => c.length === 1);
		sim.setRps(0);
		expect(sim.stats.err).toBe(0);
	}, 60_000);

	simIt("supports manual build order and manual pod binding when scheduler is absent", async ({ sim }) => {
		await sim.boot("build");

		await sim.start("etcd");
		expect(sim.stateOf("etcd")).toBe("up");
		expect(sim.blockedBy("apiserver")).toBeUndefined();

		await sim.start("apiserver");
		expect(sim.apiOk).toBe(true);
		expect(sim.stateOf("apiserver")).toBe("up");
		expect(sim.blockedBy("dns")).toBe("its pods need a Ready node");

		await sim.start("controllers");
		await waitUntil(() => sim.stateOf("controllers") === "up", 10_000);

		await sim.joinNode();
		expect(sim.nodes.has("node-1")).toBe(true);
		await sim.start("cni");
		expect(sim.stateOf("cni")).toBe("up");

		// Apply web deployment with no scheduler running -> pods stay Pending
		await sim.applyPreset("web-deploy");
		await waitUntil(() => sim.pendingPodCount() > 0, 10_000);

		const pending = sim.pendingPods()[0];
		expect(pending).toBeDefined();
		await sim.bindPod(pending.metadata!.name!, "node-1");
		await waitUntil(() => sim.podsOnNode("node-1").some((p) => p.metadata?.name === pending.metadata!.name), 10_000);
	}, 20_000);

	simIt("keeps a node-local volume's data through a power cut, and its pod off every other node", async ({ sim }) => {
		await sim.boot("empty");
		const ready = (name: string) => {
			const pod = sim.pods.get(name);
			return !!pod && sim.podUiState(pod) === "ready";
		};
		const usesClaim = (name: string): ClusterApplyResource =>
			({
				apiVersion: "v1",
				kind: "Pod",
				metadata: { name, namespace: "default" },
				spec: {
					terminationGracePeriodSeconds: 0,
					volumes: [{ name: "data", persistentVolumeClaim: { claimName: "local" } }],
					containers: [
						{
							name: "c",
							image: "busybox:latest",
							command: ["sleep", "3600"],
							volumeMounts: [{ name: "data", mountPath: "/data" }],
						},
					],
				},
			});
		await sim.cluster.apply([
			{
				apiVersion: "storage.k8s.io/v1",
				kind: "StorageClass",
				metadata: { name: "local-path" },
				provisioner: "rancher.io/local-path",
				volumeBindingMode: "WaitForFirstConsumer",
			},
			{
				apiVersion: "v1",
				kind: "PersistentVolumeClaim",
				metadata: { name: "local", namespace: "default" },
				spec: {
					storageClassName: "local-path",
					accessModes: ["ReadWriteOnce"],
					resources: { requests: { storage: "1Gi" } },
				},
			},
			usesClaim("first"),
		]);
		await waitUntil(() => ready("first"));
		const node = sim.pods.get("first")!.spec!.nodeName!;
		expect((await sim.exec("first", ["sh", "-c", "echo kept > /data/f"])).exitCode).toBe(0);

		// the machine restarts: new kubelet, new containers, the same disk
		await sim.setNodePower(node, false);
		await sim.setNodePower(node, true);
		await vi.waitFor(async () => expect((await sim.exec("first", ["cat", "/data/f"])).stdout).toBe("kept\n"), 10_000);

		// with the node lost, a pod that needs that disk waits for it
		await sim.killPod("first");
		await waitUntil(() => !sim.pods.has("first"));
		await sim.setNodePower(node, false);
		await waitUntil(() => sim.isLost(node));
		// NoSchedule comes first, NoExecute right after it
		await waitUntil(() => sim.allTaintsOf(node).length === 2);
		expect(sim.allTaintsOf(node).sort()).toEqual(["node.kubernetes.io/unreachable:NoExecute", "node.kubernetes.io/unreachable:NoSchedule"]);
		await sim.cluster.apply([usesClaim("second")]);
		await waitUntil(() => sim.events.some((e) => e.object === "second" && e.reason === "FailedScheduling"));
		expect(sim.pods.get("second")?.spec?.nodeName).toBeUndefined();

		await sim.setNodePower(node, true);
		await waitUntil(() => ready("second"));
		expect(sim.pods.get("second")?.spec?.nodeName).toBe(node);
		expect((await sim.exec("second", ["cat", "/data/f"])).stdout).toBe("kept\n");
	}, 40_000);

	simIt("follows a StatefulSet's disk from pod to pod, and keeps it when the app is deleted", async ({ sim }) => {
		await sim.boot("empty");
		await sim.applyPreset("p5");
		const ready = (name: string) => {
			const pod = sim.pods.get(name);
			return !!pod && sim.podUiState(pod) === "ready";
		};
		await waitUntil(() => ready("db-0") && ready("db-1"), 25_000);
		const volume = () => sim.claimVolumesOf(sim.pods.get("db-0"))[0];
		expect(volume()).toMatchObject({ name: "data", claimName: "data-db-0", mountPath: "/data", network: true, attached: true });
		expect(sim.disks().map((pv) => pv.spec?.claimRef?.name)).toEqual(["data-db-0", "data-db-1"]);
		const disk = volume().pv!.metadata!.name!;
		const first = sim.pods.get("db-0")!;
		expect(sim.attachedTo(disk)).toEqual([first.spec!.nodeName]);

		// somewhere else, with the same name and the same disk
		await sim.setCordon(first.spec!.nodeName!, true);
		await sim.killPod("db-0");
		await waitUntil(() => ready("db-0") && sim.pods.get("db-0")!.metadata!.uid !== first.metadata!.uid, 25_000);
		const node = sim.pods.get("db-0")!.spec!.nodeName!;
		expect(node).not.toBe(first.spec!.nodeName);
		expect(volume().pv?.metadata?.name).toBe(disk);
		expect(sim.attachedTo(disk)).toEqual([node]);
		expect((await sim.exec("db-0", ["cat", "/data/starts.log"])).stdout).toBe(`start 1: db-0 on ${first.spec!.nodeName}\nstart 2: db-0 on ${node}\n`);

		// delete -f takes the pods; the claims and their disks stay, attached to nothing
		await sim.deletePreset("p5");
		await waitUntil(() => sim.pods.size === 0 && sim.attachments.size === 0, 25_000);
		expect(sim.disks().length).toBe(2);
		expect(sim.statefulSets.size + sim.storageClasses.size).toBe(0);
		// and a deleted claim takes its disk with it
		await sim.deleteClaim("data-db-0");
		await waitUntil(() => sim.disks().length === 1);
	}, 90_000);

	simIt("plays \"a pod gets its disk\" as its text tells it, and cleans up when stopped partway", async ({ sim }) => {
		await sim.boot("empty");
		const sc = scenarios.find((x) => x.id === "poddisk")!;
		const [claim, start, remove, again, read, end] = sc.steps;

		await claim.run(sim);
		await waitUntil(() => sim.events.some((e) => e.object === "notes-disk" && e.reason === "WaitForFirstConsumer"));
		expect(sim.claims.get("notes-disk")?.status?.phase).toBe("Pending");
		expect(sim.disks()).toEqual([]);

		await start.run(sim);
		const first = sim.pods.get("notes")!.spec!.nodeName!;
		const disk = sim.disks()[0].metadata!.name!;
		expect(sim.attachedTo(disk)).toEqual([first]);

		await remove.run(sim);
		expect(sim.pods.has("notes")).toBe(false);
		expect(sim.disks().map((pv) => pv.metadata?.name)).toEqual([disk]);
		expect(sim.attachedTo(disk)).toEqual([]);

		await again.run(sim);
		const second = sim.pods.get("notes")!.spec!.nodeName!;
		expect(second).not.toBe(first);
		expect(sim.attachedTo(disk)).toEqual([second]);
		expect(await read.run(sim)).toMatchObject({ stdout: `start 1: notes on ${first}\nstart 2: notes on ${second}\n` });
		await waitUntil(() => !sim.isCordoned(first));

		await end.run(sim);
		expect(sim.disks()).toEqual([]);

		// stopped while the pod is away and its node cordoned
		await claim.run(sim);
		await start.run(sim);
		await remove.run(sim);
		await sc.restore!(sim);
		await waitUntil(() => sim.storageClasses.size === 0 && sim.claims.size === 0 && sim.disks().length === 0);
		expect([...sim.nodes.keys()].filter((n) => sim.isCordoned(n))).toEqual([]);
		await again.run(sim);
		expect(sim.pods.has("notes")).toBe(false);
	}, 60_000);

	simIt("plays \"a StatefulSet keeps names and disks\" as its text tells it", async ({ sim }) => {
		await sim.boot("empty");
		const sc = scenarios.find((x) => x.id === "statefulset")!;
		const [apply, remove, lookup, read, down, up, end] = sc.steps;
		const uid = (name: string) => sim.pods.get(name)?.metadata?.uid;
		const diskOf = (name: string) => sim.claimVolumesOf(sim.pods.get(name))[0]?.pv?.metadata?.name;
		// what was there each time something changed: both claims below are about never, not about the end
		let early = false;
		const zeros = new Set<string>();
		sim.onChange(() => {
			const zero = sim.pods.get("db-0");
			if (!zeros.size && sim.pods.has("db-1") && (!zero || sim.podUiState(zero) !== "ready")) early = true;
		});

		await apply.run(sim);
		expect([...sim.pods.keys()].sort()).toEqual(["db-0", "db-1"]);
		expect(early).toBe(false);
		const [first, disk0, disk1] = [uid("db-0")!, diskOf("db-0"), diskOf("db-1")];
		expect(disk0).not.toBe(disk1);

		zeros.add(first);
		await remove.run(sim);
		expect(uid("db-0")).not.toBe(first);
		expect(diskOf("db-0")).toBe(disk0);
		expect(sim.podUiState(sim.pods.get("db-0")!)).toBe("ready");

		const ip = sim.pods.get("db-0")!.status!.podIP!;
		expect(((await lookup.run(sim)) as { stdout: string }).stdout).toContain(`Name:\tdb-0.db-svc.default.svc.cluster.local\nAddress:\t${ip}\n`);
		expect(((await read.run(sim)) as { stdout: string }).stdout.trim().split("\n").length).toBe(2);

		await down.run(sim);
		expect([...sim.pods.keys()]).toEqual(["db-0"]);
		expect(sim.attachedTo(disk1!)).toEqual([]);
		expect(sim.disks().length).toBe(2);

		const log = ((await up.run(sim)) as { stdout: string }).stdout;
		expect(diskOf("db-1")).toBe(disk1);
		expect(log.trim().split("\n").length).toBe(2);

		await end.run(sim);
		expect([sim.pods.size, sim.claims.size, sim.disks().length, sim.storageClasses.size]).toEqual([0, 0, 0, 0]);
	}, 60_000);

	simIt("plays \"a node dies holding a disk\" as its text tells it, and revives the node when stopped partway", async ({ sim }) => {
		await sim.boot("empty");
		const sc = scenarios.find((x) => x.id === "deaddisk")!;
		const [apply, cut, replace, describeIt, taint, read, back, end] = sc.steps;
		const notes = () => [...sim.pods.values()].filter((p) => p.metadata?.labels?.["app"] === "notes");

		await apply.run(sim);
		const old = notes()[0].metadata!.name!;
		const dead = notes()[0].spec!.nodeName!;
		const disk = sim.disks()[0].metadata!.name!;

		await cut.run(sim);
		expect(sim.isPowered(dead)).toBe(false);
		expect(sim.attachedTo(disk)).toEqual([dead]);

		await replace.run(sim);
		expect(notes().length).toBe(2);
		expect(sim.pods.get(old)?.metadata?.deletionTimestamp).toBeDefined();
		const fresh = notes().find((p) => p.metadata?.name !== old)!;
		const home = fresh.spec!.nodeName!;
		expect(home).not.toBe(dead);
		expect(((await describeIt.run(sim)) as { stdout: string }).stdout).toContain(`Multi-Attach error for volume "${disk}" Volume is already used by pod(s) ${old}`);
		// and it stays that way
		await new Promise((r) => setTimeout(r, 3000));
		expect(sim.attachedTo(disk)).toEqual([dead]);
		expect(sim.podUiState(sim.pods.get(fresh.metadata!.name!)!)).not.toBe("ready");

		await taint.run(sim);
		expect(notes().map((p) => p.metadata?.name)).toEqual([fresh.metadata!.name]);
		expect(sim.podUiState(notes()[0])).toBe("ready");
		expect(sim.attachedTo(disk)).toEqual([home]);
		expect(await read.run(sim)).toMatchObject({ stdout: `start 1: ${old} on ${dead}\nstart 2: ${fresh.metadata!.name} on ${home}\n` });

		await back.run(sim);
		await waitUntil(() => !sim.isOutOfService(dead));
		expect(sim.isPowered(dead)).toBe(true);
		expect(sim.attachedTo(disk)).toEqual([home]);
		await end.run(sim);
		expect([sim.pods.size, sim.claims.size, sim.disks().length]).toEqual([0, 0, 0]);

		// stopped while the node is off and tainted
		await apply.run(sim);
		await cut.run(sim);
		await replace.run(sim);
		await taint.run(sim);
		await sc.restore!(sim);
		await waitUntil(() => sim.pods.size === 0 && sim.disks().length === 0 && sim.storageClasses.size === 0);
		for (const n of sim.nodes.keys()) expect([sim.isPowered(n), sim.isOutOfService(n), sim.isLost(n)]).toEqual([true, false, false]);
	}, 120_000);

	simIt("finds out about a dead node from its Lease, and only while kube-controller-manager runs", async ({ sim }) => {
		await sim.boot("empty");
		await sim.apply([webDeployment(sim.webImage(), 3)]);
		const web = () => [...sim.pods.values()].filter((p) => p.metadata?.labels?.["app"] === "web");
		await waitUntil(() => web().length === 3 && web().every((p) => sim.podUiState(p) === "ready"));
		const dead = web()[0].spec!.nodeName!;
		const old = web().filter((p) => p.spec?.nodeName === dead).map((p) => p.metadata!.name!);
		expect(sim.allTaintsOf(dead)).toEqual([]);

		// stopped, nobody is counting
		await sim.stop("controllers");
		await waitUntil(() => sim.stateOf("controllers") === "off");
		await sim.setNodePower(dead, false);
		await new Promise((r) => setTimeout(r, NODE_GRACE_MS + 2000));
		expect([sim.isLost(dead), sim.silence.get(dead)]).toEqual([false, undefined]);

		// started, it counts from the beginning
		await sim.start("controllers");
		await waitUntil(() => sim.silence.has(dead));
		expect(sim.isLost(dead)).toBe(false);
		await waitUntil(() => sim.isLost(dead));
		await waitUntil(() => sim.allTaintsOf(dead).length === 2);
		expect(sim.allTaintsOf(dead)).toEqual(["node.kubernetes.io/unreachable:NoSchedule", "node.kubernetes.io/unreachable:NoExecute"]);
		expect(sim.evictsIn(dead)).toBeGreaterThan(5000);
		expect(sim.pods.get(old[0])?.metadata?.deletionTimestamp).toBeUndefined();

		await waitUntil(() => old.every((n) => sim.pods.get(n)?.metadata?.deletionTimestamp));
		expect(sim.evictsIn(dead)).toBe(0);
		await waitUntil(() => web().filter((p) => sim.podUiState(p) === "ready").length === 3);

		// the node is back: its kubelet says that the old pods have stopped
		await sim.setNodePower(dead, true);
		await waitUntil(() => old.every((n) => !sim.pods.has(n)) && sim.allTaintsOf(dead).length === 0);
		expect([sim.isLost(dead), sim.silence.has(dead)]).toEqual([false, false]);
	}, 60_000);

	simIt("routes by host and path through an ingress controller that is a pod", { timeout: 60_000 }, async ({ sim }) => {
		const s = sim;
		const direct: string[] = [];
		s.onPulse((p) => {
			if (p.internal && !p.serviceName) direct.push(`${p.fromPodName?.startsWith("ingress-controller-")} ${p.podName?.split("-")[0]}`);
		});
		await s.boot("empty");
		await s.applyPreset("p3");
		await Promise.all([s.waitForEndpoints("web-svc"), s.waitForEndpoints("api-svc")]);

		// rules alone do nothing
		await s.apply([shopIngress]);
		expect((await s.curl(SHOP_HOST, "/")).stdout).toContain("Connection refused");
		expect(addressOf(s.ingresses.get("shop"))).toBe("");
		s.setFront("ingress");
		expect(s.front).toBe("nodeport");

		await s.applyPreset("p6");
		await s.waitForEndpoints("ingress-svc");
		expect(s.front).toBe("ingress");
		expect((await s.curl(SHOP_HOST, "/")).stdout).toContain("web 1.27 ok");
		expect((await s.curl(SHOP_HOST, "/api")).stdout).toBe('{"api":"2.4"}');
		expect((await s.curl("blog.example.com", "/")).stdout).toContain("404");
		expect(new Set(direct)).toEqual(new Set(["true web", "true api"]));

		// an Ingress of a class that isn't its own is not its business
		await s.apply([{ ...shopIngress, metadata: { name: "other", namespace: "default" }, spec: { ingressClassName: "nobody", rules: [{ ...shopIngress.spec.rules[0], host: "other.example.com" }] } }]);
		await waitUntil(() => s.ingresses.has("other"), 5_000);
		expect((await s.curl("other.example.com", "/")).stdout).toContain("404");

		// the controller writes the address of the node it runs on, and then leaves the object alone
		const controller = () => [...s.pods.values()].find((p) => p.metadata?.labels?.app === "ingress-controller" && !p.metadata.deletionTimestamp);
		const ipOf = (node = "") => s.nodes.get(node)?.status?.addresses?.find((a) => a.type === "InternalIP")?.address;
		await waitUntil(() => addressOf(s.ingresses.get("shop")) === ipOf(controller()?.spec?.nodeName), 5_000);
		const settled = s.ingresses.get("shop")?.metadata?.resourceVersion;
		await new Promise((r) => setTimeout(r, 700));
		expect(s.ingresses.get("shop")?.metadata?.resourceVersion).toBe(settled);

		expect(addressOf(s.ingresses.get("other"))).toBe("");

		// no endpoints behind the rule: the controller says so itself
		await retryConflict(() => s.setReplicas("api", 0));
		await waitUntil(() => s.endpointsOf("api-svc").every((e) => !e.ready), 10_000);
		await waitUntil(async () => (await s.curl(SHOP_HOST, "/api")).stdout.startsWith("503"), 5_000);

		// it is an ordinary pod: without it nothing gets in, and its replacement carries on
		const old = controller()!.metadata!.name!;
		await s.killPod(old);
		await waitUntil(async () => (await s.curl(SHOP_HOST, "/")).stdout.includes("refused"), 5_000);
		await waitUntil(async () => (await s.curl(SHOP_HOST, "/")).stdout.includes("web 1.27 ok"), 15_000);
		expect(controller()?.metadata?.name).not.toBe(old);

		await s.deletePreset("p6");
		await waitUntil(() => !s.ingresses.has("shop") && !s.ingressClasses.has("example") && !s.services.has("ingress-svc"), 5_000);
		expect(s.front).toBe("nodeport");
	});

	simIt("plays \"routing by host and path\" as its text tells it, and cleans up when stopped partway", async ({ sim }) => {
		const s = sim;
		await s.boot("empty");
		const sc = scenarios.find((x) => x.id === "ingress")!;
		const [stack, rules, install, client, api, blog, kill, end] = sc.steps;
		const out = async (step: (typeof sc.steps)[number]) => ((await step.run(s)) as { stdout: string }).stdout;
		const left = () => [s.ingresses.size, s.ingressClasses.size, Number(s.deployments.has("ingress-controller")), Number(s.services.has("ingress-svc"))];

		await stack.run(s);
		expect((await out(rules)).split("\n")[1]).toMatch(/^shop +example +shop\.example\.com$/);
		expect((await out(install)).split("\n")[1]).toMatch(/^shop +example +shop\.example\.com +\d+\.\d+\.\d+\.\d+$/);
		await client.run(s);
		expect(s.front).toBe("ingress");
		expect(await out(api)).toBe('{"api":"2.4"}');
		expect(await out(blog)).toContain("404");

		// requests fail while the controller's pod is replaced, though every app pod stays Ready
		s.setRps(5);
		await waitUntil(() => s.stats.ok > 3, 10_000);
		const failed = s.stats.err;
		await kill.run(s);
		await waitUntil(() => s.stats.err > failed, 10_000);
		expect([...s.pods.values()].filter((p) => p.metadata?.labels?.app !== "ingress-controller").every((p) => s.podUiState(p) === "ready")).toBe(true);
		const ok = s.stats.ok;
		await waitUntil(() => s.stats.ok > ok + 3, 15_000);
		s.setRps(0);
		await end.run(s);
		expect(left()).toEqual([0, 0, 0, 0]);
		expect(s.front).toBe("nodeport");

		// stopped while the controller is still being installed
		await rules.run(s);
		const running = install.run(s);
		await sc.restore!(s);
		await running;
		expect(left()).toEqual([0, 0, 0, 0]);
	}, 60_000);

	simIt("plays \"a pod shuts down gracefully\" as its text tells it, and puts web back when stopped partway", async ({ sim }) => {
		const s = sim;
		await s.boot("empty");
		const sc = scenarios.find((x) => x.id === "graceful")!;
		const [without, refused, withHook, remove, none, end] = sc.steps;
		const web = () => [...s.pods.values()].filter((p) => p.metadata?.labels?.app === "web");
		const hooks = () => new Set(web().map((p) => mainContainer(p)?.lifecycle?.preStop?.sleep?.seconds));
		const out = async (step: (typeof sc.steps)[number]) => ((await step.run(s)) as { stdout: string }).stdout;

		await without.run(s);
		expect(hooks()).toEqual(new Set([undefined]));
		// usually a few are refused, but that is a race: only what is printed can be relied on
		expect(await out(refused)).toMatch(/^Status code distribution:\n {2}\[200\]\t\d{3,} responses(\nError distribution:\n {2}\[\d+\]\tconnect: connection refused)?$/);

		await withHook.run(s);
		expect(hooks()).toEqual(new Set([5]));
		expect(await out(remove)).toMatch(/\n\S+ +false +true +true(\n|$)/);
		expect(await out(none)).toMatch(/^Status code distribution:\n {2}\[200\]\t\d{3,} responses$/);
		await end.run(s);
		expect(hooks()).toEqual(new Set([1]));
		expect(web().length).toBe(3);

		// stopped during the load test: the test ends, and web gets its own manifest back
		await without.run(s);
		const running = refused.run(s);
		await sc.restore!(s);
		await running;
		await s.waitForRollout("web");
		await waitUntil(() => web().length === 3 && hooks().size === 1 && hooks().has(1), 20_000);
	}, 120_000);

	simIt("plays \"a pod on every node\" as its text tells it, and undoes it when stopped partway", async ({ sim }) => {
		const s = sim;
		await s.boot("empty");
		const sc = scenarios.find((x) => x.id === "daemonset")!;
		const [apply, remove, drain, again, restart, end] = sc.steps;
		const agents = () => [...s.pods.values()].filter((p) => p.metadata?.labels?.app === "node-agent");
		const uids = () => new Map(agents().map((p) => [p.spec?.nodeName, p.metadata?.uid]));
		const everywhere = ["node-1", "node-2", "node-3"];
		// at every change, for what the text says never happens
		let crowded = false;
		let mostMissing = 0;
		let settled = false;
		s.onChange(() => {
			const on = agents().map((p) => p.spec?.nodeName).filter(Boolean);
			if (new Set(on).size < on.length) crowded = true;
			if (settled) mostMissing = Math.max(mostMissing, 3 - agents().filter((p) => s.podUiState(p) === "ready").length);
		});

		await apply.run(s);
		expect([...uids().keys()].sort()).toEqual(everywhere);
		expect(s.daemonSets.get("node-agent")?.status).toMatchObject({ desiredNumberScheduled: 3, numberReady: 3 });
		const first = uids();
		const out = ((await remove.run(s)) as { stdout: string }).stdout;
		expect(out.split("\n").map((l) => l.split(/ +/).slice(1).join(" "))).toEqual(["STATUS NODE", ...everywhere.map((n) => `Running ${n}`)]);
		const second = uids();
		expect(second.get("node-2")).not.toBe(first.get("node-2"));
		expect(second.get("node-1")).toBe(first.get("node-1"));

		await drain.run(s);
		expect(s.isCordoned("node-2")).toBe(true);
		expect(s.podsOnNode("node-2").map((p) => p.metadata?.uid)).toEqual([second.get("node-2")]);
		await again.run(s);
		expect(s.isCordoned("node-2")).toBe(true);
		expect(uids().get("node-2")).not.toBe(second.get("node-2"));

		const before = new Set(uids().values());
		settled = true;
		await restart.run(s);
		settled = false;
		expect(s.isCordoned("node-2")).toBe(false);
		expect([...uids().values()].some((uid) => before.has(uid))).toBe(false);
		expect(mostMissing).toBe(1);
		expect(crowded).toBe(false);
		await end.run(s);
		expect(agents()).toEqual([]);

		// stopped with the node drained
		await apply.run(s);
		await drain.run(s);
		await sc.restore!(s);
		expect(agents()).toEqual([]);
		expect(s.isCordoned("node-2")).toBe(false);
	}, 60_000);

	simIt("plays \"a Job runs until it is done\" as its text tells it, and undoes it when stopped partway", async ({ sim }) => {
		const s = sim;
		await s.boot("empty");
		const sc = scenarios.find((x) => x.id === "job")!;
		const [apply, fails, restarts, end] = sc.steps;
		const out = async (step: (typeof sc.steps)[number]) => ((await step.run(s)) as { stdout: string }).stdout;
		const podsOf = (name: string) => [...s.pods.values()].filter((p) => p.metadata?.labels?.["job-name"] === name);
		let most = 0;
		let mostRestarts = 0;
		const retried = new Set<string>();
		s.onChange(() => {
			most = Math.max(most, podsOf("resize").filter((p) => p.status?.phase === "Running").length);
			for (const p of podsOf("retry")) {
				retried.add(p.metadata!.name!);
				mostRestarts = Math.max(mostRestarts, p.status?.containerStatuses?.[0]?.restartCount ?? 0);
			}
		});

		expect(await out(apply)).toMatch(/^NAME.*\nresize {3}Complete {3}4\/4$/);
		expect(most).toBe(2);
		expect(podsOf("resize").map((p) => s.podUiState(p))).toEqual(Array(4).fill("completed"));

		expect(await out(fails)).toContain("Warning  BackoffLimitExceeded  Job has reached the specified backoff limit");
		expect(podsOf("import").map((p) => p.status?.phase)).toEqual(["Failed", "Failed"]);
		const born = podsOf("import").map((p) => p.metadata!.creationTimestamp!.getTime());
		expect(Math.abs(born[0] - born[1])).toBeGreaterThanOrEqual(10_000);

		expect(await out(restarts)).toContain("BackoffLimitExceeded");
		expect(retried.size).toBe(1);
		expect(mostRestarts).toBe(2);
		// Failed is written once the pod has stopped; the pod itself goes just after
		await waitUntil(() => podsOf("retry").length === 0);
		await end.run(s);
		expect([s.jobs.size, s.pods.size]).toEqual([0, 0]);

		// stopped while the first pair is at work
		const under = apply.run(s);
		await waitUntil(() => podsOf("resize").length === 2);
		await sc.restore!(s);
		await under;
		expect([s.jobs.size, s.pods.size]).toEqual([0, 0]);
	}, 90_000);

	simIt("plays \"a drain waits for the budget\" as its text tells it, and undoes it when stopped partway", async ({ sim }) => {
		const s = sim;
		await s.boot("empty");
		const sc = scenarios.find((x) => x.id === "budget")!;
		const [apply, drain, scale, end] = sc.steps;
		const out = async (step: (typeof sc.steps)[number]) => ((await step.run(s)) as { stdout: string }).stdout;
		const web = () => [...s.pods.values()].filter((p) => p.metadata?.labels?.app === "web");
		const ready = () => web().filter((p) => s.podUiState(p) === "ready").length;
		let fewest = Infinity;
		let watching = false;
		s.onChange(() => {
			if (watching) fewest = Math.min(fewest, ready());
		});

		expect(await out(apply)).toBe("NAME   ALLOWED DISRUPTIONS\nweb    0");
		watching = true;
		expect(await out(drain)).toContain("(will retry after 5s): Cannot evict pod as it would violate the pod's disruption budget.");
		const node = [...s.nodes.keys()].find((n) => s.isDraining(n))!;
		expect(s.isCordoned(node)).toBe(true);
		// it asks again, and is refused again
		await new Promise((r) => setTimeout(r, 6000));
		const stuck = s.drainablePods(node);
		expect(stuck.map((p) => p.metadata?.labels?.app)).toEqual(["web"]);
		expect(s.podUiState(stuck[0])).toBe("ready");

		expect(await out(scale)).toBe(`pod/${stuck[0].metadata!.name} evicted\nnode/${node} drained`);
		expect(s.drainablePods(node)).toEqual([]);
		expect(fewest).toBe(3);
		watching = false;
		await end.run(s);
		expect(s.isCordoned(node)).toBe(false);
		expect(s.budgets.size).toBe(0);
		expect(ready()).toBe(3);

		// stopped while the drain waits
		await apply.run(s);
		await drain.run(s);
		await sc.restore!(s);
		await waitUntil(() => s.budgets.size === 0);
		expect([...s.nodes.keys()].filter((n) => s.isDraining(n) || s.isCordoned(n))).toEqual([]);
		await waitUntil(() => ready() === 3);
	}, 120_000);

	simIt("plays \"a pod no node will take\" as its text tells it, and undoes it when stopped partway", async ({ sim }) => {
		const s = sim;
		await s.boot("empty");
		const sc = scenarios.find((x) => x.id === "unschedulable")!;
		const [setup, apply, uncordon, label, untaint, unlabel, end] = sc.steps;
		const out = async (step: (typeof sc.steps)[number]) => ((await step.run(s)) as { stdout: string }).stdout;
		const report = () => s.pods.get("report");
		const failed = "Warning  FailedScheduling  0/3 nodes are available: ";
		const two = `${failed}1 node(s) had untolerated taint(s), 2 node(s) didn't match Pod's node affinity/selector.`;
		const clean = () => [...s.nodes.values()].every((n) => !n.spec?.taints && !n.spec?.unschedulable && !n.metadata?.labels?.disktype);

		await setup.run(s);
		const running = s.podsOnNode("node-1").length + s.podsOnNode("node-2").length;
		expect(running).toBeGreaterThan(0);
		expect(await out(apply)).toBe(`${failed}1 node(s) didn't match Pod's node affinity/selector, 1 node(s) had untolerated taint(s), 1 node(s) were unschedulable.`);
		expect(s.podsOnNode("node-1").length + s.podsOnNode("node-2").length).toBe(running);
		expect(s.pendingPods().map((p) => p.metadata?.name)).toEqual(["report"]);
		expect(await out(uncordon)).toBe(two);
		expect(await out(label)).toBe(two);
		expect(report()?.spec?.nodeName).toBeUndefined();
		expect(await out(untaint)).toBe("Normal  Scheduled  Successfully assigned default/report to node-1");
		await waitUntil(() => !!report() && s.podUiState(report()!) === "ready");
		await unlabel.run(s);
		await new Promise((r) => setTimeout(r, 1000));
		expect(s.podUiState(report()!)).toBe("ready");
		expect(report()?.spec?.nodeName).toBe("node-1");
		await end.run(s);
		expect(report()).toBeUndefined();
		await waitUntil(clean);

		// stopped while the pod is Pending
		await setup.run(s);
		await apply.run(s);
		await sc.restore!(s);
		// played again at once, the scheduler says the same again, and the step sees that it did
		await setup.run(s);
		const t0 = Date.now();
		expect(await out(apply)).toContain("were unschedulable");
		expect(Date.now() - t0).toBeLessThan(5000);
		await sc.restore!(s);
		expect(report()).toBeUndefined();
		await waitUntil(clean);
	}, 60_000);

	simIt("plays \"the node is full\" as its text tells it, and undoes it when stopped partway", async ({ sim }) => {
		const s = sim;
		await s.boot("empty");
		const sc = scenarios.find((x) => x.id === "nodefull")!;
		const [apply, scale, pin, lower, end] = sc.steps;
		const out = async (step: (typeof sc.steps)[number]) => ((await step.run(s)) as { stdout: string }).stdout;
		const batch = () => [...s.pods.values()].filter((p) => p.metadata?.labels?.app === "batch");
		const cpu = () => [...s.nodes.keys()].map((n) => s.allocated(n, "cpu"));
		const failed = "Warning  FailedScheduling  0/3 nodes are available: 3 Insufficient cpu.";

		expect(await out(apply)).toContain("cpu       2500m (62%)");
		expect(cpu()).toEqual(Array(3).fill({ requested: "2500m", allocatable: "4", percent: 62 }));
		expect(await out(scale)).toBe(failed);
		expect(s.pendingPods()).toHaveLength(1);
		expect(await out(pin)).toBe("Warning  OutOfcpu  Node didn't have enough resource: cpu, requested: 2500, used: 2500, capacity: 4000");
		await waitUntil(() => s.pods.get("pinned")?.status?.phase === "Failed");
		expect(s.podUiState(s.pods.get("pinned")!)).toBe("failed");
		expect(s.refused(s.pods.get("pinned")!)).toBe(true);
		expect(s.startups.get("pinned")?.namedNode).toBe(true);
		expect(batch().some((p) => s.startups.get(p.metadata!.name!)?.namedNode)).toBe(false);
		// the refused pod takes up nothing
		expect(s.allocated("node-1", "cpu").requested).toBe("2500m");
		await lower.run(s);
		expect(batch().map((p) => s.podUiState(p))).toEqual(Array(4).fill("ready"));
		expect(batch().every((p) => p.spec?.containers[0].resources?.requests?.cpu === "1")).toBe(true);
		await end.run(s);
		const clean = () => batch().length === 0 && !s.pods.has("pinned") && cpu().every((a) => a.requested === "0");
		expect(clean()).toBe(true);

		// stopped while a pod is Pending and another refused
		await apply.run(s);
		expect(await out(scale)).toBe(failed);
		await pin.run(s);
		await sc.restore!(s);
		expect(clean()).toBe(true);
	}, 90_000);

	simIt("plays \"a pod starts in order\" as its text tells it, and undoes it when stopped partway", async ({ sim }) => {
		const s = sim;
		await s.boot("empty");
		const sc = scenarios.find((x) => x.id === "podorder")!;
		const [apply, service, finish, end] = sc.steps;
		const out = async (step: (typeof sc.steps)[number]) => ((await step.run(s)) as { stdout: string }).stdout;
		const pod = () => s.pods.get("backup")!;
		const status = (name: string) => containerStatus(pod(), name);

		expect(await out(apply)).toMatch(/^backup +0\/2 +Init:CrashLoopBackOff$/m);
		expect(s.restartsOf(pod())).toBeGreaterThan(0);
		expect(s.podUiState(pod())).toBe("crashloop");
		expect(status("wait-for-db")?.lastState?.terminated?.exitCode).toBe(1);
		for (const name of ["proxy", "backup"]) {
			expect(status(name)?.containerID).toBeFalsy();
			expect(status(name)?.state?.waiting?.reason).toBe("PodInitializing");
		}

		// proxy has to have started before backup does
		let early = false;
		const watch = setInterval(() => (early ||= !!status("backup")?.state?.running && !status("proxy")?.started), 20);
		expect(await out(service)).toMatch(/^backup +2\/2 +Running$/m);
		clearInterval(watch);
		expect(early).toBe(false);
		// its init container's tries no longer count
		expect(s.restartsOf(pod())).toBe(0);
		expect(s.podUiState(pod())).toBe("ready");
		// the start that is timed is the app container's, not an init container's
		const started = status("backup")!.state!.running!.startedAt!.getTime();
		expect(Math.abs(s.startups.get("backup")!.at.started! - started)).toBeLessThan(500);

		expect(await out(finish)).toMatch(/^backup +0\/2 +Completed$/m);
		expect(s.podUiState(pod())).toBe("completed");
		const ended = (name: string) => status(name)!.state!.terminated!;
		expect(ended("proxy").exitCode).toBe(0);
		expect(ended("proxy").finishedAt!.getTime()).toBeGreaterThan(ended("backup").finishedAt!.getTime());
		expect(s.events.some((e) => e.reason === "Killing" && e.container === "proxy" && e.init)).toBe(true);
		await end.run(s);
		const clean = () => !s.pods.has("backup") && !s.services.has("orders-db");
		expect(clean()).toBe(true);

		// stopped while the first init container is still failing
		await apply.run(s);
		await sc.restore!(s);
		expect(clean()).toBe(true);
	}, 90_000);

	it("gives a pod with init containers the STATUS and READY kubectl prints", () => {
		type Status = NonNullable<NonNullable<V1Pod["status"]>["initContainerStatuses"]>[number];
		const cs = (name: string, state: Status["state"], more: Partial<Status> = {}): Status => ({ name, image: "", imageID: "", ready: false, restartCount: 0, state, ...more });
		const pod = (inits: Status[], app: Status, initialized = false): V1Pod => ({
			metadata: { name: "p" },
			spec: {
				initContainers: [{ name: "one" }, { name: "side", restartPolicy: "Always" }],
				containers: [{ name: "app" }],
			},
			status: { initContainerStatuses: inits, containerStatuses: [app], conditions: [{ type: "Initialized", status: initialized ? "True" : "False" }] },
		});
		const said = (p: V1Pod) => `${readyColumn(p)} ${containerReason(p)}`;
		const wait = { waiting: { reason: "PodInitializing" } };
		const done = { terminated: { exitCode: 0, reason: "Completed" } };
		const run = { running: {} };
		expect(said(pod([cs("one", run), cs("side", wait)], cs("app", wait)))).toBe("0/2 Init:0/2");
		expect(said(pod([cs("one", { terminated: { exitCode: 1, reason: "Error" } }), cs("side", wait)], cs("app", wait)))).toBe("0/2 Init:Error");
		expect(said(pod([cs("one", done, { ready: true }), cs("side", run, { started: false })], cs("app", wait)))).toBe("0/2 Init:1/2");
		expect(said(pod([cs("one", done, { ready: true }), cs("side", run, { started: true, ready: true })], cs("app", wait), true))).toBe("1/2 PodInitializing");
		expect(said(pod([cs("one", done, { ready: true }), cs("side", run, { started: true, ready: true })], cs("app", run, { ready: true }), true))).toBe("2/2 Running");
		expect(said(pod([cs("one", done, { ready: true }), cs("side", done)], cs("app", done), true))).toBe("0/2 Completed");
	});
});
