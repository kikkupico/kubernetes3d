// ==========================================================================
// the server room — a rack is a node, a server is a pod
//
// This page draws a live webernetes cluster as the room it would run in, and
// it is barely a metaphor at all. Kubernetes does run on racks of servers. The only liberty taken is one
// of scale: a node is actually one machine, and here it is a whole rack, which
// promotes a pod from a process to a box you can put your hands on.
//
// Three rules make the room carry information rather than merely look like a
// datacentre, and all three are load-bearing here because the state is live:
//
//   1. Every server is already racked. Hardware does not appear when you
//      schedule; capacity is bolted in, powered down and waiting. Scheduling a
//      pod is picking one of those machines and pressing its power button, so
//      an unscheduled pod is a boot request with no server against its name,
//      cordon means "no more power-ons in this rack", and drain means "shut
//      these down".
//
//   2. Every cable is a dependency, and it is drawn from the real port to the
//      real socket. Cables inside a rack are dressed through its vertical
//      manager; cables that leave one run on the overhead ladder, one tier per
//      fabric, exactly as a room with two networks in it is actually wired.
//
//   3. Everything Kubernetes does to a packet is done by a box you can point
//      at. The way in is a router. Policy is a firewall. Pod-to-pod is a core
//      switch that routes the per-node pod CIDRs. Names are a DNS appliance.
//      A Service is a board of jumpers: a VIP port, and a lead to every
//      endpoint currently ready. And because a rack IS a node, the per-node
//      kit is rack furniture: the bridge every pod on that node lands on, the
//      kube-proxy that programs it, and the kubelet that answers to the
//      control plane. Both agents talk to the apiserver over a second,
//      separate management network, because neither is in the data path and
//      drawing them as if they were would be the easiest lie in the room.
//
//   4. Traffic is drawn where it goes. A request from outside comes in through
//      the router as a white packet; a pod calling another pod is amber and
//      never goes near the router or the firewall, because east-west traffic
//      does not — it leaves the calling machine, hits that rack's bridge, and
//      crosses the fabric only if the pod that answers is in another rack.
//      Two pods on the same node never leave the bridge, which is the cheapest
//      hop in Kubernetes and looks it.
//
// One thing here is not a box, and it says so where it is drawn: the zones are
// this room's own arrangement, because the simulator's nodes carry no topology
// labels. The one lead that carries nothing is drawn dashed — kube-proxy
// programs the bridge, it does not forward through it.
// ==========================================================================

import "@ambientcss/css/ambient.css";
import "@ambientcss/components/styles.css";
import "./style.css";
import "./serverroom.css";

import type { V1Pod } from "@ngrok/webernetes";
import { Sim, WEB_VERSIONS, type PulseInfo } from "./sim";
import { presets } from "./manifests";
import { scenarios, type Scenario } from "./scenarios";
import { btn, esc, led, mdot, rocker, seg } from "./widgets";

/** Machines bolted into every rack. Capacity is hardware, present whether used or not. */
const SERVERS_PER_RACK = 8;

/**
 * Which zone a rack stands in. A zone is a failure domain and a failure domain
 * is a scheduling input, so it belongs on the plate — but the simulator's nodes
 * carry no topology labels, so the two rows are this room's own arrangement.
 */
const zoneOf = (idx: number): string => (idx < 2 ? "eu-1a" : "eu-1b");

/** An idle machine still draws; a working one draws a great deal more. */
const IDLE_WATTS = 12;
const BUSY_WATTS = 190;

/** The ports on the front of the core switch, in the order they are cabled. */
const CORE_PORTS = 12;

type SrvState = "up" | "boot" | "fault" | "halt" | "off";

let sim: Sim;
let selDeploy = "web";
let lastHitPod = "—";
/** How many pod-to-pod calls the room has drawn — east-west traffic is not front-door load. */
let eastWest = 0;
/** The machine the crash cart is parked at, as "<node>|<slot>". */
let selMachine: string | null = null;
/** Whether the "how this room works" modal is open. */
let infoOpen = false;
/** Whether the "about kubernetes3d" modal is open. */
let aboutOpen = false;
/** Whether packets are drawn riding the cables — off by default, since a busy room is a lot of dots. */
let pulsesEnabled = false;
/** Which printout the whiteboard's screen shows. */
let readout: "pods" | "events" = "pods";
/** The runbook entry playing out, and the step it is on. */
let scenarioRunning: string | null = null;
let scenarioStepLabel = "";
let scenarioStepIdx = 0;
let scenarioToken = 0;
let scenarioCancelSleep: (() => void) | null = null;
/** On a narrow screen the room and the whiteboard are two views behind a tab bar. */
let view: "room" | "board" = "room";
/** The rack nearest the middle of the room's scroll view, lit in the jump strip. */
let jumpActive = "";
let lastJumpHtml = "";
/** The pod the crash cart's terminal is attached to; a different pod gets a fresh session. */
let termPod: string | null = null;
let renderQueued = false;
let lastRender = 0;

/** Sticky machine assignment per rack, so a pod does not hop U to U on re-render. */
const slotMaps = new Map<string, Array<string | null>>();
/** Cable paths by key, so a packet can be animated along the leads it really used. */
const pathByKey = new Map<string, SVGPathElement>();

const $ = (id: string) => document.getElementById(id)!;

/** "web-657f695b77-xk2p9" → "web·xk2p9" — the RS hash is noise, the suffix is identity. */
function short(name: string): string {
	const parts = name.split("-");
	if (parts.length < 2) return name;
	return `${parts[0]}·${parts[parts.length - 1]}`;
}

/** The asset tag on a machine with nothing running on it. It is still a machine. */
function assetTag(nodeName: string, u: number): string {
	return `srv-${nodeName.replace("node-", "")}${String(u).padStart(2, "0")}`;
}

const nodeNames = (): string[] => [...sim.nodes.keys()].sort();
const serverOf = (nodeName: string) => sim.cluster?.servers?.find((s) => s.name === nodeName);
/** The pod subnet the core switch has a route to for this rack. */
const podCidrOf = (nodeName: string): string => serverOf(nodeName)?.podCIDR ?? "—";
/** The machine address the top-of-rack switch sees. */
const nodeIpOf = (nodeName: string): string => serverOf(nodeName)?.ipAddresses?.[0] ?? "—";

// ==========================================================================
// which machine a pod is running on
//
// The scheduler picks a node; nothing in Kubernetes picks a U. The assignment
// below is this page's own, and it is sticky for the life of the pod so the
// room behaves like a room: a machine keeps its occupant until the pod dies.
// ==========================================================================

function slotsFor(nodeName: string): Array<string | null> {
	const slots = slotMaps.get(nodeName) ?? Array<string | null>(SERVERS_PER_RACK).fill(null);
	const live = new Set(sim.podsOnNode(nodeName).map((p) => p.metadata?.name ?? ""));
	for (let i = 0; i < SERVERS_PER_RACK; i++) {
		if (slots[i] && !live.has(slots[i]!)) slots[i] = null; // the pod is gone; the machine stays
	}
	const seated = new Set(slots.filter((s): s is string => s !== null));
	for (const pod of sim.podsOnNode(nodeName)) {
		const name = pod.metadata?.name;
		if (!name || seated.has(name)) continue;
		const free = slots.indexOf(null);
		if (free === -1) break; // the rack is full: 8U is 8 pods, and that is the point
		slots[free] = name;
		seated.add(name);
	}
	slotMaps.set(nodeName, slots);
	return slots;
}

/** node + slot of the machine a pod is running on, if it is on one. */
function machineOf(podName: string): { node: string; slot: number } | null {
	for (const [node, slots] of slotMaps) {
		const slot = slots.indexOf(podName);
		if (slot >= 0) return { node, slot };
	}
	return null;
}

function tagOf(podName: string): string {
	const m = machineOf(podName);
	return m ? assetTag(m.node, SERVERS_PER_RACK - m.slot) : "—";
}

function srvState(pod: V1Pod | undefined, powered: boolean): SrvState {
	if (!pod || !powered) return "off";
	const st = sim.podUiState(pod);
	if (st === "ready") return "up";
	if (st === "crashloop") return "fault";
	if (st === "terminating") return "halt";
	return "boot";
}

const STATE_WORD: Record<SrvState, string> = {
	up: "running",
	boot: "posting",
	fault: "fault",
	halt: "shutting down",
	off: "off",
};

/** Pods still coming up: the machines reading their image off the array. */
const pullingPods = (): V1Pod[] =>
	[...sim.pods.values()].filter((p) => p.spec?.nodeName && sim.podUiState(p) === "creating");

// ==========================================================================
// the network rack — everything Kubernetes does to a packet, as a box
// ==========================================================================

/** One 1U appliance: the same bezel as a server, with its own front. */
function applianceHtml(opts: {
	cls: string;
	/** A second class for a state the base one does not carry, e.g. "busy". */
	cls2?: string;
	name: string;
	sub: string;
	state: "up" | "off" | "boot";
	ports: string;
	/** A port on the left cheek, for a lead that arrives from that side. */
	lead?: string;
	u?: number;
	lab?: string;
}): string {
	return `
	<div class="ru ${opts.u && opts.u > 1 ? "tall" : ""}" ${opts.u && opts.u > 1 ? `style="height:${opts.u * 40 + (opts.u - 1) * 2}px;"` : ""}>
		<span class="ulab">${opts.lab ?? ""}</span>
		<div class="srv appl ${opts.cls} ${opts.state} ${opts.cls2 ?? ""}">
			<i class="ear l"></i>
			${opts.lead ?? ""}
			<div class="srvface">
				<span class="sname">${opts.name}</span>
				<span class="simg">${opts.sub}</span>
			</div>
			<div class="lamps"><i class="pwr"></i><i class="st"></i></div>
			${opts.ports}
			<i class="ear r"></i>
		</div>
	</div>`;
}

