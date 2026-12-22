import type {
	ProtectedSessionRecord,
	ProtectedSessionStoreService,
} from "@hudson/inference/credstore";
import { makeProtectedSessionStore } from "@hudson/inference/credstore";
import {
	deriveProfileId,
	makeSignInService,
	OPENAI_PLAN_SCOPE,
	SIGNIN_ATTEMPT_LIFETIME_MS,
} from "@hudson/inference/siwc";
import { isSubscriptionToken, OPENAI_ISSUER } from "@hudson/inference/types";
import { canonicalBytes } from "@hudson/protocol/canonical";
import {
	base64UrlDecode,
	base64UrlEncode,
	type P256PublicJwk,
	p256JwkToPublicKey,
	p256Sign,
	p256Verify,
	sha256,
} from "@hudson/protocol/crypto";
import { hpkeOpen, hpkeSeal } from "@hudson/protocol/hpke";
import {
	HostId,
	InferenceProfileId,
	RequestId,
	SessionId,
	SignInAttemptId,
} from "@hudson/protocol/ids";
import { mintUuidv7 } from "@hudson/shared/identity";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import { verifyHostAdmission } from "./enrollment.ts";
import { HostCallError } from "./errors.ts";
import type { HostIdentityRecord } from "./identity.ts";
import { makeEdgeSession } from "./uplink.ts";

const TRANSFER_INFO = "hudson/session-transfer/v1";
const ACK_DOMAIN = "hudson/session-transfer/ack/v1";
const IMPORT_PREFIX = "inference_transfer:";

export interface TransferUplink {
	readonly controlOrigin: string;
	readonly accountId: string;
	readonly hostPrincipalId?: string;
	readonly jurisdiction?: "default" | "eu";
}

interface TransferRegistration {
	readonly issuer: typeof OPENAI_ISSUER;
	readonly profileId: typeof InferenceProfileId.Type;
	readonly clientId: string;
	readonly subject: string;
	readonly emailHint?: string;
}

interface Destination {
	readonly hostId: typeof HostId.Type;
	readonly kx: P256PublicJwk;
	readonly sig: P256PublicJwk;
}

interface Offer {
	readonly state: "sealed";
	readonly transferId: string;
	readonly destination: typeof HostId.Type;
	readonly profileId: typeof InferenceProfileId.Type;
	readonly registration: TransferRegistration;
	readonly enc: string;
	readonly sealed: string;
}

interface Held {
	readonly transferId: string;
	readonly accountId: string;
	readonly destination: Destination;
	readonly startedAtMs: number;
	sessionRef?: typeof SessionId.Type;
	offer?: Offer;
}

const TransferStart = Schema.Struct({
	destination: HostId,
	mode: Schema.Literals(["first", "returning"]),
	profileId: Schema.optionalKey(InferenceProfileId),
	label: Schema.optionalKey(Schema.NonEmptyString),
	avoidPorts: Schema.optionalKey(Schema.Array(Schema.Int)),
});

const Registration = Schema.Struct({
	issuer: Schema.Literal(OPENAI_ISSUER),
	profileId: InferenceProfileId,
	clientId: Schema.NonEmptyString,
	subject: Schema.NonEmptyString,
	emailHint: Schema.optionalKey(Schema.NonEmptyString),
});

const SessionImport = Schema.Struct({
	enc: Schema.NonEmptyString,
	sealed: Schema.NonEmptyString,
	registration: Schema.optionalKey(Registration),
});

const Acknowledge = Schema.Struct({
	attemptId: SignInAttemptId,
	acknowledgement: Schema.Struct({
		profileId: InferenceProfileId,
		generation: Schema.Literal(1),
		sig: Schema.NonEmptyString,
	}),
});

