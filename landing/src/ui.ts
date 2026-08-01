import type { Sim, PulseInfo, PodUiState } from "./sim";
import { presets } from "./manifests";
import { btn, esc, knobHtml, led, mdot, rocker, seg } from "./widgets";
import { ic, pad, screws, silk, trace, val } from "./schematic";

interface Cable {
	key: string;
	from: string;
	to: string;
	color: string;
	width: number;
}

type SlotEntry = { kind: "pod"; ref: string } | { kind: "cache"; ref: string };
type View = "front" | "back";

const VIEW_NEXT: Record<View, View> = { front: "back", back: "front" };
const VIEW_LABEL: Record<View, string> = {
	front: "flip to back",
	back: "flip to front",
};
const FACE_ID: Record<View, string> = { front: "face-front", back: "face-back" };
const CABLE_ID: Record<View, string> = { front: "cables-f", back: "cables-b" };

const SLOTS_PER_NODE = 8;
const IMAGE_SIZES: Record<string, string> = {
	"web:1.27": "84mb",
	"web:1.28-rc": "86mb",
	"go-api:2.4": "112mb",
};

let sim: Sim;
let view: View = "front";
let lastHitPod = "—";
let selDeploy = "web";
let selNode = "";
const pathByKey = new Map<string, { el: SVGPathElement; svg: SVGSVGElement }>();
let renderQueued = false;
let lastRender = 0;
/** Sticky slot assignment per node so pods don't jump between slots on re-render. */
const slotMaps = new Map<string, Array<SlotEntry | null>>();
/** First time we saw a pod, for the fake pull-progress percentage. */
const podFirstSeen = new Map<string, number>();
/** The one bay whose plate is currently off, as "node|slot". One at a time. */
let openBay: string | null = null;
/** Whether the services unit is pulled forward on its runners. */
let svcOut = false;

const $ = (id: string) => document.getElementById(id)!;

/** "web-657f695b77-xk2p9" → "web·xk2p9" — the RS hash is noise, the suffix is the pod's identity. */
function short(name: string): string {
	const parts = name.split("-");
	if (parts.length < 2) return name;
	return `${parts[0]}·${parts[parts.length - 1]}`;
}

function isApiImage(image: string): boolean {
	return image.startsWith("go-api");
}

function imageSize(image: string): string {
	return IMAGE_SIZES[image] ?? "—";
}

function hashOf(s: string): number {
	let h = 0;
	for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) | 0;
	return Math.abs(h);
}

// ============================================================ pod slots

/**
 * Keep slot positions sticky: a pod (or cached image) stays in the slot it
 * landed in until it disappears; newcomers take the first free slot.
 */
function slotEntries(nodeName: string): Array<SlotEntry | null> {
	let arr = slotMaps.get(nodeName);
	if (!arr) {
		arr = Array<SlotEntry | null>(SLOTS_PER_NODE).fill(null);
		slotMaps.set(nodeName, arr);
	}
	const pods = sim.podsOnNode(nodeName);
	const podNames = new Set(pods.map((p) => p.metadata?.name ?? ""));
	const cached = new Set(sim.cachedImages(nodeName));
	for (let i = 0; i < SLOTS_PER_NODE; i++) {
		const e = arr[i];
		if (!e) continue;
		if (e.kind === "pod" && !podNames.has(e.ref)) arr[i] = null;
		if (e.kind === "cache" && !cached.has(e.ref)) arr[i] = null;
	}
	const assigned = new Set(arr.filter((e): e is SlotEntry => e !== null).map((e) => `${e.kind}:${e.ref}`));
	for (const p of pods) {
		const name = p.metadata?.name ?? "";
		if (assigned.has(`pod:${name}`)) continue;
		const free = arr.indexOf(null);
		if (free < 0) break;
		arr[free] = { kind: "pod", ref: name };
		assigned.add(`pod:${name}`);
	}
	for (const image of cached) {
		if (assigned.has(`cache:${image}`)) continue;
		const free = arr.indexOf(null);
		if (free < 0) break;
		arr[free] = { kind: "cache", ref: image };
		assigned.add(`cache:${image}`);
	}
	return arr;
}

function pullPct(podName: string): number {
	const t0 = podFirstSeen.get(podName) ?? Date.now();
	if (!podFirstSeen.has(podName)) podFirstSeen.set(podName, t0);
	return Math.min(97, Math.max(4, Math.round(((Date.now() - t0) / 2800) * 100)));
}

function counterHtml(n: number): string {
	const digits = String(Math.min(999, n)).padStart(3, "0").split("");
	return `<div class="counter" title="restarts">${digits.map((d) => `<i>${d}</i>`).join("")}</div>`;
}

/** A container image as a minimal cassette: shell, label strip, two hubs, thin tape. */
function cassetteHtml(image: string, rolling: boolean): string {
	return `
	<div class="cass ${isApiImage(image) ? "api" : ""} ${rolling ? "rolling" : ""}">
		<div class="clabel"><span>${esc(image)}</span><span class="sz">${imageSize(image)}</span></div>
		<div class="cwin"><span class="reel"></span><span class="tape"></span><span class="reel"></span></div>
	</div>`;
}

/**
 * The four transport keys of a tape unit, which happen to be the four things
 * you can do to a pod. The mapping is literal, not a rename: rewinding a tape
 * and playing it again *is* a restart, and stopping the transport leaves the
 * tape seated, which is exactly what deleting a pod does to its image.
 */
function keysHtml(opts: {
	running: boolean;
	restartArmed: boolean;
	restartAct?: string;
	killAct?: string;
	ejectAct?: string;
}): string {
	const key = (label: string, cls: string, act: string | undefined, title: string) => `
	<div class="key">
		<button class="cap-btn ambient amb-chamfer amb-surface ${cls}" type="button" ${act ? `data-act="${esc(act)}"` : "disabled"} title="${esc(title)}">${label}</button>
	</div>`;
	return `
	<div class="keys">
		${key("play", opts.running ? "play" : "", undefined, opts.running ? "running — the kubelet holds this key down" : "play — the kubelet presses this when the pod starts")}
		${key("rew", opts.restartArmed ? "on" : "", opts.restartAct, "rewind and play again — restart the pod")}
		${key("stop", "", opts.killAct, "stop the transport — delete the pod; the tape stays seated")}
		${key("ejct", "", opts.ejectAct, "eject the tape — discard the cached image (image gc)")}
	</div>`;
}

/** A 6-pin DIN socket. Every wire in the machine lands in one of these. */
function dinHtml(id: string | undefined, small = false): string {
	return `<div class="din${small ? " s" : ""}"${id ? ` id="${esc(id)}"` : ""}><i></i><i></i><i></i><i></i><i></i><i></i></div>`;
}

/** An edge connector — the expansion and user ports. */
function edgeHtml(n: number): string {
	return `<div class="edgecon">${Array.from({ length: n }, () => "<i></i>").join("")}</div>`;
}

