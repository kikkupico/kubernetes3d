import type { Sim, PulseInfo, PodUiState } from "./sim";
import { presets } from "./manifests";

interface Cable {
	key: string;
	from: string;
	to: string;
	color: string;
	width: number;
}

type SlotEntry = { kind: "pod"; ref: string } | { kind: "cache"; ref: string };

/** front = interface · back = patchbay · cut = covers off, the mechanisms. */
type View = "front" | "back" | "cut";

const FACE_ID: Record<View, string> = { front: "face-front", back: "face-back", cut: "face-cut" };
const CABLE_ID: Record<View, string> = { front: "cables-f", back: "cables-b", cut: "cables-c" };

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
/** Last needle angle per meter, so a re-render animates from where it was. */
const needleAngles = new Map<string, number>();
/** node a pod is bound to, to notice the moment the scheduler closes a crosspoint. */
const podNodeSeen = new Map<string, string>();
/** Recent bindings, newest first — the crossbar latches its last routes. */
const bindLog: Array<{ pod: string; node: string; image: string; at: number }> = [];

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

/** `.amb-switch`: a Braun slide switch (pill glides in a recessed track). */
function rocker(on: boolean, act: string, labelOn: string, labelOff: string, ariaLabel: string): string {
	const cls = ["amb-switch", "te-rocker", "ambx-switch-sm", on && "amb-switch-on"].filter(Boolean).join(" ");
	return `
	<button class="${cls}" type="button" role="switch" aria-checked="${on}" aria-label="${esc(ariaLabel)}" data-act="${esc(act)}">
		<span class="amb-switch-track amb-groove"><span class="amb-switch-pill ambient amb-fillet amb-surface-convex"></span></span>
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

/** `.amb-knob` reduced to a smooth machined disc with one fine indicator line. */
function knobHtml(opts: KnobOpts): string {
	const rotation = ((opts.value - opts.min) / (opts.max - opts.min || 1)) * 270 - 135;
	const size = opts.size === "mid" ? "mid" : "sml";
	return `
	<div class="amb-knob knob ${size} drag" data-knob="${esc(opts.act)}" role="slider" aria-label="${esc(opts.ariaLabel)}" aria-valuemin="${opts.min}" aria-valuemax="${opts.max}" aria-valuenow="${opts.value}" tabindex="0">
		<span class="amb-knob-body ambient amb-thickness-2 amb-surface"></span>
		<div class="amb-knob-face amb-mat-shiny" style="transform:rotate(${rotation}deg);">
			<span class="amb-knob-indicator-line"></span>
		</div>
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

function slotHtml(nodeName: string, idx: number, entry: SlotEntry | null): string {
	if (entry === null) {
		return `
		<div class="deck empty amb-surface-darker amb-groove">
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
		<div class="deck cachedonly amb-surface-darker amb-groove">
			<div class="dhead"><span class="did">slot ${idx + 1}</span><span class="dstate">cached</span>${counterHtml(0)}</div>
			<div class="dwin">${cassetteHtml(image, false)}</div>
			<div class="dstat">${led("")}<div class="lcd clcd">cached · no pod</div>${miniBar(0)}<div class="jack s amb-mat-shiny amb-surface"></div></div>
			${keysHtml({ running: false, restartArmed: false, ejectAct: `eject|${nodeName}|${image}` })}
		</div>`;
	}
	const pod = sim.pods.get(entry.ref);
	if (!pod) return slotHtml(nodeName, idx, null);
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
	<div class="deck ${deckCls} amb-surface-darker amb-groove">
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

function topRegistry(): string {
	const spine = (image: string) => `
	<div class="spine ${isApiImage(image) ? "api" : ""} amb-surface-darker amb-groove"><span class="cap"></span>${esc(image)}<span class="sz">${imageSize(image)}</span></div>`;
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
							<div class="spine vacant amb-surface-darker amb-groove"><span class="cap"></span>—</div>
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
					<span class="gt">manifests · apply -f reads a card</span>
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
	<div class="strip ${kind} ${cls} amb-surface-darker amb-groove">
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
				<div class="strip amb-surface-darker amb-groove"><span class="ch" style="color:var(--ink-dim);">req in</span><div class="jack amb-mat-shiny amb-surface" id="s-master"></div><span class="lbl">traffic</span></div>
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
	const slots = entries.map((e, i) => slotHtml(nodeName, i, e)).join("");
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
			<div class="lbl" style="text-align:left;margin-top:10px;letter-spacing:.05em;text-transform:none;font-weight:400;">pod slots · the transport is node hardware — only the image travels</div>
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
				<div class="rblock amb-surface-darker amb-groove" style="width:200px;">
					<span class="rt">etcd</span>
					<div class="lcd">term 7 · commit ${sim.etcdRev}<br><span class="dim">fsync 1.8ms · db ${(sim.etcdRev / 80).toFixed(1)}mb</span></div>
					<div class="hg" style="gap:6px;">${led("g blink")}<span class="lbl">raft heartbeat</span><div class="jack s amb-mat-shiny amb-surface" id="b-etcd" style="margin-left:auto;"></div></div>
				</div>
				<div class="rblock amb-surface-darker amb-groove" style="flex:1;">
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
				<span class="name">services</span><span class="subname">rear · kube-proxy rules</span>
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
				<div class="rblock amb-surface-darker amb-groove" style="width:210px;">
					<span class="rt">kubelet</span>
					<div class="lcd">sync 10s · pods ${pods.length}/${SLOTS_PER_NODE}<br><span class="dim">probes ${running * 2} · backoff ${crash.length}</span></div>
					<div class="hg" style="gap:6px;">${led(powered ? "g blink" : "")}<span class="lbl">watch</span><div class="jack s amb-mat-shiny amb-surface" id="bk-${nodeName}" style="margin-left:auto;"></div></div>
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

// ============================================================ cutaway units
//
// Covers off. Two mechanisms get the full treatment, because they are the two
// people never see and therefore always mis-model:
//
//   1. the reconcile loop as a capstan servo — a reference oscillator, a tach
//      pickup on the flywheel, a comparator, a loop filter, a drive amp. A tape
//      machine really is a closed-loop servo: it compares tach pulses against a
//      reference and drives the error to zero, forever, whether or not anything
//      asked it to. So is a controller. Same machine, same failure modes.
//   2. the scheduler as an auto-patch crossbar — hard predicates mechanically
//      lock out a column, priorities rank the survivors on faders, exactly one
//      crosspoint relay closes.
//
// They are wired to each other and back again: drive out → scheduler queue →
// node bind in → tach out → comparator. The control loop is drawn as a loop.

/** Empty threaded bosses at the corners: the cover is off, the screws are out. */
function bosses(): string {
	return `<span class="boss tl"></span><span class="boss tr"></span><span class="boss bl"></span><span class="boss br"></span>`;
}

function segs(on: number, total: number, level: "g" | "a" | "r" = "g"): string {
	return Array.from({ length: total }, (_, i) => seg(i < on, level)).join("");
}

/** Continuous rotation across re-renders: phase the animation off wall-clock. */
function spinPhase(durationMs: number): string {
	return `animation-delay:${-(Date.now() % durationMs)}ms;`;
}

/**
 * A centre-zero moving-coil meter. Left of zero the drive is removing pods,
 * right of zero it is creating them; dead centre is servo lock. The needle
 * animates from wherever it was last render, with a little overshoot — meter
 * ballistics, not a bar graph.
 */
function errMeter(key: string, value: number, max: number): string {
	const clamped = Math.max(-max, Math.min(max, value));
	const angle = (clamped / max) * 46;
	const from = needleAngles.get(key) ?? 0;
	needleAngles.set(key, angle);
	const cx = 68;
	const cy = 66;
	const r = 50;
	const pt = (deg: number, rad: number): [number, number] => {
		const t = (deg * Math.PI) / 180;
		return [cx + rad * Math.sin(t), cy - rad * Math.cos(t)];
	};
	const arcTo = (a: number, b: number, rad: number) => {
		const [x1, y1] = pt(a, rad);
		const [x2, y2] = pt(b, rad);
		return `M${x1.toFixed(1)} ${y1.toFixed(1)} A ${rad} ${rad} 0 0 1 ${x2.toFixed(1)} ${y2.toFixed(1)}`;
	};
	const ticks = [-4, -3, -2, -1, 0, 1, 2, 3, 4]
		.map((i) => {
			const a = (i / 4) * 46;
			const major = i % 2 === 0;
			const [x1, y1] = pt(a, r - (major ? 9 : 5));
			const [x2, y2] = pt(a, r);
			return `<line x1="${x1.toFixed(1)}" y1="${y1.toFixed(1)}" x2="${x2.toFixed(1)}" y2="${y2.toFixed(1)}" stroke-width="${major ? 1.4 : 1}" opacity="${major ? 0.8 : 0.4}"/>`;
		})
		.join("");
	const [nx, ny] = pt(0, r - 7);
	return `
	<svg class="meter" viewBox="0 0 136 82" role="img" aria-label="reconcile error ${clamped}">
		<path class="scale" d="${arcTo(-46, 46, r)}"/>
		<path class="lockband" d="${arcTo(-5.5, 5.5, r)}"/>
		<g class="ticks">${ticks}</g>
		<text class="mlab" x="12" y="72">− del</text>
		<text class="mlab mid" x="68" y="26">0</text>
		<text class="mlab end" x="124" y="72">cre +</text>
		<g class="needle" style="--from:${from.toFixed(2)}deg;transform:rotate(${angle.toFixed(2)}deg);transform-origin:${cx}px ${cy}px;">
			<line x1="${cx}" y1="${cy}" x2="${nx.toFixed(1)}" y2="${ny.toFixed(1)}"/>
		</g>
		<circle class="pivot" cx="${cx}" cy="${cy}" r="4"/>
	</svg>`;
}

/** web before api, matching the console — the rack order should never shuffle. */
const DEP_ORDER = ["web", "api"];
function depNames(): string[] {
	const rank = (n: string) => (DEP_ORDER.indexOf(n) < 0 ? 99 : DEP_ORDER.indexOf(n));
	return [...sim.deployments.keys()].sort((a, b) => rank(a) - rank(b) || a.localeCompare(b));
}

function podsOfApp(app: string) {
	return [...sim.pods.values()].filter((p) => p.metadata?.labels?.["app"] === app);
}

function readyOfAppOnNode(nodeName: string, app: string): number {
	return sim
		.podsOnNode(nodeName)
		.filter((p) => p.metadata?.labels?.["app"] === app && sim.podUiState(p) === "ready").length;
}

function servoState(depName: string) {
	const dep = sim.deployments.get(depName);
	const desired = dep?.spec?.replicas ?? 0;
	const pods = podsOfApp(depName);
	const by = (s: PodUiState) => pods.filter((p) => sim.podUiState(p) === s).length;
	const ready = by("ready");
	const image = dep?.spec?.template?.spec?.containers?.[0]?.image ?? "";
	const stale = pods.filter((p) => (p.spec?.containers?.[0]?.image ?? "") !== image).length;
	const rolling = dep?.spec?.strategy?.rollingUpdate;
	return {
		dep,
		desired,
		pods,
		ready,
		creating: by("creating"),
		crash: by("crashloop"),
		terminating: by("terminating"),
		image,
		stale,
		/** error = reference − actual, the servo convention: + means drive up. */
		error: desired - ready,
		surge: String(rolling?.maxSurge ?? 1),
		unavail: String(rolling?.maxUnavailable ?? 1),
	};
}

/**
 * One tach input per node, not one summed input: each kubelet reports its own
 * pods, and separate jacks keep the return cables fanned out instead of stacked.
 */
function tachInlets(depName: string): string {
	const feeding = [...sim.nodes.keys()].sort().filter((n) => readyOfAppOnNode(n, depName) > 0);
	if (feeding.length === 0) return `<span class="lbl" style="text-align:left;">tach in · no pulses</span>`;
	return feeding
		.map(
			(n) => `
		<div class="cl" style="gap:5px;">
			<div class="jack s amb-mat-shiny amb-surface" id="svo-tach-${esc(depName)}-${esc(n)}"></div>
			<span class="lbl">${esc(n.replace("node-", "n"))}</span>
		</div>`,
		)
		.join("");
}

function cutServo(depName: string): string {
	const s = servoState(depName);
	const api = isApiImage(s.image) || depName === "api";
	const locked = s.error === 0 && s.stale === 0 && s.terminating === 0 && s.desired > 0;
	const hunting = !locked;
	const spinning = s.ready > 0 && !sim.frozen;
	const driveLevel = Math.min(6, Math.abs(s.error) * 2 + (s.stale > 0 ? 2 : 0));
	const driveDir = s.error > 0 ? "+ create" : s.error < 0 ? "− delete" : "hold";
	const saturated = s.crash > 0 && s.stale > 0;
	const statusLcd = locked
		? `locked <span class="dim">·</span> ${s.ready}/${s.desired} <span class="dim">· ${esc(s.image)}</span>`
		: s.stale > 0
			? `<span class="acc">varispeed</span> <span class="dim">·</span> rolling to ${esc(s.image)} <span class="dim">· ${s.stale} old</span>`
			: `hunting <span class="dim">·</span> ${s.ready}/${s.desired} ready`;
	const rsLine = saturated
		? `<span class="err">drive saturated · rollout blocked</span><br><span class="dim">maxUnavailable ${s.unavail} reached · ${s.crash} in backoff</span>`
		: `replicaset <span class="dim">·</span> ${s.pods.length} pods owned<br><span class="dim">creating ${s.creating} · terminating ${s.terminating} · backoff ${s.crash}</span>`;
	return `
	<div class="unit">
		<div class="panel ambient amb-surface amb-chamfer amb-elevation-1 cutp">
			${bosses()}
			<div class="u-head">
				<div class="u-name">${mdot(locked ? "var(--ok)" : "var(--warn)")}<span class="name">control loop · ${esc(depName)}</span></div>
				<span class="subname">cover off · capstan servo · deployment controller</span>
				<div class="hg" style="margin-left:auto;gap:16px;">
					<div class="cl">${led(locked ? "g" : "a blink")}<span class="lbl">servo lock</span></div>
					<div class="lcd" style="width:300px;">${statusLcd}</div>
				</div>
			</div>
			<div class="hair"></div>
			<div class="mechrow">
				<div class="rblock mech amb-surface-darker amb-groove" style="width:158px;">
					<span class="rt">reference</span>
					<div class="xtal ${api ? "api" : ""}"><i></i><i></i></div>
					<div class="lcd">spec.replicas <span class="acc">${s.desired}</span></div>
					<span class="lbl">what you asked for</span>
				</div>
				<span class="flow" aria-hidden="true"></span>
				<div class="rblock mech amb-surface-darker amb-groove" style="width:206px;">
					<span class="rt">comparator</span>
					${errMeter(`servo:${depName}`, s.error, 4)}
					<div class="lcd">error ${s.error > 0 ? "+" : ""}${s.error} <span class="dim">·</span> ${driveDir}</div>
				</div>
				<span class="flow" aria-hidden="true"></span>
				<div class="rblock mech amb-surface-darker amb-groove" style="width:214px;">
					<span class="rt">loop filter</span>
					<div class="lcd">slew <span class="dim">·</span> −${s.unavail} <span class="dim">unavail</span> +${s.surge} <span class="dim">surge</span></div>
					<div class="hg" style="gap:8px;"><span class="lbl" style="width:44px;text-align:right;">queue</span><div class="hbar">${segs(Math.min(6, s.creating + s.terminating + sim.pendingPodCount()), 6, "a")}</div></div>
					<span class="lbl" style="text-align:left;text-transform:none;letter-spacing:.04em;font-weight:400;">rate-limited workqueue · exponential backoff is the damping</span>
				</div>
				<span class="flow" aria-hidden="true"></span>
				<div class="rblock mech amb-surface-darker amb-groove" style="flex:1;min-width:0;">
					<span class="rt">drive amp · replicaset</span>
					<div class="hg" style="gap:8px;">
						<span class="lbl" style="width:38px;text-align:right;">drive</span>
						<div class="hbar">${segs(driveLevel, 6, saturated ? "r" : "g")}</div>
						<span class="lbl" style="letter-spacing:.06em;">${driveDir}</span>
					</div>
					<div class="lcd">${rsLine}</div>
					<div class="hg" style="gap:7px;">
						<div class="jack amb-mat-shiny amb-surface" id="svo-out-${esc(depName)}"></div>
						<span class="lbl" style="text-transform:none;letter-spacing:.04em;font-weight:400;">drive out → scheduler queue</span>
					</div>
				</div>
				<span class="flow back" aria-hidden="true"></span>
				<div class="rblock mech amb-surface-darker amb-groove" style="width:262px;">
					<span class="rt">capstan · tach</span>
					<div class="hg" style="gap:12px;">
						<div class="fly ${spinning ? "" : "still"} ${hunting ? "hunt" : ""}" style="${spinning ? spinPhase(2600) : ""}"><i></i></div>
						<div class="cl" style="align-items:stretch;gap:8px;flex:1;min-width:0;">
							<div class="lcd">tach <span class="acc">${s.ready}</span> ready</div>
							<div class="hg" style="gap:10px;">
								${tachInlets(depName)}
							</div>
						</div>
					</div>
				</div>
			</div>
			<div class="mechnote">the loop runs every pass whether or not there is error — it reads the tach, never the command that caused the change. <b>that is why killing a pod heals:</b> nothing remembers the kill, the needle simply deflects and the drive corrects it. the same pass handles a scale, a rollout and a node failure, because all three are just error.</div>
		</div>
	</div>`;
}

/** No deployment applied: the servo is there, powered, with nothing to hold to. */
function cutServoIdle(): string {
	return `
	<div class="unit">
		<div class="panel ambient amb-surface amb-chamfer amb-elevation-1 cutp">
			${bosses()}
			<div class="u-head">
				<div class="u-name">${mdot("off")}<span class="name">control loop</span></div>
				<span class="subname">cover off · capstan servo · deployment controller</span>
				<div class="lcd" style="margin-left:auto;width:300px;"><span class="dim">no reference · apply a card on the front</span></div>
			</div>
			<div class="hair"></div>
			<div class="mechrow">
				<div class="rblock mech amb-surface-darker amb-groove" style="width:158px;">
					<span class="rt">reference</span>
					<div class="xtal"><i></i><i></i></div>
					<div class="lcd"><span class="dim">spec.replicas —</span></div>
					<span class="lbl">nothing asked for</span>
				</div>
				<span class="flow" aria-hidden="true"></span>
				<div class="rblock mech amb-surface-darker amb-groove" style="width:206px;">
					<span class="rt">comparator</span>
					${errMeter("servo:idle", 0, 4)}
					<div class="lcd"><span class="dim">error 0 · nothing to hold</span></div>
				</div>
				<div class="rblock mech amb-surface-darker amb-groove" style="flex:1;min-width:0;justify-content:center;">
					<span class="lbl" style="text-align:left;text-transform:none;letter-spacing:.04em;font-weight:400;">the servo is running — it always is. with no reference there is simply nothing for it to hold, so the drive stays at zero.</span>
				</div>
			</div>
		</div>
	</div>`;
}

function nodeFit(nodeName: string, image: string) {
	const powered = sim.isPowered(nodeName);
	const cordoned = sim.isCordoned(nodeName);
	const pods = sim.podsOnNode(nodeName);
	const free = Math.max(0, SLOTS_PER_NODE - pods.length);
	const cached =
		image !== "" &&
		(sim.cachedImages(nodeName).includes(image) ||
			pods.some((p) => (p.spec?.containers?.[0]?.image ?? "") === image));
	if (!powered) return { ok: false, reason: "node not ready", detail: "no power", score: 0, free, cached };
	if (cordoned) return { ok: false, reason: "unschedulable", detail: "cordoned", score: 0, free, cached };
	if (free === 0) return { ok: false, reason: "insufficient slots", detail: "0 free", score: 0, free, cached };
	return {
		ok: true,
		reason: "",
		detail: "",
		score: Math.round((free / SLOTS_PER_NODE) * 70) + (cached ? 30 : 0),
		free,
		cached,
	};
}

function cutScheduler(): string {
	const nodeNames = [...sim.nodes.keys()].sort();
	const deps = depNames();
	const pendingPods = sim.pendingPods();

	type Row = { pod: string; image: string; bound?: string; ageMs?: number };
	const rows: Row[] = pendingPods.slice(0, 4).map((p) => ({
		pod: p.metadata?.name ?? "",
		image: p.spec?.containers?.[0]?.image ?? "",
	}));
	for (const b of bindLog) {
		if (rows.length >= 5) break;
		if (rows.some((r) => r.pod === b.pod)) continue;
		rows.push({ pod: b.pod, image: b.image, bound: b.node, ageMs: Date.now() - b.at });
	}

	// Priorities are ranked for the head of the queue — the pod being placed now.
	const headImage = rows[0]?.image ?? "";
	const fits = new Map(nodeNames.map((n) => [n, nodeFit(n, headImage)]));
	const passed = nodeNames.filter((n) => fits.get(n)!.ok);
	const best = pendingPods.length > 0 ? [...passed].sort((a, b) => fits.get(b)!.score - fits.get(a)!.score)[0] : "";

	const cols = `160px repeat(${nodeNames.length}, minmax(0,1fr))`;
	const headCells = nodeNames
		.map((n) => {
			const f = fits.get(n)!;
			const mark = !f.ok ? `<span class="err">lockout</span>` : n === best ? `<span class="pref">preferred</span>` : "";
			return `<div class="xhead ${f.ok ? "" : "lock"}"><span>${esc(n.replace("node-", "node "))}</span>${mark}</div>`;
		})
		.join("");

	const body = rows
		.map((r) => {
			const latched = r.bound !== undefined;
			const age = latched ? `${Math.max(0, Math.round((r.ageMs ?? 0) / 1000))}s` : "";
			const label = `
			<div class="xlab">
				<span class="pn" title="${esc(r.pod)}">${esc(short(r.pod))}</span>
				<span class="pi">${latched ? `latched ${age}` : "pending · queued"}</span>
			</div>`;
			const cells = nodeNames
				.map((n) => {
					const f = fits.get(n)!;
					if (r.bound === n) {
						return `<div class="xpt closed" title="bound to ${esc(n)}"><i class="contact"></i></div>`;
					}
					if (!f.ok) {
						return `<div class="xpt lock" title="${esc(f.reason)} · ${esc(f.detail)}"><i class="contact"></i></div>`;
					}
					return `<div class="xpt" title="contact open"><i class="contact"></i></div>`;
				})
				.join("");
			return label + cells;
		})
		.join("");

	const foot = nodeNames
		.map((n) => {
			const f = fits.get(n)!;
			return `
		<div class="xfoot">
			<div class="fader ${f.ok ? "" : "dead"}"><i style="bottom:${(((f.ok ? f.score : 0) / 100) * 46).toFixed(0)}px;"></i></div>
			<span class="sc">${f.ok ? f.score : "—"}</span>
			<span class="why">${f.ok ? `${f.free} free${f.cached ? " · cached" : ""}` : esc(f.detail)}</span>
			<div class="jack s amb-mat-shiny amb-surface" id="xb-out-${esc(n)}"></div>
			<span class="lbl">bind</span>
		</div>`;
		})
		.join("");

	const inlets =
		deps.length > 0
			? deps
					.map(
						(d) => `
		<div class="hg" style="gap:7px;">
			<div class="jack s amb-mat-shiny amb-surface" id="xb-in-${esc(d)}"></div>
			<span class="lbl" style="text-transform:none;letter-spacing:.04em;font-weight:400;">${esc(d)} drive in</span>
		</div>`,
					)
					.join("")
			: `<span class="lbl">no controller driving</span>`;

	const head = pendingPods[0];
	const queueLcd = head
		? `head <span class="dim">·</span> ${esc(short(head.metadata?.name ?? ""))}<br><span class="dim">${esc(head.spec?.containers?.[0]?.image ?? "")}</span>`
		: `<span class="dim">head · queue empty</span><br><span class="dim">every contact open</span>`;
	const filterLcd =
		passed.length === 0
			? `<span class="err">filters 0/${nodeNames.length} passed</span>${head ? `<br><span class="err">no crosspoint available · stays Pending</span>` : `<br><span class="dim">nothing to place</span>`}`
			: `filters <span class="acc">${passed.length}</span>/${nodeNames.length} passed<br><span class="dim">${nodeNames.length - passed.length} locked out</span>`;

	const empty = rows.length === 0 ? `<div class="xempty">matrix idle · every contact open · nothing to place</div>` : "";

	return `
	<div class="unit">
		<div class="panel ambient amb-surface amb-chamfer amb-elevation-1 cutp">
			${bosses()}
			<div class="u-head">
				<div class="u-name">${mdot(sim.schedAuto ? "var(--ok)" : "var(--warn)")}<span class="name">scheduler</span></div>
				<span class="subname">cover off · auto-patch crossbar · filter → score → bind</span>
				<div class="hg" style="margin-left:auto;gap:14px;">
					<div class="cl">${led(sim.schedAuto ? "g blink" : "a")}<span class="lbl">${sim.schedAuto ? "auto patch" : "manual"}</span></div>
					<div class="lcd" style="width:230px;">queue ${sim.pendingPodCount()} pending${sim.schedAuto ? "" : ` <span class="err">· patch by hand</span>`}</div>
				</div>
			</div>
			<div class="hair"></div>
			<div class="hg" style="align-items:stretch;gap:8px;">
				<div class="rblock mech amb-surface-darker amb-groove" style="width:236px;">
					<span class="rt">queue · sources</span>
					${inlets}
					<span class="lbl" style="text-align:left;text-transform:none;letter-spacing:.04em;font-weight:400;">a pod arrives with no <b>nodeName</b> — an unrouted source waiting for a crosspoint</span>
					<div class="lcd">${queueLcd}</div>
					<div class="lcd">${filterLcd}</div>
				</div>
				<div class="rblock mech amb-surface-darker amb-groove ${sim.schedAuto ? "" : "man"}" style="flex:1;min-width:0;">
					<span class="rt">crosspoint matrix</span>
					<div class="matrix" style="grid-template-columns:${cols};">
						<div class="xhead corner"><span>pod</span></div>
						${headCells}
						${body}
						<div class="xlab foot"><span class="pn">priority score</span><span class="pi">least-allocated + image locality</span></div>
						${foot}
					</div>
					${empty}
				</div>
			</div>
			<div class="mechnote"><b>filter first:</b> a cordoned or powered-off node has its whole column mechanically locked out — no score can rescue it. then the survivors are ranked on the faders and exactly one crosspoint closes. closing it writes <b>one field</b>: pod.spec.nodeName. nothing has started yet — the kubelet on that node has not even heard.</div>
		</div>
	</div>`;
}

function cutNode(nodeName: string): string {
	const powered = sim.isPowered(nodeName);
	const cordoned = sim.isCordoned(nodeName);
	const pods = sim.podsOnNode(nodeName);
	const ready = pods.filter((p) => sim.podUiState(p) === "ready").length;
	const entries = slotEntries(nodeName);
	const fit = nodeFit(nodeName, "");
	const contacts = entries
		.map((e) => {
			const cls = e === null ? "" : e.kind === "cache" ? "cached" : "on";
			return `<i class="${cls}"></i>`;
		})
		.join("");
	const tachJacks = depNames()
		.filter((d) => readyOfAppOnNode(nodeName, d) > 0)
		.map(
			(d) => `
		<div class="hg" style="gap:6px;">
			<div class="jack s amb-mat-shiny amb-surface" id="cn-tach-${esc(nodeName)}-${esc(d)}"></div>
			<span class="lbl" style="text-transform:none;letter-spacing:.04em;font-weight:400;">tach · ${esc(d)} ×${readyOfAppOnNode(nodeName, d)}</span>
		</div>`,
		)
		.join("");
	return `
	<div class="unit">
		<div class="panel ambient amb-surface amb-chamfer amb-elevation-2 cutp ${powered ? "" : "off"}">
			${bosses()}
			<div class="u-head">
				<div class="u-name">${mdot(powered && !cordoned ? "var(--ok)" : "var(--ink-mute)")}<span class="name">${esc(nodeName.replace("node-", "node "))}</span></div>
				<span class="subname">cover off · bind receiver · tach generator</span>
				<div class="lcd" style="margin-left:auto;width:220px;">slots ${pods.length}/${SLOTS_PER_NODE} <span class="dim">·</span> ready ${ready}</div>
			</div>
			<div class="hair"></div>
			<div class="hg" style="align-items:stretch;gap:8px;">
				<div class="rblock mech amb-surface-darker amb-groove" style="width:236px;">
					<span class="rt">bind receiver</span>
					<div class="hg" style="gap:9px;">
						<div class="inlet ${fit.ok ? "" : "lock"}" id="cn-in-${esc(nodeName)}"></div>
						<div class="lcd" style="flex:1;min-width:0;">${fit.ok ? `accepting <span class="dim">· ${fit.free} free</span>` : `<span class="err">${esc(fit.reason)}</span> <span class="dim">· ${esc(fit.detail)}</span>`}</div>
					</div>
					<span class="lbl" style="text-align:left;text-transform:none;letter-spacing:.04em;font-weight:400;">the interlock is upstream — this end just takes what the matrix routed</span>
				</div>
				<div class="rblock mech amb-surface-darker amb-groove" style="flex:1;min-width:0;">
					<span class="rt">slot contacts · kubelet</span>
					<div class="contacts">${contacts}</div>
					<div class="lcd">${ready} running <span class="dim">·</span> ${pods.length - ready} in transit <span class="dim">·</span> ${entries.filter((e) => e?.kind === "cache").length} image cached</div>
				</div>
				<div class="rblock mech amb-surface-darker amb-groove" style="width:250px;">
					<span class="rt">tach generator</span>
					<div class="hg" style="gap:12px;">
						<div class="tach ${ready > 0 && powered && !sim.frozen ? "" : "still"}" style="${ready > 0 && powered ? spinPhase(3200) : ""}"><i></i></div>
						<div class="cl" style="align-items:stretch;gap:6px;flex:1;min-width:0;">
							${tachJacks || `<span class="lbl" style="text-align:left;">no pulses · nothing ready</span>`}
						</div>
					</div>
				</div>
			</div>
		</div>
	</div>`;
}

function cutBanner(): string {
	return `
	<div class="cutnote">
		<span>view: cutaway · covers off · the two mechanisms behind the panels</span>
		<span>drive → queue → bind → tach → comparator: the control loop is drawn as a loop</span>
	</div>`;
}

// ============================================================ cables

function frontCables(): Cable[] {
	const cables: Cable[] = [];
	const webEps = sim.services.has("web-svc") ? sim.endpointsOf("web-svc") : [];
	const apiEps = sim.services.has("api-svc") ? sim.endpointsOf("api-svc") : [];
	webEps.slice(0, 4).forEach((ep, i) => {
		if (!ep.ready || !ep.podName) return;
		cables.push({ key: `ep:${ep.podName}`, from: `s-in${i + 1}`, to: `pj-${ep.podName}`, color: "#8a877e", width: 2.4 });
	});
	apiEps.slice(0, 3).forEach((ep, i) => {
		if (!ep.ready || !ep.podName) return;
		cables.push({ key: `ep:${ep.podName}`, from: `s-in${i + 5}`, to: `pj-${ep.podName}`, color: "#8a877e", width: 2.4 });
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

/**
 * The cutaway's wiring IS the control loop: command path down (orange), bind
 * links across (grey), tach feedback back up (sage). A cable exists only where
 * the real path exists — a node with no ready pods generates no tach.
 */
function cutCables(): Cable[] {
	const cables: Cable[] = [];
	const nodeNames = [...sim.nodes.keys()].sort();
	const deps = depNames();
	for (const d of deps) {
		cables.push({ key: `drive:${d}`, from: `svo-out-${d}`, to: `xb-in-${d}`, color: "#d5601f", width: 2.6 });
	}
	for (const n of nodeNames) {
		const live = sim.isPowered(n) && !sim.isCordoned(n);
		cables.push({ key: `bind:${n}`, from: `xb-out-${n}`, to: `cn-in-${n}`, color: live ? "#8a877e" : "#4d4943", width: 2.2 });
		for (const d of deps) {
			if (readyOfAppOnNode(n, d) === 0) continue;
			cables.push({ key: `tach:${n}:${d}`, from: `cn-tach-${n}-${d}`, to: `svo-tach-${d}-${n}`, color: "#6f8a74", width: 1.7 });
		}
	}
	return cables;
}

function drawCables(): void {
	pathByKey.clear();
	const svg = $(CABLE_ID[view]) as unknown as SVGSVGElement;
	const face = $(FACE_ID[view]);
	const cables = view === "back" ? backCables() : view === "cut" ? cutCables() : frontCables();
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

/**
 * The cutaway animates off the mechanism, not off traffic: tach pulses stream
 * back from every node that has something running, and the drive cable only
 * carries pulses while there is error to correct.
 */
function cutTick(): void {
	if (reduceMotion) return;
	const deps = depNames();
	for (const d of deps) {
		const s = servoState(d);
		if (s.error > 0 || s.stale > 0) spawnPulse(`drive:${d}`, false, 0, "#f0a06a");
	}
	const now = Date.now();
	for (const b of bindLog) {
		if (now - b.at < 900) spawnPulse(`bind:${b.node}`, false, 60, "#ffffff");
	}
	let i = 0;
	for (const n of [...sim.nodes.keys()].sort()) {
		if (!sim.isPowered(n) || sim.frozen) continue;
		for (const d of deps) {
			if (readyOfAppOnNode(n, d) === 0) continue;
			spawnPulse(`tach:${n}:${d}`, false, (i++ % 4) * 85, "#a7d0b0");
		}
	}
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
	} else if (view === "back") {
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

/** Notice the moment a pod acquires a nodeName: the crossbar just latched. */
function trackBindings(): void {
	for (const [name, pod] of sim.pods) {
		const node = pod.spec?.nodeName;
		if (!node || podNodeSeen.get(name) === node) continue;
		podNodeSeen.set(name, node);
		bindLog.unshift({ pod: name, node, image: pod.spec?.containers?.[0]?.image ?? "", at: Date.now() });
		bindLog.length = Math.min(bindLog.length, 8);
	}
	for (const name of podNodeSeen.keys()) {
		if (!sim.pods.has(name)) podNodeSeen.delete(name);
	}
}

function render(): void {
	const nodeNames = [...sim.nodes.keys()].sort();
	if (nodeNames.length === 0) return;
	trackBindings();
	$("topshelf").innerHTML = topRegistry() + topConsole();
	$("topshelf").style.display = view === "front" ? "flex" : "none";
	if (view === "front") {
		$("units-front").innerHTML =
			unitControlPlane() + unitScheduler() + unitServices() + unitTraffic() +
			nodeNames.map((n, i) => unitNode(n, i)).join("");
	} else if (view === "back") {
		$("units-back").innerHTML =
			backControlPlane() + backServices() + backTraffic() +
			nodeNames.map((n, i) => backNode(n, i)).join("") +
			backStorage() + backInfra();
	} else {
		const deps = depNames();
		const servos = deps.length > 0 ? deps.map(cutServo).join("") : cutServoIdle();
		$("units-cut").innerHTML =
			cutBanner() + servos + cutScheduler() + nodeNames.map(cutNode).join("");
	}
	for (const v of ["front", "back", "cut"] as View[]) {
		$(FACE_ID[v]).classList.toggle("frozen", sim.frozen && view === v);
	}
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
		case "bind": if (a && b) void sim.bindPod(a, b); break;
		case "schedmode": sim.setSchedAuto(!sim.schedAuto); break;
		case "cordon": void sim.setCordon(a, !sim.isCordoned(a)); break;
		case "drain": void sim.drainNode(a); break;
		case "power": void sim.setNodePower(a, !sim.isPowered(a)); break;
		case "burst": sim.burst(); break;
	}
}

function setView(next: View): void {
	if (next === view) return;
	view = next;
	for (const v of ["front", "back", "cut"] as View[]) {
		$(FACE_ID[v]).style.display = v === view ? "block" : "none";
	}
	$("viewsel")
		.querySelectorAll<HTMLButtonElement>("button[data-view]")
		.forEach((b) => b.setAttribute("aria-pressed", String(b.dataset.view === view)));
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
	$("viewsel").addEventListener("click", (e) => {
		const b = (e.target as HTMLElement).closest<HTMLElement>("button[data-view]");
		if (b?.dataset.view) setView(b.dataset.view as View);
	});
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
		if (view === "cut") {
			cutTick();
			// latched crosspoints age visibly, so the matrix has to keep ticking
			if (bindLog.some((b) => Date.now() - b.at < 9000)) scheduleRender();
		}
	}, 400);
}
