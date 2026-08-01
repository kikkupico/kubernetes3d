// ==========================================================================
// panels off — what is behind the front
//
// The side elevation was deleted because it explained the machine through a
// section cut, which is a drawing convention rather than a thing you can do to
// a machine. This is the replacement, and it starts from a physical fact: the
// front panel is a plate, held on by two captive screws, and it comes off.
//
// Three concepts. They differ in the *gesture* — unscrew a plate, look through
// it, or pull the whole unit forward — and each one is shown on the unit it
// suits, so together they also catalogue what is actually behind each panel:
//
//   a · service hatch   one bay, plate off      the pod: sandbox, container,
//                                               cgroup, volumes, veth, probe
//   b · x-ray           the control plane       the board: etcd, apiserver,
//                                               scheduler, ctrl-mgr, and what
//                                               each front control is wired to
//   c · slide-out       services, in plan       the routing matrix — iptables
//                                               drawn as the crossbar it is
//
// The rule they share, and the reason the section exists: the front is a
// metaphor because operating something needs one, and behind a plate there is
// no metaphor at all. What is back there is the Kubernetes object itself, with
// its real names on it. Nothing behind a panel explains the tape.
// ==========================================================================

import { esc } from "./widgets";
import { CLUSTER } from "./snapshot";

// ------------------------------------------------------------------ drawing kit

const S = (x: number): string => x.toFixed(1);

/** Silkscreen: the legend printed on the board itself. */
function silk(x: number, y: number, s: string, anchor: "start" | "middle" | "end" = "start"): string {
	return `<text class="silk" x="${x}" y="${y}" text-anchor="${anchor}">${esc(s)}</text>`;
}

/** A value read off the machine, in the readout face. */
function val(x: number, y: number, s: string, anchor: "start" | "middle" | "end" = "start"): string {
	return `<text class="sval" x="${x}" y="${y}" text-anchor="${anchor}">${esc(s)}</text>`;
}

/** A dual-in-line chip: body, notch, legs down both sides, part number on top. */
function ic(x: number, y: number, w: number, h: number, name: string, live = false): string {
	const legs = Math.max(2, Math.round(w / 13));
	const pitch = w / legs;
	const pins = Array.from({ length: legs }, (_, i) => {
		const px = x + pitch * (i + 0.5) - 2;
		return `<rect class="leg" x="${S(px)}" y="${S(y - 4)}" width="4" height="4"/>
		        <rect class="leg" x="${S(px)}" y="${S(y + h)}" width="4" height="4"/>`;
	}).join("");
	return `
	<g class="chip ${live ? "live" : ""}">
		${pins}
		<rect class="icbody" x="${x}" y="${y}" width="${w}" height="${h}" rx="1.5"/>
		<circle class="icnotch" cx="${x + 7}" cy="${y + h / 2}" r="2.6"/>
		${silk(x + 15, y + h / 2 + 3.4, name)}
	</g>`;
}

/** A track on the board. Live tracks carry the accent, and nothing else does. */
function trace(d: string, live = false, w = 2): string {
	return `<path class="trace ${live ? "live" : ""}" d="${d}" stroke-width="${w}"/>`;
}

function pad(x: number, y: number, live = false): string {
	return `<circle class="pad ${live ? "live" : ""}" cx="${x}" cy="${y}" r="3.4"/>`;
}

/**
 * A leader from a control on the front plate to the part that answers for it.
 * No caption: the chip already has its name printed on it and the control is
 * in plain sight, so a label would only repeat one of them over the other.
 */
function leader(x1: number, y1: number, x2: number, y2: number): string {
	return `
	<g class="ldr">
		<path class="ldrline" d="M${S(x1)} ${S(y1)} L${S(x2)} ${S(y2)}"/>
		<circle class="ldrdot" cx="${S(x1)}" cy="${S(y1)}" r="3"/>
		<circle class="ldrring" cx="${S(x2)}" cy="${S(y2)}" r="6"/>
	</g>`;
}

/** The two captive screws that hold a plate on — and the affordance to undo them. */
const screws = `<i class="scr tl"></i><i class="scr tr"></i><i class="scr bl"></i><i class="scr br"></i>`;

// ==========================================================================
// a · service hatch — one bay, plate off
// ==========================================================================

