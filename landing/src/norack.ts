// ==========================================================================
// same rack, no audio — a tape-driven home computer
//
// This is not a new machine. It is the rack we already have: the same stack of
// units in the same order, the same eight bays per node, the same cassettes,
// the same patch cables running from the service unit down to the pods. What
// changes is what the machine *is*.
//
// The audio reading was never in the layout — it was in six or seven parts:
// a mixer with channel strips, faders, level meters, ¼" jacks, transport keys
// borrowed from a tape deck, an "endpoint mixer" caption. Swap those for the
// parts of a tape-driven micro — a serial bus with numbered devices, DIN
// sockets, a datasette with PLAY on it, a paddle on the user port, a cartridge
// port, a blue screen — and the same furniture reads as a home computer
// system instead of a studio rack.
//
// Four skins, one layout. The skins differ only in material, so switching
// between them is the argument: the metaphor is carried by the parts and the
// words, not by the grid.
// ==========================================================================

import { btn, esc, knobHtml, led, mdot, rocker, seg } from "./widgets";
import { API, CLUSTER, imageSize, isApi, LAMP, type Node, type Pod, short, WEB } from "./snapshot";

// ------------------------------------------------------------------ skins

interface Skin {
	id: string;
	name: string;
	line: string;
	note: string;
	keeps: string[];
	risks: string[];
}

const SKINS: Skin[] = [
	{
		id: "charcoal",
		name: "a · system 64",
		line: "words and parts only — the material is untouched",
		note:
			"The graphite case, the amber readouts and the lit chamfers all stay exactly as they are. Only the audio parts are replaced: the mixer becomes a serial bus of numbered devices, the ¼\" jacks become DIN sockets, the deck keys become datasette keys, the level knob becomes a paddle on the user port. Nothing else in the codebase moves.",
		keeps: [
			"The whole existing look survives — this is a rename and a handful of new parts, not a re-skin.",
			"Reads as serious equipment, which suits a cluster.",
		],
		risks: [
			"A charcoal case with amber readouts is still closer to studio gear than to a home micro; the metaphor is in the labels more than the eye.",
			"Nobody will say “Commodore” when they look at it.",
		],
	},
	{
		id: "twotone",
		name: "b · two-tone",
		line: "graphite case, C64 screens and keycaps, rainbow badge",
		note:
			"The case stays dark — which is what makes the site work — but everything that glows or gets pressed goes home-computer: readouts become the blue PETSCII screen, transport and function keys take the C64's ochre and rust caps, and the badge stripe appears once on the shelf. The middle setting, and the one I would ship.",
		keeps: [
			"Unmistakably a tape micro at a glance, without giving up the dark page it sits on.",
			"The blue screen does the heavy lifting, and screens are the cheapest thing to change.",
		],
		risks: [
			"Two palettes in one object: the case is Braun, the screen is Commodore. It needs the keycaps to bridge them or it reads as a mistake.",
		],
	},
	{
		id: "breadbin",
		name: "c · breadbin",
		line: "the full putty case, brown keycaps, blue screen",
		note:
			"The whole machine goes to the 1982 case colour: putty plastic, dark brown keycaps with ochre function keys, blue screen, and the leads drop to rust and slate. The rack is now a row of breadbins bolted together. The most committed of the three, and the funniest.",
		keeps: [
			"There is no ambiguity about what it is.",
			"A light object on a dark page has enormous presence — the machine becomes the hero, not the background.",
		],
		risks: [
			"Every hardcoded dark value in the stylesheet has to have a light counterpart; it is the most work by a distance.",
			"Beige plastic is a joke that can wear out, and it fights the rest of the site.",
		],
	},
	{
		id: "atelier",
		name: "d · atelier",
		line: "the breadbin's commitment, Rams's rules, charcoal palette",
		note:
			"The breadbin's idea — one material, the whole object committed to it — held to the Braun rules and moved back into the charcoal atelier. The case, the bays, the keycaps and the cassette shells are all the same graphite, differing only in how they are lit. Colour-coding goes: the device numbers are numbers, not a legend. The rainbow badge goes, for an engraved wordmark. Every radius is 2px, every legend is one size in one grey. The accent appears on exactly three things — the play key of a running bay, the load key, and the leads. The one element allowed a colour of its own is the screen, because it is the only part that emits light.",
		keeps: [
			"Everything the beige version got right — one machine, one material, dark bays cut into a light-lit case — with none of the costume.",
			"It belongs to the rest of the site instead of visiting it, so it can ship without a second palette.",
			"Quiet enough that the lit parts mean something: an orange key is a running pod and nothing else is orange.",
		],
		risks: [
			"Restraint reads as “unfinished” until you look twice; the machine no longer announces itself.",
			"It is the least funny of the four, and the tape-micro reading now rests entirely on the parts and the screen.",
		],
	},
];

