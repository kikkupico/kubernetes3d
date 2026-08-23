// ============================================================ Braun widgets
//
// Thin builders over @ambientcss/css + @ambientcss/components. The physical
// lighting is the library's; the industrial design (matte graphite, one
// accent, smooth knobs, honest readouts, no faux ornament) is ours.
//
// Shared by the live rack (ui.ts) and the design-option studies (concepts.ts)
// so both are made of literally the same parts.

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
export function rocker(on: boolean, act: string, labelOn: string, labelOff: string, ariaLabel: string): string {
	const cls = ["ambx-control", "ambx-latch", "ambx-latch-sm", "amb-switch", "te-rocker"].filter(Boolean).join(" ");
	return `
	<button class="${cls}" type="button" role="switch" aria-checked="${on}" data-animate="ease" style="--ambx-percent:${on ? 1 : 0}" aria-label="${esc(ariaLabel)}" data-act="${esc(act)}">
		<div class="ambx-frame ambx-frame-panel" data-frame="panel"><span class="amb-switch-track amb-groove"></span></div>
		<div class="ambx-frame ambx-frame-actuator" data-frame="actuator"><span class="amb-switch-pill ambient amb-fillet amb-surface-convex"></span></div>
		<span class="io">${on ? labelOn : labelOff}</span>
	</button>`;
}

export interface KnobOpts {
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
export function knobHtml(opts: KnobOpts): string {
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
