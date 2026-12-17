import { CONFIG_VARIABLES } from "./reference-env.ts";

export { CONFIG_VARIABLES };

import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { canonicalJson } from "@hudson/protocol/canonical";
import {
	installerExitCodes,
	installerExitMessages,
	KNOWN_PROCESS_EXIT_CODES,
	processExitCodes,
	processExitDescriptions,
	projectRefusalCodes,
	protocolCodes,
	type UserVisibleCode,
} from "@hudson/protocol/errors";
import {
	COMPACTION_ROLES,
	EXTERNAL_HARNESS_KINDS,
	HARNESS_KINDS,
	THINKING_LEVELS,
} from "@hudson/protocol/harness-models";
import {
	KEEPER_ROUTES,
	PROVIDER_OBSERVED_STATES,
	SANDBOX_PROVIDERS,
	SANDBOX_SUBSTATES,
} from "@hudson/protocol/keeper";
import {
	DESKTOP_FEED_PLATFORMS,
	MAC_MODES,
	RELEASE_ADVISORY_DOMAIN,
	RELEASE_CHANNELS,
	RELEASE_MANIFEST_DOMAIN,
	RELEASE_TARGETS,
	SERVICE_MANAGERS,
	TRIAL_PHASES,
	UPDATE_FEED_DOMAIN,
	UPDATE_OUTCOMES,
} from "@hudson/protocol/release";
import {
	type SspMethodDescriptor,
	type SspMethodDomain,
	sspChannelKinds,
	sspMethodNames,
	sspMethodTable,
} from "@hudson/protocol/ssp";
import {
	bpVersion,
	hubSubprotocol,
	rpVersion,
	sspMajor,
	sspMinMinor,
	sspMinor,
} from "@hudson/protocol/version";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";

export class SiteReferenceError extends Data.TaggedError("SiteReferenceError")<{
	readonly code: "io_error" | "invalid_reference";
	readonly message: string;
	readonly cause?: unknown;
}> {}

interface CliCommandDoc {
	readonly name: string;
	readonly category:
		| "Core & Sessions"
		| "Host & Services"
		| "Identity & Trust"
		| "Projects & Channels"
		| "Diagnostics & Helpers"
		| "Interactive Terminal";
	readonly summary: string;
	readonly usage: string;
}

interface CliSwitchDoc {
	readonly flag: string;
	readonly anchor: string;
	readonly summary: string;
	readonly usage: string;
}

interface InferenceCodeDoc {
	readonly code: string;
	readonly behaviour: string;
	readonly chatGptHelpLink: boolean;
}

interface SspRegistryMethodEntry {
	readonly name: string;
	readonly anchor: string;
	readonly domain: SspMethodDomain;
	readonly mutation: boolean;
	readonly sinceMinor: number;
	readonly feature?: string;
	readonly directLocalOnly: boolean;
	readonly localTransportOnly: boolean;
	readonly hostCallable: boolean;
	readonly clientCallable: boolean;
	readonly mailboxAllowed: boolean;
	readonly deviceMailboxAllowed: boolean;
	readonly hostMailboxAllowed: boolean;
}

interface SspProtocolRegistryDocument {
	readonly schemaVersion: 1;
	readonly protocol: {
		readonly sspMajor: number;
		readonly sspMinor: number;
		readonly sspMinMinor: number;
		readonly rpVersion: string;
		readonly bpVersion: string;
		readonly hubSubprotocol: string;
	};
	readonly channelKinds: readonly string[];
	readonly methodCount: number;
	readonly methods: readonly SspRegistryMethodEntry[];
}

interface ReferenceBuildOptions {
	readonly version: string;
	readonly minor: string;
	readonly channel: string;
	readonly origin: string;
}

export interface ReferenceBuildSummary {
	readonly filesWritten: readonly string[];
	readonly sspMethodCount: number;
	readonly cliCommandCount: number;
	readonly referenceCodeCount: number;
}

