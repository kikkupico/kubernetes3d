/**
 * The cluster as an ensemble: every running pod is a tape loop playing on its
 * deck. Pods sharing an image share a loop pattern — more replicas means more
 * copies of the same line playing in sync, like a section of violins reading
 * the same part. A rolling update doesn't retune anything: the old image's
 * bus rings out while the new image's bus fades in, because that's just what
 * happens to pod-per-image voice counts during a rollout.
 *
 * Loops are literally MIDI-shaped: a seeded step sequence of 0–127 note
 * numbers + velocities, played through a couple of subtractive-synth voices.
 * No samples, no Web MIDI device — just note data driving oscillators.
 */

export type Patch = "strings" | "bass";

export interface AudioPod {
	name: string;
	image: string;
	patch: Patch;
	/** Audible = tape is actually rolling (pod Ready). Anything else is silent. */
	ready: boolean;
}

interface Step {
	midi: number | null;
	vel: number;
}

interface Voice {
	gain: GainNode;
	panner: StereoPannerNode;
	detuneCents: number;
	timingOffsetSec: number;
	audible: boolean;
	/** ctx time until which this dying voice still gets notes triggered, so it can ring out. */
	releaseUntil: number;
	removeTimer: number | undefined;
}

interface Bus {
	image: string;
	patch: Patch;
	pattern: Step[];
	stepDur: number;
	cursor: number;
	stepIdx: number;
	gain: GainNode;
	voices: Map<string, Voice>;
	tailTimer: number | undefined;
}

const BUS_LEVEL = 0.5;
const VOICE_BASE = 0.34;
const LOOKAHEAD_SEC = 0.15;
const TICK_MS = 50;
const TAIL_SEC = 2.6;
/** How long a voice keeps ringing (notes still fire) after its pod stops being Ready — the actual crossfade. */
const RELEASE_SEC = 2;
const DROP_DELAY_MS = RELEASE_SEC * 1000 + 300;

let ctx: AudioContext | undefined;
let master: GainNode | undefined;
let schedulerTimer: number | undefined;
let enabled = false;
const buses = new Map<string, Bus>();

function mulberry32(seed: number): () => number {
	let a = seed | 0;
	return () => {
		a = (a + 0x6d2b79f5) | 0;
		let t = Math.imul(a ^ (a >>> 15), 1 | a);
		t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
}

function hashOf(s: string): number {
	let h = 0;
	for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) | 0;
	return Math.abs(h);
}

const STRINGS_ROOTS = [64, 67, 69, 71, 72];
const STRINGS_SCALE = [0, 3, 5, 7, 10]; // minor pentatonic
const BASS_ROOTS = [36, 38, 40, 41, 43];
const BASS_SCALE = [0, 3, 5, 7];

/** An 8-step MIDI sequence, seeded from the image name so a version bump audibly changes the loop. */
function generatePattern(image: string, patch: Patch): Step[] {
	const rng = mulberry32(hashOf(`${patch}:${image}`));
	const roots = patch === "strings" ? STRINGS_ROOTS : BASS_ROOTS;
	const scale = patch === "strings" ? STRINGS_SCALE : BASS_SCALE;
	const root = roots[Math.floor(rng() * roots.length)];
	const restProb = patch === "strings" ? 0.22 : 0.42;
	const steps: Step[] = [];
	for (let i = 0; i < 8; i++) {
		const rest = i > 0 && rng() < restProb;
		if (rest) {
			steps.push({ midi: null, vel: 0 });
			continue;
		}
		const degree = scale[Math.floor(rng() * scale.length)];
		const octave = patch === "strings" && rng() < 0.15 ? 12 : 0;
		steps.push({ midi: root + degree + octave, vel: 0.6 + rng() * 0.4 });
	}
	return steps;
}

function stepDurFor(patch: Patch): number {
	return patch === "strings" ? 0.4 : 0.2; // 3.2s vs 1.6s loop — bass runs the line twice per string loop
}

function ensureCtx(): AudioContext {
	if (!ctx) {
		ctx = new (window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext)();
		const compressor = ctx.createDynamicsCompressor();
		compressor.connect(ctx.destination);
		master = ctx.createGain();
		master.gain.value = 0;
		master.connect(compressor);
	}
	return ctx;
}

export function isListening(): boolean {
	return enabled;
}

/** Must be called from a user gesture (browser autoplay policy). */
export async function toggleListening(): Promise<boolean> {
	const c = ensureCtx();
	if (c.state === "suspended") await c.resume();
	enabled = !enabled;
	if (enabled) {
		master!.gain.cancelScheduledValues(c.currentTime);
		master!.gain.linearRampToValueAtTime(1, c.currentTime + 0.4);
		startScheduler();
	} else {
		master!.gain.cancelScheduledValues(c.currentTime);
		master!.gain.linearRampToValueAtTime(0, c.currentTime + 0.25);
		window.setTimeout(stopAll, 300);
	}
	return enabled;
}

