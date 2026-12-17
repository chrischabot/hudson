import { ChannelNameSchema } from "@hudson/protocol/release";
import { parseReleaseVersion, type ReleaseVersion } from "@hudson/protocol/version";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

const UpdateCheckOsSchema = Schema.Literals(["darwin", "linux", "win32"]);
type UpdateCheckOs = typeof UpdateCheckOsSchema.Type;

const UpdateCheckArchSchema = Schema.Literals(["arm64", "x64", "ia32", "arm"]);
type UpdateCheckArch = typeof UpdateCheckArchSchema.Type;

const UpdateCheckMetaSchema = Schema.Struct({
	os: UpdateCheckOsSchema,
	arch: UpdateCheckArchSchema,
	channel: ChannelNameSchema,
});

const decodeUpdateCheckMeta = Schema.decodeUnknownOption(UpdateCheckMetaSchema);

interface UpdateCheckRecord {
	readonly version: string;
	readonly os: UpdateCheckOs;
	readonly arch: UpdateCheckArch;
	readonly channel: string;
}

function updateCheck(
	request: Request,
	os: string | null,
	channel: string,
	onRecord?: (record: UpdateCheckRecord) => void,
): ReleaseVersion | undefined {
	const version = request.headers.get("x-hudson-version") ?? "";
	const arch = request.headers.get("x-hudson-arch") ?? "";
	const client = parseReleaseVersion(version);
	if (!client || !os) return undefined;
	const meta = decodeUpdateCheckMeta({ os, arch, channel });
	if (Option.isNone(meta)) return undefined;
	const record: UpdateCheckRecord = {
		version,
		os: meta.value.os,
		arch: meta.value.arch,
		channel: meta.value.channel,
	};
	if (onRecord) {
		onRecord(record);
	} else {
		console.log(JSON.stringify(record));
	}
	return client;
}

export function updateCheckEffect(
	request: Request,
	os: string | null,
	channel: string,
	onRecord?: (record: UpdateCheckRecord) => void,
): Effect.Effect<Option.Option<ReleaseVersion>> {
	return Effect.sync(() => Option.fromNullishOr(updateCheck(request, os, channel, onRecord)));
}
