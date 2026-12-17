import { describe, expect, test } from "bun:test";
import { toOwnedBytes } from "@hudson/protocol/crypto";
import { generateHpkeKeyPair } from "@hudson/protocol/hpke";
import type { EventSourceId } from "@hudson/protocol/ids";
import * as Effect from "effect/Effect";
import * as fc from "fast-check";
import {
	decodeCbor,
	decodeCborEffect,
	decodeEventDraft,
	decodeEventDraftEffect,
	decodeForwardedRequest,
	decodeOtlpProtobuf,
	type EventDraft,
	EventIngressError,
	EventWireError,
	github,
	ingressRequest,
	linear,
	MAX_EVENT_DRAFT_BYTES,
	normaliseDelivery,
	openInboundPayloadEffect,
	sentry,
	stdwebhooks,
	stripe,
	type VerifiedSource,
} from "../src/index.ts";

function assertPrototypeClean(): void {
	expect(Object.prototype).not.toHaveProperty("polluted");
	expect(({} as Record<string, unknown>).polluted).toBeUndefined();
}

const protoPoisonJsonArb: fc.Arbitrary<unknown> = fc
	.oneof(
		fc.jsonValue({ maxDepth: 4 }),
		fc.constant('{"__proto__":{"polluted":true}}'),
		fc.constant('{"constructor":{"prototype":{"polluted":true}}}'),
	)
	.map((v) => {
		if (typeof v === "string" && v.startsWith("{")) {
			try {
				return JSON.parse(v);
			} catch {
				return v;
			}
		}
		return v;
	});

describe("TEST-09 events decoder property fuzzing", () => {
	test("fuzzes CBOR, EventDraft, ForwardedRequest, and HPKE inbound payload decoders", async () => {
		const pair = await Effect.runPromise(generateHpkeKeyPair("p256"));
		await fc.assert(
			fc.asyncProperty(fc.uint8Array({ minLength: 0, maxLength: 4096 }), async (bytes) => {
				try {
					decodeCbor(bytes);
				} catch (error) {
					expect(error).toBeInstanceOf(Error);
				}

				const cborExit = await Effect.runPromiseExit(decodeCborEffect(bytes));
				if (cborExit._tag === "Failure") {
					const fail = cborExit.cause.reasons.find((r) => r._tag === "Fail");
					expect(fail?._tag === "Fail" && fail.error instanceof EventWireError).toBe(true);
				}

				try {
					decodeEventDraft(bytes);
				} catch (error) {
					expect(error).toBeInstanceOf(Error);
				}

				const draftExit = await Effect.runPromiseExit(decodeEventDraftEffect(bytes));
				if (draftExit._tag === "Failure") {
					const fail = draftExit.cause.reasons.find((r) => r._tag === "Fail");
					expect(fail?._tag === "Fail" && fail.error instanceof EventWireError).toBe(true);
				}

				try {
					decodeForwardedRequest(bytes);
				} catch (error) {
					expect(error).toBeInstanceOf(Error);
				}

				const openExit = await Effect.runPromiseExit(
					openInboundPayloadEffect({
						recipientKey: pair.privateKey,
						context: { accountId: "acct_01ARZ3NDEKTSV4RRFFQ69G5FAV", sourceId: "src_1" },
						sealed: bytes,
					}),
				);
				expect(openExit._tag).toBe("Failure");
				if (openExit._tag === "Failure") {
					const fail = openExit.cause.reasons.find((r) => r._tag === "Fail");
					expect(fail?._tag === "Fail" && fail.error instanceof EventWireError).toBe(true);
				}
				assertPrototypeClean();
			}),
			{ numRuns: 150 },
		);

		const oversized = new Uint8Array(MAX_EVENT_DRAFT_BYTES + 1);
		const overExit = await Effect.runPromiseExit(decodeEventDraftEffect(oversized));
		expect(overExit._tag).toBe("Failure");
		expect(() => decodeEventDraft(oversized)).toThrow(RangeError);
	});

	test("fuzzes OTLP protobuf decoder with arbitrary binary frames", () => {
		fc.assert(
			fc.property(
				fc.constantFrom("logs" as const, "traces" as const),
				fc.uint8Array({ minLength: 0, maxLength: 4096 }),
				(kind, bytes) => {
					try {
						const decoded = decodeOtlpProtobuf(kind, bytes);
						expect(typeof decoded).toBe("object");
					} catch (error) {
						expect(error).toBeInstanceOf(EventIngressError);
					}
					assertPrototypeClean();
				},
			),
			{ numRuns: 200 },
		);
	});

	test("fuzzes webhook verifiers and normaliseDelivery across providers", async () => {
		const providers = [github, sentry, linear, stripe, stdwebhooks] as const;
		const secret = toOwnedBytes(new TextEncoder().encode("whsec_dGVzdF9zZWNyZXRfMTIzNDU2Nzg5MA=="));
		const auth: VerifiedSource = {
			secret,
			config: { organizationSlug: "acme" },
		};
		const draftContext = {
			targetId: "account" as const,
			sourceId: "src_01ARZ3NDEKTSV4RRFFQ69G5FAV" as typeof EventSourceId.Type,
			sourceKind: "webhook" as const,
			provenance: "signed" as const,
			newEventId: () => "evt_01ARZ3NDEKTSV4RRFFQ69G5FAV" as EventDraft["eventId"],
			payload: async (bytes: Uint8Array) => ({ inline: toOwnedBytes(bytes) }),
		};

		await fc.assert(
			fc.asyncProperty(
				fc.integer({ min: 0, max: providers.length - 1 }),
				protoPoisonJsonArb,
				fc.dictionary(
					fc.constantFrom(
						"X-GitHub-Event",
						"X-GitHub-Delivery",
						"X-Hub-Signature-256",
						"Sentry-Hook-Resource",
						"Sentry-Hook-Timestamp",
						"Sentry-Hook-Signature",
						"Request-ID",
						"Linear-Delivery",
						"Linear-Signature",
						"Stripe-Signature",
						"webhook-id",
						"webhook-timestamp",
						"webhook-signature",
					),
					fc.string({ maxLength: 128 }),
				),
				fc.integer({ min: 0, max: 2_000_000_000_000 }),
				async (providerIdx, bodyValue, headerRecord, receivedAt) => {
					const mod = providers[providerIdx];
					if (!mod) return;
					const bodyBytes = toOwnedBytes(new TextEncoder().encode(JSON.stringify(bodyValue)));
					const headers = new Headers();
					for (const [k, v] of Object.entries(headerRecord)) {
						try {
							headers.set(k, v);
						} catch {}
					}
					const req = ingressRequest(
						new Request("https://events.example.com/hook", { method: "POST", headers }),
						bodyBytes,
						receivedAt,
					);
					const controller = new AbortController();
					const verified = await mod.verify(req, auth, controller.signal);
					expect(typeof verified).toBe("boolean");

					try {
						const drafts = await normaliseDelivery(mod, req, auth, draftContext, controller.signal);
						expect(Array.isArray(drafts)).toBe(true);
					} catch (error) {
						expect(error instanceof EventIngressError || error instanceof Error).toBe(true);
					}
					assertPrototypeClean();
				},
			),
			{ numRuns: 150 },
		);
	});
});