export const CLI_COMMANDS: readonly CliCommandDoc[] = Object.freeze([
	{
		name: "init",
		category: "Core & Sessions",
		summary: "Start the daemon, sign in, and create the account Home with its Chief.",
		usage: "hudson init [--name NAME] [--timezone ZONE] [--profile PROFILE_ID] [--no-login]",
	},
	{
		name: "attach",
		category: "Core & Sessions",
		summary: "Attach to a running thread transcript and stream live updates.",
		usage: "hudson attach <thread-id>",
	},
	{
		name: "thread",
		category: "Core & Sessions",
		summary: "Create, list, inspect, submit to, rename, or move durable threads.",
		usage: "hudson thread <subcommand> [arguments]",
	},
	{
		name: "harness",
		category: "Core & Sessions",
		summary: "Inspect and configure native and optional external consumer-subscription harnesses.",
		usage: "hudson harness <list|probe|status> [arguments]",
	},
	{
		name: "inference",
		category: "Core & Sessions",
		summary: "Inspect inference session status, subscription eligibility, and usage windows.",
		usage: "hudson inference <status|login|logout>",
	},
	{
		name: "approval",
		category: "Core & Sessions",
		summary: "Review and answer pending policy confirmation prompts from the terminal.",
		usage: "hudson approval <list|allow|deny> [arguments]",
	},
	{
		name: "stop",
		category: "Core & Sessions",
		summary: "Stop an active run or halt host execution cleanly.",
		usage: "hudson stop [thread-id]",
	},
	{
		name: "pause",
		category: "Core & Sessions",
		summary: "Pause scheduled work or an active sandbox session.",
		usage: "hudson pause [target]",
	},
	{
		name: "resume",
		category: "Core & Sessions",
		summary: "Resume paused work or rehydrate a suspended sandbox.",
		usage: "hudson resume [target]",
	},
	{
		name: "daemon",
		category: "Host & Services",
		summary: "Run the OS-supervised local Hudson host daemon owning SQLite thread writers.",
		usage: "hudson daemon [run|status] [--home <dir>]",
	},
	{
		name: "service",
		category: "Host & Services",
		summary:
			"Install, uninstall, start, stop, restart, or inspect the launchd or systemd host supervisor unit.",
		usage:
			"hudson service <install|uninstall|start|stop|restart|status> [--manager launchd|systemd] [--unit-dir DIR] [--binary PATH] [--json]",
	},
	{
		name: "status",
		category: "Host & Services",
		summary: "Show local host health, enrolled devices, and active thread summaries.",
		usage: "hudson status [--json]",
	},
	{
		name: "update",
		category: "Host & Services",
		summary: "Verify signed release feeds, stage updates, and manage trial rollback.",
		usage: "hudson update <check|apply|rollback>",
	},
	{
		name: "uninstall",
		category: "Host & Services",
		summary:
			"Stop the daemon, remove the service unit, managed binaries (bin/ and releases/), and service.json while preserving home data; with --purge --yes, permanently and recursively delete the entire Hudson home directory (--yes confirms live threads; run hudson export account and --dry-run first).",
		usage: "hudson uninstall [--dry-run] [--purge] [--yes] [--json]",
	},
	{
		name: "runner",
		category: "Host & Services",
		summary: "Internal fenced per-thread execution worker invoked by the daemon.",
		usage: "hudson runner --thread <id>",
	},
	{
		name: "broker",
		category: "Host & Services",
		summary: "Internal trusted capability broker mediating secrets, network, and git access.",
		usage: "hudson broker [options]",
	},
	{
		name: "sandbox",
		category: "Host & Services",
		summary: "Manage remote sandbox keepers, checkpoints, and lifecycle state.",
		usage: "hudson sandbox <status|pause|resume|destroy> [arguments]",
	},
	{
		name: "container",
		category: "Host & Services",
		summary: "Inspect and manage container host identity and runtime configuration.",
		usage: "hudson container <status|init> [arguments]",
	},
	{
		name: "container-init",
		category: "Host & Services",
		summary: "Bootstrap a container guest environment before handing off to the daemon.",
		usage: "hudson container-init [options]",
	},
	{
		name: "guest-link",
		category: "Host & Services",
		summary:
			"Relay mission traffic between a container guest and its parent host over standard input and output.",
		usage: "hudson guest-link",
	},
	{
		name: "hub",
		category: "Identity & Trust",
		summary: "Configure, inspect, or deploy the personal control-plane hub.",
		usage: "hudson hub <status|connect|deploy> [arguments]",
	},
	{
		name: "login",
		category: "Identity & Trust",
		summary: "Sign in with your ChatGPT subscription for native Hudson inference.",
		usage: "hudson login",
	},
	{
		name: "recover",
		category: "Identity & Trust",
		summary: "Recover account membership or restore encrypted backups on a replacement device.",
		usage: "hudson recover [arguments]",
	},
	{
		name: "join",
		category: "Identity & Trust",
		summary: "Join an existing Hudson account from a new host or device.",
		usage: "hudson join [arguments]",
	},
	{
		name: "enrol",
		category: "Identity & Trust",
		summary: "Enroll a host keypair into the signed account membership chain.",
		usage: "hudson enrol [arguments]",
	},
	{
		name: "identity",
		category: "Identity & Trust",
		summary: "Inspect local device keys, membership sequence, and trust fingerprints.",
		usage: "hudson identity [show|verify]",
	},
	{
		name: "codex-token",
		category: "Identity & Trust",
		summary:
			"Print the current Codex subscription grant from a runner credential socket; the Codex harness runs it.",
		usage: "hudson codex-token --socket <path>",
	},
	{
		name: "project",
		category: "Projects & Channels",
		summary: "Manage Hudson projects, workspaces, goals, and project manager duties.",
		usage:
			"hudson project <open|list|create|status|read|op|archive|backup|restore|move> [arguments]",
	},
	{
		name: "memory",
		category: "Projects & Channels",
		summary: "List the account's or a project's memory entries from its Home.",
		usage: "hudson memory list [HOME] [--query TEXT] [--limit 1..200]",
	},
	{
		name: "channel",
		category: "Projects & Channels",
		summary: "Configure and inspect messaging channel adapters and routing bindings.",
		usage: "hudson channel <list|connect|status> [arguments]",
	},
	{
		name: "events",
		category: "Projects & Channels",
		summary:
			"Create webhook event sources and the rules that route, mute, or reshape their events.",
		usage: "hudson events <sources|add|remove|rotate|rules|rule|unrule|groups|ack> [arguments]",
	},
	{
		name: "export",
		category: "Projects & Channels",
		summary:
			"Export thread records and account configuration as an unencrypted JSON archive with SHA-256 checksums.",
		usage: "hudson export <account|thread THREAD_ID> [--out PATH] [--json]",
	},
	{
		name: "audit",
		category: "Diagnostics & Helpers",
		summary: "Query, verify, or purge signed host audit log records and checkpoints.",
		usage: "hudson audit <query|verify|purge> [arguments]",
	},
	{
		name: "bugreport",
		category: "Diagnostics & Helpers",
		summary: "Assemble a redacted diagnostic bundle for local or remote host troubleshooting.",
		usage: "hudson bugreport [--out <path>]",
	},
	{
		name: "symbolicate",
		category: "Diagnostics & Helpers",
		summary:
			"Rewrite compiled stack frames in a local crash record using a release's checksummed source maps.",
		usage: "hudson symbolicate CRASH.json [--symbols DIR]",
	},
	{
		name: "doctor",
		category: "Diagnostics & Helpers",
		summary: "Run local and remote health checks across daemon, storage, auth, and channels.",
		usage: "hudson doctor [group | inference --live [--confirm] [--profile ID]] [--json]",
	},
	{
		name: "env",
		category: "Diagnostics & Helpers",
		summary: "Inspect resolved Hudson home, socket, and environment directory paths.",
		usage: "hudson env",
	},
	{
		name: "proxy",
		category: "Diagnostics & Helpers",
		summary: "Run a local SSP/1 transport proxy for remote host sessions.",
		usage: "hudson proxy [options]",
	},
	{
		name: "helper",
		category: "Diagnostics & Helpers",
		summary: "Invoke bundled host platform helpers such as search and browser bridges.",
		usage: "hudson helper <name> [arguments]",
	},
	{
		name: "sqlite-reader",
		category: "Diagnostics & Helpers",
		summary: "Isolated read-only SQLite snapshot reader used during active daemon operation.",
		usage: "hudson sqlite-reader <db-path>",
	},
	{
		name: "git-credential",
		category: "Diagnostics & Helpers",
		summary: "Brokered Git credential helper invoked inside workspaces without exposing secrets.",
		usage: "hudson git-credential <get|store|erase>",
	},
	{
		name: "git-output",
		category: "Diagnostics & Helpers",
		summary: "Bounded Git output filter helper used by brokered repository operations.",
		usage: "hudson git-output [options]",
	},
	{
		name: "gh-proxy",
		category: "Diagnostics & Helpers",
		summary: "Brokered GitHub CLI proxy enforcing scoped repository grants.",
		usage: "hudson gh-proxy [arguments]",
	},
	{
		name: "ssh-askpass",
		category: "Diagnostics & Helpers",
		summary: "Non-interactive SSH askpass helper wired to brokered host credentials.",
		usage: "hudson ssh-askpass <prompt>",
	},
]);