/** The way in from outside. Nothing in Kubernetes is this box. */
function edgeRouterHtml(): string {
	const svc = sim.services.get("web-svc");
	const port = svc?.spec?.ports?.[0]?.nodePort;
	const range = sim.cluster?.nodePortRange;
	const target = sim.ingressNode();
	const fwd = port && target ? `:${port} → ${target}:${port}` : "no nodeport published";
	return applianceHtml({
		cls: "rtr",
		name: `rtr-0 <span class="dim">edge router</span>`,
		sub: `${esc(fwd)} · ${sim.rps > 0 ? `${sim.rps} req/s` : "idle"} · range ${range ? `${range.from}–${range.to}` : "30000–32767"}`,
		state: "up",
		cls2: sim.rps > 0 ? "busy" : "",
		lead: `<i class="pt wan" id="rtr-wan" title="wan · from outside"></i>`,
		ports: `<div class="ports3 wide">
			<i class="pt lan" id="rtr-lan" title="lan · to the firewall"></i>
		</div>`,
	});
}

/** Policy. There are no NetworkPolicies here, and saying so is the point. */
function firewallHtml(): string {
	return applianceHtml({
		cls: "fw",
		name: `fw-0 <span class="dim">firewall</span>`,
		sub: `no networkpolicies · default allow, any pod to any pod`,
		state: "up",
		ports: `<div class="ports3 wide">
			<i class="pt lan" id="fw-in" title="in · from the edge router"></i>
			<i class="pt lan" id="fw-out" title="out · to the core switch"></i>
		</div>`,
	});
}

/** The fabric: one route per rack, and the routes are the real pod CIDRs. */
function coreSwitchHtml(): string {
	const names = nodeNames();
	const ports = Array.from({ length: CORE_PORTS }, (_, i) => {
		if (i < names.length) {
			const on = sim.isPowered(names[i]);
			return `<i class="${on ? "on" : ""}" id="core-${i}" title="${esc(names[i])} uplink · ${esc(podCidrOf(names[i]))}"></i>`;
		}
		if (i === 8) return `<i class="on" id="core-fw" title="firewall"></i>`;
		if (i === 9) return `<i class="on" id="core-dns" title="dns"></i>`;
		if (i === 10) return `<i class="stor" id="core-nas0" title="array head a"></i>`;
		if (i === 11) return `<i class="stor" id="core-nas1" title="array head b"></i>`;
		return `<i></i>`;
	}).join("");
	const routes = names
		.map((n) => `${esc(podCidrOf(n))} <span class="dim">via</span> ${esc(nodeIpOf(n))}`)
		.join("<br>");
	return `
	<div class="ru tall" style="height:176px;">
		<span class="ulab"></span>
		<div class="srv appl sw up">
			<i class="ear l"></i>
			<div class="swface">
				<div class="swtop">
					<span class="sname">sw-core <span class="dim">l3 fabric</span></span>
					<span class="simg">pod network · every pod subnet is a route in this box</span>
				</div>
				<div class="swports">${ports}</div>
				<div class="lcd swroutes">${routes || `<span class="dim">no racks up</span>`}</div>
			</div>
			<i class="ear r"></i>
		</div>
	</div>`;
}

/**
 * A Service, as the only object in a room that has ever meant "one name, and
 * a jumper to whatever is answering today": a patch panel. The VIP is a port
 * on the left; every ready endpoint is a port on the right with a lead to it.
 */
function servicePanelHtml(): string {
	const svcRow = (svcName: string, kind: "web" | "api"): string => {
		const svc = sim.services.get(svcName);
		if (!svc) return "";
		const eps = sim.endpointsOf(svcName);
		const vip = svc.spec?.clusterIP ?? "—";
		const port = svc.spec?.ports?.[0]?.port ?? "—";
		const W = 292;
		const H = 40;
		const vx = 92; // the VIP jack, just right of its engraved plate
		const vy = 18;
		const jacks = eps
			.slice(0, 6)
			.map((ep, i) => {
				const x = 122 + i * 27;
				const jumper = ep.ready
					? `<path class="jump ${kind}" d="M${vx + 6} ${vy} C ${vx + 26} ${vy}, ${x - 20} 16, ${x} 16"/>`
					: "";
				return `${jumper}<circle class="epad ${ep.ready ? "on" : "down"}" id="vip-${esc(ep.podName)}" cx="${x}" cy="16" r="4.5"/>
					<text class="eplab" x="${x}" y="33" text-anchor="middle">${esc(ep.podName ? (short(ep.podName).split("·")[1] ?? "") : "")}</text>`;
			})
			.join("");
		return `
		<div class="vrow">
			<svg class="vsvg" viewBox="0 0 ${W} ${H}" preserveAspectRatio="xMinYMid meet" aria-hidden="true">
				<rect class="vipad" x="2" y="4" width="84" height="30" rx="2"/>
				<text class="viplab" x="8" y="17">${esc(svcName.replace("-svc", ""))} <tspan class="dim">${eps.filter((e) => e.ready).length}/${eps.length}</tspan></text>
				<text class="viplab dim" x="8" y="29">${esc(String(vip))}:${esc(String(port))}</text>
				<circle class="epad vip ${eps.some((e) => e.ready) ? "on" : "down"}" cx="${vx}" cy="${vy}" r="4.5"/>
				${jacks || `<text class="eplab" x="200" y="20" text-anchor="middle">no endpoints · nothing patched</text>`}
			</svg>
		</div>`;
	};
	const rows = svcRow("web-svc", "web") + svcRow("api-svc", "api");
	return `
	<div class="ru tall" style="height:176px;">
		<span class="ulab"></span>
		<div class="srv appl vip up">
			<i class="ear l"></i>
			<div class="swface">
				<div class="swtop">
					<span class="sname">service board <span class="dim">endpointslices</span></span>
					<span class="simg">what the control plane says is ready · no leads out: the copy that forwards is the kube-proxy in each rack</span>
				</div>
				${rows || `<div class="lcd" style="margin:6px 8px;">no services · apply a card</div>`}
			</div>
			<i class="ear r"></i>
		</div>
	</div>`;
}

/** Names. The one appliance whose whole job is answering questions about the others. */
function dnsHtml(): string {
	const rows = [...sim.services.values()]
		.map((s) => `${esc(s.metadata?.name ?? "")}.default.svc → ${esc(String(s.spec?.clusterIP ?? "—"))}`)
		.slice(0, 2)
		.join(" · ");
	return applianceHtml({
		cls: "dns",
		name: `ns-0 <span class="dim">coredns</span>`,
		sub: rows || "cluster.local · no records",
		state: "up",
		ports: `<div class="ports3 wide"><i class="pt lan" id="dns-p" title="to the core switch"></i></div>`,
	});
}

/** The second network. Not in the data path, which is exactly why it is separate. */
function mgmtSwitchHtml(): string {
	const names = nodeNames();
	const ports =
		`<i class="on acc" id="mgsw-cp" title="control plane"></i>` +
		names
			.map((n, i) => {
				const on = sim.isPowered(n) ? "on acc" : "";
				return `<i class="${on}" id="mgsw-${i}" title="${esc(n)} kubelet"></i><i class="${on}" id="mgsw-kp-${i}" title="${esc(n)} kube-proxy"></i>`;
			})
			.join("") +
		Array.from({ length: Math.max(0, 9 - names.length * 2 - 1) }, () => `<i></i>`).join("");
	return `
	<div class="ru tall" style="height:86px;">
		<span class="ulab"></span>
		<div class="srv appl sw mg up">
			<i class="ear l"></i>
			<div class="swface">
				<div class="swtop">
					<span class="sname">sw-mgmt <span class="dim">out of band</span></span>
					<span class="simg">kubelet and kube-proxy ↔ apiserver · watches and status, never your traffic</span>
				</div>
				<div class="swports">${ports}</div>
			</div>
			<i class="ear r"></i>
		</div>
	</div>`;
}

function networkRackHtml(): string {
	const cidr = sim.cluster?.serviceCIDR ?? "10.96.0.0/12";
	return `
	<div class="rack netrack">
		<div class="rkhead">
			<span class="rknm">${mdot("var(--accent)")}network</span>
			<span class="rkz">core</span>
		</div>
		<div class="rkctl">
			<div class="lcd" style="flex:1;">svc ${esc(cidr)} <span class="dim">·</span> dns ${esc(sim.cluster?.dnsServiceIp ?? "—")}</div>
		</div>
		<div class="rkbody">
			<div class="rkpost l"></div>
			<div class="rkstack">
				${edgeRouterHtml()}
				${firewallHtml()}
				${coreSwitchHtml()}
				${servicePanelHtml()}
				${dnsHtml()}
				${mgmtSwitchHtml()}
				<div class="rkpdu"><span class="pdunm">pdu</span><div class="outlets"><i class="on"></i><i class="on"></i><i class="on"></i><i class="on"></i></div><span class="pduval">310w</span></div>
			</div>
			<div class="rkpost r"></div>
			<div class="rkmgr"></div>
		</div>
		<div class="rkfoot"><span>6 appliances</span><span>two fabrics</span></div>
	</div>`;
}

// ==========================================================================
// the racks — a rack is a node, a server is a pod
// ==========================================================================

/**
 * One 1U server. It is always here — bezel, drive bays, lamps, the three ports
 * every server has on it, and a power button that does something. What changes
 * is whether it is switched on.
 */
