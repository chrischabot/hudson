import { mkdtempSync, rmSync, statfsSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const run = (...command: string[]) => {
	const done = Bun.spawnSync(command);
	if (done.exitCode !== 0) throw new Error(done.stderr.toString());
};

export function smallDisk(clean: AsyncDisposableStack) {
	const folder = mkdtempSync(join(tmpdir(), "hh-disk-"));
	const image = join(folder, "disk.dmg");
	const disk = join(folder, "disk");
	run("hdiutil", "create", "-quiet", "-size", "160m", "-fs", "HFS+", image);
	run("hdiutil", "attach", "-quiet", "-nobrowse", "-mountpoint", disk, image);
	clean.defer(() => {
		run("hdiutil", "detach", "-quiet", "-force", disk);
		rmSync(folder, { recursive: true, force: true });
	});
	const ballast = join(disk, "ballast");
	return {
		disk,
		fill: () => {
			for (let size = 64 << 20; size >= 512; size = size >> 1)
				for (let n = 0; n < 8; n += 1)
					try {
						const { bavail, bsize } = statfsSync(disk);
						if (bavail * bsize < size) break;
						writeFileSync(`${ballast}-${size}-${n}`, Buffer.alloc(size, 1));
					} catch {
						break;
					}
		},
		free: () => {
			for (const file of new Bun.Glob("ballast-*").scanSync(disk)) rmSync(join(disk, file));
		},
	};
}

export const onDisk = async <A>(disk: string, start: () => Promise<A>): Promise<A> => {
	const before = process.env.TMPDIR;
	process.env.TMPDIR = disk;
	return start().finally(() => {
		process.env.TMPDIR = before;
	});
};
