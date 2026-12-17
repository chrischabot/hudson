import { expect, test } from "bun:test";
import { generateKeyPairSync, sign } from "node:crypto";
import { canonicalJson, sha256Hex } from "@hudson/protocol/canonical";
import { homeOps } from "../driver/executive.ts";
import { chromeRoom, visibleReceipt } from "../driver/front-room.ts";
import { until } from "../driver/host.ts";
import {
	installFront,
	opsThreadId,
	profileId,
	projectId,
	startMissionProject,
} from "../driver/mission.ts";
import { reviewedBuild } from "../driver/reviewed-build.ts";
import { startResponses } from "../fixtures/responses.ts";

test("J04 PM dispatch travels through Ops and a Mission barrier returns exactly one generation briefing after a specialist completes", async () => {
	await using clean = new AsyncDisposableStack();
	const manager = "thr_01J9MANT000000000000000085";
	const pmInputs: string[] = [],
		opsInputs: string[] = [],
		workerInputs: string[] = [];
	let terms: Record<string, unknown> = {};
	let work: Awaited<ReturnType<typeof reviewedBuild>>;
	let requestedText = "",
		briefing: Record<string, unknown> = {};
	const model = startResponses(async (body) => {
		const role = String(body.instructions),
			input = JSON.stringify(body.input);
		if (role.includes("Classify each supplied source"))
			return JSON.stringify({
				findings: [{ index: 0, status: "relevant", topic: "schedule", reference: null }],
			});
		if (role.includes("You manage this project")) {
			pmInputs.push(input);
			const out = body.input as { call_id?: string; output?: string }[];
			if (requestedText && input.includes(requestedText)) {
				const sourceOutput = out.find((e) => e.call_id === "brief-source" && e.output)?.output;
				if (!sourceOutput)
					return [
						{
							name: "history_search",
							id: "brief-source",
							args: { threadId: manager, query: requestedText },
						},
					];
				if (!out.some((e) => e.call_id === "publish-brief" && e.output))
					return [
						{
							name: "requested_briefing",
							id: "publish-brief",
							args: {
								...briefing,
								owner_submission_ref: JSON.parse(sourceOutput)[0].owner_submission_ref,
							},
						},
					];
				return "Briefing delivered.";
			}
			if (input.includes("compiled-and-reviewed")) return "Build verified.";
			if (!out.some((e) => e.call_id === "owner-source"))
				return [
					{
						name: "history_search",
						id: "owner-source",
						args: { threadId: manager, query: "Deliver the reviewed component." },
					},
				];
			if (!out.some((e) => e.call_id === "dispatch-package")) {
				const ownerSourceOutput = out.find((e) => e.call_id === "owner-source" && e.output)?.output;
				if (!ownerSourceOutput) throw new Error("Missing owner-source output");
				const ref = JSON.parse(ownerSourceOutput)[0].owner_submission_ref;
				return [
					{
						name: "mission_dispatch",
						id: "dispatch-package",
						args: { owner_submission_ref: ref, terms },
					},
				];
			}
			return "I will report the verified result.";
		}
		if (role.includes("Coordinate missions")) {
			opsInputs.push(input);
			return "NO_REPLY";
		}
		if (role.includes("Execute the assigned mission")) return work.mission(body.input);
		workerInputs.push(input);
		return input.includes("Review component independently")
			? work.review(body.input as { call_id?: string; output?: string }[])
			: work.build(body.input);
	});
	clean.defer(() => model.endpoint.stop(true));
	const p = await startMissionProject(clean, model.endpoint.url.origin, 2);
	const workerHost = p.hosts[1];
	if (!workerHost) throw new Error("Missing second host");
	work = await reviewedBuild(p.home, workerHost);
	await p.home.call("thread.create", {
		threadId: manager,
		projectId,
		role: "project-manager",
		kind: "project",
		inferenceProfileId: profileId,
	});
	const { op, result, find, grant, entries } = homeOps(p.home);
	const token = await grant({
		role: "manager",
		threadId: manager,
		audience: ["owner", "manager"],
		placement: { hostId: p.home.hostId, epoch: 1 },
	});
	terms = {
		brief: "Deliver the reviewed component.",
		audience: ["owner", "manager"],
		targetHostId: p.home.hostId,
	};
	const browserRoom = await chromeRoom(clean, p.home, manager);
	await browserRoom.send("/dispatch Deliver the reviewed component.");
	await until(
		async () => (pmInputs.some((i) => i.includes("compiled-and-reviewed")) ? true : undefined),
		30000,
	);
	expect(work.verdicts).toEqual(["changes_requested", "approved", "approved"]);
	expect(workerInputs.some((i) => i.includes("Compile component backstage"))).toBe(true);
	expect(
		opsInputs.some(
			(i) =>
				i.includes("already dispatched to its own thread") &&
				i.includes("Deliver the reviewed component."),
		),
	).toBe(true);
	expect(
		pmInputs.every((i) => !i.includes("Compile component backstage") && !i.includes("NO_REPLY")),
	).toBe(true);
	const events = await p.events();
	expect(JSON.stringify(events).match(/"outcome_summary"/g)).toHaveLength(1);
	const tally = async () =>
		((await entries(manager)).entries as unknown[]).filter(
			(e) =>
				JSON.stringify(e).includes("compiled-and-reviewed") &&
				JSON.stringify(e).includes("seatGeneration"),
		).length;
	expect(await tally()).toBe(1);
	await p.home.crash();
	await p.home.restart();
	expect(await tally()).toBe(1);
	const missions = (await p.home.call("project.read", { projectId, view: "missions" })).rows as {
		id: string;
	}[];
	const firstMission = missions[0];
	if (!firstMission) throw new Error("Missing mission row");
	const missionId = firstMission.id;
	const subject = "component verification";
	const requested = `/briefing ${missionId} 1 ${subject}`;
	requestedText = requested;
	const prose = "verified ".repeat(121).trim();
	const update = {
		subject,
		missionId,
		generation: 1,
		headline: "Component verification",
		prose,
		evidence: [],
	};
	briefing = update;
	await browserRoom.send(requested);
	const proof = (await find(manager, requested)).submission;
	await until(async () =>
		JSON.stringify((await op("room_state")).result).includes(prose) ? true : undefined,
	);
	await expect(op("owner_status_update", update, token)).rejects.toThrow();
	await expect(
		op(
			"requested_briefing",
			{ ...update, subject: "unrelated", owner_submission_ref: proof },
			token,
		),
	).rejects.toThrow();
	const reply = await op("requested_briefing", { ...update, owner_submission_ref: proof }, token);
	expect(reply.result).toMatchObject({ deliveryClass: "requested_briefing", generation: 1 });
	expect(
		(await op("requested_briefing", { ...update, owner_submission_ref: proof }, token)).result,
	).toEqual(reply.result);
	const view = await result<{ notices: { class: string; body: { summary: string } }[] }>(
		"room_state",
	);
	expect(
		view.notices.filter((n) => n.class === "requested_briefing").map((n) => n.body.summary),
	).toEqual([prose]);
}, 45000);

