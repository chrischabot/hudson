import { readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { buildWebApp } from "@hudson/web/build";

const directory = join(process.argv[2] ?? join(import.meta.dir, "../dist/owner-rooms"), "web");
const { outputFiles } = await buildWebApp(directory, { rooms: true });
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
