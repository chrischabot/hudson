import type * as Schema from "effect/Schema";
import { agentContracts } from "./agents.ts";
import { auditContracts } from "./audit.ts";
import { backupsContracts } from "./backups.ts";
import { briefContracts } from "./brief.ts";
import { browserContracts } from "./browser.ts";
import { capabilityContracts } from "./capability.ts";
import { channelsContracts } from "./channels.ts";
import { commerceContracts } from "./commerce.ts";
import { ThreadSummaryRecord } from "./common.ts";
import { continuityContracts } from "./continuity.ts";
import { custodyContracts } from "./custody.ts";
import { deviceContracts } from "./device.ts";
import { diagnosticsContracts } from "./diagnostics.ts";
import { documentContracts } from "./document.ts";
import { environmentsContracts } from "./environments.ts";
import { eventsContracts } from "./events.ts";
import { externalShareContracts } from "./external-share.ts";
import { harnessContracts } from "./harness.ts";
import { hostContracts } from "./host.ts";
import { hostHistoryContracts } from "./host-history.ts";
import { inboxContracts } from "./inbox.ts";
import { inferenceContracts } from "./inference.ts";
import { instructionContracts } from "./instruction.ts";
import { mediaContracts } from "./media.ts";
import { membershipContracts } from "./membership.ts";
import { memoryContracts } from "./memory.ts";
import { modelPolicyContracts } from "./model-policy.ts";
import { onboardingContracts } from "./onboarding.ts";
import { pagesContracts } from "./pages.ts";
import { personalContracts } from "./personal.ts";
import { placementContracts } from "./placement.ts";
import { policyContracts } from "./policy.ts";
import { prDashboardContracts } from "./pr-dashboard.ts";
import {
	type SspMethodContract,
	type SspMethodDomain,
	type SspReplayClass,
	sspDeviceMailMethods,
	sspHostMailMethods,
} from "./primitives.ts";
import { projectContracts } from "./project.ts";
import { proposalContracts } from "./proposal.ts";
import { reviewContracts } from "./review.ts";
import { secretsContracts } from "./secrets.ts";
import { settingsContracts } from "./settings.ts";
import { sharedContracts } from "./shared.ts";
import { simulatorContracts } from "./simulator.ts";
import { spacesContracts } from "./spaces.ts";
import { studioContracts } from "./studio.ts";
import { teamSharingContracts } from "./team-sharing.ts";
import { threadContracts } from "./thread.ts";
import { threadDiffContracts } from "./thread-diff.ts";
import { threadForkContracts } from "./thread-fork.ts";
import { threadTurnsContracts } from "./thread-turns.ts";
import { workspaceContracts } from "./workspace.ts";

const sspMethodContracts = {
	...agentContracts,
	...auditContracts,
	...backupsContracts,
	...briefContracts,
	...browserContracts,
	...capabilityContracts,
	...channelsContracts,
	...commerceContracts,
	...continuityContracts,
	...custodyContracts,
	...deviceContracts,
	...diagnosticsContracts,
	...environmentsContracts,
	...eventsContracts,
	...externalShareContracts,
	...harnessContracts,
	...hostContracts,
	...hostHistoryContracts,
	...inboxContracts,
	...inferenceContracts,
	...mediaContracts,
	...membershipContracts,
	...memoryContracts,
	...modelPolicyContracts,
	...onboardingContracts,
	...pagesContracts,
	...personalContracts,
	...placementContracts,
	...policyContracts,
	...prDashboardContracts,
	...projectContracts,
	...proposalContracts,
	...reviewContracts,
	...secretsContracts,
	...settingsContracts,
	...sharedContracts,
	...simulatorContracts,
	...spacesContracts,
	...studioContracts,
	...teamSharingContracts,
	...documentContracts,
	...instructionContracts,
	...threadContracts,
	...threadDiffContracts,
	...threadForkContracts,
	...threadTurnsContracts,
	...workspaceContracts,
} satisfies Readonly<Record<string, SspMethodContract>>;

export type SspMethodName = keyof typeof sspMethodContracts;

