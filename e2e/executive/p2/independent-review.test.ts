import { expect, test } from "bun:test";
import { sha256Hex } from "@hudson/protocol/canonical";
import { base64UrlEncode } from "@hudson/protocol/crypto";
import * as Schema from "effect/Schema";
import { homeOps } from "../driver/executive.ts";
import { until } from "../driver/host.ts";
import { projectId, startMissionProject } from "../driver/mission.ts";
import { reviewedBuild } from "../driver/reviewed-build.ts";
import { startResponses } from "../fixtures/responses.ts";

test("Home closes work only after the latest independent review approves the assigned artifact", async () => {
	await using clean = new AsyncDisposableStack();
	const { home } = await startMissionProject(clean, "http://127.0.0.1:1", 1);
	const { op } = homeOps(home);
	const applied = async (name: string, args: Record<string, unknown>, token?: string) => {
		const receipt = await op(name, args, token);
		expect(receipt.status, JSON.stringify(receipt)).toBe("applied");
		return receipt.result as Record<string, unknown>;
	};
	const producer = "st_author",
		reviewer = "st_reviewer";
	for (const [seatId, roleId] of [
		[producer, "backend-engineer"],
		[reviewer, "accountant"],
	] as const) {
		await applied("staff_propose", { seatId, roleId, hostId: home.hostId });
		await applied("staff_transition", { seatId, toState: "onboarding", expectedVersion: 1 });
		await applied("staff_transition", {
			seatId,
			toState: "active",
			expectedVersion: 2,
			threadId: `thr_${seatId}`,
			hostId: home.hostId,
		});
	}
	const item = { workItemId: "work-1" },
		artifact = "first artifact",
		digest = sha256Hex(artifact),
		artifactBytes = base64UrlEncode(new TextEncoder().encode(artifact));
	await applied("work_create", {
		...item,
		title: "Deliver signed proof",
		brief: "Review the current artifact",
	});
	const author = String(
		(
			await applied("work_assign", {
				...item,
				seatId: producer,
				runId: "build",
				expectedVersion: 1,
			})
		).grantToken,
	);
	const produced = {
		...item,
		workRevision: 2,
		runId: "build",
		evidenceId: "ev-first",
		locator: "artifact:first",
		digest,
		artifactBytes,
	};
	expect(
		await op("work_evidence", { ...produced, digest: "0".repeat(64), verified: true }, author),
	).toMatchObject({ status: "refused", code: "stale_evidence" });
	await applied("work_evidence", produced, author);
	const assignment = { ...item, workRevision: 2, evidenceId: produced.evidenceId, digest };
	expect(await op("work_review_assign", { ...assignment, reviewerSeatId: producer })).toMatchObject(
		{ status: "refused" },
	);
	const assigned = await applied("work_review_assign", { ...assignment, reviewerSeatId: reviewer });
	const verdict = {
		...assignment,
		assignmentId: assigned.assignmentId,
		disposition: "approved",
		findings: [],
		caveats: [],
	};
	expect(await op("work_review", { ...verdict, reviewerSeatId: reviewer }, author)).toMatchObject({
		status: "refused",
	});
	const reviewToken = String(assigned.grantToken);
	expect(
		await op("work_review", { ...verdict, reviewerSeatId: producer }, reviewToken),
	).toMatchObject({ status: "refused" });
	await applied("work_review", verdict, reviewToken);
	await applied("work_review", { ...verdict, disposition: "changes_requested" }, reviewToken);
	expect(await op("work_close", item)).toMatchObject({ status: "refused", code: "review_pending" });
	await applied("work_review", verdict, reviewToken);
	const revised = "second artifact",
		digest2 = sha256Hex(revised);
	await applied(
		"work_evidence",
		{
			...produced,
			evidenceId: "ev-second",
			digest: digest2,
			artifactBytes: base64UrlEncode(new TextEncoder().encode(revised)),
		},
		author,
	);
	expect(await op("work_close", item)).toMatchObject({ status: "refused", code: "review_pending" });
	expect(await op("work_review", verdict, reviewToken)).toMatchObject({ status: "refused" });
	const second = await applied("work_review_assign", {
		...assignment,
		evidenceId: "ev-second",
		digest: digest2,
		reviewerSeatId: reviewer,
	});
	await applied(
		"work_review",
		{ ...verdict, evidenceId: "ev-second", digest: digest2, assignmentId: second.assignmentId },
		String(second.grantToken),
	);
	await home.crash();
	await home.restart();
	expect(await applied("work_close", item)).toMatchObject({ closedRevision: 2 });
}, 25000);

