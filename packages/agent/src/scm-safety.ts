import { existsSync, readFileSync, realpathSync } from "node:fs";
import { realpath } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { SandboxedCheckoutsSchema } from "@hudson/protocol/team-sharing";
import { inspectAndNeutralizeGitEnvSync, withNoExtDiffArgs } from "@hudson/shared/git-safety";
import { PrivatePathError } from "@hudson/store/errors";
import { checkForbiddenRepoSegment, resolveConfinedWorkspacePathSync } from "@hudson/store/fs";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { ScmError } from "./types.ts";

const REMOTE_GIT_SUBCOMMANDS = new Set(["fetch", "ls-remote", "push", "pull", "clone"]);

interface SafeNormalizedCheckoutPath {
	readonly checkoutRoot: string;
	readonly absolutePath: string;
	readonly relativePath: string;
}

export function hasForbiddenGitSegment(relativePosixPath: string): boolean {
	if (relativePosixPath.length === 0) return false;
	return relativePosixPath
		.split("/")
		.some((segment) => checkForbiddenRepoSegment(segment, undefined) !== undefined);
}

function extractGitSubcommand(args: readonly string[]): {
	readonly subcommand: string | undefined;
	readonly gitDirArg: string | undefined;
} {
	let gitDirArg: string | undefined;
	let i = 0;
	while (i < args.length) {
		const token = args[i] ?? "";
		if (token === "--") {
			i += 1;
			break;
		}
		if (token === "--git-dir" || token === "-C") {
			const val = args[i + 1];
			if (token === "--git-dir" && val !== undefined) gitDirArg = val;
			i += 2;
			continue;
		}
		if (token.startsWith("--git-dir=")) {
			gitDirArg = token.slice("--git-dir=".length);
			i += 1;
			continue;
		}
		if (token === "-c" || token === "--config-env") {
			i += 2;
			continue;
		}
		if (token.startsWith("-")) {
			i += 1;
			continue;
		}
		return { subcommand: token, gitDirArg };
	}
	return { subcommand: args[i], gitDirArg };
}

const isWithinRoot = (rootReal: string, candidateReal: string): boolean => {
	const rel = relative(rootReal, candidateReal);
	return rel === "" || (!rel.startsWith(`..${sep}`) && rel !== ".." && !isAbsolute(rel));
};

const isSandboxedByTeamSharing = (cwd: string): boolean => {
	const home = process.env.HUDSON_HOME?.trim();
	if (!home) return false;
	const candidates = [
		join(home, "team-sharing", "sandboxed-checkouts.json"),
		join(home, "sandboxed-checkouts.json"),
	];
	let cwdReal: string;
	try {
		cwdReal = existsSync(cwd) ? realpathSync(cwd) : realpathSync(dirname(resolve(cwd)));
	} catch {
		return false;
	}
	for (const filePath of candidates) {
		if (!existsSync(filePath)) continue;
		try {
			const doc = Schema.decodeUnknownSync(SandboxedCheckoutsSchema)(
				JSON.parse(readFileSync(filePath, "utf8")) as unknown,
			);
			if (
				doc.checkouts.some(
					(entry) =>
						isWithinRoot(entry.checkoutPath, cwdReal) || isWithinRoot(entry.gitCommonDir, cwdReal),
				)
			) {
				return true;
			}
		} catch {
			return true;
		}
	}
	return false;
};

export function prepareSafeGitCommand(
	args: readonly string[],
	options: {
		readonly cwd: string;
		readonly env?: Readonly<Record<string, string>>;
		readonly isCheckoutSandboxed?: (candidatePath: string) => boolean;
	},
): { readonly argv: readonly string[]; readonly env: Record<string, string> } {
	if (options.isCheckoutSandboxed?.(options.cwd) || isSandboxedByTeamSharing(options.cwd)) {
		throw new ScmError({
			code: "git_internals_forbidden",
			message: "Checkout is fenced for sandboxed external-team access.",
		});
	}
	const { subcommand, gitDirArg } = extractGitSubcommand(args);
	const allowRemoteTransport = subcommand !== undefined && REMOTE_GIT_SUBCOMMANDS.has(subcommand);
	const gitDir = gitDirArg ?? options.env?.GIT_DIR;
	const { argsPrefix, env } = inspectAndNeutralizeGitEnvSync(options.cwd, {
		...(gitDir !== undefined ? { gitDir } : {}),
		allowRemoteTransport,
		...(options.env !== undefined ? { extraEnv: options.env } : {}),
	});
	return {
		argv: [
			"git",
			"--no-pager",
			"--literal-pathspecs",
			"-c",
			"core.quotePath=false",
			...argsPrefix,
			...withNoExtDiffArgs(args),
		],
		env,
	};
}

export function assertInCheckoutSafe(
	checkout: string,
	targetPath: string,
): Effect.Effect<SafeNormalizedCheckoutPath, ScmError> {
	return Effect.tryPromise({
		try: async () => {
			if (checkout.length === 0 || checkout.includes("\0")) {
				throw new ScmError({
					code: "outside_checkout",
					message: "Checkout path is invalid.",
				});
			}
			if (targetPath.length === 0 || targetPath.includes("\0")) {
				throw new ScmError({
					code: "outside_checkout",
					message: "Target path must be non-empty and must not contain NUL bytes.",
				});
			}
			const checkoutRoot = await realpath(checkout);
			const confined = resolveConfinedWorkspacePathSync({
				rawPath: targetPath,
				cwd: checkoutRoot,
				allowedRoots: [checkoutRoot],
				denyDotGit: true,
			});
			const relativePath = confined.relativeToRoot.split(sep).join("/");
			if (hasForbiddenGitSegment(relativePath)) {
				throw new ScmError({
					code: "git_internals_forbidden",
					message: `Access to Git internal path is forbidden: ${targetPath}`,
				});
			}
			return {
				checkoutRoot,
				absolutePath: confined.canonicalPath,
				relativePath,
			};
		},
		catch: (error): ScmError => {
			if (error instanceof ScmError) return error;
			if (error instanceof PrivatePathError) {
				const msg = error.message;
				const isGitInternal =
					msg.includes("Git metadata") ||
					msg.includes("Git repository") ||
					msg.includes("NTFS alternate data stream");
				return new ScmError({
					code: isGitInternal ? "git_internals_forbidden" : "outside_checkout",
					message: msg,
				});
			}
			return new ScmError({
				code: "outside_checkout",
				message: error instanceof Error ? error.message : String(error),
			});
		},
	});
}
