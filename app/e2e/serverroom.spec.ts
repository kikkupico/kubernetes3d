import { expect, test, type Page } from "@playwright/test";

async function skipWelcomeModal(page: Page): Promise<void> {
	await page.addInitScript(() => {
		localStorage.setItem("k3d-about", "seen");
	});
}

test.describe("kubernetes3d server room", () => {
	test("boots playground with running pods, zero console errors, and interactive kubectl panel", async ({ page }) => {
		await skipWelcomeModal(page);
		const pageErrors: string[] = [];
		page.on("pageerror", (err) => pageErrors.push(err.message));

		await page.goto("/");

		// Loader fades out and page marks itself ready
		await expect(page.locator("html")).toHaveClass(/\bready\b/, { timeout: 15_000 });
		await expect(page.getByRole("heading", { name: "kubernetes3d" })).toBeVisible();
		await expect(page.locator("#scenariosCap")).toContainText("playground");

		// Wait for web and api pods to appear in the server room
		const webPod = page.locator('[data-sel^="web-"]').first();
		const apiPod = page.locator('[data-sel^="api-"]').first();
		await expect(webPod).toBeVisible({ timeout: 15_000 });
		await expect(apiPod).toBeVisible({ timeout: 15_000 });

		// Switch kubectl readout tabs: get pods -> get rs -> get events
		await page.locator('[data-act="readout|rs"]').click();
		await expect(page.locator('[data-act="readout|rs"]')).toHaveAttribute("aria-selected", "true");
		await page.locator('[data-act="readout|events"]').click();
		await expect(page.locator('[data-act="readout|events"]')).toHaveAttribute("aria-selected", "true");
		await page.locator('[data-act="readout|pods"]').click();
		await expect(page.locator('[data-act="readout|pods"]')).toHaveAttribute("aria-selected", "true");

		expect(pageErrors).toEqual([]);
	});

	test("toggles theme between night and day and respects ?theme=day", async ({ page }) => {
		await skipWelcomeModal(page);
		await page.goto("/?theme=day");
		await expect(page.locator("html")).toHaveClass(/\bready\b/, { timeout: 15_000 });
		await expect(page.locator("body")).toHaveAttribute("data-theme", "day");

		const themeSwitch = page.locator("#themeToggle button");
		await expect(themeSwitch).toBeVisible();
		await themeSwitch.click();
		await expect(page.locator("body")).toHaveAttribute("data-theme", "night");
		expect(await page.evaluate(() => localStorage.getItem("k3d-theme"))).toBe("night");
	});

	test("shows welcome help dialog on first visit, navigates tabs, closes, and reopens via ?", async ({ page }) => {
		await page.goto("/");
		await expect(page.locator("html")).toHaveClass(/\bready\b/, { timeout: 15_000 });

		// First visit opens the about dialog automatically
		const helpModal = page.locator("#helpModal");
		await expect(helpModal).toBeVisible();
		await expect(page.locator("#helppane-about")).toBeVisible();
		await expect(page.locator("#helppane-read")).toBeHidden();

		await page.locator("#helptab-read").click();
		await expect(page.locator("#helppane-read")).toBeVisible();
		await expect(page.locator("#helppane-about")).toBeHidden();

		await helpModal.locator(".modal-close").click();
		await expect(helpModal).toBeHidden();
		expect(await page.evaluate(() => localStorage.getItem("k3d-about"))).toBe("seen");

		// Reopen via "?" button
		await page.locator("#helpbtn").click();
		await expect(helpModal).toBeVisible();
	});

	test("inspects a pod and runs kubectl exec commands", async ({ page }) => {
		await skipWelcomeModal(page);
		await page.goto("/");
		await expect(page.locator("html")).toHaveClass(/\bready\b/, { timeout: 15_000 });

		// Wait for a ready web pod (class "up" = ready)
		const readyWebPod = page.locator('[data-sel^="web-"].up').first();
		await expect(readyWebPod).toBeVisible({ timeout: 15_000 });

		// Click to open pod inspector
		await readyWebPod.click({ force: true });
		const cartModal = page.locator("#cartModal");
		await expect(cartModal).toBeVisible();

		// Run quick exec: cat /tmp/healthy
		await page.locator('[data-act="exec-run|cat /tmp/healthy"]').click();
		await expect(page.locator("#termout")).toContainText("ok", { timeout: 10_000 });

		// Run custom command via form input
		await page.locator("#termcmd").fill("cat /etc/resolv.conf");
		await page.locator("#termcmd").press("Enter");
		await expect(page.locator("#termout")).toContainText("nameserver 10.96.0.10", { timeout: 10_000 });

		// Close inspector
		await cartModal.locator(".modal-close").click();
		await expect(cartModal).toBeHidden();
	});

	test("controls camera zoom via HUD buttons", async ({ page }) => {
		await skipWelcomeModal(page);
		await page.goto("/");
		await expect(page.locator("html")).toHaveClass(/\bready\b/, { timeout: 15_000 });

		const zoomLabel = page.locator("#isoZoomLabel");
		const initial = await zoomLabel.textContent();

		await page.locator('[data-act="cam|in"]').click();
		await expect(zoomLabel).not.toHaveText(initial ?? "");

		await page.locator('[data-act="cam|reset"]').click();
		await expect(zoomLabel).toHaveText("100%");

		await page.locator('[data-act="cam|out"]').click();
		const afterOut = parseInt((await zoomLabel.textContent()) ?? "100", 10);
		expect(afterOut).toBeLessThan(100);
	});

	test("jumping to a rack lights that rack's button in the jump strip", async ({ page }) => {
		await skipWelcomeModal(page);
		await page.goto("/?start=demo");
		await expect(page.locator("html")).toHaveClass(/\bready\b/, { timeout: 15_000 });

		const jumps = page.locator('.jb[data-act^="jump|"]');
		// the nodes join a moment after the page is ready
		await expect(page.locator('.jb[data-jump="node-3"]')).toBeVisible({ timeout: 15_000 });
		const keys = await jumps.evaluateAll((els) => els.map((e) => (e as HTMLElement).dataset.jump ?? ""));
		expect(keys).toEqual(expect.arrayContaining(["cp", "net", "node-1", "node-2", "node-3"]));
		for (const key of keys) {
			await page.locator(`.jb[data-jump="${key}"]`).click();
			await expect(page.locator(".jb.on")).toHaveAttribute("data-jump", key);
		}

		// at once, not when the camera gets there (420ms)
		const lit = await page.evaluate(async () => {
			const frame = () => new Promise((r) => requestAnimationFrame(r));
			document.querySelector<HTMLElement>('.jb[data-jump="cp"]')!.click();
			await frame();
			await frame();
			await frame();
			const stage = document.getElementById("isoStage")!;
			const early = stage.style.transform;
			const on = document.querySelector<HTMLElement>(".jb.on")?.dataset.jump;
			await new Promise((r) => setTimeout(r, 700));
			return { on, wasMoving: stage.style.transform !== early };
		});
		expect(lit).toEqual({ on: "cp", wasMoving: true });
	});

	test("etcd's revision ticks without rebuilding its cabinet", async ({ page }) => {
		await skipWelcomeModal(page);
		await page.goto("/?start=demo");
		await expect(page.locator('.jb[data-jump="node-3"]')).toBeVisible({ timeout: 15_000 });
		const revision = page.locator('[data-live="etcd-rev"]');
		// three digits and a settled cluster: a longer number, or news, may rebuild it
		await expect(revision).toHaveText(/^revision [2-9]\d\d$/, { timeout: 20_000 });
		await expect(page.locator(".srv.acted, .srv.just")).toHaveCount(0, { timeout: 20_000 });
		const before = await revision.textContent();
		const cabinet = await page.locator(".rack.cprack").elementHandle();
		await expect(revision).not.toHaveText(before!, { timeout: 10_000 });
		expect(await cabinet!.evaluate((el) => el.isConnected)).toBe(true);
	});

	test("opens scenarios modal and starts and stops a scenario", async ({ page }) => {
		await skipWelcomeModal(page);
		await page.goto("/");
		await expect(page.locator("html")).toHaveClass(/\bready\b/, { timeout: 15_000 });

		await page.locator("#scenariosbtn").click();
		const scenariosModal = page.locator("#scenariosModal");
		await expect(scenariosModal).toBeVisible();

		// Start the "load spike" scenario
		await page.locator('[data-act="scenario|trafficburst"]').click();
		await expect(scenariosModal).toBeHidden();
		await expect(page).toHaveURL(/\/scenarios\/load-spike/);
		await expect(page.locator("#scenariosCap")).toContainText("load spike");

		// Stop the scenario partway
		const stopBtn = page.locator('[data-act="scenario-stop"]');
		await expect(stopBtn).toBeVisible({ timeout: 5_000 });
		await stopBtn.click();
		await expect(page.locator("#scenariosCap")).toContainText("playground", { timeout: 10_000 });
	});

	test("supports build-by-hand mode step by step", async ({ page }) => {
		await skipWelcomeModal(page);
		await page.goto("/build-by-hand");
		await expect(page.locator("html")).toHaveClass(/\bready\b/, { timeout: 15_000 });
		await expect(page.locator("#scenariosCap")).toContainText("build it by hand");

		// Step 1: start etcd
		const etcdBtn = page.locator('[data-act="build|etcd"]').first();
		await expect(etcdBtn).toBeVisible();
		await etcdBtn.click();

		// Step 2: start kube-apiserver becomes next
		const apiBtn = page.locator('[data-act="build|apiserver"]').first();
		await expect(apiBtn).toBeVisible({ timeout: 10_000 });
		await apiBtn.click();

		// Step 3: apply web deployment becomes next
		const webBtn = page.locator('[data-act="build|web"]').first();
		await expect(webBtn).toBeVisible({ timeout: 10_000 });
	});

	test("supports empty-cluster mode", async ({ page }) => {
		await skipWelcomeModal(page);
		await page.goto("/empty-cluster");
		await expect(page.locator("html")).toHaveClass(/\bready\b/, { timeout: 15_000 });
		await expect(page.locator("#scenariosCap")).toContainText("empty cluster");
		await expect(page.locator('[data-sel^="web-"]')).toHaveCount(0);
	});

	test("db.yaml: each db pod gets a disk in storage, cabled to its node, and delete -f keeps the disks", async ({ page }) => {
		await skipWelcomeModal(page);
		await page.goto("/");
		await expect(page.locator('[data-sel^="web-"].up').first()).toBeVisible({ timeout: 20_000 });
		await expect(page.locator('[data-box="storage"]')).toHaveCount(0);

		await page.locator('[data-act="card|p5"]').click();
		await page.locator('[data-act="apply"]').first().click();
		await expect(page.locator('#dcrow [data-sel="db-1"].up')).toBeVisible({ timeout: 20_000 });
		await expect(page.locator('#dcrow [data-sel="db-0"] .pz.vol')).toContainText("mounted");
		await expect(page.locator(".bay.on")).toHaveCount(2);
		await expect(page.locator('path[data-lead^="vol:"]')).toHaveCount(2);

		await page.locator('[data-act="delete-f"]').first().click();
		await expect(page.locator('#dcrow [data-sel^="db-"]')).toHaveCount(0, { timeout: 20_000 });
		await expect(page.locator('path[data-lead^="vol:"]')).toHaveCount(0);
		await expect(page.locator(".bay[data-comp]")).toHaveCount(2);
	});

	test("ingress.yaml: rules, a controller pod that follows them, and a client that calls the hostname", async ({ page }) => {
		await skipWelcomeModal(page);
		await page.goto("/");
		await expect(page.locator('[data-sel^="web-"].up').first()).toBeVisible({ timeout: 20_000 });
		await expect(page.locator('[data-act="readout|ing"]')).toHaveCount(0);

		await page.locator('[data-act="card|p6"]').click();
		await page.locator('[data-act="apply"]').first().click();
		await expect(page.locator('#dcrow [data-sel^="ingress-controller-"].up')).toBeVisible({ timeout: 20_000 });
		await expect(page.locator('#dcrow [data-comp="ing:shop"].up')).toContainText("api-svc");

		await page.locator('[data-act="readout|ing"]').click();
		await expect(page.locator('tr[data-comp="ing:shop"]')).toContainText(/shop\.example\.com\d+\.\d+\.\d+\.\d+/, { timeout: 10_000 });
		await page.locator('[data-act="front|ingress"]').click();
		await expect(page.locator('[data-act="front|ingress"]')).toHaveAttribute("aria-pressed", "true");

		await page.locator('[data-act="delete-f"]').first().click();
		await expect(page.locator('#dcrow [data-comp="ing:shop"]')).toHaveCount(0, { timeout: 20_000 });
		await expect(page.locator('[data-act="front|ingress"]')).toHaveCount(0);
	});
});