// ============================================================ behind the plate
//
// The front of the machine is a metaphor, because operating something needs
// one. Behind a plate there is no metaphor at all: what is back there is the
// Kubernetes object itself, with the names it has in the API.

/** The pod's address, if it has got one yet. */
function podIp(podName: string): string {
	for (const svc of ["web-svc", "api-svc"]) {
		if (!sim.services.has(svc)) continue;
		const ep = sim.endpointsOf(svc).find((e) => e.podName === podName);
		if (ep?.ip) return ep.ip;
	}
	return "—";
}

/**
 * A pod, opened: the sandbox holding the network namespace, the container and
 * the layers its rootfs is stacked from, the cgroup the node clamps around it,
 * the volumes mounted in from outside, the veth that is the only reason it has
 * an address, and the probe whose failures wind up the backoff timer.
 */
function podInternals(entry: SlotEntry | null): string {
	const frame = (body: string) => `
	<svg class="brd" viewBox="0 0 420 300" preserveAspectRatio="xMidYMid meet" aria-hidden="true">
		<rect class="sub" x="0" y="0" width="420" height="300" rx="2"/>
		${body}
	</svg>`;

	if (entry === null || entry.kind === "cache") {
		const cached = entry?.kind === "cache" ? entry.ref : "";
		return frame(`
		<rect class="dash" x="96" y="44" width="300" height="168" rx="3"/>
		${silk(210, 126, "no sandbox · nothing scheduled here", "middle")}
		${cached ? val(210, 148, `${cached} pulled, unused`, "middle") : ""}
		${ic(24, 236, 170, 30, "kubelet pod worker")}
		${val(212, 258, "0 containers")}`);
	}

	const pod = sim.pods.get(entry.ref);
	if (!pod) return frame("");
	const name = pod.metadata?.name ?? "";
	const st = sim.podUiState(pod);
	const c = pod.spec?.containers?.[0];
	const image = c?.image ?? "—";
	const restarts = pod.status?.containerStatuses?.[0]?.restartCount ?? 0;
	const running = st === "ready";
	const crash = st === "crashloop";
	const probe = c?.readinessProbe;
	const period = probe?.periodSeconds ?? 10;
	const port = c?.ports?.[0]?.containerPort ?? 8080;
	// nothing in the manifests sets resources, and that is worth saying out loud:
	// a container with no requests and no limits is BestEffort, and the clamp is open
	const limits = c?.resources?.limits as Record<string, string> | undefined;
	const cpuLimit = limits?.cpu;
	const draw = running ? 40 + (hashOf(name) % 60) : crash ? 8 : 4;

	return frame(`
	${silk(24, 30, "pod · one sandbox, one container")}

	<!-- the sandbox: the pause container, and the namespaces it holds open -->
	<rect class="sandbox" x="96" y="44" width="300" height="168" rx="3"/>
	${silk(106, 62, "sandbox · pause · netns")}

	<!-- volumes are mounted in from the node, so they come from outside it -->
	<rect class="part" x="24" y="90" width="28" height="22" rx="1.5"/>
	${trace("M52 101 H116", true)}
	${silk(24, 84, "sa token")}
	<rect class="part" x="24" y="130" width="28" height="22" rx="1.5"/>
	${trace("M52 141 H116", true)}
	${silk(24, 124, "emptydir")}

	<!-- the container, and the layers its rootfs is stacked from -->
	<rect class="part ${running ? "on" : ""}" x="116" y="76" width="150" height="94" rx="2"/>
	${silk(126, 96, crash ? "container · exit 1" : "container")}
	${val(126, 114, image)}
	${[126, 134, 142].map((y) => `<rect class="layer" x="126" y="${y}" width="130" height="5" rx="1"/>`).join("")}
	${silk(126, 162, "rootfs · overlayfs")}

	<!-- the cgroup the node clamps around it, and what it is drawing -->
	<path class="clamp" d="M108 76 h-8 v94 h8"/>
	<path class="clamp" d="M274 76 h8 v94 h-8"/>
	${silk(116, 186, cpuLimit ? `cgroup · cpu ${cpuLimit}` : "cgroup · besteffort")}
	<rect class="track" x="116" y="192" width="150" height="6" rx="1"/>
	<rect class="fill" x="116" y="192" width="${Math.round(draw * 1.5)}" height="6" rx="1"/>

	<!-- the veth pair: the only reason the pod has an address at all -->
	${trace("M266 100 H330", running)}
	${pad(330, 100, running)}
	${trace("M330 100 H396", running)}
	${silk(276, 90, "veth0 → cni0")}
	${val(276, 118, podIp(name))}

	<!-- the probe, and the backoff timer its failures wind up -->
	<rect class="part" x="276" y="140" width="30" height="28" rx="1.5"/>
	${trace("M306 154 H336", crash)}
	<rect class="part ${crash ? "on" : ""}" x="336" y="138" width="44" height="32" rx="1.5"/>
	${silk(276, 186, `readiness :${port}/${period}s`)}
	${val(276, 204, crash ? `backoff · ${restarts}` : running ? "passing" : "waiting")}

	<!-- the pod worker that owns all of it, one goroutine per pod -->
	${ic(24, 236, 170, 30, "kubelet pod worker", true)}
	${trace("M110 236 V212", true)}
	${val(212, 258, `sync 10s · ready ${running ? "1/1" : "0/1"}`)}`);
}

/**
 * The routing table, in plan. iptables is a crossbar: services down the side,
 * endpoints across the top, and a contact at every crossing that is closed only
 * when that endpoint is ready. Unreadable in elevation, obvious from above.
 */
