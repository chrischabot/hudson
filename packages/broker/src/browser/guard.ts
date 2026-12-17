import type {
	BpBrowserCallOutcome,
	BpCallOutcome,
	NativeBrowserToolName,
} from "@hudson/protocol/bp";
import { hexEncode, randomBytes } from "@hudson/protocol/crypto";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Ref from "effect/Ref";
import { type BrokerFault, brokerPreEffectFault } from "../errors.ts";
import {
	computeFactDigest,
	computeResumeToken,
	evaluatePreSubmitGuard,
	extractPageFact,
	isSubmitLikeTool,
	type PageFactApproval,
} from "../page-facts.ts";
import {
	type BrowserEngineState,
	type BrowserTabRecord,
	GUARD_RESUME_TOKEN_TTL_MS,
} from "./types.ts";
import { binaryFactsCompatible, extractBinaryGuardPause } from "./wire.ts";

function pruneExpiredApprovals(
	map: ReadonlyMap<string, PageFactApproval>,
	now: number,
): Map<string, PageFactApproval> {
	const next = new Map<string, PageFactApproval>();
	for (const [key, entry] of map) {
		if (entry.expiresAt > now) {
			next.set(key, entry);
		}
	}
	return next;
}

export function makeGuardOps(state: BrowserEngineState) {
	const { sidecar, tabsRef, approvalsRef, redact } = state;

	const storeGuardApproval = (input: {
		readonly token: string;
		readonly threadId: string;
		readonly tabId: string;
		readonly callId: string;
		readonly stepIndex: number;
		readonly fact: PageFactApproval["fact"];
		readonly actionKey?: string;
		readonly binaryResumeToken?: string;
	}): Effect.Effect<void> =>
		Effect.gen(function* () {
			const now = yield* Clock.currentTimeMillis;
			yield* Ref.update(approvalsRef, (m) => {
				const next = pruneExpiredApprovals(m, now);
				next.set(input.token, {
					token: input.token,
					resumeToken: input.token,
					threadId: input.threadId,
					tabId: input.tabId,
					session: input.tabId,
					callId: input.callId,
					stepIndex: input.stepIndex,
					fact: input.fact,
					expectedFactDigest: computeFactDigest(input.fact),
					expiresAt: now + GUARD_RESUME_TOKEN_TTL_MS,
					...(input.actionKey !== undefined ? { actionKey: input.actionKey } : {}),
					...(input.binaryResumeToken !== undefined
						? { binaryResumeToken: input.binaryResumeToken }
						: {}),
				});
				return next;
			});
		});

	const consumeGuardApproval = (input: {
		readonly token: string;
		readonly threadId: string;
		readonly tabId: string;
		readonly callId: string;
		readonly stepIndex: number;
		readonly actionKey?: string;
	}): Effect.Effect<PageFactApproval, BrokerFault> =>
		Effect.gen(function* () {
			const now = yield* Clock.currentTimeMillis;
			type ConsumeOutcome =
				| { readonly kind: "missing" }
				| { readonly kind: "mismatch" }
				| { readonly kind: "ok"; readonly entry: PageFactApproval };
			// invariant(03-host-broker §180): bind guard resume tokens to thread, tab, call, step, and expiry and consume them atomically on first use
			const outcome = yield* Ref.modify(
				approvalsRef,
				(m): readonly [ConsumeOutcome, Map<string, PageFactApproval>] => {
					const next = pruneExpiredApprovals(m, now);
					const entry = next.get(input.token);
					if (!entry) {
						return [{ kind: "missing" }, next];
					}
					if (
						entry.threadId !== input.threadId ||
						entry.tabId !== input.tabId ||
						entry.stepIndex !== input.stepIndex ||
						entry.callId !== input.callId ||
						(input.actionKey !== undefined &&
							entry.actionKey !== undefined &&
							entry.actionKey !== input.actionKey)
					) {
						return [{ kind: "mismatch" }, next];
					}
					next.delete(input.token);
					return [{ kind: "ok", entry }, next];
				},
			);
			if (outcome.kind !== "ok") {
				return yield* Effect.fail(
					brokerPreEffectFault(
						"denied",
						{
							reason:
								outcome.kind === "missing"
									? "resume_token_invalid_or_consumed"
									: "resume_token_binding_mismatch",
						},
						"Pre-submit guard resume token is invalid, expired, already consumed, or bound to a different thread/tab/call/step.",
					),
				);
			}
			return outcome.entry;
		});

	const runGuardedTool = (input: {
		readonly threadId: string;
		readonly callId: string;
		readonly tool: NativeBrowserToolName;
		readonly args: Readonly<Record<string, unknown>>;
		readonly tab: BrowserTabRecord;
		readonly profileDir?: string;
		readonly resumeToken?: string;
		readonly stepIndex: number;
	}): Effect.Effect<
		{ readonly result: BpBrowserCallOutcome; readonly body?: Uint8Array<ArrayBuffer> },
		BrokerFault
	> =>
		Effect.gen(function* () {
			if (
				input.args.browser !== undefined &&
				(input.tab.route === "isolated" || input.tab.route === "profile")
			) {
				return yield* Effect.fail(
					brokerPreEffectFault(
						"denied",
						{ reason: "browser_driver_override_denied" },
						"Caller cannot override managed browser driver on isolated or profile routes",
					),
				);
			}
			if (input.tab.userControl)
				return yield* Effect.fail(
					brokerPreEffectFault("conflict", { reason: "owner_has_control" }),
				);
			const actionKey = input.tool;
			const submitLike = isSubmitLikeTool(input.tool, input.args);
			const shouldInspectForGuard = submitLike || input.tool === "type";
			let consumedApproval: PageFactApproval | undefined;
			let forwardBinaryResumeToken: string | undefined;

			if (shouldInspectForGuard) {
				// invariant(03-host-broker §180): always re-read live page evidence on pre-submit and fail closed if unavailable
				const liveEvidence = sidecar.inspectPageEvidence
					? yield* sidecar.inspectPageEvidence(input.tab.tabId)
					: undefined;
				const evidence = liveEvidence ?? input.tab.pageEvidence;
				if (input.resumeToken !== undefined) {
					consumedApproval = yield* consumeGuardApproval({
						token: input.resumeToken,
						threadId: input.threadId,
						tabId: input.tab.tabId,
						callId: input.callId,
						stepIndex: input.stepIndex,
						actionKey,
					});
				}
				if (consumedApproval?.binaryResumeToken !== undefined) {
					forwardBinaryResumeToken = consumedApproval.binaryResumeToken;
				} else if (!evidence) {
					if (submitLike) {
						return {
							result: {
								state: "failed",
								errorClass: "unavailable",
								message:
									"Pre-submit guard could not inspect live page evidence; submit action refused.",
							},
						};
					}
				} else if (submitLike || extractPageFact(evidence) !== undefined) {
					const now = yield* Clock.currentTimeMillis;
					const decision = evaluatePreSubmitGuard({
						session: input.tab.tabId,
						callId: input.callId,
						stepIndex: input.stepIndex,
						evidence,
						threadId: input.threadId,
						nowMs: now,
						actionKey,
						nonce: hexEncode(randomBytes(16)),
						...(consumedApproval !== undefined ? { approved: consumedApproval } : {}),
					});
					if (decision.kind === "guard") {
						yield* storeGuardApproval({
							token: decision.resumeToken,
							threadId: input.threadId,
							tabId: input.tab.tabId,
							callId: input.callId,
							stepIndex: input.stepIndex,
							fact: decision.fact,
							actionKey,
						});
						return {
							result: {
								state: "guard",
								fact: decision.fact,
								...(decision.previous !== undefined ? { previous: decision.previous } : {}),
								resumeToken: decision.resumeToken,
								index: input.stepIndex,
							},
						};
					}
					if (decision.kind === "failed") {
						return {
							result: {
								state: "failed",
								errorClass: "unavailable",
								message: decision.message,
							},
						};
					}
				}
			} else if (input.resumeToken !== undefined) {
				consumedApproval = yield* consumeGuardApproval({
					token: input.resumeToken,
					threadId: input.threadId,
					tabId: input.tab.tabId,
					callId: input.callId,
					stepIndex: input.stepIndex,
					actionKey,
				});
				forwardBinaryResumeToken = consumedApproval.binaryResumeToken;
			}

			const expectedDocGen =
				typeof input.args.docGen === "number" ? input.args.docGen : input.tab.docGen;
			if (expectedDocGen !== input.tab.docGen) {
				return yield* Effect.fail(
					brokerPreEffectFault("conflict", {
						reason: "stale_document_generation",
						expectedDocGen,
						currentDocGen: input.tab.docGen,
					}),
				);
			}

			const resolvedProfileDir = input.profileDir ?? input.tab.profileDir;
			const invokeArgs: Record<string, unknown> =
				forwardBinaryResumeToken !== undefined
					? { ...input.args, resumeToken: forwardBinaryResumeToken }
					: { ...input.args };
			let invoked = yield* sidecar.invokeTool({
				tool: input.tool,
				tabId: input.tab.tabId,
				docGen: input.tab.docGen,
				args: invokeArgs,
				route: input.tab.route,
				driverKey: input.tab.driverKey,
				...(resolvedProfileDir !== undefined ? { profileDir: resolvedProfileDir } : {}),
			});

			// invariant(03-host-broker §180): never report a binary pre-submit guard pause as completed; forward verified single-use approval or propagate guard state
			let binaryPause = extractBinaryGuardPause(invoked.output);
			if (
				binaryPause !== undefined &&
				consumedApproval !== undefined &&
				forwardBinaryResumeToken === undefined
			) {
				if (binaryFactsCompatible(consumedApproval.fact, binaryPause.fact)) {
					invoked = yield* sidecar.invokeTool({
						tool: input.tool,
						tabId: input.tab.tabId,
						docGen: input.tab.docGen,
						args: { ...input.args, resumeToken: binaryPause.resumeToken },
						route: input.tab.route,
						driverKey: input.tab.driverKey,
						...(resolvedProfileDir !== undefined ? { profileDir: resolvedProfileDir } : {}),
					});
					binaryPause = extractBinaryGuardPause(invoked.output);
				} else if (
					binaryPause.fact.kind !== "checkout" ||
					consumedApproval.fact.kind !== "checkout"
				) {
					return {
						result: {
							state: "failed",
							errorClass: "unavailable",
							message:
								"The payment or recipient changed after confirmation. Inspect the page before starting a new batch.",
						},
					};
				}
			}
			if (binaryPause !== undefined) {
				const brokerToken = computeResumeToken(
					input.tab.tabId,
					input.callId,
					input.stepIndex,
					binaryPause.fact,
					hexEncode(randomBytes(16)),
				);
				yield* storeGuardApproval({
					token: brokerToken,
					threadId: input.threadId,
					tabId: input.tab.tabId,
					callId: input.callId,
					stepIndex: input.stepIndex,
					fact: binaryPause.fact,
					actionKey,
					binaryResumeToken: binaryPause.resumeToken,
				});
				return {
					result: {
						state: "guard",
						fact: binaryPause.fact,
						...(consumedApproval !== undefined ? { previous: consumedApproval.fact } : {}),
						resumeToken: brokerToken,
						index: input.stepIndex,
					},
				};
			}

			if (invoked.navigated || invoked.url || invoked.pageEvidence) {
				yield* Ref.update(tabsRef, (m) => {
					const current = m.get(input.tab.tabId);
					if (!current) return m;
					const next = new Map(m);
					next.set(input.tab.tabId, {
						...current,
						url: invoked.url ?? current.url,
						title: invoked.title ?? current.title,
						docGen: invoked.navigated ? current.docGen + 1 : current.docGen,
						...(invoked.pageEvidence !== undefined ? { pageEvidence: invoked.pageEvidence } : {}),
					});
					return next;
				});
			}

			const text = redact(invoked.text ?? JSON.stringify(invoked.output));
			const outcome: BpCallOutcome = {
				state: "completed",
				content: [{ type: "text", text }],
				structured: invoked.output as BpCallOutcome extends { structured?: infer S } ? S : never,
				isError: invoked.isError ?? false,
				untrusted: true,
			};
			return invoked.body !== undefined
				? { result: outcome, body: invoked.body }
				: { result: outcome };
		});

	return {
		storeGuardApproval,
		consumeGuardApproval,
		runGuardedTool,
	};
}
