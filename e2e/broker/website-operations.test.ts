import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	type BrokerRuntime,
	makeBrokerRuntime,
	makeInMemorySidecarDriver,
	makeInMemoryWebsiteExecutor,
	startUnixBrowseSidecarOnUse,
} from "@hudson/broker";
import type { BpCallOutcome, BpWebsiteCallParams } from "@hudson/protocol/bp";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import { requireHudsonBrowse } from "../executive/fixtures/hudson-browse.ts";

const threadId = "thr_01J9MANT000000000000000153";
const other = "thr_01J9MANT000000000000000154";
function result(response: BpCallOutcome) {
	if (response.state !== "completed") throw Error(JSON.stringify(response));
	return JSON.parse(JSON.stringify(response.structured));
}
function operations(runtime: BrokerRuntime) {
	return (
		tool: string,
		args: (typeof BpWebsiteCallParams.Type)["args"],
		callId: string = tool,
		id = threadId,
	) => runtime.website.call({ threadId: id, callId, tool, args }).pipe(Effect.map(result));
}

function recording(
	url: string,
	onCall?: NonNullable<Parameters<typeof makeInMemorySidecarDriver>[0]>["onToolCall"],
) {
	return makeInMemorySidecarDriver({
		onToolCall: (tool, _tab, args) => {
			if (tool !== "demonstrate") return onCall?.(tool, _tab, args);
			const steps =
				args.message === "login"
					? [
							{
								kind: "fill",
								selector: "#pwd",
								redacted: true,
								sensitive: "password",
								value: "discard-this-input",
							},
						]
					: [
							{ kind: "fill", selector: "#q", value: "discard-this-input" },
							{ kind: "check", selector: "#paid", checked: true },
							{ kind: "select", selector: "#edition", value: "one" },
							{ kind: "click", selector: "#preview", name: "Discard this label" },
						];
			return {
				output: {
					structuredContent: {
						outcome: args.message === "stop" ? "cancelled" : "continued",
						startedUrl: url,
						endedUrl: args.message === "submit" ? new URL("/receipt", url).href : url,
						steps,
						summary: ["discard-this-input"],
					},
				},
			};
		},
	});
}

function author(runtime: BrokerRuntime, url: string) {
	return Effect.gen(function* () {
		const op = operations(runtime);
		yield* runtime.browser.tabs({
			threadId,
			callId: "new",
			action: "new",
			target: "isolated",
			url,
		});
		const demo = (message: string) =>
			runtime.browser.demonstrate({ threadId, callId: message, message, timeoutSeconds: 3 });
		const stopped = (yield* demo("stop")).result;
		expect(stopped).toMatchObject({ outcome: "cancelled", steps: [] });
		expect(stopped.demonstration).toBeUndefined();
		const login = (yield* demo("login")).result;
		expect(JSON.stringify(login)).not.toContain("discard-this-input");
		expect(login.steps).toMatchObject([{ kind: "fill", redacted: true, sensitive: "password" }]);
		const record = (yield* demo("preview")).result;
		expect(record.steps).toHaveLength(4);
		expect(record.outcome).toBe("recorded");
		expect(JSON.stringify(record)).not.toMatch(
			/discard-this-input|Discard this label|data-submit/u,
		);
		const demonstration = record.demonstration;
		if (!demonstration) throw Error("Missing recording");
		const args = {
			demonstration,
			name: "book-preview",
			goal: "Preview the selected edition",
			site: new URL(url).host,
			slots: [
				{ name: "title", step: 0, kind: "string" },
				{ name: "edition", step: 2, kind: "string" },
			],
			outputs: ["#result"],
			confirmation: "Preview ready",
			validate: true,
		};
		for (const invalid of [
			{ submit_step: 0 },
			{ submit_step: 7 },
			{ slots: [{ name: "password", step: 3 }] },
			{ site: "other.invalid" },
			{ input_schema: { type: "table" } },
		]) {
			expect((yield* Effect.result(op("website_build", { ...args, ...invalid })))._tag).toBe(
				"Failure",
			);
		}
		expect((yield* Effect.result(op("website_build", args, "cross-build", other)))._tag).toBe(
			"Failure",
		);
		const built = yield* op("website_build", args);
		expect(built.validation.ok).toBe(true);
		expect(built.input_schema.required).toEqual(["title", "edition"]);
		const publish = { draft_id: built.draft_id, scope: "thread" };
		expect(
			(yield* Effect.result(op("website_publish", publish, "cross-publish", other)))._tag,
		).toBe("Failure");
		const one = yield* op("website_publish", publish);
		expect(one).toMatchObject({ name: args.name, version: 1, published: true });
		expect((yield* op("website_publish", publish, "repeat")).version).toBe(1);
		expect(one.digest).toMatch(/^[a-f0-9]{64}$/u);
		expect((yield* op("website_search", {}, "other", other)).operations).toEqual([]);
		expect((yield* op("website_search", { query: "no such operation" })).operations).toEqual([]);
		return args.name;
	});
}

