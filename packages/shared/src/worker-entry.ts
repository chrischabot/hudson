import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

const BUNFS_URL_PREFIX = "file:///$bunfs/";
const BUNFS_PATH_PREFIX = "/$bunfs/";
const BUNFS_ROOT_URL = "file:///$bunfs/root/";

const WorkerEntryModeSchema = Schema.Literals(["source", "embedded"]);
type WorkerEntryMode = Schema.Schema.Type<typeof WorkerEntryModeSchema>;

const WorkerEntryErrorCodeSchema = Schema.Literals([
	"invalid_module_url",
	"invalid_source_path",
	"invalid_workspace_entry",
	"path_traversal",
]);

class WorkerEntryError extends Schema.TaggedError<WorkerEntryError>()("WorkerEntryError", {
	code: WorkerEntryErrorCodeSchema,
	message: Schema.String,
	moduleUrl: Schema.String,
	sourcePath: Schema.String,
	workspaceEntry: Schema.String,
	resolvedUrl: Schema.optionalKey(Schema.String),
}) {}

type RelativeWorkerPath = `./${string}` | `../${string}`;
type WorkspaceWorkerEntry = `packages/${string}`;
type WorkspaceAssetEntry = `packages/${string}` | `apps/${string}` | `assets/${string}`;

interface AssetEntrySpec {
	readonly moduleUrl: string;
	readonly sourcePath: RelativeWorkerPath;
	readonly workspaceEntry: WorkspaceAssetEntry;
}

interface ResolvedWorkerEntry {
	readonly url: URL;
	readonly mode: WorkerEntryMode;
	readonly specifier: string;
}

export function isCompiledBinaryUrl(moduleUrl: string): boolean {
	return moduleUrl.startsWith(BUNFS_URL_PREFIX) || moduleUrl.startsWith(BUNFS_PATH_PREFIX);
}

const ENCODED_DISALLOWED_RE = /%(?:00|2f|5c)/iu;
const ALLOWED_WORKSPACE_ROOTS = ["packages/", "apps/", "assets/"] as const;

function hasDisallowedCharacters(path: string): boolean {
	return (
		path.includes("\0") ||
		path.includes("\\") ||
		path.includes("?") ||
		path.includes("#") ||
		ENCODED_DISALLOWED_RE.test(path)
	);
}

function decodeSegments(path: string): readonly string[] | undefined {
	const rawSegments = path.split(/[/\\]/u);
	const decoded: string[] = [];
	for (const segment of rawSegments) {
		try {
			const value = decodeURIComponent(segment);
			if (value.includes("/") || value.includes("\\") || value.includes("\0")) return undefined;
			decoded.push(value);
		} catch {
			return undefined;
		}
	}
	return decoded;
}

function hasTraversalSegment(segments: readonly string[] | undefined): boolean {
	if (segments === undefined) return true;
	return segments.some((segment) => segment === "" || segment === "." || segment === "..");
}