/** The skin the section opens on. */
const DEFAULT_SKIN = SKINS[3];

// ------------------------------------------------------------------ parts

/** A 6-pin DIN socket — the serial bus connector, and what the ¼" jacks become. */
function din(id: string, extraCls = ""): string {
	return `<div class="din ${extraCls}" id="${esc(id)}"><i></i><i></i><i></i><i></i><i></i><i></i></div>`;
}

/** An edge connector: gold fingers on a card, for the expansion and user ports. */
function edge(n = 12): string {
	return `<div class="edgecon">${Array.from({ length: n }, () => "<i></i>").join("")}</div>`;
}

const capLbl = (s: string): string => `<span class="lbl">${esc(s)}</span>`;

function counter(n: number): string {
	const digits = String(Math.min(999, n)).padStart(3, "0").split("");
	return `<div class="counter">${digits.map((d) => `<i>${d}</i>`).join("")}</div>`;
}

function miniBar(on: number): string {
	return `<div class="hbar mini">${Array.from({ length: 4 }, (_, i) => seg(i < on)).join("")}</div>`;
}

function bar(on: number, total: number): string {
	return Array.from({ length: total }, (_, i) => seg(i < on, i > total - 3 ? "a" : "g")).join("");
}

/** The cassette itself is unchanged from the rack — it was never an audio part. */
function cassette(image: string, rolling: boolean): string {
	return `
	<div class="cass ${isApi(image) ? "api" : ""} ${rolling ? "rolling" : ""}">
		<div class="clabel"><span>${esc(image)}</span><span class="sz">${imageSize(image)}</span></div>
		<div class="cwin"><span class="reel"></span><span class="tape"></span><span class="reel"></span></div>
	</div>`;
}

/** Datasette keys. The rack had run/rst/kill/eject; a tape unit has these. */
function tapeKeys(playing: boolean, seated: boolean): string {
	const key = (label: string, cls: string, on: boolean) => `
	<div class="key">
		<button class="cap-btn ambient amb-chamfer amb-surface ${cls}" type="button" ${on ? "" : "disabled"}>${label}</button>
	</div>`;
	return `
	<div class="keys">
		${key("play", playing ? "play" : "", seated)}
		${key("rew", "", seated)}
		${key("f.f", "", seated)}
		${key("stop", "", seated)}
	</div>`;
}

// ------------------------------------------------------------------ top shelf

/** The registry, as a shelf of tapes. One tape per image; a load copies it. */
function tapeLibrary(): string {
	const tapes = [
		{ im: WEB, n: 4 },
		{ im: API, n: 3 },
		{ im: "web:1.28-rc", n: 0 },
	];
	const spines = tapes
		.map(
			(t) => `
		<div class="spine ${isApi(t.im) ? "api" : ""}">
			<span class="cap"></span>${esc(t.im)}
			<span class="sz">${imageSize(t.im)}</span>
		</div>`,
		)
		.join("");
	return `
	<div class="nr-lib">
		<div class="panel ambient amb-surface amb-chamfer amb-elevation-1">
			<div class="u-head">
				<div class="u-name">${mdot("var(--ink-mute)")}<span class="name">tape library</span></div>
				<span class="subname">registry</span>
			</div>
			<div class="hair"></div>
			<div class="magazine">
				${spines}
				<div class="spine vacant">empty shelf</div>
			</div>
			<div class="rlabel"><span>a load copies the tape</span><span>tapes.k8s.local</span></div>
		</div>
	</div>`;
}

