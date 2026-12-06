import { BaseImage, type ProcessContext } from "@ngrok/webernetes";

/** The api the front end asks for its data — by name, through the Service. */
const API_URL = "http://api-svc.default.svc.cluster.local:8080/";

/**
 * Every healthy image writes this at start, and the liveness probe in the
 * manifests reads it with `cat`. `kubectl exec <pod> -- rm /tmp/healthy` is the
 * classic way to watch a liveness failure: the kubelet restarts the container,
 * which writes the file again on its way up.
 */
const LIVENESS_FILE = "/tmp/healthy";

/** The web server both healthy releases run; only the version it reports differs. */
async function serveWeb(ctx: ProcessContext, version: string): Promise<number> {
	ctx.fs.write(LIVENESS_FILE, "ok\n");
	ctx.listenHttp(8080, async (_reqCtx, request) => {
		if (request.url.pathname === "/healthz") {
			return { status: 200, body: "ok\n" };
		}
		let upstream = "api unavailable";
		try {
			const res = await ctx.fetch(API_URL);
			upstream = res.status < 400 ? res.body.trim() : `api ${res.status}`;
		} catch {
			// no ready endpoint behind api-svc: serve the page without it
		}
		return { status: 200, body: `web ${version} ok · ${upstream}\n` };
	});
	return await ctx.waitUntilKilled();
}

/**
 * Healthy web server. Serves / and /healthz on 8080, and calls the api tier for
 * the data it serves — which is the east-west traffic a two-tier app makes, and
 * the reason there is a Service in front of the api pods at all.
 *
 * The call is best effort: with no api deployed (the web-only preset) the front
 * end degrades and still answers, rather than failing because a dependency it
 * can live without is missing. Probes never call it, because a readiness check
 * that cascades takes out the whole app the moment one tier wobbles.
 */
export class WebImage127 extends BaseImage {
	static readonly imageName = "web";
	static readonly imageVersion = "1.27";
	readonly defaultCommand = ["server"];

	override async exec(ctx: ProcessContext, argv: readonly string[]): Promise<number> {
		if (argv[0] !== "server") return await super.exec(ctx, argv);
		return await serveWeb(ctx, "1.27");
	}
}

/** The fixed release: what 1.28 should have been. A rollout to it succeeds. */
export class WebImage129 extends BaseImage {
	static readonly imageName = "web";
	static readonly imageVersion = "1.29";
	readonly defaultCommand = ["server"];

	override async exec(ctx: ProcessContext, argv: readonly string[]): Promise<number> {
		if (argv[0] !== "server") return await super.exec(ctx, argv);
		return await serveWeb(ctx, "1.29");
	}
}

/** Broken release candidate: exits immediately, so pods crashloop. */
export class WebImage128rc extends BaseImage {
	static readonly imageName = "web";
	static readonly imageVersion = "1.28-rc";
	readonly defaultCommand = ["server"];

	override async exec(ctx: ProcessContext, argv: readonly string[]): Promise<number> {
		if (argv[0] !== "server") return await super.exec(ctx, argv);
		ctx.writeStderr("panic: bad config in 1.28-rc\n");
		return 1;
	}
}

/** Healthy api server on 8080. */
export class ApiImage extends BaseImage {
	static readonly imageName = "go-api";
	static readonly imageVersion = "2.4";
	readonly defaultCommand = ["server"];

	override async exec(ctx: ProcessContext, argv: readonly string[]): Promise<number> {
		if (argv[0] !== "server") return await super.exec(ctx, argv);
		ctx.fs.write(LIVENESS_FILE, "ok\n");
		ctx.listenHttp(8080, async (_reqCtx, request) => {
			if (request.url.pathname === "/healthz") {
				return { status: 200, body: "ok\n" };
			}
			return { status: 200, body: '{"api":"2.4"}\n' };
		});
		return await ctx.waitUntilKilled();
	}
}
