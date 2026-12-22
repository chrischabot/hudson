import { afterAll, expect, test } from "bun:test";
import {
	chmodSync,
	mkdirSync,
	mkdtempSync,
	realpathSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deflateSync } from "node:zlib";
import { buildLiveNativeWorkLoaderDeps, makeImageProcessor } from "@hudson/agent";
import {
	InferenceFailure,
	type InferenceProviderService,
	type InferenceRequest,
	type InferenceStreamEvent,
} from "@hudson/inference";
import { sha256Hex } from "@hudson/protocol/canonical";
import type { HostId, ThreadId } from "@hudson/protocol/ids";
import { createDefaultNativeWorkLoader, dispatchRunnerBoot } from "@hudson/runner";
import { openThreadJournal } from "@hudson/store";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

const tempRoots: string[] = [];
const makeTempRoot = (prefix: string) => {
	const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
	tempRoots.push(dir);
	return dir;
};

afterAll(() => {
	for (const dir of tempRoots) rmSync(dir, { recursive: true, force: true });
});

const crcTable = (() => {
	const table = new Uint32Array(256);
	for (let n = 0; n < 256; n++) {
		let c = n;
		for (let k = 0; k < 8; k++) c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
		table[n] = c >>> 0;
	}
	return table;
})();

function crc32(bytes: Uint8Array): number {
	let c = 0xffffffff;
	for (let i = 0; i < bytes.length; i++) {
		c = (crcTable[(c ^ (bytes[i] ?? 0)) & 0xff] ?? 0) ^ (c >>> 8);
	}
	return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type: string, data: Uint8Array): Uint8Array {
	const out = new Uint8Array(8 + data.length + 4);
	const view = new DataView(out.buffer);
	view.setUint32(0, data.length >>> 0, false);
	for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
	out.set(data, 8);
	view.setUint32(8 + data.length, crc32(out.subarray(4, 8 + data.length)), false);
	return out;
}

function buildLargeValidPng(width: number, height: number): Uint8Array {
	const ihdr = new Uint8Array(13);
	const ihdrView = new DataView(ihdr.buffer);
	ihdrView.setUint32(0, width, false);
	ihdrView.setUint32(4, height, false);
	ihdr[8] = 8;
	ihdr[9] = 6;
	ihdr[10] = 0;
	ihdr[11] = 0;
	ihdr[12] = 0;

	const stride = 1 + width * 4;
	const raw = new Uint8Array(stride * height);
	let seed = 0x12345678;
	for (let y = 0; y < height; y++) {
		const rowStart = y * stride;
		raw[rowStart] = 0;
		for (let x = 0; x < width; x++) {
			seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
			const p = rowStart + 1 + x * 4;
			raw[p] = seed & 0xff;
			raw[p + 1] = (seed >>> 8) & 0xff;
			raw[p + 2] = (seed >>> 16) & 0xff;
			raw[p + 3] = 255;
		}
	}
	const idat = deflateSync(raw, { level: 0 });
	const sig = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
	const c1 = pngChunk("IHDR", ihdr);
	const c2 = pngChunk("IDAT", idat);
	const c3 = pngChunk("IEND", new Uint8Array(0));
	const out = new Uint8Array(sig.length + c1.length + c2.length + c3.length);
	let offset = 0;
	for (const part of [sig, c1, c2, c3]) {
		out.set(part, offset);
		offset += part.length;
	}
	return out;
}

const HOST_ID = "host_01J9MANT000000000000000001" as HostId;

function makeCapturingProvider(
	captured: InferenceRequest[],
	handler: (
		req: InferenceRequest,
		turn: number,
	) => Stream.Stream<InferenceStreamEvent, InferenceFailure>,
): InferenceProviderService {
	let turn = 0;
	const stream = (req: InferenceRequest) => {
		captured.push(req);
		turn += 1;
		return handler(req, turn);
	};
	return {
		provider: "openai",
		stream,
		complete: (req) =>
			Effect.gen(function* () {
				let completed: InferenceStreamEvent | undefined;
				yield* Stream.runForEach(stream(req), (ev) =>
					Effect.sync(() => {
						if (ev._tag === "ResponseCompleted") completed = ev;
					}),
				);
				if (completed?._tag !== "ResponseCompleted") {
					return yield* Effect.fail(
						new InferenceFailure({
							code: "provider_error",
							message: "No terminal response",
							fatal: true,
							retryOwner: "none",
						}),
					);
				}
				return completed.response;
			}),
	};
}

