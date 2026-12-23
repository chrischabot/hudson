import * as Schema from "effect/Schema";
import {
	HttpsUrl,
	HttpUrl,
	NonEmptyText,
	NonNegInt,
	ProfileSlug,
	SemverString,
	ValidUrl,
} from "../fields.ts";
import { ContainerHostIdString, HostIdString, ThreadIdString } from "../ids.ts";
import { args, stored } from "../schema.ts";
import { HarnessAvailability, InferenceProxyUrl, IntAboveZero, TrimmedText } from "../shapes.ts";
import { isValidReleaseVersion, type SspMethodContract } from "./primitives.ts";

const CredentialFreeHttpUrl = HttpUrl.pipe(
	Schema.check(
		Schema.makeFilter((value) => {
			const url = URL.parse(value);
			return url !== null && !url.username && !url.password;
		}),
	),
);

const OptionalHarnessProfiles = Schema.optionalKey(
	Schema.Array(
		stored({
			profileId: ProfileSlug,
			label: Schema.String.pipe(
				Schema.check(
					Schema.makeFilter((value) => {
						const trimmed = value.trim();
						return trimmed.length >= 1 && trimmed.length <= 80;
					}),
				),
			),
		}),
	),
);

const OptionalAbsolutePath = Schema.optionalKey(
	Schema.NullOr(Schema.String.pipe(Schema.check(Schema.isStartingWith("/")))),
);

const OptionalRegexSources = Schema.optionalKey(
	Schema.Array(
		Schema.String.pipe(
			Schema.check(
				Schema.makeFilter((source) => {
					try {
						new RegExp(source);
						return true;
					} catch {
						return false;
					}
				}),
			),
		),
	),
);

const OptionalOtlpEndpoint = Schema.optionalKey(
	Schema.NullOr(Schema.Union([Schema.Literal(""), CredentialFreeHttpUrl])),
);

