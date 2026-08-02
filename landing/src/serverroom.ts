// ==========================================================================
// the server room — a rack is a node, a server is a pod
//
// The app next door is a metaphor: the cluster as a tape-driven audio machine,
// where an image is a tape and a pod is a tape playing. This page is the other
// direction the studies explored (`src/serverracks.ts`, family "server racks"),
// built for real against the same simulator — and it is barely a metaphor at
// all. Kubernetes does run on racks of servers. The only liberty taken is one
// of scale: a node is actually one machine, and here it is a whole rack, which
// promotes a pod from a process to a box you can put your hands on.
//
// Two rules make the room carry information rather than merely look like a
// datacentre, and both are load-bearing here because the state is live:
//
//   1. Every server is already racked. Hardware does not appear when you
//      schedule; capacity is bolted in, powered down and waiting. Scheduling a
//      pod is picking one of those machines and pressing its power button, so
//      an unscheduled pod is a boot request with no server against its name,
//      cordon means "no more power-ons in this rack", and drain means "shut
//      these down". The power buttons on the bezels are wired: press one on a
//      running machine and the pod is deleted; press one on an idle machine
//      and the oldest boot request is bound to that rack.
//
//   2. Every cable is a dependency, and it is drawn from the real port to the
//      real socket. The link to the top-of-rack switch is the pod network and
//      it exists only for machines that are on; the uplink is the road back to
//      the control plane; the power lead is on every server whether it is
//      running or not — because switched off is not the same as unplugged.
//      Requests run down the link as pulses of light, out of the switch into
//      the machine that served them and back.
// ==========================================================================

import "@ambientcss/css/ambient.css";
import "@ambientcss/components/styles.css";
import "./style.css";
import "./serverroom.css";

import type { V1Pod } from "@ngrok/webernetes";
import { Sim, type PulseInfo } from "./sim";
import { presets } from "./manifests";
import { btn, esc, knobHtml, led, mdot, rocker, seg } from "./widgets";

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

type SrvState = "up" | "boot" | "fault" | "halt" | "off";

let sim: Sim;
let selDeploy = "web";
let lastHitPod = "—";
let renderQueued = false;
let lastRender = 0;

/** Sticky machine assignment per rack, so a pod does not hop U to U on re-render. */
const slotMaps = new Map<string, Array<string | null>>();
/** Cable paths by key, so a request can be animated along the lead it really used. */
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

