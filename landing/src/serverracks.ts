// ==========================================================================
// server racks — a rack is a node, a server is a pod
//
// The other families are metaphors: a cluster as a tape micro, as a mainframe
// floor, as a control desk. This one barely is. Kubernetes really does run on
// racks of servers, and the only liberty taken is one of scale — a node is
// actually one machine, and here it is a whole rack, which promotes a pod from
// a process to a box you can put your hands on.
//
// Two rules make the family carry information rather than merely look like a
// datacentre:
//
//   1. Every server is already in the rack. Hardware does not appear when you
//      schedule; capacity is bolted in, powered down and waiting. Scheduling a
//      pod is picking one of those machines and pressing its power button, so
//      an unscheduled pod is a boot request with no server against its name.
//      That makes allocatable capacity countable, cordon mean "no more
//      power-ons in this rack", and drain mean "shut these down".
//
//   2. Every cable is a dependency, and it is drawn. The link to the top-of-
//      rack switch is the pod network; the lead to the array is a bound volume;
//      the uplink is the road back to the control plane; the power lead is on
//      every server whether it is running or not. A machine that is off has
//      power and no link, which is exactly what "not scheduled" means.
//
// Five concepts: four zoom levels of one hall, and the one thing that actually
// happens in it.
// ==========================================================================

import { esc } from "./widgets";
import { CLUSTER, type Node, type Pod, short } from "./snapshot";
import { ic, pad, silk, trace, val } from "./schematic";

/** Servers bolted into every rack. Capacity is hardware, present whether used or not. */
const SERVERS_PER_RACK = 8;

/** Which zone a rack stands in. Two rows, so spread is something you can see. */
const ZONE: Record<string, string> = { "node-a": "eu-1a", "node-b": "eu-1a", "node-c": "eu-1b" };

type SrvState = "up" | "boot" | "fault" | "off";

const srvState = (p: Pod | undefined): SrvState =>
	!p ? "off" : p.state === "ready" ? "up" : p.state === "crashloop" ? "fault" : "boot";

/** The asset tag on a machine with nothing running on it. It is still a machine. */
const assetTag = (node: string, u: number): string => `srv-${node.replace("node-", "")}${String(u).padStart(2, "0")}`;

const PV_PORT: Record<string, string> = { "pv-web-logs": "arr-0", "pv-api-cache": "arr-1" };

// ==========================================================================
// the rack, and the things either end of a row
// ==========================================================================

/**
 * One 1U server. It is always here — bezel, drive bays, lamps, and the three
 * ports every server has on it. What changes is whether it is switched on.
 */
function serverHtml(pfx: string, node: string, i: number, p: Pod | undefined): string {
	const u = SERVERS_PER_RACK - i;
	const st = srvState(p);
	const id = `${pfx}-${node}-${i}`;
	return `
	<div class="ru">
		<span class="ulab">${u}</span>
		<div class="srv ${st}" title="${p ? esc(p.name) : `${assetTag(node, u)} · racked, powered off`}">
			<i class="ear l"></i>
			<div class="bays"><i></i><i></i></div>
			<div class="srvface">
				<span class="sname">${p ? esc(short(p.name)) : assetTag(node, u)}</span>
				<span class="simg">${p ? esc(p.image) : "powered off · no pod"}</span>
			</div>
			<div class="lamps"><i class="pwr"></i><i class="st"></i></div>
			<div class="ports3">
				<i class="pt nic" id="nic-${id}"></i>
				${p?.pv ? `<i class="pt san" id="san-${id}"></i>` : `<i class="pt none"></i>`}
				<i class="pt pw" id="pwr-${id}"></i>
			</div>
			<i class="ear r"></i>
		</div>
	</div>`;
}