function serverHtml(nodeName: string, i: number, powered: boolean, cordoned: boolean): string {
	const u = SERVERS_PER_RACK - i;
	const podName = slotsFor(nodeName)[i];
	const pod = podName ? sim.pods.get(podName) : undefined;
	const st = srvState(pod, powered);
	const id = `${nodeName}-${i}`;
	const tag = assetTag(nodeName, u);
	const restarts = pod?.status?.containerStatuses?.[0]?.restartCount ?? 0;
	const selected = selMachine === `${nodeName}|${i}`;

	const face = pod
		? `<span class="sname">${esc(short(pod.metadata?.name ?? ""))}</span>
		   <span class="simg">${esc(pod.spec?.containers?.[0]?.image ?? "—")}${restarts > 0 ? ` · <span class="${st === "fault" ? "rst crit" : "rst"}">↻${restarts}</span>` : ""}</span>`
		: `<span class="sname">${tag}</span><span class="simg">powered off · no pod</span>`;

	// The button is the whole of scheduling in this family: on a running machine
	// it is a shutdown (delete the pod), on an idle one it is a boot (bind the
	// oldest pending pod to this rack).
	const pending = sim.pendingPods()[0];
	const canBoot = !!pending && powered && !cordoned;
	const power = pod
		? `<button class="pbtn on" type="button" data-act="halt|${esc(pod.metadata?.name ?? "")}"
			title="shut ${tag} down · deletes ${esc(pod.metadata?.name ?? "")}" aria-label="shut ${tag} down">⏻</button>`
		: `<button class="pbtn" type="button" ${canBoot ? `data-act="boot|${esc(nodeName)}|${esc(pending!.metadata?.name ?? "")}"` : "disabled"}
			title="${canBoot ? `boot ${esc(short(pending!.metadata?.name ?? ""))} on ${tag}` : !powered ? "rack is down" : cordoned ? "rack cordoned · no power-ons here" : "nothing waiting to boot"}"
			aria-label="power on ${tag}">⏻</button>`;

	return `
	<div class="ru">
		<span class="ulab">${u}</span>
		<div class="srv ${st} ${selected ? "sel" : ""}" data-sel="${esc(nodeName)}|${i}"
			title="${pod ? `${esc(pod.metadata?.name ?? "")} · ${tag} · ${STATE_WORD[st]}` : `${tag} · racked, powered off`} · click to park the crash cart">
			<i class="ear l"></i>
			<div class="bays"><i></i><i></i></div>
			<div class="srvface">${face}</div>
			<div class="lamps"><i class="pwr"></i><i class="st"></i></div>
			${power}
			<div class="ports3">
				<i class="pt nic" id="nic-${id}"></i>
				<i class="pt hba" id="hba-${id}"></i>
				<i class="pt pw" id="pwr-${id}"></i>
			</div>
			<i class="ear r"></i>
		</div>
	</div>`;
}

// ==========================================================================
// the node's own network kit
//
// A rack is a node, so the per-node parts of Kubernetes networking are rack
// furniture, not cluster furniture — and there is one of each in every rack
// because there is one of each on every node:
//
//   the bridge — every pod on a node lands on the same bridge, gets an address
//     out of that node's pod CIDR, and reaches the rest of the cluster through
//     the uplink. The top-of-rack switch is that bridge exactly.
//   kube-proxy — the Service rule table, programmed per machine. It is not in
//     the data path, so its lead to the bridge is drawn dashed: it programs the
//     thing that forwards, it does not forward.
//   the kubelet — the agent that answers to the control plane. It is what the
//     management cable is actually plugged into, and it is what a cordon and a
//     drain are addressed to.
// ==========================================================================

/** Both node agents watch the apiserver, so both are on the management network. */
function nodeAgentsHtml(nodeName: string, powered: boolean, cordoned: boolean): string {
	const pods = sim.podsOnNode(nodeName);
	const running = pods.filter((p) => sim.podUiState(p) === "ready").length;
	const crash = pods.filter((p) => sim.podUiState(p) === "crashloop").length;
	// the rules this machine has programmed: one per service, one target per ready endpoint
	const svcs = [...sim.services.keys()];
	const targets = svcs.reduce((n, s) => n + sim.endpointsOf(s).filter((e) => e.ready).length, 0);
	const nodePort = sim.services.get("web-svc")?.spec?.ports?.[0]?.nodePort;
	const proxy = powered
		? `${svcs.length} svc · ${targets} targets${nodePort ? ` · :${nodePort}` : ""}`
		: "rules gone with the machine";
	const kubelet = powered
		? `${pods.length}/${SERVERS_PER_RACK} pods · ${running * 2} probes · sync 10s${crash > 0 ? ` · ${crash} backoff` : ""}`
		: "not reporting · node notready";
	return `
	<div class="ru">
		<span class="ulab"></span>
		<div class="srv appl kp ${powered ? "up" : "off"}" title="kube-proxy · the service rule table on this machine">
			<i class="ear l"></i>
			<div class="srvface">
				<span class="sname">kube-proxy <span class="dim">iptables</span></span>
				<span class="simg">${esc(proxy)}</span>
			</div>
			<div class="lamps"><i class="pwr"></i><i class="st" id="kp-lamp-${nodeName}"></i></div>
			<div class="ports3 wide">
				<i class="progport" id="kp-prog-${nodeName}" title="programs the bridge · not in the data path"></i>
				<i class="mgport" id="kp-mg-${nodeName}" title="watches the apiserver · management network"></i>
			</div>
			<i class="ear r"></i>
		</div>
	</div>
	<div class="ru">
		<span class="ulab"></span>
		<div class="srv appl kl ${powered ? (cordoned ? "boot" : "up") : "off"}" title="kubelet · the agent the control plane talks to">
			<i class="ear l"></i>
			<div class="srvface">
				<span class="sname">kubelet <span class="dim">node agent</span></span>
				<span class="simg">${esc(kubelet)}${cordoned ? " · cordoned" : ""}</span>
			</div>
			<div class="lamps"><i class="pwr"></i><i class="st"></i></div>
			<div class="ports3 wide">
				<i class="mgport" id="kl-mg-${nodeName}" title="watches the apiserver · management network"></i>
			</div>
			<i class="ear r"></i>
		</div>
	</div>`;
}

function rackHtml(nodeName: string, idx: number): string {
	const node = sim.nodes.get(nodeName);
	const powered = sim.isPowered(nodeName);
	const cordoned = sim.isCordoned(nodeName);
	const ready = node?.status?.conditions?.some((c) => c.type === "Ready" && c.status === "True");
	const slots = slotsFor(nodeName);
	const on = slots.filter(Boolean).length;
	// IPAM: the pod CIDR is a /24 the node hands out, and most of it is spare
	const allocated = sim.podsOnNode(nodeName).filter((p) => p.status?.podIP).length;

	const units = Array.from({ length: SERVERS_PER_RACK }, (_, i) => serverHtml(nodeName, i, powered, cordoned)).join("");
	const ports = slots
		.map((name, i) => {
			const pod = name ? sim.pods.get(name) : undefined;
			const st = srvState(pod, powered);
			const cls = st === "up" ? "on" : st === "off" ? "" : "amber";
			const ip = pod?.status?.podIP;
			return `<i class="${cls}" id="tor-${nodeName}-${i}" title="port ${i + 1}${ip ? ` · ${esc(ip)}` : " · nothing on it"}"></i>`;
		})
		.join("");
	const outlets = slots.map((name, i) => `<i class="${name && powered ? "on" : ""}" id="out-${nodeName}-${i}"></i>`).join("");
	const draw = powered ? (SERVERS_PER_RACK - on) * IDLE_WATTS + on * BUSY_WATTS : 0;

	return `
	<div class="rack ${powered ? "" : "dark"} ${cordoned ? "cordoned" : ""}" data-node="${esc(nodeName)}">
		<div class="rkhead">
			<span class="rknm">${mdot(powered && ready ? "var(--ok)" : "var(--ink-mute)")}${esc(nodeName)}</span>
			<span class="rkz">${zoneOf(idx)} · ${esc(podCidrOf(nodeName))}</span>
		</div>
		<div class="rkctl">
			<div class="cl">${led(powered ? "g blink" : "")}<span class="lbl">kubelet</span></div>
			${btn("cordon", { act: `cordon|${nodeName}`, on: cordoned, tiny: true })}
			${btn("drain", { act: `drain|${nodeName}`, tiny: true, disabled: on === 0 })}
			<div class="cl">${rocker(powered, `power|${nodeName}`, "i", "o", `${nodeName} rack power`)}<span class="lbl">mains</span></div>
		</div>
		<div class="rkbody">
			<div class="rkpost l"></div>
			<div class="rkstack">
				<div class="tor bridge">
					<div class="brname">
						<span class="torname">tor · cni0</span>
						<span class="brsub">${allocated}/254 addresses out</span>
					</div>
					<div class="ports">${ports}</div>
					<i class="progport" id="br-${nodeName}" title="the rules kube-proxy programs into it"></i>
					<i class="uplinkport" id="up-${nodeName}" title="uplink · to sw-core"></i>
				</div>
				${nodeAgentsHtml(nodeName, powered, cordoned)}
				${units}
				<div class="rkpdu">
					<span class="pdunm">pdu</span>
					<div class="outlets">${outlets}</div>
					<span class="pduval">${draw}w</span>
				</div>
			</div>
			<div class="rkpost r"></div>
			<div class="rkmgr"></div>
		</div>
		<div class="rkfoot">
			<span>${on}/${SERVERS_PER_RACK} powered</span>
			<span>${cordoned ? "cordoned · no power-ons" : `${SERVERS_PER_RACK - on} idle, ready to boot`}</span>
		</div>
	</div>`;
}

