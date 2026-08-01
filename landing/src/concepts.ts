// ==========================================================================
// design options — kubernetes as a retro computer system
//
// Four ways to imagine the cluster as computing hardware from the tape era,
// drawn in the same material as the live rack: graphite panels lit by
// ambientcss, one Braun-orange accent, honest amber readouts, engraved
// legends, smooth knobs. No audio equipment — no mixers, no channel strips,
// no faders. The moving parts here are reels, discs, drums, card decks,
// paper, lamps and switches.
//
// Every option describes the SAME cluster snapshot (below), so the four can
// be compared on what each one makes obvious and what each one hides.
// ==========================================================================

import "@ambientcss/css/ambient.css";
import "@ambientcss/components/styles.css";
import "./style.css";
import "./concepts.css";
import { btn, esc, knobHtml, led, mdot, rocker, seg } from "./widgets";

// ------------------------------------------------------------------ snapshot

type PodState = "ready" | "creating" | "crashloop" | "pending";

interface Pod {
	name: string;
	image: string;
	state: PodState;
	restarts: number;
}

interface Node {
	name: string;
	ready: boolean;
	pods: Pod[];
	cached: string[];
}

const WEB = "web:1.27";
const API = "go-api:2.4";

const CLUSTER = {
	name: "prod-eu-1",
	rev: 4187,
	slots: 8,
	rps: 6,
	ok: 1428,
	err: 12,
	latency: 34,
	deployments: [
		{ name: "web", image: WEB, desired: 4, ready: 3, port: 80 },
		{ name: "go-api", image: API, desired: 3, ready: 2, port: 8080 },
	],
	nodes: [
		{
			name: "node-a",
			ready: true,
			cached: [WEB, API],
			pods: [
				{ name: "web-xk2p9", image: WEB, state: "ready", restarts: 0 },
				{ name: "web-2mfd1", image: WEB, state: "ready", restarts: 0 },
				{ name: "go-api-q7z44", image: API, state: "ready", restarts: 1 },
			],
		},
		{
			name: "node-b",
			ready: true,
			cached: [WEB, API],
			pods: [
				{ name: "web-b8rr0", image: WEB, state: "ready", restarts: 0 },
				{ name: "go-api-k31vv", image: API, state: "crashloop", restarts: 7 },
			],
		},
		{
			name: "node-c",
			ready: true,
			cached: [WEB],
			pods: [
				{ name: "web-mm4tc", image: WEB, state: "creating", restarts: 0 },
				{ name: "go-api-9wpq2", image: API, state: "ready", restarts: 0 },
			],
		},
	] as Node[],
	pending: [{ name: "web-pd88x", image: WEB, state: "pending", restarts: 0 }] as Pod[],
};

const allPods = (): Pod[] => [...CLUSTER.nodes.flatMap((n) => n.pods), ...CLUSTER.pending];
const readyCount = (): number => allPods().filter((p) => p.state === "ready").length;
const desiredCount = (): number => CLUSTER.deployments.reduce((n, d) => n + d.desired, 0);

/** "go-api-k31vv" → "go-api·k31vv" — the identity is the suffix. */
const short = (name: string): string => {
	const i = name.lastIndexOf("-");
	return i < 0 ? name : `${name.slice(0, i)}·${name.slice(i + 1)}`;
};

const isApi = (image: string): boolean => image.startsWith("go-api");

const LAMP: Record<PodState, string> = {
	ready: "g",
	creating: "a blink",
	crashloop: "r blink",
	pending: "",
};

// ------------------------------------------------------------------ scaffolding

interface OptionSpec {
	no: string;
	id: string;
	name: string;
	line: string;
	/** The one-sentence claim the option is making about Kubernetes. */
	thesis: string;
	body: string;
	map: Array<[string, string]>;
	good: string[];
	cost: string[];
}

function optionHtml(o: OptionSpec): string {
	const rows = o.map
		.map(([k, v]) => `<div class="mrow"><span class="mk">${esc(k)}</span><span class="mv">${esc(v)}</span></div>`)
		.join("");
	const list = (items: string[]) => items.map((s) => `<li>${esc(s)}</li>`).join("");
	return `
	<section class="opt" id="${o.id}">
		<header class="opthead">
			<span class="optno">${o.no}</span>
			<div class="opttitle">
				<h2>${esc(o.name)}</h2>
				<p class="optline">${esc(o.line)}</p>
			</div>
			<p class="thesis">${esc(o.thesis)}</p>
		</header>
		<div class="optstage">${o.body}</div>
		<div class="optnotes">
			<div class="mapcard">
				<span class="notehd">what maps to what</span>
				<div class="maptable">${rows}</div>
			</div>
			<div class="notecard">
				<span class="notehd">what it makes obvious</span>
				<ul>${list(o.good)}</ul>
			</div>
			<div class="notecard">
				<span class="notehd">what it costs</span>
				<ul>${list(o.cost)}</ul>
			</div>
		</div>
	</section>`;
}