/**
 * What is actually behind a bay plate: the pod, opened. No mechanism and no
 * metaphor — the sandbox that holds the network namespace, the container and
 * the layers its rootfs is assembled from, the cgroup the node clamps around
 * it, the volumes mounted in from outside, the veth that gives it an address,
 * and the probe whose failures drive the backoff timer.
 */
function podInternalsSvg(state: "play" | "error" | "empty", image: string, restarts: number): string {
	const running = state === "play";
	const err = state === "error";
	const live = state !== "empty";
	if (!live) {
		return `
		<svg class="brd int" viewBox="0 0 420 300" preserveAspectRatio="xMidYMid meet" aria-hidden="true">
			<rect class="sub" x="0" y="0" width="420" height="300" rx="2"/>
			<rect class="dash" x="96" y="44" width="300" height="168" rx="3"/>
			${silk(210, 132, "no sandbox · nothing scheduled here", "middle")}
			${ic(24, 236, 170, 30, "kubelet pod worker")}
			${val(212, 258, "0 containers")}
		</svg>`;
	}
	return `
	<svg class="brd int" viewBox="0 0 420 300" preserveAspectRatio="xMidYMid meet" aria-hidden="true">
		<rect class="sub" x="0" y="0" width="420" height="300" rx="2"/>
		${silk(24, 30, "pod · one sandbox, one container")}

		<!-- the sandbox: the pause container, and the namespaces it holds open -->
		<rect class="sandbox" x="96" y="44" width="300" height="168" rx="3"/>
		${silk(106, 62, "sandbox · pause · netns")}

		<!-- volumes are mounted in from the node, so they come from outside it -->
		<rect class="part" x="24" y="90" width="28" height="22" rx="1.5"/>
		${trace("M52 101 H116", true)}
		${silk(24, 84, "configmap")}
		<rect class="part" x="24" y="130" width="28" height="22" rx="1.5"/>
		${trace("M52 141 H116", true)}
		${silk(24, 124, "emptydir")}

		<!-- the container, and the layers its rootfs is stacked from -->
		<rect class="part ${running ? "on" : ""}" x="116" y="76" width="150" height="94" rx="2"/>
		${silk(126, 96, "container")}
		${val(126, 114, image)}
		${[126, 134, 142].map((y) => `<rect class="layer" x="126" y="${y}" width="130" height="5" rx="1"/>`).join("")}
		${silk(126, 162, "rootfs · 3 layers")}

		<!-- the cgroup the node clamps around it, and what it is drawing -->
		<path class="clamp" d="M108 76 h-8 v94 h8"/>
		<path class="clamp" d="M274 76 h8 v94 h-8"/>
		${silk(116, 186, "cgroup · cpu 500m")}
		<rect class="track" x="116" y="192" width="150" height="6" rx="1"/>
		<rect class="fill" x="116" y="192" width="${running ? 102 : 8}" height="6" rx="1"/>

		<!-- the veth pair: the only reason the pod has an address at all -->
		${trace("M266 100 H330", true)}
		${pad(330, 100, true)}
		${trace("M330 100 H396", true)}
		${silk(276, 90, "veth0 → cni0")}
		${val(276, 118, "10.244.0.7")}

		<!-- the probe, and the backoff timer its failures wind up -->
		<rect class="part" x="276" y="140" width="30" height="28" rx="1.5"/>
		${trace("M306 154 H336", err)}
		<rect class="part ${err ? "on" : ""}" x="336" y="138" width="44" height="32" rx="1.5"/>
		${silk(276, 186, "liveness · fail 3")}
		${val(276, 204, err ? `backoff 20s · ${restarts}` : "passing")}

		<!-- the pod worker that owns all of it, one goroutine per pod -->
		${ic(24, 236, 170, 30, "kubelet pod worker", true)}
		${trace("M110 236 V212", true)}
		${val(212, 258, err ? "sync 10s · ready 0/1" : "sync 10s · ready 1/1")}
	</svg>`;
}

