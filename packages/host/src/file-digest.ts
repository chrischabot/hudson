import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { lstat } from "node:fs/promises";

export async function digestSoleFile(
	path: string,
): Promise<{ bytes: number; sha256: string } | undefined> {
	const st = await lstat(path);
	if (!st.isFile() || st.nlink !== 1) return undefined;
	const digest = createHash("sha256");
	for await (const chunk of createReadStream(path)) digest.update(chunk);
	return { bytes: st.size, sha256: digest.digest("hex") };
}
