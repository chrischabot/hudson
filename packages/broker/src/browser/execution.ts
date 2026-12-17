import type {
	BpBrowserCallOutcome,
	BpCallOutcome,
	NativeBrowserToolName,
} from "@hudson/protocol/bp";
import { derivedKey, hexEncode, randomBytes } from "@hudson/protocol/crypto";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import { brokerPreEffectFault } from "../errors.ts";
import {
	computeResumeToken,
	evaluatePreSubmitGuard,
	extractPageFact,
	isSubmitLikeCommand,
	isSubmitLikeTool,
	type PageFactApproval,
} from "../page-facts.ts";
import { parseBrowserBatchStep } from "./batch-parser.ts";
import { extractionArguments } from "./extract.ts";
import type { makeGuardOps } from "./guard.ts";
import type { makeTabOps } from "./tabs.ts";
import { type BrowserEngineService, type BrowserEngineState, NATIVE_TOOL_SET } from "./types.ts";
import { binaryFactsCompatible, extractBinaryGuardPause } from "./wire.ts";

export function makeExecutionOps(
	state: BrowserEngineState,
	deps: Pick<
		ReturnType<typeof makeTabOps>,
		"resolveRoute" | "ensureProfileLease" | "ensureTab" | "tabs" | "status"
	> &
		ReturnType<typeof makeGuardOps>,
) {
	const { ledger, options, sidecar, redact } = state;

	const call: BrowserEngineService["call"] = (params) =>
		Effect.gen(function* () {
			if (!NATIVE_TOOL_SET.has(params.tool)) {
				return yield* Effect.fail(
					brokerPreEffectFault(
						"not_found",
						{ tool: params.tool },
						`Unknown browser tool: ${params.tool}`,
					),
				);
			}
			const tool = params.tool as NativeBrowserToolName;
			if (tool === "tabs") {
				const rawArgs = (params.arguments ?? params.args ?? {}) as Readonly<
					Record<string, unknown>
				>;
				const actionRaw = typeof rawArgs.action === "string" ? rawArgs.action : "list";
				if (actionRaw !== "new" && actionRaw !== "close" && actionRaw !== "list") {
					return yield* Effect.fail(
						brokerPreEffectFault("invalid", {
							reason: "unsupported_tabs_action",
							action: actionRaw,
						}),
					);
				}
				const rawTabs = Array.isArray(rawArgs.tabs)
					? rawArgs.tabs.filter(
							(item): item is string | number =>
								typeof item === "string" || typeof item === "number",
						)
					: undefined;
				const rawAllowedOrigins = Array.isArray(rawArgs.allowedOrigins)
					? rawArgs.allowedOrigins.filter((item): item is string => typeof item === "string")
					: undefined;
				const rawTab =
					typeof rawArgs.tab === "string" || typeof rawArgs.tab === "number"
						? rawArgs.tab
						: params.tab;
				return yield* deps.tabs({
					threadId: params.threadId,
					callId: params.callId,
					action: actionRaw,
					...(params.target !== undefined ? { target: params.target } : {}),
					...(params.profile !== undefined ? { profile: params.profile } : {}),
					...(typeof rawArgs.url === "string" ? { url: rawArgs.url } : {}),
					...(typeof rawArgs.id === "string" ? { id: rawArgs.id } : {}),
					...(typeof rawArgs.group === "string" ? { group: rawArgs.group } : {}),
					...(rawAllowedOrigins !== undefined ? { allowedOrigins: rawAllowedOrigins } : {}),
					...(typeof rawArgs.readOnly === "boolean" ? { readOnly: rawArgs.readOnly } : {}),
					...(typeof rawArgs.keepVisible === "boolean" ? { keepVisible: rawArgs.keepVisible } : {}),
					...(typeof rawArgs.keepOpen === "boolean" ? { keepOpen: rawArgs.keepOpen } : {}),
					...(typeof rawArgs.browser === "string" ? { browser: rawArgs.browser } : {}),
					...(typeof rawArgs.newWindow === "boolean" ? { newWindow: rawArgs.newWindow } : {}),
					...(typeof rawArgs.windowOf === "string" || typeof rawArgs.windowOf === "number"
						? { windowOf: rawArgs.windowOf }
						: {}),
					...(rawTab !== undefined ? { tab: rawTab } : {}),
					...(rawTabs !== undefined ? { tabs: rawTabs } : {}),
				});
			}
			if (tool === "status") {
				const statusRes = yield* deps.status({ threadId: params.threadId });
				return {
					result: {
						state: "completed",
						content: [{ type: "text", text: JSON.stringify(statusRes.result) }],
						structured: statusRes.result as BpCallOutcome extends { structured?: infer S }
							? S
							: never,
						isError: false,
						untrusted: true,
					},
				};
			}
			const routeInfo = yield* deps.resolveRoute(params.threadId, params.target, params.profile);
			if (
				routeInfo.route === "remote_owner_chrome" &&
				routeInfo.remoteMachineId &&
				options?.remoteRouter
			) {
				const remote = yield* options.remoteRouter.callRemote<BpBrowserCallOutcome>({
					machineId: routeInfo.remoteMachineId,
					threadId: params.threadId,
					method: "browser.call",
					params,
				});
				if (remote.kind === "ok") {
					return remote.body !== undefined
						? { result: remote.result, body: remote.body }
						: { result: remote.result };
				}
				if (remote.kind === "offline_before_send") {
					return yield* Effect.fail(
						brokerPreEffectFault("unavailable", {
							reason: "remote_offline_before_send",
							machineId: remote.machineId,
						}),
					);
				}
				if (remote.kind === "remote_refusal") {
					return yield* Effect.fail(
						brokerPreEffectFault("denied", {
							reason: "remote_refusal",
							machineId: remote.machineId,
							detail: remote.reason,
						}),
					);
				}
				return {
					result: {
						state: "unknown",
						message: `Remote browser delivery to ${remote.machineId} was ambiguous: ${remote.reason}`,
					},
				};
			}

			const lease =
				routeInfo.route === "profile" && routeInfo.profileName
					? yield* deps.ensureProfileLease(routeInfo.profileName, params.threadId, params.callId)
					: undefined;

			const tab = yield* deps.ensureTab({
				threadId: params.threadId,
				...(params.tab !== undefined ? { tabRef: params.tab } : {}),
				route: routeInfo.route,
				...(routeInfo.profileName !== undefined ? { profileName: routeInfo.profileName } : {}),
				...(lease !== undefined ? { profileDir: lease.workingDir } : {}),
			});

			if (params.expectedTab !== undefined && String(params.expectedTab) !== tab.tabId) {
				return { result: { state: "restarted", session: tab.tabId, tab: tab.tabId } };
			}

			return yield* deps.runGuardedTool({
				threadId: params.threadId,
				callId: params.callId,
				tool,
				args: (params.arguments ?? params.args ?? {}) as Readonly<Record<string, unknown>>,
				tab,
				...(lease !== undefined ? { profileDir: lease.workingDir } : {}),
				...(params.resumeToken !== undefined ? { resumeToken: params.resumeToken } : {}),
				stepIndex: 0,
			});
		});

	const execute: BrowserEngineService["execute"] = (params) =>
		call({
			threadId: params.threadId,
			callId: params.callId,
			tool: "execute",
			args: { code: params.code },
			...(params.tab !== undefined ? { tab: params.tab } : {}),
			...(params.target !== undefined ? { target: params.target } : {}),
			...(params.profile !== undefined ? { profile: params.profile } : {}),
			...(params.resumeToken !== undefined ? { resumeToken: params.resumeToken } : {}),
			...(params.timeoutMs !== undefined ? { timeoutMs: params.timeoutMs } : {}),
		});

	const runBatch: BrowserEngineService["runBatch"] = (params, paramsDigest) =>
		Effect.gen(function* () {
			// invariant(03-host-broker §164): verify browser driver availability before recording any running batch step
			yield* sidecar.version();
			const routeInfo = yield* deps.resolveRoute(params.threadId, params.session, undefined);
			const tab = yield* deps.ensureTab({
				threadId: params.threadId,
				...(params.session !== undefined ? { tabRef: params.session } : {}),
				route: routeInfo.route,
			});
			if (params.expectedSession && params.expectedSession !== tab.tabId) {
				return { result: { state: "restarted", session: tab.tabId } };
			}

			const completedSteps: {
				readonly index: number;
				readonly session: string;
				readonly output: unknown;
				readonly isError: boolean;
			}[] = [];

			let batchResumeConsumed = false;
			for (let index = 0; index < params.commands.length; index++) {
				const line = params.commands[index] ?? "";
				const stepKey = derivedKey(
					"hudson/broker/browser-batch",
					params.threadId,
					params.callId,
					String(index),
				);
				const prior = ledger.db
					.query<{ params_digest: string; state: string; result_json: string | null }, [string]>(
						"SELECT params_digest, state, result_json FROM broker_browser_step WHERE step_key = ?",
					)
					.get(stepKey);

				if (prior) {
					if (prior.params_digest !== paramsDigest) {
						return yield* Effect.fail(brokerPreEffectFault("conflict", { stepIndex: index }));
					}
					if (prior.state === "completed" && prior.result_json !== null) {
						const parsed = JSON.parse(prior.result_json) as {
							index: number;
							session: string;
							output: unknown;
							isError: boolean;
						};
						completedSteps.push(parsed);
						if (parsed.isError) break;
						continue;
					}
					// invariant(03-host-broker §164): never reissue an ambiguous running browser mutation on reconnect
					return {
						result: {
							state: "unknown",
							message: `Browser command ${index + 1} has an unknown outcome. Check the page before repeating it.`,
							completed: completedSteps,
							unknownIndex: index,
						},
					};
				}

				const parsedStep = parseBrowserBatchStep(line);
				const verb = parsedStep.verb;
				if (!NATIVE_TOOL_SET.has(verb)) {
					return yield* Effect.fail(
						brokerPreEffectFault(
							"invalid",
							{ reason: "invalid_arguments", verb, stepIndex: index },
							`Unknown browser batch verb: ${verb || "(empty)"}`,
						),
					);
				}
				const toolName = verb as NativeBrowserToolName;
				const stepArgs = parsedStep.args;

				if (
					stepArgs.browser !== undefined &&
					(tab.route === "isolated" || tab.route === "profile")
				) {
					return yield* Effect.fail(
						brokerPreEffectFault(
							"denied",
							{ reason: "browser_driver_override_denied", stepIndex: index },
							"Caller cannot override managed browser driver on isolated or profile routes",
						),
					);
				}

				if (toolName === "status" || toolName === "tabs") {
					const ts = yield* Clock.currentTimeMillis;
					yield* ledger.withTx((db) => {
						db.query(
							`INSERT INTO broker_browser_step (
								step_key, thread_id, call_id, step_index, params_digest, state, updated_at
							) VALUES (?, ?, ?, ?, ?, 'running', ?)`,
						).run(stepKey, params.threadId, params.callId, index, paramsDigest, ts);
					});
					const localRes =
						toolName === "status"
							? yield* deps
									.status({ threadId: params.threadId })
									.pipe(Effect.map((r) => ({ output: r.result as unknown, isError: false })))
							: yield* deps
									.tabs({
										threadId: params.threadId,
										callId: params.callId,
										action:
											stepArgs.action === "new" ||
											stepArgs.action === "close" ||
											stepArgs.action === "list"
												? stepArgs.action
												: "list",
										...(typeof stepArgs.url === "string" ? { url: stepArgs.url } : {}),
										...(typeof stepArgs.tab === "string" || typeof stepArgs.tab === "number"
											? { tab: stepArgs.tab }
											: {}),
									})
									.pipe(
										Effect.map((r) => ({
											output: r.result.state === "completed" ? r.result.structured : r.result,
											isError: r.result.state === "completed" ? r.result.isError : true,
										})),
									);
					const stepRecord = {
						index,
						session: tab.tabId,
						output: localRes.output,
						isError: localRes.isError,
					};
					const doneTs = yield* Clock.currentTimeMillis;
					yield* ledger.withTx((db) => {
						db.query(
							`UPDATE broker_browser_step
							SET state = 'completed', result_json = ?, updated_at = ?
							WHERE step_key = ?`,
						).run(JSON.stringify(stepRecord), doneTs, stepKey);
					});
					completedSteps.push(stepRecord);
					if (stepRecord.isError) break;
					continue;
				}

				const actionKey = `batch:${toolName}`;
				const submitLike = isSubmitLikeCommand(line) || isSubmitLikeTool(toolName, stepArgs);
				const shouldInspectForGuard = submitLike || toolName === "type";
				let batchApproval: PageFactApproval | undefined;
				let batchForwardBinaryToken: string | undefined;

				if (shouldInspectForGuard) {
					const liveEvidence = sidecar.inspectPageEvidence
						? yield* sidecar.inspectPageEvidence(tab.tabId)
						: undefined;
					const evidence = liveEvidence ?? tab.pageEvidence;
					const batchResumeToken =
						!batchResumeConsumed &&
						(params.resumeAfter === undefined || params.resumeAfter === index)
							? params.resumeDigest
							: undefined;
					if (batchResumeToken !== undefined) {
						batchApproval = yield* deps.consumeGuardApproval({
							token: batchResumeToken,
							threadId: params.threadId,
							tabId: tab.tabId,
							callId: params.callId,
							stepIndex: index,
							actionKey,
						});
						batchResumeConsumed = true;
					}
					if (batchApproval?.binaryResumeToken !== undefined) {
						batchForwardBinaryToken = batchApproval.binaryResumeToken;
					} else if (!evidence) {
						if (submitLike) {
							return {
								result: {
									state: "failed",
									errorClass: "unavailable",
									message:
										"Pre-submit guard could not inspect live page evidence; batch submit refused.",
								},
							};
						}
					} else if (submitLike || extractPageFact(evidence) !== undefined) {
						const now = yield* Clock.currentTimeMillis;
						const guard = evaluatePreSubmitGuard({
							session: tab.tabId,
							callId: params.callId,
							stepIndex: index,
							evidence,
							threadId: params.threadId,
							nowMs: now,
							actionKey,
							nonce: hexEncode(randomBytes(16)),
							...(batchApproval !== undefined ? { approved: batchApproval } : {}),
						});
						if (guard.kind === "guard") {
							yield* deps.storeGuardApproval({
								token: guard.resumeToken,
								threadId: params.threadId,
								tabId: tab.tabId,
								callId: params.callId,
								stepIndex: index,
								fact: guard.fact,
								actionKey,
							});
							return {
								result: {
									state: "guard",
									index,
									fact: guard.fact,
									...(guard.previous !== undefined ? { previous: guard.previous } : {}),
									resumeToken: guard.resumeToken,
									partial: {
										state: "completed",
										content: [{ type: "text", text: JSON.stringify(completedSteps) }],
										structured: { commands: completedSteps, session: tab.tabId },
										isError: false,
										untrusted: true,
									},
								},
							};
						}
						if (guard.kind === "failed") {
							return {
								result: {
									state: "failed",
									errorClass: "unavailable",
									message: guard.message,
								},
							};
						}
					}
				}

				const ts = yield* Clock.currentTimeMillis;
				// invariant(03-host-broker §164): persist step running BEFORE sending to browser driver
				yield* ledger.withTx((db) => {
					db.query(
						`INSERT INTO broker_browser_step (
							step_key, thread_id, call_id, step_index, params_digest, state, updated_at
						) VALUES (?, ?, ?, ?, ?, 'running', ?)`,
					).run(stepKey, params.threadId, params.callId, index, paramsDigest, ts);
				});

				const invokeStepArgs: Record<string, unknown> =
					batchForwardBinaryToken !== undefined
						? { ...stepArgs, resumeToken: batchForwardBinaryToken }
						: { ...stepArgs };
				let stepResult = yield* Effect.result(
					sidecar.invokeTool({
						tool: toolName,
						tabId: tab.tabId,
						docGen: tab.docGen,
						args: invokeStepArgs,
						route: tab.route,
						driverKey: tab.driverKey,
						...(tab.profileDir !== undefined ? { profileDir: tab.profileDir } : {}),
					}),
				);

				if (stepResult._tag === "Failure") {
					return {
						result: {
							state: "unknown",
							message: `Browser command ${index + 1} failed after send; outcome is unknown.`,
							completed: completedSteps,
							unknownIndex: index,
						},
					};
				}

				let batchBinaryPause = extractBinaryGuardPause(stepResult.success.output);
				if (
					batchBinaryPause !== undefined &&
					batchApproval !== undefined &&
					batchForwardBinaryToken === undefined
				) {
					if (binaryFactsCompatible(batchApproval.fact, batchBinaryPause.fact)) {
						stepResult = yield* Effect.result(
							sidecar.invokeTool({
								tool: toolName,
								tabId: tab.tabId,
								docGen: tab.docGen,
								args: { ...stepArgs, resumeToken: batchBinaryPause.resumeToken },
								route: tab.route,
								driverKey: tab.driverKey,
								...(tab.profileDir !== undefined ? { profileDir: tab.profileDir } : {}),
							}),
						);
						if (stepResult._tag === "Failure") {
							return {
								result: {
									state: "unknown",
									message: `Browser command ${index + 1} failed after send; outcome is unknown.`,
									completed: completedSteps,
									unknownIndex: index,
								},
							};
						}
						batchBinaryPause = extractBinaryGuardPause(stepResult.success.output);
					} else if (
						batchBinaryPause.fact.kind !== "checkout" ||
						batchApproval.fact.kind !== "checkout"
					) {
						yield* ledger.withTx((db) => {
							db.query("DELETE FROM broker_browser_step WHERE step_key = ?").run(stepKey);
						});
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

				if (batchBinaryPause !== undefined) {
					yield* ledger.withTx((db) => {
						db.query("DELETE FROM broker_browser_step WHERE step_key = ?").run(stepKey);
					});
					const brokerToken = computeResumeToken(
						tab.tabId,
						params.callId,
						index,
						batchBinaryPause.fact,
						hexEncode(randomBytes(16)),
					);
					yield* deps.storeGuardApproval({
						token: brokerToken,
						threadId: params.threadId,
						tabId: tab.tabId,
						callId: params.callId,
						stepIndex: index,
						fact: batchBinaryPause.fact,
						actionKey,
						binaryResumeToken: batchBinaryPause.resumeToken,
					});
					return {
						result: {
							state: "guard",
							index,
							fact: batchBinaryPause.fact,
							...(batchApproval !== undefined ? { previous: batchApproval.fact } : {}),
							resumeToken: brokerToken,
							partial: {
								state: "completed",
								content: [{ type: "text", text: JSON.stringify(completedSteps) }],
								structured: { commands: completedSteps, session: tab.tabId },
								isError: false,
								untrusted: true,
							},
						},
					};
				}

				const stepRecord = {
					index,
					session: tab.tabId,
					output: stepResult.success.output,
					isError: stepResult.success.isError ?? false,
				};
				const doneTs = yield* Clock.currentTimeMillis;
				yield* ledger.withTx((db) => {
					db.query(
						`UPDATE broker_browser_step
						SET state = 'completed', result_json = ?, updated_at = ?
						WHERE step_key = ?`,
					).run(JSON.stringify(stepRecord), doneTs, stepKey);
				});
				completedSteps.push(stepRecord);
				if (stepRecord.isError) break;
			}

			return {
				result: {
					state: "completed",
					content: [{ type: "text", text: JSON.stringify(completedSteps) }],
					structured: { commands: completedSteps, session: tab.tabId },
					isError: completedSteps.some((s) => s.isError),
					untrusted: true,
				},
			};
		});

	const extract: BrowserEngineService["extract"] = (params) =>
		Effect.gen(function* () {
			const tab = yield* deps.ensureTab({
				threadId: params.threadId,
				...(params.session !== undefined ? { tabRef: params.session } : {}),
				route: "isolated",
			});
			const request = extractionArguments(params.schema, params.selector);
			if (!request)
				return yield* brokerPreEffectFault(
					"invalid",
					{},
					"Specify a CSS selector when extracting a page selection.",
				);
			const res = yield* sidecar.invokeTool({
				...request,
				tabId: tab.tabId,
				docGen: tab.docGen,
				route: tab.route,
				driverKey: tab.driverKey,
				...(tab.profileDir !== undefined ? { profileDir: tab.profileDir } : {}),
			});
			return {
				result: {
					state: "completed",
					content: [{ type: "text", text: redact(res.text ?? JSON.stringify(res.output)) }],
					structured: res.output as BpCallOutcome extends { structured?: infer S } ? S : never,
					isError: res.isError ?? false,
					untrusted: true,
				},
			};
		});

	return {
		call,
		execute,
		runBatch,
		extract,
	};
}
