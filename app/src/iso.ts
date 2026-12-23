/**
 * The room's projection and its camera.
 *
 * One projection for everything: racks, trays, cables, the floor. World axes:
 *   x — along the back wall, to the right
 *   y — up
 *   z — along the left wall, away from the viewer
 * Both floor axes leave the screen at 20°, so this is a dimetric "isometric"
 * a little flatter than the 30° textbook one: the room reads as a room, and the
 * faces of the racks stay wide enough to read.
 */

export const K = Math.tan((20 * Math.PI) / 180);

export interface V3 {
	x: number;
	y: number;
	z: number;
}
export interface Pt {
	x: number;
	y: number;
}
export interface Rect {
	x0: number;
	y0: number;
	x1: number;
	y1: number;
}

export const v3 = (x: number, y: number, z: number): V3 => ({ x, y, z });
export const add = (a: V3, b: V3): V3 => ({ x: a.x + b.x, y: a.y + b.y, z: a.z + b.z });
export const scale = (a: V3, s: number): V3 => ({ x: a.x * s, y: a.y * s, z: a.z * s });

/** A flat face in the world: its top-left corner, and the world direction of its local x and y. */
export interface Face {
	o: V3;
	u: V3;
	v: V3;
}

/** The world point at (lu, lv) of a face's own, unprojected coordinates. */
export const onFace = (f: Face, lu: number, lv: number): V3 => add(f.o, add(scale(f.u, lu), scale(f.v, lv)));

/** Screen offset of the world origin, so every drawn thing lands at positive stage coordinates. */
const origin: Pt = { x: 0, y: 0 };
export function setOrigin(x: number, y: number): void {
	origin.x = x;
	origin.y = y;
}

/** A world direction, projected (no origin). */
export const dirP = (d: V3): Pt => ({ x: d.x + d.z, y: K * d.x - K * d.z - d.y });

/** A world point, projected onto the stage. */
export const P = (p: V3): Pt => {
	const d = dirP(p);
	return { x: origin.x + d.x, y: origin.y + d.y };
};

/** The CSS/SVG matrix that lays an element's own box onto a face. */
export function faceMatrix(f: Face): string {
	const a = dirP(f.u);
	const c = dirP(f.v);
	const e = P(f.o);
	const n = (x: number) => +x.toFixed(4);
	return `matrix(${n(a.x)}, ${n(a.y)}, ${n(c.x)}, ${n(c.y)}, ${n(e.x)}, ${n(e.y)})`;
}

export function rectOf(pts: Pt[]): Rect {
	const r: Rect = { x0: Infinity, y0: Infinity, x1: -Infinity, y1: -Infinity };
	for (const p of pts) {
		r.x0 = Math.min(r.x0, p.x);
		r.y0 = Math.min(r.y0, p.y);
		r.x1 = Math.max(r.x1, p.x);
		r.y1 = Math.max(r.y1, p.y);
	}
	return r;
}

export const union = (a: Rect, b: Rect): Rect => ({
	x0: Math.min(a.x0, b.x0),
	y0: Math.min(a.y0, b.y0),
	x1: Math.max(a.x1, b.x1),
	y1: Math.max(a.y1, b.y1),
});

// ==========================================================================
// the camera: pan, zoom, pinch, fit — on one transformed stage
// ==========================================================================

/** A touch screen, so most likely a phone's GPU: some detail is traded for speed there. */
export const COARSE = typeof matchMedia === "function" && matchMedia("(pointer: coarse)").matches;

/** Where the stage is put: its offset in the viewport and its scale. */
export interface View {
	x: number;
	y: number;
	zoom: number;
}

export const ZOOM_MIN = 0.08;
/** Closer than this a phone has to hold each face at more pixels than it has memory for. */
export const ZOOM_MAX = COARSE ? 1.4 : 2;

/**
 * The stage is always its own compositor layer, so a pan only slides a
 * picture the GPU already holds: nothing is painted again. A layer keeps the
 * scale it was painted at, though, so after a zoom settles the layer is
 * dropped for two frames and made again, and the room is painted once at the
 * scale it is now shown at. Pans never repaint, zooms repaint once at the end.
 * (Making and dropping the layer on every move was what made phones stall and
 * show a blank room: each switch repaints the whole room.)
 */
export class Camera {
	x = 0;
	y = 0;
	zoom = 1;
	/** True until the person moves the camera themselves: until then it keeps the room framed. */
	auto = true;
	private raf = 0;
	private settle = 0;
	/** The zoom the layer was last painted at. */
	private paintedZoom = 1;
	/** Where an animated move is heading, until it gets there. */
	goal: View | null = null;
	/** Until when the camera counts as moving: work that repaints the room waits for it. */
	busyUntil = 0;
	/** When the person last moved the camera themselves (ms since epoch). */
	userAt = 0;
	/** The viewport edges covered by a panel: framing keeps to the rest. */
	inset = { right: 0, bottom: 0 };
	/** How far out and in the person may zoom: set by the page (the whole room, a pod at reading size). */
	minZoom = ZOOM_MIN;
	maxZoom = ZOOM_MAX;