function crossbarHtml(): string {
	const webEps = sim.services.has("web-svc") ? sim.endpointsOf("web-svc") : [];
	const apiEps = sim.services.has("api-svc") ? sim.endpointsOf("api-svc") : [];
	const cols = [
		...[0, 1, 2, 3].map((i) => ({ dev: 8 + i, svc: "web", ep: webEps[i] })),
		...[0, 1, 2].map((i) => ({ dev: 12 + i, svc: "api", ep: apiEps[i] })),
	];
	const rows = [
		{ name: "web-svc :80", svc: "web", y: 96, on: sim.services.has("web-svc") },
		{ name: "api-svc :8080", svc: "api", y: 156, on: sim.services.has("api-svc") },
	];
	const x0 = 300;
	const dx = 90;
	const colX = (i: number) => x0 + dx * i;

	const bars = rows
		.map((r) => `${trace(`M266 ${r.y} H880`, r.on, 3)}${silk(266, r.y - 12, r.name)}`)
		.join("");
	const columns = cols
		.map((c, i) => {
			const x = colX(i);
			const ready = c.ep?.ready === true;
			return `
		${trace(`M${x} 56 V194`, ready)}
		${silk(x, 42, `dev ${c.dev}`, "middle")}
		${silk(x, 216, c.ep ? (ready ? "ready" : "not ready") : "—", "middle")}
		${pad(x, 194, ready)}`;
		})
		.join("");
	const contacts = rows
		.flatMap((r) =>
			cols.map((c, i) => {
				const x = colX(i);
					// no endpoint at all means no rule at all — an open contact would be
				// claiming a rule exists that kube-proxy never programmed
				if (c.svc !== r.svc || !c.ep) return `<circle class="xopen" cx="${x}" cy="${r.y}" r="4"/>`;
				const closed = c.ep?.ready === true && r.on;
				return `<g>${pad(x, r.y, closed, 7)}${closed ? "" : `<path class="brk" d="M${x - 8} ${r.y - 8} L${x + 8} ${r.y + 8}"/>`}</g>`;
			}),
		)
		.join("");

	return `
	<div class="planfig">
		<span class="figcap">fig. 2 · services board, plan · kube-proxy nat table</span>
		<svg class="brd" viewBox="0 0 940 250" preserveAspectRatio="xMidYMid meet" aria-hidden="true">
			<rect class="sub" x="0" y="0" width="940" height="250" rx="2"/>
			${bars}
			${columns}
			${contacts}
			${ic(30, 82, 130, 32, "rr stepper", true)}
			${trace("M160 98 H266", true)}
			${ic(30, 140, 130, 32, "conntrack")}
			${trace("M160 156 H266", true)}
			${silk(30, 196, "round robin · one step per request")}
			${val(30, 216, `last ${lastHitPod === "—" ? "—" : short(lastHitPod)}`)}
			${silk(910, 240, "closed = an endpoint the bus will answer with", "end")}
		</svg>
	</div>
	<div class="extlines"><i></i><i></i></div>`;
}

/**
 * A bay. The plate carries the front — bay number, tape, readout, keys — and it
 * comes off: two captive screws, and what is behind it is the pod itself. The
 * plate and the internals occupy exactly the same box, which is the point.
 */
function slotHtml(nodeName: string, idx: number, entry: SlotEntry | null): string {
	const key = `${nodeName}|${idx}`;
	const open = openBay === key;
	const hatch = `<button class="hatch" type="button" data-act="hatch|${nodeName}|${idx}"
		title="${open ? "refit the plate" : "undo two screws — see the pod behind the plate"}">${screws}</button>`;
	const plate = (cls: string, inner: string) => `
	<div class="deck ${cls}${open ? " open" : ""}">
		<div class="stack">
			<div class="inside">${podInternals(entry)}</div>
			<div class="plate amb-surface-darker amb-groove">${inner}</div>
			${hatch}
		</div>
	</div>`;

	if (entry === null) {
		return plate(
			"empty",
			`<div class="dhead"><span class="did">bay ${idx + 1}</span><span class="dstate">no tape</span>${counterHtml(0)}</div>
			<div class="dwin">
				<div class="pins"><span class="pin"></span><span class="pin"></span></div>
				<span class="lbl">a pod could live here</span>
			</div>
			<div class="dstat">${led("")}<div class="lcd clcd off">——</div>${miniBar(0)}${dinHtml(undefined, true)}</div>
			${keysHtml({ running: false, restartArmed: false })}`,
		);
	}
	if (entry.kind === "cache") {
		const image = entry.ref;
		return plate(
			"cachedonly",
			`<div class="dhead"><span class="did">bay ${idx + 1}</span><span class="dstate">seated</span>${counterHtml(0)}</div>
			<div class="dwin">${cassetteHtml(image, false)}</div>
			<div class="dstat">${led("")}<div class="lcd clcd">not loaded</div>${miniBar(0)}${dinHtml(undefined, true)}</div>
			${keysHtml({ running: false, restartArmed: false, ejectAct: `eject|${nodeName}|${image}` })}`,
		);
	}
	const pod = sim.pods.get(entry.ref);
	if (!pod) return slotHtml(nodeName, idx, null);
	const pname = pod.metadata?.name ?? "";
	const image = pod.spec?.containers?.[0]?.image ?? "";
	const st: PodUiState = sim.podUiState(pod);
	const restarts = pod.status?.containerStatuses?.[0]?.restartCount ?? 0;
	const stateLabel = { ready: "play", creating: "loading", crashloop: "error", terminating: "stopping" }[st];
	const ledState = { ready: "g", creating: "a blink", crashloop: "r blink", terminating: "blink" }[st];
	const lcd = {
		ready: esc(short(pname)),
		// what a tape micro prints while it reads a header off the leader
		creating: `searching · ${pullPct(pname)}%`,
		crashloop: `<span class="err">?load error · retry ${restarts}</span>`,
		terminating: "stopping",
	}[st];
	const cpuOn = st === "ready" ? 1 + (hashOf(pname) % 4) : 0;
	const pull = st === "creating" ? `<div class="pull"><i style="width:${pullPct(pname)}%"></i></div>` : "";
	const deckCls = [st === "creating" ? "loading" : "", st === "crashloop" ? "crash" : ""].filter(Boolean).join(" ");
	return plate(
		deckCls,
		`<div class="dhead"><span class="did">bay ${idx + 1}</span><span class="dstate">${stateLabel}</span>${counterHtml(restarts)}</div>
		<div class="dwin">${cassetteHtml(image, st === "ready")}${pull}</div>
		<div class="dstat">
			${led(ledState)}
			<div class="lcd clcd" title="${esc(pname)}">${lcd}</div>
			${miniBar(cpuOn)}
			${dinHtml(`pj-${esc(pname)}`, true)}
		</div>
		${keysHtml({
			running: st === "ready",
			restartArmed: st === "crashloop",
			restartAct: st === "terminating" ? undefined : `restart|${pname}`,
			killAct: st === "terminating" ? undefined : `kill|${pname}`,
		})}`,
	);
}

function miniBar(on: number): string {
	return `<div class="hbar mini">${Array.from({ length: 5 }, (_, i) => seg(i < on)).join("")}</div>`;
}

function bar(on: number, total: number): string {
	return Array.from({ length: total }, (_, i) => {
		const lit = i < on;
		const level = i >= 10 ? "r" : i >= 8 ? "a" : "g";
		return seg(lit, level);
	}).join("");
}

// ============================================================ top instruments

function topRegistry(): string {
	const spine = (image: string) => `
	<div class="spine ${isApiImage(image) ? "api" : ""} amb-surface-darker amb-groove"><span class="cap"></span>${esc(image)}<span class="sz">${imageSize(image)}</span></div>`;
	return `
	<div class="regcol">
		<div class="topnote">
			<span>view: front · the machine you operate</span>
			<span>every wire is a network connection</span>
		</div>
		<div class="unit caserack">
			<div class="panel ambient amb-surface amb-chamfer amb-elevation-1">
				<div class="u-head"><div class="u-name">${mdot("off")}<span class="name">tape library</span></div><span class="subname" style="margin-left:auto;">a load copies the tape · masters never leave</span></div>
				<div class="hair"></div>
				<div class="magazine">
					<div class="magcols">
						<div class="shelf">
							${spine("web:1.27")}
							${spine("web:1.28-rc")}
						</div>
						<div class="shelf">
							${spine("go-api:2.4")}
							<div class="spine vacant amb-surface-darker amb-groove"><span class="cap"></span>—</div>
						</div>
					</div>
				</div>
				<div class="rlabel"><span>tapes.k8s.local</span></div>
			</div>
		</div>
	</div>`;
}

