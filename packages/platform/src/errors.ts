import * as Schema from "effect/Schema";

const PlatformErrorCodeSchema = Schema.Literals([
	"unsupported",
	"permission_denied",
	"unavailable",
	"aborted",
	"invalid_channel",
	"bridge_failed",
	"clipboard_failed",
	"storage_failed",
]);
type PlatformErrorCode = Schema.Schema.Type<typeof PlatformErrorCodeSchema>;

export class PlatformError extends Schema.TaggedError<PlatformError>()("PlatformError", {
	code: PlatformErrorCodeSchema,
	message: Schema.String,
	detail: Schema.optionalKey(Schema.String),
	channel: Schema.optionalKey(Schema.String),
}) {}

export function makePlatformError(
	code: PlatformErrorCode,
	message: string,
	options?: {
		readonly detail?: string;
		readonly channel?: string;
	},
): PlatformError {
	return new PlatformError({
		code,
		message,
		...(options?.detail !== undefined ? { detail: options.detail } : {}),
		...(options?.channel !== undefined ? { channel: options.channel } : {}),
	});
}
