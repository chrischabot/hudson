import { ExecutiveRoomState, InlineAnswerOutcome } from "@hudson/protocol/decisions-executive";
import type { ThreadSummary } from "@hudson/shared/conversation";
import { mintUuidv7Sync } from "@hudson/shared/identity";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import type { OutboxSendOutcome, OutboxWirePort } from "./outbox.ts";
import type { StoredOutboxRecord } from "./persistence.ts";
import { followRoomLive } from "./room-live.ts";

export interface OwnerRoomStorage {
	readonly get: (key: string) => string | null;
	readonly set: (key: string, value: string) => void;
	readonly remove: (key: string) => void;
}

export interface OwnerRoomDurableStore {
	readonly get: (key: string, initial?: string) => Promise<string | null>;
	readonly put: (key: string, value: string | null) => Promise<void>;
}

interface OwnerRoomHost {
	readonly origin: string;
	readonly fetch: (url: string, init: RequestInit) => Promise<Response>;
	readonly takeLinkNonce: () => string | null;
	readonly onOnline: (listener: () => void) => () => void;
	readonly storage: OwnerRoomStorage;
	readonly durable: OwnerRoomDurableStore;
}

type OwnerRoomReceipt =
	| { readonly kind: "submitted"; readonly requestId: string }
	| {
			readonly kind: "control";
			readonly requestId: string;
			readonly subject: string;
			readonly message: string;
	  }
	| { readonly kind: "decision"; readonly requestId: string; readonly message: string }
	| {
			readonly kind: "decision-save";
			readonly attempt: string;
			readonly receipt: string | null | undefined;
	  };

type OwnerRoomEvent =
	| { readonly kind: "connected" }
	| {
			readonly kind: "transcript";
			readonly rows: readonly unknown[];
			readonly first?: number;
	  }
	| { readonly kind: "state"; readonly state: ExecutiveRoomState }
	| { readonly kind: "home" }
	| { readonly kind: "threads"; readonly threads: readonly ThreadSummary[] }
	| { readonly kind: "inbox" }
	| { readonly kind: "revoked" }
	| { readonly kind: "unavailable" };

type RoomSubmitOutcome =
	| { readonly kind: "applied"; readonly receipt: unknown }
	| { readonly kind: "rejected"; readonly reason: string }
	| { readonly kind: "unknown" };

const Credentials = Schema.Struct({
	session: Schema.NonEmptyString,
	renewal: Schema.NonEmptyString,
});
const RoomInfo = Schema.Struct({
	threadId: Schema.String,
	hostId: Schema.String,
	accountId: Schema.String,
	principalId: Schema.String,
	title: Schema.String,
	executive: Schema.optionalKey(Schema.Boolean),
	projectId: Schema.NullOr(Schema.String),
});
type OwnerRoomInfo = typeof RoomInfo.Type;
const RoomEvents = Schema.Struct({
	after: Schema.Int,
	rows: Schema.Array(Schema.Unknown),
	first: Schema.optionalKey(Schema.Int),
	state: Schema.optionalKey(ExecutiveRoomState),
	stateDigest: Schema.optionalKey(Schema.String),
	home: Schema.optionalKey(Schema.String),
	threads: Schema.optionalKey(Schema.Array(Schema.Unknown)),
	threadsDigest: Schema.optionalKey(Schema.String),
	inbox: Schema.optionalKey(Schema.String),
});
const decodeCredentials = Schema.decodeUnknownSync(Credentials);
const relayMethods: Readonly<Record<string, string>> = {
	"thread.create": "thread.create",
	"thread.message": "thread.submit",
	"thread.interrupt": "thread.interrupt",
	"thread.visit": "thread.visit",
	"interaction.answer": "interaction.answer",
};
const conflicts = new Set(["conflict", "stale_revision", "revision_conflict", "stale", "fenced"]);
const decodeInfo = Schema.decodeUnknownSync(RoomInfo);
const decodeOffer = Schema.decodeUnknownOption(Schema.Struct({ info: RoomInfo }));
const decodeEvents = Schema.decodeUnknownSync(RoomEvents);
const retryDelay = (failures: number) => {
	const ceiling = Math.min(30_000, 500 * 2 ** Math.min(failures, 6));
	return ceiling / 2 + Math.random() * (ceiling / 2);
};
const answerReasons: Record<Exclude<typeof InlineAnswerOutcome.Type, "answered">, string> = {
	clarify: "Which decision did you mean? Select its option below.",
	cap_below_price: "The spending cap is below the quoted price.",
	currency_mismatch: "The cap currency differs from the quote currency.",
	refresh: "This decision changed or expired. Review the current options.",
};

