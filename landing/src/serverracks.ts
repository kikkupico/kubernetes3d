// ==========================================================================
// server racks — a rack is a node, a server is a pod
//
// The other families are metaphors: a cluster as a tape micro, as a mainframe
// floor, as a control desk. This one barely is. Kubernetes really does run on
// racks of servers, and the only liberty taken is one of scale — a node is
// actually one machine, and here it is a whole rack, which promotes a pod from
// a process to a box you can put your hands on.
//
// That single move is what the family is for. If a pod is a server then racking
// one is scheduling, a rack's free U is allocatable capacity, the top-of-rack
// switch is the node's network, and the PDU is the thing that kills everything
// above it when it trips.
//
// Four concepts, and they are four zoom levels of one datacentre rather than
// four different ideas. Each level answers a different question:
//
//   a · the floor    plan, the whole hall     where should this pod go?
//   b · the row      front elevation          what is the cluster doing?
//   c · one rack     elevation, wired         what is a node made of?
//   d · one server   plan, lid off            what is a pod made of?
// ==========================================================================

import { esc } from "./widgets";
import { CLUSTER, type Node, type Pod, short } from "./snapshot";
import { ic, pad, silk, trace, val } from "./schematic";

const U_PER_RACK = 8; // pod positions; the switch and the pdu sit outside them

/** Which zone a rack stands in. Two rows, so spread is something you can see. */
const ZONE: Record<string, string> = { "node-a": "eu-1a", "node-b": "eu-1a", "node-c": "eu-1b" };

const stateCls = (p: Pod): string =>
	p.state === "ready" ? "up" : p.state === "crashloop" ? "fault" : p.state === "creating" ? "boot" : "wait";

// ==========================================================================
// a · the floor — the hall in plan
// ==========================================================================

function floorSvg(): string {
	const W = 1220;
	const H = 470;
	// 600mm floor tiles, which is what sets every dimension in a real hall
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
			return `
			<g>
				<rect class="rkplan empty" x="${x}" y="${y}" width="${w}" height="${h}" rx="2"/>
				${silk(x + w / 2, y + h / 2 + 4, label, "middle")}
			</g>`;
		}
		const cells = Array.from({ length: U_PER_RACK }, (_, i) => {
			const p = node.pods[i];
			const cx = x + 14 + (i % 4) * 24;
			const cy = y + 34 + Math.floor(i / 4) * 22;
			return `<rect class="ucell ${p ? stateCls(p) : ""}" x="${cx}" y="${cy}" width="18" height="14" rx="1"/>`;
		}).join("");
		// the front of the rack faces the cold aisle, which is the whole reason
		// the rows are laid out in pairs
		const front = facing === "down" ? `M${x} ${y + h} H${x + w}` : `M${x} ${y} H${x + w}`;
		return `
		<g>
			<rect class="rkplan" x="${x}" y="${y}" width="${w}" height="${h}" rx="2"/>
			<path class="rkfront" d="${front}"/>
			${silk(x + 10, y + 22, node.name)}
			${val(x + w - 10, y + 22, `${node.pods.length}/${U_PER_RACK}`, "end")}
			${cells}
		</g>`;
	};

	const rowA = [
		rackPlan(CLUSTER.nodes[0], 260, 128, "down", ""),
		rackPlan(CLUSTER.nodes[1], 400, 128, "down", ""),
		rackPlan(null, 540, 128, "down", "spare"),
	].join("");
	const rowB = [
		rackPlan(CLUSTER.nodes[2], 260, 292, "up", ""),
		rackPlan(null, 400, 292, "up", "spare"),
		rackPlan(null, 540, 292, "up", "spare"),
	].join("");

	// the cold aisle: the racks face it, and the arrows are the only reason the
	// rows are the way round they are
	const aisle = `
	<rect class="aisle" x="248" y="228" width="424" height="56" rx="2"/>

	${[300, 400, 500, 600].map((ax) => `<path class="air" d="M${ax} 268 V240"/><path class="air" d="M${ax} 240 l-4 6 M${ax} 240 l4 6"/>`).join("")}
	${silk(664, 262, "cold aisle · both rows face it", "end")}`;

	// spine above, one uplink per rack — and the rack in the far row has to be
	// reached around the outside, which is exactly the cabling a hall really has
	const spine = `
	${ic(430, 44, 160, 30, "spine", true)}
	${trace("M320 74 V128", true)}
	${trace("M460 74 V128", true)}
	${trace("M560 74 V100 H222 V336 H260", true)}
	${silk(600, 66, "one uplink per rack")}`;

	return `
	<svg class="dcw" viewBox="0 0 ${W} ${H}" preserveAspectRatio="xMidYMid meet" aria-hidden="true">
		<defs>${tiles}</defs>

		<!-- the two rows are two failure domains, and that is a scheduling input -->
		<rect class="zone" x="240" y="112" width="440" height="120" rx="3"/>
		${silk(240, 106, "zone eu-1a")}
		<rect class="zone" x="240" y="280" width="440" height="120" rx="3"/>
		${silk(240, 416, "zone eu-1b")}

		${spine}
		${rowA}
		${aisle}
		${rowB}

		<!-- plant at the ends of the rows, because a hall is mostly plant -->
		<rect class="plant" x="120" y="128" width="52" height="252" rx="2"/>
		${silk(146, 396, "crac", "middle")}
		<rect class="plant" x="760" y="128" width="52" height="252" rx="2"/>
		${silk(786, 396, "crac", "middle")}

		<!-- and the pod nobody has found a rack for yet -->
		<rect class="pallet" x="900" y="240" width="150" height="64" rx="2"/>
		${silk(910, 262, "unscheduled")}
		${val(910, 282, short(CLUSTER.pending[0].name))}
		${silk(900, 322, "waiting for a rack with room")}
	</svg>`;
}