function makeSimpleTextEvents(
	id: string,
	text: string,
	encrypted?: string,
): InferenceStreamEvent[] {
	return [
		{ _tag: "ResponseStarted", responseId: id, model: "gpt-5-mini" },
		...(encrypted
			? [{ _tag: "ReasoningEncrypted" as const, encryptedContent: encrypted, outputIndex: 0 }]
			: []),
		{ _tag: "TextDelta", delta: text, outputIndex: 0 },
		{
			_tag: "ResponseCompleted",
			responseId: id,
			model: "gpt-5-mini",
			stopReason: "stop",
			usage: {
				inputTokens: 100,
				outputTokens: 10,
				cachedTokens: 0,
				reasoningTokens: null,
				totalTokens: 110,
				estimatedPlanCredits: null,
				replay: false,
			},
			response: {
				responseId: id,
				model: "gpt-5-mini",
				provider: "openai",
				stopReason: "stop",
				text,
				...(encrypted ? { encryptedReasoning: [encrypted] } : {}),
				toolCalls: [],
				usage: {
					inputTokens: 100,
					outputTokens: 10,
					cachedTokens: 0,
					reasoningTokens: null,
					totalTokens: 110,
					estimatedPlanCredits: null,
					replay: false,
				},
			},
		},
	];
}

test("sibling worktrees produce byte-identical static instructions, zero cache drift across midnight TestClock rollover, and replay encryptedReasoning", async () => {
	const root = makeTempRoot("hh-kv-parity-");
	const wtAlpha = join(root, "worktree-alpha");
	const wtBeta = join(root, "worktree-beta");
	const journalAlpha = join(root, "journal-alpha");
	const journalBeta = join(root, "journal-beta");
	for (const wt of [wtAlpha, wtBeta]) {
		mkdirSync(join(wt, ".agents", "skills", "local-skill"), { recursive: true });
		writeFileSync(join(wt, "AGENTS.md"), "Always run bun run check before committing.\n");
		writeFileSync(
			join(wt, ".agents", "skills", "local-skill", "SKILL.md"),
			"---\nname: local-skill\ndescription: Local helper\n---\nUse local scripts.\n",
		);
	}

	const bootInWorktree = (
		cwd: string,
		journalDir: string,
		threadId: ThreadId,
		captured: InferenceRequest[],
		encryptedToken?: string,
	) =>
		Effect.gen(function* () {
			const provider = makeCapturingProvider(captured, (_req, turn) =>
				Stream.fromIterable(
					makeSimpleTextEvents(
						`resp-${turn}`,
						`Reply ${turn}`,
						turn === 1 ? encryptedToken : undefined,
					),
				),
			);
			const booted = yield* dispatchRunnerBoot(
				{
					mode: "work",
					threadId,
					directory: journalDir,
					hostId: HOST_ID,
					runnerInstanceId: `run_${threadId}`,
					runnerVersion: "1.0.0",
					spawnSecret: "secret-kv",
					expectedPlacementEpoch: 1,
					kind: "thread",
					harness: "native",
					cwd,
					model: "gpt-5-mini",
					thinkingLevel: "low",
					maxTurns: 4,
				},
				{
					env: {},
					journalConfig: {
						profile: "fast",
						create: true,
						skipDirtyPreflight: true,
						init: {
							threadId,
							kind: "direct",
							role: "assistant",
							compactionProfile: "default",
							accessJson: JSON.stringify({ level: "workspace" }),
							hostId: HOST_ID,
							placementEpoch: 1,
							placementState: "active",
							createdMs: 1_797_811_190_000,
						},
					},
					loadNativeWork: createDefaultNativeWorkLoader({
						provider,
						env: {},
					}),
				},
			);
			if (booted.mode !== "work" || booted.branch !== "native") {
				throw new Error("Expected native work mode");
			}
			return booted;
		});

	const reqsAlpha: InferenceRequest[] = [];
	const reqsBeta: InferenceRequest[] = [];

	await Effect.runPromise(
		Effect.scoped(
			Effect.gen(function* () {
				yield* TestClock.setTime(1_797_811_190_000);
				const bootA = yield* bootInWorktree(
					wtAlpha,
					journalAlpha,
					"thr_01J9MANT000000000000000911" as ThreadId,
					reqsAlpha,
					"enc_sig_midnight_1",
				);
				yield* bootA.runtime.engine.deliver({
					requestId: "req-alpha-1",
					kind: "input",
					text: "Turn before midnight",
				});
				yield* bootA.runtime.engine.runPending();

				yield* TestClock.adjust(Duration.seconds(20));

				yield* bootA.runtime.engine.deliver({
					requestId: "req-alpha-2",
					kind: "input",
					text: "Turn after midnight",
				});
				yield* bootA.runtime.engine.runPending();

				const bootB = yield* bootInWorktree(
					wtBeta,
					journalBeta,
					"thr_01J9MANT000000000000000912" as ThreadId,
					reqsBeta,
				);
				yield* bootB.runtime.engine.deliver({
					requestId: "req-beta-1",
					kind: "input",
					text: "Turn in sibling worktree",
				});
				yield* bootB.runtime.engine.runPending();
			}),
		).pipe(Effect.provide(TestClock.layer())),
	);

	expect(reqsAlpha).toHaveLength(2);
	expect(reqsBeta).toHaveLength(1);
	const instrA1 = reqsAlpha[0]?.instructions ?? "";
	const instrA2 = reqsAlpha[1]?.instructions ?? "";
	const instrB1 = reqsBeta[0]?.instructions ?? "";

	expect(instrA1.length).toBeGreaterThan(500);
	expect(instrA1).toBe(instrA2);
	expect(instrA1).toBe(instrB1);
	expect(instrA1).not.toContain(wtAlpha);
	expect(instrB1).not.toContain(wtBeta);

	const leadingA1 = JSON.stringify(reqsAlpha[0]?.messages[0] ?? {});
	const leadingA2 = JSON.stringify(reqsAlpha[1]?.messages[0] ?? {});
	const leadingB1 = JSON.stringify(reqsBeta[0]?.messages[0] ?? {});
	expect(leadingA1).toBe(leadingA2);
	expect(leadingA1).toContain("worktree-alpha");
	expect(leadingB1).toContain("worktree-beta");

	const turn2Serialized = JSON.stringify(reqsAlpha[1]?.messages ?? []);
	expect(turn2Serialized).toContain("enc_sig_midnight_1");
});

