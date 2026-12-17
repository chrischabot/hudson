import { makeSyntheticThreadKey } from "@hudson/client";
import {
	buildHostHaltPacket,
	buildInteractionAnswerPacket,
	buildQuestionnaireSubmitIntent,
	createQuestionnaireState,
	type FirstThreadSubmitInput,
	type QuestionnaireState,
	type SettingsScreenId,
	setQuestionnaireAnswer,
	type TrackedForegroundSubmission,
} from "@hudson/ui-logic";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Redacted from "effect/Redacted";
import type { McpQuestionnaire } from "../mcp-questions.ts";
import { roomLinkTarget } from "../workspace-views.ts";
import type { ShellControllerRuntime } from "./controller-context.ts";
import {
	buildStrictThreadSubmitPayload,
	decodeStrictSspParams,
	normalizeSspDigestId,
	normalizeSspUlidId,
	normalizeThreadCreatePayload,
} from "./ssp-helpers.ts";

export function createControllerAccountActions(runtime: ShellControllerRuntime) {
	const {
		scope,
		options,
		persistence,
		receipts,
		history,
		state,
		notify,
		nextIntentId,
		flushOutbox,
	} = runtime;

	const refreshUiReceipts = () =>
		Effect.gen(function* () {
			for (const thread of Object.values(state.workspace.threads)) {
				const tracked = thread.lastReceipt;
				if (
					!tracked ||
					!["queued", "sending", "uncertain"].includes(thread.lastReceiptStatus ?? "")
				)
					continue;
				const receipt = yield* persistence.getUiReceipt(
					scope,
					tracked.operationKind,
					tracked.targetKey,
					tracked.requestId,
				);
				const current = state.workspace.threads[thread.threadId];
				if (
					!receipt ||
					current?.lastReceipt?.requestId !== tracked.requestId ||
					current.lastReceipt.revision >= receipt.revision
				)
					continue;
				state.workspace = {
					...state.workspace,
					threads: {
						...state.workspace.threads,
						[thread.threadId]: {
							...current,
							lastReceipt: receipt,
							lastReceiptStatus: receipt.status,
						},
					},
				};
				notify();
				if (
					thread.threadId === "_new_" &&
					receipt.operationKind === "thread.create" &&
					receipt.status === "applied" &&
					receipt.createdId &&
					state.workspace.activeThreadId === "_new_"
				) {
					const { _new_: _created, ...threads } = state.workspace.threads;
					state.workspace = { ...state.workspace, threads };
					const next = yield* history.replace(`/t/${encodeURIComponent(receipt.createdId)}`);
					runtime.syncBrowserHistory("replace", next);
					runtime.syncHistory(next);
					notify();
				}
			}
		});

	const commitToolSecret = (hostId: string) =>
		Effect.gen(function* () {
			const name = (state.workspace.settings.toolSecretName ?? "GITHUB_TOKEN").trim();
			if (name === "") {
				state.workspace = {
					...state.workspace,
					settings: {
						...state.workspace.settings,
						lastSavedScreen: undefined,
						lastReceiptStatus: undefined,
						errorMessage: "Give the secret a name, such as GITHUB_TOKEN.",
					},
				};
				notify();
				return null;
			}
			const secret = state.stagedToolSecret;
			state.stagedToolSecret = undefined;
			const finish = (outcome: { readonly errorMessage?: string }) => {
				state.workspace = {
					...state.workspace,
					settings: {
						...state.workspace.settings,
						toolSecretField: (state.workspace.settings.toolSecretField ?? 0) + 1,
						lastSavedScreen: outcome.errorMessage === undefined ? "tools" : undefined,
						lastReceiptStatus: outcome.errorMessage === undefined ? "applied" : undefined,
						errorMessage: outcome.errorMessage,
					},
				};
				notify();
				return null;
			};
			if (secret === undefined || Redacted.value(secret) === "") {
				return finish({ errorMessage: "Enter the secret value to save it." });
			}
			if (options.toolSecretPort === undefined) {
				return finish({
					errorMessage:
						"Secrets go straight to the host, which is not connected. Reconnect and enter the secret again.",
				});
			}
			// invariant(BP05-3.1/B2): tool secrets are write-only; plaintext never enters workspace state, the outbox or receipts
			const secretBytes = new TextEncoder().encode(Redacted.value(secret));
			const attempt = yield* Effect.exit(
				options.toolSecretPort.setToolSecret(hostId, name, secretBytes),
			);
			secretBytes.fill(0);
			return finish(
				Exit.isSuccess(attempt)
					? {}
					: {
							errorMessage:
								"The host could not save this secret. Reconnect and enter the secret again.",
						},
			);
		});

	const devicePatch = (screenId: SettingsScreenId) => {
		const s = state.workspace.settings;
		switch (screenId) {
			case "general":
				return { followUp: s.followUp };
			case "appearance":
				return { theme: s.themePreference, textSize: s.textSize };
			case "notifications":
				return { notifications: { enabled: s.notificationsEnabled, sound: s.notificationSound } };
			default:
				return undefined;
		}
	};

	const commitSettingsScreen = (screenId: SettingsScreenId) =>
		Effect.gen(function* () {
			if (screenId === "tools") {
				yield* commitToolSecret(state.workspace.settings.hostId);
				return;
			}
			const patch = devicePatch(screenId);
			if (patch === undefined) return;
			const saved = yield* Effect.exit(runtime.services.devicePrefs.save(patch));
			state.workspace = {
				...state.workspace,
				settings: {
					...state.workspace.settings,
					lastSavedScreen: screenId,
					lastReceiptStatus: Exit.isSuccess(saved) ? "applied" : "failed",
					errorMessage: Exit.isSuccess(saved)
						? undefined
						: "This device could not save these settings. Check device storage and try again.",
				},
			};
			notify();
		});

	const submitQuestionnaire = (
		qState: QuestionnaireState,
		clientIntentId: string,
		revision = 0,
		planRevision?: number,
		mcp?: McpQuestionnaire,
	) =>
		Effect.gen(function* () {
			const intent = yield* buildQuestionnaireSubmitIntent(qState, clientIntentId);
			const reply = mcp
				? (yield* Effect.tryPromise({
						try: () => import("../mcp-questions.ts"),
						catch: () => ({
							code: "mcp_answer",
							message: "The form could not load. Retry to send your answer.",
						}),
					})).mcpReply(mcp, qState.answers)
				: undefined;
			if (reply?.error) return yield* Effect.fail({ code: "mcp_answer", message: reply.error });
			const sspThreadId = normalizeSspUlidId("thr_", qState.threadId);
			const sspInteractionId = normalizeSspUlidId("int_", qState.interactionId);
			const sspHostId = normalizeSspDigestId("host_", qState.hostId);
			const packet = yield* buildInteractionAnswerPacket({
				hostId: sspHostId,
				threadId: sspThreadId,
				interactionId: sspInteractionId,
				displayedRevision: revision,
				currentRevision: revision,
				alreadyAnswered: false,
				...(reply?.resolution
					? { resolution: reply.resolution }
					: planRevision !== undefined &&
							(qState.answers.plan_decision === "approve" ||
								qState.answers.plan_decision === "reject" ||
								qState.answers.plan_decision === "request_changes")
						? {
								resolution: qState.answers.plan_decision,
								planRevision,
								...(typeof qState.answers.plan_feedback === "string"
									? { feedback: qState.answers.plan_feedback }
									: {}),
							}
						: { resolution: "answer" as const }),
				answerPayload: qState.answers,
			});
			const strictParams = yield* decodeStrictSspParams("interaction.answer", packet.params);
			const commit = yield* receipts.submitDurableIntent({
				...intent,
				hostId: sspHostId,
				payload: strictParams,
			});
			const thread = state.workspace.threads[qState.threadId];
			if (thread?.questionnaire !== undefined) {
				state.workspace = {
					...state.workspace,
					threads: {
						...state.workspace.threads,
						[qState.threadId]: {
							...thread,
							lastReceipt: commit.receipt,
							lastReceiptStatus: commit.receipt.status,
							questionnaire: {
								...thread.questionnaire,
								error: undefined,
								submitting: false,
								receiptStatus: commit.receipt.status,
							},
						},
					},
				};
				notify();
			}
			return commit;
		});

	return {
		refreshUiReceipts,
		commitSettingsScreen,
		submitQuestionnaire,
		submitThreadQuestionnaire: (interactionId: string) =>
			Effect.gen(function* () {
				const matchingThread = Object.values(state.workspace.threads).find(
					(t) => t.questionnaire?.interactionId === interactionId,
				);
				const qData = matchingThread?.questionnaire;
				if (matchingThread === undefined || qData === undefined) return null;
				const { hostId, threadId } = matchingThread;
				let qState = createQuestionnaireState({
					hostId,
					threadId,
					interactionId: qData.interactionId,
					steps: qData.questions.map((q) => ({
						id: q.id,
						title: q.title,
						fields: [
							{
								id: q.id,
								label: q.title,
								kind: q.kind,
								required: q.required === true,
								...(q.options !== undefined ? { options: q.options.map((o) => o.value) } : {}),
							},
						],
					})),
				});
				for (const [qId, val] of Object.entries(qData.answers)) {
					if (val.multi !== undefined) {
						qState = setQuestionnaireAnswer(qState, qId, val.multi);
					} else if (typeof val.single === "string") {
						qState = setQuestionnaireAnswer(qState, qId, val.single);
					} else if (typeof val.text === "string") {
						qState = setQuestionnaireAnswer(qState, qId, val.text);
					}
				}
				const commitExit = yield* Effect.exit(
					submitQuestionnaire(
						qState,
						nextIntentId(`questionnaire-${interactionId}`),
						qData.revision,
						qData.planRevision,
						qData.mcp,
					),
				);
				if (Exit.isFailure(commitExit)) {
					const failure = Cause.squash(commitExit.cause);
					const errMsg =
						typeof failure === "object" &&
						failure !== null &&
						"code" in failure &&
						failure.code === "mcp_answer" &&
						"message" in failure &&
						typeof failure.message === "string"
							? failure.message
							: typeof failure === "object" &&
									failure !== null &&
									"code" in failure &&
									failure.code === "validation_failed"
								? "Answer every question first."
								: "This answer could not be saved on this device. Try again.";
					if (matchingThread?.questionnaire !== undefined) {
						state.workspace = {
							...state.workspace,
							threads: {
								...state.workspace.threads,
								[matchingThread.threadId]: {
									...matchingThread,
									questionnaire: {
										...matchingThread.questionnaire,
										error: errMsg,
										submitting: false,
									},
								},
							},
						};
						notify();
					}
					return null;
				}
				yield* flushOutbox;
				return commitExit.value;
			}),
		submitFirstThreadDraft: (input: FirstThreadSubmitInput) =>
			Effect.gen(function* () {
				const rawText =
					input.payload !== null &&
					typeof input.payload === "object" &&
					!Array.isArray(input.payload) &&
					"text" in input.payload &&
					typeof (input.payload as Readonly<Record<string, unknown>>).text === "string"
						? ((input.payload as Readonly<Record<string, unknown>>).text as string).trim()
						: "";
				const strictPayload = yield* normalizeThreadCreatePayload(input.payload);
				const result = yield* receipts.submitFirstThreadDraft({
					...input,
					payload: strictPayload,
				});
				if (rawText.length > 0) {
					const dependentSubmitPayload = yield* buildStrictThreadSubmitPayload({
						threadId: input.localId,
						text: rawText,
						whenBusy: "steer",
					});
					yield* receipts.submitDurableIntent({
						clientIntentId: nextIntentId("first-thread-submit"),
						hostId: input.hostId,
						threadId: null,
						localId: input.localId,
						operationKind: "thread.message",
						targetKey: makeSyntheticThreadKey(null, input.localId),
						payload: dependentSubmitPayload,
					});
				}
				return result;
			}),
		resolveFirstThreadOutcome: (
			tracked: TrackedForegroundSubmission,
			requestId: string,
			targetKey: string,
		) =>
			Effect.gen(function* () {
				const stored = yield* persistence.getUiReceipt(
					scope,
					"thread.create",
					targetKey,
					requestId,
				);
				if (stored === null) return null;
				const decision = yield* receipts.resolveFirstThreadOutcome(tracked, stored);
				if (decision.action === "navigate") {
					const next = yield* history.push(decision.href);
					runtime.syncBrowserHistory("push", next);
					runtime.syncHistory(next);
				} else if (decision.action === "rollback") {
					const next = yield* history.replace(decision.restoreHref);
					runtime.syncBrowserHistory("replace", next);
					runtime.syncHistory(next);
				}
				return decision;
			}),
		openPairingLink: (link: string) =>
			Effect.sync(() => {
				const target = roomLinkTarget(link);
				const win = state.attachedWindow ?? options.rootDocument?.defaultView ?? null;
				if (target === undefined || win === null) {
					state.workspace = {
						...state.workspace,
						pair: {
							link,
							error: "Paste the full room link, including the part after #room=.",
						},
					};
					notify();
					return;
				}
				const here = new URL(win.location.href);
				win.location.assign(target.href);
				if (
					here.origin === target.origin &&
					here.pathname + here.search === target.pathname + target.search
				)
					win.location.reload();
			}),
		haltHost: (hostId: string) =>
			Effect.gen(function* () {
				const hostItem = state.workspace.hosts.find((item) => item.host.hostId === hostId);
				const nextHalted = !(hostItem?.halted ?? false);
				const pkt = yield* buildHostHaltPacket({
					hostId,
					accountId: scope.accountId,
					haltCascadeRevision: state.actionSeq + 1,
					ownerSurfaceAuthenticated: true,
					scope: "host",
					set: nextHalted,
				});
				const commit = yield* receipts.submitDurableIntent({
					clientIntentId: nextIntentId(`host-halt-${hostId}`),
					hostId,
					threadId: null,
					operationKind: "mutation",
					targetKey: `${pkt.method}:${hostId}`,
					payload: yield* decodeStrictSspParams(pkt.method, pkt.params),
				});
				state.workspace = {
					...state.workspace,
					hosts: state.workspace.hosts.map((item) =>
						item.host.hostId === hostId
							? { ...item, halted: nextHalted, lastReceiptStatus: commit.receipt.status }
							: item,
					),
				};
				notify();
				yield* flushOutbox;
				return commit;
			}),
		haltAccount: (set: boolean) =>
			Effect.gen(function* () {
				if (options.accountMail === undefined)
					return yield* Effect.fail(
						new Error("This device is not enrolled in an account, so it cannot reach every host."),
					);
				const { sendAccountHalt } = yield* Effect.promise(
					() => import("@hudson/client/account-halt"),
				);
				const sent = yield* sendAccountHalt({
					...options.accountMail,
					set,
					revision: yield* Clock.currentTimeMillis,
				});
				const delivered = new Map(
					sent.filter((r) => r.delivery !== "refused").map((r) => [r.hostId, r.delivery]),
				);
				state.workspace = {
					...state.workspace,
					hosts: state.workspace.hosts.map((item) => {
						const delivery = delivered.get(item.host.hostId);
						return delivery === undefined
							? item
							: { ...item, halted: set, lastReceiptStatus: delivery };
					}),
				};
				notify();
				return sent;
			}),
		stageToolSecret: (value: string) => {
			state.stagedToolSecret = Redacted.make(value);
		},
	};
}