const SCREEN_LINES = [
	`    **** kubernetes3d basic v2 ****`,
	``,
	` 64k ram system  38911 basic bytes free`,
	``,
	`ready.`,
	`<span class="acc">load "web",8,1</span>`,
	`searching for web`,
	`loading`,
	`ready.`,
	`<span class="acc">run</span>`,
	``,
	`7 pods  5 running  <span class="err">1 backoff</span>  1 waiting`,
	`ready.<i class="curs"></i>`,
];

/** kubectl, as the keyboard and screen you type at. */
function consoleUnit(): string {
	const programs = [
		{ id: "web", name: "web app", body: "web ×3 · web-svc :80 nodeport", api: false },
		{ id: "api", name: "api only", body: "api ×2 · api-svc :8080 clusterip", api: true },
		{ id: "full", name: "full stack", body: "web ×3 · api ×2 · 2 services", api: false, on: true },
	];
	const cards = programs
		.map(
			(p) => `
		<button class="mcard ${p.api ? "api" : ""} ${p.on ? "active" : ""} amb-surface amb-shade-d amb-groove" type="button">
			<span class="mh"><i></i>${esc(p.name)}</span>
			${esc(p.body)}
		</button>`,
		)
		.join("");
	return `
	<div class="nr-con">
		<div class="panel ambient amb-surface amb-chamfer amb-elevation-1">
			<div class="u-head">
				<div class="u-name">${mdot("var(--ink-mute)")}<span class="name">console</span></div>
				<span class="subname">keyboard &amp; screen · not part of the cluster</span>
				<div class="hg" style="margin-left:auto;gap:8px;">
					${btn("freeze clock", { tiny: true })}
					${din("nr-con-bus")}
				</div>
			</div>
			<div class="hair"></div>
			<div class="crow">
				<div class="cgroup amb-surface amb-shade-d amb-groove" style="width:300px;">
					<span class="gt">programs · load reads a tape</span>
					<div class="cardstack">${cards}</div>
					<div class="keyrow">${btn("load", { tiny: true, accent: true })}${btn("run", { tiny: true })}${btn("list", { tiny: true })}</div>
				</div>
				<div class="scr bigscr">${SCREEN_LINES.map((l) => `<div class="scrline">${l || "&nbsp;"}</div>`).join("")}</div>
			</div>
		</div>
	</div>`;
}

// ------------------------------------------------------------------ units

function unitShell(opts: {
	dot: string;
	name: string;
	sub: string;
	head: string;
	body?: string;
	cls?: string;
}): string {
	return `
	<div class="unit">
		<div class="panel ambient amb-surface amb-chamfer amb-elevation-${opts.cls === "node" ? 2 : 1} ${opts.cls ?? ""}">
			<div class="u-head">
				<div class="u-name">${mdot(opts.dot)}<span class="name">${esc(opts.name)}</span></div>
				<span class="subname">${esc(opts.sub)}</span>
				${opts.head}
			</div>
			${opts.body ? `<div class="hair"></div>${opts.body}` : ""}
		</div>
	</div>`;
}

/** control plane — the machine's own program, in ROM, on a cartridge. */
function unitControlPlane(): string {
	const ticker =
		"started: container started  ·  pulled: image web:1.27 already on device 8  ·  created: container created  ·  scheduled: assigned to node-c";
	const head = `
		<div class="hg" style="margin-left:auto;gap:16px;">
			<div class="cartport"><div class="cart"><i class="clip"></i><span>kernal</span></div></div>
			${capLbl("cartridge port")}
			<div class="hg" style="gap:7px;">${led("g")}${led("g")}${led("g blink")}<span class="cap">api · sched · ctrl</span></div>
			<div class="scr" style="width:230px;">rev ${CLUSTER.rev} · leader cp-0 · 3ms</div>
		</div>`;
	return unitShell({
		dot: "var(--ok)",
		name: "control plane",
		sub: `system board · kernal rom · ${CLUSTER.name}`,
		head,
		body: `<div class="scr">${esc(ticker)}</div>`,
	});
}