/** Engraved caption under a mechanism, in the panel's legend type. */
const cap = (s: string): string => `<span class="lbl">${esc(s)}</span>`;

/** A readout window. */
const lcd = (inner: string, style = ""): string => `<div class="lcd"${style ? ` style="${style}"` : ""}>${inner}</div>`;

// ==========================================================================
// 01 · machine room — a mainframe installation
// ==========================================================================

/** A reel of tape, seen face-on: hub, pack, flange. Pack thickness = how much is wound on. */
function reelHtml(opts: { image?: string; size?: "lg" | "sm"; spinning?: boolean; empty?: boolean }): string {
	const cls = [
		"reel3",
		opts.size === "sm" ? "sm" : "",
		opts.spinning ? "spin" : "",
		opts.empty ? "bare" : "",
		opts.image && isApi(opts.image) ? "api" : "",
	]
		.filter(Boolean)
		.join(" ");
	return `<div class="${cls}"${opts.image ? ` title="${esc(opts.image)}"` : ""}><i class="pack"></i><i class="hub"></i></div>`;
}

/** A vacuum column: tape hangs in a slack loop, so the reels and the head can move independently. */
function vcolHtml(fill: number): string {
	return `<div class="vcol amb-groove"><i style="height:${Math.round(fill * 100)}%"></i></div>`;
}

function tapeDrive(node: Node, idx: number): string {
	const mounted = node.pods[idx];
	const state = mounted?.state;
	const threaded = state === "ready" || state === "crashloop";
	const readout = mounted
		? state === "creating"
			? `<span class="acc">threading · 63%</span>`
			: state === "crashloop"
				? `<span class="err">re-thread ${mounted.restarts}</span>`
				: esc(short(mounted.name))
		: `<span class="dim">no reel</span>`;
	return `
	<div class="drive ${mounted ? "" : "vacant"} ${state === "crashloop" ? "fault" : ""}">
		<div class="dhead">
			<span class="did">${esc(node.name.replace("node-", "unit "))}·${idx}</span>
			${led(mounted ? LAMP[mounted.state] : "")}
		</div>
		<div class="reelbay">
			${reelHtml({ image: mounted?.image, spinning: threaded && state !== "crashloop", empty: !mounted })}
			<i class="path ${threaded ? "on" : ""}"></i>
			${reelHtml({ image: mounted?.image, size: "sm", spinning: threaded && state !== "crashloop", empty: !mounted })}
		</div>
		<div class="vbay">
			${vcolHtml(mounted ? 0.62 : 0.04)}
			<div class="headstack ${threaded ? "engaged" : ""}"><i></i><i></i><i></i></div>
			${vcolHtml(mounted ? 0.38 : 0.04)}
		</div>
		${lcd(readout, "font-size:9px;padding:4px 7px;")}
		<div class="dkeys">
			${btn("load", { tiny: true, disabled: !!mounted })}
			${btn("rew", { tiny: true, disabled: !mounted })}
			${btn("unld", { tiny: true, disabled: !mounted })}
		</div>
	</div>`;
}

function cabinetNode(node: Node): string {
	const slots = Array.from({ length: 2 }, (_, i) => tapeDrive(node, i)).join("");
	const spare = node.cached
		.map((im) => `<i class="reelspine ${isApi(im) ? "api" : ""}" title="${esc(im)}"></i>`)
		.join("");
	return `
	<div class="cab node ambient amb-surface amb-chamfer amb-elevation-2">
		<div class="cabhead">
			${mdot(node.ready ? "var(--ok)" : "var(--ink-mute)")}
			<span class="cabname">${esc(node.name.replace("node-", "node "))}</span>
			<span class="cabsub">tape controller · 2 transports</span>
		</div>
		<div class="drives">${slots}</div>
		<div class="cabfoot">
			<div class="sparerack">${spare || `<i class="reelspine bare"></i>`}</div>
			${cap(`local reel rack · ${node.cached.length} cached`)}
		</div>
	</div>`;
}

