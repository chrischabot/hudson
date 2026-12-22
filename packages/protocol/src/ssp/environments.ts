import * as Schema from "effect/Schema";
import { NonEmptyText, NonNegInt } from "../fields.ts";
import {
	ContainerHostIdString,
	HostIdString,
	InferenceProfileIdString,
	SandboxIdString,
} from "../ids.ts";
import { args, stored } from "../schema.ts";
import { IntAboveZero, Money } from "../shapes.ts";
import { SandboxSpec } from "./common.ts";
import type { SspMethodContract } from "./primitives.ts";

const ContainerHostState = stored({
	containerHostId: ContainerHostIdString,
	hostId: Schema.optionalKey(Schema.NullOr(HostIdString)),
	state: Schema.String,
});

const SandboxActionContract = {
	mutation: true,
	replay: "idempotent_receipt",
	params: args({ sandboxId: SandboxIdString }),
	result: stored({}),
} satisfies SspMethodContract;

export const environmentsContracts = {
	"sandbox.preflight": {
		mutation: false,
		replay: "safe",
		params: args({ spec: SandboxSpec, profileId: InferenceProfileIdString }),
		result: stored({
			keptBy: Schema.String,
			provider: NonEmptyText,
			providers: Schema.optionalKey(
				Schema.Array(stored({ id: NonEmptyText, label: Schema.optionalKey(NonEmptyText) })),
			),
			region: Schema.NullOr(NonEmptyText),
			regions: Schema.optionalKey(Schema.Array(NonEmptyText)),
			maxSessionMs: Schema.NullOr(IntAboveZero),
			ceiling: Schema.String,
			turnover: Schema.String,
			inferenceCustody: Schema.String,
			sessionStore: Schema.NullOr(Schema.String),
			size: stored({
				cpu: Schema.Finite.pipe(Schema.check(Schema.isGreaterThan(0))),
				memoryMb: IntAboveZero,
				diskGb: Schema.optionalKey(Schema.Finite.pipe(Schema.check(Schema.isGreaterThan(0)))),
				costPerDay: Schema.NullOr(Money),
				costBasis: Schema.optionalKey(Schema.String),
			}),
			sizes: Schema.Array(
				stored({
					cpu: Schema.Finite.pipe(Schema.check(Schema.isGreaterThan(0))),
					memoryMb: IntAboveZero,
					diskGb: Schema.optionalKey(Schema.Finite.pipe(Schema.check(Schema.isGreaterThan(0)))),
					costPerDay: Schema.NullOr(Money),
					costBasis: Schema.optionalKey(Schema.String),
				}),
			),
			hasProviderKey: Schema.Boolean,
			admission: Schema.String,
		}),
	},
	"sandbox.resume": SandboxActionContract,
	"sandbox.release": SandboxActionContract,
	"sandbox.reclaim": SandboxActionContract,
	"sandbox.resize": {
		mutation: true,
		replay: "idempotent_receipt",
		params: args({
			sandboxId: SandboxIdString,
			expectEpoch: IntAboveZero,
			cpu: Schema.Finite.pipe(Schema.check(Schema.isGreaterThan(0))),
			memoryMb: IntAboveZero,
			diskGb: Schema.optionalKey(Schema.Finite.pipe(Schema.check(Schema.isGreaterThan(0)))),
			region: Schema.optionalKey(NonEmptyText),
			turnover: Schema.Literals(["next", "now"]),
		}),
		result: stored({ epoch: IntAboveZero, scheduled: Schema.Literal(true) }),
	},
	"sandbox.provider.replica": {
		mutation: true,
		replay: "idempotent_receipt",
		params: args({
			provider: NonEmptyText,
			sourceRevision: IntAboveZero,
			sourceHostId: HostIdString,
			action: Schema.Literals(["set", "remove"]),
			key: Schema.optionalKey(NonEmptyText),
		}),
		result: stored({ applied: Schema.Boolean }),
	},
	"sandbox.provider.remove": {
		mutation: true,
		replay: "idempotent_receipt",
		params: args({ provider: NonEmptyText }),
		result: stored({}),
	},
	"sandbox.provider.set": {
		mutation: true,
		replay: "idempotent_receipt",
		params: args({ provider: NonEmptyText, key: NonEmptyText }),
		result: stored({ key: Schema.optionalKey(Schema.Never) }),
	},
	"container.engines": {
		mutation: false,
		replay: "safe",
		params: args({}),
		result: stored({
			engines: Schema.Array(
				stored({
					kind: Schema.String,
					product: NonEmptyText,
					version: Schema.String,
					apiVersion: Schema.optionalKey(Schema.String),
					rootless: Schema.Boolean,
					os: Schema.String,
					arch: Schema.String,
					boundary: Schema.String,
					available: Schema.Boolean,
					problems: Schema.Array(Schema.String),
				}),
			),
		}),
	},
	"container.create": {
		mutation: true,
		replay: "idempotent_receipt",
		params: args({
			name: Schema.String.pipe(Schema.check(Schema.isPattern(/^[A-Za-z0-9][A-Za-z0-9_.-]*$/u))),
			engine: Schema.Literals(["docker", "apple"]),
			image: Schema.optionalKey(NonEmptyText),
			imageDigest: Schema.optionalKey(
				Schema.String.pipe(Schema.check(Schema.isPattern(/^sha256:[a-f0-9]{64}$/u))),
			),
			network: Schema.optionalKey(Schema.Literals(["engine", "none"])),
			limits: Schema.optionalKey(
				args({
					cpus: Schema.optionalKey(Schema.Finite.pipe(Schema.check(Schema.isGreaterThan(0)))),
					memoryMiB: Schema.optionalKey(IntAboveZero),
					pids: Schema.optionalKey(IntAboveZero),
				}),
			),
			options: Schema.optionalKey(
				args({
					sshAgent: Schema.optionalKey(Schema.Boolean),
					engineSocket: Schema.optionalKey(Schema.Boolean),
					privileged: Schema.optionalKey(Schema.Boolean),
					devices: Schema.optionalKey(Schema.Array(NonEmptyText)),
					capabilities: Schema.optionalKey(Schema.Array(NonEmptyText)),
				}),
			),
			mounts: Schema.optionalKey(
				Schema.Array(args({ source: NonEmptyText, readOnly: Schema.optionalKey(Schema.Boolean) })),
			),
			idleStopS: Schema.optionalKey(Schema.NullOr(NonNegInt)),
		}),
		result: ContainerHostState,
	},
	"container.start": {
		mutation: true,
		replay: "idempotent_receipt",
		params: args({ containerHostId: ContainerHostIdString }),
		result: ContainerHostState,
	},
	"container.stop": {
		mutation: true,
		replay: "idempotent_receipt",
		params: args({
			containerHostId: ContainerHostIdString,
			liveCommands: Schema.optionalKey(Schema.Literals(["wait", "stop"])),
		}),
		result: ContainerHostState,
	},
	"container.recreate": {
		mutation: true,
		replay: "idempotent_receipt",
		params: args({
			containerHostId: ContainerHostIdString,
			changes: Schema.optionalKey(
				args({
					image: Schema.optionalKey(NonEmptyText),
					imageDigest: Schema.optionalKey(
						Schema.String.pipe(Schema.check(Schema.isPattern(/^sha256:[a-f0-9]{64}$/u))),
					),
					network: Schema.optionalKey(Schema.Literals(["engine", "none"])),
					limits: Schema.optionalKey(
						args({
							cpus: Schema.optionalKey(Schema.Finite.pipe(Schema.check(Schema.isGreaterThan(0)))),
							memoryMiB: Schema.optionalKey(IntAboveZero),
							pids: Schema.optionalKey(IntAboveZero),
						}),
					),
					options: Schema.optionalKey(
						args({
							sshAgent: Schema.optionalKey(Schema.Boolean),
							engineSocket: Schema.optionalKey(Schema.Boolean),
							privileged: Schema.optionalKey(Schema.Boolean),
							devices: Schema.optionalKey(Schema.Array(NonEmptyText)),
							capabilities: Schema.optionalKey(Schema.Array(NonEmptyText)),
						}),
					),
					mounts: Schema.optionalKey(
						Schema.Array(
							args({ source: NonEmptyText, readOnly: Schema.optionalKey(Schema.Boolean) }),
						),
					),
					idleStopS: Schema.optionalKey(Schema.NullOr(NonNegInt)),
				}),
			),
		}),
		result: ContainerHostState,
	},
	"container.destroy": {
		mutation: true,
		replay: "unsafe_no_retry",
		params: args({
			containerHostId: ContainerHostIdString,
			threads: Schema.optionalKey(NonEmptyText),
			keepVolumes: Schema.optionalKey(Schema.Boolean),
		}),
		result: ContainerHostState,
	},
} satisfies Readonly<Record<string, SspMethodContract>>;