// ==========================================================================
// b · the row — front elevation, the way you meet a datacentre
// ==========================================================================

/** One 1U server: bezel, drive bays, ID and status lamps, an asset label. */
function serverHtml(p: Pod | undefined, u: number): string {
	if (!p) {
		return `<div class="ru blank"><span class="ulab">${u}</span><i class="bl"></i></div>`;
	}
	return `
	<div class="ru">
		<span class="ulab">${u}</span>
		<div class="srv ${stateCls(p)}">
			<i class="ear l"></i>
			<div class="bays"><i></i><i></i></div>
			<div class="srvface">
				<span class="sname">${esc(short(p.name))}</span>
				<span class="simg">${esc(p.image)}</span>
			</div>
			<div class="lamps"><i class="pwr"></i><i class="st"></i></div>
			<i class="tag"></i>
			<i class="ear r"></i>
		</div>
	</div>`;
}

function rackHtml(node: Node, opts: { detail?: boolean } = {}): string {
	const units = Array.from({ length: U_PER_RACK }, (_, i) => serverHtml(node.pods[i], U_PER_RACK - i)).join("");
	const ports = Array.from({ length: U_PER_RACK }, (_, i) => {
		const p = node.pods[i];
		return `<i class="${p ? (p.state === "ready" ? "on" : "amber") : ""}"></i>`;
	}).join("");
	const draw = 120 + node.pods.length * 95;
	return `
	<div class="rack ${opts.detail ? "detail" : ""}">
		<div class="rkhead">
			<span class="rknm">${esc(node.name)}</span>
			<span class="rkz">${esc(ZONE[node.name] ?? "—")}</span>
		</div>
		<div class="rkbody">
			<div class="rkpost l"></div>
			<div class="rkstack">
				<div class="tor">
					<span class="torname">tor · leaf</span>
					<div class="ports">${ports}</div>
					<span class="uplink">uplink 25g</span>
				</div>
				${units}
				<div class="rkpdu">
					<span class="pdunm">pdu</span>
					<div class="outlets">${Array.from({ length: U_PER_RACK }, (_, i) => `<i class="${node.pods[i] ? "on" : ""}"></i>`).join("")}</div>
					<span class="pduval">${draw}w</span>
				</div>
			</div>
			<div class="rkpost r"></div>
		</div>
		<div class="rkfoot">
			<span>${node.pods.length}/${U_PER_RACK} u used</span>
			<span>${node.pods.filter((p) => p.state === "ready").length} up</span>
		</div>
	</div>`;
}

function conceptRow(): string {
	return `
	<div class="pstage">
		<div class="dcrow">
			${CLUSTER.nodes.map((n) => rackHtml(n)).join("")}
			<div class="trolley">
				<span class="trolleylab">on the trolley</span>
				<div class="srv wait small">
					<div class="srvface"><span class="sname">${esc(short(CLUSTER.pending[0].name))}</span><span class="simg">${esc(CLUSTER.pending[0].image)}</span></div>
					<div class="lamps"><i class="pwr"></i><i class="st"></i></div>
				</div>
				<span class="trolleynote">unscheduled · no rack has taken it</span>
			</div>
		</div>
		<p class="stagenote">
			The front of a row, which is how anyone actually meets a datacentre. A pod is a
			1U box with a name on the front, an ID lamp and a status lamp; an empty U is a
			blanking panel, because a hole in a rack wrecks the airflow and Kubernetes has
			the same opinion about unallocated capacity. Scheduling is the trolley: a server
            waits in the aisle until a rack has room for it.
		</p>
	</div>`;
}