const CONTROL_APPLIED: Readonly<Record<string, string>> = {
	mission_steer: "Mission brief changed.",
	mission_cancel: "Mission cancelled.",
	lecture_consent: "Consent recorded.",
	lecture_revoke: "Consent withdrawn.",
	domain_reject: "Item rejected.",
	guest_tracker: "Guest list updated.",
	signal_ledger: "Signal recorded.",
	domain_watch: "Watch updated.",
	signal_profile: "Signal settings updated.",
	investigator_schedule: "Investigation scheduled.",
	fast_path_open: "Started. It runs directly for up to two minutes.",
	effect_authorize: "Permission granted.",
	effect_revoke: "Permission withdrawn.",
};

const PASS_STATES: Readonly<Record<string, string>> = {
	running: "running",
	done: "done",
	failed: "failed",
	revoked: "stopped",
};
const controlMessage = (control: string, result: { readonly passes?: unknown }) => {
	if (control !== "investigator_status") return CONTROL_APPLIED[control] ?? "Done.";
	const passes = Array.isArray(result.passes) ? (result.passes as { state?: string }[]) : [];
	if (passes.length === 0) return "No investigation has run yet.";
	const counts = new Map<string, number>();
	for (const pass of passes) {
		const state = PASS_STATES[String(pass.state)] ?? "unknown";
		counts.set(state, (counts.get(state) ?? 0) + 1);
	}
	return `Investigations: ${[...counts].map(([state, n]) => `${n} ${state}`).join(", ")}.`;
};