function rackHtml(pfx: string, node: Node, opts: { detail?: boolean } = {}): string {
	const units = Array.from({ length: SERVERS_PER_RACK }, (_, i) => serverHtml(pfx, node.name, i, node.pods[i])).join("");
	const ports = Array.from({ length: SERVERS_PER_RACK }, (_, i) => {
		const st = srvState(node.pods[i]);
		return `<i class="${st === "up" ? "on" : st === "off" ? "" : "amber"}" id="tor-${pfx}-${node.name}-${i}"></i>`;
	}).join("");
	const outlets = Array.from(
		{ length: SERVERS_PER_RACK },
		(_, i) => `<i class="${node.pods[i] ? "on" : ""}" id="out-${pfx}-${node.name}-${i}"></i>`,
	).join("");
	const on = node.pods.length;
	// an idle machine still draws; a working one draws a great deal more
	const draw = (SERVERS_PER_RACK - on) * 12 + on * 190;
	return `
	<div class="rack ${opts.detail ? "detail" : ""}" data-node="${esc(node.name)}">
		<div class="rkhead">
			<span class="rknm">${esc(node.name)}</span>
			<span class="rkz">${esc(ZONE[node.name] ?? "—")}</span>
		</div>
		<div class="rkbody">
			<div class="rkpost l"></div>
			<div class="rkstack">
				<div class="tor">
					<span class="torname">tor</span>
					<div class="ports">${ports}</div>
					<i class="uplinkport" id="up-${pfx}-${node.name}"></i>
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
			<span>${SERVERS_PER_RACK - on} idle, ready to boot</span>
		</div>
	</div>`;
}

/** The control plane is a rack like any other, and everything answers to it. */
function controlRackHtml(): string {
	const units = ["cp-0", "cp-1", "cp-2"]
		.map(
			(n, i) => `
		<div class="ru">
			<span class="ulab">${3 - i}</span>
			<div class="srv up" title="${esc(n)} · apiserver + etcd">
				<i class="ear l"></i>
				<div class="bays"><i></i><i></i></div>
				<div class="srvface"><span class="sname">${esc(n)}</span><span class="simg">apiserver · etcd</span></div>
				<div class="lamps"><i class="pwr"></i><i class="st"></i></div>
				<div class="ports3"><i class="pt nic"></i><i class="pt none"></i><i class="pt pw"></i></div>
				<i class="ear r"></i>
			</div>
		</div>`,
		)
		.join("");
	return `
	<div class="rack cprack">
		<div class="rkhead"><span class="rknm">control</span><span class="rkz">eu-1a</span></div>
		<div class="rkbody">
			<div class="rkpost l"></div>
			<div class="rkstack">
				<div class="tor"><span class="torname">spine</span><div class="ports"><i class="on" id="spine-row"></i><i class="on"></i><i class="on"></i></div></div>
				${units}
				<div class="rkpdu"><span class="pdunm">pdu</span><div class="outlets"><i class="on"></i><i class="on"></i><i class="on"></i></div><span class="pduval">640w</span></div>
			</div>
			<div class="rkpost r"></div>
			<div class="rkmgr"></div>
		</div>
		<div class="rkfoot"><span>3/3 powered</span><span>quorum</span></div>
	</div>`;
}

/** Storage is not inside a node, and drawing it inside one would be a lie. */
function storageShelfHtml(): string {
	return `
	<div class="shelf">
		<div class="rkhead"><span class="rknm">array</span><span class="rkz">csi</span></div>
		<div class="shelfbody">
			<div class="disks">${Array.from({ length: 12 }, (_, i) => `<i class="${i < 7 ? "on" : ""}"></i>`).join("")}</div>
			<span class="shelflab">spindles</span>
			<div class="pvs">
				<span class="pvrow"><i class="pt san" id="arr-0"></i>pv-web-logs</span>
				<span class="pvrow"><i class="pt san" id="arr-1"></i>pv-api-cache</span>
			</div>
		</div>
		<div class="rkfoot"><span>2 bound</span><span>rwo</span></div>
	</div>`;
}

// ==========================================================================
// b · the row — everything racked, everything cabled
// ==========================================================================

