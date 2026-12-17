import { expect, test } from "bun:test";
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { makeSspSession, TransportError } from "@hudson/client";
import { dialUnixSsp } from "@hudson/platform/ssp-unix";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import { installDoubles } from "../environments/doubles.ts";
import { until } from "../executive/driver/host.ts";
import { profileId, projectId, startMissionProject } from "../executive/driver/mission.ts";
import { startResponses } from "../executive/fixtures/responses.ts";

const HEAD = "Streaming from mac2 ";
const TAIL = "without duplicate deliveries.";

const heldStream = (release: Promise<void>) => {
	const encoder = new TextEncoder();
	const frame = (event: Record<string, unknown>) =>
		encoder.encode(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
	const response = { id: "resp_mac2_stream", model: "gpt-5.2-codex" };
	return new Response(
		new ReadableStream({
			async start(controller) {
				controller.enqueue(frame({ type: "response.created", response }));
				controller.enqueue(
					frame({ type: "response.output_text.delta", output_index: 0, delta: HEAD }),
				);
				await release;
				controller.enqueue(
					frame({ type: "response.output_text.delta", output_index: 0, delta: TAIL }),
				);
				controller.enqueue(
					frame({
						type: "response.completed",
						response: {
							...response,
							output: [{ type: "message", content: [{ type: "output_text", text: HEAD + TAIL }] }],
							usage: {
								input_tokens: 64,
								output_tokens: 12,
								total_tokens: 76,
								input_tokens_details: { cached_tokens: 0 },
							},
						},
					}),
				);
				controller.close();
			},
		}),
		{ headers: { "Content-Type": "text/event-stream" } },
	);
};

const decodeBody = (body: unknown): Record<string, unknown> | undefined => {
	const value =
		body instanceof Uint8Array ? JSON.parse(new TextDecoder().decode(body)) : (body as unknown);
	return typeof value === "object" && value !== null
		? (value as Record<string, unknown>)
		: undefined;
};

type Entry = { id: number; kind: string; payload: { text?: string } };

test(
	"UJ-04: add second Mac over SSH with launchd mode, stream live work, survive sleep/offline and wake catch-up without duplicates",
	async () => {
		await using clean = new AsyncDisposableStack();
		const doubles = await installDoubles(clean);
		const releaseFirst = Promise.withResolvers<void>();
		clean.defer(() => releaseFirst.resolve());

		const { endpoint } = startResponses((request) => {
			const raw = JSON.stringify(request);
			if (raw.includes("Give this conversation a title")) return JSON.stringify({ title: "Mac2" });
			if (raw.includes("Confirm wake catch-up.")) return "Caught up after mac2 wake.";
			if (raw.includes("Stream work on mac2")) return heldStream(releaseFirst.promise);
			return "Unexpected request.";
		});
		clean.defer(() => endpoint.stop(true));

		const project = await startMissionProject(clean, endpoint.url.origin, 2);
		const [laptop, mac2] = project.hosts;
		if (!laptop || !mac2) throw new Error("Expected two hosts");

		await doubles.sshHost("mac2", mac2.home);
		const added = await laptop.call("host.add", { mode: "ssh", alias: "mac2" });
		expect(added).toMatchObject({
			name: "mac2",
			mode: "ssh",
			hostId: mac2.hostId,
			state: "ready",
		});
		const detailReady = await laptop.call("host.detail", { host: "mac2" });
		expect(detailReady).toMatchObject({ hostId: mac2.hostId, state: "ready" });
		expect(detailReady.facts).toMatchObject({
			version: expect.any(String),
			os: expect.any(String),
		});

		const threadId = "thr_01J9MANT000000000000000041";
		const created = await laptop.call("thread.create", {
			threadId,
			projectId,
			title: "Remote Mac work",
			inferenceProfileId: profileId,
			placement: { host: "mac2" },
		});
		expect(created.hostId).toBe(mac2.hostId);

		const scope = Effect.runSync(Scope.make());
		clean.defer(() => Effect.runPromise(Scope.close(scope, Exit.void)));
		const session = await Effect.runPromise(
			makeSspSession({
				hostId: mac2.hostId,
				candidates: Effect.succeed([{ carrier: "unix", address: mac2.home, hostId: mac2.hostId }]),
				dial: dialUnixSsp(() =>
					Effect.tryPromise({
						try: async () => {
							const discovery = JSON.parse(await readFile(join(mac2.home, "daemon.json"), "utf8"));
							return { path: discovery.ownerSock, token: discovery.ownerToken };
						},
						catch: () =>
							new TransportError({ code: "dial_failed", message: "No daemon", retryable: true }),
					}),
				),
			}).pipe(Scope.provide(scope)),
		);
		const liveFrames: Record<string, unknown>[] = [];
		const subscribed = Promise.withResolvers<void>();
		const subFiber = Effect.runFork(
			session.subscribe(`conversation:${threadId}:1`).pipe(
				Stream.runForEach((frame) =>
					Effect.sync(() => {
						if (frame.kind === "snap") subscribed.resolve();
						const body = decodeBody(frame.body);
						if (body) liveFrames.push(body);
					}),
				),
			),
		);
		clean.defer(() => Effect.runPromise(Fiber.interrupt(subFiber)));
		await subscribed.promise;

		const remote = doubles.viaProxy(laptop.home, "mac2");
		await remote("thread.submit", { threadId, text: "Stream work on mac2" });
		const partial = await until(
			async () =>
				liveFrames.find((body) => body.streaming === true && body.partialText === HEAD) ??
				undefined,
			30_000,
		);
		expect(partial.kind).toBe("live");
		releaseFirst.resolve();

		const firstTranscript = await until(async () => {
			const { entries } = (await mac2.call("thread.entries", {
				thread: threadId,
				conversation: "active",
				bodies: "full",
			})) as { entries: Entry[] };
			return entries.some(
				(entry) => entry.kind === "assistant" && entry.payload.text === HEAD + TAIL,
			)
				? entries
				: undefined;
		}, 30_000);
		expect(firstTranscript.filter((entry) => entry.kind === "assistant")).toHaveLength(1);

		await Effect.runPromise(Fiber.interrupt(subFiber));
		await mac2.halt();

		const detailAsleep = await laptop.call("host.detail", { host: "mac2" });
		expect(detailAsleep).toMatchObject({ hostId: mac2.hostId, state: "unreachable" });

		const unitRoot = await mkdtemp(join(tmpdir(), "hh-uj04-launchd-"));
		clean.defer(() => rm(unitRoot, { recursive: true, force: true }));
		const ctlLog = join(unitRoot, "launchctl.log");
		const fakeBin = join(unitRoot, "bin");
		mkdirSync(fakeBin, { recursive: true });
		const fakeLaunchctl = join(fakeBin, "launchctl");
		writeFileSync(fakeLaunchctl, `#!/bin/sh\necho "launchctl $*" >> "${ctlLog}"\n`);
		chmodSync(fakeLaunchctl, 0o755);
		const cliMain = new URL("../../apps/cli/src/main.ts", import.meta.url).pathname;
		const fakeHudsonBin = join(unitRoot, "hudson-bin");
		writeFileSync(fakeHudsonBin, `#!/bin/sh\nexec '${process.execPath}' '${cliMain}' "$@"\n`);
		chmodSync(fakeHudsonBin, 0o755);

		const previousPath = process.env.PATH;
		process.env.PATH = `${fakeBin}:${previousPath ?? "/usr/bin:/bin"}`;
		clean.defer(() => {
			process.env.PATH = previousPath;
		});

		const launchdInstalled = await doubles.cli(mac2.home, [
			"service",
			"install",
			"--manager",
			"launchd",
			"--unit-dir",
			unitRoot,
			"--binary",
			fakeHudsonBin,
			"--json",
		]);
		expect(launchdInstalled.code, launchdInstalled.stderr).toBe(0);
		const serviceJson = JSON.parse(readFileSync(join(mac2.home, "service.json"), "utf8")) as {
			serviceManager: string;
			unitPath: string;
		};
		expect(serviceJson.serviceManager).toBe("launchd");
		expect(readFileSync(ctlLog, "utf8")).toContain("launchctl bootstrap gui/");
		const launchdStatus = await doubles.cli(mac2.home, ["service", "status", "--json"]);
		expect(launchdStatus.code, launchdStatus.stderr).toBe(0);
		expect(JSON.parse(launchdStatus.stdout)).toMatchObject({
			serviceManager: "launchd",
			installerReceipt: { verified: true, serviceManager: "launchd" },
		});
		const launchdUninstalled = await doubles.cli(mac2.home, ["service", "uninstall", "--json"]);
		expect(launchdUninstalled.code, launchdUninstalled.stderr).toBe(0);
		await rm(join(mac2.home, "bin", "hudson"), { force: true });

		await mac2.restart();
		const detailWoke = await laptop.call("host.detail", { host: "mac2" });
		expect(detailWoke).toMatchObject({ hostId: mac2.hostId, state: "ready" });

		await remote("thread.submit", { threadId, text: "Confirm wake catch-up." });
		const afterWake = await until(async () => {
			const { entries } = (await remote("thread.entries", {
				thread: threadId,
				conversation: "active",
				bodies: "full",
			})) as { entries: Entry[] };
			return entries.some(
				(entry) =>
					entry.kind === "assistant" && entry.payload.text === "Caught up after mac2 wake.",
			)
				? entries
				: undefined;
		}, 45_000);

		const assistantTexts = afterWake
			.filter((entry) => entry.kind === "assistant")
			.map((entry) => entry.payload.text);
		expect(assistantTexts).toEqual([HEAD + TAIL, "Caught up after mac2 wake."]);
		expect(new Set(afterWake.map((entry) => entry.id)).size).toBe(afterWake.length);
	},
	{ timeout: 180_000 },
);
