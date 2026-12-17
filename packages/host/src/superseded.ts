import * as Effect from "effect/Effect";
import { HostCallError, type HostCallErrorCode } from "./errors.ts";

interface Refusal {
	readonly code: HostCallErrorCode;
	readonly reason: string;
}

const CONNECTOR: Refusal = {
	code: "unsupported",
	reason:
		"was superseded by configured domain connectors (docs/executive-agent-stack/04-connector-configuration.md); bind a mail or personal-data service in executive-connectors.json instead.",
};
const HOME_OPS: Refusal = {
	code: "unsupported",
	reason:
		"is not a host method: memory and staffing are Home operations under AD-34 (docs/executive-agent-stack/03-adr-amendments.md §1); use account.read, account.op, project.read or project.op.",
};
const HOME_TOOLS: Refusal = {
	code: "unsupported",
	reason:
		"is not served to runners: executive tools reach the Home through mission.tool under AD-34 (docs/executive-agent-stack/03-adr-amendments.md §1).",
};
const WORK_ONLY: Refusal = {
	code: "forbidden",
	reason:
		"is mounted only for work-mode runners on a host that serves missions (protocol mount daemon.inference).",
};
const ADDRESSED_DIRECTORY: Refusal = {
	code: "unsupported",
	reason:
		"is not served: every directory shell carries its own key wrapped to each account device (HPKE addressed keys, docs/effect-redesign/03-effect-architecture/01-effect-v4-core-layers-protocol-store.md R3), so a device opens shells with its own key and there are no thread keys to fetch.",
};
const DEVICE_APPENDS: Refusal = {
	code: "unsupported",
	reason:
		"is not relayed by a host: the control plane is the membership log's single writer (docs/effect-redesign/03-effect-architecture/03-host-broker-sandboxes-moves-and-hub.md, AccountHub DO) and grants the cp:membership append scope only to admin devices (packages/hub/src/auth.ts), so an admin device appends with its own credential.",
};

const table = (groups: readonly (readonly [Refusal, readonly string[]])[]) =>
	Object.fromEntries(groups.flatMap(([refusal, names]) => names.map((name) => [name, refusal])));

export const SUPERSEDED_SSP: Readonly<Record<string, Refusal>> = table([
	[ADDRESSED_DIRECTORY, ["keys.threads"]],
	[DEVICE_APPENDS, ["log.push"]],
	[
		CONNECTOR,
		[
			"apple.calendar.create",
			"apple.calendar.list",
			"apple.contacts.search",
			"apple.notes.search",
			"apple.reminders.list",
			"apple.reminders.write",
			"apple.status",
			"personal.mail.connect",
			"personal.mail.google.connect",
			"personal.mail.google.read",
			"personal.mail.google.send",
			"personal.mail.google.setup",
			"personal.mail.imap.read",
			"personal.mail.imap.register",
			"personal.mail.list",
			"personal.mail.microsoft.send",
			"personal.mail.read",
			"personal.mail.smtp.send",
			"personal.mail.sync",
		],
	],
	[
		HOME_OPS,
		[
			"account.memory.apply",
			"account.memory.citation",
			"account.memory.forget.register",
			"account.memory.preference",
			"account.memory.read",
			"project.hire.catalogue",
			"project.memory.forget.erase",
			"project.memory.v2.read",
			"project.memory.v2.salience",
			"project.memory.v2.standing",
			"project.memory.v2.write",
			"project.staff.activity",
			"project.staff.create",
			"project.staff.creation",
			"project.staff.grant.install",
			"project.staff.grant.observe",
			"project.staff.grant.renew",
			"project.staff.lifecycle.apply",
			"project.staff.lifecycle.observe",
		],
	],
]);

export const SUPERSEDED_RP: Readonly<Record<string, Refusal>> = table([
	[CONNECTOR, ["apple.personal.agent", "personal.mail.agent"]],
	[
		HOME_TOOLS,
		[
			"account.chief.apply",
			"account.chief.read",
			"account.question.apply",
			"account.question.interaction",
			"errand.finish",
			"harness.orchestrate.control",
			"harness.orchestrate.inspect",
			"harness.orchestrate.message",
			"harness.orchestrate.spawn",
			"memory.child.finish",
			"memory.child.sources",
			"memory.child.turn",
			"memory.read",
			"memory.salience",
			"memory.standing",
			"memory.write",
			"project.grant.current",
			"project.grant.install",
			"project.grant.observe",
			"project.observe",
			"project.op",
			"project.read",
		],
	],
	[WORK_ONLY, ["mission.terminal", "mission.tool"]],
]);

export const refuse = (method: string, refusal: Refusal) =>
	Effect.fail(new HostCallError({ code: refusal.code, message: `${method} ${refusal.reason}` }));