function conceptRow(): string {
	const idle = CLUSTER.nodes.reduce((n, x) => n + (SERVERS_PER_RACK - x.pods.length), 0);
	return `
	<div class="pstage">
		<div class="bootq">
			<span class="bqlab">boot requests</span>
			${CLUSTER.pending.map((p) => `<span class="bq"><i></i>${esc(short(p.name))} · ${esc(p.image)}</span>`).join("")}
			<span class="bqnote">no server assigned yet · ${idle} idle machines could take it</span>
		</div>

		<div class="dcrow" id="dcrow">
			${controlRackHtml()}
			${CLUSTER.nodes.map((n) => rackHtml("row", n)).join("")}
			${storageShelfHtml()}
			<svg class="rowcab" id="rowcab" aria-hidden="true"></svg>
		</div>

		<div class="cablekey">
			<span><i class="k net"></i>pod network · server ↔ top of rack</span>
			<span><i class="k san"></i>bound volume · server ↔ array, along the tray</span>
			<span><i class="k api"></i>uplink · rack ↔ control plane</span>
			<span><i class="k pw"></i>power · every server, running or not</span>
		</div>

		<p class="stagenote">
			Every server is already bolted in. Capacity does not appear when you schedule — it
			is here, powered down, waiting, which is why an idle rack still costs money and why
			cordon means “no more power-ons in this one”. Scheduling is choosing a machine and
			pressing its button, so an unscheduled pod is a boot request with nothing against
			its name yet. And every cable is a dependency you can follow: the link to the switch
			is the pod network, the lead out along the tray is a bound volume, the uplink is the
			road back to the control plane, and the power lead is on every machine — because
			switched off is not the same as unplugged.
		</p>
	</div>`;
}

// ==========================================================================
// c · one rack — close enough to follow a single lead
// ==========================================================================

function conceptRack(): string {
	const node = CLUSTER.nodes[0];
	const rows = Array.from({ length: SERVERS_PER_RACK }, (_, i) => {
		const p = node.pods[i];
		const u = SERVERS_PER_RACK - i;
		const st = srvState(p);
		const label = { up: "running", boot: "booting", fault: "fault", off: "off" }[st];
		return `
		<div class="wrow ${st}">
			<span class="wu">u${u}</span>
			<span class="wname">${p ? esc(short(p.name)) : assetTag(node.name, u)}</span>
			<span class="wstate">${label}</span>
			<span class="wnet">${p ? `tor ${i + 1}` : `<span class="dim">link down</span>`}</span>
			<span class="wsan">${p?.pv ? esc(p.pv) : `<span class="dim">—</span>`}</span>
			<span class="wpwr">${p ? "190w" : "12w"}</span>
		</div>`;
	}).join("");
	return `
	<div class="pstage">
		<div class="onerack" id="onerack">
			${rackHtml("rack", node, { detail: true })}
			<div class="offstage">
				<i class="pt san" id="arr-out"></i>
				<span>to the array<br>elsewhere in the hall</span>
			</div>
			<div class="wiring">
				<span class="wtitle">every server in node-a, and what it is connected to</span>
				<div class="wtable">
					<div class="whead"><span>u</span><span>server</span><span>state</span><span>network</span><span>storage</span><span>draw</span></div>
					${rows}
				</div>
				<p class="wnote">
					Three cables leave every server and each one is a different Kubernetes fact.
					The link to the top-of-rack switch is the pod network, and it is down on the
					machines that are off — a powered-down server is still racked, still plugged
					in, still drawing its idle watts, and simply not in the cluster's data path.
					The lead to the array is a bound volume, and most servers do not have one,
					which is the honest picture: storage is the exception. The power lead is on
					every machine, because the PDU does not care whether Kubernetes has scheduled
					anything.
				</p>
			</div>
			<svg class="rowcab" id="rackcab" aria-hidden="true"></svg>
		</div>
	</div>`;
}

// ==========================================================================
// d · the boot — scheduling, in the only terms this family has
// ==========================================================================

