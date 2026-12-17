import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { copyFile, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { executive, homeOps, type Span } from "../driver/executive.ts";
import { chromeRoom } from "../driver/front-room.ts";
import { until } from "../driver/host.ts";
import { installFront, opsThreadId, profileId, projectCli, projectId } from "../driver/mission.ts";

for (const scope of [projectId, `acct_${"a".repeat(26)}`])
	test("J25 verified Dream sources and overlapping forget fences in " +
		scope.slice(0, 4), async () => {
		await using stack = new AsyncDisposableStack();
		const { op, submit, search, grant, save, forget } = await executive(stack, { scope });
		const dream = await grant({
			role: "dream",
			audience: ["project-team"],
			threadId: "thr_01J9MANT000000000000000034",
		});
		const notes = {
			action: "working_notes",
			bindingId: "owner-recovery-notes",
			content: "Check the backup.",
			source_spans: [],
		};
		expect(await op("memory_write", notes, dream)).toMatchObject({
			status: "refused",
			code: "wrong_seat",
		});
		expect(await op("memory_write", notes)).toMatchObject({ status: "applied" });
		const shared = { historyAudience: ["*"] };
		const first = await submit(opsThreadId, "The signed report lists two backup failures.", shared);
		const second = await submit(opsThreadId, "The repair is scheduled for Friday.", shared);
		await submit(opsThreadId, "Private marker Alpha.");
		expect(await search(opsThreadId, "Private marker", dream)).toEqual([]);
		expect((await search(opsThreadId, "backup", dream)).map((hit) => hit.span)).toEqual([
			first.span,
		]);
		const text = "Repair both backups on Friday.";
		expect(await save("backup", text, [first.span, second.span], dream)).toMatchObject({
			status: "applied",
			result: { revision: 1 },
		});
		expect(
			await op(
				"memory_write",
				{
					action: "edit",
					entryId: "backup",
					expectedRevision: 0,
					text,
					source_spans: [second.span],
				},
				dream,
			),
		).toMatchObject({ status: "refused", code: "stale_revision" });
		expect(await op("memory_read", { query: "Friday" }, dream)).toMatchObject({
			result: { hits: [{ entryId: "backup", revision: 1, text }] },
		});
		await save("lifecycle", text, [second.span], dream);
		let revision = 1;
		for (const [action, body] of [
			["edit", "Updated repair plan."],
			["append", "A second finding."],
			["pin"],
			["retire"],
			["restore"],
		] as const)
			expect(
				await op(
					"memory_write",
					{
						entryId: "lifecycle",
						action,
						expectedRevision: revision,
						source_spans: [second.span],
						...(body ? { text: body } : {}),
					},
					dream,
				),
			).toMatchObject({ status: "applied", result: { revision: ++revision } });
		expect(await op("memory_read", { entryId: "lifecycle", revision: 1 }, dream)).toMatchObject({
			result: { hits: [{ revision: 1, text }] },
		});
		await expect(
			op(
				"memory_write",
				{ action: "forget", entryId: "lifecycle", expectedRevision: revision, source_spans: [] },
				dream,
			),
		).rejects.toThrow();
		await save("derived", "Equivalent finding about Friday.", [second.span], dream);
		expect(await forget("backup")).toMatchObject({ status: "applied" });
		expect(await search(opsThreadId, "backup failures", dream)).toEqual([]);
		expect(await search(opsThreadId, "scheduled for Friday", dream)).toEqual([]);
		expect(await op("memory_read", { query: "Friday" }, dream)).toMatchObject({
			result: { hits: [] },
		});
		await expect(
			save("paraphrase", "Backups need attention.", [{ ...first.span, start: 1 }], dream),
		).rejects.toThrow();
	}, 45000);

test("J25 moving and restoring an Account Home rejects grants issued before each change", async () => {
	await using stack = new AsyncDisposableStack();
	const account = `acct_${"c".repeat(26)}`;
	const { home, hosts, submit, grant, save } = await executive(stack, { scope: account, hosts: 2 });
	const dest = hosts[1];
	if (!dest) throw new Error("Expected destination host");
	const seat = { role: "dream", threadId: "thr_01J9MANT000000000000000079", audience: ["team"] };
	const old = await grant(seat);
	const hit = await submit(opsThreadId, "The account report is ready", {
		historyAudience: ["team"],
	});
	expect(await save("report", "Report ready", [hit.span], old)).toMatchObject({
		status: "applied",
	});
	expect(await projectCli(home, "move", account, dest.hostId, "1")).toMatchObject({
		homeEpoch: 2,
	});
	const moved = homeOps(dest, account);
	const read = (token: string) => moved.op("memory_read", { entryId: "report" }, token);
	await expect(read(old)).rejects.toThrow();
	const report = { result: { hits: [{ entryId: "report", text: "Report ready" }] } };
	const beforeRestore = await moved.grant(seat);
	expect(await read(beforeRestore)).toMatchObject(report);
	const backup = await projectCli(dest, "backup", account);
	expect(await projectCli(dest, "restore", account, backup.backupId)).toBeDefined();
	await expect(read(beforeRestore)).rejects.toThrow();
	expect(await read(await moved.grant(seat))).toMatchObject(report);
}, 45000);

test("J25 a remote origin attests a permitted source and a disconnected origin cannot serve a stale proposal", async () => {
	await using stack = new AsyncDisposableStack();
	const { hosts, op, find, grant, save, forget } = await executive(stack, { hosts: 2 });
	const origin = hosts[1];
	if (!origin) throw new Error("Expected origin host");
	const thread = "thr_01J9MANT000000000000000073";
	await origin.call("thread.create", {
		threadId: thread,
		role: "project-manager",
		kind: "project",
		projectId,
		inferenceProfileId: profileId,
	});
	await grant({
		role: "manager",
		threadId: thread,
		audience: ["manager"],
		placement: { hostId: origin.hostId, epoch: 1 },
	});
	const dream = await grant({
		role: "dream",
		threadId: "thr_01J9MANT000000000000000074",
		audience: ["team"],
	});
	await origin.call("thread.submit", {
		thread,
		text: "Received the blue delivery.",
		data: { historyAudience: ["team"] },
	});
	const hit = await find(thread, "blue", dream);
	const originOps = homeOps(origin);
	await until(async () =>
		(await originOps.transcript(thread)).includes('"kind":"assistant"') ? true : undefined,
	);
	await origin.crash();
	await expect(save("delivery", "Delivery confirmed.", [hit.span], dream)).rejects.toThrow();
	await origin.restart();
	expect((await find(thread, "blue", dream)).span).toEqual(hit.span);
	expect(await save("delivery", "Delivery confirmed.", [hit.span], dream)).toMatchObject({
		status: "applied",
		result: { revision: 1 },
	});
	await origin.crash();
	expect(await forget("delivery")).toMatchObject({ result: { disposition: "forgotten" } });
	await origin.pauseAt("after:source-forget");
	await origin.restart();
	expect(await origin.paused("after:source-forget")).toMatch(/^[0-9a-f]{64}$/u);
	await origin.crash();
	await origin.restart();
	expect(
		await until(() =>
			op("history_search", { threadId: thread, query: "blue" }, dream).catch(() => undefined),
		),
	).toMatchObject({ result: { hits: [] } });
	await expect(save("delivery-again", "Delivery confirmed.", [hit.span], dream)).rejects.toThrow();
}, 45000);

test("J25 Chief-private account history cannot be published to a project", async () => {
	await using stack = new AsyncDisposableStack();
	const { home, op, grant, save } = await executive(stack);
	const account = `acct_${"b".repeat(26)}`,
		chief = "thr_01J9MANT000000000000000081";
	await home.call("mission.network.configure", {
		projectId: account,
		profileId,
		homeHostId: home.hostId,
		ops: { threadId: "thr_01J9MANT000000000000000080", hostId: home.hostId, epoch: 1 },
		peers: [],
	});
	const personal = homeOps(home, account);
	await personal.op("account_init", { chiefThreadId: chief, ownerName: "Owner", timezone: "UTC" });
	const chiefToken = await personal.grant({
		role: "chief",
		threadId: chief,
		audience: ["chief", "owner"],
		placement: { hostId: home.hostId, epoch: 1 },
	});
	await home.call("thread.submit", {
		thread: chief,
		text: "Private home itinerary.",
		data: { historyAudience: ["*"] },
	});
	const hit = await personal.find(chief, "itinerary", chiefToken);
	const token = await grant({
		role: "dream",
		threadId: "thr_01J9MANT000000000000000083",
		audience: ["chief", "team"],
	});
	expect(await op("history_search", { threadId: chief, query: "itinerary" }, token)).toMatchObject({
		result: { hits: [] },
	});
	for (const origin of [hit.span, { ...hit.span, sourceHome: projectId }])
		await expect(save("leak", "Private home itinerary.", [origin], token)).rejects.toThrow();
	expect(await op("memory_read", { query: "itinerary" })).toMatchObject({ result: { hits: [] } });
}, 45000);

for (const boundary of ["during streaming", "before publication", "before partial publication"])
	test("J25 a forget " +
		boundary +
		" discards derived output and preserves independent earlier history", async () => {
		await using stack = new AsyncDisposableStack();
		const prior = "Retain the blue calendar.",
			secret = "The ephemeral marker is lavender.",
			trigger = "Prepare the delayed report.",
			final = "Resume with the surviving history.",
			partial = boundary === "before partial publication",
			derived = "WITHHELD-DERIVATION".repeat(partial ? 96 : 1),
			stage = partial ? "before:assistant-partial" : "before:assistant-publication";
		const opened = Promise.withResolvers<void>(),
			resume = Promise.withResolvers<void>();
		let held = false,
			nextInput: string | undefined;
		const { home, submit, save, forget, forgetIntent, transcript } = await executive(stack, {
			script: (body) => {
				const input = JSON.stringify(body.input);
				if (input.includes(final)) {
					nextInput = input;
					return "History checked.";
				}
				if (held || !input.includes(trigger)) return "Recorded.";
				held = true;
				return new Response(
					new ReadableStream({
						async start(c) {
							const send = (event: Record<string, unknown>) =>
								c.enqueue(
									new TextEncoder().encode(
										`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`,
									),
								);
							const response = { id: "resp_hold", model: "gpt-5.2-codex" };
							send({ type: "response.created", response });
							send({ type: "response.output_text.delta", output_index: 0, delta: "Preparing. " });
							opened.resolve();
							await resume.promise;
							send({ type: "response.output_text.delta", output_index: 0, delta: derived });
							send({
								type: "response.completed",
								response: {
									...response,
									output: [{ type: "message", content: [{ type: "output_text", text: derived }] }],
									usage: { input_tokens: 10, output_tokens: 4 },
								},
							});
							c.close();
						},
					}),
					{ headers: { "content-type": "text/event-stream" } },
				);
			},
		});
		await submit(opsThreadId, prior);
		const original = await submit(opsThreadId, secret);
		expect(await save("stream-fact", secret, [original.span])).toMatchObject({ status: "applied" });
		const intent = await forgetIntent("stream-fact");
		await home.call("thread.submit", { thread: opsThreadId, text: trigger, data: {} });
		try {
			await opened.promise;
			if (boundary !== "during streaming") {
				await home.pauseAt(stage);
				resume.resolve();
				expect(await home.paused(stage)).toBe(opsThreadId);
			}
			expect(await forget("stream-fact", 1, intent)).toMatchObject({ status: "applied" });
		} finally {
			resume.resolve();
			if (boundary !== "during streaming") await home.resume(stage);
		}
		await until(async () =>
			(await transcript(opsThreadId)).includes("source_authority_changed") ? true : undefined,
		);
		await home.call("thread.submit", { thread: opsThreadId, text: final, data: {} });
		await until(async () => nextInput);
		expect(nextInput).toContain(prior);
		expect(nextInput).not.toContain(secret);
		expect(nextInput).not.toContain(derived);
		expect(await transcript(opsThreadId)).not.toContain(derived);
		if (!partial) return;
		const journal = new Database(join(home.home, "threads", opsThreadId, "thread.sqlite"), {
			readonly: true,
		});
		try {
			expect(
				journal
					.query("SELECT 1 FROM thread_doc_revisions WHERE instr(payload_json,?)>0")
					.get(derived),
			).toBeNull();
		} finally {
			journal.close();
		}
	}, 30000);

test("J25 a supervised Dream binds its own conversation and retires prior read sets on a fresh prompt", async () => {
	await using stack = new AsyncDisposableStack();
	const thread = "thr_01J9MANT000000000000000064",
		privateText = "Restricted purchase price Q64.",
		freshText = "Save the independent forecast.";
	const sent = new Set<string>();
	const requests: string[] = [];
	let citation: Span | undefined, old: Span | undefined;
	const restrictedProof = Promise.withResolvers<Span>();
	const write = (id: string, text: string, source_spans: unknown[] = [citation]) => ({
		action: "save",
		entryId: id,
		expectedRevision: 0,
		category: "knowledge",
		subject: id,
		text,
		source_spans,
	});
	const { home, op, result, submit, grant, save, forget, transcript } = await executive(stack, {
		script: async (body) => {
			if (!(body.tools as { name: string }[] | undefined)?.some((t) => t.name === "memory_write"))
				return "Received.";
			const input = JSON.stringify(body.input);
			requests.push(input);
			const id = input.includes(freshText)
				? "independent"
				: input.includes(privateText)
					? "restricted"
					: undefined;
			if (!id) return "The proposal was processed.";
			if (sent.has(id))
				return id === "independent"
					? "The independent proposal was processed."
					: "The proposal was processed.";
			sent.add(id);
			let spans: unknown[];
			if (id === "restricted") {
				const prior = old;
				if (!prior) throw new Error("Expected prior span");
				spans = [{ ...prior, start: 12, end: 16 }, await restrictedProof.promise];
			} else {
				spans = [citation];
			}
			return [
				{
					name: "memory_write",
					id: `save-${id}`,
					args: write(id, id === "restricted" ? privateText : freshText, spans),
				},
			];
		},
	});
	old = (
		await submit(opsThreadId, `Public forecasts for the coming year. ${"x".repeat(100)}`, {
			historyAudience: ["*"],
		})
	).span;
	citation = { ...old, start: 0, end: 12 };
	const token = await grant({ role: "dream", threadId: thread, audience: ["finance"] });
	const read = await result<{ hits: { span: Span }[] }>(
		"history_read",
		{ threadId: opsThreadId, entryId: old.entryId, start: 5, end: 6 },
		token,
	);
	expect(read.hits[0]?.span.start).toBe(5);
	expect(await op("memory_write", write("too-wide", "Prior session."), token)).toMatchObject({
		status: "applied",
	});
	await home.call("thread.create", {
		threadId: thread,
		projectId,
		role: "dream",
		inferenceProfileId: profileId,
	});
	restrictedProof.resolve(
		(await submit(thread, privateText, { historyAudience: ["finance"] })).span,
	);
	const entry = (entryId: string) =>
		until(
			async () =>
				(
					await result<{ hits: { audience: string[]; source_spans: Span[] }[] }>("memory_read", {
						entryId,
					})
				).hits[0],
		);
	expect(await entry("restricted")).toMatchObject({
		audience: ["finance"],
		source_spans: expect.arrayContaining([
			await restrictedProof.promise,
			{ ...old, start: 12, end: 16 },
		]),
	});
	expect(await forget("restricted")).toMatchObject({ status: "applied" });
	expect(await entry("too-wide")).toMatchObject({ source_spans: [{ ...old, start: 0, end: 12 }] });
	expect(
		await save("disjoint", "Separate citation", [{ ...old, start: 16, end: 20 }]),
	).toMatchObject({ status: "applied" });
	citation = (
		await submit(opsThreadId, "The public forecast is final.", { historyAudience: ["*"] })
	).span;
	await submit(thread, freshText, { historyAudience: ["*"] });
	expect(await entry("independent")).toMatchObject({ audience: ["*"] });
	await until(async () =>
		(await transcript(thread)).includes("The independent proposal was processed.")
			? true
			: undefined,
	);
	expect(await op("memory_write", write("fresh-same-grant", freshText), token)).toMatchObject({
		status: "applied",
	});
	expect(await entry("fresh-same-grant")).toMatchObject({ audience: ["*"] });
	expect(requests.findLast((q) => q.includes(freshText))).not.toContain(privateText);
}, 45000);

test("Owner corrects and forgets in Chrome and recovers an older backup on a replacement host", async () => {
	await using clean = new AsyncDisposableStack();
	const { home, hosts, op, submit, save } = await executive(clean, {
		hosts: 2,
		settings: { memoryMirrors: ["MEMORY.md"] },
	});
	const dest = hosts[1];
	if (!dest) throw new Error("Expected destination host");
	const text = "The original delivery day is Friday.";
	const hit = await submit(opsThreadId, text, { historyAudience: ["*"] });
	expect(await save("delivery-day", text, [hit.span])).toMatchObject({ status: "applied" });
	const mirror = join(home.home, "projects", "memory-mirrors", projectId, "MEMORY.md");
	expect(await readFile(mirror, "utf8")).toContain(text);
	const archive = await projectCli(home, "backup", projectId, dest.hostId);
	const copy = join(dest.home, "older.sqlite");
	await copyFile(archive.path, copy);
	const room = await chromeRoom(clean, home, await installFront(home));
	await room.page.goto(new URL(`/p/${projectId}`, room.page.url()).href);
	await room.page.locator('[data-slot="thread-menu-trigger"]').click();
	await room.page.locator('[data-room-action="open-memories"]').click();
	const entry = room.page.locator('[data-memory-id="delivery-day"]');
	await entry.getByText(text, { exact: true }).waitFor({ timeout: 4000 });
	let sawDialog = false;
	room.page.on("dialog", (d) => {
		sawDialog = true;
		void d.dismiss();
	});
	await entry.getByRole("button", { name: "Correct memory" }).click();
	const editInput = entry.getByRole("textbox", { name: "Correct memory" });
	await editInput.waitFor();
	await room.page.keyboard.press("Escape");
	await editInput.waitFor({ state: "detached" });
	await entry.getByRole("button", { name: "Correct memory" }).click();
	await editInput.fill("The delivery day is Monday.");
	await entry.getByRole("button", { name: "Save" }).click();
	await entry.getByText("The delivery day is Monday.", { exact: true }).waitFor();
	expect(await op("memory_read", { entryId: "delivery-day" })).toMatchObject({
		result: { hits: [{ revision: 2, text: "The delivery day is Monday." }] },
	});
	await writeFile(mirror, `${await readFile(mirror, "utf8")}\nOwner annotations\n`);
	await entry.getByRole("button", { name: "Forget permanently" }).click();
	await entry.getByRole("button", { name: "Cancel" }).click();
	await entry.getByRole("button", { name: "Forget permanently" }).click();
	await entry.getByRole("button", { name: "Confirm forget" }).click();
	await entry.waitFor({ state: "detached" });
	expect(sawDialog).toBe(false);
	await room.page
		.getByText(/mirror_redaction_pending/)
		.first()
		.waitFor();
	await home.stop();
	expect(await Bun.file(archive.path).exists()).toBe(false);
	const damaged = `${copy}.damaged`;
	await Bun.write(damaged, "damaged archive");
	await expect(projectCli(dest, "restore", projectId, archive.backupId, damaged)).rejects.toThrow();
	const restored = await projectCli(dest, "restore", projectId, archive.backupId, copy);
	expect(restored.backupId).toBe(archive.backupId);
	expect(
		await readFile(join(dest.home, "projects", "memory-mirrors", projectId, "MEMORY.md"), "utf8"),
	).not.toContain("delivery day");
	expect(await homeOps(dest).op("memory_read", { entryId: "delivery-day" })).toMatchObject({
		status: "applied",
		result: { hits: [] },
	});
}, 60000);