test("ride compaction preserves prefix cache inputs and falls back deterministically on model failure", async () => {
	const root = makeTempRoot("hh-kv-ride-");
	const captured: InferenceRequest[] = [];
	let failCompaction = false;

	const provider = makeCapturingProvider(captured, (req, turn) => {
		if (req.purpose === "compaction") {
			if (failCompaction) {
				return Stream.fail(
					new InferenceFailure({
						code: "provider_error",
						message: "Compaction upstream unavailable",
						fatal: true,
						retryOwner: "none",
					}),
				);
			}
			return Stream.fromIterable(
				makeSimpleTextEvents(`resp-compact-${turn}`, "## Goal\nTrack river milestones."),
			);
		}
		return Stream.fromIterable(makeSimpleTextEvents(`resp-turn-${turn}`, `Answer ${turn}`));
	});

	const runCompactionThread = async (threadId: ThreadId, subdir: string, shouldFail: boolean) => {
		failCompaction = shouldFail;
		captured.length = 0;
		const journalDir = join(root, subdir);
		let outcome: { readonly status: string; readonly lastCompactedHeadTokens: number } = {
			status: "",
			lastCompactedHeadTokens: 0,
		};
		await Effect.runPromise(
			Effect.scoped(
				Effect.gen(function* () {
					const booted = yield* dispatchRunnerBoot(
						{
							mode: "work",
							threadId,
							directory: journalDir,
							hostId: HOST_ID,
							runnerInstanceId: `run_${subdir}`,
							runnerVersion: "1.0.0",
							spawnSecret: `secret-${subdir}`,
							expectedPlacementEpoch: 1,
							kind: "thread",
							harness: "native",
							cwd: root,
							model: "gpt-5-mini",
							thinkingLevel: "none",
							maxTurns: 4,
						},
						{
							env: {},
							journalConfig: {
								profile: "fast",
								create: true,
								skipDirtyPreflight: true,
								init: {
									threadId,
									kind: "direct",
									role: "assistant",
									compactionProfile: "default",
									accessJson: JSON.stringify({ level: "workspace" }),
									hostId: HOST_ID,
									placementEpoch: 1,
									placementState: "active",
									createdMs: 1_760_000_000_000,
								},
							},
							loadNativeWork: createDefaultNativeWorkLoader({
								provider,
								env: {},
							}),
						},
					);
					if (booted.mode !== "work" || booted.branch !== "native") {
						throw new Error("Expected native work mode");
					}
					const { engine } = booted.runtime;
					for (const text of ["Note one", "Note two", "Note three"]) {
						yield* engine.deliver({ requestId: `req-${subdir}-${text}`, kind: "input", text });
						yield* engine.runPending();
					}
					yield* engine.compact({ mode: "refresh" });
					const runRes = yield* engine.runPending();
					const ctxRow = yield* booted.journal.read((tx) =>
						tx.get<{ readonly last_compacted_head_tokens: number }>(
							"SELECT last_compacted_head_tokens FROM thread_context WHERE conversation_id = 1",
						),
					);
					const checkpointRows = yield* booted.journal.read((tx) =>
						tx.all<{ readonly kind: string; readonly payload_json: string }>(
							"SELECT kind, payload_json FROM thread_entries WHERE conversation_id = 1 AND kind = 'compaction'",
						),
					);
					expect(checkpointRows.length).toBeGreaterThanOrEqual(1);
					outcome = {
						status: runRes.lastOutcome ?? "unknown",
						lastCompactedHeadTokens: ctxRow?.last_compacted_head_tokens ?? 0,
					};
				}),
			),
		);
		return outcome;
	};

	const rideHit = await runCompactionThread(
		"thr_01J9MANT000000000000000913" as ThreadId,
		"journal-ride-hit",
		false,
	);
	expect(rideHit.lastCompactedHeadTokens).toBeGreaterThan(0);

	const compactReq = captured.find((r) => r.purpose === "compaction");
	const turnReq = captured.find((r) => r.purpose !== "compaction");
	expect(compactReq).toBeDefined();
	expect(compactReq?.instructions).toBe(turnReq?.instructions);
	expect(JSON.stringify(compactReq?.tools ?? [])).toBe(JSON.stringify(turnReq?.tools ?? []));
	expect(compactReq?.promptCacheKey).toBe(turnReq?.promptCacheKey);

	const fallbackRun = await runCompactionThread(
		"thr_01J9MANT000000000000000915" as ThreadId,
		"journal-ride-fallback",
		true,
	);
	expect(fallbackRun.status).toBe("done");
	expect(fallbackRun.lastCompactedHeadTokens).toBeGreaterThan(0);
});

