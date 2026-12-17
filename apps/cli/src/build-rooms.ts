import { readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { buildWebRoomSurfaces } from "@hudson/web/build";

const distRoot = process.argv[2] ?? join(import.meta.dir, "../dist/owner-rooms");
const results = await buildWebRoomSurfaces({
	web: join(distRoot, "web"),
	desktop: join(distRoot, "desktop"),
	mobile: join(distRoot, "mobile"),
});

await Promise.all(
	(["web", "desktop", "mobile"] as const).map(async (surface) => {
		const directory = join(distRoot, surface);
		const { outputFiles } = results[surface];
		await Bun.write(join(directory, "room-assets.json"), JSON.stringify({ outputFiles }));
		const current = new Set([...outputFiles, "room-assets.json"]);
		const entries = await readdir(directory, { recursive: true, withFileTypes: true });
		await Promise.all(
			entries
				.filter((entry) => entry.isFile())
				.map((entry) => join(entry.parentPath, entry.name))
				.filter((path) => !current.has(path.slice(directory.length + 1)))
				.map((path) => rm(path)),
		);
	}),
);
