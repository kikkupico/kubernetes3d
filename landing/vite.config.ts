import { fileURLToPath } from "node:url";
import { defineConfig } from "vite";

const page = (name: string) => fileURLToPath(new URL(name, import.meta.url));

// Three pages: the live rack, the same cluster as a server room, and the
// design-option studies.
export default defineConfig({
	build: {
		rollupOptions: {
			input: {
				main: page("index.html"),
				serverroom: page("serverroom.html"),
				concepts: page("concepts.html"),
			},
		},
	},
});
