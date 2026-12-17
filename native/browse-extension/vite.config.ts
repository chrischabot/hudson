// Copied from https://github.com/anomalyco/browse/blob/ce5578e8bbd2e62b0016293ceb02c0202fd78053/vite.config.ts
// Licence: MIT. Copyright (c) 2025 opencode.
// Modified by the Hudson authors.
import { defineConfig } from "vite";
import solid from "vite-plugin-solid";
import { fileURLToPath } from "node:url";

export default defineConfig(({ mode }) => ({
	define: {
		__OPENCODE_BROWSER_BUILD__: JSON.stringify(
			process.env.OPENCODE_BROWSER_BUILD ??
				(process.env.SOURCE_DATE_EPOCH
					? new Date(Number(process.env.SOURCE_DATE_EPOCH) * 1000).toISOString()
					: new Date().toISOString()),
		),
		__OPENCODE_BROWSER_TEST_HOOKS__: JSON.stringify(
			process.env.OPENCODE_BROWSER_TEST_HOOKS === "1",
		),
	},
	plugins: [solid()],
	root: fileURLToPath(new URL(".", import.meta.url)),
	publicDir: "public",
	base: "./",
	build: {
		outDir: "dist",
		emptyOutDir: true,
		target: "chrome130",
		minify: mode !== "development",
		sourcemap: mode === "development" ? "inline" : false,
		modulePreload: false,
		rolldownOptions: {
			input: {
				welcome: fileURLToPath(new URL("./welcome.html", import.meta.url)),
				onboarding: fileURLToPath(new URL("./onboarding.html", import.meta.url)),
				settings: fileURLToPath(new URL("./settings.html", import.meta.url)),
				background: fileURLToPath(new URL("./src/background/index.ts", import.meta.url)),
			},
			output: {
				entryFileNames: (chunk) =>
					chunk.name === "background" ? "background.js" : "assets/[name]-[hash].js",
			},
		},
	},
}));
