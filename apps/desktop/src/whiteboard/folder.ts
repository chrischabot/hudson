import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { lstat, open, opendir, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join, matchesGlob, sep } from "node:path";
import { privateBoardText, type WhiteboardSource } from "@hudson/platform/whiteboard";
import { BoardFault } from "./document.ts";
import type { SourceIndex } from "./evidence.ts";

const allowed =
	/^(?:(?:readme|makefile|dockerfile|license|gemfile|rakefile|justfile)|.+\.(?:[cm]?[jt]sx?|mdx?|markdown|txt|rst|adoc|java|kt|kts|scala|swift|m|mm|rs|go|mod|pyi?|rb|lua|r|pl|sh|bash|zsh|fish|ps1|dart|exs?|erl|hs|php|vue|svelte|astro|cs|fs|fsx|c|h|cc|cpp|cxx|hpp|hxx|zig|jl|clj|sql|html?|css|scss|sass|less|jsonc?|ya?ml|toml|xml|proto|graphql|gql|tf|gradle|cmake|csv))$/iu;
const excluded =
	/^(?:node_modules|vendor|dist|coverage|build|out|target|deriveddata|pods|bower_components|__pycache__|cache|venv|tmp|private|backup|backups|logs|library|keychains|keyrings|auth\.json|accounts\.json|.*\.min\.[a-z]+|package-lock\.json|.*\.lock)$/iu;
const sensitive =
	/(?:^|[._-])(?:credentials?|secrets?|token[s]?|passw(?:or)?ds?|private[_-]?key|id_(?:rsa|dsa|ecdsa|ed25519)|service[_-]?account|kubeconfig|keystore|cookies?|authdata|api[_-]?keys?|env|netrc)(?:$|[._-])/iu;
const unsafe = (part: string) =>
	part.startsWith(".") ||
	/[\p{Cc}\p{Cf}\\:]/u.test(part) ||
	excluded.test(part) ||
	sensitive.test(part) ||
	privateBoardText(part);
const changed = "The project folder changed. Choose it again in Context.";
const maxFile = 512 * 1024;
const decoder = new TextDecoder("utf-8", { fatal: true });
type Identity = { dev: number; ino: number };
const same = (a: Identity, b: Identity) => a.dev === b.dev && a.ino === b.ino;
export type Folder = { source: WhiteboardSource; root: string; identity: Identity };

export async function grantFolder(path: string): Promise<Folder> {
	const root = await realpath(path);
	const home = await realpath(homedir());
	const name = basename(root);
	const identity = await lstat(root);
	if (
		!identity.isDirectory() ||
		root === dirname(root) ||
		home === root ||
		home.startsWith(root + sep) ||
		unsafe(name) ||
		root.split(sep).some((s) => s.startsWith(".")) ||
		name.length > 256 ||
		[
			"/System",
			"/Library",
			"/Applications",
			"/Users",
			"/private",
			"/usr",
			"/etc",
			"/var",
			"/opt",
		].includes(root)
	)
		throw new BoardFault(
			"Choose a specific project folder. Home, system and hidden folders stay private.",
		);
	return {
		root,
		source: { ticket: randomUUID(), name },
		identity: { dev: identity.dev, ino: identity.ino },
	};
}

export async function verifyFolder({ root, identity }: Folder) {
	const stat = await lstat(root).catch(() => undefined);
	if (!stat?.isDirectory() || !same(stat, identity) || (await realpath(root)) !== root)
		throw new BoardFault(changed);
}

