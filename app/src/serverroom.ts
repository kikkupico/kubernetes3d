// ==========================================================================
// kubernetes3d — a live Kubernetes cluster, illustrated as a server room
//
// The room is a drawing style, not a metaphor. Every box, label and cable on
// screen is a real Kubernetes object or component, named the way kubectl and
// the docs name it: Nodes, Pods, kubelet, kube-proxy, containerd, cni0, the
// pod network, Services and their EndpointSlices, kube-apiserver, etcd,
// kube-scheduler, kube-controller-manager. Racks, rack units, bezels, lamps
// and patch cables are only how they are drawn, so the state reads as a place
// you can point at.
//
// The rules the drawing keeps:
//
//   1. A node is drawn as a rack, and its pods are the units in it. The rack's
//      node components (eth0 and its iptables rules, cni0, kubelet,
//      kube-proxy, containerd) sit above the
//      pods. Empty rack space is blanking panel with nothing written on it,
//      because the simulator has no resource capacity to show.
//
//   2. Every cable is a real relationship, drawn from one component to the
//      other: a pod's veth into cni0, cni0 onto the pod network, the kubelet
//      and kube-proxy watching kube-apiserver, kube-proxy writing its node's
//      iptables rules, containerd pulling from the registry, the client
//      reaching the NodePort.
//
//   3. Traffic is drawn where it goes. A request from the client lands on a
//      node's NodePort on eth0, the iptables rules kube-proxy wrote send it to
//      a ready endpoint, and it crosses the pod network only if that pod is on
//      another node. kube-proxy itself is never in the path: it lights up
//      when it rewrites the rules, not when a request passes. A web pod
//      calling api-svc never leaves the cluster.
//
//   4. A part that is not there is drawn as the empty place it goes, with a key
//      to add it. A part that was stopped stays in its place, dark. Both are
//      real: the process is not running, and the cluster behaves accordingly.
//
// Cutting a node's power really ends its kubelet and containers. The cluster is
// not told, and shows its last known state until it notices, as a real one does.
// ==========================================================================

import "@ambientcss/css/ambient.css";
import "@ambientcss/components/styles.css";
import "./light.css";
import "./style.css";
import "./serverroom.css";

import type { V1Ingress, V1PersistentVolume, V1Pod } from "@ngrok/webernetes";
import { buildSteps, takeApart, type BuildStep } from "./build";
import { NODE_GRACE_MS, NODE_TOLERATION_MS, Sim, STARTUP_STEPS, WEB_VERSIONS, containerReason, containerStatus, containersOf, imagesOf, mainContainer, readyColumn, type ComponentId, type PulseInfo, type Front, type StartMode, type StartupStep, type DnsLookup, type PodVolume } from "./sim";
import { INGRESS_IMAGE, PROXY_IMAGE, SHOP_HOST, presets } from "./manifests";
import { addressOf, hostsOf } from "./ingress";
import { INGRESS_CONTROLLER } from "./images";
import { scenarioGroups, scenarios, type Scenario, type ScenarioStep } from "./scenarios";
import { GLASS, btn, esc, holoSwitch, led, mdot, rocker, seg } from "./widgets";
import { COARSE, Camera, P, faceMatrix, onFace, rectOf, setOrigin, union, v3, type Face, type Pt, type Rect, type V3, type View } from "./iso";

/** Rack units drawn for pods in every node rack. A drawing size, not a Kubernetes limit. */
const POD_SLOTS = 8;

/** The manifests on the board, by preset id. */
const MANIFEST: Record<string, { file: string; what: string }> = {
	"web-deploy": { file: "web-deployment.yaml", what: "Deployment web ×3" },
	"web-svc": { file: "web-service.yaml", what: "Service web-svc NodePort" },
	p1: { file: "web.yaml", what: "Deployment web ×3 · Service web-svc NodePort" },
	p2: { file: "api.yaml", what: "Deployment api ×2 · Service api-svc ClusterIP" },
	p3: { file: "stack.yaml", what: "both: web ×3 · api ×2" },
	p5: { file: "db.yaml", what: "StatefulSet db ×2, each with its own disk · StorageClass network-disk" },
	p6: { file: "ingress.yaml", what: "Ingress shop · an ingress controller and its class · ingress-svc NodePort" },
	p4: { file: "web-sidecar.yaml", what: "web ×3, each with a proxy sidecar · web-svc → :15001" },
};

/** Every image the registry holds: the web releases, the api, the sidecar proxy, the db, the backup, the node agent and the ingress controller. */
const REGISTRY_IMAGES = [...WEB_VERSIONS, "go-api:2.4", PROXY_IMAGE, "db:1.0", "backup:1.0", "node-agent:1.0", INGRESS_IMAGE];

/** "done": it has finished, with exit code 0, and will not run again. */
type Tone = "up" | "boot" | "fault" | "halt" | "done";

let sim: Sim;
let selDeploy = "web";
let lastHitPod = "—";
/** How many pod-to-pod calls have been drawn — east-west traffic is not client load. */
let eastWest = 0;
/** The pod the inspector is open on. */
let selPod: string | null = null;
/** The component being inspected instead of a pod: see compInspectorHtml for its ids. */
let selComp: string | null = null;
const inspecting = (): boolean => selPod !== null || selComp !== null;
/** A scenario the address asked for: it plays once the playground is up. */
let linkedScenario: Scenario | null = null;
/** The "?" dialog: about (what this is, and how to play scenarios), and how to read the room. */
let helpOpen = false;
let helpTab: "read" | "about" = "about";
/** The scenarios sheet: starting a cluster, then scenarios grouped by what they show. */
let scenariosOpen = false;
/** How this cluster began: read from the address at load, and fixed for the page's life. */
let mode: StartMode = "demo";
/** Build steps that have been done, in the order they were. A step stays done if its part is stopped later. */
const built = new Set<string>();
/** Whether requests are drawn riding the cables — off by default, a busy cluster is a lot of dots. */
let pulsesEnabled = false;
/** Which output the board's screen shows. */
type Readout = "pods" | "rs" | "ing" | "events";
let readout: Readout = "pods";
/** The scenario playing out, and the step it is on. */
let scenarioRunning: string | null = null;
let scenarioStepLabel = "";
let scenarioStepWatch = "";
/** What the step's command printed, for a step that shows it. */
let scenarioStepOutput = "";
/** Where the step wants the camera, when not on the busiest node. */
let scenarioLook: ScenarioStep["look"];
/** The pod a phone shows for this step. */
let scenarioPod: ScenarioStep["pod"];
let scenarioStepIdx = 0;
/** A scenario that played to its end: its takeaway stays over the room until dismissed. */
let scenarioDone: string | null = null;
let scenarioDoneTimer = 0;
let scenarioToken = 0;
let scenarioCancelSleep: (() => void) | null = null;
/** On a narrow screen the cluster and kubectl are two views behind a tab bar. */
let view: "room" | "board" = "room";
/** The rack nearest the middle of the scroll view, lit in the jump strip. */
let jumpActive = "";
let lastJumpHtml = "";
let lastFloor = "";
let lastCables = "";
/** The "how it is wired" line the pointer is on: only its cables are lit. */
let depHover: string | null = null;
/** The pod the inspector's terminal is attached to; a different pod gets a fresh session. */
let termPod: string | null = null;
/** The container kubectl exec runs in, -c: the pod's first unless another is picked. */
let termContainer: string | null = null;
let renderQueued = false;
/** When a press began. A re-render in the middle of a click replaces the button, and the click is lost. */
let pressedAt = 0;
/** The cluster has finished starting, or is being built by hand. */
let booted = false;
let lastRender = 0;

/** Sticky rack-unit assignment per node, so a pod does not hop unit to unit on re-render. */
const slotMaps = new Map<string, Array<string | null>>();
/** Pre-projected cable polylines & segment lengths, so pulses animate with zero DOM layout reads. */
interface CableGeom {
	pts: Pt[];
	cum: number[];
	total: number;
}
const cableGeomByKey = new Map<string, CableGeom>();
/** What the cables were last drawn from: which leads there are, and which are lit. */
let lastWiring = "";

type ThemeMode = "night" | "day";
let themeMode: ThemeMode = "night";
/** True once ?theme= or the switch has picked the lighting; until then it follows the system. */
let themeChosen = false;
let themeFade: ViewTransition | null = null;

/**
 * Switch the room's lamp and paint (light.css) between night and day, in one step.
 */
function applyLighting(next: ThemeMode): void {
	if (document.body.dataset.theme !== next) {
		document.body.dataset.theme = next;
	}
	document.documentElement.classList.toggle("day", next === "day");
}

function renderThemeToggle(): void {
	const el = document.getElementById("themeToggle");
	if (!el) return;
	const isDay = themeMode === "day";
	// both icons ride the pill and crossfade with the switch's own travel: moon at night, sun by day
	const moon = `<svg class="thm moon" viewBox="0 0 16 16" aria-hidden="true"><path d="M13.2 10.3A5.6 5.6 0 0 1 5.7 2.8a5.6 5.6 0 1 0 7.5 7.5z"/></svg>`;
	const sun = `<svg class="thm sun" viewBox="0 0 16 16" aria-hidden="true"><circle cx="8" cy="8" r="2.9"/><path d="M8 1.2v1.9M8 12.9v1.9M1.2 8h1.9M12.9 8h1.9M3.2 3.2l1.35 1.35M11.45 11.45l1.35 1.35M3.2 12.8l1.35-1.35M11.45 4.55l1.35-1.35"/></svg>`;
	el.innerHTML = rocker(isDay, "theme", "day", "night", "Switch between night and day room lighting", {
		size: "md",
		cls: "themerocker",
		thumb: moon + sun,
		title: isDay ? "day lighting · switch to night" : "night lighting · switch to day",
	});
}

function setTheme(next: ThemeMode, persist = true, animate = true): void {
	themeMode = next;
	const meta = document.querySelector<HTMLMetaElement>('meta[name="theme-color"]');
	if (meta) meta.content = next === "day" ? "#ddd9d0" : "#131210";
	if (persist) {
		try {
			localStorage.setItem("k3d-theme", next);
		} catch {
			// ignore storage errors in restricted contexts
		}
	}
	renderThemeToggle();
	if (!animate || reduceMotion) {
		applyLighting(next);
		return;
	}
	if (typeof document.startViewTransition === "function") {
		themeFade?.skipTransition();
		themeFade = document.startViewTransition(() => applyLighting(next));
		themeFade.finished.finally(() => { themeFade = null; });
		return;
	}
	applyLighting(next);
}

/** Every cabinet in the room, by its jump key, as last laid out. */
const boxes = new Map<string, Box>();
let room: RoomGeom | null = null;
let camera: Camera | null = null;
/** The room's control panel beside the monitor: looking at the status takes it in too. */
let ctlPanel: { face: Face; w: number; h: number } | null = null;

const $ = (id: string) => document.getElementById(id)!;

/** "web-657f695b77-xk2p9" → "web·xk2p9", for the tight spots (jumper labels, prompt). */
function short(name: string): string {
	const parts = name.split("-");
	if (parts.length < 2) return name;
	return `${parts[0]}·${parts[parts.length - 1]}`;
}

const nodeNames = (): string[] => [...sim.nodes.keys()].sort();
const serverOf = (nodeName: string) => sim.cluster?.servers?.find((s) => s.name === nodeName);
const podCidrOf = (nodeName: string): string => serverOf(nodeName)?.podCIDR ?? "—";
const nodeIpOf = (nodeName: string): string => serverOf(nodeName)?.ipAddresses?.[0] ?? "—";
/** The NodePort the client calls: web-svc's, or the ingress controller's. */
const nodePort = (): number | undefined => sim.services.get(sim.frontService)?.spec?.ports?.[0]?.nodePort;
/** The URL the client asks for, up to its path. */
const clientUrl = (host: string): string => `http://${sim.front === "ingress" ? SHOP_HOST : host}:${nodePort() ?? ""}`;

function nodeReady(nodeName: string): boolean {
	return !!sim.nodes.get(nodeName)?.status?.conditions?.some((c) => c.type === "Ready" && c.status === "True");
}

const up = (id: ComponentId): boolean => sim.stateOf(id) === "up";
const absent = (id: ComponentId): boolean => sim.stateOf(id) === "absent";
/** What a component that cannot get an answer from the API says. Empty while all is well, or before there is an API. */
const apiTrouble = (): string =>
	sim.stateOf("apiserver") === "off" ? "no kube-apiserver" : up("apiserver") && !up("etcd") ? "API requests time out" : "";
/** The lamp state a component's unit is drawn in. */
const lampOf = (id: ComponentId): "up" | "boot" | "off" =>
	sim.frozen ? "off" : { up: "up", starting: "boot", off: "off", absent: "off" }[sim.stateOf(id)] as "up" | "boot" | "off";

/** The STATUS column kubectl would print for this pod. */
function podStatus(p: V1Pod): string {
	if (sim.podUiState(p) === "terminating") return "Terminating";
	if (!p.spec?.nodeName) return "Pending";
	if (sim.podUiState(p) === "failed") return p.status?.reason ?? "Error";
	return containerReason(p) ?? "ContainerCreating";
}

const podReadyCol = readyColumn;

/** No sandbox and so no network: the kubelet refused the pod, or stopped its sandbox once every container had ended for good. */
const noSandbox = (p: V1Pod): boolean => ["Succeeded", "Failed"].includes(p.status?.phase ?? "");

function toneOf(p: V1Pod): Tone {
	const st = sim.podUiState(p);
	if (st === "ready") return "up";
	if (st === "crashloop" || st === "failed") return "fault";
	if (st === "terminating") return "halt";
	if (st === "completed") return "done";
	return "boot";
}

const serviceOf = (podName: string): string | undefined =>
	[...sim.services.keys()].find((s) => sim.endpointsOf(s).some((e) => e.podName === podName));

// ==========================================================================
// what just changed, and who changed it
//
// Each render compares every pod with the last look. A pod that appeared or
// changed state is marked for a moment, and so is the component that did it:
// the ReplicaSet controller creates pods, kube-scheduler binds them, a node's
// kubelet starts, restarts and stops them. All of it read from real state.
// ==========================================================================

const MARK_MS = 2800;
/** Pod name → until when it is marked. */
const podMarks = new Map<string, number>();
/** "controllers", "scheduler" or "kubelet:<node>" → what it last did, until when, and how many times. */
const acts = new Map<string, { text: string; until: number; n: number }>();
let markSeen: Map<string, { node: string; status: string; ready: string }> | null = null;
/** Off while the demo sets itself up: a room full of rings on arrival says nothing. */
let marksOn = false;
let markTimer = 0;
/** What the drain button does now. */
function drainTitle(nodeName: string): string {
	if (!sim.isDraining(nodeName)) return "kubectl drain: cordon the node, then evict its pods";
	const refused = [...sim.refusedEvictions(nodeName)].map(([pod, message]) => `${pod}: ${message} Trying again every 5 seconds.`);
	return ["draining · click to stop, like Ctrl-C", ...refused].join("\n");
}

/** Pods deleted from the inspector or by kubectl drain: that deletion was the person's, not a controller's. */
const deletedByHand = new Set<string>();

/**
 * The rules kube-proxy last wrote: Service → ready endpoint IPs. Only follows
 * the API while kube-proxy runs; stopped, the rules stay as they were.
 */
let rulesView = new Map<string, string[]>();
let rulesSeen = false;

/** A headless Service has no IP to rewrite, so kube-proxy writes no rules for it. DNS answers with its pods' IPs. */
const headless = (svc: string): boolean => sim.services.get(svc)?.spec?.clusterIP === "None";
const routedServices = (): string[] => [...sim.services.keys()].filter((n) => !headless(n)).sort();

function readyEndpoints(): Map<string, string[]> {
	const m = new Map<string, string[]>();
	for (const name of routedServices()) m.set(name, sim.endpointsOf(name).filter((e) => e.ready).map((e) => e.ip).sort());
	return m;
}

const rulesSig = (m: Map<string, string[]>): string => [...m].map(([k, v]) => `${k}=${v.join(",")}`).join(";");

/** What changed between two rule sets, the way kube-proxy would sync it. */
function rulesDiff(was: Map<string, string[]>, now: Map<string, string[]>): string {
	const parts: string[] = [];
	for (const [svc, eps] of now) {
		const before = was.get(svc);
		if (!before) parts.push(`added ${svc}`);
		else if (before.join(",") !== eps.join(",")) parts.push(`${svc} ${before.length} → ${eps.length} endpoints`);
	}
	for (const svc of was.keys()) if (!now.has(svc)) parts.push(`removed ${svc}`);
	const verb = was.size === 0 ? "wrote rules" : "rewrote rules";
	return parts.length ? `${verb}: ${parts.join(", ")}` : verb;
}

/** kube-proxy syncs: when a Service or its ready endpoints change, every node's rules are rewritten. */
function noteRules(now: number): void {
	if (sim.stateOf("proxy") !== "up") {
		if (sim.stateOf("proxy") === "absent") rulesView = new Map();
		// past the first look: when it does come up, writing its rules is news
		if (markSeen) rulesSeen = true;
		return;
	}
	const next = readyEndpoints();
	if (rulesSig(next) === rulesSig(rulesView)) {
		rulesSeen = true;
		return;
	}
	const text = rulesDiff(rulesView, next);
	const quiet = !rulesSeen || !marksOn;
	rulesView = next;
	rulesSeen = true;
	if (quiet) return;
	for (const n of nodeNames()) {
		if (!sim.isPowered(n)) continue;
		act(`proxy:${n}`, text, now);
		spawnPulse(`prog:${n}`, false, 80, "#e8c98a", 420);
	}
}

/** VolumeAttachment name → what it holds, at the last look; null before the first. */
let attachSeen: Map<string, string> | null = null;

/** The attach-detach controller, part of kube-controller-manager, moves disks between nodes. */
function noteAttachments(now: number): void {
	const next = new Map<string, string>();
	for (const [name, va] of sim.attachments) {
		const pv = va.spec.source.persistentVolumeName ?? "";
		if (va.status?.attached) next.set(name, `${sim.volumes.get(pv)?.spec?.claimRef?.name ?? pv}|${va.spec.nodeName}`);
	}
	if (attachSeen && marksOn) {
		const say = (verb: string, prep: string, what: string) => {
			const [disk, node] = what.split("|");
			act("controllers", `${verb} ${disk} ${prep} ${node}`, now);
		};
		for (const [name, what] of attachSeen) if (!next.has(name)) say("detached", "from", what);
		for (const [name, what] of next) if (!attachSeen.has(name)) say("attached", "to", what);
	}
	attachSeen = next;
}

/** What each component did last, kept for the inspector after its ring has gone. */
const lastActs = new Map<string, { text: string; at: number }>();

function lastActText(who: string): string | undefined {
	const a = lastActs.get(who);
	if (!a) return undefined;
	const s = Math.round((Date.now() - a.at) / 1000);
	return `${a.text} · ${s < 2 ? "just now" : `${s}s ago`}`;
}

function act(who: string, text: string, now: number): void {
	lastActs.set(who, { text, at: now });
	const was = acts.get(who);
	const n = was && was.until > now ? was.n + 1 : 1;
	acts.set(who, { text, until: now + MARK_MS, n });
}

/** What a component just did, for its readout; undefined once the moment has passed. */
function actText(who: string): string | undefined {
	const a = acts.get(who);
	if (!a || a.until <= Date.now()) return undefined;
	return a.n > 1 ? `${a.text} · +${a.n - 1} more` : a.text;
}

const isMarked = (podName: string): boolean => (podMarks.get(podName) ?? 0) > Date.now();
const actedCls = (who: string): string => (actText(who) ? "acted" : "");

function noteChanges(): void {
	const now = Date.now();
	const seen = new Map<string, { node: string; status: string; ready: string }>();
	for (const p of sim.pods.values()) {
		const name = p.metadata?.name;
		if (!name) continue;
		const cur = { node: p.spec?.nodeName ?? "", status: podStatus(p), ready: podReadyCol(p) };
		seen.set(name, cur);
		// the first look is the starting state, not a change
		if (!markSeen || !marksOn) continue;
		const was = markSeen.get(name);
		const owned = p.metadata?.ownerReferences?.some((o) => ["ReplicaSet", "StatefulSet", "DaemonSet", "Job"].includes(o.kind));
		if (!was) {
			podMarks.set(name, now + MARK_MS);
			if (owned) act("controllers", `created ${name}`, now);
		}
		if ((!was || !was.node) && cur.node) {
			podMarks.set(name, now + MARK_MS);
			if (!sim.startups.get(name)?.namedNode) act("scheduler", `bound ${name} → ${cur.node}`, now);
		}
		if (was && was.node && (was.status !== cur.status || was.ready !== cur.ready)) {
			podMarks.set(name, now + MARK_MS);
			// a pod a controller deleted (scale-down, rollout, eviction) is the controller's doing first
			if (cur.status === "Terminating" && owned && !deletedByHand.has(name)) act("controllers", `deleted ${name}`, now);
			act(
				`kubelet:${cur.node}`,
				cur.status === "Terminating" ? `stopping ${name}` : `${name} ${cur.status} ${cur.ready}`,
				now,
			);
		}
	}
	markSeen = seen;
	noteRules(now);
	noteAttachments(now);
	for (const n of deletedByHand) if (!seen.has(n)) deletedByHand.delete(n);
	for (const [k, until] of podMarks) if (until <= now) podMarks.delete(k);
	for (const [k, a] of acts) if (a.until <= now) acts.delete(k);
	// one more render when the earliest mark runs out, so it goes away
	const next = Math.min(...podMarks.values(), ...[...acts.values()].map((a) => a.until));
	if (Number.isFinite(next)) {
		window.clearTimeout(markTimer);
		markTimer = window.setTimeout(scheduleRender, next - now + 30);
	}
}

/** Containers running on a node, sidecars included. */
const runningContainers = (nodeName: string): number =>
	sim.podsOnNode(nodeName).reduce((n, p) => n + containersOf(p).filter((c) => c.status?.state?.running).length, 0);

/** The probes the kubelet runs on a node: each running container's liveness and readiness probes, as declared. */
const runningProbes = (nodeName: string): number =>
	sim.podsOnNode(nodeName).reduce(
		(n, p) => n + containersOf(p).filter((c) => c.status?.state?.running).reduce((m, c) => m + (c.spec.livenessProbe ? 1 : 0) + (c.spec.readinessProbe ? 1 : 0), 0),
		0,
	);

/** Pods whose image is still being pulled: containerd reading from the registry. */
const pullingPods = (): V1Pod[] =>
	[...sim.pods.values()].filter((p) => p.spec?.nodeName && sim.podUiState(p) === "creating");

// ==========================================================================
// which rack unit a pod is drawn in
//
// The scheduler picks a node; nothing in Kubernetes picks a unit. The
// assignment below is this page's own, sticky for the life of the pod.
// ==========================================================================

function slotsFor(nodeName: string): Array<string | null> {
	const slots = slotMaps.get(nodeName) ?? Array<string | null>(POD_SLOTS).fill(null);
	const live = new Set(sim.podsOnNode(nodeName).map((p) => p.metadata?.name ?? ""));
	for (let i = 0; i < POD_SLOTS; i++) {
		if (slots[i] && !live.has(slots[i]!)) slots[i] = null;
	}
	const seated = new Set(slots.filter((s): s is string => s !== null));
	for (const pod of sim.podsOnNode(nodeName)) {
		const name = pod.metadata?.name;
		if (!name || seated.has(name)) continue;
		const free = slots.indexOf(null);
		if (free === -1) break;
		slots[free] = name;
		seated.add(name);
	}
	slotMaps.set(nodeName, slots);
	return slots;
}

function slotOf(podName: string): { node: string; slot: number } | null {
	for (const [node, slots] of slotMaps) {
		const slot = slots.indexOf(podName);
		if (slot >= 0) return { node, slot };
	}
	return null;
}

// ==========================================================================
// the parts every rack is built from
// ==========================================================================

/**
 * Every name in the room is printed at one size (--name in serverroom.css),
 * big enough to read with the whole room in view. A line holds at most this
 * many characters, which fits the narrowest face; a longer name breaks after
 * a hyphen or at a space. A name of up to SIDE_CHARS on one line sits beside
 * the unit's readout; a longer one takes the face's top row, the readout goes
 * under it, and the unit is as tall as that needs.
 */
const LINE_CHARS = 11;
const SIDE_CHARS = 7;

/**
 * A face's big name. `name` is the word, optionally followed by markup for
 * what kind of thing it is (a .dim span or a pill), set small under it.
 * `two` says the name needs the face's whole width, and the readout goes under it.
 */
function bigName(name: string): { html: string; two: boolean } {
	const cut = name.indexOf("<");
	const word = (cut < 0 ? name : name.slice(0, cut)).trim();
	const kind = cut < 0 ? "" : name.slice(cut).trim();
	// where the word may break: after a hyphen, or at a space
	const pieces = word.split(/(?<=-)|(?= )/).map((p) => p.trim()).filter(Boolean);
	let lines = [word];
	for (let count = 2; count <= pieces.length && Math.max(...lines.map((l) => l.length)) > LINE_CHARS; count++) {
		lines = splitEvenly(pieces, count);
	}
	const two = lines.length > 1 || word.length > SIDE_CHARS;
	return {
		html: `<div class="sbig"><b>${lines.map(esc).join("<br>")}</b>${kind ? `<span class="skind">${kind}</span>` : ""}</div>`,
		two,
	};
}

/** Join pieces into `count` lines of about equal length. */
function splitEvenly(pieces: string[], count: number): string[] {
	if (count <= 1) return [pieces.join(pieces.some((p) => p.endsWith("-")) ? "" : " ").replace(/- /g, "-")];
	const total = pieces.join("").length;
	const lines: string[] = [];
	let cur = "";
	for (const p of pieces) {
		const glue = cur && !cur.endsWith("-") ? " " : "";
		if (cur && lines.length < count - 1 && (cur + glue + p).length > total / count + 2) {
			lines.push(cur);
			cur = p;
		} else cur += glue + p;
	}
	lines.push(cur);
	return lines;
}

/** One rack-mounted component: the same bezel as a pod, with its own face. */
function unitHtml(opts: {
	cls: string;
	state: "up" | "off" | "boot";
	name: string;
	/** Printed on the bezel: what the component is. Never changes. */
	sub?: string;
	/** Lit display: live state. */
	readout?: string;
	ports?: string;
	title?: string;
	lampId?: string;
	/** A component that can be stopped carries its own run/stop switch. */
	power?: string;
	/** Clicking the unit inspects this component. */
	comp?: string;
}): string {
	const nm = bigName(opts.name);
	// under a long name the readout has the face's width, so it reads as one line: its facts run on, not down
	const readout = nm.two && opts.readout ? opts.readout.replace(/<br\s*\/?>/g, " · ") : opts.readout;
	return `
	<div class="ru ${nm.two ? "two" : ""}">
		<span class="ulab"></span>
		<div class="srv ambient amb-fillet appl ${nm.two ? "two" : ""} ${opts.cls} ${opts.state} ${opts.comp && selComp === opts.comp ? "sel" : ""}" ${opts.comp ? `data-comp="${esc(opts.comp)}"` : ""} ${opts.title ? `title="${esc(opts.title)}"` : ""}>
			<i class="ear l"></i>
			<div class="lamps"><i class="pwr amb-led"></i><i class="st amb-led" ${opts.lampId ? `id="${opts.lampId}"` : ""}></i></div>
			<div class="sbody">
				${nm.two ? `<div class="shead">${nm.html}${opts.power ?? ""}</div>` : nm.html}
				<div class="srvface">
					${readout ? `<span class="${GLASS} disp">${readout}</span>` : ""}
					${opts.sub ? `<span class="simg">${opts.sub}</span>` : ""}
				</div>
			</div>
			${nm.two ? "" : (opts.power ?? "")}
			<div class="ports3">${opts.ports ?? ""}</div>
			<i class="ear r"></i>
		</div>
	</div>`;
}

/**
 * A taller unit: a heading, then whatever its face carries. With `side`, a
 * short name keeps its readout under it in a left column, and the face's
 * hardware takes the column to its right instead of the rows below.
 */
function tallUnitHtml(
	cls: string,
	height: number,
	name: string,
	sub: string,
	body: string,
	readout = "",
	state: "up" | "off" | "boot" = "up",
	power = "",
	comp = "",
	side = false,
): string {
	const nm = bigName(name);
	const cols = side && !nm.two;
	const disp = readout ? `<span class="${GLASS} disp">${readout}</span>` : "";
	return `
	<div class="ru tall ${cols ? "" : "two"}" style="min-height:${height}px;">
		<span class="ulab"></span>
		<div class="srv ambient amb-fillet appl ${cols ? "cols" : "two"} ${cls} ${state} ${comp && selComp === comp ? "sel" : ""}" ${comp ? `data-comp="${esc(comp)}"` : ""}>
			<i class="ear l"></i>
			<div class="lamps"><i class="pwr amb-led"></i><i class="st amb-led"></i></div>
			<div class="sbody">
				${cols ? `<div class="scol">${nm.html}${disp}</div>` : nm.html}
				<div class="swface">
					${cols ? "" : disp}
					${body}
					${sub ? `<span class="simg">${sub}</span>` : ""}
				</div>
			</div>
			${power}
			<i class="ear r"></i>
		</div>
	</div>`;
}

/** Unused rack space. Blanking panel, nothing written on it. */
function blankHtml(u: number | string = "", inner = ""): string {
	// an empty pod slot is a pod's size, so a pod arriving does not move the rack
	return `<div class="ru ${u !== "" ? "podslot" : ""}"><span class="ulab"></span><div class="srv ambient amb-fillet blank">${inner}</div></div>`;
}

/**
 * The place a component goes, before it is there: the same rack units, empty,
 * with a key to install it. `blocked` says what has to come first.
 */
function emptySlotHtml(name: string, label: string, act: string, blocked: string | undefined, height = 0): string {
	return `
	<div class="ru ${height ? "tall" : ""}" ${height ? `style="min-height:${height}px;"` : ""}>
		<span class="ulab"></span>
		<div class="srv ambient amb-fillet blank slot">
			<span class="slotname">${name}</span>
			${
				blocked
					? `<span class="blanknote">${esc(blocked)}</span>`
					: `<button class="bindbtn" type="button" data-act="${esc(act)}">${esc(label)}</button>`
			}
		</div>
	</div>`;
}

/** The run/stop switch on a component's own unit. */
function componentSwitch(id: ComponentId, name: string): string {
	const on = sim.stateOf(id) !== "off";
	const label = `${on ? "stop" : "run"} ${name}`;
	return `<span class="unitsw amb-scope" title="${esc(label)}">${rocker(on, `component|${id}`, "run", "stop", label)}</span>`;
}

