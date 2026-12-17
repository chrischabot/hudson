import { createHash } from "node:crypto";
import { lstat, readFile, realpath } from "node:fs/promises";
import { SourceMap } from "node:module";
import { basename, dirname, join, posix, resolve } from "node:path";
import * as Schema from "effect/Schema";

export const SYMBOLICATE_USAGE = "Usage: hudson symbolicate CRASH.json [--symbols DIR]";

const COMPILED_ROOT = "/$bunfs/root/";
const FRAME_RE = /^([\t ]*at (?:[^\r\n]*? \()?)([^()\r\n]+):([1-9]\d*):([1-9]\d*)(\)?)(\r?)$/gmu;
const Digest = Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/u));

const SymbolIndex = Schema.Struct({
	schemaVersion: Schema.Literal(1),
	commit: Schema.String.check(Schema.isPattern(/^[0-9a-f]{40}$/u)),
	executableSha256: Digest,
	target: Schema.String.check(Schema.isPattern(/^[a-z0-9-]+$/u)),
	version: Schema.String.check(Schema.isNonEmpty()),
	maps: Schema.Record(
		Schema.String.check(Schema.isPattern(/^[A-Za-z0-9][A-Za-z0-9_.-]{0,250}\.map$/u)),
		Digest,
	),
});

const CrashRecord = Schema.Struct({
	buildId: Schema.String.check(Schema.isNonEmpty()),
	stderr: Schema.String,
});

const ReleaseSourceMap = Schema.Struct({
	version: Schema.Literal(3),
	file: Schema.optionalKey(Schema.String),
	sources: Schema.Array(Schema.String),
	sourcesContent: Schema.optionalKey(Schema.Array(Schema.NullOr(Schema.String))),
	sourceRoot: Schema.optionalKey(Schema.String),
	names: Schema.Array(Schema.String),
	mappings: Schema.String,
});

async function boundedFile(path: string, maxBytes: number): Promise<Buffer> {
	const info = await lstat(path);
	if (!info.isFile() || info.size > maxBytes)
		throw new Error(`Invalid symbolication input: ${basename(path)}`);
	const bytes = await readFile(path);
	if (bytes.length > maxBytes) throw new Error("Symbolication input grew beyond its limit");
	return bytes;
}

const decodeJson = <S extends Schema.Top & { readonly DecodingServices: never }>(
	schema: S,
	bytes: Buffer,
	label: string,
): S["Type"] => {
	try {
		return Schema.decodeUnknownSync(schema)(JSON.parse(bytes.toString("utf8")));
	} catch {
		throw new Error(`${label} is malformed`);
	}
};

export async function symbolicateCrash(recordPath: string, symbolsDir?: string): Promise<string> {
	const record = resolve(recordPath);
	const crash = decodeJson(CrashRecord, await boundedFile(record, 1024 * 1024), basename(record));
	const directory = await realpath(resolve(symbolsDir ?? join(dirname(record), "symbols")));
	const index = decodeJson(
		SymbolIndex,
		await boundedFile(join(directory, "index.json"), 256 * 1024),
		"index.json",
	);
	if (index.commit !== crash.buildId && index.executableSha256 !== crash.buildId)
		throw new Error("Source maps belong to a different Hudson build");
	const maps = new Map<string, SourceMap>();
	for (const match of crash.stderr.matchAll(FRAME_RE)) {
		const file = match[2];
		if (!file?.startsWith(COMPILED_ROOT)) continue;
		const name = `${posix.basename(file)}.map`;
		const digest = index.maps[name];
		if (maps.has(name) || digest === undefined) continue;
		const bytes = await boundedFile(join(directory, name), 64 * 1024 * 1024);
		if (createHash("sha256").update(bytes).digest("hex") !== digest)
			throw new Error(`Source map checksum mismatch: ${name}`);
		const map = decodeJson(ReleaseSourceMap, bytes, name);
		maps.set(
			name,
			new SourceMap({
				version: map.version,
				file: map.file ?? "",
				sources: [...map.sources],
				sourcesContent: map.sourcesContent?.map((content) => content ?? "") ?? [],
				sourceRoot: map.sourceRoot ?? "",
				names: [...map.names],
				mappings: map.mappings,
			}),
		);
	}
	const result = crash.stderr.replaceAll(
		FRAME_RE,
		(frame, before: string, file: string, row: string, column: string, end: string, cr: string) => {
			if (!file.startsWith(COMPILED_ROOT)) return frame;
			const entry = maps
				.get(`${posix.basename(file)}.map`)
				?.findEntry(Number(row) - 1, Number(column) - 1);
			return entry && "originalSource" in entry && entry.originalSource
				? `${before}${entry.originalSource}:${entry.originalLine + 1}:${entry.originalColumn + 1}${end}${cr}`
				: frame;
		},
	);
	return result.endsWith("\n") ? result : `${result}\n`;
}