function optMachineRoom(): string {
	const lamps = Array.from({ length: 32 }, (_, i) =>
		led(i % 7 === 0 ? "a" : i % 3 === 0 ? "g" : i % 11 === 0 ? "g blink" : ""),
	).join("");
	const deck = Array.from({ length: 14 }, (_, i) => `<i style="--i:${i}"></i>`).join("");
	const queue = [...CLUSTER.pending, ...allPods().filter((p) => p.state === "creating")]
		.map(
			(p) =>
				`<div class="qrow"><span class="qm">mount</span><span class="qn">${esc(short(p.name))}</span><span class="qi">${esc(p.image)}</span></div>`,
		)
		.join("");

	const body = `
	<div class="mroom">
		<div class="library ambient amb-surface-darker amb-groove">
			${cap("reel library · one reel per image, and the cluster only ever copies it")}
			<div class="libshelf">
				${[WEB, API, "web:1.28-rc", "redis:7", "nginx:1.25", "busybox:1.36"]
					.map(
						(im) =>
							`<div class="libreel">${reelHtml({ image: im, size: "sm" })}<span class="libname">${esc(im)}</span></div>`,
					)
					.join("")}
			</div>
		</div>

		<div class="cabrow">
			<div class="cab reader ambient amb-surface amb-chamfer amb-elevation-2">
				<div class="cabhead">${mdot("var(--accent)")}<span class="cabname">card reader</span></div>
				<div class="hopper amb-groove"><div class="carddeck">${deck}</div></div>
				${cap("input hopper · a manifest is a deck")}
				<div class="stacker amb-groove"></div>
				${cap("stacker")}
				<div class="dkeys">${btn("read", { tiny: true, accent: true })}${btn("eof", { tiny: true })}</div>
			</div>

			<div class="cab cpu ambient amb-surface amb-chamfer amb-elevation-2">
				<div class="cabhead">${mdot("var(--ok)")}<span class="cabname">control frame</span><span class="cabsub">${esc(CLUSTER.name)}</span></div>
				<div class="lampfield amb-groove">${lamps}</div>
				${cap("condition lamps")}
				<div class="drum amb-groove"><i class="drumhead"></i></div>
				${cap(`log drum · etcd · rev ${CLUSTER.rev}`)}
				<div class="queue amb-surface-darker amb-groove">
					<span class="qhd">mount queue</span>
					${queue || `<div class="qrow"><span class="qm dim">idle</span></div>`}
				</div>
				${cap("the scheduler is the queue an operator works down")}
			</div>

			${CLUSTER.nodes.map(cabinetNode).join("")}

			<div class="cab file ambient amb-surface amb-chamfer amb-elevation-2">
				<div class="cabhead">${mdot("var(--ok)")}<span class="cabname">disc file</span></div>
				<div class="platterbay amb-groove">
					<i class="dplat"></i><i class="dplat"></i><i class="dplat"></i><i class="dplat"></i>
					<i class="arm"></i>
				</div>
				${cap("persistent volume · 20gi · rwo")}
				<div class="dkeys">${btn("bind", { tiny: true })}${btn("unbind", { tiny: true, disabled: true })}</div>
			</div>
		</div>
		<div class="raisedfloor"></div>
	</div>`;

	return optionHtml({
		no: "01",
		id: "opt-machine-room",
		name: "machine room",
		line: "a mainframe installation seen in elevation — card reader, control frame, tape units, disc file",
		thesis:
			"A cluster is an installation, not a device: separate cabinets that only cooperate because an operator keeps feeding the queue.",
		body,
		map: [
			["container image", "a reel in the library — the copy that never runs"],
			["pod", "a reel mounted and threaded on a transport"],
			["node", "the tape controller and its transports — hardware that never travels"],
			["kubelet", "the transport's own logic: thread, run, re-thread on fault"],
			["scheduler", "the mount queue on the control frame"],
			["etcd", "the log drum — one write head, everything else reads behind it"],
			["kubectl apply", "a card deck through the reader"],
			["image cache", "the local reel rack beside each unit"],
			["restart", "a re-thread; the reel stays mounted"],
			["persistent volume", "the disc file, bound to one unit at a time"],
		],
		good: [
			"That images are inert copies and pods are mounted instances — the reel/transport split is the whole idea.",
			"That scheduling is a queue of mount requests, and that a queue can be worked by hand.",
			"Scale: cabinets are addable, and a room full of them still reads as one machine.",
		],
		cost: [
			"Wide. The elevation wants horizontal room, and mobile has none.",
			"Two transports per cabinet is honest for tape and thin for Kubernetes — 30 pods a node won't draw.",
			"Networking is nearly invisible; a machine room has channels, not a service mesh.",
		],
	});
}

