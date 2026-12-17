import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	Camera,
	K,
	P,
	ZOOM_MAX,
	ZOOM_MIN,
	add,
	dirP,
	faceMatrix,
	onFace,
	rectOf,
	scale,
	setOrigin,
	union,
	v3,
	type Face,
} from "./iso";

describe("iso math", () => {
	beforeEach(() => {
		setOrigin(0, 0);
	});

	it("constructs, adds, and scales 3D vectors", () => {
		expect(v3(1, 2, 3)).toEqual({ x: 1, y: 2, z: 3 });
		expect(add(v3(1, 2, 3), v3(4, -1, 2))).toEqual({ x: 5, y: 1, z: 5 });
		expect(scale(v3(2, -3, 4), 2.5)).toEqual({ x: 5, y: -7.5, z: 10 });
	});

	it("projects directions and points with setOrigin", () => {
		expect(K).toBeCloseTo(Math.tan((20 * Math.PI) / 180), 10);
		expect(dirP(v3(10, 0, 0))).toEqual({ x: 10, y: 10 * K });
		expect(dirP(v3(0, 10, 0))).toEqual({ x: 0, y: -10 });
		expect(dirP(v3(0, 0, 10))).toEqual({ x: 10, y: -10 * K });

		setOrigin(100, 200);
		expect(P(v3(0, 0, 0))).toEqual({ x: 100, y: 200 });
		expect(P(v3(10, 5, 2))).toEqual({
			x: 100 + 12,
			y: 200 + K * 10 - K * 2 - 5,
		});
	});

	it("computes points on a face and CSS matrix", () => {
		const face: Face = {
			o: v3(10, 20, 30),
			u: v3(1, 0, 0),
			v: v3(0, -1, 0),
		};
		expect(onFace(face, 5, 10)).toEqual({ x: 15, y: 10, z: 30 });

		setOrigin(50, 60);
		const m = faceMatrix(face);
		expect(m).toMatch(/^matrix\(/);
		// a = dirP(1,0,0) = (1, K), c = dirP(0,-1,0) = (0, 1)
		const n = (x: number) => +x.toFixed(4);
		const e = P(face.o);
		expect(m).toBe(`matrix(1, ${n(K)}, 0, 1, ${n(e.x)}, ${n(e.y)})`);
	});

	it("computes bounding rectangles and unions", () => {
		const r = rectOf([
			{ x: 10, y: -5 },
			{ x: -3, y: 20 },
			{ x: 4, y: 8 },
		]);
		expect(r).toEqual({ x0: -3, y0: -5, x1: 10, y1: 20 });

		expect(union({ x0: 0, y0: 5, x1: 10, y1: 15 }, { x0: -4, y0: 10, x1: 8, y1: 25 })).toEqual({
			x0: -4,
			y0: 5,
			x1: 10,
			y1: 25,
		});
	});
});

describe("Camera", () => {
	let vp: HTMLElement;
	let stage: HTMLElement;
	let onMove: ReturnType<typeof vi.fn<() => void>>;

	beforeEach(() => {
		vi.useFakeTimers();
		vp = document.createElement("div");
		stage = document.createElement("div");
		vp.appendChild(stage);
		document.body.appendChild(vp);

		Object.defineProperty(vp, "clientWidth", { value: 800, configurable: true });
		Object.defineProperty(vp, "clientHeight", { value: 600, configurable: true });
		vi.spyOn(vp, "getBoundingClientRect").mockReturnValue({
			left: 10,
			top: 20,
			width: 800,
			height: 600,
			right: 810,
			bottom: 620,
			x: 10,
			y: 20,
			toJSON: () => ({}),
		});

		// jsdom does not implement pointer capture
		vp.hasPointerCapture = vi.fn(() => false);
		vp.setPointerCapture = vi.fn();

		onMove = vi.fn<() => void>();
	});

	afterEach(() => {
		vi.useRealTimers();
		vp.remove();
	});

	it("applies transforms, pans, zooms, and computes visible/centre", () => {
		const cam = new Camera(vp, stage, onMove, true);
		expect(cam.minZoom).toBe(ZOOM_MIN);
		expect(cam.maxZoom).toBe(ZOOM_MAX);
		expect(cam.auto).toBe(true);

		cam.panBy(50, -30);
		expect(cam.x).toBe(50);
		expect(cam.y).toBe(-30);
		expect(cam.auto).toBe(false);
		expect(stage.style.transform).toMatch(/^translate\(50px, -30px\) scale\(1(\.0000)?\)$/);
		expect(onMove).toHaveBeenCalledTimes(1);

		// Visible rect and centre
		expect(cam.visible()).toEqual({ x0: -50, y0: 30, x1: 750, y1: 630 });
		expect(cam.centre()).toEqual({ x: 350, y: 330 });

		// Zoom about viewport centre
		cam.zoomBy(2);
		expect(cam.zoom).toBe(2);
		// Clamping at maxZoom
		cam.zoomBy(10);
		expect(cam.zoom).toBe(cam.maxZoom);
		// Clamping at minZoom
		cam.zoomBy(0.001);
		expect(cam.zoom).toBe(cam.minZoom);
	});

	it("frames a rectangle respecting insets and padding", () => {
		const cam = new Camera(vp, stage, onMove, true);
		cam.inset = { right: 200, bottom: 100 };
		expect(cam.area()).toEqual({ w: 600, h: 500 });

		cam.frame({ x0: 0, y0: 0, x1: 300, y1: 200 }, { pad: 50, animate: false });
		// (600 - 100) / 300 = 1.6667, (500 - 100) / 200 = 2.0 => min = 1.6667
		expect(cam.zoom).toBeCloseTo(500 / 300, 4);
		expect(cam.centre().x).toBeCloseTo(150, 1);
		expect(cam.centre().y).toBeCloseTo(100, 1);
	});

	it("triggers repaint class after zoom settles", () => {
		const rafCallbacks: FrameRequestCallback[] = [];
		const rafSpy = vi.spyOn(window, "requestAnimationFrame").mockImplementation((cb) => {
			rafCallbacks.push(cb);
			return rafCallbacks.length;
		});

		const cam = new Camera(vp, stage, onMove, true);
		cam.zoomBy(1.5);
		expect(stage.classList.contains("repaint")).toBe(false);

		vi.advanceTimersByTime(220);
		expect(stage.classList.contains("repaint")).toBe(true);

		// Two nested rAFs clear the class
		rafCallbacks.shift()?.(0);
		expect(stage.classList.contains("repaint")).toBe(true);
		rafCallbacks.shift()?.(16);
		expect(stage.classList.contains("repaint")).toBe(false);

		rafSpy.mockRestore();
	});

	it("animates smoothly when reduceMotion is false and can be stopped", () => {
		const rafCallbacks: FrameRequestCallback[] = [];
		const rafSpy = vi.spyOn(window, "requestAnimationFrame").mockImplementation((cb) => {
			rafCallbacks.push(cb);
			return rafCallbacks.length;
		});
		const cafSpy = vi.spyOn(window, "cancelAnimationFrame").mockImplementation(() => {});
		vi.spyOn(performance, "now").mockReturnValue(1000);

		const cam = new Camera(vp, stage, onMove, false);
		cam.animateTo(100, 200, 1.5, 400);
		expect(rafCallbacks.length).toBe(1);

		// Halfway step
		rafCallbacks.shift()?.(1200);
		expect(cam.x).toBeGreaterThan(0);
		expect(cam.x).toBeLessThan(100);
		expect(cam.zoom).toBeGreaterThan(1);
		expect(cam.zoom).toBeLessThan(1.5);

		// Final step
		rafCallbacks.shift()?.(1400);
		expect(cam.x).toBeCloseTo(100, 4);
		expect(cam.y).toBeCloseTo(200, 4);
		expect(cam.zoom).toBeCloseTo(1.5, 4);

		// Starting another animation and stopping it cancels rAF
		cam.animateTo(0, 0, 1, 400);
		cam.stop();
		expect(cafSpy).toHaveBeenCalled();

		rafSpy.mockRestore();
		cafSpy.mockRestore();
	});

	it("handles pointer drag, wheel pan/zoom, and dblclick via attach()", () => {
		const cam = new Camera(vp, stage, onMove, true);
		const onDoubleTap = vi.fn();
		const interactiveBtn = document.createElement("button");
		vp.appendChild(interactiveBtn);

		cam.attach((t) => t.tagName === "BUTTON", onDoubleTap);

		// Double-click on floor triggers callback, on button does not
		interactiveBtn.dispatchEvent(new MouseEvent("dblclick", { bubbles: true }));
		expect(onDoubleTap).not.toHaveBeenCalled();
		vp.dispatchEvent(new MouseEvent("dblclick", { bubbles: true }));
		expect(onDoubleTap).toHaveBeenCalledTimes(1);

		// Wheel pan (trackpad)
		const xBefore = cam.x;
		const yBefore = cam.y;
		vp.dispatchEvent(new WheelEvent("wheel", { deltaX: 10, deltaY: 20, cancelable: true }));
		expect(cam.x).toBe(xBefore - 10);
		expect(cam.y).toBe(yBefore - 20);

		// Shift+wheel horizontal pan
		const xBeforeShift = cam.x;
		vp.dispatchEvent(new WheelEvent("wheel", { deltaX: 0, deltaY: 15, shiftKey: true, cancelable: true }));
		expect(cam.x).toBe(xBeforeShift - 15);

		// Ctrl+wheel zoom
		const zoomBefore = cam.zoom;
		vp.dispatchEvent(new WheelEvent("wheel", { deltaY: -10, ctrlKey: true, clientX: 410, clientY: 320, cancelable: true }));
		expect(cam.zoom).toBeGreaterThan(zoomBefore);

		// Notched mouse wheel zoom (integer deltaY >= 50)
		const zoomBeforeNotch = cam.zoom;
		vp.dispatchEvent(new WheelEvent("wheel", { deltaY: -100, clientX: 410, clientY: 320, cancelable: true }));
		expect(cam.zoom).toBeGreaterThan(zoomBeforeNotch);

		// Pointer drag pans and suppresses subsequent click
		const makePtr = (type: string, init: Record<string, unknown>) => {
			const ev = new Event(type, { bubbles: true, cancelable: true });
			Object.assign(ev, { button: 0, pointerType: "mouse", pointerId: 1, clientX: 0, clientY: 0, ...init });
			return ev;
		};

		const dragStartX = cam.x;
		vp.dispatchEvent(makePtr("pointerdown", { clientX: 100, clientY: 100 }));
		vp.dispatchEvent(makePtr("pointermove", { clientX: 140, clientY: 120 }));
		expect(vp.classList.contains("panning")).toBe(true);
		expect(cam.x).not.toBe(dragStartX);
		vp.dispatchEvent(makePtr("pointerup", { clientX: 140, clientY: 120 }));
		expect(vp.classList.contains("panning")).toBe(false);

		const clickEv = new MouseEvent("click", { bubbles: true, cancelable: true });
		stage.dispatchEvent(clickEv);
		expect(clickEv.defaultPrevented).toBe(true);

		// After 60ms, click is no longer suppressed
		vi.advanceTimersByTime(60);
		const clickEv2 = new MouseEvent("click", { bubbles: true, cancelable: true });
		stage.dispatchEvent(clickEv2);
		expect(clickEv2.defaultPrevented).toBe(false);
	});
});
