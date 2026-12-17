import type { CrashReport } from "@hudson/telemetry/product-edge";
import { originalPositionFor, TraceMap } from "@jridgewell/trace-mapping";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";

export interface ReleaseMapObject {
	text(): Promise<string>;
	arrayBuffer?(): Promise<ArrayBuffer>;
}

export interface ReleaseMapsPort {
	get(key: string): Promise<ReleaseMapObject | null>;
}

export class ReleaseMaps extends Context.Service<ReleaseMaps, ReleaseMapsPort>()(
	"@hudson/telemetry-endpoint/ReleaseMaps",
) {}

interface ResolvedCrashFrame {
	readonly source: string;
	readonly line: number;
	readonly column: number | null;
	readonly symbol?: string;
}

const EXCLUDED_SOURCE_SEGMENT_RE = /(?:^|[\\/])(?:node_modules|vendor|\.reference)(?:[\\/]|$)/u;
const HUDSON_SOURCE_PATH_RE =
	/(?:^|\/)((?:packages|apps)\/[a-z][a-z0-9-]*\/src\/(?:[\w.-]+\/)*[\w.-]+\.[cm]?[jt]sx?)$/u;

async function loadTraceMap(maps: ReleaseMapsPort, key: string): Promise<TraceMap | null> {
	const file = await maps.get(key);
	if (!file) return null;
	try {
		return new TraceMap(await file.text());
	} catch {
		return null;
	}
}

export function resolveCrashFrames(
	report: CrashReport,
	maps: ReleaseMapsPort,
	cache: Map<string, Promise<TraceMap | null>>,
): Effect.Effect<readonly ResolvedCrashFrame[], unknown> {
	return Effect.gen(function* () {
		const frames: ResolvedCrashFrame[] = [];
		for (const frame of report.frames) {
			const key = `releases/${report.buildId}/${report.target}/symbols/${frame.asset}.map`;
			let pending = cache.get(key);
			if (!pending) {
				pending = loadTraceMap(maps, key);
				cache.set(key, pending);
			}
			const map = yield* Effect.tryPromise(() => pending);
			if (!map) continue;
			const location = originalPositionFor(map, { line: frame.line, column: frame.column });
			if (!location.source || EXCLUDED_SOURCE_SEGMENT_RE.test(location.source)) {
				continue;
			}
			const normalized = location.source.replaceAll("\\", "/");
			const source = HUDSON_SOURCE_PATH_RE.exec(normalized)?.[1];
			if (
				!source ||
				source.includes("/node_modules/") ||
				source.includes("/vendor/") ||
				source.split("/").some((segment) => segment === "." || segment === "..") ||
				location.line === null
			) {
				continue;
			}
			frames.push({
				source,
				line: location.line,
				column: location.column,
				...(location.name ? { symbol: location.name } : {}),
			});
		}
		return frames;
	});
}