// ==========================================================================
// 02 · front panel — a minicomputer console
// ==========================================================================

function registerRow(label: string, bits: string[], sub: string): string {
	return `
	<div class="regrow">
		<span class="reglbl">${esc(label)}</span>
		<div class="bits">${bits.join("")}</div>
		<span class="regsub">${esc(sub)}</span>
	</div>`;
}

function optFrontPanel(): string {
	const rev = CLUSTER.rev;
	const bitsOf = (n: number, width: number) =>
		Array.from({ length: width }, (_, i) => led(((n >> (width - 1 - i)) & 1) === 1 ? "a" : ""));

	// The cluster register: one row per node, one lamp per pod slot.
	const nodeRows = CLUSTER.nodes
		.map((node) => {
			const lamps = Array.from({ length: CLUSTER.slots }, (_, i) => {
				const p = node.pods[i];
				return `<span class="cellwrap" title="${esc(p ? `${p.name} · ${p.state}` : "empty slot")}">${led(p ? LAMP[p.state] : "")}</span>`;
			}).join("");
			// The switches are the desired state; the lamps are the observed state.
			const switches = Array.from({ length: CLUSTER.slots }, (_, i) => {
				const want = i < node.pods.length;
				return `<span class="tog ${want ? "up" : ""}"><i></i></span>`;
			}).join("");
			return `
			<div class="clrow">
				<span class="clname">${esc(node.name.replace("node-", "node "))}</span>
				<div class="bits">${lamps}</div>
				<div class="togs">${switches}</div>
				<span class="clsub">${node.pods.filter((p) => p.state === "ready").length}/${node.pods.length} up</span>
			</div>`;
		})
		.join("");

	const nixie = (n: number, width: number) =>
		`<div class="nixie">${String(n).padStart(width, "0").split("").map((d) => `<i>${d}</i>`).join("")}</div>`;

	const cards = CLUSTER.nodes
		.map(
			(node) => `
		<div class="board">
			<i class="edge"></i>
			<span class="bname">${esc(node.name)}</span>
			${led(node.ready ? "g" : "")}
			<i class="ejector"></i>
		</div>`,
		)
		.join("");

	const body = `
	<div class="fpanel ambient amb-surface amb-chamfer amb-elevation-2">
		<div class="conhead">
			<div class="dectapes">
				<div class="dtu"><div class="dtwin amb-groove">${reelHtml({ size: "sm", spinning: true })}${reelHtml({ size: "sm", spinning: true })}</div>${cap("etcd")}</div>
				<div class="dtu"><div class="dtwin amb-groove">${reelHtml({ size: "sm", image: API })}${reelHtml({ size: "sm", image: API })}</div>${cap("registry")}</div>
			</div>
			<div class="contitle">
				<span class="cmodel">k8s/1</span>
				<span class="cserial">${esc(CLUSTER.name)} · v1.31</span>
			</div>
			<div class="counters">
				<div class="cl">${nixie(rev, 5)}${cap("revision")}</div>
				<div class="cl">${nixie(readyCount(), 3)}${cap("running")}</div>
				<div class="cl">${nixie(desiredCount(), 3)}${cap("desired")}</div>
			</div>
		</div>

		<div class="hair"></div>

		<div class="regbank">
			${registerRow("revision", bitsOf(rev, 16), "etcd · 16 bit")}
			${registerRow("conditions", [
				led("g"),
				led("g"),
				led("a"),
				led(""),
				led("r blink"),
				led(""),
				led("g"),
				led(""),
			], "ready · sched · ctrl · etcd · disk · mem · pid · net")}
		</div>

		<div class="hair"></div>

		<div class="clusterreg">
			<div class="cregcap"><span class="lbl">observed · lamps</span><span class="lbl">desired · switches</span></div>
			${nodeRows}
			<div class="clrow ghostrow">
				<span class="clname">wait</span>
				<div class="bits">${CLUSTER.pending.map(() => led("a blink")).join("")}${Array.from({ length: CLUSTER.slots - CLUSTER.pending.length }, () => led("")).join("")}</div>
				<div class="togs">${Array.from({ length: CLUSTER.slots }, (_, i) => `<span class="tog ${i < CLUSTER.pending.length ? "up" : ""}"><i></i></span>`).join("")}</div>
				<span class="clsub">unscheduled</span>
			</div>
		</div>

		<div class="hair"></div>

		<div class="conctl">
			<div class="cl">
				<div class="selector">
					${[0, 1, 2, 3, 4].map((i) => `<i class="detent ${i === 2 ? "on" : ""}" style="--a:${(i / 4) * 270 - 135 + 180}deg"></i>`).join("")}
					${knobHtml({ value: 2, min: 0, max: 4, act: "sel", ariaLabel: "function selector", size: "mid" })}
				</div>
				${cap("dep · pod · svc · node · evt")}
			</div>
			<div class="cl">${rocker(true, "run", "run", "hlt", "run or halt")}${cap("run · halt")}</div>
			<div class="cl">${rocker(false, "lock", "lck", "off", "api read-only lock")}${cap("lock")}</div>
			<div class="keyrow">
				${btn("examine", { tiny: true })}
				${btn("deposit", { tiny: true })}
				${btn("cont", { tiny: true })}
				${btn("single step", { tiny: true })}
				${btn("reconcile", { tiny: true, accent: true })}
			</div>
			<div class="cage amb-surface-darker amb-groove">
				<span class="cagehd">bus</span>
				${cards}
			</div>
		</div>
	</div>`;

	return optionHtml({
		no: "02",
		id: "opt-front-panel",
		name: "front panel",
		line: "one minicomputer console — lamp registers above, toggle registers below, a card cage on the bus",
		thesis:
			"Desired and observed are two rows of the same register: you set the switches, and the lamps chase them.",
		map: [
			["desired state", "the toggle register — you set it by hand and it stays set"],
			["observed state", "the lamp register directly above it"],
			["reconciliation", "lamps chasing switches; a mismatch is a lit disagreement"],
			["pod", "one lamp in the cluster register"],
			["node", "a plug-in board on the bus, with its own row"],
			["etcd", "the left DECtape — small, slow, and the only thing that remembers"],
			["registry", "the right DECtape"],
			["namespace / kind", "the rotary function selector"],
			["api freeze", "the lock switch"],
			["kubectl get", "examine · kubectl apply, deposit"],
		],
		good: [
			"Drift. A row where the lamps don't match the switches is the entire control-loop story, told without words.",
			"Density: a hundred pods fit on one panel and still read at a glance.",
			"It is the most honest about Kubernetes being a state machine rather than a set of machines.",
		],
		cost: [
			"Abstract. A lamp is a pod with no name, no image and no logs.",
			"Bits stop being charming past a few nodes per row; you end up paging the register.",
			"Nothing moves except the tapes, so the cluster never looks alive.",
		],
		body,
	});
}

