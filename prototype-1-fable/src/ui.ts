import type { Sim, PulseInfo, PodUiState } from "./sim";
import { presets } from "./manifests";

interface Cable {
	key: string;
	from: string;
	to: string;
	color: string;
	hi: string;
	width: number;
}

type SlotEntry = { kind: "pod"; ref: string } | { kind: "cache"; ref: string };

const SLOTS_PER_NODE = 8;
const IMAGE_SIZES: Record<string, string> = {
	"web:1.27": "84mb",
	"web:1.28-rc": "86mb",
	"go-api:2.4": "112mb",
};

let sim: Sim;
let flipped = false;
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
	return `<div class="counter">${digits.map((d) => `<i>${d}</i>`).join("")}</div>`;
}

function cassetteHtml(image: string, rolling: boolean): string {
	return `
	<div class="cass ${isApiImage(image) ? "api" : ""} ${rolling ? "rolling" : ""}">
		<span class="cstripe"></span>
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
	const key = (
		glyph: string,
		label: string,
		cls: string,
		act: string | undefined,
		title: string,
	) => `
	<div class="key">
		<button class="cap ${cls}" type="button" ${act ? `data-act="${esc(act)}"` : "disabled"} title="${esc(title)}">${glyph}</button>
		<span class="klbl">${label}</span>
	</div>`;
	return `
	<div class="keys">
		${key("▶", "run", `play ${opts.running ? "on" : ""}`, undefined, opts.running ? "container running" : "run — the kubelet presses this when the pod starts")}
		${key("↻", "restart", opts.restartArmed ? "on" : "", opts.restartAct, "restart pod")}
		${key("✕", "kill", "", opts.killAct, "delete pod — the image stays seated (cached)")}
		${key("⏏", "eject", "", opts.ejectAct, "discard cached image copy (image gc)")}
	</div>`;
}

function slotHtml(nodeName: string, idx: number, entry: SlotEntry | null): string {
	if (entry === null) {
		return `
		<div class="deck empty"><span class="stripe"></span>
			<div class="dhead"><span class="did">slot ${idx + 1} · empty</span>${counterHtml(0)}</div>
			<div class="dwin">
				<div class="pins"><span class="pin"></span><span class="pin"></span></div>
				<span class="lbl">no image · a pod<br>could live here</span>
			</div>
			${keysHtml({ running: false, restartArmed: false })}
			<div class="dstat"><span class="led"></span><div class="clcd">——</div>${miniBar(0)}<div class="jack s"></div></div>
		</div>`;
	}
	if (entry.kind === "cache") {
		const image = entry.ref;
		return `
		<div class="deck cachedonly"><span class="stripe"></span>
			<div class="dhead"><span class="did">slot ${idx + 1} · cached</span>${counterHtml(0)}</div>
			<div class="dwin"><div class="glass"></div>${cassetteHtml(image, false)}</div>
			${keysHtml({ running: false, restartArmed: false, ejectAct: `eject|${nodeName}|${image}` })}
			<div class="dstat"><span class="led"></span><div class="clcd">cached · no pod</div>${miniBar(0)}<div class="jack s"></div></div>
		</div>`;
	}
	const pod = sim.pods.get(entry.ref);
	if (!pod) return slotHtml(nodeName, idx, null);
	const pname = pod.metadata?.name ?? "";
	const image = pod.spec?.containers?.[0]?.image ?? "";
	const st: PodUiState = sim.podUiState(pod);
	const restarts = pod.status?.containerStatuses?.[0]?.restartCount ?? 0;
	const api = isApiImage(image);
	const stateLabel = { ready: "running", creating: "creating", crashloop: "crashloop", terminating: "terminating" }[st];
	const led = { ready: "g", creating: "a blink", crashloop: "r blink", terminating: "blink" }[st];
	const lcd = {
		ready: esc(short(pname)),
		creating: `pulling · ${pullPct(pname)}%`,
		crashloop: `<span style="color:#7a2f1d;">backoff · restarts ${restarts}</span>`,
		terminating: "terminating",
	}[st];
	const cpuOn = st === "ready" ? 1 + (hashOf(pname) % 4) : 0;
	return `
	<div class="deck ${st === "creating" ? "loading" : ""}"><span class="stripe ${api ? "api" : ""}"></span>
		<div class="dhead"><span class="did">slot ${idx + 1} · ${stateLabel}</span>${counterHtml(restarts)}</div>
		<div class="dwin"><div class="glass"></div>${cassetteHtml(image, st === "ready")}</div>
		${keysHtml({
			running: st === "ready",
			restartArmed: st === "crashloop",
			restartAct: st === "terminating" ? undefined : `restart|${pname}`,
			killAct: st === "terminating" ? undefined : `kill|${pname}`,
		})}
		<div class="dstat">
			<span class="led ${led}"></span>
			<div class="clcd" title="${esc(pname)}">${lcd}</div>
			${miniBar(cpuOn)}
			<div class="jack s" id="pj-${esc(pname)}"></div>
		</div>
	</div>`;
}

function miniBar(on: number): string {
	return `<div class="hbar mini">${Array.from({ length: 5 }, (_, i) => `<span class="hseg ${i < on ? "g" : ""}"></span>`).join("")}</div>`;
}

function bar(on: number, total: number): string {
	return Array.from({ length: total }, (_, i) => {
		const lit = i < on;
		const cls = !lit ? "" : i >= 10 ? "r" : i >= 8 ? "a" : "g";
		return `<span class="hseg ${cls}"></span>`;
	}).join("");
}

// ============================================================ top shelf

function topRegistry(): string {
	const spine = (image: string) => `
	<div class="spine ${isApiImage(image) ? "api" : ""}"><span class="cap"></span>${esc(image)}<span class="sz">${imageSize(image)}</span></div>`;
	return `
	<div class="caserack">
		<div class="magazine" style="margin-bottom:8px;">
			<div class="magcols">
				<div class="shelf">
					${spine("web:1.27")}
					${spine("web:1.28-rc")}
				</div>
				<div class="shelf">
					${spine("go-api:2.4")}
					<div class="spine vacant">—</div>
				</div>
			</div>
		</div>
		<div class="rlabel"><span>registry · registry.k8s.local</span><span>a pull copies · masters never leave</span></div>
	</div>`;
}

function topConsole(): string {
	const cards = presets
		.map((p, i) => {
			const active = p.id === sim.activePreset;
			const offsets = [
				"top:0;left:0;",
				"top:7px;left:6px;transform:rotate(1.5deg);",
				"top:14px;left:12px;transform:rotate(-2.5deg);",
			];
			// active card always on top of the stack
			const pos = active ? offsets[0] + "z-index:3;" : offsets[(i % 2) + 1] + `z-index:${2 - (i % 2)};`;
			const api = p.id === "p2";
			const lines: Record<string, string> = {
				p1: "web ×3 · web-svc<br>:80 nodeport",
				p2: "api ×2 · api-svc<br>:8080 clusterip",
				p3: "web ×3 · api ×2<br>2 services",
			};
			const titles: Record<string, string> = { p1: "web app", p2: "api only", p3: "full stack" };
			return `
			<button class="mcard ${api ? "api" : ""} ${active ? "active" : ""}" type="button" style="${pos}" data-act="card|${p.id}">
				<div class="mh"><i></i>${titles[p.id]}</div>${lines[p.id]}
				<div class="punch"><i class="${i % 2 ? "cut" : ""}"></i><i class="${i % 3 ? "" : "cut"}"></i><i class="cut"></i><i></i><i class="${i % 2 ? "" : "cut"}"></i></div>
			</button>`;
		})
		.join("");

	const dep = sim.deployments.get(selDeploy);
	const replicas = dep?.spec?.replicas ?? 0;
	const knobDeg = -135 + (Math.min(8, replicas) / 8) * 270;
	const scaleLcd = dep
		? `deploy <span class="dim">·</span> ${esc(selDeploy)} <span class="dim">·</span> replicas ${replicas}`
		: `<span class="dim">no deploy · apply a card</span>`;

	const nodeNames = [...sim.nodes.keys()].sort();
	if (!selNode || !sim.nodes.has(selNode)) selNode = nodeNames[0] ?? "";
	const nodeBtns = nodeNames
		.map(
			(n) => `<button class="btn tiny ${n === selNode ? "latched" : ""}" type="button" data-act="selnode|${n}">${esc(n.replace("node-", ""))}</button>`,
		)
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
	<div class="console">
		<div class="crow" style="align-items:center;">
			<span class="mdot blue"></span><span class="name">kubectl</span>
			<span class="subname">operator console · not part of the cluster</span>
			<button class="btn ${sim.frozen ? "latched" : ""}" style="margin-left:auto;" data-act="freeze"><span class="ld ${sim.frozen ? "amb" : ""}"></span>freeze clock</button>
			<div class="sticker">auth: kubeconfig · admin@prod-eu-1<div class="bars"></div></div>
			<div class="cl"><div class="jack"></div><span class="lbl">api · rear</span></div>
		</div>
		<div class="crow">
			<div class="cgroup" style="width:296px;">
				<span class="gt">manifests · apply -f reads a card</span>
				<div class="cardslot"></div>
				<div class="hg" style="gap:8px;align-items:flex-start;">
					<div class="cardstack">${cards}</div>
					<div class="cl" style="gap:7px;align-self:center;">
						<button class="btn orange" type="button" data-act="apply">apply -f</button>
						<button class="btn" type="button" data-act="delete-f">delete -f</button>
					</div>
				</div>
			</div>
			<div class="cgroup" style="width:286px;">
				<span class="gt">deployments · scale &amp; rollout</span>
				<div class="lcd">${scaleLcd}</div>
				<div class="hg" style="gap:10px;">
					<div class="cl">
						<div class="knob mid drag" data-knob="replicas" role="slider" aria-label="replicas" aria-valuemin="0" aria-valuemax="8" aria-valuenow="${replicas}" tabindex="0">
							<span class="pip" style="transform:rotate(${knobDeg}deg);"></span>
						</div>
						<span class="lbl">replicas</span>
					</div>
					<div class="cl" style="gap:5px;">
						<button class="btn tiny ${selDeploy === "web" ? "latched" : ""}" type="button" data-act="seldep|web">web</button>
						<button class="btn tiny ${selDeploy === "api" ? "latched" : ""}" type="button" data-act="seldep|api">api</button>
					</div>
					<div class="cl" style="gap:5px;margin-left:auto;">
						<button class="btn" type="button" data-act="roll" ${dep ? "" : "disabled"}>roll</button>
						${selDeploy === "web" && dep ? `<button class="btn" type="button" data-act="img-toggle" title="rolling update to ${esc(sim.nextWebImage())}">img → ${esc(sim.nextWebImage().split(":")[1])}</button>` : ""}
					</div>
				</div>
			</div>
			<div class="cgroup" style="width:150px;">
				<span class="gt">nodes</span>
				<div class="hg" style="gap:5px;flex-wrap:wrap;">${nodeBtns}</div>
				<div class="hg" style="gap:6px;">
					<button class="btn ${selCordoned ? "latched" : ""}" type="button" data-act="cordon-sel" ${selNode ? "" : "disabled"}><span class="ld ${selCordoned ? "amb" : ""}"></span>cordon</button>
					<button class="btn" type="button" data-act="drain-sel" ${selNode ? "" : "disabled"}>drain</button>
				</div>
			</div>
			<div class="biglcd">$ kubectl get pods -o wide
${table}</div>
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
		<span class="tscrew l t"></span><span class="tscrew r t rot"></span>
		<div class="panel" style="padding-bottom:13px;">
			<div class="hg" style="margin-bottom:9px;">
				<span class="mdot green"></span><span class="name">control plane</span>
				<span class="subname">cluster · prod-eu-1</span>
				<span class="subname" style="margin-left:auto;">webernetes</span>
			</div>
			<div class="hg">
				<div class="lcd" style="width:170px;">etcd rev <span class="dim">·</span> ${sim.etcdRev}<br><span class="dim">leader cp-0 · ${leaderMs}ms</span></div>
				<div class="cl"><div class="hg" style="gap:7px;"><span class="led g"></span><span class="led ${sim.schedAuto ? "g" : "a"}"></span><span class="led g blink"></span></div><span class="lbl">api · sched · ctrl</span></div>
				<div class="lcd" style="flex:1;overflow:hidden;"><span style="display:inline-block;white-space:nowrap;">${esc(ticker) || "cluster idle · apply a card on the console"}</span></div>
			</div>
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
			const label = blocked ? `${esc(n)} ✕` : `bind → ${esc(n)}`;
			return `<button class="btn ${blocked ? "latched" : ""}" type="button" data-act="bind|${esc(first)}|${esc(n)}" ${disabled ? "disabled" : ""}>${label}</button>`;
		})
		.join("");
	return `
	<div class="unit">
		<span class="tscrew l t rot"></span><span class="tscrew r t"></span>
		<div class="panel">
			<div class="hg">
				<span class="mdot green"></span><span class="name">scheduler</span>
				<span class="subname">bind pending pods to nodes</span>
				<div class="lcd" style="width:230px;">${lcd}</div>
				${bindBtns}
				<div class="cl" style="margin-left:auto;">
					<button class="rocker ${sim.schedAuto ? "" : "off"}" type="button" data-act="schedmode" aria-label="scheduler auto or manual" aria-pressed="${!sim.schedAuto}"><span class="io">${sim.schedAuto ? "auto" : "man"}</span></button>
					<span class="lbl">auto · man</span>
				</div>
			</div>
		</div>
	</div>`;
}

function serviceStrip(ch: number, kind: "web" | "api", ep?: { podName: string; ready: boolean }): string {
	const cls = ep ? "" : "idle";
	const led = ep ? (ep.ready ? "g" : "a blink") : "";
	return `
	<div class="strip ${kind} ${cls}">
		<span class="ch">ch ${ch}</span>
		<div class="jack" id="s-in${ch}"></div>
		<span class="led ${led}"></span>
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
		<span class="tscrew l t"></span><span class="tscrew r t rot"></span>
		<div class="panel" style="padding:12px 16px 14px;">
			<div class="hg" style="margin-bottom:10px;">
				<span class="mdot blue"></span><span class="name">services</span>
				<span class="subname">endpoint mixer · kube-proxy</span>
				<span class="subname" style="margin-left:auto;color:var(--orange);">web-svc :80 · ch1–4</span>
				<span class="subname" style="color:var(--blue);">api-svc :8080 · ch5–7</span>
			</div>
			<div class="hg" style="align-items:stretch;gap:8px;">
				${webStrips}
				${apiStrips}
				<div style="flex:1;display:flex;flex-direction:column;gap:7px;justify-content:center;padding:0 4px;min-width:0;">
					<div class="lcd">rr last hit <span class="dim">·</span> ${esc(lastHitPod === "—" ? "—" : short(lastHitPod))}</div>
					<div class="lcd"><span class="dim">clusterip</span> ${esc(String(clusterIp))}</div>
				</div>
				<div class="strip"><span class="ch" style="color:var(--ink);">req in</span><div class="jack" id="s-master"></div><span class="lbl">traffic</span></div>
			</div>
		</div>
	</div>`;
}

function unitTraffic(): string {
	const deg = -135 + (sim.rps / 20) * 270;
	const avg = sim.avgLatency();
	const segs = [0.1, 20, 40, 80, 120].map(
		(threshold, i) => `<span class="hseg ${avg > threshold ? (i >= 3 ? "a" : "g") : ""}"></span>`,
	);
	return `
	<div class="unit">
		<span class="tscrew l t rot"></span><span class="tscrew r t"></span>
		<div class="panel">
			<div class="hg">
				<span class="mdot grey"></span><span class="name">traffic gen</span>
				<div class="cl">
					<div class="knob mid drag" data-knob="rps" role="slider" aria-label="requests per second" aria-valuemin="0" aria-valuemax="20" aria-valuenow="${sim.rps}" tabindex="0">
						<span class="pip" style="transform:rotate(${deg}deg);"></span>
					</div>
					<span class="lbl">req/s · ${sim.rps}</span>
				</div>
				<button class="btn orange" data-act="burst">burst ×25</button>
				<div class="lcd" style="width:168px;">2xx <span class="dim">·</span> ${sim.stats.ok}&nbsp;&nbsp;<span class="${sim.stats.err > 0 ? "err" : "dim"}">err · ${sim.stats.err}</span></div>
				<div class="cl"><div class="hbar">${segs.join("")}</div><span class="lbl">latency ${avg.toFixed(0)}ms</span></div>
				<div class="cl" style="margin-left:auto;"><div class="jack" id="t-out"></div><span class="lbl">out</span></div>
			</div>
		</div>
	</div>`;
}

function unitNode(nodeName: string, idx: number): string {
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
	const screws =
		idx % 2 === 0
			? `<span class="tscrew l t"></span><span class="tscrew r t rot"></span><span class="tscrew l b rot"></span><span class="tscrew r b"></span>`
			: `<span class="tscrew l t rot"></span><span class="tscrew r t"></span><span class="tscrew l b"></span><span class="tscrew r b rot"></span>`;
	return `
	<div class="unit">
		${screws}
		<div class="panel ${powered ? "" : "off"}" style="padding:13px 16px 15px;">
			<div class="hg" style="margin-bottom:11px;">
				<div class="cl"><button class="pwr ${powered ? "" : "in"}" type="button" data-act="power|${nodeName}" aria-label="node power" aria-pressed="${powered}"></button><span class="lbl">power</span></div>
				<div>
					<div class="name"><span class="mdot ${powered && ready ? "green" : "grey"}" style="display:inline-block;margin-right:7px;"></span>${nodeName.replace("node-", "node—")}</div>
					<div class="subname">worker · ${SLOTS_PER_NODE} pod slots · webernetes</div>
				</div>
				<div style="display:flex;flex-direction:column;gap:5px;margin-left:8px;">
					<div class="hg" style="gap:6px;"><span class="lbl" style="width:22px;text-align:right;">cpu</span><div class="hbar">${bar(powered ? cpuOn : 0, 12)}</div></div>
					<div class="hg" style="gap:6px;"><span class="lbl" style="width:22px;text-align:right;">mem</span><div class="hbar">${bar(powered ? memOn : 0, 12)}</div></div>
				</div>
				<div class="cl"><span class="led ${powered ? "g blink" : ""}"></span><span class="lbl">kubelet</span></div>
				<button class="btn ${cordoned ? "latched" : ""}" data-act="cordon|${nodeName}"><span class="ld ${cordoned ? "amb" : ""}"></span>cordon</button>
				<button class="btn" data-act="drain|${nodeName}">drain</button>
				<div class="sticker" style="margin-left:auto;">${nodeName} · 16cpu 32gi<div class="bars"></div></div>
			</div>
			<div class="slots">${slots}</div>
			<div class="lbl" style="text-align:left;margin-top:8px;">pod slots · the transport is node hardware — only the image travels</div>
		</div>
	</div>`;
}

// ============================================================ back units

function backControlPlane(): string {
	const pending = sim.pendingPodCount();
	const watchCount = 8 + sim.nodes.size;
	return `
	<div class="unit">
		<span class="tscrew l t"></span><span class="tscrew r t rot"></span>
		<div class="panel rearp" style="padding:12px 16px 14px;">
			<div class="hg" style="margin-bottom:9px;">
				<span class="name">control plane</span><span class="subname">rear · internals</span>
				<div class="sticker" style="margin-left:auto;">serial cp-0 · v1.31<div class="bars"></div></div>
			</div>
			<div class="hg" style="align-items:stretch;gap:8px;">
				<div class="rblock" style="width:190px;">
					<span class="rt">etcd</span>
					<div class="lcd">term 7 · commit ${sim.etcdRev}<br><span class="dim">fsync 1.8ms · db ${(sim.etcdRev / 80).toFixed(1)}mb</span></div>
					<div class="hg" style="gap:6px;"><span class="led g blink"></span><span class="lbl">raft heartbeat</span><div class="jack s" id="b-etcd" style="margin-left:auto;"></div></div>
				</div>
				<div class="rblock" style="flex:1;">
					<span class="rt">kube-apiserver</span>
					<div class="hg" style="gap:8px;">
						<div class="cl"><div class="jack s" id="b-etcd-in"></div><span class="lbl">etcd</span></div>
						<div class="cl"><div class="jack" id="bw-1"></div><span class="lbl">w1</span></div>
						<div class="cl"><div class="jack" id="bw-2"></div><span class="lbl">w2</span></div>
						<div class="cl"><div class="jack" id="bw-3"></div><span class="lbl">w3</span></div>
						<div class="cl"><div class="jack" id="bw-4"></div><span class="lbl">w4</span></div>
						<div class="cl"><div class="jack" id="bw-5"></div><span class="lbl">console ↑</span></div>
						<div class="lcd" style="flex:1;">watches ${watchCount}<br><span class="dim">qps ${sim.qps().toFixed(1)}</span></div>
					</div>
				</div>
				<div class="rblock" style="width:190px;">
					<span class="rt">sched · ctrl-mgr</span>
					<div class="lcd">queue ${pending} pending${sim.schedAuto ? "" : ` <span class="err">· manual</span>`}</div>
					<div class="hg" style="gap:6px;"><span class="led ${sim.schedAuto ? "g blink" : "a"}" style="animation-delay:.3s;"></span><span class="lbl">reconcile</span><div class="inlet" id="bp-cp" style="margin-left:auto;"></div></div>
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
		<span class="tscrew l t rot"></span><span class="tscrew r t"></span>
		<div class="panel rearp" style="padding:12px 16px 14px;">
			<div class="hg" style="margin-bottom:9px;">
				<span class="name">services</span><span class="subname">rear · kube-proxy rules</span>
				<div class="cl" style="margin-left:auto;flex-direction:row;gap:6px;">
					<span class="lbl">iptables</span><span class="led g"></span><span class="lbl" style="opacity:.5;">ipvs</span><span class="led"></span>
				</div>
			</div>
			<div class="hg" style="align-items:stretch;gap:8px;">
				<div class="rblock" style="flex:1;"><span class="rt">nat table</span><div class="lcd">${nat}</div></div>
				<div class="rblock" style="width:190px;">
					<span class="rt">conntrack</span>
					<div class="lcd">entries ${sim.stats.ok + sim.stats.err}<br><span class="dim">max 131072</span></div>
					<div class="hg" style="gap:6px;"><div class="jack s" id="b-svc-api"></div><span class="lbl">api watch</span></div>
				</div>
			</div>
		</div>
	</div>`;
}

function backTraffic(): string {
	return `
	<div class="unit">
		<span class="tscrew l t rot"></span><span class="tscrew r t"></span>
		<div class="panel rearp">
			<div class="hg">
				<span class="name">traffic gen</span><span class="subname">rear · external client</span>
				<div class="sticker">100–240v ~ 50/60hz<div class="bars"></div></div>
				<div class="vent-r"></div>
				<div class="inlet"></div>
			</div>
		</div>
	</div>`;
}

function backNode(nodeName: string, idx: number): string {
	const powered = sim.isPowered(nodeName);
	const pods = sim.podsOnNode(nodeName);
	const crash = pods.filter((p) => sim.podUiState(p) === "crashloop");
	const podImages = pods.map((p) => p.spec?.containers?.[0]?.image ?? "").filter(Boolean);
	const images = [...new Set([...podImages, ...sim.cachedImages(nodeName)])];
	const server = sim.cluster.servers.find((s) => s.name === nodeName);
	const cidr = server?.podCIDR ?? "10.244.0.0/24";
	const running = pods.filter((p) => sim.podUiState(p) === "ready").length;
	const veths = Array.from({ length: 4 }, (_, i) =>
		`<div class="cl"><div class="jack s"></div><span class="lbl" style="${i < running ? "" : "opacity:.4;"}">veth${i}</span></div>`,
	).join("");
	const imgLines =
		images.slice(0, 2).map((im) => `${esc(im)} ✓`).join("<br>") || `<span class="dim">no images</span>`;
	const crashLine = crash.length > 0 ? `<br><span class="err">${esc(crash[0].metadata?.name ?? "")} exit 1</span>` : "";
	const fanDur = Math.max(1.4, 3.6 - pods.length * 0.3);
	const screws =
		idx % 2 === 0
			? `<span class="tscrew l t"></span><span class="tscrew r t rot"></span><span class="tscrew l b rot"></span><span class="tscrew r b"></span>`
			: `<span class="tscrew l t rot"></span><span class="tscrew r t"></span><span class="tscrew l b"></span><span class="tscrew r b rot"></span>`;
	return `
	<div class="unit">
		${screws}
		<div class="panel rearp ${powered ? "" : "off"}" style="padding:13px 16px 15px;">
			<div class="hg" style="margin-bottom:10px;">
				<span class="name">${nodeName.replace("node-", "node—")}</span><span class="subname">rear · node internals</span>
				<div class="sticker" style="margin-left:auto;">${nodeName} · linux 6.8 · containerd 2.0<div class="bars"></div></div>
			</div>
			<div class="hg" style="align-items:stretch;gap:8px;">
				<div class="rblock" style="width:210px;">
					<span class="rt">kubelet</span>
					<div class="lcd">sync 10s · pods ${pods.length}/${SLOTS_PER_NODE}<br><span class="dim">probes ${running * 2} · backoff ${crash.length}</span></div>
					<div class="hg" style="gap:6px;"><span class="led ${powered ? "g blink" : ""}"></span><span class="lbl">watch</span><div class="jack s" id="bk-${nodeName}" style="margin-left:auto;"></div></div>
				</div>
				<div class="rblock" style="width:220px;">
					<span class="rt">containerd · image cache</span>
					<div class="lcd">${imgLines}${crashLine}</div>
					<div class="hg" style="gap:6px;"><span class="lbl">shims ${pods.length}</span><span class="led ${crash.length > 0 ? "r blink" : powered && pods.length > 0 ? "g" : ""}"></span></div>
				</div>
				<div class="rblock" style="flex:1;">
					<span class="rt">cni · pod network</span>
					<div class="lcd">${esc(cidr)}</div>
					<div class="hg" style="gap:8px;">${veths}</div>
				</div>
				<div class="cl" style="justify-content:center;gap:6px;">
					<div class="fanwrap"><div class="fan ${powered ? "" : "still"}" style="animation-duration:${fanDur}s;"></div></div>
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
	<div class="rblock" style="flex:1;flex-direction:row;align-items:center;gap:10px;">
		<div class="platter ${bound ? "spin" : ""}"><span class="arm"></span></div>
		<div style="flex:1;min-width:0;">
			<span class="rt">${pv}</span>
			<div class="lcd" style="margin-top:4px;">1gi rwo<br>${bound ? `bound → ${claimant}` : `<span class="dim">available</span>`}</div>
		</div>
	</div>`;
	return `
	<div class="unit">
		<span class="tscrew l t"></span><span class="tscrew r t rot"></span>
		<div class="panel rearp" style="padding:12px 16px 14px;">
			<div class="hg" style="margin-bottom:9px;">
				<span class="name">storage</span><span class="subname">rear · csi driver</span>
				<div class="hg" style="gap:6px;margin-left:auto;"><span class="led" id="stor-act"></span><span class="lbl">i/o</span></div>
				<div class="sticker">csi · hostpath.sim · 2 volumes<div class="bars"></div></div>
			</div>
			<div class="hg" style="align-items:stretch;gap:8px;">
				${bay("pv-web-logs", webBound, "pvc/web-logs")}
				${bay("pv-api-cache", apiBound, "pvc/api-cache")}
			</div>
		</div>
	</div>`;
}

function backInfra(): string {
	const outlets = [1, 2, 3, 4]
		.map((i) => `<div class="cl"><div class="outlet" id="bo-${i}"></div><span class="lbl" style="color:#8f8d87;">${i}</span></div>`)
		.join("");
	return `
	<div class="unit">
		<span class="tscrew l t rot"></span><span class="tscrew r t"></span>
		<div class="panel rearp" style="background:linear-gradient(178deg,#57554f,#45433e);">
			<div class="hg">
				<span class="name" style="color:#d8d5ce;">infrastructure</span>
				<span class="subname" style="color:#8f8d87;">power distribution · the cloud provider</span>
				<div class="cl">
					<button class="rocker ${sim.frozen ? "off" : ""}" data-act="freeze" aria-label="mains power" aria-pressed="${!sim.frozen}"><span class="io">i·o</span></button>
					<span class="lbl" style="color:#8f8d87;">mains</span>
				</div>
				<div class="hg" style="gap:10px;margin-left:auto;">${outlets}</div>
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
		cables.push({ key: `ep:${ep.podName}`, from: `s-in${i + 1}`, to: `pj-${ep.podName}`, color: "#e8641f", hi: "#ffa96e", width: 7 });
	});
	apiEps.slice(0, 3).forEach((ep, i) => {
		if (!ep.ready || !ep.podName) return;
		cables.push({ key: `ep:${ep.podName}`, from: `s-in${i + 5}`, to: `pj-${ep.podName}`, color: "#3d7bd9", hi: "#8fb9ee", width: 7 });
	});
	if (sim.services.has("web-svc")) {
		cables.push({ key: "traffic", from: "t-out", to: "s-master", color: "#3fbf6f", hi: "#8fe5ae", width: 7 });
	}
	return cables;
}

