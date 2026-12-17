import { Database } from "bun:sqlite";
import { join } from "node:path";
import { Readable } from "node:stream";
import { Effect, Schema } from "effect";
import { type ThreadFeedEvent, threadFeedKey } from "../../apps/cli/src/thread-feed.ts";
import {
	createInMemoryWebLockHub,
	type DesktopRendererHandle,
	type MountDesktopRendererOptions,
	mountDesktopRenderer,
} from "../../apps/desktop/src/index.ts";
import { createThreadViewData } from "../../packages/app/src/index.ts";
import type { OutboxWirePort } from "../../packages/client/src/index.ts";
import { createSqliteClientPersistence } from "../../packages/client/src/persistence-sqlite.ts";
import {
	account,
	domWindow,
	history,
	hostId,
	installDom,
	jsonLines,
	readEvent,
	requireEvidence,
	root,
	run,
	runDomScenario,
	tempDirectory,
	threadId,
	tokens,
	until,
} from "./harness.ts";

const Ready = Schema.Struct({
	event: Schema.Literal("ready"),
	pid: Schema.Int,
	lease: Schema.Struct({
		role: Schema.Literal("leader"),
		lockName: Schema.String,
		electionGeneration: Schema.Int,
	}),
});
const Frame = Schema.Struct({
	event: Schema.Literal("frame"),
	seq: Schema.Int,
	frame: Schema.String,
});
const End = Schema.Struct({
	activeThreadId: Schema.String,
	frame: Schema.String,
	restoredPhase: Schema.Literal("restored"),
	rawModeAfterRestore: Schema.Literal(false),
});

function tail(frame: string) {
	const line = frame.split("\n").find((row) => row.includes("[LIVE*] "));
	requireEvidence(line, "TUI frame has no streaming tail");
	return line.split("[LIVE*] ")[1]?.split("│")[0]?.trimEnd();
}

export const desktopShells = {
	electron: { origin: "https://hudson.local", mount: mountDesktopRenderer },
} satisfies Record<
	string,
	{
		origin: string;
		mount: (
			container: HTMLElement,
			options: MountDesktopRendererOptions,
		) => Effect.Effect<DesktopRendererHandle, unknown>;
	}
>;
export type DesktopShell = keyof typeof desktopShells;

function mountDesktop(
	windowId: string,
	path: string,
	options: MountDesktopRendererOptions,
	shell: DesktopShell,
) {
	return Effect.gen(function* () {
		const { origin, mount } = desktopShells[shell];
		const win = yield* domWindow(origin);
		const doc = yield* installDom(win);
		const container = doc.body.appendChild(doc.createElement("main"));
		const persistence = yield* createSqliteClientPersistence(path);
		const start = performance.now();
		const desk = yield* Effect.acquireRelease(
			mount(container, {
				...options,
				windowId,
				appOptions: {
					windowId,
					persistence,
					scope: account,
					initialHref: `/t/${threadId}`,
					rootDocument: doc,
					workspace: {
						activeThreadId: threadId,
						threads: {
							[threadId]: createThreadViewData({
								threadId,
								title: "Shared thread",
								running: true,
								scrollerMode: "standard",
								rows: [],
							}),
						},
					},
				},
			}),
			(handle) => handle.dispose(),
		);
		const controller = desk.mounted.controller;
		yield* Effect.promise(() =>
			until(
				() => container.querySelector('[data-slot="live-tail-idle"]') !== null,
				"mounted desktop thread",
			),
		);
		const mountMs = performance.now() - start;
		let settled: Element[] = [];
		const rows = () => [...container.querySelectorAll('[data-slot="settled-row-wrapper"]')];
		return {
			desk,
			persistence,
			mountMs,
			async consume(seq: number, expected: string) {
				const event = await readEvent(persistence, seq);
				if (event.kind === "history") {
					await run(controller.ingestThreadEntries(threadId, event.entries));
					desk.mounted.refresh();
					await until(
						() =>
							rows().length === history.length &&
							history.every((e) => container.textContent.includes(e.text)),
						"desktop settled rows",
					);
					settled = rows();
					controller.instrumentation.reset();
				} else if (event.kind === "delta") {
					controller.appendStreamingToken(threadId, event.text, {
						rowKey: "live",
						streaming: true,
					});
					const text = () => container.querySelector('[data-row-kind="live-tail"]')?.textContent;
					await until(() => text() === expected, `desktop ${windowId} token ${seq}`);
					return text();
				}
				return "";
			},
			settledEvidence() {
				const after = rows();
				const stable =
					settled.length === history.length &&
					after.length === settled.length &&
					settled.every((node, i) => node === after[i]);
				const rerenders = controller.instrumentation.totalRowViews();
				requireEvidence(stable && rerenders === 0, `Settled rows changed in ${windowId}`);
				return { count: after.length, stable, rerenders };
			},
		};
	});
}