// ==========================================================================
// 03 · control desk — a process-control console
// ==========================================================================

function annunciator(): string {
	const tiles: Array<[string, "" | "warn" | "crit"]> = [
		["crashloop\nbackoff", "crit"],
		["image pull\nin progress", "warn"],
		["pod\nunschedulable", "warn"],
		["node not\nready", ""],
		["disk\npressure", ""],
		["oom\nkilled", ""],
		["endpoint\nnot ready", "warn"],
		["quota\nexceeded", ""],
	];
	return tiles
		.map(
			([t, s]) =>
				`<div class="ann ${s} ${s ? "lit" : ""}"><span>${esc(t).replace("\n", "<br>")}</span></div>`,
		)
		.join("");
}

/** The engraved mimic: traffic in, through the service bus, out to the node bays. */
function mimic(): string {
	const first = 400;
	const pitch = 330;
	const last = first + pitch * (CLUSTER.nodes.length - 1);
	const bays = CLUSTER.nodes
		.map((node, i) => {
			const x = first + i * pitch;
			const up = node.pods.filter((p) => p.state === "ready").length;
			const bad = node.pods.some((p) => p.state === "crashloop");
			const cells = node.pods
				.map((p, j) => {
					const cls = p.state === "ready" ? "ok" : p.state === "crashloop" ? "crit" : "warn";
					return `<circle class="lamp ${cls}" cx="${x - 96 + j * 34}" cy="126" r="7"/>`;
				})
				.join("");
			return `
		<path class="sig" d="M${x} 52 V84"/>
		<rect class="part" x="${x - 118}" y="84" width="236" height="58" rx="3"/>
		<circle class="lamp ${bad ? "warn" : "ok"}" cx="${x - 100}" cy="100" r="5"/>
		${mimicLabel(x - 84, 104, `${node.name}  ${up}/${node.pods.length}`, "start")}
		<path class="thin" d="M${x - 118} 112 h236"/>
		${cells}
		${mimicLabel(x + 108, 132, "pods", "end")}`;
		})
		.join("");

	return `
	<svg class="mech mimicsvg" viewBox="0 0 1200 176" preserveAspectRatio="xMidYMid meet" aria-hidden="true">
		<!-- ingress -->
		<path class="sig" d="M24 32 H104"/>
		<path class="thin" d="M104 32 l-11 -5 M104 32 l-11 5"/>
		${mimicLabel(24, 54, `ingress · ${CLUSTER.rps} req/s`, "start")}
		<rect class="part" x="104" y="14" width="92" height="36" rx="3"/>
		${mimicLabel(150, 37, "svc :80")}
		<!-- the service bus, engraved across the desk, stopping at the last bay -->
		<path class="busline" d="M196 32 H${last}"/>
		${mimicLabel(280, 18, "service bus", "start")}
		${bays}
		<!-- the return path, dashed: it is there, it is just not what you watch -->
		<path class="ghost" d="M${last} 142 V166 H196 V50"/>
		${mimicLabel(last - 30, 160, "return", "end")}
	</svg>`;
}

