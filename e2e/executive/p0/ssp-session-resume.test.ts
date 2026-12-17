import { expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { followThreadEntries, makeSspSession, TransportError } from "@hudson/client";
import { dialUnixSsp } from "@hudson/platform/ssp-unix";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import { executive } from "../driver/executive.ts";
import { until } from "../driver/host.ts";
import { opsThreadId } from "../driver/mission.ts";

test("A daemon SIGKILL mid-stream resumes the client session with no transcript gap and the same mutation requestId", async () => {
	await using resources = new AsyncDisposableStack();
	const { home } = await executive(resources);
	const scope = Effect.runSync(Scope.make());
	resources.defer(() => Effect.runPromise(Scope.close(scope, Exit.void)));
	const session = await Effect.runPromise(
		makeSspSession({
			hostId: home.hostId,
			candidates: Effect.succeed([{ carrier: "unix", address: home.home, hostId: home.hostId }]),
			dial: dialUnixSsp(() =>
				Effect.tryPromise({
					try: async () => {
						const discovery = JSON.parse(await readFile(join(home.home, "daemon.json"), "utf8"));
						return { path: discovery.ownerSock, token: discovery.ownerToken };
					},
					catch: () =>
						new TransportError({ code: "dial_failed", message: "No daemon", retryable: true }),
				}),
			),
		}).pipe(Scope.provide(scope)),
	);
	const run = <A, E>(effect: Effect.Effect<A, E>) => Effect.runPromise(effect);
	const durableIds = async () => {
		const ids: number[] = [];
		for (;;) {
			const { entries } = (await home.call("thread.entries", {
				thread: opsThreadId,
				conversation: "active",
				after: ids.at(-1) ?? 0,
				limit: 64,
			})) as { entries: { id: number }[] };
			ids.push(...entries.map((row) => row.id));
			if (entries.length < 64) return ids;
		}
	};

	const seen: number[] = [];
	const follower = Effect.runFork(
		followThreadEntries(session, { thread: opsThreadId, after: 0 }).pipe(
			Stream.runForEach((batch) =>
				Effect.sync(() => seen.push(...batch.entries.map((row) => row.id))),
			),
		),
	);
	resources.defer(() => Effect.runPromise(Fiber.interrupt(follower)));
	const submit = (text: string) =>
		run(
			session.mutate(
				"thread.submit",
				{ thread: opsThreadId, text, whenBusy: "followUp" },
				crypto.randomUUID(),
			),
		);
	const caughtUp = () =>
		until(async () => {
			const ids = await durableIds();
			return seen.length === ids.length && ids.every((id, i) => seen[i] === id) ? ids : undefined;
		}, 25000);

	await submit("Before the crash");
	await caughtUp();

	const requestId = crypto.randomUUID();
	await home.armCut("before:project-created-publish");
	const created = run(
		session.mutate<{ projectId: string }>("project.create", { name: "Resume probe" }, requestId),
	);
	const first = await home.cut("before:project-created-publish");
	expect(first.daemon).toBe(true);
	expect(first.requestId).toBe(requestId);
	await home.armCut("after:project-created-delivery");
	await home.restart();
	await home.call("thread.submit", { thread: opsThreadId, text: "While the client reconnects" });
	const second = await home.cut("after:project-created-delivery");
	expect(second.requestId).toBe(requestId);
	await home.restart();
	await home.call("thread.submit", { thread: opsThreadId, text: "After the second restart" });
	const project = await created;
	expect(project.projectId).toMatch(/^proj_/u);

	await submit("After the resume");
	const ids = await caughtUp();
	expect(new Set(seen).size).toBe(seen.length);
	expect(seen).toEqual(ids);
	const projects = (await home.call("project.list")).projects as { projectId: string }[];
	expect(projects.filter((p) => p.projectId === project.projectId)).toHaveLength(1);
}, 90000);
