import { chmod, copyFile, mkdir, rename, rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import { findHudsonBrowseBinary } from "@hudson/broker/browser/sidecar";

const directory = resolve(process.argv[2] ?? join(import.meta.dir, "../dist"));
const destination = join(directory, "hudson-browse");
const source = process.env.HUDSON_BROWSE_BIN || findHudsonBrowseBinary();
if (source) {
	await mkdir(directory, { recursive: true });
	const staged = join(directory, `.hudson-browse-${crypto.randomUUID()}`);
	try {
		await copyFile(source, staged);
		await chmod(staged, 0o755);
		const inventory = Bun.spawnSync([staged, "tools"], { stdout: "pipe", stderr: "pipe" });
		if (inventory.exitCode !== 0 || !/^\s*demonstrate\s/mu.test(inventory.stdout.toString()))
			throw new Error(
				"The selected Hudson browser helper cannot list its tools. Rebuild hudson-browse.",
			);
		await rename(staged, destination);
	} finally {
		await rm(staged, { force: true });
	}
} else {
	const hint =
		"Build native/browse first or set HUDSON_BROWSE_BIN to the built hudson-browse executable.";
	if (await Bun.file(destination).exists())
		throw new Error(`Cannot refresh the installed browser helper. ${hint}`);
	console.info(`Building Hudson without the optional browser helper. ${hint}`);
}