test("scratchpad and instructionsFile preserve static instructions invariant, reject symlink/protected paths, and 5 MiB image attachments fit limits", async () => {
	const root = makeTempRoot("hh-kv-docs-img-");
	const workDir = join(root, "repo");
	const sshDir = join(root, "fake-home", ".ssh");
	mkdirSync(workDir, { recursive: true });
	mkdirSync(sshDir, { recursive: true });

	const goodInstrPath = join(workDir, "custom-instructions.md");
	writeFileSync(goodInstrPath, "Prefer Effect Schema over manual checks.");
	const symlinkInstrPath = join(workDir, "symlink-instructions.md");
	symlinkSync(goodInstrPath, symlinkInstrPath);
	const protectedPath = join(sshDir, "id_rsa");
	writeFileSync(protectedPath, "PRIVATE KEY DATA");

	const depsA = await Effect.runPromise(
		buildLiveNativeWorkLoaderDeps({
			cwd: workDir,
			userHome: join(root, "fake-home"),
			instructionsFile: goodInstrPath,
			scratchpad: "Keep migration notes here.",
		}),
	);
	expect(depsA.instructionsFileText).toBe("Prefer Effect Schema over manual checks.");
	expect(depsA.scratchpadText).toBe("Keep migration notes here.");

	const symlinkExit = await Effect.runPromiseExit(
		buildLiveNativeWorkLoaderDeps({
			cwd: workDir,
			userHome: join(root, "fake-home"),
			instructionsFile: symlinkInstrPath,
		}),
	);
	expect(Exit.isFailure(symlinkExit)).toBe(true);

	const protectedExit = await Effect.runPromiseExit(
		buildLiveNativeWorkLoaderDeps({
			cwd: workDir,
			userHome: join(root, "fake-home"),
			instructionsFile: protectedPath,
		}),
	);
	expect(Exit.isFailure(protectedExit)).toBe(true);

	const bigPng = buildLargeValidPng(2_100, 700);
	expect(bigPng.byteLength).toBeGreaterThan(5 * 1024 * 1024);

	const journalDir = join(root, "journal-img");
	const capturedImgReqs: InferenceRequest[] = [];
	const imgProvider = makeCapturingProvider(capturedImgReqs, (_req, turn) =>
		Stream.fromIterable(makeSimpleTextEvents(`resp-img-${turn}`, "Image received.")),
	);

	await Effect.runPromise(
		Effect.scoped(
			Effect.gen(function* () {
				const processor = yield* makeImageProcessor();
				const directFit = yield* processor.fit({
					bytes: bigPng,
					mediaType: "image/png",
					maxWidth: 2_000,
					maxHeight: 2_000,
					maxBytes: 900_000,
				});
				expect(directFit.resized).toBe(true);
				expect(directFit.bytes.byteLength).toBeLessThanOrEqual(900_000);
				expect(directFit.width).toBeLessThanOrEqual(2_000);
				expect(directFit.height).toBeLessThanOrEqual(2_000);

				const journal = yield* openThreadJournal({
					directory: journalDir,
					runner: {
						runnerInstanceId: "run_img_prep",
						hostId: HOST_ID,
						runnerVersion: "0.1.0",
					},
					init: {
						threadId: "thr_01J9MANT000000000000000914" as ThreadId,
						kind: "direct",
						role: "assistant",
						compactionProfile: "default",
						accessJson: JSON.stringify({ level: "workspace" }),
						hostId: HOST_ID,
						placementEpoch: 1,
						placementState: "active",
						createdMs: 1_760_000_000_000,
					},
				});
				const blobDigest = sha256Hex(bigPng);
				const blobsRoot = join(journalDir, "blobs");
				const blobBucketDir = join(blobsRoot, blobDigest.slice(0, 2));
				mkdirSync(blobBucketDir, { recursive: true, mode: 0o700 });
				chmodSync(blobsRoot, 0o700);
				chmodSync(blobBucketDir, 0o700);
				const blobPath = join(blobBucketDir, blobDigest);
				writeFileSync(blobPath, bigPng, { mode: 0o600 });
				chmodSync(blobPath, 0o600);
				yield* journal.commitBatch(
					[
						{
							_tag: "AppendEntry",
							conversationId: 1,
							kind: "user",
							payloadJson: JSON.stringify({
								text: "Inspect attached image",
								attachments: [
									{
										sha256: blobDigest,
										name: "large.png",
										mediaType: "image/png",
										bytes: bigPng.byteLength,
									},
								],
							}),
							searchText: "Inspect attached image",
						},
					],
					() => true,
				);
				yield* journal.finish;

				const booted = yield* dispatchRunnerBoot(
					{
						mode: "work",
						threadId: "thr_01J9MANT000000000000000914" as ThreadId,
						directory: journalDir,
						hostId: HOST_ID,
						runnerInstanceId: "run_img_boot",
						runnerVersion: "1.0.0",
						spawnSecret: "secret-img",
						expectedPlacementEpoch: 1,
						kind: "thread",
						harness: "native",
						cwd: workDir,
						model: "gpt-5-mini",
						thinkingLevel: "none",
						maxTurns: 4,
					},
					{
						env: {},
						journalConfig: {
							profile: "fast",
							create: false,
							skipDirtyPreflight: true,
						},
						loadNativeWork: createDefaultNativeWorkLoader({
							provider: imgProvider,
							env: {},
						}),
					},
				);
				if (booted.mode !== "work" || booted.branch !== "native") {
					throw new Error("Expected native work mode");
				}
				yield* booted.runtime.engine.deliver({
					requestId: "req-img-followup",
					kind: "input",
					text: "Analyze both",
				});
				yield* booted.runtime.engine.runPending();
			}),
		),
	);

	const imgReq = capturedImgReqs[0];
	expect(imgReq).toBeDefined();
	const hydratedUser = imgReq?.messages.find((m) => m.role === "user" && Array.isArray(m.content));
	expect(hydratedUser).toBeDefined();
	if (hydratedUser && Array.isArray(hydratedUser.content)) {
		const imgPart = hydratedUser.content.find((p) => p.type === "image");
		expect(imgPart).toBeDefined();
		if (imgPart && imgPart.type === "image" && imgPart.dataBase64) {
			const decodedBytes = Buffer.from(imgPart.dataBase64, "base64").byteLength;
			expect(decodedBytes).toBeLessThanOrEqual(900_000);
		}
	}
});
