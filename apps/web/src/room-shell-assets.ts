export const roomShellAssets = (outputFiles: readonly string[]) =>
	outputFiles
		.filter(
			(file) =>
				file.endsWith(".css") ||
				(file.endsWith(".js") && file !== "assets/owner-room-worker.js" && !file.includes("sw.js")),
		)
		.map((file) => `/${file}`);