/** scheduler — the loader: which unit does the next tape go into. */
function unitScheduler(): string {
	const pending = CLUSTER.pending[0];
	const buttons = CLUSTER.nodes
		.map((n) => btn(`load → ${esc(n.name.replace("node-", ""))}`, { tiny: true }))
		.join("");
	const head = `
		<div class="scr" style="margin-left:auto;width:250px;">waiting <span class="dim">·</span> ${esc(short(pending.name))}</div>
		${buttons}
		<div class="cl">${rocker(true, "auto", "auto", "man", "loader auto or manual")}${capLbl("auto · man")}</div>`;
	return unitShell({
		dot: "var(--ok)",
		name: "scheduler",
		sub: "the loader · which unit the next tape goes into",
		head,
	});
}

/**
 * services — the serial bus. This is the unit that carried the whole audio
 * reading: seven channel strips with a level and a jack each, captioned
 * "endpoint mixer". Same seven positions, same jacks in the same places, but
 * they are now numbered devices daisy-chained on a bus, which is what a
 * service and its endpoints actually are.
 */
function unitServices(): string {
	const web = CLUSTER.nodes.flatMap((n) => n.pods).filter((p) => !isApi(p.image));
	const api = CLUSTER.nodes.flatMap((n) => n.pods).filter((p) => isApi(p.image));
	const devices = [
		...web.slice(0, 4).map((p, i) => ({ n: 8 + i, pod: p, kind: "web" as const })),
		...api.slice(0, 3).map((p, i) => ({ n: 12 + i, pod: p, kind: "api" as const })),
	];
	const bays = devices
		.map(
			(d) => `
		<div class="dev ${d.kind} ${d.pod.state === "ready" ? "" : "idle"}">
			<span class="devno">dev ${d.n}</span>
			${din(`nr-dev-${d.n}`)}
			${led(LAMP[d.pod.state])}
			<span class="devname">${esc(short(d.pod.name))}</span>
		</div>`,
		)
		.join("");
	const head = `
		<div class="hg" style="margin-left:auto;gap:14px;">
			<span class="cap capweb">web-svc :80 · dev 8–11</span>
			<span class="cap capapi">api-svc :8080 · dev 12–14</span>
		</div>`;
	const body = `
		<div class="hg" style="align-items:stretch;gap:8px;">
			<div class="devrow">${bays}</div>
			<div class="svcread" style="flex:1;display:flex;flex-direction:column;gap:7px;justify-content:center;min-width:0;">
				<div class="scr">last answered <span class="dim">·</span> ${esc(short(web[0].name))}</div>
				<div class="scr"><span class="dim">clusterip</span> 10.96.0.1</div>
			</div>
			<div class="dev busin">
				<span class="devno">bus in</span>
				${din("nr-busin")}
				${capLbl("from user port")}
			</div>
		</div>`;
	return unitShell({
		dot: "var(--ok)",
		name: "services",
		sub: "serial bus · every endpoint is a device number",
		head,
		body,
	});
}

/** traffic gen — the user port, with a paddle on it. */
function unitUserPort(): string {
	const segs = [0.1, 20, 40, 80, 120].map((t, i) => seg(CLUSTER.latency > t, i >= 3 ? "a" : "g"));
	const head = `
		<div class="cl">
			${knobHtml({ value: CLUSTER.rps, min: 0, max: 20, act: "rps", ariaLabel: "requests per second", size: "mid" })}
			${capLbl(`paddle · ${CLUSTER.rps} req/s`)}
		</div>
		${btn("load ×25", { accent: true })}
		<div class="scr" style="width:180px;">2xx ${CLUSTER.ok} · <span class="err">err ${CLUSTER.err}</span></div>
		<div class="cl"><div class="hbar">${segs.join("")}</div>${capLbl(`raster ${CLUSTER.latency}ms`)}</div>
		<div class="cl" style="margin-left:auto;">${edge(14)}${capLbl("user port")}</div>
		<div class="cl">${din("nr-out")}${capLbl("out")}</div>`;
	return unitShell({
		dot: "var(--ink-mute)",
		name: "traffic gen",
		sub: "user port · a paddle turns load up",
		head,
	});
}

