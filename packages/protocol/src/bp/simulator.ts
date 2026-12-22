import * as Schema from "effect/Schema";
import { NonEmptyText, NonNegInt, PosInt } from "../fields.ts";
import { ThreadRefString } from "../ids.ts";
import { args, stored } from "../schema.ts";

export const SimulatorPlatform = Schema.Literals(["ios", "android"]);
export type SimulatorPlatform = typeof SimulatorPlatform.Type;

const SimulatorUsageState = Schema.Literals(["in_use", "leased", "unassigned", "off"]);

export const SimulatorIsolationMode = Schema.Literals(["isolated", "shared"]);
export type SimulatorIsolationMode = typeof SimulatorIsolationMode.Type;

export const SimulatorSlot = Schema.Literals(["primary", "secondary"]);
export type SimulatorSlot = typeof SimulatorSlot.Type;

export const SimulatorActionKind = Schema.Literals([
	"list",
	"boot",
	"shutdown",
	"install",
	"launch",
	"open_url",
	"screenshot",
	"inspect",
	"release_a11y",
	"tap",
	"swipe",
	"type",
	"key",
	"button",
	"rotate",
	"fold",
]);
export type SimulatorActionKind = typeof SimulatorActionKind.Type;

export const SimulatorHardwareButton = Schema.Literals([
	"home",
	"lock",
	"back",
	"vol_up",
	"vol_down",
]);
export type SimulatorHardwareButton = typeof SimulatorHardwareButton.Type;

export const SimulatorDevice = stored({
	udid: NonEmptyText,
	name: NonEmptyText,
	platform: SimulatorPlatform,
	state: Schema.Literals(["Booted", "Shutdown", "Creating", "ShuttingDown"]),
	runtime: Schema.optionalKey(Schema.String),
	foldable: Schema.Boolean,
	hingeAngle: Schema.optionalKey(Schema.Finite),
	displayMode: Schema.optionalKey(Schema.Literals(["cover", "inner"])),
	usageState: SimulatorUsageState,
	ownerThreadId: Schema.optionalKey(Schema.NullOr(Schema.String)),
	bootInstance: Schema.optionalKey(Schema.NullOr(Schema.String)),
	inputAvailable: Schema.Boolean,
	consented: Schema.Boolean,
});
export type SimulatorDevice = typeof SimulatorDevice.Type;

const SimulatorBounds = stored({
	x: Schema.Finite,
	y: Schema.Finite,
	w: Schema.Finite,
	h: Schema.Finite,
});

export const SimulatorElementNode = stored({
	ref: NonEmptyText,
	role: Schema.String,
	cls: Schema.String,
	pkg: Schema.String,
	resourceId: Schema.String,
	label: Schema.String,
	value: Schema.optionalKey(Schema.String),
	password: Schema.Boolean,
	textLength: Schema.optionalKey(NonNegInt),
	clickable: Schema.Boolean,
	enabled: Schema.Boolean,
	focused: Schema.Boolean,
	scrollable: Schema.Boolean,
	underKeyboard: Schema.Boolean,
	rowContext: Schema.optionalKey(Schema.String),
	bounds: SimulatorBounds,
});
export type SimulatorElementNode = typeof SimulatorElementNode.Type;

export const SimulatorSnapshot = stored({
	udid: NonEmptyText,
	platform: SimulatorPlatform,
	foregroundApp: Schema.String,
	keyboardShown: Schema.Boolean,
	alerts: Schema.Array(Schema.String),
	contentHash: NonEmptyText,
	interactionHash: NonEmptyText,
	elements: Schema.Array(SimulatorElementNode),
	diffChurnRatio: Schema.optionalKey(Schema.Finite),
});
export type SimulatorSnapshot = typeof SimulatorSnapshot.Type;

