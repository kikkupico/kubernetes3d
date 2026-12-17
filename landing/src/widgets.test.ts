import { describe, expect, it } from "vitest";
import { btn, esc, holoSwitch, led, mdot, rocker, seg } from "./widgets";

describe("widgets", () => {
	it("escapes HTML special characters", () => {
		expect(esc(`a & b < c > "d"`)).toBe("a &amp; b &lt; c &gt; &quot;d&quot;");
		expect(esc("plain text")).toBe("plain text");
	});

	it("renders LEDs for off, coloured, and blinking states", () => {
		expect(led("")).toBe('<span class="amb-led amb-led-off"></span>');
		expect(led("g")).toBe('<span class="amb-led" style="--amb-led-color:var(--ok)"></span>');
		expect(led("a blink")).toBe('<span class="amb-led blink" style="--amb-led-color:var(--warn)"></span>');
		expect(led("r")).toBe('<span class="amb-led" style="--amb-led-color:var(--crit)"></span>');
	});

	it("renders mdot for off and coloured tokens", () => {
		expect(mdot("off")).toBe('<span class="mdot amb-led amb-led-off" style=""></span>');
		expect(mdot("var(--ok)", "margin:0")).toBe('<span class="mdot amb-led" style="--amb-led-color:var(--ok);margin:0"></span>');
	});

	it("renders meter segments", () => {
		expect(seg(false)).toBe('<span class="hseg amb-led-off"></span>');
		expect(seg(true)).toBe('<span class="hseg amb-led" style="--amb-led-color:var(--ink-dim)"></span>');
		expect(seg(true, "a")).toBe('<span class="hseg amb-led" style="--amb-led-color:var(--warn)"></span>');
		expect(seg(true, "r")).toBe('<span class="hseg amb-led" style="--amb-led-color:var(--crit)"></span>');
	});

	it("renders buttons with classes and escaped attributes", () => {
		const simple = btn("go");
		expect(simple).toContain('class="amb-button amb-groove te-btn"');
		expect(simple).toContain('type="button"');
		expect(simple).toContain(">go</span></button>");

		const full = btn("run", {
			act: 'exec|a&"b"',
			disabled: true,
			accent: true,
			on: true,
			tiny: true,
			title: "<tip>",
			ariaLabel: "label & more",
			ariaPressed: true,
			style: "width:10px",
			extraCls: "custom",
		});
		expect(full).toContain('class="amb-button amb-groove te-btn te-tiny te-accent is-on custom"');
		expect(full).toContain('data-act="exec|a&amp;&quot;b&quot;"');
		expect(full).toContain("disabled");
		expect(full).toContain('title="&lt;tip&gt;"');
		expect(full).toContain('aria-label="label &amp; more"');
		expect(full).toContain('aria-pressed="true"');
		expect(full).toContain('style="width:10px"');
	});

	it("renders rocker switches for on and off states", () => {
		const onHtml = rocker(true, "pwr|node-1", "ON", "OFF", "node power", { size: "md", thumb: "•", cls: "x", title: "toggle" });
		expect(onHtml).toContain('role="switch"');
		expect(onHtml).toContain('aria-checked="true"');
		expect(onHtml).toContain("--ambx-percent:1");
		expect(onHtml).toContain("ambx-latch-md");
		expect(onHtml).toContain("x");
		expect(onHtml).toContain('title="toggle"');
		expect(onHtml).toContain('<span class="io">ON</span>');
		expect(onHtml).toContain(">•</span>");

		const offHtml = rocker(false, "pwr|node-1", "ON", "OFF", "node power");
		expect(offHtml).toContain('aria-checked="false"');
		expect(offHtml).toContain("--ambx-percent:0");
		expect(offHtml).toContain("ambx-latch-sm");
		expect(offHtml).toContain('<span class="io">OFF</span>');
	});

	it("renders holoSwitch for on and off states", () => {
		expect(holoSwitch(true, "pulses", "show requests")).toBe(
			'<button class="holosw on" type="button" role="switch" aria-checked="true" aria-label="show requests" data-act="pulses"><span class="hstrack"></span><span class="hsdot"></span></button>',
		);
		expect(holoSwitch(false, "pulses", 'a "b"')).toContain('class="holosw "');
		expect(holoSwitch(false, "pulses", 'a "b"')).toContain('aria-checked="false"');
		expect(holoSwitch(false, "pulses", 'a "b"')).toContain('aria-label="a &quot;b&quot;"');
	});
});