function conceptBoot(): string {
	const steps: Array<{ st: SrvState; cap: string; k8s: string; note: string; name: string; sub: string }> = [
		{
			st: "off",
			cap: "off",
			k8s: "pending",
			name: "srv-a06",
			sub: "powered off",
			note: "Racked, plugged in, drawing 12W and doing nothing. The scheduler has not picked it.",
		},
		{
			st: "boot",
			cap: "power on",
			k8s: "scheduled",
			name: "srv-a06",
			sub: "posting",
			note: "The button is pressed. spec.nodeName is set, and it is this machine's problem now.",
		},
		{
			st: "boot",
			cap: "link up",
			k8s: "sandbox",
			name: "web·xk2p9",
			sub: "10.244.0.7",
			note: "The NIC negotiates, the switch port comes up, and the machine has an address.",
		},
		{
			st: "boot",
			cap: "loading",
			k8s: "pulling",
			name: "web·xk2p9",
			sub: "web:1.27",
			note: "Reading from disk. The image comes down and the container starts.",
		},
		{
			st: "up",
			cap: "up",
			k8s: "ready 1/1",
			name: "web·xk2p9",
			sub: "web:1.27",
			note: "Serving. The switch port is green and the endpoint is in the service.",
		},
	];
	return `
	<div class="pstage">
		<div class="bootrow">
			${steps
				.map(
					(s, i) => `
			<div class="bstep">
				<div class="bhead"><span class="bnum">${i + 1}</span><span class="bcap">${esc(s.cap)}</span></div>
				<div class="srv ${s.st} demo">
					<i class="ear l"></i>
					<div class="bays"><i></i><i></i></div>
					<div class="srvface"><span class="sname">${esc(s.name)}</span><span class="simg">${esc(s.sub)}</span></div>
					<div class="lamps"><i class="pwr"></i><i class="st"></i></div>
					<i class="ear r"></i>
				</div>
				<span class="bk8s">${esc(s.k8s)}</span>
				<p class="bnote">${esc(s.note)}</p>
			</div>`,
				)
				.join("")}
		</div>
		<p class="stagenote">
			The whole of scheduling, in the only terms this family has. Nothing is installed,
			nothing is delivered, nothing gets racked: a machine that was already there is
			switched on. Everything Kubernetes does to a pod between Pending and Ready has a
			counterpart in the minute after someone presses a power button — and a
			CrashLoopBackOff is the machine that keeps reaching step four and dropping back
			to step one.
		</p>
	</div>`;
}

// ==========================================================================
// a · the floor — the hall in plan
// ==========================================================================

