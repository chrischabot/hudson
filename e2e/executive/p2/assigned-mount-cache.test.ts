import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { generateKeyPairSync, sign } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { canonicalJson, sha256Hex } from "@hudson/protocol/canonical";
import { homeOps } from "../driver/executive.ts";
import { chromeRoom } from "../driver/front-room.ts";
import { until } from "../driver/host.ts";
import {
	installFront,
	opsThreadId,
	profileId,
	projectId,
	startMissionProject,
} from "../driver/mission.ts";
import { receiptLink } from "../fixtures/receipt-link.ts";
import { startResponses } from "../fixtures/responses.ts";

interface RpTraceEvent {
	readonly event?: string;
	readonly method?: string;
	readonly tool?: string;
	readonly thread?: string;
}

async function readMountEvents(traceDir: string): Promise<readonly RpTraceEvent[]> {
	const raw = await readFile(join(traceDir, "events.jsonl"), "utf8").catch(() => "");
	return raw
		.split("\n")
		.filter(Boolean)
		.map((line) => JSON.parse(line) as RpTraceEvent)
		.filter(
			(event) =>
				event.event === "hudson.rp.request" &&
				event.method === "mission.tool" &&
				event.tool === "principal_mount",
		);
}

test("ASSIGNED_ROLES collapse in-round principal_mount bursts across multi-round tool calls", async () => {
	const traces = await mkdtemp(join(tmpdir(), "hudson-assigned-mount-"));
	const previous = process.env.HUDSON_EXECUTIVE_TRACE_DIR;
	process.env.HUDSON_EXECUTIVE_TRACE_DIR = traces;
	try {
		await using clean = new AsyncDisposableStack();
		let missionRound = 0;
		let staffRound = 0;
		let leafRound = 0;
		let reviewerRound = 0;
		const missionId = "01J9MANT000000000000000601";
		const missionThread = `thr_${missionId}`;

		const mounted = new Map<string, string[][]>();
		const replies = new Map<string, string>();
		const search = (role: string) => ({
			name: "tool_search",
			id: `${role}-discover`,
			args: { query: "", limit: 20 },
		});
		const list = (role: string, path: string) => ({
			name: "list_files",
			id: `${role}-files`,
			args: { path },
		});
		const observe = (role: string, body: Record<string, unknown>) => {
			for (const item of body.input as Array<{ call_id?: string; output?: string }>)
				if (item.call_id && item.output !== undefined) replies.set(item.call_id, item.output);
			const tools = (body.tools as Array<{ name: string }>).map((tool) => tool.name).sort();
			mounted.set(role, [...(mounted.get(role) ?? []), tools]);
		};
		const { endpoint } = startResponses((body) => {
			const role = String(body.instructions);
			const input = JSON.stringify(body.input);
			if (role.includes("Coordinate missions")) return "Recorded.";
			if (role.includes("Execute the assigned mission")) {
				observe("mission", body);
				missionRound += 1;
				if (missionRound === 1) {
					return [
						{
							name: "spawn_agent",
							id: "spawn-staff",
							args: {
								agent_type: "specialist",
								remaining_depth: 1,
								write_paths: ["work"],
								message: "Run multi-round specialist assignment.",
							},
						},
						{
							name: "spawn_agent",
							id: "spawn-reviewer",
							args: {
								agent_type: "reviewer",
								write_paths: ["review"],
								message: "Run multi-round reviewer assignment.",
							},
						},
					];
				}
				if (missionRound === 2) {
					return [{ name: "await", id: "await-workers", args: { mode: "all", timeout_s: 30 } }];
				}
				return "All assigned roles settled cleanly.";
			}
			if (role.includes("specialist on this project")) {
				observe("staff", body);
				staffRound += 1;
				if (staffRound === 1) {
					return [
						search("staff"),
						{
							name: "spawn_agent",
							id: "spawn-leaf",
							args: { write_paths: ["work/leaf"], message: "Run multi-round leaf assignment." },
						},
						{
							name: "apply_patch",
							id: "staff-patch-1",
							args: {
								input:
									"*** Begin Patch\n*** Add File: work/staff.txt\n+alpha-marker\n*** End Patch",
							},
						},
					];
				}
				if (staffRound === 2) {
					return [
						list("staff", "work"),
						{ name: "read", id: "staff-read", args: { path: "work/staff.txt" } },
						{ name: "grep", id: "staff-grep", args: { pattern: "alpha-marker", path: "work" } },
					];
				}
				if (staffRound === 3) {
					return [
						{ name: "read", id: "staff-read-2", args: { path: "work/staff.txt" } },
						{ name: "list_files", id: "staff-list-2", args: { path: "work" } },
					];
				}
				if (staffRound === 4) {
					return [{ name: "await", id: "await-leaf", args: { mode: "all", timeout_s: 30 } }];
				}
				return input.includes("alpha-marker") ? "Specialist finished." : "Missing specialist file.";
			}
			if (
				role.includes("independent reviewer") ||
				input.includes("Run multi-round reviewer assignment.")
			) {
				observe("reviewer", body);
				reviewerRound += 1;
				if (reviewerRound === 1) {
					return [search("reviewer"), { name: "list_files", id: "rev-list-2", args: {} }];
				}
				if (reviewerRound === 2) {
					return [list("reviewer", ".")];
				}
				return "Reviewer finished.";
			}
			if (role.includes("bounded errand")) {
				observe("leaf", body);
				leafRound += 1;
				if (leafRound === 1) {
					return [
						{
							name: "apply_patch",
							id: "leaf-patch",
							args: {
								input:
									"*** Begin Patch\n*** Add File: work/leaf/item.txt\n+leaf-marker\n*** End Patch",
							},
						},
						search("leaf"),
					];
				}
				if (leafRound === 2) {
					return [
						list("leaf", "work/leaf"),
						{ name: "read", id: "leaf-read", args: { path: "work/leaf/item.txt" } },
					];
				}
				return "Leaf finished.";
			}
			return "NO_REPLY";
		});
		clean.defer(() => endpoint.stop(true));

		const project = await startMissionProject(clean, endpoint.url.origin, 1);
		await project.dispatch(
			missionId,
			missionThread,
			"Measure assigned mount cache hit collapsing.",
		);
		await project.briefing("All assigned roles settled cleanly.");
		expect((await project.mission(missionId))?.state).toBe("settled");

		const threads = (await project.home.call("thread.list")).threads as Array<{
			threadId: string;
			container: { member?: string };
		}>;
		const staffThread = threads.find((t) => t.container.member === "staff")?.threadId;
		const leafThread = threads.find((t) => t.container.member === "leaf")?.threadId;
		const reviewerThread = threads.find((t) => t.container.member === "reviewer")?.threadId;
		if (!staffThread || !leafThread || !reviewerThread) {
			throw new Error(`Missing role threads: ${JSON.stringify(threads)}`);
		}

		const events = await readMountEvents(traces);
		const countFor = (thread: string) => events.filter((e) => e.thread === thread).length;

		const common = ["read", "grep", "tool_search", "await", "mission_artifact_publish"];
		for (const role of ["leaf", "staff", "reviewer"]) {
			const page = JSON.parse(replies.get(`${role}-discover`) ?? "{}") as {
				tools: { name: string; parameters: { type: string } }[];
				invoke: string;
			};
			expect(page.invoke, role).toBe("Call a listed tool by its name.");
			expect(page.tools.map((t) => t.name).sort(), role).toEqual(
				[
					"list_files",
					"compare_paths",
					"view_image",
					"report_problem",
					...(role === "staff" ? [] : ["send_input"]),
				].sort(),
			);
			for (const entry of page.tools) expect(entry.parameters.type).toBe("object");
		}
		expect(replies.get("staff-files")).toContain("staff.txt");
		expect(replies.get("leaf-files")).toContain("item.txt");
		expect(replies.get("reviewer-files")).toBeDefined();
		const expected = {
			mission: [
				"work_create",
				"work_assign",
				"work_review_assign",
				"work_close",
				"work_find",
				"work_message",
				"mission_settle",
				"mission_artifact_read",
				"connector_read",
				"connector_prepare",
				"connector_reconcile",
				"spawn_agent",
				"await",
				"send_input",
				"close_agent",
				"effect_receipts",
				"mission_effect",
				"history_search",
				"history_read",
				"report_problem",
			],
			staff: [
				...common,
				"send_input",
				"apply_patch",
				"strategic_candidate",
				"history_search",
				"close_agent",
				"spawn_agent",
			],
			leaf: [...common, "apply_patch"],
			reviewer: [...common, "mission_artifact_read"],
		};
		for (const [role, names] of Object.entries(expected)) {
			const turns = mounted.get(role) ?? [];
			expect(turns.length).toBeGreaterThan(0);
			for (const [round, tools] of turns.entries()) {
				const loaded =
					round === 0 || role === "mission"
						? []
						: [
								"list_files",
								"view_image",
								"compare_paths",
								"report_problem",
								...(role === "staff" ? [] : ["send_input"]),
							];
				expect(tools, role).toEqual([...names, ...loaded].sort());
			}
		}

		expect(missionRound).toBe(3);
		expect(staffRound).toBe(5);
		expect(leafRound).toBe(3);
		expect(reviewerRound).toBe(3);

		const missionMounts = countFor(missionThread);
		const staffMounts = countFor(staffThread);
		const leafMounts = countFor(leafThread);
		const reviewerMounts = countFor(reviewerThread);

		expect(missionMounts).toBeGreaterThanOrEqual(3);
		expect(missionMounts).toBeLessThanOrEqual(11);
		expect(staffMounts).toBeGreaterThanOrEqual(5);
		expect(staffMounts).toBeLessThanOrEqual(20);
		expect(leafMounts).toBeGreaterThanOrEqual(3);
		expect(leafMounts).toBeLessThanOrEqual(10);
		expect(reviewerMounts).toBeGreaterThanOrEqual(3);
		expect(reviewerMounts).toBeLessThanOrEqual(10);
	} finally {
		if (previous === undefined) delete process.env.HUDSON_EXECUTIVE_TRACE_DIR;
		else process.env.HUDSON_EXECUTIVE_TRACE_DIR = previous;
		await rm(traces, { recursive: true, force: true });
	}
}, 90000);