const sspHostOnlySet = new Set<string>([
	"account.memory.citation",
	"account.memory.preference",
	"account.memory.read",
	"account.memory.apply",
	"account.memory.forget.register",
	"project.memory.v2.read",
	"project.memory.v2.write",
	"project.memory.v2.standing",
	"project.memory.v2.salience",
	"project.memory.forget.erase",
	"account.coverage.observe",
	"project.hire.catalogue",
	"commerce.identity.get",
	"commerce.identity.sign",
	"credential.lease.acquire",
	"usage.forward",
	"message.deliver",
	"sandbox.provider.replica",
	"recovery.snapshot.read",
	"events.report.submit",
	"events.routes.declare",
	"run_observed",
	"project.staff.lifecycle.apply",
	"project.staff.lifecycle.observe",
	"policy.settings.get",
	"policy.settings.put",
	"device.call",
	"project.move.stage",
	"project.move.adopt",
	"project.staff.activity",
	"project.staff.create",
	"project.staff.creation",
	"project.staff.grant.install",
	"project.staff.grant.observe",
	"project.staff.grant.renew",
]);

const sspHostAndClientSet = new Set<string>([
	"control.halt",
	"host.config.apply",
	"host.facts",
	"harness.list",
	"harness.thread.create",
	"thread.submit",
	"thread.entries",
	"thread.turns",
	"thread.forkToHost",
	"thread.forkToHost.pull",
	"thread.configure",
	"thread.interrupt",
	"thread.archive",
	"thread.unarchive",
	"thread.rename",
	"directory.page",
	"workspace.list",
	"project.op",
	"project.read",
	"sandbox.resume",
	"sandbox.release",
	"sandbox.reclaim",
	"spaces.list",
	"spaces.get",
	"spaces.create",
	"spaces.update",
	"spaces.query",
	"spaces.mutate",
	"spaces.delete",
	"blob.get",
	"blob.put.begin",
	"blob.put.part",
	"blob.put.end",
]);

const sspDeviceMailSet = new Set<string>(sspDeviceMailMethods);

const sspHostMailSet = new Set<string>(sspHostMailMethods);

export function isSspMethodName(value: string): value is SspMethodName {
	return Object.hasOwn(sspMethodContracts, value);
}

export const sspMethodNames = Object.keys(sspMethodContracts) as readonly SspMethodName[];

export const SspDirectoryPageParams = sspMethodContracts["directory.page"].params;

export const SspDirectoryPageResult = sspMethodContracts["directory.page"].result;

export const SspThreadEntriesParams = sspMethodContracts["thread.entries"].params;

export const SspThreadEntriesResult = sspMethodContracts["thread.entries"].result;

export const SspThreadSubmitParams = sspMethodContracts["thread.submit"].params;

export const SspThreadSummary = ThreadSummaryRecord;

export type SspThreadSummary = typeof ThreadSummaryRecord.Type;

export type SspParams<M extends SspMethodName> = (typeof sspMethodContracts)[M]["params"]["Type"];

export type SspResult<M extends SspMethodName> = (typeof sspMethodContracts)[M]["result"]["Type"];

export const SspThreadSubmitResult = sspMethodContracts["thread.submit"].result;

export const SspThreadRenameParams = sspMethodContracts["thread.rename"].params;

export const SspThreadRenameResult = sspMethodContracts["thread.rename"].result;

export const SspInteractionAnswerParams = sspMethodContracts["interaction.answer"].params;

export const SspInteractionAnswerResult = sspMethodContracts["interaction.answer"].result;

export const SspBrowserInputParams = sspMethodContracts["browser.input"].params;

export const SspBrowserInputResult = sspMethodContracts["browser.input"].result;

export const SspMovePlanParams = sspMethodContracts["thread.move.plan"].params;

export const SspMoveParams = sspMethodContracts["thread.move"].params;

export const SspExportParams = sspMethodContracts["thread.export"].params;

export interface SspMethodDescriptor {
	readonly name: SspMethodName;
	readonly domain: SspMethodDomain;
	readonly mutation: boolean;
	readonly replay: SspReplayClass;
	readonly sinceMinor: number;
	readonly feature?: string;
	readonly directLocalOnly?: boolean;
	readonly localTransportOnly?: boolean;
	readonly hostCallable: boolean;
	readonly clientCallable: boolean;
	readonly mailboxAllowed: boolean;
	readonly deviceMailboxAllowed: boolean;
	readonly hostMailboxAllowed: boolean;
	readonly params: Schema.Top;
	readonly result: Schema.Top;
}

