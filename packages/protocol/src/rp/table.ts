import { accountContracts } from "./account.ts";
import { brokerContracts } from "./broker.ts";
import { changeWatchContracts } from "./change-watch.ts";
import { channelsContracts } from "./channels.ts";
import { commerceContracts } from "./commerce.ts";
import {
	type RpMethodDescriptor,
	type RpMethodDirection,
	type RpMountDescriptor,
	RpProtocolError,
	type RpRunnerMode,
} from "./common.ts";
import { deliveryContracts } from "./delivery.ts";
import { eventsContracts } from "./events.ts";
import { harnessContracts } from "./harness.ts";
import { inferenceContracts } from "./inference.ts";
import { interactionContracts } from "./interaction.ts";
import type { RpMethodContract } from "./internal.ts";
import { memoryContracts } from "./memory.ts";
import { policyContracts } from "./policy.ts";
import { projectContracts } from "./project.ts";
import { releasesContracts } from "./releases.ts";
import { RpHello, RpHelloResult, RpRunnerUpdateParams, runnerContracts } from "./runner.ts";
import { sandboxContracts } from "./sandbox.ts";
import { spacesContracts } from "./spaces.ts";
import { studioRpContracts } from "./studio.ts";
import { telemetryContracts } from "./telemetry.ts";
import { threadContracts } from "./thread.ts";
import { threadHelperContracts } from "./thread-helpers.ts";
import { threadRuntimeContracts } from "./thread-runtime.ts";
import { workspaceContracts } from "./workspace.ts";

export const rpMountDescriptors: readonly RpMountDescriptor[] = Object.freeze([
	{
		mountId: "runner.lifecycle",
		owner: "daemon",
		allowedModes: ["work", "view", "maint", "custody"],
		preReadyAllowed: true,
		methods: [
			"runner.hello",
			"runner.unloading",
			"runner.heartbeat",
			"runner.summary",
			"runner.wake",
			"runner.update",
			"placement.check",
			"broker.ensure",
			"broker.authorize",
		],
	},
	{
		mountId: "runner.control",
		owner: "runner",
		allowedModes: ["work", "view", "maint", "custody"],
		preReadyAllowed: false,
		methods: ["runner.unload"],
	},
	{
		mountId: "runner.work",
		owner: "runner",
		allowedModes: ["work"],
		preReadyAllowed: false,
		methods: [
			"workspace.open",
			"thread.prepare",
			"thread.deliver",
			"thread.withdraw",
			"thread.configure",
			"harness.review.dispatch",
			"harness.review.dismiss",
			"thread.compact",
			"thread.continue",
			"thread.rewind",
			"thread.fork",
			"thread.skill.undo",
			"thread.tool.stop",
			"thread.timers.list",
			"thread.timers.control",
			"thread.viewAction",
		],
	},
	{
		mountId: "runner.view",
		owner: "runner",
		allowedModes: ["work", "view", "custody"],
		preReadyAllowed: false,
		methods: [
			"thread.entries",
			"thread.search",
			"thread.rewind.preview",
			"thread.subscribe",
			"thread.unsubscribe",
		],
	},
	{
		mountId: "runner.view.extended",
		owner: "runner",
		allowedModes: ["work", "view"],
		preReadyAllowed: false,
		methods: ["blob.stat", "blob.read"],
	},
	{
		mountId: "runner.maintenance",
		owner: "runner",
		allowedModes: ["work", "maint"],
		preReadyAllowed: false,
		methods: ["blob.adopt"],
	},
	{
		mountId: "daemon.inference",
		owner: "daemon",
		allowedModes: ["work"],
		preReadyAllowed: false,
		methods: [
			"credential.token",
			"inference.capabilities",
			"mission.tool",
			"mission.terminal",
			"credential.unauthorized",
			"inference.context",
			"inference.hold.current",
			"inference.hold.wait",
			"inference.availability",
			"inference.acquire",
			"inference.renew",
			"inference.release",
			"inference.model.rebind",
			"inference.reasoning.epoch",
			"inference.capability.epoch",
			"inference.replay.ready",
			"inference.stream.begin",
			"inference.stream.finish",
			"inference.limitExceeded",
			"inference.accessDenied",
			"inference.unavailable",
			"inference.changed",
			"inference.decide",
			"inference.hostedSearch.settings",
			"inference.hostedSearch.audit",
			"capability.learned",
			"usage.report",
			"usage.ack",
		],
	},
	{
		mountId: "daemon.policy",
		owner: "daemon",
		allowedModes: ["work"],
		preReadyAllowed: false,
		methods: [
			"policy.snapshot.get",
			"policy.snapshot.changed",
			"policy.record",
			"policy.settlement.apply",
			"policy.access.set",
			"policy.rules.set",
			"policy.preauth.card.apply",
			"policy.preauth.set",
			"policy.spend.authorise",
			"policy.progress.run",
		],
	},
	{
		mountId: "runner.policy",
		owner: "runner",
		allowedModes: ["work"],
		preReadyAllowed: false,
		methods: [
			"policy.rules.evidence",
			"policy.preauth.card.evidence",
			"policy.preauth.evidence",
			"policy.spend.evidence",
			"policy.guard.history",
		],
	},
	{
		mountId: "runner.diagnostics",
		owner: "runner",
		allowedModes: ["work"],
		preReadyAllowed: false,
		methods: ["diagnostics.ring", "diagnostics.thread"],
	},
	{
		mountId: "daemon.coordination",
		owner: "daemon",
		allowedModes: ["work"],
		preReadyAllowed: false,
		methods: [
			"project.op",
			"project.read",
			"project.observe",
			"project.grant.current",
			"project.grant.observe",
			"project.grant.install",
			"account.chief.read",
			"account.chief.apply",
			"account.question.apply",
			"account.question.interaction",
			"errand.finish",
			"agent.notify",
			"thread.helper",
			"thread.pin.read",
			"thread.pin.commit",
			"memory.child.sources",
			"memory.child.turn",
			"memory.child.finish",
			"memory.read",
			"memory.write",
			"memory.standing",
			"memory.salience",
			"workspace.status",
			"workspace.checkpoint",
			"workspace.diff",
			"workspace.restore",
			"workspace.handoff",
			"harness.orchestrate.inventory",
			"harness.orchestrate.spawn",
			"harness.orchestrate.inspect",
			"harness.orchestrate.message",
			"harness.orchestrate.control",
			"harness.orchestrate.info",
			"sandbox.budgetDecision",
			"sandbox.toolsBoundary",
			"interaction.request",
			"interaction.status",
			"submission.settled",
			"command.started",
		],
	},
	{
		mountId: "runner.integrations",
		owner: "runner",
		allowedModes: ["work"],
		preReadyAllowed: false,
		methods: ["thread.mcpPrompt"],
	},
	{
		mountId: "daemon.integrations",
		owner: "daemon",
		allowedModes: ["work"],
		preReadyAllowed: false,
		methods: [
			"channel.file.stage",
			"channel.mirror.origin",
			"channel.output",
			"channel.tool",
			"personal.mail.agent",
			"apple.personal.agent",
			"spaces.agent",
			"studio.agent",
			"events.disposition.tool",
			"events.source.tool",
			"changeWatch.register",
			"changeWatch.sweep",
			"changeWatch.input",
			"commerce.cart.undo.inspect",
			"commerce.cart.undo.apply",
			"commerce.handoff.put",
			"commerce.identity.get",
			"commerce.identity.sign",
			"thread.mcpSecrets",
			"release.advisories.match",
			"telemetry.export.settings",
			"telemetry.export.content",
		],
	},
]);