function topConsole(): string {
	const cards = presets
		.map((p) => {
			const active = p.id === sim.activePreset;
			const api = p.id === "p2";
			const lines: Record<string, string> = {
				p1: "web ×3 · web-svc :80 nodeport",
				p2: "api ×2 · api-svc :8080 clusterip",
				p3: "web ×3 · api ×2 · 2 services",
			};
			const titles: Record<string, string> = { p1: "web app", p2: "api only", p3: "full stack" };
			return `
			<button class="mcard ${api ? "api" : ""} ${active ? "active" : ""} amb-surface-darker amb-groove" type="button" data-act="card|${p.id}">
				<div class="mh"><i></i>${titles[p.id]}</div>${lines[p.id]}
			</button>`;
		})
		.join("");

	const dep = sim.deployments.get(selDeploy);
	const replicas = dep?.spec?.replicas ?? 0;
	const scaleLcd = dep
		? `deploy <span class="dim">·</span> ${esc(selDeploy)} <span class="dim">·</span> replicas ${replicas}`
		: `<span class="dim">no deploy · apply a card</span>`;

	const nodeNames = [...sim.nodes.keys()].sort();
	if (!selNode || !sim.nodes.has(selNode)) selNode = nodeNames[0] ?? "";
	const nodeBtns = nodeNames
		.map((n) => btn(esc(n.replace("node-", "")), { act: `selnode|${n}`, on: n === selNode, tiny: true }))
		.join("");
	const selCordoned = selNode !== "" && sim.isCordoned(selNode);

	const rows = [...sim.pods.values()]
		.sort((a, b) => (a.metadata?.name ?? "").localeCompare(b.metadata?.name ?? ""))
		.slice(0, 5)
		.map((p) => {
			const st = sim.podUiState(p);
			const status = { ready: "Running", creating: "ContainerCreating", crashloop: "CrashLoopBackOff", terminating: "Terminating" }[st];
			const pending = !p.spec?.nodeName;
			const name = (p.metadata?.name ?? "").padEnd(23);
			const ready = (st === "ready" ? "1/1" : "0/1").padEnd(7);
			const stat = (pending ? "Pending" : status).padEnd(19);
			const restarts = String(p.status?.containerStatuses?.[0]?.restartCount ?? 0).padEnd(4);
			const node = p.spec?.nodeName ?? "&lt;none&gt;";
			const line = `${esc(name)}${ready}${stat}${restarts}${node}`;
			return st === "crashloop" ? `<span class="err">${line}</span>` : line;
		});
	const total = sim.pods.size;
	const more = total > 5 ? `<span class="dim">… +${total - 5} more</span>\n` : "";
	const table =
		rows.length > 0
			? `${rows.join("\n")}\n${more}<span class="dim">${total} pods · watch on · rev ${sim.etcdRev}</span>`
			: `<span class="dim">no resources found · press apply -f</span>`;

	return `
	<div class="unit console">
		<div class="panel ambient amb-surface amb-chamfer amb-elevation-1">
			<div class="crow">
				<div class="u-name">${mdot("var(--accent)")}<span class="name">kubectl</span></div>
				<span class="subname">operator console · not part of the cluster</span>
				${btn("freeze clock", { act: "freeze", on: sim.frozen, style: "margin-left:auto;" })}
			</div>
			<div class="hair"></div>
			<div class="crow">
				<div class="cgroup amb-surface-darker amb-groove" style="width:250px;">
					<span class="gt">programs · apply -f loads one</span>
					<div class="cardstack">${cards}</div>
					<div class="hg" style="gap:7px;">
						${btn("apply -f", { act: "apply", accent: true })}
						${btn("delete -f", { act: "delete-f", extraCls: "" })}
					</div>
				</div>
				<div class="cgroup amb-surface-darker amb-groove" style="width:270px;">
					<span class="gt">deployments · scale &amp; rollout</span>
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
				<div class="cgroup amb-surface-darker amb-groove" style="width:158px;">
					<span class="gt">nodes</span>
					<div class="hg" style="gap:5px;flex-wrap:wrap;">${nodeBtns}</div>
					<div class="hg" style="gap:6px;">
						${btn("cordon", { act: "cordon-sel", disabled: !selNode, on: selCordoned })}
						${btn("drain", { act: "drain-sel", disabled: !selNode })}
					</div>
				</div>
				<div class="biglcd">$ kubectl get pods -o wide
${table}</div>
			</div>
		</div>
	</div>`;
}

// ============================================================ front units

function unitControlPlane(): string {
	const leaderMs = (2 + (sim.etcdRev % 4)).toFixed(0);
	const ticker = sim.events
		.slice(0, 8)
		.map((e) => `${e.reason.toLowerCase()}: ${e.message}`)
		.join("  ·  ");
	return `
	<div class="unit">
		<div class="panel ambient amb-surface amb-chamfer amb-elevation-1">
			<div class="u-head">
				<div class="u-name">${mdot("var(--ok)")}<span class="name">control plane</span></div>
				<span class="subname">system board · kernal rom · prod-eu-1</span>
				<div class="hg" style="margin-left:auto;gap:16px;">
					<div class="cartport" title="cartridge port — the control plane's own program, in rom">
						<div class="cart"><i class="clip"></i><span>kernal</span></div>
					</div>
					<div class="hg" style="gap:7px;">${led("g")}${led(sim.schedAuto ? "g" : "a")}${led("g blink")}<span class="cap">api · sched · ctrl</span></div>
					<div class="lcd" style="width:238px;">etcd rev ${sim.etcdRev} · leader cp-0 · ${leaderMs}ms</div>
				</div>
			</div>
			<div class="hair"></div>
			<div class="lcd">${esc(ticker) || "cluster idle · apply a card on the console"}</div>
		</div>
	</div>`;
}

function unitScheduler(): string {
	const pending = sim.pendingPods();
	const first = pending[0]?.metadata?.name ?? "";
	const lcd =
		pending.length === 0
			? `waiting <span class="dim">· none</span>`
			: `waiting <span class="dim">·</span> ${esc(short(first))}${pending.length > 1 ? ` <span class="dim">+${pending.length - 1}</span>` : ""}`;
	const nodeNames = [...sim.nodes.keys()].sort();
	const bindBtns = nodeNames
		.map((n) => {
			const blocked = sim.isCordoned(n) || !sim.isPowered(n);
			const disabled = sim.schedAuto || blocked || pending.length === 0;
			const label = blocked ? `${esc(n.replace("node-", "node "))} ✕` : `load → ${esc(n.replace("node-", ""))}`;
			return btn(label, { act: `bind|${first}|${n}`, disabled, on: blocked });
		})
		.join("");
	return `
	<div class="unit">
		<div class="panel ambient amb-surface amb-chamfer amb-elevation-1">
			<div class="u-head">
				<div class="u-name">${mdot("var(--ok)")}<span class="name">scheduler</span></div>
				<span class="subname">the loader · which unit the next tape goes into</span>
				<div class="lcd" style="margin-left:auto;width:230px;">${lcd}</div>
				${bindBtns}
				<div class="cl">
					${rocker(sim.schedAuto, "schedmode", "auto", "man", "scheduler auto or manual")}
					<span class="lbl">auto · man</span>
				</div>
			</div>
		</div>
	</div>`;
}

