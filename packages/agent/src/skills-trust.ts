import { lstatSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { PROTECTED_HOME_RELATIVE_PATHS } from "@hudson/policy/profiles";
import { isTrustedPathPermissionsSync } from "@hudson/store/fs";

const PROTECTED_REPO_NAMES = new Set([".git", ".gitmodules", ".lfsconfig", ".env", ".ssh"]);

function isBeneathPath(parent: string, child: string): boolean {
	const rel = relative(parent, child);
	return rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

export function isProtectedCredentialPath(targetPath: string, userHome?: string): boolean {
	const resolved = resolve(targetPath);
	for (const segment of resolved.split(sep).filter(Boolean)) {
		if (PROTECTED_REPO_NAMES.has(segment)) return true;
	}
	if (userHome) {
		const homeResolved = resolve(userHome);
		for (const rel of PROTECTED_HOME_RELATIVE_PATHS) {
			const protectedPath = join(homeResolved, rel);
			if (resolved === protectedPath || isBeneathPath(protectedPath, resolved)) {
				return true;
			}
		}
	}
	return false;
}

export function isTrustedComponentChainSync(
	targetPath: string,
	options?: { readonly boundary?: string; readonly userHome?: string },
): boolean {
	if (isProtectedCredentialPath(targetPath, options?.userHome)) return false;
	const resolvedTarget = resolve(targetPath);
	let canonicalTarget: string;
	try {
		canonicalTarget = realpathSync(resolvedTarget);
	} catch {
		return false;
	}
	if (isProtectedCredentialPath(canonicalTarget, options?.userHome)) return false;
	if (options?.boundary !== undefined) {
		const resolvedBoundary = resolve(options.boundary);
		if (!isBeneathPath(resolvedBoundary, canonicalTarget)) return false;
		let cursor = canonicalTarget;
		for (;;) {
			if (!isTrustedPathPermissionsSync(cursor)) return false;
			if (cursor === resolvedBoundary) break;
			const parent = resolve(cursor, "..");
			if (parent === cursor) break;
			cursor = parent;
		}
		return true;
	}
	return (
		isTrustedPathPermissionsSync(resolvedTarget) && isTrustedPathPermissionsSync(canonicalTarget)
	);
}

export function isTrustedInstructionDirSync(targetDir: string): boolean {
	return !isProtectedCredentialPath(targetDir) && isTrustedPathPermissionsSync(targetDir);
}

export function isTrustedInstructionFileSync(candidatePath: string): boolean {
	return !isProtectedCredentialPath(candidatePath) && isTrustedPathPermissionsSync(candidatePath);
}

export function canonicalTempDirectorySet(): Set<string> {
	const candidates = ["/tmp", "/private/tmp", "/var/tmp", "/private/var/tmp", tmpdir()];
	const out = new Set<string>();
	for (const candidate of candidates) {
		out.add(resolve(candidate));
		try {
			if (lstatSync(candidate, { throwIfNoEntry: false })) {
				out.add(realpathSync(candidate));
			}
		} catch {}
	}
	return out;
}