const TransferredRecord = Schema.Struct({
	transferId: Schema.NonEmptyString,
	source: HostId,
	record: Schema.Struct({
		profileId: InferenceProfileId,
		issuer: Schema.Literal(OPENAI_ISSUER),
		clientId: Schema.NonEmptyString,
		accountSubject: Schema.NonEmptyString,
		accessToken: Schema.NonEmptyString,
		refreshToken: Schema.NonEmptyString,
		tokenId: Schema.NullOr(Schema.String),
		email: Schema.optionalKey(Schema.String),
		displayName: Schema.optionalKey(Schema.String),
		scopes: Schema.Array(Schema.String),
		expiresAtMs: Schema.Int,
		earliestRefreshAtMs: Schema.NullOr(Schema.Int),
		obtainedAtMs: Schema.Int,
	}),
});

const ImportReceipt = Schema.Struct({
	profileId: InferenceProfileId,
	sig: Schema.String,
});

const invalid = (message: string) => new HostCallError({ code: "invalid", message });
const forbidden = (message: string) => new HostCallError({ code: "forbidden", message });

const decode =
	<S extends Schema.Top>(schema: S, message: string) =>
	(value: unknown) =>
		Schema.decodeUnknownEffect(schema)(value).pipe(
			Effect.mapError(() => invalid(message)),
		) as Effect.Effect<S["Type"], HostCallError>;

const ackMessage = (fields: {
	readonly transferId: string;
	readonly destination: string;
	readonly profileId: string;
	readonly sealed: string;
}) =>
	canonicalBytes({
		domain: ACK_DOMAIN,
		transferId: fields.transferId,
		destination: fields.destination,
		profileId: fields.profileId,
		digest: base64UrlEncode(sha256(base64UrlDecode(fields.sealed))),
		generation: 1,
	});

const sealAad = (accountId: string, destination: string) =>
	canonicalBytes({ domain: TRANSFER_INFO, accountId, destination });

interface InferenceTransferDeps {
	readonly identity: HostIdentityRecord;
	readonly uplink: TransferUplink | undefined;
	readonly sessionStore: ProtectedSessionStoreService;
	readonly registration: (
		profileId: typeof InferenceProfileId.Type,
	) => Effect.Effect<TransferRegistration | undefined, HostCallError>;
	readonly readKv: (key: string) => Effect.Effect<unknown, HostCallError>;
	readonly deleteKv?: (key: string) => Effect.Effect<void>;
	readonly install: (
		record: ProtectedSessionRecord,
		receipt: { readonly key: string; readonly value: unknown },
	) => Effect.Effect<void, HostCallError>;
	readonly admit: (
		profileId: typeof InferenceProfileId.Type,
		requestId: typeof RequestId.Type,
	) => Effect.Effect<void, HostCallError>;
	readonly forget: (
		profileId: typeof InferenceProfileId.Type,
		sessionRef: typeof SessionId.Type,
	) => Effect.Effect<void>;
	readonly nextId: (prefix: "att" | "ses") => string;
}

