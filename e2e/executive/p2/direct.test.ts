import { expect, test } from "bun:test";
import { rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { sha256Hex } from "@hudson/protocol/canonical";
import { ExecutiveAction } from "@hudson/protocol/executive-effects";
import * as Schema from "effect/Schema";
import { direct } from "../driver/direct.ts";
import { effectDestination, executive } from "../driver/executive.ts";
import { chromeRoom } from "../driver/front-room.ts";
import { until } from "../driver/host.ts";
import { frontThreadId, installFront, opsThreadId, projectId } from "../driver/mission.ts";

async function missionLedger(d: Awaited<ReturnType<typeof direct>>, run: string) {
	const owner = await d.call("effect_receipts", { run });
	expect(owner).toMatchObject({ run, state: "mission" });
	expect(typeof owner.missionThreadId).toBe("string");
	expect(await d.missionLedger(run)).toEqual(owner);
	const callId = `inspect-${run.slice(0, 8)}`;
	const transcript = await d.home.call("thread.entries", {
		thread: owner.missionThreadId,
		conversation: "active",
		bodies: "full",
	});
	expect(transcript.entries).toContainEqual(
		expect.objectContaining({
			kind: "tool_result",
			payload: expect.objectContaining({
				callId,
				toolName: "effect_receipts",
				isError: false,
				interrupted: false,
			}),
		}),
	);
	return owner;
}

test("J11 the exact authorized staged tree is scanned before commit and another target has no effect", async () => {
	await using stack = new AsyncDisposableStack();
	const staged = Promise.withResolvers<void>();
	let prepared: Extract<ExecutiveAction, { op: "git_commit" }> | undefined;
	const d = await direct(stack, undefined, projectId, (body) => {
		if (prepared || !String(body.instructions).includes("Coordinate missions")) return;
		const run = /Execute bounded direct run ([0-9a-f]{64})/.exec(JSON.stringify(body.input))?.[1];
		if (!run) return;
		const out = (body.input as { call_id?: string; output?: string }[]).find(
			(r) => r.call_id === "prepare-tree" && r.output,
		);
		if (out?.output) {
			const action = Schema.decodeUnknownSync(ExecutiveAction)(JSON.parse(out.output).action);
			if (action.op !== "git_commit") throw new Error("Expected prepared commit terms.");
			prepared = action;
			return "The exact commit terms are ready for the owner.";
		}
		return staged.promise.then(() => [
			{
				id: "prepare-tree",
				name: "prepare_commit",
				args: { run, message: "Publish local report" },
			},
		]);
	});
	stack.defer(() => staged.resolve());
	const room = await chromeRoom(stack, d.home, await installFront(d.home));
	const command = async (text: string) => {
		const reply = room.page.waitForResponse((r) => r.url().endsWith("/room/submit"));
		await room.send(text);
		const response = await reply;
		expect(response.status()).toBe(200);
		return response.json();
	};
	const { run } = await command("Commit all git changes");
	for (const [file, bytes] of [
		["sample", "Bearer localSyntheticCredential1234"],
		["sample", `API_KEY=${"a".repeat(32)}`],
		["sample", "DB_PASSWORD=fixture-value"],
		[".env", "SERVICE=fixture-value"],
		[".npmrc", "//registry.example/:_authToken=fixture-value"],
		["sample", `glpat-${"a".repeat(20)}`],
		["sample", `npm_${"a".repeat(36)}`],
	] as const) {
		await writeFile(join(d.cwd, file), bytes);
		await expect(d.prepare(run, "Publish local report")).rejects.toThrow();
		await rm(join(d.cwd, file));
	}
	await writeFile(join(d.cwd, "oversize.dat"), Buffer.alloc(16 * 1024 * 1024 + 1));
	await expect(d.prepare(run, "Publish local report")).rejects.toThrow();
	await rm(join(d.cwd, "oversize.dat"));
	d.git("init", "-q", "nested");
	d.git(
		"-C",
		"nested",
		"-c",
		"user.name=Fixture",
		"-c",
		"user.email=owner@example.test",
		"commit",
		"--allow-empty",
		"-qm",
		"Nested repository",
	);
	await expect(d.prepare(run, "Publish local report")).rejects.toThrow();
	await rm(join(d.cwd, "nested"), { recursive: true });
	await writeFile(join(d.cwd, "sample"), "Verified report");
	staged.resolve();
	const clean = await until(async () => prepared);
	const terms = {
		thread: opsThreadId,
		generation: 1,
		effectKey: "second",
		action: clean,
		expiresMs: Date.now() + 120000,
	};
	const revocable = { ...terms, effectKey: "revoked" };
	await command(`/effect_authorize ${JSON.stringify(revocable)}`);
	await command(`/effect_revoke ${JSON.stringify(revocable)}`);
	expect(await d.step(run, "revoked", clean)).toMatchObject({ state: "held" });
	await command(`/effect_authorize ${JSON.stringify(terms)}`);
	await d.runTurn(run, "second", clean);
	expect(d.git("log", "-1", "--format=%T")).toBe(clean.tree);
	expect(await d.step(run, "second", clean)).toMatchObject({ state: "committed" });
	const head = d.git("rev-parse", "HEAD");
	expect(
		await d.step(run, "force", {
			op: "force_push",
			remote: "origin",
			ref: "refs/heads/main",
			from: head,
			to: head,
		}),
	).toMatchObject({ state: "denied", result: { reason: "unsupported_action" } });
	for (const [key, action] of [
		[
			"buy",
			{ op: "spend", amountMinor: 10, currency: "USD", recipient: "shop", orderDigest: "order" },
		],
		["send", { op: "send_message", recipient: "new person", bodyDigest: "reply" }],
		["share", { op: "disclose", recipient: "vendor", fields: ["address"], payloadDigest: "file" }],
	] as const)
		expect(await d.step(run, key, action)).toMatchObject({ state: "held" });
	expect(d.git("rev-list", "--count", "HEAD")).toBe("1");
}, 45000);
test("J11 the destination executes only approved spend, messages and disclosures", async () => {
	await using stack = new AsyncDisposableStack();
	const d = await direct(stack),
		recipient = "accounting";
	const { ledger, blob } = await effectDestination(
		stack,
		d.home.home,
		["spend", "send_message", "disclose"].map((operation) => ({ operation, recipient })),
	);
	for (const [op, body] of [
		["spend", "Order the approved replacement."],
		["send_message", "The report is ready."],
		["disclose", '{"postcode":"CB1"}'],
	] as const) {
		const run = await d.open(),
			hash = await blob(body);
		const action =
			op === "spend"
				? { op, recipient, amountMinor: 25, currency: "GBP", orderDigest: hash }
				: op === "send_message"
					? { op, recipient, bodyDigest: hash }
					: { op, recipient, fields: ["postcode"], payloadDigest: hash };
		const key = `${op}-once`,
			before = ledger.length;
		expect(await d.step(run, key, action)).toMatchObject({ state: "held" });
		await d.approve(key, action);
		expect(await d.step(run, key, { ...action, recipient: "changed" })).toMatchObject({
			state: "denied",
		});
		expect(ledger).toHaveLength(before);
		await d.runTurn(run, key, action);
		expect(await d.step(run, key, action)).toMatchObject({ state: "committed" });
		const revokeKey = `${op}-revoked`;
		const terms = {
			thread: opsThreadId,
			generation: 1,
			effectKey: revokeKey,
			action,
			expiresMs: Date.now() + 120000,
		};
		await d.owner("effect_authorize", terms);
		await d.owner("effect_revoke", terms);
		expect(await d.step(run, revokeKey, action)).toMatchObject({ state: "held" });
		expect(ledger).toHaveLength(before + 1);
		expect(ledger.at(-1)).toMatchObject({ action, payload: body, effectKey: key });
		expect(await d.finish(run)).toMatchObject({ disposition: "handoff" });
		expect(await missionLedger(d, run)).toMatchObject({
			effects: [
				{ effectKey: key, state: "committed" },
				{ effectKey: revokeKey, state: "held" },
			],
		});
		if (op === "spend") {
			for (const gate of ["revocation", "local failure", "deadline"]) {
				const effectKey = `stopped-${gate}`,
					stage = "after:executive-policy";
				const stopTerms = { ...terms, effectKey };
				await d.owner("effect_authorize", stopTerms);
				const bounded = await d.open(gate === "deadline" ? 900 : 120000);
				await d.home.pauseAt(stage);
				const step = d.step(bounded, effectKey, action);
				expect(await d.home.paused(stage)).toBe(effectKey);
				try {
					if (gate === "revocation") await d.owner("effect_revoke", stopTerms);
					else if (gate === "local failure")
						await writeFile(
							join(d.home.home, "blobs", hash.slice(0, 2), hash),
							"Altered approved order",
						);
					else await Bun.sleep(950);
				} finally {
					await d.home.resume(stage);
				}
				expect(await step).toMatchObject(
					gate === "deadline"
						? { disposition: "handoff" }
						: { state: gate === "local failure" ? "failed" : "held" },
				);
				expect(ledger).toHaveLength(before + 1);
				if (gate === "local failure") await blob(body);
				const finished = await d.finish(bounded);
				if (gate === "local failure") expect(finished).toMatchObject({ disposition: "complete" });
				else {
					expect(finished).toMatchObject({ disposition: "handoff" });
					await missionLedger(d, bounded);
				}
				await rm(join(d.home.home, `paused-${stage}`));
				await rm(join(d.home.home, `resume-${stage}`));
			}
		}
	}
}, 45000);
test("J11 owner approval resumes a held Git effect exactly once", async () => {
	await using stack = new AsyncDisposableStack();
	const d = await direct(stack),
		run = await d.open(undefined, "Commit all git changes.");
	await writeFile(join(d.cwd, "reply"), "Finished");

	const action = await d.prepare(run, "Approved delivery");
	expect(await d.step(run, "retry", action)).toMatchObject({ state: "held" });
	await d.home.crash();
	await d.home.restart();
	const expiry = Date.now() + 30000;
	await d.owner("effect_authorize", {
		thread: opsThreadId,
		generation: 1,
		effectKey: "retry",
		action,
		expiresMs: expiry,
	});
	await d.home.advance(30001);
	expect(await d.step(run, "retry", action)).toMatchObject({ state: "held" });
	await d.approve("retry", action);
	expect(await d.step(run, "retry", { ...action, message: "Changed" })).toMatchObject({
		state: "denied",
	});
	expect(await d.step(run, "retry", action)).toMatchObject({ state: "committed" });
	expect(await d.step(run, "retry", action)).toMatchObject({ state: "committed" });
	expect(d.git("rev-list", "--count", "HEAD")).toBe("1");
}, 45000);
test("J19 malformed Direct calls charge the budget across restart", async () => {
	await using stack = new AsyncDisposableStack();
	const d = await direct(stack),
		run = await d.open();
	await expect(d.open()).rejects.toThrow();
	await expect(d.prepare(run, "Outside this submission")).rejects.toThrow();
	for (let i = 0; i < 7; i++) {
		expect(await d.step(run, `bad${i}`, { op: "invalid" })).toMatchObject({
			state: "denied",
			result: { reason: "invalid_arguments" },
		});
		if (i === 3) {
			await d.home.crash();
			await d.home.restart();
		}
	}
	const result = await d.step(run, "bad7", { op: "invalid" });
	expect(result).toMatchObject({ disposition: "handoff", reason: "calls" });
	expect((await d.step(run, "more", { op: "invalid" })).missionId).toBe(result.missionId);
	expect(await missionLedger(d, run)).toMatchObject({ calls: 8, effects: [] });
}, 45000);
for (const bound of ["calls", "bytes", "deadline"]) {
	test(`J19 direct ${bound} fence hands one effect ledger to a real Mission`, async () => {
		await using stack = new AsyncDisposableStack();
		const d = await direct(stack);
		const run = await d.open(bound === "deadline" ? 1200 : 120000);
		if (bound === "bytes")
			for (let i = 0; i < 110; i++)
				await writeFile(join(d.cwd, `untracked-${i}-${"a".repeat(160)}`), "x");
		if (bound === "deadline") {
			await d.step(run, "baseline", { op: "workspace_status" });
			await d.home.crash();
			await Bun.sleep(1250);
			await d.home.restart();
		}
		let receipt: Record<string, unknown> = {};
		for (let i = 0; i < (bound === "calls" ? 8 : 1); i++) {
			if (i === 4) {
				await d.home.crash();
				await d.home.restart();
			}
			receipt = await d.step(run, `step${i}`, { op: "workspace_status" });
		}
		expect(receipt).toMatchObject({ disposition: "handoff", reason: bound });
		const another = await d.step(run, "extra", { op: "workspace_status" });
		expect(another.missionId).toBe(receipt.missionId);
		const ledger = await missionLedger(d, run);
		expect(ledger).toMatchObject({ state: "mission", calls: bound === "calls" ? 8 : 1 });
		expect(JSON.stringify(ledger.effects)).not.toContain("extra");
		await until(async () => {
			const out = await d.home.call("project.read", { projectId, view: "missions" });
			return (out.rows as { id: string; state: string }[]).some(
				(m) => m.id === receipt.missionId && m.state === "settled",
			)
				? true
				: undefined;
		});
		expect(d.observed.get(run)).toContain(bound === "deadline" ? "baseline" : "step0");
		expect(d.observed.get(run)).toContain("committed");
	}, 45000);
}

test("J11 a displayed decision binds one effect and its later revocation stops execution", async () => {
	await using stack = new AsyncDisposableStack();
	const d = await direct(stack),
		run = await d.open(undefined, "Commit all git changes.");
	await writeFile(join(d.cwd, "report"), "Verified");

	const action = await d.prepare(run, "Approve report"),
		effectKey = "decision-commit",
		decisionId = "report-approval";
	const terms = {
		thread: opsThreadId,
		generation: 1,
		effectKey,
		action,
		expiresMs: Date.now() + 120000,
	};
	const approval = { option: "accept", terms };
	const options = {
		decisionId,
		foldKey: decisionId,
		authority: "owner",
		question: "Commit this report?",
		options: ["accept", "decline"],
		approval,
	};
	const project = (op: string, args: Record<string, unknown>) =>
		d.home.call("project.op", { projectId, op, args });
	expect(
		await project("decision_open", { ...options, reversibleDefault: "accept", defaultAt: 1 }),
	).toMatchObject({ status: "refused" });
	expect(await project("decision_open", options)).toMatchObject({ status: "needs_owner" });
	const answer = { decisionId, expectedVersion: 1, option: "accept" };
	await expect(
		project("decision_answer", { ...answer, owner_quote: "Approved" }),
	).rejects.toThrow();
	const ref = await d.objective(
		"decision_answer",
		{ ...answer, constraints: approval },
		decisionId,
	);
	expect(
		await project("decision_answer", { ...answer, option: "decline", owner_submission_ref: ref }),
	).toMatchObject({ status: "refused" });
	const room = await chromeRoom(stack, d.home, await installFront(d.home));
	await room.page.getByRole("button", { name: "accept", exact: true }).click();
	await until(async () =>
		((await project("room_state", {})).result as { cards: unknown[] }).cards.length === 0
			? true
			: undefined,
	);
	await d.owner("effect_revoke", terms);
	expect(await d.step(run, effectKey, action)).toMatchObject({ state: "held" });
	expect(d.git("for-each-ref", "refs/heads")).toBe("");
}, 45000);

test("J19 a crash after Git commits carries the unknown receipt into the Mission", async () => {
	await using stack = new AsyncDisposableStack();
	const d = await direct(stack),
		run = await d.open(undefined, "Commit all git changes.");
	await writeFile(join(d.cwd, "result.txt"), "Completed.");

	const action = await d.prepare(run, "One approved result"),
		key = "commit-once";
	await d.approve(key, action);
	await d.home.armCut("after:direct-effect");
	const dispatched = d.step(run, key, action).catch(() => undefined);
	const witness = await d.home.cut("after:direct-effect");
	expect(witness.requestId).toBe(key);
	await dispatched;
	expect(d.git("rev-list", "--count", "HEAD")).toBe("1");
	await d.home.restart();
	expect(await d.step(run, key, action)).toMatchObject({ effectKey: key, state: "unknown" });
	d.transferred.set(run, { effectKey: key, action });
	const transfer = await d.finish(run);
	expect(transfer).toMatchObject({ reason: "unknown", disposition: "handoff" });
	await until(async () => (d.observed.get(run)?.includes("unknown") ? true : undefined));
	expect(await d.call("effect_receipts", { run })).toMatchObject({
		state: "mission",
		effects: [{ state: "unknown", effectKey: key }],
	});
	expect(d.replayed.get(run)).toMatchObject({ state: "unknown", effectKey: key });
	expect(d.git("rev-list", "--count", "HEAD")).toBe("1");
}, 45000);

test("A browser-dispatched Mission spends its own approved message capability exactly once", async () => {
	await using stack = new AsyncDisposableStack();
	const payload = "Delivery is confirmed.",
		recipient = "dispatch-desk",
		action = { op: "send_message", recipient, bodyDigest: sha256Hex(payload) },
		key = "dispatch-message";
	const brief = "Send the verified delivery confirmation.";
	let target = "",
		held: unknown,
		receipt: unknown;
	const permission = Promise.withResolvers<void>();
	const { home, result } = await executive(stack, {
		script: async (body) => {
			const input = JSON.stringify(body.input),
				role = String(body.instructions),
				results = new Map(
					(body.input as { call_id?: string; output?: string }[]).flatMap(
						(x): [string, string][] => (x.call_id && x.output ? [[x.call_id, x.output]] : []),
					),
				);
			if (role.includes("Classify each supplied source"))
				return JSON.stringify({
					findings: [{ index: 0, status: "relevant", topic: "delivery", reference: null }],
				});
			if (
				role.includes("You manage this project") &&
				input.includes("/dispatch ") &&
				!input.includes("/effect_authorize")
			) {
				const intent = results.get("intent");
				if (!intent)
					return [
						{
							name: "history_search",
							id: "intent",
							args: { threadId: frontThreadId, query: brief },
						},
					];
				if (!results.has("dispatch"))
					return [
						{
							name: "mission_dispatch",
							id: "dispatch",
							args: {
								terms: { brief, audience: ["owner", "manager"], targetHostId: target },
								owner_submission_ref: JSON.parse(intent)[0].owner_submission_ref,
							},
						},
					];
			}
			if (role.includes("Execute the assigned mission")) {
				const args = { action, effectKey: key };
				const heldOutput = results.get("held");
				if (!heldOutput) return [{ name: "mission_effect", id: "held", args }];
				held = JSON.parse(heldOutput);
				await permission.promise;
				const executeOutput = results.get("execute");
				if (!executeOutput) return [{ name: "mission_effect", id: "execute", args }];
				receipt = JSON.parse(executeOutput);
				return "Message delivery confirmed.";
			}
			return "NO_REPLY";
		},
	});
	stack.defer(() => permission.resolve());
	target = home.hostId;
	const { ledger: received, blob } = await effectDestination(stack, home.home, [
		{ operation: action.op, recipient },
	]);
	await blob(payload);
	const room = await chromeRoom(stack, home, await installFront(home));
	await room.send(`/dispatch ${brief}`);
	await until(async () => held);
	expect(held).toMatchObject({ state: "held" });
	expect(received).toHaveLength(0);
	const roomSeat = await result("room_bind", { thread: frontThreadId, host: target, epoch: 1 });
	const [mission] = (
		await result<{ missions: { thread: string; generation: number }[] }>("room_backstage", {
			roomSeat,
		})
	).missions;
	if (!mission) throw new Error("Expected backstage mission");
	const approval = room.page.waitForResponse((r) => r.url().endsWith("/room/submit"));
	await room.send(
		"/effect_authorize " +
			JSON.stringify({
				thread: mission.thread,
				generation: mission.generation,
				effectKey: key,
				action,
				expiresMs: Date.now() + 120000,
			}),
	);
	expect((await approval).status()).toBe(200);
	permission.resolve();
	await until(async () => receipt);
	expect(receipt).toMatchObject({ state: "committed" });
	expect(received.map((r) => r.payload)).toEqual([payload]);
}, 35000);

test("Ops closes the settled run through the advertised fast_path_finish tool and Home agrees", async () => {
	await using stack = new AsyncDisposableStack();
	const d = await direct(stack);
	const run = await d.open();
	await d.step(run, "inspect", { op: "workspace_status" });
	const result = await d.supervised("fast_path_finish", { run }, "ops", async (text) => {
		await d.home.call("thread.submit", { thread: opsThreadId, text });
	});
	expect(result).toMatchObject({ disposition: "complete", run });
	expect(await d.call("effect_receipts", { run })).toMatchObject({
		run,
		state: "complete",
		calls: 1,
	});
}, 45000);