// ==========================================================================
// c · one rack — what a node is made of, wired
// ==========================================================================

function conceptRack(): string {
	const node = CLUSTER.nodes[0];
	const rows = node.pods
		.map(
			(p, i) => `
		<div class="wrow ${stateCls(p)}">
			<span class="wu">u${U_PER_RACK - i}</span>
			<span class="wname">${esc(short(p.name))}</span>
			<span class="wimg">${esc(p.image)}</span>
			<span class="wbar"><i style="width:${34 + ((i * 23) % 50)}%"></i></span>
			<span class="wport">port ${i + 1}</span>
			<span class="wpwr">95w</span>
		</div>`,
		)
		.join("");
	const free = U_PER_RACK - node.pods.length;
	return `
	<div class="pstage">
		<div class="onerack">
			${rackHtml(node, { detail: true })}
			<div class="wiring">
				<span class="wtitle">what every pod in this rack costs the node</span>
				<div class="wtable">
					<div class="whead"><span>u</span><span>pod</span><span>image</span><span>cpu</span><span>tor port</span><span>draw</span></div>
					${rows}
					<div class="wrow free"><span class="wu">—</span><span class="wname">${free} u free</span><span class="wimg">allocatable</span><span class="wbar"></span><span class="wport">${free} ports</span><span class="wpwr">—</span></div>
				</div>
				<p class="wnote">
					A node is three things at once and a pod spends all three: a U of space, a
					port on the top-of-rack switch, and an outlet on the PDU. Cordon the node
					and you are refusing to rack anything else; drain it and you are unracking
					what is there. Pull the PDU and every server above it goes at once, which is
					exactly what losing a node means and exactly what the front panel cannot say.
				</p>
			</div>
		</div>
	</div>`;
}

// ==========================================================================
// d · one server — the lid off, in plan
// ==========================================================================