function mimicLabel(x: number, y: number, s: string, anchor: "start" | "middle" | "end" = "middle"): string {
	return `<text class="ml" x="${x}" y="${y}" text-anchor="${anchor}">${esc(s)}</text>`;
}

function station(d: (typeof CLUSTER.deployments)[number]): string {
	const err = d.desired - d.ready;
	const pct = Math.max(0, Math.min(1, 0.5 + err / 8));
	return `
	<div class="station amb-surface-darker amb-groove">
		<span class="stname">${esc(d.name)}</span>
		<div class="stbody">
			<div class="cl">
				${knobHtml({ value: d.desired, min: 0, max: 8, act: `set|${d.name}`, ariaLabel: `${d.name} replicas`, size: "mid" })}
				${cap(`setpoint ${d.desired}`)}
			</div>
			<div class="nullmeter amb-groove">
				<i class="zero"></i>
				<i class="pen ${err === 0 ? "null" : ""}" style="top:${(pct * 100).toFixed(1)}%"></i>
			</div>
			<div class="cl">
				${cap("error")}
				${lcd(err === 0 ? `<span class="dim">null</span>` : `<span class="err">${err > 0 ? "+" : ""}${err}</span>`, "font-size:10px;padding:3px 8px;")}
			</div>
		</div>
		<div class="strow">
			${rocker(true, `auto|${d.name}`, "aut", "man", `${d.name} controller auto`)}
			${cap("auto · man")}
			<span class="stpv">pv ${d.ready}</span>
		</div>
	</div>`;
}

function recorder(): string {
	// Three pens on one paper roll: replicas, latency, errors. The trace is the
	// only place in any of these options where the cluster's past is visible.
	const trace = (cls: string, seed: number, amp: number, base: number) => {
		const pts = Array.from({ length: 60 }, (_, i) => {
			const y = base + Math.sin((i + seed) / 4.2) * amp + Math.sin((i + seed) / 1.7) * (amp / 3);
			return `${(i * 13).toFixed(0)},${y.toFixed(1)}`;
		});
		return `<polyline class="pen ${cls}" points="${pts.join(" ")}"/>`;
	};
	return `
	<div class="recorder">
		<div class="paper amb-groove">
			<svg viewBox="0 0 767 150" preserveAspectRatio="none" aria-hidden="true">
				${Array.from({ length: 7 }, (_, i) => `<line class="grid" x1="0" y1="${i * 25}" x2="767" y2="${i * 25}"/>`).join("")}
				${Array.from({ length: 16 }, (_, i) => `<line class="grid v" x1="${i * 51}" y1="0" x2="${i * 51}" y2="150"/>`).join("")}
				${trace("p1", 0, 16, 44)}
				${trace("p2", 9, 22, 88)}
				${trace("p3", 21, 8, 128)}
			</svg>
			<i class="penbar"></i>
		</div>
		<div class="reclegend">
			<span><i class="k p1"></i>replicas ready</span>
			<span><i class="k p2"></i>p50 latency ${CLUSTER.latency}ms</span>
			<span><i class="k p3"></i>5xx ${CLUSTER.err}</span>
			<span class="dim">chart speed 20mm/min · 30 min shown</span>
		</div>
	</div>`;
}