function backCables(): Cable[] {
	const cables: Cable[] = [];
	const nodeNames = [...sim.nodes.keys()].sort();
	nodeNames.forEach((n, i) => {
		if (sim.isPowered(n)) {
			cables.push({ key: `watch:${n}`, from: `bk-${n}`, to: `bw-${i + 1}`, color: "#d8d5ce", hi: "#faf8f2", width: 4 });
		}
		cables.push({ key: `pwr:${n}`, from: `bp-${n}`, to: `bo-${i + 1}`, color: "#3a3a38", hi: "#6d6b64", width: 8 });
	});
	cables.push({ key: "watch:proxy", from: "b-svc-api", to: "bw-4", color: "#d8d5ce", hi: "#faf8f2", width: 4 });
	cables.push({ key: "etcd", from: "b-etcd", to: "b-etcd-in", color: "#d8d5ce", hi: "#faf8f2", width: 4 });
	cables.push({ key: "pwr:cp", from: "bp-cp", to: "bo-4", color: "#3a3a38", hi: "#6d6b64", width: 8 });
	return cables;
}

function drawCables(): void {
	pathByKey.clear();
	const faceId = flipped ? "face-back" : "face-front";
	const svg = $(flipped ? "cables-b" : "cables-f") as unknown as SVGSVGElement;
	const face = $(faceId);
	const cables = flipped ? backCables() : frontCables();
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
		const drop = 60 + Math.abs(x1 - x2) * 0.1 + Math.abs(y1 - y2) * 0.2 + (geo.length % 5) * 9;
		const d = `M${x1} ${y1} C ${x1} ${y1 + drop}, ${x2} ${y2 + drop}, ${x2} ${y2}`;
		geo.push({ cable, d, x1, y1, x2, y2 });
	}
	for (const g of geo) {
		frag.push(
			`<path d="${g.d}" fill="none" stroke="rgba(50,42,30,.3)" stroke-width="${g.cable.width + 2.5}" stroke-linecap="round" transform="translate(3,5)"/>`,
		);
	}
	for (const g of geo) {
		frag.push(`<path data-cable="${g.cable.key}" d="${g.d}" fill="none" stroke="${g.cable.color}" stroke-width="${g.cable.width}" stroke-linecap="round"/>`);
		frag.push(
			`<path d="${g.d}" fill="none" stroke="${g.cable.hi}" stroke-width="${(g.cable.width * 0.32).toFixed(1)}" stroke-linecap="round" transform="translate(-1,-1.5)" opacity=".9"/>`,
		);
		for (const [x, y] of [[g.x1, g.y1], [g.x2, g.y2]] as const) {
			frag.push(`<circle cx="${x}" cy="${y}" r="${(g.cable.width * 0.95).toFixed(1)}" fill="#4a4a48" stroke="rgba(0,0,0,.4)" stroke-width="1.2"/>`);
			frag.push(`<circle cx="${x}" cy="${y}" r="${(g.cable.width * 0.5).toFixed(1)}" fill="${g.cable.color}"/>`);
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
		dot.setAttribute("r", "4");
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
	if (!flipped) {
		// request: traffic → services, then services → pod; response comes back
		spawnPulse("traffic", false, 0);
		if (info.podName) {
			spawnPulse(`ep:${info.podName}`, false, 240);
			spawnPulse(`ep:${info.podName}`, true, 500, info.ok ? "#ffffff" : "#ffb3a0");
		}
		spawnPulse("traffic", true, 740, info.ok ? "#ffffff" : "#ffb3a0");
	} else {
		const led = document.getElementById("stor-act");
		if (led && info.ok) {
			led.classList.add("g");
			window.setTimeout(() => led.classList.remove("g"), 160);
		}
	}
}

// ============================================================ render loop

function render(): void {
	const nodeNames = [...sim.nodes.keys()].sort();
	if (nodeNames.length === 0) return;
	$("topshelf").innerHTML = topRegistry() + topConsole();
	$("topshelf").style.display = flipped ? "none" : "flex";
	if (!flipped) {
		$("units-front").innerHTML =
			unitControlPlane() + unitScheduler() + unitServices() + unitTraffic() +
			nodeNames.map((n, i) => unitNode(n, i)).join("");
	} else {
		$("units-back").innerHTML =
			backControlPlane() + backServices() + backTraffic() +
			nodeNames.map((n, i) => backNode(n, i)).join("") +
			backStorage() + backInfra();
	}
	$("face-front").classList.toggle("frozen", sim.frozen && !flipped);
	$("face-back").classList.toggle("frozen", sim.frozen && flipped);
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

function flip(): void {
	flipped = !flipped;
	$("face-front").style.display = flipped ? "none" : "block";
	$("face-back").style.display = flipped ? "block" : "none";
	$("fliplabel").textContent = flipped ? "flip to front" : "flip to back";
	$("viewname").textContent = flipped
		? "view: back · internals (control plane)"
		: "view: front · interface (data plane)";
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
		if (anyCreating && !flipped) scheduleRender();
	}, 400);
}
