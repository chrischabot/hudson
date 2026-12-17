import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import { brokerFault, brokerPreEffectFault } from "../errors.ts";
import { storeWebsiteDocument } from "../website-store.ts";
import type { BrowserEngineService, BrowserEngineState, BrowserTabRecord } from "./types.ts";
import { extractEvalPayload } from "./wire.ts";

const selector = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(4096));
const RecordedStep = Schema.Union([
	Schema.Struct({ kind: Schema.Literal("navigation"), url: Schema.String }),
	Schema.Struct({ kind: Schema.Literal("click"), selector }),
	Schema.Struct({ kind: Schema.Literal("check"), selector, checked: Schema.Boolean }),
	Schema.Struct({ kind: Schema.Literal("select"), selector }),
	Schema.Struct({
		kind: Schema.Literal("fill"),
		selector,
		sensitive: Schema.optionalKey(Schema.Literals(["password", "card", "code"])),
		redacted: Schema.optionalKey(Schema.Boolean),
	}),
]);

export const WebsiteRecording = Schema.Struct({
	startedUrl: Schema.String,
	endedUrl: Schema.String,
	steps: Schema.Array(RecordedStep).check(Schema.isMinLength(1), Schema.isMaxLength(499)),
});

function checkedUrl(raw: string) {
	const url = new URL(raw);
	if (
		!["http:", "https:"].includes(url.protocol) ||
		url.username ||
		url.password ||
		url.search ||
		url.hash
	)
		throw new Error("Unsupported recording URL");
	return url.href;
}

function sanitizeRecording(data: unknown) {
	const parsed = Schema.decodeUnknownSync(WebsiteRecording)(data);
	return {
		startedUrl: checkedUrl(parsed.startedUrl),
		endedUrl: checkedUrl(parsed.endedUrl),
		steps: parsed.steps.map((step) => {
			if (step.kind === "navigation") return { kind: step.kind, url: checkedUrl(step.url) };
			if (step.kind === "fill") {
				if (step.redacted && !step.sensitive) throw new Error("Unclassified private input");
				return {
					kind: step.kind,
					selector: step.selector,
					redacted: true,
					...(step.sensitive ? { sensitive: step.sensitive } : {}),
				};
			}
			return step;
		}),
	};
}

export function makeRecordingOps(
	state: BrowserEngineState,
	requireOwnedTab: BrowserEngineService["requireOwnedTab"],
) {
	const control = (tab: BrowserTabRecord, begin: boolean, reason: string) =>
		Effect.gen(function* () {
			const changed = yield* Ref.modify(state.tabsRef, (tabs) => {
				const current = tabs.get(tab.tabId);
				if (
					!current ||
					current.ownerThreadId !== tab.ownerThreadId ||
					(begin && (current.userControl || current.docGen !== tab.docGen))
				)
					return [false, tabs];
				return [true, new Map(tabs).set(tab.tabId, { ...current, userControl: begin })];
			});
			if (!changed && begin)
				return yield* Effect.fail(
					brokerPreEffectFault("conflict", { reason: "tab_busy_or_changed" }),
				);
			const timestampMs = yield* Clock.currentTimeMillis;
			if (changed)
				yield* state.liveView.publishControl({
					seq: timestampMs,
					tabId: tab.tabId,
					kind: begin ? "handoff_begin" : "handoff_end",
					reason,
					timestampMs,
				});
		});
	const interact = (
		tab: BrowserTabRecord,
		tool: "demonstrate" | "handoff",
		message: string,
		timeoutSeconds?: number,
	) =>
		Effect.acquireUseRelease(
			control(tab, true, tool),
			() =>
				Effect.gen(function* () {
					const reply = yield* state.sidecar.invokeTool({
						tool,
						tabId: tab.tabId,
						docGen: tab.docGen,
						route: tab.route,
						driverKey: tab.driverKey,
						...(tab.profileDir !== undefined ? { profileDir: tab.profileDir } : {}),
						args: { message, ...(timeoutSeconds !== undefined ? { timeoutSeconds } : {}) },
					});
					const data = extractEvalPayload(reply.output);
					const status = data?.outcome;
					if (status === "continued" && !reply.isError) return { outcome: status, data };
					if (status === "closed" || status === "cancelled" || status === "timeout")
						return { outcome: status, data: undefined };
					return yield* Effect.fail(
						brokerFault(
							"unavailable",
							{ reason: `${tool}_unavailable` },
							{ message: `The browser did not return a valid ${tool} result.` },
						),
					);
				}),
			() => control(tab, false, tool).pipe(Effect.orDie),
		);
	const handoff: BrowserEngineService["handoff"] = (params) =>
		Effect.gen(function* () {
			const tab = yield* requireOwnedTab(params.threadId, params.session);
			if (params.url && new URL(params.url).href !== tab.url)
				return yield* Effect.fail(
					brokerPreEffectFault("conflict", { reason: "handoff_url_changed" }),
				);
			if (params.phase === "begin" && params.message) {
				const { outcome } = yield* interact(tab, "handoff", params.message, params.timeoutSeconds);
				return { result: { outcome, liveView: `browser/${tab.tabId}` } };
			}
			const begin = params.phase === "begin";
			yield* control(tab, begin, params.reason);
			return {
				result: begin ? { liveView: `browser/${tab.tabId}` } : { changed: "owner_handed_back" },
			};
		});
	const demonstrate: BrowserEngineService["demonstrate"] = (params) =>
		Effect.gen(function* () {
			const tab = yield* requireOwnedTab(params.threadId, params.tab);
			const key = state.options?.masterKey;
			if (!key)
				return yield* Effect.fail(
					brokerPreEffectFault("unavailable", { reason: "recording_key_missing" }),
				);
			if (
				(params.profile && params.profile !== tab.profileName) ||
				(params.target &&
					!["auto", tab.route, ...(tab.profileName ? [`profile:${tab.profileName}`] : [])].includes(
						params.target,
					))
			)
				return yield* Effect.fail(
					brokerPreEffectFault("denied", { reason: "recording_target_mismatch" }),
				);
			const { outcome, data } = yield* interact(
				tab,
				"demonstrate",
				params.message ?? params.instructions ?? "",
				params.timeoutSeconds,
			);
			if (!data || (Array.isArray(data.steps) && data.steps.length === 0)) {
				const status = data ? "empty" : outcome;
				return {
					result: {
						tab: tab.tabId,
						outcome: status,
						steps: [],
						summary: [`No recording saved (${status}).`],
					},
				};
			}
			const recording = yield* Effect.try({
				try: () => sanitizeRecording(data),
				catch: () =>
					brokerFault(
						"invalid",
						{ reason: "unsupported_recording" },
						{
							message:
								"Recording rejected. Use plain HTTP(S) pages without query strings or fragments, and at most 499 supported actions.",
						},
					),
			});
			const demonstration = yield* storeWebsiteDocument(
				state.ledger,
				key,
				params.threadId,
				"recording",
				recording,
			);
			return {
				result: {
					tab: tab.tabId,
					outcome: "recorded",
					demonstration,
					startedUrl: recording.startedUrl,
					steps: recording.steps,
					summary: recording.steps.map((step, i) => `${i}. ${step.kind}`),
				},
			};
		});
	return { handoff, demonstrate };
}