/**
 * One station on the serial bus. Devices are numbered from 8 the way a tape
 * micro numbers its peripherals, and the number is just a number — which
 * service it serves is carried by the lead plugged into it, not by a colour.
 */
function deviceBay(dev: number, kind: "web" | "api", ep?: { podName: string; ready: boolean }): string {
	const ledState = ep ? (ep.ready ? "g" : "a blink") : "";
	return `
	<div class="dev ${kind} ${ep ? "" : "idle"}">
		<span class="devno">dev ${dev}</span>
		${dinHtml(`s-in${dev}`)}
		${led(ledState)}
		<span class="epname">${ep ? esc(short(ep.podName)) : "—"}</span>
	</div>`;
}

function unitServices(): string {
	const webSvc = sim.services.get("web-svc");
	const apiSvc = sim.services.get("api-svc");
	const webEps = webSvc ? sim.endpointsOf("web-svc") : [];
	const apiEps = apiSvc ? sim.endpointsOf("api-svc") : [];
	const clusterIp = webSvc?.spec?.clusterIP ?? "—";
	const webBays = [0, 1, 2, 3].map((i) => deviceBay(i + 8, "web", webEps[i])).join("");
	const apiBays = [0, 1, 2].map((i) => deviceBay(i + 12, "api", apiEps[i])).join("");
	return `
	<div class="unit ${svcOut ? "pulled" : ""}">
		<div class="panel ambient amb-surface amb-chamfer amb-elevation-1">
			<div class="u-head">
				<div class="u-name">${mdot("var(--ok)")}<span class="name">services</span></div>
				<span class="subname">serial bus · every endpoint is a device number</span>
				<div class="hg" style="margin-left:auto;gap:14px;">
					<span class="cap">web-svc :80 · dev 8–11</span>
					<span class="cap">api-svc :8080 · dev 12–14</span>
					${btn(svcOut ? "slide back" : "pull forward", {
						act: "svcout",
						on: svcOut,
						tiny: true,
						title: "pull the unit forward on its runners — the nat table, drawn in plan",
					})}
				</div>
			</div>
			<div class="hair"></div>
			${svcOut ? crossbarHtml() : ""}
			<div class="hg" style="align-items:stretch;gap:8px;">
				<div class="devrow">${webBays}${apiBays}</div>
				<div class="svcread" style="flex:1;display:flex;flex-direction:column;gap:7px;justify-content:center;min-width:0;">
					<div class="lcd">last answered <span class="dim">·</span> ${esc(lastHitPod === "—" ? "—" : short(lastHitPod))}</div>
					<div class="lcd"><span class="dim">clusterip</span> ${esc(String(clusterIp))}</div>
				</div>
				<div class="dev busin"><span class="devno">bus in</span>${dinHtml("s-master")}<span class="lbl">from user port</span></div>
			</div>
		</div>
	</div>`;
}

function unitTraffic(): string {
	const avg = sim.avgLatency();
	const segs = [0.1, 20, 40, 80, 120].map((threshold, i) => seg(avg > threshold, i >= 3 ? "a" : "g"));
	return `
	<div class="unit">
		<div class="panel ambient amb-surface amb-chamfer amb-elevation-1">
			<div class="u-head">
				<div class="u-name">${mdot("var(--ink-mute)")}<span class="name">traffic gen</span></div>
					<span class="subname">user port · a paddle turns load up</span>
				<div class="cl">
					${knobHtml({ value: sim.rps, min: 0, max: 20, act: "rps", ariaLabel: "requests per second", size: "mid" })}
					<span class="lbl">paddle · ${sim.rps} req/s</span>
				</div>
				${btn("load ×25", { act: "burst", accent: true })}
				<div class="lcd" style="width:172px;">2xx ${sim.stats.ok} · <span class="${sim.stats.err > 0 ? "err" : "dim"}">err ${sim.stats.err}</span></div>
				<div class="cl"><div class="hbar">${segs.join("")}</div><span class="lbl">raster ${avg.toFixed(0)}ms</span></div>
				<div class="cl" style="margin-left:auto;">${edgeHtml(14)}<span class="lbl">user port</span></div>
				<div class="cl">${dinHtml("t-out")}<span class="lbl">out</span></div>
			</div>
		</div>
	</div>`;
}

function unitNode(nodeName: string, _idx: number): string {
	const node = sim.nodes.get(nodeName);
	const powered = sim.isPowered(nodeName);
	const cordoned = sim.isCordoned(nodeName);
	const pods = sim.podsOnNode(nodeName);
	const running = pods.filter((p) => sim.podUiState(p) === "ready").length;
	const cpuOn = Math.min(12, running * 2 + (pods.length - running));
	const memOn = Math.min(12, Math.ceil(pods.length * 1.6));
	const ready = node?.status?.conditions?.some((c) => c.type === "Ready" && c.status === "True");
	const entries = slotEntries(nodeName);
	const slots = entries.map((e, i) => slotHtml(nodeName, i, e)).join("");
	return `
	<div class="unit">
		<div class="panel ambient amb-surface amb-chamfer amb-elevation-2 ${powered ? "" : "off"}">
			<div class="u-head">
				<div class="u-name">${mdot(powered && ready ? "var(--ok)" : "var(--ink-mute)")}<span class="name">${nodeName.replace("node-", "node ")}</span></div>
				<span class="subname">expansion unit · ${SLOTS_PER_NODE} datasette bays</span>
				<div class="hg" style="margin-left:auto;gap:14px;">
					<div class="cl" style="gap:5px;align-items:flex-end;">
						<div class="hg" style="gap:6px;"><span class="lbl" style="width:24px;text-align:right;">cpu</span><div class="hbar">${bar(powered ? cpuOn : 0, 12)}</div></div>
						<div class="hg" style="gap:6px;"><span class="lbl" style="width:24px;text-align:right;">ram</span><div class="hbar">${bar(powered ? memOn : 0, 12)}</div></div>
					</div>
					<div class="cl">${led(powered ? "g blink" : "")}<span class="lbl">kubelet</span></div>
					${btn("cordon", { act: `cordon|${nodeName}`, on: cordoned })}
					${btn("drain", { act: `drain|${nodeName}` })}
					<div class="cl">${edgeHtml(10)}<span class="lbl">expansion</span></div>
					<div class="cl">${rocker(powered, `power|${nodeName}`, "i", "o", "node power")}<span class="lbl">power</span></div>
				</div>
			</div>
			<div class="hair"></div>
			<div class="slots">${slots}</div>
			<div class="lbl" style="text-align:left;margin-top:19px;letter-spacing:.05em;text-transform:none;font-weight:400;">datasette bays · the transport is node hardware — only the tape travels</div>
		</div>
	</div>`;
}

