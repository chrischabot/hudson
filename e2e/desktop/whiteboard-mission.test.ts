import { expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import {
	InvestigationDispatch,
	InvestigationLaunch,
	InvestigationSettlement,
	InvestigationWake,
} from "@hudson/protocol/investigation";
import * as Schema from "effect/Schema";

const entry = new URL("../../apps/cli/src/main.ts", import.meta.url).pathname;
const question = "When can a pending payment expire?";
const start = { question, sources: ["folder"] };
const plan = {
	assignments: [
		{ source: "folder" as const, task: "Trace the payment timer" },
		{ source: "folder" as const, task: "Check the cancellation path" },
	],
};
async function inquiry(stack: AsyncDisposableStack) {
	const root = await mkdtemp(join(tmpdir(), "hh-inquiry-"));
	stack.defer(() => rm(root, { recursive: true, force: true }));
	const child = spawn(process.execPath, [entry, "--role=whiteboard-mission"], {
		cwd: root,
		env: { PATH: process.env.PATH, TMPDIR: root, HOME: root },
		stdio: ["pipe", "pipe", "pipe"],
		timeout: 15000,
	});
	const finished = once(child, "close").then(([code]) => code);
	stack.defer(async () => {
		if (child.exitCode === null) child.kill("SIGTERM");
		await finished;
	});
	let errors = "";
	child.stderr.on("data", (data) => {
		errors += data;
	});
	const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
	const send = (value: unknown) => child.stdin.write(`${JSON.stringify(value)}\n`);
	const read = async <S extends Schema.Decoder<unknown>>(schema: S) => {
		const line = await lines.next();
		if (line.done) throw new Error(errors || "Mission closed before delivery");
		return Schema.decodeUnknownSync(schema)(JSON.parse(line.value));
	};
	const end = async (code: number) => {
		expect(await finished).toBe(code);
		expect((await readdir(root)).filter((path) => path.startsWith("hudson-inquiry-"))).toEqual([]);
	};
	send(start);
	const dispatch = await read(InvestigationDispatch);
	expect(dispatch.brief).toBe(question);
	return { send, read, end, dispatch, child };
}

test("A whiteboard mission routes both worker reports through the barrier and returns settlement receipts", async () => {
	await using stack = new AsyncDisposableStack();
	const { send, read, end, dispatch } = await inquiry(stack);
	send(plan);
	const { workers } = await read(InvestigationLaunch);
	expect(workers.map(({ source, task }) => ({ source, task }))).toEqual(plan.assignments);
	expect(new Set([dispatch.threadId, ...workers.map((w) => w.threadId)]).size).toBe(3);
	const reports = workers
		.map(({ threadId }, i) => ({
			threadId,
			summary: i ? "Cancellation clears the job." : "The timer runs for 20 minutes.",
			outcome: i ? ("failed" as const) : ("succeeded" as const),
			evidenceDigest: String(i).repeat(64),
		}))
		.reverse();
	send({ reports });
	const { outcomes } = await read(InvestigationWake);
	for (const { threadId, summary, outcome } of reports)
		expect(outcomes).toContainEqual({ threadId, summary, outcome });
	const summary = "The timer runs for 20 minutes. Cancellation is unverified.";
	send({ summary });
	const settlement = await read(InvestigationSettlement);
	expect(settlement).toMatchObject({ outcome: "partial", missionId: dispatch.missionId, summary });
	expect(settlement.receipts.map((r) => r.threadId)).toEqual(workers.map((w) => w.threadId));
	expect(new Set(settlement.receipts.map((r) => r.digest)).size).toBe(2);
	await end(0);
}, 20000);

test("A whiteboard mission refuses wider authority, mismatched reports and lost callers", async () => {
	await using stack = new AsyncDisposableStack();
	for (const assignment of [
		{ source: "project", task: "Read another project" },
		{ source: "folder", task: "Make a change", write_paths: ["src"] },
	]) {
		const { send, end } = await inquiry(stack);
		send({ assignments: [assignment] });
		await end(1);
	}
	const { send, read, end, dispatch } = await inquiry(stack);
	send(plan);
	const { workers } = await read(InvestigationLaunch);
	send({
		reports: workers.map(() => ({
			threadId: dispatch.threadId,
			summary: "Forged result",
			outcome: "succeeded",
			evidenceDigest: "0".repeat(64),
		})),
	});
	await end(1);
	const open = await inquiry(stack);
	open.send(plan);
	await open.read(InvestigationLaunch);
	open.child.stdin.end();
	await open.end(1);
}, 30000);