function floorSvg(): string {
	const W = 1220;
	const H = 470;
	const tiles = `
	<pattern id="tile" width="40" height="40" patternUnits="userSpaceOnUse">
		<path class="tile" d="M40 0 V40 M0 40 H40"/>
	</pattern>
	<rect class="floor" x="0" y="0" width="${W}" height="${H}"/>
	<rect x="0" y="0" width="${W}" height="${H}" fill="url(#tile)"/>`;

	const rackPlan = (node: Node | null, x: number, y: number, facing: "down" | "up", label: string) => {
		const w = 120;
		const h = 88;
		if (!node) {
			return `<g>
				<rect class="rkplan empty" x="${x}" y="${y}" width="${w}" height="${h}" rx="2"/>
				${silk(x + w / 2, y + h / 2 + 4, label, "middle")}
			</g>`;
		}
		// every cell is a machine that exists; the lit ones are the ones switched on
		const cells = Array.from({ length: SERVERS_PER_RACK }, (_, i) => {
			const cx = x + 14 + (i % 4) * 24;
			const cy = y + 34 + Math.floor(i / 4) * 22;
			return `<rect class="ucell ${srvState(node.pods[i])}" x="${cx}" y="${cy}" width="18" height="14" rx="1"/>`;
		}).join("");
		const front = facing === "down" ? `M${x} ${y + h} H${x + w}` : `M${x} ${y} H${x + w}`;
		return `<g>
			<rect class="rkplan" x="${x}" y="${y}" width="${w}" height="${h}" rx="2"/>
			<path class="rkfront" d="${front}"/>
			${silk(x + 10, y + 22, node.name)}
			${val(x + w - 10, y + 22, `${node.pods.length}/${SERVERS_PER_RACK}`, "end")}
			${cells}
		</g>`;
	};

	return `
	<svg class="dcw" viewBox="0 0 ${W} ${H}" preserveAspectRatio="xMidYMid meet" aria-hidden="true">
		<defs>${tiles}</defs>
		<rect class="zone" x="240" y="112" width="440" height="120" rx="3"/>
		${silk(240, 106, "zone eu-1a")}
		<rect class="zone" x="240" y="280" width="440" height="120" rx="3"/>
		${silk(240, 416, "zone eu-1b")}

		${ic(430, 44, 160, 30, "spine", true)}
		${trace("M320 74 V128", true)}
		${trace("M460 74 V128", true)}
		${trace("M560 74 V100 H222 V336 H260", true)}
		${silk(600, 66, "one uplink per rack")}

		${rackPlan(CLUSTER.nodes[0], 260, 128, "down", "")}
		${rackPlan(CLUSTER.nodes[1], 400, 128, "down", "")}
		${rackPlan(null, 540, 128, "down", "spare")}

		<rect class="aisle" x="248" y="228" width="424" height="56" rx="2"/>
		${[300, 400, 500, 600].map((ax) => `<path class="air" d="M${ax} 268 V240"/><path class="air" d="M${ax} 240 l-4 6 M${ax} 240 l4 6"/>`).join("")}
		${silk(664, 262, "cold aisle · both rows face it", "end")}

		${rackPlan(CLUSTER.nodes[2], 260, 292, "up", "")}
		${rackPlan(null, 400, 292, "up", "spare")}
		${rackPlan(null, 540, 292, "up", "spare")}

		<rect class="plant" x="120" y="128" width="52" height="252" rx="2"/>
		${silk(146, 396, "crac", "middle")}
		<rect class="plant" x="760" y="128" width="52" height="252" rx="2"/>
		${silk(786, 396, "crac", "middle")}

		<!-- the array serves the whole hall, which is why it is not inside a rack -->
		<rect class="arrplan" x="900" y="170" width="150" height="72" rx="2"/>
		${silk(910, 192, "storage array")}
		${val(910, 216, "2 volumes bound")}
		${trace("M900 206 H856 V204 H812", true)}

		<!-- and the pod nobody has assigned a machine to yet -->
		<rect class="pallet" x="900" y="296" width="150" height="60" rx="2"/>
		${silk(910, 318, "boot request")}
		${val(910, 340, short(CLUSTER.pending[0].name))}
		${silk(900, 374, "no server assigned")}
	</svg>`;
}

// ==========================================================================
// e · one server — the lid off, in plan
// ==========================================================================

function serverPlanSvg(): string {
	return `
	<svg class="dcw" viewBox="0 0 940 300" preserveAspectRatio="xMidYMid meet" aria-hidden="true">
		<rect class="chassis" x="60" y="30" width="820" height="240" rx="3"/>
		<path class="rail" d="M40 60 H60 M40 240 H60"/>
		${silk(24, 50, "rails")}

		<rect class="part" x="76" y="52" width="60" height="88" rx="2"/>
		<rect class="part" x="76" y="152" width="60" height="88" rx="2"/>
		${silk(76, 284, "drives · ephemeral")}
		${[0, 1, 2, 3, 4].map((i) => `<circle class="fan" cx="180" cy="${64 + i * 44}" r="18"/>`).join("")}
		${silk(180, 262, "fans", "middle")}

		<rect class="part on" x="270" y="70" width="120" height="90" rx="2"/>
		${silk(280, 96, "cpu 0")}
		${val(280, 118, CLUSTER.nodes[0].pods[0].image)}
		${silk(280, 140, "the container")}
		<rect class="part" x="270" y="180" width="120" height="70" rx="2"/>
		${silk(280, 206, "cpu 1")}
		${silk(280, 226, "idle")}

		${[0, 1, 2, 3, 4, 5, 6, 7].map((i) => `<rect class="dimm ${i < 3 ? "on" : ""}" x="${420 + i * 22}" y="70" width="12" height="120" rx="1"/>`).join("")}
		${silk(420, 210, "dimms · 3 of 8 populated")}
		${val(420, 230, "requests.memory 384mi")}

		<!-- the three ports, which are the three cables every other concept draws -->
		${ic(640, 58, 130, 30, "nic", true)}
		${trace("M770 73 H880", true)}${pad(880, 73, true)}
		${silk(650, 104, "pod network")}
		${ic(640, 126, 130, 30, "hba", true)}
		${trace("M770 141 H880", true)}${pad(880, 141, true)}
		${silk(650, 172, "bound volume")}
		${ic(640, 194, 130, 30, "bmc · kubelet")}
		${trace("M770 209 H880")}${pad(880, 209)}
		${silk(650, 240, "out of band")}

		<rect class="part" x="800" y="248" width="60" height="18" rx="2"/>
		${silk(800, 284, "psu ×2")}
	</svg>`;
}