// ============================================================ back units
//
// The back of the machine, and the one place the metaphor is switched off. The
// front says tape, bay, device, paddle — because that is what it feels like to
// operate. Round here the parts have their real names: etcd, kube-apiserver,
// kube-proxy, kubelet, containerd, cni. Nothing is a tape back here; it is a
// board with roms on it and ports out the back panel.
//
// The only things that carry over are the connectors, because a connector is
// physical and the same socket has to be on both sides of the same panel.

function backControlPlane(): string {
	const pending = sim.pendingPodCount();
	const watchCount = 8 + sim.nodes.size;
	const port = (id: string, label: string) => `<div class="cl">${dinHtml(id)}<span class="lbl">${label}</span></div>`;
	return `
	<div class="unit">
		<div class="panel ambient amb-surface amb-chamfer amb-elevation-1 rearp">
			<div class="u-head"><span class="name">control plane</span><span class="subname">rear · board, roms and ports · the real names</span><span class="subname" style="margin-left:auto;">serial cp-0 · v1.31</span></div>
			<div class="hair"></div>
			<div class="hg" style="align-items:stretch;gap:8px;">
				<div class="rblock amb-surface-darker amb-groove" style="width:200px;">
					<span class="rt">etcd</span>
					<div class="lcd">term 7 · commit ${sim.etcdRev}<br><span class="dim">fsync 1.8ms · db ${(sim.etcdRev / 80).toFixed(1)}mb</span></div>
					<div class="hg" style="gap:6px;">${led("g blink")}<span class="lbl">raft heartbeat</span><span style="margin-left:auto;">${dinHtml("b-etcd", true)}</span></div>
				</div>
				<div class="rblock amb-surface-darker amb-groove" style="flex:1;">
					<span class="rt">kube-apiserver · serial bus out</span>
					<div class="hg" style="gap:10px;flex-wrap:wrap;">
						${port("b-etcd-in", "etcd")}
						${port("bw-1", "w1")}
						${port("bw-2", "w2")}
						${port("bw-3", "w3")}
						${port("bw-4", "w4")}
						${port("bw-5", "console ↑")}
						<div class="lcd" style="flex:1;">watches ${watchCount}<br><span class="dim">qps ${sim.qps().toFixed(1)}</span></div>
					</div>
				</div>
				<div class="rblock amb-surface-darker amb-groove" style="width:190px;">
					<span class="rt">sched · ctrl-mgr</span>
					<div class="lcd">queue ${pending} pending${sim.schedAuto ? "" : ` <span class="err">· manual</span>`}</div>
					<div class="hg" style="gap:6px;">${led(sim.schedAuto ? "g blink" : "a")}<span class="lbl">reconcile</span><div class="inlet" id="bp-cp" style="margin-left:auto;"></div></div>
				</div>
			</div>
		</div>
	</div>`;
}

function backServices(): string {
	const lines: string[] = [];
	for (const svcName of ["web-svc", "api-svc"]) {
		if (!sim.services.has(svcName)) continue;
		const eps = sim.endpointsOf(svcName).filter((e) => e.ready);
		const chain = `KUBE-SVC-${svcName.replace("-svc", "").toUpperCase()}`;
		eps.slice(0, 2).forEach((ep, i) => {
			lines.push(`${chain} → ${ep.ip}:8080 <span class="dim">p=${(1 / (eps.length - i)).toFixed(2)}</span>`);
		});
	}
	const nat = lines.length > 0 ? lines.join("<br>") : `<span class="dim">no rules programmed</span>`;
	return `
	<div class="unit">
		<div class="panel ambient amb-surface amb-chamfer amb-elevation-1 rearp">
			<div class="u-head">
				<span class="name">services</span><span class="subname">rear · kube-proxy · what the bus is really doing</span>
				<div class="hg" style="margin-left:auto;gap:6px;">
					<span class="lbl">iptables</span>${led("g")}<span class="lbl" style="opacity:.5;">ipvs</span>${led("")}
				</div>
			</div>
			<div class="hair"></div>
			<div class="hg" style="align-items:stretch;gap:8px;">
				<div class="rblock amb-surface-darker amb-groove" style="flex:1;"><span class="rt">nat table</span><div class="lcd">${nat}</div></div>
				<div class="rblock amb-surface-darker amb-groove" style="width:200px;">
					<span class="rt">conntrack</span>
					<div class="lcd">entries ${sim.stats.ok + sim.stats.err}<br><span class="dim">max 131072</span></div>
					<div class="hg" style="gap:6px;">${dinHtml("b-svc-api", true)}<span class="lbl">api watch</span></div>
				</div>
			</div>
		</div>
	</div>`;
}

function backTraffic(): string {
	return `
	<div class="unit">
		<div class="panel ambient amb-surface amb-chamfer amb-elevation-1 rearp">
			<div class="u-head">
				<span class="name">traffic gen</span><span class="subname">rear · external client · mains in</span>
				<div class="hg" style="margin-left:auto;gap:12px;">
					<span class="lbl">100–240v ~ 50/60hz</span>
					<div class="vent-r" style="max-width:200px;"></div>
					<div class="inlet"></div>
				</div>
			</div>
		</div>
	</div>`;
}