function bayHatch(n: number, opts: { open: boolean; state: "play" | "error" | "empty"; pod: string; image: string; restarts: number }): string {
	const label = { play: "play", error: "error", empty: "no tape" }[opts.state];
	return `
	<div class="hbay ${opts.open ? "open" : ""}" data-bay="${n}">
		<div class="stack">
		<div class="inside">${podInternalsSvg(opts.state, opts.image || "—", opts.restarts)}</div>
		<div class="plateface amb-surface-darker amb-groove">
			${screws}
			<div class="pf-head"><span class="lbl">bay ${n}</span><span class="lbl st">${label}</span><span class="ctr">000</span></div>
			<div class="pf-win">
				${
					opts.state === "empty"
						? `<span class="pf-empty">a pod could live here</span>`
						: `<div class="pf-cass"><span class="pf-lab">${esc(opts.image)}</span><span class="pf-reels"><i></i><i></i></span></div>`
				}
			</div>
			<div class="pf-row"><span class="pf-scr">${opts.state === "empty" ? "——" : esc(opts.pod)}</span></div>
			<div class="pf-keys"><i class="${opts.state === "play" ? "on" : ""}">play</i><i>rew</i><i>stop</i><i>ejct</i></div>
		</div>
		</div>
		<button class="hatchbtn" type="button" data-hatch="${n}">
			<span class="ho">${opts.open ? "refit plate" : "undo 2 screws"}</span>
		</button>
	</div>`;
}

function conceptHatch(): string {
	const node = CLUSTER.nodes[0];
	const bays = [
		bayHatch(1, { open: true, state: "play", pod: "web·xk2p9", image: node.pods[0].image, restarts: 0 }),
		bayHatch(2, { open: false, state: "error", pod: "?load error", image: "go-api:2.4", restarts: 7 }),
		bayHatch(3, { open: false, state: "empty", pod: "", image: "", restarts: 0 }),
	].join("");
	return `
	<div class="pstage">
		<div class="hatchrow">${bays}</div>
		<p class="stagenote">
			The plate is held on by two captive screws and comes off in place — the unit stays
			in the rack, the rack stays whole, and the bay beside it is untouched. Behind it
			there is no mechanism to explain and no second metaphor: it is the pod, with the
			names it has in the API. The front says tape because loading one is what operating
			the machine feels like; this is what you loaded.
		</p>
	</div>`;
}

// ==========================================================================
// b · x-ray — the control plane, and what each control is wired to
// ==========================================================================

function controlBoardSvg(): string {
	const watches = 3 + CLUSTER.nodes.length;
	return `
	<svg class="brd" viewBox="0 0 1180 260" preserveAspectRatio="xMidYMid meet" aria-hidden="true">
		<rect class="sub" x="0" y="0" width="1180" height="260" rx="2"/>

		<!-- the bus: everything goes through the apiserver, and nothing goes round it -->
		${trace("M150 130 H1030", true, 3)}
		${silk(150, 118, "system bus")}

		<!-- etcd: battery-backed store. the only part that remembers. -->
		<g id="bp-etcd">${ic(60, 60, 78, 40, "etcd", true)}</g>
		<circle class="batt" cx="99" cy="132" r="13"/><path class="battp" d="M92 132 h14 M99 125 v14"/>
		${silk(60, 168, "nv store · cell")}
		${val(60, 182, `rev ${CLUSTER.rev}`)}
		${trace("M99 100 V119", true)}
		${pad(99, 130, true)}

		<!-- kube-apiserver: the bus controller everything is wired to -->
		<g id="bp-api">${ic(300, 92, 150, 76, "kube-apiserver", true)}</g>
		${trace("M375 168 V196 H236 V130", true)}
		${Array.from({ length: watches }, (_, i) => {
			const x = 470 + i * 46;
			return `${trace(`M${x} 130 V186`, i < watches - 1)}${pad(x, 190, i < watches - 1)}${silk(x, 206, `w${i + 1}`, "middle")}`;
		}).join("")}
		${silk(470, 226, `watch fan-out · ${watches} open`)}

		<!-- scheduler and controller-manager: two more chips on the same bus -->
		<g id="bp-sched">${ic(760, 60, 132, 40, "kube-scheduler")}</g>
		${trace("M826 100 V130")}${pad(826, 130)}
		<g id="bp-ctrl">${ic(760, 160, 132, 40, "ctrl-manager", true)}</g>
		${trace("M826 160 V130", true)}${pad(826, 130, true)}

		<!-- the rom socket the cartridge lands in -->
		<rect id="bp-rom" class="socket" x="960" y="86" width="120" height="88" rx="2"/>
		${Array.from({ length: 12 }, (_, i) => `<rect class="leg" x="${966 + i * 9.6}" y="176" width="4" height="6"/>`).join("")}
		${silk(960, 200, "rom socket · kernal")}
		${trace("M1020 86 V70 H1030 V130", true)}

		<!-- decoupling: the unglamorous parts that make the rest work -->
		${[520, 560, 600, 640, 700].map((x) => `<rect class="cap" x="${x}" y="52" width="9" height="16" rx="1"/>`).join("")}
		${silk(520, 42, "decoupling")}
	</svg>`;
}

