import type { Sim, PulseInfo, PodUiState } from "./sim";
import { presets } from "./manifests";
import { isListening, syncAudio, toggleListening, type AudioPod } from "./audio";
import { scenarios, type Scenario } from "./scenarios";

interface Cable {
	key: string;
	from: string;
	to: string;
	color: string;
	width: number;
	/**
	 * "drop" — a patch lead hanging between two jacks (front/back faces).
	 * "loom" — a flying lead dressed into a vertical run; `to` is the run, and
	 * the lead meets it at the source's own height.
	 */
	shape?: "drop" | "loom";
}

type SlotEntry = { kind: "pod"; ref: string } | { kind: "cache"; ref: string };
type View = "front" | "back" | "side";

const VIEW_NEXT: Record<View, View> = { front: "back", back: "side", side: "front" };
const VIEW_LABEL: Record<View, string> = {
	front: "flip to back",
	back: "flip to side",
	side: "flip to front",
};
const FACE_ID: Record<View, string> = { front: "face-front", back: "face-back", side: "face-side" };
const CABLE_ID: Record<View, string> = { front: "cables-f", back: "cables-b", side: "cables-s" };

/** Patch-cable colours, Reason-style: colour says what kind of signal the cable carries. */
const CABLE_WEB = "#e0611f"; // accent — same orange as the web-svc legend
const CABLE_API = "#7089a0"; // steel — same blue-grey as the api-svc legend
const CABLE_CTRL = "#8a877e"; // grey — watch/etcd control-plane wiring
const CABLE_PWR = "#5f5b53"; // dark — mains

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
let scenarioRunning: string | null = null;
let scenarioStepLabel = "";
let scenarioToken = 0;
let scenarioCancelSleep: (() => void) | null = null;
const pathByKey = new Map<string, { el: SVGPathElement; svg: SVGSVGElement }>();
let renderQueued = false;
let lastRender = 0;
/** Sticky slot assignment per node so pods don't jump between slots on re-render. */
const slotMaps = new Map<string, Array<SlotEntry | null>>();
/** First time we saw a pod, for the fake pull-progress percentage. */
const podFirstSeen = new Map<string, number>();

const $ = (id: string) => document.getElementById(id)!;
const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]!);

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

// ============================================================ Braun widgets
//
// Thin builders over @ambientcss/css + @ambientcss/components. The physical
// lighting is the library's; the industrial design (matte aluminium, one
// accent, smooth knobs, honest readouts, no faux ornament) is ours.

const LED_COLOR: Record<string, string> = { g: "var(--ok)", a: "var(--warn)", r: "var(--crit)" };
const SEG_COLOR: Record<string, string> = { g: "var(--ink-dim)", a: "var(--warn)", r: "var(--crit)" };

/** `.amb-led`, coloured via --amb-led-color; state string like "g" / "a blink" / "". */
function led(state: string): string {
	const parts = state.trim().split(/\s+/).filter(Boolean);
	const colorKey = parts.find((p) => p in LED_COLOR);
	const blink = parts.includes("blink");
	const style = colorKey ? ` style="--amb-led-color:${LED_COLOR[colorKey]}"` : "";
	const cls = ["amb-led", colorKey ? "" : "amb-led-off", blink ? "blink" : ""].filter(Boolean).join(" ");
	return `<span class="${cls}"${style}></span>`;
}

/** A named status dot for a unit header. Pass a colour token, or "off". */
function mdot(colorVar: string, extraStyle = ""): string {
	if (colorVar === "off") return `<span class="mdot amb-led amb-led-off" style="${extraStyle}"></span>`;
	return `<span class="mdot amb-led" style="--amb-led-color:${colorVar};${extraStyle}"></span>`;
}

/** One meter segment. */
function seg(on: boolean, level: "g" | "a" | "r" = "g"): string {
	return on
		? `<span class="hseg amb-led" style="--amb-led-color:${SEG_COLOR[level]}"></span>`
		: `<span class="hseg amb-led-off"></span>`;
}

interface BtnOpts {
	act?: string;
	disabled?: boolean;
	accent?: boolean;
	on?: boolean;
	tiny?: boolean;
	title?: string;
	ariaLabel?: string;
	ariaPressed?: boolean;
	style?: string;
	extraCls?: string;
}

/** `.amb-button`: a chamfered key cap seated in a shallow well (Braun key). */
function btn(inner: string, opts: BtnOpts = {}): string {
	const cls = [
		"amb-button",
		"amb-groove",
		"te-btn",
		opts.tiny && "te-tiny",
		opts.accent && "te-accent",
		opts.on && "is-on",
		opts.extraCls,
	]
		.filter(Boolean)
		.join(" ");
	const attrs = [
		opts.act ? `data-act="${esc(opts.act)}"` : "",
		opts.disabled ? "disabled" : "",
		opts.title ? `title="${esc(opts.title)}"` : "",
		opts.ariaLabel ? `aria-label="${esc(opts.ariaLabel)}"` : "",
		opts.ariaPressed !== undefined ? `aria-pressed="${opts.ariaPressed}"` : "",
		opts.style ? `style="${opts.style}"` : "",
	]
		.filter(Boolean)
		.join(" ");
	return `<button class="${cls}" type="button" ${attrs}><span class="amb-button-cap ambient amb-chamfer amb-surface">${inner}</span></button>`;
}

/** `.amb-switch`: a Braun slide switch (pill glides in a recessed track).
 *  Built on the `AmbientLatch` mechanism: the root carries `--ambx-percent`
 *  and the track/pill parts sit in `[data-frame]` wrappers the mechanism
 *  positions — there is no more `.amb-switch-on` state class. */
function rocker(on: boolean, act: string, labelOn: string, labelOff: string, ariaLabel: string): string {
	const cls = ["ambx-control", "ambx-latch", "ambx-latch-sm", "amb-switch", "te-rocker"].filter(Boolean).join(" ");
	return `
	<button class="${cls}" type="button" role="switch" aria-checked="${on}" data-animate="ease" style="--ambx-percent:${on ? 1 : 0}" aria-label="${esc(ariaLabel)}" data-act="${esc(act)}">
		<div class="ambx-frame ambx-frame-panel" data-frame="panel"><span class="amb-switch-track amb-groove"></span></div>
		<div class="ambx-frame ambx-frame-actuator" data-frame="actuator"><span class="amb-switch-pill ambient amb-fillet amb-surface-convex"></span></div>
		<span class="io">${on ? labelOn : labelOff}</span>
	</button>`;
}

interface KnobOpts {
	value: number;
	min: number;
	max: number;
	act: string;
	ariaLabel: string;
	size: "mid" | "sml";
}

/** `.amb-knob` reduced to a smooth machined disc with one fine indicator line.
 *  The body is spun aluminium (`amb-mat-brushed-round`, lathe-turned like a
 *  real knob casting) and the travel's two ends are printed on the panel as
 *  `.amb-knob-marker` dots, hand-placed since there's no ScaleRing here. */