const input = { title: "The 🧭", edition: "two" };
test("a recorded website workflow survives restart, validates its inputs, runs once in isolated Chromium and exposes the exact receipt", async () => {
	requireHudsonBrowse();
	const directory = await mkdtemp(join(tmpdir(), "hh-w-"));
	const masterKey = crypto.getRandomValues(new Uint8Array(32));
	let pages = 0;
	using server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		fetch: (request) => {
			if (new URL(request.url).pathname !== "/") return new Response(null, { status: 204 });
			pages++;
			return new Response(
				`<!doctype html><meta charset="utf-8"><input id="q"><input type="checkbox" id="paid">
		<select id="edition"><option>one</option><option>two</option></select>
		<button id="preview" onclick="document.querySelector('#result').textContent=['Preview ready',document.querySelector('#q').value,document.querySelector('#paid').checked,document.querySelector('#edition').value].join(' / ')">Preview</button><output id="result"></output>`,
				{ headers: { "Content-Type": "text/html;charset=utf-8" } },
			);
		},
	});
	const url = server.url.href;
	try {
		const operation = await Effect.runPromise(
			Effect.scoped(
				Effect.gen(function* () {
					return yield* author(
						yield* makeBrokerRuntime({
							dataDir: directory,
							masterKey,
							browser: { sidecar: recording(url) },
						}),
						url,
					);
				}),
			),
		);
		await Effect.runPromise(
			Effect.scoped(
				Effect.gen(function* () {
					const sidecar = yield* startUnixBrowseSidecarOnUse({
						socketPath: join(directory, "b.sock"),
						dataDir: join(directory, "browse"),
					});
					const runtime = yield* makeBrokerRuntime({
						dataDir: directory,
						masterKey,
						browser: { sidecar },
					});
					const op = operations(runtime);
					const listed = yield* op("website_search", {
						query: "selected edition",
						site: server.url.host,
					});
					expect(listed.operations).toMatchObject([{ name: operation, version: 1 }]);
					expect(
						(yield* Effect.result(op("website_run", { operation, input, version: "345" })))._tag,
					).toBe("Failure");
					expect(
						(yield* Effect.result(op("website_run", { operation, input: { title: "bad" } })))._tag,
					).toBe("Failure");
					expect(
						(yield* Effect.result(op("website_run", { operation, input }, "other", other)))._tag,
					).toBe("Failure");
					expect(pages).toBe(0);
					const run = { operation, input, version: "1" };
					const first = yield* op("website_run", run);
					expect(first).toMatchObject({
						jobState: "succeeded",
						effectState: "confirmed",
						outputs: { "#result": "Preview ready / The 🧭 / true / two" },
					});
					expect((yield* op("website_run", run)).jobId).toBe(first.jobId);
					expect(
						(yield* Effect.result(
							op("website_run", { ...run, input: { ...input, title: "changed" } }),
						))._tag,
					).toBe("Failure");
					const job_id = first.jobId;
					expect((yield* op("website_jobs", { job_id, state: "failed" })).jobs).toHaveLength(0);
					expect((yield* op("website_jobs", { job_id, state: "succeeded" })).jobs).toMatchObject([
						{ jobId: job_id, outputs: first.outputs, version: 1 },
					]);
					expect((yield* op("website_cancel", { job_id })).jobState).toBe("succeeded");
					expect((yield* op("website_reconcile", { job_id })).outputs).toEqual(first.outputs);
					expect((yield* runtime.browser.sessions(threadId)).result.sessions).toEqual([]);
					expect(pages).toBe(1);
				}),
			),
		);
	} finally {
		await rm(directory, { recursive: true, force: true });
	}
}, 90_000);

