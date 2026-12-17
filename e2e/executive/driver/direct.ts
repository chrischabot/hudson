import { execFileSync } from "node:child_process";
import { mkdir } from "node:fs/promises";

import { join } from "node:path";
import { canonicalJson, sha256Hex } from "@hudson/protocol/canonical";
import { until } from "../driver/host.ts";
import {
	projectId as defaultProjectId,
	opsThreadId,
	startMissionProject,
} from "../driver/mission.ts";
import { startResponses } from "../fixtures/responses.ts";

export async function direct(
	stack: AsyncDisposableStack,
	edge?: Parameters<typeof startMissionProject>[5],
	projectId = defaultProjectId,
	script?: (
		request: Record<string, unknown>,
	) => ReturnType<NonNullable<Parameters<typeof startResponses>[0]>> | undefined,
	families?: readonly string[],
	hostCount = 1,
) {
	let next: { run: string; effectKey: string; action: Record<string, unknown> } | undefined;
	const receipts: Record<string, unknown>[] = [];
	const inspectionRequests = new Set<string>();
	const missionLedgers = new Map<string, string>();
	const transferred = new Map<string, { effectKey: string; action: Record<string, unknown> }>();
	const replayed = new Map<string, { state: string; effectKey: string }>();

	const observed = new Map<string, string>();
	const missionGates = new Map<string, Promise<void>>();
	const scriptedTools = new Map<
		string,
		{ name: string; args: Record<string, unknown>; role: "ops" | "front"; response?: string }
	>();
	const inference = startResponses(async (body) => {
		const role = String(body.instructions),
			input = JSON.stringify(body.input);
		for (const [key, cmd] of scriptedTools) {
			if (
				cmd.role === "ops"
					? !role.includes("Coordinate missions")
					: !(role.includes("You manage this project") || role.toLowerCase().includes("chief"))
			)
				continue;
			if (!input.includes(key)) continue;
			const output = (body.input as { call_id?: string; output?: string }[]).find(
				(r) => r.call_id === key && r.output,
			);
			if (output?.output) {
				cmd.response = output.output;
				return "Done.";
			}
			return [{ name: cmd.name, id: key, args: cmd.args }];
		}
		const scripted = script?.(body);
		if (scripted !== undefined) return scripted;
		if (role.includes("Classify each supplied source")) {
			const inputItems = Array.isArray(body.input) ? body.input : [];
			const firstText = inputItems.find((item: { content?: unknown }) =>
				Array.isArray(item.content),
			)?.content?.[0]?.text;
			if (typeof firstText !== "string") throw new Error("Missing classification input text");
			const supplied = JSON.parse(firstText);
			return JSON.stringify({
				findings: supplied.map((_: unknown, index: number) => ({
					index,
					status: "relevant",
					topic: "other",
					reference: null,
				})),
			});
		}
		if (String(body.instructions).includes("Execute the assigned mission")) {
			const input = JSON.stringify(body.input);
			const run = /Inspect effect receipts for direct run ([0-9a-f]{64})/.exec(input)?.[1];
			if (run && !inspectionRequests.has(run)) {
				inspectionRequests.add(run);
				return [{ name: "effect_receipts", args: { run }, id: `inspect-${run.slice(0, 8)}` }];
			}
			if (run) {
				const outputs = (body.input as { call_id?: string; output?: string }[]).filter(
					(e) => e.output,
				);
				const ledger = outputs.find((r) => r.call_id === `inspect-${run.slice(0, 8)}`);
				if (ledger?.output) missionLedgers.set(run, ledger.output);
				await missionGates.get(run);
				const receipt = outputs.find((r) => r.call_id === "resume-effect");
				if (receipt?.output) replayed.set(run, JSON.parse(receipt.output));
				const resume = transferred.get(run);
				if (resume && !receipt)
					return [{ name: "mission_effect", id: "resume-effect", args: { run, ...resume } }];
				observed.set(run, input);
			}
		}
		if (String(body.instructions).includes("Coordinate missions")) {
			if (next) {
				const pending = next;
				next = undefined;
				return [{ name: "fast_path", args: pending, id: pending.effectKey }];
			}
			receipts.push(body);
		}
		return "The bounded step is settled.";
	}, families);
	stack.defer(() => inference.endpoint.stop(true));
	const { home, configure } = await startMissionProject(
		stack,
		inference.endpoint.url.origin,
		hostCount,
		undefined,
		projectId,
		edge,
	);
	const call = async (
		op: string,
		args: Record<string, unknown>,
		token?: string,
		requestId?: string,
	) => {
		const reply = await home.call(
			"project.op",
			{
				projectId,
				op,
				args,
				...(token ? { grantToken: token } : {}),
			},
			requestId,
		);
		if (op === "decision_open" && reply.status === "needs_owner") return reply;
		if (reply.status !== "applied") throw new Error(JSON.stringify(reply));
		return reply.result as Record<string, unknown>;
	};
	const token = String(
		(
			await call("executive_principal_set", {
				role: "ops",
				threadId: opsThreadId,
				audience: ["owner"],
			})
		).grantToken,
	);
	const objective = async (op: string, terms: Record<string, unknown>, target = opsThreadId) => {
		const text = `Owner instruction ${crypto.randomUUID()}`;
		await home.call("thread.submit", {
			thread: opsThreadId,
			text,
			data: {
				objective: {
					operation: op,
					target,
					payloadDigest: sha256Hex(canonicalJson({ scope: projectId, terms })),
				},
			},
		});
		const owner_submission_ref = await until(async () => {
			const reply = await call("history_search", { threadId: opsThreadId, query: text }).catch(
				() => ({ hits: [] }),
			);
			return (reply.hits as { submission: unknown }[])[0]?.submission;
		});
		return owner_submission_ref;
	};
	const owner = async (op: string, terms: Record<string, unknown>) =>
		call(op, { terms, owner_submission_ref: await objective(op, terms) });
	const open = async (durationMs = 120000, brief = "Complete the assigned work once.") =>
		String(
			(
				await owner("fast_path_open", {
					thread: opsThreadId,
					brief,
					durationMs,
				})
			).run,
		);
	const cwd = join(home.home, "threads", opsThreadId, "workspace");
	await mkdir(cwd, { recursive: true });
	const git = (...args: string[]) =>
		execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8" }).trim();
	git("init", "-q", "-b", "main");
	git("config", "user.name", "Local Owner");
	git("config", "user.email", "owner@example.test");
	const prepare = async (run: string, message: string) =>
		(await call("prepare_commit", { run, message }, token)).action as {
			op: "git_commit";
			tree: string;
			parent: string | null;
			branch: string;
			message: string;
		};
	const step = (run: string, effectKey: string, action: Record<string, unknown>) =>
		call("fast_path", { run, effectKey, action }, token);
	const approve = (
		effectKey: string,
		action: Record<string, unknown>,
		expiresMs = Date.now() + 120000,
	) =>
		owner("effect_authorize", {
			thread: opsThreadId,
			generation: 1,
			effectKey,
			action,
			expiresMs,
		});
	return {
		async supervised(
			name: string,
			args: Record<string, unknown>,
			role: "ops" | "front",
			send: (text: string) => Promise<void>,
		) {
			const key = `task-${crypto.randomUUID()}`;
			const cmd: {
				name: string;
				args: Record<string, unknown>;
				role: "ops" | "front";
				response?: string;
			} = { name, args, role };
			scriptedTools.set(key, cmd);
			try {
				await send(`Use ${name} for ${key} ${JSON.stringify(args)}`);
				const output = await until(async () => cmd.response, 20000);
				try {
					return JSON.parse(output) as Record<string, unknown>;
				} catch {
					throw new Error(`${name} was refused: ${output}`);
				}
			} finally {
				scriptedTools.delete(key);
			}
		},
		seatCall: (op: string, args: Record<string, unknown>, requestId?: string) =>
			call(op, args, token, requestId),
		configure,
		missionGates,
		async missionLedger(run: string) {
			const output = await until(async () => missionLedgers.get(run));
			return JSON.parse(output) as Record<string, unknown>;
		},
		observed,
		replayed,
		transferred,
		finish: (run: string) => call("fast_path_finish", { run }, token),
		objective,
		owner,
		call,
		step,
		approve,
		open,
		cwd,
		git,
		prepare,
		home,
		async runTurn(run: string, effectKey: string, action: Record<string, unknown>) {
			next = { run, effectKey, action };
			await home.call("thread.submit", {
				thread: opsThreadId,
				text: "Execute the approved direct step.",
			});
			await until(async () =>
				receipts.some((body) => JSON.stringify(body.input).includes(effectKey)) ? true : undefined,
			);
		},
	};
}