function machineOf(podName: string): string {
	for (const [nodeName, slots] of slotMaps) {
		const i = slots.indexOf(podName);
		if (i >= 0) return assetTag(nodeName, SERVERS_PER_RACK - i);
	}
	return "—";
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

// ==========================================================================
// the rack, and the things either end of the row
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

	const face = pod
		? `<span class="sname">${esc(short(pod.metadata?.name ?? ""))}</span>
		   <span class="simg">${esc(pod.spec?.containers?.[0]?.image ?? "—")}${st === "fault" ? ` · ${restarts} restarts` : ""}</span>`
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
		<div class="srv ${st}" title="${pod ? `${esc(pod.metadata?.name ?? "")} · ${tag} · ${STATE_WORD[st]}` : `${tag} · racked, powered off`}">
			<i class="ear l"></i>
			<div class="bays"><i></i><i></i></div>
			<div class="srvface">${face}</div>
			<div class="lamps"><i class="pwr"></i><i class="st"></i></div>
			${power}
			<div class="ports3">
				<i class="pt nic" id="nic-${id}"></i>
				<i class="pt none"></i>
				<i class="pt pw" id="pwr-${id}"></i>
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

	const units = Array.from({ length: SERVERS_PER_RACK }, (_, i) => serverHtml(nodeName, i, powered, cordoned)).join("");
	const ports = slots
		.map((name, i) => {
			const st = srvState(name ? sim.pods.get(name) : undefined, powered);
			const cls = st === "up" ? "on" : st === "off" ? "" : "amber";
			return `<i class="${cls}" id="tor-${nodeName}-${i}"></i>`;
		})
		.join("");
	const outlets = slots.map((name, i) => `<i class="${name && powered ? "on" : ""}" id="out-${nodeName}-${i}"></i>`).join("");
	const draw = powered ? (SERVERS_PER_RACK - on) * IDLE_WATTS + on * BUSY_WATTS : 0;

	return `
	<div class="rack ${powered ? "" : "dark"} ${cordoned ? "cordoned" : ""}" data-node="${esc(nodeName)}">
		<div class="rkhead">
			<span class="rknm">${mdot(powered && ready ? "var(--ok)" : "var(--ink-mute)")}${esc(nodeName)}</span>
			<span class="rkz">${zoneOf(idx)}</span>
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
				<div class="tor">
					<span class="torname">tor</span>
					<div class="ports">${ports}</div>
					<i class="uplinkport" id="up-${nodeName}"></i>
				</div>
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

/** The control plane is a rack like any other, and every other rack answers to it. */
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
	const spine = [...sim.nodes.keys()]
		.sort()
		.map((n, i) => `<i class="${sim.isPowered(n) ? "on" : ""}" id="spine-${i}"></i>`)
		.join("");
	return `
	<div class="rack cprack ${live ? "" : "dark"}">
		<div class="rkhead"><span class="rknm">control</span><span class="rkz">eu-1a</span></div>
		<div class="rkctl">
			<div class="lcd" style="flex:1;">rev ${sim.etcdRev} <span class="dim">·</span> leader cp-0</div>
			${btn("stop the clock", { act: "freeze", on: sim.frozen, tiny: true })}
		</div>
		<div class="rkbody">
			<div class="rkpost l"></div>
			<div class="rkstack">
				<div class="tor"><span class="torname">spine</span><div class="ports">${spine}</div></div>
				${units}
				<div class="rkpdu"><span class="pdunm">pdu</span><div class="outlets"><i class="on"></i><i class="on"></i><i class="on"></i></div><span class="pduval">640w</span></div>
			</div>
			<div class="rkpost r"></div>
			<div class="rkmgr"></div>
		</div>
		<div class="rkfoot"><span>3/3 powered</span><span>${live ? "quorum" : "clock stopped"}</span></div>
	</div>`;
}

/** Storage is not inside a node, and drawing it inside one would be a lie. */
function storageShelfHtml(): string {
	return `
	<div class="shelf">
		<div class="rkhead"><span class="rknm">array</span><span class="rkz">csi</span></div>
		<div class="rkctl"><span class="shelfnote">no claims in this cluster</span></div>
		<div class="shelfbody">
			<div class="disks">${Array.from({ length: 12 }, () => `<i></i>`).join("")}</div>
			<span class="shelflab">spindles</span>
			<div class="pvs">
				<span class="pvrow"><i class="pt none"></i>no persistentvolumeclaims</span>
				<span class="pvrow"><i class="pt none"></i>nothing bound</span>
			</div>
		</div>
		<div class="rkfoot"><span>0 bound</span><span>racked · idle</span></div>
	</div>`;
}

/** Pods the scheduler has not put a machine against yet. */
function bootQueueHtml(): string {
	const pending = sim.pendingPods();
	const idle = [...sim.nodes.keys()]
		.filter((n) => sim.isPowered(n))
		.reduce((n, name) => n + SERVERS_PER_RACK - slotsFor(name).filter(Boolean).length, 0);
	if (pending.length === 0) {
		return `
		<span class="bqlab quiet">boot requests</span>
		<span class="bqnote">none · every pod has a machine · ${idle} machines idle and ready to boot</span>
		<div class="cl bqmode">${rocker(sim.schedAuto, "schedmode", "auto", "man", "scheduler presses the buttons, or you do")}<span class="lbl">scheduler · auto/man</span></div>`;
	}
	const chips = pending
		.slice(0, 4)
		.map(
			(p) =>
				`<span class="bq"><i></i>${esc(short(p.metadata?.name ?? ""))} <span class="dim">·</span> ${esc(p.spec?.containers?.[0]?.image ?? "")}</span>`,
		)
		.join("");
	return `
	<span class="bqlab">boot requests</span>
	${chips}
	${pending.length > 4 ? `<span class="bq more">+${pending.length - 4} more</span>` : ""}
	<span class="bqnote">no machine assigned · ${idle} idle machines could take it · press a power button</span>
	<div class="cl bqmode">${rocker(sim.schedAuto, "schedmode", "auto", "man", "scheduler presses the buttons, or you do")}<span class="lbl">scheduler · auto/man</span></div>`;
}

// ==========================================================================
// the desk — the operator's end of the room, and not part of the cluster
// ==========================================================================

function deskHtml(): string {
	const cards = presets
		.map((p) => {
			const titles: Record<string, string> = { p1: "web app", p2: "api only", p3: "full stack" };
			const lines: Record<string, string> = {
				p1: "web ×3 · web-svc :80 nodeport",
				p2: "api ×2 · api-svc :8080 clusterip",
				p3: "web ×3 · api ×2 · 2 services",
			};
			return `
			<button class="mcard ${p.id === "p2" ? "api" : ""} ${p.id === sim.activePreset ? "active" : ""} amb-surface-darker amb-groove" type="button" data-act="card|${p.id}">
				<div class="mh"><i></i>${titles[p.id]}</div>${lines[p.id]}
			</button>`;
		})
		.join("");

	const dep = sim.deployments.get(selDeploy);
	const replicas = dep?.spec?.replicas ?? 0;
	const scaleLcd = dep
		? `deploy <span class="dim">·</span> ${esc(selDeploy)} <span class="dim">·</span> replicas ${replicas}`
		: `<span class="dim">no deploy · apply a card</span>`;

	const avg = sim.avgLatency();
	const segs = [0.1, 20, 40, 80, 120].map((threshold, i) => seg(avg > threshold, i >= 3 ? "a" : "g"));

	const rows = [...sim.pods.values()]
		.sort((a, b) => (a.metadata?.name ?? "").localeCompare(b.metadata?.name ?? ""))
		.slice(0, 5)
		.map((p) => {
			const st = sim.podUiState(p);
			const status = { ready: "Running", creating: "ContainerCreating", crashloop: "CrashLoopBackOff", terminating: "Terminating" }[st];
			const podName = p.metadata?.name ?? "";
			const name = podName.padEnd(23);
			const ready = (st === "ready" ? "1/1" : "0/1").padEnd(6);
			const stat = (p.spec?.nodeName ? status : "Pending").padEnd(19);
			const machine = p.spec?.nodeName ? machineOf(podName) : "no machine";
			const line = `${esc(name)}${ready}${stat}${machine}`;
			return st === "crashloop" ? `<span class="err">${line}</span>` : line;
		});
	const total = sim.pods.size;
	const more = total > 5 ? `<span class="dim">… +${total - 5} more</span>\n` : "";
	const table =
		rows.length > 0
			? `${rows.join("\n")}\n${more}<span class="dim">${total} pods · ${sim.qps().toFixed(1)} req/s · last served by ${esc(lastHitPod === "—" ? "—" : short(lastHitPod))}</span>`
			: `<span class="dim">no resources found · press apply -f</span>`;

	return `
	<div class="unit console">
		<div class="panel ambient amb-surface amb-chamfer amb-elevation-1">
			<div class="crow">
				<div class="u-name">${mdot("var(--accent)")}<span class="name">the desk</span></div>
				<span class="subname">operator console · not part of the cluster</span>
				<span class="subname" style="margin-left:auto;">${sim.nodes.size} racks · ${sim.nodes.size * SERVERS_PER_RACK} machines racked</span>
			</div>
			<div class="hair"></div>
			<div class="crow">
				<div class="cgroup amb-surface-darker amb-groove" style="width:250px;">
					<span class="gt">work orders · apply -f</span>
					<div class="cardstack">${cards}</div>
					<div class="hg" style="gap:7px;">
						${btn("apply -f", { act: "apply", accent: true })}
						${btn("delete -f", { act: "delete-f" })}
					</div>
				</div>
				<div class="cgroup amb-surface-darker amb-groove" style="width:270px;">
					<span class="gt">deployments · how many machines</span>
					<div class="lcd">${scaleLcd}</div>
					<div class="hg" style="gap:12px;">
						<div class="cl">
							${knobHtml({ value: replicas, min: 0, max: 8, act: "replicas", ariaLabel: "replicas", size: "mid" })}
							<span class="lbl">replicas</span>
						</div>
						<div class="cl" style="gap:6px;">
							${btn("web", { act: "seldep|web", on: selDeploy === "web", tiny: true })}
							${btn("api", { act: "seldep|api", on: selDeploy === "api", tiny: true })}
						</div>
						<div class="cl" style="gap:6px;margin-left:auto;">
							${btn("roll", { act: "roll", disabled: !dep })}
							${selDeploy === "web" && dep ? btn(`img → ${esc(sim.nextWebImage().split(":")[1])}`, { act: "img-toggle", title: `rolling update to ${esc(sim.nextWebImage())}` }) : ""}
						</div>
					</div>
				</div>
				<div class="cgroup amb-surface-darker amb-groove" style="width:262px;">
					<span class="gt">load · through the nodeport</span>
					<div class="hg" style="gap:12px;">
						<div class="cl">
							${knobHtml({ value: sim.rps, min: 0, max: 20, act: "rps", ariaLabel: "requests per second", size: "mid" })}
							<span class="lbl">req/s · ${sim.rps}</span>
						</div>
						<div class="cl" style="gap:8px;">
							${btn("burst ×25", { act: "burst", accent: true })}
							<div class="hbar">${segs.join("")}</div>
							<span class="lbl">latency ${avg.toFixed(0)}ms</span>
						</div>
					</div>
					<div class="lcd">2xx ${sim.stats.ok} · <span class="${sim.stats.err > 0 ? "err" : "dim"}">err ${sim.stats.err}</span></div>
				</div>
				<div class="biglcd">$ kubectl get pods -o wide
${table}</div>
			</div>
		</div>
	</div>`;
}

// ==========================================================================
// cabling — measured off the DOM, because a lead that misses its port is noise
// ==========================================================================

interface Lead {
	key: string;
	from: string;
	to: string;
	kind: "net" | "api" | "pw";
}

function leads(): Lead[] {
	const out: Lead[] = [];
	[...sim.nodes.keys()].sort().forEach((nodeName, idx) => {
		const powered = sim.isPowered(nodeName);
		const slots = slotsFor(nodeName);
		for (let i = 0; i < SERVERS_PER_RACK; i++) {
			// power is on every machine whether it is running or not — that is the point
			out.push({ key: `pw:${nodeName}:${i}`, from: `pwr-${nodeName}-${i}`, to: `out-${nodeName}-${i}`, kind: "pw" });
			const name = slots[i];
			if (!name || !powered) continue;
			out.push({ key: `net:${name}`, from: `nic-${nodeName}-${i}`, to: `tor-${nodeName}-${i}`, kind: "net" });
		}
		if (powered) out.push({ key: `up:${nodeName}`, from: `up-${nodeName}`, to: `spine-${idx}`, kind: "api" });
	});
	return out;
}

/**
 * A dressed lead. Cables in a rack do not fly across it — they leave the port,
 * turn into the vertical manager, run in the channel, and come back in at the
 * height they are wanted. Leads that leave the rack climb to the ladder above
 * the row, which is where an uplink actually runs.
 */
function leadPath(
	a: { x: number; y: number },
	b: { x: number; y: number },
	kind: Lead["kind"],
	mx: number,
	ladderY: number,
): string {
	if (kind !== "api") {
		return `M${a.x.toFixed(1)} ${a.y.toFixed(1)} C ${mx.toFixed(1)} ${a.y.toFixed(1)}, ${mx.toFixed(1)} ${b.y.toFixed(1)}, ${b.x.toFixed(1)} ${b.y.toFixed(1)}`;
	}
	const dir = b.x > a.x ? 1 : -1;
	const outX = b.x - dir * 26;
	return (
		`M${a.x.toFixed(1)} ${a.y.toFixed(1)} ` +
		`C ${mx.toFixed(1)} ${a.y.toFixed(1)}, ${mx.toFixed(1)} ${ladderY.toFixed(1)}, ${(mx + dir * 20).toFixed(1)} ${ladderY.toFixed(1)} ` +
		`L ${outX.toFixed(1)} ${ladderY.toFixed(1)} ` +
		`C ${b.x.toFixed(1)} ${ladderY.toFixed(1)}, ${b.x.toFixed(1)} ${ladderY.toFixed(1)}, ${b.x.toFixed(1)} ${b.y.toFixed(1)}`
	);
}

function drawCables(): void {
	pathByKey.clear();
	const root = document.querySelector<HTMLElement>(".floorplate");
	const svg = document.getElementById("rowcab") as unknown as SVGSVGElement | null;
	if (!root || !svg) return;
	const r = root.getBoundingClientRect();
	svg.setAttribute("width", String(root.scrollWidth));
	svg.setAttribute("height", String(root.scrollHeight));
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
		const m = document.getElementById(id)?.closest(".rack")?.querySelector(".rkmgr");
		return m ? rel(m).x : null;
	};
	// the overhead ladder tray, which is where a cable leaving a rack really runs:
	// just above the racks, in the clear space over the row.
	const firstRack = root.querySelector(".rack");
	const ladderY = firstRack ? firstRack.getBoundingClientRect().top - r.top - 16 : 14;
	svg.innerHTML = leads()
		.map((l) => {
			const a = at(l.from);
			const b = at(l.to);
			const mx = mgrOf(l.from);
			if (!a || !b || mx === null) return "";
			return `<path class="lead ${l.kind}" data-lead="${l.key}" d="${leadPath(a, b, l.kind, mx, ladderY)}"/>`;
		})
		.join("");
	svg.querySelectorAll<SVGPathElement>("path[data-lead]").forEach((el) => {
		pathByKey.set(el.getAttribute("data-lead")!, el);
	});
}

// ==========================================================================
// pulses — a request, running down the link that actually served it
// ==========================================================================

const reduceMotion = window.matchMedia("(prefers-reduced-motion: reduce)").matches;

function spawnPulse(key: string, reverse: boolean, delayMs: number, color: string): void {
	if (reduceMotion) return;
	const el = pathByKey.get(key);
	if (!el) return;
	const svg = el.ownerSVGElement;
	if (!svg) return;
	window.setTimeout(() => {
		if (!el.isConnected) return;
		const dot = document.createElementNS("http://www.w3.org/2000/svg", "circle");
		dot.setAttribute("r", "3");
		dot.setAttribute("fill", color);
		dot.setAttribute("class", "pulsedot");
		svg.appendChild(dot);
		const len = el.getTotalLength();
		const t0 = performance.now();
		const dur = 240;
		const step = (now: number) => {
			const t = Math.min(1, (now - t0) / dur);
			const p = el.getPointAtLength((reverse ? 1 - t : t) * len);
			dot.setAttribute("cx", String(p.x));
			dot.setAttribute("cy", String(p.y));
			if (t < 1 && dot.isConnected) requestAnimationFrame(step);
			else dot.remove();
		};
		requestAnimationFrame(step);
	}, delayMs);
}

function onPulse(info: PulseInfo): void {
	if (info.podName) lastHitPod = info.podName;
	if (!info.podName) return;
	// in at the switch, down the link, and back out — the uplink stays quiet
	// because the control plane is not in the data path.
	spawnPulse(`net:${info.podName}`, true, 0, "#ffffff");
	spawnPulse(`net:${info.podName}`, false, 260, info.ok ? "#ffffff" : "#ffb3a0");
}

// ==========================================================================
// render loop
// ==========================================================================

function render(): void {
	const nodeNames = [...sim.nodes.keys()].sort();
	if (nodeNames.length === 0) return;
	$("desk").innerHTML = deskHtml();
	$("bootq").innerHTML = bootQueueHtml();
	$("dcrow").innerHTML =
		controlRackHtml() + nodeNames.map((n, i) => rackHtml(n, i)).join("") + storageShelfHtml();
	$("dcrow").classList.toggle("frozen", sim.frozen);
	requestAnimationFrame(drawCables);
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

function handleAction(act: string): void {
	const [verb, a, b] = act.split("|");
	switch (verb) {
		case "freeze": sim.toggleFreeze(); break;
		case "card": sim.selectPreset(a); break;
		case "apply": void sim.applyPreset(sim.activePreset); break;
		case "delete-f": void sim.deletePreset(sim.activePreset); break;
		case "seldep": selDeploy = a; scheduleRender(); break;
		case "roll": void sim.rolloutRestart(selDeploy); break;
		case "img-toggle": void sim.setWebImage(sim.nextWebImage()); break;
		case "schedmode": sim.setSchedAuto(!sim.schedAuto); break;
		case "cordon": void sim.setCordon(a, !sim.isCordoned(a)); break;
		case "drain": void sim.drainNode(a); break;
		case "power": void sim.setNodePower(a, !sim.isPowered(a)); break;
		// pressing the button on the bezel: a shutdown, or a boot
		case "halt": void sim.killPod(a); break;
		case "boot": if (a && b) void sim.bindPod(b, a); break;
		case "burst": sim.burst(); break;
	}
}

function setupKnobs(): void {
	let dragging: "rps" | "replicas" | null = null;
	let startY = 0;
	let startVal = 0;
	const currentReplicas = () => sim.deployments.get(selDeploy)?.spec?.replicas ?? 0;
	document.addEventListener("pointerdown", (e) => {
		const knob = (e.target as HTMLElement).closest<HTMLElement>("[data-knob]");
		if (!knob) return;
		dragging = knob.dataset.knob as "rps" | "replicas";
		startY = e.clientY;
		startVal = dragging === "rps" ? sim.rps : currentReplicas();
		knob.setPointerCapture(e.pointerId);
		e.preventDefault();
	});
	document.addEventListener("pointermove", (e) => {
		if (!dragging) return;
		if (dragging === "rps") {
			sim.setRps(startVal + (startY - e.clientY) / 8);
		} else {
			const next = Math.max(0, Math.min(8, Math.round(startVal + (startY - e.clientY) / 16)));
			if (next !== currentReplicas()) void sim.setReplicas(selDeploy, next);
		}
	});
	document.addEventListener("pointerup", () => { dragging = null; });
	document.addEventListener("keydown", (e) => {
		const knob = (e.target as HTMLElement | null)?.closest?.<HTMLElement>("[data-knob]");
		if (!knob) return;
		const dir = e.key === "ArrowUp" || e.key === "ArrowRight" ? 1 : e.key === "ArrowDown" || e.key === "ArrowLeft" ? -1 : 0;
		if (dir === 0) return;
		if (knob.dataset.knob === "rps") sim.setRps(sim.rps + dir);
		else void sim.setReplicas(selDeploy, currentReplicas() + dir);
		e.preventDefault();
	});
}

function initRoom(simulator: Sim): void {
	sim = simulator;
	sim.onChange(scheduleRender);
	sim.onPulse(onPulse);
	document.addEventListener("click", (e) => {
		const el = (e.target as HTMLElement).closest<HTMLElement>("[data-act]");
		if (el?.dataset.act) handleAction(el.dataset.act);
	});
	setupKnobs();
	window.addEventListener("resize", () => requestAnimationFrame(drawCables));
	// a lead measured before the row is scrolled is a lead in the wrong place
	document.querySelector(".hallscroll")?.addEventListener("scroll", () => requestAnimationFrame(drawCables));
	if (document.fonts) void document.fonts.ready.then(() => requestAnimationFrame(drawCables));
	// booting machines tick their own progress; keep the room moving while they do
	window.setInterval(() => {
		if ([...sim.pods.values()].some((p) => sim.podUiState(p) !== "ready")) scheduleRender();
	}, 500);
}

async function main(): Promise<void> {
	const simulator = new Sim();
	initRoom(simulator);
	await simulator.boot();
	// Start with the full stack racked and a little traffic on the floor.
	await simulator.applyPreset("p3");
	simulator.setRps(2);
}

void main();