function serverPlanSvg(): string {
	const W = 940;
	const H = 300;
	return `
	<svg class="dcw" viewBox="0 0 ${W} ${H}" preserveAspectRatio="xMidYMid meet" aria-hidden="true">
		<rect class="chassis" x="60" y="30" width="820" height="240" rx="3"/>
		<!-- the rails it came out on -->
		<path class="rail" d="M40 60 H60 M40 240 H60"/>
		${silk(24, 56, "rails")}

		<!-- front: drives and fans, in the cold air -->
		<rect class="part" x="76" y="52" width="60" height="88" rx="2"/>
		<rect class="part" x="76" y="152" width="60" height="88" rx="2"/>
		${silk(76, 284, "drives · ephemeral")}
		${[0, 1, 2, 3, 4].map((i) => `<circle class="fan" cx="${180}" cy="${64 + i * 44}" r="18"/>`).join("")}
		${silk(180, 262, "fans", "middle")}

		<!-- the sockets: one populated, which is the container that is running -->
		<rect class="part on" x="270" y="70" width="120" height="90" rx="2"/>
		${silk(280, 96, "cpu 0")}
		${val(280, 118, CLUSTER.nodes[0].pods[0].image)}
		${silk(280, 140, "the container")}
		<rect class="part" x="270" y="180" width="120" height="70" rx="2"/>
		${silk(280, 206, "cpu 1")}
		${silk(280, 226, "idle")}

		<!-- dimms: how much memory the pod asked for, as slots you can count -->
		${[0, 1, 2, 3, 4, 5, 6, 7].map((i) => `<rect class="dimm ${i < 3 ? "on" : ""}" x="${420 + i * 22}" y="70" width="12" height="120" rx="1"/>`).join("")}
		${silk(420, 210, "dimms · 3 of 8 populated")}
		${val(420, 230, "requests.memory 384mi")}

		<!-- the nic the pod's address lives on -->
		${ic(640, 76, 130, 34, "nic · veth", true)}
		${trace("M770 93 H880", true)}
		${pad(880, 93, true)}
		${val(650, 132, "10.244.0.7")}
		${silk(650, 152, "one address, one pod")}

		<!-- the bmc: the thing that answers when the operating system will not -->
		${ic(640, 180, 130, 34, "bmc · kubelet")}
		${trace("M770 197 H880")}
		${pad(880, 197)}
		${silk(650, 236, "out of band")}

		<!-- and the two supplies, because a server has two for a reason -->
		<rect class="part" x="800" y="60" width="60" height="80" rx="2"/>
		<rect class="part" x="800" y="160" width="60" height="80" rx="2"/>
		${silk(800, 262, "psu ×2")}
	</svg>`;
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
			"At this zoom a pod is a decision, not a thing: the only question the drawing can answer is which rack it should go in.",
		body: `<div class="pstage">${floorSvg()}<p class="stagenote">
			Racks are footprints on a 600mm floor grid, laid out in the pairs a cold aisle
			forces, and the two rows are two zones — which is the point, because a zone is a
			failure domain and a failure domain is a scheduling input. Spread, anti-affinity
			and topology constraints stop being YAML here and become the shape of the room.
		</p></div>`,
		sees: [
			"Zones as rooms rather than labels: two rows, and a deployment that put everything in one of them is visibly wrong.",
			"Spare racks — capacity you could schedule onto but haven't, which no per-node view ever shows.",
			"The unscheduled pod, on the floor by the door, waiting for a rack with room.",
		],
		costs: [
			"Individual pods are eight small squares; nothing about a workload is legible.",
			"A hall is mostly plant, and drawing the CRACs and the spine honestly means most of the picture is not Kubernetes at all.",
		],
	},
	{
		id: "dc-row",
		letter: "b",
		name: "the row",
		line: "front elevation · the way you actually meet a datacentre",
		thesis: "A pod is a 1U box with a name on the front, and racking one is what scheduling looks like.",
		body: conceptRow(),
		sees: [
			"That a pod is a whole machine's worth of thing — which is the scale lie this family tells on purpose, and the reason it lands.",
			"Blanking panels: an empty U is not nothing, it is unallocated capacity that still has to be managed.",
			"A fault as an amber lamp on one box in a row of green, which is the most legible failure state of any option so far.",
		],
		costs: [
			"Eight pods a node is generous for a rack and thin for Kubernetes; a real node runs a hundred and this cannot draw them.",
			"Very wide, and it only gets wider with the cluster.",
		],
	},
	{
		id: "dc-rack",
		letter: "c",
		name: "one rack",
		line: "elevation and table · what a node is actually made of",
		thesis:
			"A node is three resources at once — U, port, outlet — and a pod spends all three. Cordon, drain and node failure all become physical.",
		body: conceptRack(),
		sees: [
			"Allocatable as free U you can count, rather than a number in a status field.",
			"The top-of-rack switch as the node's network: one port per pod, and the uplink everything shares.",
			"Why losing a node is not like losing a pod: pull the PDU and everything above it goes at once.",
		],
		costs: [
			"It is a table with a picture next to it; the drawing is doing less work than the numbers.",
			"Only interesting for one node at a time.",
		],
	},
	{
		id: "dc-server",
		letter: "d",
		name: "one server",
		line: "plan, lid off · what a pod is made of",
		thesis: "Requests and limits stop being numbers: a populated DIMM slot is memory the pod asked for and got.",
		body: `<div class="pstage">${serverPlanSvg()}<p class="stagenote">
			The box on its rails with the lid off, seen from above, which is how you service one.
			The parts are the pod's resources: the populated socket is the container, the
			populated DIMM slots are its memory request, the NIC carries its one address, and
			the BMC is the part that still answers when the operating system does not — which
			is the kubelet's job exactly.
		</p></div>`,
		sees: [
			"Resource requests as populated slots — countable, physical, and obviously finite.",
			"The BMC as the kubelet: out of band, reports health, and answers when the thing it watches has stopped.",
			"Two power supplies, because the honest answer to “what makes a server reliable” is redundancy you paid for.",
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
					A rack is a node and a server is a pod. This is the one family that is barely
					a metaphor — Kubernetes really does run on racks — and the only liberty it
					takes is scale: a node is actually one machine, and making it a whole rack
					promotes a pod from a process to a box you can put your hands on.
				</p>
			</div>
			<div class="famnote">
				<span class="notehd">four zoom levels, not four ideas</span>
				<p>
					The concepts are the same datacentre at four distances, and each distance can
					answer exactly one question: the floor asks where a pod should go, the row
					asks what the cluster is doing, the rack asks what a node is made of, and the
					server asks what a pod is made of. Pick by the question, not the picture.
				</p>
			</div>
		</header>
		${blocks}
	</section>`;
}
