// Records the README GIFs: the whole room, held still for a few seconds so its
// lamps blink and its traffic flows, once at night and once by day, and uploads them to the
// kubernetes3d-media R2 bucket, served at https://media.kubernetes3d.com/.
// They live there, not in git, so re-recording does not grow the repo.
// Needs ffmpeg on the PATH and Wrangler logged in to the Cloudflare account.
//
//   pnpm record:tour             record and upload
//   pnpm record:tour --no-upload record only, and say where the GIFs are
//
// It starts its own Vite dev server, so the GIFs show the working tree as it is.
// Only the room is recorded: the video is cropped to the iso viewport, and the
// overlays drawn over the room (zoom buttons, hint, scenario chip) are hidden,
// so a change to the shell around it does not call for a new recording.

import { execFileSync } from "node:child_process";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "@playwright/test";
import { createServer } from "vite";

const appDir = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const repoDir = resolve(appDir, "..");
const BUCKET = "kubernetes3d-media";
/** Short, so GitHub's image proxy picks up a new recording within minutes. */
const CACHE_CONTROL = "public, max-age=300";
const upload = !process.argv.includes("--no-upload");
const SIZE = { width: 1280, height: 824 };
const GIF_WIDTH = 640;
const FPS = 8;
/** Time for the demo stack to come up and traffic to flow before the tour starts. */
const SETTLE_MS = 9000;

/**
 * How long to hold on the whole room. No camera moves: a still room costs a
 * GIF only the pixels that change (lamps, pulses), so it stays small.
 */
const HOLD_MS = 5000;

const server = await createServer({ root: appDir, logLevel: "error", server: { host: "127.0.0.1", port: 0 } });
await server.listen();
const base = server.resolvedUrls?.local[0];
const work = mkdtempSync(join(tmpdir(), "k3d-tour-"));
const browser = await chromium.launch();

try {
	for (const theme of ["night", "day"]) {
		const ctx = await browser.newContext({ viewport: SIZE, recordVideo: { dir: join(work, theme), size: SIZE } });
		const started = Date.now();
		await ctx.addInitScript(() => {
			localStorage.setItem("k3d-about", "seen");
			localStorage.setItem("k3d-tips", "done");
		});
		const page = await ctx.newPage();
		await page.goto(`${base}?start=demo&theme=${theme}&seed=7`);
		await page.locator('.jb[data-jump="node-1"]').waitFor();
		await page.waitForTimeout(SETTLE_MS);
		// the room alone: no camera controls or hints over it, and the frame cut to its viewport
		await page.addStyleTag({ content: ".iso-hud,.iso-hint,.roomchip{visibility:hidden !important;}" });
		const box = await page.locator("#isoViewport").boundingBox();
		if (!box) throw new Error("no iso viewport to record");
		// whole pixels inside the viewport, even sizes for the encoder
		const x = Math.ceil(box.x), y = Math.ceil(box.y);
		const crop = `crop=${Math.floor((box.x + box.width - x) / 2) * 2}:${Math.floor((box.y + box.height - y) / 2) * 2}:${x}:${y}`;
		await page.mouse.move(2, 2); // out of the room, so nothing in it is hovered
		const from = (Date.now() - started) / 1000;
		await page.waitForTimeout(HOLD_MS);
		const length = HOLD_MS / 1000;
		await ctx.close(); // finishes the video
		const video = join(work, theme, readdirSync(join(work, theme))[0]);
		const name = `tour-${theme}.gif`;
		const gif = join(work, name);
		const filter = `${crop},fps=${FPS},scale=${GIF_WIDTH}:-1:flags=lanczos,split[a][b];[a]palettegen=max_colors=128:stats_mode=full[p];[b][p]paletteuse=dither=bayer:bayer_scale=5:diff_mode=rectangle`;
		execFileSync("ffmpeg", ["-v", "error", "-y", "-ss", from.toFixed(2), "-t", length.toFixed(2), "-i", video, "-vf", filter, gif]);
		if (upload) {
			execFileSync(
				"npx",
				["wrangler", "r2", "object", "put", `${BUCKET}/${name}`, "--remote", "--file", gif, "--content-type", "image/gif", "--cache-control", CACHE_CONTROL],
				{ cwd: repoDir, stdio: ["ignore", "ignore", "inherit"] },
			);
			console.log(`uploaded https://media.kubernetes3d.com/${name}`);
		} else {
			console.log(`wrote ${gif}`);
		}
	}
} finally {
	await browser.close();
	await server.close();
	if (upload) rmSync(work, { recursive: true, force: true });
}