/** One datasette bay: the rack's pod slot, with a tape unit's face. */
function bayHtml(node: Node, idx: number, pod: Pod | undefined, cached: string | undefined): string {
	if (!pod && !cached) {
		return `
		<div class="bay empty amb-surface amb-shade-d amb-groove">
			<div class="bhead"><span class="bno">bay ${idx + 1}</span><span class="bst">no tape</span>${counter(0)}</div>
			<div class="bwin"><div class="pins"><span class="pin"></span><span class="pin"></span></div><span class="lbl">a pod could live here</span></div>
			<div class="brow">${led("")}<div class="scr bscr">——</div>${miniBar(0)}${din(`nr-pod-empty-${node.name}-${idx}`, "s")}</div>
			${tapeKeys(false, false)}
		</div>`;
	}
	if (!pod && cached) {
		return `
		<div class="bay seated amb-surface amb-shade-d amb-groove">
			<div class="bhead"><span class="bno">bay ${idx + 1}</span><span class="bst">seated</span>${counter(0)}</div>
			<div class="bwin">${cassette(cached, false)}</div>
			<div class="brow">${led("")}<div class="scr bscr">not loaded</div>${miniBar(0)}${din(`nr-pod-cache-${node.name}-${idx}`, "s")}</div>
			${tapeKeys(false, true)}
		</div>`;
	}
	const p = pod!;
	const running = p.state === "ready";
	const label = { ready: "play", creating: "loading", crashloop: "error", pending: "waiting" }[p.state];
	const line = {
		ready: esc(short(p.name)),
		creating: `<span class="acc">searching for ${esc(p.image.split(":")[0])}</span>`,
		crashloop: `<span class="err">?load error · retry ${p.restarts}</span>`,
		pending: "waiting",
	}[p.state];
	return `
	<div class="bay ${p.state} amb-surface amb-shade-d amb-groove">
		<div class="bhead"><span class="bno">bay ${idx + 1}</span><span class="bst">${label}</span>${counter(p.restarts)}</div>
		<div class="bwin">${cassette(p.image, running)}</div>
		<div class="brow">${led(LAMP[p.state])}<div class="scr bscr" title="${esc(p.name)}">${line}</div>${miniBar(running ? 3 : 0)}${din(`nr-pod-${p.name}`, "s")}</div>
		${tapeKeys(running, true)}
	</div>`;
}

function unitNode(node: Node): string {
	const running = node.pods.filter((p) => p.state === "ready").length;
	const bays = Array.from({ length: CLUSTER.slots }, (_, i) => {
		const pod = node.pods[i];
		const cachedOnly = node.cached.filter((im) => !node.pods.some((p) => p.image === im));
		const cached = pod ? undefined : cachedOnly[i - node.pods.length];
		return bayHtml(node, i, pod, cached);
	}).join("");
	const head = `
		<div class="hg" style="margin-left:auto;gap:14px;">
			<div class="cl" style="gap:5px;align-items:flex-end;">
				<div class="hg" style="gap:6px;"><span class="lbl" style="width:24px;text-align:right;">cpu</span><div class="hbar">${bar(running * 3, 12)}</div></div>
				<div class="hg" style="gap:6px;"><span class="lbl" style="width:24px;text-align:right;">ram</span><div class="hbar">${bar(node.pods.length * 2, 12)}</div></div>
			</div>
			<div class="cl">${led("g blink")}${capLbl("kubelet")}</div>
			${btn("cordon", { tiny: true })}
			${btn("drain", { tiny: true })}
			<div class="cl">${edge(10)}${capLbl("expansion")}</div>
			<div class="cl">${rocker(true, `power|${node.name}`, "i", "o", "unit power")}${capLbl("power")}</div>
		</div>`;
	const body = `
		<div class="slots">${bays}</div>
		<span class="lbl footnote">datasette bays · the transport is node hardware — only the tape travels</span>`;
	return unitShell({
		dot: "var(--ok)",
		name: node.name.replace("node-", "node "),
		sub: `expansion unit · ${CLUSTER.slots} datasette bays · ${running}/${node.pods.length} running`,
		head,
		body,
		cls: "node",
	});
}

