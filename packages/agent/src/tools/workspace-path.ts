import { realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import * as Effect from "effect/Effect";
import { type ToolExecutionContext, ToolExecutionError } from "../types.ts";
import type { WorkspaceAccessOptions } from "./types.ts";

export function getCanonicalRoot(dir: string): string {
	const resolved = resolve(dir);
	try {
		return realpathSync(resolved);
	} catch {
		return resolved;
	}
}

function isWithinRoot(candidate: string, root: string): boolean {
	if (candidate === root) return true;
	const prefix = root.endsWith(sep) ? root : `${root}${sep}`;
	return candidate.startsWith(prefix);
}

function resolveExistingAncestorRealpath(target: string): string {
	const missingParts: string[] = [];
	let cursor = target;
	for (;;) {
		try {
			const real = realpathSync(cursor);
			return missingParts.length === 0 ? real : join(real, ...missingParts.reverse());
		} catch {
			const parent = dirname(cursor);
			if (parent === cursor) return target;
			missingParts.push(basename(cursor));
			cursor = parent;
		}
	}
}

export function resolveWorkspacePath(
	toolName: string,
	rawPath: string,
	ctx: ToolExecutionContext,
	access?: WorkspaceAccessOptions,
): Effect.Effect<
	{ readonly absolutePath: string; readonly displayPath: string },
	ToolExecutionError
> {
	return Effect.suspend(() => {
		if (!rawPath || rawPath.includes("\0")) {
			return Effect.fail(
				new ToolExecutionError({
					code: "invalid_arguments",
					toolName,
					message: `Invalid file path: ${JSON.stringify(rawPath)}`,
				}),
			);
		}
		const baseRoot = getCanonicalRoot(access?.workspaceRoot ?? ctx.cwd);
		const allowedRoots = (access?.allowedRoots ?? [baseRoot]).map(getCanonicalRoot);
		const resolved = isAbsolute(rawPath) ? resolve(rawPath) : resolve(ctx.cwd, rawPath);
		const canonical = resolveExistingAncestorRealpath(resolved);
		const permitted = allowedRoots.some((root) => isWithinRoot(canonical, root));
		const rel = relative(baseRoot, canonical);
		const assignedPath = rel.normalize("NFC").toLowerCase();
		const writeAllowed =
			toolName !== "apply_patch" ||
			access?.writePaths === undefined ||
			(isWithinRoot(canonical, baseRoot) &&
				access.writePaths.some(
					(path) => path === "" || assignedPath === path || assignedPath.startsWith(`${path}/`),
				));
		if (!permitted || !writeAllowed) {
			return Effect.fail(
				new ToolExecutionError({
					code: "denied",
					toolName,
					message: `Path "${rawPath}" escapes the allowed workspace boundary.`,
				}),
			);
		}
		const displayPath = rel && !rel.startsWith("..") ? rel : canonical;
		return (
			toolName === "apply_patch" && access?.authorizePath
				? access.authorizePath(assignedPath, ctx)
				: Effect.void
		).pipe(Effect.as({ absolutePath: canonical, displayPath }));
	});
}
