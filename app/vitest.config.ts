import { defineConfig } from "vitest/config";

export default defineConfig({
	test: {
		environment: "jsdom",
		include: ["src/**/*.test.ts"],
		// sim.test.ts runs its tests at the same time: no limit, so none of them waits for a turn
		maxConcurrency: 100,
		exclude: ["e2e/**", "node_modules/**", "dist/**"],
		coverage: {
			provider: "v8",
			reporter: ["text", "html", "lcov"],
			include: ["src/**/*.ts"],
			exclude: ["src/**/*.test.ts"],
		},
	},
});