function rackShell(opts: {
	cls: string;
	attrs?: string;
	head: string;
	zone: string;
	ctl: string;
	stack: string;
	foot: [string, string];
	roofLabel: string;
	jumpKey: string;
	beacon: "ok" | "accent" | "steel" | "warn" | "crit" | "off";
	/** Clicking the rack's name plate inspects this (a node). */
	comp?: string;
}): string {
	return `
	<div class="rack ${opts.cls}" data-box="${esc(opts.jumpKey)}" ${opts.attrs ?? ""}>
		<div class="rkside" aria-hidden="true"><div class="rklouvers"></div><i class="rklatch"></i><div class="rklouvers"></div></div>
		<div class="rktop" data-act="jump|${esc(opts.jumpKey)}" title="look at ${esc(opts.roofLabel)}">
			<i class="rkbrush" aria-hidden="true"></i><i class="rkeye a" aria-hidden="true"></i><i class="rkeye b" aria-hidden="true"></i>
			<div class="rkfans" aria-hidden="true"><i class="fan"></i><i class="fan"></i></div>
			<span class="rkbeacon amb-led ${opts.beacon === "off" ? "amb-led-off" : ""} ${opts.beacon}"></span>
		</div>
		<div class="rkfront">
			<div class="rkhead ${opts.comp && selComp === opts.comp ? "sel" : ""}" ${opts.comp ? `data-comp="${esc(opts.comp)}"` : ""}><span class="rknm">${opts.head}</span><span class="rkz">${opts.zone}</span></div>
			<div class="rkctl">${opts.ctl}</div>
			<div class="rkbody">
				<div class="rkpost l"></div>
				<div class="rkstack">${opts.stack}</div>
				<div class="rkpost r"></div>
				<div class="rkmgr"></div>
			</div>
			<div class="rkfoot">${opts.foot.map((f) => (f.startsWith("~") ? `<span>${f.slice(1)}</span>` : `<span class="${GLASS} disp">${f}</span>`)).join("")}</div>
			<div class="rkplinth" aria-hidden="true"><i></i><i></i></div>
			<i class="rkhinge" aria-hidden="true"></i><i class="rkhandle" aria-hidden="true"></i>
		</div>
	</div>`;
}

// ==========================================================================
// the control plane
// ==========================================================================

function controlPlaneHtml(): string {
	const live = !sim.frozen;
	const names = nodeNames();
	const pending = sim.pendingPods().length;
	const kubelets = names.filter((n) => sim.isPowered(n)).length;
	const api = up("apiserver");
	const reach = apiTrouble();
	const watchers = !api ? 0 : (up("scheduler") ? 1 : 0) + (up("controllers") ? 1 : 0) + kubelets + (up("proxy") ? kubelets : 0);
	const port = (id: string, on: boolean, title: string) => `<i class="${on ? "on acc" : ""}" id="${id}" title="${esc(title)}"></i>`;
	const apiPorts =
		port("api-sch", up("scheduler"), "kube-scheduler") +
		port("api-cm", up("controllers"), "kube-controller-manager") +
		names
			.map((n, i) => {
				const on = sim.isPowered(n);
				return port(`api-kl-${i}`, on, `${n} kubelet`) + port(`api-kp-${i}`, on && up("proxy"), `${n} kube-proxy`);
			})
			.join("") +
		`<i class="stor" id="api-etcd" title="etcd"></i>`;
	const apiserver = absent("apiserver")
		? emptySlotHtml("kube-apiserver", "start kube-apiserver", "install|apiserver", sim.blockedBy("apiserver"), 128)
		: tallUnitHtml(
				"cpc",
				128,
				`kube-apiserver <span class="dim">Kubernetes API</span>`,
				`the only component that talks to etcd`,
				`<div class="swports">${apiPorts}</div>`,
				!live
					? "clock stopped"
					: !api
						? sim.stateOf("apiserver") === "off"
							? "stopped"
							: "starting"
						: up("etcd")
							? `${watchers} watches open`
							: "etcdserver: request timed out",
				api ? "up" : sim.stateOf("apiserver") === "starting" ? "boot" : "off",
				sim.stateOf("apiserver") === "starting" ? "" : componentSwitch("apiserver", "kube-apiserver"),
				"apiserver",
			);
	const etcd = absent("etcd")
		? emptySlotHtml("etcd", "start etcd", "install|etcd", undefined)
		: unitHtml({
				cls: "cpc etcd",
				comp: "etcd",
				state: lampOf("etcd"),
				name: `etcd <span class="dim">key-value store</span>`,
				// until kube-apiserver has used it once there is nothing in it, and nothing to stop
				power: absent("apiserver") || sim.stateOf("apiserver") === "starting" ? "" : componentSwitch("etcd", "etcd"),
				readout: !up("etcd") ? "stopped<br>data kept on disk" : absent("apiserver") ? "empty" : `<span data-live="etcd-rev" data-digits="${String(sim.etcdRev).length}"></span>`,
				ports: `<i class="pt hba" id="etcd-p" title="to kube-apiserver"></i>`,
			});
	const scheduler = absent("scheduler")
		? emptySlotHtml("kube-scheduler", "start kube-scheduler", "install|scheduler", sim.blockedBy("scheduler"))
		: unitHtml({
				cls: `cpc ${up("scheduler") ? actedCls("scheduler") : ""}`,
				comp: "scheduler",
				state: up("scheduler") && live && (pending > 0 || reach) ? "boot" : lampOf("scheduler"),
				name: `kube-scheduler <span class="dim">assigns pods to nodes</span>`,
				power: componentSwitch("scheduler", "kube-scheduler"),
				readout: up("scheduler")
					? reach
						? reach
						: actText("scheduler")
						? esc(actText("scheduler")!)
						: pending > 0
						? `${pending} Pending<br>${schedulableNodes().length > 0 && !sim.pendingPods().some((p) => sim.schedulingFailure(p.metadata?.name ?? "")) ? "binding" : "no node fits"}`
						: "no Pending pods"
					: sim.stateOf("scheduler") === "starting"
						? "starting"
						: `stopped<br>${pending} Pending`,
				ports: `<i class="mgport" id="sch-p" title="watches kube-apiserver"></i>`,
			});
	// a node gone quiet is the node lifecycle controller's business, and the most urgent thing it is doing
	const quiet = nodeNames()
		.map((node) => ({ node, hb: heartbeat(node) }))
		.find((q): q is { node: string; hb: NonNullable<ReturnType<typeof heartbeat>> } => q.hb !== undefined);
	const cm = absent("controllers")
		? emptySlotHtml("kube-controller-manager", "start kube-controller-manager", "install|controllers", sim.blockedBy("controllers"))
		: unitHtml({
				cls: `cpc ${up("controllers") ? actedCls("controllers") : ""}`,
				comp: "controllers",
				state: up("controllers") && live && reach ? "boot" : lampOf("controllers"),
				name: `kube-controller-manager <span class="dim">control loops</span>`,
				power: componentSwitch("controllers", "kube-controller-manager"),
				readout:
					up("controllers") && reach
						? reach
						: up("controllers") && quiet
						? `${esc(quiet.node)}: no status ${quiet.hb.silent}s<br>${quiet.hb.next}`
						: up("controllers") && actText("controllers")
						? esc(actText("controllers")!)
						: up("controllers")
						? `Deployment<br>ReplicaSet<br>EndpointSlice`
						: sim.stateOf("controllers") === "starting"
						? "starting"
						: "stopped",
				ports: `<i class="mgport" id="cm-p" title="watches kube-apiserver"></i>`,
			});
	const parts: ComponentId[] = ["etcd", "apiserver", "scheduler", "controllers"];
	const n = parts.filter(up).length;
	const status = reach || !api
		? `<span class="${reach ? "err" : "dim"}">${reach || "no kube-apiserver"}</span>`
		: live
			? `${watchers} watches`
			: `<span class="dim">clock stopped</span>`;
	return rackShell({
		cls: `cprack ${live ? "" : "dark"}`,
		attrs: `data-jump-key="cp"`,
		head: `${mdot(up("apiserver") ? "var(--accent)" : "off")}control plane`,
		zone: "",
		// printed: what the rack is; lit: what kube-apiserver is doing (the node strip's podCIDR sits where its window does)
		ctl: `<span class="ctlk">namespace</span><span class="ctlv">kube-system</span><span class="${GLASS} disp end" ${!reach && api && live ? `title="watches open on kube-apiserver"` : ""}>${status}</span>`,
		// three blanks at least; the rack's spare U go to them. Not four: kube-controller-manager's
		// heartbeat countdown takes a second line during a node failure, and that U must not grow the room
		stack: apiserver + etcd + scheduler + cm + blankHtml() + blankHtml() + blankHtml(),
		foot: [`~${n} of 4 components running`, !live ? "paused" : up("controllers") && sim.apiOk ? "reconciling" : "not reconciling"],
		roofLabel: "control plane",
		jumpKey: "cp",
		comp: "controlplane",
		beacon: !live ? "off" : reach ? "warn" : api ? "accent" : "off",
	});
}

// ==========================================================================
// the cluster network: pod network, Services, kube-dns
// ==========================================================================

function podNetworkHtml(): string {
	if (!up("cni")) {
		return emptySlotHtml("pod network", "install a CNI plugin", "install|cni", sim.blockedBy("cni"), 180);
	}
	const names = nodeNames();
	const ports = names
		.map((n, i) => `<i class="${sim.isPowered(n) ? "on" : ""}" id="pn-${i}" title="${esc(n)} · ${esc(podCidrOf(n))}"></i>`)
		.join("");
	const routes = names
		.map((n) => `<span title="via ${esc(nodeIpOf(n))}">${esc(podCidrOf(n))} <span class="dim">→</span> ${esc(n)}</span>`)
		.join("<br>");
	return tallUnitHtml(
		"sw",
		180,
		`pod network <span class="dim">CNI</span>`,
		`every pod gets an IP from its node's podCIDR`,
		`<div class="swports">${ports}</div><div class="${GLASS} lcd swroutes">${routes || `<span class="dim">no nodes</span>`}</div>`,
		"",
		"up",
		"",
		"podnet",
	);
}

/** A Service, drawn as a patch panel: its ClusterIP on the left, a jumper to every ready endpoint. */
function serviceHtml(svcName: string, kind: "web" | "api"): string {
	const svc = sim.services.get(svcName);
	if (!svc) return "";
	const eps = sim.endpointsOf(svcName);
	const ready = eps.filter((e) => e.ready).length;
	const svcState: "up" | "boot" = ready > 0 ? "up" : "boot";
	const vip = svc.spec?.clusterIP ?? "—";
	const p = svc.spec?.ports?.[0];
	const type = svc.spec?.type ?? "ClusterIP";
	// a jack per endpoint (six at most), each wide enough for its pod's five-character suffix at 11px,
	// and room for the "EndpointSlice n/n ready" line above them
	const W = Math.max(160, 40 + Math.min(6, eps.length) * 36);
	const H = 54;
	const vx = 8;
	const vy = 30;
	const jacks = eps
		.slice(0, 6)
		.map((ep, i) => {
			const x = 40 + i * 36;
			const jumper = ep.ready ? `<path class="jump ${kind}" d="M${vx + 6} ${vy} C ${vx + 20} ${vy}, ${x - 16} 26, ${x} 26"/>` : "";
			return `${jumper}<circle class="epad ${ep.ready ? "on" : "down"}" id="vip-${esc(ep.podName)}" cx="${x}" cy="26" r="4.5"/>
				<text class="eplab" x="${x}" y="46" text-anchor="middle">${esc(ep.podName ? (short(ep.podName).split("·")[1] ?? "") : "")}</text>`;
		})
		.join("");
	const portLine = headless(svcName) ? `no ClusterIP<br>a DNS name per pod` : `${esc(String(vip))}:${p?.port ?? "—"} → :${p?.targetPort ?? "—"}${p?.nodePort ? `<br>nodePort ${p.nodePort}` : ""}`;
	return tallUnitHtml(
		`vip ${kind}`,
		96,
		`${esc(svcName)} <span class="dim">Service · ${headless(svcName) ? "headless" : esc(type)}</span>`,
		"",
		`<div class="vrow">
			<svg class="vsvg" viewBox="0 0 ${W} ${H}" style="width:${W}px" preserveAspectRatio="xMinYMid meet" aria-hidden="true">
				<text class="viplab" x="2" y="9">EndpointSlice <tspan class="dim">${ready}/${eps.length} ready</tspan></text>
				<circle class="epad vip ${ready > 0 ? "on" : "down"}" cx="${vx}" cy="${vy}" r="4.5"/>
				${jacks || `<text class="eplab" x="${W / 2}" y="30" text-anchor="middle">no endpoints</text>`}
			</svg>
		</div>`,
		portLine,
		svcState,
		"",
		`svc:${svcName}`,
		true,
	);
}

/** An Ingress's rules, in the order of its spec. */
const ingressRules = (ing: V1Ingress): Array<{ host: string; path: string; type: string; service: string; port: string }> =>
	(ing.spec?.rules ?? []).flatMap((r) =>
		(r.http?.paths ?? []).map((p) => ({
			host: r.host ?? "*",
			path: p.path ?? "/",
			type: p.pathType,
			service: p.backend.service?.name ?? "",
			port: String(p.backend.service?.port?.number ?? p.backend.service?.port?.name ?? ""),
		})),
	);

/** The class's controller has pods running: something acts on this Ingress. */
const ingressServed = (ing: V1Ingress): boolean =>
	sim.ingressClasses.get(ing.spec?.ingressClassName ?? "")?.spec?.controller === INGRESS_CONTROLLER && controllerPods().some((p) => sim.podUiState(p) === "ready");
const controllerPods = (): V1Pod[] => [...sim.pods.values()].filter((p) => p.metadata?.labels?.app === "ingress-controller");

/** An Ingress: rules, and nothing else. Its lamp is lit only while a controller is there to follow them. */
function ingressHtml(ing: V1Ingress): string {
	const name = ing.metadata?.name ?? "";
	const rules = ingressRules(ing)
		.map((r) => `<span>${esc(r.path)} <span class="dim">→</span> ${esc(r.service)}</span>`)
		.join("<br>");
	return tallUnitHtml(
		"ing",
		96,
		`${esc(name)} <span class="dim">Ingress · class ${esc(ing.spec?.ingressClassName ?? "none")}</span>`,
		"",
		`<div class="${GLASS} lcd swroutes"><span class="dim">${esc(hostsOf(ing))}</span><br>${rules}</div>`,
		ingressServed(ing) ? `address<br>${esc(addressOf(ing) || "—")}` : "no controller<br>follows it",
		ingressServed(ing) ? "up" : "boot",
		"",
		`ing:${name}`,
		true,
	);
}

/** The Services the room has a panel for. */
const DRAWN_SERVICES: Array<[string, "web" | "api"]> = [["ingress-svc", "web"], ["web-svc", "web"], ["api-svc", "api"], ["db-svc", "api"], ["orders-db", "api"]];

function clusterNetworkHtml(): string {
	const cidr = sim.cluster?.serviceCIDR ?? "10.96.0.0/12";
	const range = sim.cluster?.nodePortRange;
	const records = [...sim.services.values()]
		.map((s) => `${esc(s.metadata?.name ?? "")} <span class="dim">${headless(s.metadata?.name ?? "") ? "pod IPs" : esc(String(s.spec?.clusterIP ?? "—"))}</span>`)
		.join("<br>");
	const dns = absent("dns")
		? emptySlotHtml("CoreDNS", "install CoreDNS", "install|dns", sim.blockedBy("dns"))
		: unitHtml({
				cls: "dns",
				comp: "dns",
				state: lampOf("dns"),
				name: `CoreDNS <span class="dim">Service kube-dns</span>`,
				power: componentSwitch("dns", "CoreDNS"),
				readout: up("dns")
					? records || "no Services to name"
					: sim.stateOf("dns") === "starting"
						? "starting"
						: "stopped<br>no name resolves",
			});
	const svcs = DRAWN_SERVICES.map(([name, kind]) => serviceHtml(name, kind)).join("");
	const ings = [...sim.ingresses.values()].map(ingressHtml);
	return rackShell({
		cls: "netrack",
		attrs: `data-jump-key="net"`,
		head: `${mdot("var(--steel)")}cluster network`,
		zone: "",
		// the cluster's two ranges are its configuration: they never change, so they are printed, not lit
		ctl: `<span class="ctlk">NodePort</span><span class="ctlv">${range ? `${range.from}–${range.to}` : "30000–32767"}</span><span class="ctlk end">Services</span><span class="ctlv">${esc(cidr)}</span>`,
		// blanking panels fill the rest of the rack, about one unit each: each Service takes about two units' space
		stack:
			podNetworkHtml() +
			ings.join("") +
			(svcs || blankHtml("", `<span class="blanknote">no Services</span>`)) +
			dns +
			Array.from({ length: Math.max(0, 7 - ings.length - DRAWN_SERVICES.filter(([n]) => sim.services.has(n)).length) }, () => blankHtml()).join(""),
		foot: [`${sim.services.size} Services`, `${[...sim.services.keys()].reduce((n, s) => n + sim.endpointsOf(s).filter((e) => e.ready).length, 0)} ready endpoints`],
		roofLabel: "cluster network",
		jumpKey: "net",
		comp: "network",
		beacon: up("cni") ? "steel" : "off",
	});
}

// ==========================================================================
// a node: its components, then its pods
// ==========================================================================

/**
 * The node lifecycle controller's count for a node whose kubelet has gone
 * quiet: how long it has heard nothing, and what it does next. Undefined while
 * the kubelet reports, or while nobody is counting.
 */
function heartbeat(nodeName: string): { silent: number; next: string } | undefined {
	const ms = sim.silence.get(nodeName);
	if (ms === undefined) return undefined;
	const silent = Math.floor(ms / 1000);
	const evict = sim.evictsIn(nodeName);
	const next = !sim.isLost(nodeName)
		? `NotReady in ${Math.max(1, NODE_GRACE_MS / 1000 - silent)}s`
		: evict === undefined
			? "NotReady"
			: evict > 0
				? `NotReady · evict in ${Math.ceil(evict / 1000)}s`
				: "NotReady · pods evicted";
	return { silent, next };
}

/** What a starting pod is waiting on, in the words kubectl and its events use. */
function startupWord(podName: string, step: StartupStep): string {
	switch (step) {
		case "scheduled":
			return "Pending";
		case "sandbox":
			// no sandbox until every volume is on the node and mounted
			return sim.claimVolumesOf(sim.pods.get(podName)).some((v) => !v.attached) ? "volume" : "sandbox";
		case "image":
			return sim.startups.get(podName)?.pullingAt !== undefined ? "pulling" : "image";
		case "created":
		case "started":
			return "starting";
		case "ready":
			return "readiness";
	}
}

/** One lit segment per step done, the current one blinking: the pod's start at a glance. */
function startupStripHtml(podName: string, step: StartupStep): string {
	const now = STARTUP_STEPS.indexOf(step);
	const segs = STARTUP_STEPS.map((_step, k) => `<i class="${k < now ? "on" : k === now ? "now" : ""}"></i>`).join("");
	return `<span class="steps" title="${STARTUP_STEPS.join(" · ")}">${segs}</span> ${startupWord(podName, step)}`;
}

/**
 * The pod's start, step by step, as the cluster recorded it: who did each
 * part, and how long after the scheduler placed it.
 */
function startupHtml(pod: V1Pod): string {
	type Row = { step: StartupStep; at: number | undefined; reason: string; what: string };
	const name = pod.metadata?.name ?? "";
	const s = sim.startups.get(name);
	if (!s) return "";
	const t0 = s.at.scheduled;
	const rel = (t?: number) => (t === undefined || t0 === undefined ? "" : `+${((t - t0) / 1000).toFixed(1)}s`);
	const node = pod.spec?.nodeName;
	// the kubelet starts a pod's containers in spec order, so the first events are the main container's
	const c0 = mainContainer(pod);
	const image = c0?.image ?? "";
	const inits = containersOf(pod).filter((c) => c.kind !== "container");
	const initRows: Row[] = inits.map(({ spec, status, kind }) => {
		const { terminated, running } = status?.state ?? {};
		const tries = status?.restartCount ? `, after ${status.restartCount} restart${status.restartCount === 1 ? "" : "s"}` : "";
		return kind === "sidecar"
			? {
					step: "image",
					at: status?.started || terminated ? (running ?? terminated)?.startedAt?.getTime() : undefined,
					reason: "sidecar",
					what: `${spec.name} started${spec.startupProbe ? " and its startup probe passed" : ""}: it keeps running, and the kubelet goes on`,
				}
			: {
					step: "image",
					at: terminated?.exitCode === 0 ? terminated.finishedAt?.getTime() : undefined,
					reason: "init",
					what: `${spec.name} ran to its end, exit code 0${tries}: the kubelet goes on to the next`,
				};
	});
	const more = (pod.spec?.containers ?? []).slice(1).map((c) => c.name);
	const then = more.length ? `, then ${more.join(", ")}` : "";
	const ip = pod.status?.podIP;
	const svc = serviceOf(name);
	const imageRows: Row[] = s.cached
		? [{ step: "image", at: s.at.image, reason: "Pulled", what: `${image} was already on ${node ?? "the node"}` }]
		: [
				{ step: "image", at: s.pullingAt, reason: "Pulling", what: `containerd pulls ${image} from the registry` },
				{ step: "image", at: s.at.image, reason: "Pulled", what: "the image is on the node" },
			];
	const disks = sim.claimVolumesOf(pod).filter((v) => v.network);
	const diskRows: Row[] = disks.length
		? [
				{
					step: "sandbox",
					// a disk the last pod left on this node is still attached: no event, no wait
					at: s.attachedAt ?? s.at.sandbox,
					reason: "Attached",
					what:
						s.attachedAt === undefined && s.at.sandbox !== undefined
							? `${disks.map((v) => v.claimName).join(", ")} was still attached to ${node ?? "the node"}; the kubelet mounted it`
							: `the attach-detach controller has ${disks.map((v) => v.claimName).join(", ")} attached to ${node ?? "the node"}; the kubelet mounts it before it makes the sandbox`,
				},
			]
		: [];
	const rows: Row[] = [
		{ step: "scheduled", at: s.at.scheduled, reason: "Scheduled", what: node ? `kube-scheduler bound it to ${node}` : "waiting for kube-scheduler to pick a node" },
		...diskRows,
		{ step: "sandbox", at: s.at.sandbox, reason: "sandbox", what: `the kubelet had containerd start the pause container; CNI gave its network namespace ${ip ?? "an IP"}` },
		...initRows,
		...imageRows,
		{ step: "created", at: s.at.created, reason: "Created", what: `container ${c0?.name ?? ""}${then}, set to join the pause container's namespaces` },
		{ step: "started", at: s.at.started, reason: "Started", what: more.length ? "each runs inside the sandbox, on the sandbox's IP: one localhost for all of them" : "it runs inside the sandbox, on the sandbox's IP" },
		{ step: "ready", at: s.at.ready, reason: "Ready", what: `${more.length ? "every container's readiness probe passed" : "readiness probe passed"}${svc ? ` · an endpoint of Service/${svc}` : ""}` },
	];
	if (s.namedNode) rows[0] = { ...rows[0], reason: "nodeName", what: `the pod's own spec names ${node}, so kube-scheduler left it alone` };
	// the kubelet refused it: nothing after that is going to happen
	if (sim.refused(pod)) rows.splice(1, rows.length, { step: "sandbox", at: s.at.scheduled, reason: podStatus(pod), what: `the kubelet on ${node} did not admit it: no sandbox, no container` });
	// the first row not yet seen is the one the pod is waiting on
	const waiting = rows.findIndex((r) => r.at === undefined);
	const items = rows
		.map((r, k) => {
			const cls = waiting === -1 || k < waiting ? "" : k === waiting ? "now" : "todo";
			const when = cls === "" ? rel(r.at) : cls === "now" ? "…" : "";
			return `<li class="${cls}"><span class="evo">${when}</span><span class="evr">${esc(r.reason)}</span><span class="evm">${esc(r.what)}</span></li>`;
		})
		.join("");
	const restarts = sim.restartsOf(pod);
	const kept =
		restarts > 0 && ip
			? `<li class="kept"><span class="evo">↻${restarts}</span><span class="evm">the kubelet restarted the container in the same sandbox, so the IP stayed ${esc(ip)}</span></li>`
			: "";
	return `<div class="evhd first">Startup</div><ul class="evs startup">${items}${kept}</ul>`;
}