function optControlDesk(): string {
	const body = `
	<div class="desk">
		<div class="deskback ambient amb-surface amb-chamfer amb-elevation-2">
			<div class="annbank">${annunciator()}</div>
			<div class="annctl">
				${cap("annunciator · a condition latches lit until it is acknowledged")}
				<div class="keyrow">${btn("acknowledge", { tiny: true, accent: true })}${btn("lamp test", { tiny: true })}${btn("reset", { tiny: true })}</div>
			</div>
		</div>
		<div class="desktop ambient amb-surface amb-chamfer amb-elevation-1">
			<div class="mimicwrap">${mimic()}</div>
			<div class="hair"></div>
			<div class="deskrow">
				<div class="stations">${CLUSTER.deployments.map(station).join("")}</div>
				${recorder()}
			</div>
		</div>
	</div>`;

	return optionHtml({
		no: "03",
		id: "opt-control-desk",
		name: "control desk",
		line: "a process-control console — engraved mimic diagram, latching annunciator, setpoint stations, chart recorder",
		thesis:
			"Kubernetes is a plant under closed-loop control: you move setpoints, controllers chase them, and the recorder keeps the receipts.",
		map: [
			["deployment", "a control station: one setpoint knob, one null meter"],
			["replicas: desired", "the setpoint"],
			["replicas: ready", "the process variable, on the pen"],
			["controller", "the loop between them; auto/man is the pause switch"],
			["events & conditions", "the annunciator — latched, lit, acknowledged"],
			["service routing", "the engraved mimic across the desk"],
			["node", "a bay on the mimic with its own lamps"],
			["metrics history", "the paper roll — the only past any of these options shows"],
			["kubectl scale", "turning the knob"],
			["alerting", "a legend window latching, which no dashboard beats"],
		],
		good: [
			"Reconciliation, exactly: setpoint against process variable, with the error drawn as a needle off null.",
			"Time. The chart roll is the only element here that shows what the cluster was doing a minute ago.",
			"Alerting feels correct — a latched annunciator is what an alert wishes it were.",
		],
		cost: [
			"Pods barely exist; a control desk thinks in aggregates, so individual workloads get lost.",
			"Bounded: a station per deployment stops working somewhere around a dozen.",
			"The mimic must be drawn per topology, so it can't be generated from arbitrary manifests.",
		],
		body,
	});
}

// ==========================================================================
// 04 · desk machine — one micro on a desk
// ==========================================================================

function discDrive(node: Node): string {
	const p = node.pods[0];
	const busy = p?.state === "creating";
	return `
	<div class="ddrive">
		<div class="dslot amb-groove ${p ? "loaded" : ""}">
			${p ? `<div class="disc ${isApi(p.image) ? "api" : ""} ${busy ? "busy" : ""}"><i class="shutter"></i><i class="dlabel">${esc(short(p.name))}</i></div>` : ""}
			<i class="latch"></i>
		</div>
		<div class="drow">${led(p ? LAMP[p.state] : "")}<span class="dvname">${esc(node.name.replace("node-", "drv "))}</span><span class="dvsub">${node.pods.length} loaded</span></div>
	</div>`;
}

function crtLines(): string {
	const rows = [
		`<span class="p">$</span> kubectl get pods -o wide`,
		`${"NAME".padEnd(16)}READY  ${"STATUS".padEnd(20)}NODE`,
		...allPods().map((p) => {
			const status =
				p.state === "ready"
					? "Running"
					: p.state === "creating"
						? "ContainerCreating"
						: p.state === "crashloop"
							? "CrashLoopBackOff"
							: "Pending";
			const node = CLUSTER.nodes.find((n) => n.pods.includes(p))?.name ?? "<none>";
			const cls = p.state === "crashloop" ? "err" : p.state === "ready" ? "" : "acc";
			return `<span class="${cls}">${esc(short(p.name).padEnd(16))}${p.state === "ready" ? "1/1" : "0/1"}    ${esc(status.padEnd(20))}${esc(node)}</span>`;
		}),
		`<span class="p">$</span> <i class="curs"></i>`,
	];
	return rows.map((r) => `<div class="crtline">${r}</div>`).join("");
}