function backNode(nodeName: string, _idx: number): string {
	const powered = sim.isPowered(nodeName);
	const pods = sim.podsOnNode(nodeName);
	const crash = pods.filter((p) => sim.podUiState(p) === "crashloop");
	const podImages = pods.map((p) => p.spec?.containers?.[0]?.image ?? "").filter(Boolean);
	const images = [...new Set([...podImages, ...sim.cachedImages(nodeName)])];
	const server = sim.cluster.servers.find((s) => s.name === nodeName);
	const cidr = server?.podCIDR ?? "10.244.0.0/24";
	const running = pods.filter((p) => sim.podUiState(p) === "ready").length;
	const veths = Array.from({ length: 4 }, (_, i) =>
		`<div class="cl">${dinHtml(undefined, true)}<span class="lbl" style="${i < running ? "" : "opacity:.4;"}">veth${i}</span></div>`,
	).join("");
	const imgLines =
		images.slice(0, 2).map((im) => `${esc(im)} ✓`).join("<br>") || `<span class="dim">no images</span>`;
	const crashLine = crash.length > 0 ? `<br><span class="err">${esc(crash[0].metadata?.name ?? "")} exit 1</span>` : "";
	return `
	<div class="unit">
		<div class="panel ambient amb-surface amb-chamfer amb-elevation-2 rearp ${powered ? "" : "off"}">
			<div class="u-head">
				<span class="name">${nodeName.replace("node-", "node ")}</span><span class="subname">rear · what a bay actually is · linux 6.8 · containerd 2.0</span>
			</div>
			<div class="hair"></div>
			<div class="hg" style="align-items:stretch;gap:8px;">
				<div class="rblock amb-surface-darker amb-groove" style="width:210px;">
					<span class="rt">kubelet</span>
					<div class="lcd">sync 10s · pods ${pods.length}/${SLOTS_PER_NODE}<br><span class="dim">probes ${running * 2} · backoff ${crash.length}</span></div>
					<div class="hg" style="gap:6px;">${led(powered ? "g blink" : "")}<span class="lbl">watch</span><span style="margin-left:auto;">${dinHtml(`bk-${nodeName}`, true)}</span></div>
				</div>
				<div class="rblock amb-surface-darker amb-groove" style="width:220px;">
					<span class="rt">containerd · image cache</span>
					<div class="lcd">${imgLines}${crashLine}</div>
					<div class="hg" style="gap:6px;"><span class="lbl">shims ${pods.length}</span>${led(crash.length > 0 ? "r blink" : powered && pods.length > 0 ? "g" : "")}</div>
				</div>
				<div class="rblock amb-surface-darker amb-groove" style="flex:1;">
					<span class="rt">cni · pod network</span>
					<div class="lcd">${esc(cidr)}</div>
					<div class="hg" style="gap:8px;">${veths}</div>
				</div>
				<div class="cl" style="justify-content:center;gap:7px;">
					${edgeHtml(12)}
					<span class="lbl">cassette port</span>
				</div>
				<div class="cl" style="justify-content:center;gap:6px;">
					<div class="fanwrap"><div class="fan ${powered ? "" : "still"}"></div></div>
					<div class="inlet" id="bp-${nodeName}"></div>
				</div>
			</div>
		</div>
	</div>`;
}

function backStorage(): string {
	const webBound = sim.deployments.has("web");
	const apiBound = sim.deployments.has("api");
	const bay = (pv: string, bound: boolean, claimant: string) => `
	<div class="rblock storage amb-surface-darker amb-groove" style="flex:1;">
		<div class="platter ${bound ? "spin" : ""}"></div>
		<div style="flex:1;min-width:0;">
			<span class="rt">${pv}</span>
			<div class="lcd" style="margin-top:5px;">1gi rwo · ${bound ? `bound → ${claimant}` : `<span class="dim">available</span>`}</div>
		</div>
	</div>`;
	return `
	<div class="unit">
		<div class="panel ambient amb-surface amb-chamfer amb-elevation-1 rearp">
			<div class="u-head">
				<span class="name">storage</span><span class="subname">rear · csi driver</span>
				<div class="hg" style="gap:6px;margin-left:auto;"><span class="amb-led amb-led-off" id="stor-act"></span><span class="lbl">i/o · csi hostpath.sim</span></div>
			</div>
			<div class="hair"></div>
			<div class="hg" style="align-items:stretch;gap:8px;">
				${bay("pv-web-logs", webBound, "pvc/web-logs")}
				${bay("pv-api-cache", apiBound, "pvc/api-cache")}
			</div>
		</div>
	</div>`;
}

function backInfra(): string {
	const outlets = [1, 2, 3, 4]
		.map((i) => `<div class="cl"><div class="outlet" id="bo-${i}"></div><span class="lbl">${i}</span></div>`)
		.join("");
	return `
	<div class="unit">
		<div class="panel ambient amb-surface amb-chamfer amb-elevation-1 rearp">
			<div class="u-head">
				<span class="name">infrastructure</span>
				<span class="subname">power distribution · the cloud provider</span>
				<div class="cl" style="margin-left:16px;">
					${rocker(!sim.frozen, "freeze", "i", "o", "mains power")}
					<span class="lbl">mains</span>
				</div>
				<div class="hg" style="gap:12px;margin-left:auto;">${outlets}</div>
			</div>
		</div>
	</div>`;
}

// ============================================================ cables

function frontCables(): Cable[] {
	const cables: Cable[] = [];
	const webEps = sim.services.has("web-svc") ? sim.endpointsOf("web-svc") : [];
	const apiEps = sim.services.has("api-svc") ? sim.endpointsOf("api-svc") : [];
	webEps.slice(0, 4).forEach((ep, i) => {
		if (!ep.ready || !ep.podName) return;
		cables.push({ key: `ep:${ep.podName}`, from: `s-in${i + 8}`, to: `pj-${ep.podName}`, color: "#c4571b", width: 2.4 });
	});
	apiEps.slice(0, 3).forEach((ep, i) => {
		if (!ep.ready || !ep.podName) return;
		cables.push({ key: `ep:${ep.podName}`, from: `s-in${i + 12}`, to: `pj-${ep.podName}`, color: "#7089a0", width: 2.4 });
	});
	if (sim.services.has("web-svc")) {
		cables.push({ key: "traffic", from: "t-out", to: "s-master", color: "#d5601f", width: 2.8 });
	}
	return cables;
}

function backCables(): Cable[] {
	const cables: Cable[] = [];
	const nodeNames = [...sim.nodes.keys()].sort();
	nodeNames.forEach((n, i) => {
		if (sim.isPowered(n)) {
			cables.push({ key: `watch:${n}`, from: `bk-${n}`, to: `bw-${i + 1}`, color: "#8a877e", width: 1.8 });
		}
		cables.push({ key: `pwr:${n}`, from: `bp-${n}`, to: `bo-${i + 1}`, color: "#5f5b53", width: 3.2 });
	});
	cables.push({ key: "watch:proxy", from: "b-svc-api", to: "bw-4", color: "#8a877e", width: 1.8 });
	cables.push({ key: "etcd", from: "b-etcd", to: "b-etcd-in", color: "#8a877e", width: 1.8 });
	cables.push({ key: "pwr:cp", from: "bp-cp", to: "bo-4", color: "#5f5b53", width: 3.2 });
	return cables;
}