	private readonly vp: HTMLElement;
	private readonly stage: HTMLElement;
	private readonly onMove: (settled?: boolean) => void;
	private readonly reduceMotion: boolean;

	constructor(vp: HTMLElement, stage: HTMLElement, onMove: (settled?: boolean) => void, reduceMotion: boolean) {
		this.vp = vp;
		this.stage = stage;
		this.onMove = onMove;
		this.reduceMotion = reduceMotion;
	}

	private moving(): void {
		this.busyUntil = Date.now() + 220;
		window.clearTimeout(this.settle);
		this.settle = window.setTimeout(() => {
			this.repaintIfZoomed();
			this.onMove(true);
		}, 220);
	}

	private repaintIfZoomed(): void {
		// a phone's GPU pays dearly for a repaint, and its dense screen hides a little
		// softness; on a desk any change of zoom is painted sharp
		const drift = Math.abs(this.zoom / this.paintedZoom - 1);
		if (drift < (COARSE ? 0.15 : 1e-4)) return;
		this.paintedZoom = this.zoom;
		this.stage.classList.add("repaint");
		requestAnimationFrame(() => requestAnimationFrame(() => this.stage.classList.remove("repaint")));
	}

	apply(): void {
		this.moving();
		this.stage.style.transform = `translate(${Math.round(this.x)}px, ${Math.round(this.y)}px) scale(${this.zoom.toFixed(4)})`;
		this.onMove(false);
	}

	stop(): void {
		if (this.raf) cancelAnimationFrame(this.raf);
		this.raf = 0;
		this.goal = null;
	}

	animateTo(x: number, y: number, zoom: number, dur = 420): void {
		this.stop();
		const z = clamp(zoom, this.minZoom, this.maxZoom);
		if (this.reduceMotion || dur <= 0) {
			this.x = x;
			this.y = y;
			this.zoom = z;
			this.apply();
			return;
		}
		this.goal = { x, y, zoom: z };
		const s = { x: this.x, y: this.y, z: this.zoom };
		const t0 = performance.now();
		const step = (now: number) => {
			const p = Math.min(1, (now - t0) / dur);
			const e = 1 - Math.pow(1 - p, 3);
			// zoom moves in log space, so a big zoom change does not lurch at the start
			this.zoom = Math.exp(Math.log(s.z) + (Math.log(z) - Math.log(s.z)) * e);
			this.x = s.x + (x - s.x) * e;
			this.y = s.y + (y - s.y) * e;
			this.apply();
			this.raf = p < 1 ? requestAnimationFrame(step) : 0;
			if (p >= 1) this.goal = null;
		};
		this.raf = requestAnimationFrame(step);
	}

	/** Zoom about a point of the viewport (client coordinates); the viewport's centre if none. */
	zoomBy(factor: number, cx?: number, cy?: number): void {
		this.stop();
		const r = this.vp.getBoundingClientRect();
		const px = cx !== undefined ? cx - r.left : r.width / 2;
		const py = cy !== undefined ? cy - r.top : r.height / 2;
		const z = clamp(this.zoom * factor, this.minZoom, this.maxZoom);
		const k = z / this.zoom;
		this.x = px - (px - this.x) * k;
		this.y = py - (py - this.y) * k;
		this.zoom = z;
		this.auto = false;
		this.userAt = Date.now();
		this.apply();
	}

	panBy(dx: number, dy: number): void {
		this.stop();
		this.x += dx;
		this.y += dy;
		this.auto = false;
		this.userAt = Date.now();
		this.apply();
	}

	/** The part of the viewport nothing covers, from its top left corner. */
	area(): { w: number; h: number } {
		return {
			w: Math.max(40, this.vp.clientWidth - this.inset.right),
			h: Math.max(40, this.vp.clientHeight - this.inset.bottom),
		};
	}

	/** Frame a stage rectangle in the uncovered part of the viewport. */
	frame(r: Rect, opts: { pad?: number; min?: number; max?: number; animate?: boolean } = {}): void {
		const { w: vw, h: vh } = this.area();
		if (vw < 40 || vh < 40) return;
		const pad = opts.pad ?? 24;
		const w = Math.max(1, r.x1 - r.x0);
		const h = Math.max(1, r.y1 - r.y0);
		const z = clamp(Math.min((vw - pad * 2) / w, (vh - pad * 2) / h), opts.min ?? this.minZoom, opts.max ?? this.maxZoom);
		const x = vw / 2 - ((r.x0 + r.x1) / 2) * z;
		const y = vh / 2 - ((r.y0 + r.y1) / 2) * z;
		this.animateTo(x, y, z, opts.animate === false ? 0 : 420);
	}