for (const action of ["steer", "cancel"] as const)
	test("J16 half-day stall and signed verification route evidence to the PM and the owner can " +
		action, async () => {
		await using clean = new AsyncDisposableStack();
		const pmInputs: string[] = [],
			missionInputs: string[] = [];
		const brief = "Verify the monthly invoice export";
		const delivered = "Verified 14 invoice columns in the export manifest.";
		let pass = 0,
			sleeping = false;
		let target = "",
			front = "";
		const model = startResponses((body) => {
			const raw = JSON.stringify(body.input);
			if (String(body.instructions).includes("Classify each supplied source"))
				return JSON.stringify({
					findings: [{ index: 0, status: "relevant", topic: "schedule", reference: null }],
				});
			if (String(body.instructions).includes("Execute the assigned mission")) {
				missionInputs.push(raw);
				if (pass++ === 0)
					return [
						{
							name: "spawn_agent",
							id: "verify-manifest",
							args: { message: "Inspect the invoice manifest columns", write_paths: [] },
						},
					];
				if (!raw.includes(delivered))
					return [{ name: "await", id: "await-manifest", args: { mode: "all", timeout_s: 60 } }];
				sleeping = true;
				return [{ name: "await", id: "long-wait", args: { mode: "sleep", timeout_s: 86400 } }];
			}
			if (
				raw.includes("Inspect the invoice manifest columns") &&
				!String(body.instructions).includes("You manage this project")
			)
				return delivered;
			if (String(body.instructions).includes("You manage this project")) {
				pmInputs.push(raw);
				if (
					raw.includes("/dispatch") &&
					!raw.includes("verification_failed") &&
					!raw.includes("stalled")
				) {
					const out = body.input as { call_id?: string; output?: string }[];
					const sourceOutput = out.find((e) => e.call_id === "source" && e.output)?.output;
					if (!sourceOutput)
						return [
							{ name: "history_search", id: "source", args: { threadId: front, query: brief } },
						];
					if (!out.some((e) => e.call_id === "dispatch" && e.output))
						return [
							{
								name: "mission_dispatch",
								id: "dispatch",
								args: {
									owner_submission_ref: JSON.parse(sourceOutput)[0].owner_submission_ref,
									terms: { brief, targetHostId: target, audience: ["owner", "manager"] },
								},
							},
						];
				}
			}
			return "NO_REPLY";
		});
		clean.defer(() => model.endpoint.stop(true));
		const p = await startMissionProject(
			clean,
			model.endpoint.url.origin,
			1,
			undefined,
			projectId,
			undefined,
			{
				executiveSetup: {
					sweepMinutes: 10080,
					watches: [{ domain: "inventory", intervalMinutes: 10080 }],
				},
			},
		);
		target = p.home.hostId;
		front = await installFront(p.home);
		let surface = await chromeRoom(clean, p.home, front);
		await surface.send(`/dispatch ${brief}`);
		const mission = await until(
			async () =>
				(
					(await p.home.call("project.read", { projectId, view: "missions" })).rows as {
						id: string;
						state: string;
					}[]
				).find((m) => sleeping && m.state === "waiting")?.id,
		);
		const keys = generateKeyPairSync("ed25519");
		const op = async (op: string, args: Record<string, unknown> = {}) =>
			(await p.home.call("project.op", { projectId, op, args })).result as Record<string, unknown>;
		await op("room_source", {
			source: "verification",
			publicKey: keys.publicKey.export({ type: "spki", format: "der" }).toString("base64url"),
		});
		const evidence = sha256Hex("Released artifact failed signed independent verification.");
		const { profileDigest } = await op("signal_profile", {
			source: "verification",
			ingress: "mcp",
			audience: ["owner", "manager"],
			quietThrough: 4,
			digestThrough: 5,
			digestAnchorMs: Date.now(),
			cadenceMs: 60000,
			reason: "Inspect verification",
			options: ["Inspect", "Wait"],
			recommendation: "Inspect",
		});
		const signal = {
			profileDigest,
			id: "verify",
			source: "verification",
			severity: 4,
			class: "event",
			fingerprint: "release-verification",
			subject: "Live check failed",
			verification: { mission, generation: 1, evidence },
		};
		const packet = {
			signal,
			signature: sign(
				null,
				Buffer.from(canonicalJson([projectId, signal])),
				keys.privateKey,
			).toString("base64url"),
		};
		await op("project_pause");
		await p.home.advance(13 * 3600000);
		await op("project_resume");
		await p.home.advance(300001);
		expect((await op("room_state")).notices).toEqual([]);
		await op("room_presence", { surface: "web", typing: true });
		const receipt = await op("room_signal", packet);
		expect((await op("room_state")).notices).toEqual([]);
		await p.home.advance(76000);
		await until(async () =>
			pmInputs.some(
				(raw) =>
					raw.includes(evidence) &&
					raw.includes(delivered) &&
					raw.includes(brief) &&
					raw.includes("Retry the failed verification"),
			)
				? true
				: undefined,
		);
		expect(receipt).toMatchObject({ tier: 1, replayed: false });
		expect(await op("room_signal", packet)).toEqual({ ...receipt, replayed: true });
		await p.home.advance(12 * 3600000 + 300001);
		const notices = async () =>
			(await op("room_state")).notices as {
				class: string;
				body: { reason: string; options: string[]; evidence: string; recommendation: string };
			}[];
		const rows = await until(async () => {
			const n = await notices();
			return n.length === 2 ? n : undefined;
		});
		expect(rows.map((n) => n.body.reason).sort()).toEqual(["stalled", "verification_failed"]);
		for (const n of rows) {
			expect(n.class).toBe("escalation");
			expect(n.body).toMatchObject({
				brief,
				lastVerifiedDeliverable: {
					summary: delivered,
					digest: expect.stringMatching(/^[a-f0-9]{64}$/u),
				},
			});
			expect(n.body.options).toHaveLength(3);
			expect(n.body.options.every((o) => o.includes(brief))).toBe(true);
			expect(n.body.options).toContain(n.body.recommendation);
		}
		expect(rows.find((n) => n.body.reason === "verification_failed")?.body.evidence).toBe(evidence);
		await p.home.crash();
		await p.home.restart();
		expect(await op("room_signal", packet)).toEqual({ ...receipt, replayed: true });
		surface = await chromeRoom(clean, p.home, front);
		await visibleReceipt(
			surface.page,
			surface.page.getByText(`Evidence SHA-256 ${evidence}`, { exact: true }),
		);
		expect(await notices()).toHaveLength(2);
		const pivot = `${action === "cancel" ? "Cancel “" : "Retry the failed verification for “"}${brief}”`;
		const decision = surface.page.getByRole("button", { name: pivot, exact: true }).first();
		await decision.click();
		if (action === "cancel")
			await until(async () =>
				(await p.mission(mission))?.state === "cancelled" ? true : undefined,
			);
		else
			await until(async () =>
				(await p.mission(mission))?.generation === 2 &&
				missionInputs.some(
					(raw) => raw.includes("recovery") && raw.includes(evidence) && raw.includes(pivot),
				)
					? true
					: undefined,
			);
		expect((await op("room_state")).cards).toEqual([]);
	}, 45000);