function stopAll(): void {
	if (schedulerTimer !== undefined) {
		window.clearInterval(schedulerTimer);
		schedulerTimer = undefined;
	}
	for (const bus of buses.values()) {
		if (bus.tailTimer !== undefined) window.clearTimeout(bus.tailTimer);
		for (const v of bus.voices.values()) {
			if (v.removeTimer !== undefined) window.clearTimeout(v.removeTimer);
			v.gain.disconnect();
			v.panner.disconnect();
		}
		bus.gain.disconnect();
	}
	buses.clear();
}

function ensureBus(image: string, patch: Patch): Bus {
	let bus = buses.get(image);
	if (bus) {
		if (bus.tailTimer !== undefined) {
			window.clearTimeout(bus.tailTimer);
			bus.tailTimer = undefined;
			bus.gain.gain.cancelScheduledValues(ctx!.currentTime);
			bus.gain.gain.linearRampToValueAtTime(BUS_LEVEL, ctx!.currentTime + 0.3);
		}
		return bus;
	}
	const c = ctx!;
	const gain = c.createGain();
	gain.gain.value = BUS_LEVEL;
	gain.connect(master!);
	bus = {
		image,
		patch,
		pattern: generatePattern(image, patch),
		stepDur: stepDurFor(patch),
		cursor: c.currentTime,
		stepIdx: 0,
		gain,
		voices: new Map(),
		tailTimer: undefined,
	};
	buses.set(image, bus);
	return bus;
}

function retargetVoiceLevels(bus: Bus): void {
	const c = ctx!;
	const audibleCount = [...bus.voices.values()].filter((v) => v.audible).length || 1;
	const target = VOICE_BASE / Math.sqrt(audibleCount);
	for (const v of bus.voices.values()) {
		if (!v.audible) continue;
		v.gain.gain.cancelScheduledValues(c.currentTime);
		v.gain.gain.linearRampToValueAtTime(target, c.currentTime + 0.15);
	}
}

function ensureVoice(bus: Bus, podName: string): Voice {
	let v = bus.voices.get(podName);
	if (v) return v;
	const c = ctx!;
	const rng = mulberry32(hashOf(podName));
	const spread = bus.voices.size; // rough index for spread before this voice is inserted
	const detuneCents = Math.round((rng() * 2 - 1) * 9);
	const pan = Math.max(-0.7, Math.min(0.7, ((spread % 5) - 2) / 3 + (rng() * 0.2 - 0.1)));
	const panner = c.createStereoPanner();
	panner.pan.value = pan;
	panner.connect(bus.gain);
	const gain = c.createGain();
	gain.gain.value = 0;
	gain.connect(panner);
	v = { gain, panner, detuneCents, timingOffsetSec: rng() * 0.012, audible: false, releaseUntil: 0, removeTimer: undefined };
	bus.voices.set(podName, v);
	return v;
}

/** Idempotent: a repeated call with the same state is a no-op, so it's safe to call on every sim change. */
function setVoiceAudible(bus: Bus, podName: string, audible: boolean): void {
	const v = ensureVoice(bus, podName);
	if (v.audible === audible) return;
	const c = ctx!;
	v.audible = audible;
	if (audible) {
		if (v.removeTimer !== undefined) {
			window.clearTimeout(v.removeTimer);
			v.removeTimer = undefined;
		}
		v.releaseUntil = 0;
	} else {
		// keep triggering notes through the release window — a real crossfade,
		// not a fader yank — then the gain ramp below carries the tail out.
		v.releaseUntil = c.currentTime + RELEASE_SEC;
		v.gain.gain.cancelScheduledValues(c.currentTime);
		v.gain.gain.linearRampToValueAtTime(0, c.currentTime + RELEASE_SEC);
	}
	retargetVoiceLevels(bus);
}

/** Arms a hard delete for a voice whose pod is entirely gone, once its release tail has had time to ring out. */
function dropVoice(bus: Bus, podName: string): void {
	const v = bus.voices.get(podName);
	if (!v || v.removeTimer !== undefined) return;
	v.removeTimer = window.setTimeout(() => {
		bus.voices.delete(podName);
		v.gain.disconnect();
		v.panner.disconnect();
		retargetVoiceLevels(bus);
	}, DROP_DELAY_MS);
}

function startBusTail(bus: Bus): void {
	if (bus.tailTimer !== undefined) return;
	const c = ctx!;
	bus.gain.gain.cancelScheduledValues(c.currentTime);
	bus.gain.gain.linearRampToValueAtTime(0, c.currentTime + TAIL_SEC);
	bus.tailTimer = window.setTimeout(() => {
		buses.delete(bus.image);
		for (const podName of [...bus.voices.keys()]) dropVoice(bus, podName);
		window.setTimeout(() => bus.gain.disconnect(), 1000);
	}, TAIL_SEC * 1000 + 200);
}