export const INTERACTIVE_CLI_COMMANDS: readonly CliCommandDoc[] = Object.freeze([
	{
		name: "tui",
		category: "Interactive Terminal",
		summary: "Launch the interactive OpenTUI terminal interface (lazy-loaded).",
		usage:
			"hudson tui [--db <sqlite-path>] [--thread <thr_...>] [--headless] [--cols <n>] [--rows <n>] [--follow] [--submit <text>] [--resize <cols>x<rows>] [--json]",
	},
]);

export const CLI_SWITCHES: readonly CliSwitchDoc[] = Object.freeze([
	{
		flag: "-h",
		anchor: "switch-h",
		summary: "Print command usage summary and exit with code 0.",
		usage: "hudson -h",
	},
	{
		flag: "--help",
		anchor: "switch-help",
		summary: "Print command usage summary and exit with code 0.",
		usage: "hudson --help",
	},
	{
		flag: "--version",
		anchor: "switch-version",
		summary:
			"Print the installed Hudson release version (or JSON metadata with --json) within the fast-start budget; invoking 'hudson version' without leading dashes exits with usage code 64.",
		usage: "hudson --version [--json]",
	},
]);

const INFERENCE_REFERENCE_CODES: readonly InferenceCodeDoc[] = Object.freeze([
	{
		code: "not_signed_in",
		behaviour: "Sign in with your ChatGPT subscription before starting native inference.",
		chatGptHelpLink: true,
	},
	{
		code: "session_expired",
		behaviour: "Re-authenticate your ChatGPT subscription session to resume inference.",
		chatGptHelpLink: true,
	},
	{
		code: "plan_not_eligible",
		behaviour: "The active ChatGPT subscription plan is not eligible for the requested model.",
		chatGptHelpLink: true,
	},
	{
		code: "usage_limit_reached",
		behaviour: "The subscription rolling usage limit has been reached; wait for window reset.",
		chatGptHelpLink: true,
	},
	{
		code: "access_denied",
		behaviour: "Subscription authorization was denied or revoked by the account provider.",
		chatGptHelpLink: true,
	},
	{
		code: "region_unsupported",
		behaviour: "Inference service is unavailable in the current account region.",
		chatGptHelpLink: true,
	},
	{
		code: "upstream_overloaded",
		behaviour: "Transient upstream saturation; Hudson retries with bounded backoff.",
		chatGptHelpLink: false,
	},
	{
		code: "stream_interrupted",
		behaviour: "Response stream ended before terminal receipt; reconnect and resume.",
		chatGptHelpLink: false,
	},
]);