export async function connectOwnerRoom(host: OwnerRoomHost) {
	const device = await host.durable.get("hudson:room-device", mintUuidv7Sync());
	const authorityKey = "hudson:room-authority";
	let authority = await host.durable.get(authorityKey);
	const remember = async (response: Response): Promise<unknown> => {
		const reply = await response.json();
		authority = JSON.stringify(decodeCredentials(reply));
		await host.durable.put(authorityKey, authority);
		return reply;
	};
	let nonce = host.takeLinkNonce();
	let offered: OwnerRoomInfo | undefined;
	if (nonce) {
		const opened = await host.fetch("/room/open", {
			method: "POST",
			headers: { authorization: `Bearer ${nonce}` },
			mode: "cors",
			credentials: "omit",
			redirect: "error",
			cache: "no-store",
		});
		// invariant(mission-control-15): a page loaded ahead uses its link up even when it is thrown away. A device that holds this room's credentials then opens it with those, as a reload does.
		if (opened.ok) offered = Option.getOrUndefined(decodeOffer(await remember(opened)))?.info;
		else if (authority) nonce = null;
		else throw new Error("This room link has expired.");
	}
	let renewal: Promise<number> | undefined;
	const authorizedFetch = async (path: string, init: RequestInit) => {
		const url = new URL(path, host.origin);
		if (url.origin !== host.origin || !url.pathname.startsWith("/room/"))
			throw new Error("Outside the room origin");
		const send = (renew: boolean) => {
			const headers = new Headers(renew ? undefined : init.headers);
			const token =
				authority && decodeCredentials(JSON.parse(authority))[renew ? "renewal" : "session"];
			if (token) headers.set("authorization", `Bearer ${token}`);
			return host.fetch(renew ? "/room/renew" : url.href, {
				...(renew ? { method: "POST" } : init),
				headers,
				credentials: !renew && url.pathname === "/room/info" ? "same-origin" : "omit",
				mode: "cors",
				redirect: "error",
				cache: "no-store",
			});
		};
		const result = await send(false);
		if (result.status !== 401 && result.status !== 403) return result;
		renewal ??= send(true)
			.then(async (res) => {
				if (res.ok) await remember(res);
				return res.status;
			})
			.finally(() => {
				renewal = undefined;
			});
		const status = await renewal;
		if (status < 200 || status >= 300) return new Response(null, { status });
		return send(false);
	};
	// invariant(mission-control-15): the link says which room it opened, because it opens only once and the computer that holds the room may stop answering right after.
	const boundKey = "hudson:bound-room";
	let info: OwnerRoomInfo;
	const response = await authorizedFetch("/room/info", {
		credentials: "same-origin",
		cache: "no-store",
		redirect: "error",
	}).catch(() => undefined);
	if (response?.ok) {
		info = decodeInfo(await response.json());
		await host.durable.put(boundKey, JSON.stringify({ ...info, title: "Executive room" }));
	} else if ((!nonce || offered) && response?.status !== 401 && response?.status !== 403) {
		info = offered ?? decodeInfo(JSON.parse((await host.durable.get(boundKey)) ?? "null"));
	} else {
		if (response?.status === 401 || response?.status === 403)
			await host.durable.put(boundKey, null);
		throw new Error("Room access is unavailable.");
	}

	const receiptHub = Effect.runSync(PubSub.unbounded<OwnerRoomReceipt>());
	const announce = (receipt: OwnerRoomReceipt) =>
		Effect.runSync(PubSub.publish(receiptHub, receipt));

	const submit = (record: StoredOutboxRecord) =>
		Effect.promise(async (): Promise<RoomSubmitOutcome> => {
			if (
				record.operationKind !== "thread.message" &&
				record.operationKind !== "interaction.answer"
			)
				return { kind: "rejected", reason: "This action is outside the room." };
			let objective = false;
			try {
				const payload = JSON.parse(record.payloadJson);
				objective = typeof payload.confirmedObjective === "string";
				const res = await authorizedFetch("/room/submit", {
					method: "POST",
					credentials: "same-origin",
					redirect: "error",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify({ ...payload, requestId: record.requestId }),
				});
				if (res.ok) {
					const receipt = await res.json();
					announce({ kind: "submitted", requestId: record.requestId });
					const subject =
						receipt.submission?.threadId === info.threadId &&
						Number.isSafeInteger(receipt.submission.entryId)
							? `${info.threadId}/${receipt.submission.entryId}`
							: "";
					if (typeof receipt.control === "string" && receipt.controlResult)
						announce({
							kind: "control",
							requestId: record.requestId,
							subject,
							message: controlMessage(receipt.control, receipt.controlResult),
						});
					else if (typeof payload.confirmedObjective === "string")
						announce({
							kind: "control",
							requestId: record.requestId,
							subject,
							message: info.projectId
								? "Sent. The project manager takes it from here."
								: "Sent. Your Chief takes it from here.",
						});
					if (payload.decision) {
						const outcome = Option.getOrUndefined(
							Schema.decodeUnknownOption(InlineAnswerOutcome)(receipt.kind),
						);
						const message =
							outcome === "answered"
								? "Answer received."
								: outcome
									? answerReasons[outcome]
									: "This answer could not be applied. Review the current options.";
						announce({ kind: "decision", requestId: record.requestId, message });
						if (outcome !== "answered") return { kind: "rejected", reason: message };
					}
					return { kind: "applied", receipt };
				}
				if (res.status === 409) {
					const refused = await res.json().catch(() => ({}));
					const detail =
						typeof refused.detail === "string" && refused.detail
							? refused.detail
							: "It may have changed since you opened it. Review it and try again.";
					const message = `Not applied. ${detail}`;
					announce({ kind: "control", requestId: record.requestId, subject: "", message });
					return { kind: "rejected", reason: message };
				}
				if (res.status === 400 || res.status === 403) {
					if (objective)
						announce({
							kind: "control",
							requestId: record.requestId,
							subject: "",
							message: "Not applied. The room refused this request.",
						});
					return { kind: "rejected", reason: "The room refused this submission." };
				}
			} catch {}
			if (objective)
				announce({
					kind: "control",
					requestId: record.requestId,
					subject: "",
					message: "Saved on this device. It is sent when the room reconnects.",
				});
			return { kind: "unknown" };
		});
	const roomRecord = (record: StoredOutboxRecord) =>
		record.threadId === info.threadId &&
		(record.operationKind === "thread.message" ||
			(record.operationKind === "interaction.answer" && record.receiptTargetKey === info.threadId));
	const relay = (record: StoredOutboxRecord) =>
		Effect.promise(async (): Promise<OutboxSendOutcome> => {
			const method =
				/^([a-z][a-z0-9]*(?:\.[a-z0-9_]+)+):/u.exec(record.receiptTargetKey ?? "")?.[1] ??
				relayMethods[record.operationKind];
			if (!method) return { kind: "rejected", reason: "This room cannot send that action." };
			try {
				const res = await authorizedFetch("/room/mutate", {
					method: "POST",
					credentials: "same-origin",
					redirect: "error",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify({
						requestId: record.requestId,
						method,
						params: JSON.parse(record.payloadJson),
					}),
				});
				const body = await res.json().catch(() => ({}));
				const thread = body.result?.threadId;
				if (res.ok && body.result?.status === "refused")
					return {
						kind: "rejected",
						reason: String(body.result.detail ?? "The host refused this action."),
					};
				if (res.ok)
					return {
						kind: "applied",
						receipt: body.result,
						...(record.operationKind === "thread.create" && typeof thread === "string"
							? { createdThreadId: thread }
							: {}),
					};
				const reason = String(body.error ?? "The host refused this action.");
				if (res.status === 409)
					return conflicts.has(body.code)
						? { kind: "conflict", reason }
						: { kind: "rejected", reason };
				if (res.status === 400 || res.status === 403) return { kind: "rejected", reason };
			} catch {}
			return { kind: "unknown" };
		});
	const wire: OutboxWirePort = {
		accepts: (record) => record.hostId === info.hostId,
		send: (record) => (roomRecord(record) ? submit(record) : relay(record)),
		reconcile: (record) =>
			roomRecord(record)
				? submit(record)
				: relay(record).pipe(
						Effect.map((outcome) =>
							outcome.kind === "conflict"
								? { kind: "rejected" as const, reason: outcome.reason }
								: outcome,
						),
					),
	};

	const events = Stream.callback<OwnerRoomEvent>((queue) =>
		Effect.promise(async (signal) => {
			let after = 0;
			let known = "";
			let home = "";
			let threads = "";
			let inbox = "";
			let healthy = false;
			let resync = new AbortController();
			const stopListening = host.onOnline(() => {
				known = "";
				home = "";
				threads = "";
				resync.abort();
			});
			signal.addEventListener("abort", stopListening, { once: true });
			const emit = (event: OwnerRoomEvent) => Queue.offerUnsafe(queue, event);
			let failures = 0;
			while (!signal.aborted) {
				let pause = 0;
				if (resync.signal.aborted) resync = new AbortController();
				try {
					const res = await authorizedFetch(
						"/room/events?after=" +
							after +
							"&state=" +
							encodeURIComponent(known) +
							"&home=" +
							encodeURIComponent(home) +
							"&threads=" +
							encodeURIComponent(threads) +
							"&inbox=" +
							encodeURIComponent(inbox),
						{ signal: AbortSignal.any([signal, resync.signal]) },
					);
					if (res.status === 401 || res.status === 403) {
						emit({ kind: "revoked" });
						healthy = false;
						known = "";
						home = "";
						threads = "";
						pause = Math.max(5000, retryDelay(failures++));
					} else if (!res.ok) throw new Error("Room events unavailable");
					else {
						const batch = decodeEvents(await res.json());
						failures = 0;
						if (!healthy) emit({ kind: "connected" });
						healthy = true;
						if (batch.rows.length)
							emit({
								kind: "transcript",
								rows: batch.rows,
								...(batch.first === undefined ? {} : { first: batch.first }),
							});
						after = batch.after;
						if (batch.state && batch.stateDigest !== undefined) {
							known = batch.stateDigest;
							emit({ kind: "state", state: batch.state });
						}
						if (batch.threads && batch.threadsDigest) {
							threads = batch.threadsDigest;
							emit({ kind: "threads", threads: batch.threads as readonly ThreadSummary[] });
						}
						if (batch.inbox !== undefined) {
							inbox = batch.inbox;
							emit({ kind: "inbox" });
						}
						if (batch.home !== undefined) {
							home = batch.home;
							emit({ kind: "home" });
						}
					}
				} catch {
					if (signal.aborted) return;
					if (resync.signal.aborted) continue;
					emit({ kind: "unavailable" });
					healthy = false;
					known = "";
					home = "";
					threads = "";
					pause = retryDelay(failures++);
				}
				if (pause) await Effect.runPromise(Effect.sleep(pause), { signal }).catch(() => undefined);
			}
		}),
	);

	return {
		info,
		wire,
		device,
		authorizedFetch,
		roomStorage: host.storage,
		receipts: Stream.fromPubSub(receiptHub),
		events,
		live: followRoomLive({ fetch: authorizedFetch, onOnline: host.onOnline, retryDelay }),
		noteDecisionSave: (attempt: string, receipt: string | null | undefined) =>
			announce({ kind: "decision-save", attempt, receipt }),
	};
}
