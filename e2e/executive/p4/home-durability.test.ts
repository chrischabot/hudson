import { expect, test } from "bun:test";
import { canonicalJson, sha256Hex } from "@hudson/protocol/canonical";
import { executive, homeOps } from "../driver/executive.ts";
import { until } from "../driver/host.ts";
import { installFront, opsThreadId, profileId, projectCli, projectId } from "../driver/mission.ts";
import { domainService } from "../fixtures/domain-service.ts";

for (const scope of [projectId, `acct_${"c".repeat(26)}`])
	test(`J25 editorial schedules and scheduled evidence survive Home move and restore for ${scope.slice(0, 4)}`, async () => {
		await using stack = new AsyncDisposableStack();
		const service = domainService(stack);
		const p = await executive(stack, { scope, hosts: 2 });
		const { home, op } = p;
		const dest = p.hosts[1];
		if (!dest) throw new Error("Expected second host");
		const moved = homeOps(dest, scope);
		const owner = scope === projectId ? { projectId: scope } : { accountId: scope };
		const front = await installFront(home, scope);
		const roomSeat = (await op("room_bind", { thread: front, host: home.hostId, epoch: 1 })).result;
		const preview = (
			await op("room_setup_preview", { roomSeat, goal: "Coordinate a bounded release rehearsal." })
		).result;
		expect(preview).toMatchObject({ setup: { state: "preview", card: { spendMinor: 0 } } });
		const thread = "thr_01J9MANT000000000000000085";
		await home.call("thread.create", {
			threadId: thread,
			...owner,
			kind: "direct",
			role: "dream",
			inferenceProfileId: profileId,
		});
		await p.grant({
			role: "dream",
			threadId: thread,
			audience: ["research"],
			placement: { hostId: home.hostId, epoch: 1 },
		});
		const clock = Date.now();
		const schedule = {
			id: "daily-review",
			thread,
			sources: [opsThreadId],
			firstMs: clock,
			intervalMs: 86400000,
			family: "pro",
		};
		expect(await op("investigator_schedule", schedule)).toMatchObject({ status: "applied" });
		const pass = await until(
			async () =>
				(
					await p.result<{ passes: { id: string; state: string }[] }>("investigator_status")
				).passes.find((r) => r.state === "done"),
			25000,
		);
		for (const h of [home, dest])
			await service.configure(h.home, scope, ["inventory", "lectures", "calendar"]);
		const profile = {
			source: "restored-watch",
			ingress: "schedule",
			audience: ["owner"],
			quietThrough: 1,
			digestThrough: 2,
			cadenceMs: 60000,
			digestAnchorMs: clock,
			reason: "Review the discount.",
			options: ["Review", "Ignore"],
			recommendation: "Review",
		};
		const watch = {
			source: profile.source,
			read: { domain: "inventory", limit: 4 },
			firstMs: clock,
			intervalMs: 60000,
			filters: [],
			severity: 4,
			presentation: "comparison",
		};
		const offer = (revision: string, title: string, evidence: string, discount: number) =>
			service.records.set("inventory", [
				{ id: "item", revision, title, evidence, attributes: { discount } },
			]);
		const includes = (ops: typeof op, view: string, text: string) =>
			until(async () =>
				JSON.stringify((await ops(view)).result).includes(text) ? true : undefined,
			);
		offer("v1", "Jacket offer", "inventory/jacket", 40);
		await op("signal_profile", profile);
		await op("domain_watch", watch);
		await includes(op, "signal_ledger", "Jacket offer");
		await Promise.all([home.advance(60001), dest.advance(60001)]);
		await includes(op, "room_state", "inventory/jacket");
		await op("domain_reject", { source: profile.source, item: "item" });
		const lecture = {
			...watch,
			source: "move-lectures",
			read: { domain: "lectures", limit: 4 },
			firstMs: clock + 3600000,
		};
		await op("signal_profile", { ...profile, source: lecture.source });
		const enrolled = await p.result<{ watchDigest: string }>("domain_watch", lecture);
		const authorize = async (ops: typeof p, thread: string, homeEpoch: number) => {
			const terms = {
				source: lecture.source,
				watchDigest: enrolled.watchDigest,
				homeEpoch,
				thread: opsThreadId,
				generation: 1,
				merchant: "Gresham",
				fields: ["email"],
				recipients: ["registrar"],
				body: "One seat",
				terms: "Single fulfillment",
				currency: "GBP",
				limit: 2,
				expiresMs: clock + 86400000,
			};
			const ref = await ops.submit(thread, `Authorize lecture watch epoch ${homeEpoch}`, {
				objective: {
					operation: "lecture_consent",
					target: opsThreadId,
					payloadDigest: sha256Hex(canonicalJson({ scope, terms })),
				},
			});
			expect(
				await ops.op("lecture_consent", { terms, owner_submission_ref: ref.submission }),
			).toMatchObject({ result: { disposition: "enrolled" } });
		};
		await authorize(p, opsThreadId, 1);
		expect(await projectCli(home, "move", scope, dest.hostId, "1")).toMatchObject({ homeEpoch: 2 });
		await p.configure(dest, dest.hostId);
		const backup = await projectCli(dest, "backup", scope);
		service.records.set("lectures", [
			{
				id: "moved-seat",
				title: "Moved Home lecture",
				revision: "1",
				evidence: "lecture/1",
				attributes: { available: true },
			},
		]);
		service.records.set("calendar", []);
		service.offer("lectures", "moved-seat", { merchant: "Gresham", fields: ["email"] });
		await dest.advance(3600001);
		await includes(moved.op, "signal_ledger", "Moved Home lecture");
		expect(service.ledger.size).toBe(0);
		expect(
			service.requests.filter((r) => r.domain === "lectures" && r.op === "prepare"),
		).toHaveLength(0);
		const localThread = "thr_01J9MANT000000000000000086";
		await dest.call("thread.create", {
			threadId: localThread,
			...owner,
			role: "ops",
			inferenceProfileId: profileId,
		});
		await authorize({ ...p, ...moved }, localThread, 2);
		await until(async () => (service.ledger.size === 1 ? true : undefined));
		expect(await projectCli(dest, "restore", scope, backup.backupId)).toMatchObject({
			backupId: backup.backupId,
		});
		expect((await moved.op("room_setup_state", { roomSeat })).result).toEqual(preview);
		expect((await moved.op("investigator_status")).result).toMatchObject({
			passes: [{ id: pass.id, cursor: 1, state: "done" }],
		});
		expect(await moved.op("investigator_schedule", schedule)).toMatchObject({ status: "applied" });
		expect((await moved.op("room_state")).result).toMatchObject({
			notices: [{ body: { records: [{ evidence: "inventory/jacket" }] } }],
		});
		offer("v2", "Rejected offer", "inventory/hidden", 50);
		await dest.advance(60001);
		await until(async () =>
			(await moved.result<{ occurrences: { tier: number }[] }>("signal_ledger")).occurrences.find(
				(r) => r.tier === 1,
			),
		);
		expect(JSON.stringify((await moved.op("room_state")).result)).not.toContain("inventory/hidden");
	}, 60000);
