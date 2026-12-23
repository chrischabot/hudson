import * as Schema from "effect/Schema";

export const UnknownRecordSchema = Schema.Record(Schema.String, Schema.Unknown);
export const OptionalPayloadSchema = Schema.Union([
	Schema.Undefined,
	Schema.Null,
	Schema.String,
	Schema.Number,
	Schema.Boolean,
	Schema.Array(Schema.Unknown),
	UnknownRecordSchema,
]);
export const VoidResponseSchema = Schema.Union([
	Schema.Undefined,
	Schema.Null,
	UnknownRecordSchema,
]);
export const BooleanResponseSchema = Schema.Union([Schema.Boolean, UnknownRecordSchema]);
export const StringPayloadSchema = Schema.String;
export const BytesLikeSchema = Schema.Union([
	Schema.instanceOf(Uint8Array),
	Schema.Array(Schema.Int),
	Schema.String,
]);
export const NonEmptyIdSchema = Schema.String.check(Schema.isMinLength(1));

export const KeysSignPayloadSchema = Schema.Union([
	BytesLikeSchema,
	Schema.Struct({ bytes: BytesLikeSchema }),
]);

export const KeysOpenPayloadSchema = Schema.Struct({
	key: Schema.Union([BytesLikeSchema, Schema.String]),
	associatedData: Schema.Union([BytesLikeSchema, Schema.String]),
	ciphertext: Schema.Union([BytesLikeSchema, Schema.String]),
});

export const IdScopedPayloadSchema = Schema.Union([
	NonEmptyIdSchema,
	Schema.StructWithRest(Schema.Struct({ id: NonEmptyIdSchema }), [UnknownRecordSchema]),
]);

export const ControlPlaneOriginPayloadSchema = Schema.Struct({
	id: NonEmptyIdSchema,
	origin: NonEmptyIdSchema,
});

export const ControlPlaneInvitePayloadSchema = Schema.Struct({
	origin: NonEmptyIdSchema,
	invite: NonEmptyIdSchema,
});

export const ControlPlaneDeployPayloadSchema = Schema.Struct({
	id: NonEmptyIdSchema,
	request: UnknownRecordSchema,
});

export const NotifyShowPayloadSchema = Schema.StructWithRest(
	Schema.Struct({
		id: NonEmptyIdSchema,
		title: Schema.String,
	}),
	[UnknownRecordSchema],
);

export const NotifyBadgePayloadSchema = Schema.Union([
	Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
	Schema.Struct({ count: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)) }),
]);

export const NotifyFinishPayloadSchema = Schema.Struct({
	id: NonEmptyIdSchema,
	review: Schema.Boolean,
});

export const ConnectorOpenPayloadSchema = Schema.Struct({
	kind: Schema.Literals(["directory", "host", "keeper", "ssh"]),
	key: NonEmptyIdSchema,
	hostId: Schema.optionalKey(NonEmptyIdSchema),
});

const PreviewBoundsSchema = Schema.Struct({
	x: Schema.Number,
	y: Schema.Number,
	width: Schema.Number,
	height: Schema.Number,
});

export const PreviewAttachPayloadSchema = Schema.Struct({
	id: NonEmptyIdSchema,
	target: Schema.Union([Schema.String, UnknownRecordSchema]),
});

export const PreviewBoundsPayloadSchema = Schema.Struct({
	id: NonEmptyIdSchema,
	bounds: PreviewBoundsSchema,
});

export const PreviewVisiblePayloadSchema = Schema.Struct({
	id: NonEmptyIdSchema,
	visible: Schema.Boolean,
});

export const SshSignInPayloadSchema = Schema.Struct({
	hostId: NonEmptyIdSchema,
	profileId: Schema.optionalKey(Schema.String),
});

export const SshCallbackPayloadSchema = Schema.Struct({
	hostId: NonEmptyIdSchema,
	callback: NonEmptyIdSchema,
});

export const SshPromptAnswerPayloadSchema = Schema.Struct({
	id: NonEmptyIdSchema,
	answer: Schema.NullOr(Schema.String),
});

export const SshLingerStartPayloadSchema = Schema.Struct({
	id: NonEmptyIdSchema,
	destination: NonEmptyIdSchema,
});

export const SshLingerInputPayloadSchema = Schema.Struct({
	id: NonEmptyIdSchema,
	text: Schema.String,
});

export const UpdateChannelSchema = Schema.Literals(["stable", "beta", "nightly"]);

export const FilesSaveOrOpenPayloadSchema = Schema.Struct({
	name: NonEmptyIdSchema,
	bytes: BytesLikeSchema,
});

export const FilesThreadExportPayloadSchema = Schema.Struct({
	id: NonEmptyIdSchema,
	thread: NonEmptyIdSchema,
	format: Schema.Literals(["archive", "jsonl"]),
});

export const FilesStreamWritePayloadSchema = Schema.Struct({
	id: NonEmptyIdSchema,
	chunk: BytesLikeSchema,
});

export const ThemeModePayloadSchema = Schema.Union([
	Schema.Literals(["light", "dark", "system"]),
	Schema.Struct({ theme: Schema.Literals(["light", "dark", "system"]) }),
]);

export const QuitPreferencesPayloadSchema = Schema.Struct({
	confirmQuit: Schema.Boolean,
	keepInMenuBar: Schema.Boolean,
});

export const WindowZoomPayloadSchema = Schema.Union([
	Schema.Literals(["in", "out", "reset"]),
	Schema.Number,
	Schema.Struct({ factor: Schema.Number }),
]);

export const WindowAheadPayloadSchema = Schema.Union([
	Schema.Literals(["ready", "drop"]),
	Schema.Struct({ load: NonEmptyIdSchema }),
]);
