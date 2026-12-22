import { realpathSync } from "node:fs";
import { relative, resolve, sep } from "node:path";
import { PrivatePathError } from "@hudson/store/errors";
import { isWithinCanonicalRoot, resolveConfinedWorkspacePathSync } from "@hudson/store/fs";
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
		let canonical: string;
		try {
			canonical = resolveConfinedWorkspacePathSync({
				rawPath,
				cwd: ctx.cwd,
				allowedRoots,
				denyDotGit: true,
			}).canonicalPath;
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			const code =
				error instanceof PrivatePathError &&
				(error.code === "not_regular_file" ||
					(error.code === "io" && message.startsWith("Invalid file path")))
					? "invalid_arguments"
					: "denied";
			return Effect.fail(new ToolExecutionError({ code, toolName, message }));
		}
		const rel = relative(baseRoot, canonical);
		const relPosix = rel.split(sep).join("/");
		const assignedPath = relPosix.normalize("NFC").toLowerCase();
		const writeAllowed =
			toolName !== "apply_patch" ||
			access?.writePaths === undefined ||
			(isWithinCanonicalRoot(canonical, baseRoot) &&
				access.writePaths.some(
					(path) => path === "" || assignedPath === path || assignedPath.startsWith(`${path}/`),
				));
		if (!writeAllowed) {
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
