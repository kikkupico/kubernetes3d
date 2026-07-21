import { BaseImage, type ProcessContext } from "@ngrok/webernetes";

/** Healthy web server. Serves / and /healthz on 8080. */
export class WebImage127 extends BaseImage {
	static readonly imageName = "web";
	static readonly imageVersion = "1.27";
	readonly defaultCommand = ["server"];

	override async exec(ctx: ProcessContext, argv: readonly string[]): Promise<number> {
		if (argv[0] !== "server") return await super.exec(ctx, argv);
		ctx.listenHttp(8080, async (_reqCtx, request) => {
			if (request.url.pathname === "/healthz") {
				return { status: 200, body: "ok\n" };
			}
			return { status: 200, body: "web 1.27 ok\n" };
		});
		return await ctx.waitUntilKilled();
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
		ctx.listenHttp(8080, async (_reqCtx, request) => {
			if (request.url.pathname === "/healthz") {
				return { status: 200, body: "ok\n" };
			}
			return { status: 200, body: '{"api":"2.4"}\n' };
		});
		return await ctx.waitUntilKilled();
	}
}