/** The control plane is a rack like any other, and it hangs off the management net. */
function controlRackHtml(): string {
	const live = !sim.frozen;
	const units = ["cp-0", "cp-1", "cp-2"]
		.map(
			(n, i) => `
		<div class="ru">
			<span class="ulab">${3 - i}</span>
			<div class="srv ${live ? "up" : "off"}" title="${n} · apiserver + etcd">
				<i class="ear l"></i>
				<div class="bays"><i></i><i></i></div>
				<div class="srvface"><span class="sname">${n}</span><span class="simg">${i === 0 ? "apiserver · etcd leader" : "apiserver · etcd"}</span></div>
				<div class="lamps"><i class="pwr"></i><i class="st"></i></div>
				<div class="ports3"><i class="pt nic"></i><i class="pt none"></i><i class="pt pw"></i></div>
				<i class="ear r"></i>
			</div>
		</div>`,
		)
		.join("");
	return `
	<div class="rack cprack ${live ? "" : "dark"}">
		<div class="rkhead"><span class="rknm">control</span><span class="rkz">eu-1a</span></div>
		<div class="rkctl">
			<div class="lcd" style="flex:1;">etcd rev ${sim.etcdRev} <span class="dim">·</span> leader cp-0${sim.frozen ? ` <span class="dim">· clock stopped</span>` : ""}</div>
		</div>
		<div class="rkbody">
			<div class="rkpost l"></div>
			<div class="rkstack">
				<div class="tor">
					<span class="torname">mgmt</span>
					<div class="ports"><i class="on"></i><i class="on"></i><i class="on"></i></div>
					<i class="mgport" id="cp-mg" title="management · to sw-mgmt"></i>
				</div>
				${units}
				<div class="rkpdu"><span class="pdunm">pdu</span><div class="outlets"><i class="on"></i><i class="on"></i><i class="on"></i></div><span class="pduval">640w</span></div>
			</div>
			<div class="rkpost r"></div>
			<div class="rkmgr"></div>
		</div>
		<div class="rkfoot"><span>3/3 powered</span><span>${live ? "quorum" : "clock stopped"}</span></div>
	</div>`;
}

// ==========================================================================
// the array — storage is not inside a node, and drawing it inside one is a lie
// ==========================================================================

function nasHtml(): string {
	const pulling = pullingPods();
	const images = [...WEB_VERSIONS, "go-api:2.4"];
	const inUse = new Set([...sim.pods.values()].map((p) => p.spec?.containers?.[0]?.image));
	const exports = images
		.map(
			(im) =>
				`<span class="exrow ${inUse.has(im) ? "on" : ""}"><i class="pt ${inUse.has(im) ? "hba" : "none"}"></i>${esc(im)}<span class="exsz">${inUse.has(im) ? "serving" : "at rest"}</span></span>`,
		)
		.join("");
	const warm = nodeNames()
		.map((n) => {
			const cached = sim.cachedImages(n);
			return cached.length > 0 ? `${esc(n)} <span class="dim">${cached.length} warm</span>` : "";
		})
		.filter(Boolean)
		.join(" · ");
	const head = (n: string, id: string, active: boolean) => `
	<div class="ru">
		<span class="ulab"></span>
		<div class="srv appl nas ${active ? "up" : "idle"}">
			<i class="ear l"></i>
			<div class="bays"><i></i><i></i></div>
			<div class="srvface"><span class="sname">${n}</span><span class="simg">${active ? "serving reads" : "standby"}</span></div>
			<div class="lamps"><i class="pwr"></i><i class="st"></i></div>
			<div class="ports3"><i class="pt hba" id="${id}" title="to the core switch"></i></div>
			<i class="ear r"></i>
		</div>
	</div>`;
	return `
	<div class="rack nasrack">
		<div class="rkhead"><span class="rknm">${mdot("var(--steel)")}array</span><span class="rkz">nas · csi</span></div>
		<div class="rkctl"><div class="lcd" style="flex:1;">${pulling.length > 0 ? `${pulling.length} machine${pulling.length > 1 ? "s" : ""} reading` : "idle · no reads"}</div></div>
		<div class="rkbody">
			<div class="rkpost l"></div>
			<div class="rkstack">
				${head("nas-a", "nas-p0", pulling.length > 0)}
				${head("nas-b", "nas-p1", false)}
				<div class="ru tall" style="height:262px;">
					<span class="ulab"></span>
					<div class="srv appl shelf up">
						<i class="ear l"></i>
						<div class="swface">
							<div class="swtop">
								<span class="sname">shelf-0 <span class="dim">24 spindles</span></span>
								<span class="simg">/exports</span>
							</div>
							<div class="disks">${Array.from({ length: 24 }, (_, i) => `<i class="${i < 9 ? "on" : ""}"></i>`).join("")}</div>
							<div class="exports">
								<span class="exhd">image registry · a pull copies</span>
								${exports}
								<span class="exhd">volume pool</span>
								<span class="exrow"><i class="pt none"></i>no pvcs claimed<span class="exsz">0 bound</span></span>
							</div>
						</div>
						<i class="ear r"></i>
					</div>
				</div>
				<div class="rkpdu"><span class="pdunm">pdu</span><div class="outlets"><i class="on"></i><i class="on"></i><i class="on"></i></div><span class="pduval">180w</span></div>
			</div>
			<div class="rkpost r"></div>
			<div class="rkmgr"></div>
		</div>
		<div class="rkfoot"><span>${warm || "no warm copies"}</span><span>0 volumes bound</span></div>
	</div>`;
}

/** The way in from outside the building. The load generator on the desk is the client. */
function demarcHtml(): string {
	return `
	<div class="demarc">
		<div class="rkhead"><span class="rknm">demarc</span></div>
		<div class="rkctl"></div>
		<div class="dmbody">
			<span class="dmlab">from outside</span>
			<i class="pt wan" id="demarc-p"></i>
			<span class="dmnote">${sim.rps > 0 ? `${sim.rps} req/s inbound` : "no traffic"}</span>
			<div class="dmwall"></div>
			<span class="dmnote dim">the load generator on the desk is the client; everything to the right of this plate is the cluster</span>
		</div>
	</div>`;
}

// ==========================================================================
// boot requests, and the crash cart
// ==========================================================================

/**
 * The strip across the top of the room: what a duty engineer glances at first.
 * Cluster vitals on the left, boot requests (pods with no machine yet) in the
 * middle, and the three switches that change how the room behaves on the right.
 */
function statusBarHtml(): string {
	const pods = [...sim.pods.values()];
	const running = pods.filter((p) => p.spec?.nodeName && sim.podUiState(p) === "ready").length;
	const faults = pods.filter((p) => sim.podUiState(p) === "crashloop").length;
	const pending = sim.pendingPods();
	const racksUp = nodeNames().filter((n) => sim.isPowered(n) && !sim.isCordoned(n)).length;
	const rate = sim.successRate();
	const okPct = rate === undefined ? undefined : Math.floor(rate * 100);
	const idle = nodeNames()
		.filter((n) => sim.isPowered(n) && !sim.isCordoned(n))
		.reduce((n, name) => n + SERVERS_PER_RACK - slotsFor(name).filter(Boolean).length, 0);

	const vital = (label: string, value: string, tone = "") =>
		`<div class="vital ${tone}"><span class="vv">${value}</span><span class="vl">${label}</span></div>`;
	const vitals = [
		vital("racks schedulable", `${racksUp}<small>/${sim.nodes.size}</small>`, racksUp < sim.nodes.size ? "warn" : ""),
		vital("pods running", `${running}<small>/${pods.length}</small>`),
		vital("crashlooping", String(faults), faults > 0 ? "crit" : "quiet"),
		vital("req/s in", sim.qps().toFixed(1)),
		vital("success · 10s", okPct === undefined ? "—" : `${okPct}<small>%</small>`, okPct === undefined ? "quiet" : okPct < 95 ? "crit" : ""),
		vital("avg latency", `${sim.avgLatency().toFixed(0)}<small>ms</small>`),
	].join("");

	const chips = pending
		.slice(0, 3)
		.map((p) => `<span class="bq"><i></i>${esc(short(p.metadata?.name ?? ""))}</span>`)
		.join("");
	const boot =
		pending.length === 0
			? `<div class="bootreq quiet"><span class="bqlab">boot requests</span><span class="bqnote">none · ${idle} idle machines ready</span></div>`
			: `<div class="bootreq"><span class="bqlab">boot requests · ${pending.length}</span>${chips}${pending.length > 3 ? `<span class="bq more">+${pending.length - 3}</span>` : ""}<span class="bqnote">${
					sim.schedAuto
						? idle > 0
							? "the scheduler is placing them"
							: "no idle machine in a schedulable rack"
						: "press ⏻ on an idle machine to boot one"
				}</span></div>`;

	// the switch shows its throw, and the word under it says which way it is set
	const sw = (on: boolean, act: string, a: string, b: string, label: string, aria: string, warnOff = false) =>
		`<div class="sbsw">${rocker(on, act, a, b, aria)}<span class="lbl">${label} · <b class="${!on && warnOff ? "off" : ""}">${on ? a : b}</b></span></div>`;
	const playing = scenarios.find((x) => x.id === scenarioRunning);
	// on a phone the whiteboard is a different view, so the room carries its own line
	const scen = playing
		? `<div class="sbscen"><span class="rbdot"></span><b>${esc(playing.title)}</b><span class="dim">${scenarioStepIdx + 1}/${playing.steps.length}</span><span class="sbstep">${esc(scenarioStepLabel)}</span><button class="wblink" type="button" data-act="scenario-stop">stop</button></div>`
		: "";
	return `
	<div class="vitals">${vitals}</div>
	${scen}
	${boot}
	<div class="sbctl">
		${sw(sim.schedAuto, "schedmode", "auto", "man", "scheduler", "scheduler: auto places pods, man means you press the buttons", true)}
		${sw(pulsesEnabled, "pulses", "on", "off", "packets", "draw packets riding the cables")}
		${sw(!sim.frozen, "freeze", "run", "stop", "clock", "simulation clock: stop freezes the whole cluster", true)}
	</div>`;
}

/**
 * The crash cart: the trolley with a screen and a keyboard on it that gets
 * wheeled to whichever machine is misbehaving. Parking it at a machine is how
 * you find out what that one box is doing, and lights the cables it depends on.
 */