export function escapeHtml(value: string): string {
	return value
		.replaceAll("&", "&amp;")
		.replaceAll("<", "&lt;")
		.replaceAll(">", "&gt;")
		.replaceAll('"', "&quot;")
		.replaceAll("'", "&#39;");
}

export function sspMethodAnchor(name: string): string {
	return `method-${name.replaceAll(/[^a-zA-Z0-9]+/gu, "-").toLowerCase()}`;
}

export function renderSiteLayout(params: {
	readonly title: string;
	readonly heading: string;
	readonly bodyHtml: string;
	readonly intro?: string;
}): string {
	const introHtml =
		params.intro !== undefined ? `<p class="intro">${escapeHtml(params.intro)}</p>` : "";
	return [
		"<!doctype html>",
		'<html lang="en">',
		"<head>",
		'<meta charset="utf-8">',
		'<meta name="viewport" content="width=device-width, initial-scale=1">',
		`<title>${escapeHtml(params.title)} · Hudson documentation</title>`,
		'<link rel="stylesheet" href="/site.css">',
		"</head>",
		"<body>",
		'<header><a href="/">Hudson</a><span>Documentation</span><nav aria-label="Primary"><a href="/install/">Install</a> · <a href="/reference/">Reference</a> · <a href="/reference/cli/">CLI</a> · <a href="/reference/ssp/">SSP/1</a> · <a href="/reference/config/">Config</a></nav></header>',
		"<main>",
		`<h1>${escapeHtml(params.heading)}</h1>`,
		introHtml,
		params.bodyHtml,
		"</main>",
		"</body>",
		"</html>",
		"",
	].join("\n");
}

function descriptorToRegistryEntry(descriptor: SspMethodDescriptor): SspRegistryMethodEntry {
	return {
		name: descriptor.name,
		anchor: sspMethodAnchor(descriptor.name),
		domain: descriptor.domain,
		mutation: descriptor.mutation,
		sinceMinor: descriptor.sinceMinor,
		...(descriptor.feature !== undefined ? { feature: descriptor.feature } : {}),
		directLocalOnly: descriptor.directLocalOnly === true,
		localTransportOnly: descriptor.localTransportOnly === true,
		hostCallable: descriptor.hostCallable,
		clientCallable: descriptor.clientCallable,
		mailboxAllowed: descriptor.mailboxAllowed,
		deviceMailboxAllowed: descriptor.deviceMailboxAllowed,
		hostMailboxAllowed: descriptor.hostMailboxAllowed,
	};
}

export function buildSspRegistryDocument(): SspProtocolRegistryDocument {
	const sortedNames = [...sspMethodNames].sort((left, right) =>
		left < right ? -1 : left > right ? 1 : 0,
	);
	const methods = sortedNames.map((name) => descriptorToRegistryEntry(sspMethodTable[name]));
	return {
		schemaVersion: 1,
		protocol: {
			sspMajor,
			sspMinor,
			sspMinMinor,
			rpVersion,
			bpVersion,
			hubSubprotocol,
		},
		channelKinds: [...sspChannelKinds],
		methodCount: methods.length,
		methods,
	};
}

export function buildProtocolRegistryBytes(): Uint8Array<ArrayBuffer> {
	const json = `${canonicalJson(buildSspRegistryDocument())}\n`;
	const encoded = new TextEncoder().encode(json);
	const out = new Uint8Array(encoded.byteLength);
	out.set(encoded);
	return out;
}

function renderCliReferenceMarkdown(): string {
	const categories = [
		"Core & Sessions",
		"Host & Services",
		"Identity & Trust",
		"Projects & Channels",
		"Diagnostics & Helpers",
		"Interactive Terminal",
	] as const;
	const allCommands = [...CLI_COMMANDS, ...INTERACTIVE_CLI_COMMANDS];

	const lines: string[] = [
		"# Hudson CLI Reference",
		"",
		`Hudson exposes ${CLI_COMMANDS.length} named commands, ${INTERACTIVE_CLI_COMMANDS.length} interactive terminal command, and ${CLI_SWITCHES.length} top-level switches.`,
		"",
		"## Top-level Switches",
		"",
		"| Switch | Usage | Description |",
		"| --- | --- | --- |",
	];
	for (const sw of CLI_SWITCHES) {
		lines.push(`| \`${sw.flag}\` | \`${sw.usage}\` | ${sw.summary} |`);
	}
	for (const category of categories) {
		const commands = allCommands
			.filter((cmd) => cmd.category === category)
			.sort((left, right) => (left.name < right.name ? -1 : left.name > right.name ? 1 : 0));
		lines.push("", `## ${category}`, "", "| Command | Usage | Summary |", "| --- | --- | --- |");
		for (const cmd of commands) {
			lines.push(`| \`${cmd.name}\` | \`${cmd.usage}\` | ${cmd.summary} |`);
		}
	}
	lines.push("");
	return lines.join("\n");
}

