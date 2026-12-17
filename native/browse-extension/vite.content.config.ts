// Copied from https://github.com/anomalyco/browse/blob/ce5578e8bbd2e62b0016293ceb02c0202fd78053/vite.content.config.ts
// Licence: MIT. Copyright (c) 2025 opencode.
// Modified by the Hudson authors.
import { defineConfig } from "vite";
import { fileURLToPath } from "node:url";

export default defineConfig(({ mode }) => ({
	root: fileURLToPath(new URL(".", import.meta.url)),
	publicDir: false,
	build: {
		outDir: "dist",
		emptyOutDir: false,
		target: "chrome130",
		minify: mode !== "development",
		sourcemap: mode === "development" ? "inline" : false,
		lib: {
			entry: fileURLToPath(new URL("./src/content/page-status.ts", import.meta.url)),
			formats: ["iife"],
			name: "opencodeBrowserPageStatus",
			fileName: () => "content.js",
		},
	},
}));
