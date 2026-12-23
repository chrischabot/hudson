import { expect, test } from "bun:test";
import { canonicalJson, sha256Hex } from "@hudson/protocol/canonical";
import { executive, type Span } from "../driver/executive.ts";
import { chromeRoom } from "../driver/front-room.ts";
import { until } from "../driver/host.ts";
import { installFront, opsThreadId, profileId, projectId } from "../driver/mission.ts";
import { domainService } from "../fixtures/domain-service.ts";

type ToolLine = { call_id?: string; output?: string };
const checkPromotion = async (
	seat: "chief" | "manager",
	interrupt?:
		| "mount"
		| "before:candidate_inbox"
		| "before:candidate_filter"
		| "after:candidate_filter"
		| "runner",
) => {
	const scope = seat === "chief" ? `acct_${"c".repeat(26)}` : projectId;
	await using stack = new AsyncDisposableStack();
	const quote = "Ocean Blue CFO: monthly billing only.";
	const mail = domainService(stack);
	let arm: (() => Promise<void>) | undefined;
	let span: Span | undefined,
		stage = 0,
		filterResult: string | undefined,
		id = "",
		invoice = false,
		staffDenied = false,
		promotion = 0;
	const p = await executive(stack, {
		scope,
		script: async (body) => {
			const role = String(body.instructions),
				input = JSON.stringify(body.input);
			const lines = body.input as ToolLine[],
				out = (key: string) => lines.find((l) => l.call_id === key && l.output)?.output;
			if (role.includes("Classify each supplied source"))
				return JSON.stringify({
					findings: [
						{
							index: 0,
							status: "relevant",
							topic: "finance",
							reference: null,
							...(input.includes(quote)
								? {
										claim: { entity: "Ocean Blue", predicate: "billing cadence", value: "monthly" },
									}
								: {}),
						},
					],
				});
			if (role.includes("Execute the assigned mission")) {
				if (stage++ === 0)
					return [
						{
							name: "spawn_agent",
							id: "billing",
							args: {
								agent_type: "specialist",
								message: "Nominate CFO terms from an authorized email read",
								read_domains: ["email"],
							},
						},
					];
				if (stage === 2)
					return [{ name: "await", id: "billing-wait", args: { mode: "all", timeout_s: 20 } }];
				return "Verified billing terms were routed for editorial review.";
			}
			if (
				input.includes("Nominate CFO terms") &&
				!role.includes("Coordinate missions") &&
				!role.includes("You manage this project")
			) {
				const readMail = out("read-mail");
				if (!readMail)
					return [{ name: "connector_read", id: "read-mail", args: { domain: "email", limit: 1 } }];
				const mailRow = JSON.parse(readMail)[0];
				const citeMail = out("cite-mail");
				if (!citeMail)
					return [
						{
							name: "history_search",
							id: "cite-mail",
							args: { threadId: mailRow.sourceThread, query: "Ocean Blue" },
						},
					];
				const hit = JSON.parse(citeMail)[0];
				expect(hit.evidenceClass).toBe("connector");
				expect(hit.owner_submission_ref).toBeUndefined();
				span = hit.span;
				if (!out("attempt-write"))
					return [
						{
							name: "memory_write",
							id: "attempt-write",
							args: {
								action: "save",
								entryId: "bypass",
								expectedRevision: 0,
								text: quote,
								source_spans: [span],
							},
						},
					];
				staffDenied = !String(out("attempt-write")).includes('"disposition":"applied"');
				for (const key of ["nominate", "repeat"])
					if (!out(key)) return [{ name: "strategic_candidate", id: key, args: { source: span } }];
				const nominateOut = out("nominate");
				const repeatOut = out("repeat");
				if (!nominateOut || !repeatOut)
					throw new Error("Expected nominate and repeat tool outputs");
				const first = JSON.parse(nominateOut),
					second = JSON.parse(repeatOut);
				expect(second.candidate).toBe(first.candidate);
				id = first.candidate;
				return "Candidate nominated.";
			}
			if (input.includes("Review the strategic candidate inbox")) {
				const canPromote = !role.includes("Coordinate missions");
				const names = Array.isArray(body.tools) ? body.tools.map((t) => t.name) : [];
				expect(names).toContain("candidate_inbox");
				expect(names).toContain(canPromote ? "candidate_promote" : "candidate_filter");
				expect(names).not.toContain(canPromote ? "candidate_filter" : "candidate_promote");
				if (canPromote && input.includes("Draft an Ocean Blue invoice")) {
					if (!out("invoice-fact"))
						return [{ name: "memory_read", id: "invoice-fact", args: { entryId: `fact-${id}` } }];
					invoice = String(out("invoice-fact")).includes("monthly billing only");
					return invoice ? "Draft invoice uses monthly billing." : "Terms unavailable.";
				}
				const list = canPromote ? "promotion-list" : "filter-list";
				const candidates = out(list);
				if (!candidates) {
					if (!canPromote && interrupt === "before:candidate_inbox") {
						await arm?.();
						arm = undefined;
					}
					return [{ name: "candidate_inbox", id: list, args: {} }];
				}
				const fact = JSON.parse(candidates)[0];
				if (!fact) return "NO_REPLY";
				expect(fact.claim).toMatchObject({
					entity: "Ocean Blue",
					predicate: "billing cadence",
					value: "monthly",
				});
				id = fact.candidate;
				if (!out("decide")) {
					if (!canPromote && arm) {
						await arm();
						arm = undefined;
					}
					return canPromote
						? [
								{
									name: "candidate_promote",
									id: "decide",
									args: {
										candidate: id,
										expectedRevision: fact.revision,
										projectImpact: true,
										externalFact: true,
										novel: true,
										subject: "Ocean Blue renewal",
									},
								},
							]
						: [
								{
									name: "candidate_filter",
									id: "decide",
									args: { candidate: id, expectedRevision: fact.revision, forward: true },
								},
							];
				}
				if (canPromote && String(out("decide")).includes("applied")) promotion++;
				if (!canPromote) filterResult ??= out("decide");
			}
			return "NO_REPLY";
		},
	});
	const { op, grant } = p;
	await grant({ role: "ops", threadId: opsThreadId, audience: ["owner"] });
	const opsGrant = await grant({
		expectedGeneration: 1,
		role: "ops",
		audience: ["ops", "owner", seat],
		threadId: opsThreadId,
		placement: { hostId: p.home.hostId, epoch: 1 },
	});
	await mail.configure(p.home.home, scope, ["email"]);
	mail.records.set("email", [
		{
			id: "cfo",
			revision: "v1",
			title: "Ocean Blue terms",
			evidence: "mail/cfo",
			attributes: { from: "CFO", excerpt: quote },
		},
	]);
	const stageName =
		interrupt === "mount"
			? `before:principal-mount-${p.front}`
			: interrupt === "runner"
				? `after:tool-receipt-${opsThreadId}`
				: interrupt;
	if (stageName) arm = () => p.home.armCut(stageName);
	const m = "01J9MANT000000000000000079";
	expect(
		await op(
			"mission_dispatch",
			{
				missionId: m,
				missionThreadId: `thr_${m}`,
				opsThreadId,
				causeKey: m,
				brief: "Verify CFO terms.",
				targetHostId: p.home.hostId,
				audience: ["owner", "ops", seat],
			},
			opsGrant,
		),
	).toMatchObject({ status: "applied" });
	let interruptedRunner: string | undefined;
	if (stageName) {
		const cut = await p.home.cut(stageName);
		expect(cut.daemon).toBe(interrupt !== "runner");
		if (interrupt === "runner") expect(cut.requestId).toBe("decide");
		if (interrupt === "mount") expect(cut.runnerInstanceId).toBeTruthy();
		interruptedRunner = cut.runnerInstanceId;
	} else {
		await until(async () => (filterResult && staffDenied ? true : undefined), 30000);
		await p.home.crash();
	}
	if (interrupt !== "runner") await p.home.restart();
	const target = seat === "chief" ? p.front : await installFront(p.home);
	await until(async () => filterResult, 30000);
	expect(filterResult).toContain('"disposition":"forwarded"');
	expect(JSON.parse(String(filterResult))).toEqual({ candidate: id, disposition: "forwarded" });
	await until(async () => (promotion ? true : undefined), 30000);
	if (interrupt === "mount") {
		const current = await p.home.call("thread.get", { threadId: target });
		expect(current.activeRunner).toMatchObject({
			runner_instance_id: interruptedRunner,
			state: "connected",
		});
	}
	expect(staffDenied).toBe(true);
	expect((await op("memory_read", { entryId: `fact-${id}` })).result).toMatchObject({
		hits: [{ revision: 1, text: quote, source_spans: [span] }],
	});
	expect((await op("memory_read", { entryId: "bypass" })).result).toMatchObject({ hits: [] });
	const room = await chromeRoom(stack, p.home, target);
	await room.send("Draft an Ocean Blue invoice");
	await room.page
		.getByText("Draft invoice uses monthly billing.", { exact: true })
		.first()
		.waitFor();
	expect(invoice).toBe(true);
};
test.each(["manager", "chief"] as const)(
	"J05 a specialist nominates the same verified email twice and the %s recovers one cited renewal after restart",
	(seat) => checkPromotion(seat),
	90000,
);
test("J05 the chief recovers the correct tools if Home dies during the role lookup", async () => {
	await checkPromotion("chief", "mount");
}, 90000);
test.each(["before:candidate_filter", "after:candidate_filter"] as const)(
	"J05 Ops receives the same handoff receipt when Home stops at %s",
	(stage) => checkPromotion("chief", stage),
	90000,
);
test("J05 Ops still gets its queue when Home stops while it is being read", async () => {
	await checkPromotion("chief", "before:candidate_inbox");
}, 90000);
test("J05 Ops recovers a saved handoff when its runner stops before recording the result", async () => {
	await checkPromotion("chief", "runner");
}, 90000);
test("J06 the scheduled Vision editor requires a newer authenticated pivot, preserves revisions and supports full pass undo", async () => {
	await using stack = new AsyncDisposableStack();
	const dream = "thr_01J9MANT000000000000000060",
		prior = "Prioritize Google Ads.",
		pivot = "Prioritize London Workshops.";
	const prefixes: string[] = [];
	let seed: Span | undefined;
	let weekly: typeof seed;
	let maintenanceInput = "";
	let stage = 0,
		unverifiedRejected = false,
		staleRejected = false,
		committed = false;
	const p = await executive(stack, {
		families: ["gpt-5.1-vision", "gpt-5.2-codex", "gpt-5.2-pro"],
		script: (body) => {
			const input = JSON.stringify(body.input),
				role = String(body.instructions);
			if (role.includes("Classify each supplied source"))
				return JSON.stringify({
					findings: [{ index: 0, status: "relevant", topic: "finance", reference: null }],
				});
			if (role.includes("You manage this project") && input.includes("Daily planning check")) {
				prefixes.push(
					canonicalJson([body.instructions, body.tools, body.prompt_cache_key ?? null]),
				);
				return "Ready to plan.";
			}
			if (!input.includes("Investigate authorized history")) return "NO_REPLY";
			expect(body.model).toContain("vision");
			if (stage === 2) {
				maintenanceInput = input;
				return "NO_REPLY";
			}
			const lines = body.input as ToolLine[],
				out = (id: string) => lines.find((l) => l.call_id === id && l.output)?.output;
			const sourceOut = out("source");
			if (!sourceOut)
				return [
					{
						name: "history_search",
						id: "source",
						args: { threadId: opsThreadId, query: stage === 0 ? "Unverified pivot" : pivot },
					},
				];
			const source = JSON.parse(sourceOut)[0];
			if (!source) return "NO_REPLY";
			if (!out("edit"))
				return [
					{
						name: "memory_write",
						id: "edit",
						args: {
							action: "edit",
							category: "knowledge",
							subject: "Growth strategy",
							text: pivot,
							entryId: "growth",
							expectedRevision: 1,
							source_spans: [source.span],
						},
					},
				];
			if (stage === 0) {
				unverifiedRejected =
					String(out("edit")).includes("refused") || !String(out("edit")).includes("processed");
				seed = source.span;
				for (const entryId of ["copy-one", "copy-two", "deployment-log"]) {
					const evidence =
						entryId === "deployment-log" ? "Deployment completed." : "Review weekly.";
					const readId = `citation-${entryId}`;
					const readOut = out(readId);
					if (!readOut)
						return [
							{
								name: "history_search",
								id: readId,
								args: { threadId: opsThreadId, query: evidence },
							},
						];
					const readHit = JSON.parse(readOut)[0];
					if (entryId === "copy-one") weekly = readHit.span;
					if (!out(entryId))
						return [
							{
								name: "memory_write",
								id: entryId,
								args: {
									action: "save",
									category: "knowledge",
									subject:
										entryId === "deployment-log"
											? "Deployment noise"
											: entryId === "copy-one"
												? "Weekly launch"
												: "Weekly Launch",

									entryId,
									expectedRevision: 0,
									source_spans: [readHit.span],
								},
							},
						];
				}
				return "NO_REPLY";
			}
			if (!out("stale"))
				return [
					{
						name: "memory_write",
						id: "stale",
						args: {
							action: "edit",
							category: "knowledge",
							subject: "Growth strategy",
							text: "Overwritten",
							entryId: "growth",
							expectedRevision: 1,
							source_spans: [source.span],
						},
					},
				];
			if (!out("merge"))
				return [
					{
						name: "memory_write",
						id: "merge",
						args: {
							action: "merge",
							entryId: "copy-one",
							expectedRevision: 1,
							source_spans: [seed, weekly, source.span],
							duplicates: [{ entryId: "copy-two", expectedRevision: 1 }],
						},
					},
				];
			if (!out("drop-noise"))
				return [
					{
						name: "memory_write",
						id: "drop-noise",
						args: {
							action: "retire",
							entryId: "deployment-log",
							expectedRevision: 1,
							source_spans: [seed],
						},
					},
				];
			committed = true;
			staleRejected = !String(out("stale")).includes("processed");
			return "NO_REPLY";
		},
	});
	const { home, op, grant, find, save } = p;
	await home.call("thread.create", {
		threadId: dream,
		projectId,
		kind: "direct",
		role: "dream",
		inferenceProfileId: profileId,
	});
	await grant({
		threadId: dream,
		role: "dream",
		audience: ["research"],
		placement: { hostId: home.hostId, epoch: 1 },
	});
	const submit = async (text: string, extra: Record<string, unknown> = {}) => {
		await home.call("thread.submit", {
			thread: opsThreadId,
			text,
			data: { historyAudience: ["*"], ...extra },
		});
		return find(opsThreadId, text);
	};
	const strategy = { category: "knowledge", subject: "Growth strategy" };
	const origin = await submit(prior);
	expect(await save("growth", prior, [origin.span], undefined, strategy)).toMatchObject({
		status: "applied",
	});
	const pm = await installFront(home);
	const ownerRoom = await chromeRoom(stack, home, pm);
	await ownerRoom.send("Daily planning check before the editorial pass.");
	await until(async () => (prefixes.length === 1 ? true : undefined));
	await submit("Unverified pivot to workshops.");
	await submit("Review weekly.");
	await submit("Deployment completed.");
	const run = async (id: string) => {
		await op("investigator_schedule", {
			id,
			thread: dream,
			sources: [opsThreadId],
			firstMs: Date.now(),
			intervalMs: 365 * 86400000,
			family: "vision",
		});
		return until(
			async () =>
				(
					(await op("investigator_status")).result as {
						passes: { id: string; schedule: string; state: string }[];
					}
				).passes.find((p) => p.schedule === id && p.state === "done"),
			35000,
		);
	};
	await run("unverified");
	expect(unverifiedRejected).toBe(true);
	expect((await op("memory_read", { entryId: "growth" })).result).toMatchObject({
		hits: [{ revision: 1, text: prior }],
	});
	expect((await op("memory_read", { query: "Review weekly." })).result).toMatchObject({
		hits: [{ entryId: "copy-one" }, { entryId: "copy-two" }],
	});
	const proof = await submit(pivot, {
		objective: {
			operation: "memory_correct",
			target: "growth",
			payloadDigest: sha256Hex(
				canonicalJson({
					scope: projectId,
					entryId: "growth",
					expectedRevision: 1,
					action: "edit",
					text: pivot,
				}),
			),
		},
	});
	stage++;
	const pass = await run("corrected");
	await home.call("thread.submit", {
		thread: pm,
		text: "Daily planning check after the editorial pass.",
	});
	await until(async () => (prefixes.length >= 2 ? true : undefined));
	expect(prefixes.at(-1)).toBe(prefixes[0]);
	expect((await op("memory_read", { entryId: "deployment-log" })).result).toMatchObject({
		hits: [],
	});
	expect(committed && staleRejected).toBe(true);
	expect((await op("memory_read", { query: "Review weekly." })).result).toMatchObject({
		hits: [{ entryId: "copy-one", revision: 2 }],
	});
	expect((await op("memory_read", { entryId: "growth" })).result).toMatchObject({
		hits: [
			{ revision: 2, text: pivot, source_spans: expect.arrayContaining([origin.span, proof.span]) },
		],
	});
	expect((await op("memory_read", { entryId: "growth", revision: 1 })).result).toMatchObject({
		hits: [{ text: prior }],
	});
	expect(await op("memory_write", { action: "undo", passId: pass.id })).toMatchObject({
		status: "applied",
		result: { stoppedByConcurrentWrite: false },
	});
	expect((await op("memory_read", { entryId: "growth" })).result).toMatchObject({
		hits: [{ text: prior, revision: 3, source_spans: [origin.span] }],
	});
	expect((await op("memory_read", { query: "Review weekly." })).result).toMatchObject({
		hits: [{ entryId: "copy-one" }, { entryId: "copy-two" }],
	});
	expect((await op("memory_read", { entryId: "deployment-log" })).result).toMatchObject({
		hits: [{ text: "Deployment completed." }],
	});
	await ownerRoom.page.getByRole("button", { name: /specialists? active/ }).click();
	const drawer = ownerRoom.page.getByRole("complementary", { name: "Backstage Drawer" });
	await drawer.locator("summary").filter({ hasText: "Growth strategy" }).click();
	await drawer.locator('[data-room-action="wiki"][data-room-value="growth"]').click();
	await drawer.locator("pre").filter({ hasText: prior }).waitFor();
	await ownerRoom.page.getByRole("button", { name: "Close drawer" }).click();
	await op("memory_read", { entryId: "copy-one" });
	const bindManager = () =>
		grant({
			role: "manager",
			threadId: pm,
			audience: ["owner", "manager"],
			placement: { hostId: home.hostId, epoch: 1 },
		});
	expect(
		await save("fresh-edit", "Edit recency fixture", [seed], await bindManager(), {
			subject: "Edit recency",
		}),
	).toMatchObject({ status: "applied" });
	expect(await op("memory_read", { entryId: "fresh-edit" })).toMatchObject({
		result: { hits: [{ revision: 1 }] },
	});
	const { schedules } = (await op("investigator_status", {})).result as {
		schedules: { id: string; version: number }[];
	};
	for (const schedule of schedules)
		await op("investigator_schedule", {
			id: schedule.id,
			action: "pause",
			expectedVersion: schedule.version,
		});
	await home.advance(181 * 86400000);
	const principal = await bindManager();
	const freshOrigin = await submit("New recent editorial evidence.");
	expect(
		await op(
			"memory_write",
			{
				action: "edit",
				entryId: "fresh-edit",
				expectedRevision: 1,
				text: "Freshly edited fact",
				source_spans: [freshOrigin.span],
			},
			principal,
		),
	).toMatchObject({ status: "applied" });
	stage = 2;
	await run("scheduled-aging");
	expect(maintenanceInput).toContain("review_memory");
	expect(maintenanceInput).toContain("copy-one");
	expect((await op("memory_read", { entryId: "fresh-edit" })).result).toMatchObject({
		hits: [{ text: "Freshly edited fact", revision: 2 }],
	});
	expect((await op("memory_read", { entryId: "deployment-log" })).result).toMatchObject({
		hits: [],
	});
}, 90000);