// ------------------------------------------------------------------ cables

interface Link {
	from: string;
	to: string;
	color: string;
	width: number;
	dim?: boolean;
}

function links(): Link[] {
	const web = CLUSTER.nodes.flatMap((n) => n.pods).filter((p) => !isApi(p.image));
	const api = CLUSTER.nodes.flatMap((n) => n.pods).filter((p) => isApi(p.image));
	const out: Link[] = [{ from: "nr-out", to: "nr-busin", color: "var(--accent)", width: 3.4 }];
	web.slice(0, 4).forEach((p, i) => {
		out.push({
			from: `nr-dev-${8 + i}`,
			to: `nr-pod-${p.name}`,
			color: "var(--accent)",
			width: 2.4,
			dim: p.state !== "ready",
		});
	});
	api.slice(0, 3).forEach((p, i) => {
		out.push({
			from: `nr-dev-${12 + i}`,
			to: `nr-pod-${p.name}`,
			color: "var(--steel)",
			width: 2.4,
			dim: p.state !== "ready",
		});
	});
	return out;
}

/** Measure the sockets and hang a lead between each pair. */
function drawCables(): void {
	const face = document.getElementById("nr-face");
	const svg = document.getElementById("nr-cables");
	if (!face || !svg) return;
	const fr = face.getBoundingClientRect();
	svg.setAttribute("width", String(fr.width));
	svg.setAttribute("height", String(fr.height));
	const centre = (id: string): { x: number; y: number } | null => {
		const el = document.getElementById(id);
		if (!el) return null;
		const r = el.getBoundingClientRect();
		return { x: r.left - fr.left + r.width / 2, y: r.top - fr.top + r.height / 2 };
	};
	svg.innerHTML = links()
		.map((l) => {
			const a = centre(l.from);
			const b = centre(l.to);
			if (!a || !b) return "";
			// A lead has weight: it leaves the socket, sags, and comes back up.
			const sag = Math.max(30, Math.abs(b.y - a.y) * 0.34);
			const d = `M${a.x.toFixed(1)} ${a.y.toFixed(1)} C ${a.x.toFixed(1)} ${(a.y + sag).toFixed(1)}, ${b.x.toFixed(1)} ${(b.y - sag).toFixed(1)}, ${b.x.toFixed(1)} ${b.y.toFixed(1)}`;
			return `<path class="lead" d="${d}" stroke="${l.color}" stroke-width="${l.width}" opacity="${l.dim ? 0.4 : 0.85}"/>`;
		})
		.join("");
}

// ------------------------------------------------------------------ section

const MAPPING: Array<[string, string]> = [
	["mixer · channel strips", "serial bus · devices 8–14, daisy-chained"],
	["“endpoint mixer”", "“every endpoint is a device number”"],
	['¼" patch jacks', "6-pin DIN sockets, and edge connectors on the ports"],
	["patch leads", "serial bus cables — same leads, same sag, same colours"],
	["deck transport keys", "datasette keys: play · rew · f.f · stop"],
	["restart counter", "the tape counter, which is what those digits always were"],
	["level knob", "a paddle on the user port"],
	["level meter", "raster time"],
	["“burst ×25”", "“load ×25”"],
	["amber readouts", "the blue screen, and READY."],
	["cassette + reels", "unchanged — a tape was never an audio part"],
	["8 pod slots", "unchanged — 8 datasette bays"],
];