function podUnitHtml(nodeName: string, i: number, powered: boolean, cordoned: boolean): string {
	const u = POD_SLOTS - i;
	const podName = slotsFor(nodeName)[i];
	const pod = podName ? sim.pods.get(podName) : undefined;
	if (!pod || !podName) {
		// a free unit: with the scheduler off, this is where a Pending pod can be bound by hand
		const pending = sim.pendingPods()[0];
		const canBind = sim.apiOk && ["absent", "off"].includes(sim.stateOf("scheduler")) && !!pending && powered && !cordoned;
		return blankHtml(
			u,
			canBind
				? `<button class="bindbtn" type="button" data-act="bind|${esc(nodeName)}|${esc(pending!.metadata?.name ?? "")}" title="create a Binding: ${esc(pending!.metadata?.name ?? "")} → ${esc(nodeName)}">bind ${esc(pending!.metadata?.name ?? "")} here</button>`
				: "",
		);
	}
	const tone = toneOf(pod);
	// without power the lamps are out, whatever the API still believes
	const lamp = powered ? tone : "off";
	const status = podStatus(pod);
	const ip = pod.status?.podIP;
	const multi = containersOf(pod).length > 1;
	// while it starts, the display shows how far it has got instead of the READY column
	const state = sim.podUiState(pod);
	// the sandbox is known from the IP, or from the kubelet's events, which come before it posts the IP
	const sandbox = !noSandbox(pod) && (!!ip || sim.startups.get(podName)?.at.sandbox !== undefined);
	const step = state === "creating" && powered && ["Pending", "ContainerCreating", "PodInitializing"].includes(status) ? sim.startupStep(podName) : undefined;
	const app = pod.metadata?.labels?.app ?? podName.split("-")[0];
	// beside a long app name there is only room for the part that tells its pods apart
	const nm = bigName(`${app} <span class="sname">${esc(app.length > LINE_CHARS ? `…-${podName.split("-").at(-1)}` : podName)}</span>`);
	// every pod has the same face: its name on top, then a window per container
	// (one line each: state, image, restarts) and the pause container's under them
	return `
	<div class="ru two">
		<span class="ulab"></span>
		<div class="srv ambient amb-fillet pod two ${lamp} ${selPod === podName ? "sel" : ""} ${isMarked(podName) ? "just" : ""}" data-sel="${esc(podName)}"
			title="pod/${esc(podName)} · ${esc(status)} · ${podReadyCol(pod)} container${multi ? "s" : ""} ready${ip ? ` · ${esc(ip)}` : ""} · click to inspect">
			<i class="ear l"></i>
			<div class="sbody">
			<div class="phead"><div class="lamps"><i class="pwr amb-led"></i><i class="st amb-led"></i></div>${nm.html}</div>
			<div class="srvface">
				${containersOf(pod).map((c) => containerLcdHtml(pod, c, lamp, c.spec === mainContainer(pod) ? step : undefined)).join("")}
				${sim.claimVolumesOf(pod).map((v) => volumeLcdHtml(v, lamp, sandbox)).join("")}
				<div class="pz ${sandbox && lamp !== "off" ? "lit" : ""}" title="${noSandbox(pod) && ip ? "no container will run again, so the kubelet stopped the sandbox too" : ip ? `pause container: it holds the pod's network namespace and its IP, ${esc(ip)}. ${multi ? "Every container joins it, so they share one localhost, and a restart keeps the IP" : "The app container joins it, so a restart keeps the IP"}` : sandbox ? "the sandbox is up; the kubelet has not posted its IP to the API yet" : "no sandbox yet: the pause container, and with it the IP, comes before the app container"}"><i>pause</i><span class="${GLASS} disp">${noSandbox(pod) && ip ? '<span class="dim">stopped</span>' : ip ? esc(ip) : sandbox ? '<span class="dim">&lt;none&gt;</span>' : '<span class="dim">no sandbox</span>'}</span></div>
			</div>
			</div>
			<div class="ports3"><i class="pt nic" id="nic-${esc(nodeName)}-${i}" title="veth · from the pause container's network namespace into cni0"></i></div>
			<i class="ear r"></i>
		</div>
	</div>`;
}

type PodContainer = ReturnType<typeof containersOf>[number];

/** One container's own state, as kubectl describe pod gives it under State and Ready. */
function containerStateText(pod: V1Pod, c: PodContainer): { text: string; tone: Tone } {
	const cs = c.status;
	if (pod.metadata?.deletionTimestamp) return { text: "Terminating", tone: "halt" };
	// refused by the kubelet: no container was ever made, and the pod's reason says why
	if (!cs && sim.podUiState(pod) === "failed") return { text: podStatus(pod), tone: "fault" };
	const waiting = cs?.state?.waiting?.reason;
	const backingOff = (waiting ?? "").includes("CrashLoop") || ((cs?.restartCount ?? 0) > 0 && !cs?.state?.running);
	if (waiting) return { text: waiting, tone: backingOff ? "fault" : "boot" };
	if (cs?.state?.terminated?.exitCode === 0 && sim.podUiState(pod) !== "crashloop") return { text: cs.state.terminated.reason ?? "Completed", tone: "done" };
	// it is not going to be Ready while it runs: only its end counts
	if (cs?.state?.running && c.kind === "init") return { text: "Running", tone: "boot" };
	if (cs?.state?.running) return cs.ready ? { text: "Running", tone: "up" } : { text: "Running · not ready", tone: "boot" };
	if (cs?.state?.terminated) return { text: cs.state.terminated.reason ?? "Terminated", tone: backingOff ? "fault" : "boot" };
	// no status posted yet: the kubelet is still making it
	return { text: "ContainerCreating", tone: "boot" };
}

/**
 * A container's display: a plate like the pause container's, its name on the
 * label, then on one line its state, its image and its restarts.
 * The first carries the startup strip while the pod starts, since the kubelet
 * starts the containers in spec order and the strip follows that first one.
 */
function containerLcdHtml(pod: V1Pod, c: PodContainer, lamp: Tone | "off", step: StartupStep | undefined): string {
	const podName = pod.metadata?.name ?? "";
	const { text, tone } = containerStateText(pod, c);
	const restarts = c.status?.restartCount ?? 0;
	const lit = lamp !== "off" && (!!c.status || sim.refused(pod));
	const first = mainContainer(pod)?.name === c.spec.name;
	const line1 = step ? startupStripHtml(podName, step) : `<span class="pst ${lamp === "off" ? "" : tone}">${esc(text)}</span>`;
	const many = containersOf(pod).length > 1;
	const tip = `container ${c.spec.name} · ${c.spec.image ?? ""} · ${text}${restarts ? ` · restarted ${restarts}×` : ""}. ${
		c.kind === "init"
			? "An init container: it has to exit with 0 before the kubelet goes on to the next"
			: c.kind === "sidecar"
			? "A native sidecar, an init container with restartPolicy Always: it starts before the pod's containers, keeps running beside them, and stops after them"
			: !many
			? "The pod's only container: it joins the pause container's network namespace, so a restart keeps the pod's IP"
			: first
				? "The pod's first container: kubectl exec and logs go to it unless told otherwise"
				: "A sidecar: it shares the pod's IP and localhost with the other containers, and the kubelet restarts it on its own"
	}`;
	// one line, side by side: the state on the left, the image and restarts on the right
	return `<div class="pz ctr ${lit ? "lit" : ""}" title="${esc(tip)}"><i>${esc(c.spec.name)}</i><span class="${GLASS} disp"><span class="cst">${line1}</span><span class="cimg">${esc(c.spec.image ?? "")}${restarts > 0 ? ` <span class="${tone === "fault" ? "rst crit" : "rst"}">↻${restarts}</span>` : ""}</span></span></div>`;
}

/** Where a pod's volume has got to, from the claim, the attachment and the sandbox (the kubelet mounts before it makes one). */
function volumeState(v: PodVolume, mounted: boolean): { text: string; tone: Tone } {
	if (!v.claim) return { text: "no claim", tone: "fault" };
	if (v.claim.status?.phase === "Lost") return { text: "Lost", tone: "fault" };
	if (!v.pv) return { text: "Pending", tone: "boot" };
	if (!v.attached) return { text: "not attached", tone: "boot" };
	return mounted ? { text: "mounted", tone: "up" } : { text: "attached", tone: "boot" };
}

/** A volume's plate on the pod: its name on the label, then how far it has got and the claim behind it. */
function volumeLcdHtml(v: PodVolume, lamp: Tone | "off", mounted: boolean): string {
	const { text, tone } = volumeState(v, mounted);
	const size = v.pv?.spec?.capacity?.["storage"];
	const tip = `volume ${v.name}, mounted at ${v.mountPath ?? "—"} · PersistentVolumeClaim ${v.claimName} · ${
		v.pv ? `${v.network ? "a network disk" : "on the node's own disk"}, PersistentVolume ${v.pv.metadata?.name ?? ""}` : "not bound to a PersistentVolume yet"
	}. It outlives this pod`;
	return `<div class="pz ctr vol ${lamp !== "off" ? "lit" : ""}" title="${esc(tip)}"><i>${esc(v.name)}</i><span class="${GLASS} disp"><span class="cst"><span class="pst ${lamp === "off" ? "" : tone}">${text}</span></span><span class="cimg"><b class="dsk ${lamp === "off" ? "" : tone}"></b>${esc(v.claimName)}${size ? ` ${esc(size)}` : ""}</span></span></div>`;
}

function nodeComponentsHtml(nodeName: string, powered: boolean, cordoned: boolean): string {
	const pods = sim.podsOnNode(nodeName);
	const crash = pods.filter((p) => sim.podUiState(p) === "crashloop").length;
	const svcs = routedServices();
	const targets = svcs.reduce((n, s) => n + sim.endpointsOf(s).filter((e) => e.ready).length, 0);
	const kubelet = unitHtml({
		cls: `kl ${powered ? actedCls(`kubelet:${nodeName}`) : ""}`,
		comp: `kubelet:${nodeName}`,
		state: powered ? (cordoned ? "boot" : "up") : "off",
		name: `kubelet <span class="dim">node agent</span>`,
		readout: powered && actText(`kubelet:${nodeName}`)
			? esc(actText(`kubelet:${nodeName}`)!)
			: powered && !up("cni")
			? "cni plugin not initialized"
			: powered && apiTrouble()
			? `${pods.length} pods<br>${apiTrouble()}`
			: powered
			? `${pods.length} pods<br>${runningProbes(nodeName)} probes${crash > 0 ? `<br>${crash} in back-off` : ""}${cordoned ? "<br>SchedulingDisabled" : ""}`
			: "no power",
		ports: `<i class="mgport" id="kl-mg-${esc(nodeName)}" title="watches kube-apiserver"></i>${hasStorage() ? `<i class="pt vol ${attachedDisks(nodeName).length ? "on" : ""}" id="vol-${esc(nodeName)}" title="network disks attached to this node; the kubelet mounts them into pods"></i>` : ""}`,
	});
	const proxy = absent("proxy")
		? emptySlotHtml("kube-proxy", "add to all nodes", "install|proxy", sim.blockedBy("proxy"))
		: unitHtml({
		cls: `kp ${powered ? actedCls(`proxy:${nodeName}`) : ""}`,
		comp: `proxy:${nodeName}`,
		state: powered ? lampOf("proxy") : "off",
		name: `kube-proxy <span class="dim">iptables</span>`,
		// one DaemonSet, so the switch on any node stops it on all of them
		power: componentSwitch("proxy", "kube-proxy on all nodes"),
		readout: !powered
			? "no power"
			: sim.stateOf("proxy") === "off"
				? "stopped<br>old rules stay"
				: actText(`proxy:${nodeName}`)
				? esc(actText(`proxy:${nodeName}`)!)
				: `${svcs.length} Service${svcs.length === 1 ? "" : "s"}<br>${targets} endpoint${targets === 1 ? "" : "s"}`,
		lampId: `kp-lamp-${esc(nodeName)}`,
		ports: `<i class="progport" id="kp-out-${esc(nodeName)}" title="writes this node's iptables rules"></i><i class="mgport" id="kp-mg-${esc(nodeName)}" title="watches kube-apiserver"></i>`,
	});
	// images on the node: what its pods run, plus what deleted pods left behind
	const cached = [...new Set([...pods.flatMap(imagesOf), ...sim.cachedImages(nodeName)])]
		.filter(Boolean)
		.sort();
	const runtime = unitHtml({
		cls: "ctr",
		comp: `containerd:${nodeName}`,
		state: powered ? (pods.some((p) => sim.podUiState(p) === "creating") ? "boot" : "up") : "off",
		name: `containerd <span class="dim">container runtime</span>`,
		readout: cached.length > 0 ? cached.map(esc).join("<br>") : "no images",
		ports: `<i class="pt hba" id="crt-${esc(nodeName)}" title="pulls from the container registry"></i>`,
	});
	return kubelet + proxy + runtime;
}

function nodeRackHtml(nodeName: string): string {
	const powered = sim.isPowered(nodeName);
	const cordoned = sim.isCordoned(nodeName);
	const ready = nodeReady(nodeName);
	const slots = slotsFor(nodeName);
	const count = sim.podsOnNode(nodeName).length;
	const allocated = sim.podsOnNode(nodeName).filter((p) => p.status?.podIP && !noSandbox(p)).length;
	const ports = slots
		.map((name, i) => {
			const pod = name ? sim.pods.get(name) : undefined;
			const cls = !pod || noSandbox(pod) ? "" : toneOf(pod) === "up" ? "on" : "amber";
			const ip = pod && !noSandbox(pod) ? pod.status?.podIP : undefined;
			return `<i class="${cls}" id="tor-${esc(nodeName)}-${i}" title="${ip ? `${esc(name ?? "")} · ${esc(ip)}` : "no veth"}"></i>`;
		})
		.join("");
	const bridge = !up("cni")
		? `<div class="tor bridge bare"><span class="torname">no cni0</span><span class="blanknote">a CNI plugin makes this bridge</span></div>`
		: `
		<div class="tor bridge ${selComp === `cni0:${nodeName}` ? "sel" : ""}" data-comp="cni0:${esc(nodeName)}">
			<div class="brname"><span class="torname">cni0 · bridge</span><span class="${GLASS} disp">${allocated}/254 pod IPs</span></div>
			<div class="ports">${ports}</div>
			<i class="progport" id="br-${esc(nodeName)}" title="Service traffic arrives here, DNATed by the node's iptables rules"></i>
			<i class="uplinkport" id="up-${esc(nodeName)}" title="onto the pod network"></i>
		</div>`;
	const units = Array.from({ length: POD_SLOTS }, (_, i) => podUnitHtml(nodeName, i, powered, cordoned)).join("");
	const status = `${ready ? "Ready" : "NotReady"}${cordoned ? ",SchedulingDisabled" : ""}`;
	const hasFault = sim.podsOnNode(nodeName).some((p) => ["crashloop", "failed"].includes(sim.podUiState(p)));
	const cpu = sim.allocated(nodeName, "cpu");
	return rackShell({
		cls: `${powered ? "" : "dark"} ${cordoned ? "cordoned" : ""}`,
		attrs: `data-node="${esc(nodeName)}"`,
		head: `${mdot(powered && ready ? "var(--ok)" : "var(--ink-mute)")}${esc(nodeName)} <span class="npill ${cordoned || !ready ? "warn" : ""}">${status}</span>${sim.taintsOf(nodeName).map((x) => ` <span class="npill warn" title="taint ${esc(x)}: keeps out pods that don't tolerate it">taint ${esc(x.split(/[=:]/)[0])}</span>`).join("")}${cpu.requested === "0" ? "" : ` <span class="npill gauge" style="--fill:${Math.min(cpu.percent, 100)}%" title="cpu requested by the pods here: ${esc(cpu.requested)} of ${esc(cpu.allocatable)}. kube-scheduler goes by this, not by what they use">cpu ${cpu.percent}%</span>`}`,
		zone: `<span class="powersw" title="${powered ? "cut the power: everything on this node stops at once, and nobody is told" : "power it back on"}">${rocker(powered, `power|${nodeName}`, "on", "off", `${nodeName} power`)}<span class="lbl">power</span></span>`,
		ctl: `
			<div class="cl">${led(powered ? "g blink" : "")}<span class="lbl">kubelet</span></div>
			${btn(cordoned ? "uncordon" : "cordon", { act: `cordon|${nodeName}`, on: cordoned, tiny: true, disabled: !sim.apiOk })}
			${btn("drain", { act: `drain|${nodeName}`, on: sim.isDraining(nodeName), tiny: true, title: drainTitle(nodeName), disabled: !sim.isDraining(nodeName) && ((cordoned && sim.drainablePods(nodeName).length === 0) || !sim.apiOk || !powered) })}
			<span class="${GLASS} disp cidr">${esc(podCidrOf(nodeName))}</span>`,
		stack: rulesRowHtml(nodeName, powered) + bridge + nodeComponentsHtml(nodeName, powered, cordoned) + units,
		foot: [
			`${count} pod${count === 1 ? "" : "s"} · ${esc(nodeIpOf(nodeName))}`,
			sim.isOutOfService(nodeName) ? "taint: out-of-service" : !powered ? (sim.isLost(nodeName) ? "no power" : "no power · not noticed yet") : cordoned ? "SchedulingDisabled" : !ready ? "taint: not-ready" : sim.taintsOf(nodeName).length ? `taint: ${esc(sim.taintsOf(nodeName)[0].split(":")[0])}` : "schedulable",
		],
		roofLabel: nodeName,
		jumpKey: nodeName,
		comp: `node:${nodeName}`,
		beacon: !powered ? "off" : hasFault ? "crit" : cordoned || !ready ? "warn" : "ok",
	});
}

/**
 * The node's own network interface and the iptables rules in its kernel. A
 * request to a NodePort lands on eth0, the rules rewrite it (DNAT) to a ready
 * pod's IP and it goes on into cni0. kube-proxy wrote the rules; it is not
 * here, and nothing here asks kube-apiserver anything.
 */
function rulesRowHtml(nodeName: string, powered: boolean): string {
	const np = nodePort();
	const proxy = sim.stateOf("proxy");
	const targets = [...rulesView.values()].reduce((n, e) => n + e.length, 0);
	const fresh = powered && !!actText(`proxy:${nodeName}`);
	const readout = !powered
		? "no power"
		: proxy === "absent" || rulesView.size === 0
		? "no Service rules"
		: `${rulesView.size} Service${rulesView.size === 1 ? "" : "s"} · ${targets} DNAT${proxy === "off" ? " · stale" : ""}`;
	return `
		<div class="tor nfrules ${fresh ? "fresh" : ""} ${selComp === `rules:${nodeName}` ? "sel" : ""}" data-comp="rules:${esc(nodeName)}">
			<div class="brname"><span class="torname">eth0 · iptables</span><span class="${GLASS} disp">${readout}</span></div>
			<i class="nflamp" id="rules-lamp-${esc(nodeName)}" title="lights for each packet the rules rewrite"></i>
			<i class="pt wan" id="np-${esc(nodeName)}" title="eth0 ${esc(nodeIpOf(nodeName))}${np ? `: NodePort ${np} is open here` : ""}"></i>
			<i class="progport" id="rules-in-${esc(nodeName)}" title="kube-proxy writes these rules"></i>
			<i class="progport" id="rules-out-${esc(nodeName)}" title="DNAT: Service traffic on into cni0"></i>
		</div>`;
}

/** A machine that has not joined: an empty rack. Only the next one is drawn. */
function spareRackHtml(): string {
	const name = sim.nextNode();
	if (!name) return "";
	const blocked = sim.blockedBy("node");
	return rackShell({
		cls: "spare",
		attrs: `data-jump-key="spare"`,
		head: `${mdot("off")}${esc(name)} <span class="npill off">not joined</span>`,
		zone: "",
		ctl: `<div class="${GLASS} lcd" style="flex:1;"><span class="dim">${blocked ? esc(blocked) : "not in this cluster yet"}</span></div>`,
		stack:
			emptySlotHtml("kubelet · containerd", "kubeadm join", "join", blocked, 128) +
			Array.from({ length: POD_SLOTS + 1 }, () => blankHtml()).join(""),
		foot: ["~", "~"],
		roofLabel: `${name} · not joined`,
		jumpKey: "spare",
		beacon: "off",
	});
}

// ==========================================================================
// outside the cluster: the client, and the container registry
// ==========================================================================

/** Whether this cluster has storage to draw: a class to make disks from, or disks. */
const hasStorage = (): boolean => sim.storageClasses.size > 0 || sim.disks().length > 0;
/** The network disks attached to a node. */
const attachedDisks = (nodeName: string) => sim.disks().filter((pv) => sim.attachedTo(pv.metadata?.name ?? "").includes(nodeName));
const diskName = (pv: V1PersistentVolume): string => pv.spec?.claimRef?.name ?? pv.metadata?.name ?? "";

/**
 * The storage the StorageClass's driver talks to: a disk per network
 * PersistentVolume. The disks stay here; what moves between nodes is the
 * attachment, which is the cable.
 */
function storageHtml(): string {
	if (!hasStorage()) return "";
	const disks = sim.disks();
	const bays = disks.map((pv) => {
		const name = pv.metadata?.name ?? "";
		const at = sim.attachedTo(name);
		const where = at.length ? at.join(", ") : pv.status?.phase === "Bound" ? "not attached" : (pv.status?.phase ?? "");
		return `<div class="bay ${at.length ? "on" : ""} ${selComp === `disk:${name}` ? "sel" : ""}" data-comp="disk:${esc(name)}" title="PersistentVolume ${esc(name)}"><i class="bayled"></i><span class="baytx"><b>${esc(diskName(pv))}</b><span>${at.length ? `${esc(pv.spec?.capacity?.["storage"] ?? "")} · ` : ""}${esc(where)}</span></span><i class="baylatch"></i></div>`;
	});
	while (bays.length < 2 || bays.length % 2) bays.push(`<div class="bay empty"></div>`);
	return `
		<div class="wallplate" data-box="storage">
			<div class="dmfront wpfront ${selComp === "storage" ? "sel" : ""}" data-comp="storage">
				<div class="rkhead"><span class="rknm">storage</span><span class="dmlab">outside the cluster</span></div>
				<div class="dmbody"><span class="wprow"><i class="pt vol ${disks.some((pv) => sim.attachedTo(pv.metadata?.name ?? "").length) ? "on" : ""}" id="stor-p"></i><span class="bays">${bays.join("")}</span></span></div>
			</div>
		</div>`;
}

function outsideHtml(): string {
	const target = sim.ingressNode();
	const np = nodePort();
	const inUse = new Set([...sim.pods.values()].flatMap(imagesOf));
	const images = REGISTRY_IMAGES
		.map(
			(im) =>
				`<span class="exrow ${inUse.has(im) ? "on" : ""}"><i class="pt ${inUse.has(im) ? "hba" : "none"}"></i>${esc(im)}${inUse.has(im) ? `<span class="exsz disp">in use</span>` : ""}</span>`,
		)
		.join("");
	const pulling = pullingPods().length;
	return `
	<div class="outcol">
		<div class="wallplate" data-box="registry">
			<div class="dmfront wpfront ${selComp === "registry" ? "sel" : ""}" data-comp="registry">
				<div class="rkhead"><span class="rknm">container registry</span><span class="dmlab">outside the cluster</span></div>
				<div class="dmbody">
					<span class="wprow"><i class="pt hba" id="reg-p"></i><span class="dmlab">images containerd pulls</span></span>
					<div class="exports">${images}</div>
					<span class="disp">${pulling > 0 ? `${pulling} pull${pulling > 1 ? "s" : ""} in progress` : "no pulls in progress"}</span>
				</div>
			</div>
		</div>
		<div class="wallplate" data-box="client">
			<div class="dmfront wpfront ${selComp === "client" ? "sel" : ""}" data-comp="client">
				<div class="rkhead"><span class="rknm">client</span><span class="dmlab">outside the cluster</span></div>
				<div class="dmbody">
					<span class="wprow"><i class="pt wan" id="client-p"></i><span class="disp">${target && np ? `GET ${esc(clientUrl(target)).replace(/:(?=\d+$)/, "<wbr>:")}/` : `<span class="dim">no NodePort to call</span>`}</span></span>
					<span class="disp">${sim.rps > 0 ? `${sim.rps} req/s${sim.successRate() === 0 ? ` · <span class="err">connection refused</span>` : ""}` : "idle"}</span>
				</div>
			</div>
		</div>
		${storageHtml()}
	</div>`;
}

// ==========================================================================
// the status bar, and the pod inspector
// ==========================================================================

/** Nodes kube-scheduler would consider: Ready, running and not cordoned. */
const schedulableNodes = (): string[] => nodeNames().filter((n) => !sim.isCordoned(n) && nodeReady(n));

/**
 * The display on the back wall: the cluster's vitals and why anything is
 * Pending, on a screen, and under it the room's own two switches. Its box
 * never changes size, so a changing number never moves the room.
 */
function wallDisplayHtml(): string {
	const pods = [...sim.pods.values()];
	const running = pods.filter((p) => p.spec?.nodeName && sim.podUiState(p) === "ready").length;
	const faults = pods.filter((p) => sim.podUiState(p) === "crashloop").length;
	const pending = sim.pendingPods();
	const readyNodes = nodeNames().filter((n) => nodeReady(n)).length;
	const schedulable = schedulableNodes().length;
	const rate = sim.successRate();
	const okPct = rate === undefined ? undefined : Math.floor(rate * 100);

	const vital = (label: string, value: string, tone = "") =>
		`<div class="vital ${tone}"><span class="vv">${value}</span><span class="vl">${label}</span></div>`;
	const vitals = [
		vital("nodes Ready", `${readyNodes}<small>/${sim.nodes.size}</small>`, readyNodes < sim.nodes.size ? "warn" : ""),
		vital("pods Running", `${running}<small>/${pods.length}</small>`),
		vital("Pending", String(pending.length), pending.length > 0 ? "warn" : "quiet"),
		vital("CrashLoopBackOff", String(faults), faults > 0 ? "crit" : "quiet"),
		vital("req/s to NodePort", sim.qps().toFixed(1)),
		vital("2xx · last 10s", okPct === undefined ? "—" : `${okPct}<small>%</small>`, okPct === undefined ? "quiet" : okPct < 95 ? "crit" : ""),
		vital("avg latency", `${sim.avgLatency().toFixed(0)}<small>ms</small>`),
	].join("");

	const chips = pending
		.slice(0, 3)
		.map((p) => `<span class="bq"><i></i>${esc(p.metadata?.name ?? "")}</span>`)
		.join("");
	const total = sim.nodes.size;
	// the scheduler's own words, where it has said why
	const said = pending.map((p) => sim.schedulingFailure(p.metadata?.name ?? "")).find(Boolean);
	const why = absent("scheduler")
		? "no kube-scheduler · nothing picks a node for them"
		: sim.stateOf("scheduler") === "off"
			? "kube-scheduler is stopped · bind each one to a node by hand"
			: said
				? esc(said)
			: total === 0
				? "no nodes available to schedule pods"
				: !up("cni")
					? `0/${total} nodes are available: ${total} node(s) had untolerated taint(s)`
					: schedulable === 0
						? `0/${total} nodes are available: ${total} node(s) were unschedulable`
						: "kube-scheduler is binding them";
	const trouble = apiTrouble();
	const pend = trouble
		? `<div class="bootreq"><span class="bqlab">${trouble}</span><span class="bqnote">what is running keeps running, but nothing can change · this is the last known state</span></div>`
		: pending.length === 0
			? `<div class="bootreq quiet"><span class="bqlab">Pending</span><span class="bqnote">no Pending pods · ${schedulable}/${total} nodes schedulable</span></div>`
			: `<div class="bootreq ${said ? "said" : ""}"><span class="bqlab">Pending · ${pending.length}</span>${chips}${pending.length > 3 ? `<span class="bq more">+${pending.length - 3}</span>` : ""}<span class="bqnote">${why}</span></div>`;

	return `
	<div class="${GLASS} wdscreen">
		<div class="vitals">${vitals}</div>
		${pend}
	</div>
	<div class="wdchin"><i class="wdled amb-led" style="--amb-led-color:var(--ok)" aria-hidden="true"></i></div>`;
}

/** The room's own switches, on a control panel on the wall beside the monitor: they belong to the room, not to the cluster. */
function wallControlsHtml(): string {
	const sw = (on: boolean, act: string, a: string, b: string, label: string, aria: string, warnOff = false) =>
		`<div class="sbsw">${holoSwitch(on, act, aria)}<span class="lbl">${label}<b class="${!on && warnOff ? "off" : ""}">${on ? a : b}</b></span></div>`;
	return `
		<span class="wdname wcname">simulation</span>
		${sw(pulsesEnabled, "pulses", "shown", "hidden", "requests", "draw requests riding the cables")}
		${sw(!sim.frozen, "freeze", "run", "stop", "cluster clock", "simulation clock: stop pauses the whole cluster", true)}`;
}

/**
 * On a narrow screen the board is behind a tab, so what is playing (or the
 * next build step) floats over the room: it costs the room no height.
 */
function roomChipHtml(): string {
	const playing = scenarios.find((x) => x.id === scenarioRunning);
	if (!playing) {
		const done = scenarios.find((x) => x.id === scenarioDone);
		if (done) {
			return `<div class="sbscen done"><div class="sbrow"><span class="rbdot"></span><b>${esc(done.title)}</b><span class="dim">done</span><span class="sbstep"></span><button class="wblink" type="button" data-act="scenario|${done.id}">replay</button><button class="wblink" type="button" data-act="scenario-dismiss" aria-label="dismiss">×</button></div><div class="sbwatch">${esc(done.summary)}</div></div>`;
		}
		return tipHtml() || buildLineHtml();
	}
	const rate = sim.successRate();
	const ok = rate === undefined ? "" : `<span class="sbok ${rate < 0.95 ? "crit" : ""}">${Math.floor(rate * 100)}% 2xx</span>`;
	const watch = scenarioStepWatch ? `<div class="sbwatch">${esc(scenarioStepWatch)}</div>` : "";
	return `<div class="sbscen" title="${esc(playing.blurb)}"><div class="sbrow"><span class="rbdot"></span><b class="sbtitle">${esc(playing.title)}</b><span class="dim">step ${scenarioStepIdx + 1}/${playing.steps.length}</span><span class="sbstep">${esc(scenarioStepLabel)}</span>${ok}<button class="wblink" type="button" data-act="scenario-stop">stop</button></div>${scenarioStepOutput ? `<pre class="sbout">${esc(scenarioStepOutput)}</pre>` : ""}${watch}</div>`;
}

// ==========================================================================
// first visit: three things worth trying, one at a time, over the room
// ==========================================================================

const TIP_KEY = "k3d-tips";
let tipIdx = (() => {
	try {
		return localStorage.getItem(TIP_KEY) === "done" ? -1 : 0;
	} catch {
		return 0;
	}
})();

function tips(): string[] {
	return [
		"Click anything in the room (a pod, kube-proxy, a node's name) to see what it does and how it is wired.",
		"Click the heading at the top (playground ▾) to open the scenarios, play one and watch the cluster react. Whatever just acted is ringed for a moment.",
		"Flip a node's power switch off: its pods keep getting requests until the cluster notices it is gone.",
	];
}

function tipStep(a: string): void {
	if (tipIdx < 0) return;
	tipIdx = a === "next" && tipIdx < tips().length - 1 ? tipIdx + 1 : -1;
	if (tipIdx < 0) {
		try {
			localStorage.setItem(TIP_KEY, "done");
		} catch {
			// shown again next visit
		}
	}
	scheduleRender();
}

function tipHtml(): string {
	if (tipIdx < 0 || mode !== "demo" || !booted || scenariosOpen || helpOpen) return "";
	const list = tips();
	const last = tipIdx === list.length - 1;
	return `<div class="sbscen tip"><div class="sbrow"><b>try this</b><span class="dim">${tipIdx + 1}/${list.length}</span><span class="sbstep"></span>${last ? "" : `<button class="wblink" type="button" data-act="tip|next">next</button>`}<button class="wblink" type="button" data-act="tip|done">${last ? "got it" : "skip"}</button></div><div class="sbwatch">${esc(list[tipIdx])}</div></div>`;
}

function dismissScenarioDone(): void {
	window.clearTimeout(scenarioDoneTimer);
	if (scenarioDone === null) return;
	scenarioDone = null;
	scheduleRender();
}

/** The pod inspector: kubectl describe pod, the cables it depends on, and kubectl exec. */
// ==========================================================================
// the inspector's wiring: each line names cables in the room, and pointing at
// a line lights only those. Pods and components share this.
// ==========================================================================

interface Wire {
	id: string;
	/** Swatch colour: the kind of cable it is. */
	cls: "net" | "svc" | "ew" | "mg" | "stor" | "fab" | "ext" | "etcd" | "prog" | "vol";
	text: string;
	keys: string[];
	/** Only lit when pointed at: too many cables to light by default. */
	quiet?: boolean;
}

function wiresHtml(wires: Wire[], notes: string[] = []): string {
	return (
		wires
			.map((w) => `<span class="dep ${w.cls} ${depHover === w.id ? "hi" : ""}" data-dep="${w.id}"><i></i>${w.text}</span>`)
			.join("") +
		notes
			.filter(Boolean)
			.map((n) => `<span class="dep off"><i></i>${n}</span>`)
			.join("")
	);
}

/** The cables between one pod and others: each one's veth, and the pod network where they are on different nodes. */
function podPaths(podName: string, others: string[]): string[] {
	const node = sim.pods.get(podName)?.spec?.nodeName;
	const keys = new Set<string>([`net:${podName}`]);
	for (const other of others) {
		const at = sim.pods.get(other)?.spec?.nodeName;
		if (!at) continue;
		keys.add(`net:${other}`);
		if (at !== node) {
			keys.add(`fab:${node}`);
			keys.add(`fab:${at}`);
		}
	}
	return [...keys];
}

/**
 * A pod's cables. Calls between web and api go out of one pod's veth, across
 * the pod network only when the other pod is on another node, and into the
 * other pod's veth.
 */
function podWires(podName: string): Wire[] {
	const pod = sim.pods.get(podName);
	const node = pod?.spec?.nodeName;
	if (!node) return [];
	const svc = serviceOf(podName);
	const image = imagesOf(pod).join(", ");
	const peer = podName.startsWith("web") ? "api" : podName.startsWith("api") ? "web" : "";
	const ew = podPaths(podName, peer ? [...sim.pods.keys()].filter((n) => n.startsWith(`${peer}-`)) : []);
	if (noSandbox(pod)) return [{ id: "mg", cls: "mg", text: `kubelet on ${esc(node)} reports its status`, keys: [`watch:kl:${node}`] }];
	const wires: Wire[] = [{ id: "net", cls: "net", text: `veth → cni0 on ${esc(node)}`, keys: [`net:${podName}`, `fab:${node}`] }];
	if (svc && !headless(svc)) wires.push({ id: "svc", cls: "svc", text: `${esc(svc)} → this endpoint, by the node's iptables rules`, keys: [`svc:${node}`, ...(svc === sim.frontService ? ["ext"] : [])] });
	if (pod.metadata?.labels?.app === "ingress-controller") {
		const backends = new Set([...sim.ingresses.values()].filter(ingressServed).flatMap(ingressRules).map((r) => r.service));
		const eps = [...backends].flatMap((s) => sim.endpointsOf(s).filter((e) => e.ready).map((e) => e.podName));
		if (eps.length) wires.push({ id: "ew", cls: "ew", text: `sends each request on to a pod of ${esc([...backends].join(" or "))}, by the pod's own IP`, keys: podPaths(podName, eps) });
	} else if (svc) {
		const from = controllerPods().map((p) => p.metadata?.name ?? "");
		if (from.length && [...sim.ingresses.values()].some((i) => ingressServed(i) && ingressRules(i).some((r) => r.service === svc)))
			wires.push({ id: "ing", cls: "ew", text: "called by the ingress controller, by this pod's own IP", keys: podPaths(podName, from), quiet: true });
	}
	if (peer === "api") wires.push({ id: "ew", cls: "ew", text: "calls api-svc over the pod network", keys: ew, quiet: true });
	if (peer === "web") wires.push({ id: "ew", cls: "ew", text: "called by web pods through api-svc", keys: ew, quiet: true });
	const disks = sim.claimVolumesOf(pod).filter((v) => v.network && v.attached);
	if (disks.length) wires.push({ id: "vol", cls: "vol", text: `${esc(disks.map((v) => v.claimName).join(", "))}: a network disk attached to ${esc(node)}, mounted by the kubelet`, keys: disks.map((v) => `vol:${v.pv?.metadata?.name ?? ""}:${node}`) });
	wires.push({ id: "mg", cls: "mg", text: `kubelet on ${esc(node)} reports its status`, keys: [`watch:kl:${node}`] });
	wires.push({ id: "stor", cls: "stor", text: `image ${esc(image)} from the container registry`, keys: [`pull:${node}`] });
	return wires;
}

/** What a component's id names: "apiserver", "kubelet:node-1", "svc:web-svc", … */
const splitComp = (id: string): [string, string] => {
	const i = id.indexOf(":");
	return i < 0 ? [id, ""] : [id.slice(0, i), id.slice(i + 1)];
};

const STATE_WORD: Record<string, string> = { up: "Running", starting: "Starting", off: "Stopped", absent: "Not installed" };

