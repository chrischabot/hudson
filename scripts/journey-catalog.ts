import { resolve } from "node:path";

interface JourneySpec {
	readonly id: string;
	readonly title: string;
	readonly files: readonly string[];
}

export const JOURNEYS: readonly JourneySpec[] = [
	{
		id: "UJ-01",
		title: "First install and sign-in",
		files: ["e2e/journeys/UJ-01-first-install-signin.test.ts"],
	},
	{
		id: "UJ-02",
		title: "A coding thread on the local machine",
		files: [
			"e2e/journeys/UJ-02-local-coding-thread.test.ts",
			"e2e/runner/guard-owner-context.test.ts",
			"e2e/runner/ordinary-coordination.test.ts",
			"e2e/runner/workspace-actions.test.ts",
			"e2e/runner/workspace-sync.test.ts",
			"e2e/runner/workspace-handoff.test.ts",
			"e2e/runner/code-intel.test.ts",
		],
	},
	{
		id: "UJ-03",
		title: "A thread on a Linux server over SSH",
		files: [
			"e2e/environments/ssh-install.test.ts",
			"e2e/environments/two-host.test.ts",
			"e2e/environments/ssh-askpass.test.ts",
		],
	},
	{
		id: "UJ-04",
		title: "A thread on another Mac",
		files: ["e2e/journeys/UJ-04-remote-mac.test.ts"],
	},
	{
		id: "UJ-05",
		title: "Threads in local containers",
		files: [
			"e2e/environments/containers.test.ts",
			"e2e/environments/container-custody.test.ts",
			"e2e/environments/container-ssh-agent.test.ts",
		],
	},
	{
		id: "UJ-06",
		title: "A thread in a remote sandbox",
		files: [
			"e2e/environments/sandbox.test.ts",
			"e2e/environments/credential-leasing.test.ts",
			"e2e/environments/tools-sock.test.ts",
			"e2e/environments/fly-sandbox.test.ts",
			"e2e/edge/provider-replication.test.ts",
		],
	},
	{
		id: "UJ-07",
		title: "Close the laptop and follow from the phone",
		files: [
			"e2e/mobile/directory.test.ts",
			"e2e/mobile/web-push.test.ts",
			"e2e/edge/relay.test.ts",
			"e2e/edge/rtc-and-lan.test.ts",
		],
	},
	{
		id: "UJ-08",
		title: "Rewind and fork",
		files: [
			"e2e/runner/rewind-fork.test.ts",
			"e2e/broker/workspace-journeys.test.ts",
			"e2e/shell/transcript-actions.test.ts",
			"e2e/runner/rewind-files.test.ts",
		],
	},
	{
		id: "UJ-09",
		title: "Move a thread between hosts",
		files: ["e2e/moves/thread-move.test.ts", "e2e/moves/r2-parts.test.ts"],
	},
	{
		id: "UJ-10",
		title: "A project with a Manager and staff",
		files: ["e2e/journeys/UJ-10-11-project-and-staff.test.ts"],
	},
	{
		id: "UJ-11",
		title: "What the staff produce",
		files: ["e2e/journeys/UJ-10-11-project-and-staff.test.ts"],
	},
	{
		id: "UJ-12",
		title: "The Chief across channels",
		files: [
			"e2e/channels/replies.test.ts",
			"e2e/channels/cards.test.ts",
			"e2e/channels/notices.test.ts",
			"e2e/channels/briefing.test.ts",
			"e2e/channels/questions.test.ts",
			"e2e/channels/listeners.test.ts",
			"e2e/channels/slack-socket.test.ts",
		],
	},
	{
		id: "UJ-13",
		title: "Errands for finding, booking and buying",
		files: ["e2e/journeys/UJ-13-errands-commerce.test.ts"],
	},
	{
		id: "UJ-14",
		title: "Events and integrations",
		files: [
			"e2e/executive/p3/event-sources.test.ts",
			"e2e/executive/p3/event-tools.test.ts",
			"e2e/executive/p3/routing.test.ts",
			"e2e/edge/event-signal.test.ts",
		],
	},
	{
		id: "UJ-15",
		title: "MCP servers and MCP Apps",
		files: [
			"e2e/broker/broker-journeys.test.ts",
			"e2e/broker/mcp-owner-input.test.ts",
			"e2e/executive/p5/elements-followups.test.ts",
		],
	},
	{
		id: "UJ-16",
		title: "Skills",
		files: ["e2e/broker/broker-journeys.test.ts", "e2e/capability/install.test.ts"],
	},
	{
		id: "UJ-17",
		title: "Browsing and computer use",
		files: ["e2e/journeys/UJ-17-browsing-computer-use.test.ts"],
	},
	{
		id: "UJ-18",
		title: "A multi-day sandbox job",
		files: ["e2e/journeys/UJ-18-multiday-sandbox-job.test.ts"],
	},
	{
		id: "UJ-19",
		title: "Access levels and stopping everything",
		files: [
			"e2e/policy/access-path.test.ts",
			"e2e/policy/agent-rules.test.ts",
			"e2e/policy/authority-ends.test.ts",
			"e2e/channels/held-calls.test.ts",
			"e2e/executive/p5/thread-actions.test.ts",
			"e2e/edge/account-halt.test.ts",
			"e2e/edge/policy-distribution.test.ts",
		],
	},
	{
		id: "UJ-20",
		title: "Failure and recovery",
		files: [
			"e2e/recovery/thread-recovery.test.ts",
			"e2e/runner/commands.test.ts",
			"e2e/telemetry/journeys.test.ts",
			"e2e/runner/policy-daemon-crash.test.ts",
			"e2e/runner/command-poll-cursor.test.ts",
		],
	},
	{
		id: "UJ-21",
		title: "Updating Hudson without losing a thread",
		files: [
			"e2e/lifecycle/update-service.test.ts",
			"e2e/lifecycle/supervised-update.test.ts",
			"e2e/lifecycle/release-advisories.test.ts",
		],
	},
	{
		id: "UJ-22",
		title: "Export, backup and deletion",
		files: ["e2e/lifecycle/export-import-erase.test.ts", "e2e/lifecycle/cross-host-import.test.ts"],
	},
	{
		id: "UJ-23",
		title: "Code mode across every tool",
		files: ["e2e/runner/codemode.test.ts"],
	},
	{
		id: "UJ-24",
		title: "A day without prompts",
		files: ["e2e/journeys/UJ-24-day-without-prompts.test.ts"],
	},
	{
		id: "UJ-25",
		title: "Multi-harness coding threads",
		files: ["e2e/harness/UJ-25-multi-harness.test.ts"],
	},
	{
		id: "UJ-26",
		title: "Harness safety, handoff and recovery",
		files: ["e2e/harness/UJ-26-safety-handoff.test.ts"],
	},
	{
		id: "UJ-27",
		title: "Harness control, durability, portability and budgets",
		files: ["e2e/harness/UJ-27-durability.test.ts"],
	},
	{
		id: "UJ-28",
		title: "Multi-harness real browser verification",
		files: ["e2e/harness/UJ-28-switching.test.ts", "e2e/journeys/UJ-28-browser-harness.test.ts"],
	},
	{
		id: "UJ-29",
		title: "Code mode real-app verification",
		files: ["e2e/journeys/UJ-29-codemode-browser.test.ts"],
	},
	{
		id: "UJ-30",
		title: "Native agent tools, model routing, memory and MCP connections",
		files: [
			"e2e/journeys/UJ-24-day-without-prompts.test.ts",
			"e2e/cli/corpus.test.ts",
			"e2e/moves/thread-move.test.ts",
			"e2e/lifecycle/release-trust.test.ts",
			"e2e/settings/tools-browser.test.ts",
			"e2e/environments/sandbox.test.ts",
			"e2e/environments/fly-sandbox.test.ts",
			"e2e/environments/tools-sock.test.ts",
			"e2e/environments/tools-socket-auth.test.ts",
			"e2e/environments/guest-enrolment.test.ts",
			"e2e/runner/native-model.test.ts",
			"e2e/runner/live.test.ts",
			"e2e/inference/governor.test.ts",
			"e2e/inference/live-qualification.test.ts",
			"e2e/inference/hosted-search.test.ts",
			"e2e/inference/response-stream.test.ts",
			"e2e/inference/websocket-cassette.test.ts",
			"e2e/inference/usage-batches.test.ts",
			"e2e/inference/usage-title-signout.test.ts",
			"e2e/broker/codex-profile.test.ts",
			"e2e/broker/browser-tools.test.ts",
			"e2e/broker/extension-tools.test.ts",
			"e2e/broker/cache-layout.test.ts",
			"e2e/executive/p0/cache-wire.test.ts",
			"e2e/broker/website-operations.test.ts",
			"e2e/broker/paged-mcp.test.ts",
			"e2e/broker/web-reading.test.ts",
			"e2e/broker/change-watch.test.ts",
			"e2e/broker/mcp-owner-input.test.ts",
			"e2e/runner/deferred-tools.test.ts",
			"e2e/runner/workspace-tools.test.ts",
			"e2e/runner/agent-inventory.test.ts",
			"e2e/runner/owner-tools.test.ts",
			"e2e/spaces/spaces.test.ts",
			"e2e/policy/settings-tools.test.ts",
			"e2e/policy/access-path.test.ts",
			"e2e/policy/agent-rules.test.ts",
			"e2e/runner/commands.test.ts",
			"e2e/runner/command-poll-cursor.test.ts",
			"e2e/runner/runner-rp-methods.test.ts",
			"e2e/runner/checkpoint-history.test.ts",
			"e2e/runner/rewind-files.test.ts",
			"e2e/runner/code-intel.test.ts",
			"e2e/runner/workspace-actions.test.ts",
			"e2e/runner/workspace-handoff.test.ts",
			"e2e/runner/workspace-sync.test.ts",
			"e2e/runner/ordinary-coordination.test.ts",
			"e2e/runner/codemode.test.ts",
			"e2e/broker/forge-tools.test.ts",
			"e2e/broker/gitlab-forge.test.ts",
			"e2e/broker/workspace-journeys.test.ts",
			"e2e/broker/workspace-review.test.ts",
			"e2e/broker/cache-journeys.test.ts",
			"e2e/executive/p1/crash-matrix.test.ts",
			"e2e/executive/p1/deliverables.test.ts",
			"e2e/executive/p1/question.test.ts",
			"e2e/executive/p1/relocation.test.ts",
			"e2e/executive/p1/role-coordination.test.ts",
			"e2e/executive/p2/independent-review.test.ts",
			"e2e/executive/p2/unhobbling-governance.test.ts",
			"e2e/executive/p3/event-sources.test.ts",
			"e2e/executive/p3/routing.test.ts",
			"e2e/executive/p3/work-assignment-delivery.test.ts",
			"e2e/executive/p3/worker-usage-and-placement.test.ts",
			"e2e/executive/p4/concierge.test.ts",
			"e2e/executive/p4/editorial.test.ts",
			"e2e/executive/p4/ferrite.test.ts",
			"e2e/executive/p4/logistics.test.ts",
			"e2e/executive/p4/shopping.test.ts",
			"e2e/executive/p2/role-tools.test.ts",
			"e2e/executive/p1/ops-worker.test.ts",
			"e2e/executive/p2/direct.test.ts",
			"e2e/executive/p2/history-window.test.ts",
			"e2e/executive/p2/turn-context.test.ts",
			"e2e/executive/p3/event-tools.test.ts",
			"e2e/executive/p3/quiet-room.test.ts",
			"e2e/executive/p3/broker-coverage.test.ts",
			"e2e/executive/p4/investigator.test.ts",
			"e2e/broker/browser-pay.test.ts",
			"e2e/broker/commerce-identity-isolation.test.ts",
			"e2e/broker/git-push-credential.test.ts",
			"e2e/broker/cli-helpers.test.ts",
			"e2e/broker/helper-verbs.test.ts",
			"e2e/broker/broker-journeys.test.ts",
			"e2e/channels/files.test.ts",
			"e2e/channels/hard-messages.test.ts",
			"e2e/channels/briefing.test.ts",
			"e2e/channels/notices.test.ts",
			"e2e/runner/timers.test.ts",
			"e2e/runner/unhobbling-journeys.test.ts",
			"e2e/executive/p2/privacy.test.ts",
			"e2e/executive/p2/segregation.test.ts",
			"e2e/executive/p2/assigned-mount-cache.test.ts",
			"e2e/executive/p5/memory.test.ts",
			"e2e/runner/rewind-fork.test.ts",
			"e2e/shell/thread-fork.test.ts",
			"e2e/shell/thread-helpers.test.ts",
			"e2e/shell/thread-questions.test.ts",
			"e2e/shell/thread-queue.test.ts",
			"e2e/shell/transcript-actions.test.ts",
			"e2e/shell/transcript-tools.test.ts",
			"e2e/shell/transcript-markdown.test.ts",
		],
	},
];

interface SuiteSpec {
	readonly id: string;
	readonly files: readonly string[];
}

function suiteOf(file: string): string {
	const [, folder = "", nested] = file.split("/");
	if (nested === undefined) return "integration";
	return folder === "journeys" ? "uj" : folder;
}

function suitesOnDisk(): readonly SuiteSpec[] {
	const root = resolve(import.meta.dir, "..");
	const files = [...new Bun.Glob("e2e/**/*.test.ts").scanSync({ cwd: root })]
		.filter((file) => !file.includes("/node_modules/"))
		.sort();
	return [...Map.groupBy(files, suiteOf)].map(([id, members]) => ({ id, files: members }));
}

export const SUITES = suitesOnDisk();