function drawCables(): void {
	pathByKey.clear();
	const svg = $(CABLE_ID[view]) as unknown as SVGSVGElement;
	const face = $(FACE_ID[view]);
	const cables = view === "front" ? frontCables() : backCables();
	const w = face.scrollWidth;
	const h = face.scrollHeight;
	svg.setAttribute("width", String(w));
	svg.setAttribute("height", String(h));
	svg.setAttribute("viewBox", `0 0 ${w} ${h}`);
	const frag: string[] = [];
	const geo: Array<{ cable: Cable; d: string; x1: number; y1: number; x2: number; y2: number }> = [];
	const faceRect = face.getBoundingClientRect();
	for (const cable of cables) {
		const ea = document.getElementById(cable.from);
		const eb = document.getElementById(cable.to);
		if (!ea || !eb) continue;
		const ra = ea.getBoundingClientRect();
		const rb = eb.getBoundingClientRect();
		const x1 = ra.left - faceRect.left + ra.width / 2;
		const y1 = ra.top - faceRect.top + ra.height / 2;
		const x2 = rb.left - faceRect.left + rb.width / 2;
		const y2 = rb.top - faceRect.top + rb.height / 2;
		const drop = 46 + Math.abs(x1 - x2) * 0.08 + Math.abs(y1 - y2) * 0.14 + (geo.length % 4) * 7;
		const d = `M${x1} ${y1} C ${x1} ${y1 + drop}, ${x2} ${y2 + drop}, ${x2} ${y2}`;
		geo.push({ cable, d, x1, y1, x2, y2 });
	}
	// a single faint offset shadow gives the "cable sits in front" depth, thin.
	for (const g of geo) {
		frag.push(
			`<path d="${g.d}" fill="none" stroke="rgba(20,16,10,.16)" stroke-width="${g.cable.width + 1.4}" stroke-linecap="round" transform="translate(1.5,2.5)"/>`,
		);
	}
	for (const g of geo) {
		frag.push(`<path data-cable="${g.cable.key}" d="${g.d}" fill="none" stroke="${g.cable.color}" stroke-width="${g.cable.width}" stroke-linecap="round"/>`);
		for (const [x, y] of [[g.x1, g.y1], [g.x2, g.y2]] as const) {
			frag.push(`<circle cx="${x}" cy="${y}" r="${(g.cable.width * 0.95).toFixed(1)}" fill="${g.cable.color}"/>`);
		}
	}
	svg.innerHTML = frag.join("");
	svg.querySelectorAll<SVGPathElement>("path[data-cable]").forEach((el) => {
		pathByKey.set(el.getAttribute("data-cable")!, { el, svg });
	});
}

// ============================================================ pulses

const reduceMotion = window.matchMedia("(prefers-reduced-motion: reduce)").matches;

function spawnPulse(key: string, reverse: boolean, delayMs: number, color = "#ffffff"): void {
	if (reduceMotion) return;
	const entry = pathByKey.get(key);
	if (!entry) return;
	const { el, svg } = entry;
	window.setTimeout(() => {
		if (!svg.isConnected || !el.isConnected) return;
		const dot = document.createElementNS("http://www.w3.org/2000/svg", "circle");
		dot.setAttribute("r", "3.5");
		dot.setAttribute("fill", color);
		dot.setAttribute("class", "pulsedot");
		svg.appendChild(dot);
		const len = el.getTotalLength();
		const t0 = performance.now();
		const dur = 260;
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
	if (view === "front") {
		// request: traffic → services, then services → pod; response comes back
		spawnPulse("traffic", false, 0);
		if (info.podName) {
			spawnPulse(`ep:${info.podName}`, false, 240);
			spawnPulse(`ep:${info.podName}`, true, 500, info.ok ? "#ffffff" : "#ffb3a0");
		}
		spawnPulse("traffic", true, 740, info.ok ? "#ffffff" : "#ffb3a0");
	} else {
		const dot = document.getElementById("stor-act");
		if (dot && info.ok) {
			dot.classList.remove("amb-led-off");
			dot.style.setProperty("--amb-led-color", "var(--ok)");
			window.setTimeout(() => {
				dot.classList.add("amb-led-off");
				dot.style.removeProperty("--amb-led-color");
			}, 160);
		}
	}
}

// ============================================================ render loop

function render(): void {
	const nodeNames = [...sim.nodes.keys()].sort();
	if (nodeNames.length === 0) return;
	$("topshelf").style.display = view === "front" ? "flex" : "none";
	if (view === "front") {
		$("topshelf").innerHTML = topRegistry() + topConsole();
		$("units-front").innerHTML =
			unitControlPlane() + unitScheduler() + unitServices() + unitTraffic() +
			nodeNames.map((n, i) => unitNode(n, i)).join("");
	} else if (view === "back") {
		$("units-back").innerHTML =
			backControlPlane() + backServices() + backTraffic() +
			nodeNames.map((n, i) => backNode(n, i)).join("") +
			backStorage() + backInfra();
	}
	$("face-front").classList.toggle("frozen", sim.frozen && view === "front");
	$("face-back").classList.toggle("frozen", sim.frozen && view === "back");
	requestAnimationFrame(drawCables);
}

function scheduleRender(): void {
	const now = Date.now();
	if (renderQueued) return;
	const wait = Math.max(0, 90 - (now - lastRender));
	renderQueued = true;
	window.setTimeout(() => {
		renderQueued = false;
		lastRender = Date.now();
		render();
	}, wait);
}

// ============================================================ interactions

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
		case "selnode": selNode = a; scheduleRender(); break;
		case "cordon-sel": if (selNode) void sim.setCordon(selNode, !sim.isCordoned(selNode)); break;
		case "drain-sel": if (selNode) void sim.drainNode(selNode); break;
		case "kill": void sim.killPod(a); break;
		case "restart": void sim.killPod(a); break;
		case "eject": sim.ejectImage(a, b); break;
		// two captive screws: the plate comes off one bay at a time
		case "hatch": {
			const key = `${a}|${b}`;
			openBay = openBay === key ? null : key;
			scheduleRender();
			break;
		}
		case "svcout": svcOut = !svcOut; scheduleRender(); break;
		case "bind": if (a && b) void sim.bindPod(a, b); break;
		case "schedmode": sim.setSchedAuto(!sim.schedAuto); break;
		case "cordon": void sim.setCordon(a, !sim.isCordoned(a)); break;
		case "drain": void sim.drainNode(a); break;
		case "power": void sim.setNodePower(a, !sim.isPowered(a)); break;
		case "burst": sim.burst(); break;
	}
}

function flip(): void {
	view = VIEW_NEXT[view];
	for (const v of ["front", "back"] as const) {
		$(FACE_ID[v]).style.display = v === view ? "block" : "none";
	}
	$("fliplabel").textContent = VIEW_LABEL[view];
	render();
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

export function initUi(simulator: Sim): void {
	sim = simulator;
	sim.onChange(scheduleRender);
	sim.onPulse(onPulse);
	$("flipbtn").addEventListener("click", flip);
	document.addEventListener("click", (e) => {
		const el = (e.target as HTMLElement).closest<HTMLElement>("[data-act]");
		if (el?.dataset.act) handleAction(el.dataset.act);
	});
	setupKnobs();
	window.addEventListener("resize", () => requestAnimationFrame(drawCables));
	// pull-progress percentages tick while any pod is creating
	window.setInterval(() => {
		if (podFirstSeen.size > 300) {
			for (const name of podFirstSeen.keys()) {
				if (!sim.pods.has(name)) podFirstSeen.delete(name);
			}
		}
		const anyCreating = [...sim.pods.values()].some((p) => sim.podUiState(p) === "creating");
		if (anyCreating && view === "front") scheduleRender();
	}, 400);
}