/** Trigger one synth note. A fresh oscillator per note, not a retuned drone — real attack/decay per note. */
function triggerNote(bus: Bus, v: Voice, midi: number, vel: number, time: number, dur: number): void {
	const c = ctx!;
	const freq = 440 * Math.pow(2, (midi - 69) / 12);
	const startAt = time + v.timingOffsetSec;
	const env = c.createGain();
	env.gain.setValueAtTime(0, startAt);
	const filter = c.createBiquadFilter();
	filter.type = "lowpass";
	env.connect(v.gain);
	filter.connect(env);

	if (bus.patch === "strings") {
		const peak = vel * 0.9;
		env.gain.linearRampToValueAtTime(peak, startAt + 0.09);
		env.gain.linearRampToValueAtTime(peak * 0.65, startAt + 0.24);
		const releaseAt = startAt + dur;
		env.gain.setValueAtTime(peak * 0.65, releaseAt);
		env.gain.linearRampToValueAtTime(0, releaseAt + 0.4);
		filter.frequency.value = 2300;
		filter.Q.value = 0.6;
		// two detuned saws for chorus width, each pre-attenuated so the pair sums
		// to roughly one voice's worth of level going into the filter/envelope
		for (const detOffset of [0, 4]) {
			const osc = c.createOscillator();
			osc.type = "sawtooth";
			osc.frequency.value = freq;
			osc.detune.value = v.detuneCents + detOffset;
			const mix = c.createGain();
			mix.gain.value = 0.5;
			osc.connect(mix);
			mix.connect(filter);
			osc.start(startAt);
			osc.stop(releaseAt + 0.45);
		}
	} else {
		const peak = vel;
		env.gain.linearRampToValueAtTime(peak, startAt + 0.008);
		env.gain.linearRampToValueAtTime(peak * 0.55, startAt + 0.1);
		const releaseAt = startAt + dur;
		env.gain.setValueAtTime(peak * 0.55, releaseAt);
		env.gain.linearRampToValueAtTime(0, releaseAt + 0.12);
		filter.frequency.value = 950;
		filter.Q.value = 0.8;
		const osc = c.createOscillator();
		osc.type = "square";
		osc.frequency.value = freq;
		osc.detune.value = v.detuneCents * 0.5;
		osc.connect(filter);
		osc.start(startAt);
		osc.stop(releaseAt + 0.17);
	}
}

function tickBus(bus: Bus): void {
	const c = ctx!;
	if (bus.cursor < c.currentTime) bus.cursor = c.currentTime;
	const horizon = c.currentTime + LOOKAHEAD_SEC;
	const sustain = bus.patch === "strings" ? bus.stepDur * 1.6 : bus.stepDur * 0.55;
	while (bus.cursor < horizon) {
		const step = bus.pattern[bus.stepIdx];
		if (step.midi !== null) {
			for (const v of bus.voices.values()) {
				if (v.audible || c.currentTime < v.releaseUntil) triggerNote(bus, v, step.midi, step.vel, bus.cursor, sustain);
			}
		}
		bus.cursor += bus.stepDur;
		bus.stepIdx = (bus.stepIdx + 1) % bus.pattern.length;
	}
}

function startScheduler(): void {
	if (schedulerTimer !== undefined) return;
	schedulerTimer = window.setInterval(() => {
		if (!enabled) return;
		for (const bus of buses.values()) tickBus(bus);
	}, TICK_MS);
}

/** Cheap idempotent diff: call as often as you like, on every sim change. No-ops unless listening. */
export function syncAudio(pods: AudioPod[]): void {
	if (!enabled || !ctx) return;
	const allNames = new Set(pods.map((p) => p.name));
	const readyByImage = new Map<string, { patch: Patch; names: Set<string> }>();
	for (const p of pods) {
		if (!p.ready) continue;
		let g = readyByImage.get(p.image);
		if (!g) {
			g = { patch: p.patch, names: new Set() };
			readyByImage.set(p.image, g);
		}
		g.names.add(p.name);
	}
	// make sure every image with a ready pod has a live bus before the pass below
	for (const [image, { patch }] of readyByImage) ensureBus(image, patch);
	// then walk every existing bus (not just this tick's ready ones) so a bus
	// whose pods all went unready/away still gets its voices faded and dropped
	for (const [image, bus] of buses) {
		const ready = readyByImage.get(image)?.names ?? new Set<string>();
		for (const name of ready) setVoiceAudible(bus, name, true);
		for (const name of [...bus.voices.keys()]) {
			if (ready.has(name)) continue;
			setVoiceAudible(bus, name, false);
			if (!allNames.has(name)) dropVoice(bus, name);
		}
		if (ready.size === 0) startBusTail(bus);
	}
}