const origin = "https://books.example";
function publication(runtime: BrokerRuntime, confirmation: string) {
	return Effect.gen(function* () {
		const op = operations(runtime);
		const { result } = yield* runtime.browser.demonstrate({
			threadId,
			callId: "record",
			message: "submit",
		});
		const demonstration = result.demonstration;
		if (!demonstration) throw Error("No owner recording");
		const draft = yield* op("website_build", {
			name: "submit",
			goal: "Submit the selected edition",
			site: origin,
			demonstration,
			slots: [
				{ step: 0, name: "title" },
				{ step: 2, name: "edition" },
			],
			submit_step: 3,
			confirmation,
		});
		return yield* op("website_publish", { draft_id: draft.draft_id });
	});
}
test("a lost website submission reconciles the original signed revision after restart and never resubmits", async () => {
	const dataDir = await mkdtemp(join(tmpdir(), "hh-job-"));
	const masterKey = crypto.getRandomValues(new Uint8Array(32));
	let submits = 0;
	let observed = 0;
	const websiteExecutor = makeInMemoryWebsiteExecutor({
		onStep: (step) => {
			if (!step.submit) return Effect.succeed({ ok: true });
			submits++;
			return Effect.fail({ lostAfterSend: true, message: "Connection closed after submission" });
		},
		onObserve: ({ url, expectedText }) => {
			expect(url).toBe(`${origin}/receipt`);
			expect(expectedText).toBe("Receipt one");
			observed++;
			return Effect.succeed({ kind: "confirmed", detail: "Read receipt one." });
		},
	});
	const run = { operation: "submit", input };
	try {
		const job_id = await Effect.runPromise(
			Effect.scoped(
				Effect.gen(function* () {
					const runtime = yield* makeBrokerRuntime({
						dataDir,
						masterKey,
						browser: { sidecar: recording(`${origin}/`) },
						websiteExecutor,
					});
					const op = operations(runtime);
					yield* runtime.browser.tabs({
						threadId,
						callId: "new",
						action: "new",
						target: "isolated",
						url: `${origin}/`,
					});
					expect((yield* publication(runtime, "Receipt one")).version).toBe(1);
					const job = yield* op("website_run", run);
					expect(job).toMatchObject({
						jobState: "recovering",
						effectState: "unknown",
						evidence: { submittedStep: 4 },
					});
					expect((yield* publication(runtime, "Receipt two")).version).toBe(2);
					expect((yield* op("website_run", run)).version).toBe(1);
					expect((yield* op("website_cancel", { job_id: job.jobId })).jobState).toBe(
						"cancel_requested",
					);
					return job.jobId;
				}),
			),
		);
		await Effect.runPromise(
			Effect.scoped(
				Effect.gen(function* () {
					const op = operations(yield* makeBrokerRuntime({ dataDir, masterKey, websiteExecutor }));
					for (const action of ["website_cancel", "website_reconcile"]) {
						expect((yield* Effect.result(op(action, { job_id }, "cross", other)))._tag).toBe(
							"Failure",
						);
					}
					const result = yield* op("website_reconcile", { job_id });
					expect(result).toMatchObject({
						jobState: "succeeded",
						version: 1,
						effectState: "confirmed",
					});
					expect((yield* op("website_reconcile", { job_id }, "retry")).jobState).toBe("succeeded");
					expect((yield* op("website_run", run)).jobState).toBe("succeeded");
					expect(submits).toBe(1);
					expect(observed).toBe(1);
				}),
			),
		);
	} finally {
		await rm(dataDir, { recursive: true, force: true });
	}
}, 30_000);

test("a rejected step cannot report success and a pending cancellation stops before the recorded submit", async () => {
	const dataDir = await mkdtemp(join(tmpdir(), "hh-cancel-"));
	const waiting = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	let block = false;
	let submits = 0;
	try {
		await Effect.runPromise(
			Effect.scoped(
				Effect.gen(function* () {
					const runtime = yield* makeBrokerRuntime({
						dataDir,
						browser: { sidecar: recording(`${origin}/`) },
						websiteExecutor: makeInMemoryWebsiteExecutor({
							onStep: ({ submit }) => {
								if (submit) submits++;
								if (!block) return Effect.succeed({ ok: false, detail: "Could not open page" });
								waiting.resolve();
								return Effect.promise(async () => {
									await release.promise;
									return { ok: true };
								});
							},
						}),
					});
					const op = operations(runtime);
					yield* runtime.browser.tabs({
						threadId,
						callId: "tab",
						action: "new",
						target: "isolated",
						url: `${origin}/`,
					});
					yield* publication(runtime, "Receipt one");
					const run = { operation: "submit", input };
					const failed = yield* op("website_run", run, "failed");
					expect(failed).toMatchObject({
						jobState: "failed",
						effectState: "not_applied",
						message: "Could not open page",
					});
					expect((yield* op("website_reconcile", { job_id: failed.jobId })).jobState).toBe(
						"failed",
					);
					block = true;
					const pending = yield* Effect.forkChild(op("website_run", run, "cancellable"));
					yield* Effect.promise(() => waiting.promise);
					const jobs = yield* op("website_jobs", { state: "running" });
					expect(jobs.jobs).toHaveLength(1);
					const job_id = jobs.jobs[0].jobId;
					expect((yield* op("website_cancel", { job_id })).jobState).toBe("canceled");
					release.resolve();
					expect((yield* Fiber.join(pending)).jobState).toBe("canceled");
					expect(submits).toBe(0);
				}),
			),
		);
	} finally {
		release.resolve();
		await rm(dataDir, { recursive: true, force: true });
	}
}, 30_000);

