import type { OwnerRoom } from "@hudson/platform";
import { mintUuidv7Sync } from "@hudson/shared/identity";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type {
	GuardSuggestionCardItem,
	HireNoticeCardItem,
	PreauthCardsData,
} from "./frontstage-view.ts";
import type { RoomActionContext } from "./room-inspections.ts";
import type { MountedHudsonApp } from "./shell.ts";
import type { ProjectAndChiefViewData } from "./workspace-views.ts";

const HireNoticeSchema = Schema.Struct({
	projectId: Schema.String,
	staffId: Schema.String,
	noticeId: Schema.String,
	roleId: Schema.String,
	requests: Schema.Array(
		Schema.Struct({
			kind: Schema.String,
			statement: Schema.String,
		}),
	),
	authorised: Schema.Boolean,
});

const HireNoticesResultSchema = Schema.Struct({
	notices: Schema.Array(HireNoticeSchema),
});

const SuggestionSchema = Schema.Struct({
	count: Schema.Number,
	preauth: Schema.Record(Schema.String, Schema.Unknown),
});

const GuardStatsResultSchema = Schema.Struct({
	suggestions: Schema.Array(SuggestionSchema),
});

const asSuggestionItem = (raw: {
	readonly count: number;
	readonly preauth: Readonly<Record<string, unknown>>;
}): GuardSuggestionCardItem | undefined => {
	const id = raw.preauth.id;
	const kind = raw.preauth.kind;
	const statement = raw.preauth.statement;
	const scope = raw.preauth.scope;
	if (
		raw.count < 2 ||
		typeof id !== "string" ||
		typeof kind !== "string" ||
		typeof statement !== "string" ||
		scope === null ||
		typeof scope !== "object" ||
		Array.isArray(scope) ||
		typeof (scope as Record<string, unknown>).kind !== "string"
	)
		return undefined;
	return {
		count: raw.count,
		preauth: {
			...raw.preauth,
			id,
			kind,
			statement,
			scope: scope as Readonly<Record<string, unknown>> & { readonly kind: string },
		},
	};
};