export const SimulatorOperation = args({
	action: SimulatorActionKind,
	udid: Schema.optionalKey(NonEmptyText),
	platform: Schema.optionalKey(SimulatorPlatform),
	bundleId: Schema.optionalKey(NonEmptyText),
	appPath: Schema.optionalKey(NonEmptyText),
	url: Schema.optionalKey(NonEmptyText),
	selector: Schema.optionalKey(NonEmptyText),
	ref: Schema.optionalKey(NonEmptyText),
	ifInteraction: Schema.optionalKey(NonEmptyText),
	x: Schema.optionalKey(Schema.Finite),
	y: Schema.optionalKey(Schema.Finite),
	toX: Schema.optionalKey(Schema.Finite),
	toY: Schema.optionalKey(Schema.Finite),
	durationMs: Schema.optionalKey(PosInt),
	text: Schema.optionalKey(Schema.String),
	key: Schema.optionalKey(NonEmptyText),
	button: Schema.optionalKey(SimulatorHardwareButton),
	direction: Schema.optionalKey(Schema.Literals(["left", "right"])),
	angle: Schema.optionalKey(
		Schema.Finite.pipe(
			Schema.check(Schema.isGreaterThanOrEqualTo(0), Schema.isLessThanOrEqualTo(180)),
		),
	),
	callerId: Schema.optionalKey(NonEmptyText),
	internalSelector: Schema.optionalKey(Schema.Boolean),
	ancestorThreadId: Schema.optionalKey(ThreadRefString),
});
export type SimulatorOperation = typeof SimulatorOperation.Type;

export const BpSimulatorListParams = args({
	threadId: Schema.optionalKey(ThreadRefString),
});
export const BpSimulatorListResult = stored({
	devices: Schema.Array(SimulatorDevice),
	agentToolsEnabled: Schema.Boolean,
	isolationMode: SimulatorIsolationMode,
});

export const BpSimulatorActionParams = args({
	threadId: ThreadRefString,
	callId: NonEmptyText,
	operation: SimulatorOperation,
});
export const BpSimulatorActionResult = stored({
	ok: Schema.Boolean,
	action: SimulatorActionKind,
	udid: Schema.optionalKey(Schema.String),
	devices: Schema.optionalKey(Schema.Array(SimulatorDevice)),
	snapshot: Schema.optionalKey(SimulatorSnapshot),
	screenshotBase64: Schema.optionalKey(Schema.String),
	mimeType: Schema.optionalKey(Schema.Literals(["image/jpeg", "image/png"])),
	hingeAngle: Schema.optionalKey(Schema.Finite),
	displayMode: Schema.optionalKey(Schema.Literals(["cover", "inner"])),
	inputAvailable: Schema.optionalKey(Schema.Boolean),
	banner: Schema.optionalKey(Schema.String),
	detail: Schema.optionalKey(Schema.String),
});

export const BpSimulatorStreamParams = args({
	threadId: Schema.optionalKey(ThreadRefString),
	udid: NonEmptyText,
	slot: SimulatorSlot,
	action: Schema.Literals(["open", "close", "frame"]),
	generation: NonNegInt,
	fps: Schema.optionalKey(PosInt),
	peerFeatures: Schema.optionalKey(Schema.Array(Schema.String)),
});
export const BpSimulatorStreamResult = stored({
	udid: NonEmptyText,
	slot: SimulatorSlot,
	generation: NonNegInt,
	active: Schema.Boolean,
	codec: Schema.Literals(["browser-frame-bytes.v1", "inline-base64"]),
	inputAvailable: Schema.Boolean,
	banner: Schema.optionalKey(Schema.String),
	frameSeq: Schema.optionalKey(NonNegInt),
	width: Schema.optionalKey(PosInt),
	height: Schema.optionalKey(PosInt),
	dataBase64: Schema.optionalKey(Schema.String),
});

export const BpSimulatorConsentParams = args({
	udid: Schema.optionalKey(NonEmptyText),
	localProbe: NonEmptyText,
	allow: Schema.optionalKey(Schema.Boolean),
	agentToolsEnabled: Schema.optionalKey(Schema.Boolean),
	isolationMode: Schema.optionalKey(SimulatorIsolationMode),
	releaseThreadId: Schema.optionalKey(ThreadRefString),
	claimThreadId: Schema.optionalKey(ThreadRefString),
});
export const BpSimulatorConsentResult = stored({
	agentToolsEnabled: Schema.Boolean,
	isolationMode: SimulatorIsolationMode,
	allowedDevices: Schema.Array(Schema.String),
	sharedDevices: Schema.Array(Schema.String),
});

export const bpSimulatorMethods = {
	"simulator.list": { params: BpSimulatorListParams, result: BpSimulatorListResult },
	"simulator.action": { params: BpSimulatorActionParams, result: BpSimulatorActionResult },
	"simulator.stream": { params: BpSimulatorStreamParams, result: BpSimulatorStreamResult },
	"simulator.consent": { params: BpSimulatorConsentParams, result: BpSimulatorConsentResult },
} as const;
