import { fileURLToPath } from "node:url";
import { defineConfig } from "vite";

const page = (name: string) => fileURLToPath(new URL(name, import.meta.url));

// Three pages: the server room (default), the synth rack as an alternate
// metaphor over the same live cluster, and the design-option studies.
export default defineConfig({
	build: {
		rollupOptions: {
			input: {
				main: page("index.html"),
				rack: page("rack.html"),
				concepts: page("concepts.html"),
			},
		},
	},
});