test("mid-turn spend hold invalidates assigned mount cache and resumes when cleared", async () => {
	await using clean = new AsyncDisposableStack();
	const streamOpened = Promise.withResolvers<void>();
	const streamResume = Promise.withResolvers<void>();
	clean.defer(() => streamResume.resolve());

	let missionRound = 0;
	let staffRounds = 0;
	const brief = "Hold and resume assigned worker cleanly";
	const missionId = "01J9MANT000000000000000602";
	const missionThread = `thr_${missionId}`;

	const { endpoint } = startResponses(async (body) => {
		const role = String(body.instructions);
		const input = JSON.stringify(body.input);
		if (role.includes("Coordinate missions")) return "Recorded.";
		if (role.includes("Execute the assigned mission")) {
			missionRound += 1;
			if (missionRound === 1) {
				return [
					{
						name: "spawn_agent",
						id: "spawn-held-staff",
						args: {
							agent_type: "specialist",
							write_paths: ["held"],
							message: "Execute work across a mid-turn spend hold.",
						},
					},
				];
			}
			if (input.includes("Worker resumed after hold.")) {
				return "Mission settled after hold recovery.";
			}
			return [
				{
					name: "await",
					id: `wait-held-staff-${missionRound}`,
					args: { mode: "all", timeout_s: 86400 },
				},
			];
		}
		if (role.includes("specialist on this project")) {
			staffRounds += 1;
			if (staffRounds === 1) {
				return [{ name: "list_files", id: "staff-pre-hold", args: {} }];
			}
			if (staffRounds === 2) {
				streamOpened.resolve();
				await streamResume.promise;
				return [
					{
						name: "apply_patch",
						id: "staff-mid-hold-patch",
						args: {
							input: "*** Begin Patch\n*** Add File: held/check.txt\n+held-ok\n*** End Patch",
						},
					},
				];
			}
			return "Worker resumed after hold.";
		}
		return "NO_REPLY";
	});
	clean.defer(() => endpoint.stop(true));

	const project = await startMissionProject(
		clean,
		endpoint.url.origin,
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
	const front = await installFront(project.home);
	await project.dispatch(missionId, missionThread, brief);

	await streamOpened.promise;
	await until(async () =>
		(await project.mission(missionId))?.state === "waiting" ? true : undefined,
	);

	const keys = generateKeyPairSync("ed25519");
	const op = async (opName: string, args: Record<string, unknown> = {}) =>
		(await project.home.call("project.op", { projectId, op: opName, args })).result as Record<
			string,
			unknown
		>;
	await op("room_source", {
		source: "verification",
		publicKey: keys.publicKey.export({ type: "spki", format: "der" }).toString("base64url"),
	});
	const evidence = sha256Hex("Verification hold triggered mid-turn.");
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
		id: "verify-hold-602",
		source: "verification",
		severity: 4,
		class: "event",
		fingerprint: "verify-hold-602",
		subject: "Live check failed",
		verification: { mission: missionId, generation: 1, evidence },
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
	await project.home.advance(13 * 3600000);
	await op("project_resume");
	await project.home.advance(300001);
	await op("room_signal", packet);
	await project.home.advance(76000);

	streamResume.resolve();

	const threads = (await project.home.call("thread.list")).threads as Array<{
		threadId: string;
		container: { member?: string };
	}>;
	const staffThread = threads.find((t) => t.container.member === "staff")?.threadId;
	if (!staffThread) throw new Error("Expected staff thread");

	await until(async () => {
		const entries = JSON.stringify(
			await project.home.call("thread.entries", {
				thread: staffThread,
				conversation: "active",
				bodies: "full",
				limit: 100,
			}),
		);
		return entries.includes("held/check.txt") ? true : undefined;
	});

	await Bun.sleep(200);
	expect(staffRounds).toBe(2);

	const surface = await chromeRoom(clean, project.home, front);
	const resumeLabel = `Resume “${brief}” with its current assignments`;
	const button = surface.page.getByRole("button", { name: resumeLabel, exact: true }).first();
	await button.waitFor({ timeout: 30000 });
	await button.click();

	await until(async () =>
		((await op("room_state")).cards as unknown[]).length === 0 ? true : undefined,
	);
	await until(async () => (staffRounds === 3 ? true : undefined));
	await project.briefing("Mission settled after hold recovery.");
	expect(staffRounds).toBe(3);
	expect((await project.mission(missionId))?.state).toBe("settled");
}, 90000);

test("mid-turn mission_steer generation fence and mission_cancel abort invalidate cached mount", async () => {
	await using clean = new AsyncDisposableStack();
	const gen1Opened = Promise.withResolvers<void>();
	const gen1Release = Promise.withResolvers<void>();
	const cancelOpened = Promise.withResolvers<void>();
	const cancelRelease = Promise.withResolvers<void>();
	clean.defer(() => gen1Release.resolve());
	clean.defer(() => cancelRelease.resolve());

	let gen1MissionRound = 0;
	let cancelMissionRound = 0;
	let gen1StaffCalls = 0;
	let cancelStaffCalls = 0;
	const mission1 = "01J9MANT000000000000000603";
	const mission2 = "01J9MANT000000000000000604";

	const { endpoint } = startResponses(async (body) => {
		const role = String(body.instructions);
		const input = JSON.stringify(body.input);
		if (role.includes("Coordinate missions")) return "Recorded.";
		if (role.includes("Execute the assigned mission")) {
			if (input.includes("Steered generation two brief")) return "Steered mission settled.";
			if (input.includes("First generation steer target")) {
				gen1MissionRound += 1;
				if (gen1MissionRound === 1) {
					return [
						{
							name: "spawn_agent",
							id: "steer-child",
							args: { agent_type: "specialist", message: "Work on generation one steer target." },
						},
					];
				}
				return [
					{
						name: "await",
						id: `wait-steer-${gen1MissionRound}`,
						args: { mode: "all", timeout_s: 30 },
					},
				];
			}
			if (input.includes("Cancel target mission")) {
				cancelMissionRound += 1;
				if (cancelMissionRound === 1) {
					return [
						{
							name: "spawn_agent",
							id: "cancel-child",
							args: { agent_type: "specialist", message: "Work on cancel target." },
						},
					];
				}
				return [
					{
						name: "await",
						id: `wait-cancel-${cancelMissionRound}`,
						args: { mode: "all", timeout_s: 30 },
					},
				];
			}
			return "Done.";
		}
		if (role.includes("specialist on this project")) {
			if (input.includes("Work on generation one steer target.")) {
				gen1StaffCalls += 1;
				if (gen1StaffCalls === 1) {
					gen1Opened.resolve();
					await gen1Release.promise;
					return [{ name: "list_files", id: "gen1-list", args: {} }];
				}
				return "Gen 1 worker finished late.";
			}
			if (input.includes("Work on cancel target.")) {
				cancelStaffCalls += 1;
				if (cancelStaffCalls === 1) {
					cancelOpened.resolve();
					await cancelRelease.promise;
					return [{ name: "list_files", id: "cancel-list", args: {} }];
				}
				return "Cancelled worker finished late.";
			}
		}
		return "Done.";
	});
	clean.defer(() => endpoint.stop(true));

	const project = await startMissionProject(clean, endpoint.url.origin, 1);
	await project.dispatch(mission1, `thr_${mission1}`, "First generation steer target");
	await gen1Opened.promise;

	const current1 = await until(async () => {
		const m = await project.mission(mission1);
		return m && m.generation === 1 && m.state === "waiting" ? m : undefined;
	});
	const steer = await project.home.call("project.op", {
		projectId,
		op: "mission_steer",
		args: {
			missionId: mission1,
			generation: 1,
			revision: current1.revision,
			brief: "Steered generation two brief",
		},
	});
	expect(steer.result).toMatchObject({ generation: 2 });
	gen1Release.resolve();

	await project.briefing("Steered mission settled.");
	expect(await project.mission(mission1)).toMatchObject({ generation: 2, state: "settled" });
	expect(gen1StaffCalls).toBe(1);

	await project.dispatch(mission2, `thr_${mission2}`, "Cancel target mission");
	await cancelOpened.promise;

	const current2 = await until(async () => {
		const m = await project.mission(mission2);
		return m && m.generation === 1 && m.state === "waiting" ? m : undefined;
	});
	const cancel = await project.home.call("project.op", {
		projectId,
		op: "mission_cancel",
		args: { missionId: mission2, generation: 1, revision: current2.revision },
	});
	expect(cancel.result).toMatchObject({ state: "cancelled" });
	cancelRelease.resolve();

	await Bun.sleep(200);
	expect(await project.mission(mission2)).toMatchObject({ state: "cancelled" });
	expect(cancelStaffCalls).toBe(1);
}, 60000);

test("mid-turn memory_write(forget) invalidates assigned_staff forgetWatermark across rounds", async () => {
	await using clean = new AsyncDisposableStack();
	const streamOpened = Promise.withResolvers<void>();
	const streamResume = Promise.withResolvers<void>();
	clean.defer(() => streamResume.resolve());

	let missionRound = 0;
	let staffRound = 0;
	const missionId = "01J9MANT000000000000000605";
	const secretText = "Confidential Q605 acquisition budget is 99M.";

	const { endpoint } = startResponses(async (body) => {
		const role = String(body.instructions);
		if (role.includes("Coordinate missions")) return "Recorded.";
		if (role.includes("Execute the assigned mission")) {
			missionRound += 1;
			if (missionRound === 1) {
				return [
					{
						name: "spawn_agent",
						id: "spawn-forget-staff",
						args: {
							agent_type: "specialist",
							write_paths: ["notes"],
							message: "Search history after forget.",
						},
					},
				];
			}
			if (missionRound === 2) {
				return [{ name: "await", id: "await-forget-staff", args: { mode: "all", timeout_s: 30 } }];
			}
			return "Forget watermark verified.";
		}
		if (role.includes("specialist on this project")) {
			staffRound += 1;
			if (staffRound === 1) {
				streamOpened.resolve();
				await streamResume.promise;
				return [{ name: "list_files", id: "pre-forget-list", args: {} }];
			}
			if (staffRound === 2) {
				const staffThreadId =
					role.match(/thr_[0-9A-Za-z]+/)?.[0] ??
					JSON.stringify(body.input).match(/thr_[0-9A-Za-z]+/)?.[0] ??
					opsThreadId;
				return [
					{
						name: "history_search",
						id: "search-after-forget",
						args: { threadId: staffThreadId, query: "acquisition budget 99M" },
					},
				];
			}
			return "Staff completed after forget.";
		}
		return "NO_REPLY";
	});
	clean.defer(() => endpoint.stop(true));

	const project = await startMissionProject(clean, endpoint.url.origin, 1);
	const ops = homeOps(project.home);
	const submitted = await ops.submit(opsThreadId, secretText, { historyAudience: ["*"] });
	expect(await ops.save("q605-secret", secretText, [submitted.span])).toMatchObject({
		status: "applied",
	});
	const intent = await ops.forgetIntent("q605-secret");

	await project.dispatch(missionId, `thr_${missionId}`, "Verify forget watermark mid-turn.");
	await streamOpened.promise;
	await until(async () =>
		(await project.mission(missionId))?.state === "waiting" ? true : undefined,
	);

	expect(await ops.forget("q605-secret", 1, intent)).toMatchObject({ status: "applied" });
	streamResume.resolve();

	await project.briefing("Forget watermark verified.");
	expect(staffRound).toBe(3);

	const threads = (await project.home.call("thread.list")).threads as Array<{
		threadId: string;
		container: { member?: string };
	}>;
	const staffThread = threads.find((t) => t.container.member === "staff")?.threadId;
	if (!staffThread) throw new Error("Expected staff thread");

	const staffEntries = (await project.home.call("thread.entries", {
		thread: staffThread,
		conversation: "active",
		bodies: "full",
		limit: 100,
	})) as {
		entries: Array<{
			kind: string;
			payload: {
				kind?: string;
				reason?: string;
				callId?: string;
				result?: { content?: Array<{ text?: string }> };
			};
		}>;
	};
	const searchResult = staffEntries.entries.find(
		(entry) => entry.kind === "tool_result" && entry.payload.callId === "search-after-forget",
	);
	expect(searchResult?.payload.result?.content?.[0]?.text).toBe("[]");
	expect(
		staffEntries.entries.some(
			(entry) =>
				entry.kind === "notice" &&
				entry.payload.kind === "cache_break" &&
				entry.payload.reason === "new_epoch",
		),
	).toBe(true);

	const db = new Database(join(project.home.home, "threads", staffThread, "thread.sqlite"), {
		readonly: true,
	});
	try {
		const row = db
			.query<{ forget_watermark: number }, []>(
				"SELECT forget_watermark FROM thread_prefix_epochs ORDER BY prefix_epoch DESC LIMIT 1",
			)
			.get();
		expect(row?.forget_watermark).toBeGreaterThan(0);
	} finally {
		db.close();
	}
}, 60000);

test("transient DENIED_MOUNT is never cached and concurrent assigned_staff and reviewer stay isolated", async () => {
	await using clean = new AsyncDisposableStack();
	const link = await receiptLink(clean, "principal-mount");
	const staffStarted = Promise.withResolvers<void>();
	const staffRelease = Promise.withResolvers<void>();
	clean.defer(() => staffRelease.resolve());

	let missionRound = 0;
	let staffRound = 0;
	let reviewerRound = 0;
	let workerHost = "";
	let reviewerTools: string[] = [];
	let staffTools: string[] = [];
	let collisionResult = "";
	const missionId = "01J9MANT000000000000000606";

	const { endpoint } = startResponses(async (body) => {
		const role = String(body.instructions);
		const items = body.input as Array<{ call_id?: string; output?: string }>;
		const input = JSON.stringify(items);
		const mounted = ((body.tools as Array<{ name: string }> | undefined) ?? []).map((t) => t.name);
		if (role.includes("Coordinate missions")) return "Recorded.";
		if (role.includes("Execute the assigned mission")) {
			missionRound += 1;
			if (missionRound === 1) {
				return [
					{
						name: "spawn_agent",
						id: "remote-staff",
						args: {
							target_host: workerHost,
							agent_type: "specialist",
							remaining_depth: 1,
							write_paths: ["alpha"],
							message: "Remote staff isolated work.",
						},
					},
					{
						name: "spawn_agent",
						id: "remote-reviewer",
						args: {
							target_host: workerHost,
							agent_type: "reviewer",
							write_paths: ["beta"],
							message: "Remote reviewer isolated work.",
						},
					},
				];
			}
			if (missionRound === 2) {
				return [
					{
						name: "spawn_agent",
						id: "colliding-staff",
						args: {
							target_host: workerHost,
							agent_type: "specialist",
							write_paths: ["alpha/sub"],
							message: "Colliding write path.",
						},
					},
				];
			}
			if (missionRound === 3) {
				collisionResult =
					items.find((entry) => entry.call_id === "colliding-staff" && entry.output)?.output ?? "";
				return [{ name: "await", id: "await-remote", args: { mode: "all", timeout_s: 60 } }];
			}
			return "Remote multi-role isolation verified.";
		}
		if (role.includes("specialist on this project")) {
			staffRound += 1;
			staffTools = mounted;
			if (staffRound === 1) {
				staffStarted.resolve();
				await staffRelease.promise;
				return [
					{
						name: "apply_patch",
						id: "staff-alpha-patch",
						args: {
							input: "*** Begin Patch\n*** Add File: alpha/out.txt\n+isolated\n*** End Patch",
						},
					},
				];
			}
			return "Remote staff finished.";
		}
		if (role.includes("independent reviewer") || input.includes("Remote reviewer isolated work.")) {
			reviewerRound += 1;
			reviewerTools = mounted;
			if (reviewerRound === 1) {
				return [{ name: "list_files", id: "rev-files", args: {} }];
			}
			return "Remote reviewer finished.";
		}
		return "NO_REPLY";
	});
	clean.defer(() => endpoint.stop(true));

	const project = await startMissionProject(clean, endpoint.url.origin, 2, (src, dst, sock) =>
		src === 1 && dst === 0 ? link.route(sock) : sock,
	);
	const remote = project.hosts[1];
	if (!remote) throw new Error("Expected worker host");
	workerHost = remote.hostId;

	await project.dispatch(
		missionId,
		`thr_${missionId}`,
		"Verify non-cached DENIED_MOUNT and multi-role isolation.",
	);
	await staffStarted.promise;

	link.setOffline(true);
	staffRelease.resolve();

	await until(async () => {
		const threads = (await remote.call("thread.list")).threads as Array<{
			threadId: string;
			container: { member?: string };
		}>;
		const staffThread = threads.find((t) => t.container.member === "staff")?.threadId;
		if (!staffThread) return undefined;
		const entries = JSON.stringify(
			await remote.call("thread.entries", {
				thread: staffThread,
				conversation: "active",
				bodies: "full",
				limit: 100,
			}),
		);
		return entries.includes("alpha/out.txt") ? true : undefined;
	});

	await Bun.sleep(200);
	expect(staffRound).toBe(1);

	link.setOffline(false);

	await project.briefing("Remote multi-role isolation verified.");
	expect(staffRound).toBe(2);
	expect(reviewerRound).toBe(2);
	expect(collisionResult).toContain("Home refused");
	expect(staffTools).toContain("apply_patch");
	expect(staffTools).toContain("spawn_agent");
	expect(staffTools).toContain("history_search");
	expect(reviewerTools).toContain("mission_artifact_read");
	expect(reviewerTools).not.toContain("apply_patch");
	expect(reviewerTools).not.toContain("spawn_agent");
	expect(reviewerTools).not.toContain("history_search");
}, 90000);

test("standing seat unloads and refreshes mounted tools across cross-mission dispatches without stale spawn_agent or write_paths", async () => {
	const traces = await mkdtemp(join(tmpdir(), "hudson-standing-mount-"));
	const previous = process.env.HUDSON_EXECUTIVE_TRACE_DIR;
	process.env.HUDSON_EXECUTIVE_TRACE_DIR = traces;
	try {
		await using clean = new AsyncDisposableStack();
		const seat = {
			id: "st_01J9MANT000000000000000617",
			threadId: "thr_01J9MANT000000000000000617",
			hostId: "",
			generation: 1,
			epoch: 1,
		};
		const mission1 = "01J9MANT000000000000000607";
		const mission2 = "01J9MANT000000000000000608";
		let mission1Round = 0;
		let mission2Round = 0;
		let seat1Round = 0;
		let seat2Round = 0;
		let leafRound = 0;
		let m1Tools: string[] = [];
		let m2Tools: string[] = [];
		let staleWriteDenied = false;

		const { endpoint } = startResponses((body) => {
			const role = String(body.instructions);
			const items = body.input as Array<{ call_id?: string; output?: string }>;
			const input = JSON.stringify(items);
			const mounted = ((body.tools as Array<{ name: string }> | undefined) ?? []).map(
				(t) => t.name,
			);
			if (role.includes("Coordinate missions")) return "Recorded.";
			if (role.includes("Execute the assigned mission")) {
				if (input.includes("Cross-mission standing test 2")) {
					mission2Round += 1;
					if (mission2Round === 1) {
						return [
							{
								name: "spawn_agent",
								id: "seat-m2",
								args: {
									standing_seat: seat,
									remaining_depth: 0,
									write_paths: ["seat-b"],
									message: "Cross-mission standing assignment 2.",
								},
							},
						];
					}
					if (mission2Round === 2) {
						return [{ name: "await", id: "await-m2", args: { mode: "all", timeout_s: 30 } }];
					}
					return "Mission 2 standing settled.";
				}
				mission1Round += 1;
				if (mission1Round === 1) {
					return [
						{
							name: "spawn_agent",
							id: "seat-m1",
							args: {
								standing_seat: seat,
								remaining_depth: 1,
								write_paths: ["seat-a"],
								message: "Cross-mission standing assignment 1.",
							},
						},
					];
				}
				if (mission1Round === 2) {
					return [{ name: "await", id: "await-m1", args: { mode: "all", timeout_s: 30 } }];
				}
				return "Mission 1 standing settled.";
			}
			if (role.includes("specialist on this project")) {
				if (input.includes("Cross-mission standing assignment 2.")) {
					seat2Round += 1;
					m2Tools = mounted;
					if (seat2Round === 1) {
						return [
							{
								name: "apply_patch",
								id: "m2-stale-patch",
								args: {
									input: "*** Begin Patch\n*** Add File: seat-a/stale.txt\n+stale\n*** End Patch",
								},
							},
							{
								name: "apply_patch",
								id: "m2-fresh-patch",
								args: {
									input: "*** Begin Patch\n*** Add File: seat-b/out.txt\n+m2-seat-b\n*** End Patch",
								},
							},
						];
					}
					const denied = items.find((item) => item.call_id === "m2-stale-patch" && item.output);
					staleWriteDenied = Boolean(
						denied?.output &&
							/escapes the allowed workspace boundary|denied|outside|write_paths|forbidden|error/i.test(
								denied.output,
							),
					);
					return "Standing 2 finished.";
				}
				seat1Round += 1;
				m1Tools = mounted;
				if (seat1Round === 1) {
					return [
						{
							name: "apply_patch",
							id: "m1-patch",
							args: {
								input: "*** Begin Patch\n*** Add File: seat-a/out.txt\n+m1-seat-a\n*** End Patch",
							},
						},
						{
							name: "spawn_agent",
							id: "m1-leaf",
							args: { write_paths: ["seat-a/leaf"], message: "Mission 1 leaf work." },
						},
					];
				}
				if (seat1Round === 2) {
					return [{ name: "await", id: "await-m1-leaf", args: { mode: "all", timeout_s: 30 } }];
				}
				return "Standing 1 finished.";
			}
			if (role.includes("bounded errand")) {
				leafRound += 1;
				return "Leaf 1 finished.";
			}
			return "NO_REPLY";
		});
		clean.defer(() => endpoint.stop(true));

		const project = await startMissionProject(clean, endpoint.url.origin, 2);
		const target = project.hosts[1];
		if (!target) throw new Error("Expected worker host");
		seat.hostId = target.hostId;

		await target.call("thread.create", {
			threadId: seat.threadId,
			role: "staff",
			staffId: seat.id,
			projectId,
			inferenceProfileId: profileId,
		});
		for (const [op, args] of [
			["staff_propose", { seatId: seat.id, roleId: "accountant", hostId: seat.hostId }],
			["staff_transition", { seatId: seat.id, toState: "onboarding", expectedVersion: 1 }],
			[
				"staff_transition",
				{
					seatId: seat.id,
					toState: "active",
					expectedVersion: 2,
					threadId: seat.threadId,
					hostId: seat.hostId,
				},
			],
		] as const) {
			const receipt = await project.home.call("project.op", { projectId, op, args });
			expect(receipt.status, JSON.stringify(receipt)).toBe("applied");
		}

		await project.dispatch(mission1, `thr_${mission1}`, "Cross-mission standing test 1");
		await project.briefing("Mission 1 standing settled.");
		expect((await project.mission(mission1))?.state).toBe("settled");

		const mountsAfterMission1 = (await readMountEvents(traces)).filter(
			(event) => event.thread === seat.threadId,
		).length;
		expect(mountsAfterMission1).toBeGreaterThanOrEqual(3);
		expect(mountsAfterMission1).toBeLessThanOrEqual(12);

		await project.dispatch(mission2, `thr_${mission2}`, "Cross-mission standing test 2");
		await project.briefing("Mission 2 standing settled.");
		expect((await project.mission(mission2))?.state).toBe("settled");

		const mountsAfterMission2 = (await readMountEvents(traces)).filter(
			(event) => event.thread === seat.threadId,
		).length;
		expect(mountsAfterMission2).toBeGreaterThan(mountsAfterMission1);
		expect(mountsAfterMission2 - mountsAfterMission1).toBeGreaterThanOrEqual(2);
		expect(mountsAfterMission2 - mountsAfterMission1).toBeLessThanOrEqual(10);

		expect(leafRound).toBe(1);
		expect(m1Tools).toContain("spawn_agent");
		expect(m1Tools).toContain("apply_patch");
		expect(m2Tools).toContain("apply_patch");
		expect(m2Tools).not.toContain("spawn_agent");
		expect(staleWriteDenied).toBe(true);

		const seatWorkspace = join(target.home, "threads", seat.threadId, "workspace");
		expect(await readFile(join(seatWorkspace, "seat-a/out.txt"), "utf8")).toContain("m1-seat-a");
		expect(await readFile(join(seatWorkspace, "seat-b/out.txt"), "utf8")).toContain("m2-seat-b");
		expect(
			await readFile(join(seatWorkspace, "seat-a/stale.txt"), "utf8").catch(() => null),
		).toBeNull();
	} finally {
		if (previous === undefined) delete process.env.HUDSON_EXECUTIVE_TRACE_DIR;
		else process.env.HUDSON_EXECUTIVE_TRACE_DIR = previous;
		await rm(traces, { recursive: true, force: true });
	}
}, 90000);

test("GAP-DIR-06: mid-turn staff_transition revocation and executive_principal_revoke invalidate warm principal_mount cache at 0 ms", async () => {
	const traces = await mkdtemp(join(tmpdir(), "hudson-revoke-mount-"));
	const previous = process.env.HUDSON_EXECUTIVE_TRACE_DIR;
	process.env.HUDSON_EXECUTIVE_TRACE_DIR = traces;
	try {
		await using clean = new AsyncDisposableStack();
		const seat = {
			id: "st_01J9MANT000000000000000618",
			threadId: "thr_01J9MANT000000000000000618",
			hostId: "",
			generation: 1,
			epoch: 1,
		};
		const missionId = "01J9MANT000000000000000609";
		const streamOpened = Promise.withResolvers<void>();
		const streamResume = Promise.withResolvers<void>();
		clean.defer(() => streamResume.resolve());

		let missionRound = 0;
		let seatRound = 0;

		const { endpoint } = startResponses(async (body) => {
			const role = String(body.instructions);
			if (role.includes("Coordinate missions")) return "Recorded.";
			if (role.includes("Execute the assigned mission")) {
				missionRound += 1;
				if (missionRound === 1) {
					return [
						{
							name: "spawn_agent",
							id: "spawn-revoke-seat",
							args: {
								standing_seat: seat,
								remaining_depth: 0,
								write_paths: ["seat-revoked"],
								message: "Run standing seat through mid-turn revocation.",
							},
						},
					];
				}
				if (missionRound === 2) {
					return [{ name: "await", id: "await-revoke-seat", args: { mode: "all", timeout_s: 30 } }];
				}
				return "Mission observed seat revocation.";
			}
			if (role.includes("specialist on this project")) {
				seatRound += 1;
				if (seatRound === 1) {
					return [{ name: "list_files", id: "seat-warm-list", args: {} }];
				}
				if (seatRound === 2) {
					streamOpened.resolve();
					await streamResume.promise;
					return [
						{
							name: "apply_patch",
							id: "seat-post-revoke-patch",
							args: {
								input:
									"*** Begin Patch\n*** Add File: seat-revoked/after-revoke.txt\n+should-never-write\n*** End Patch",
							},
						},
					];
				}
				return "Standing seat stopped after revocation.";
			}
			return "NO_REPLY";
		});
		clean.defer(() => endpoint.stop(true));

		const project = await startMissionProject(clean, endpoint.url.origin, 2);
		const target = project.hosts[1];
		if (!target) throw new Error("Expected worker host");
		seat.hostId = target.hostId;

		await target.call("thread.create", {
			threadId: seat.threadId,
			role: "staff",
			staffId: seat.id,
			projectId,
			inferenceProfileId: profileId,
		});
		for (const [op, args] of [
			["staff_propose", { seatId: seat.id, roleId: "accountant", hostId: seat.hostId }],
			["staff_transition", { seatId: seat.id, toState: "onboarding", expectedVersion: 1 }],
			[
				"staff_transition",
				{
					seatId: seat.id,
					toState: "active",
					expectedVersion: 2,
					threadId: seat.threadId,
					hostId: seat.hostId,
				},
			],
		] as const) {
			const receipt = await project.home.call("project.op", { projectId, op, args });
			expect(receipt.status, JSON.stringify(receipt)).toBe("applied");
		}

		await project.dispatch(missionId, `thr_${missionId}`, "Verify 0-ms seat revocation");
		await streamOpened.promise;
		await until(async () => {
			const mounts = (await readMountEvents(traces)).filter((e) => e.thread === seat.threadId);
			return mounts.length >= 2 ? mounts : undefined;
		});

		const mountsBeforeRevoke = (await readMountEvents(traces)).filter(
			(e) => e.thread === seat.threadId,
		).length;

		const paused = await project.home.call("project.op", {
			projectId,
			op: "staff_transition",
			args: { seatId: seat.id, toState: "paused", expectedVersion: 3 },
		});
		expect(paused.status, JSON.stringify(paused)).toBe("applied");

		streamResume.resolve();

		const deniedResult = await until(async () => {
			const entries = (
				(await target.call("thread.entries", {
					thread: seat.threadId,
					conversation: "active",
					bodies: "full",
					limit: 100,
				})) as {
					entries: Array<{
						kind: string;
						payload: {
							callId?: string;
							isError?: boolean;
							result?: { content?: Array<{ text?: string }> };
						};
					}>;
				}
			).entries;
			return entries.find(
				(entry) =>
					entry.kind === "tool_result" && entry.payload.callId === "seat-post-revoke-patch",
			);
		}, 30_000);
		expect(deniedResult.payload.isError).toBe(true);
		expect(JSON.stringify(deniedResult.payload.result)).toMatch(
			/not registered|tool_not_found|denied|forbidden|not mounted|unavailable|revoked/i,
		);

		await until(async () => {
			const events = (await readMountEvents(traces)).filter((e) => e.thread === seat.threadId);
			return events.length > mountsBeforeRevoke ? events : undefined;
		});

		const mountsAfterRevoke = (await readMountEvents(traces)).filter(
			(e) => e.thread === seat.threadId,
		).length;
		expect(mountsAfterRevoke).toBeGreaterThan(mountsBeforeRevoke);
		expect(seatRound).toBe(2);

		const seatWorkspace = join(target.home, "threads", seat.threadId, "workspace");
		expect(
			await readFile(join(seatWorkspace, "seat-revoked/after-revoke.txt"), "utf8").catch(
				() => null,
			),
		).toBeNull();

		const retiring = await project.home.call("project.op", {
			projectId,
			op: "staff_transition",
			args: { seatId: seat.id, toState: "retiring", expectedVersion: 4 },
		});
		expect(retiring.status, JSON.stringify(retiring)).toBe("applied");

		const retired = await project.home.call("project.op", {
			projectId,
			op: "staff_transition",
			args: { seatId: seat.id, toState: "retired", expectedVersion: 5 },
		});
		expect(retired.status, JSON.stringify(retired)).toBe("applied");

		const managerThreadId = "thr_01J9MANT000000000000000619";
		await project.home.call("thread.create", {
			threadId: managerThreadId,
			projectId,
			kind: "project",
			role: "project-manager",
		});
		const granted = (await project.home.call("project.op", {
			projectId,
			op: "executive_principal_set",
			args: {
				role: "manager",
				threadId: managerThreadId,
				audience: ["owner", "manager"],
				placement: { hostId: project.home.hostId, epoch: 1 },
			},
		})) as { status: string; result: { grantToken: string; generation: number } };
		expect(granted.status, JSON.stringify(granted)).toBe("applied");
		const grantToken = granted.result.grantToken;

		const beforeRevokeRead = await project.home.call("project.op", {
			projectId,
			op: "project_snapshot",
			grantToken,
			args: {},
		});
		expect(beforeRevokeRead.status).toBe("applied");

		const revoked = await project.home.call("project.op", {
			projectId,
			op: "executive_principal_revoke",
			args: { seatId: `manager:${projectId}`, generation: granted.result.generation },
		});
		expect(revoked.status).toBe("applied");

		await expect(
			project.home.call("project.op", {
				projectId,
				op: "project_snapshot",
				grantToken,
				args: {},
			}),
		).rejects.toThrow();
	} finally {
		if (previous === undefined) delete process.env.HUDSON_EXECUTIVE_TRACE_DIR;
		else process.env.HUDSON_EXECUTIVE_TRACE_DIR = previous;
		await rm(traces, { recursive: true, force: true });
	}
}, 90000);