test("Ops can steer and cancel a Mission at its current generation and revision", async () => {
	await using clean = new AsyncDisposableStack();
	const id = "01J9MANT000000000000000078";
	let next:
		| { name: "mission_steer" | "mission_cancel"; id: string; args: Record<string, unknown> }
		| undefined;
	const receipts = new Set<string>();
	const model = startResponses((body) => {
		if (String(body.instructions).includes("Execute the assigned mission"))
			return [{ name: "await", id: "hold", args: { mode: "sleep", timeout_s: 86400 } }];
		const pending = next;
		if (pending && String(body.instructions).includes("Coordinate missions")) {
			const input = body.input as { call_id?: string; output?: string }[];
			const output = input.find((item) => item.call_id === pending.id && item.output);
			if (output) receipts.add(pending.id);
			else if (JSON.stringify(input).includes(pending.id)) return [pending];
		}
		return "NO_REPLY";
	});
	clean.defer(() => model.endpoint.stop(true));
	const p = await startMissionProject(clean, model.endpoint.url.origin, 1);
	await p.dispatch(id, `thr_${id}`, "Inspect the initial inventory.");
	for (const name of ["mission_steer", "mission_cancel"] as const) {
		const generation = name === "mission_steer" ? 1 : 2;
		const current = await until(async () => {
			const mission = await p.mission(id);
			return mission?.generation === generation && mission.state === "waiting"
				? mission
				: undefined;
		});
		next = {
			name,
			id: `ops-${generation}`,
			args: {
				missionId: id,
				generation,
				revision: current.revision,
				...(generation === 1 ? { brief: "Inspect the revised inventory." } : {}),
			},
		};
		await p.home.call("thread.submit", {
			thread: opsThreadId,
			text: `Perform the approved inventory change ${next.id}`,
		});
		await until(async () => (receipts.has(`ops-${generation}`) ? true : undefined));
	}
	expect(await p.mission(id)).toMatchObject({ generation: 3, state: "cancelled" });
}, 45000);

