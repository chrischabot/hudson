import { posix } from "node:path";
import { RefusalSignal } from "./refusals.ts";

export function pathsFor(paths: readonly string[]): string[] {
	return [
		...new Set(
			paths.map((path) => {
				if (
					posix.isAbsolute(path) ||
					/[\\:*?[\]]/u.test(path) ||
					Array.from(path).some((char) => char.charCodeAt(0) < 32) ||
					path.split("/").includes("..")
				)
					throw new RefusalSignal("invalid_args", {
						detail: "Write paths must be workspace-relative literal paths.",
					});
				const normalized = posix.normalize(path).replace(/\/$/u, "").normalize("NFC").toLowerCase();
				return normalized === "." ? "" : normalized;
			}),
		),
	].sort();
}