test("J29 two review slots each need their own current approval, whatever order the verdicts arrive in", async () => {
	await using clean = new AsyncDisposableStack();
	const { home } = await startMissionProject(clean, "http://127.0.0.1:1", 1);
	const { op } = homeOps(home);
	const applied = async (name: string, args: Record<string, unknown>, token?: string) => {
		const receipt = await op(name, args, token);
		expect(receipt.status, JSON.stringify(receipt)).toBe("applied");
		return receipt.result as Record<string, unknown>;
	};
	for (const [seatId, roleId] of [
		["st_author", "backend-engineer"],
		["st_first", "accountant"],
		["st_second", "custom:dashboard-checker"],
	] as const) {
		await applied("staff_propose", { seatId, roleId, hostId: home.hostId });
		await applied("staff_transition", { seatId, toState: "onboarding", expectedVersion: 1 });
		await applied("staff_transition", {
			seatId,
			toState: "active",
			expectedVersion: 2,
			threadId: `thr_${seatId}`,
			hostId: home.hostId,
		});
	}
	const item = { workItemId: "work-2" };
	const bytes = "the dashboard";
	const digest = sha256Hex(bytes);
	await applied("work_create", { ...item, title: "Dashboard", brief: "Two people check it" });
	const { grantToken } = await applied("work_assign", {
		...item,
		seatId: "st_author",
		runId: "build",
		expectedVersion: 1,
	});
	await applied(
		"work_evidence",
		{
			...item,
			workRevision: 2,
			runId: "build",
			evidenceId: "ev",
			locator: "artifact:one",
			digest,
			artifactBytes: base64UrlEncode(new TextEncoder().encode(bytes)),
		},
		String(grantToken),
	);
	const target = { ...item, workRevision: 2, evidenceId: "ev", digest };
	const assign = (reviewerSeatId: string, slot: number) =>
		applied("work_review_assign", { ...target, reviewerSeatId, slot });
	const first = await assign("st_first", 1);
	expect(
		await op("work_review_assign", { ...target, reviewerSeatId: "st_first", slot: 2 }),
	).toMatchObject({ status: "refused" });
	const second = await assign("st_second", 2);
	const give = (to: Record<string, unknown>, disposition: string) =>
		applied(
			"work_review",
			{ ...target, assignmentId: to.assignmentId, disposition, findings: [], caveats: [] },
			String(to.grantToken),
		);
	const pending = async () =>
		expect(await op("work_close", item)).toMatchObject({
			status: "refused",
			code: "review_pending",
		});
	await give(first, "changes_requested");
	await give(second, "approved");
	await pending();
	await give(first, "approved");
	await give(second, "changes_requested");
	await pending();
	await give(second, "approved");
	expect(await applied("work_close", item)).toMatchObject({ closedRevision: 2 });
}, 25000);

