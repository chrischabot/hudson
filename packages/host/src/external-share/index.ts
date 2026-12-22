import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type * as Scope from "effect/Scope";
import { generateDaemonUlid } from "../call-support.ts";
import { HostCallError } from "../errors.ts";
import type { HostStoreWorkerService } from "../store.ts";
import {
	buildShareApprovalAsk,
	createExternalShareApprovalBroker,
	type ExternalShareApprovalPort,
	type ShareApprovalAsk,
	verifyShareApprovalVerdict,
} from "./approval.ts";
import { publishToByoHttp, revokeByoHttp } from "./byo-http.ts";
import { publishToGithubGist, revokeGithubGist } from "./github-gist.ts";
import { type ExternalShareLedgerRow, makeExternalShareLedger } from "./ledger.ts";
import {
	type ExternalSharePreflightInput,
	type ExternalSharePreflightResult,
	runExternalSharePreflight,
} from "./preflight.ts";
import {
	EXTERNAL_SHARE_REVOKE_GRACE_MS,
	type ExternalShareRevoker,
	makeExternalShareRevoker,
} from "./revoker.ts";

export {
	EXTERNAL_SHARE_REVOKE_GRACE_MS,
	type ExternalShareApprovalPort,
	runExternalSharePreflight,
	type ShareApprovalAsk,
};

interface PublishExternalShareInput extends ExternalSharePreflightInput {
	readonly githubToken?: string | undefined;
	readonly githubApiBaseUrl?: string | undefined;
	readonly byoBearerToken?: string | undefined;
	readonly byoHeaders?: Readonly<Record<string, string>> | undefined;
	readonly approval?: ExternalShareApprovalPort | undefined;
}

interface ExternalShareServiceOptions {
	readonly store: HostStoreWorkerService;
	readonly approval?: ExternalShareApprovalPort | undefined;
	readonly fetchFn?: typeof fetch | undefined;
	readonly defaultGithubToken?: string | undefined;
	readonly defaultByoUrl?: string | undefined;
	readonly defaultByoBearerToken?: string | undefined;
}

export interface ExternalShareServiceApi {
	readonly preflight: (
		input: ExternalSharePreflightInput,
	) => Effect.Effect<ExternalSharePreflightResult, HostCallError>;
	readonly publish: (
		input: PublishExternalShareInput,
	) => Effect.Effect<ExternalShareLedgerRow, HostCallError>;
	readonly setApprovalPort: (approval: ExternalShareApprovalPort | null) => void;
	readonly requestRevoke: (
		shareId: string,
		graceMs?: number,
	) => Effect.Effect<ExternalShareLedgerRow, HostCallError>;
	readonly cancelRevoke: (shareId: string) => Effect.Effect<ExternalShareLedgerRow, HostCallError>;
	readonly revokeNow: (shareId: string) => Effect.Effect<ExternalShareLedgerRow, HostCallError>;
	readonly getShare: (
		shareId: string,
	) => Effect.Effect<ExternalShareLedgerRow | undefined, HostCallError>;
	readonly listShares: (
		sourceId?: string,
	) => Effect.Effect<readonly ExternalShareLedgerRow[], HostCallError>;
}

export class ExternalShareService extends Context.Service<
	ExternalShareService,
	ExternalShareServiceApi
>()("@hudson/host/ExternalShareService") {}