function renderCliReferenceHtml(): string {
	const categories = [
		"Core & Sessions",
		"Host & Services",
		"Identity & Trust",
		"Projects & Channels",
		"Diagnostics & Helpers",
		"Interactive Terminal",
	] as const;
	const allCommands = [...CLI_COMMANDS, ...INTERACTIVE_CLI_COMMANDS];

	const switchSections = CLI_SWITCHES.map(
		(sw) =>
			`<section id="${escapeHtml(sw.anchor)}"><h3><code>${escapeHtml(sw.flag)}</code></h3><p><code>${escapeHtml(sw.usage)}</code></p><p>${escapeHtml(sw.summary)}</p></section>`,
	).join("\n");

	const categoryBlocks = categories
		.map((category) => {
			const categorySlug = category
				.toLowerCase()
				.replaceAll(/[^a-z0-9]+/gu, "-")
				.replace(/^-|-$/gu, "");
			const commands = allCommands
				.filter((cmd) => cmd.category === category)
				.sort((left, right) => (left.name < right.name ? -1 : left.name > right.name ? 1 : 0));
			const items = commands
				.map(
					(cmd) =>
						`<section id="cmd-${escapeHtml(cmd.name)}"><h3><code>${escapeHtml(cmd.name)}</code></h3><p><code>${escapeHtml(cmd.usage)}</code></p><p>${escapeHtml(cmd.summary)}</p></section>`,
				)
				.join("\n");
			return `<section id="category-${categorySlug}"><h2>${escapeHtml(category)}</h2>${items}</section>`;
		})
		.join("\n");

	return renderSiteLayout({
		title: "CLI command reference",
		heading: "Hudson CLI Reference",
		intro: `Complete reference for all ${CLI_COMMANDS.length} Hudson CLI commands, ${INTERACTIVE_CLI_COMMANDS.length} interactive terminal command, and ${CLI_SWITCHES.length} top-level switches.`,
		bodyHtml: [
			'<p><a href="/reference/cli/commands.md">Download Markdown reference</a> · <a href="/reference/">Back to reference index</a></p>',
			'<section id="switches"><h2>Top-level Switches</h2>',
			switchSections,
			"</section>",
			categoryBlocks,
		].join("\n"),
	});
}

function renderSspReferenceMarkdown(registry: SspProtocolRegistryDocument): string {
	const domains = [...new Set(registry.methods.map((method) => method.domain))].sort((a, b) =>
		a < b ? -1 : a > b ? 1 : 0,
	);
	const lines: string[] = [
		"# SSP/1 Method Registry Reference",
		"",
		`- Protocol: SSP/${registry.protocol.sspMajor}.${registry.protocol.sspMinor} (minimum minor ${registry.protocol.sspMinMinor})`,
		`- Runner protocol: ${registry.protocol.rpVersion}`,
		`- Broker protocol: ${registry.protocol.bpVersion}`,
		`- Hub subprotocol: \`${registry.protocol.hubSubprotocol}\``,
		`- Registered methods: ${registry.methodCount}`,
		"",
		"## Subscription Channel Kinds",
		"",
		...registry.channelKinds.map((kind) => `- \`${kind}\``),
	];

	for (const domain of domains) {
		const methods = registry.methods.filter((method) => method.domain === domain);
		lines.push(
			"",
			`## Domain: ${domain}`,
			"",
			"| Method | Mutation | Since Minor | Callers | Mailbox | Constraints |",
			"| --- | --- | ---: | --- | --- | --- |",
		);
		for (const method of methods) {
			const callers = [
				method.clientCallable ? "client" : undefined,
				method.hostCallable ? "host" : undefined,
			]
				.filter((item): item is string => item !== undefined)
				.join(", ");
			const mailbox = [
				method.deviceMailboxAllowed ? "device" : undefined,
				method.hostMailboxAllowed ? "host" : undefined,
			]
				.filter((item): item is string => item !== undefined)
				.join(", ");
			const constraints = [
				method.feature ? `feature:${method.feature}` : undefined,
				method.directLocalOnly ? "direct-local-only" : undefined,
				method.localTransportOnly ? "local-transport-only" : undefined,
			]
				.filter((item): item is string => item !== undefined)
				.join(", ");
			lines.push(
				`| \`${method.name}\` | ${method.mutation ? "yes" : "no"} | 1.${method.sinceMinor} | ${callers || "none"} | ${mailbox || "none"} | ${constraints || "none"} |`,
			);
		}
	}
	lines.push("");
	return lines.join("\n");
}

