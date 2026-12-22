import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import {
	buildLiveNativeWorkLoaderDeps,
	type StandingMemoryCacheLike,
} from "../packages/agent/src/context-snapshot.ts";
import type {
	InferenceProviderService,
	InferenceRequest,
	InferenceStreamEvent,
} from "../packages/inference/src/types.ts";
import type { HostId, ThreadId } from "../packages/protocol/src/ids.ts";
import { createDefaultNativeWorkLoader, dispatchRunnerBoot } from "../packages/runner/src/boot.ts";
import { openThreadJournal } from "../packages/store/src/journal.ts";
import { checkEffortAndUnhobbling, type EffortFinding as Finding } from "./eval-effort.ts";

export type { Finding };

function makeFakeProvider(captured: InferenceRequest[]): InferenceProviderService {
	return {
		provider: "openai",
		complete: () => Effect.die("unused in prompt parity probe"),
		stream: (request) => {
			captured.push(request);
			const usage = {
				inputTokens: 400,
				outputTokens: 10,
				cachedTokens: 0,
				reasoningTokens: 0,
				totalTokens: 410,
				estimatedPlanCredits: null,
				replay: false,
			};
			return Stream.succeed<InferenceStreamEvent>({
				_tag: "ResponseCompleted",
				responseId: `resp_parity_${captured.length}`,
				model: request.model,
				stopReason: "stop",
				usage,
				response: {
					responseId: `resp_parity_${captured.length}`,
					provider: "openai",
					model: request.model,
					text: "ok",
					toolCalls: [],
					stopReason: "stop",
					usage,
				},
			});
		},
	};
}

async function bootWorktreeAndCapture(
	worktreeDir: string,
	threadDir: string,
	threadId: ThreadId,
	hostId: HostId,
	memoryText: string,
): Promise<InferenceRequest | undefined> {
	const captured: InferenceRequest[] = [];
	const standingMemoryCache: StandingMemoryCacheLike = {
		getOrRender: () => Effect.succeed({ hit: false, rendering: { text: memoryText } }),
	};

	await Effect.runPromise(
		Effect.scoped(
			Effect.gen(function* () {
				const liveDeps = yield* buildLiveNativeWorkLoaderDeps({
					cwd: worktreeDir,
					standingMemory: {
						cache: standingMemoryCache,
						connection: {},
						scope: "owner",
					},
					instructionsFile: "notes.md",
				});
				const journal = yield* openThreadJournal({
					directory: threadDir,
					runner: { hostId, runnerInstanceId: `rnr_${threadId}`, runnerVersion: "1.0.0" },
					expectedPlacementEpoch: 1,
					profile: "fast",
					create: true,
					skipDirtyPreflight: true,
					init: {
						threadId,
						kind: "direct",
						role: "assistant",
						compactionProfile: "default",
						accessJson: JSON.stringify({ level: "workspace" }),
						hostId,
						placementEpoch: 1,
						placementState: "active",
						createdMs: 1_765_000_000_000,
					},
				});
				const boot = yield* dispatchRunnerBoot(
					{
						mode: "work",
						kind: "thread",
						harness: "native",
						directory: threadDir,
						cwd: worktreeDir,
						threadId,
						hostId,
						expectedPlacementEpoch: 1,
						runnerInstanceId: `rnr_${threadId}`,
						runnerVersion: "1.0.0",
						spawnSecret: "parity-fixture-secret",
						model: "gpt-5.2-codex",
					},
					{
						env: {},
						openJournal: () => Effect.succeed(journal),
						loadNativeWork: createDefaultNativeWorkLoader({
							provider: makeFakeProvider(captured),
							env: {},
							promptSkills: liveDeps.promptSkills,
							...(liveDeps.promptMemory !== undefined
								? { promptMemory: liveDeps.promptMemory }
								: {}),
							promptContext: liveDeps.promptContext,
							repositoryInstructions: liveDeps.repositoryInstructions,
							repositorySkills: liveDeps.repositorySkills,
						}),
					},
				);
				if (boot.mode === "work" && boot.branch === "native") {
					yield* boot.runtime.engine.deliver({
						requestId: `req_${threadId}`,
						kind: "input",
						text: "Parity check turn",
					});
					yield* boot.runtime.engine.runPending();
				}
				yield* journal.finish;
			}),
		),
	);

	return captured[0];
}