// ==========================================================================
// cabling — measured off the DOM, because a lead that misses its port is noise
// ==========================================================================

interface Lead {
	from: string;
	to: string;
	kind: "net" | "san" | "api" | "pw";
}

function leadsFor(pfx: string, nodes: Node[], withUplink: boolean, sanTarget?: string): Lead[] {
	const out: Lead[] = [];
	for (const n of nodes) {
		for (let i = 0; i < SERVERS_PER_RACK; i++) {
			const p = n.pods[i];
			// power is there whether the machine is on or not — that is the point
			out.push({ from: `pwr-${pfx}-${n.name}-${i}`, to: `out-${pfx}-${n.name}-${i}`, kind: "pw" });
			if (!p) continue;
			out.push({ from: `nic-${pfx}-${n.name}-${i}`, to: `tor-${pfx}-${n.name}-${i}`, kind: "net" });
			const san = sanTarget ?? (p.pv ? PV_PORT[p.pv] : undefined);
			if (p.pv && san) out.push({ from: `san-${pfx}-${n.name}-${i}`, to: san, kind: "san" });
		}
		if (withUplink) out.push({ from: `up-${pfx}-${n.name}`, to: "spine-row", kind: "api" });
	}
	return out;
}

/**
 * A dressed lead. Cables in a rack do not fly across it — they leave the port,
 * turn into the vertical manager, run in the channel, and come back in at the
 * height they are wanted. Leads that leave the rack drop into the tray under
 * the row (storage) or climb to the ladder above it (uplinks), which is where
 * those two actually run.
 */
function leadPath(
	a: { x: number; y: number },
	b: { x: number; y: number },
	kind: Lead["kind"],
	mx: number,
	trayY: number,
	ladderY: number,
): string {
	let d: string;
	if (kind === "net" || kind === "pw") {
		// out to the manager, up or down the channel, back in
		d = `M${a.x.toFixed(1)} ${a.y.toFixed(1)} C ${mx.toFixed(1)} ${a.y.toFixed(1)}, ${mx.toFixed(1)} ${b.y.toFixed(1)}, ${b.x.toFixed(1)} ${b.y.toFixed(1)}`;
	} else if (kind === "san" && Math.abs(b.x - a.x) < 420) {
		// the array is close enough to reach without going down to the tray
		d = `M${a.x.toFixed(1)} ${a.y.toFixed(1)} C ${mx.toFixed(1)} ${a.y.toFixed(1)}, ${mx.toFixed(1)} ${b.y.toFixed(1)}, ${b.x.toFixed(1)} ${b.y.toFixed(1)}`;
	} else {
		// leaves the rack: into the channel, then along the tray or the ladder
		const run = kind === "san" ? trayY : ladderY;
		const dir = b.x > a.x ? 1 : -1;
		const inX = mx;
		const outX = b.x - dir * 26;
		d =
			`M${a.x.toFixed(1)} ${a.y.toFixed(1)} ` +
			`C ${inX.toFixed(1)} ${a.y.toFixed(1)}, ${inX.toFixed(1)} ${run.toFixed(1)}, ${(inX + dir * 20).toFixed(1)} ${run.toFixed(1)} ` +
			`L ${outX.toFixed(1)} ${run.toFixed(1)} ` +
			`C ${b.x.toFixed(1)} ${run.toFixed(1)}, ${b.x.toFixed(1)} ${run.toFixed(1)}, ${b.x.toFixed(1)} ${b.y.toFixed(1)}`;
	}
	return `<path class="lead ${kind}" d="${d}"/>`;
}