test("a refused browser close keeps the session discoverable and retryable", async () => {
	const dataDir = await mkdtemp(join(tmpdir(), "hh-close-"));
	let refused = true;
	try {
		await Effect.runPromise(
			Effect.scoped(
				Effect.gen(function* () {
					const runtime = yield* makeBrokerRuntime({
						dataDir,
						browser: {
							sidecar: makeInMemorySidecarDriver({
								onToolCall: (tool, _tab, args) =>
									tool === "tabs" && args.action === "close" && refused
										? { output: {}, isError: true }
										: undefined,
							}),
						},
					});
					const { browser } = runtime;
					yield* browser.tabs({
						threadId,
						callId: "new",
						action: "new",
						target: "isolated",
						url: `${origin}/`,
					});
					const session = (yield* browser.sessions(threadId)).result.sessions[0]?.session;
					if (!session) throw Error("Missing tab");
					const close = browser.closeSession(threadId, session);
					expect((yield* Effect.result(close))._tag).toBe("Failure");
					expect(
						(yield* Effect.result(
							browser.tabs({ threadId, callId: "batch", action: "close", tab: session }),
						))._tag,
					).toBe("Failure");
					expect((yield* browser.sessions(threadId)).result.sessions).toHaveLength(1);
					refused = false;
					yield* close;
					expect((yield* browser.sessions(threadId)).result.sessions).toEqual([]);
				}),
			),
		);
	} finally {
		await rm(dataDir, { recursive: true, force: true });
	}
}, 30_000);

test("a refused owner handoff and an undeclared form submission send no clicks and a failed cleanup stays visible after restart", async () => {
	const dataDir = await mkdtemp(join(tmpdir(), "hh-website-hold-"));
	const masterKey = crypto.getRandomValues(new Uint8Array(32));
	const calls: string[] = [];
	let refuseClose = false;
	const sidecar = recording(`${origin}/`, (tool, _tab, args) => {
		calls.push(tool);
		if (tool === "eval")
			return {
				output: {
					structuredContent: {
						value: { origin, matches: 1, submits: true, entries: ["Receipt one"] },
					},
				},
			};
		if (tool === "handoff") return { output: { structuredContent: { outcome: "cancelled" } } };
		if (tool === "tabs" && args.action === "close" && refuseClose)
			return { output: {}, isError: true };
	});
	try {
		const run = { operation: "submit", input };
		const job = await Effect.runPromise(
			Effect.scoped(
				Effect.gen(function* () {
					const runtime = yield* makeBrokerRuntime({ dataDir, masterKey, browser: { sidecar } });
					const preview = yield* author(runtime, `${origin}/`);
					yield* publication(runtime, "Receipt one");
					const op = operations(runtime);
					const unmarked = yield* op("website_run", { operation: preview, input }, "unmarked");
					expect(unmarked).toMatchObject({ jobState: "failed", effectState: "not_applied" });
					expect(unmarked.message).toContain("without a declared submit step");
					expect(calls).not.toContain("handoff");
					expect(calls).not.toContain("click");
					refuseClose = true;
					const denied = yield* op("website_run", run, "held");
					expect(denied).toMatchObject({ jobState: "failed", effectState: "not_applied" });
					expect(denied.message).toContain("Owner approval was not granted");
					expect(calls.filter((name) => name === "handoff")).toHaveLength(1);
					expect(calls).not.toContain("click");
					expect(denied.evidence.submittedAt).toBeUndefined();
					expect(denied.evidence.observations.at(-1)).toMatchObject({ kind: "cleanup_failed" });
					expect(denied.warning).toContain("did not close");
					expect((yield* runtime.browser.sessions(threadId)).result.sessions).toHaveLength(2);
					return denied;
				}),
			),
		);
		await Effect.runPromise(
			Effect.scoped(
				Effect.gen(function* () {
					const op = operations(
						yield* makeBrokerRuntime({ dataDir, masterKey, browser: { sidecar } }),
					);
					const receipt = yield* op("website_run", run, "held");
					expect(receipt.warning).toBe(job.warning);
					expect(receipt.evidence).toEqual(job.evidence);
					expect((yield* op("website_jobs", { job_id: job.jobId })).jobs).toMatchObject([
						{ warning: job.warning, evidence: job.evidence },
					]);
					expect(calls.filter((name) => name === "handoff")).toHaveLength(1);
					expect(calls).not.toContain("click");
				}),
			),
		);
	} finally {
		await rm(dataDir, { recursive: true, force: true });
	}
}, 30_000);
