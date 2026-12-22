import { expect, test } from "bun:test";
import { hudson } from "../edge/cli.ts";
import { executive } from "../executive/driver/executive.ts";
import { chromeRoom } from "../executive/driver/front-room.ts";
import { until } from "../executive/driver/host.ts";
import { frontThreadId, installFront } from "../executive/driver/mission.ts";

const reconciliationReport = JSON.stringify({
	currencyUnits: "minor",
	gbp: { bankMinusLedgerPence: 2300, unresolvedTies: 1 },
	eur: { bankMinusLedgerCents: 300, unresolvedTies: 0 },
	bucketsPerRow: 1,
});

test(
	"UJ-10 & UJ-11: Chief creates a project in the browser room, Manager runs staff reconciliation, and verified evidence is visible in the project room and CLI",
	async () => {
		await using clean = new AsyncDisposableStack();
		const account = `acct_${"d".repeat(26)}`;

		let missionStep = 0;
		let accountantStep = 0;
		let reviewerStep = 0;
		let publishedDigest = "";

		const { home } = await executive(clean, {
			scope: account,
			manageRooms: true,
			script: (body) => {
				const input = (body.input ?? []) as {
					call_id?: string;
					output?: string;
					content?: unknown;
				}[];
				const text = JSON.stringify(input);
				const role = String(body.instructions ?? "");
				const out = (id: string) =>
					input.find((item) => item.call_id === id && item.output)?.output;

				if (role.includes("Execute the assigned mission")) {
					switch (++missionStep) {
						case 1:
							return [
								{
									name: "spawn_agent",
									id: "hire-accountant",
									args: {
										message:
											"Reconcile GBP and EUR payouts in integer minor units and publish reconciliation.json.",
										agent_type: "specialist",
										write_paths: ["reconciliation.json"],
									},
								},
							];
						case 2:
							return [{ name: "await", id: "wait-accountant", args: { mode: "all" } }];
						case 3: {
							const receipt = input
								.flatMap((item) => {
									const raw =
										item.output ??
										(typeof item.content === "string"
											? item.content
											: Array.isArray(item.content)
												? item.content.map((p: { text?: string }) => p.text ?? "").join("")
												: "");
									try {
										return JSON.parse(raw).outcomes ?? [];
									} catch {
										return [];
									}
								})
								.find((entry: { outcome?: string }) => entry.outcome === "succeeded");
							publishedDigest = receipt.artifact_refs[0].digest;
							return [
								{
									name: "spawn_agent",
									id: "verify-reconciliation",
									args: {
										message: `Independently verify reconciliation artifact ${publishedDigest}`,
										agent_type: "reviewer",
									},
								},
							];
						}
						case 4:
							return [{ name: "await", id: "wait-reviewer", args: { mode: "all" } }];
						case 5:
							return [
								{
									name: "mission_settle",
									id: "settle-reconciliation",
									args: {
										outcome: "succeeded",
										outcome_summary:
											"Reconciled GBP (+2300 pence) and EUR (+300 cents) with independent verification.",
										metrics_delta: ["gbp_diff_pence:+2300", "eur_diff_cents:+300"],
										goal_progress: ["Two-currency reconciliation complete and verified"],
										risks_and_stalls: [],
										artifact_refs: [publishedDigest],
										decisions_needed: [],
										strategic_fact_candidates: [],
									},
								},
							];
						default:
							return "NO_REPLY";
					}
				}

				if (
					text.includes("Reconcile GBP and EUR payouts") &&
					!role.includes("Coordinate missions")
				) {
					if (++accountantStep === 1) {
						return [
							{
								name: "apply_patch",
								id: "write-recon",
								args: {
									input: `*** Begin Patch\n*** Add File: reconciliation.json\n+${reconciliationReport}\n*** End Patch`,
								},
							},
						];
					}
					if (accountantStep === 2) {
						return [
							{
								name: "mission_artifact_publish",
								id: "publish-recon",
								args: { path: "reconciliation.json" },
							},
						];
					}
					return "Reconciliation published with bank above ledger by 2300 pence and 300 cents.";
				}

				if (
					text.includes("Independently verify reconciliation artifact ") &&
					!role.includes("Coordinate missions")
				) {
					if (++reviewerStep === 1) {
						const digest =
							text.match(/Independently verify reconciliation artifact ([a-f0-9]{64})/u)?.[1] ?? "";
						return [{ name: "mission_artifact_read", id: "read-recon", args: { digest } }];
					}
					const readOutput = out("read-recon") ?? "{}";
					const decoded = Buffer.from(JSON.parse(readOutput).bytes, "base64").toString("utf8");
					expect(JSON.parse(decoded)).toMatchObject({
						currencyUnits: "minor",
						gbp: { bankMinusLedgerPence: 2300 },
						eur: { bankMinusLedgerCents: 300 },
					});
					return "Verified reconciliation artifact: +2300 pence GBP and +300 cents EUR.";
				}

				if (text.includes("Report the verified reconciliation in the project room.")) {
					return `Project briefing: verified reconciliation artifact ${publishedDigest} shows bank above ledger by 2300 pence and 300 cents.`;
				}

				return "Verified supervised answer.";
			},
		});

		await installFront(home, account);
		const room = await chromeRoom(clean, home, frontThreadId);

		await room.page.goto(new URL("/chief", room.page.url()).href, {
			waitUntil: "domcontentloaded",
		});
		await room.page.getByRole("heading", { name: "Chief of staff", exact: true }).waitFor();

		await room.page.goto(new URL("/today", room.page.url()).href, {
			waitUntil: "domcontentloaded",
		});
		await room.page.locator('[data-slot="nav-row-action"][aria-label="New project"]').click();
		await room.page
			.getByLabel("Describe the project in one paragraph")
			.fill(
				"Coordinate boutique shop finances and weekly builds. Verify the backup every 15 minutes, up to 3 records, before briefing the owner.",
			);
		const previewResp = room.page.waitForResponse(
			(r) =>
				r.url().endsWith("/room/setup") &&
				r.request().postDataJSON()?.action === "preview" &&
				r.ok(),
		);
		await room.page.getByRole("button", { name: "Preview setup" }).click();
		const card = room.page.locator('[data-slot="setup-card"]');
		await card.getByRole("button", { name: "Activate project" }).waitFor({ timeout: 30_000 });
		const preview = (await (await previewResp).json()).setup.card as {
			projectId: string;
			roles: { role: string; thread: string }[];
		};

		await card.getByRole("button", { name: "Activate project" }).click();
		await card.getByRole("button", { name: "Open project" }).waitFor({ timeout: 30_000 });
		await card.getByRole("button", { name: "Open project" }).click();
		await room.page.waitForURL(new RegExp(`/p/${preview.projectId}`));

		const cliStatus = await hudson(home.home, ["project", "status", preview.projectId, "--json"]);
		expect(cliStatus.code, cliStatus.stderr).toBe(0);
		expect(cliStatus.stdout).toContain(preview.projectId);

		const opsThread = preview.roles.find((entry) => entry.role === "ops")?.thread;
		if (!opsThread) throw new Error("Expected ops seat in activated project");

		const missionId = "01J9MANT000000000000000101";
		const dispatch = await home.call("project.op", {
			projectId: preview.projectId,
			op: "mission_dispatch",
			args: {
				missionId,
				missionThreadId: `thr_${missionId}`,
				opsThreadId: opsThread,
				causeKey: `uj10-${missionId}`,
				brief: "Run two-currency reconciliation and independent review.",
				targetHostId: home.hostId,
				audience: ["owner"],
			},
		});
		expect(dispatch).toMatchObject({ status: "applied" });

		const settledEvents = await until(async () => {
			const events = await home.call("project.read", {
				projectId: preview.projectId,
				view: "events",
			});
			const serialized = JSON.stringify(events);
			return serialized.includes("gbp_diff_pence:+2300") ? serialized : undefined;
		}, 60_000);
		expect(settledEvents).toContain('"outcome":"succeeded"');
		expect(settledEvents).toContain("eur_diff_cents:+300");
		expect(settledEvents).toContain(publishedDigest);
		expect(publishedDigest).toMatch(/^[a-f0-9]{64}$/u);

		await room.send("Report the verified reconciliation in the project room.");
		await room.page
			.getByText("bank above ledger by 2300 pence and 300 cents", { exact: false })
			.first()
			.waitFor({ timeout: 30_000 });

		const trigger = room.page.getByRole("button", { name: /specialists? active/ });
		await trigger.click();
		const drawer = room.page.getByRole("complementary", { name: "Team & Plan Drawer" });
		await drawer.getByText("Reviewer", { exact: true }).waitFor();
	},
	{ timeout: 180_000 },
);