function drawCables(rootId: string, svgId: string, pfx: string, nodes: Node[], withUplink: boolean, sanTarget?: string): void {
	const root = document.getElementById(rootId);
	const svg = document.getElementById(svgId);
	if (!root || !svg) return;
	const r = root.getBoundingClientRect();
	svg.setAttribute("width", String(r.width));
	svg.setAttribute("height", String(r.height));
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
	const trayY = r.height - 26;
	const ladderY = 16;
	svg.innerHTML = leadsFor(pfx, nodes, withUplink, sanTarget)
		.map((l) => {
			const a = at(l.from);
			const b = at(l.to);
			const mx = mgrOf(l.from);
			return a && b && mx !== null ? leadPath(a, b, l.kind, mx, trayY, ladderY) : "";
		})
		.join("");
}

function redraw(): void {
	drawCables("dcrow", "rowcab", "row", CLUSTER.nodes, true);
	drawCables("onerack", "rackcab", "rack", [CLUSTER.nodes[0]], false, "arr-out");
}

export function mountServerRacks(): void {
	if (!document.getElementById("server-racks")) return;
	redraw();
	window.addEventListener("resize", redraw);
	if (document.fonts) void document.fonts.ready.then(redraw);
	// the stages scroll horizontally, and a lead measured before the scroll is wrong
	for (const s of document.querySelectorAll("#server-racks .pstage")) s.addEventListener("scroll", redraw);
}

// ==========================================================================
// section
// ==========================================================================

interface Concept {
	id: string;
	letter: string;
	name: string;
	line: string;
	thesis: string;
	body: string;
	sees: string[];
	costs: string[];
}

const CONCEPTS = (): Concept[] => [
	{
		id: "dc-floor",
		letter: "a",
		name: "the floor",
		line: "the hall in plan · two rows, two zones, one cold aisle",
		thesis:
			"At this zoom a pod is a decision, not a thing: the only question the drawing can answer is which machine should be switched on.",
		body: `<div class="pstage">${floorSvg()}<p class="stagenote">
			Racks are footprints on a 600mm floor grid, laid out in the pairs a cold aisle
			forces, and the two rows are two zones — which is the point, because a zone is a
			failure domain and a failure domain is a scheduling input. Every cell is a machine
			that exists; the lit ones are switched on, so a half-dark rack is capacity you are
			already paying for and not using.
		</p></div>`,
		sees: [
			"Zones as rooms rather than labels: two rows, and a deployment that put everything in one of them is visibly wrong.",
			"Idle capacity, because a dark cell is a real machine that is bolted in and drawing power.",
			"The array standing outside the racks, which is the correct place for storage and the wrong place for everything else.",
		],
		costs: [
			"Individual pods are eight small squares; nothing about a workload is legible.",
			"A hall is mostly plant, and drawing the CRACs and the spine honestly means much of the picture is not Kubernetes at all.",
		],
	},
	{
		id: "dc-row",
		letter: "b",
		name: "the row",
		line: "front elevation · every server racked, every cable drawn",
		thesis:
			"Capacity is bolted in and waiting. Scheduling is not installing a machine, it is switching one on — and every cable leaving it is a dependency you can follow.",
		body: conceptRow(),
		sees: [
			"That allocatable capacity is physical: eight machines a rack, most of them dark, all of them costing something.",
			"Which pods have volumes, because only those have a lead running out along the tray to the array.",
			"That a switched-off server has power and no link — the difference between “not scheduled” and “unplugged”.",
			"The control plane as a rack like any other, with every other rack's uplink pointing at it.",
		],
		costs: [
			"Eight machines a node is generous for a rack and thin for Kubernetes; a real node runs a hundred pods and this cannot draw them.",
			"Cable count grows with the cluster, and past a few racks the tray becomes the picture.",
		],
	},
	{
		id: "dc-rack",
		letter: "c",
		name: "one rack",
		line: "close enough to follow a single lead",
		thesis: "Three cables leave every server, and each one is a different Kubernetes fact.",
		body: conceptRack(),
		sees: [
			"A link that is down on every machine that is off, which is what “not in the data path” actually looks like.",
			"Storage as the exception it is: most servers have no lead to the array at all.",
			"Idle draw — the machines doing nothing are still on the bill.",
		],
		costs: [
			"It is a table with a picture beside it; the drawing carries the cabling and the table carries the rest.",
			"Only interesting for one node at a time.",
		],
	},
	{
		id: "dc-boot",
		letter: "d",
		name: "the boot",
		line: "five states · what scheduling actually is here",
		thesis:
			"Everything Kubernetes does to a pod between Pending and Ready has a counterpart in the minute after someone presses a power button.",
		body: conceptBoot(),
		sees: [
			"Scheduling as a state change on hardware that was already there — nothing installed, nothing delivered, nothing racked.",
			"CrashLoopBackOff as the machine that keeps reaching step four and dropping back to step one.",
			"Why a restart is quick and a reschedule is not: one is a reboot, the other is a different machine.",
		],
		costs: [
			"A diagram of a sequence rather than a view of a cluster: it explains once and then has nothing left to say.",
			"Five tidy steps flatter the real thing, which fails in more places than this shows.",
		],
	},
	{
		id: "dc-server",
		letter: "e",
		name: "one server",
		line: "plan, lid off · what a pod is made of",
		thesis: "Requests stop being numbers: a populated DIMM slot is memory the pod asked for and got.",
		body: `<div class="pstage">${serverPlanSvg()}<p class="stagenote">
			The box on its rails with the lid off, seen from above, which is how you service one.
			The three ports down the right are the three cables every other concept draws — the
			NIC is the pod network, the HBA is a bound volume, and the BMC is the part that still
			answers when the operating system does not, which is the kubelet's job exactly.
		</p></div>`,
		sees: [
			"Resource requests as populated slots — countable, physical, and obviously finite.",
			"Where the three cables come from, which makes the row drawing legible in retrospect.",
			"The BMC as the kubelet: out of band, reports health, and answers when the thing it watches has stopped.",
		],
		costs: [
			"One pod per drawing, so it can never show a cluster.",
			"The hardware is more interesting than the Kubernetes here, which is the risk the whole family runs.",
		],
	},
];