	/** The stage rectangle in view, in the uncovered part of the viewport: now, or from another view. */
	visible(at: View = this): Rect {
		const { w, h } = this.area();
		return { x0: -at.x / at.zoom, y0: -at.y / at.zoom, x1: (w - at.x) / at.zoom, y1: (h - at.y) / at.zoom };
	}

	/** The stage point at the middle of the viewport. */
	centre(at: View = this): Pt {
		const { w, h } = this.area();
		return { x: (w / 2 - at.x) / at.zoom, y: (h / 2 - at.y) / at.zoom };
	}

	/**
	 * Drag to pan (mouse or one finger), pinch to zoom (two fingers), wheel:
	 * a trackpad's two-finger scroll pans and its pinch (ctrl+wheel) zooms; a
	 * notched mouse wheel zooms, since a mouse has no other way to.
	 */
	attach(isInteractive: (t: HTMLElement) => boolean, onDoubleTapFloor: () => void): void {
		const vp = this.vp;
		const pts = new Map<number, Pt>();
		let start: { x: number; y: number; cx: number; cy: number; dist: number; zoom: number; left: number; top: number } | null = null;
		let moved = false;
		let suppress = false;
		let slop = 5;

		const mid = () => {
			const a = [...pts.values()];
			if (a.length === 1) return { x: a[0].x, y: a[0].y, dist: 0 };
			return { x: (a[0].x + a[1].x) / 2, y: (a[0].y + a[1].y) / 2, dist: Math.hypot(a[0].x - a[1].x, a[0].y - a[1].y) };
		};
		const begin = () => {
			const m = mid();
			const r = vp.getBoundingClientRect();
			start = { x: m.x, y: m.y, cx: this.x, cy: this.y, dist: m.dist, zoom: this.zoom, left: r.left, top: r.top };
		};

		vp.addEventListener("pointerdown", (e) => {
			if (e.button !== 0 && e.pointerType === "mouse") return;
			// a second finger always counts, wherever it lands: it is a pinch
			if (pts.size === 0 && isInteractive(e.target as HTMLElement)) return;
			pts.set(e.pointerId, { x: e.clientX, y: e.clientY });
			if (pts.size > 2) return;
			moved = pts.size === 2;
			// a fingertip wanders further than a mouse during a tap; past this it is a drag
			slop = e.pointerType === "mouse" ? 5 : 12;
			this.stop();
			begin();
		});
		vp.addEventListener("pointermove", (e) => {
			if (!pts.has(e.pointerId) || !start) return;
			pts.set(e.pointerId, { x: e.clientX, y: e.clientY });
			const m = mid();
			if (!moved && Math.hypot(m.x - start.x, m.y - start.y) < slop) return;
			if (!moved || !vp.hasPointerCapture(e.pointerId)) {
				moved = true;
				vp.classList.add("panning");
				try {
					vp.setPointerCapture(e.pointerId);
				} catch {
					// the pointer may already be gone
				}
			}
			let z = start.zoom;
			if (pts.size === 2 && start.dist > 0) z = clamp(start.zoom * (m.dist / start.dist), this.minZoom, this.maxZoom);
			// keep the stage point that was under the fingers' midpoint under it
			const sx = (start.x - start.left - start.cx) / start.zoom;
			const sy = (start.y - start.top - start.cy) / start.zoom;
			this.zoom = z;
			this.x = m.x - start.left - sx * z;
			this.y = m.y - start.top - sy * z;
			this.auto = false;
			this.userAt = Date.now();
			this.apply();
		});
		const end = (e: PointerEvent) => {
			if (!pts.delete(e.pointerId)) return;
			if (pts.size > 0) {
				begin();
				return;
			}
			start = null;
			vp.classList.remove("panning");
			if (moved) {
				suppress = true;
				window.setTimeout(() => (suppress = false), 60);
			}
			moved = false;
		};
		vp.addEventListener("pointerup", end);
		vp.addEventListener("pointercancel", end);
		// a drag that ends over a pod is not a click on it
		vp.addEventListener(
			"click",
			(e) => {
				if (!suppress) return;
				e.stopPropagation();
				e.preventDefault();
			},
			true,
		);
		vp.addEventListener(
			"wheel",
			(e) => {
				e.preventDefault();
				const px = e.deltaMode === 1 ? 16 : 1;
				const dx = e.deltaX * px;
				const dy = e.deltaY * px;
				const notched = e.deltaMode === 1 || (dx === 0 && Math.abs(dy) >= 50 && Number.isInteger(dy));
				if (e.ctrlKey || e.metaKey) this.zoomBy(Math.exp(-dy * 0.01), e.clientX, e.clientY);
				else if (notched && !e.shiftKey) this.zoomBy(Math.exp(-dy * 0.0022), e.clientX, e.clientY);
				else if (e.shiftKey && dx === 0) this.panBy(-dy, 0);
				else this.panBy(-dx, -dy);
			},
			{ passive: false },
		);
		vp.addEventListener("dblclick", (e) => {
			if (isInteractive(e.target as HTMLElement)) return;
			onDoubleTapFloor();
		});
	}
}

const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v));