function optDeskMachine(): string {
	const body = `
	<div class="micro ambient amb-surface amb-chamfer amb-elevation-2">
		<div class="microtop">
			<div class="crtcase ambient amb-surface-darker amb-chamfer">
				<div class="crt">${crtLines()}</div>
				<div class="crtfoot">${cap("console · the api, typed at")}<div class="cl">${knobHtml({ value: 6, min: 0, max: 10, act: "bright", ariaLabel: "brightness", size: "sml" })}${cap("bright")}</div></div>
			</div>
			<div class="microside">
				<div class="cartport amb-groove">
					<div class="cart"><i class="clip"></i><span>${esc(WEB)}</span></div>
					<i class="portlip"></i>
				</div>
				${cap("image cartridge · seated, not copied")}
				<div class="drivestack">${CLUSTER.nodes.map(discDrive).join("")}</div>
				${cap("disc units · one per node")}
			</div>
		</div>
		<div class="hair"></div>
		<div class="microfoot">
			<div class="fkeys">
				${["apply", "get", "logs", "exec", "scale", "delete"].map((k, i) => btn(k, { tiny: true, accent: i === 0 })).join("")}
			</div>
			<div class="cl">
				${knobHtml({ value: CLUSTER.rps, min: 0, max: 20, act: "rps", ariaLabel: "requests per second", size: "sml" })}
				${cap(`load ${CLUSTER.rps}/s`)}
			</div>
			<div class="cl">
				<div class="hbar">${[0.1, 20, 40, 80, 120].map((t, i) => seg(CLUSTER.latency > t, i >= 3 ? "a" : "g")).join("")}</div>
				${cap(`p50 ${CLUSTER.latency}ms`)}
			</div>
			${lcd(`2xx ${CLUSTER.ok} · <span class="err">err ${CLUSTER.err}</span>`, "font-size:10px;")}
			<div class="bus amb-groove">${Array.from({ length: 22 }, () => "<i></i>").join("")}</div>
			${cap("expansion bus")}
			<div class="cl">${rocker(true, "pwr", "i", "o", "power")}${cap("power")}</div>
		</div>
	</div>`;

	return optionHtml({
		no: "04",
		id: "opt-desk-machine",
		name: "desk machine",
		line: "one micro, all of it on a desk — screen, cartridge port, disc units, function keys",
		thesis:
			"A cluster can be a single personal machine you sit in front of, where the API is a prompt and a node is a drive.",
		map: [
			["cluster", "the box — there is exactly one, and it is in front of you"],
			["node", "a disc unit in the stack"],
			["pod", "a disc loaded in a unit, spinning while it runs"],
			["container image", "the cartridge in the port — seated, never copied"],
			["kubectl", "the prompt on the screen, and the function keys under it"],
			["kubelet", "the drive's own controller: load, spin, retry"],
			["traffic", "the load knob and its level bar"],
			["scale", "a function key, not a ceremony"],
			["cluster off", "the power switch — one switch for the whole thing"],
		],
		good: [
			"Approachability. Nothing about it says data centre, which suits a browser toy people meet for the first time.",
			"The CRT gives real kubectl output a home, so the metaphor and the actual API can sit side by side.",
			"It fits a laptop screen without scrolling — the only one of the four that does.",
		],
		cost: [
			"It scales to about three nodes and then lies.",
			"A single box quietly contradicts the thing Kubernetes exists for — distribution.",
			"Closest to the audio-rack look we're leaving, so it risks reading as a re-skin rather than a rethink.",
		],
		body,
	});
}

// ==========================================================================
// page
// ==========================================================================

const OPTIONS = [
	{ id: "opt-machine-room", no: "01", name: "machine room" },
	{ id: "opt-front-panel", no: "02", name: "front panel" },
	{ id: "opt-control-desk", no: "03", name: "control desk" },
	{ id: "opt-desk-machine", no: "04", name: "desk machine" },
];

function mount(): void {
	const nav = OPTIONS.map(
		(o) => `<a class="jump" href="#${o.id}"><span class="jn">${o.no}</span>${esc(o.name)}</a>`,
	).join("");

	$("optnav").innerHTML = nav;
	$("options").innerHTML = [optMachineRoom(), optFrontPanel(), optControlDesk(), optDeskMachine()].join("");
	$("snapshot").innerHTML = `
		<span>cluster <b>${esc(CLUSTER.name)}</b></span>
		<span>${CLUSTER.nodes.length} nodes</span>
		<span>${readyCount()}/${desiredCount()} replicas ready</span>
		<span>1 crashloop · 1 pulling · 1 unscheduled</span>
		<span>etcd rev ${CLUSTER.rev}</span>`;
}

const $ = (id: string): HTMLElement => document.getElementById(id)!;

mount();