export function attachRoomPreauth(input: {
	readonly room: OwnerRoom;
	readonly signal: AbortSignal;
	readonly controller: MountedHudsonApp["controller"];
	readonly run: <A, E>(effect: Effect.Effect<A, E>) => Promise<A>;
	readonly patch: (project: Partial<ProjectAndChiefViewData>) => void;
	readonly post: (path: string, body: unknown) => Promise<Response>;
}) {
	const { room, signal, controller, run, patch, post } = input;
	const scopeKey = room.info.projectId ?? room.info.accountId;
	const dismissedStorageKey = `hudson:dismissed-preauth:${scopeKey}`;
	const emptyCards = (): PreauthCardsData =>
		controller.getState().workspace.project.preauthCards ?? {
			hireNotices: [],
			suggestions: [],
			dismissedIds: readDismissed(),
		};

	const readDismissed = (): string[] => {
		const raw = room.roomStorage.get(dismissedStorageKey);
		if (!raw) return [];
		try {
			const parsed = JSON.parse(raw);
			return Array.isArray(parsed)
				? parsed.filter((item): item is string => typeof item === "string")
				: [];
		} catch {
			return [];
		}
	};

	const writeDismissed = (ids: readonly string[]) => {
		const unique = Array.from(new Set(ids));
		room.roomStorage.set(dismissedStorageKey, JSON.stringify(unique));
		return unique;
	};

	const updateCards = (next: PreauthCardsData | undefined) => {
		if (signal.aborted) return;
		const current = controller.getState().workspace.project.preauthCards;
		if (JSON.stringify(current) === JSON.stringify(next)) return;
		patch({ preauthCards: next });
	};

	let running: Promise<void> | undefined;
	let again = false;
	const inFlightKeys = new Set<string>();
	let dispatchQueue: Promise<void> = Promise.resolve();
	const enqueueDispatch = <A>(task: () => Promise<A>): Promise<A> => {
		const next = dispatchQueue.then(task, task);
		dispatchQueue = next.then(
			() => undefined,
			() => undefined,
		);
		return next;
	};

	const fetchAndUpdate = async () => {
		if (signal.aborted) return;
		const guardScope = room.info.projectId
			? { kind: "project", project: room.info.projectId }
			: { kind: "thread", thread: room.info.threadId };
		const [hireRes, statsRes] = await Promise.all([
			post("/room/query", { method: "preauth.hireNotices", params: {} }).catch(() => undefined),
			post("/room/query", { method: "guard.stats", params: { scope: guardScope } }).catch(
				() => undefined,
			),
		]);
		if (signal.aborted) return;
		if (
			hireRes?.status === 401 ||
			hireRes?.status === 403 ||
			statsRes?.status === 401 ||
			statsRes?.status === 403
		) {
			updateCards(undefined);
			return;
		}
		if (!hireRes?.ok && !statsRes?.ok) return;

		const current = controller.getState().workspace.project.preauthCards;
		let hireNotices: readonly HireNoticeCardItem[] = current?.hireNotices ?? [];
		let suggestions: readonly GuardSuggestionCardItem[] = current?.suggestions ?? [];

		if (hireRes?.ok) {
			const json = (await hireRes.json().catch(() => ({}))) as { result?: unknown };
			if (signal.aborted) return;
			const decoded = Schema.decodeUnknownOption(HireNoticesResultSchema)(json.result ?? {});
			hireNotices = Option.match(decoded, {
				onNone: () => [],
				onSome: (data) =>
					data.notices
						.filter(
							(notice) =>
								!notice.authorised &&
								(!room.info.projectId || notice.projectId === room.info.projectId),
						)
						.map((notice) => ({
							projectId: notice.projectId,
							staffId: notice.staffId,
							noticeId: notice.noticeId,
							roleId: notice.roleId,
							requests: notice.requests.map((req) => ({
								kind: req.kind,
								statement: req.statement,
							})),
						})),
			});
		}

		if (statsRes?.ok) {
			const json = (await statsRes.json().catch(() => ({}))) as { result?: unknown };
			if (signal.aborted) return;
			const decoded = Schema.decodeUnknownOption(GuardStatsResultSchema)(json.result ?? {});
			suggestions = Option.match(decoded, {
				onNone: () => [],
				onSome: (data) =>
					data.suggestions.flatMap((entry) => {
						const item = asSuggestionItem(entry);
						return item ? [item] : [];
					}),
			});
		}

		if (signal.aborted) return;
		const dismissedIds = readDismissed();
		const latest = controller.getState().workspace.project.preauthCards;
		if (
			hireNotices.length === 0 &&
			suggestions.length === 0 &&
			!latest?.status &&
			!latest?.error &&
			!latest?.busyKey
		) {
			updateCards(undefined);
			return;
		}
		updateCards({
			hireNotices,
			suggestions,
			dismissedIds,
			...(latest?.busyKey ? { busyKey: latest.busyKey } : {}),
			...(latest?.status ? { status: latest.status } : {}),
			...(latest?.error ? { error: latest.error } : {}),
		});
	};

	const refresh = (): Promise<void> => {
		if (signal.aborted) return Promise.resolve();
		if (running) {
			again = true;
			return running;
		}
		running = fetchAndUpdate()
			.catch(() => undefined)
			.finally(() => {
				running = undefined;
				if (again && !signal.aborted) {
					again = false;
					void refresh();
				}
			});
		return running;
	};

	const nextBusyKey = (finishedKey: string): string | undefined => {
		const currentKey = controller.getState().workspace.project.preauthCards?.busyKey;
		if (currentKey && currentKey !== finishedKey) return currentKey;
		for (const key of inFlightKeys) {
			if (key !== finishedKey) return key;
		}
		return undefined;
	};

	const mutatePreauth = async (
		busyKey: string,
		params: Record<string, unknown>,
		successStatus: string,
	) => {
		if (signal.aborted || inFlightKeys.has(busyKey)) return;
		inFlightKeys.add(busyKey);
		try {
			const base = emptyCards();
			updateCards({ ...base, busyKey, error: undefined, status: undefined });
			const requestId = mintUuidv7Sync();
			const targetKey = `preauth.set:room:${requestId}`;
			const receipt = await enqueueDispatch(async () => {
				if (signal.aborted) return undefined;
				await run(
					controller.outbox.enqueue({
						requestId,
						hostId: room.info.hostId,
						threadId: null,
						localId: requestId,
						operationKind: "mutation",
						targetKey,
						payload: params,
					}),
				);
				if (signal.aborted) return undefined;
				await run(controller.outbox.dispatchOnce(controller.controllerId, room.wire));
				if (signal.aborted) return undefined;
				return await run(controller.outbox.getUiReceipt("mutation", targetKey, requestId));
			});
			if (signal.aborted) return;
			if (receipt?.status === "applied") {
				await run(
					Effect.all(
						[
							controller.services.hostQueries.invalidate(room.info.hostId, "preauth.list"),
							controller.services.hostQueries.invalidate(room.info.hostId, "preauth.hireNotices"),
							controller.services.hostQueries.invalidate(room.info.hostId, "guard.stats"),
						],
						{ concurrency: "unbounded" },
					),
				);
				if (signal.aborted) return;
				const nextBase = emptyCards();
				updateCards({
					...nextBase,
					busyKey: nextBusyKey(busyKey),
					error: undefined,
					status: successStatus,
				});
				await refresh();
				return;
			}
			const detail = receipt?.detailJson
				? (JSON.parse(receipt.detailJson) as { reason?: unknown })
				: undefined;
			const message =
				receipt?.status === "rejected" || receipt?.status === "conflict"
					? typeof detail?.reason === "string" && detail.reason
						? detail.reason
						: "The host refused this preauthorisation."
					: "Saved on this device. It will apply when the host is reachable again.";
			updateCards({ ...emptyCards(), busyKey: nextBusyKey(busyKey), error: message });
		} catch (error) {
			updateCards({
				...emptyCards(),
				busyKey: nextBusyKey(busyKey),
				error: error instanceof Error ? error.message : "The host refused this preauthorisation.",
			});
		} finally {
			inFlightKeys.delete(busyKey);
		}
	};

	const act = async (action: string, ctx: RoomActionContext) => {
		if (signal.aborted) return;
		if (action === "preauth-card-dismiss") {
			if (!ctx.value || inFlightKeys.has(ctx.value)) return;
			const dismissedIds = writeDismissed([...readDismissed(), ctx.value]);
			updateCards({ ...emptyCards(), dismissedIds, error: undefined });
			return;
		}
		if (action === "preauth-hire-approve") {
			const parsed = JSON.parse(ctx.value) as {
				projectId: string;
				staffId: string;
				noticeId: string;
			};
			const busyKey = `hire:${parsed.projectId}:${parsed.staffId}:${parsed.noticeId}`;
			if (inFlightKeys.has(busyKey)) return;
			const card = ctx.button.closest<HTMLElement>("[data-hire-notice-card]");
			const checkboxes = card
				? Array.from(card.querySelectorAll<HTMLInputElement>("input[data-hire-request-index]"))
				: [];
			let hireNotice: {
				projectId: string;
				staffId: string;
				noticeId: string;
				indices?: number[];
			} = parsed;
			if (checkboxes.length > 0) {
				const indices = checkboxes
					.filter((box) => box.checked)
					.map((box) => Number(box.dataset.hireRequestIndex))
					.filter((index) => Number.isInteger(index) && index >= 0);
				if (indices.length === 0) {
					updateCards({
						...emptyCards(),
						error: "Select at least one permission to preauthorise.",
					});
					return;
				}
				if (indices.length < checkboxes.length) {
					hireNotice = { ...parsed, indices };
				}
			}
			await mutatePreauth(busyKey, { hireNotice }, "Hire notice preauthorised.");
			return;
		}
		if (action === "preauth-suggestion-approve") {
			const preauth = JSON.parse(ctx.value) as Record<string, unknown>;
			const id = typeof preauth.id === "string" ? preauth.id : "";
			const busyKey = `suggestion:${id}`;
			if (inFlightKeys.has(busyKey)) return;
			await mutatePreauth(busyKey, { preauth }, "Standing approval added.");
		}
	};

	return {
		refresh,
		act,
	};
}