function crashCartHtml(): string {
	const [nodeName, slotStr] = selMachine!.split("|");
	const slot = Number(slotStr);
	const u = SERVERS_PER_RACK - slot;
	const tag = assetTag(nodeName, u);
	const powered = sim.isPowered(nodeName);
	const podName = slotsFor(nodeName)[slot];
	const pod = podName ? sim.pods.get(podName) : undefined;
	const st = srvState(pod, powered);
	const ip = pod?.status?.podIP;
	const image = pod?.spec?.containers?.[0]?.image;
	const restarts = sim.restartsOf(pod);
	const last = sim.lastTermination(pod);
	const cs = pod?.status?.containerStatuses?.[0];
	const ready = pod?.status?.conditions?.some((c) => c.type === "Ready" && c.status === "True");
	const svc = podName
		? [...sim.services.keys()].find((s) => sim.endpointsOf(s).some((e) => e.podName === podName))
		: undefined;
	const row = (k: string, v: string) => `<span class="ck">${k}</span><span class="cv">${v}</span>`;
	const rows = pod
		? [
				row("pod", esc(podName ?? "")),
				row("image", esc(image ?? "—")),
				row("state", `<b class="st-${st}">${STATE_WORD[st]}</b>${cs?.state?.waiting?.reason ? ` <span class="dim">· ${esc(cs.state.waiting.reason)}</span>` : ""}`),
				row("address", `${esc(ip ?? "not assigned")} <span class="dim">in ${esc(podCidrOf(nodeName))}</span>`),
				row("readiness", ready ? "passing <span class=\"dim\">· httpGet /healthz, gets traffic</span>" : `<span class="warnt">failing</span> <span class="dim">· no traffic sent here</span>`),
				row(
					"liveness",
					podName && sim.livenessFailing(podName)
						? `<span class="warnt">failing</span> <span class="dim">· exec cat /tmp/healthy · the kubelet will restart it</span>`
						: cs?.state?.running
							? "passing <span class=\"dim\">· exec cat /tmp/healthy</span>"
							: `<span class="warnt">container not running</span>`,
				),
				row("restarts", `${restarts}${last ? ` <span class="dim">· last: ${esc(last)}</span>` : ""}`),
				row("service", svc ? `${esc(svc)} <span class="dim">· an endpoint</span>` : `<span class="dim">not an endpoint</span>`),
			]
		: [
				row("machine", `${powered ? "powered off, racked, plugged in" : "rack mains open"}`),
				row("draw", powered ? `${IDLE_WATTS}w idle` : "0w"),
				row("link", `<span class="dim">down · not in the data path</span>`),
				row("", `<span class="dim">this machine is capacity. it costs money and runs nothing.</span>`),
			];
	const events = sim.events
		.filter((e) => !!podName && e.object === podName)
		.slice(0, 5)
		.map((e) => `<li class="${e.type === "Warning" ? "warnev" : ""}"><span class="evr">${esc(e.reason)}</span>${esc(e.message)}</li>`)
		.join("");
	const deps = [
		`<span class="dep pw"><i></i>power · pdu outlet ${slot + 1}${powered ? "" : " · rack mains open"}</span>`,
		pod
			? `<span class="dep net"><i></i>link · tor port ${slot + 1} → sw-core</span>`
			: `<span class="dep off"><i></i>link · down, nothing running</span>`,
		`<span class="dep mg"><i></i>management · kubelet → sw-mgmt → apiserver</span>`,
		svc
			? `<span class="dep prog"><i></i>kube-proxy · a rule sends ${esc(svc)} here</span>`
			: `<span class="dep off"><i></i>kube-proxy · no rule points here</span>`,
		podName?.startsWith("web")
			? `<span class="dep ew"><i></i>east-west · calls api-svc for every page</span>`
			: podName?.startsWith("api")
				? `<span class="dep ew"><i></i>east-west · web calls it through api-svc</span>`
				: `<span class="dep off"><i></i>east-west · nothing to call</span>`,
	].join("");
	return `
	<div class="carthd">
		<span class="carttag">${tag}</span>
		<span class="cartsub">${esc(nodeName)} · u${u}</span>
		<span class="cartbtns">
			${pod ? btn("shut down · delete pod", { act: `halt|${podName}`, tiny: true }) : ""}
		</span>
	</div>
	<div class="cart">
		<div class="cscreen"><div class="kv">${rows.join("")}</div>${events ? `<div class="evhd">events</div><ul class="evs">${events}</ul>` : ""}</div>
		<div class="cartnote">
			<span class="cnhd">depends on</span>
			<div class="deps">${deps}</div>
		</div>
	</div>`;
}

/** The terminal is not re-rendered with the room, so typing survives every tick. It is only reset when the cart moves to a different pod. */
function syncTerminal(): void {
	if (!selMachine) return;
	const [nodeName, slotStr] = selMachine.split("|");
	const podName = slotsFor(nodeName)[Number(slotStr)] ?? null;
	const pod = podName ? sim.pods.get(podName) : undefined;
	const live = !!pod?.status?.containerStatuses?.[0]?.state?.running;
	const input = $("termcmd") as HTMLInputElement;
	if (podName !== termPod) {
		termPod = podName;
		$("termout").innerHTML = podName
			? `<span class="dim">attached to ${esc(podName)} · commands run inside its container</span>\n`
			: `<span class="dim">no pod on this machine · nothing to exec into</span>\n`;
		input.value = "";
	}
	$("termprompt").textContent = podName ? `${short(podName)} $` : "$";
	input.disabled = !live;
	input.placeholder = live
		? "type a command · cat, env, printenv, rm, sh -c, test, touch"
		: podName
			? "container not running · wait for it to come back"
			: "no pod on this machine";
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
	out.insertAdjacentHTML("beforeend", `<span class="cmd">$ kubectl exec ${esc(short(pod))} -- ${esc(line.trim())}</span>\n`);
	const res = await sim.exec(pod, argv);
	if (pod !== termPod) return; // the cart moved on while the command ran
	const raw = res.stdout + res.stderr;
	const body = esc(res.stdout) + (res.stderr ? `<span class="err">${esc(res.stderr)}</span>` : "");
	out.insertAdjacentHTML(
		"beforeend",
		`${body}${raw && !raw.endsWith("\n") ? "\n" : ""}<span class="dim">exit ${res.exitCode}</span>\n`,
	);
	if (argv[0] === "rm" && argv.includes("/tmp/healthy") && res.exitCode === 0) {
		out.insertAdjacentHTML(
			"beforeend",
			`<span class="note">the liveness probe reads that file every 2s · after 2 misses the kubelet restarts this container</span>\n`,
		);
	}
	out.scrollTop = out.scrollHeight;
}

// ==========================================================================
// the whiteboard — mounted on the wall to the left, and not part of the
// cluster. It is where the state of it gets read and written: the same
// apply/scale/load controls the desk used to hold, now pinned to a board.
// ==========================================================================

function runbookHtml(): string {
	const running = scenarios.find((x) => x.id === scenarioRunning);
	const status = running
		? `<div class="rbnow">
			<div class="rbnowhd"><span class="rbdot"></span>${esc(running.title)} <span class="dim">· step ${scenarioStepIdx + 1}/${running.steps.length}</span>
				<button class="wblink" type="button" data-act="scenario-stop">stop</button></div>
			<div class="rbblurb">${esc(running.blurb)}</div>
			<div class="rbstep">${esc(scenarioStepLabel)}</div>
			<div class="rbprog">${running.steps.map((_, i) => `<i class="${i < scenarioStepIdx ? "done" : i === scenarioStepIdx ? "on" : ""}"></i>`).join("")}</div>
		</div>`
		: "";
	const items = scenarios
		.map(
			(sc) => `
		<button class="rbitem ${sc.id === scenarioRunning ? "active" : ""}" type="button" data-act="scenario|${sc.id}" title="${esc(sc.blurb)}">
			<span class="rbt">${esc(sc.title)}</span>
		</button>`,
		)
		.join("");
	return `
	<div class="wbsec">
		<div class="wbtitle">runbook <span class="dim">· press one and watch it play out</span></div>
		${status}
		<div class="rblist">${items}</div>
	</div>`;
}

function deploymentsHtml(): string {
	const dep = sim.deployments.get(selDeploy);
	const replicas = dep?.spec?.replicas ?? 0;
	const ro = sim.rolloutOf(selDeploy);
	const strategy = sim.strategyOf(selDeploy);
	const image = dep?.spec?.template?.spec?.containers?.[0]?.image ?? "—";
	const roLine = !dep
		? `<span class="dim">no deployment named ${esc(selDeploy)} · apply a work order</span>`
		: ro && !ro.done
			? `<span class="warnt">rolling out</span> · ${ro.updated}/${ro.desired} updated · ${ro.available} available`
			: `<span class="okt">rolled out</span> · ${ro?.available ?? 0}/${ro?.desired ?? 0} available`;
	const images =
		selDeploy === "web" && dep
			? `<div class="wbfield"><span class="wbk">image</span><span class="seg3">${WEB_VERSIONS.map(
					(v) =>
						`<button class="segb ${v === image ? "on" : ""} ${v.includes("rc") ? "risky" : ""}" type="button" data-act="setimg|${v}" ${v === image ? 'aria-pressed="true"' : ""} title="${v.includes("rc") ? "a broken release candidate: it crashes on start" : `roll web to ${v}`}">${esc(v.split(":")[1])}</button>`,
				).join("")}</span></div>`
			: dep
				? `<div class="wbfield"><span class="wbk">image</span><span class="wbv">${esc(image)}</span></div>`
				: "";
	return `
	<div class="wbsec">
		<div class="wbtitle">deployments</div>
		<div class="wbfield"><span class="wbk">deploy</span><span class="seg3">
			<button class="segb ${selDeploy === "web" ? "on" : ""}" type="button" data-act="seldep|web">web</button>
			<button class="segb ${selDeploy === "api" ? "on" : ""}" type="button" data-act="seldep|api">api</button>
		</span></div>
		<div class="wbfield"><span class="wbk">replicas</span>
			<span class="wbstepper">
				<button class="wbstep" type="button" data-act="replicas|-1" aria-label="fewer replicas" ${!dep || replicas <= 0 ? "disabled" : ""}>−</button>
				<b>${replicas}</b>
				<button class="wbstep" type="button" data-act="replicas|1" aria-label="more replicas" ${!dep || replicas >= 8 ? "disabled" : ""}>+</button>
			</span>
		</div>
		${images}
		${dep ? `<div class="wbfield"><span class="wbk">strategy</span><span class="seg3">
			<button class="segb ${strategy === "RollingUpdate" ? "on" : ""}" type="button" data-act="strategy|RollingUpdate" title="replace pods a few at a time: maxSurge 1, maxUnavailable 1">rolling</button>
			<button class="segb ${strategy === "Recreate" ? "on" : ""}" type="button" data-act="strategy|Recreate" title="stop every old pod before starting any new one">recreate</button>
		</span></div>` : ""}
		<div class="wbstatus">${roLine}</div>
		${dep ? `<div class="wbrow"><button class="wblink" type="button" data-act="roll">kubectl rollout restart</button></div>` : ""}
	</div>`;
}