async function regular(path: string, limit: number) {
	const before = await lstat(path);
	if (
		!before.isFile() ||
		before.nlink !== 1 ||
		before.size > limit ||
		(await realpath(path)) !== path
	)
		return;
	const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
	try {
		const stat = await handle.stat();
		if (!stat.isFile() || stat.nlink !== 1 || stat.size > limit || !same(before, stat)) return;
		const bytes = Buffer.alloc(stat.size);
		let offset = 0;
		while (offset < stat.size) {
			const { bytesRead } = await handle.read(bytes, offset, stat.size - offset, offset);
			if (!bytesRead) return;
			offset += bytesRead;
		}
		const after = await lstat(path);
		if (
			!same(stat, after) ||
			after.nlink !== 1 ||
			stat.mtimeMs !== after.mtimeMs ||
			after.size !== stat.size ||
			(await realpath(path)) !== path ||
			bytes.includes(0)
		)
			return;
		return decoder.decode(bytes);
	} finally {
		await handle.close();
	}
}

type Ignore = { base: string; pattern: string };
async function rulesFor(root: string, base: string, inherited: readonly Ignore[]) {
	const file = join(root, base, ".gitignore");
	let text: string | undefined;
	try {
		text = await regular(file, 65536);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return inherited;
		return;
	}
	if (text === undefined) return;
	const rules = [...inherited];
	for (const line of text.split(/\r?\n/u)) {
		const pattern = line.trim().replace(/\/$/u, "");
		if (!pattern || /^[#!]/u.test(pattern)) continue;
		if (pattern.length > 470 || /[{}]|[?*+@!]\(/u.test(pattern)) return;
		rules.push({ base: pattern.includes("/") ? base : "", pattern: pattern.replace(/^\//u, "") });
		if (rules.length > 512) return;
	}
	return rules;
}

export async function folderIndex(folder: Folder, signal: AbortSignal): Promise<SourceIndex> {
	await verifyFolder(folder);
	const candidates: string[] = [];
	const paths = new Set<string>();
	const dirs = [{ base: "", rules: [] as readonly Ignore[] }];
	let visited = 0;
	let partial = false;
	for (let i = 0; i < dirs.length && !partial; i++) {
		signal.throwIfAborted();
		const dir = dirs[i];
		if (!dir) continue;
		const { base } = dir;
		const path = join(folder.root, base);
		if ((await realpath(path).catch(() => undefined)) !== path) continue;
		const rules = await rulesFor(folder.root, base, dir.rules);
		if (!rules) continue;
		const listing = await opendir(path).catch(() => undefined);
		if (!listing) continue;
		for await (const item of listing) {
			signal.throwIfAborted();
			if (++visited > 50000 || candidates.length >= 24000 || dirs.length >= 6000) {
				partial = true;
				break;
			}
			if (unsafe(item.name) || item.isSymbolicLink()) continue;
			const key = base ? `${base}/${item.name}` : item.name;
			if (
				key.length > 470 ||
				rules.some(({ base: from, pattern }) =>
					matchesGlob(
						pattern.includes("/") ? key.slice(from ? from.length + 1 : 0) : item.name,
						pattern,
					),
				)
			)
				continue;
			if (item.isDirectory()) dirs.push({ base: key, rules });
			else if (item.isFile() && allowed.test(item.name)) candidates.push(key);
		}
	}
	for (let i = 0; i < candidates.length; i += 32) {
		signal.throwIfAborted();
		await Promise.all(
			candidates.slice(i, i + 32).map(async (key) => {
				const stat = await lstat(join(folder.root, key)).catch(() => undefined);
				if (stat?.isFile() && stat.nlink === 1 && stat.size > 0 && stat.size <= maxFile)
					paths.add(key);
			}),
		);
	}
	await verifyFolder(folder);
	if (!paths.size)
		throw new BoardFault("No readable source files were found in the chosen folder.");
	return {
		paths: [...paths].sort(),
		verify: () => verifyFolder(folder),
		partial,
		read: async (key) => {
			signal.throwIfAborted();
			if (!paths.has(key)) return;
			const text = await regular(join(folder.root, key), maxFile).catch(() => undefined);
			if (!text || privateBoardText(text)) return;
			await verifyFolder(folder);
			return text;
		},
	};
}
