import type { DesktopFeedPlatform, StandardReleaseChannel } from "@hudson/protocol/release";
import { parseReleaseVersion, precedesReleaseVersion } from "@hudson/protocol/version";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { updateCheckEffect } from "./check.ts";

export const DESKTOP_FEEDS_DDL = `CREATE TABLE IF NOT EXISTS desktop_feeds (
  channel TEXT NOT NULL CHECK (channel IN ('stable', 'beta', 'nightly')),
  platform TEXT NOT NULL CHECK (platform IN ('mac', 'linux', 'linux-arm64', 'win')),
  version TEXT NOT NULL,
  minimum_version TEXT NOT NULL,
  starts_at_ms INTEGER NOT NULL CHECK (starts_at_ms >= 0),
  rollout_percent INTEGER NOT NULL CHECK (rollout_percent BETWEEN 0 AND 100),
  metadata_json TEXT NOT NULL CHECK (json_valid(metadata_json) AND json_type(metadata_json) = 'object' AND json_extract(metadata_json, '$.version') IS version AND json_array_length(metadata_json, '$.files') > 0),
  PRIMARY KEY (channel, platform)
) STRICT;`;

export interface DesktopFeedRow {
	readonly version: string;
	readonly minimum_version: string;
	readonly rollout_percent: number;
	readonly starts_at_ms: number;
	readonly metadata_json: string;
}

export interface DesktopFeedsPort {
	prepare(query: string): {
		bind(...values: readonly string[]): { first(): Promise<DesktopFeedRow | null> };
	};
}

export class DesktopFeeds extends Context.Service<DesktopFeeds, DesktopFeedsPort>()(
	"@hudson/update/DesktopFeeds",
) {}

interface DesktopRoute {
	readonly channel: StandardReleaseChannel;
	readonly platform: DesktopFeedPlatform;
}

const channelPath = /^\/channels\/(stable|beta|nightly)\/latest(-mac|-linux(?:-arm64)?)?\.yml$/u;
const nativePath = /^\/(latest|beta|nightly)(-mac|-linux(?:-arm64)?)?\.yml$/u;

export function desktopRoute(path: string): DesktopRoute | undefined {
	const match = channelPath.exec(path) ?? nativePath.exec(path);
	if (!match?.[1]) return undefined;
	const channel = (match[1] === "latest" ? "stable" : match[1]) as StandardReleaseChannel;
	const platform = (match[2]?.slice(1) ?? "win") as DesktopFeedPlatform;
	return { channel, platform };
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function desktopFeed(
	request: Request,
	route: DesktopRoute,
): Effect.Effect<Response, unknown, DesktopFeeds> {
	return Effect.gen(function* () {
		const os = route.platform === "mac" ? "darwin" : route.platform === "win" ? "win32" : "linux";
		const clientOption = yield* updateCheckEffect(request, os, route.channel);
		if (Option.isNone(clientOption)) {
			return new Response(null, { status: 400 });
		}
		const db = yield* DesktopFeeds;
		const row = yield* Effect.tryPromise(() =>
			db
				.prepare(
					"SELECT version, minimum_version, rollout_percent, starts_at_ms, metadata_json FROM desktop_feeds WHERE channel = ? AND platform = ?",
				)
				.bind(route.channel, route.platform)
				.first(),
		);
		if (!row) {
			return new Response(null, { status: 404 });
		}
		const minimum = parseReleaseVersion(row.minimum_version);
		const latest = parseReleaseVersion(row.version);
		const parsedMetadata = yield* Effect.try({
			try: () => JSON.parse(row.metadata_json) as unknown,
			catch: (error) => error,
		}).pipe(Effect.option);
		if (
			!minimum ||
			!latest ||
			precedesReleaseVersion(latest, minimum) ||
			typeof row.rollout_percent !== "number" ||
			!Number.isFinite(row.rollout_percent) ||
			row.rollout_percent < 0 ||
			row.rollout_percent > 100 ||
			typeof row.starts_at_ms !== "number" ||
			!Number.isFinite(row.starts_at_ms) ||
			row.starts_at_ms < 0 ||
			Option.isNone(parsedMetadata) ||
			!isPlainRecord(parsedMetadata.value) ||
			!Array.isArray(parsedMetadata.value.files) ||
			parsedMetadata.value.files.length === 0 ||
			parsedMetadata.value.version !== row.version
		) {
			return new Response(null, { status: 503 });
		}
		const nowMs = yield* Clock.currentTimeMillis;
		const scheduledPercent = nowMs >= row.starts_at_ms ? row.rollout_percent : 0;
		const percent = precedesReleaseVersion(clientOption.value, minimum) ? 100 : scheduledPercent;
		const { stagingPercentage: _dropped, ...baseRecord } = parsedMetadata.value;
		const metadata = percent === 100 ? baseRecord : { ...baseRecord, stagingPercentage: percent };
		return new Response(request.method === "HEAD" ? null : JSON.stringify(metadata), {
			headers: {
				"Content-Type": "application/yaml",
				"Cache-Control": "no-store",
				Vary: "X-Hudson-Version, X-Hudson-Arch",
			},
		});
	});
}