function resolveValidatedWorker(
	spec: AssetEntrySpec,
): Effect.Effect<ResolvedWorkerEntry, WorkerEntryError> {
	if (!spec.moduleUrl || spec.moduleUrl.includes("\0")) {
		return Effect.fail(
			new WorkerEntryError({
				code: "invalid_module_url",
				message: "worker module URL must be a non-empty URL string",
				moduleUrl: spec.moduleUrl,
				sourcePath: spec.sourcePath,
				workspaceEntry: spec.workspaceEntry,
			}),
		);
	}
	if (
		(!spec.sourcePath.startsWith("./") && !spec.sourcePath.startsWith("../")) ||
		hasDisallowedCharacters(spec.sourcePath)
	) {
		return Effect.fail(
			new WorkerEntryError({
				code: "invalid_source_path",
				message: `worker source path must be a clean relative path: ${spec.sourcePath}`,
				moduleUrl: spec.moduleUrl,
				sourcePath: spec.sourcePath,
				workspaceEntry: spec.workspaceEntry,
			}),
		);
	}
	const workspaceRoot = ALLOWED_WORKSPACE_ROOTS.find((prefix) =>
		spec.workspaceEntry.startsWith(prefix),
	);
	if (!workspaceRoot || hasDisallowedCharacters(spec.workspaceEntry)) {
		return Effect.fail(
			new WorkerEntryError({
				code: "invalid_workspace_entry",
				message: `workspace entry must target packages/, apps/, or assets/: ${spec.workspaceEntry}`,
				moduleUrl: spec.moduleUrl,
				sourcePath: spec.sourcePath,
				workspaceEntry: spec.workspaceEntry,
			}),
		);
	}

	const embeddedNormalized = URL.parse(spec.workspaceEntry, BUNFS_ROOT_URL);
	if (!embeddedNormalized) {
		return Effect.fail(
			new WorkerEntryError({
				code: "invalid_workspace_entry",
				message: `workspace entry is not a valid URL path: ${spec.workspaceEntry}`,
				moduleUrl: spec.moduleUrl,
				sourcePath: spec.sourcePath,
				workspaceEntry: spec.workspaceEntry,
			}),
		);
	}
	const expectedPrefix = `${BUNFS_ROOT_URL}${workspaceRoot}`;
	const decodedEntrySegments = decodeSegments(spec.workspaceEntry);
	const normalizedPathname = embeddedNormalized.pathname;
	const decodedNormalizedSegments = normalizedPathname.startsWith("/")
		? decodeSegments(normalizedPathname.slice(1))
		: undefined;
	const normalizedPrefix = `/$bunfs/root/${workspaceRoot}`;
	if (
		!embeddedNormalized.href.startsWith(expectedPrefix) ||
		embeddedNormalized.protocol !== "file:" ||
		embeddedNormalized.search !== "" ||
		embeddedNormalized.hash !== "" ||
		hasTraversalSegment(decodedEntrySegments) ||
		hasTraversalSegment(decodedNormalizedSegments) ||
		!normalizedPathname.startsWith(normalizedPrefix)
	) {
		return Effect.fail(
			new WorkerEntryError({
				code: "path_traversal",
				message: `workspace entry escaped or violated bundle root: ${spec.workspaceEntry}`,
				moduleUrl: spec.moduleUrl,
				sourcePath: spec.sourcePath,
				workspaceEntry: spec.workspaceEntry,
				resolvedUrl: embeddedNormalized.href,
			}),
		);
	}

	if (isCompiledBinaryUrl(spec.moduleUrl)) {
		return Effect.succeed({
			url: embeddedNormalized,
			mode: "embedded",
			specifier: embeddedNormalized.href,
		});
	}

	const baseUrl = URL.parse(spec.moduleUrl);
	if (!baseUrl) {
		return Effect.fail(
			new WorkerEntryError({
				code: "invalid_module_url",
				message: `invalid worker module URL: ${spec.moduleUrl}`,
				moduleUrl: spec.moduleUrl,
				sourcePath: spec.sourcePath,
				workspaceEntry: spec.workspaceEntry,
			}),
		);
	}
	const sourceNormalized = URL.parse(spec.sourcePath, baseUrl);
	if (!sourceNormalized) {
		return Effect.fail(
			new WorkerEntryError({
				code: "invalid_source_path",
				message: `invalid worker source path: ${spec.sourcePath}`,
				moduleUrl: spec.moduleUrl,
				sourcePath: spec.sourcePath,
				workspaceEntry: spec.workspaceEntry,
			}),
		);
	}
	if (
		sourceNormalized.protocol !== baseUrl.protocol ||
		sourceNormalized.origin !== baseUrl.origin ||
		sourceNormalized.search !== "" ||
		sourceNormalized.hash !== ""
	) {
		return Effect.fail(
			new WorkerEntryError({
				code: "path_traversal",
				message: `worker source path escaped module origin: ${sourceNormalized.href}`,
				moduleUrl: spec.moduleUrl,
				sourcePath: spec.sourcePath,
				workspaceEntry: spec.workspaceEntry,
				resolvedUrl: sourceNormalized.href,
			}),
		);
	}

	return Effect.succeed({
		url: sourceNormalized,
		mode: "source",
		specifier: sourceNormalized.href,
	});
}

export function workerEntryUrl(
	moduleUrl: string,
	sourcePath: RelativeWorkerPath,
	workspaceEntry: WorkspaceWorkerEntry,
): URL {
	const exit = Effect.runSyncExit(
		resolveValidatedWorker({ moduleUrl, sourcePath, workspaceEntry }),
	);
	if (exit._tag === "Success") return exit.value.url;
	throw new RangeError(`invalid worker entry: ${workspaceEntry} (${sourcePath})`);
}

export function resolveWorkerEntry(
	spec: AssetEntrySpec,
): Effect.Effect<ResolvedWorkerEntry, WorkerEntryError> {
	return resolveValidatedWorker(spec);
}