export function makeInferenceTransfer(deps: InferenceTransferDeps) {
	return Effect.gen(function* () {
		const { identity } = deps;
		const held = yield* Ref.make(new Map<string, Held>());
		const memory = yield* makeProtectedSessionStore({ mode: "process-memory" }).pipe(
			Effect.mapError(
				(error) => new HostCallError({ code: "unavailable", message: error.message }),
			),
		);
		const digest = Uint8Array.from(
			sha256(
				new TextEncoder().encode(`hudson/ext-agent-host-id/v1:${identity.signingKeyThumbprint}`),
			).subarray(0, 16),
		);
		digest[6] = ((digest[6] ?? 0) & 0x0f) | 0x50;
		digest[8] = ((digest[8] ?? 0) & 0x3f) | 0x80;
		const hex = Array.from(digest, (b) => b.toString(16).padStart(2, "0")).join("");
		const hostThumbprint = `urn:uuid:${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
		const signIn = yield* makeSignInService({
			sessionStore: memory,
			agentName: "Hudson",
			hostThumbprint,
			nextAttemptId: () => Schema.decodeUnknownSync(SignInAttemptId)(deps.nextId("att")),
			nextSessionRef: () => Schema.decodeUnknownSync(SessionId)(deps.nextId("ses")),
			onEvent: (event) =>
				event.type === "completed"
					? Ref.update(held, (map) => {
							const entry = map.get(event.attemptId);
							if (entry) entry.sessionRef = event.sessionRef;
							return map;
						})
					: Effect.void,
		}).pipe(
			Effect.mapError(
				(error) => new HostCallError({ code: "unavailable", message: error.message }),
			),
		);

		const enrolled = () =>
			deps.uplink
				? Effect.succeed(deps.uplink)
				: Effect.fail(
						forbidden(
							"Sealed session transfer moves a subscription between hosts enrolled in one account; this host is not enrolled.",
						),
					);

		const membership = Effect.gen(function* () {
			const uplink = yield* enrolled();
			const session = makeEdgeSession({
				controlOrigin: uplink.controlOrigin,
				accountId: uplink.accountId,
				principalId: uplink.hostPrincipalId ?? identity.principalId,
				dpopPublicKey: identity.signingPublicJwk,
				dpopSigner: identity.signingPrivateKey,
				...(uplink.jurisdiction !== undefined ? { jurisdiction: uplink.jurisdiction } : {}),
			});
			const response = yield* session.authorizedFetch({
				method: "GET",
				path: `/v1/accounts/${encodeURIComponent(uplink.accountId)}/log`,
			});
			if (!response.ok)
				return yield* new HostCallError({
					code: "unavailable",
					message: `Membership log unavailable (HTTP ${response.status})`,
				});
			const body = yield* Effect.tryPromise({
				try: () => response.json() as Promise<{ readonly entries?: readonly unknown[] }>,
				catch: () => invalid("Malformed membership log"),
			});
			const state = yield* verifyHostAdmission(
				identity,
				uplink.accountId,
				uplink.controlOrigin,
				body.entries ?? [],
				Math.floor((yield* Clock.currentTimeMillis) / 1000),
			);
			return { uplink, state };
		});

		const destinationOf = (hostId: typeof HostId.Type) =>
			Effect.gen(function* () {
				if (hostId === identity.hostId)
					return yield* invalid("A transfer needs a destination other than this host.");
				const { uplink, state } = yield* membership;
				const nowSeconds = Math.floor((yield* Clock.currentTimeMillis) / 1000);
				const member = [...state.principals.values()].find(
					(candidate) =>
						candidate.record.kind === "host" &&
						candidate.record.hostId === hostId &&
						candidate.revoked === undefined &&
						(candidate.record.notAfter === null || candidate.record.notAfter > nowSeconds),
				);
				if (!member?.record.kx)
					return yield* new HostCallError({
						code: "not_found",
						message: "The destination is not a current host of this account.",
					});
				return {
					accountId: uplink.accountId,
					destination: {
						hostId,
						kx: member.record.kx,
						sig: member.record.sig,
					} satisfies Destination,
				};
			});

		const expire = Effect.gen(function* () {
			const now = yield* Clock.currentTimeMillis;
			const stale = [...(yield* Ref.get(held)).entries()].filter(
				([, entry]) => now - entry.startedAtMs > SIGNIN_ATTEMPT_LIFETIME_MS,
			);
			for (const [attemptId, entry] of stale) {
				if (entry.sessionRef) yield* memory.delete(entry.sessionRef).pipe(Effect.ignore);
				yield* Ref.update(held, (map) => {
					map.delete(attemptId);
					return map;
				});
			}
		});

		const owned = (attemptId: typeof SignInAttemptId.Type) =>
			Effect.gen(function* () {
				yield* expire;
				const entry = (yield* Ref.get(held)).get(attemptId);
				if (!entry)
					return yield* new HostCallError({
						code: "not_found",
						message: "No transfer is waiting on that sign-in attempt.",
					});
				return entry;
			});

		const start = (params: unknown, requestId: string) =>
			Effect.gen(function* () {
				yield* expire;
				const input = yield* decode(TransferStart, "Invalid transfer request.")(params);
				if ((input.mode === "returning") !== (input.profileId !== undefined))
					return yield* invalid("A returning transfer names its profile; a first one does not.");
				const { accountId, destination } = yield* destinationOf(input.destination);
				const registration = input.profileId
					? yield* deps.registration(input.profileId)
					: undefined;
				if (input.profileId && !registration)
					return yield* invalid("That profile has no registration on this host.");
				const transferId = yield* mintUuidv7;
				const result = yield* signIn
					.start({
						surface: "cli",
						mode: input.mode,
						listen: "loopback",
						requestId: yield* decode(RequestId, "Invalid request id.")(requestId),
						...(input.label ? { label: input.label } : {}),
						...(input.avoidPorts ? { avoidPorts: input.avoidPorts } : {}),
						...(registration
							? {
									clientId: registration.clientId,
									expectedSubject: registration.subject,
									profileId: registration.profileId,
								}
							: {}),
					})
					.pipe(
						Effect.mapError(
							(error) =>
								new HostCallError({
									code: "unavailable",
									message: `Transfer sign-in failed to start (${error.code}).`,
								}),
						),
					);
				if (result.port === undefined) {
					yield* signIn.cancel(result.attemptId).pipe(Effect.ignore);
					return yield* invalid("Transfer sign-in needs a loopback callback port.");
				}
				yield* Ref.update(held, (map) =>
					map.set(result.attemptId, {
						transferId,
						accountId,
						destination,
						startedAtMs: result.expiresAtMs - SIGNIN_ATTEMPT_LIFETIME_MS,
					}),
				);
				return {
					attemptId: result.attemptId,
					transferId,
					authUrl: result.authUrl,
					port: result.port,
					expiresAt: result.expiresAtMs,
				};
			});

		const seal = (params: unknown) =>
			Effect.gen(function* () {
				const { attemptId } = yield* decode(
					Schema.Struct({ attemptId: SignInAttemptId }),
					"Invalid transfer seal request.",
				)(params);
				const entry = yield* owned(attemptId);
				if (entry.offer) return entry.offer;
				const attempt = yield* signIn.getAttempt(attemptId);
				if (attempt.phase === "pending" || attempt.phase === "exchanging")
					return { state: "pending" as const };
				if (attempt.phase !== "completed" || !entry.sessionRef)
					return yield* new HostCallError({
						code: "conflict",
						message: `Transfer sign-in ended without a session (${attempt.errorCode ?? attempt.phase}).`,
					});
				const record = yield* memory
					.read(entry.sessionRef)
					.pipe(Effect.mapError((error) => invalid(error.message)));
				if (
					!record?.accessToken ||
					!record.refreshToken ||
					record.issuer !== OPENAI_ISSUER ||
					!record.scopes.includes(OPENAI_PLAN_SCOPE)
				)
					return yield* forbidden("The signed-in account has no subscription session to transfer.");
				const plaintext = canonicalBytes({
					transferId: entry.transferId,
					source: identity.hostId,
					record: {
						profileId: record.profileId,
						issuer: record.issuer,
						clientId: record.clientId,
						accountSubject: record.accountSubject,
						accessToken: record.accessToken,
						refreshToken: record.refreshToken,
						tokenId: record.tokenId,
						...(record.email !== undefined ? { email: record.email } : {}),
						...(record.displayName !== undefined ? { displayName: record.displayName } : {}),
						scopes: record.scopes,
						expiresAtMs: record.expiresAtMs,
						earliestRefreshAtMs: record.earliestRefreshAtMs,
						obtainedAtMs: record.obtainedAtMs,
					},
				});
				const box = yield* hpkeSeal({
					recipientPublicKey: yield* Effect.try({
						try: () => p256JwkToPublicKey(entry.destination.kx),
						catch: () => invalid("The destination's key-exchange key is malformed."),
					}),
					info: TRANSFER_INFO,
					aad: sealAad(entry.accountId, entry.destination.hostId),
					plaintext,
				}).pipe(
					Effect.mapError(() => invalid("The session could not be sealed to the destination.")),
					Effect.ensuring(Effect.sync(() => plaintext.fill(0))),
				);
				const offer: Offer = {
					state: "sealed",
					transferId: entry.transferId,
					destination: entry.destination.hostId,
					profileId: record.profileId,
					registration: {
						issuer: OPENAI_ISSUER,
						profileId: record.profileId,
						clientId: record.clientId,
						subject: record.accountSubject,
						...(record.email !== undefined ? { emailHint: record.email } : {}),
					},
					enc: base64UrlEncode(box.enc),
					sealed: base64UrlEncode(box.ciphertext),
				};
				entry.offer = offer;
				return offer;
			});

		const acknowledge = (params: unknown) =>
			Effect.gen(function* () {
				const { attemptId, acknowledgement } = yield* decode(
					Acknowledge,
					"Invalid transfer acknowledgement.",
				)(params);
				const entry = yield* owned(attemptId);
				const offer = entry.offer;
				if (!offer) return yield* invalid("The transfer has not been sealed yet.");
				const signature = yield* Effect.try({
					try: () => base64UrlDecode(acknowledgement.sig),
					catch: () => invalid("Malformed acknowledgement signature."),
				});
				if (
					acknowledgement.profileId !== offer.profileId ||
					signature.length !== 64 ||
					!p256Verify(
						entry.destination.sig,
						ackMessage({
							transferId: offer.transferId,
							destination: offer.destination,
							profileId: offer.profileId,
							sealed: offer.sealed,
						}),
						signature,
					)
				)
					return yield* forbidden("The destination did not sign for this transfer.");
				if (entry.sessionRef) yield* memory.delete(entry.sessionRef).pipe(Effect.ignore);
				yield* Ref.update(held, (map) => {
					map.delete(attemptId);
					return map;
				});
				return { profileId: offer.profileId };
			});

		const cancel = (attemptId: typeof SignInAttemptId.Type) =>
			Effect.gen(function* () {
				const entry = (yield* Ref.get(held)).get(attemptId);
				if (!entry) return false;
				yield* signIn.cancel(attemptId).pipe(Effect.ignore);
				if (entry.sessionRef) yield* memory.delete(entry.sessionRef).pipe(Effect.ignore);
				yield* Ref.update(held, (map) => {
					map.delete(attemptId);
					return map;
				});
				return true;
			});

		const importSession = (params: unknown, requestId: string) =>
			Effect.gen(function* () {
				const uplink = yield* enrolled();
				const input = yield* decode(SessionImport, "Invalid session import.")(params);
				const opened = yield* hpkeOpen({
					recipientKey: identity.kxPrivateKey,
					info: TRANSFER_INFO,
					aad: sealAad(uplink.accountId, identity.hostId),
					box: {
						enc: yield* Effect.try({
							try: () => base64UrlDecode(input.enc),
							catch: () => invalid("Malformed sealed session."),
						}),
						ciphertext: yield* Effect.try({
							try: () => base64UrlDecode(input.sealed),
							catch: () => invalid("Malformed sealed session."),
						}),
					},
				}).pipe(
					Effect.mapError(() => forbidden("The sealed session was not addressed to this host.")),
				);
				const transferred = yield* Effect.try({
					try: () => JSON.parse(new TextDecoder().decode(opened)) as unknown,
					catch: () => invalid("Malformed sealed session."),
				}).pipe(
					Effect.flatMap(decode(TransferredRecord, "Malformed sealed session.")),
					Effect.ensuring(Effect.sync(() => opened.fill(0))),
				);
				const { record, transferId } = transferred;
				const message = ackMessage({
					transferId,
					destination: identity.hostId,
					profileId: record.profileId,
					sealed: input.sealed,
				});
				const receiptKey = `${IMPORT_PREFIX}${transferId}`;
				const previous = yield* deps.readKv(receiptKey);
				if (Schema.is(ImportReceipt)(previous)) {
					if (previous.profileId !== record.profileId)
						return yield* forbidden("That transfer was already imported for another profile.");
					const profileState = yield* deps
						.readKv(`inference_profile:${previous.profileId}`)
						.pipe(Effect.orElseSucceed(() => undefined));
					const admissionPending =
						profileState !== null &&
						typeof profileState === "object" &&
						(profileState as { readonly admission?: unknown }).admission === "unchecked";
					if (!admissionPending) {
						return { profileId: previous.profileId, generation: 1 as const, sig: previous.sig };
					}
				}
				const derived = yield* Effect.try({
					try: () => deriveProfileId(record.clientId, record.accountSubject, record.issuer),
					catch: () => invalid("The transferred session names an invalid account."),
				});
				const registration = input.registration;
				if (
					derived !== record.profileId ||
					(registration !== undefined &&
						(registration.profileId !== record.profileId ||
							registration.clientId !== record.clientId ||
							registration.subject !== record.accountSubject)) ||
					!record.scopes.includes(OPENAI_PLAN_SCOPE) ||
					!isSubscriptionToken(record.accessToken) ||
					!isSubscriptionToken(record.refreshToken)
				)
					return yield* forbidden("The transferred session does not match its registration.");
				const now = yield* Clock.currentTimeMillis;
				const sessionRef = Schema.decodeUnknownSync(SessionId)(deps.nextId("ses"));
				const sig = base64UrlEncode(p256Sign(identity.signingPrivateKey, message));
				const sessionRecord: ProtectedSessionRecord = {
					sessionRef,
					profileId: record.profileId,
					issuer: record.issuer,
					clientId: record.clientId,
					accessToken: record.accessToken,
					refreshToken: record.refreshToken,
					tokenId: record.tokenId,
					accountSubject: record.accountSubject,
					...(record.email !== undefined ? { email: record.email } : {}),
					...(record.displayName !== undefined ? { displayName: record.displayName } : {}),
					scopes: [...record.scopes],
					expiresAtMs: record.expiresAtMs,
					earliestRefreshAtMs: record.earliestRefreshAtMs,
					obtainedAtMs: record.obtainedAtMs,
					generation: 1,
					updatedAtMs: now,
					state: "ok",
					refusedRefreshSha256: [],
					pendingRotation: null,
				};
				yield* deps.install(sessionRecord, {
					key: receiptKey,
					value: { profileId: record.profileId, sig, source: transferred.source },
				});
				const admitted = yield* Effect.result(
					deps.admit(record.profileId, yield* decode(RequestId, "Invalid request id.")(requestId)),
				);
				if (admitted._tag === "Failure") {
					yield* deps.forget(record.profileId, sessionRef);
					if (deps.deleteKv) {
						yield* deps.deleteKv(receiptKey).pipe(Effect.ignore);
					} else {
						yield* deps
							.install(sessionRecord, { key: receiptKey, value: null })
							.pipe(Effect.ignore);
						yield* deps.forget(record.profileId, sessionRef);
					}
					return yield* new HostCallError({
						code: "unavailable",
						message: `The transferred subscription failed admission on this host: ${admitted.failure.message}`,
					});
				}
				return { profileId: record.profileId, generation: 1 as const, sig };
			});

		return {
			start,
			seal,
			acknowledge,
			cancel,
			import: importSession,
			owns: (attemptId: string) => Ref.get(held).pipe(Effect.map((map) => map.has(attemptId))),
		};
	});
}