function renderSspReferenceHtml(registry: SspProtocolRegistryDocument): string {
	const domains = [...new Set(registry.methods.map((method) => method.domain))].sort((a, b) =>
		a < b ? -1 : a > b ? 1 : 0,
	);
	const domainNav = domains
		.map((domain) => `<a href="#domain-${escapeHtml(domain)}">${escapeHtml(domain)}</a>`)
		.join(" · ");
	const channelsList = registry.channelKinds
		.map((kind) => `<li id="channel-${escapeHtml(kind)}"><code>${escapeHtml(kind)}</code></li>`)
		.join("\n");

	const domainSections = domains
		.map((domain) => {
			const methods = registry.methods.filter((method) => method.domain === domain);
			const rows = methods
				.map((method) => {
					const flags = [
						method.mutation ? "mutation" : "read",
						`since 1.${method.sinceMinor}`,
						method.clientCallable ? "client" : undefined,
						method.hostCallable ? "host" : undefined,
						method.deviceMailboxAllowed ? "device-mailbox" : undefined,
						method.hostMailboxAllowed ? "host-mailbox" : undefined,
						method.feature ? `feature:${method.feature}` : undefined,
						method.directLocalOnly ? "direct-local-only" : undefined,
						method.localTransportOnly ? "local-transport-only" : undefined,
					]
						.filter((item): item is string => item !== undefined)
						.join(" · ");
					return `<section id="${escapeHtml(method.anchor)}"><h3><code>${escapeHtml(method.name)}</code></h3><p>${escapeHtml(flags)}</p></section>`;
				})
				.join("\n");
			return `<section id="domain-${escapeHtml(domain)}"><h2>${escapeHtml(domain)}</h2>${rows}</section>`;
		})
		.join("\n");

	return renderSiteLayout({
		title: "SSP/1 method registry",
		heading: "SSP/1 Method Registry",
		intro: `Machine-checked SSP/${registry.protocol.sspMajor}.${registry.protocol.sspMinor} protocol surface containing ${registry.methodCount} registered methods.`,
		bodyHtml: [
			'<p><a href="/reference/ssp/methods.md">Markdown registry</a> · <a href="/reference/ssp/registry.json">Canonical JSON registry</a> · <a href="/reference/">Back to reference index</a></p>',
			`<dl><dt>SSP version</dt><dd>${registry.protocol.sspMajor}.${registry.protocol.sspMinor} (minimum supported minor: 1.${registry.protocol.sspMinMinor})</dd><dt>Runner &amp; Broker wire versions</dt><dd>RP ${escapeHtml(registry.protocol.rpVersion)} / BP ${escapeHtml(registry.protocol.bpVersion)}</dd><dt>Hub subprotocol</dt><dd><code>${escapeHtml(registry.protocol.hubSubprotocol)}</code></dd></dl>`,
			`<nav aria-label="SSP domains">${domainNav}</nav>`,
			`<section id="channels"><h2>Subscription Channels</h2><ul>${channelsList}</ul></section>`,
			domainSections,
		].join("\n"),
	});
}