test("Supervised Mission assigns an author and an independent reviewer before closing work", async () => {
	await using clean = new AsyncDisposableStack();
	const workItemId = "reviewed-delivery",
		data = Buffer.from("The delivery manifest has 17 entries.");
	const digest = sha256Hex(data),
		evidenceId = "manifest";
	const binding = Promise.withResolvers<string>(),
		produced = Promise.withResolvers<void>(),
		review = Promise.withResolvers<string>(),
		verified = Promise.withResolvers<void>();
	let seats: Awaited<ReturnType<typeof reviewedBuild>>;
	let closed: unknown, inspect: unknown, early: string | undefined;
	const trace: Record<string, string> = {};
	const model = startResponses(async (body) => {
		const role = String(body.instructions),
			input = JSON.stringify(body.input);
		const outputs = new Map(
			(body.input as { call_id?: string; output?: string }[]).flatMap((r): [string, string][] =>
				r.call_id && r.output ? [[r.call_id, r.output]] : [],
			),
		);
		for (const [id, value] of outputs) trace[id] = value;
		const call = (name: string, id: string, args: Record<string, unknown>) => [{ name, id, args }];
		if (role.includes("Execute the assigned mission")) {
			const authorOutput = outputs.get("author");
			if (!authorOutput)
				return [
					["author", seats.author],
					["reviewer", seats.reviewer],
				].map(([kind, s]) => ({
					name: "spawn_agent",
					id: String(kind),
					args: {
						target_host: seats.author.hostId,
						standing_seat: s,
						message:
							kind === "author" ? "Produce the manifest." : "Independently inspect the manifest.",
						write_paths: [],
					},
				}));
			const runId = JSON.parse(authorOutput).runId;
			if (!outputs.has("create"))
				return call("work_create", "create", {
					workItemId,
					title: "Manifest",
					brief: "Produce and independently review manifest.",
				});
			if (!outputs.has("assign"))
				return call("work_assign", "assign", {
					workItemId,
					runId,
					seatId: seats.author.id,
					expectedVersion: 1,
				});
			binding.resolve(runId);
			await produced.promise;
			if (!outputs.has("early"))
				return call("work_close", "early", { workItemId, expectedVersion: 2 });
			early = outputs.get("early");
			const reviewAssignmentOutput = outputs.get("review-assignment");
			if (!reviewAssignmentOutput)
				return call("work_review_assign", "review-assignment", {
					workItemId,
					workRevision: 2,
					reviewerSeatId: seats.reviewer.id,
					evidenceId,
					digest,
				});
			review.resolve(JSON.parse(reviewAssignmentOutput).assignmentId);
			await verified.promise;
			const closeOutput = outputs.get("close");
			if (!closeOutput) return call("work_close", "close", { workItemId, expectedVersion: 2 });
			closed = JSON.parse(closeOutput);
			if (!outputs.has("wait") && !input.includes("succeeded"))
				return call("await", "wait", { mode: "all", timeout_s: 30 });
			return "Reviewed manifest closed.";
		}
		if (input.includes("Produce the manifest.")) {
			const runId = await binding.promise;
			if (!outputs.has("evidence"))
				return call("work_evidence", "evidence", {
					workItemId,
					runId,
					workRevision: 2,
					evidenceId,
					digest,
					locator: "artifact:manifest",
					artifactBytes: data.toString("base64url"),
				});
			produced.resolve();
			return "Manifest submitted.";
		}
		if (input.includes("Independently inspect the manifest.")) {
			const assignmentId = await review.promise;
			const readProofOutput = outputs.get("read-proof");
			if (!readProofOutput) return call("review_artifact", "read-proof", { assignmentId });
			inspect = JSON.parse(readProofOutput);
			if (!outputs.has("verdict"))
				return call("work_review", "verdict", {
					assignmentId,
					digest,
					disposition: "approved",
					findings: [],
					caveats: [],
				});
			verified.resolve();
			return "Independent manifest review completed.";
		}
		return "NO_REPLY";
	});
	clean.defer(() => model.endpoint.stop(true));
	const p = await startMissionProject(clean, model.endpoint.url.origin, 2);
	clean.defer(() => {
		binding.resolve("");
		produced.resolve();
		review.resolve("");
		verified.resolve();
	});
	const workerHost = p.hosts[1];
	if (!workerHost) throw new Error("Expected second host");
	seats = await reviewedBuild(p.home, workerHost);
	await p.dispatch(
		"01J9MANT000000000000000073",
		"thr_01J9MANT000000000000000083",
		"Obtain independent proof.",
	);
	await until(async () => closed).catch((e) => {
		throw Error(JSON.stringify(trace), { cause: e });
	});
	expect(early).not.toContain("closedRevision");
	expect(inspect).toMatchObject({ digest, artifactBytes: data.toString("base64url") });
	expect(closed).toMatchObject({ closedRevision: 2 });
	await p.briefing("Reviewed manifest closed.");
	const runId = await binding.promise;
	const attributed = await until(async () => {
		const page = await p.home.call("project.read", {
			projectId,
			view: "work_item",
			id: workItemId,
		});
		const [work] = Schema.decodeUnknownSync(
			Schema.Array(Schema.Struct({ usage: Schema.optional(Schema.String) })),
		)(page.rows);
		const usage = Schema.decodeUnknownSync(
			Schema.Array(
				Schema.Struct({
					actorId: Schema.String,
					runId: Schema.String,
					tokensIn: Schema.Number,
					tokensOut: Schema.Number,
				}),
			),
		)(JSON.parse(work?.usage ?? "[]"));
		return usage.find(
			(row) => row.actorId === seats.author.id && row.runId === runId && row.tokensIn === 200,
		);
	}, 20000);
	expect(attributed.tokensOut).toBe(16);
	const totals = await until(async () => {
		const ledger = await p.home.call("project.read", { projectId, view: "usage" });
		const rows = Schema.decodeUnknownSync(
			Schema.Array(
				Schema.Struct({
					actorId: Schema.String,
					runs: Schema.Number,
					tokensIn: Schema.Number,
					tokensOut: Schema.Number,
				}),
			),
		)(ledger.rows);
		const author = rows.find((row) => row.actorId === seats.author.id);
		const reviewer = rows.find((row) => row.actorId === seats.reviewer.id);
		return author?.tokensIn === 200 && reviewer?.tokensIn === 300
			? { author, reviewer }
			: undefined;
	});
	expect(totals.author).toMatchObject({ runs: 1, tokensOut: 16 });
	expect(totals.reviewer).toMatchObject({ runs: 1, tokensOut: 24 });
	const raw = await workerHost.call("inference.usage.query", {
		scope: { kind: "thread", id: seats.author.threadId },
		range: { from: 0, to: Date.now() + 60000 },
		bucket: "raw",
	});
	expect(raw.rows).toMatchObject(
		Array.from({ length: 2 }, () => ({
			trigger: "turn",
			state: "completed",
			runId,
			inputTokens: 100,
			outputTokens: 8,
		})),
	);
}, 45000);
