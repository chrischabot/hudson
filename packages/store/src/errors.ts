import * as Schema from "effect/Schema";

const ProcessIdentitySchema = Schema.Struct({
	pid: Schema.Int.pipe(Schema.check(Schema.isGreaterThanOrEqualTo(1))),
	bootId: Schema.String.pipe(Schema.check(Schema.isMinLength(1))),
	processStart: Schema.String.pipe(Schema.check(Schema.isMinLength(1))),
});

export type ProcessIdentity = Schema.Schema.Type<typeof ProcessIdentitySchema>;

export const LockOwnerSchema = Schema.Struct({
	pid: Schema.Int.pipe(Schema.check(Schema.isGreaterThanOrEqualTo(1))),
	bootId: Schema.String.pipe(Schema.check(Schema.isMinLength(1))),
	processStart: Schema.String.pipe(Schema.check(Schema.isMinLength(1))),
	hostId: Schema.String.pipe(Schema.check(Schema.isMinLength(1))),
	runnerInstanceId: Schema.String.pipe(Schema.check(Schema.isMinLength(1))),
	runnerVersion: Schema.String.pipe(Schema.check(Schema.isMinLength(1))),
	acquiredMs: Schema.Number,
});

export type LockOwner = Schema.Schema.Type<typeof LockOwnerSchema>;

const PlacementStateSchema = Schema.Literals([
	"active",
	"quiescing",
	"migrating",
	"released",
	"forked",
]);

export type PlacementState = Schema.Schema.Type<typeof PlacementStateSchema>;

const PrivatePathErrorCodeSchema = Schema.Literals([
	"symlink",
	"not_directory",
	"not_regular_file",
	"bad_owner",
	"bad_mode",
	"inode_changed",
	"nlink_mismatch",
	"truncate_disallowed",
	"io",
	"invalid_record",
	"downgrade",
	"short_write",
	"size_mismatch",
	"digest_mismatch",
	"process_identity",
]);

const IsolatedReaderErrorCodeSchema = Schema.Literals([
	"spawn_failed",
	"protocol",
	"timeout",
	"aborted",
	"damaged",
	"unavailable",
	"non_zero_exit",
	"digest_mismatch",
]);

export class StoreError extends Schema.TaggedError<StoreError>()("StoreError", {
	message: Schema.String,
	code: Schema.optionalKey(Schema.String),
	cause: Schema.optionalKey(Schema.Unknown),
}) {}

export class PragmaMismatchError extends Schema.TaggedError<PragmaMismatchError>()(
	"PragmaMismatchError",
	{
		name: Schema.String,
		expected: Schema.Union([Schema.String, Schema.Number]),
		actual: Schema.Unknown,
		cause: Schema.optionalKey(Schema.Unknown),
	},
) {
	override get message(): string {
		return `PRAGMA ${this.name} expected ${String(this.expected)}, received ${String(this.actual)}`;
	}
}

export class BusyBeforeBeginError extends Schema.TaggedError<BusyBeforeBeginError>()(
	"BusyBeforeBeginError",
	{
		message: Schema.String,
		attempts: Schema.Number,
		cause: Schema.optionalKey(Schema.Unknown),
	},
) {}

export class FenceSupersededError extends Schema.TaggedError<FenceSupersededError>()(
	"FenceSupersededError",
	{
		message: Schema.String,
		expectedWriterEpoch: Schema.Number,
		actualWriterEpoch: Schema.Number,
		expectedPlacementEpoch: Schema.Number,
		actualPlacementEpoch: Schema.Number,
		placementState: Schema.String,
	},
) {}

export class CommitOutcomeUnknownError extends Schema.TaggedError<CommitOutcomeUnknownError>()(
	"CommitOutcomeUnknownError",
	{
		message: Schema.String,
		cause: Schema.optionalKey(Schema.Unknown),
		rollbackError: Schema.optionalKey(Schema.Unknown),
	},
) {}

export class LockHeldError extends Schema.TaggedError<LockHeldError>()("LockHeldError", {
	message: Schema.String,
	lockPath: Schema.String,
	owner: Schema.optionalKey(LockOwnerSchema),
}) {}

export class FutureSchemaVersionError extends Schema.TaggedError<FutureSchemaVersionError>()(
	"FutureSchemaVersionError",
	{
		message: Schema.String,
		component: Schema.String,
		minReaderVersion: Schema.Number,
		supportedVersion: Schema.Number,
	},
) {}

export class UnsupportedCapabilityError extends Schema.TaggedError<UnsupportedCapabilityError>()(
	"UnsupportedCapabilityError",
	{
		message: Schema.String,
		capability: Schema.String,
		minVersion: Schema.Number,
		supportedVersion: Schema.optionalKey(Schema.Number),
	},
) {}

export class PrivatePathError extends Schema.TaggedError<PrivatePathError>()("PrivatePathError", {
	message: Schema.String,
	path: Schema.String,
	code: PrivatePathErrorCodeSchema,
	cause: Schema.optionalKey(Schema.Unknown),
}) {}

export class IsolatedReaderError extends Schema.TaggedError<IsolatedReaderError>()(
	"IsolatedReaderError",
	{
		message: Schema.String,
		operation: Schema.String,
		code: IsolatedReaderErrorCodeSchema,
		exitCode: Schema.optionalKey(Schema.Number),
		stderr: Schema.optionalKey(Schema.String),
		cause: Schema.optionalKey(Schema.Unknown),
	},
) {}

export type StorageFailure =
	| StoreError
	| PragmaMismatchError
	| BusyBeforeBeginError
	| FenceSupersededError
	| CommitOutcomeUnknownError
	| LockHeldError
	| FutureSchemaVersionError
	| UnsupportedCapabilityError
	| PrivatePathError
	| IsolatedReaderError;
