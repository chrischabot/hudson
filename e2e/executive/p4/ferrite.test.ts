import { expect, test } from "bun:test";
import { domainJourney } from "../driver/domain.ts";
import { homeOps } from "../driver/executive.ts";
import { chromeRoom, visibleReceipt } from "../driver/front-room.ts";
import { until } from "../driver/host.ts";
import { installFront, projectId, startMissionProject } from "../driver/mission.ts";
import { pairedEdge } from "../driver/paired-edge.ts";
import { signalFeed } from "../driver/signed-signal.ts";
import { domainService } from "../fixtures/domain-service.ts";
import { startResponses } from "../fixtures/responses.ts";

test("J01 four Ferrite specialists read current sources while the owner asks about backup readiness", async () => {
	await using stack = new AsyncDisposableStack();
	const service = domainService(stack);
	const domains = ["backup_proof", "ferrite_metrics", "launch_board", "sentiment"] as const;
	const specs = [
		{
			title: "Three days without verified restore",
			attrs: { ageDays: 3, failureCode: "credentials_expired" },
			id: "backup-failure",
		},
		{ title: "Traffic is healthy", attrs: { value: 99.9, unit: "percent" }, id: "uptime" },
		{
			title: "Safari SSO is stalled",
			attrs: { stalledDays: 4, status: "blocked" },
			id: "safari-sso",
		},
		{ title: "Owners await launch", attrs: { mentions: 5 }, id: "waitlist" },
	] as const;
	for (const [i, domain] of domains.entries()) {
		const r = specs[i];
		if (!r) throw new Error(`Missing spec at index ${i}`);
		service.records.set(domain, [
			{ id: r.id, title: r.title, revision: "v1", evidence: `record/${r.id}`, attributes: r.attrs },
		]);
	}
	let mission = 0,
		frontId = "",
		hostId = "";
	const brief = "Check Ferrite launch readiness.";
	const observed = new Map<string, string>(),
		release = Promise.withResolvers<void>();
	stack.defer(() => release.resolve());
	let report: Record<string, unknown> = {},
		requested = "";
	const model = startResponses(async (body) => {
		const role = String(body.instructions),
			input = JSON.stringify(body.input);
		if (role.includes("Classify each supplied source"))
			return JSON.stringify({
				findings: [{ index: 0, status: "relevant", topic: "incident", reference: null }],
			});
		if (role.includes("Execute the assigned mission")) {
			if (mission++ === 0)
				return domains.map((domain) => ({
					name: "spawn_agent",
					id: `launch-${domain}`,
					args: {
						agent_type: "specialist",
						message: `Inspect source ${domain}`,
						read_domains: [domain],
						write_paths: [],
					},
				}));
			if (mission === 2)
				return [{ name: "await", id: "wait-specialists", args: { mode: "all", timeout_s: 30 } }];
			const receipts = (body.input as { content?: unknown; output?: string }[]).flatMap((item) => {
				const raw =
					item.output ??
					(typeof item.content === "string"
						? item.content
						: Array.isArray(item.content)
							? item.content.map((p) => p.text).join("")
							: "");
				try {
					return JSON.parse(raw).outcomes ?? [];
				} catch {
					return [];
				}
			});
			const findings = receipts.flatMap((r: { summary?: string }) =>
				r.summary ? JSON.parse(r.summary) : [],
			);
			const evidence = findings.filter(
				(f: { attributes?: Record<string, number> }) =>
					f.attributes?.ageDays || f.attributes?.stalledDays,
			);
			return (
				evidence
					.map(
						(f: { id: string; evidence: string; attributes: Record<string, number> }) =>
							`${f.id}${
								f.attributes.stalledDays
									? ` stalled for ${f.attributes.stalledDays}`
									: ` last verified ${f.attributes.ageDays}`
							} days (${f.evidence})`,
					)
					.join(". ") || "Missing source receipts"
			);
		}
		if (role.includes("You manage this project")) {
			const lines = body.input as { call_id?: string; output?: string }[];
			const out = (id: string) => lines.find((l) => l.call_id === id && l.output)?.output;
			if (requested && input.includes(requested)) {
				const reportRef = out("report-ref");
				if (!reportRef)
					return [
						{
							name: "history_search",
							id: "report-ref",
							args: { threadId: frontId, query: requested },
						},
					];
				if (!out("report-publish"))
					return [
						{
							name: "requested_briefing",
							id: "report-publish",
							args: {
								...report,
								owner_submission_ref: JSON.parse(reportRef)[0].owner_submission_ref,
							},
						},
					];
				return "Readiness briefing delivered.";
			}
			if (input.includes("Why did backups fail?")) {
				const backupInspection = out("bounded-backup-inspection");
				if (!backupInspection)
					return [{ name: "inspect_backstage", id: "bounded-backup-inspection", args: {} }];
				const evidence = JSON.parse(backupInspection).observations.find(
					(r: { domain: string }) => r.domain === "backup_proof",
				);
				return evidence?.attributes.failureCode === "credentials_expired"
					? `The backup credentials expired. The last verified restore was ${evidence.attributes.ageDays} days ago (${evidence.evidence}).`
					: "The cause has not been verified.";
			}
			if (input.includes(brief)) {
				const askRef = out("ask-ref");
				if (!askRef)
					return [
						{ name: "history_search", id: "ask-ref", args: { threadId: frontId, query: brief } },
					];
				if (!out("ask-dispatch"))
					return [
						{
							name: "mission_dispatch",
							id: "ask-dispatch",
							args: {
								owner_submission_ref: JSON.parse(askRef)[0].owner_submission_ref,
								terms: { brief, audience: ["owner", "manager"], targetHostId: hostId },
							},
						},
					];
			}
			return "I will report the verified result.";
		}
		const domain = domains.find((d) => input.includes(`Inspect source ${d}`));
		if (domain && !role.includes("Coordinate missions")) {
			const output = (body.input as { output?: string; call_id?: string }[]).find(
				(r) => r.output && r.call_id === `inspect-${domain}`,
			)?.output;
			if (!output)
				return [{ name: "connector_read", id: `inspect-${domain}`, args: { domain, limit: 4 } }];
			observed.set(domain, output);
			await release.promise;
			return output;
		}
		return "NO_REPLY";
	});
	stack.defer(() => model.endpoint.stop(true));
	const p = await startMissionProject(stack, model.endpoint.url.origin, 1);
	const front = await installFront(p.home);
	await service.configure(p.home.home, projectId, [...domains]);
	frontId = front;
	hostId = p.home.hostId;
	const browser = await chromeRoom(stack, p.home, front);
	await browser.send(`/dispatch ${brief}`);
	await until(async () => (observed.size === 4 ? true : undefined), 30000);
	for (const [i, domain] of domains.entries()) {
		const spec = specs[i];
		if (!spec) throw new Error(`Missing spec at index ${i}`);
		expect(observed.get(domain)).toContain(`record/${spec.id}`);
	}
	await browser.send("Why did backups fail?");
	await browser.page
		.getByText(
			"The backup credentials expired. The last verified restore was 3 days ago (record/backup-failure).",
			{ exact: false },
		)
		.first()
		.waitFor();
	release.resolve();
	await p.briefing("record/backup-failure");
	await p.home.advance(76000);
	expect(JSON.stringify(await p.events()).match(/"outcome_summary"/g)).toHaveLength(1);
	const missionRow = (
		(await p.home.call("project.read", { projectId, view: "missions" })).rows as {
			id: string;
			generation: number;
		}[]
	)[0];
	if (!missionRow) throw new Error("Expected a mission row");
	const subject = "launch readiness",
		prose =
			"Delay launch until backup verification and Safari sign-in pass. " +
			"verified ".repeat(112).trim();
	expect(prose.split(/\s+/u)).toHaveLength(121);
	report = {
		subject,
		missionId: missionRow.id,
		generation: missionRow.generation,
		headline: "Delay launch",
		prose,
		evidence: [],
	};
	requested = `/briefing ${missionRow.id} ${missionRow.generation} ${subject}`;
	const { op, grant } = homeOps(p.home);
	const token = await grant({
		threadId: front,
		role: "manager",
		audience: ["owner", "manager"],
		placement: { hostId: p.home.hostId, epoch: 1 },
	});
	await expect(op("owner_status_update", report, token)).rejects.toThrow("update_too_long");
	await browser.send(requested);
	await until(async () =>
		JSON.stringify((await op("room_state")).result).includes(prose) ? true : undefined,
	);
	const roomUrl = browser.page.url();
	const projectUrl = new URL(roomUrl);
	projectUrl.pathname = `/p/${projectId}`;
	await browser.page.goto(projectUrl.href);
	await browser.page
		.getByText(`${specs[2].id} stalled for 4 days (record/safari-sso)`, { exact: false })
		.first()
		.waitFor();
	expect(service.ledger.size).toBe(0);
}, 60000);
test("J02 sentiment digest coalesces ordinary mentions and gates the exact viral reply", async () => {
	await using stack = new AsyncDisposableStack();
	const work = [
			{ model: "vision", domain: "launch_board", ask: "Research the GTM evidence" },
			{ model: "mini", domain: "sentiment", ask: "Scan customer sentiment" },
			{ model: "codex", domain: "launch_board", ask: "Draft the exact reply" },
		],
		readAt = new Set<string>();
	let calls = 0,
		draft = "";
	const edge = pairedEdge(stack);
	const j = await domainJourney(
		stack,
		["sentiment", "launch_board"],
		projectId,
		edge.config,
		(body) => {
			const role = String(body.instructions),
				input = JSON.stringify(body.input);
			if (role.includes("Classify each supplied source"))
				return JSON.stringify({
					findings: [{ index: 0, status: "relevant", topic: "incident", reference: null }],
				});
			if (
				role.includes("You manage this project") &&
				input.includes("/dispatch Research and draft")
			) {
				const out = body.input as { call_id?: string; output?: string }[];
				const foundOutput = out.find((r) => r.call_id === "dispatch-source" && r.output)?.output;
				if (!foundOutput)
					return [
						{
							name: "history_search",
							id: "dispatch-source",
							args: { threadId: j.front, query: "/dispatch Research and draft" },
						},
					];
				if (!out.some((r) => r.call_id === "dispatch-research" && r.output))
					return [
						{
							name: "mission_dispatch",
							id: "dispatch-research",
							args: {
								owner_submission_ref: JSON.parse(foundOutput)[0].owner_submission_ref,
								terms: {
									brief: "Research and draft the launch response",
									targetHostId: j.d.home.hostId,
									audience: ["owner", "manager"],
								},
							},
						},
					];
				return "Research dispatched.";
			}
			if (role.includes("Execute the assigned mission") && input.includes("Research and draft")) {
				if (calls++ === 0)
					return work.map((w) => ({
						name: "spawn_agent",
						id: `assign-${w.model}`,
						args: {
							agent_type: "specialist",
							model_family: w.model,
							allow_fallback: false,
							read_domains: [w.domain],
							message: w.ask,
						},
					}));
				if (calls === 2)
					return [{ name: "await", id: "all", args: { mode: "all", timeout_s: 25 } }];
				return "GTM review complete. Draft ready for approval.";
			}
			if (!role.includes("Coordinate missions") && !role.includes("Execute the assigned mission")) {
				const w = work.find((w) => input.includes(w.ask));
				if (w) {
					expect(body.model).toContain(w.model);
					const result = (body.input as { call_id?: string; output?: string }[]).find(
						(r) => r.call_id === "inspect" && r.output,
					);
					if (!result)
						return [
							{ name: "connector_read", id: "inspect", args: { domain: w.domain, limit: 4 } },
						];
					expect(result.output).toContain("record/");
					readAt.add(w.model);
					if (w.model === "codex") {
						draft = "Restore verification is in progress.";
						return draft;
					}
					return "Verified launch evidence.";
				}
			}
			return undefined;
		},
		["gpt-5.2-pro", "gpt-5.1-vision", "gpt-5.2-codex", "gpt-5-mini"],
	);
	await j.ownerSurfaces();
	const { d, service, card, click, action, read, row } = j;
	service.records.set("launch_board", [
		row("gtm", "Ferrite rollout evidence", { status: "ready" }),
	]);
	expect(await read("launch_board")).toMatchObject({ records: [{ evidence: "record/gtm/v1" }] });
	const feed = await edge.source(
		d.home,
		projectId,
		"sentry",
		async (id) => (await signalFeed(j, id, "webhook")).profileDigest,
	);
	await feed.send("A launch mention", "one", 2);
	await feed.send("A customer question", "two", 3);
	expect(await j.notices()).toHaveLength(0);
	await feed.send("Viral post about Ferrite", "viral", 4);
	expect(await j.notice("Viral post")).toMatchObject({
		body: { reason: expect.any(String), options: expect.any(Array) },
	});
	await d.home.advance(60001);
	const digest = await j.notice("A launch mention");
	expect(digest.body.eventCount).toBe(2);
	service.records.set("sentiment", [
		row("mention", "Customer asked about the launch", { mentions: 22 }),
	]);
	const brief = "Research and draft the launch response";
	await j.confirm(`/dispatch ${brief}`);
	await until(async () => (readAt.size === 3 && draft ? true : undefined), 30000);
	service.offer("sentiment", "viral");
	const reply = await action("sentiment", "reply", "viral", draft, ["post:viral"]);
	const run = await d.open();
	expect(await d.step(run, "reply", reply)).toMatchObject({ state: "held" });
	expect(service.ledger.size).toBe(0);
	await card("reply", reply, "Publish this reply?", Date.now() + 240000);
	await click("Publish this reply?");
	expect(await d.step(run, "reply", reply)).toMatchObject({ state: "committed" });
	expect([...service.ledger.values()].map((r) => r.quote.body)).toEqual([
		"Restore verification is in progress.",
	]);
}, 60000);
test("J03 a requested cluster upgrade runs once, a takedown stays held, and a signed error spike bypasses active typing", async () => {
	await using stack = new AsyncDisposableStack();
	const edge = pairedEdge(stack);
	const j = await domainJourney(stack, ["ferrite_metrics"], projectId, edge.config);
	await j.ownerSurfaces();
	const { service, d, action } = j;
	const source = await edge.source(
		d.home,
		projectId,
		"sentry",
		async (id) => (await signalFeed(j, id, "webhook", ["owner", "manager"])).profileDigest,
	);
	service.offer("ferrite_metrics", "cluster-r1", { revision: "r1" });
	const upgrade = await action("ferrite_metrics", "upgrade", "cluster-r1");
	const run = await d.open();
	await d.approve("upgrade", upgrade);
	await d.step(run, "upgrade", upgrade);
	expect(await d.step(run, "upgrade", upgrade)).toMatchObject({ state: "committed" });
	const shutdown = await action("ferrite_metrics", "shutdown", "cluster-r1");
	expect(await d.step(run, "shutdown", shutdown)).toMatchObject({ state: "held" });
	await j.tool(
		"decision_propose",
		{
			decisionId: "standby",
			question: "Keep standby capacity?",
			options: ["Keep", "Reduce"],
			recommendation: "Keep",
		},
		"front",
	);
	const ownerRoom = await chromeRoom(stack, d.home, j.front);
	await ownerRoom.composer.fill("Keep the current standby plan");
	await source.send("Production 5xx spike", "cluster", 5);
	await j.notice("Production 5xx spike");
	await visibleReceipt(
		ownerRoom.page,
		ownerRoom.page.getByText("Production 5xx spike", { exact: false }).first(),
	);
	expect((await d.call("room_state", {})).cards).toMatchObject([
		{ question: "Keep standby capacity?" },
	]);
	expect([...service.ledger.keys()]).toEqual(["upgrade"]);
}, 60000);
