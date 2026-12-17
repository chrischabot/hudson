import { expect } from "bun:test";
import { sha256Hex } from "@hudson/protocol/canonical";
import type { startHost } from "./host.ts";
import { profileId, projectId } from "./mission.ts";

type Host = Awaited<ReturnType<typeof startHost>>;
export async function reviewedBuild(home: Host, worker: Host) {
	const apply = async (op: "staff_propose" | "staff_transition", args: Record<string, unknown>) => {
		const r = await home.call("project.op", { projectId, op, args });
		expect(r.status, JSON.stringify(r)).toBe("applied");
		return r.result as Record<string, unknown>;
	};
	async function seat(n: string, roleId: string) {
		const id = `st_01J9MANT0000000000000000${n}`,
			threadId = `thr_01J9MANT0000000000000000${n}`;
		await worker.call("thread.create", {
			projectId,
			threadId,
			role: "staff",
			staffId: id,
			inferenceProfileId: profileId,
		});
		await apply("staff_propose", { seatId: id, roleId, hostId: worker.hostId });
		await apply("staff_transition", { seatId: id, toState: "onboarding", expectedVersion: 1 });
		await apply("staff_transition", {
			seatId: id,
			toState: "active",
			expectedVersion: 2,
			threadId,
			hostId: worker.hostId,
		});
		return { id, threadId, generation: 1, epoch: 1, hostId: worker.hostId };
	}
	const author = await seat("73", "backend-engineer"),
		reviewer = await seat("74", "accountant");
	const secondAuthor = await seat("75", "frontend-engineer");
	const builders = [
		{
			seat: author,
			file: "component.txt",
			title: "Compile component backstage",
			workItemId: "component",
		},
		{
			seat: secondAuthor,
			file: "manifest.txt",
			title: "Compile manifest backstage",
			workItemId: "manifest",
		},
	];
	const runs = builders.map(() => Promise.withResolvers<string>());
	const submissions = [0, 1, 2].map(() =>
		Promise.withResolvers<{ evidenceId: string; digest: string }>(),
	);
	const assignments = submissions.map(() => Promise.withResolvers<string>());
	const verdicts: string[] = [];
	const results = submissions.map(() => Promise.withResolvers<void>());
	const release = Promise.withResolvers<void>();
	const call = (name: string, id: string, args: Record<string, unknown>) => ({ name, id, args });
	const outputs = (input: unknown) =>
		new Map(
			(input as { call_id?: string; output?: string }[]).flatMap((e) =>
				e.call_id && e.output ? [[e.call_id, e.output] as const] : [],
			),
		);
	const revisionBuilder = [0, 0, 1] as const;
	const getOutput = (out: Map<string, string>, key: string): string => {
		const value = out.get(key);
		if (value === undefined) throw new Error(`Missing output for ${key}`);
		return value;
	};
	const at = <T>(items: readonly T[], index: number, label: string): T => {
		const item = items[index];
		if (item === undefined) throw new Error(`Missing ${label} at index ${index}`);
		return item;
	};
	return {
		author,
		reviewer,
		verdicts,
		async mission(input: unknown) {
			const out = outputs(input);
			if (
				JSON.stringify(input).includes('"outcomes"') ||
				(JSON.stringify(input).includes("succeeded") && verdicts.length === 3)
			)
				return "compiled-and-reviewed";
			if (!out.has("reviewer"))
				return [
					...builders.map((b, i) =>
						call("spawn_agent", `builder${i}`, {
							target_host: worker.hostId,
							standing_seat: b.seat,
							message: b.title,
							write_paths: [b.file],
						}),
					),
					call("spawn_agent", "reviewer", {
						target_host: worker.hostId,
						standing_seat: reviewer,
						message: "Review component independently",
						write_paths: [],
					}),
				];
			if (!out.has("create1"))
				return builders.map((b, i) =>
					call("work_create", `create${i}`, {
						workItemId: b.workItemId,
						title: b.title,
						brief: `Supply the reviewed ${b.file}`,
					}),
				);
			if (!out.has("assign1"))
				return builders.map((b, i) =>
					call("work_assign", `assign${i}`, {
						workItemId: b.workItemId,
						runId: JSON.parse(getOutput(out, `builder${i}`)).runId,
						seatId: b.seat.id,
						expectedVersion: 1,
					}),
				);
			for (const [i, run] of runs.entries())
				run.resolve(JSON.parse(getOutput(out, `builder${i}`)).runId);
			for (const [r, index] of revisionBuilder.entries()) {
				const evidence = await at(submissions, r, "submission").promise;
				const item = at(builders, index, "builder");
				if (!out.has(`request-review${r}`))
					return [
						call("work_review_assign", `request-review${r}`, {
							workItemId: item.workItemId,
							workRevision: 2,
							...evidence,
							reviewerSeatId: reviewer.id,
						}),
					];
				at(assignments, r, "assignment").resolve(
					JSON.parse(getOutput(out, `request-review${r}`)).assignmentId,
				);
				await at(results, r, "result").promise;
				if (!out.has(`close${r}`))
					return [
						call("work_close", `close${r}`, { workItemId: item.workItemId, expectedVersion: 2 }),
					];
				if (r === 0) {
					expect(out.get("close0")).not.toContain("closedRevision");
					release.resolve();
				} else expect(JSON.parse(getOutput(out, `close${r}`))).toMatchObject({ closedRevision: 2 });
			}
			return [call("await", "wait", { mode: "all", timeout_s: 45 })];
		},
		async build(input: unknown) {
			const raw = JSON.stringify(input),
				index = raw.includes(at(builders, 1, "builder").title) ? 1 : 0,
				b = at(builders, index, "builder"),
				out = outputs(input);
			const runId = await at(runs, index, "run").promise;
			if (!out.has("create-file"))
				return [
					call("apply_patch", "create-file", {
						input:
							"*** Begin Patch\n*** Add File: " +
							b.file +
							"\n+" +
							(index ? "Manifest records both cases" : "first case") +
							"\n*** End Patch",
					}),
				];
			for (const r of index ? [2] : [0, 1]) {
				if (r === 1) {
					await release.promise;
					if (!out.has("correct"))
						return [
							call("apply_patch", "correct", {
								input:
									"*** Begin Patch\n*** Update File: component.txt\n@@\n first case\n+second case\n*** End Patch",
							}),
						];
				}
				if (!out.has(`read${r}`)) return [call("read", `read${r}`, { path: b.file })];
				const read = getOutput(out, `read${r}`);
				const text = read.trimStart().startsWith("{") ? (JSON.parse(read).text ?? read) : read;
				const lines = String(text)
					.split("\n")
					.flatMap((line) => {
						const m = /^\s*\d+\t(.*)$/u.exec(line);
						const captured = m?.[1];
						return captured !== undefined ? [captured] : [];
					});
				expect(lines.length, String(read)).toBeGreaterThan(0);
				const bytes = Buffer.from(`${lines.join("\n")}\n`),
					digest = sha256Hex(bytes),
					evidenceId = `${b.workItemId}-${r}`;
				if (!out.has(`proof${r}`))
					return [
						call("work_evidence", `proof${r}`, {
							workItemId: b.workItemId,
							runId,
							workRevision: 2,
							evidenceId,
							digest,
							locator: `artifact:${b.file}`,
							artifactBytes: bytes.toString("base64url"),
						}),
					];
				const receipt = JSON.parse(getOutput(out, `proof${r}`));
				expect(receipt).toMatchObject({ evidenceId });
				at(submissions, r, "submission").resolve({ digest, evidenceId });
			}
			return `Delivered ${b.file}`;
		},
		async review(input: unknown) {
			const out = outputs(input);
			for (const [r, index] of revisionBuilder.entries()) {
				const assignmentId = await at(assignments, r, "assignment").promise;
				if (!out.has(`inspect${r}`))
					return [call("review_artifact", `inspect${r}`, { assignmentId })];
				const artifact = JSON.parse(getOutput(out, `inspect${r}`)),
					bytes = Buffer.from(artifact.artifactBytes, "base64url");
				expect(sha256Hex(bytes)).toBe(artifact.digest);
				const missing = index === 0 && !bytes.toString().includes("second case");
				const disposition = missing ? "changes_requested" : "approved";
				if (!out.has(`verdict${r}`))
					return [
						call("work_review", `verdict${r}`, {
							assignmentId,
							digest: artifact.digest,
							disposition,
							findings: missing
								? [
										{
											id: "case-two",
											severity: "blocking",
											consequence: "Second case is missing.",
											reproduction: "Read both lines of component.txt.",
											location: "component.txt",
										},
									]
								: [],
							caveats: [],
						}),
					];
				expect(JSON.parse(getOutput(out, `verdict${r}`))).toMatchObject({
					reviewId: expect.any(String),
				});
				verdicts[r] = disposition;
				at(results, r, "result").resolve();
			}
			return "Approved corrected component and manifest.";
		},
	};
}