function renderConfigReferenceMarkdown(options: ReferenceBuildOptions): string {
	const lines: string[] = [
		"# Configuration & Release Channels Reference",
		"",
		`- Current site release version: \`${options.version}\` (minor \`${options.minor}\`)`,
		`- Default release channel: \`${options.channel}\``,
		`- Published origin: \`${options.origin}\``,
		"",
		"## Release Channels",
		"",
		...RELEASE_CHANNELS.map((channel) => `- \`${channel}\``),
		"",
		"## Release Targets",
		"",
		...RELEASE_TARGETS.map((target) => `- \`${target}\``),
		"",
		"Windows remote-shell note (ADR-E08): Ring 6A ships verified native host installers for macOS (`darwin-arm64`, `darwin-x64`) and Linux (`linux-arm64`, `linux-x64`). Windows operators connect over SSH/remote shell or WSL2 to a Linux or macOS Hudson host.",
		"",
		"## Signing Domains",
		"",
		`- Manifest domain: \`${RELEASE_MANIFEST_DOMAIN}\``,
		`- Update feed domain: \`${UPDATE_FEED_DOMAIN}\``,
		`- Advisory domain: \`${RELEASE_ADVISORY_DOMAIN}\``,
		"",
		"## Service Managers & Desktop Feeds",
		"",
		`- Service managers: ${SERVICE_MANAGERS.map((value) => `\`${value}\``).join(", ")}`,
		`- macOS launchd modes: ${MAC_MODES.map((value) => `\`${value}\``).join(", ")}`,
		`- Desktop feed platforms: ${DESKTOP_FEED_PLATFORMS.map((value) => `\`${value}\``).join(", ")}`,
		`- Update trial phases: ${TRIAL_PHASES.map((value) => `\`${value}\``).join(", ")}`,
		`- Update outcomes: ${UPDATE_OUTCOMES.map((value) => `\`${value}\``).join(", ")}`,
		"",
		"## Environment Variables",
		"",
		"| Variable | Default | Description |",
		"| --- | --- | --- |",
		...CONFIG_VARIABLES.map(
			(variable) => `| \`${variable.name}\` | \`${variable.defaultValue}\` | ${variable.summary} |`,
		),
		"",
		"## Harnesses, Compaction Roles & Keepers",
		"",
		`- Harnesses: ${HARNESS_KINDS.map((value) => `\`${value}\``).join(", ")} (external: ${EXTERNAL_HARNESS_KINDS.map((value) => `\`${value}\``).join(", ")})`,
		`- Thinking levels: ${THINKING_LEVELS.map((value) => `\`${value}\``).join(", ")}`,
		`- Compaction roles: ${COMPACTION_ROLES.map((value) => `\`${value}\``).join(", ")}`,
		`- Sandbox providers: ${SANDBOX_PROVIDERS.map((value) => `\`${value}\``).join(", ")}`,
		`- Keeper routes: ${KEEPER_ROUTES.map((value) => `\`${value}\``).join(", ")}`,
		"",
	];
	return lines.join("\n");
}

function renderConfigReferenceHtml(options: ReferenceBuildOptions): string {
	const channelItems = RELEASE_CHANNELS.map(
		(channel) => `<li id="channel-${escapeHtml(channel)}"><code>${escapeHtml(channel)}</code></li>`,
	).join("\n");
	const targetItems = RELEASE_TARGETS.map(
		(target) => `<li id="target-${escapeHtml(target)}"><code>${escapeHtml(target)}</code></li>`,
	).join("\n");
	const envSections = CONFIG_VARIABLES.map(
		(variable) =>
			`<section id="${escapeHtml(variable.anchor)}"><h3><code>${escapeHtml(variable.name)}</code></h3><p>Default: <code>${escapeHtml(variable.defaultValue)}</code></p><p>${escapeHtml(variable.summary)}</p></section>`,
	).join("\n");

	return renderSiteLayout({
		title: "Configuration and release channels",
		heading: "Configuration & Release Channels",
		intro:
			"Environment variables, release channels, signing domains, and platform target matrices.",
		bodyHtml: [
			'<p><a href="/reference/config/channels.md">Markdown configuration reference</a> · <a href="/releases.json">Release manifest JSON</a> · <a href="/reference/">Back to reference index</a></p>',
			`<section id="release-channels"><h2>Release Channels</h2><p>Active build version <code>${escapeHtml(options.version)}</code> on channel <code>${escapeHtml(options.channel)}</code>.</p><ul>${channelItems}</ul></section>`,
			`<section id="release-targets"><h2>Release Targets</h2><ul>${targetItems}</ul><p id="windows-remote-shell-note">Windows remote-shell note (ADR-E08): Ring 6A native host installers target macOS (<code>darwin-arm64</code>, <code>darwin-x64</code>) and Linux (<code>linux-arm64</code>, <code>linux-x64</code>). Windows workstations connect over SSH/remote shell or WSL2 to a Linux or macOS Hudson host.</p></section>`,
			`<section id="signing-domains"><h2>Signing Domains</h2><ul><li id="domain-manifest"><code>${escapeHtml(RELEASE_MANIFEST_DOMAIN)}</code></li><li id="domain-feed"><code>${escapeHtml(UPDATE_FEED_DOMAIN)}</code></li><li id="domain-advisory"><code>${escapeHtml(RELEASE_ADVISORY_DOMAIN)}</code></li></ul></section>`,
			`<section id="service-managers"><h2>Service Managers &amp; Update States</h2><p>Service managers: ${SERVICE_MANAGERS.map((value) => `<code>${escapeHtml(value)}</code>`).join(", ")}.</p><p>macOS launchd modes: ${MAC_MODES.map((value) => `<code>${escapeHtml(value)}</code>`).join(", ")}.</p><p>Trial phases: ${TRIAL_PHASES.map((value) => `<code>${escapeHtml(value)}</code>`).join(", ")}.</p><p>Update outcomes: ${UPDATE_OUTCOMES.map((value) => `<code>${escapeHtml(value)}</code>`).join(", ")}.</p></section>`,
			`<section id="environment-variables"><h2>Environment Variables</h2>${envSections}</section>`,
		].join("\n"),
	});
}

function renderCodeReferencePage(params: {
	readonly pathLabel: string;
	readonly heading: string;
	readonly entries: readonly {
		readonly code: string;
		readonly behaviour: string;
		readonly helpLink?: boolean;
	}[];
}): string {
	const sections = params.entries
		.map((entry) => {
			const helpParagraph = entry.helpLink
				? '<p>For ChatGPT plan eligibility, account access and usage limits, contact the <a href="https://help.openai.com/">OpenAI Help Center</a>.</p>'
				: "";
			return `<section id="${escapeHtml(entry.code)}"><h2><code>${escapeHtml(entry.code)}</code></h2><p>${escapeHtml(entry.behaviour)}</p>${helpParagraph}</section>`;
		})
		.join("\n");
	return renderSiteLayout({
		title: params.pathLabel,
		heading: params.heading,
		bodyHtml: ['<p><a href="/reference/">Back to reference index</a></p>', sections].join("\n"),
	});
}

function buildExitCodeEntries(): readonly UserVisibleCode[] {
	const map = new Map<number, string>();
	for (const code of KNOWN_PROCESS_EXIT_CODES) {
		map.set(code, processExitDescriptions[code]);
	}
	for (const code of Object.values(installerExitCodes)) {
		const installerMessage = installerExitMessages[code];
		const existing = map.get(code);
		map.set(code, existing ? `${existing} Installer: ${installerMessage}` : installerMessage);
	}
	for (let sig = 1; sig <= 127; sig += 1) {
		map.set(processExitCodes.signal(sig), `Terminated by POSIX signal ${sig}.`);
	}
	return [...map.entries()]
		.sort(([left], [right]) => left - right)
		.map(([code, behaviour]) => ({
			code: String(code),
			behaviour,
			docsAnchor: `runner/exits#${code}`,
		}));
}

async function writeTextFile(fullPath: string, content: string): Promise<void> {
	await mkdir(dirname(fullPath), { recursive: true });
	await writeFile(fullPath, content, "utf8");
}