function knobHtml(opts: KnobOpts): string {
	const rotation = ((opts.value - opts.min) / (opts.max - opts.min || 1)) * 270 - 135;
	const size = opts.size === "mid" ? "mid" : "sml";
	const markers = [-135, 135]
		.map((deg) => `<span class="amb-knob-marker" style="--amb-marker-angle:${deg}deg"></span>`)
		.join("");
	return `
	<div class="amb-knob knob ${size} drag" data-knob="${esc(opts.act)}" role="slider" aria-label="${esc(opts.ariaLabel)}" aria-valuemin="${opts.min}" aria-valuemax="${opts.max}" aria-valuenow="${opts.value}" tabindex="0">
		<span class="amb-knob-body ambient amb-thickness-2 amb-surface amb-mat-brushed-round"></span>
		<div class="amb-knob-face amb-mat-shiny" style="transform:rotate(${rotation}deg);">
			<span class="amb-knob-indicator-rectangle"></span>
		</div>
		<span class="amb-knob-marker-ring" aria-hidden="true">${markers}</span>
	</div>`;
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

/**
 * Which slot the side view's section A–A is taken through: the first slot with
 * a live pod, else the first seated image, else slot 1. The front panel marks
 * the same slot with a cut line so the two views line up.
 */
function sectionSlotIndex(nodeName: string): number {
	const entries = slotEntries(nodeName);
	const pod = entries.findIndex((e) => e?.kind === "pod");
	if (pod >= 0) return pod;
	const any = entries.findIndex((e) => e !== null);
	return any >= 0 ? any : 0;
}

/** Every pod's tape as an audio voice: the deck's own image picks the loop and the instrument. */
function collectAudioPods(): AudioPod[] {
	return [...sim.pods.values()].map((p) => {
		const image = p.spec?.containers?.[0]?.image ?? "";
		return {
			name: p.metadata?.name ?? "",
			image,
			patch: isApiImage(image) ? "bass" : "strings",
			ready: sim.podUiState(p) === "ready",
		};
	});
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
		${key("run", opts.running ? "play" : "", undefined, opts.running ? "container running" : "run — the kubelet presses this when the pod starts")}
		${key("rst", opts.restartArmed ? "on" : "", opts.restartAct, "restart pod")}
		${key("kill", "", opts.killAct, "delete pod — the image stays seated (cached)")}
		${key("ejc", "", opts.ejectAct, "discard cached image copy (image gc)")}
	</div>`;
}

function slotHtml(nodeName: string, idx: number, entry: SlotEntry | null, sectioned = false): string {
	const sec = sectioned ? " sectioned" : "";
	if (entry === null) {
		return `
		<div class="deck empty${sec} amb-surface amb-shade-d amb-groove">
			<div class="dhead"><span class="did">slot ${idx + 1}</span><span class="dstate">empty</span>${counterHtml(0)}</div>
			<div class="dwin">
				<div class="pins"><span class="pin"></span><span class="pin"></span></div>
				<span class="lbl">no image · a pod could live here</span>
			</div>
			<div class="dstat">${led("")}<div class="lcd clcd">——</div>${miniBar(0)}<div class="jack s amb-mat-shiny amb-surface"></div></div>
			${keysHtml({ running: false, restartArmed: false })}
		</div>`;
	}
	if (entry.kind === "cache") {
		const image = entry.ref;
		return `
		<div class="deck cachedonly${sec} amb-surface amb-shade-d amb-groove">
			<div class="dhead"><span class="did">slot ${idx + 1}</span><span class="dstate">cached</span>${counterHtml(0)}</div>
			<div class="dwin">${cassetteHtml(image, false)}</div>
			<div class="dstat">${led("")}<div class="lcd clcd">cached · no pod</div>${miniBar(0)}<div class="jack s amb-mat-shiny amb-surface"></div></div>
			${keysHtml({ running: false, restartArmed: false, ejectAct: `eject|${nodeName}|${image}` })}
		</div>`;
	}
	const pod = sim.pods.get(entry.ref);
	if (!pod) return slotHtml(nodeName, idx, null, sectioned);
	const pname = pod.metadata?.name ?? "";
	const image = pod.spec?.containers?.[0]?.image ?? "";
	const st: PodUiState = sim.podUiState(pod);
	const restarts = pod.status?.containerStatuses?.[0]?.restartCount ?? 0;
	const stateLabel = { ready: "running", creating: "creating", crashloop: "crashloop", terminating: "terminating" }[st];
	const ledState = { ready: "g", creating: "a blink", crashloop: "r blink", terminating: "blink" }[st];
	const lcd = {
		ready: esc(short(pname)),
		creating: `pulling · ${pullPct(pname)}%`,
		crashloop: `<span class="err">backoff · rst ${restarts}</span>`,
		terminating: "terminating",
	}[st];
	const cpuOn = st === "ready" ? 1 + (hashOf(pname) % 4) : 0;
	const pull = st === "creating" ? `<div class="pull"><i style="width:${pullPct(pname)}%"></i></div>` : "";
	const deckCls = [st === "creating" ? "loading" : "", st === "crashloop" ? "crash" : ""].filter(Boolean).join(" ");
	return `
	<div class="deck ${deckCls}${sec} amb-surface amb-shade-d amb-groove">
		<div class="dhead"><span class="did">slot ${idx + 1}</span><span class="dstate">${stateLabel}</span>${counterHtml(restarts)}</div>
		<div class="dwin">${cassetteHtml(image, st === "ready")}${pull}</div>
		<div class="dstat">
			${led(ledState)}
			<div class="lcd clcd" title="${esc(pname)}">${lcd}</div>
			${miniBar(cpuOn)}
			<div class="jack s amb-mat-shiny amb-surface" id="pj-${esc(pname)}"></div>
		</div>
		${keysHtml({
			running: st === "ready",
			restartArmed: st === "crashloop",
			restartAct: st === "terminating" ? undefined : `restart|${pname}`,
			killAct: st === "terminating" ? undefined : `kill|${pname}`,
		})}
	</div>`;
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

function scenarioReadout(): string {
	if (!scenarioRunning) return `<span class="dim">no scenario running · pick one to play it out</span>`;
	const s = scenarios.find((x) => x.id === scenarioRunning);
	return `<span class="dim">running</span> ${esc(s?.title ?? scenarioRunning)}\n${esc(scenarioStepLabel)}`;
}

function topScenarios(): string {
	const cards = scenarios
		.map((s) => {
			const active = s.id === scenarioRunning;
			return `
			<button class="scen ${active ? "active" : ""} amb-surface amb-shade-d amb-groove" type="button" data-act="scenario|${s.id}" title="${esc(s.blurb)}">
				<div class="mh"><i class="${active ? "blink" : ""}"></i>${esc(s.title)}</div>
				<span class="blurb">${esc(s.blurb)}</span>
			</button>`;
		})
		.join("");
	return `
	<div class="unit scenarios">
		<div class="panel ambient amb-surface amb-chamfer amb-elevation-1">
			<div class="crow">
				<div class="u-name">${mdot(scenarioRunning ? "var(--accent)" : "off")}<span class="name">scenarios</span></div>
				<span class="subname">canned event sequences · same controls as the console below</span>
				${scenarioRunning ? btn("stop", { act: "scenario-stop", style: "margin-left:auto;" }) : ""}
			</div>
			<div class="hair"></div>
			<div class="crow" style="align-items:stretch;">
				<div class="scenstack">${cards}</div>
				<div class="biglcd" style="min-height:auto;width:260px;flex:none;">${scenarioReadout()}</div>
			</div>
		</div>
	</div>`;
}

function topRegistry(): string {
	const spine = (image: string) => `
	<div class="spine ${isApiImage(image) ? "api" : ""} amb-surface amb-shade-d amb-groove"><span class="cap"></span>${esc(image)}<span class="sz">${imageSize(image)}</span></div>`;
	return `
	<div class="regcol">
		<div class="topnote">
			<span>view: front · interface (data plane)</span>
			<span>every wire is a network connection</span>
		</div>
		<div class="unit caserack">
			<div class="panel ambient amb-surface amb-chamfer amb-elevation-1">
				<div class="u-head"><div class="u-name">${mdot("off")}<span class="name">registry</span></div><span class="subname" style="margin-left:auto;">a pull copies · masters never leave</span></div>
				<div class="hair"></div>
				<div class="magazine">
					<div class="magcols">
						<div class="shelf">
							${spine("web:1.27")}
							${spine("web:1.28-rc")}
						</div>
						<div class="shelf">
							${spine("go-api:2.4")}
							<div class="spine vacant amb-surface amb-shade-d amb-groove"><span class="cap"></span>—</div>
						</div>
					</div>
				</div>
				<div class="rlabel"><span>registry.k8s.local</span></div>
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
			<button class="mcard ${api ? "api" : ""} ${active ? "active" : ""} amb-surface amb-shade-d amb-groove" type="button" data-act="card|${p.id}">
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
				<div class="cgroup amb-surface amb-shade-d amb-groove" style="width:250px;">
					<span class="gt">manifests · apply -f reads a card</span>
					<div class="cardstack">${cards}</div>
					<div class="hg" style="gap:7px;">
						${btn("apply -f", { act: "apply", accent: true })}
						${btn("delete -f", { act: "delete-f", extraCls: "" })}
					</div>
				</div>
				<div class="cgroup amb-surface amb-shade-d amb-groove" style="width:270px;">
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
				<div class="cgroup amb-surface amb-shade-d amb-groove" style="width:158px;">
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
				<span class="subname">cluster · prod-eu-1</span>
				<div class="hg" style="margin-left:auto;gap:16px;">
					<div class="hg" style="gap:7px;">${led("g")}${led(sim.schedAuto ? "g" : "a")}${led("g blink")}<span class="cap">api · sched · ctrl</span></div>
					<div class="lcd" style="width:210px;">etcd rev ${sim.etcdRev} · leader cp-0 · ${leaderMs}ms</div>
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
			? `pending <span class="dim">· none</span>`
			: `pending <span class="dim">·</span> ${esc(short(first))}${pending.length > 1 ? ` <span class="dim">+${pending.length - 1}</span>` : ""}`;
	const nodeNames = [...sim.nodes.keys()].sort();
	const bindBtns = nodeNames
		.map((n) => {
			const blocked = sim.isCordoned(n) || !sim.isPowered(n);
			const disabled = sim.schedAuto || blocked || pending.length === 0;
			const label = blocked ? `${esc(n.replace("node-", "node "))} ✕` : `bind → ${esc(n.replace("node-", ""))}`;
			return btn(label, { act: `bind|${first}|${n}`, disabled, on: blocked });
		})
		.join("");
	return `
	<div class="unit">
		<div class="panel ambient amb-surface amb-chamfer amb-elevation-1">
			<div class="u-head">
				<div class="u-name">${mdot("var(--ok)")}<span class="name">scheduler</span></div>
				<span class="subname">bind pending pods to nodes</span>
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

function serviceStrip(ch: number, kind: "web" | "api", ep?: { podName: string; ready: boolean }): string {
	const cls = ep ? "" : "idle";
	const ledState = ep ? (ep.ready ? "g" : "a blink") : "";
	return `
	<div class="strip ${kind} ${cls} amb-surface amb-shade-d amb-groove">
		<span class="ch">ch ${ch}</span>
		<div class="jack amb-mat-shiny amb-surface" id="s-in${ch}"></div>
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
	const webStrips = [0, 1, 2, 3].map((i) => serviceStrip(i + 1, "web", webEps[i])).join("");
	const apiStrips = [0, 1, 2].map((i) => serviceStrip(i + 5, "api", apiEps[i])).join("");
	return `
	<div class="unit">
		<div class="panel ambient amb-surface amb-chamfer amb-elevation-1">
			<div class="u-head">
				<div class="u-name">${mdot("var(--accent)")}<span class="name">services</span></div>
				<span class="subname">endpoint mixer · kube-proxy</span>
				<div class="hg" style="margin-left:auto;gap:14px;">
					<span class="cap" style="color:var(--accent);">web-svc :80 · ch1–4</span>
					<span class="cap" style="color:var(--steel);">api-svc :8080 · ch5–7</span>
				</div>
			</div>
			<div class="hair"></div>
			<div class="hg" style="align-items:stretch;gap:8px;">
				${webStrips}
				${apiStrips}
				<div style="flex:1;display:flex;flex-direction:column;gap:7px;justify-content:center;min-width:0;">
					<div class="lcd">rr last hit <span class="dim">·</span> ${esc(lastHitPod === "—" ? "—" : short(lastHitPod))}</div>
					<div class="lcd"><span class="dim">clusterip</span> ${esc(String(clusterIp))}</div>
				</div>
				<div class="strip amb-surface amb-shade-d amb-groove"><span class="ch" style="color:var(--ink-dim);">req in</span><div class="jack amb-mat-shiny amb-surface" id="s-master"></div><span class="lbl">traffic</span></div>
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
				<div class="cl">
					${knobHtml({ value: sim.rps, min: 0, max: 20, act: "rps", ariaLabel: "requests per second", size: "mid" })}
					<span class="lbl">req/s · ${sim.rps}</span>
				</div>
				${btn("burst ×25", { act: "burst", accent: true })}
				<div class="lcd" style="width:172px;">2xx ${sim.stats.ok} · <span class="${sim.stats.err > 0 ? "err" : "dim"}">err ${sim.stats.err}</span></div>
				<div class="cl"><div class="hbar">${segs.join("")}</div><span class="lbl">latency ${avg.toFixed(0)}ms</span></div>
				<div class="cl" style="margin-left:auto;"><div class="jack amb-mat-shiny amb-surface" id="t-out"></div><span class="lbl">out</span></div>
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
	const cut = sectionSlotIndex(nodeName);
	const slots = entries.map((e, i) => slotHtml(nodeName, i, e, i === cut)).join("");
	return `
	<div class="unit">
		<div class="panel ambient amb-surface amb-chamfer amb-elevation-2 ${powered ? "" : "off"}">
			<div class="u-head">
				<div class="u-name">${mdot(powered && ready ? "var(--ok)" : "var(--ink-mute)")}<span class="name">${nodeName.replace("node-", "node ")}</span></div>
				<span class="subname">worker · ${SLOTS_PER_NODE} pod slots</span>
				<div class="hg" style="margin-left:auto;gap:14px;">
					<div class="cl" style="gap:5px;align-items:flex-end;">
						<div class="hg" style="gap:6px;"><span class="lbl" style="width:24px;text-align:right;">cpu</span><div class="hbar">${bar(powered ? cpuOn : 0, 12)}</div></div>
						<div class="hg" style="gap:6px;"><span class="lbl" style="width:24px;text-align:right;">mem</span><div class="hbar">${bar(powered ? memOn : 0, 12)}</div></div>
					</div>
					<div class="cl">${led(powered ? "g blink" : "")}<span class="lbl">kubelet</span></div>
					${btn("cordon", { act: `cordon|${nodeName}`, on: cordoned })}
					${btn("drain", { act: `drain|${nodeName}` })}
					<div class="cl">${rocker(powered, `power|${nodeName}`, "i", "o", "node power")}<span class="lbl">power</span></div>
				</div>
			</div>
			<div class="hair"></div>
			<div class="slots">${slots}</div>
			<div class="lbl" style="text-align:left;margin-top:19px;letter-spacing:.05em;text-transform:none;font-weight:400;">pod slots · the transport is node hardware — only the image travels · section a–a taken at slot ${cut + 1}</div>
		</div>
	</div>`;
}

// ============================================================ back units

function backControlPlane(): string {
	const pending = sim.pendingPodCount();
	const watchCount = 8 + sim.nodes.size;
	const jack = (id: string, label: string) => `<div class="cl"><div class="jack amb-mat-shiny amb-surface" id="${id}"></div><span class="lbl">${label}</span></div>`;
	return `
	<div class="unit">
		<div class="panel ambient amb-surface amb-chamfer amb-elevation-1 rearp">
			<div class="u-head"><span class="name">control plane</span><span class="subname">rear · internals</span><span class="subname" style="margin-left:auto;">serial cp-0 · v1.31</span></div>
			<div class="hair"></div>
			<div class="hg" style="align-items:stretch;gap:8px;">
				<div class="rblock amb-surface amb-shade-d amb-groove" style="width:200px;">
					<span class="rt">etcd</span>
					<div class="lcd">term 7 · commit ${sim.etcdRev}<br><span class="dim">fsync 1.8ms · db ${(sim.etcdRev / 80).toFixed(1)}mb</span></div>
					<div class="hg" style="gap:6px;">${led("g blink")}<span class="lbl">raft heartbeat</span><div class="jack s amb-mat-shiny amb-surface" id="b-etcd" style="margin-left:auto;"></div></div>
				</div>
				<div class="rblock amb-surface amb-shade-d amb-groove" style="flex:1;">
					<span class="rt">kube-apiserver</span>
					<div class="hg" style="gap:10px;flex-wrap:wrap;">
						${jack("b-etcd-in", "etcd")}
						${jack("bw-1", "w1")}
						${jack("bw-2", "w2")}
						${jack("bw-3", "w3")}
						${jack("bw-4", "w4")}
						${jack("bw-5", "console ↑")}
						<div class="lcd" style="flex:1;">watches ${watchCount}<br><span class="dim">qps ${sim.qps().toFixed(1)}</span></div>
					</div>
				</div>
				<div class="rblock amb-surface amb-shade-d amb-groove" style="width:190px;">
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
				<span class="name">services</span><span class="subname">rear · kube-proxy rules</span>
				<div class="hg" style="margin-left:auto;gap:6px;">
					<span class="lbl">iptables</span>${led("g")}<span class="lbl" style="opacity:.5;">ipvs</span>${led("")}
				</div>
			</div>
			<div class="hair"></div>
			<div class="hg" style="align-items:stretch;gap:8px;">
				<div class="rblock amb-surface amb-shade-d amb-groove" style="flex:1;"><span class="rt">nat table</span><div class="lcd">${nat}</div></div>
				<div class="rblock amb-surface amb-shade-d amb-groove" style="width:200px;">
					<span class="rt">conntrack</span>
					<div class="lcd">entries ${sim.stats.ok + sim.stats.err}<br><span class="dim">max 131072</span></div>
					<div class="hg" style="gap:6px;"><div class="jack s amb-mat-shiny amb-surface" id="b-svc-api"></div><span class="lbl">api watch</span></div>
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
				<span class="name">traffic gen</span><span class="subname">rear · external client</span>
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
		`<div class="cl"><div class="jack s amb-mat-shiny amb-surface"></div><span class="lbl" style="${i < running ? "" : "opacity:.4;"}">veth${i}</span></div>`,
	).join("");
	const imgLines =
		images.slice(0, 2).map((im) => `${esc(im)} ✓`).join("<br>") || `<span class="dim">no images</span>`;
	const crashLine = crash.length > 0 ? `<br><span class="err">${esc(crash[0].metadata?.name ?? "")} exit 1</span>` : "";
	return `
	<div class="unit">
		<div class="panel ambient amb-surface amb-chamfer amb-elevation-2 rearp ${powered ? "" : "off"}">
			<div class="u-head">
				<span class="name">${nodeName.replace("node-", "node ")}</span><span class="subname">rear · node internals · linux 6.8 · containerd 2.0</span>
			</div>
			<div class="hair"></div>
			<div class="hg" style="align-items:stretch;gap:8px;">
				<div class="rblock amb-surface amb-shade-d amb-groove" style="width:210px;">
					<span class="rt">kubelet</span>
					<div class="lcd">sync 10s · pods ${pods.length}/${SLOTS_PER_NODE}<br><span class="dim">probes ${running * 2} · backoff ${crash.length}</span></div>
					<div class="hg" style="gap:6px;">${led(powered ? "g blink" : "")}<span class="lbl">watch</span><div class="jack s amb-mat-shiny amb-surface" id="bk-${nodeName}" style="margin-left:auto;"></div></div>
				</div>
				<div class="rblock amb-surface amb-shade-d amb-groove" style="width:220px;">
					<span class="rt">containerd · image cache</span>
					<div class="lcd">${imgLines}${crashLine}</div>
					<div class="hg" style="gap:6px;"><span class="lbl">shims ${pods.length}</span>${led(crash.length > 0 ? "r blink" : powered && pods.length > 0 ? "g" : "")}</div>
				</div>
				<div class="rblock amb-surface amb-shade-d amb-groove" style="flex:1;">
					<span class="rt">cni · pod network</span>
					<div class="lcd">${esc(cidr)}</div>
					<div class="hg" style="gap:8px;">${veths}</div>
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
	<div class="rblock storage amb-surface amb-shade-d amb-groove" style="flex:1;">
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

// ============================================================ side elevation
//
// The rack with its side cheek unbolted. This is the only view that has a depth
// axis, so it is the one that can show mechanism — the parts that live *behind*
// a front panel and *inside* a rear panel, which neither the front nor the back
// can ever show. Front panel at the left, rear panel at the right, the rack's
// vertical looms dressed down the rear post beyond that.
//
// Service-manual conventions, held throughout: metal the section plane cuts is
// hatched; detail beyond the plane is dashed; the node section is taken at A–A,
// marked on the front panel at the same slot.
//
// One orientation note that keeps the audio honest: every transport in the
// machine is a vertical-deck-plate design (studio open-reel layout), so reels,
// flywheels and pinch rollers are discs whose axes point at the operator. Seen
// from the side they are edge-on — hence the thin uprights, not circles.

const MW = 1330; // mechanism viewBox width = rack depth. front panel ~x22, rear ~x1308

function ml(x: number, y: number, s: string, anchor: "start" | "middle" | "end" = "middle"): string {
	return `<text class="ml" x="${x}" y="${y}" text-anchor="${anchor}">${esc(s)}</text>`;
}

function mv(x: number, y: number, s: string, anchor: "start" | "middle" | "end" = "middle"): string {
	return `<text class="mv" x="${x}" y="${y}" text-anchor="${anchor}">${esc(s)}</text>`;
}

function ldr(x1: number, y1: number, x2: number, y2: number): string {
	return `<path class="mldr" d="M${x1} ${y1} L${x2} ${y2}"/>`;
}

/** A tap point on the rear panel, overlaid on the drawing so cables can find it. */
function tapAt(id: string, x: number, y: number, h: number): string {
	return `<i class="stap" id="${esc(id)}" style="left:${((x / MW) * 100).toFixed(3)}%;top:${((y / h) * 100).toFixed(3)}%"></i>`;
}

/** Chassis in section: cut top cover, floor, front and rear panels, rack ear. */
function frame(h: number, mouth?: [number, number]): string {
	const x0 = 22;
	const x1 = MW - 22;
	const t = 9;
	const top = 8;
	const bot = h - 8;
	const vents = Array.from({ length: 22 }, (_, i) => {
		const x = 300 + i * 44;
		return x + 24 < x1 ? `<line class="vent" x1="${x}" y1="11" x2="${x + 24}" y2="11"/>` : "";
	}).join("");
	const front = mouth
		? `<rect class="cut" x="${x0}" y="${top}" width="${t}" height="${mouth[0] - top}"/>
		   <rect class="cut" x="${x0}" y="${mouth[1]}" width="${t}" height="${bot - mouth[1]}"/>`
		: `<rect class="cut" x="${x0}" y="${top}" width="${t}" height="${bot - top}"/>`;
	return `
	<g class="frm">
		<rect class="shell" x="${x0}" y="${top}" width="${x1 - x0}" height="${bot - top}"/>
		<rect class="cut" x="${x0}" y="${top}" width="${x1 - x0}" height="6"/>
		<rect class="cut" x="${x0}" y="${bot - 6}" width="${x1 - x0}" height="6"/>
		${front}
		<rect class="cut" x="${x1 - t}" y="${top}" width="${t}" height="${bot - top}"/>
		${vents}
		<path class="ear" d="M${x0} ${top + 6} h-15 v${bot - top - 12} h15"/>
		<circle class="bolt" cx="${x0 - 7}" cy="${top + 17}" r="3.2"/>
		<circle class="bolt" cx="${x0 - 7}" cy="${bot - 17}" r="3.2"/>
	</g>`;
}

function sunit(name: string, caption: string, h: number, body: string, opts: { dead?: boolean; run?: boolean } = {}): string {
	const cls = ["mech", opts.run ? "run" : "", opts.dead ? "dead" : ""].filter(Boolean).join(" ");
	return `
	<div class="sunit">
		<div class="shead"><span class="sname">${esc(name)}</span><span class="scap">${caption}</span></div>
		<div class="smech" style="--mh:${h}">
			<svg class="${cls}" viewBox="0 0 ${MW} ${h}" preserveAspectRatio="xMidYMid meet" aria-hidden="true">
				${frame(h, name.startsWith("node") ? [62, 166] : undefined)}
				${body}
			</svg>
		</div>
	</div>`;
}

// ---------------------------------------------------------------- control plane

function sideControlPlane(): string {
	const h = 200;
	const desired = [...sim.deployments.values()].reduce((n, d) => n + (d.spec?.replicas ?? 0), 0);
	const observed = [...sim.pods.values()].filter((p) => sim.podUiState(p) === "ready").length;
	const err = desired - observed;
	const needle = 270 + Math.max(-55, Math.min(55, err * 16));
	const nx = 760 + 42 * Math.cos((needle * Math.PI) / 180);
	const ny = 116 + 42 * Math.sin((needle * Math.PI) / 180);
	const watchers = 3 + sim.nodes.size;

	// etcd: an endless tape loop. One record head (every write goes through the
	// apiserver), several play heads reading the same tape a little way behind —
	// which is exactly what a watch is, and why watchers can lag.
	// erase before record, play heads after — the running order of any tape echo,
	// and the running order of etcd: compaction, commit, then the watchers.
	const heads = [
		{ x: 166, k: "ers", cls: "" },
		{ x: 206, k: "rec", cls: "rechead" },
		{ x: 262, k: "sch", cls: "" },
		{ x: 302, k: "ctl", cls: "" },
		{ x: 342, k: "kbl", cls: "" },
	]
		.map(
			(hd) => `
		<rect class="part ${hd.cls}" x="${hd.x - 11}" y="30" width="22" height="20" rx="2"/>
		<rect class="part ${hd.cls}" x="${hd.x - 3}" y="50" width="6" height="5"/>
		${ml(hd.x, 26, hd.k)}`,
		)
		.join("");

	const cards = [
		{ y: 52, n: "kube-apiserver", led: "ok" },
		{ y: 84, n: "etcd", led: "ok" },
		{ y: 116, n: "scheduler", led: sim.schedAuto ? "ok" : "warn" },
		{ y: 148, n: "ctrl-mgr", led: err === 0 ? "ok" : "warn" },
	]
		.map(
			(c) => `
		<rect class="part" x="1010" y="${c.y - 2}" width="262" height="4"/>
		<rect class="part" x="1264" y="${c.y - 11}" width="10" height="22" rx="1"/>
		<rect class="chip" x="1080" y="${c.y - 11}" width="42" height="9" rx="1"/>
		<rect class="chip" x="1150" y="${c.y - 9}" width="22" height="7" rx="1"/>
		<circle class="lamp ${c.led}" cx="1018" cy="${c.y - 9}" r="3.6"/>
		${ml(1000, c.y + 3, c.n, "end")}`,
		)
		.join("");

	const body = `
	<!-- front panel internals: the readout window and its driver board -->
	<rect class="dark" x="31" y="52" width="7" height="52"/>
	<rect class="part" x="38" y="46" width="6" height="64" rx="1"/>
	${ldr(44, 78, 96, 78)}
	${ml(70, 130, "vfd")}

	<!-- etcd: endless loop, one write head, many play heads -->
	<g class="tapeloop">
		<circle class="part" cx="150" cy="84" r="30"/><circle class="hub" cx="150" cy="84" r="8"/>
		<circle class="part" cx="350" cy="84" r="30"/><circle class="hub" cx="350" cy="84" r="8"/>
		<path class="band" d="M150 54 H350 A30 30 0 0 1 350 114 H150 A30 30 0 0 1 150 54 Z"/>
		${heads}
	</g>
	${ml(292, 138, "etcd · endless loop · everyone reads behind the write head")}
	${mv(292, 154, `rev ${sim.etcdRev} · 1 write head · ${watchers} play heads`)}

	<!-- the reconcile servo: a capstan servo nulling desired against observed -->
	<path class="sig" d="M500 60 H600"/>
	<path class="sig" d="M500 108 H600"/>
	${ml(496, 63, `ref · desired ${desired}`, "end")}
	${ml(496, 111, `tach · observed ${observed}`, "end")}
	<path class="part" d="M600 40 L664 84 L600 128 Z"/>
	${mv(622, 89, "−")}
	<path class="sig" d="M664 84 H716"/>
	<path class="scale" d="M716.8 100.3 A46 46 0 0 1 803.2 100.3"/>
	<path class="tick" d="M760 70 v9"/><path class="tick" d="M727 86 l7 6"/><path class="tick" d="M793 86 l-7 6"/>
	<path class="needle ${err === 0 ? "null" : ""}" d="M760 116 L${nx.toFixed(1)} ${ny.toFixed(1)}"/>
	<circle class="hub" cx="760" cy="116" r="4"/>
	${ml(760, 150, `null meter · error ${err > 0 ? "+" : ""}${err}`)}
	<path class="sig" d="M804 116 H830"/>
	<rect class="part" x="830" y="96" width="44" height="40" rx="3"/>
	<rect class="part" x="874" y="110" width="16" height="12"/>
	${ml(852, 88, "correction")}
	${ml(700, 176, "reconcile servo — error drives the correction, and only zero holds still")}

	<!-- backplane card cage -->
	<rect class="part" x="1272" y="30" width="8" height="134"/>
	${cards}
	${ml(1146, 178, "backplane · plug-in cards")}

	${tapAt("tap-api-cp", 1316, 60, h)}
	${tapAt("tap-pdu-cp", 1316, 156, h)}
	<rect class="jackbody" x="1288" y="52" width="14" height="16" rx="2"/>
	<rect class="jackbody" x="1288" y="148" width="14" height="16" rx="2"/>`;

	const caption = `desired ${desired} <span class="dim">·</span> observed ${observed} <span class="${err === 0 ? "dim" : "warn"}">· error ${err > 0 ? "+" : ""}${err}</span>`;
	return sunit("control plane", caption, h, body, { run: !sim.frozen });
}

// ---------------------------------------------------------------- scheduler

function sideScheduler(): string {
	const h = 200;
	const pending = sim.pendingPods();
	const nodeNames = [...sim.nodes.keys()].sort();
	const allowed = nodeNames.filter((n) => !sim.isCordoned(n) && sim.isPowered(n));
	// The wiper rests on the contact the scheduler would pick next: least loaded
	// of the nodes nothing is interlocking.
	let candidate = allowed[0] ?? "";
	for (const n of allowed) {
		if (sim.podsOnNode(n).length < sim.podsOnNode(candidate).length) candidate = n;
	}
	const cx = 470;
	const cy = 112;
	const span = 116;
	const a0 = -148;
	const contacts = nodeNames
		.map((n, i) => {
			const a = a0 + (span * (i + 0.5)) / Math.max(1, nodeNames.length);
			const rad = (a * Math.PI) / 180;
			const px = cx + 56 * Math.cos(rad);
			const py = cy + 56 * Math.sin(rad);
			const lx = cx + 80 * Math.cos(rad);
			const ly = cy + 80 * Math.sin(rad);
			const blocked = sim.isCordoned(n) || !sim.isPowered(n);
			const blade = blocked
				? `<path class="ilock" d="M${(px - 11).toFixed(1)} ${(py - 11).toFixed(1)} l22 22"/>`
				: "";
			return `
			<circle class="contact ${blocked ? "blocked" : ""} ${n === candidate ? "sel" : ""}" cx="${px.toFixed(1)}" cy="${py.toFixed(1)}" r="6"/>
			${blade}
			${ml(lx, ly + 3, n.replace("node-", "n"))}`;
		})
		.join("");
	const selIdx = Math.max(0, nodeNames.indexOf(candidate));
	const aSel = a0 + (span * (selIdx + 0.5)) / Math.max(1, nodeNames.length);
	const wx = cx + 50 * Math.cos((aSel * Math.PI) / 180);
	const wy = cy + 50 * Math.sin((aSel * Math.PI) / 180);

	const queue = pending
		.slice(0, 4)
		.map((_, i) => `<rect class="part" x="${140 + i * 26}" y="78" width="18" height="64" rx="2"/>`)
		.join("");

	const body = `
	<!-- the pending queue, stacked in a chute behind the front panel -->
	<path class="thin" d="M128 62 H256 M128 158 H256 M128 62 V158"/>
	${queue}
	${ml(192, 178, `pending queue · ${pending.length}`)}
	<path class="sig" d="M256 112 H${cx - 58}"/>

	<!-- rotary wafer selector: a predicate is an interlock, not an opinion -->
	<circle class="part" cx="${cx}" cy="${cy}" r="26"/>
	<circle class="hub" cx="${cx}" cy="${cy}" r="7"/>
	<path class="wiper ${sim.schedAuto ? "" : "held"}" d="M${cx} ${cy} L${wx.toFixed(1)} ${wy.toFixed(1)}"/>
	${contacts}
	<rect class="part" x="${cx - 22}" y="${cy + 30}" width="44" height="20" rx="2"/>
	<path class="coil" d="M${cx - 17} ${cy + 36} h34 M${cx - 17} ${cy + 44} h34"/>
	<path class="thin" d="M${cx + 22} ${cy + 40} h24 l-7 -11"/>
	${ml(cx + 4, cy + 68, sim.schedAuto ? "solenoid · auto step" : "pawl lifted · manual")}

	<!-- once the interlocks are settled, the winner is simply the least loaded:
	     a bank of level bars and a comparator, nothing cleverer than that -->
	${nodeNames
		.slice(0, 4)
		.map((n, i) => {
			const y = 44 + i * 20;
			const free = Math.max(0, SLOTS_PER_NODE - sim.podsOnNode(n).length);
			const len = 30 + (free / SLOTS_PER_NODE) * 240;
			const win = n === candidate;
			const blocked = sim.isCordoned(n) || !sim.isPowered(n);
			return `
			${ml(694, y + 3, n.replace("node-", "n"), "end")}
			<rect class="scoretrack" x="706" y="${y - 5}" width="270" height="10" rx="2"/>
			<rect class="score ${win ? "win" : ""} ${blocked ? "out" : ""}" x="706" y="${y - 5}" width="${len.toFixed(0)}" height="10" rx="2"/>`;
		})
		.join("")}
	${ml(856, 138, "score · the least loaded reachable contact wins")}

	<!-- the bind, latched out to the node bus -->
	<path class="sig" d="M${cx + 86} ${cy} H1160"/>
	<rect class="part" x="1160" y="${cy - 14}" width="46" height="28" rx="2"/>
	${ml(1080, cy - 12, candidate ? `bind → ${candidate}` : "no allowed node")}
	${ml(1183, cy + 30, "latch")}

	${tapAt("tap-api-sched", 1316, 74, h)}
	${tapAt("tap-pdu-sched", 1316, 156, h)}
	<rect class="jackbody" x="1288" y="66" width="14" height="16" rx="2"/>
	<rect class="jackbody" x="1288" y="148" width="14" height="16" rx="2"/>`;

	const blockedCount = nodeNames.length - allowed.length;
	const interlocked = blockedCount > 0 ? ` <span class="warn">· ${blockedCount} contact${blockedCount > 1 ? "s" : ""} interlocked</span>` : "";
	const caption =
		(pending.length
			? `<span class="warn">${pending.length} pending</span> <span class="dim">· next contact</span> ${esc(candidate || "—")}`
			: `<span class="dim">queue empty · resting on</span> ${esc(candidate || "—")}`) + interlocked;
	return sunit("scheduler", caption, h, body, { run: !sim.frozen && sim.schedAuto });
}

// ---------------------------------------------------------------- services

function sideServices(): string {
	const h = 195;
	const webEps = sim.services.has("web-svc") ? sim.endpointsOf("web-svc") : [];
	const apiEps = sim.services.has("api-svc") ? sim.endpointsOf("api-svc") : [];
	const ch = webEps[0];
	const energised = !!ch?.ready;
	const buses = [
		{ x: 540, n: "web-svc :80", taps: webEps.filter((e) => e.ready).length, live: sim.services.has("web-svc") },
		{ x: 668, n: "api-svc :8080", taps: apiEps.filter((e) => e.ready).length, live: sim.services.has("api-svc") },
		{ x: 796, n: "spare", taps: 0, live: false },
		{ x: 908, n: "spare", taps: 0, live: false },
	]
		.map(
			(b) => `
		<circle class="busbar ${b.live ? "live" : ""}" cx="${b.x}" cy="140" r="10"/>
		<circle class="hub" cx="${b.x}" cy="140" r="3.5"/>
		${ml(b.x, 168, b.n)}
		${b.live ? mv(b.x, 122, `${b.taps}`) : ""}`,
		)
		.join("");

	const body = `
	<!-- one channel, cut at ch 1: a vertical card plugged into the summing motherboard -->
	<rect class="part" x="196" y="44" width="5" height="100"/>
	<rect class="chip" x="201" y="58" width="28" height="10" rx="1"/>
	<rect class="chip" x="201" y="78" width="20" height="8" rx="1"/>
	<rect class="chip" x="201" y="96" width="24" height="8" rx="1"/>
	<circle class="lamp ${energised ? "ok" : ""}" cx="198.5" cy="50" r="4"/>
	<path class="sig" d="M44 86 H196"/>
	<rect class="jackbody" x="31" y="78" width="16" height="16" rx="2"/>
	${ml(122, 74, "front jack · ch 1")}
	<rect class="part" x="150" y="144" width="1010" height="6"/>
	${ml(180, 174, "channel card · one endpoint")}

	<!-- kube-proxy's rule is a relay: the tap is made or it isn't -->
	<rect class="part" x="322" y="62" width="36" height="46" rx="2"/>
	<path class="coil" d="M326 70 h28 M326 79 h28 M326 88 h28 M326 97 h28"/>
	<circle class="hub" cx="362" cy="66" r="4"/>
	<path class="armature ${energised ? "closed" : ""}" d="M362 66 L424 ${energised ? "108" : "74"}"/>
	<circle class="contact ${energised ? "sel" : ""}" cx="424" cy="112" r="5.5"/>
	<path class="sig" d="M424 112 V144"/>
	${ml(400, 174, energised ? "relay energised" : "relay open")}
	${ml(376, 44, "kube-proxy programs this")}

	<!-- distribution bars, end-on: they run across the width behind every channel.
	     note the direction — a service feeds out to its endpoints, so these are
	     distribution bars, not a summing bus. one request reaches one channel. -->
	${buses}
	${ml(766, 34, "distribution bus · one bar per service · one request reaches one endpoint")}
	${ldr(600, 40, 540, 126)}
	${ldr(680, 40, 668, 126)}

	<!-- conntrack: a mechanical counter drum on the flow axis -->
	<circle class="part" cx="1030" cy="88" r="30"/>
	<circle class="hub" cx="1030" cy="88" r="6"/>
	<rect class="dark" x="1066" y="78" width="76" height="20" rx="2"/>
	${mv(1104, 92, String(sim.stats.ok + sim.stats.err).padStart(6, "0"))}
	${ml(1080, 128, "conntrack")}

	${tapAt("tap-api-svc", 1316, 64, h)}
	${tapAt("tap-pdu-svc", 1316, 150, h)}
	<rect class="jackbody" x="1288" y="56" width="14" height="16" rx="2"/>
	<rect class="jackbody" x="1288" y="142" width="14" height="16" rx="2"/>`;

	const caption = ch
		? `section through ch 1 <span class="dim">·</span> ${esc(short(ch.podName))} <span class="${energised ? "dim" : "warn"}">· tap ${energised ? "made" : "open"}</span>`
		: `<span class="dim">no endpoints · every tap open</span>`;
	return sunit("services", caption, h, body, { run: !sim.frozen && sim.rps > 0 });
}

// ---------------------------------------------------------------- traffic gen

function sideTraffic(): string {
	const h = 150;
	const amp = 6 + Math.min(22, sim.rps * 1.4);
	const cycles = Math.max(1, Math.min(9, Math.round(1 + sim.rps / 2.4)));
	const step = 200 / cycles;
	let wave = `M300 62`;
	for (let i = 0; i < cycles; i++) {
		wave += ` q ${step / 4} ${-amp} ${step / 2} 0 q ${step / 4} ${amp} ${step / 2} 0`;
	}
	const body = `
	<!-- the level pot: knob outside, body inside — the shaft is the whole point -->
	<rect class="knobp" x="2" y="44" width="18" height="38" rx="4"/>
	<rect class="part" x="20" y="58" width="34" height="10"/>
	<rect class="part" x="54" y="38" width="30" height="50" rx="3"/>
	${ml(216, 124, "level pot · knob outside, body inside")}
	${ldr(140, 118, 72, 92)}
	<path class="sig" d="M84 63 H180"/>

	<!-- oscillator can and its output -->
	<rect class="part" x="180" y="36" width="66" height="54" rx="8"/>
	<path class="coil" d="M188 46 h50 M188 56 h50 M188 66 h50"/>
	${ml(213, 30, "oscillator")}
	<path class="sig" d="M246 63 H300"/>
	<path class="wave" d="${wave}"/>
	${ml(400, 100, `req/s ${sim.rps}`)}
	<path class="sig" d="M500 62 H660"/>

	<!-- output transformer in section: E-I core, two windings -->
	<rect class="cut" x="660" y="30" width="14" height="66"/>
	<rect class="cut" x="726" y="30" width="14" height="66"/>
	<rect class="cut" x="660" y="30" width="80" height="12"/>
	<rect class="cut" x="660" y="84" width="80" height="12"/>
	<path class="coil" d="M680 46 h40 M680 54 h40 M680 62 h40 M680 70 h40 M680 78 h40"/>
	${ml(700, 112, "output transformer")}
	<path class="sig" d="M740 63 H1288"/>
	${ml(1010, 44, "external client — it is not part of the cluster, it only knocks on a nodeport")}

	${tapAt("tap-pdu-traf", 1316, 100, h)}
	<rect class="jackbody" x="1288" y="55" width="16" height="16" rx="2"/>
	<rect class="jackbody" x="1288" y="92" width="16" height="16" rx="2"/>`;

	const caption = `2xx ${sim.stats.ok} <span class="${sim.stats.err > 0 ? "warn" : "dim"}">· err ${sim.stats.err}</span> <span class="dim">·</span> ${sim.avgLatency().toFixed(0)}ms`;
	return sunit("traffic gen", caption, h, body, { run: !sim.frozen && sim.rps > 0 });
}

// ---------------------------------------------------------------- node

function sideNode(nodeName: string): string {
	const h = 236;
	const powered = sim.isPowered(nodeName);
	const entries = slotEntries(nodeName);
	const cut = sectionSlotIndex(nodeName);
	const entry = entries[cut];
	const pod = entry?.kind === "pod" ? sim.pods.get(entry.ref) : undefined;
	const st = pod ? sim.podUiState(pod) : undefined;
	const image = pod?.spec?.containers?.[0]?.image ?? (entry?.kind === "cache" ? entry.ref : "");
	const loaded = !!entry;
	const running = st === "ready";
	const crash = st === "crashloop";
	const pods = sim.podsOnNode(nodeName);
	const readyCount = pods.filter((p) => sim.podUiState(p) === "ready").length;
	const cached = sim.cachedImages(nodeName);
	const server = sim.cluster.servers.find((s) => s.name === nodeName);
	const cidr = server?.podCIDR ?? "10.244.0.0/24";

	const cassette = loaded
		? `
		<rect class="cut" x="46" y="66" width="30" height="96" rx="3"/>
		<rect class="dark" x="52" y="80" width="18" height="68"/>
		<rect class="tapepack" x="54" y="84" width="14" height="28"/>
		<rect class="tapepack" x="54" y="116" width="14" height="28"/>`
		: `<path class="ghost" d="M46 66 h30 v96 h-30 z"/>${ml(61, 118, "—")}`;

	const spares = cached
		.slice(0, 5)
		.map(
			(im, i) =>
				`<g><title>${esc(im)}</title><rect class="cut" x="${1012 + i * 36}" y="96" width="20" height="70" rx="2"/></g>`,
		)
		.join("");

	const body = `
	<!-- the section plane, cut through the front panel at slot A–A -->
	${ml(61, 182, "cassette")}
	${cassette}

	<!-- head block and pinch roller ride in front of the deck plate -->
	<rect class="part ${pod ? "" : "retracted"}" x="${pod ? 86 : 96}" y="98" width="36" height="38" rx="2"/>
	<path class="thin" d="M86 106 H76 M86 128 H76"/>
	<rect class="part ${running ? "engaged" : ""} ${crash ? "chatter" : ""}" x="${running ? 128 : 134}" y="82" width="14" height="30" rx="7"/>
	${ml(120, 202, "head block · pinch roller")}

	<!-- deck plate, cut. everything behind it is node hardware and never travels -->
	<rect class="cut" x="156" y="38" width="10" height="176"/>
	<rect class="part" x="152" y="106" width="18" height="20" rx="2"/>
	<path class="thin" d="M76 84 H156 M76 150 H156"/>
	${ml(161, 32, "deck plate")}

	<!-- capstan, flywheel, belt, motor: the kubelet's sync loop, turning -->
	<rect class="part" x="124" y="110" width="216" height="10" rx="2"/>
	<rect class="part flywheel" x="334" y="70" width="16" height="100" rx="3"/>
	<rect class="hub" x="336" y="108" width="12" height="20"/>
	<path class="band" d="M350 74 L452 100"/>
	<path class="band" d="M350 166 L452 136"/>
	<rect class="part" x="452" y="96" width="14" height="44" rx="3"/>
	<rect class="part" x="466" y="102" width="58" height="32" rx="4"/>
	${ml(330, 196, "capstan flywheel · belt · motor")}

	<!-- the tach: the node's own status, sent up the loom, is the only way the
	     control plane learns anything about it -->
	<rect class="part" x="332" y="50" width="22" height="14" rx="2"/>
	<path class="sig" d="M354 57 H1284"/>
	${ml(700, 44, "tach → status up the loom")}

	<!-- kubelet board on standoffs at the chassis floor -->
	<rect class="part" x="560" y="184" width="400" height="5"/>
	<rect class="part" x="578" y="189" width="6" height="10"/>
	<rect class="part" x="756" y="189" width="6" height="10"/>
	<rect class="part" x="948" y="189" width="6" height="10"/>
	<rect class="chip" x="612" y="168" width="56" height="16" rx="1"/>
	<rect class="chip" x="700" y="174" width="30" height="10" rx="1"/>
	<rect class="chip" x="752" y="174" width="30" height="10" rx="1"/>
	<rect class="chip" x="880" y="172" width="40" height="12" rx="1"/>
	<circle class="lamp ${powered ? "ok" : ""}" cx="572" cy="176" r="4.5"/>
	${ml(760, 214, `kubelet board · sync 10s · ${pods.length}/${SLOTS_PER_NODE} pods · ${cidr}`)}

	<!-- the probe sidechain: the kubelet meters its own container and trips a
	     relay when the level fails, which is what a restart actually is -->
	<path class="sig" d="M612 166 V116 H660"/>
	<rect class="part" x="672" y="98" width="12" height="30"/>
	<rect class="part" x="716" y="98" width="12" height="30"/>
	<rect class="chip" x="688" y="100" width="24" height="26" rx="1"/>
	<path class="scale" d="M660.3 100.4 A44 44 0 0 1 739.7 100.4"/>
	<path class="needle ${crash ? "" : "null"}" d="M700 128 L${(700 + 40 * Math.cos((((crash ? -145 : running ? -42 : -95) * Math.PI) / 180))).toFixed(1)} ${(128 + 40 * Math.sin((((crash ? -145 : running ? -42 : -95) * Math.PI) / 180))).toFixed(1)}"/>
	<circle class="hub" cx="700" cy="128" r="4"/>
	${ml(700, 156, "liveness probe · detector")}
	<path class="sig" d="M744 116 H812"/>
	<rect class="part" x="812" y="96" width="34" height="42" rx="2"/>
	<path class="coil" d="M816 104 h26 M816 112 h26 M816 120 h26 M816 128 h26"/>
	<circle class="hub" cx="850" cy="100" r="3.5"/>
	<path class="armature ${crash ? "closed" : ""}" d="M850 100 L892 ${crash ? "132" : "106"}"/>
	<circle class="contact ${crash ? "sel" : ""}" cx="892" cy="136" r="5"/>
	<path class="sig" d="M892 136 V168"/>
	${ml(866, 84, crash ? "restart relay tripped" : "restart relay")}

	<!-- containerd's image cache: spare copies filed on a shelf, spines out -->
	<rect class="part" x="1000" y="166" width="196" height="6"/>
	${spares}
	${cached.length === 0 ? `<path class="ghost" d="M1012 96 h20 v70 h-20 z"/>` : ""}
	${ml(1098, 192, `containerd cache · ${cached.length} seated`)}

	<!-- airflow, front to rear, and the fan in section -->
	<path class="air" d="M600 30 H1210"/>
	<path class="thin" d="M1210 30 l-11 -4 M1210 30 l-11 4"/>
	${ml(1150, 22, "airflow")}
	<rect class="part" x="1230" y="46" width="46" height="14" rx="2"/>
	<rect class="part" x="1230" y="160" width="46" height="14" rx="2"/>
	<rect class="part" x="1244" y="96" width="18" height="28" rx="3"/>
	<path class="part blade" d="M1230 70 l46 -10 v14 l-46 10 z"/>
	<path class="part blade" d="M1230 150 l46 10 v-14 l-46 -10 z"/>
	${ml(1253, 192, "fan")}

	<!-- rear panel: the veth take-offs and the inlet -->
	<rect class="jackbody" x="1288" y="76" width="14" height="14" rx="2"/>
	<rect class="jackbody" x="1288" y="98" width="14" height="14" rx="2"/>
	<rect class="jackbody" x="1288" y="120" width="14" height="14" rx="2"/>
	<rect class="jackbody" x="1286" y="180" width="16" height="18" rx="2"/>
	${tapAt(`tap-api-${nodeName}`, 1316, 90, h)}
	${tapAt(`tap-pdu-${nodeName}`, 1316, 190, h)}`;

	const state = !powered
		? `<span class="warn">powered off · transport stopped</span>`
		: loaded
			? `${esc(image)} <span class="dim">·</span> ${crash ? `<span class="warn">backoff</span>` : running ? "running" : "threading"}`
			: `<span class="dim">slot empty</span>`;
	const caption = `section a–a · slot ${cut + 1} <span class="dim">·</span> ${state} <span class="dim">· ${readyCount}/${pods.length} ready</span>`;
	return sunit(nodeName.replace("node-", "node "), caption, h, body, {
		run: powered && !sim.frozen,
		dead: !powered,
	});
}

// ---------------------------------------------------------------- storage · infra

function sideStorage(): string {
	const h = 165;
	const bound = sim.deployments.size > 0;
	const body = `
	<rect class="part" x="200" y="42" width="520" height="76" rx="4"/>
	<rect class="dark" x="212" y="52" width="496" height="56"/>
	<rect class="platterp ${bound ? "io" : ""}" x="270" y="76" width="330" height="6" rx="3"/>
	<rect class="part" x="424" y="60" width="22" height="38" rx="2"/>
	<path class="arm ${bound ? "seek" : ""}" d="M690 92 L600 79"/>
	<circle class="hub" cx="690" cy="92" r="9"/>
	${ml(435, 134, "spindle · platter edge-on · head arm · voice coil")}
	<path class="ghost" d="M200 42 h520 v76 h-520 z" transform="translate(24,-14)"/>
	${ml(880, 60, "second bay beyond the section plane")}
	${ldr(866, 56, 760, 40)}
	<path class="sig" d="M720 80 H1288"/>
	${ml(1000, 108, "csi · hostpath.sim — a volume outlives the pod that mounts it")}
	${tapAt("tap-api-stor", 1316, 64, h)}
	${tapAt("tap-pdu-stor", 1316, 116, h)}
	<rect class="jackbody" x="1288" y="56" width="14" height="16" rx="2"/>
	<rect class="jackbody" x="1288" y="108" width="14" height="16" rx="2"/>`;
	const caption = bound
		? `pv-web-logs <span class="dim">bound</span> · pv-api-cache <span class="dim">bound</span>`
		: `<span class="dim">both bays available</span>`;
	return sunit("storage", caption, h, body, { run: !sim.frozen && sim.rps > 0 });
}

function sideInfra(): string {
	const h = 178;
	const on = !sim.frozen;
	const winding = (cx: number) =>
		Array.from({ length: 7 }, (_, i) => `<circle class="coilturn" cx="${cx}" cy="${52 + i * 12}" r="4.4"/>`).join("");
	const body = `
	<!-- the front rocker is only an actuator: the switch itself is on the board -->
	<rect class="knobp" x="2" y="60" width="18" height="30" rx="3"/>
	<rect class="part" x="20" y="70" width="120" height="9"/>
	<rect class="part" x="140" y="54" width="40" height="42" rx="3"/>
	<circle class="lamp ${on ? "ok" : ""}" cx="160" cy="112" r="5"/>
	${ml(160, 134, on ? "mains closed" : "mains open")}
	${ml(78, 96, "actuator rod")}

	<!-- toroid in section: the core is cut twice, the winding passes through -->
	<rect class="cut" x="386" y="40" width="26" height="84" rx="3"/>
	<rect class="cut" x="472" y="40" width="26" height="84" rx="3"/>
	${winding(399)}${winding(485)}
	${ml(442, 144, "transformer · the cloud provider's supply")}
	<path class="sig" d="M498 82 H560"/>

	<!-- rectifier and reservoir caps -->
	<rect class="part" x="560" y="66" width="40" height="32" rx="2"/>
	${ml(580, 118, "rect")}
	<rect class="part" x="640" y="40" width="34" height="84" rx="6"/>
	<rect class="part" x="690" y="40" width="34" height="84" rx="6"/>
	<path class="thin" d="M640 56 h34 M690 56 h34"/>
	${ml(682, 144, "reservoir")}

	<!-- dc rails leaving to the vertical pdu -->
	<path class="rail ${on ? "hot" : ""}" d="M724 66 H1288"/>
	<path class="rail ${on ? "hot" : ""}" d="M724 98 H1288"/>
	${ml(1010, 56, "dc rails → pdu · the rack is only as up as its mains")}
	<rect class="jackbody" x="1286" y="58" width="16" height="16" rx="2"/>
	<rect class="jackbody" x="1286" y="90" width="16" height="16" rx="2"/>
	${tapAt("tap-pdu-infra", 1316, 82, h)}`;
	const caption = on ? `mains 100–240v <span class="dim">· rack live</span>` : `<span class="warn">mains open · time frozen</span>`;
	return sunit("infrastructure", caption, h, body, { run: on, dead: !on });
}

function sideNote(): string {
	return `
	<span>view: side · cheek off (section a–a)</span>
	<span>front panel at the left · rear panel at the right · every unit taps the same loom</span>`;
}

// ============================================================ cables

function frontCables(): Cable[] {
	const cables: Cable[] = [];
	const webEps = sim.services.has("web-svc") ? sim.endpointsOf("web-svc") : [];
	const apiEps = sim.services.has("api-svc") ? sim.endpointsOf("api-svc") : [];
	webEps.slice(0, 4).forEach((ep, i) => {
		if (!ep.ready || !ep.podName) return;
		cables.push({ key: `ep:${ep.podName}`, from: `s-in${i + 1}`, to: `pj-${ep.podName}`, color: CABLE_WEB, width: 2.4 });
	});
	apiEps.slice(0, 3).forEach((ep, i) => {
		if (!ep.ready || !ep.podName) return;
		cables.push({ key: `ep:${ep.podName}`, from: `s-in${i + 5}`, to: `pj-${ep.podName}`, color: CABLE_API, width: 2.4 });
	});
	if (sim.services.has("web-svc")) {
		cables.push({ key: "traffic", from: "t-out", to: "s-master", color: CABLE_WEB, width: 2.8 });
	}
	return cables;
}

function backCables(): Cable[] {
	const cables: Cable[] = [];
	const nodeNames = [...sim.nodes.keys()].sort();
	nodeNames.forEach((n, i) => {
		if (sim.isPowered(n)) {
			cables.push({ key: `watch:${n}`, from: `bk-${n}`, to: `bw-${i + 1}`, color: CABLE_CTRL, width: 1.8 });
		}
		cables.push({ key: `pwr:${n}`, from: `bp-${n}`, to: `bo-${i + 1}`, color: CABLE_PWR, width: 3.2 });
	});
	cables.push({ key: "watch:proxy", from: "b-svc-api", to: "bw-4", color: CABLE_CTRL, width: 1.8 });
	cables.push({ key: "etcd", from: "b-etcd", to: "b-etcd-in", color: CABLE_CTRL, width: 1.8 });
	cables.push({ key: "pwr:cp", from: "bp-cp", to: "bo-4", color: CABLE_PWR, width: 3.2 });
	return cables;
}

/**
 * Flying leads from each unit's rear panel into the two vertical runs dressed
 * down the rear post. Signal on the api loom, mains on the pdu — the same two
 * runs you would find down the back of any wired rack.
 */
function sideCables(): Cable[] {
	const cables: Cable[] = [];
	const lead = (key: string, from: string, loom: "api" | "pdu") =>
		cables.push({
			key,
			from,
			to: loom === "api" ? "loom-api" : "loom-pdu",
			color: loom === "api" ? CABLE_CTRL : CABLE_PWR,
			width: loom === "api" ? 1.8 : 3.2,
			shape: "loom",
		});
	lead("s-api:cp", "tap-api-cp", "api");
	lead("s-pdu:cp", "tap-pdu-cp", "pdu");
	lead("s-api:sched", "tap-api-sched", "api");
	lead("s-pdu:sched", "tap-pdu-sched", "pdu");
	lead("s-api:svc", "tap-api-svc", "api");
	lead("s-pdu:svc", "tap-pdu-svc", "pdu");
	lead("s-pdu:traf", "tap-pdu-traf", "pdu");
	for (const n of sim.nodes.keys()) {
		if (sim.isPowered(n)) lead(`s-api:${n}`, `tap-api-${n}`, "api");
		lead(`s-pdu:${n}`, `tap-pdu-${n}`, "pdu");
	}
	lead("s-api:stor", "tap-api-stor", "api");
	lead("s-pdu:stor", "tap-pdu-stor", "pdu");
	lead("s-pdu:infra", "tap-pdu-infra", "pdu");
	return cables;
}

function drawCables(): void {
	pathByKey.clear();
	const svg = $(CABLE_ID[view]) as unknown as SVGSVGElement;
	const face = $(FACE_ID[view]);
	const cables = view === "front" ? frontCables() : view === "back" ? backCables() : sideCables();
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
		if (cable.shape === "loom") {
			// a lead leaves the rear panel, sags, and is dressed into the vertical
			// run at its own height — the run is a line, not a point.
			const x2 = rb.left - faceRect.left + rb.width / 2;
			const d = `M${x1} ${y1} C ${x1 + 44} ${y1 + 11}, ${x2 - 32} ${y1 + 7}, ${x2} ${y1}`;
			geo.push({ cable, d, x1, y1, x2, y2: y1 });
			continue;
		}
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
	if (info.internal) {
		// One pod calling another. The channel it lands on lights, but the lead
		// from the traffic generator stays dark: nothing came in through it.
		if (view === "front" && info.podName) {
			spawnPulse(`ep:${info.podName}`, false, 0);
			spawnPulse(`ep:${info.podName}`, true, 260, info.ok ? "#ffffff" : "#ffb3a0");
		}
		return;
	}
	if (info.podName) lastHitPod = info.podName;
	if (view === "front") {
		// request: traffic → services, then services → pod; response comes back
		spawnPulse("traffic", false, 0);
		if (info.podName) {
			spawnPulse(`ep:${info.podName}`, false, 240);
			spawnPulse(`ep:${info.podName}`, true, 500, info.ok ? "#ffffff" : "#ffb3a0");
		}
		spawnPulse("traffic", true, 740, info.ok ? "#ffffff" : "#ffb3a0");
	} else if (view === "side") {
		// from the side the request is only visible where it joins the loom:
		// out of services, into the node holding the pod, and back.
		spawnPulse("s-api:svc", false, 0);
		const node = info.podName ? sim.pods.get(info.podName)?.spec?.nodeName : undefined;
		if (node) {
			spawnPulse(`s-api:${node}`, true, 200);
			spawnPulse(`s-api:${node}`, false, 460, info.ok ? "#ffffff" : "#ffb3a0");
		}
		spawnPulse("s-api:svc", true, 660, info.ok ? "#ffffff" : "#ffb3a0");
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
		$("topshelf").innerHTML = topScenarios() + `<div class="toprow">${topRegistry()}${topConsole()}</div>`;
		$("units-front").innerHTML =
			unitControlPlane() + unitScheduler() + unitServices() + unitTraffic() +
			nodeNames.map((n, i) => unitNode(n, i)).join("");
	} else if (view === "back") {
		$("units-back").innerHTML =
			backControlPlane() + backServices() + backTraffic() +
			nodeNames.map((n, i) => backNode(n, i)).join("") +
			backStorage() + backInfra();
	} else {
		$("sidenote").innerHTML = sideNote();
		$("units-side").innerHTML =
			sideControlPlane() + sideScheduler() + sideServices() + sideTraffic() +
			nodeNames.map((n) => sideNode(n)).join("") +
			sideStorage() + sideInfra();
	}
	$("face-front").classList.toggle("frozen", sim.frozen && view === "front");
	$("face-back").classList.toggle("frozen", sim.frozen && view === "back");
	// the side view needs no "time frozen" scrim: the mains switch is in shot,
	// and an open mains is the reason the whole rack has gone still.
	$("face-side").classList.toggle("mainsoff", sim.frozen);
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

// ============================================================ scenarios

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
	if (scenarioCancelSleep) {
		scenarioCancelSleep();
		scenarioCancelSleep = null;
	}
	const interrupted = scenarios.find((s) => s.id === scenarioRunning);
	scenarioRunning = null;
	scenarioStepLabel = "";
	scheduleRender();
	// an interruption shouldn't leave its half-finished effects (a cordoned node,
	// a scaled-up deployment) as hidden state for whatever the user clicks next
	if (interrupted?.restore) {
		try {
			void interrupted.restore(sim);
		} catch {
			// nothing to do if the restore itself can't find anything to undo
		}
	}
}

async function runScenario(scenario: Scenario): Promise<void> {
	stopScenario();
	const token = ++scenarioToken;
	scenarioRunning = scenario.id;
	for (const step of scenario.steps) {
		if (token !== scenarioToken) return;
		scenarioStepLabel = step.label;
		scheduleRender();
		try {
			await step.run(sim);
		} catch {
			// a scenario step reaching into sim state that's already moved on is fine to skip
		}
		if (token !== scenarioToken) return;
		await scenarioSleep(step.holdMs);
		if (token !== scenarioToken) return;
	}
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
		case "img-toggle": void sim.setWebImage(sim.nextWebImage()); break;
		case "selnode": selNode = a; scheduleRender(); break;
		case "cordon-sel": if (selNode) void sim.setCordon(selNode, !sim.isCordoned(selNode)); break;
		case "drain-sel": if (selNode) void sim.drainNode(selNode); break;
		case "kill": void sim.killPod(a); break;
		case "restart": void sim.killPod(a); break;
		case "eject": sim.ejectImage(a, b); break;
		case "bind": if (a && b) void sim.bindPod(a, b); break;
		case "schedmode": sim.setSchedAuto(!sim.schedAuto); break;
		case "cordon": void sim.setCordon(a, !sim.isCordoned(a)); break;
		case "drain": void sim.drainNode(a); break;
		case "power": void sim.setNodePower(a, !sim.isPowered(a)); break;
		case "burst": sim.burst(); break;
		case "scenario": {
			const scenario = scenarios.find((s) => s.id === a);
			if (scenario) void runScenario(scenario);
			break;
		}
		case "scenario-stop": stopScenario(); break;
		case "close-about": closeAbout(); break;
	}
}

/** Closes the "about kubernetes3d" modal and its shared backdrop. */
function closeAbout(): void {
	$("aboutModal").hidden = true;
	$("modalBackdrop").hidden = true;
	$("aboutbtn").setAttribute("aria-expanded", "false");
}

function flip(): void {
	view = VIEW_NEXT[view];
	for (const v of ["front", "back", "side"] as const) {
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

function setListenLabel(): void {
	const btn = $("listenbtn");
	btn.classList.toggle("on", isListening());
	$("listenlabel").textContent = isListening() ? "listening" : "listen";
}

export function initUi(simulator: Sim): void {
	sim = simulator;
	sim.onChange(scheduleRender);
	sim.onChange(() => syncAudio(collectAudioPods()));
	sim.onPulse(onPulse);
	$("flipbtn").addEventListener("click", flip);
	$("listenbtn").addEventListener("click", () => {
		void toggleListening().then(() => {
			setListenLabel();
			syncAudio(collectAudioPods());
		});
	});
	$("aboutbtn").addEventListener("click", () => {
		const open = $("aboutModal").hidden;
		$("aboutModal").hidden = !open;
		$("modalBackdrop").hidden = !open;
		$("aboutbtn").setAttribute("aria-expanded", String(open));
	});
	document.addEventListener("click", (e) => {
		const el = (e.target as HTMLElement).closest<HTMLElement>("[data-act]");
		if (el?.dataset.act) handleAction(el.dataset.act);
	});
	document.addEventListener("keydown", (e) => {
		if (e.key === "Escape" && !$("aboutModal").hidden) closeAbout();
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