function whiteboardHtml(): string {
	const orders = presets
		.map((p) => {
			const titles: Record<string, string> = { p1: "web app", p2: "api only", p3: "full stack" };
			const lines: Record<string, string> = {
				p1: "web ×3 · nodeport :31000",
				p2: "api ×2 · clusterip",
				p3: "web ×3 · api ×2",
			};
			const active = p.id === sim.activePreset;
			return `
			<button class="wborder ${active ? "active" : ""}" type="button" data-act="card|${p.id}" aria-pressed="${active}">
				<span class="wbmark">${active ? "●" : "○"}</span>${titles[p.id]} <span class="dim">${lines[p.id]}</span>
			</button>`;
		})
		.join("");

	const avg = sim.avgLatency();
	const segs = [0.1, 20, 40, 80, 120].map((threshold, i) => seg(avg > threshold, i >= 3 ? "a" : "g"));

	let screen: string;
	if (readout === "pods") {
		const rows = [...sim.pods.values()]
			.sort((a, b) => (a.metadata?.name ?? "").localeCompare(b.metadata?.name ?? ""))
			.slice(0, 24)
			.map((p) => {
				const st = sim.podUiState(p);
				const status = p.spec?.nodeName
					? { ready: "Running", creating: "Starting", crashloop: "CrashLoop", terminating: "Terminating" }[st]
					: "Pending";
				const podName = p.metadata?.name ?? "";
				const machine = p.spec?.nodeName ? tagOf(podName) : "—";
				const cls = st === "crashloop" ? "err" : !p.spec?.nodeName || st === "creating" ? "warnt" : st === "terminating" ? "dim" : "";
				return `<tr class="${cls}"><td>${esc(short(podName))}</td><td>${status}</td><td>${sim.restartsOf(p)}</td><td>${esc(machine)}</td></tr>`;
			})
			.join("");
		screen = rows
			? `<table class="podt"><thead><tr><th>pod</th><th>status</th><th>rst</th><th>machine</th></tr></thead><tbody>${rows}</tbody></table>${
					sim.pods.size > 24 ? `<div class="dim">… +${sim.pods.size - 24} more</div>` : ""
				}`
			: `<span class="dim">no resources found · apply a work order</span>`;
	} else {
		const evs = sim.events
			.slice(0, 30)
			.map(
				(e) =>
					`<li class="${e.type === "Warning" ? "warnev" : ""}"><span class="evr">${esc(e.reason)}</span><span class="evo">${esc(short(e.object ?? ""))}</span><span class="evm">${esc(e.message)}</span></li>`,
			)
			.join("");
		screen = evs ? `<ul class="evs wide">${evs}</ul>` : `<span class="dim">no events yet</span>`;
	}

	return `
	<div class="wallboard">
		<div class="wbhead">
			<span class="wbname">the whiteboard</span>
			<span class="wbsub">where the cluster's state is read and written</span>
		</div>
		${runbookHtml()}
		<div class="wbsec">
			<div class="wbtitle">work orders <span class="dim">· kubectl apply -f</span></div>
			<div class="wblist">${orders}</div>
			<div class="wbactions">
				<button class="wblink accent" type="button" data-act="apply">apply -f</button>
				<button class="wblink" type="button" data-act="delete-f">delete -f</button>
			</div>
		</div>
		${deploymentsHtml()}
		<div class="wbsec">
			<div class="wbtitle">load <span class="dim">· in through rtr-0</span></div>
			<div class="wbfield"><span class="wbk">rate</span>
				<span class="wbstepper">
					<button class="wbstep" type="button" data-act="rps|-1" aria-label="fewer requests per second" ${sim.rps <= 0 ? "disabled" : ""}>−</button>
					<b>${sim.rps}</b> req/s
					<button class="wbstep" type="button" data-act="rps|1" aria-label="more requests per second" ${sim.rps >= 20 ? "disabled" : ""}>+</button>
				</span>
				<button class="wblink accent" type="button" data-act="burst">burst ×25</button>
			</div>
			<div class="wbfield"><span class="wbk">latency</span><div class="hbar">${segs.join("")}</div><span class="wbv">${avg.toFixed(0)}ms</span></div>
			<div class="wbfield"><span class="wbk">served</span><span class="wbv">${sim.stats.ok} ok · <span class="${sim.stats.err > 0 ? "err" : "dim"}">${sim.stats.err} err</span> · <span class="dim">${eastWest} east-west · last ${esc(lastHitPod === "—" ? "—" : short(lastHitPod))}</span></span></div>
		</div>
		<div class="wbscreen">
			<div class="wbtabs" role="tablist">
				<button class="wbtab ${readout === "pods" ? "on" : ""}" type="button" role="tab" aria-selected="${readout === "pods"}" data-act="readout|pods">get pods</button>
				<button class="wbtab ${readout === "events" ? "on" : ""}" type="button" role="tab" aria-selected="${readout === "events"}" data-act="readout|events">get events</button>
			</div>
			<div class="biglcd wbtable">${screen}</div>
		</div>
	</div>`;
}

// ==========================================================================
// cabling — measured off the DOM, because a lead that misses its port is noise
//
// Two kinds of run. A lead that stays inside one rack is dressed out to that
// rack's vertical manager and back in at the height it is wanted. A lead that
// leaves goes out to the manager, up to the overhead ladder, along its own
// tier — one per fabric, so the bundles do not merge — and down the manager of
// the rack it is going to.
// ==========================================================================

type LeadKind = "net" | "fab" | "mgmt" | "stor" | "wan" | "pw" | "prog";

interface Lead {
	key: string;
	from: string;
	to: string;
	kind: LeadKind;
	/** Cross-rack leads ride the ladder; the rest are dressed inside one rack. */
	tray?: boolean;
}

/** Which tier of the ladder each fabric runs on, counting upward from the racks. */
const TIER: Record<LeadKind, number> = { fab: 0, mgmt: 1, stor: 2, wan: 3, net: 0, pw: 0, prog: 0 };

