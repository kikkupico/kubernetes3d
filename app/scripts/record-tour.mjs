// Records the README tour GIFs: the whole room, the control-plane rack, node-1's rack,
// and back out, once at night and once by day, and uploads them to the
// kubernetes3d-media R2 bucket, served at https://media.kubernetes3d.com/.
// They live there, not in git, so re-recording does not grow the repo.
// Needs ffmpeg on the PATH and Wrangler logged in to the Cloudflare account.
//
//   pnpm record:tour             record and upload
//   pnpm record:tour --no-upload record only, and say where the GIFs are
//
// It starts its own Vite dev server, so the GIFs show the working tree as it is.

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

/** The tour: [jump strip button, how long to hold on it]. */
const SHOTS = [
	[null, 3000], // the whole room, as the page frames it
	["cp", 3500],
	["node-1", 3500],
	["*whole", 1500],
];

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
		const from = (Date.now() - started) / 1000;
		let length = 0;
		for (const [key, hold] of SHOTS) {
			if (key) await page.locator(`.jb[data-jump="${key}"]`).click();
			else await page.mouse.move(SIZE.width - 10, 10); // out of the way of any hover
			await page.waitForTimeout(hold);
			length += hold / 1000;
		}
		await ctx.close(); // finishes the video
		const video = join(work, theme, readdirSync(join(work, theme))[0]);
		const name = `tour-${theme}.gif`;
		const gif = join(work, name);
		const filter = `fps=${FPS},scale=${GIF_WIDTH}:-1:flags=lanczos,split[a][b];[a]palettegen=max_colors=128:stats_mode=diff[p];[b][p]paletteuse=dither=bayer:bayer_scale=5:diff_mode=rectangle`;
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
