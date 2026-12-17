import { EXTERNAL_HARNESS_KINDS, type ExternalHarnessKind } from "@hudson/protocol/harness-models";
import * as Effect from "effect/Effect";
import { mapStoreErr } from "../call-support.ts";
import { HostCallError } from "../errors.ts";
import {
	harnessAvailability,
	hasCodexBroker,
	makeHarnessAuth,
	probeHarnesses,
} from "../harness-auth.ts";
import type { SspDeps, SspHandler, SspHandlers } from "./context.ts";
import { ownerOnly } from "./context.ts";
import { callThreadRunner } from "./runner-call.ts";

const isExternal = (value: unknown): value is ExternalHarnessKind =>
	(EXTERNAL_HARNESS_KINDS as readonly unknown[]).includes(value);

const nativeAvailability = (nowMs: number) => ({
	harness: "native",
	status: "ready",
	installed: true,
	enabled: true,
	version: null,
	binarySource: "builtin",
	autonomy: "full_autonomous",
	authMode: "native_siwc",
	requiresInferenceProfile: true,
	auth: { status: "authenticated", canAuthenticate: false },
	models: [],
	defaultModel: null,
	sandboxSupport: { workspace: "native", sealed: "proxy_enforced" },
	probedAt: nowMs,
});

export const makeHarnessHandlers = (deps: SspDeps): SspHandlers => {
	const { agents, identity, layout, options, store, inference } = deps;
	const auth = makeHarnessAuth({ home: layout.home, options: options.harnessDiscoveryOptions });

	const codexBroker = hasCodexBroker({ inference, store });

	const probe = Effect.gen(function* () {
		return yield* probeHarnesses(options.harnessDiscoveryOptions, yield* codexBroker);
	});

	const harnessList: SspHandler = ({ nowMs }) =>
		Effect.gen(function* () {
			const probed = yield* probe;
			return {
				hostId: identity.hostId,
				probedAtMs: nowMs,
				harnesses: [
					nativeAvailability(nowMs),
					...probed.map((entry) => harnessAvailability(entry, nowMs)),
				],
			};
		});

	const harnessProbe: SspHandler = ({ params, nowMs }) =>
		Effect.gen(function* () {
			if (!isExternal(params.harness))
				return yield* new HostCallError({ code: "invalid", message: "Unknown harness" });
			const entry = (yield* probe).find((item) => item.harness === params.harness);
			if (!entry)
				return yield* new HostCallError({ code: "unavailable", message: "Harness not found" });
			return { availability: harnessAvailability(entry, nowMs) };
		});

	const reviewCall =
		(method: "harness.review.dispatch" | "harness.review.dismiss"): SspHandler =>
		({ params, req }) =>
			Effect.gen(function* () {
				const threadId = String(params.threadId ?? "");
				const exists = yield* store
					.read((tx) =>
						tx.get<{ harness: string }>("SELECT harness FROM threads WHERE thread_id=?", threadId),
					)
					.pipe(Effect.mapError(mapStoreErr));
				if (!exists)
					return yield* new HostCallError({ code: "unknown_thread", message: "Unknown thread" });
				if (!isExternal(exists.harness))
					return yield* new HostCallError({
						code: "unsupported",
						message: "Held reviews exist only on external harness threads",
					});
				return yield* callThreadRunner(deps, threadId, method, {
					reviewId: params.reviewId,
					...(method === "harness.review.dispatch"
						? {
								...(typeof params.text === "string" ? { editedText: params.text } : {}),
								...(params.whenBusy === "steer" || params.whenBusy === "followUp"
									? { whenBusy: params.whenBusy }
									: {}),
								deviceId: req.isOwnerSocket ? "owner_socket" : `peer_uid_${req.peerUid}`,
							}
						: {}),
				});
			});

	return {
		"harness.list": harnessList,
		"harness.probe": harnessProbe,
		"harness.auth.start": ownerOnly(({ params, nowMs }) =>
			Effect.gen(function* () {
				if (!isExternal(params.harness))
					return yield* new HostCallError({ code: "invalid", message: "Unknown harness" });
				return yield* auth.start({
					harness: params.harness,
					...(typeof params.profileId === "string"
						? {
								profileId: params.profileId,
								directory: yield* agents.folder(params.harness, params.profileId),
							}
						: {}),
					nowMs,
					codexBroker: params.harness === "codex" && (yield* codexBroker),
				});
			}),
		),
		"harness.auth.complete": ownerOnly(({ params, nowMs }) =>
			auth.complete(
				String(params.attemptId ?? ""),
				typeof params.code === "string" ? params.code : undefined,
				nowMs,
			),
		),
		"harness.auth.cancel": ownerOnly(({ params }) => auth.cancel(String(params.attemptId ?? ""))),
		"harness.review.dispatch": ownerOnly(reviewCall("harness.review.dispatch")),
		"harness.review.dismiss": ownerOnly(reviewCall("harness.review.dismiss")),
	};
};