const rpDaemonToRunnerNotifications = new Set<string>([
	"usage.ack",
	"inference.changed",
	"policy.snapshot.changed",
]);

const rpMethodContracts: Readonly<Record<string, RpMethodContract>> = {
	...runnerContracts,
	...brokerContracts,
	...deliveryContracts,
	...threadContracts,
	...threadHelperContracts,
	...threadRuntimeContracts,
	...workspaceContracts,
	...inferenceContracts,
	...policyContracts,
	...interactionContracts,
	...channelsContracts,
	...spacesContracts,
	...studioRpContracts,
	...eventsContracts,
	...changeWatchContracts,
	...commerceContracts,
	...harnessContracts,
	...projectContracts,
	...accountContracts,
	...memoryContracts,
	...sandboxContracts,
	...releasesContracts,
	...telemetryContracts,
};

function buildRpMethodTable(): Readonly<Record<string, RpMethodDescriptor>> {
	const entries: Record<string, RpMethodDescriptor> = {};
	for (const mount of rpMountDescriptors) {
		for (const name of mount.methods) {
			const contract = rpMethodContracts[name];
			if (!contract) {
				throw new RpProtocolError({
					code: -32601,
					reason: `Missing RP/1 schema contract for method: ${name}`,
				});
			}
			const isNotification = contract.kind === "notification";
			const direction: RpMethodDirection = isNotification
				? rpDaemonToRunnerNotifications.has(name)
					? "daemon_to_runner"
					: "runner_to_daemon"
				: mount.owner === "runner"
					? "daemon_to_runner"
					: "runner_to_daemon";
			entries[name] = Object.freeze({
				name,
				kind: contract.kind,
				direction,
				allowedModes: mount.allowedModes,
				preReadyAllowed: mount.preReadyAllowed,
				mutation: contract.mutation,
				sinceMinor: 0,
				...(contract.feature !== undefined ? { feature: contract.feature } : {}),
				params:
					name === "runner.hello"
						? RpHello
						: name === "runner.update"
							? RpRunnerUpdateParams
							: contract.params,
				...(name === "runner.hello"
					? { result: RpHelloResult }
					: contract.result !== undefined
						? { result: contract.result }
						: {}),
			});
		}
	}
	return Object.freeze(entries);
}

export const rpMethodTable = buildRpMethodTable();

export const rpMethodNames = Object.freeze(Object.keys(rpMethodTable));

export function isRpMethodAllowedInMode(methodName: string, mode: RpRunnerMode): boolean {
	if (!Object.hasOwn(rpMethodTable, methodName)) return false;
	const descriptor = rpMethodTable[methodName];
	if (!descriptor) return false;
	return descriptor.allowedModes.includes(mode);
}
