import * as Schema from "effect/Schema";
import {
	BpSimulatorActionResult,
	BpSimulatorConsentResult,
	BpSimulatorListResult,
	BpSimulatorStreamResult,
	SimulatorActionKind,
	SimulatorHardwareButton,
	SimulatorIsolationMode,
	SimulatorPlatform,
	SimulatorSlot,
	SimulatorSnapshot,
} from "../bp/simulator.ts";
import { NonEmptyText, NonNegInt, PosInt } from "../fields.ts";
import { HostIdString, ThreadRefString } from "../ids.ts";
import { args, stored } from "../schema.ts";
import type { SspMethodContract } from "./primitives.ts";

const SimulatorListParams = args({
	hostId: Schema.optionalKey(HostIdString),
	threadId: Schema.optionalKey(ThreadRefString),
});

const SimulatorLaunchParams = args({
	hostId: Schema.optionalKey(HostIdString),
	threadId: ThreadRefString,
	udid: NonEmptyText,
	platform: Schema.optionalKey(SimulatorPlatform),
	bundleId: Schema.optionalKey(NonEmptyText),
	appPath: Schema.optionalKey(NonEmptyText),
	url: Schema.optionalKey(NonEmptyText),
	ancestorThreadId: Schema.optionalKey(ThreadRefString),
});

const SimulatorSnapshotParams = args({
	hostId: Schema.optionalKey(HostIdString),
	threadId: ThreadRefString,
	udid: NonEmptyText,
	callerId: Schema.optionalKey(NonEmptyText),
	internalSelector: Schema.optionalKey(Schema.Boolean),
	includeScreenshot: Schema.optionalKey(Schema.Boolean),
});

const SimulatorInteractParams = args({
	hostId: Schema.optionalKey(HostIdString),
	threadId: ThreadRefString,
	udid: NonEmptyText,
	action: SimulatorActionKind,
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
	generation: Schema.optionalKey(NonNegInt),
	ancestorThreadId: Schema.optionalKey(ThreadRefString),
});

const SimulatorStreamParams = args({
	hostId: Schema.optionalKey(HostIdString),
	threadId: Schema.optionalKey(ThreadRefString),
	udid: NonEmptyText,
	slot: SimulatorSlot,
	action: Schema.Literals(["open", "close", "frame"]),
	generation: NonNegInt,
	fps: Schema.optionalKey(PosInt),
	peerFeatures: Schema.optionalKey(Schema.Array(Schema.String)),
});

const SimulatorConsentParams = args({
	hostId: Schema.optionalKey(HostIdString),
	localProbe: NonEmptyText,
	udid: Schema.optionalKey(NonEmptyText),
	allow: Schema.optionalKey(Schema.Boolean),
	agentToolsEnabled: Schema.optionalKey(Schema.Boolean),
	isolationMode: Schema.optionalKey(SimulatorIsolationMode),
	releaseThreadId: Schema.optionalKey(ThreadRefString),
	claimThreadId: Schema.optionalKey(ThreadRefString),
});

const SimulatorSnapshotResult = stored({
	udid: NonEmptyText,
	snapshot: SimulatorSnapshot,
	screenshotBase64: Schema.optionalKey(Schema.String),
	mimeType: Schema.optionalKey(Schema.Literals(["image/jpeg", "image/png"])),
});

export const simulatorContracts = {
	"simulator.list": {
		mutation: false,
		replay: "safe",
		sinceMinor: 2,
		params: SimulatorListParams,
		result: BpSimulatorListResult,
	},
	"simulator.launch": {
		mutation: true,
		replay: "idempotent_receipt",
		sinceMinor: 2,
		params: SimulatorLaunchParams,
		result: BpSimulatorActionResult,
	},
	"simulator.snapshot": {
		mutation: false,
		replay: "safe",
		sinceMinor: 2,
		params: SimulatorSnapshotParams,
		result: SimulatorSnapshotResult,
	},
	"simulator.interact": {
		mutation: true,
		replay: "unsafe_no_retry",
		sinceMinor: 2,
		params: SimulatorInteractParams,
		result: BpSimulatorActionResult,
	},
	"simulator.stream": {
		mutation: true,
		replay: "idempotent_receipt",
		sinceMinor: 2,
		params: SimulatorStreamParams,
		result: BpSimulatorStreamResult,
	},
	"simulator.consent": {
		mutation: true,
		replay: "idempotent_receipt",
		sinceMinor: 2,
		directLocalOnly: true,
		params: SimulatorConsentParams,
		result: BpSimulatorConsentResult,
	},
} as const satisfies Record<string, SspMethodContract>;

export type SimulatorSspMethod = keyof typeof simulatorContracts;