function conceptXray(): string {
	return `
	<div class="pstage">
		<div class="xwrap" id="xwrap">
			<div class="xboard">${controlBoardSvg()}</div>
			<svg class="xldr" id="xldr" aria-hidden="true"></svg>
			<div class="xplate amb-surface amb-chamfer ambient">
				${screws}
				<div class="xp-head">
					<span class="dot"></span><span class="nm">control plane</span>
					<span class="sub">system board · kernal rom · ${esc(CLUSTER.name)}</span>
					<span class="xp-cart" data-xfrom="bp-rom" title="the rom socket it plugs into">kernal</span>
					<span class="xp-lamps">
						<i class="on" data-xfrom="bp-api" title="kube-apiserver"></i>
						<i class="on" data-xfrom="bp-sched" title="kube-scheduler"></i>
						<i class="on" data-xfrom="bp-ctrl" title="controller-manager"></i>
					</span>
					<span class="xp-scr" data-xfrom="bp-etcd" title="the store the number is read from">etcd rev ${CLUSTER.rev} · leader cp-0 · 3ms</span>
				</div>
				<div class="xp-ticker" data-xfrom="bp-api" title="a watch on the apiserver">started: container started · pulled: image web:1.27 already on device 8 · scheduled: assigned to node-c</div>
			</div>
		</div>
		<div class="pctl">
			<button class="pbtn on" type="button" data-xray="0">plate on</button>
			<button class="pbtn" type="button" data-xray="1">see through</button>
			<button class="pbtn" type="button" data-xray="2">board only</button>
		</div>
		<p class="stagenote">
			Nothing moves and nothing is removed: the plate turns to glass. It is the only one
			of the three that can show a control and the part that answers for it at the same
			time, which is the whole lesson — the readout is not the state, it is a lamp
			soldered to the thing that has the state.
		</p>
	</div>`;
}

// ==========================================================================
// c · slide-out — services, drawn in plan
// ==========================================================================

/**
 * The routing table is a crossbar: services down the side, endpoints across the
 * top, and a contact at every crossing that is closed when that endpoint is
 * ready. This is what iptables is, and it is the one part of the machine that
 * is genuinely better seen from above than from the front.
 */
function crossbarSvg(): string {
	const cols = [
		{ dev: 8, ready: true, svc: "web" },
		{ dev: 9, ready: true, svc: "web" },
		{ dev: 10, ready: true, svc: "web" },
		{ dev: 11, ready: false, svc: "web" },
		{ dev: 12, ready: true, svc: "api" },
		{ dev: 13, ready: false, svc: "api" },
		{ dev: 14, ready: true, svc: "api" },
	];
	const rows = [
		{ name: "web-svc :80", svc: "web", y: 96 },
		{ name: "api-svc :8080", svc: "api", y: 146 },
	];
	const x0 = 300;
	const dx = 90;
	const colX = (i: number) => x0 + dx * i;
	// the two service rails, fed from the stepper on the left
	const bars = rows
		.map(
			(r) => `
		${trace(`M266 ${r.y} H880`, true, 3)}
		${silk(266, r.y - 12, r.name)}`,
		)
		.join("");
	const columns = cols
		.map((c, i) => {
			const x = colX(i);
			return `
		${trace(`M${x} 76 V214`, c.ready)}
		${silk(x, 62, `dev ${c.dev}`, "middle")}
		${silk(x, 236, c.ready ? "ready" : "not ready", "middle")}
		${pad(x, 214, c.ready)}`;
		})
		.join("");
	// a contact sits at every crossing; only the closed ones conduct
	const contacts = rows
		.flatMap((r) =>
			cols.map((c, i) => {
				const x = colX(i);
				if (c.svc !== r.svc) return `<circle class="xopen" cx="${x}" cy="${r.y}" r="4"/>`;
				const closed = c.ready;
				return `<g class="xc">
					<circle class="pad ${closed ? "live" : ""}" cx="${x}" cy="${r.y}" r="7"/>
					${closed ? "" : `<path class="brk" d="M${x - 8} ${r.y - 8} L${x + 8} ${r.y + 8}"/>`}
				</g>`;
			}),
		)
		.join("");
	return `
	<svg class="brd plan" viewBox="0 0 940 300" preserveAspectRatio="xMidYMid meet" aria-hidden="true">
		<rect class="sub" x="0" y="0" width="940" height="300" rx="2"/>
		${bars}
		${columns}
		${contacts}
		<!-- the stepper that advances the chosen contact, one request at a time -->
		${ic(30, 102, 130, 32, "rr stepper", true)}
		${trace("M160 118 H266", true)}
		${ic(30, 162, 130, 32, "conntrack")}
		${trace("M160 178 H266", true)}
		${silk(30, 214, "round robin · one step per request")}
		${silk(910, 286, "closed = an endpoint the bus will answer with", "end")}
	</svg>`;
}