function startTui(path: string, dir: string) {
	return Effect.gen(function* () {
		const proc = yield* Effect.acquireRelease(
			Effect.sync(() =>
				Bun.spawn(
					[
						process.execPath,
						join(root, "apps/cli/src/main.ts"),
						"tui",
						"--headless",
						"--json",
						"--db",
						path,
						"--thread",
						threadId,
						"--follow",
						"--submit",
						"TUI submission",
					],
					{
						cwd: dir,
						stdin: "ignore",
						stdout: "pipe",
						stderr: "pipe",
						timeout: 25000,
					},
				),
			),
			(child) =>
				Effect.promise(async () => {
					if (child.exitCode === null) child.kill();
					await child.exited;
				}),
		);
		const errors = new Response(proc.stderr).text();
		const reader = jsonLines(Readable.from(proc.stdout), "TUI");
		yield* Effect.addFinalizer(() => Effect.sync(reader.close));
		const ready = Schema.decodeUnknownSync(Ready)(yield* Effect.promise(reader.next));
		requireEvidence(ready.pid === proc.pid, "TUI process identity mismatch");
		return {
			ready,
			async consume(seq: number) {
				const frame = Schema.decodeUnknownSync(Frame)(await reader.next());
				requireEvidence(frame.seq === seq, "TUI sequence mismatch");
				if (seq === 1) {
					requireEvidence(
						history.every((row) => frame.frame.includes(row.text)),
						"TUI history divergence",
					);
					return "";
				}
				return tail(frame.frame);
			},
			async close(expected: string) {
				const end = Schema.decodeUnknownSync(End)(await reader.next());
				requireEvidence(
					end.activeThreadId === threadId && tail(end.frame) === expected,
					"TUI final frame divergence",
				);
				const code = await proc.exited;
				requireEvidence(code === 0 && !(await errors), "TUI exited with diagnostics");
				return code;
			},
		};
	});
}