function compWires(id: string): Wire[] {
	const [kind, arg] = splitComp(id);
	const nodes = nodeNames();
	const powered = nodes.filter((n) => sim.isPowered(n));
	const ingress = sim.ingressNode();
	const podsOn = (n: string) => sim.podsOnNode(n).map((p) => `net:${p.metadata?.name ?? ""}`);
	const volsOn = (n: string): Wire[] => {
		const disks = attachedDisks(n);
		return disks.length
			? [{ id: "vol", cls: "vol", text: `network disks attached to it: ${esc(disks.map(diskName).join(", "))}`, keys: disks.map((pv) => `vol:${pv.metadata?.name ?? ""}:${n}`) }]
			: [];
	};
	switch (kind) {
		case "storage":
			return nodes.flatMap((n) => volsOn(n).map((w) => ({ ...w, id: `vol-${n}`, text: w.text.replace("it:", `${esc(n)}:`) })));
		case "disk":
			return sim.attachedTo(arg).map((n) => ({ id: `vol-${n}`, cls: "vol", text: `attached to ${esc(n)}, by a VolumeAttachment`, keys: [`vol:${arg}:${n}`] }));
		case "apiserver":
			return [
				{ id: "etcd", cls: "etcd", text: "reads and writes every object in etcd", keys: ["etcd"] },
				{ id: "sch", cls: "mg", text: "kube-scheduler watches it for unbound pods", keys: ["watch:sch"] },
				{ id: "cm", cls: "mg", text: "kube-controller-manager watches it and writes back", keys: ["watch:cm"] },
				{ id: "kl", cls: "mg", text: "each node's kubelet watches its pods and reports their status", keys: nodes.map((n) => `watch:kl:${n}`) },
				{ id: "kp", cls: "mg", text: "each node's kube-proxy watches Services and EndpointSlices", keys: nodes.map((n) => `watch:kp:${n}`) },
			];
		case "controlplane":
			return [
				{ id: "etcd", cls: "etcd", text: "kube-apiserver ↔ etcd: the only link to storage", keys: ["etcd"] },
				{ id: "cp", cls: "mg", text: "kube-scheduler and kube-controller-manager watch kube-apiserver", keys: ["watch:sch", "watch:cm"] },
				{ id: "nodes", cls: "mg", text: "every node's kubelet and kube-proxy watch kube-apiserver", keys: nodes.flatMap((n) => [`watch:kl:${n}`, `watch:kp:${n}`]) },
			];
		case "network":
			return [
				{ id: "fab", cls: "fab", text: "each node's cni0 uplinks onto the pod network", keys: nodes.map((n) => `fab:${n}`) },
				{ id: "prog", cls: "prog", text: "kube-proxy writes the Services into every node's iptables rules", keys: powered.map((n) => `prog:${n}`), quiet: true },
				{ id: "ext", cls: "ext", text: `the client reaches ${sim.frontService}'s NodePort on a node`, keys: ["ext"], quiet: true },
			];
		case "etcd":
			return [{ id: "etcd", cls: "etcd", text: "only kube-apiserver talks to it", keys: ["etcd"] }];
		case "scheduler":
			return [{ id: "w", cls: "mg", text: "watches unbound pods and nodes, writes Bindings, all through kube-apiserver", keys: ["watch:sch"] }];
		case "controllers":
			return [{ id: "w", cls: "mg", text: "watches objects and writes the fixes, all through kube-apiserver", keys: ["watch:cm"] }];
		case "podnet":
			return [{ id: "fab", cls: "fab", text: "each node's cni0 uplinks onto it", keys: nodes.map((n) => `fab:${n}`) }];
		case "svc": {
			const svc = sim.services.get(arg);
			const eps = sim.endpointsOf(arg).filter((e) => e.ready);
			const np = svc?.spec?.ports?.[0]?.nodePort;
			const w: Wire[] = headless(arg) ? [] : [
				{ id: "prog", cls: "prog", text: "kube-proxy on every node writes it into the node's iptables rules", keys: powered.map((n) => `prog:${n}`) },
				{ id: "rules", cls: "svc", text: "the rules DNAT its traffic into cni0", keys: powered.map((n) => `svc:${n}`) },
			];
			if (np && arg === sim.frontService) w.push({ id: "ext", cls: "ext", text: `the client calls nodePort ${np} on a node`, keys: ["ext"] });
			w.push({ id: "eps", cls: "net", text: `${eps.length} ready endpoint${eps.length === 1 ? "" : "s"}: each a pod's veth`, keys: eps.map((e) => `net:${e.podName}`) });
			if (!headless(arg)) w.push({ id: "kp", cls: "mg", text: "kube-proxy learns its endpoints by watching kube-apiserver", keys: nodes.map((n) => `watch:kp:${n}`), quiet: true });
			return w;
		}
		case "ing": {
			const ing = sim.ingresses.get(arg);
			if (!ing || !ingressServed(ing)) return [];
			const pods = controllerPods().map((p) => p.metadata?.name ?? "");
			const eps = [...new Set(ingressRules(ing).map((r) => r.service))].flatMap((s) => sim.endpointsOf(s).filter((e) => e.ready).map((e) => e.podName));
			const w: Wire[] = [{ id: "ctl", cls: "net", text: "the ingress controller's pod: every request for this host goes through it", keys: pods.map((p) => `net:${p}`) }];
			if (sim.front === "ingress") w.push({ id: "ext", cls: "ext", text: `the client calls ingress-svc's nodePort ${nodePort()} on a node`, keys: ["ext"] });
			w.push({ id: "eps", cls: "ew", text: "from there, straight to a pod of the Service its rule names", keys: pods.flatMap((p) => podPaths(p, eps)) });
			return w;
		}
		case "kubelet":
			return [{ id: "w", cls: "mg", text: "watches pods bound to this node, reports their status to kube-apiserver", keys: [`watch:kl:${arg}`] }, ...volsOn(arg)];
		case "proxy": {
			const w: Wire[] = [
				{ id: "w", cls: "mg", text: "watches Services and EndpointSlices", keys: [`watch:kp:${arg}`] },
				{ id: "prog", cls: "prog", text: "writes this node's iptables rules; no traffic passes through it", keys: [`prog:${arg}`] },
			];
			return w;
		}
		case "rules": {
			const w: Wire[] = [
				{ id: "prog", cls: "prog", text: "written by kube-proxy", keys: [`prog:${arg}`] },
				{ id: "svc", cls: "svc", text: "DNAT: Service traffic on into cni0", keys: [`svc:${arg}`] },
			];
			if (ingress === arg) w.push({ id: "ext", cls: "ext", text: "the client's requests arrive on eth0, at the NodePort", keys: ["ext"] });
			return w;
		}
		case "containerd":
			return [{ id: "pull", cls: "stor", text: "pulls images from the container registry", keys: [`pull:${arg}`] }];
		case "cni0":
			return [
				{ id: "veth", cls: "net", text: "a veth from each pod on this node", keys: podsOn(arg) },
				{ id: "fab", cls: "fab", text: "uplink onto the pod network", keys: [`fab:${arg}`] },
				{ id: "svc", cls: "svc", text: "Service traffic arrives here, DNATed by the node's iptables rules", keys: [`svc:${arg}`] },
			];
		case "node": {
			const w: Wire[] = [
				{ id: "fab", cls: "fab", text: "on the pod network through cni0", keys: [`fab:${arg}`] },
				{ id: "w", cls: "mg", text: "its kubelet and kube-proxy watch kube-apiserver", keys: [`watch:kl:${arg}`, `watch:kp:${arg}`] },
				{ id: "pull", cls: "stor", text: "its containerd pulls from the container registry", keys: [`pull:${arg}`] },
				...volsOn(arg),
				{ id: "pods", cls: "net", text: "its pods' veths", keys: podsOn(arg), quiet: true },
			];
			if (ingress === arg) w.push({ id: "ext", cls: "ext", text: "the client's requests arrive at the NodePort on its eth0", keys: ["ext"] });
			return w;
		}
		case "registry":
			return [{ id: "pull", cls: "stor", text: "each node's containerd pulls from it", keys: nodes.map((n) => `pull:${n}`) }];
		case "client":
			return [{ id: "ext", cls: "ext", text: ingress ? `calls the NodePort on ${esc(ingress)}` : "nothing to call yet", keys: ["ext"] }];
	}
	return [];
}

/**
 * The inspector for anything that is not a pod: what it is for, its live
 * state as the cluster has it, and how it is wired. Every value is read from
 * the simulated cluster, or derived from it the way Kubernetes would (a
 * node's taints from its Ready condition).
 */
