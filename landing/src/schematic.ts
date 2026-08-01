// ==========================================================================
// schematic primitives — the vocabulary for anything behind a panel
//
// The front of the machine is a metaphor. Behind a plate there is no metaphor
// at all, so what is drawn back there needs its own kit: a graphite substrate,
// nickel traces, chip bodies a shade lighter than the board, silkscreen
// legends in one grey, and the accent reserved for whatever is carrying
// something right now.
//
// These are primitives only — a chip is a chip. The drawings themselves live
// with whatever they belong to: the app's internals in ui.ts, the design
// studies in panels.ts.
// ==========================================================================

import { esc } from "./widgets";

const n = (x: number): string => x.toFixed(1);

/** Silkscreen: the legend printed on the board itself. */
export function silk(x: number, y: number, s: string, anchor: "start" | "middle" | "end" = "start"): string {
	return `<text class="silk" x="${x}" y="${y}" text-anchor="${anchor}">${esc(s)}</text>`;
}

/** A value read off the running machine, in the readout face. */
export function val(x: number, y: number, s: string, anchor: "start" | "middle" | "end" = "start"): string {
	return `<text class="sval" x="${x}" y="${y}" text-anchor="${anchor}">${esc(s)}</text>`;
}

/** A dual-in-line chip: body, notch, legs down both sides, part number on top. */
export function ic(x: number, y: number, w: number, h: number, name: string, live = false): string {
	const legs = Math.max(2, Math.round(w / 13));
	const pitch = w / legs;
	const pins = Array.from({ length: legs }, (_, i) => {
		const px = x + pitch * (i + 0.5) - 2;
		return `<rect class="leg" x="${n(px)}" y="${n(y - 4)}" width="4" height="4"/>
		        <rect class="leg" x="${n(px)}" y="${n(y + h)}" width="4" height="4"/>`;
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
export function trace(d: string, live = false, w = 2): string {
	return `<path class="trace ${live ? "live" : ""}" d="${d}" stroke-width="${w}"/>`;
}

export function pad(x: number, y: number, live = false, r = 3.4): string {
	return `<circle class="pad ${live ? "live" : ""}" cx="${x}" cy="${y}" r="${r}"/>`;
}

/** The captive screws that hold a plate on, and the reason it can come off. */
export const screws = `<i class="scr tl"></i><i class="scr tr"></i><i class="scr bl"></i><i class="scr br"></i>`;
