// ============================================================ Braun widgets
//
// Thin builders over @ambientcss/css + @ambientcss/components. The physical
// lighting is the library's; the industrial design (matte graphite, one
// accent, smooth knobs, honest readouts, no faux ornament) is ours.


/** A display: ambientcss's gloss, black, with the room's window in it (see light.css). */
export const GLASS = "ambient amb-surface amb-mat-shiny";

export const esc = (s: string): string =>
	s.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]!);

const LED_COLOR: Record<string, string> = { g: "var(--ok)", a: "var(--warn)", r: "var(--crit)" };
const SEG_COLOR: Record<string, string> = { g: "var(--ink-dim)", a: "var(--warn)", r: "var(--crit)" };

/** `.amb-led`, coloured via --amb-led-color; state string like "g" / "a blink" / "". */
export function led(state: string): string {
	const parts = state.trim().split(/\s+/).filter(Boolean);
	const colorKey = parts.find((p) => p in LED_COLOR);
	const blink = parts.includes("blink");
	const style = colorKey ? ` style="--amb-led-color:${LED_COLOR[colorKey]}"` : "";
	const cls = ["amb-led", colorKey ? "" : "amb-led-off", blink ? "blink" : ""].filter(Boolean).join(" ");
	return `<span class="${cls}"${style}></span>`;
}

/** A named status dot for a unit header. Pass a colour token, or "off". */
export function mdot(colorVar: string, extraStyle = ""): string {
	if (colorVar === "off") return `<span class="mdot amb-led amb-led-off" style="${extraStyle}"></span>`;
	return `<span class="mdot amb-led" style="--amb-led-color:${colorVar};${extraStyle}"></span>`;
}

/** One meter segment. */
export function seg(on: boolean, level: "g" | "a" | "r" = "g"): string {
	return on
		? `<span class="hseg amb-led" style="--amb-led-color:${SEG_COLOR[level]}"></span>`
		: `<span class="hseg amb-led-off"></span>`;
}

export interface BtnOpts {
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
export function btn(inner: string, opts: BtnOpts = {}): string {
	const cls = [
		"amb-button",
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
	return `<button class="${cls}" type="button" ${attrs}><span class="amb-button-cap ambient amb-fillet amb-surface">${inner}</span></button>`;
}

/** `.amb-switch`: a Braun slide switch (pill glides in a recessed track).
 *  Built on the `AmbientLatch` mechanism: the root carries `--ambx-percent`
 *  and the track/pill parts sit in `[data-frame]` wrappers the mechanism
 *  positions — there is no more `.amb-switch-on` state class. */
export function rocker(
	on: boolean,
	act: string,
	labelOn: string,
	labelOff: string,
	ariaLabel: string,
	opts: { size?: "sm" | "md"; thumb?: string; cls?: string; title?: string } = {},
): string {
	const cls = ["ambx-control", "ambx-latch", `ambx-latch-${opts.size ?? "sm"}`, "amb-switch", "te-rocker", opts.cls].filter(Boolean).join(" ");
	return `
	<button class="${cls}" type="button" role="switch" aria-checked="${on}" data-animate="ease" style="--ambx-percent:${on ? 1 : 0}" aria-label="${esc(ariaLabel)}" ${opts.title ? `title="${esc(opts.title)}"` : ""} data-act="${esc(act)}">
		<div class="ambx-frame ambx-frame-panel" data-frame="panel"><span class="amb-switch-track ambient amb-surface"></span></div>
		<div class="ambx-frame ambx-frame-actuator" data-frame="actuator"><span class="amb-switch-pill ambient amb-fillet amb-surface-convex">${opts.thumb ?? ""}</span></div>
		<span class="io">${on ? labelOn : labelOff}</span>
	</button>`;
}

/**
 * A switch drawn in light, for the halos: settings of the simulation, not
 * hardware in the room. An outlined track, and a dot that glows when on.
 */
export function holoSwitch(on: boolean, act: string, ariaLabel: string): string {
	return `<button class="holosw ${on ? "on" : ""}" type="button" role="switch" aria-checked="${on}" aria-label="${esc(ariaLabel)}" data-act="${esc(act)}"><span class="hstrack"></span><span class="hsdot"></span></button>`;
}