function conceptSlideOut(): string {
	return `
	<div class="pstage">
		<div class="drawer" id="drawer">
			<div class="planfig">
				<span class="figcap">fig. 2 · services board, plan · scale 1:1</span>
				${crossbarSvg()}
			</div>
			<div class="extlines"><i></i><i></i></div>
			<div class="slot">
				<div class="unitface amb-surface amb-chamfer ambient">
					${screws}
					<div class="uf-head"><span class="dot"></span><span class="nm">services</span><span class="sub">serial bus · every endpoint is a device number</span></div>
					<div class="uf-devs">
						${[8, 9, 10, 11, 12, 13, 14].map((d) => `<i><b>dev ${d}</b><s></s></i>`).join("")}
					</div>
				</div>
			</div>
		</div>
		<div class="pctl">
			<button class="pbtn on" type="button" data-drawer="0">seated</button>
			<button class="pbtn" type="button" data-drawer="1">pull forward</button>
		</div>
		<p class="stagenote">
			The unit comes forward on its runners and the board is drawn above it as a
			fold-out plan, the way a service manual does it — no perspective, no fake
			depth, just a second figure with extension lines back to the slot it came
			from. Worth it for one reason: a routing table is a matrix, and a matrix is
			unreadable in elevation and obvious from above.
		</p>
	</div>`;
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

const CONCEPTS: Concept[] = [
	{
		id: "panel-hatch",
		letter: "a",
		name: "service hatch",
		line: "two captive screws, and the plate comes off in place",
		thesis:
			"Undo two screws on one bay and the rack stays whole while that bay stops being a metaphor: what is behind the plate is the pod itself.",
		body: conceptHatch(),
		sees: [
			"That a pod is two containers, not one: a sandbox holding the network namespace, and the container you actually wrote — which is why the IP survives a restart and the process does not.",
			"The cgroup as a clamp the node puts around the container, with the limit engraved on it and the current draw underneath.",
			"That volumes come in from outside the sandbox, and the veth is the only reason the thing has an address at all.",
			"The probe wired to the backoff timer, which is the whole of CrashLoopBackOff in one picture.",
		],
		costs: [
			"One drawing per unit type, and each has to stay true as the simulator changes.",
			"Opening more than two at once turns the rack into a workshop bench.",
		],
	},
	{
		id: "panel-xray",
		letter: "b",
		name: "x-ray",
		line: "the plate turns to glass; the controls stay where they are",
		thesis:
			"A readout is not the state. It is a lamp soldered to the part that has the state, and this is the only view that can show both at once.",
		body: conceptXray(),
		sees: [
			"What each front control is actually wired to, by leader line — the etcd readout to the store, the lamps to their drivers, the cartridge to its socket.",
			"That everything goes through the apiserver and nothing goes round it: one bus, and every other chip hangs off it.",
			"etcd as the only part with a battery — the one component that remembers when the power goes.",
		],
		costs: [
			"Two layers competing for the same pixels; it needs the plate to fall to about a fifth or the board is mush.",
			"Says nothing about mechanism — there is nothing moving on a board.",
		],
	},
	{
		id: "panel-slideout",
		letter: "c",
		name: "slide-out",
		line: "the unit comes forward on its runners; the board is drawn in plan",
		thesis:
			"Some internals are a matrix, and a matrix is unreadable in elevation. Pull the unit out and draw it from above.",
		body: conceptSlideOut(),
		sees: [
			"iptables as what it is: a crossbar, with a contact at every service × endpoint crossing and only the ready ones closed.",
			"Round-robin as a stepper advancing along a row, one request at a time.",
			"That an unready endpoint is not missing — its contact is there and open, which is why it comes back instantly.",
		],
		costs: [
			"A second drawing vocabulary: plan and elevation do not mix on the same page without care.",
			"Only pays for itself on units whose internals are a grid; on a node it would be worse than the hatch.",
		],
	},
];

export function panelsSection(): string {
	const blocks = CONCEPTS.map(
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
	).join("");

	return `
	<section class="family" id="panels-off">
		<header class="famhead">
			<div>
				<span class="famkicker">behind the front</span>
				<h2>panels off</h2>
				<p class="famline">
					The side elevation explained the machine with a section cut — a drawing
					convention, not something you can do to a machine. This starts from a
					physical fact instead: the front panel is a plate, held on by two captive
					screws, and it comes off. Three gestures, each shown on the unit it suits,
					so together they also catalogue the internals: a pod, the control plane board,
					and the routing table.
				</p>
			</div>
			<div class="famnote">
				<span class="notehd">the rule they share</span>
				<p>
					The front is a metaphor because operating something needs one. Behind a plate
					there is no metaphor at all — what is back there is the Kubernetes object
					itself, with the names it has in the API: sandbox, cgroup, veth, informer,
					conntrack. Nothing behind a panel explains the tape.
				</p>
			</div>
		</header>
		${blocks}
	</section>`;
}

/**
 * Measure each control on the plate and the part on the board that answers for
 * it, and hang a leader between them. Measured rather than hand-placed, because
 * a leader that misses its part is worse than no leader at all.
 */
function drawLeaders(): void {
	const wrap = document.getElementById("xwrap");
	const svg = document.getElementById("xldr");
	if (!wrap || !svg) return;
	const wr = wrap.getBoundingClientRect();
	svg.setAttribute("viewBox", `0 0 ${wr.width} ${wr.height}`);
	const at = (el: Element) => {
		const r = el.getBoundingClientRect();
		return { x: r.left - wr.left + r.width / 2, y: r.top - wr.top + r.height / 2 };
	};
	const out: string[] = [];
	for (const from of wrap.querySelectorAll<HTMLElement>("[data-xfrom]")) {
		const target = document.getElementById(from.dataset.xfrom ?? "");
		if (!target) continue;
		const a = at(from);
		const b = at(target);
		out.push(leader(a.x, a.y, b.x, b.y));
	}
	svg.innerHTML = out.join("");
}

export function mountPanels(): void {
	const root = document.getElementById("panels-off");
	if (!root) return;
	drawLeaders();
	window.addEventListener("resize", drawLeaders);
	if (document.fonts) void document.fonts.ready.then(drawLeaders);

	root.addEventListener("click", (e) => {
		const t = e.target as HTMLElement;

		const hatch = t.closest<HTMLElement>("[data-hatch]");
		if (hatch) {
			const bay = hatch.closest<HTMLElement>(".hbay");
			if (bay) {
				const open = bay.classList.toggle("open");
				const label = hatch.querySelector(".ho");
				if (label) label.textContent = open ? "refit plate" : "undo 2 screws";
			}
			return;
		}

		const xray = t.closest<HTMLElement>("[data-xray]");
		if (xray) {
			const wrap = document.getElementById("xwrap");
			if (wrap) wrap.dataset.stage = xray.dataset.xray ?? "0";
			drawLeaders();
			for (const b of root.querySelectorAll<HTMLElement>("[data-xray]")) b.classList.toggle("on", b === xray);
			return;
		}

		const drawer = t.closest<HTMLElement>("[data-drawer]");
		if (drawer) {
			const el = document.getElementById("drawer");
			if (el) el.classList.toggle("out", drawer.dataset.drawer === "1");
			for (const b of root.querySelectorAll<HTMLElement>("[data-drawer]")) b.classList.toggle("on", b === drawer);
		}
	});
}