function inferDomain(name: SspMethodName): SspMethodDomain {
	if (name === "directory.page") return "directory";
	if (
		name === "thread.export" ||
		name === "thread.export.file" ||
		name === "thread.import" ||
		name === "recovery.snapshot.read" ||
		name.startsWith("blob.")
	) {
		return "backups";
	}
	if (name.startsWith("thread.move") || name.startsWith("move.")) return "moves";
	if (name.startsWith("thread.") || name === "media.openStream") return "threads";
	if (name.startsWith("interaction.")) return "interactions";
	if (name.startsWith("account.memory.") || name.startsWith("project.memory.")) return "memory";
	if (
		name.startsWith("project.") ||
		name.startsWith("proposal.") ||
		name.startsWith("account.") ||
		name.startsWith("chief.") ||
		name.startsWith("inbox.") ||
		name.startsWith("brief.") ||
		name.startsWith("pr.") ||
		name === "page.reply" ||
		name.startsWith("review.") ||
		name.startsWith("studio.") ||
		name.startsWith("shared.") ||
		name.startsWith("document.") ||
		name.startsWith("instruction.") ||
		name.startsWith("artifact.")
	)
		return "projects";
	if (name.startsWith("events.") || name.startsWith("schedule.") || name.startsWith("delivery."))
		return "events";
	if (name.startsWith("spaces.")) return "spaces";
	if (name.startsWith("channel.") || name === "message.deliver") return "channels";
	if (
		name.startsWith("access.") ||
		name.startsWith("policy.") ||
		name.startsWith("preauth.") ||
		name.startsWith("rules.") ||
		name.startsWith("caps.") ||
		name.startsWith("control.") ||
		name === "guard.stats"
	) {
		return "access";
	}
	if (name.startsWith("credential.") || name.startsWith("inference.") || name === "usage.forward") {
		return "credentials";
	}
	if (name.startsWith("harness.") || name === "run_observed") return "harnesses";
	if (name.startsWith("container.")) return "containers";
	if (name.startsWith("sandbox.")) return "sandboxes";
	if (name.startsWith("workspace.") || name === "fs.list") return "workspaces";
	if (name.startsWith("terminal.")) return "terminals";
	if (name.startsWith("browser.")) return "browser";
	if (name.startsWith("commerce.") || name.startsWith("payments.")) return "commerce";
	if (
		name.startsWith("capability.") ||
		name.startsWith("secrets.") ||
		name.startsWith("mcp.") ||
		name.startsWith("simulator.") ||
		name === "apps.request" ||
		name === "speech.transcribe"
	) {
		return "capabilities";
	}
	if (name.startsWith("apple.") || name.startsWith("personal.")) return "personal";
	if (name.startsWith("audit.") || name === "ledger.query" || name === "keys.threads")
		return "audit";
	if (name.startsWith("diagnostics.") || name.startsWith("log.")) return "diagnostics";
	return "hosts";
}

function buildMethodDescriptor(name: SspMethodName): SspMethodDescriptor {
	const contract: SspMethodContract = sspMethodContracts[name];
	const onlyHost = sspHostOnlySet.has(name) || name.startsWith("move.");
	const deviceMailboxAllowed = sspDeviceMailSet.has(name);
	const hostMailboxAllowed = sspHostMailSet.has(name);
	return Object.freeze({
		name,
		domain: inferDomain(name),
		mutation: contract.mutation,
		replay: contract.replay,
		sinceMinor: contract.sinceMinor ?? 0,
		...(contract.feature !== undefined ? { feature: contract.feature } : {}),
		...(contract.directLocalOnly ? { directLocalOnly: true } : {}),
		...(contract.localTransportOnly ? { localTransportOnly: true } : {}),
		hostCallable: onlyHost || sspHostAndClientSet.has(name),
		clientCallable: !onlyHost,
		mailboxAllowed: deviceMailboxAllowed || hostMailboxAllowed,
		deviceMailboxAllowed,
		hostMailboxAllowed,
		params: contract.params,
		result: contract.result,
	});
}

function buildSspMethodTable(): Readonly<Record<SspMethodName, SspMethodDescriptor>> {
	const table = {} as Record<SspMethodName, SspMethodDescriptor>;
	for (const name of sspMethodNames) {
		table[name] = buildMethodDescriptor(name);
	}
	return Object.freeze(table);
}

export const sspMethodTable: Readonly<Record<SspMethodName, SspMethodDescriptor>> =
	buildSspMethodTable();