const plainDispatch = async (seat: "manager" | "chief") => {
	const scope = seat === "chief" ? `acct_${"c".repeat(26)}` : projectId;
	await using clean = new AsyncDisposableStack();
	const ask =
		"Please get this done: a short note listing three facts about the River Thames. Dispatch it to Ops and brief me when it exists.";
	const brief = "Write a short note listing three facts about the River Thames.";
	const note =
		"The Thames is about 215 miles long, flows through London and reaches the North Sea.";
	const outputs = new Map<string, string>();
	let front = "";
	let request = "";
	const subject = "river route";
	const requestedNote = "The Thames runs through London before reaching the North Sea.";
	const model = startResponses(async (body) => {
		const role = String(body.instructions);
		const input = body.input as { call_id?: string; output?: string }[];
		for (const item of input)
			if (item.call_id && item.output) outputs.set(item.call_id, item.output);
		if (role.includes("Classify each supplied source"))
			return JSON.stringify({
				findings: [{ index: 0, status: "relevant", topic: "message", reference: null }],
			});
		if (role.includes("Execute the assigned mission"))
			return outputs.has("settle")
				? "Settled."
				: [
						{
							name: "mission_settle",
							id: "settle",
							args: {
								artifact_refs: [],
								decisions_needed: [],
								goal_progress: [note],
								metrics_delta: [],
								outcome: "succeeded",
								outcome_summary: "The note is in the briefing.",
								risks_and_stalls: [],
								strategic_fact_candidates: [],
							},
						},
					];
		if (
			!Array.isArray(body.tools) ||
			!body.tools.some(
				(t) => t.name === (seat === "chief" ? "account_snapshot" : "project_snapshot"),
			)
		)
			return "NO_REPLY";
		if (request && JSON.stringify(input).includes(request)) {
			const source = outputs.get("briefing-request");
			if (!source)
				return [
					{
						name: "history_search",
						id: "briefing-request",
						args: { threadId: front, query: request },
					},
				];
			if (!outputs.has("requested-reply"))
				return [
					{
						name: "requested_briefing",
						id: "requested-reply",
						args: {
							owner_submission_ref: JSON.parse(source)[0].owner_submission_ref,
							missionId: JSON.parse(String(outputs.get("dispatch"))).missionId,
							generation: 1,
							subject,
							headline: "The river's route",
							prose: requestedNote,
							evidence: [],
						},
					},
				];
			return "Briefing delivered.";
		}
		const source = outputs.get("owner-source");
		if (!source)
			return [
				{ name: "history_search", id: "owner-source", args: { threadId: front, query: "Thames" } },
			];
		if (!source.startsWith("[")) throw new Error(source);
		const [hit] = JSON.parse(source) as { owner_submission_ref: unknown }[];
		if (!hit) return "The owner's request is not in my history.";
		const ref = hit.owner_submission_ref;
		const audience = ["owner", seat];
		if (!outputs.has("named-target"))
			return [
				{
					name: "mission_dispatch",
					id: "named-target",
					args: { owner_submission_ref: ref, terms: { brief, targetHostId: "ops", audience } },
				},
			];
		const dispatched = outputs.get("dispatch");
		if (!dispatched)
			return [
				{
					name: "mission_dispatch",
					id: "dispatch",
					args: { owner_submission_ref: ref, terms: { brief, audience } },
				},
			];
		if (!JSON.stringify(input).includes(note)) return "Dispatched to Ops.";
		const update = {
			missionId: JSON.parse(dispatched).missionId,
			generation: 1,
			subject: "thames-note",
			headline: "The River Thames note is ready",
			prose: note,
			evidence: [],
		};
		if (!outputs.has("requested"))
			return [
				{
					name: "requested_briefing",
					id: "requested",
					args: { ...update, owner_submission_ref: ref },
				},
			];
		if (!outputs.has("cited-title"))
			return [
				{
					name: "owner_status_update",
					id: "cited-title",
					args: { ...update, evidence: ["Three facts about the River Thames"] },
				},
			];
		if (!outputs.has("status"))
			return [{ name: "owner_status_update", id: "status", args: update }];
		return "Briefed.";
	});
	clean.defer(() => model.endpoint.stop(true));
	const p = await startMissionProject(clean, model.endpoint.url.origin, 1, undefined, scope);
	front = seat === "chief" ? p.front : await installFront(p.home);
	await p.home.call("thread.submit", { thread: front, text: ask });
	const { op } = homeOps(p.home, scope);
	const notices = async () =>
		(await op("room_state")).result as { notices: { class: string; body: { summary: string } }[] };
	const briefed = await until(async () => {
		const view = await notices();
		return view.notices.some((n) => n.body.summary === note) ? view : undefined;
	}, 40000);
	expect(outputs.get("named-target")).toContain("mission_dispatch terms are invalid");
	expect(outputs.get("requested")).toContain("owner_status_update");
	expect(outputs.get("cited-title")).toContain("evidenceDigest");
	const missions = (await p.home.call("project.read", { projectId: scope, view: "missions" }))
		.rows as {
		id: string;
		state: string;
	}[];
	expect(missions).toEqual([
		expect.objectContaining({
			id: JSON.parse(String(outputs.get("dispatch"))).missionId,
			state: "settled",
		}),
	]);
	expect(briefed.notices.filter((n) => n.body.summary === note)).toHaveLength(1);
	const room = await chromeRoom(clean, p.home, front);
	request = `/briefing ${JSON.parse(String(outputs.get("dispatch"))).missionId} 1 ${subject}`;
	await room.send(request);
	const delivered = await until(async () => outputs.get("requested-reply"), 20000);
	expect(JSON.parse(delivered)).toMatchObject({
		deliveryClass: "requested_briefing",
		generation: 1,
	});
	expect(
		(await notices()).notices
			.filter((n) => n.class === "requested_briefing")
			.map((n) => n.body.summary),
	).toEqual([requestedNote]);
};
test.each(["manager", "chief"] as const)(
	"J04 a plain owner message to the %s is citable, dispatches to the Ops host and returns one owner update",
	plainDispatch,
	60000,
);