function leads(): Lead[] {
	const out: Lead[] = [];
	// the network rack's own patching: in at the router, through the firewall,
	// into the core switch, with the name server hanging off it
	out.push({ key: "wan", from: "demarc-p", to: "rtr-wan", kind: "wan" });
	out.push({ key: "rtr", from: "rtr-lan", to: "fw-in", kind: "wan" });
	out.push({ key: "fw", from: "fw-out", to: "core-fw", kind: "wan" });
	out.push({ key: "dns", from: "dns-p", to: "core-dns", kind: "fab" });
	// the array is on the fabric like everything else: reads ride the same wires
	out.push({ key: "stor:0", from: "nas-p0", to: "core-nas0", kind: "stor", tray: true });
	out.push({ key: "stor:1", from: "nas-p1", to: "core-nas1", kind: "stor", tray: true });
	// the control plane is on the management network only
	out.push({ key: "mgmt:cp", from: "cp-mg", to: "mgsw-cp", kind: "mgmt", tray: true });

	nodeNames().forEach((nodeName, idx) => {
		const powered = sim.isPowered(nodeName);
		const slots = slotsFor(nodeName);
		for (let i = 0; i < SERVERS_PER_RACK; i++) {
			// power is on every machine whether it is running or not — that is the point
			out.push({ key: `pw:${nodeName}:${i}`, from: `pwr-${nodeName}-${i}`, to: `out-${nodeName}-${i}`, kind: "pw" });
			const name = slots[i];
			if (!name || !powered) continue;
			out.push({ key: `net:${name}`, from: `nic-${nodeName}-${i}`, to: `tor-${nodeName}-${i}`, kind: "net" });
		}
		if (powered) {
			out.push({ key: `fab:${nodeName}`, from: `up-${nodeName}`, to: `core-${idx}`, kind: "fab", tray: true });
			// both node agents watch the apiserver, and neither is in the data path
			out.push({ key: `mgmt:${nodeName}`, from: `kl-mg-${nodeName}`, to: `mgsw-${idx}`, kind: "mgmt", tray: true });
			out.push({ key: `mgmt:kp:${nodeName}`, from: `kp-mg-${nodeName}`, to: `mgsw-kp-${idx}`, kind: "mgmt", tray: true });
			// kube-proxy programs the bridge; it does not forward through it
			out.push({ key: `prog:${nodeName}`, from: `kp-prog-${nodeName}`, to: `br-${nodeName}`, kind: "prog" });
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

function drawCables(): void {
	pathByKey.clear();
	const root = document.querySelector<HTMLElement>(".floorplate");
	const svg = document.getElementById("rowcab") as unknown as SVGSVGElement | null;
	if (!root || !svg) return;
	const r = root.getBoundingClientRect();
	for (const layer of [svg, document.getElementById("rowpulse")]) {
		layer?.setAttribute("width", String(root.scrollWidth));
		layer?.setAttribute("height", String(root.scrollHeight));
	}
	const rel = (el: Element) => {
		const b = el.getBoundingClientRect();
		return { x: b.left - r.left + b.width / 2, y: b.top - r.top + b.height / 2 };
	};
	const at = (id: string) => {
		const el = document.getElementById(id);
		return el ? rel(el) : null;
	};
	/** The vertical manager belonging to whatever rack this port is bolted into. */
	const mgrOf = (id: string): number | null => {
		const holder = document.getElementById(id)?.closest(".rack, .demarc");
		const m = holder?.querySelector(".rkmgr") ?? holder;
		return m ? rel(m).x : null;
	};
	// the overhead ladder: one tier per fabric, in the clear space above the racks
	const firstRack = root.querySelector(".rack");
	const ladderBase = firstRack ? firstRack.getBoundingClientRect().top - r.top - 12 : 14;

	const frag: string[] = [];
	for (const l of leads()) {
		const a = at(l.from);
		const b = at(l.to);
		if (!a || !b) continue;
		const mxA = mgrOf(l.from);
		const mxB = mgrOf(l.to);
		let d: string;
		if (l.tray && mxA !== null && mxB !== null) {
			const y = ladderBase - TIER[l.kind] * 9;
			d = dressed([a, { x: mxA, y: a.y }, { x: mxA, y }, { x: mxB, y }, { x: mxB, y: b.y }, b]);
		} else if (mxA !== null) {
			// short slack lead through the manager, with the sag a cable actually has
			const drop = 6 + Math.abs(a.y - b.y) * 0.12;
			d = `M${a.x.toFixed(1)} ${a.y.toFixed(1)} C ${mxA.toFixed(1)} ${(a.y + drop).toFixed(1)}, ${mxA.toFixed(1)} ${(b.y + drop).toFixed(1)}, ${b.x.toFixed(1)} ${b.y.toFixed(1)}`;
		} else {
			d = dressed([a, b]);
		}
		const lit = selMachine ? litFor(l.key) : false;
		frag.push(`<path class="lead ${l.kind} ${lit ? "lit" : ""}" data-lead="${l.key}" d="${d}"/>`);
	}
	svg.innerHTML = frag.join("");
	svg.classList.toggle("focus", selMachine !== null);
	svg.querySelectorAll<SVGPathElement>("path[data-lead]").forEach((el) => {
		pathByKey.set(el.getAttribute("data-lead")!, el);
	});
}

/** The leads the machine under the crash cart depends on, and nothing else. */
function litFor(key: string): boolean {
	if (!selMachine) return false;
	const [nodeName, slotStr] = selMachine.split("|");
	const slot = Number(slotStr);
	const podName = slotsFor(nodeName)[slot];
	if (key === `pw:${nodeName}:${slot}`) return true;
	if (key === `mgmt:${nodeName}` || key === `mgmt:kp:${nodeName}`) return true;
	if (!podName) return false;
	return (
		key === `net:${podName}` ||
		key === `fab:${nodeName}` ||
		key === `prog:${nodeName}` ||
		key === "fw" ||
		key === "rtr" ||
		key === "wan"
	);
}

// ==========================================================================
// pulses — a request, followed through every box it actually passes through
// ==========================================================================

const reduceMotion = window.matchMedia("(prefers-reduced-motion: reduce)").matches;

/**
 * One dot, along one lead. `reverse` runs it against the direction it was drawn.
 * The lead is looked up by key on every frame rather than held: the room
 * re-renders while a packet is still crossing it, and a packet should not be
 * cancelled just because the cable it is on was redrawn under it.
 */
function spawnPulse(key: string, reverse: boolean, delayMs: number, color: string, dur = 150): void {
	if (reduceMotion || !pulsesEnabled) return;
	if (!pathByKey.has(key)) return;
	window.setTimeout(() => {
		const layer = document.getElementById("rowpulse");
		if (!layer || !pathByKey.has(key)) return;
		const dot = document.createElementNS("http://www.w3.org/2000/svg", "circle");
		dot.setAttribute("r", "3");
		dot.setAttribute("fill", color);
		dot.setAttribute("class", "pulsedot");
		layer.appendChild(dot);
		const t0 = performance.now();
		const step = (now: number) => {
			const el = pathByKey.get(key);
			const t = Math.min(1, (now - t0) / dur);
			if (!el || !dot.isConnected) {
				dot.remove();
				return;
			}
			const p = el.getPointAtLength((reverse ? 1 - t : t) * el.getTotalLength());
			dot.setAttribute("cx", String(p.x));
			dot.setAttribute("cy", String(p.y));
			if (t < 1) requestAnimationFrame(step);
			else dot.remove();
		};
		requestAnimationFrame(step);
	}, delayMs);
}

/** A packet down a series of leads, one hop after the other. Returns the end time. */
function pulseChain(hops: Array<[string, boolean]>, startMs: number, color: string, hop = 150): number {
	let t = startMs;
	for (const [key, reverse] of hops) {
		spawnPulse(key, reverse, t, color, hop);
		t += hop;
	}
	return t;
}

function flash(id: string, ms = 220): void {
	const el = document.getElementById(id);
	if (!el) return;
	el.classList.add("hot");
	window.setTimeout(() => el.classList.remove("hot"), ms);
}

/** A packet from outside: white. One pod calling another: amber. */
const NORTH_SOUTH = "#ffffff";
const EAST_WEST = "#ffd79a";

function onPulse(info: PulseInfo): void {
	if (!info.podName) return;
	const hops = info.internal ? eastWestHops(info) : northSouthHops(info);
	if (hops.length === 0) return;
	const colour = info.internal ? EAST_WEST : NORTH_SOUTH;
	const end = pulseChain(hops, 0, colour);
	flash(`vip-${info.podName}`);
	const back: Array<[string, boolean]> = hops.map(([k, rev]) => [k, !rev] as [string, boolean]).reverse();
	pulseChain(back, end + 40, info.ok ? colour : "#ffb3a0");
}

/**
 * In off the street: through the router, past the firewall, across the fabric,
 * down the rack it landed in, and into the machine that answered.
 */
function northSouthHops(info: PulseInfo): Array<[string, boolean]> {
	lastHitPod = info.podName!;
	const node = info.nodeName ?? sim.pods.get(info.podName!)?.spec?.nodeName;
	const podNode = machineOf(info.podName!)?.node;
	if (!node) return [];
	const hops: Array<[string, boolean]> = [
		["wan", false],
		["rtr", false],
		["fw", false],
		[`fab:${node}`, true],
	];
	// kube-proxy may send it on to a pod in a different rack, which is the whole
	// reason the fabric is drawn: that hop is a real one across the room.
	if (podNode && podNode !== node) hops.push([`fab:${podNode}`, false]);
	hops.push([`net:${info.podName}`, true]);
	return hops;
}

/**
 * East-west: one pod calling another through a Service. It never goes near the
 * router or the firewall — it leaves the calling machine, hits its own rack's
 * bridge, and if the pod that answers is in another rack it crosses the fabric
 * to get there. Two pods on the same node never leave the bridge at all, which
 * is the cheapest hop in Kubernetes and looks it.
 */
function eastWestHops(info: PulseInfo): Array<[string, boolean]> {
	eastWest++;
	const from = info.fromPodName!;
	const fromNode = machineOf(from)?.node;
	const toNode = machineOf(info.podName!)?.node;
	if (!fromNode || !toNode) return [];
	// the rule that picked the endpoint is programmed on the calling pod's machine
	flash(`kp-lamp-${fromNode}`, 260);
	const hops: Array<[string, boolean]> = [[`net:${from}`, false]];
	if (fromNode !== toNode) {
		hops.push([`fab:${fromNode}`, false]);
		hops.push([`fab:${toNode}`, true]);
	}
	hops.push([`net:${info.podName}`, true]);
	return hops;
}

/** A machine reading its image off the array, across the fabric that serves it. */
function pulsePulls(): void {
	for (const pod of pullingPods()) {
		const name = pod.metadata?.name;
		const node = pod.spec?.nodeName;
		if (!name || !node || !pathByKey.has(`net:${name}`)) continue;
		pulseChain(
			[
				["stor:0", false],
				[`fab:${node}`, false],
				[`net:${name}`, false],
			],
			0,
			"#7089a0",
			170,
		);
	}
}

// ==========================================================================
// render loop
// ==========================================================================

// ==========================================================================
// the jump strip — the row is far wider than any screen, a phone most of all
// ==========================================================================

function jumpTargets(): Array<{ key: string; label: string }> {
	return [
		{ key: "net", label: "network" },
		{ key: "cp", label: "control" },
		...nodeNames().map((n) => ({ key: n, label: n })),
		{ key: "nas", label: "array" },
	];
}

function jumpEl(key: string): HTMLElement | null {
	if (key === "net") return document.querySelector(".netrack");
	if (key === "cp") return document.querySelector(".cprack");
	if (key === "nas") return document.querySelector(".nasrack");
	return document.querySelector(`.rack[data-node="${CSS.escape(key)}"]`);
}

function jumpHtml(): string {
	return jumpTargets()
		.map((t) => {
			const node = sim.nodes.has(t.key);
			const tone = node ? (!sim.isPowered(t.key) ? "dark" : sim.isCordoned(t.key) ? "cord" : "") : "";
			const faults = node ? sim.podsOnNode(t.key).filter((p) => sim.podUiState(p) === "crashloop").length : 0;
			return `<button class="jb ${tone} ${t.key === jumpActive ? "on" : ""}" type="button" data-act="jump|${esc(t.key)}" data-jump="${esc(t.key)}">${esc(t.label)}${faults > 0 ? `<i class="jf">${faults}</i>` : ""}</button>`;
		})
		.join("");
}

function scrollToRack(key: string): void {
	const el = jumpEl(key);
	const sc = document.querySelector<HTMLElement>(".hallscroll");
	if (!el || !sc) return;
	const left = el.offsetLeft - Math.max(0, (sc.clientWidth - el.offsetWidth) / 2);
	sc.scrollTo({ left, behavior: reduceMotion ? "auto" : "smooth" });
}

/** Light the rack nearest the middle of the view, without re-rendering the room. */
function updateJumpActive(): void {
	const sc = document.querySelector<HTMLElement>(".hallscroll");
	if (!sc) return;
	const mid = sc.scrollLeft + sc.clientWidth / 2;
	let best = "";
	let bestD = Infinity;
	for (const t of jumpTargets()) {
		const el = jumpEl(t.key);
		if (!el) continue;
		const d = Math.abs(el.offsetLeft + el.offsetWidth / 2 - mid);
		if (d < bestD) {
			bestD = d;
			best = t.key;
		}
	}
	if (best === jumpActive) return;
	jumpActive = best;
	document.querySelectorAll<HTMLElement>(".jb").forEach((b) => b.classList.toggle("on", b.dataset.jump === best));
}

const narrow = window.matchMedia("(max-width: 900px)");

function setView(next: "room" | "board"): void {
	view = next;
	document.body.dataset.view = next;
	document.querySelectorAll<HTMLElement>(".mobtab").forEach((b) => {
		b.setAttribute("aria-pressed", String(b.dataset.act === `view|${next}`));
	});
	// the room was display:none while hidden, so every lead has to be measured again
	if (next === "room") requestAnimationFrame(() => {
		drawCables();
		updateJumpActive();
	});
}

function render(): void {
	if (sim.nodes.size === 0) return;
	$("wall").innerHTML = whiteboardHtml();
	$("statusbar").innerHTML = statusBarHtml();
	$("dcrow").innerHTML =
		demarcHtml() +
		networkRackHtml() +
		controlRackHtml() +
		nodeNames().map((n, i) => rackHtml(n, i)).join("") +
		nasHtml();
	$("dcrow").classList.toggle("frozen", sim.frozen);
	const jh = jumpHtml();
	if (jh !== lastJumpHtml) {
		$("jump").innerHTML = jh;
		lastJumpHtml = jh;
	}
	if (selMachine) {
		$("cart").innerHTML = crashCartHtml();
		syncTerminal();
	}
	syncModals();
	requestAnimationFrame(drawCables);
}

/** Shows/hides the crash-cart and info modals, and the shared backdrop behind them. */
function syncModals(): void {
	const cartOpen = !!selMachine;
	$("cartModal").hidden = !cartOpen;
	$("infoModal").hidden = !infoOpen;
	$("aboutModal").hidden = !aboutOpen;
	$("modalBackdrop").hidden = !(cartOpen || infoOpen || aboutOpen);
	if (!cartOpen) termPod = null;
	$("infobtn").setAttribute("aria-expanded", String(infoOpen));
	$("aboutbtn").setAttribute("aria-expanded", String(aboutOpen));
}

function scheduleRender(): void {
	if (renderQueued) return;
	renderQueued = true;
	const wait = Math.max(0, 90 - (Date.now() - lastRender));
	window.setTimeout(() => {
		renderQueued = false;
		lastRender = Date.now();
		render();
	}, wait);
}

// ==========================================================================
// interactions
// ==========================================================================

// ==========================================================================
// the runbook — each entry is a list of steps calling the same Sim methods the
// whiteboard's own controls call; nothing here is a scenario-only API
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

function stopScenario(): void {
	scenarioToken++;
	scenarioCancelSleep?.();
	scenarioCancelSleep = null;
	const interrupted = scenarios.find((x) => x.id === scenarioRunning);
	scenarioRunning = null;
	scenarioStepLabel = "";
	scheduleRender();
	// an interruption must not leave its half-finished effects (a dark rack, a
	// broken image) as hidden state for whatever the user does next
	if (interrupted?.restore) {
		void Promise.resolve()
			.then(() => interrupted.restore!(sim))
			.catch(() => undefined);
	}
}

async function runScenario(scenario: Scenario): Promise<void> {
	if (scenarioRunning) stopScenario();
	const token = ++scenarioToken;
	scenarioRunning = scenario.id;
	for (const [i, step] of scenario.steps.entries()) {
		if (token !== scenarioToken) return;
		scenarioStepIdx = i;
		scenarioStepLabel = step.label;
		scheduleRender();
		try {
			await step.run(sim);
		} catch {
			// a step reaching into state that has already moved on is fine to skip
		}
		if (token !== scenarioToken) return;
		await scenarioSleep(step.holdMs);
	}
	if (token !== scenarioToken) return;
	scenarioRunning = null;
	scenarioStepLabel = "";
	scheduleRender();
}

function handleAction(act: string): void {
	const [verb, a, b] = act.split("|");
	switch (verb) {
		case "freeze": sim.toggleFreeze(); break;
		case "card": sim.selectPreset(a); break;
		case "apply": void sim.applyPreset(sim.activePreset); break;
		case "delete-f": void sim.deletePreset(sim.activePreset); break;
		case "seldep": selDeploy = a; scheduleRender(); break;
		case "roll": void sim.rolloutRestart(selDeploy); break;
		case "setimg": if (a !== sim.webImage()) void sim.setWebImage(a); break;
		case "strategy": if (a !== sim.strategyOf(selDeploy)) void sim.setStrategy(selDeploy, a as "RollingUpdate" | "Recreate"); break;
		case "readout": readout = a as "pods" | "events"; scheduleRender(); break;
		case "scenario": {
			const sc = scenarios.find((x) => x.id === a);
			if (sc) void runScenario(sc);
			// on a phone, go and watch it happen
			if (sc && narrow.matches) setView("room");
			break;
		}
		case "scenario-stop": stopScenario(); break;
		case "view": setView(a === "board" ? "board" : "room"); break;
		case "jump": scrollToRack(a); break;
		case "exec-run": void runInTerminal(act.slice("exec-run|".length)); break;
		case "schedmode": sim.setSchedAuto(!sim.schedAuto); break;
		case "cordon": void sim.setCordon(a, !sim.isCordoned(a)); break;
		case "drain": void sim.drainNode(a); break;
		case "power": void sim.setNodePower(a, !sim.isPowered(a)); break;
		// pressing the button on the bezel: a shutdown, or a boot
		case "halt": void sim.killPod(a); break;
		case "boot": if (a && b) void sim.bindPod(b, a); break;
		case "burst": sim.burst(); break;
		case "deselect": selMachine = null; render(); break;
		case "replicas": {
			const cur = sim.deployments.get(selDeploy)?.spec?.replicas ?? 0;
			void sim.setReplicas(selDeploy, Math.max(0, Math.min(8, cur + Number(a))));
			break;
		}
		case "rps": sim.setRps(Math.max(0, sim.rps + Number(a))); break;
		case "close-modals": selMachine = null; infoOpen = false; aboutOpen = false; render(); break;
		case "pulses": pulsesEnabled = !pulsesEnabled; scheduleRender(); break;
	}
}

function initRoom(simulator: Sim): void {
	sim = simulator;
	sim.onChange(scheduleRender);
	sim.onPulse(onPulse);
	document.addEventListener("click", (e) => {
		const target = e.target as HTMLElement;
		const act = target.closest<HTMLElement>("[data-act]");
		if (act?.dataset.act) {
			handleAction(act.dataset.act);
			return;
		}
		// clicking the machine itself wheels the crash cart to it
		const machine = target.closest<HTMLElement>("[data-sel]");
		if (machine?.dataset.sel) {
			selMachine = selMachine === machine.dataset.sel ? null : machine.dataset.sel;
			render();
		}
	});
	$("termform").addEventListener("submit", (e) => {
		e.preventDefault();
		const input = $("termcmd") as HTMLInputElement;
		const line = input.value;
		input.value = "";
		void runInTerminal(line);
	});
	$("infobtn").addEventListener("click", () => {
		infoOpen = !infoOpen;
		aboutOpen = false;
		selMachine = null;
		render();
	});
	$("aboutbtn").addEventListener("click", () => {
		aboutOpen = !aboutOpen;
		infoOpen = false;
		selMachine = null;
		render();
	});
	document.addEventListener("keydown", (e) => {
		if (e.key === "Escape" && (selMachine || infoOpen || aboutOpen)) handleAction("close-modals");
	});
	window.addEventListener("resize", () => requestAnimationFrame(drawCables));
	// a lead measured before the row is scrolled is a lead in the wrong place
	document.querySelector(".hallscroll")?.addEventListener("scroll", () =>
		requestAnimationFrame(() => {
			drawCables();
			updateJumpActive();
		}),
	);
	setView(view);
	if (document.fonts) void document.fonts.ready.then(() => requestAnimationFrame(drawCables));
	// booting machines tick their own progress; keep the room moving while they do
	window.setInterval(() => {
		if ([...sim.pods.values()].some((p) => sim.podUiState(p) !== "ready")) scheduleRender();
	}, 500);
	// and while one is reading its image, show the reads crossing the fabric
	window.setInterval(pulsePulls, 700);
}

async function main(): Promise<void> {
	const simulator = new Sim();
	initRoom(simulator);
	await simulator.boot();
	// Start with the full stack racked, and only open the front door once the
	// web tier can answer — otherwise the first second is all errors.
	await simulator.applyPreset("p3");
	await simulator.waitForEndpoints("web-svc");
	simulator.setRps(2);
}

void main();