export function generateReferencePages(
	outDir: string,
	options: ReferenceBuildOptions,
): Effect.Effect<ReferenceBuildSummary, SiteReferenceError> {
	return Effect.gen(function* () {
		const sspRegistry = buildSspRegistryDocument();
		const sspRegistryJson = `${canonicalJson(sspRegistry)}\n`;
		const exitCodeEntries = buildExitCodeEntries();
		const sandboxStateEntries: readonly UserVisibleCode[] = [
			...new Set([...SANDBOX_SUBSTATES, ...PROVIDER_OBSERVED_STATES]),
		]
			.sort((left, right) => (left < right ? -1 : left > right ? 1 : 0))
			.map((code) => ({
				code,
				behaviour: `Sandbox lifecycle state ${code}.`,
				docsAnchor: `sandboxes/states#${code}`,
			}));
		const harnessCodeEntries: readonly UserVisibleCode[] = [
			...new Set([...HARNESS_KINDS, ...THINKING_LEVELS]),
		]
			.sort((left, right) => (left < right ? -1 : left > right ? 1 : 0))
			.map((code) => ({
				code,
				behaviour: `Harness capability or thinking identifier ${code}.`,
				docsAnchor: `harnesses/codes#${code}`,
			}));
		const inferenceEntries: readonly UserVisibleCode[] = INFERENCE_REFERENCE_CODES.map((entry) => ({
			code: entry.code,
			behaviour: entry.behaviour,
			docsAnchor: `inference/errors#${entry.code}`,
		}));

		const allAnchoredCodes: readonly UserVisibleCode[] = [
			...protocolCodes,
			...projectRefusalCodes,
			...inferenceEntries,
			...sandboxStateEntries,
			...harnessCodeEntries,
			...exitCodeEntries,
		];

		const files: ReadonlyArray<readonly [string, string]> = [
			["reference/cli/index.html", renderCliReferenceHtml()],
			["reference/cli/commands.md", renderCliReferenceMarkdown()],
			["reference/ssp/index.html", renderSspReferenceHtml(sspRegistry)],
			["reference/ssp/methods.md", renderSspReferenceMarkdown(sspRegistry)],
			["reference/ssp/registry.json", sspRegistryJson],
			["reference/config/index.html", renderConfigReferenceHtml(options)],
			["reference/config/channels.md", renderConfigReferenceMarkdown(options)],
			[
				"protocol/errors/index.html",
				renderCodeReferencePage({
					pathLabel: "protocol/errors",
					heading: "SSP/1 Protocol Error Codes",
					entries: protocolCodes,
				}),
			],
			[
				"project/refusals/index.html",
				renderCodeReferencePage({
					pathLabel: "project/refusals",
					heading: "Project Refusal Codes",
					entries: projectRefusalCodes,
				}),
			],
			[
				"inference/errors/index.html",
				renderCodeReferencePage({
					pathLabel: "inference/errors",
					heading: "Inference & Subscription Error Codes",
					entries: INFERENCE_REFERENCE_CODES.map((entry) => ({
						code: entry.code,
						behaviour: entry.behaviour,
						helpLink: entry.chatGptHelpLink,
					})),
				}),
			],
			[
				"sandboxes/states/index.html",
				renderCodeReferencePage({
					pathLabel: "sandboxes/states",
					heading: "Sandbox & Keeper States",
					entries: sandboxStateEntries,
				}),
			],
			[
				"harnesses/codes/index.html",
				renderCodeReferencePage({
					pathLabel: "harnesses/codes",
					heading: "Harness & Thinking Identifiers",
					entries: harnessCodeEntries,
				}),
			],
			[
				"runner/exits/index.html",
				renderCodeReferencePage({
					pathLabel: "runner/exits",
					heading: "Process & Installer Exit Codes",
					entries: exitCodeEntries,
				}),
			],
			[
				"reference/index.html",
				renderSiteLayout({
					title: "Hudson reference",
					heading: "Reference Index",
					intro:
						"Machine-checked CLI, SSP/1 protocol, configuration, and recovery code documentation.",
					bodyHtml: [
						'<section id="sections"><h2>Reference Guides</h2><ul>',
						'<li><a href="/reference/cli/">CLI command reference</a> (<a href="/reference/cli/commands.md">Markdown</a>)</li>',
						'<li><a href="/reference/ssp/">SSP/1 method registry</a> (<a href="/reference/ssp/methods.md">Markdown</a> · <a href="/reference/ssp/registry.json">JSON</a>)</li>',
						'<li><a href="/reference/config/">Configuration &amp; release channels</a> (<a href="/reference/config/channels.md">Markdown</a>)</li>',
						'<li><a href="/protocol/errors/">SSP/1 protocol errors</a></li>',
						'<li><a href="/project/refusals/">Project refusal codes</a></li>',
						'<li><a href="/inference/errors/">Inference &amp; subscription codes</a></li>',
						'<li><a href="/sandboxes/states/">Sandbox &amp; keeper states</a></li>',
						'<li><a href="/harnesses/codes/">Harness identifiers</a></li>',
						'<li><a href="/runner/exits/">Process &amp; installer exit codes</a></li>',
						"</ul></section>",
						'<section id="codes"><h2>Anchored Recovery Codes</h2><ul>',
						...allAnchoredCodes.map(
							(row) =>
								`<li><a href="/${escapeHtml(row.docsAnchor)}">${escapeHtml(row.docsAnchor)}</a></li>`,
						),
						"</ul></section>",
					].join("\n"),
				}),
			],
		];

		const written: string[] = [];
		for (const [relativePath, content] of files) {
			const destination = join(outDir, relativePath);
			yield* Effect.tryPromise({
				try: () => writeTextFile(destination, content),
				catch: (cause) =>
					new SiteReferenceError({
						code: "io_error",
						message: `Failed to write reference file ${relativePath}`,
						cause,
					}),
			});
			written.push(relativePath);
		}

		return {
			filesWritten: written,
			sspMethodCount: sspRegistry.methodCount,
			cliCommandCount: CLI_COMMANDS.length,
			referenceCodeCount: allAnchoredCodes.length,
		};
	});
}
