// ==========================================================================
// One cluster snapshot, drawn by every design study.
//
// The studies are not wired to the simulator, so they share this fixed state
// instead. Keeping it in one place is the point: two studies that disagree
// about the cluster can't be compared.
// ==========================================================================

export type PodState = "ready" | "creating" | "crashloop" | "pending";

export interface Pod {
	name: string;
	image: string;
	state: PodState;
	restarts: number;
	/** A bound volume, if the pod has one. Only some studies draw storage. */
	pv?: string;
}

export interface Node {
	name: string;
	ready: boolean;
	pods: Pod[];
	cached: string[];
}

export const WEB = "web:1.27";
export const API = "go-api:2.4";

export const IMAGE_SIZES: Record<string, string> = {
	"web:1.27": "84k",
	"go-api:2.4": "112k",
	"web:1.28-rc": "86k",
};

export const CLUSTER = {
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
			cached: [WEB, API, "web:1.28-rc"],
			pods: [
				{ name: "web-xk2p9", image: WEB, state: "ready", restarts: 0, pv: "pv-web-logs" },
				{ name: "web-2mfd1", image: WEB, state: "ready", restarts: 0 },
				{ name: "go-api-q7z44", image: API, state: "ready", restarts: 1, pv: "pv-api-cache" },
			],
		},
		{
			name: "node-b",
			ready: true,
			cached: [WEB, API, "web:1.28-rc"],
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
				{ name: "go-api-9wpq2", image: API, state: "ready", restarts: 0, pv: "pv-api-cache" },
			],
		},
	] as Node[],
	pending: [{ name: "web-pd88x", image: WEB, state: "pending", restarts: 0 }] as Pod[],
};

export const allPods = (): Pod[] => [...CLUSTER.nodes.flatMap((n) => n.pods), ...CLUSTER.pending];
export const readyCount = (): number => allPods().filter((p) => p.state === "ready").length;
export const desiredCount = (): number => CLUSTER.deployments.reduce((n, d) => n + d.desired, 0);

/** "go-api-k31vv" → "go-api·k31vv" — the identity is the suffix. */
export const short = (name: string): string => {
	const i = name.lastIndexOf("-");
	return i < 0 ? name : `${name.slice(0, i)}·${name.slice(i + 1)}`;
};

export const isApi = (image: string): boolean => image.startsWith("go-api");

export const imageSize = (image: string): string => IMAGE_SIZES[image] ?? "—";

/** LED state string for a pod, in the vocabulary of widgets.led(). */
export const LAMP: Record<PodState, string> = {
	ready: "g",
	creating: "a blink",
	crashloop: "r blink",
	pending: "",
};