export async function runFullW8(options: { shell?: DesktopShell } = {}) {
	return runDomScenario(
		Effect.gen(function* () {
			const dir = yield* tempDirectory;
			const started = performance.now();
			const path = join(dir, "shared.sqlite");
			const shared = {
				locks: createInMemoryWebLockHub(),
				broadcastChannelName: `hudson-w8-${crypto.randomUUID()}`,
			};
			requireEvidence(typeof BroadcastChannel === "function", "Native BroadcastChannel required");
			const shell = options.shell ?? "electron";
			const a = yield* mountDesktop("desktop-a", path, shared, shell);
			const b = yield* mountDesktop("desktop-b", path, shared, shell);
			const lockName = `hudson:outbox:${account.accountId}::${account.principalId}`;
			const lease = yield* a.persistence.acquireLease(lockName, a.desk.windowId, 30000);
			requireEvidence(lease?.electionGeneration === 1, "Initial SQLite generation is not one");
			for (const { desk } of [a, b]) {
				yield* desk.mounted.controller.outbox.enqueue({
					requestId: `req_${desk.windowId}`,
					hostId,
					threadId,
					operationKind: "thread.message",
					targetKey: threadId,
					payload: {
						thread: threadId,
						content: [{ type: "text", text: desk.windowId }],
						attachments: [],
						whenBusy: "followUp",
					},
				});
			}
			yield* a.persistence.releaseLease(lease);
			const tui = yield* startTui(path, dir);
			const successor = tui.ready.lease;
			requireEvidence(
				successor.electionGeneration >= 2 && successor.lockName === lockName,
				"Missing TUI lease handoff",
			);
			const queued = yield* a.persistence.listOutbox(account);
			const row = queued[0];
			requireEvidence(queued.length === 3 && row, "Missing desktop or TUI submission");
			const refusal = yield* Effect.flip(
				a.persistence.casOutbox(account, row.requestId, row.revision, { status: "sending" }, lease),
			);
			const previousLeaderFenced =
				refusal.message.includes("Lease fence failed") &&
				!(yield* a.persistence.verifyLease(lease));
			const sends: string[] = [];
			const wire: OutboxWirePort = {
				send: (record) =>
					Effect.sync(() => {
						sends.push(record.requestId);
						return { kind: "applied" as const };
					}),
				reconcile: (record) =>
					Effect.succeed({ kind: sends.includes(record.requestId) ? "applied" : "absent" }),
			};
			yield* a.desk.dispatchOutboxIfLeader(wire);
			const follower = yield* b.desk.dispatchOutboxIfLeader(wire);
			requireEvidence(
				previousLeaderFenced && !sends.length && follower.skipped,
				"Stale leader or follower sent a request",
			);
			let seq = 0;
			const publish = (event: ThreadFeedEvent) =>
				run(a.persistence.saveQuery(account, threadFeedKey(threadId, ++seq), event));
			async function observe(expected: string) {
				const start = performance.now();
				const timed = async (read: Promise<string | undefined>) => ({
					text: await read,
					ms: performance.now() - start,
				});
				const [desktopA, desktopB, terminal] = await Promise.all([
					timed(a.consume(seq, expected)),
					timed(b.consume(seq, expected)),
					timed(tui.consume(seq)),
				]);
				const surfaces = { desktopA, desktopB, tui: terminal };
				for (const [name, seen] of Object.entries(surfaces))
					requireEvidence(seen.text === expected, `${name} diverged at feed sequence ${seq}`);
				return { seq, expected, surfaces };
			}
			yield* Effect.promise(() => publish({ kind: "history", entries: history }));
			yield* Effect.promise(() => observe(""));
			const frames = [];
			let expected = "";
			for (const token of tokens) {
				expected += token;
				yield* Effect.promise(() => publish({ kind: "delta", text: token }));
				frames.push(yield* Effect.promise(() => observe(expected)));
			}
			const settled = { desktopA: a.settledEvidence(), desktopB: b.settledEvidence() };
			yield* Effect.promise(() => publish({ kind: "end" }));
			const tuiExit = yield* Effect.promise(() => tui.close(expected));
			yield* a.desk.dispatchOutboxIfLeader(wire);
			yield* a.desk.dispatchOutboxIfLeader(wire);
			const unique = new Set(sends);
			const duplicateSendCount = sends.length - unique.size;
			requireEvidence(
				duplicateSendCount === 0 &&
					unique.size === queued.length &&
					queued.every((item) => unique.has(item.requestId)),
				"Wire deliveries diverged from queued requests",
			);
			yield* Effect.promise(() =>
				until(async () => {
					const receipts = (await run(b.desk.multiWindow.receivedMessages())).filter(
						(m) => m.kind === "outbox.receipt",
					);
					return queued.every((r) =>
						receipts.some((m) => m.requestId === r.requestId && m.status === "applied"),
					);
				}, "BroadcastChannel receipts"),
			);
			using db = new Database(path, { readonly: true });
			const generation = db
				.query<{ generation: number }, [string]>(
					"SELECT election_generation AS generation FROM leases WHERE lock_name=?",
				)
				.get(lockName)?.generation;
			requireEvidence(
				generation !== undefined && generation >= successor.electionGeneration,
				"Missing persisted leadership transition",
			);
			return {
				threadId,
				frames,
				settled,
				tuiExit,
				tuiPid: tui.ready.pid,
				initialElectionGeneration: lease.electionGeneration,
				successorElectionGeneration: successor.electionGeneration,
				maxElectionGeneration: generation,
				previousLeaderFenced,
				duplicateSendCount,
				uniqueWireSends: unique.size,
				mountMs: [a.mountMs, b.mountMs],
				durationMs: performance.now() - started,
			};
		}),
	);
}

if (import.meta.main) console.info(JSON.stringify(await runFullW8(), null, 2));