export function noAudioSection(): string {
	const picker = SKINS.map(
		(s) =>
			`<button class="skinbtn ${s.id === DEFAULT_SKIN.id ? "on" : ""}" type="button" data-skin="${s.id}"><span class="sn">${esc(s.name)}</span><span class="sl">${esc(s.line)}</span></button>`,
	).join("");
	const rows = MAPPING.map(
		([k, v]) => `<div class="mrow"><span class="mk">${esc(k)}</span><span class="mv">${esc(v)}</span></div>`,
	).join("");

	return `
	<section class="family" id="same-rack">
		<header class="famhead">
			<div>
				<span class="famkicker">the same machine</span>
				<h2>same rack, no audio</h2>
				<p class="famline">
					The layout, the cables and the tapes are kept exactly as they are. Only the parts that
					made it read as studio gear are replaced — with the parts of a tape-driven home micro.
					Four materials over one identical layout; switch between them.
				</p>
			</div>
			<div class="famnote" id="skinnote"></div>
		</header>

		<div class="skinpick" id="skinpick">${picker}</div>

		<div class="optstage">
			<div class="norack skin-${DEFAULT_SKIN.id}" id="norack">
				<div class="nr-badge"><i></i><i></i><i></i><i></i><i></i><i></i></div>
				<span class="nr-wordmark">kubernetes3d 64</span>
				<div class="nr-shelf">${tapeLibrary()}${consoleUnit()}</div>
				<div class="nr-face" id="nr-face">
					<div class="rails left"></div><div class="rails right"></div>
					<div class="nr-units">
						${unitControlPlane()}
						${unitScheduler()}
						${unitServices()}
						${unitUserPort()}
						${CLUSTER.nodes.map(unitNode).join("")}
					</div>
					<svg class="cablelayer" id="nr-cables" aria-hidden="true"></svg>
				</div>
			</div>
		</div>

		<div class="optnotes">
			<div class="mapcard">
				<span class="notehd">what actually changes</span>
				<div class="maptable">${rows}</div>
			</div>
			<div class="notecard" id="skinkeeps"></div>
			<div class="notecard" id="skinrisks"></div>
		</div>
	</section>`;
}

function applySkin(id: string): void {
	const root = document.getElementById("norack");
	const skin = SKINS.find((s) => s.id === id) ?? DEFAULT_SKIN;
	if (root) root.className = `norack skin-${skin.id}`;
	for (const b of document.querySelectorAll<HTMLElement>(".skinbtn")) {
		b.classList.toggle("on", b.dataset.skin === skin.id);
	}
	const note = document.getElementById("skinnote");
	if (note) note.innerHTML = `<span class="notehd">${esc(skin.name)}</span><p>${esc(skin.note)}</p>`;
	const keeps = document.getElementById("skinkeeps");
	if (keeps) {
		keeps.innerHTML = `<span class="notehd">what it keeps</span><ul>${skin.keeps.map((s) => `<li>${esc(s)}</li>`).join("")}</ul>`;
	}
	const risks = document.getElementById("skinrisks");
	if (risks) {
		risks.innerHTML = `<span class="notehd">what it risks</span><ul>${skin.risks.map((s) => `<li>${esc(s)}</li>`).join("")}</ul>`;
	}
}

export function mountNoAudioRack(): void {
	applySkin(DEFAULT_SKIN.id);
	document.getElementById("skinpick")?.addEventListener("click", (e) => {
		const b = (e.target as HTMLElement).closest<HTMLElement>(".skinbtn");
		if (b?.dataset.skin) applySkin(b.dataset.skin);
	});
	drawCables();
	// The leads are measured from the DOM, so they have to be re-hung on resize.
	window.addEventListener("resize", drawCables);
	if (document.fonts) void document.fonts.ready.then(drawCables);
	document.getElementById("norack")?.closest(".optstage")?.addEventListener("scroll", drawCables);
}
