import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openOwnerSocket } from "@hudson/client/owner-socket";
import { createAccount } from "../edge/admin.ts";
import { hudson, startDaemon, waitFor } from "../edge/cli.ts";
import { startControlPlane } from "../edge/control-plane.ts";
import { installDoubles } from "../environments/doubles.ts";
import { until } from "../executive/driver/host.ts";
import { profileId, projectId, startMissionProject } from "../executive/driver/mission.ts";
import { startResponses } from "../executive/fixtures/responses.ts";

const IMAGE = `registry.example/hudson-sandbox-job@sha256:${"e".repeat(64)}`;
type Entry = { kind: string; payload: { text?: string } };
type Sandbox = { sandboxId: string; threadId: string; state: string; epoch: number };

const parseLastJson = (run: { code: number; stdout: string; stderr: string }) => {
	expect(run.code, run.stderr || run.stdout).toBe(0);
	return JSON.parse(run.stdout.trim().split("\n").at(-1) ?? "{}") as Record<string, unknown>;
};

test(
	"UJ-18: sandbox job handles plan limit and idle pause/resume, exports signed custody archive, and a peer host adopts it after parent daemon stops",
	async () => {
		await using clean = new AsyncDisposableStack();
		const doubles = await installDoubles(clean);
		const exportRoot = await mkdtemp(join(tmpdir(), "hh-uj18-"));
		clean.defer(() => rm(exportRoot, { recursive: true, force: true }));

		let limited = false;
		const { endpoint } = startResponses((request) => {
			const raw = JSON.stringify(request);
			if (raw.includes("Give this conversation a title")) return JSON.stringify({ title: "Job" });
			if (limited) {
				return new Response(
					JSON.stringify({
						error: {
							code: "subscription_sharing_usage_limit_exceeded",
							message: "Plan usage limit reached during multi-day job.",
						},
					}),
					{ status: 429, headers: { "content-type": "application/json", "retry-after": "3600" } },
				);
			}
			const input = (request.input ?? []) as { type?: string; output?: unknown }[];
			const asked = raw.split("Run step ").length - 1;
			const ran = input.filter((item) => item.type === "function_call_output").length;
			if (ran < asked) {
				return [{ name: "exec_command", id: `job-step-${asked}`, args: { cmd: "pwd" } }];
			}
			return `Completed sandbox step ${ran}.`;
		});
		clean.defer(() => endpoint.stop(true));

		const project = await startMissionProject(clean, endpoint.url.origin, 1);
		const [parent] = project.hosts;
		if (!parent) throw new Error("Expected parent host");
		await parent.call("inference.profile.update", { profileId, label: "Sandbox job plan" });

		const threadId = "thr_01J9MANT000000000000000181";
		await parent.call("thread.create", {
			threadId,
			projectId,
			title: "Multi-day sandbox job",
			inferenceProfileId: profileId,
			placement: {
				sandbox: { mode: "tools", provider: "docker", image: { kind: "oci", ref: IMAGE } },
			},
		});
		const sandboxOf = async () =>
			((await parent.call("environment.list")).sandboxes as Sandbox[]).find(
				(s) => s.threadId === threadId,
			);
		expect(await sandboxOf()).toMatchObject({ state: "running", epoch: 1 });

		await parent.call("thread.submit", { threadId, text: "Run step 1." });
		await until(async () => {
			const { entries } = (await parent.call("thread.entries", {
				thread: threadId,
				conversation: "active",
				bodies: "full",
			})) as { entries: Entry[] };
			return entries.some((entry) => entry.payload.text === "Completed sandbox step 1.")
				? entries
				: undefined;
		}, 45_000);
		expect(await doubles.execs()).toHaveLength(1);

		limited = true;
		await parent.call("thread.submit", { threadId, text: "Run step 2 while limited." });
		const limitState = await until(async () => {
			const { profiles } = (await parent.call("inference.profiles.list")) as {
				profiles: { profileId: string; limit: { state: string; nextProbeAt?: number } }[];
			};
			const found = profiles.find((p) => p.profileId === profileId)?.limit;
			return found?.state === "limited" ? found : undefined;
		}, 30_000);
		expect(limitState.nextProbeAt).toBeGreaterThan(Date.now());

		await parent.call("host.settings.set", { settings: { "sandbox.idlePauseMin": 0 } });
		const paused = await until(async () => {
			const row = await sandboxOf();
			return row?.state === "paused" ? row : undefined;
		}, 45_000);
		expect(paused.state).toBe("paused");

		limited = false;
		await parent.call("host.settings.set", { settings: { "sandbox.idlePauseMin": 30 } });
		const resumed = await parent.call("sandbox.resume", { sandboxId: paused.sandboxId });
		expect(resumed).toMatchObject({ state: "running", epoch: 2 });

		const released = parseLastJson(
			await doubles.cli(parent.home, [
				"sandbox",
				"release",
				"--params",
				JSON.stringify({ sandboxId: paused.sandboxId }),
				"--json",
			]),
		);
		expect(released).toMatchObject({ state: "released" });

		const cp = await startControlPlane(clean);
		const owner = await createAccount(cp.origin);
		const homeOrigin = join(exportRoot, "origin");
		const homeAdopt = join(exportRoot, "adopt");
		for (const home of [homeOrigin, homeAdopt]) {
			const invite = await owner.inviteHost();
			const [joined] = await Promise.all([
				hudson(home, ["join", invite.link, "--assume-yes", "--json"]),
				invite.welcome(),
			]);
			expect(joined.code, joined.stderr).toBe(0);
		}

		const originDaemon = await startDaemon(clean, homeOrigin);
		const originCall = openOwnerSocket(originDaemon.discovery);
		const custodyThread = "thr_01J9MANT000000000000000182";
		await originCall("thread.create", {
			threadId: custodyThread,
			title: "Exported multi-day job",
		});
		await originCall("thread.submit", {
			threadId: custodyThread,
			text: "Checkpoint 12: 300 invoices reconciled before turnover.",
		});
		await waitFor(async () => {
			const page = (await originCall("thread.entries", {
				thread: custodyThread,
				conversation: "active",
				bodies: "full",
			})) as { entries: Entry[] };
			return page.entries.some((entry) => entry.kind === "user") ? true : undefined;
		}, 30_000);

		const archivePath = join(exportRoot, "custody.hudson-archive");
		const exported = parseLastJson(
			await hudson(homeOrigin, ["thread", "export", custodyThread, "--out", archivePath, "--json"]),
		);
		expect(exported).toMatchObject({ threadId: custodyThread, format: "archive" });

		await originDaemon.stop();
		await parent.halt();

		const adoptDaemon = await startDaemon(clean, homeAdopt);
		const adoptCall = openOwnerSocket(adoptDaemon.discovery);
		const imported = parseLastJson(
			await hudson(homeAdopt, ["thread", "import", archivePath, "--json"]),
		);
		expect(imported).toMatchObject({
			action: "import",
			sourceThreadId: custodyThread,
			sourceHostId: originDaemon.discovery.hostId,
			signedBy: originDaemon.discovery.hostId,
			manifestSha256: exported.manifestSha256,
		});
		const adoptedThread = String(imported.thread);
		expect(adoptedThread).not.toBe(custodyThread);

		const adoptedEntries = (await adoptCall("thread.entries", {
			thread: adoptedThread,
			conversation: "active",
			bodies: "full",
		})) as { entries: Entry[] };
		expect(
			adoptedEntries.entries
				.filter((entry) => entry.kind === "user")
				.map((entry) => entry.payload.text),
		).toEqual(["Checkpoint 12: 300 invoices reconciled before turnover."]);
	},
	{ timeout: 240_000 },
);