export function serverRacksSection(): string {
	const blocks = CONCEPTS()
		.map(
			(c) => `
	<section class="pconcept" id="${c.id}">
		<header class="pchead">
			<span class="pcletter">${c.letter}</span>
			<div>
				<h3>${esc(c.name)}</h3>
				<p class="pcline">${esc(c.line)}</p>
			</div>
			<p class="thesis">${esc(c.thesis)}</p>
		</header>
		${c.body}
		<div class="pcnotes">
			<div class="notecard">
				<span class="notehd">what it shows you</span>
				<ul>${c.sees.map((s) => `<li>${esc(s)}</li>`).join("")}</ul>
			</div>
			<div class="notecard">
				<span class="notehd">what it costs</span>
				<ul>${c.costs.map((s) => `<li>${esc(s)}</li>`).join("")}</ul>
			</div>
		</div>
	</section>`,
		)
		.join("");

	return `
	<section class="family" id="server-racks">
		<header class="famhead">
			<div>
				<span class="famkicker">a different machine entirely</span>
				<h2>server racks</h2>
				<p class="famline">
					A rack is a node and a server is a pod. This is the one family that is barely a
					metaphor — Kubernetes really does run on racks — and the only liberty it takes
					is scale: a node is actually one machine, and making it a whole rack promotes a
					pod from a process to a box you can put your hands on.
				</p>
			</div>
			<div class="famnote">
				<span class="notehd">two rules that make it carry information</span>
				<p>
					<b>Every server is already racked.</b> Capacity is hardware — bolted in,
					powered down, waiting — so scheduling is pressing a power button, and an
					unscheduled pod is a boot request with no machine against its name.
					<b>Every cable is a dependency, and it is drawn.</b> The link to the switch is
					the pod network, the lead to the array is a bound volume, the uplink is the
					road back to the control plane, and the power lead is on every server whether
					it is running or not.
				</p>
			</div>
		</header>
		${blocks}
	</section>`;
}