const HostSettingsState = stored({
	settingsRevision: Schema.optionalKey(NonNegInt),
	settings: stored({
		name: Schema.optionalKey(TrimmedText),
		"inference.proxy": Schema.optionalKey(Schema.NullOr(InferenceProxyUrl)),
		"inference.projectReportIntervalMs": Schema.optionalKey(IntAboveZero),
		"commerce.signatureTags": Schema.optionalKey(
			Schema.Record(
				Schema.String,
				Schema.String.pipe(Schema.check(Schema.isPattern(/^[a-zA-Z0-9_.-]{1,64}$/u))),
			).pipe(
				Schema.check(
					Schema.makeFilter((record) =>
						Object.keys(record).every((originKey) => {
							const parsed = URL.parse(originKey);
							return parsed !== null && parsed.protocol === "https:" && parsed.origin === originKey;
						}),
					),
				),
			),
		),
		"telemetry.otlp.traces": OptionalOtlpEndpoint,
		"telemetry.otlp.metrics": OptionalOtlpEndpoint,
		"telemetry.otlp.logs": OptionalOtlpEndpoint,
		"telemetry.otlp.content": Schema.optionalKey(
			Schema.NullOr(
				Schema.Union([
					Schema.Literal("NO_CONTENT"),
					Schema.Literal("SPAN_ONLY"),
					Schema.Literal("EVENT_ONLY"),
					Schema.Literal("SPAN_AND_EVENT"),
				]),
			),
		),
		"telemetry.product.usage": Schema.optionalKey(Schema.Boolean),
		"telemetry.product.crashes": Schema.optionalKey(Schema.Boolean),
		"telemetry.product.origin": OptionalOtlpEndpoint,
		"release.advisoryOrigin": Schema.optionalKey(
			Schema.NullOr(HttpsUrl.pipe(Schema.check(Schema.isMaxLength(4096)))),
		),
		"runSlots.limit": Schema.optionalKey(Schema.NullOr(IntAboveZero)),
		sandboxRequired: Schema.optionalKey(Schema.Boolean),
		"directory.padShells": Schema.optionalKey(Schema.Boolean),
		"events.alwaysOn": Schema.optionalKey(Schema.Boolean),
		"toolenv.exclude": Schema.optionalKey(Schema.Array(NonEmptyText)),
		"move.excludeSecretFiles": Schema.optionalKey(Schema.Boolean),
		"guard.local": Schema.optionalKey(Schema.Boolean),
		"capabilities.browser.shared_sites": Schema.optionalKey(
			Schema.Array(
				stored({
					threadId: ThreadIdString,
					name: NonEmptyText,
					allowForms: Schema.optionalKey(Schema.Boolean),
					url: CredentialFreeHttpUrl,
				}),
			).pipe(
				Schema.check(
					Schema.makeFilter(
						(sites) =>
							new Set(sites.map((site) => JSON.stringify([site.threadId, site.name]))).size ===
							sites.length,
					),
				),
			),
		),
		"capabilities.browser.preferred_owner_host": Schema.optionalKey(Schema.NullOr(NonEmptyText)),
		"capabilities.payments.rail_order": Schema.optionalKey(
			Schema.NullOr(
				Schema.Array(
					Schema.String.pipe(Schema.check(Schema.isMinLength(1), Schema.isMaxLength(64))),
				).pipe(Schema.check(Schema.isMaxLength(16))),
			),
		),
		"capabilities.web.hosted_search": Schema.optionalKey(Schema.Boolean),
		"capabilities.web.local_origins": Schema.optionalKey(
			Schema.Array(
				HttpUrl.pipe(
					Schema.check(
						Schema.makeFilter((value) => {
							const url = URL.parse(value);
							return (
								url !== null &&
								!url.username &&
								!url.password &&
								url.pathname === "/" &&
								!url.search &&
								!url.hash
							);
						}),
					),
				),
			),
		),
		"capabilities.computer.enabled": Schema.optionalKey(Schema.Boolean),
		"capabilities.computer.runtime_path": OptionalAbsolutePath,
		"capabilities.computer.service_path": OptionalAbsolutePath,
		"capabilities.computer.codex_home": OptionalAbsolutePath,
		slotHoldMs: Schema.optionalKey(NonNegInt),
		"admission.ageingMs": Schema.optionalKey(IntAboveZero),
		"scheduler.tickMs": Schema.optionalKey(IntAboveZero),
		"checkpoint.maxPerThread": Schema.optionalKey(IntAboveZero),
		"checkpoint.largeFileBytes": Schema.optionalKey(IntAboveZero),
		"checkpoint.idleRetentionMs": Schema.optionalKey(IntAboveZero),
		"checkpoint.storeLimitBytes": Schema.optionalKey(IntAboveZero),
		"scheduler.sleepJumpTicks": Schema.optionalKey(IntAboveZero),
		"scheduler.jitterPercent": Schema.optionalKey(
			Schema.Finite.pipe(
				Schema.check(Schema.isGreaterThanOrEqualTo(0), Schema.isLessThanOrEqualTo(100)),
			),
		),
		"disk.pauseBelowBytes": Schema.optionalKey(NonNegInt),
		"disk.resumeAboveBytes": Schema.optionalKey(NonNegInt),
		"runner.maintenanceDeadlineMs": Schema.optionalKey(IntAboveZero),
		"runner.heartbeatTimeoutMs": Schema.optionalKey(IntAboveZero),
		"runner.concurrentLoads": Schema.optionalKey(IntAboveZero),
		"runner.viewCapacity": Schema.optionalKey(IntAboveZero),
		"runner.idleWithoutSubscribersMs": Schema.optionalKey(NonNegInt),
		"runner.idleWithSubscribersMs": Schema.optionalKey(NonNegInt),
		"runner.idleUnwatchedLimit": Schema.optionalKey(NonNegInt),
		"sleep.inhibitorGraceMs": Schema.optionalKey(NonNegInt),
		"commands.maxTtlMs": Schema.optionalKey(IntAboveZero),
		"commands.serverPatterns": OptionalRegexSources,
		"runner.memoryHigh": Schema.optionalKey(Schema.NullOr(IntAboveZero)),
		"runner.memoryMax": Schema.optionalKey(Schema.NullOr(IntAboveZero)),
		"runner.tasksMax": Schema.optionalKey(Schema.NullOr(IntAboveZero)),
		"sandbox.pauseWhileLimited": Schema.optionalKey(Schema.Boolean),
		"sandbox.releaseAfterIdleDays": Schema.optionalKey(Schema.NullOr(IntAboveZero)),
		"container.docker.endpoint": Schema.optionalKey(Schema.NullOr(NonEmptyText)),
		"container.apple.path": OptionalAbsolutePath,
		"sandbox.idlePauseMin": Schema.optionalKey(NonNegInt),
		"sandbox.fly.endpoint": Schema.optionalKey(Schema.NullOr(NonEmptyText)),
		"sandbox.fly.edge": Schema.optionalKey(Schema.NullOr(NonEmptyText)),
		"sandbox.budgets": Schema.optionalKey(Schema.Array(Schema.String)),
		"harnesses.codex.enabled": Schema.optionalKey(Schema.Boolean),
		"harnesses.codex.binary_path": OptionalAbsolutePath,
		"harnesses.codex.auth_mode": Schema.optionalKey(
			Schema.Literals(["hudson_broker", "local_login"]),
		),
		"harnesses.codex.profiles": OptionalHarnessProfiles,
		"harnesses.antigravity.enabled": Schema.optionalKey(Schema.Boolean),
		"harnesses.antigravity.binary_path": OptionalAbsolutePath,
		"harnesses.antigravity.profiles": OptionalHarnessProfiles,
		"harnesses.antigravity.allow_prompt_append": Schema.optionalKey(Schema.Boolean),
		"harnesses.claude.enabled": Schema.optionalKey(Schema.Boolean),
		"harnesses.claude.binary_path": OptionalAbsolutePath,
		"harnesses.claude.profiles": OptionalHarnessProfiles,
		daemonFrameBytes: Schema.optionalKey(Schema.Literal(16777216)),
		runnerFrameBytes: Schema.optionalKey(Schema.Literal(67108864)),
	}),
});