export function makeExternalShareService(
	options: ExternalShareServiceOptions,
): Effect.Effect<ExternalShareServiceApi, never, Scope.Scope> {
	return Effect.gen(function* () {
		const scope = yield* Effect.scope;
		const ledger = makeExternalShareLedger(options.store);
		const approvalBroker = createExternalShareApprovalBroker(options.approval);
		const targetMeta = new Map<
			string,
			{
				readonly githubToken?: string | undefined;
				readonly githubApiBaseUrl?: string | undefined;
				readonly targetUrl?: string | undefined;
				readonly allowInsecureLocalhost?: boolean | undefined;
				readonly byoBearerToken?: string | undefined;
				readonly byoHeaders?: Readonly<Record<string, string>> | undefined;
			}
		>();

		const revoker: ExternalShareRevoker = yield* makeExternalShareRevoker({
			ledger,
			scope,
			remoteRevoke: (row) => {
				if (!row.externalId) return Effect.void;
				const meta = targetMeta.get(row.shareId);
				if (row.targetKind === "github-gist") {
					const token = meta?.githubToken ?? options.defaultGithubToken;
					if (!token) {
						return Effect.fail(
							new HostCallError({
								code: "not_authorised",
								message: "Missing GitHub token to revoke published gist.",
							}),
						);
					}
					return revokeGithubGist({
						token,
						externalId: row.externalId,
						...(meta?.githubApiBaseUrl ? { apiBaseUrl: meta.githubApiBaseUrl } : {}),
						...(options.fetchFn ? { fetchFn: options.fetchFn } : {}),
					}).pipe(
						Effect.mapError((e) => new HostCallError({ code: "unavailable", message: e.message })),
					);
				}
				const endpointUrl = meta?.targetUrl ?? options.defaultByoUrl ?? row.externalUrl ?? "";
				if (!endpointUrl) {
					return Effect.fail(
						new HostCallError({
							code: "invalid",
							message: "Missing BYO HTTP endpoint URL for share revocation.",
						}),
					);
				}
				return revokeByoHttp({
					endpointUrl,
					externalId: row.externalId,
					...(row.revokeUrl ? { revokeUrl: row.revokeUrl } : {}),
					...((meta?.byoBearerToken ?? options.defaultByoBearerToken)
						? { bearerToken: meta?.byoBearerToken ?? options.defaultByoBearerToken }
						: {}),
					...(meta?.byoHeaders ? { headers: meta.byoHeaders } : {}),
					...(meta?.allowInsecureLocalhost !== undefined
						? { allowInsecureLocalhost: meta.allowInsecureLocalhost }
						: {}),
					...(options.fetchFn ? { fetchFn: options.fetchFn } : {}),
				}).pipe(
					Effect.mapError((e) => new HostCallError({ code: "unavailable", message: e.message })),
				);
			},
		});

		const runPreflight = (
			input: ExternalSharePreflightInput,
		): Effect.Effect<ExternalSharePreflightResult, HostCallError> =>
			Effect.gen(function* () {
				const prior =
					input.priorAudience !== undefined
						? input.priorAudience
						: (yield* ledger
								.findActiveForSource(input.sourceId, input.targetKind)
								.pipe(
									Effect.mapError(
										(e) => new HostCallError({ code: "unavailable", message: e.message }),
									),
								))?.audience;
				return yield* runExternalSharePreflight({
					...input,
					...(prior !== undefined ? { priorAudience: prior } : {}),
				}).pipe(
					Effect.mapError(
						(e) =>
							new HostCallError({
								code:
									e.code === "ssrf_blocked" || e.code === "secret_detected"
										? "forbidden"
										: "invalid",
								message: e.message,
							}),
					),
				);
			});

		const publish: ExternalShareServiceApi["publish"] = (input) =>
			Effect.gen(function* () {
				const preflightResult = yield* runPreflight(input);
				const nowMs = yield* Clock.currentTimeMillis;
				const shareId = `shr_${generateDaemonUlid(nowMs)}`;
				const ask = buildShareApprovalAsk({
					shareId,
					sourceType: input.sourceType,
					sourceId: input.sourceId,
					artifactDigest: input.artifactDigest,
					preflight: preflightResult,
				});
				const approvalPort = input.approval ?? approvalBroker.port;
				const verdict = yield* approvalPort
					.requestApproval(ask)
					.pipe(
						Effect.mapError((e) => new HostCallError({ code: "forbidden", message: e.message })),
					);
				const { approvalReceiptId } = yield* verifyShareApprovalVerdict(ask, verdict).pipe(
					Effect.mapError((e) => new HostCallError({ code: "forbidden", message: e.message })),
				);

				yield* ledger
					.reservePending({
						shareId,
						sourceType: input.sourceType,
						sourceId: input.sourceId,
						artifactDigest: input.artifactDigest,
						targetKind: preflightResult.targetKind,
						targetLabel: preflightResult.targetLabel,
						audience: preflightResult.audience,
						payloadSha256: preflightResult.payloadSha256,
						approvalReceiptId,
					})
					.pipe(
						Effect.mapError((e) => new HostCallError({ code: "unavailable", message: e.message })),
					);

				targetMeta.set(shareId, {
					githubToken: input.githubToken,
					githubApiBaseUrl: input.githubApiBaseUrl,
					targetUrl: input.targetUrl,
					allowInsecureLocalhost: input.allowInsecureLocalhost,
					byoBearerToken: input.byoBearerToken,
					byoHeaders: input.byoHeaders,
				});

				if (preflightResult.targetKind === "github-gist") {
					const token = input.githubToken ?? options.defaultGithubToken;
					if (!token) {
						yield* ledger.markFailed(shareId, "Missing GitHub token").pipe(Effect.ignore);
						return yield* new HostCallError({
							code: "not_authorised",
							message: "GitHub Gist publish requires an authenticated token.",
						});
					}
					const published = yield* publishToGithubGist({
						token,
						description: input.description ?? input.title,
						audience: preflightResult.audience,
						files: preflightResult.files,
						...(input.githubApiBaseUrl ? { apiBaseUrl: input.githubApiBaseUrl } : {}),
						...(options.fetchFn ? { fetchFn: options.fetchFn } : {}),
					}).pipe(
						Effect.tapError((e) => ledger.markFailed(shareId, e.message).pipe(Effect.ignore)),
						Effect.mapError((e) => new HostCallError({ code: "unavailable", message: e.message })),
					);
					const updated = yield* ledger
						.markPublished({
							shareId,
							externalId: published.externalId,
							externalUrl: published.externalUrl,
						})
						.pipe(
							Effect.mapError(
								(e) => new HostCallError({ code: "unavailable", message: e.message }),
							),
						);
					if (!updated) {
						return yield* new HostCallError({
							code: "unavailable",
							message: "Failed to record published gist in external share ledger.",
						});
					}
					return updated;
				}

				const endpointUrl = input.targetUrl ?? options.defaultByoUrl;
				if (!endpointUrl) {
					yield* ledger.markFailed(shareId, "Missing BYO HTTP URL").pipe(Effect.ignore);
					return yield* new HostCallError({
						code: "invalid",
						message: "BYO HTTP publish requires targetUrl.",
					});
				}
				const published = yield* publishToByoHttp({
					shareId,
					endpointUrl,
					...((input.byoBearerToken ?? options.defaultByoBearerToken)
						? { bearerToken: input.byoBearerToken ?? options.defaultByoBearerToken }
						: {}),
					...(input.byoHeaders ? { headers: input.byoHeaders } : {}),
					title: input.title,
					audience: preflightResult.audience,
					payloadSha256: preflightResult.payloadSha256,
					files: preflightResult.files,
					...(input.allowInsecureLocalhost !== undefined
						? { allowInsecureLocalhost: input.allowInsecureLocalhost }
						: {}),
					...(options.fetchFn ? { fetchFn: options.fetchFn } : {}),
				}).pipe(
					Effect.tapError((e) => ledger.markFailed(shareId, e.message).pipe(Effect.ignore)),
					Effect.mapError((e) => new HostCallError({ code: "unavailable", message: e.message })),
				);
				const updated = yield* ledger
					.markPublished({
						shareId,
						externalId: published.externalId,
						externalUrl: published.externalUrl,
						...(published.revokeUrl ? { revokeUrl: published.revokeUrl } : {}),
					})
					.pipe(
						Effect.mapError((e) => new HostCallError({ code: "unavailable", message: e.message })),
					);
				if (!updated) {
					return yield* new HostCallError({
						code: "unavailable",
						message: "Failed to record published BYO HTTP share in ledger.",
					});
				}
				return updated;
			});

		return {
			preflight: runPreflight,
			publish,
			setApprovalPort: approvalBroker.setHandler,
			requestRevoke: revoker.scheduleRevoke,
			cancelRevoke: revoker.cancelRevoke,
			revokeNow: revoker.revokeNow,
			getShare: (shareId) =>
				ledger
					.getShare(shareId)
					.pipe(
						Effect.mapError((e) => new HostCallError({ code: "unavailable", message: e.message })),
					),
			listShares: (sourceId) =>
				ledger
					.listShares(sourceId)
					.pipe(
						Effect.mapError((e) => new HostCallError({ code: "unavailable", message: e.message })),
					),
		};
	});
}

export function ExternalShareServiceLive(
	options: ExternalShareServiceOptions,
): Layer.Layer<ExternalShareService> {
	return Layer.effect(ExternalShareService, makeExternalShareService(options));
}