function compInspectorHtml(id: string): string {
	const [kind, arg] = splitComp(id);
	const row = (k: string, v: string) => `<span class="ck">${k}</span><span class="cv">${v}</span>`;
	const dim = (t: string) => `<span class="dim">${t}</span>`;
	const state = (c: ComponentId) => {
		const st = sim.stateOf(c);
		return `<b class="st-${st === "up" ? "up" : st === "starting" ? "boot" : "fault"}">${STATE_WORD[st]}</b>`;
	};
	const nodes = nodeNames();
	const objects = `${sim.nodes.size} Nodes · ${sim.deployments.size} Deployments · ${sim.pods.size} Pods · ${sim.services.size} Services`;
	let title = id;
	let sub = "";
	let what = "";
	let rows: string[] = [];
	let notes: string[] = [];
	let events = "";
	let buttons = "";
	switch (kind) {
		case "apiserver": {
			const kubelets = nodes.filter((n) => sim.isPowered(n)).length;
			const watches = !up("apiserver") ? 0 : (up("scheduler") ? 1 : 0) + (up("controllers") ? 1 : 0) + kubelets + (up("proxy") ? kubelets : 0);
			title = "kube-apiserver";
			sub = "kube-system · control plane";
			what = "The front door of the cluster. kubectl and every component read and write cluster state through it, and watch it for changes. It is the only component that talks to etcd.";
			rows = [
				row("State", state("apiserver")),
				row("Storage", up("etcd") ? `etcd ${dim(`· revision ${sim.etcdRev}`)}` : `<span class="warnt">etcd unreachable</span> ${dim("· requests time out")}`),
				row("Watches open", String(watches)),
				row("Objects", esc(objects)),
			];
			break;
		}
		case "controlplane": {
			const parts: Array<[ComponentId, string, string]> = [
				["apiserver", "kube-apiserver", "the API"],
				["etcd", "etcd", "storage"],
				["scheduler", "kube-scheduler", "places pods"],
				["controllers", "kube-controller-manager", "control loops"],
			];
			title = "control plane";
			sub = "kube-system";
			what = "The components that decide what should run where. Nothing here starts a container: they read and write cluster state, and the kubelets on the nodes act on it. Everything talks to kube-apiserver, and only kube-apiserver talks to etcd. In a real cluster these usually run on one or more control-plane nodes, often as static pods; here they get a rack of their own.";
			// state, then what it does under it: the same on a phone, where the value column is narrow
			rows = parts.map(([c, name, does]) => row(name, `${state(c)}<br>${dim(does)}`));
			rows.push(row("Objects", esc(objects)));
			if (!sim.apiOk) notes = ["without kube-apiserver and etcd nothing can change: what is running keeps running, and the rest of the cluster waits"];
			break;
		}
		case "network": {
			const range = sim.cluster?.nodePortRange;
			title = "cluster network";
			sub = "pod network, Services and DNS";
			what = "Pods and Services get addresses from ranges of their own. Every pod gets an IP from its node's podCIDR, and the CNI plugin routes them, so any pod reaches any other directly. Every Service gets a stable ClusterIP from the Service range, which kube-proxy turns into rules on every node. CoreDNS gives each Service a name.";
			rows = [
				row("Pod network", up("cni") ? nodes.map((n) => `${esc(podCidrOf(n))} ${dim(`→ ${esc(n)}`)}`).join("<br>") : `<span class="warnt">no CNI plugin: pods get no IP</span>`),
				row("Service range", esc(sim.cluster?.serviceCIDR ?? "10.96.0.0/12")),
				row("NodePort range", range ? `${range.from}–${range.to}` : "30000–32767"),
				row(
					"Services",
					sim.services.size
						? [...sim.services.values()]
								.map((sv) => `${esc(sv.metadata?.name ?? "")} ${dim(`${esc(String(sv.spec?.clusterIP ?? "—"))} · ${sim.endpointsOf(sv.metadata?.name ?? "").filter((e) => e.ready).length} ready`)}`)
								.join("<br>")
						: dim("none"),
				),
				row("DNS", sim.stateOf("dns") === "absent" ? dim("no CoreDNS: names do not resolve") : `CoreDNS ${state("dns")} ${dim("· cluster.local")}`),
			];
			break;
		}
		case "etcd":
			title = "etcd";
			sub = "kube-system · control plane";
			what = "A consistent key-value store that holds every object in the cluster. Every write gets a new revision number. Only kube-apiserver reads or writes it.";
			rows = [row("State", state("etcd")), row("Revision", String(sim.etcdRev)), row("Holds", esc(objects))];
			break;
		case "scheduler": {
			const pending = sim.pendingPods().map((p) => p.metadata?.name ?? "");
			const fits = schedulableNodes();
			const said = pending.map((n) => sim.schedulingFailure(n)).find(Boolean);
			title = "kube-scheduler";
			sub = "kube-system · control plane";
			what = "Watches for pods with no node, picks a node that fits, and writes a Binding. It doesn't start anything: the kubelet on that node does.";
			rows = [
				row("State", state("scheduler")),
				row("Pending pods", pending.length ? esc(pending.join(", ")) : dim("none")),
				...(said ? [row("FailedScheduling", `<span class="warnt">${esc(said)}</span>`)] : []),
				row("Schedulable", fits.length ? esc(fits.join(", ")) : `<span class="warnt">no node fits</span>`),
				row("Last binding", lastActText("scheduler") ? esc(lastActText("scheduler")!) : dim("—")),
			];
			break;
		}
		case "controllers": {
			title = "kube-controller-manager";
			sub = "kube-system · control plane";
			what = "Runs the control loops. Each one compares what is declared with what exists and acts on the difference: Deployments make ReplicaSets, ReplicaSets make or delete pods, the DaemonSet controller keeps one pod on every node, the Job controller runs pods until enough have succeeded, the disruption controller works out how many pods may be evicted, the EndpointSlice controller lists a Service's ready pods, the attach-detach controller moves network disks to the nodes whose pods need them, the node lifecycle controller evicts pods from dead nodes.";
			rows = [row("State", state("controllers"))];
			for (const name of [...sim.deployments.keys()].sort()) {
				const r = sim.rolloutOf(name);
				const image = (sim.deployments.get(name)?.spec?.template?.spec?.containers ?? []).map((c) => c.image).join(", ");
				rows.push(row(`Deployment/${esc(name)}`, r ? `${r.ready}/${r.desired} ready ${dim(`· ${esc(image)}${r.done ? "" : " · rolling out"}`)}` : "—"));
			}
			for (const [name, set] of sim.statefulSets) rows.push(row(`StatefulSet/${esc(name)}`, `${set.status?.readyReplicas ?? 0}/${set.spec?.replicas ?? 1} ready`));
			for (const [name, job] of sim.jobs) {
				const end = job.status?.conditions?.find((c) => ["Complete", "Failed"].includes(c.type) && c.status === "True");
				const failed = job.status?.failed ? ` · ${job.status.failed} failed` : "";
				rows.push(row(`Job/${esc(name)}`, `${job.status?.succeeded ?? 0}/${job.spec?.completions ?? 1} succeeded ${dim(`${failed}${end ? ` · ${end.type}` : ""}`)}`));
			}
			for (const [name, set] of sim.daemonSets) rows.push(row(`DaemonSet/${esc(name)}`, `${set.status?.numberReady ?? 0}/${set.status?.desiredNumberScheduled ?? 0} ready ${dim("· one for each node that will have it")}`));
			for (const [name, { status }] of sim.budgets) rows.push(row(`PodDisruptionBudget/${esc(name)}`, `${status?.disruptionsAllowed ?? 0} may be evicted ${dim(`· ${status?.currentHealthy ?? 0} healthy, ${status?.desiredHealthy ?? 0} needed`)}`));
			for (const va of sim.attachments.values()) {
				const pv = sim.volumes.get(va.spec.source.persistentVolumeName ?? "");
				rows.push(row("VolumeAttachment", `${esc(pv ? diskName(pv) : "")} ${dim(`${va.status?.attached ? "attached" : "attaching"} to ${esc(va.spec.nodeName)}`)}`));
			}
			for (const svc of [...sim.services.keys()].sort()) {
				const eps = sim.endpointsOf(svc);
				rows.push(row(`EndpointSlice ${esc(svc)}`, `${eps.filter((e) => e.ready).length}/${eps.length} ready`));
			}
			const notReady = nodes.filter((n) => !nodeReady(n));
			rows.push(row("Nodes", notReady.length ? `<span class="warnt">${esc(notReady.join(", "))} NotReady</span>` : "all Ready"));
			rows.push(row("Last change", lastActText("controllers") ? esc(lastActText("controllers")!) : dim("—")));
			break;
		}
		case "dns":
			title = "CoreDNS";
			sub = "kube-system · Service kube-dns";
			what = "Answers name lookups inside the cluster, so web pods can call api-svc by name instead of by IP. Each pod's resolver points at the kube-dns Service.";
			rows = [
				row("State", state("dns")),
				row("Domain", "cluster.local"),
				...[...sim.services.values()].map((sv) =>
					row(`${esc(sv.metadata?.name ?? "")}`, `${esc(`${sv.metadata?.name}.default.svc.cluster.local`)} ${dim(`→ ${headless(sv.metadata?.name ?? "") ? "the IPs of its ready pods" : esc(String(sv.spec?.clusterIP ?? "—"))}`)}`),
				),
			];
			{
				const conf = sim.resolvConfOf([...sim.pods.values()].find((p) => p.status?.podIP));
				if (conf)
					rows.push(
						row(
							"resolv.conf",
							`${conf.nameservers.map((n) => `nameserver ${esc(n)}`).join("<br>")}<br>search ${esc(conf.searches.join(" "))}<br>options ${esc(conf.options.join(" "))} ${dim("· the kubelet writes this into every pod")}`,
						),
					);
				// one walk per name: every web pod asks the same thing the same way
				const walks = sim.dnsLookups.filter((l, k, all) => all.findIndex((m) => m.name === l.name) === k).slice(0, 3);
				// break long names only between labels
				const host = (n: string) => esc(n).replace(/\./g, ".<wbr>");
				rows.push(
					row(
						"Lookups",
						walks.length
							? walks
									.map(
										(l) =>
											`${esc(short(l.from))} asked for <b>${host(l.name)}</b><br>${l.tries
												.map((t, k) => `${k + 1}. ${host(t.name)} ${t.address ? `<span class="okt">→ ${esc(t.address)}</span>` : `<span class="${t.rcode === "NXDOMAIN" ? "dim" : "warnt"}">${esc(t.rcode)}</span>`}`)
												.join("<br>")}`,
									)
									.join("<br>")
							: dim("none yet"),
					),
				);
			}
			notes = [
				"a name with fewer dots than ndots:5 is tried with each search domain first, then as it is",
				"no cable drawn: lookups go to the kube-dns Service IP",
			];
			break;
		case "podnet":
			title = "pod network";
			sub = "the CNI plugin's network";
			what = "Each node has a podCIDR, handed out by kube-controller-manager; the CNI plugin gives each pod an IP from its node's range and routes those IPs between nodes. Any pod can reach any other pod directly, on whatever node it is.";
			rows = nodes.map((n) => row(esc(n), `${esc(podCidrOf(n))} ${dim(`via ${esc(nodeIpOf(n))}`)}`));
			break;
		case "svc": {
			const svc = sim.services.get(arg);
			const port = svc?.spec?.ports?.[0];
			const eps = sim.endpointsOf(arg);
			const selector = Object.entries(svc?.spec?.selector ?? {}).map(([k, v]) => `${k}=${v}`).join(",");
			title = `service/${arg}`;
			sub = "namespace default";
			what = arg === "ingress-svc" && svc
				? "The way in to the ingress controller, and so to every app that has an Ingress. A NodePort here; with a cloud provider, usually a LoadBalancer."
				: headless(arg)
				? "A headless Service: no IP of its own, so kube-proxy writes no rules for it. CoreDNS answers its name with the IPs of its ready pods, and gives each StatefulSet pod a name of its own, such as db-0.db-svc."
				: svc?.spec?.type === "NodePort"
				? "A stable IP and name in front of a changing set of pods, picked by label. A NodePort Service also opens the same port on every node, so something outside the cluster can call it."
				: "A stable IP and name in front of a changing set of pods, picked by label. kube-proxy on every node turns it into rules; the EndpointSlice lists which pods are ready.";
			rows = [
				row("Type", esc(svc?.spec?.type ?? "ClusterIP")),
				row("IP", esc(String(svc?.spec?.clusterIP ?? "—"))),
				row("Port", `${port?.port ?? "—"}/TCP → ${esc(String(port?.targetPort ?? "—"))}${port?.nodePort ? ` ${dim(`· NodePort ${port.nodePort}`)}` : ""}`),
				row("Selector", esc(selector || "—")),
				row("Endpoints", eps.length ? eps.map((e) => `${esc(e.ip)} ${dim(esc(short(e.podName)))}${e.ready ? "" : ` <span class="warnt">not ready</span>`}`).join("<br>") : dim("none")),
			];
			break;
		}
		case "ing": {
			const ing = sim.ingresses.get(arg);
			title = `ingress/${arg}`;
			sub = "namespace default";
			if (!ing) {
				what = "This Ingress has been deleted.";
				break;
			}
			const cls = ing.spec?.ingressClassName ?? "";
			const klass = sim.ingressClasses.get(cls);
			const served = ingressServed(ing);
			what = "Rules for HTTP requests from outside: which Service gets a request, by its host and path. An Ingress does nothing itself, and Kubernetes has no controller for it. An ingress controller, a proxy running in a pod, watches for Ingresses of its class and does what they say.";
			rows = [
				row("Class", `${esc(cls || "none")} ${klass ? dim(`· controller ${esc(klass.spec?.controller ?? "")}`) : `<span class="warnt">no such IngressClass</span>`}`),
				row("Controller", served ? `<b class="st-up">Running</b> ${dim(`· ${esc(controllerPods().map((p) => p.metadata?.name ?? "").join(", "))}`)}` : `<span class="warnt">none ready</span> ${dim("· nothing follows these rules")}`),
				row("Address", addressOf(ing) ? `${esc(addressOf(ing))} ${dim("· the node the controller's pod runs on, written here by the controller")}` : dim("none · its controller fills it in")),
				...ingressRules(ing).map((r, k, all) => row(k === 0 || all[k - 1].host !== r.host ? esc(r.host) : "", `${esc(r.path)} ${dim(esc(r.type))} → ${esc(r.service)}:${esc(r.port)} ${dim(`· ${sim.endpointsOf(r.service).filter((e) => e.ready).length} ready`)}`)),
			];
			notes = [
				served ? "the controller reads the EndpointSlices and picks a pod itself, so the backend Services' ClusterIPs are not in the path" : "",
				served ? "it learns the rules by watching kube-apiserver, like any controller" : "",
			];
			break;
		}
		case "kubelet": {
			const pods = sim.podsOnNode(arg);
			const running = pods.filter((p) => sim.podUiState(p) === "ready").length;
			const crash = pods.filter((p) => sim.podUiState(p) === "crashloop").length;
			const containers = runningContainers(arg);
			title = "kubelet";
			sub = `node agent on ${arg}`;
			what = "Watches kube-apiserver for pods bound to its node, asks containerd to run them, runs their liveness and readiness probes, and reports their status back.";
			rows = [
				row("Node", esc(arg)),
				row("State", sim.isPowered(arg) ? (apiTrouble() ? `<span class="warnt">${esc(apiTrouble())}</span>` : `<b class="st-up">Running</b>`) : `<b class="st-fault">no power</b>`),
				row("Pods", `${pods.length} ${dim(`· ${running} ready${crash ? ` · ${crash} in CrashLoopBackOff` : ""}`)}`),
				row("Probes", `${runningProbes(arg)} ${dim(`· the liveness and readiness probes of ${containers} running container${containers === 1 ? "" : "s"}`)}`),
				row("Last change", lastActText(`kubelet:${arg}`) ? esc(lastActText(`kubelet:${arg}`)!) : dim("—")),
			];
			break;
		}
		case "proxy": {
			title = "kube-proxy";
			sub = `iptables mode on ${arg}`;
			what = "Watches Services and EndpointSlices and writes iptables rules into its node's kernel, so a packet to a Service IP or a NodePort is rewritten (DNAT) to a ready pod's IP. It does not carry the traffic: the kernel applies the rules, and kube-proxy only works when a Service or its endpoints change.";
			rows = [row("State", sim.isPowered(arg) ? state("proxy") : `<b class="st-fault">no power</b>`)];
			for (const name of routedServices()) {
				const sv = sim.services.get(name)!;
				const p = sv.spec?.ports?.[0];
				const ready = sim.endpointsOf(name).filter((e) => e.ready).map((e) => `${e.ip}:${p?.targetPort ?? ""}`);
				const to = ready.length ? esc(ready.join(", ")) : `<span class="warnt">no ready endpoint: REJECT</span>`;
				rows.push(row(esc(name), `${esc(String(sv.spec?.clusterIP ?? ""))}:${p?.port ?? ""} → ${to}`));
				if (p?.nodePort) rows.push(row("", `${dim(`:${p.nodePort} on this node →`)} the same endpoints`));
			}
			if (sim.stateOf("proxy") === "off") notes = ["stopped: the rules it already wrote stay, but stop following changes"];
			break;
		}
		case "containerd": {
			const pods = sim.podsOnNode(arg);
			const cached = [...new Set([...pods.flatMap(imagesOf), ...sim.cachedImages(arg)])].filter(Boolean).sort();
			const pulling = pullingPods().filter((p) => p.spec?.nodeName === arg);
			title = "containerd";
			sub = `container runtime on ${arg}`;
			what = "Pulls images and runs containers when the kubelet asks. An image pulled once stays on the node, so the next pod that uses it starts without a pull.";
			rows = [
				row("Images", cached.length ? esc(cached.join(", ")) : dim("none")),
				row("Starting", pulling.length ? esc(pulling.map((p) => p.metadata?.name ?? "").join(", ")) : dim("nothing")),
				row("Containers", String(runningContainers(arg))),
			];
			break;
		}
		case "rules": {
			const np = nodePort();
			title = "iptables rules";
			sub = `in ${arg}'s kernel, on eth0 ${nodeIpOf(arg)}`;
			what = `kube-proxy wrote these. Every packet to a Service IP${np ? `, or to NodePort ${np} on this node's eth0,` : ""} is matched here and rewritten (DNAT) to a ready pod's IP, then sent on into cni0. Nothing here asks kube-apiserver anything, so if kube-proxy stops the rules keep working, but stop changing.`;
			rows = [row("Written by", sim.stateOf("proxy") === "absent" ? dim("nothing: kube-proxy is not installed") : `kube-proxy · ${state("proxy")}`)];
			for (const [name, eps] of rulesView) {
				const sv = sim.services.get(name);
				const p = sv?.spec?.ports?.[0];
				const to = eps.length ? esc(eps.map((ip) => `${ip}:${p?.targetPort ?? ""}`).join(", ")) : `<span class="warnt">no ready endpoint: REJECT</span>`;
				rows.push(row(esc(name), `${esc(String(sv?.spec?.clusterIP ?? ""))}:${p?.port ?? ""} → ${to}`));
				if (p?.nodePort) rows.push(row("", `${dim(`:${p.nodePort} on eth0 →`)} the same endpoints`));
			}
			if (sim.stateOf("proxy") === "off") notes = ["kube-proxy is stopped: these rules are what it last wrote, and they no longer follow the EndpointSlices"];
			break;
		}
		case "cni0": {
			const pods = sim.podsOnNode(arg).filter((p) => p.status?.podIP && !noSandbox(p));
			title = "cni0";
			sub = `Linux bridge on ${arg}`;
			what = "A bridge the CNI plugin made on this node. Each pod's veth plugs into it and gets an IP from the node's podCIDR; its uplink joins the pod network.";
			rows = [
				row("podCIDR", esc(podCidrOf(arg))),
				row("IPs in use", `${pods.length}/254`),
				row("veths", pods.length ? pods.map((p) => `${esc(p.status!.podIP!)} ${dim(esc(p.metadata?.name ?? ""))}`).join("<br>") : dim("none")),
			];
			break;
		}
		case "node": {
			const node = sim.nodes.get(arg);
			const cordoned = sim.isCordoned(arg);
			const ready = nodeReady(arg);
			const taints = sim.allTaintsOf(arg);
			const conds = (node?.status?.conditions ?? []).map((c) => `${esc(c.type)}=${esc(c.status)}${c.reason ? ` ${dim(esc(c.reason))}` : ""}`);
			const labels = Object.entries(node?.metadata?.labels ?? {}).map(([k, v]) => `${esc(k)}=${esc(v)}`);
			title = `node/${arg}`;
			sub = sim.isPowered(arg) ? "a machine in the cluster" : "a machine in the cluster · no power";
			what = "A machine running a kubelet, kube-proxy and containerd. kube-scheduler places pods on it; its podCIDR gives them IPs. Its kubelet renews a Lease to show that it is alive. If that stops, the node lifecycle controller marks the node NotReady and taints it, and later the taint eviction controller evicts its pods.";
			rows = [
				row("Status", `${ready ? `<b class="st-up">Ready</b>` : `<b class="st-fault">NotReady</b>`}${cordoned ? ",SchedulingDisabled" : ""}`),
				row("InternalIP", esc(nodeIpOf(arg))),
				row("PodCIDR", esc(podCidrOf(arg))),
				row("Pods", String(sim.podsOnNode(arg).length)),
				...(["cpu", "memory"] as const).map((r, i) => {
					const a = sim.allocated(arg, r);
					return row(`Requests ${r}`, `${esc(a.requested)} (${a.percent}%) ${dim(`of ${esc(a.allocatable)} allocatable${i === 0 ? " · what its pods request, added up; not what they use" : ""}`)}`);
				}),
				row(
					"Heartbeat",
					(() => {
						const hb = heartbeat(arg);
						const rule = dim(`· a silent node is marked NotReady after ${NODE_GRACE_MS / 1000}s and its pods evicted ${NODE_TOLERATION_MS / 1000}s later (50s and 5m in a real cluster)`);
						if (hb) return `<span class="warnt">no status from the kubelet for ${hb.silent}s</span> · ${esc(hb.next)}<br>${rule}`;
						if (!sim.isPowered(arg))
							return `<span class="warnt">kubelet silent</span> ${dim(
								up("controllers") && sim.apiOk && !sim.frozen
									? "· the node lifecycle controller has just started counting"
									: "· nobody is counting: the node lifecycle controller needs kube-controller-manager and kube-apiserver running",
							)}`;
						return `kubelet reporting ${rule}`;
					})(),
				),
				row("Taints", taints.length ? taints.map(esc).join("<br>") : dim("none")),
				row("Labels", labels.length ? labels.join("<br>") : dim("none")),
				row("Conditions", conds.length ? conds.join("<br>") : dim("—")),
			];
			if (!sim.isPowered(arg) && !sim.isLost(arg)) notes = ["off, but nobody has noticed yet: it still counts as Ready"];
			events = sim.events
				.filter((e) => e.object === arg)
				.slice(0, 5)
				.map((e) => `<li class="${e.type === "Warning" ? "warnev" : ""}"><span class="evr">${esc(e.reason)}</span>${esc(e.message)}</li>`)
				.join("");
			break;
		}
		case "registry": {
			const inUse = new Set([...sim.pods.values()].flatMap(imagesOf));
			title = "container registry";
			sub = "outside the cluster";
			what = "Stores container images. Kubernetes doesn't run one: each node's containerd pulls the images its pods need from here, then keeps a copy.";
			rows = [
				row("Images", REGISTRY_IMAGES.map((im) => `${esc(im)}${inUse.has(im) ? ` ${dim("· in use")}` : ""}`).join("<br>")),
				row("Pulls", pullingPods().length ? `${pullingPods().length} in progress` : dim("none in progress")),
			];
			break;
		}
		case "storage": {
			title = "storage";
			sub = "outside the cluster";
			what = "Where network disks live: a cloud's disk service or a storage array. Kubernetes doesn't run it. A StorageClass names the driver that talks to it: a claim gets a disk made here, and the disk is attached to whichever node runs the pod. The disk itself never moves.";
			rows = [
				...[...sim.storageClasses.values()].map((sc) => row(`StorageClass/${esc(sc.metadata?.name ?? "")}`, `${esc(sc.provisioner)} ${dim(`· ${esc(sc.volumeBindingMode ?? "Immediate")} · reclaim ${esc(sc.reclaimPolicy ?? "Delete")}`)}`)),
				...sim.disks().map((pv) => {
					const at = sim.attachedTo(pv.metadata?.name ?? "");
					return row(esc(diskName(pv)), `${esc(pv.spec?.capacity?.["storage"] ?? "")} ${dim(at.length ? `· attached to ${esc(at.join(", "))}` : "· not attached")}`);
				}),
			];
			const waiting = [...sim.claims.values()].filter((c) => c.status?.phase === "Pending").map((c) => c.metadata?.name ?? "");
			if (waiting.length) rows.push(row("Pending claims", `<span class="warnt">${esc(waiting.join(", "))}</span>`));
			break;
		}
		case "disk": {
			const pv = sim.volumes.get(arg);
			const claimName = pv?.spec?.claimRef?.name ?? "";
			const claim = sim.claims.get(claimName);
			const at = sim.attachedTo(arg);
			const users = sim.podsUsingClaim(claimName).map((p) => p.metadata?.name ?? "");
			title = pv ? diskName(pv) : arg;
			sub = "PersistentVolume · a network disk";
			if (!pv) {
				what = "This disk is gone: its claim was deleted, and its reclaim policy is Delete.";
				break;
			}
			what = "The claim is what a pod asks for; the PersistentVolume is the disk it got. Neither belongs to the pod, so a replacement pod with the same claim gets the same disk and everything on it.";
			rows = [
				row("Volume", `${esc(arg)} ${dim(`· ${esc(pv.status?.phase ?? "")}`)}`),
				row("Claim", claim ? `${esc(claimName)} ${dim(`· ${claim.metadata?.deletionTimestamp ? "Terminating: a pod still uses it" : esc(claim.status?.phase ?? "")}`)}` : `<span class="warnt">${esc(claimName)} deleted</span>`),
				row("Capacity", esc(pv.spec?.capacity?.["storage"] ?? "—")),
				row("Access Modes", `${esc((pv.spec?.accessModes ?? []).join(", "))}${pv.spec?.accessModes?.includes("ReadWriteOnce") ? ` ${dim("· one node at a time")}` : ""}`),
				row("StorageClass", esc(pv.spec?.storageClassName ?? "—")),
				row("Reclaim Policy", `${esc(pv.spec?.persistentVolumeReclaimPolicy ?? "—")} ${dim("· what happens to it when the claim is deleted")}`),
				row("Attached to", at.length ? esc(at.join(", ")) : dim("no node")),
				row("Used by", users.length ? esc(users.join(", ")) : dim("no pod · the disk and its data stay")),
			];
			events = sim.events
				.filter((e) => e.object === claimName)
				.slice(0, 5)
				.map((e) => `<li class="${e.type === "Warning" ? "warnev" : ""}"><span class="evr">${esc(e.reason)}</span>${esc(e.message)}</li>`)
				.join("");
			if (claim && !claim.metadata?.deletionTimestamp) buttons = btn("kubectl delete pvc", { act: `delete-pvc|${claimName}`, tiny: true, disabled: !sim.apiOk });
			break;
		}
		case "client": {
			const target = sim.ingressNode();
			const np = nodePort();
			const rate = sim.successRate();
			title = "client";
			sub = "outside the cluster";
			what = "Something outside the cluster sending HTTP requests. It can only reach a NodePort on a node's IP; from there kube-proxy's rules take each request to a ready pod: a web pod, or the ingress controller's, which reads the host and path and passes it on.";
			rows = [
				row("Calls", target && np ? esc(`GET ${clientUrl(nodeIpOf(target))}/`) + ` ${dim(sim.front === "ingress" ? `and /api, in turn · DNS would point the name at a node, here ${esc(target)}` : esc(target))}` : dim("no NodePort to call")),
				row("Rate", sim.rps > 0 ? `${sim.rps} req/s` : dim("idle")),
				row("2xx", rate === undefined ? dim("—") : `${Math.floor(rate * 100)}% ${dim("· last 10s")}`),
				row("Latency", sim.rps > 0 ? `${Math.round(sim.avgLatency())} ms avg` : dim("—")),
			];
			break;
		}
	}
	return `
	<div class="carthd">
		<span class="carttag">${esc(title)}</span>
		<span class="cartsub">${esc(sub)}</span>
		${buttons ? `<span class="cartbtns">${buttons}</span>` : ""}
	</div>
	<p class="cwhat">${what}</p>
	<div class="cart">
		<div class="cscreen"><div class="kv">${rows.join("")}</div></div>
		<div class="cartnote">
			<span class="cnhd">how it is wired <span class="cnhint">· point at a line to see its cable</span></span>
			<div class="deps">${wiresHtml(compWires(id), notes)}</div>
		</div>
		${events ? `<div class="cscreen"><div class="evhd first">Events</div><ul class="evs">${events}</ul></div>` : ""}
	</div>`;
}

function inspectorHtml(): string {
	return selComp ? compInspectorHtml(selComp) : podInspectorHtml();
}

/**
 * The pod's owners, read from ownerReferences, up to the top. The ReplicaSet
 * line carries its selector: the labels that make a pod its own.
 */
function ownerTreeHtml(pod: V1Pod): string {
	const name = pod.metadata?.name ?? "";
	const ref = pod.metadata?.ownerReferences?.find((o) => o.controller);
	if (!ref) return `Pod/${esc(name)} <span class="dim">· no owner</span>`;
	const rs = ref.kind === "ReplicaSet" ? sim.replicaSets.get(ref.name) : undefined;
	const dep = rs?.metadata?.ownerReferences?.find((o) => o.controller);
	const sel = Object.entries(rs?.spec?.selector?.matchLabels ?? {})
		.map(([k, v]) => `${k}=${v}`)
		.join(",");
	const pad = dep ? "&nbsp;&nbsp;" : "";
	return `${dep ? `${esc(dep.kind)}/${esc(dep.name)}<br>└ ` : ""}${esc(ref.kind)}/${esc(ref.name)}${sel ? `<br>${pad}&nbsp;&nbsp;<span class="dim">selector ${esc(sel)}</span>` : ""}<br>${pad}&nbsp;&nbsp;└ Pod/${esc(name)}`;
}

/** kubectl describe pod's Controlled By, and what having no controller means. */
function ownerChainHtml(pod: V1Pod): string {
	const ref = pod.metadata?.ownerReferences?.find((o) => o.controller);
	if (ref) return `${esc(ref.kind)}/${esc(ref.name)}`;
	const app = pod.metadata?.labels?.app;
	return `<span class="dim">none · nothing will replace it${app && !sim.deployments.has(app) ? ` · label app=${esc(app)} matches no selector` : ""}</span>`;
}

function podInspectorHtml(): string {
	const podName = selPod!;
	const pod = sim.pods.get(podName);
	if (!pod) {
		return `
		<div class="carthd"><span class="carttag">pod/${esc(podName)}</span></div>
		<div class="cscreen"><span class="err">Error from server (NotFound): pods "${esc(podName)}" not found</span>
		<div class="dim" style="margin-top:6px;">it was deleted · its controller has made a replacement if it still wants one</div></div>`;
	}
	const nodeName = pod.spec?.nodeName;
	const ip = pod.status?.podIP;
	const tone = toneOf(pod);
	const ready = pod.status?.conditions?.some((c) => c.type === "Ready" && c.status === "True");
	const svc = serviceOf(podName);
	const containers = containersOf(pod);
	const multi = containers.length > 1;
	const row = (k: string, v: string, cls = "") => `<span class="ck ${cls}">${k}</span><span class="cv ${cls}">${v}</span>`;
	const lpDescOf = (c: PodContainer) => {
		const lp = c.spec.livenessProbe;
		return lp?.exec?.command ? `exec [${lp.exec.command.join(" ")}] period=${lp.periodSeconds ?? 10}s #failure=${lp.failureThreshold ?? 3}` : "none";
	};
	const rpDescOf = (c: PodContainer) => {
		const rp = c.spec.readinessProbe;
		return rp?.httpGet ? `http-get :${rp.httpGet.port}${rp.httpGet.path ?? "/"}` : "none";
	};
	const livenessOf = (c: PodContainer) =>
		!c.spec.livenessProbe
			? `<span class="dim">no probe</span>`
			: sim.livenessFailing(podName, c.spec.name)
			? `<span class="warnt">failing</span> <span class="dim">· ${esc(lpDescOf(c))} · the kubelet will restart ${multi ? "this container" : "it"}</span>`
			: c.status?.state?.running
				? `passing <span class="dim">· ${esc(lpDescOf(c))}</span>`
				: `<span class="warnt">container not running</span>`;
	const restartsOf = (c: PodContainer) => {
		const last = sim.lastTermination(pod, c.spec.name);
		return `${c.status?.restartCount ?? 0}${last ? ` <span class="dim">· Last State: ${esc(last)}</span>` : ""}`;
	};
	const volRows = sim.claimVolumesOf(pod).map((v) => {
		const st = volumeState(v, !!ip || sim.startups.get(podName)?.at.sandbox !== undefined);
		return row(`Volume ${esc(v.name)}`, `<b class="st-${st.tone}">${st.text}</b> <span class="dim">· claim ${esc(v.claimName)}${v.mountPath ? ` at ${esc(v.mountPath)}` : ""}</span>`);
	});
	const selector = Object.entries(pod.spec?.nodeSelector ?? {}).map(([k, v]) => `${k}=${v}`);
	const onlyNodes = (pod.spec?.affinity?.nodeAffinity?.requiredDuringSchedulingIgnoredDuringExecution?.nodeSelectorTerms ?? [])
		.flatMap((t) => t.matchFields ?? [])
		.map((f) => `${f.key} ${f.operator} [${(f.values ?? []).join(", ")}]`);
	const affinityRows = onlyNodes.length ? [row("Node Affinity", `${esc(onlyNodes.join(", "))} <span class="dim">· its controller chose the node; kube-scheduler has no other to pick</span>`)] : [];
	const selectorRows = selector.length ? [row("Node-Selectors", `${esc(selector.join(", "))} <span class="dim">· only a node with this label will do</span>`)] : [];
	const asks = (key: "requests" | "limits") => containersOf(pod).flatMap((c) => Object.entries(c.spec.resources?.[key] ?? {}).map(([k, v]) => `${k} ${v}`));
	if (asks("requests").length) selectorRows.push(row("Requests", `${esc(asks("requests").join(", "))} <span class="dim">· what kube-scheduler counts, whatever the pod really uses</span>`));
	if (asks("limits").length) selectorRows.push(row("Limits", esc(asks("limits").join(", "))));
	if (sim.podUiState(pod) === "failed" && pod.status?.message) selectorRows.unshift(row("Message", `<span class="warnt">${esc(pod.status.message)}</span>`));
	const ipRow = row("IP", ip ? `${esc(ip)} <span class="dim">in podCIDR ${esc(nodeName ? podCidrOf(nodeName) : "—")} · ${noSandbox(pod) ? "given back: the sandbox is stopped" : `held by the pause container${multi ? ", shared by every container" : ""}`}</span>` : `<span class="dim">not assigned · no sandbox${sim.refused(pod) ? "" : " yet"}</span>`);
	// one container: its rows are the pod's. More: the pod's own rows, then each container's, as kubectl describe lists them
	const rows = multi
		? [
				row("Status", `<b class="st-${tone}">${esc(podStatus(pod))}</b> <span class="dim">· ${podReadyCol(pod)} containers ready</span>`),
				row("Node", nodeName ? `${esc(nodeName)} <span class="dim">/ ${esc(nodeIpOf(nodeName))}</span>` : `<span class="warnt">&lt;none&gt;</span> <span class="dim">· not bound yet</span>`),
				...selectorRows, ...affinityRows,
				row("Controlled By", ownerChainHtml(pod)),
				ipRow,
				...volRows,
				row("Ready", ready ? `True <span class="dim">· every container is ready</span>` : `<span class="warnt">False</span> <span class="dim">· ${sim.podUiState(pod) === "completed" ? "every container is done" : "a container is not ready"}, so the pod is not an endpoint</span>`),
				row("Endpoint of", svc ? `Service/${esc(svc)}` : `<span class="dim">no Service</span>`),
				...containers.flatMap((c, k) => {
					const st = containerStateText(pod, c);
					return [
						row(c.kind !== containers[k - 1]?.kind && (k === 0 || c.kind === "container") ? (c.kind === "container" ? "Containers" : "Init Containers") : "", `<b>${esc(c.spec.name)}</b> <span class="dim">· ${esc(c.spec.image ?? "")}${c.kind === "sidecar" ? " · restartPolicy Always: a sidecar" : c.kind === "init" || c.spec === mainContainer(pod) ? "" : " · sidecar"}</span>`, "chd"),
						row("State", `<b class="st-${st.tone}">${esc(st.text)}</b>`, "sub"),
						// an init container has no probes: the kubelet waits for its end
						...(c.kind === "init"
							? []
							: [
									row("Ready", `${c.status?.ready ? "True" : `<span class="warnt">False</span>`} <span class="dim">· readiness ${esc(rpDescOf(c))}</span>`, "sub"),
									...(c.spec.startupProbe?.httpGet ? [row("Startup", `${c.status?.started ? "passed" : c.status?.state?.running ? `<span class="warnt">not passed yet</span>` : "—"} <span class="dim">· http-get :${esc(String(c.spec.startupProbe.httpGet.port))}${esc(c.spec.startupProbe.httpGet.path ?? "/")}</span>`, "sub")] : []),
									row("Liveness", livenessOf(c), "sub"),
								]),
						row("Restart Count", restartsOf(c), "sub"),
					];
				}),
			]
		: (() => {
				const c = containers[0];
				return [
					row("Status", `<b class="st-${tone}">${esc(podStatus(pod))}</b>`),
					row("Node", nodeName ? `${esc(nodeName)} <span class="dim">/ ${esc(nodeIpOf(nodeName))}</span>` : `<span class="warnt">&lt;none&gt;</span> <span class="dim">· not bound yet</span>`),
					...selectorRows, ...affinityRows,
					row("Controlled By", ownerChainHtml(pod)),
					row("Image", esc(c?.spec.image ?? "—")),
					ipRow,
					...volRows,
					row("Ready", ready ? `True <span class="dim">· readiness ${esc(c ? rpDescOf(c) : "none")}</span>` : `<span class="warnt">False</span> <span class="dim">· readiness ${esc(c ? rpDescOf(c) : "none")} · not an endpoint</span>`),
					row("Liveness", c ? livenessOf(c) : `<span class="warnt">container not running</span>`),
					row("Restart Count", c ? restartsOf(c) : "0"),
					row("Endpoint of", svc ? `Service/${esc(svc)}` : `<span class="dim">no Service</span>`),
				];
			})();
	// as kubectl describe writes them; admission adds the first two to every pod
	const tolerations = (pod.spec?.tolerations ?? []).map(
		(t) =>
			`${esc(`${t.key ?? ""}${t.effect ? `:${t.effect}` : ""}${t.operator === "Exists" ? " op=Exists" : t.value ? `=${t.value}` : ""}${t.tolerationSeconds === undefined ? "" : ` for ${t.tolerationSeconds}s`}`)}`,
	);
	rows.push(row("Tolerations", tolerations.length ? `${tolerations.join("<br>")} <span class="dim">· ${pod.spec?.tolerations?.some((t) => t.tolerationSeconds !== undefined) ? "on every pod; 300s in a real cluster" : "with no time limit: these taints never evict it"}</span>` : `<span class="dim">none</span>`));
	const events = sim.events
		.filter((e) => e.object === podName)
		.slice(0, 5)
		.map((e) => `<li class="${e.type === "Warning" ? "warnev" : ""}"><span class="evr">${esc(e.reason)}</span>${esc(e.message)}</li>`)
		.join("");
	const deps = wiresHtml(podWires(podName), [
		!nodeName ? "no node yet · no network" : noSandbox(pod) ? "no sandbox · no network" : "",
		!svc ? "no Service sends traffic here" : headless(svc) ? `${esc(svc)} is headless: DNS gives out this pod's IP, with no rules in between` : "",
	]);
	const chain = ownerTreeHtml(pod);
	return `
	<div class="carthd">
		<span class="carttag">pod/${esc(podName)}</span>
		<span class="cartsub">namespace default${nodeName ? ` · ${esc(nodeName)}` : ""}</span>
		<span class="cartbtns">${btn("kubectl delete pod", { act: `delete-pod|${podName}`, tiny: true, disabled: !sim.apiOk })}</span>
	</div>
	<div class="cart">
		<div class="cscreen"><div class="kv">${rows.join("")}</div></div>
		<div class="cartnote">
			<span class="cnhd">how it is wired <span class="cnhint">· point at a line to see its cable</span></span>
			<div class="deps">${deps}</div>
			<span class="cnhd next">owner chain</span>
			<div class="chain">${chain}</div>
		</div>
		<div class="cscreen">${startupHtml(pod)}${events ? `<div class="evhd ${sim.startups.has(podName) ? "" : "first"}">Events</div><ul class="evs">${events}</ul>` : ""}</div>
	</div>`;
}

/** The terminal is not re-rendered with the room, so typing survives every tick. */
function syncTerminal(): void {
	if (!selPod) return;
	const pod = sim.pods.get(selPod);
	const podName = pod ? selPod : null;
	const names = containersOf(pod).filter((c) => c.kind !== "init").map((c) => c.spec.name);
	const input = $("termcmd") as HTMLInputElement;
	if (selPod !== termPod) {
		termPod = selPod;
		termContainer = mainContainer(pod)?.name ?? null;
		$("termout").innerHTML = `<span class="dim">kubectl exec -it ${esc(selPod)} -- · commands run inside its container${names.length > 1 ? `, ${esc(termContainer ?? "")} unless you pick another with -c` : ""}</span>\n`;
		input.value = "";
	}
	if (termContainer && pod && !names.includes(termContainer)) termContainer = mainContainer(pod)?.name ?? null;
	const live = !!containerStatus(pod, termContainer ?? undefined)?.state?.running;
	// a pod with a sidecar: kubectl exec -c picks the container, each with its own filesystem
	const pick = $("termctr");
	const key = names.length > 1 ? `${names.join(",")}|${termContainer}` : "";
	if (pick.dataset.key !== key) {
		pick.dataset.key = key;
		pick.innerHTML = names.length > 1
			? names
					.map((n) => `<button class="chip ${n === termContainer ? "on" : ""}" type="button" data-act="exec-c|${esc(n)}" aria-pressed="${n === termContainer}" title="kubectl exec -c ${esc(n)}: run commands in the ${esc(n)} container">-c ${esc(n)}</button>`)
					.join("")
			: "";
	}
	$("termprompt").textContent = podName ? `${short(podName)}${names.length > 1 ? `/${termContainer ?? ""}` : ""} $` : "$";
	input.disabled = !live;
	input.placeholder = live
		? "type a command · cat, env, nslookup, printenv, rm, sh -c, test, touch"
		: podName
			? "container not running · wait for it to come back"
			: "pod not found";
	$("termquick").querySelectorAll<HTMLButtonElement>("button").forEach((b) => (b.disabled = !live));
}

/** Split a typed line the way a shell would, enough for quoted sh -c arguments. */
function splitWords(line: string): string[] {
	const out: string[] = [];
	let cur = "";
	let quote: string | null = null;
	let any = false;
	for (const ch of line) {
		if (quote) {
			if (ch === quote) quote = null;
			else cur += ch;
		} else if (ch === "'" || ch === '"') {
			quote = ch;
			any = true;
		} else if (/\s/.test(ch)) {
			if (cur || any) out.push(cur);
			cur = "";
			any = false;
		} else cur += ch;
	}
	if (cur || any) out.push(cur);
	return out;
}

async function runInTerminal(line: string): Promise<void> {
	const pod = termPod;
	const argv = splitWords(line.trim());
	if (!pod || argv.length === 0) return;
	const out = $("termout");
	const many = (sim.pods.get(pod)?.spec?.containers?.length ?? 0) > 1;
	out.insertAdjacentHTML("beforeend", `<span class="cmd">${many && termContainer ? `<span class="dim">[${esc(termContainer)}]</span> ` : ""}$ ${esc(line.trim())}</span>\n`);
	const container = termContainer ?? undefined;
	const res = await sim.exec(pod, argv, container);
	if (pod !== termPod) return;
	const raw = res.stdout + res.stderr;
	const body = esc(res.stdout) + (res.stderr ? `<span class="err">${esc(res.stderr)}</span>` : "");
	out.insertAdjacentHTML("beforeend", `${body}${raw && !raw.endsWith("\n") ? "\n" : ""}<span class="dim">exit ${res.exitCode}</span>\n`);
	if (argv[0] === "rm" && argv.includes("/tmp/healthy") && res.exitCode === 0) {
		out.insertAdjacentHTML(
			"beforeend",
			`<span class="note">the liveness probe runs cat /tmp/healthy every 2s · after 2 failures the kubelet restarts this container</span>\n`,
		);
	}
	if (argv[0] === "nslookup" && argv[1]) {
		const walk = sim.dnsLookups.find((l) => l.from === pod && l.name === argv[1]);
		if (walk) out.insertAdjacentHTML("beforeend", `<span class="note">${esc(walkText(walk))}</span>\n`);
	}
	out.scrollTop = out.scrollHeight;
}

/** A lookup's walk in one line: each name the resolver tried, and what CoreDNS said to it. */
function walkText(l: DnsLookup): string {
	const dots = [...l.name].filter((c) => c === ".").length;
	const why = l.tries.length > 1 && dots < 5 ? ` · "${l.name}" has ${dots} dot${dots === 1 ? "" : "s"}, fewer than ndots:5, so each search domain comes first` : "";
	return `the resolver tried ${l.tries.map((t) => `${t.name} ${t.address ? `→ ${t.address}` : t.rcode}`).join(" · ")}${why}`;
}

// ==========================================================================
// the board on the wall — kubectl, written up where everyone can see it
// ==========================================================================

/** Note what has been done since the last render; the last one in is the one being explained. */
function noteBuilt(): void {
	if (mode !== "build") return;
	for (const step of buildSteps) if (!built.has(step.id) && step.done(sim)) built.add(step.id);
}

const nextStep = (): BuildStep | undefined => buildSteps.find((x) => !built.has(x.id));
const lastBuilt = (): BuildStep | undefined => buildSteps.find((x) => x.id === [...built].pop());
const stepNo = (step: BuildStep): string => `${buildSteps.indexOf(step) + 1}/${buildSteps.length}`;

/** The build, in one line: on a phone this is how the room and the next step share a screen. */
function buildLineHtml(): string {
	const step = mode === "build" ? nextStep() : undefined;
	if (!step) return "";
	const blocked = step.blocked(sim);
	return `<div class="sbscen sbbuild"><b>${stepNo(step)}</b><span class="sbstep">add ${esc(step.title)}</span><button class="wblink" type="button" data-act="build|${step.id}" ${blocked ? "disabled" : ""}>${esc(blocked ?? "do it")}</button></div>`;
}

/** Building by hand: what the last step changed, what comes next and why, and the whole list. */
function guideHtml(): string {
	if (mode !== "build") return "";
	const next = nextStep();
	const last = lastBuilt();
	const list = buildSteps
		.map((x) => `<li class="${built.has(x.id) ? "done" : x === next ? "on" : ""}">${esc(x.title)}</li>`)
		.join("");
	// what the last step changed stops being news once the cluster is being taken apart
	const happened = last && (next || sim.isComplete())
		? `<div class="bghd">${esc(last.title)} <span class="dim">· what changed</span></div>
			<p class="bgtext">${esc(last.result(sim))}</p>
			<div class="${GLASS} disp wide">${esc(last.readout(sim)).replace(/\n/g, "<br>")}</div>`
		: "";
	const blocked = next?.blocked(sim);
	const now = next
		? `<div class="rbnow">
			<div class="rbnowhd">next: ${esc(next.title)} <span class="dim">· ${stepNo(next)}</span></div>
			<div class="rbblurb">${esc(next.why)}</div>
			<button class="bgdo" type="button" data-act="build|${next.id}" ${blocked ? "disabled" : ""}>${esc(blocked ?? next.cmd)}</button>
		</div>`
		: `<div class="rbnow">
			<div class="rbnowhd">the cluster is complete</div>
			<div class="rbblurb">Now take it apart. The parts below have a switch on their own unit. kube-proxy's stops it on every node.</div>
			<ul class="bgtry">${takeApart.map((t) => `<li>${esc(t)}</li>`).join("")}</ul>
		</div>`;
	return `
	<div class="wbsec">
		<div class="wbtitle">build the cluster</div>
		${happened}
		${now}
		<ol class="bglist">${list}</ol>
		${sim.isComplete() || !next ? "" : `<div class="wbrow"><button class="wblink" type="button" data-act="complete">add every missing part for me</button></div>`}
	</div>`;
}

// ==========================================================================
// folding the board: each section's title folds it. While a scenario plays,
// the sections it doesn't need fold on their own, so get pods comes into view.
// ==========================================================================

const FOLD_KEY = "k3d-folded";
const userFolded = new Set<string>(
	(() => {
		try {
			return JSON.parse(localStorage.getItem(FOLD_KEY) ?? "[]") as string[];
		} catch {
			return [];
		}
	})(),
);
/** Sections opened by hand during the current scenario: its auto-fold leaves them open. */
const openedThisRun = new Set<string>();
const AUTO_FOLD = ["manifests", "client"];

function isFolded(id: string): boolean {
	if (openedThisRun.has(id)) return false;
	return userFolded.has(id) || (!!scenarioRunning && AUTO_FOLD.includes(id));
}

function toggleFold(id: string): void {
	if (isFolded(id)) {
		userFolded.delete(id);
		if (scenarioRunning) openedThisRun.add(id);
	} else {
		userFolded.add(id);
		openedThisRun.delete(id);
	}
	try {
		localStorage.setItem(FOLD_KEY, JSON.stringify([...userFolded]));
	} catch {
		// private browsing: folds last for this visit only
	}
	scheduleRender();
}

/** A section's opening tag and its fold button, to start its title with. */
function foldable(id: string): { open: string; btn: string } {
	const f = isFolded(id);
	return {
		open: `<div class="wbsec ${f ? "folded" : ""}" data-sec="${id}">`,
		btn: `<button class="wbfold" type="button" data-act="fold|${id}" aria-expanded="${!f}" aria-label="${f ? "show" : "hide"} ${id}">${f ? "▸" : "▾"}</button>`,
	};
}

/**
 * The scenarios sheet: the first group starts a cluster, the rest are
 * scenarios grouped by what they show. A scenario needs a working cluster,
 * so before there is one it starts the demo first.
 */
function scenariosHtml(): string {
	const incomplete = booted && !sim.isComplete() && !scenarioRunning;
	const items = scenarioGroups
		.map((g) => {
			const list = g.start ? startItemsHtml()
				: g.scenarios
						.map((id) => scenarios.find((x) => x.id === id))
						.filter((sc): sc is Scenario => !!sc)
						.map(
							(sc) =>
								`<button class="scitem ${sc.id === scenarioRunning ? "active" : ""}" type="button" data-act="scenario|${sc.id}" ${incomplete ? "disabled" : ""}><b>${esc(sc.title)}</b><span>${esc(sc.blurb)}</span></button>`,
						)
						.join("");
			return `<section class="scgroup ${g.start ? "startgrp" : ""}"><h3>${esc(g.title)}</h3><p>${esc(g.intro)}</p><div class="sclist">${list}</div></section>`;
		})
		.join("");
	const note = incomplete
		? `<p class="scnote">These scenarios need every part of the cluster running. <button class="wblink" type="button" data-act="complete">start what is missing</button></p>`
		: "";
	const lede = `<p class="sclede">Each scenario makes something happen on the cluster in front of you, then says what to look at and which component did it. Stop one partway and its effects are undone. The first group starts a different cluster to play them on.</p>`;
	return `<h2>scenarios</h2>${lede}${note}<div class="scgroups">${items}</div>`;
}

/** The first group of the sheet: a cluster to start from. Choosing one replaces the cluster there is. */
function startItemsHtml(): string {
	const starts: Array<{ mode: StartMode; title: string; blurb: string; tag: string }> = [
		{ mode: "demo", title: "playground", blurb: "Two apps already running and taking requests. Change anything, break anything.", tag: "5 pods · 2 Services" },
		{ mode: "empty", title: "empty cluster", blurb: "Three Ready nodes and a full control plane, with nothing deployed. Apply the manifests yourself.", tag: "0 pods" },
		{ mode: "build", title: "build it by hand", blurb: "etcd, kube-apiserver, the controllers, a node and the rest, one at a time, and see what doesn't work until each part is there.", tag: "empty racks" },
	];
	return starts
		.map((st) => {
			const here = mode === st.mode;
			const tag = here ? "running now · start over" : `${st.tag} · replaces this cluster`;
			return `<button class="scitem start ${here ? "active" : ""}" type="button" data-act="begin|${st.mode}"><b>${st.title}</b><span>${st.blurb}</span><i>${tag}</i></button>`;
		})
		.join("");
}

/** Play a scenario on the cluster there is: on a phone, go and watch it happen. */
function playScenario(id: string): void {
	const sc = scenarios.find((x) => x.id === id);
	if (!sc) return;
	scenariosOpen = false;
	void runScenario(sc);
	if (narrow.matches) setView("room");
	render();
}

function deploymentHtml(): string {
	if (!sim.apiOk) return "";
	const dep = sim.deployments.get(selDeploy);
	const replicas = dep?.spec?.replicas ?? 0;
	const ro = sim.rolloutOf(selDeploy);
	const strategy = sim.strategyOf(selDeploy);
	// the web container's image is what set image changes; a sidecar keeps its own
	const image = selDeploy === "web" ? sim.webImage() : (dep?.spec?.template?.spec?.containers?.[0]?.image ?? "—");
	const sidecars = (dep?.spec?.template?.spec?.containers ?? []).filter((c) => c.name !== selDeploy);
	const roLine = !dep
		? `<span class="dim">Error from server (NotFound): deployments "${esc(selDeploy)}" not found</span>`
		: ro && !ro.done
			? `<span class="warnt">Waiting for rollout to finish:</span> ${ro.updated} of ${ro.desired} updated replicas, ${ro.available} available`
			: `<span class="okt">successfully rolled out</span> · ${ro?.available ?? 0}/${ro?.desired ?? 0} available`;
	const images =
		selDeploy === "web" && dep
			? `<div class="wbfield"><span class="wbk">image</span><span class="seg3">${WEB_VERSIONS.map(
					(v) =>
						`<button class="segb ${v === image ? "on" : ""} ${v.includes("rc") ? "risky" : ""}" type="button" data-act="setimg|${v}" ${v === image ? 'aria-pressed="true"' : ""} title="${v.includes("rc") ? "a broken release candidate: it exits on start" : `kubectl set image deployment/web web=${v}`}">${esc(v)}</button>`,
				).join("")}</span></div>${sidecars
					.map((c) => `<div class="wbfield"><span class="wbk">sidecar</span><span class="${GLASS} disp">${esc(c.name)} · ${esc(c.image ?? "")}</span></div>`)
					.join("")}`
			: dep
				? `<div class="wbfield"><span class="wbk">image</span><span class="${GLASS} disp">${esc(image)}</span></div>`
				: "";
	const f = foldable("deployment");
	return `
	${f.open}
		<div class="wbtitle">${f.btn}deployment/<span class="seg3 inline">
			<button class="segb ${selDeploy === "web" ? "on" : ""}" type="button" data-act="seldep|web">web</button>
			<button class="segb ${selDeploy === "api" ? "on" : ""}" type="button" data-act="seldep|api">api</button>
		</span></div>
		<div class="wbfield"><span class="wbk">replicas</span>
			<span class="wbstepper">
				<button class="wbstep" type="button" data-act="replicas|-1" aria-label="scale down" ${!dep || replicas <= 0 ? "disabled" : ""}>−</button>
				<b class="${GLASS} disp num">${replicas}</b>
				<button class="wbstep" type="button" data-act="replicas|1" aria-label="scale up" ${!dep || replicas >= 8 ? "disabled" : ""}>+</button>
			</span>
		</div>
		${images}
		${dep ? `<div class="wbfield"><span class="wbk">strategy</span><span class="seg3">
			<button class="segb ${strategy === "RollingUpdate" ? "on" : ""}" type="button" data-act="strategy|RollingUpdate" title="maxSurge 1, maxUnavailable 1">RollingUpdate</button>
			<button class="segb ${strategy === "Recreate" ? "on" : ""}" type="button" data-act="strategy|Recreate" title="delete every old pod before creating any new one">Recreate</button>
		</span></div>` : ""}
		<div class="${GLASS} disp wide">${roLine}</div>
		${dep ? `<div class="wbrow"><button class="wblink" type="button" data-act="roll">kubectl rollout restart</button></div>` : ""}
	</div>`;
}

function boardHtml(): string {
	const files = presets
		// the demo starts from whole apps; by hand, web also comes one object at a time
		.filter((p) => mode !== "demo" || !["web-deploy", "web-svc"].includes(p.id))
		.map((p) => {
			const m = MANIFEST[p.id] ?? { file: p.id, what: "" };
			const active = p.id === sim.activePreset;
			return `
			<button class="wborder ${active ? "active" : ""}" type="button" data-act="card|${p.id}" aria-pressed="${active}">
				<span class="wbmark">${active ? "●" : "○"}</span>${m.file} <span class="dim">${m.what}</span>
			</button>`;
		})
		.join("");
	const file = MANIFEST[sim.activePreset]?.file ?? "stack.yaml";

	const avg = sim.avgLatency();
	const segs = [0.1, 20, 40, 80, 120].map((threshold, i) => seg(avg > threshold, i >= 3 ? "a" : "g"));

	let screen: string;
	if (up("apiserver") && !up("etcd")) {
		screen = `<span class="dim">Error from server: etcdserver: request timed out</span>`;
	} else if (!up("apiserver")) {
		screen = `<span class="dim">The connection to the server was refused - did you specify the right host or port?</span>`;
	} else if (readout === "pods") {
		const rows = [...sim.pods.values()]
			.sort((a, b) => (a.metadata?.name ?? "").localeCompare(b.metadata?.name ?? ""))
			.slice(0, 24)
			.map((p) => {
				const st = sim.podUiState(p);
				const status = podStatus(p);
				const podName = p.metadata?.name ?? "";
				const cls = st === "crashloop" || st === "failed" ? "err" : !p.spec?.nodeName || st === "creating" ? "warnt" : st === "terminating" || st === "completed" ? "dim" : "";
				return `<tr class="${cls}" data-sel="${esc(podName)}"><td>${esc(podName)}</td><td>${podReadyCol(p)}</td><td>${esc(status)}</td><td>${sim.restartsOf(p)}</td><td>${esc(p.spec?.nodeName ?? "<none>")}</td></tr>`;
			})
			.join("");
		screen = rows
			? `<table class="podt"><thead><tr><th>NAME</th><th>READY</th><th>STATUS</th><th>RESTARTS</th><th>NODE</th></tr></thead><tbody>${rows}</tbody></table>${
					sim.pods.size > 24 ? `<div class="dim">… +${sim.pods.size - 24} more</div>` : ""
				}`
			: `<span class="dim">No resources found in default namespace.</span>`;
	} else if (readout === "rs") {
		// kubectl get rs -o wide, less AGE and SELECTOR: the old ReplicaSets a rollout leaves at 0 stay listed
		const rows = [...sim.replicaSets.values()]
			.sort((a, b) => (a.metadata?.name ?? "").localeCompare(b.metadata?.name ?? ""))
			.map((rs) => {
				const want = rs.spec?.replicas ?? 0;
				const cur = rs.status?.replicas ?? 0;
				const ready = rs.status?.readyReplicas ?? 0;
				const owner = rs.metadata?.ownerReferences?.find((o) => o.controller);
				const cls = want === 0 && cur === 0 ? "dim" : cur !== want || ready !== want ? "warnt" : "";
				return `<tr class="${cls}"><td>${esc(rs.metadata?.name ?? "")}</td><td>${want}</td><td>${cur}</td><td>${ready}</td><td>${esc((rs.spec?.template?.spec?.containers ?? []).map((c) => c.image).join(","))}</td><td>${owner ? esc(`${owner.kind}/${owner.name}`) : "<none>"}</td></tr>`;
			})
			.join("");
		screen = rows
			? `<table class="podt"><thead><tr><th>NAME</th><th>DESIRED</th><th>CURRENT</th><th>READY</th><th>IMAGES</th><th>OWNER</th></tr></thead><tbody>${rows}</tbody></table>`
			: `<span class="dim">No resources found in default namespace.</span>`;
	} else if (readout === "ing") {
		// kubectl get ingress, less AGE
		const rows = [...sim.ingresses.values()]
			.map((i) => `<tr class="${ingressServed(i) ? "" : "warnt"}" data-comp="ing:${esc(i.metadata?.name ?? "")}"><td>${esc(i.metadata?.name ?? "")}</td><td>${esc(i.spec?.ingressClassName ?? "<none>")}</td><td>${esc(hostsOf(i))}</td><td>${esc(addressOf(i))}</td><td>80</td></tr>`)
			.join("");
		screen = rows
			? `<table class="podt"><thead><tr><th>NAME</th><th>CLASS</th><th>HOSTS</th><th>ADDRESS</th><th>PORTS</th></tr></thead><tbody>${rows}</tbody></table>`
			: `<span class="dim">No resources found in default namespace.</span>`;
	} else {
		const evs = sim.events
			.slice(0, 30)
			.map(
				(e) =>
					`<li class="${e.type === "Warning" ? "warnev" : ""}"><span class="evr">${esc(e.reason)}</span><span class="evo">${esc(e.object ?? "")}</span><span class="evm">${esc(e.message)}</span></li>`,
			)
			.join("");
		screen = evs ? `<ul class="evs wide">${evs}</ul>` : `<span class="dim">No events found in default namespace.</span>`;
	}

	const np = nodePort();
	const fm = foldable("manifests");
	const fc = foldable("client");
	return `
	<div class="wallboard">
		<div class="wbhead">
			<span class="wbname">kubectl</span>
			<span class="wbsub">context webernetes · namespace default</span>
		</div>
		${guideHtml()}
		${!sim.apiOk ? "" : `${fm.open}
			<div class="wbtitle">${fm.btn}manifests <span class="dim">· kubectl apply -f</span></div>
			<div class="wblist">${files}</div>
			<div class="wbactions">
				<button class="wblink accent" type="button" data-act="apply">kubectl apply -f ${file}</button>
				<button class="wblink" type="button" data-act="delete-f">delete -f</button>
			</div>
		</div>`}
		${deploymentHtml()}
		${fc.open}
			<div class="wbtitle">${fc.btn}client <span class="dim">· requests to NodePort${np ? ` :${np}` : ""}</span></div>
			${sim.services.has("ingress-svc") ? `<div class="wbfield"><span class="wbk">calls</span><span class="seg3">
				<button class="segb ${sim.front === "nodeport" ? "on" : ""}" type="button" data-act="front|nodeport" aria-pressed="${sim.front === "nodeport"}" title="straight to web-svc's own NodePort">web-svc</button>
				<button class="segb ${sim.front === "ingress" ? "on" : ""}" type="button" data-act="front|ingress" aria-pressed="${sim.front === "ingress"}" title="http://${SHOP_HOST}, / and /api in turn, through the ingress controller">${SHOP_HOST}</button>
			</span></div>` : ""}
			<div class="wbfield"><span class="wbk">rate</span>
				<span class="wbstepper">
					<button class="wbstep" type="button" data-act="rps|-1" aria-label="fewer requests per second" ${sim.rps <= 0 ? "disabled" : ""}>−</button>
					<b class="${GLASS} disp num">${sim.rps}</b> req/s
					<button class="wbstep" type="button" data-act="rps|1" aria-label="more requests per second" ${sim.rps >= 20 ? "disabled" : ""}>+</button>
				</span>
				<button class="wblink accent" type="button" data-act="burst">burst ×25</button>
			</div>
			<div class="wbfield"><span class="wbk">latency</span><div class="hbar">${segs.join("")}</div><span class="${GLASS} disp">${avg.toFixed(0)}ms</span></div>
			<div class="wbfield"><span class="wbk">served</span><span class="${GLASS} disp">${sim.stats.ok} 2xx · <span class="${sim.stats.err > 0 ? "err" : "dim"}">${sim.stats.err} errors</span> · <span class="dim">${eastWest} pod→pod · last ${esc(lastHitPod === "—" ? "—" : short(lastHitPod))}</span></span></div>
		</div>
		<div class="wbscreen">
			<div class="wbtabs" role="tablist">
				<button class="wbtab ${readout === "pods" ? "on" : ""}" type="button" role="tab" aria-selected="${readout === "pods"}" data-act="readout|pods">get pods</button>
				<button class="wbtab ${readout === "rs" ? "on" : ""}" type="button" role="tab" aria-selected="${readout === "rs"}" data-act="readout|rs">get rs</button>
				${sim.ingresses.size > 0 || readout === "ing" ? `<button class="wbtab ${readout === "ing" ? "on" : ""}" type="button" role="tab" aria-selected="${readout === "ing"}" data-act="readout|ing">get ingress</button>` : ""}
				<button class="wbtab ${readout === "events" ? "on" : ""}" type="button" role="tab" aria-selected="${readout === "events"}" data-act="readout|events">get events</button>
			</div>
			<div class="${GLASS} biglcd wbtable">${screen}</div>
		</div>
	</div>`;
}

// ==========================================================================
// cabling — measured off the DOM, because a cable that misses its port is noise
//
// A cable that stays inside one rack is dressed out to that rack's vertical
// manager and back. A cable that leaves goes up to the overhead ladder, along
// its own tier (one per kind, so the bundles do not merge) and down the
// manager of the rack it is going to.
// ==========================================================================

type LeadKind = "net" | "fab" | "watch" | "pull" | "ext" | "svc" | "etcd" | "prog" | "vol";

interface Lead {
	key: string;
	from: string;
	to: string;
	kind: LeadKind;
	tray?: boolean;
}

const TIER: Record<LeadKind, number> = { fab: 0, watch: 1, pull: 2, ext: 3, net: 0, svc: 0, etcd: 0, prog: 2, vol: 3.5 };

function leads(): Lead[] {
	const out: Lead[] = [];
	const api = up("apiserver");
	if (api && up("etcd")) out.push({ key: "etcd", from: "etcd-p", to: "api-etcd", kind: "etcd" });
	// a stopped component has let go of its watch; what was never installed has no port to plug into
	if (api && up("scheduler")) out.push({ key: "watch:sch", from: "sch-p", to: "api-sch", kind: "watch" });
	if (api && up("controllers")) out.push({ key: "watch:cm", from: "cm-p", to: "api-cm", kind: "watch" });
	const ingress = sim.ingressNode();
	if (ingress && sim.services.has(sim.frontService)) {
		out.push({ key: "ext", from: "client-p", to: `np-${ingress}`, kind: "ext", tray: true });
	}
	nodeNames().forEach((nodeName, idx) => {
		const powered = sim.isPowered(nodeName);
		const slots = slotsFor(nodeName);
		for (let i = 0; i < POD_SLOTS; i++) {
			const name = slots[i];
			const pod = name ? sim.pods.get(name) : undefined;
			// a pod the kubelet refused, or one that is done, has no sandbox and so no veth
			if (!name || (pod && noSandbox(pod))) continue;
			out.push({ key: `net:${name}`, from: `nic-${nodeName}-${i}`, to: `tor-${nodeName}-${i}`, kind: "net" });
		}
		// a VolumeAttachment, whether or not the node still has power: nobody detaches a disk by unplugging the node
		for (const pv of attachedDisks(nodeName)) {
			const name = pv.metadata?.name ?? "";
			out.push({ key: `vol:${name}:${nodeName}`, from: "stor-p", to: `vol-${nodeName}`, kind: "vol", tray: true });
		}
		out.push({ key: `pull:${nodeName}`, from: "reg-p", to: `crt-${nodeName}`, kind: "pull", tray: true });
		if (powered) {
			out.push({ key: `fab:${nodeName}`, from: `up-${nodeName}`, to: `pn-${idx}`, kind: "fab", tray: true });
			if (api) out.push({ key: `watch:kl:${nodeName}`, from: `kl-mg-${nodeName}`, to: `api-kl-${idx}`, kind: "watch", tray: true });
			if (api && up("proxy")) out.push({ key: `watch:kp:${nodeName}`, from: `kp-mg-${nodeName}`, to: `api-kp-${idx}`, kind: "watch", tray: true });
			if (up("proxy")) out.push({ key: `prog:${nodeName}`, from: `kp-out-${nodeName}`, to: `rules-in-${nodeName}`, kind: "prog" });
			out.push({ key: `svc:${nodeName}`, from: `rules-out-${nodeName}`, to: `br-${nodeName}`, kind: "svc" });
		}
	});
	return out;
}

/** A polyline with rounded corners — a cable bent by hand, not a spline. */
function dressed(pts: Array<{ x: number; y: number }>, r = 9): string {
	const f = (n: number) => n.toFixed(1);
	let d = `M${f(pts[0].x)} ${f(pts[0].y)}`;
	for (let i = 1; i < pts.length - 1; i++) {
		const p = pts[i];
		const a = pts[i - 1];
		const b = pts[i + 1];
		const la = Math.hypot(p.x - a.x, p.y - a.y);
		const lb = Math.hypot(b.x - p.x, b.y - p.y);
		const ra = Math.min(r, la / 2, lb / 2);
		if (ra < 1) continue;
		const p1 = { x: p.x + ((a.x - p.x) / (la || 1)) * ra, y: p.y + ((a.y - p.y) / (la || 1)) * ra };
		const p2 = { x: p.x + ((b.x - p.x) / (lb || 1)) * ra, y: p.y + ((b.y - p.y) / (lb || 1)) * ra };
		d += ` L${f(p1.x)} ${f(p1.y)} Q${f(p.x)} ${f(p.y)} ${f(p2.x)} ${f(p2.y)}`;
	}
	const last = pts[pts.length - 1];
	return `${d} L${f(last.x)} ${f(last.y)}`;
}

// ==========================================================================
// the room, in projection: two rows of cabinets meeting in a corner
//
// The left row stands against the left wall and faces right: the control
// plane and the cluster network. The client and the registry are outside the
// cluster, so not in the room: their cables come in through the left wall at
// a plate each, above the tray. The back row stands against the back wall and faces
// the viewer: the nodes, with room to grow to the right. Neither row can hide
// the other, and both are seen face on, the way the cluster is read.
// ==========================================================================

type Row = "L" | "B";

interface Box {
	key: string;
	row: Row;
	front: HTMLElement;
	w: number;
	h: number;
	d: number;
	/** Where the cabinet starts along its row: z for the left row, x for the back row. */
	at: number;
	face: Face;
	/** Projected bounds on the stage. */
	rect: Rect;
	/** Local x of the vertical cable manager on the front: where cables go up to the tray. */
	mgrU: number;
}

interface RoomGeom {
	/** The plane the back row's fronts stand in. */
	zb: number;
	/** Height of the cable tray. */
	tray: number;
	/** Left row's first cabinet, and where the back row ends. */
	zStart: number;
	xEnd: number;
	/** Height of the top of the walls. */
	wallTop: number;
	/** Where the wall display spans along the back wall: no tray rods there. */
	dispX0: number;
	dispX1: number;
	/** What "fit" frames: every cabinet and the tray. */
	fit: Rect;
	sceneW: number;
	sceneH: number;
}

/**
 * A server cabinet's depth, to scale: about 1070mm on desktop. On touch/mobile
 * GPUs clamp decorative off-screen depth so the stage layer doesn't balloon to
 * 4240x2776 (~340 MB unclipped at 2.75x DPR).
 */
const RACK_D = COARSE ? 260 : 800;
/**
 * How much of that depth the camera frames: "fit" frames the fronts, the
 * tray and what hangs above them as if the cabinets were this deep, so the
 * room stays at reading size and the cabinets' backs run out of the frame.
 */
const FRAME_D = 128;
/**
 * Where the plates, the status monitor and the simulation card hang: just
 * behind the fronts, above the roofs, inside what the camera frames. They
 * used to hang on the walls; at real depth the walls are far out of frame.
 */
const HANG = FRAME_D + 34;
/** The kick plate under a cabinet's front, with its levelling feet. */
const PLINTH_H = 16;
/** Cabinets in a row are bolted into one suite: only a seam between them. */
const GAP = 6;
const AISLE = 300;
/** Space between the two rows where they meet in the corner. */
const CORNER = 32;
/** Cable lanes in the tray, measured out from the cabinet faces. */
const LANE0 = 16;
const LANE = 9;
const RAIL_IN = 7;
const RAIL_OUT = LANE0 + LANE * 3 + 12;
const WALL_H_OVER = 150;
const FLOOR_LIP = 16;

/**
 * The rack unit, as drawn: one U of height including the 2px between two
 * units (a 19" front is about eleven U wide, so ~32px at these rack widths).
 */
const U_PITCH = 32;
const U_GAP = 2;

/**
 * Bolt every unit into whole rack units, as real equipment is: each takes the
 * height its face needs rounded up to whole U, and every rack holds the same
 * number of U, its spare U shared out over its blanking panels (bottom ones
 * first). A rack never gets shorter in a session: the room keeps the most U
 * it has needed. Then the posts are marked: a number per U on the left post, counted
 * from the bottom. Reads all heights before writing any.
 */
/** The most U any rack has needed: racks never shrink, so a readout growing a line moves the room once at most. */
let rackUMax = 0;
/**
 * What each unit of a stack needs, in U, as measured. A cabinet whose markup
 * changes is replaced by patchRoom, so a stack element still here has not
 * changed: only new stacks are measured, which keeps a pod's change from
 * relaying out every rack in the room (the phone pays for every layout).
 */
let unitsU = new WeakMap<HTMLElement, number[]>();
/** Measure every unit again, from scratch: once the room's fonts are in, the fallback's sizes no longer hold. */
function remeasureUnits(): void {
	unitsU = new WeakMap();
	rackUMax = 0;
}
function snapToU(stacks: HTMLElement[]): void {
	const kids = stacks.map((st) => [...st.children] as HTMLElement[]);
	const fresh = stacks.map((st) => !unitsU.has(st));
	kids.forEach((ks, r) => fresh[r] && ks.forEach((k) => (k.style.height = "")));
	stacks.forEach((st, r) => {
		if (fresh[r]) unitsU.set(st, kids[r].map((k) => Math.max(1, Math.ceil((k.offsetHeight + U_GAP) / U_PITCH))));
	});
	const need = stacks.map((st) => [...unitsU.get(st)!]);
	const total = need.map((ns) => ns.reduce((a, b) => a + b, 0));
	rackUMax = Math.max(rackUMax, ...total);
	const rackU = rackUMax;
	stacks.forEach((st, r) => {
		const ns = need[r];
		const blanks = kids[r].map((k, i) => (k.querySelector(":scope > .srv.blank:not(.slot)") ? i : -1)).filter((i) => i >= 0);
		let spare = rackU - total[r];
		for (let j = blanks.length - 1; spare > 0 && blanks.length; j = j > 0 ? j - 1 : blanks.length - 1, spare--) ns[blanks[j]]++;
		kids[r].forEach((k, i) => {
			const h = `${ns[i] * U_PITCH - U_GAP}px`;
			if (k.style.height !== h) k.style.height = h;
		});
		const post = st.parentElement?.querySelector<HTMLElement>(":scope > .rkpost.l");
		if (post) {
			const marks = Array.from({ length: rackU }, (_, i) => `<i>${rackU - i}</i>`).join("");
			if (post.dataset.u !== String(rackU)) {
				post.innerHTML = marks;
				post.dataset.u = String(rackU);
			}
		}
	});
}

const NORMAL: Record<Row, V3> = { L: v3(1, 0, 0), B: v3(0, 0, -1) };

/** The faces of one cabinet. */
function cabinetFaces(row: Row, at: number, w: number, h: number, d: number, zb: number) {
	if (row === "B")
		return {
			front: { o: v3(at, h, zb), u: v3(1, 0, 0), v: v3(0, -1, 0) },
			side: { o: v3(at + w, h, zb), u: v3(0, 0, 1), v: v3(0, -1, 0) },
			top: { o: v3(at, h, zb + d), u: v3(1, 0, 0), v: v3(0, 0, -1) },
			foot: [v3(at, 0, zb), v3(at + w, 0, zb), v3(at + w, 0, zb + d), v3(at, 0, zb + d)],
		};
	return {
		front: { o: v3(0, h, at), u: v3(0, 0, 1), v: v3(0, -1, 0) },
		side: { o: v3(-d, h, at), u: v3(1, 0, 0), v: v3(0, -1, 0) },
		top: { o: v3(-d, h, at), u: v3(0, 0, 1), v: v3(1, 0, 0) },
		foot: [v3(-d, 0, at), v3(0, 0, at), v3(0, 0, at + w), v3(-d, 0, at + w)],
	};
}

/** An element's centre in the coordinates of the face it sits on, transform-free. */
function localPos(el: HTMLElement, front: HTMLElement): Pt | null {
	if (!el.offsetParent) return null;
	let x = el.offsetWidth / 2;
	let y = el.offsetHeight / 2;
	let n: HTMLElement | null = el;
	while (n && n !== front) {
		x += n.offsetLeft;
		y += n.offsetTop;
		n = n.offsetParent as HTMLElement | null;
	}
	return n === front ? { x, y } : null;
}

/** The floor plan: an L of raised floor under the two rows and their aisles. */
function floorPlan(g: RoomGeom): { wallX: number; wallZ: number; zFront: number; xIn: number; zIn: number; xFar: number } {
	return {
		// the raised floor runs back under the whole of every cabinet. Only the scene is cut at
		// what the camera frames (see layoutRoom): the floor paints past it, as the cabinets do
		wallX: -RACK_D - 34,
		wallZ: g.zb + RACK_D + 34,
		zFront: g.zStart - 70,
		xIn: AISLE,
		zIn: g.zb - AISLE,
		xFar: g.xEnd + 80,
	};
}

function layoutRoom(): void {
	const stage = document.getElementById("isoStage");
	const dc = document.getElementById("dcrow");
	if (!stage || !dc || dc.offsetParent === null) return;
	const found: Array<{ key: string; row: Row; el: HTMLElement; d: number }> = [];
	const take = (sel: string, row: Row, d: number) =>
		dc.querySelectorAll<HTMLElement>(sel).forEach((el) => found.push({ key: el.dataset.box!, row, el, d }));
	take(".rack.cprack, .rack.netrack", "L", RACK_D);
	take(".rack[data-node], .rack.spare", "B", RACK_D);

	// every cabinet in the room is the same height, as real ones are, and holds the same number of U
	const frontOf = (el: HTMLElement) => el.querySelector<HTMLElement>(".rkfront")!;
	let rackH = 0;
	// measured from scratch every time: a height left from the last layout would only grow
	for (const f of found) frontOf(f.el).style.height = "";
	snapToU(found.map((f) => f.el.querySelector<HTMLElement>(".rkstack")).filter((st): st is HTMLElement => !!st));
	for (const f of found) rackH = Math.max(rackH, frontOf(f.el).offsetHeight);
	// and the plinth the cabinet stands on
	rackH += PLINTH_H;
	for (const f of found) frontOf(f.el).style.height = `${rackH}px`;

	// along the rows
	let z = 0;
	let x = CORNER;
	const placed = found.map((f) => {
		const w = frontOf(f.el).offsetWidth;
		let at: number;
		if (f.row === "L") {
			at = z;
			z += w + GAP;
		} else {
			at = x;
			x += w + GAP;
		}
		return { ...f, w, h: rackH, at };
	});
	const zb = z - GAP + CORNER;
	const tray = rackH + 74;

	// Outside the cluster: the client and the container registry are not in
	// this room. Their cables come in through the left wall, above the tray,
	// at a plate each that says what is on the other end.
	const plates = [...dc.querySelectorAll<HTMLElement>(".wallplate[data-box]")].map((el) => {
		const front = el.querySelector<HTMLElement>(".wpfront")!;
		return { el, front, key: el.dataset.box!, w: front.offsetWidth, h: front.offsetHeight };
	});
	// just clear of the cabinet roofs: seen from here, that is still above the tray
	const PLATE_Y = rackH + 14;
	// the tall one nearest the viewer, where the wall is lowest on screen
	let pz = 40;
	const plateFaces = plates.map((pl) => {
		const face: Face = { o: v3(-HANG, PLATE_Y + pl.h, pz), u: v3(0, 0, 1), v: v3(0, -1, 0) };
		pz += pl.w + 30;
		return face;
	});
	const plateTop = Math.max(0, ...plates.map((pl) => PLATE_Y + pl.h));

	// the display hangs on the back wall over the far nodes, where the room
	// slopes away and the wall above the roofs is empty
	const dispEl = document.getElementById("wallDispFace");
	const dispW = dispEl?.offsetWidth ?? 0;
	const dispH = dispEl?.offsetHeight ?? 0;
	// the room's control panel hangs to its left, level with its middle
	const ctlEl = document.getElementById("wallCtlFace");
	const ctlW = ctlEl?.offsetWidth ?? 0;
	const ctlH = ctlEl?.offsetHeight ?? 0;
	const CTL_GAP = 56;
	const xBack = Math.max(x - GAP, CORNER + 400);
	// with few racks the wall is short: the display moves right, never over the panel
	const dispX = Math.max(CORNER + 40 + (ctlW ? ctlW + CTL_GAP : 20), xBack - 24 - dispW);
	const dispY = rackH + 30 + dispH;
	const ctlX = dispX - CTL_GAP - ctlW;
	const ctlY = dispY - (dispH - ctlH) / 2;
	const g: RoomGeom = {
		zb,
		tray,
		zStart: 0,
		// the back wall runs at least as far as the display that hangs on it
		xEnd: Math.max(xBack, dispX + dispW + 24),
		wallTop: Math.max(tray + WALL_H_OVER, plateTop + 30, dispY + 40),
		dispX0: Math.min(dispX, ctlX) - 30,
		dispX1: dispX + dispW + 30,
		fit: { x0: 0, y0: 0, x1: 0, y1: 0 },
		sceneW: 0,
		sceneH: 0,
	};
	room = g;

	// what the camera frames, and what the stage has to hold
	const fp = floorPlan(g);
	const hangZ = g.zb + HANG;
	const dispFace: Face | null = dispEl ? { o: v3(dispX, dispY, hangZ), u: v3(1, 0, 0), v: v3(0, -1, 0) } : null;
	const dispCorners = dispFace ? [onFace(dispFace, 0, 0), onFace(dispFace, dispW, 0), onFace(dispFace, 0, dispH), onFace(dispFace, dispW, dispH)] : [];
	const ctlFace: Face | null = ctlEl ? { o: v3(ctlX, ctlY, hangZ), u: v3(1, 0, 0), v: v3(0, -1, 0) } : null;
	const ctlCorners = ctlFace ? [onFace(ctlFace, 0, 0), onFace(ctlFace, ctlW, 0), onFace(ctlFace, 0, ctlH), onFace(ctlFace, ctlW, ctlH)] : [];
	const plateCorners = plates.flatMap((pl, k) => [onFace(plateFaces[k], 0, 0), onFace(plateFaces[k], pl.w, 0), onFace(plateFaces[k], 0, pl.h), onFace(plateFaces[k], pl.w, pl.h)]);
	const trayPts = [v3(RAIL_OUT, g.tray + 8, g.zStart), v3(RAIL_OUT, g.tray, g.zb), v3(g.xEnd + 20, g.tray, g.zb - RAIL_OUT)];
	setOrigin(0, 0);
	// the cabinets as deep as the camera frames them: for "fit", and for the scene
	const framed: V3[] = [];
	for (const p of placed) {
		for (const c of cabinetFaces(p.row, p.at, p.w, p.h, Math.min(p.d, FRAME_D), zb).foot) framed.push(c, v3(c.x, p.h, c.z));
	}
	// The stage, the floor and the cable layer are each as big as the scene, and at a cabinet's
	// real depth a scene holding all of it is ~1.7x the area: on a Retina screen that outgrows the
	// GPU's tile budget, and the day/night crossfade shows the tiles it dropped as dark holes.
	// So the scene is the room as the camera frames it (cabinets FRAME_D deep, walls just behind
	// them); the floor and the cabinets run on past its edge.
	const raw = rectOf([...framed, ...trayPts, ...plateCorners, ...dispCorners, ...ctlCorners].map(P));
	const wallTop = g.wallTop;
	const sceneRaw = union(
		raw,
		rectOf(
			[
				v3(-HANG, wallTop, fp.zFront),
				v3(-HANG, wallTop, hangZ),
				v3(fp.xFar, wallTop, hangZ),
				v3(fp.xFar, -FLOOR_LIP, fp.zIn),
				v3(fp.xIn, -FLOOR_LIP, fp.zFront),
				v3(-HANG, -FLOOR_LIP, fp.zFront),
			].map(P),
		),
	);
	const pad = 60;
	setOrigin(-sceneRaw.x0 + pad, -sceneRaw.y0 + pad);
	g.sceneW = Math.ceil(sceneRaw.x1 - sceneRaw.x0 + pad * 2);
	g.sceneH = Math.ceil(sceneRaw.y1 - sceneRaw.y0 + pad * 2);
	g.fit = rectOf([...framed, ...trayPts, ...plateCorners, ...dispCorners, ...ctlCorners].map(P));
	stage.style.width = `${g.sceneW}px`;
	stage.style.height = `${g.sceneH}px`;

	// lay every face of every cabinet onto the room
	boxes.clear();
	const order = [...placed].sort((a, b) => (a.row !== b.row ? (a.row === "L" ? -1 : 1) : a.row === "L" ? b.at - a.at : a.at - b.at));
	for (const p of placed) {
		const fc = cabinetFaces(p.row, p.at, p.w, p.h, p.d, zb);
		const front = frontOf(p.el);
		const side = p.el.querySelector<HTMLElement>(".rkside, .dmside");
		const top = p.el.querySelector<HTMLElement>(".rktop, .dmtop");
		front.style.transform = faceMatrix(fc.front);
		if (side) {
			// a side panel bolted against the next cabinet in its suite is never seen: at real depth
			// each is a big layer to the phone's GPU, so only the two at the ends of the rows are drawn
			const end = p.row === "L" ? p.at === Math.min(...placed.filter((q) => q.row === "L").map((q) => q.at)) : p.at === Math.max(...placed.filter((q) => q.row === "B").map((q) => q.at));
			side.style.display = end ? "" : "none";
			side.style.width = `${p.d}px`;
			side.style.height = `${p.h}px`;
			side.style.transform = faceMatrix(fc.side);
		}
		if (top) {
			top.style.width = `${p.w}px`;
			top.style.height = `${p.d}px`;
			top.style.transform = faceMatrix(fc.top);
		}
		p.el.dataset.row = p.row;
		p.el.style.zIndex = String(10 + order.indexOf(p));
		const mgr = p.el.querySelector<HTMLElement>(".rkmgr");
		const mgrPos = mgr ? localPos(mgr, front) : null;
		const box: Box = {
			key: p.key,
			row: p.row,
			front,
			w: p.w,
			h: p.h,
			d: p.d,
			at: p.at,
			face: fc.front,
			rect: rectOf(fc.foot.flatMap((c) => [P(c), P(v3(c.x, p.h, c.z))])),
			mgrU: mgrPos ? mgrPos.x : p.w - 14,
		};
		boxes.set(p.key, box);
	}
	ctlPanel = ctlEl && ctlFace ? { face: ctlFace, w: ctlW, h: ctlH } : null;
	if (ctlEl && ctlFace) ctlEl.style.transform = faceMatrix(ctlFace);
	if (dispEl && dispFace) {
		dispEl.style.transform = faceMatrix(dispFace);
		boxes.set("status", {
			key: "status",
			row: "B",
			front: dispEl,
			w: dispW,
			h: dispH,
			d: 0,
			at: dispX,
			face: dispFace,
			// looking at the status takes in the room's switches beside it
			rect: rectOf([...dispCorners, ...ctlCorners].map(P)),
			mgrU: 0,
		});
	}
	plates.forEach((pl, k) => {
		const face = plateFaces[k];
		pl.el.dataset.row = "L";
		// above the cabinets: the plates hang over the roofs, which at real depth run under them
		pl.el.style.zIndex = "1000";
		pl.front.style.transform = faceMatrix(face);
		boxes.set(pl.key, {
			key: pl.key,
			row: "L",
			front: pl.front,
			w: pl.w,
			h: pl.h,
			d: 0,
			at: face.o.z,
			face,
			rect: rectOf([onFace(face, 0, 0), onFace(face, pl.w, 0), onFace(face, 0, pl.h), onFace(face, pl.w, pl.h)].map(P)),
			mgrU: 0,
		});
	});
	drawFloor(g, placed.map((p) => cabinetFaces(p.row, p.at, p.w, p.h, p.d, zb).foot), placed);
}

/** The raised floor, the two walls the rows stand against, and the line around the cluster. */
function drawFloor(g: RoomGeom, feet: V3[][], racks: Array<{ row: Row; at: number; w: number }>): void {
	const svg = document.getElementById("isoFloor") as unknown as SVGSVGElement | null;
	if (!svg) return;
	const fp = floorPlan(g);
	const f = (n: number) => n.toFixed(1);
	const poly = (pts: V3[]) => pts.map(P).map((p) => `${f(p.x)},${f(p.y)}`).join(" ");
	const fl = (x: number, z: number, y = 0) => v3(x, y, z);
	const L = [fl(fp.wallX, fp.zFront), fl(fp.xIn, fp.zFront), fl(fp.xIn, fp.zIn), fl(fp.xFar, fp.zIn), fl(fp.xFar, fp.wallZ), fl(fp.wallX, fp.wallZ)];
	// the edges of the raised floor that face the viewer
	const lip = (a: V3, b: V3) => poly([a, b, fl(b.x, b.z, -FLOOR_LIP), fl(a.x, a.z, -FLOOR_LIP)]);
	const edges = [
		[L[0], L[1], "fz"],
		[L[1], L[2], "fx"],
		[L[2], L[3], "fz"],
		[L[3], L[4], "fx"],
	] as const;

	// floor tiles: 600 mm, as raised floor is
	const T = 60;
	const grid: string[] = [];
	for (let x = Math.ceil(fp.wallX / T) * T; x <= fp.xFar; x += T) grid.push(`M${poly([fl(x, fp.zFront), fl(x, fp.wallZ)]).replace(" ", " L")}`);
	for (let z = Math.ceil(fp.zFront / T) * T; z <= fp.wallZ; z += T) grid.push(`M${poly([fl(fp.wallX, z), fl(fp.xFar, z)]).replace(" ", " L")}`);


	// the cluster: everything but the client and the registry
	const i = 22;
	const zc = fp.zFront + i;
	const cl = [fl(fp.wallX + i, zc), fl(fp.xIn - i, zc), fl(fp.xIn - i, fp.zIn + i), fl(fp.xFar - i, fp.zIn + i), fl(fp.xFar - i, fp.wallZ - i), fl(fp.wallX + i, fp.wallZ - i)];

	// writing on the floor lies in the floor
	const label = (text: string, cls: string, x: number, z: number) => {
		const m = faceMatrix({ o: v3(x, 0, z), u: v3(1, 0, 0), v: v3(0, 0, -1) });
		return `<text class="iso-floor-label ${cls}" transform="${m}">${text}</text>`;
	};
	const shadows = feet
		.map((ft) => {
			// soft edges from stacked rings, not a blur filter: a filter this size
			// is very slow to paint on a phone
			const c = ft.reduce((a, p) => ({ x: a.x + p.x / 4, z: a.z + p.z / 4 }), { x: 0, z: 0 });
			return [16, 10, 4]
				.map((grow) => {
					const out = ft.map((p) => fl(p.x + Math.sign(p.x - c.x) * grow, p.z + Math.sign(p.z - c.z) * grow));
					return `<polygon class="iso-shadow" points="${poly(out)}"/>`;
				})
				.join("");
		})
		.join("");

	// Laid flat on a plane: a floor or wall face, drawn in its own coordinates
	const onPlane = (face: Face, body: string) => `<g transform="${faceMatrix(face)}">${body}</g>`;
	const floorFace: Face = { o: v3(0, 0, 0), u: v3(1, 0, 0), v: v3(0, 0, -1) };
	const r = (x: number, y: number, w: number, h: number, cls: string, extra = "") =>
		`<rect class="${cls}" x="${f(x)}" y="${f(y)}" width="${f(w)}" height="${f(h)}"${extra}/>`;

	// the cold aisle: a row of perforated tiles in front of every cabinet, where the chilled air comes up
	// where the rows meet, the corner belongs to row B's strip and row A's stops short of it
	const cornered = racks.some((k) => k.row === "B" && k.at < T);
	const perf = racks
		.map((k) => {
			if (k.row === "B") {
				const x = k.at < T ? 0 : k.at;
				return r(x, -g.zb, k.at + k.w - x, T, "iso-perf");
			}
			const z = Math.min(k.at + k.w, cornered ? g.zb - T : Infinity);
			return z > k.at ? r(0, -z, T, z - k.at, "iso-perf") : "";
		})
		.join("");


	const html = `
		<defs>
			<pattern id="isoPerfHoles" width="7.5" height="7.5" patternUnits="userSpaceOnUse"><circle class="iso-perf-hole" cx="3.75" cy="3.75" r="1.9"/></pattern>
			<clipPath id="isoFloorClip"><polygon points="${poly(L)}"/></clipPath>
		</defs>
		${edges.map(([a, b, c]) => `<polygon class="iso-lip ${c}" points="${lip(a, b)}"/>`).join("")}
		<polygon class="iso-slab" points="${poly(L)}"/>
		${onPlane(floorFace, perf)}
		<path class="iso-grid" clip-path="url(#isoFloorClip)" d="${grid.join(" ")}"/>
		<g class="iso-shadows">${shadows}</g>
		<polygon class="iso-cluster-zone" points="${poly(cl)}"/>
		${label("cluster", "accent", 26, zc + 26)}`;
	// the floor is big and blurred: repainting it is the most expensive thing
	// on the page, so it is only touched when the room itself changes shape
	const key = `${g.sceneW}x${g.sceneH}|${html}`;
	if (key === lastFloor) return;
	lastFloor = key;
	svg.setAttribute("width", String(g.sceneW));
	svg.setAttribute("height", String(g.sceneH));
	svg.setAttribute("viewBox", `0 0 ${g.sceneW} ${g.sceneH}`);
	svg.innerHTML = html;
}

/** Where a cable plugs in: which cabinet, and where on its front. */
function portOf(id: string): { box: Box; lu: number; lv: number } | null {
	const el = document.getElementById(id);
	const key = el?.closest<HTMLElement>("[data-box]")?.dataset.box;
	const box = key ? boxes.get(key) : undefined;
	if (!el || !box) return null;
	const p = localPos(el, box.front);
	return p ? { box, lu: p.x, lv: p.y } : null;
}

/**
 * A cable dressed the way a real one is: along the face to the cabinet's
 * vertical manager, up it and out of the top, into its lane of the overhead
 * tray, along the tray (round the corner if it changes rows), and down the
 * other cabinet's manager the same way.
 */
function trayRoute(a: { box: Box; lu: number; lv: number }, b: { box: Box; lu: number; lv: number }, lane: number, jit: number): V3[] {
	const g = room!;
	const leg = (p: { box: Box; lu: number; lv: number }): V3[] => {
		const f = p.box.face;
		const mu = p.box.mgrU + jit;
		const top = onFace(f, mu, p.box.h - g.tray);
		return [onFace(f, p.lu, p.lv), onFace(f, mu, p.lv), top, { ...top, x: top.x + NORMAL[p.box.row].x * lane, z: top.z + NORMAL[p.box.row].z * lane }];
	};
	// a cable from outside comes through the wall: straight out, down into its lane
	const out =
		a.box.d === 0
			? [onFace(a.box.face, a.lu, a.lv), v3(lane, onFace(a.box.face, a.lu, a.lv).y, onFace(a.box.face, a.lu, a.lv).z), v3(lane, g.tray, onFace(a.box.face, a.lu, a.lv).z)]
			: leg(a);
	if (a.box.row !== b.box.row || a.box.d === 0) out.push(v3(lane, g.tray, g.zb - lane));
	return [...out, ...leg(b).reverse()];
}

/** A short lead on one cabinet's front, through its manager. */
function faceRoute(a: { box: Box; lu: number; lv: number }, b: { box: Box; lu: number; lv: number }, jit: number): V3[] {
	const f = a.box.face;
	const mu = a.box.mgrU + jit;
	return [onFace(f, a.lu, a.lv), onFace(f, mu, a.lv), onFace(f, mu, b.lv), onFace(f, b.lu, b.lv)];
}

/** The tray itself: a ladder hung above both rows, turning the corner. */
function trayHtml(g: RoomGeom): string {
	const T = g.tray;
	const xEnd = g.xEnd + 24;
	const z0 = g.zStart + 12;
	const f = (n: number) => n.toFixed(1);
	const line = (a: V3, b: V3, cls: string) => {
		const p = P(a);
		const q = P(b);
		return `<line class="${cls}" x1="${f(p.x)}" y1="${f(p.y)}" x2="${f(q.x)}" y2="${f(q.y)}"/>`;
	};
	const rail = (r: number, y: number) => [line(v3(r, y, z0), v3(r, y, g.zb - r), "iso-rail"), line(v3(r, y, g.zb - r), v3(xEnd, y, g.zb - r), "iso-rail")].join("");
	const parts: string[] = [];
	for (let z = z0; z <= g.zb - RAIL_OUT; z += 30) parts.push(line(v3(RAIL_IN, T, z), v3(RAIL_OUT, T, z), "iso-rung"));
	for (let x = RAIL_OUT; x <= xEnd; x += 30) parts.push(line(v3(x, T, g.zb - RAIL_IN), v3(x, T, g.zb - RAIL_OUT), "iso-rung"));
	// threaded rods up to the ceiling
	const rods: string[] = [];
	for (let z = z0 + 40; z < g.zb - 200; z += 420) for (const r of [RAIL_IN, RAIL_OUT]) rods.push(line(v3(r, T, z), v3(r, g.wallTop, z), "iso-rod"));
	for (let x = 200; x < xEnd; x += 420) if (x < g.dispX0 || x > g.dispX1) for (const r of [RAIL_IN, RAIL_OUT]) rods.push(line(v3(x, T, g.zb - r), v3(x, g.wallTop, g.zb - r), "iso-rod"));
	return `<g class="iso-tray">${rods.join("")}${parts.join("")}${rail(RAIL_IN, T)}${rail(RAIL_OUT, T)}${rail(RAIL_IN, T - 5)}${rail(RAIL_OUT, T - 5)}</g>`;
}

function drawCables(): void {
	const svg = document.getElementById("rowcab") as unknown as SVGSVGElement | null;
	const g = room;
	if (!svg || !g) return;
	// re-setting even an equal size repaints a layer the size of the room
	for (const layer of [svg, document.getElementById("rowpulse")]) {
		if (layer?.getAttribute("width") !== String(g.sceneW)) layer?.setAttribute("width", String(g.sceneW));
		if (layer?.getAttribute("height") !== String(g.sceneH)) layer?.setAttribute("height", String(g.sceneH));
	}
	const frag: string[] = [trayHtml(g)];
	const seen = new Map<string, number>();
	const lighting = litSet();
	const nextGeom = new Map<string, CableGeom>();
	for (const l of leads()) {
		const a = portOf(l.from);
		const b = portOf(l.to);
		if (!a || !b) continue;
		const tier = TIER[l.kind];
		// cables of one kind share a lane; each takes its own place in it
		const n = seen.get(l.kind) ?? 0;
		seen.set(l.kind, n + 1);
		let pts3: V3[];
		if (l.tray) pts3 = trayRoute(a, b, LANE0 + tier * LANE + (n % 4) * 1.6, (tier - 1.5) * 4.5);
		else if (a.box === b.box) pts3 = faceRoute(a, b, (tier - 1.5) * 4.5);
		else pts3 = [onFace(a.box.face, a.lu, a.lv), onFace(b.box.face, b.lu, b.lv)];
		const proj = pts3.map(P);
		const cum: number[] = [0];
		let total = 0;
		for (let i = 1; i < proj.length; i++) {
			total += Math.hypot(proj[i].x - proj[i - 1].x, proj[i].y - proj[i - 1].y);
			cum.push(total);
		}
		nextGeom.set(l.key, { pts: proj, cum, total });
		const d = dressed(proj, 7);
		const lit = lighting.has(l.key);
		frag.push(`<path class="lead ${l.kind} ${lit ? "lit" : ""}" data-lead="${l.key}" d="${d}"/>`);
	}
	cableGeomByKey.clear();
	for (const [k, v] of nextGeom) cableGeomByKey.set(k, v);
	svg.classList.toggle("focus", inspecting());
	svg.classList.toggle("solo", inspecting() && depHover !== null);
	const html = frag.join("");
	const key = `${g.sceneW}x${g.sceneH}|${html}`;
	lastWiring = wiringKey();
	if (key === lastCables) return;
	lastCables = key;
	svg.innerHTML = html;
}

/** Everything the cables depend on besides where the ports are. Reads no layout. */
function wiringKey(): string {
	return `${leads().map((l) => `${l.key}:${l.from}:${l.to}`).join()}|${[...litSet()].join()}|${inspecting()}|${depHover ?? ""}`;
}

/** Lay the room out, keep it framed if the person has not moved the camera, and cable it. */
function relayout(measure = true): void {
	if (measure || !room) {
		const before = room ? `${room.sceneW}x${room.sceneH}` : "";
		layoutRoom();
		updateZoomLimits();
		if (camera && room && camera.auto && `${room.sceneW}x${room.sceneH}` !== before) autoFrame(false);
		drawCables();
		return;
	}
	// no cabinet changed, so no port moved: measure again only if the cables themselves differ
	if (wiringKey() !== lastWiring) drawCables();
}

/**
 * What the camera shows when nobody has moved it: the whole room on a desk,
 * one cabinet at reading size on a phone (the whole room there is a thumbnail).
 */
function autoFrame(animate = true): void {
	if (!camera || !room) return;
	if (!narrow.matches) {
		fitRoom(animate);
		return;
	}
	const key = (mode === "build" ? lastBuilt()?.where : undefined) ?? nodeNames()[0] ?? "cp";
	focusRack(boxes.has(key) || key === "out" ? key : "cp", animate);
	camera.auto = true;
}

/** The zoom a pod is read at: the closest the camera goes. */
const POD_ZOOM = 1.15;

/**
 * Zoom limits: never further out than the whole room fits the uncovered
 * view, never further in than a pod at reading size.
 */
function updateZoomLimits(): void {
	if (!camera || !room) return;
	const { w, h } = camera.area();
	const pad = 18;
	const fit = Math.min(1, (w - pad * 2) / (room.fit.x1 - room.fit.x0), (h - pad * 2) / (room.fit.y1 - room.fit.y0));
	camera.minZoom = Math.max(0.05, Math.min(fit, POD_ZOOM));
	camera.maxZoom = POD_ZOOM;
}

function fitRoom(animate = true): void {
	if (!camera || !room) return;
	camera.auto = true;
	camera.frame(room.fit, { pad: 18, max: 1, animate });
}

/** The cables lit for what is inspected: all its wiring lines, or the one pointed at. */
function litSet(): Set<string> {
	const wires = selPod ? podWires(selPod) : selComp ? compWires(selComp) : [];
	const pick = depHover ? wires.filter((w) => w.id === depHover) : wires.filter((w) => !w.quiet);
	return new Set(pick.flatMap((w) => w.keys));
}

// ==========================================================================
// requests — followed through every component they actually pass through
// ==========================================================================

const reduceMotion = window.matchMedia("(prefers-reduced-motion: reduce)").matches;

/**
 * All active request pulses driven by ONE shared requestAnimationFrame loop,
 * interpolating along pre-projected polyline points in JS (zero getPointAtLength /
 * zero forced synchronous layouts).
 */
interface ActivePulse {
	dot: SVGCircleElement;
	key: string;
	reverse: boolean;
	t0: number;
	dur: number;
}
const activePulses: ActivePulse[] = [];
let pulseRaf = 0;

function sampleCable(g: CableGeom, frac: number): Pt {
	if (g.pts.length === 0) return { x: 0, y: 0 };
	if (g.total <= 0 || g.pts.length === 1) return g.pts[0];
	const dist = Math.max(0, Math.min(1, frac)) * g.total;
	let lo = 0;
	let hi = g.cum.length - 1;
	while (lo + 1 < hi) {
		const mid = (lo + hi) >> 1;
		if (g.cum[mid] <= dist) lo = mid;
		else hi = mid;
	}
	const segLen = g.cum[lo + 1] - g.cum[lo];
	const u = segLen > 0 ? (dist - g.cum[lo]) / segLen : 0;
	const a = g.pts[lo];
	const b = g.pts[lo + 1];
	return { x: a.x + (b.x - a.x) * u, y: a.y + (b.y - a.y) * u };
}

function tickPulses(now: number): void {
	pulseRaf = 0;
	for (let i = activePulses.length - 1; i >= 0; i--) {
		const ap = activePulses[i];
		const g = cableGeomByKey.get(ap.key);
		const t = Math.min(1, (now - ap.t0) / ap.dur);
		if (!g || !ap.dot.isConnected || t >= 1) {
			ap.dot.remove();
			activePulses.splice(i, 1);
			continue;
		}
		const p = sampleCable(g, ap.reverse ? 1 - t : t);
		ap.dot.setAttribute("cx", p.x.toFixed(1));
		ap.dot.setAttribute("cy", p.y.toFixed(1));
	}
	if (activePulses.length > 0) pulseRaf = requestAnimationFrame(tickPulses);
}

function spawnPulse(key: string, reverse: boolean, delayMs: number, color: string, dur = 150): void {
	if (reduceMotion || !pulsesEnabled) return;
	if (!cableGeomByKey.has(key)) return;
	window.setTimeout(() => {
		const layer = document.getElementById("rowpulse");
		const g = cableGeomByKey.get(key);
		if (!layer || !g) return;
		const dot = document.createElementNS("http://www.w3.org/2000/svg", "circle");
		// a dot stays a few screen pixels across however far out the camera is
		dot.setAttribute("r", String(Math.min(8, 3 / Math.min(1, camera?.zoom ?? 1)).toFixed(1)));
		dot.setAttribute("fill", color);
		dot.setAttribute("class", "pulsedot");
		const p0 = sampleCable(g, reverse ? 1 : 0);
		dot.setAttribute("cx", p0.x.toFixed(1));
		dot.setAttribute("cy", p0.y.toFixed(1));
		layer.appendChild(dot);
		activePulses.push({ dot, key, reverse, t0: performance.now(), dur });
		if (!pulseRaf) pulseRaf = requestAnimationFrame(tickPulses);
	}, delayMs);
}

function pulseChain(hops: Array<[string, boolean]>, startMs: number, color: string, hop = 150): number {
	let t = startMs;
	for (const [key, reverse] of hops) {
		spawnPulse(key, reverse, t, color, hop);
		t += hop;
	}
	return t;
}

function flash(id: string, ms = 220): void {
	// each flash repaints a whole cabinet face, so a phone shows them only with the requests
	if ((COARSE && !pulsesEnabled) || Date.now() < (camera?.busyUntil ?? 0)) return;
	const el = document.getElementById(id);
	if (!el) return;
	el.classList.add("hot");
	window.setTimeout(() => el.classList.remove("hot"), ms);
}

/** From the client: white. One pod calling another: amber. */
const NORTH_SOUTH = "#ffffff";
const EAST_WEST = "#ffd79a";

function onPulse(info: PulseInfo): void {
	if (!info.podName) return;
	if (followTimer) warm(slotOf(info.podName)?.node, 0.15);
	const hops = info.internal ? eastWestHops(info) : northSouthHops(info);
	if (hops.length === 0) return;
	const colour = info.internal ? EAST_WEST : NORTH_SOUTH;
	const end = pulseChain(hops, 0, colour);
	flash(`vip-${info.podName}`);
	const back: Array<[string, boolean]> = hops.map(([k, rev]) => [k, !rev] as [string, boolean]).reverse();
	pulseChain(back, end + 40, info.ok ? colour : "#ffb3a0");
}

/**
 * From the client: onto the NodePort on eth0, through the iptables rules into cni0,
 * across the pod network if the chosen endpoint is on another node, and into
 * the pod that answered.
 */
function northSouthHops(info: PulseInfo): Array<[string, boolean]> {
	lastHitPod = info.podName!;
	const node = info.nodeName ?? sim.ingressNode();
	const podNode = slotOf(info.podName!)?.node;
	if (!node) return [];
	flash(`rules-lamp-${node}`, 260);
	const hops: Array<[string, boolean]> = [
		["ext", false],
		[`svc:${node}`, false],
	];
	if (podNode && podNode !== node) {
		hops.push([`fab:${node}`, false]);
		hops.push([`fab:${podNode}`, true]);
	}
	hops.push([`net:${info.podName}`, true]);
	return hops;
}

/**
 * Pod to pod through a Service. It never leaves the cluster: out of the calling
 * pod into its node's cni0, across the pod network only if the endpoint is on
 * another node. Two pods on the same node never leave the bridge. An ingress
 * controller calls the pod's IP itself, along the same cables.
 */
function eastWestHops(info: PulseInfo): Array<[string, boolean]> {
	eastWest++;
	const from = info.fromPodName!;
	const fromNode = slotOf(from)?.node;
	const toNode = slotOf(info.podName!)?.node;
	if (!fromNode || !toNode) return [];
	// the rule that picked the endpoint is in the calling pod's node's kernel; an ingress controller picks its own
	if (info.serviceName) flash(`rules-lamp-${fromNode}`, 260);
	const hops: Array<[string, boolean]> = [[`net:${from}`, false]];
	if (fromNode !== toNode) {
		hops.push([`fab:${fromNode}`, false]);
		hops.push([`fab:${toNode}`, true]);
	}
	hops.push([`net:${info.podName}`, true]);
	return hops;
}

/** containerd pulling an image from the registry. */
function pulsePulls(): void {
	const nodes = new Set(pullingPods().map((p) => p.spec?.nodeName).filter((n): n is string => !!n));
	for (const node of nodes) pulseChain([[`pull:${node}`, false]], 0, "#7089a0", 420);
}

// ==========================================================================
// the jump strip — the row is far wider than any screen, a phone most of all
// ==========================================================================

function jumpTargets(): Array<{ key: string; label: string }> {
	return [
		{ key: "cp", label: "control plane" },
		{ key: "net", label: "cluster network" },
		...nodeNames().map((n) => ({ key: n, label: n })),
		...(sim.nextNode() ? [{ key: "spare", label: `+ ${sim.nextNode()}` }] : []),
		{ key: "status", label: "status" },
		{ key: "out", label: "client · registry" },
		...(hasStorage() ? [{ key: "storage", label: "storage" }] : []),
	];
}

/**
 * Stage bounds of a jump target's front: what a jump frames, and so what the
 * strip lights. Its depth and roof are left out, or a tall corner rack's middle
 * sits behind its neighbour's.
 */
function jumpRect(key: string): Rect | null {
	const keys = key === "out" ? ["client", "registry"] : [key];
	const fronts: Array<{ face: Face; w: number; h: number }> = keys.map((k) => boxes.get(k)).filter((b): b is Box => !!b);
	if (key === "status" && ctlPanel) fronts.push(ctlPanel);
	if (fronts.length === 0) return null;
	return rectOf(fronts.flatMap((b) => [onFace(b.face, 0, 0), onFace(b.face, b.w, 0), onFace(b.face, 0, b.h), onFace(b.face, b.w, b.h)].map(P)));
}

function jumpHtml(): string {
	// only where the camera is: a node's state is on its rack, not here
	const overviewBtn = `<button class="jb jb-overview ${jumpActive === WHOLE ? "on" : ""}" type="button" data-act="cam|fit" data-jump="${WHOLE}" title="the whole room (F)">whole room</button>`;
	return (
		overviewBtn +
		jumpTargets()
			.map((t) => `<button class="jb ${t.key === jumpActive ? "on" : ""}" type="button" data-act="jump|${esc(t.key)}" data-jump="${esc(t.key)}">${esc(t.label)}</button>`)
			.join("")
	);
}

function scrollToRack(key: string): void {
	if (!camera) return;
	camera.auto = false;
	camera.userAt = Date.now();
	focusRack(key, true);
}

/**
 * Look at one cabinet at reading size: framed by the width of its front, never
 * further out than ~90% (below that its 11px print is under 10px on screen).
 * A cabinet taller than the view shows its header first; drag down for the rest.
 */
function focusRack(key: string, animate: boolean): void {
	const r = jumpRect(key);
	if (!camera || !r) return;
	const { w: vw, h: vh } = camera.area();
	const pad = 20;
	// the wall display is read from further back: its print is twice a cabinet's
	const z = Math.max(key === "status" ? 0.45 : 0.9, Math.min(POD_ZOOM, (vw - pad * 2) / (r.x1 - r.x0), (vh - pad * 2) / (r.y1 - r.y0)));
	const x = vw / 2 - ((r.x0 + r.x1) / 2) * z;
	const fits = (r.y1 - r.y0) * z <= vh - pad * 2;
	const y = fits ? vh / 2 - ((r.y0 + r.y1) / 2) * z : pad - r.y0 * z;
	camera.animateTo(x, y, z, animate ? 420 : 0);
}

/**
 * Bring what is inspected (a pod, a unit, a plate) into the part of the room
 * the inspector leaves uncovered: left of it on a desk, above it on a phone.
 * Its cabinet's front at reading size, the thing itself in the middle.
 */
const podSelector = (podName: string): string => `#dcrow [data-sel="${CSS.escape(podName)}"]`;

function frameSel(selector: string, animate = true): void {
	const el = document.querySelector<HTMLElement>(selector);
	const key = el?.closest<HTMLElement>("[data-box]")?.dataset.box;
	const box = key ? boxes.get(key) : undefined;
	const at = el && box ? localPos(el, box.front) : null;
	if (!camera || !box || !at) return;
	const { w: aw, h: ah } = camera.area();
	const f = box.face;
	const front = rectOf([onFace(f, 0, 0), onFace(f, box.w, 0), onFace(f, 0, box.h), onFace(f, box.w, box.h)].map(P));
	const z = Math.max(0.75, Math.min(POD_ZOOM, (aw - 40) / (front.x1 - front.x0)));
	const row = P(onFace(f, at.x, at.y));
	camera.auto = false;
	camera.userAt = Date.now();
	camera.animateTo(aw / 2 - ((front.x0 + front.x1) / 2) * z, ah / 2 - row.y * z, z, animate ? 420 : 0);
}

/** Point at one "how it is wired" line: light its cables only, without re-rendering the inspector. */
function setDepHover(next: string | null): void {
	if (next === depHover) return;
	depHover = next;
	document.querySelectorAll<HTMLElement>("#cart [data-dep]").forEach((el) => el.classList.toggle("hi", el.dataset.dep === next));
	drawCables();
}

/** Light the cabinet nearest the middle of the view, without re-rendering the room. */
/** The jump strip's key for the whole room: no rack or display has it. */
const WHOLE = "*whole";

function updateJumpActive(): void {
	if (!camera) return;
	// a camera on its way somewhere counts as there already: the pill answers the tap, not the arrival
	const at = camera.goal ?? camera;
	const c = camera.centre(at);
	let best = "";
	let bestD = Infinity;
	// the room framed by the camera, or most of it in view, is the whole room, wherever the middle falls
	const v = camera.visible(at);
	const f = room?.fit;
	if (camera.auto) {
		best = WHOLE;
		bestD = -1;
	} else if (f) {
		const ix = Math.max(0, Math.min(v.x1, f.x1) - Math.max(v.x0, f.x0));
		const iy = Math.max(0, Math.min(v.y1, f.y1) - Math.max(v.y0, f.y0));
		if ((ix * iy) / ((f.x1 - f.x0) * (f.y1 - f.y0)) > 0.85) bestD = -1;
		if (bestD < 0) best = WHOLE;
	}
	// what is inspected, while it is in sight, says where you are: a tall rack's middle can be
	// further off than a small neighbour's even when its name plate is in the middle of the view
	const picked = bestD < 0 ? null : document.querySelector<HTMLElement>(".srv.sel, .tor.sel, .rkhead.sel, .wpfront.sel");
	if (picked) {
		const vr = document.getElementById("isoViewport")?.getBoundingClientRect();
		const r = picked.getBoundingClientRect();
		// from the screen as it is now to the stage, which does not move
		const sx = (px: number) => (px - (vr?.left ?? 0) - camera!.x) / camera!.zoom;
		const sy = (py: number) => (py - (vr?.top ?? 0) - camera!.y) / camera!.zoom;
		const inSight = vr && sx(r.right) > v.x0 && sx(r.left) < v.x1 && sy(r.bottom) > v.y0 && sy(r.top) < v.y1;
		const key = picked.closest<HTMLElement>("[data-jump-key]")?.dataset.jumpKey ?? picked.closest<HTMLElement>("[data-node]")?.dataset.node ?? (picked.closest('[data-box="storage"]') ? "storage" : picked.closest(".wallplate") ? "out" : "");
		if (inSight && key) {
			best = key;
			bestD = -1;
		}
	}
	for (const t of bestD < 0 ? [] : jumpTargets()) {
		const r = jumpRect(t.key);
		if (!r) continue;
		// how far the middle of the view is from the front (0 inside it), then from its middle:
		// a front taller than the view is framed by its top, far from its own middle
		const out = Math.hypot(Math.max(r.x0 - c.x, 0, c.x - r.x1), Math.max(r.y0 - c.y, 0, c.y - r.y1));
		const d = out * 1e6 + Math.hypot((r.x0 + r.x1) / 2 - c.x, (r.y0 + r.y1) / 2 - c.y);
		if (d < bestD) {
			bestD = d;
			best = t.key;
		}
	}
	if (best === jumpActive) return;
	jumpActive = best;
	document.querySelectorAll<HTMLElement>(".jb").forEach((b) => b.classList.toggle("on", b.dataset.jump === best));
	// on a narrow screen the strip scrolls: keep the current pill in sight, without moving the page
	const on = document.querySelector<HTMLElement>(".jb.on");
	const strip = on?.parentElement;
	if (on && strip && strip.scrollWidth > strip.clientWidth) {
		const left = on.offsetLeft - strip.offsetLeft;
		if (left < strip.scrollLeft || left + on.offsetWidth > strip.scrollLeft + strip.clientWidth) {
			strip.scrollTo({ left: Math.max(0, left - (strip.clientWidth - on.offsetWidth) / 2), behavior: reduceMotion ? "auto" : "smooth" });
		}
	}
}

const narrow = window.matchMedia("(max-width: 900px)");

function setView(next: "room" | "board"): void {
	view = next;
	document.body.dataset.view = next;
	document.querySelectorAll<HTMLElement>(".mobtab").forEach((b) => {
		b.setAttribute("aria-pressed", String(b.dataset.act === `view|${next}`));
	});
	// the room was display:none while hidden, so every cable has to be measured again
	if (next === "room")
		requestAnimationFrame(() => {
			relayout();
			const last = mode === "build" ? lastBuilt() : undefined;
			if (last) scrollToRack(last.where);
			updateJumpActive();
		});
}

// ==========================================================================
// render loop
// ==========================================================================

function render(): void {
	noteBuilt();
	noteChanges();
	setHtml($("wall"), boardHtml());
	if (scenariosOpen) setHtml($("scenarios"), scenariosHtml());
	setHtml($("wallDispFace"), wallDisplayHtml());
	setHtml($("wallCtlFace"), wallControlsHtml());
	setHtml($("roomChip"), roomChipHtml());
	const roomChanged = patchRoom([
		outsideHtml(),
		controlPlaneHtml(),
		clusterNetworkHtml(),
		...nodeNames().map((n) => nodeRackHtml(n)),
		spareRackHtml(),
	]);
	fillLive();
	$("dcrow").classList.toggle("frozen", sim.frozen);
	const jh = jumpHtml();
	if (jh !== lastJumpHtml) {
		$("jump").innerHTML = jh;
		lastJumpHtml = jh;
	}
	if (inspecting()) {
		$("cart").innerHTML = inspectorHtml();
		// a shell is a pod's; a component has none here
		$("term").hidden = !selPod;
		if (selPod) syncTerminal();
	}
	syncModals();
	requestAnimationFrame(() => relayout(roomChanged));
}

/**
 * etcd's revision moves a few times a second even when nothing else does (leases,
 * node status). It is left blank in the cabinet's markup and written here, so a
 * tick changes one text node instead of rebuilding the cabinet and laying the room
 * out again. The markup carries its digit count: a longer number is laid out anew.
 */
function fillLive(): void {
	const el = document.querySelector<HTMLElement>('#dcrow [data-live="etcd-rev"]');
	if (!el) return;
	const text = `revision ${sim.etcdRev}`;
	if (!el.firstChild) el.textContent = text;
	else if (el.firstChild.nodeValue !== text) el.firstChild.nodeValue = text;
}

/** Replace an element's markup only if it is different: an equal rewrite still repaints. */
const htmlOf = new WeakMap<Element, string>();
function setHtml(el: HTMLElement, html: string): void {
	if (htmlOf.get(el) === html) return;
	htmlOf.set(el, html);
	el.innerHTML = html;
}

/**
 * Put each cabinet in the room, replacing only those whose markup changed.
 * Most renders change one readout in one cabinet, or nothing; rebuilding all
 * of them every time is what made the room slow on phones. True if any changed.
 */
let roomChunks: string[] = [];
function patchRoom(next: string[]): boolean {
	const host = $("dcrow");
	const chunks = next.filter((c) => c.trim() !== "");
	if (chunks.length !== roomChunks.length || host.children.length !== roomChunks.length) {
		host.innerHTML = chunks.join("");
		roomChunks = chunks;
		return true;
	}
	let changed = false;
	for (let i = 0; i < chunks.length; i++) {
		if (chunks[i] === roomChunks[i]) continue;
		const t = document.createElement("template");
		t.innerHTML = chunks[i];
		if (t.content.childElementCount !== 1) {
			host.innerHTML = chunks.join("");
			roomChunks = chunks;
			return true;
		}
		host.children[i].replaceWith(t.content.firstElementChild!);
		changed = true;
	}
	roomChunks = chunks;
	return changed;
}

/** About opens on launch until it has been put away once; "?" brings it back any time. */
const ABOUT_KEY = "k3d-about";
let aboutAtLaunch = false;

function aboutSeen(): boolean {
	try {
		return localStorage.getItem(ABOUT_KEY) === "seen";
	} catch {
		return false;
	}
}

function syncModals(): void {
	// however the launch's about was put away (close, Escape, a way in, "?"), that was once
	if (aboutAtLaunch && !helpOpen) {
		aboutAtLaunch = false;
		try {
			localStorage.setItem(ABOUT_KEY, "seen");
		} catch {
			// private mode: it opens again next time, which is harmless
		}
	}
	const podOpen = inspecting();
	$("cartModal").hidden = !podOpen;
	$("helpModal").hidden = !helpOpen;
	for (const t of ["about", "read"] as const) {
		$(`helppane-${t}`).hidden = helpTab !== t;
		$(`helptab-${t}`).setAttribute("aria-selected", String(helpTab === t));
	}
	$("scenariosModal").hidden = !scenariosOpen;
	// the inspector is docked beside the room, not over it: no backdrop
	$("modalBackdrop").hidden = !(helpOpen || scenariosOpen);
	$("isoViewport").classList.toggle("docked", podOpen);
	// every framing (whole room, a cabinet, a scenario following a node) keeps clear of it
	if (camera) {
		const panel = $("cartModal");
		const was = camera.inset;
		camera.inset = !podOpen
			? { right: 0, bottom: 0 }
			: narrow.matches
				? { right: 0, bottom: panel.offsetHeight }
				: // the panel, and the same inset again on its far side (both are --edge in the CSS)
					{ right: panel.offsetWidth + 2 * (parseFloat(getComputedStyle(panel).right) || 0), bottom: 0 };
		// measuring the view lays the page out: only when what covers it changed (relayout does the rest)
		if (was.right !== camera.inset.right || was.bottom !== camera.inset.bottom) updateZoomLimits();
	}
	if (!podOpen) termPod = null;
	$("helpbtn").setAttribute("aria-expanded", String(helpOpen));
	$("scenariosbtn").setAttribute("aria-expanded", String(scenariosOpen));
	scenariosBtnLabel();
}

/**
 * The header's scenarios button says what is playing: the one place that
 * answers "what's running?" wherever the camera is. Back to "scenarios" once
 * the takeaway is dismissed.
 */
let lastBtnLabel = "";
function scenariosBtnLabel(): void {
	const ran = scenarios.find((x) => x.id === scenarioRunning);
	const ended = !ran ? scenarios.find((x) => x.id === scenarioDone) : undefined;
	// building by hand is a scenario too: it plays until the cluster is complete, then stays done
	// while it is taken apart, until another scenario plays
	const next = mode === "build" && !ran && !ended ? nextStep() : undefined;
	const building = mode === "build" && !ran && !ended && booted;
	const sc: { title: string } | undefined = ran ?? ended ?? (building ? { title: "build it by hand" } : undefined);
	const playing = !!ran || (building && !!next);
	const step = building && next ? `<span class="scstep">${stepNo(next)}</span>` : "";
	// with nothing playing, the heading names the cluster: the playground and an empty
	// cluster are where scenarios play, not scenarios themselves
	const base = mode === "demo" ? "playground" : mode === "empty" ? "empty cluster" : undefined;
	const html = !sc
		? base
			? `<span class="sctitle">${base}</span>`
			: "scenarios"
		: `<i class="scdot ${playing ? "run" : "done"}" aria-hidden="true">${playing ? "" : "✓"}</i><span class="sctitle">${esc(sc.title)}</span>${step}<span class="scword">scenarios</span>`;
	if (html === lastBtnLabel) return;
	lastBtnLabel = html;
	const btn = $("scenariosbtn");
	$("scenariosCap").innerHTML = html;
	btn.classList.toggle("playing", !!sc);
	// on a phone the wordmark steps aside so the title has the room
	document.querySelector(".apphead")?.classList.toggle("scnamed", !!sc);
	if (sc) {
		const what = playing ? `playing: ${sc.title}` : `done: ${sc.title}`;
		btn.title = `${what} · open scenarios`;
		btn.setAttribute("aria-label", `scenarios, ${what}`);
	} else if (base) {
		btn.title = `the ${base} · open scenarios`;
		btn.setAttribute("aria-label", `${base}: open scenarios`);
	} else {
		btn.removeAttribute("title");
		btn.removeAttribute("aria-label");
	}
}

function scheduleRender(): void {
	if (renderQueued) return;
	renderQueued = true;
	const wait = Math.max(0, 90 - (Date.now() - lastRender));
	const go = () => {
		// wait out a press, but not a finger that never lifts
		// and a camera that is still moving: a repaint mid-pan stalls a phone
		if (Date.now() - pressedAt < 600 || Date.now() < (camera?.busyUntil ?? 0)) {
			window.setTimeout(go, 40);
			return;
		}
		renderQueued = false;
		lastRender = Date.now();
		render();
	};
	window.setTimeout(go, wait);
}

// ==========================================================================
// scenarios — each is a list of steps calling the same Sim methods the board's
// own controls call; nothing here is a scenario-only API
// ==========================================================================

function scenarioSleep(ms: number): Promise<void> {
	return new Promise((resolve) => {
		const t = window.setTimeout(resolve, ms);
		scenarioCancelSleep = () => {
			window.clearTimeout(t);
			resolve();
		};
	});
}

/** The cleanup of the scenario last stopped: the next one waits for it, or it would undo what that one makes. */
let restoring: Promise<unknown> = Promise.resolve();

function stopScenario(): void {
	scenarioToken++;
	scenarioCancelSleep?.();
	scenarioCancelSleep = null;
	const interrupted = scenarios.find((x) => x.id === scenarioRunning);
	scenarioRunning = null;
	scenarioStepLabel = "";
	scenarioStepWatch = "";
	scenarioStepOutput = "";
	scenarioLook = undefined;
	scenarioPod = undefined;
	if (interrupted) syncRoute();
	stopFollow(false);
	scheduleRender();
	// an interruption must not leave its half-finished effects (a stopped node,
	// a broken image) as hidden state for whatever the user does next
	if (interrupted?.restore) {
		restoring = Promise.resolve()
			.then(() => interrupted.restore!(sim))
			.catch(() => undefined);
	}
}

async function runScenario(scenario: Scenario): Promise<void> {
	if (scenarioRunning) stopScenario();
	dismissScenarioDone();
	openedThisRun.clear();
	tipStep("done");
	const token = ++scenarioToken;
	scenarioRunning = scenario.id;
	syncRoute(scenario);
	if (scenario.readout) readout = scenario.readout;
	scheduleRender();
	await restoring;
	if (token !== scenarioToken) return;
	startFollow();
	for (const [i, step] of scenario.steps.entries()) {
		if (token !== scenarioToken) return;
		scenarioStepIdx = i;
		scenarioStepLabel = step.label;
		scenarioStepWatch = step.watch ?? "";
		scenarioStepOutput = "";
		scenarioLook = step.look;
		// another pod to look at is another place to go, even from room to room
		if (step.pod !== scenarioPod) followKey = "";
		scenarioPod = step.pod;
		scheduleRender();
		try {
			const result = await step.run(sim);
			if (step.output && token === scenarioToken) {
				scenarioStepOutput = (result as { stdout?: string } | undefined)?.stdout?.trim() ?? "";
				scheduleRender();
			}
		} catch {
			// a step reaching into state that has already moved on is fine to skip
		}
		if (token !== scenarioToken) return;
		await scenarioSleep(step.holdMs);
	}
	if (token !== scenarioToken) return;
	scenarioRunning = null;
	scenarioStepLabel = "";
	scenarioStepWatch = "";
	scenarioStepOutput = "";
	scenarioLook = undefined;
	scenarioPod = undefined;
	syncRoute();
	stopFollow(true);
	// the takeaway stays a while, long enough to read twice
	scenarioDone = scenario.id;
	scenarioDoneTimer = window.setTimeout(dismissScenarioDone, 20000);
	scheduleRender();
}

// ==========================================================================
// following the action: while a scenario plays, the camera goes to the node
// where the most is happening, until the person moves the camera themselves
// ==========================================================================

/** How much has happened on each node lately; it cools with a 3s half-life. */
const heat = new Map<string, number>();
let heatAt = 0;
let podSigs = new Map<string, string>();
let nodeSigs = new Map<string, string>();
let followTimer = 0;
let followStarted = 0;
let followKey = "";
let followSince = 0;

const warm = (node: string | undefined, amount: number) => {
	if (node) heat.set(node, (heat.get(node) ?? 0) + amount);
};

// every container's restarts, so a sidecar restarting on its own is seen too
const podSig = (p: V1Pod) =>
	`${p.spec?.nodeName ?? ""}|${podStatus(p)}|${podReadyCol(p)}|${(p.status?.containerStatuses ?? []).map((c) => `${c.name}:${c.restartCount ?? 0}`).join(",")}`;
const nodeSig = (n: string) => `${sim.isPowered(n)}|${nodeReady(n)}|${sim.isCordoned(n)}`;

function snapshotSigs(): void {
	podSigs = new Map([...sim.pods.values()].map((p) => [p.metadata?.name ?? "", podSig(p)]));
	nodeSigs = new Map(nodeNames().map((n) => [n, nodeSig(n)]));
}

function startFollow(): void {
	window.clearInterval(followTimer);
	heat.clear();
	heatAt = performance.now();
	followStarted = Date.now();
	followKey = "";
	followSince = 0;
	snapshotSigs();
	followTimer = window.setInterval(followTick, 400);
}

/** Stop following; back to the whole room if the camera is still the scenario's. */
function stopFollow(overview: boolean): void {
	if (!followTimer) return;
	window.clearInterval(followTimer);
	followTimer = 0;
	const ours = !!camera && camera.userAt < followStarted;
	if (overview && ours && followKey) autoFrame(true);
	followKey = "";
}

function followTick(): void {
	if (!scenarioRunning || !camera) return stopFollow(false);
	const now = performance.now();
	const cool = Math.pow(0.5, (now - heatAt) / 3000);
	heatAt = now;
	for (const [n, v] of heat) heat.set(n, v * cool);

	// what changed since the last look: a pod's phase, readiness, restarts or node; a node's state
	const before = podSigs;
	const beforeNodes = nodeSigs;
	snapshotSigs();
	for (const [name, sig] of podSigs) {
		const was = before.get(name);
		if (was !== sig) warm(sig.split("|")[0] || was?.split("|")[0], was === undefined ? 2 : 1.5);
	}
	for (const [name, was] of before) if (!podSigs.has(name)) warm(was.split("|")[0], 1.5);
	for (const [n, sig] of nodeSigs) if (beforeNodes.get(n) !== sig) warm(n, 4);
	for (const p of pullingPods()) warm(p.spec?.nodeName, 0.25);

	// the person has the camera: keep score, but leave the view alone
	if (camera.userAt >= followStarted || view !== "room") return;
	if (scenarioLook) {
		// a plate the step brings into the room is there to look at only once it has been drawn
		if (followKey === scenarioLook || (scenarioLook !== "room" && !boxes.has(scenarioLook))) return;
		followKey = scenarioLook;
		followSince = now;
		lookAt(scenarioLook);
		return;
	}
	let best = "";
	let hot = 0;
	for (const n of nodeNames()) {
		const v = heat.get(n) ?? 0;
		if (v > hot) {
			hot = v;
			best = n;
		}
	}
	if (!best || hot < 1.5 || best === followKey || !boxes.has(best)) return;
	// stay a moment on each node, and move only for clearly more
	if (followKey && (now - followSince < 2600 || hot < (heat.get(followKey) ?? 0) * 1.4)) return;
	followKey = best;
	followSince = now;
	frameNode(best);
}

/** The whole room; on a phone, where that is a thumbnail, the pod that has the step's disk. */
function lookAt(key: "storage" | "net" | "room"): void {
	if (!camera) return;
	if (key !== "room") {
		camera.auto = false;
		focusRack(key, true);
		return;
	}
	if (!narrow.matches) return fitRoom(true);
	const pod = scenarioPod ? (typeof scenarioPod === "string" ? scenarioPod : scenarioPod(sim)) : [...sim.pods.values()].find((p) => sim.claimVolumesOf(p).some((v) => v.network && v.attached))?.metadata?.name;
	if (!pod || !document.querySelector(podSelector(pod))) {
		// not on a node yet: look again on the next tick
		followKey = "";
		return;
	}
	// the scenario's move, not the person's: the camera stays the scenario's
	const userAt = camera.userAt;
	frameSel(podSelector(pod));
	camera.userAt = userAt;
}

/** A whole node front in view: its pods are what changes, not its small print. */
function frameNode(key: string): void {
	const b = boxes.get(key);
	if (!b || !camera) return;
	if (narrow.matches) focusRack(key, true);
	else {
		const pts = [onFace(b.face, 0, 0), onFace(b.face, b.w, 0), onFace(b.face, 0, b.h), onFace(b.face, b.w, b.h)].map(P);
		camera.frame(rectOf(pts), { pad: 22, max: POD_ZOOM });
	}
	camera.auto = false;
}

/** Controls fire and forget, but a failure should be findable. */
function attempt(work: unknown): void {
	void Promise.resolve(work).catch((err: unknown) => console.error(err));
}

function handleAction(act: string): void {
	const [verb, a, b] = act.split("|");
	switch (verb) {
		case "freeze": sim.toggleFreeze(); break;
		case "card": sim.selectPreset(a); break;
		case "apply": attempt(sim.applyPreset(sim.activePreset)); break;
		case "delete-f": attempt(sim.deletePreset(sim.activePreset)); break;
		case "seldep": selDeploy = a; scheduleRender(); break;
		case "roll": attempt(sim.rolloutRestart(selDeploy)); break;
		case "setimg": if (a !== sim.webImage()) attempt(sim.setWebImage(a)); break;
		case "strategy": if (a !== sim.strategyOf(selDeploy)) attempt(sim.setStrategy(selDeploy, a as "RollingUpdate" | "Recreate")); break;
		case "readout": readout = a as Readout; scheduleRender(); break;
		case "scenario": playScenario(a); break;
		case "scenario-stop": stopScenario(); break;
		case "scenarios":
			scenariosOpen = true;
			helpOpen = false;
			render();
			break;
		case "help":
			helpTab = a === "read" ? "read" : "about";
			render();
			break;
		case "scenario-dismiss": dismissScenarioDone(); break;
		case "fold": toggleFold(a); break;
		case "tip": tipStep(a); break;
		case "view": setView(a === "board" ? "board" : "room"); break;
		case "jump": scrollToRack(a); break;
		case "exec-run": void runInTerminal(act.slice("exec-run|".length)); break;
		case "exec-c": termContainer = a; syncTerminal(); break;
		case "component": {
			const id = a as ComponentId;
			attempt(sim.stateOf(id) === "off" ? sim.start(id) : sim.stop(id));
			break;
		}
		case "install": attempt(sim.start(a as ComponentId)); break;
		case "join": attempt(sim.joinNode()); break;
		case "complete": attempt(sim.complete()); break;
		case "build": {
			const step = buildSteps.find((x) => x.id === a);
			if (!step) break;
			attempt(Promise.resolve(step.run(sim)).then(() => window.setTimeout(() => scrollToRack(step.where), 200)));
			break;
		}
		case "begin": startOver(a as StartMode); break;
		case "cordon": attempt(sim.setCordon(a, !sim.isCordoned(a))); break;
		case "drain":
			if (sim.isDraining(a)) {
				sim.stopDrain(a);
				break;
			}
			// kubectl drain's evictions are the person's, not a controller's
			for (const p of sim.drainablePods(a)) if (p.metadata?.name) deletedByHand.add(p.metadata.name);
			attempt(sim.drainNode(a));
			break;
		case "power": attempt(sim.setNodePower(a, !sim.isPowered(a))); break;
		case "delete-pod": deletedByHand.add(a); attempt(sim.killPod(a)); break;
		case "delete-pvc": attempt(sim.deleteClaim(a)); break;
		case "bind": if (a && b) attempt(sim.bindPod(b, a)); break;
		case "burst": sim.burst(); break;
		case "front": sim.setFront(a as Front); break;
		case "replicas": {
			const cur = sim.deployments.get(selDeploy)?.spec?.replicas ?? 0;
			attempt(sim.setReplicas(selDeploy, Math.max(0, Math.min(8, cur + Number(a)))));
			break;
		}
		case "rps": sim.setRps(Math.max(0, sim.rps + Number(a))); break;
		case "close-modals":
			selPod = null;
			selComp = null;
			depHover = null;
			helpOpen = false;
			scenariosOpen = false;
			render();
			break;
		case "pulses": pulsesEnabled = !pulsesEnabled; scheduleRender(); break;
		case "cam":
			if (camera) camera.userAt = Date.now();
			if (a === "in") camera?.zoomBy(1.25);
			else if (a === "out") camera?.zoomBy(1 / 1.25);
			else if (a === "fit") fitRoom(true);
			else if (a === "reset") camera?.zoomBy(1 / (camera?.zoom ?? 1));
			break;
		case "theme": themeChosen = true; setTheme(themeMode === "day" ? "night" : "day"); break;
	}
}

function initIsoCamera(): void {
	const vp = document.getElementById("isoViewport");
	const stage = document.getElementById("isoStage");
	if (!vp || !stage) return;
	let lastZoomText = "";
	let jumpGoal: View | null = null;
	let jumpAt = 0;
	camera = new Camera(
		vp,
		stage,
		(settled) => {
			const lbl = document.getElementById("isoZoomLabel");
			if (lbl && camera) {
				const txt = `${Math.round(camera.zoom * 100)}%`;
				if (txt !== lastZoomText) {
					lastZoomText = txt;
					lbl.textContent = txt;
				}
			}
			// it reads layout, so not on every frame: once when an animated move sets off,
			// ten times a second under a finger, and once more when all is still
			const now = performance.now();
			const goal = camera?.goal ?? null;
			if (settled === false && (goal ? goal === jumpGoal : now - jumpAt < 100)) return;
			jumpGoal = goal;
			jumpAt = now;
			updateJumpActive();
		},
		reduceMotion,
	);
	camera.attach(
		// a roof or a pod can start a drag: a press that does not move is still a click
		(t) => !!t.closest("button, input, textarea, a, label, .iso-hud, .amb-switch, .term, .cartmodal"),
		() => fitRoom(true),
	);
}

function initRoom(simulator: Sim): void {
	sim = simulator;
	sim.onChange(scheduleRender);
	sim.onPulse(onPulse);
	document.addEventListener("pointerdown", () => (pressedAt = Date.now()), true);
	// the click is dispatched right after the pointer is released
	const released = () => window.setTimeout(() => (pressedAt = 0));
	document.addEventListener("pointerup", released, true);
	document.addEventListener("pointercancel", released, true);
	document.addEventListener("click", (e) => {
		const target = e.target as HTMLElement;
		const act = target.closest<HTMLElement>("[data-act]");
		if (act?.dataset.act) {
			handleAction(act.dataset.act);
			return;
		}
		// clicking a pod (in a rack, or a row of get pods) opens the inspector on it
		const pod = target.closest<HTMLElement>("[data-sel]");
		// a switch (and its label) sits inside an inspectable unit: using it is not asking about the unit
		const onControl = !!target.closest("button, input, label, .unitsw, .powersw, .amb-switch");
		const comp = pod || onControl ? null : target.closest<HTMLElement>("[data-comp]");
		if (pod?.dataset.sel || comp?.dataset.comp) {
			if (pod?.dataset.sel) {
				selPod = selPod === pod.dataset.sel ? null : pod.dataset.sel;
				selComp = null;
			} else {
				selComp = selComp === comp!.dataset.comp ? null : comp!.dataset.comp!;
				selPod = null;
			}
			helpOpen = false;
			depHover = null;
			// the inspector lives in the room: from the phone's kubectl tab, go there
			if (inspecting() && view === "board") setView("room");
			render();
			const opened = selPod ? podSelector(selPod) : selComp ? `[data-comp="${CSS.escape(selComp)}"]` : null;
			if (opened) requestAnimationFrame(() => requestAnimationFrame(() => frameSel(opened)));
			return;
		}
		// a click on nothing in the room (floor, wall, a cabinet's frame) puts the inspector away
		// and steps back to the whole room; a drag never gets here, the camera eats its click
		if (inspecting() && target.closest("#isoViewport") && !target.closest("#cartModal, .iso-hud, .roomchip")) {
			selPod = null;
			selComp = null;
			depHover = null;
			render();
			fitRoom(true);
		}
	});
	// the inspector sits inside the room's viewport: its scrolling is its own, not the camera's
	$("cartModal").addEventListener("wheel", (e) => e.stopPropagation(), { passive: true });
	// a mouse points at a line; a finger taps it, and it stays lit until tapped again
	$("cart").addEventListener("pointerover", (e) => {
		if (e.pointerType === "mouse") setDepHover((e.target as HTMLElement).closest<HTMLElement>("[data-dep]")?.dataset.dep ?? null);
	});
	$("cart").addEventListener("pointerleave", (e) => {
		if (e.pointerType === "mouse") setDepHover(null);
	});
	$("cart").addEventListener("pointerup", (e) => {
		if (e.pointerType === "mouse") return;
		const d = (e.target as HTMLElement).closest<HTMLElement>("[data-dep]")?.dataset.dep;
		if (d) setDepHover(depHover === d ? null : d);
	});
	$("termform").addEventListener("submit", (e) => {
		e.preventDefault();
		const input = $("termcmd") as HTMLInputElement;
		const line = input.value;
		input.value = "";
		void runInTerminal(line);
	});
	$("scenariosbtn").addEventListener("click", () => {
		scenariosOpen = !scenariosOpen;
		helpOpen = false;
		selPod = null;
		selComp = null;
		render();
	});
	$("helpbtn").addEventListener("click", () => {
		helpOpen = !helpOpen;
		scenariosOpen = false;
		selPod = null;
		selComp = null;
		render();
	});
	document.addEventListener("keydown", (e) => {
		if (e.key === "Escape" && (inspecting() || helpOpen || scenariosOpen)) {
			handleAction("close-modals");
			return;
		}
		if (helpOpen || scenariosOpen) return;
		const tag = (e.target as HTMLElement | null)?.tagName;
		if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return;
		if (e.key === "+" || e.key === "=") camera?.zoomBy(1.2);
		else if (e.key === "-") camera?.zoomBy(1 / 1.2);
		else if (e.key === "0" || e.key === "f" || e.key === "F") fitRoom(true);
	});
	window.addEventListener("resize", () =>
		requestAnimationFrame(() => {
			updateZoomLimits();
			if (camera?.auto) autoFrame(false);
			updateJumpActive();
		}),
	);
	// ?theme= first, then what the user last chose on the switch, else the system's scheme.
	const isTheme = (v: string | null): v is ThemeMode => v === "day" || v === "night";
	const askedTheme = new URLSearchParams(location.search).get("theme");
	const savedTheme = () => {
		try {
			return localStorage.getItem("k3d-theme");
		} catch {
			return null;
		}
	};
	const systemLight = window.matchMedia("(prefers-color-scheme: light)");
	const saved = savedTheme();
	setTheme(isTheme(askedTheme) ? askedTheme : isTheme(saved) ? saved : systemLight.matches ? "day" : "night", false, false);
	// Until the switch is touched, the room follows the system as it changes.
	themeChosen = isTheme(askedTheme) || isTheme(saved);
	systemLight.addEventListener("change", (e) => {
		if (!themeChosen) setTheme(e.matches ? "day" : "night", false);
	});
	initIsoCamera();
	setView(view);
	if (document.fonts)
		void document.fonts.ready.then(() =>
			requestAnimationFrame(() => {
				remeasureUnits();
				relayout();
			}),
		);
	// pods coming up tick their own progress; keep the room moving while they do
	window.setInterval(() => {
		if ([...sim.pods.values()].some((p) => !["ready", "completed"].includes(sim.podUiState(p)))) scheduleRender();
	}, 500);
	window.setInterval(pulsePulls, 700);
}

// ==========================================================================
// routes: the address names what is on screen, the way the heading does.
//   /                      the playground: the default (/playground is the same, tidied to /)
//   /empty-cluster         /build-by-hand
//   /scenarios/<slug>      the playground, with that scenario playing
// While a scenario plays on any cluster the address is its route; when it
// ends it goes back to the cluster's. Query parameters (?theme=) are kept.
// ==========================================================================

const MODE_ROUTE: Record<StartMode, string> = { demo: "/", empty: "/empty-cluster", build: "/build-by-hand" };

/** A scenario's route name, from its title: "liveness probe failure" → liveness-probe-failure. */
const slugOf = (sc: Scenario): string =>
	sc.title.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");

function routeOf(m: StartMode, sc?: Scenario): string {
	return sc ? `/scenarios/${slugOf(sc)}` : MODE_ROUTE[m];
}

function parseRoute(path: string): { mode: StartMode; scenario?: Scenario } | null {
	const p = path.replace(/\/+$/, "") || "/";
	if (p === "/playground") return { mode: "demo" };
	const m = (Object.keys(MODE_ROUTE) as StartMode[]).find((k) => MODE_ROUTE[k] === p);
	if (m) return { mode: m };
	const hit = /^\/scenarios\/([^/]+)$/.exec(p);
	const sc = hit ? scenarios.find((x) => slugOf(x) === hit[1]) : undefined;
	return sc ? { mode: "demo", scenario: sc } : null;
}

/** Point the address at what is on screen now, without a new history entry. */
function syncRoute(sc?: Scenario): void {
	const path = routeOf(mode, sc);
	if (location.pathname !== path) history.replaceState(null, "", path + location.search);
}

/**
 * Start another cluster: a fresh page at its address, so nothing of the old
 * cluster can linger in the new one, and a reload starts the same way.
 */
function startOver(next: StartMode): void {
	location.assign(routeOf(next) + location.search);
}

/** Start the cluster the address names, once, at load; a scenario's address plays it once it is up. */
function begin(next: StartMode, sc?: Scenario): void {
	linkedScenario = sc ?? null;
	history.replaceState(null, "", routeOf(next, sc) + location.search);
	// a first launch opens on what this is; a link to a scenario goes straight to it
	helpOpen = aboutAtLaunch = !sc && !aboutSeen();
	helpTab = "about";
	mode = next;
	scenariosOpen = false;
	// by hand, seeing where a request goes is the point; a full demo is a lot of dots
	pulsesEnabled = next === "build";
	// on a phone the steps are on the board
	if (next === "build" && narrow.matches) setView("board");
	if (next !== "demo") sim.activePreset = "web-deploy";
	booted = next === "build";
	marksOn = false;
	render();
	attempt(boot(next));
}

async function boot(next: StartMode): Promise<void> {
	await sim.boot(next);
	booted = true;
	scheduleRender();
	if (next !== "demo") {
		marksOn = true;
		return;
	}
	// Only start the client once the web tier can answer — otherwise the first
	// second is all errors.
	sim.selectPreset("p3");
	await sim.applyPreset("p3");
	await sim.waitForEndpoints("web-svc");
	sim.setRps(2);
	// a scenario's route plays it once the playground is up
	const linked = linkedScenario;
	linkedScenario = null;
	if (linked) {
		if (narrow.matches) setView("room");
		void runScenario(linked);
	}
	// the rest of the demo starting (the api pods, the last readiness) is not news either
	window.setTimeout(() => (marksOn = true), 1500);
}

initRoom(new Sim());
// the playground is the default: an address that names nothing opens it, with the sheet closed
const route = parseRoute(location.pathname) ?? { mode: "demo" as StartMode };
begin(route.mode, route.scenario);

/**
 * Lift the loader once the page is styled, its fonts are in (or have had a
 * moment to arrive) and the room has been laid out at least once.
 */
function reveal(): void {
	const fonts = document.fonts ? document.fonts.ready : Promise.resolve();
	const late = new Promise((r) => window.setTimeout(r, 2500));
	void Promise.race([fonts, late]).then(() =>
		requestAnimationFrame(() =>
			requestAnimationFrame(() => {
				document.documentElement.classList.add("ready");
				window.setTimeout(() => document.querySelector(".k3d-loader")?.remove(), 400);
			}),
		),
	);
}
reveal();