const OptionalHarnessProfilesPatch = Schema.optionalKey(
	Schema.Array(
		args({
			profileId: ProfileSlug,
			label: Schema.String.pipe(
				Schema.check(
					Schema.makeFilter((value) => {
						const trimmed = value.trim();
						return trimmed.length >= 1 && trimmed.length <= 80;
					}),
				),
			),
		}),
	),
);

export const settingsContracts = {
	"host.facts": {
		mutation: false,
		params: args({}),
		result: stored({
			headAge: Schema.optionalKey(
				stored({
					lastVerifiedAt: Schema.NullOr(NonNegInt),
					warning: Schema.Boolean,
					stale: Schema.Boolean,
				}),
			),
			hostId: HostIdString,
			kind: Schema.String,
			name: NonEmptyText,
			platform: NonEmptyText,
			version: Schema.String.pipe(
				Schema.check(
					Schema.isPattern(
						/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/u,
					),
				),
			),
			ssp: Schema.Array(Schema.String.pipe(Schema.check(Schema.isPattern(/^\d+\.\d+$/u)))).pipe(
				Schema.check(Schema.isMinLength(1)),
			),
			hostClass: Schema.String,
			rp: NonEmptyText,
			cores: IntAboveZero,
			memoryBytes: IntAboveZero,
			sleeps: Schema.Boolean,
			guiServices: Schema.Boolean,
			desktopParts: Schema.Array(Schema.String),
			sandbox: stored({
				available: Schema.Boolean,
				mechanism: Schema.String,
				missing: Schema.Array(NonEmptyText),
			}),
			serviceManager: Schema.String,
			macosMode: Schema.NullOr(Schema.String),
			linger: Schema.NullOr(Schema.Boolean),
			slots: stored({
				limit: Schema.optionalKey(IntAboveZero),
				reserved: Schema.optionalKey(NonNegInt),
				inUse: NonNegInt,
				admission: Schema.String,
			}),
			guard: stored({ local: Schema.Boolean }),
			keptBy: Schema.optionalKey(Schema.String),
			custodianOf: Schema.Array(HostIdString),
			custodian: Schema.optionalKey(HostIdString),
			keeper: Schema.optionalKey(
				stored({
					url: ValidUrl,
					id: Schema.String.pipe(
						Schema.check(Schema.isPattern(/^kpr_[0-7][0-9A-HJKMNP-TV-Z]{25}$/u)),
					),
				}),
			),
			clockSkewMs: Schema.Int,
			updateOutcomes: Schema.optionalKey(
				Schema.Array(
					stored({
						at: NonNegInt,
						outcome: Schema.String,
						fromVersion: SemverString.pipe(Schema.check(Schema.makeFilter(isValidReleaseVersion))),
						toVersion: SemverString.pipe(Schema.check(Schema.makeFilter(isValidReleaseVersion))),
						id: Schema.optionalKey(NonEmptyText),
					}),
				),
			),
			lastUpdate: Schema.NullOr(
				stored({
					phase: Schema.String,
					fromVersion: NonEmptyText,
					toVersion: NonEmptyText,
					at: NonNegInt,
					stderrTail: Schema.optionalKey(Schema.String),
				}),
			),
			configRevision: Schema.NullOr(NonEmptyText),
			problems: Schema.Array(
				stored({
					code: NonEmptyText,
					status: Schema.String,
					detail: Schema.String,
					command: Schema.optionalKey(NonEmptyText),
				}),
			),
			container: Schema.optionalKey(
				stored({
					engine: Schema.String,
					product: NonEmptyText,
					parentHostId: HostIdString,
					boundary: Schema.String,
					network: Schema.String,
					mounts: Schema.Array(stored({ source: NonEmptyText, readOnly: Schema.Boolean })),
					options: stored({
						sshAgent: Schema.optionalKey(Schema.Boolean),
						engineSocket: Schema.optionalKey(Schema.Boolean),
						privileged: Schema.optionalKey(Schema.Boolean),
						devices: Schema.optionalKey(Schema.Array(NonEmptyText)),
						capabilities: Schema.optionalKey(Schema.Array(NonEmptyText)),
					}),
					state: Schema.String,
					idleStopS: Schema.NullOr(NonNegInt),
				}),
			),
			containerHosts: Schema.optionalKey(
				Schema.Array(
					stored({
						containerHostId: ContainerHostIdString,
						hostId: Schema.NullOr(HostIdString),
						name: NonEmptyText,
						state: Schema.String,
					}),
				),
			),
			harnesses: Schema.optionalKey(Schema.Array(HarnessAvailability)),
			browserTargets: Schema.optionalKey(
				Schema.Array(
					stored({
						kind: Schema.String,
						id: NonEmptyText,
						label: Schema.String,
						connected: Schema.Boolean,
					}),
				),
			),
			onePasswordModes: Schema.optionalKey(Schema.Array(Schema.String)),
			ownerChromeConnected: Schema.optionalKey(Schema.Boolean),
			ownerChromeBrowsers: Schema.optionalKey(Schema.Array(NonEmptyText)),
			onePasswordDesktopReady: Schema.optionalKey(Schema.Boolean),
			preferredBrowserHost: Schema.optionalKey(Schema.Boolean),
		}),
	},
	"host.storage": {
		mutation: false,
		params: args({}),
		result: stored({
			measuredAt: NonNegInt,
			disk: Schema.NullOr(stored({ freeBytes: NonNegInt, totalBytes: NonNegInt })),
			areas: Schema.Array(stored({ area: Schema.String, bytes: NonNegInt })),
			threads: Schema.Array(stored({ threadId: ThreadIdString, bytes: NonNegInt })),
		}),
	},
	"host.settings.get": { mutation: false, params: args({}), result: HostSettingsState },
	"host.settings.set": {
		mutation: true,
		params: args({
			settings: args({
				name: Schema.optionalKey(TrimmedText),
				"inference.proxy": Schema.optionalKey(Schema.NullOr(InferenceProxyUrl)),
				"inference.projectReportIntervalMs": Schema.optionalKey(IntAboveZero),
				"commerce.signatureTags": Schema.optionalKey(
					Schema.Record(
						Schema.String,
						Schema.String.pipe(Schema.check(Schema.isPattern(/^[a-zA-Z0-9_.-]{1,64}$/u))),
					).pipe(
						Schema.check(
							Schema.makeFilter((record) =>
								Object.keys(record).every((originKey) => {
									const parsed = URL.parse(originKey);
									return (
										parsed !== null && parsed.protocol === "https:" && parsed.origin === originKey
									);
								}),
							),
						),
					),
				),
				"telemetry.otlp.traces": OptionalOtlpEndpoint,
				"telemetry.otlp.metrics": OptionalOtlpEndpoint,
				"telemetry.otlp.logs": OptionalOtlpEndpoint,
				"telemetry.otlp.content": Schema.optionalKey(
					Schema.NullOr(
						Schema.Union([
							Schema.Literal("NO_CONTENT"),
							Schema.Literal("SPAN_ONLY"),
							Schema.Literal("EVENT_ONLY"),
							Schema.Literal("SPAN_AND_EVENT"),
						]),
					),
				),
				"telemetry.product.usage": Schema.optionalKey(Schema.Boolean),
				"telemetry.product.crashes": Schema.optionalKey(Schema.Boolean),
				"telemetry.product.origin": OptionalOtlpEndpoint,
				"release.advisoryOrigin": Schema.optionalKey(
					Schema.NullOr(HttpsUrl.pipe(Schema.check(Schema.isMaxLength(4096)))),
				),
				"runSlots.limit": Schema.optionalKey(Schema.NullOr(IntAboveZero)),
				sandboxRequired: Schema.optionalKey(Schema.Boolean),
				"directory.padShells": Schema.optionalKey(Schema.Boolean),
				"events.alwaysOn": Schema.optionalKey(Schema.Boolean),
				"toolenv.exclude": Schema.optionalKey(Schema.Array(NonEmptyText)),
				"move.excludeSecretFiles": Schema.optionalKey(Schema.Boolean),
				"guard.local": Schema.optionalKey(Schema.Boolean),
				"capabilities.browser.shared_sites": Schema.optionalKey(
					Schema.Array(
						stored({
							threadId: ThreadIdString,
							name: NonEmptyText,
							allowForms: Schema.optionalKey(Schema.Boolean),
							url: CredentialFreeHttpUrl,
						}),
					).pipe(
						Schema.check(
							Schema.makeFilter(
								(sites) =>
									new Set(sites.map((site) => JSON.stringify([site.threadId, site.name]))).size ===
									sites.length,
							),
						),
					),
				),
				"capabilities.browser.preferred_owner_host": Schema.optionalKey(
					Schema.NullOr(NonEmptyText),
				),
				"capabilities.payments.rail_order": Schema.optionalKey(
					Schema.NullOr(
						Schema.Array(
							Schema.String.pipe(Schema.check(Schema.isMinLength(1), Schema.isMaxLength(64))),
						).pipe(Schema.check(Schema.isMaxLength(16))),
					),
				),
				"capabilities.web.hosted_search": Schema.optionalKey(Schema.NullOr(Schema.Boolean)),
				"capabilities.web.local_origins": Schema.optionalKey(
					Schema.Array(
						HttpUrl.pipe(
							Schema.check(
								Schema.makeFilter((value) => {
									const url = URL.parse(value);
									return (
										url !== null &&
										!url.username &&
										!url.password &&
										url.pathname === "/" &&
										!url.search &&
										!url.hash
									);
								}),
							),
						),
					),
				),
				"capabilities.computer.enabled": Schema.optionalKey(Schema.Boolean),
				"capabilities.computer.runtime_path": OptionalAbsolutePath,
				"capabilities.computer.service_path": OptionalAbsolutePath,
				"capabilities.computer.codex_home": OptionalAbsolutePath,
				slotHoldMs: Schema.optionalKey(NonNegInt),
				"admission.ageingMs": Schema.optionalKey(IntAboveZero),
				"scheduler.tickMs": Schema.optionalKey(IntAboveZero),
				"checkpoint.maxPerThread": Schema.optionalKey(IntAboveZero),
				"checkpoint.largeFileBytes": Schema.optionalKey(IntAboveZero),
				"checkpoint.idleRetentionMs": Schema.optionalKey(IntAboveZero),
				"checkpoint.storeLimitBytes": Schema.optionalKey(IntAboveZero),
				"scheduler.sleepJumpTicks": Schema.optionalKey(IntAboveZero),
				"scheduler.jitterPercent": Schema.optionalKey(
					Schema.Finite.pipe(
						Schema.check(Schema.isGreaterThanOrEqualTo(0), Schema.isLessThanOrEqualTo(100)),
					),
				),
				"disk.pauseBelowBytes": Schema.optionalKey(NonNegInt),
				"disk.resumeAboveBytes": Schema.optionalKey(NonNegInt),
				"runner.maintenanceDeadlineMs": Schema.optionalKey(IntAboveZero),
				"runner.heartbeatTimeoutMs": Schema.optionalKey(IntAboveZero),
				"runner.concurrentLoads": Schema.optionalKey(IntAboveZero),
				"runner.viewCapacity": Schema.optionalKey(IntAboveZero),
				"runner.idleWithoutSubscribersMs": Schema.optionalKey(NonNegInt),
				"runner.idleWithSubscribersMs": Schema.optionalKey(NonNegInt),
				"runner.idleUnwatchedLimit": Schema.optionalKey(NonNegInt),
				"sleep.inhibitorGraceMs": Schema.optionalKey(NonNegInt),
				"commands.maxTtlMs": Schema.optionalKey(IntAboveZero),
				"commands.serverPatterns": OptionalRegexSources,
				"runner.memoryHigh": Schema.optionalKey(Schema.NullOr(IntAboveZero)),
				"runner.memoryMax": Schema.optionalKey(Schema.NullOr(IntAboveZero)),
				"runner.tasksMax": Schema.optionalKey(Schema.NullOr(IntAboveZero)),
				"sandbox.pauseWhileLimited": Schema.optionalKey(Schema.Boolean),
				"sandbox.releaseAfterIdleDays": Schema.optionalKey(Schema.NullOr(IntAboveZero)),
				"container.docker.endpoint": Schema.optionalKey(Schema.NullOr(NonEmptyText)),
				"container.apple.path": OptionalAbsolutePath,
				"sandbox.idlePauseMin": Schema.optionalKey(NonNegInt),
				"sandbox.fly.endpoint": Schema.optionalKey(Schema.NullOr(NonEmptyText)),
				"sandbox.fly.edge": Schema.optionalKey(Schema.NullOr(NonEmptyText)),
				"sandbox.budgets": Schema.optionalKey(Schema.Array(Schema.String)),
				"harnesses.codex.enabled": Schema.optionalKey(Schema.Boolean),
				"harnesses.codex.binary_path": OptionalAbsolutePath,
				"harnesses.codex.auth_mode": Schema.optionalKey(
					Schema.Literals(["hudson_broker", "local_login"]),
				),
				"harnesses.codex.profiles": OptionalHarnessProfilesPatch,
				"harnesses.antigravity.enabled": Schema.optionalKey(Schema.Boolean),
				"harnesses.antigravity.binary_path": OptionalAbsolutePath,
				"harnesses.antigravity.profiles": OptionalHarnessProfilesPatch,
				"harnesses.antigravity.allow_prompt_append": Schema.optionalKey(Schema.Boolean),
				"harnesses.claude.enabled": Schema.optionalKey(Schema.Boolean),
				"harnesses.claude.binary_path": OptionalAbsolutePath,
				"harnesses.claude.profiles": OptionalHarnessProfilesPatch,
			}),
		}),
		result: HostSettingsState,
	},
} satisfies Readonly<Record<string, SspMethodContract>>;