async function checkLiveRuntimePromptParity(): Promise<Finding[]> {
	const findings: Finding[] = [];
	const root = mkdtempSync(join(tmpdir(), "hudson-eval-parity-"));
	try {
		const wtA = join(root, "wt-alpha");
		const wtB = join(root, "wt-beta");
		const threadDirA = join(root, "thr-a");
		const threadDirB = join(root, "thr-b");
		mkdirSync(join(wtA, ".git", "worktrees", "wt-beta"), { recursive: true });
		writeFileSync(join(wtA, ".git", "worktrees", "wt-beta", "commondir"), "../..\n");
		mkdirSync(wtB, { recursive: true });
		writeFileSync(join(wtB, ".git"), `gitdir: ${join(wtA, ".git", "worktrees", "wt-beta")}\n`);
		for (const wt of [wtA, wtB]) {
			mkdirSync(join(wt, ".agents", "skills", "parity-skill"), { recursive: true });
			writeFileSync(join(wt, "AGENTS.md"), "Run bun run check before committing.\n");
			writeFileSync(join(wt, "notes.md"), "Follow thread instructions file.\n");
			writeFileSync(
				join(wt, ".agents", "skills", "parity-skill", "SKILL.md"),
				"---\nname: parity-skill\ndescription: Fixture repository skill for runtime parity\n---\nUse parity skill.\n",
			);
		}
		chmodSync(root, 0o700);
		mkdirSync(threadDirA, { recursive: true, mode: 0o700 });
		mkdirSync(threadDirB, { recursive: true, mode: 0o700 });
		chmodSync(threadDirA, 0o700);
		chmodSync(threadDirB, 0o700);

		const standingText = "Standing memory canary: owner prefers concise summaries.";
		const hostId = "hst_01J9PARITY0000000000000001" as HostId;
		const reqA = await bootWorktreeAndCapture(
			wtA,
			threadDirA,
			"thr_01J9PARITY0000000000000001" as ThreadId,
			hostId,
			standingText,
		);
		const reqB = await bootWorktreeAndCapture(
			wtB,
			threadDirB,
			"thr_01J9PARITY0000000000000002" as ThreadId,
			hostId,
			standingText,
		);

		if (!reqA || !reqB) {
			findings.push({
				check: "live-runtime-parity",
				message: "Native work loader failed to emit inference requests for parity fixture",
			});
			return findings;
		}
		const instrA = reqA.instructions ?? "";
		const instrB = reqB.instructions ?? "";
		if (instrA !== instrB) {
			findings.push({
				check: "live-runtime-parity",
				message: "Sibling worktrees produced different static instructions",
			});
		}
		if (!reqA.promptCacheKey || reqA.promptCacheKey !== reqB.promptCacheKey) {
			findings.push({
				check: "live-runtime-parity",
				message: "Sibling worktrees produced different promptCacheKey values",
			});
		}
		if (!instrA.includes("hudson-guide")) {
			findings.push({
				check: "live-runtime-parity",
				message: "Live runtime instructions missing bundled skills (hudson-guide)",
			});
		}
		if (!instrA.includes("<repository-instructions>") || !instrA.includes("AGENTS.md")) {
			findings.push({
				check: "live-runtime-parity",
				message: "Live runtime instructions missing cwd-relative <repository-instructions>",
			});
		}
		if (!instrA.includes("<repository-skills>") || !instrA.includes("parity-skill@workspace")) {
			findings.push({
				check: "live-runtime-parity",
				message: "Live runtime instructions missing <repository-skills>",
			});
		}
		for (const forbidden of [wtA, wtB, "HUDSON_BLOBS", "<current_date", standingText]) {
			if (instrA.includes(forbidden)) {
				findings.push({
					check: "live-runtime-parity",
					message: `Static instructions leaked mutable/worktree token: ${forbidden}`,
				});
			}
		}
		const messagesTextA = reqA.messages
			.map((m) => (typeof m.content === "string" ? m.content : JSON.stringify(m.content)))
			.join("\n");
		for (const expected of [
			wtA,
			"HUDSON_BLOBS",
			"<current_date",
			standingText,
			"Follow thread instructions file.",
		]) {
			if (!messagesTextA.includes(expected)) {
				findings.push({
					check: "live-runtime-parity",
					message: `Persisted leading/context messages missing expected token: ${expected}`,
				});
			}
		}
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
	return findings;
}

export async function runEffortAndLiveParity(): Promise<readonly Finding[]> {
	const [effort, parity] = await Promise.all([
		checkEffortAndUnhobbling(),
		checkLiveRuntimePromptParity(),
	]);
	return [...effort, ...parity];
}
