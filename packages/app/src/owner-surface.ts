import { type NotificationRecord, QueryError, roomTranscriptEntries } from "@hudson/client";
import { registerBodyLoader } from "@hudson/elements";
import type { OwnerRoom } from "@hudson/platform";
import { DESKTOP_BRIDGE_GLOBAL_KEY } from "@hudson/platform/desktop-ipc";
import { canonicalJson, sha256Hex } from "@hudson/protocol/canonical";
import type { ExecutiveRoomState } from "@hudson/protocol/decisions-executive";
import { composerObjective } from "@hudson/protocol/decisions-executive";
import type { ThreadSummary } from "@hudson/shared/conversation";
import { mintUuidv7, mintUuidv7Sync } from "@hudson/shared/identity";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import {
	registerAttachmentUploader,
	registerElementsRoomBridge,
	roomAttachmentUploader,
} from "./elements-actions.ts";
import { roomPresentations } from "./frontstage-view.ts";
import type { attachHostScreens } from "./host-screens.ts";
import { isProfileSignedIn, loadReplySpeed } from "./reply-speed.ts";
import { followRoomBriefings } from "./room-briefings.ts";
import {
	attachRoomInspections,
	type RegisterRoomAction,
	type RoomActionContext,
	type RoomActionHandler,
} from "./room-inspections.ts";
import type { attachRoomPreauth } from "./room-preauth.ts";
import { followRoomQuestions } from "./room-questions.ts";
import type { attachRoomExtras } from "./room-watches.ts";
import { followRoomIntents, followThreadHops } from "./shell/room-intents.ts";
import {
	type CreateHudsonAppControllerOptions,
	createThreadViewData,
	type MountedHudsonApp,
} from "./shell.ts";
import {
	type AppWorkspaceData,
	hostScreenTarget,
	type ProjectAndChiefViewData,
} from "./workspace-views.ts";

const CLICK_MATCH_SELECTOR =
	'[data-room-action],[data-openai-action],[data-memory-action],[data-room-option],[data-slot="drawer-close"],[data-slot="setup-modal-backdrop"]';

const activeMountRoots = new WeakMap<Document, Set<HTMLElement>>();

export function createRoomActionRegistry() {
	const actions = new Map<string, RoomActionHandler>();
	const registerAction: RegisterRoomAction = (name, handler) => {
		if (actions.has(name)) {
			throw new Error(`Duplicate room action registration: ${name}`);
		}
		actions.set(name, handler);
	};
	const dispatchAction = (name: string, ctx: RoomActionContext): boolean => {
		const handler = actions.get(name);
		if (!handler) return false;
		handler(ctx);
		return true;
	};
	return {
		registerAction,
		dispatchAction,
		has: (name: string) => actions.has(name),
	};
}

type Room = OwnerRoom;
const UNSAVED =
	"Your answer could not be saved on this device. Check device storage and try again.";
const AnswerPayload = Schema.fromJsonString(
	Schema.Struct({ content: Schema.Array(Schema.Struct({ text: Schema.String })) }),
);
const Rejection = Schema.fromJsonString(Schema.Struct({ reason: Schema.String }));
const MemoryPage = Schema.Struct({
	hits: Schema.Array(
		Schema.Struct({
			entryId: Schema.String,
			category: Schema.Literals(["profile", "preference", "knowledge", "decision", "lesson"]),
			privacy: Schema.Literals(["normal", "owner_private"]),
			tags: Schema.Array(Schema.String),
			subject: Schema.String,
			text: Schema.String,
			revision: Schema.Int,
		}),
	),
	unresolvedMirrors: Schema.Array(Schema.Struct({ relPath: Schema.String })),
	hasMore: Schema.optionalKey(Schema.Boolean),
});

const roomBinding = (room: Room) => ({
	scope: room.info.projectId ?? room.info.accountId,
	thread: room.info.threadId,
});
const selectedOption = (payloadJson: string) =>
	Option.getOrUndefined(Schema.decodeUnknownOption(AnswerPayload)(payloadJson))?.content[0]?.text;
function answerText(
	receipt: { readonly status: string; readonly detailJson: string | null } | undefined,
	selected?: string,
) {
	if (!receipt) return UNSAVED;
	if (receipt.status === "applied") return "Answer received.";
	if (receipt.status === "rejected")
		return Option.match(Schema.decodeUnknownOption(Rejection)(receipt.detailJson ?? ""), {
			onNone: () => "This decision changed or expired. Review the current options.",
			onSome: (detail) => detail.reason,
		});
	return receipt.status === "queued" && selected
		? `Answer saved on this device. Selected ${selected}. It is sent when the room reconnects.`
		: "Answer saved on this device. It is sent when the room reconnects.";
}
function linkedDecision(href: string) {
	const url = new URL(href);
	const params = url.searchParams.has("decisionId")
		? url.searchParams
		: new URLSearchParams(url.hash.slice(1));
	const id = params.get("decisionId");
	const revision = params.get("revision") ?? "";
	return id ? { id, version: /^[1-9]\d*$/u.test(revision) ? Number(revision) : 0 } : undefined;
}

export function ownerRoomOptions(
	room?: Room,
	workspace?: CreateHudsonAppControllerOptions["workspace"],
): Partial<CreateHudsonAppControllerOptions> {
	if (!room) return {};
	return {
		scope: { accountId: room.info.accountId, principalId: room.info.principalId },
		...(room.info.executive ? { roomBinding: roomBinding(room) } : {}),
		outboxWire: room.wire,
		leasePolicy: {
			shell: room.surface,
			metered: room.metered,
			direct: room.surface === "desktop",
		},
		hostQueryCall: (hostId, method, params, signal) =>
			Effect.tryPromise({
				try: async () => {
					const response = await room.authorizedFetch("/room/query", {
						method: "POST",
						credentials: "same-origin",
						redirect: "error",
						cache: "no-store",
						headers: { "Content-Type": "application/json" },
						body: JSON.stringify({ method, params }),
						signal,
					});
					const body = await response.json().catch(() => ({}));
					if (!response.ok)
						throw new QueryError({
							code: "rpc_failed",
							message: String(body.error ?? "The host refused this read."),
							hostId,
							method,
						});
					return body.result as unknown;
				},
				catch: (cause) =>
					cause instanceof QueryError
						? cause
						: new QueryError({
								code: signal.aborted ? "aborted" : "rpc_failed",
								message: "The host could not be reached.",
								hostId,
								method,
							}),
			}),
		toolSecretPort: {
			setToolSecret: (_hostId, name, secretBytes) =>
				Effect.tryPromise(async () => {
					const response = await room.authorizedFetch("/room/secret", {
						method: "POST",
						credentials: "same-origin",
						redirect: "error",
						cache: "no-store",
						headers: { "Content-Type": "application/json" },
						body: JSON.stringify({ name, value: new TextDecoder().decode(secretBytes) }),
					});
					if (!response.ok) throw new Error("The host refused the secret.");
					return Schema.decodeUnknownSync(Schema.Struct({ handle: Schema.String }))(
						await response.json(),
					);
				}),
		},
		captureDecision: room.captureDecision,
		onDecisionSave: room.noteDecisionSave,
		confirmObjective: room.confirmObjective,
		workspace: {
			...workspace,
			settings: {
				...workspace?.settings,
				hostId: room.info.hostId,
				accountId: room.info.accountId,
			},
			...(room.info.projectId
				? { project: { ...workspace?.project, projectId: room.info.projectId } }
				: {}),
			activeThreadId: room.info.threadId,
			threads: {
				[room.info.threadId]: createThreadViewData({
					threadId: room.info.threadId,
					hostId: room.info.hostId,
					conversationId: "1",
					title: room.info.title,
					rows: [],
					...(room.sharedDraft ? { composerDraft: room.sharedDraft } : {}),
				}),
			},
		},
	};
}

const ATTENTION_LABELS = [
	["approvals", "approval", "approvals"],
	["questions", "question", "questions"],
	["planReviews", "plan review", "plan reviews"],
	["secrets", "secret request", "secret requests"],
	["decisions", "decision", "decisions"],
] as const;

function attentionNotices(router: MountedHudsonApp["controller"]["services"]["notifications"]) {
	const announced = new Map<string, { readonly id: string; readonly signature: string }>();
	let generation = 0;
	let seeded = false;
	return (threads: readonly ThreadSummary[]) =>
		Effect.gen(function* () {
			const createdAt = yield* Clock.currentTimeMillis;
			const resolved = (id: string): NotificationRecord => ({
				id: `${id}:resolved`,
				kind: "info",
				title: "",
				body: "",
				resolves: id,
				createdAt,
			});
			const records: NotificationRecord[] = [];
			const live = new Map<string, { readonly id: string; readonly signature: string }>();
			let waiting = 0;
			for (const thread of threads) {
				if (thread.lifecycle === "archived") continue;
				const parts = ATTENTION_LABELS.flatMap(([key, one, many]) => {
					const count = thread.attention[key];
					return count > 0 ? [`${count} ${count === 1 ? one : many}`] : [];
				});
				if (parts.length === 0) continue;
				waiting += ATTENTION_LABELS.reduce((sum, [key]) => sum + thread.attention[key], 0);
				const signature = `${parts.join()}|${thread.attention.nextInteractionId ?? ""}`;
				const previous = announced.get(thread.threadId);
				if (previous?.signature === signature) {
					live.set(thread.threadId, previous);
					continue;
				}
				const id = `attention:${thread.threadId}:${++generation}`;
				live.set(thread.threadId, { id, signature });
				if (previous) records.push(resolved(previous.id));
				records.push({
					id,
					kind: "needs_you",
					title: `${thread.title || "A thread"} needs you`,
					body: `${parts.join(", ")} waiting for you.`,
					threadId: thread.threadId,
					hostId: thread.hostId,
					createdAt,
				});
			}
			for (const [threadId, previous] of announced)
				if (!live.has(threadId)) records.push(resolved(previous.id));
			announced.clear();
			for (const [threadId, notice] of live) announced.set(threadId, notice);
			if (seeded) for (const record of records) yield* router.receive("host", record);
			else yield* router.hostSnapshot(records);
			seeded = true;
			yield* router.updateBadgeCount(waiting);
		});
}

export function bindOwnerRoom(
	win: Window,
	doc: Document,
	mounted: MountedHudsonApp,
	room: Room,
	appScope: Scope.Scope,
) {
	return Effect.gen(function* () {
		const abort = new AbortController();
		const { signal } = abort;
		const { controller, mountEl } = mounted;
		const { outbox } = controller;
		const thread = room.info.threadId;
		const announce = attentionNotices(controller.services.notifications);
		const fibers: Array<Fiber.Fiber<unknown, unknown>> = [];
		const cleanups: Array<() => void> = [];
		let docRoots = activeMountRoots.get(doc);
		if (!docRoots) {
			docRoots = new Set();
			activeMountRoots.set(doc, docRoots);
		}
		docRoots.add(mountEl);
		cleanups.push(() => {
			docRoots.delete(mountEl);
			if (docRoots.size === 0) activeMountRoots.delete(doc);
		});
		const registry = createRoomActionRegistry();
		cleanups.push(registerAttachmentUploader(roomAttachmentUploader(room.authorizedFetch)));
		cleanups.push(
			registerElementsRoomBridge({
				fetchRoom: (path, init) => room.authorizedFetch(path, init ?? {}),
				hostId: room.info.hostId,
				threadId: room.info.threadId,
			}),
		);
		const loadRoomBlob = async (hash: string): Promise<unknown> => {
			const response = await room.authorizedFetch(`/room/blob?hash=${encodeURIComponent(hash)}`, {
				method: "GET",
			});
			if (!response.ok) throw new Error(`Blob ${hash} unavailable (HTTP ${response.status}).`);
			const contentType = response.headers.get("content-type") ?? "";
			if (/^image\/(png|jpeg|webp|gif)$/u.test(contentType)) return response.blob();
			if (contentType.includes("application/pdf"))
				return new Uint8Array(await response.arrayBuffer());
			if (contentType.includes("octet-stream")) {
				const bytes = new Uint8Array(await response.arrayBuffer());
				if (String.fromCharCode(...bytes.subarray(0, 5)) === "%PDF-") return bytes;
				try {
					return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
				} catch {
					return bytes;
				}
			}
			return response.text();
		};
		cleanups.push(registerBodyLoader(room.info.hostId, loadRoomBlob));
		cleanups.push(registerBodyLoader("", loadRoomBlob));
		const run = <A, E>(effect: Effect.Effect<A, E>) => Effect.runPromise(effect);
		const listen = (type: string, handler: (event: Event) => void, target: EventTarget = doc) =>
			target.addEventListener(type, handler, { signal });
		const update = (updater: (prev: AppWorkspaceData) => AppWorkspaceData) => {
			if (!signal.aborted) controller.updateWorkspace(updater);
		};
		const patch = (project: Partial<ProjectAndChiefViewData>) =>
			update((prev) =>
				Object.entries(project).every(([key, value]) =>
					Object.is(prev.project[key as keyof ProjectAndChiefViewData], value),
				)
					? prev
					: { ...prev, project: { ...prev.project, ...project } },
			);
		const post = (path: string, body: unknown) =>
			room.authorizedFetch(path, {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify(body),
				signal,
			});
		const serial = (task: () => Promise<void>, onError: () => void) => {
			let running: Promise<void> | undefined;
			let again = false;
			const run = (): Promise<void> => {
				if (running) {
					again = true;
					return running;
				}
				running = task()
					.catch(onError)
					.finally(() => {
						running = undefined;
						if (again && !signal.aborted) {
							again = false;
							void run();
						}
					});
				return running;
			};
			return run;
		};
		const follow = <A>(stream: Stream.Stream<A>, handle: (item: A) => Promise<void>) =>
			Stream.runForEach(stream, (item) =>
				Effect.tryPromise(() => handle(item)).pipe(Effect.ignore),
			).pipe(
				Effect.forkIn(appScope),
				Effect.tap((fiber) => Effect.sync(() => fibers.push(fiber))),
			);
		const dispatch = () => run(outbox.dispatchOnce(controller.controllerId, room.wire));
		const drain = () => {
			if (win.navigator.onLine) void dispatch().catch(() => undefined);
		};
		const inbox = import("./inbox/session.ts").then((m) =>
			m.attachInbox({
				win,
				doc,
				controller,
				post,
				storage: room.roomStorage,
				viewer: room.info.principalId,
				signal,
			}),
		);
		const loadInbox = serial(
			() => inbox.then((loaded) => loaded.refresh()),
			() => undefined,
		);
		followRoomIntents(controller, signal, (intent) => {
			if (intent.kind === "inbox") void inbox.then((loaded) => loaded.handle(intent.event));
		});
		let onState = (_state: ExecutiveRoomState) => {};
		let onHome = () => {};
		let onRevoked = () => {};
		let onUnavailable = () => {};
		const preauthAbort = new AbortController();
		signal.addEventListener("abort", () => preauthAbort.abort(), { once: true });
		let preauthRevoked = false;
		const inFlightPreauthKeys = new Set<string>();
		const preauthPost = (path: string, body: unknown) =>
			room.authorizedFetch(path, {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify(body),
				signal: preauthAbort.signal,
			});
		let preauthLoader: Promise<ReturnType<typeof attachRoomPreauth>> | undefined;
		const withPreauth = (
			use: (loaded: ReturnType<typeof attachRoomPreauth>) => unknown,
		): Promise<void> => {
			if (signal.aborted || preauthRevoked || preauthAbort.signal.aborted) return Promise.resolve();
			preauthLoader ??= import("./room-preauth.ts")
				.then((m) =>
					m.attachRoomPreauth({
						room,
						signal: preauthAbort.signal,
						controller,
						run,
						patch,
						post: preauthPost,
					}),
				)
				.catch((error) => {
					preauthLoader = undefined;
					throw error;
				});
			return preauthLoader
				.then((loaded) => {
					if (signal.aborted || preauthRevoked || preauthAbort.signal.aborted) return;
					return use(loaded);
				})
				.then(() => undefined)
				.catch(() => undefined);
		};
		const refreshPreauthCards = () => {
			void withPreauth((loaded) => loaded.refresh());
		};
		for (const actionName of [
			"preauth-hire-approve",
			"preauth-suggestion-approve",
			"preauth-card-dismiss",
		] as const) {
			registry.registerAction(actionName, (ctx) => {
				if (signal.aborted || preauthRevoked || preauthAbort.signal.aborted) return;
				const lockKey = `${actionName}:${ctx.value}`;
				if (inFlightPreauthKeys.has(lockKey)) return;
				inFlightPreauthKeys.add(lockKey);
				void withPreauth((loaded) => loaded.act(actionName, ctx)).finally(() => {
					inFlightPreauthKeys.delete(lockKey);
				});
			});
		}
		registry.registerAction("preauth-manage", ({ event }) => {
			event.preventDefault();
			void run(controller.openSettings("preauthorisations"));
		});
		let restoreReceipt = async () => drain();
		let executiveHandlers:
			| {
					readonly optionTarget: (
						target: EventTarget | null,
					) => { readonly button: HTMLElement; readonly card: HTMLElement } | undefined;
					readonly choose: (button: HTMLElement, card: HTMLElement) => void;
					readonly closeMemories: () => void;
					readonly closeDrawer: () => void;
					readonly closeSetup: () => void;
			  }
			| undefined;

		if (room.info.executive) {
			const inspections = attachRoomInspections(
				room.authorizedFetch,
				doc,
				mounted,
				registry.registerAction,
			);
			cleanups.push(inspections.close);
			const binding = roomBinding(room);
			const surface = mintUuidv7Sync();
			const problem = (roomError: string) => patch({ roomError });
			const optionTarget = (target: EventTarget | null) => {
				const button = (target as Element | null)?.closest?.<HTMLElement>("[data-room-option]");
				const card = button?.closest<HTMLElement>("[data-decision-view]");
				return button && card ? { button, card } : undefined;
			};

			let typingUntil = 0;
			const presence = (typing: boolean) =>
				void post("/room/presence", { typing, surface }).catch(() => undefined);
			listen("input", (event) => {
				const editor = (event.target as Element | null)?.closest?.(
					"textarea,[contenteditable=true]",
				);
				if (!editor || win.performance.now() < typingUntil) return;
				typingUntil = win.performance.now() + 10000;
				presence(true);
			});

			let activeRequest: string | undefined;
			const answer = (requestId: string, message: string) => {
				if (!activeRequest || activeRequest === requestId) patch({ answerStatus: message });
			};
			yield* follow(room.receipts, async (receipt) => {
				switch (receipt.kind) {
					case "submitted":
						typingUntil = 0;
						presence(false);
						return;
					case "decision-save":
						if (receipt.receipt === undefined) activeRequest = receipt.attempt;
						else if (activeRequest === receipt.attempt) {
							if (receipt.receipt) activeRequest = receipt.receipt;
							else patch({ answerStatus: UNSAVED });
						}
						return;
					case "decision":
						return answer(receipt.requestId, receipt.message);
					case "control":
						return patch({ controlStatus: receipt.message, controlSubject: receipt.subject });
				}
			});
			restoreReceipt = async () => {
				const latest = () => run(outbox.latestUiReceipt("interaction.answer", thread));
				let receipt = await latest();
				if (
					receipt &&
					win.navigator.onLine &&
					["queued", "uncertain", "sending"].includes(receipt.status)
				) {
					await dispatch();
					receipt = await latest();
				}
				if (receipt) answer(receipt.requestId, answerText(receipt));
			};
			const choose = async (button: HTMLElement, card: HTMLElement) => {
				const decisionView = card.dataset.decisionView;
				if (!decisionView) throw new Error("Missing decision view on card.");
				const ref = JSON.parse(decisionView);
				const requestId = room.device
					? sha256Hex(canonicalJson([room.device, room.info.principalId, binding, ref]))
					: mintUuidv7Sync();
				activeRequest = requestId;
				let selected: string | undefined;
				try {
					const record = await run(
						outbox.enqueue({
							replaceUnsentAnswer: true,
							requestId,
							targetKey: thread,
							hostId: room.info.hostId,
							threadId: thread,
							operationKind: "interaction.answer",
							payload: {
								thread,
								whenBusy: "queue",
								content: [{ type: "text", text: button.dataset.roomOption }],
								decision: {
									displayed: [ref],
									selectedId: ref.id,
									optionIndex: Number(button.dataset.optionIndex),
								},
							},
						}),
					);
					selected = selectedOption(record.payloadJson);
				} catch {
					answer(requestId, UNSAVED);
					return;
				}
				answer(requestId, answerText({ status: "queued", detailJson: null }, selected));
				if (win.navigator.onLine) await dispatch();
				const receipt = await run(outbox.getUiReceipt("interaction.answer", thread, requestId));
				answer(requestId, answerText(receipt ?? undefined, selected));
			};
			executiveHandlers = {
				optionTarget,
				choose: (button, card) =>
					void choose(button, card).catch(() =>
						problem("This could not be confirmed yet. The room will retry."),
					),
				closeMemories: inspections.closeMemories,
				closeDrawer: inspections.closeDrawer,
				closeSetup: inspections.closeSetup,
			};

			const focusKey = `hudson:room-focus:${binding.scope}:${binding.thread}`;
			listen("focusin", (event) => {
				const target = optionTarget(event.target);
				if (target)
					room.roomStorage.set(
						focusKey,
						JSON.stringify({
							ref: target.card.dataset.decisionView,
							index: target.button.dataset.optionIndex,
						}),
					);
			});
			let focusRestored = false;
			const restoreFocus = () => {
				const cards = Array.from(doc.querySelectorAll<HTMLElement>("[data-decision-view]"));
				if (focusRestored || !cards.length) return;
				focusRestored = true;
				const saved = room.roomStorage.get(focusKey);
				if (!saved || (doc.activeElement && doc.activeElement !== doc.body)) return;
				try {
					const { ref, index } = JSON.parse(saved);
					cards
						.find((card) => card.dataset.decisionView === ref)
						?.querySelector<HTMLElement>(`[data-option-index="${Number(index)}"]`)
						?.focus({ preventScroll: true });
				} catch {
					room.roomStorage.remove(focusKey);
				}
			};
			let focusedLink: string | undefined;
			const focusLinked = (link: ReturnType<typeof linkedDecision>) => {
				const key = link && JSON.stringify(link);
				if (key === focusedLink) return;
				if (!link) focusedLink = undefined;
				else
					win.requestAnimationFrame(() => {
						const card = doc.querySelector<HTMLElement>('[data-linked-decision="current"]');
						const view = JSON.parse(card?.dataset.decisionView ?? "null");
						if (!card || signal.aborted || view?.id !== link.id || view.version !== link.version)
							return;
						card.focus();
						focusedLink = key;
					});
			};

			const loadMemories = async () => {
				const hits: Array<(typeof MemoryPage.Type)["hits"][number]> = [];
				let memoryStatus = "";
				const pageLimit = 50;
				const maxEntries = 200;
				while (hits.length < maxEntries) {
					const response = await room.authorizedFetch(
						`/room/memory?offset=${hits.length}&limit=${pageLimit}`,
						{
							signal,
						},
					);
					if (!response.ok) throw new Error("Memory unavailable");
					const page = Schema.decodeUnknownSync(MemoryPage)(await response.json());
					hits.push(...page.hits);
					if (page.unresolvedMirrors.length)
						memoryStatus =
							"mirror_redaction_pending · " +
							page.unresolvedMirrors.map((m) => m.relPath).join(", ");
					if (
						page.hasMore === false ||
						page.hits.length === 0 ||
						(page.hasMore === undefined && page.hits.length < pageLimit)
					)
						break;
				}
				patch({
					memoryStatus,
					memories: hits.map(({ entryId, ...entry }) => ({ memoryId: entryId, ...entry })),
				});
			};
			const submitMemoryChange = async (input: {
				readonly memoryId: string;
				readonly expectedRevision: number;
				readonly action: "edit" | "forget";
				readonly text?: string;
			}) => {
				const response = await post("/room/memory", {
					requestId: mintUuidv7Sync(),
					entryId: input.memoryId,
					expectedRevision: input.expectedRevision,
					action: input.action,
					text: input.text,
				});
				if (!response.ok)
					throw new Error(
						"This memory changed elsewhere, so the edit was not saved. Review the current version and try again.",
					);
				await loadMemories();
			};
			followRoomIntents(controller, signal, (detail) => {
				if (detail.kind !== "memory") return;
				const entry = controller
					.getState()
					.workspace.project.memories.find((item) => item.memoryId === detail.memoryId);
				if (!entry) return;
				if (detail.action === "edit") {
					patch({
						editingMemory: { memoryId: detail.memoryId, text: entry.text },
						confirmingForgetMemoryId: undefined,
						roomError: undefined,
					});
					win.requestAnimationFrame(() => {
						if (signal.aborted) return;
						for (const input of doc.querySelectorAll<HTMLInputElement>(
							"[data-memory-edit-input]",
						)) {
							if (input.dataset.memoryEditInput === detail.memoryId) {
								input.focus();
								input.select();
								break;
							}
						}
					});
					return;
				}
				patch({
					confirmingForgetMemoryId: detail.memoryId,
					editingMemory: undefined,
					roomError: undefined,
				});
			});
			listen("submit", (event) => {
				const form = (event.target as Element | null)?.closest?.<HTMLFormElement>(
					"[data-memory-edit-form]",
				);
				if (!form) return;
				event.preventDefault();
				const memoryId = form.dataset.memoryEditForm ?? "";
				const entry = controller
					.getState()
					.workspace.project.memories.find((item) => item.memoryId === memoryId);
				if (!entry) {
					patch({ editingMemory: undefined, memoryBusyId: undefined });
					return;
				}
				const raw = new FormData(form).get("text");
				const text = typeof raw === "string" ? raw.trim() : "";
				if (!text) {
					problem("Memory text cannot be empty.");
					return;
				}
				void (async () => {
					patch({ memoryBusyId: memoryId, roomError: undefined });
					try {
						await submitMemoryChange({
							memoryId,
							expectedRevision: entry.revision,
							action: "edit",
							text,
						});
						patch({ editingMemory: undefined, memoryBusyId: undefined });
					} catch (err) {
						patch({ memoryBusyId: undefined });
						problem(String(err));
					}
				})();
			});
			registry.registerAction("memory:cancel", () => {
				patch({ editingMemory: undefined, confirmingForgetMemoryId: undefined });
			});
			registry.registerAction("memory:confirm-forget", ({ value: memoryId }) => {
				const entry = controller
					.getState()
					.workspace.project.memories.find((item) => item.memoryId === memoryId);
				if (!entry) {
					patch({ confirmingForgetMemoryId: undefined, memoryBusyId: undefined });
					return;
				}
				void (async () => {
					patch({ memoryBusyId: memoryId, roomError: undefined });
					try {
						await submitMemoryChange({
							memoryId,
							expectedRevision: entry.revision,
							action: "forget",
						});
						patch({ confirmingForgetMemoryId: undefined, memoryBusyId: undefined });
					} catch (err) {
						patch({ memoryBusyId: undefined });
						problem(String(err));
					}
				})();
			});
			doc.addEventListener(
				"keydown",
				(event) => {
					if ((event as KeyboardEvent).key !== "Escape") return;
					const project = controller.getState().workspace.project;
					if (!project.editingMemory && !project.confirmingForgetMemoryId) return;
					event.preventDefault();
					event.stopImmediatePropagation();
					event.stopPropagation();
					patch({ editingMemory: undefined, confirmingForgetMemoryId: undefined });
				},
				{ capture: true, signal },
			);
			const refreshMemories = serial(loadMemories, () =>
				problem("Saved memories could not be loaded."),
			);
			let wasMemoriesOpen = controller.getState().workspace.project.memoriesOpen === true;
			if (wasMemoriesOpen) {
				void refreshMemories();
			}
			cleanups.push(
				controller.subscribe(() => {
					const open = controller.getState().workspace.project.memoriesOpen === true;
					if (open && !wasMemoriesOpen) {
						void refreshMemories();
					}
					wasMemoriesOpen = open;
				}),
			);
			let extras: Promise<ReturnType<typeof attachRoomExtras>> | undefined;
			const withExtras = (use: (loaded: ReturnType<typeof attachRoomExtras>) => unknown) => {
				extras ??= import("./room-watches.ts")
					.then((m) =>
						m.attachRoomExtras({
							room,
							doc,
							mountEl,
							signal,
							controller,
							run,
							patch,
							drain,
							install: (view) => controller.setRoomExtrasRenderer(view),
							objective: composerObjective,
						}),
					)
					.catch((error) => {
						extras = undefined;
						throw error;
					});
				void extras.then(use).catch(() => problem("This change could not be saved. Try again."));
			};
			room.onObjective((t, cmd) =>
				cmd ? withExtras((l) => l.propose(t)) : void extras?.then((l) => l.dismiss?.(), String),
			);
			for (const actionName of [
				"watches",
				"watches-close",
				"watch-pause",
				"watch-resume",
				"watch-filters",
				"watch-reject",
				"consent-revoke",
				"consent-grant",
				"mission-steer",
				"mission-cancel",
				"objective-confirm",
				"objective-cancel",
			] as const) {
				registry.registerAction(actionName, ({ value }) =>
					withExtras((loaded) => loaded.act(actionName, value)),
				);
			}
			onHome = () => {
				if (controller.getState().workspace.project.memoriesOpen === true) {
					void refreshMemories();
				}
				inspections.refresh();
				void extras?.then((loaded) => loaded.refresh()).catch(() => undefined);
			};

			onState = (state) => {
				const decisionLink = linkedDecision(win.location.href);
				update((prev) =>
					!prev.project.roomError &&
					JSON.stringify([prev.project.room, prev.project.decisionLink]) ===
						JSON.stringify([state, decisionLink])
						? prev
						: {
								...prev,
								project: { ...prev.project, roomError: undefined, room: state, decisionLink },
							},
				);
				focusLinked(decisionLink);
				win.requestAnimationFrame(restoreFocus);
				inspections.refresh();
				void loadInbox();
			};
			void restoreReceipt().catch(() => undefined);
			onRevoked = () =>
				patch({
					roomError: "Room access was revoked.",
					room: undefined,
					decisionLink: undefined,
					reports: [],
					memories: [],
					editingMemory: undefined,
					confirmingForgetMemoryId: undefined,
					memoryBusyId: undefined,
					backstage: null,
					inspector: null,
					preauthCards: undefined,
				});
			onUnavailable = () => problem("This isn’t answering right now. It catches up by itself.");
		}

		if (room.info.projectId || room.info.executive) {
			const refreshBriefings = followRoomBriefings({
				fetchRoom: room.authorizedFetch,
				storage: room.roomStorage,
				scopeKey: room.info.projectId ?? room.info.accountId,
				signal,
				update,
				serial,
				registerAction: registry.registerAction,
			});
			void refreshBriefings();
			const memoryAndDrawer = onHome;
			onHome = () => {
				memoryAndDrawer();
				void refreshBriefings();
			};
		}

		yield* controller.services.hostQueries.attachHost(room.info.hostId);
		const openExternalAuthUrl = (authUrl: string) => {
			const bridge = (win as unknown as Record<string, unknown>)[DESKTOP_BRIDGE_GLOBAL_KEY] as
				| { readonly invoke?: (channel: string, payload?: unknown) => Promise<unknown> }
				| undefined;
			if (typeof bridge?.invoke === "function") {
				void bridge.invoke("hudson:auth:external", authUrl).catch(() => undefined);
				return;
			}
			win.open(authUrl, "_blank", "noopener,noreferrer");
		};
		const mutateRoom = async (method: string, params: Record<string, unknown>) => {
			const response = await post("/room/mutate", {
				requestId: mintUuidv7Sync(),
				method,
				params,
			});
			const body = (await response.json().catch(() => ({}))) as Record<string, unknown>;
			if (!response.ok)
				throw new Error(
					typeof body.error === "string" ? body.error : "The host refused this action.",
				);
			return (body.result ?? {}) as Record<string, unknown>;
		};
		const queryProfiles = (attemptId?: string, querySignal: AbortSignal = signal) =>
			run(
				controller.services.hostQueries.fetch<{
					readonly profiles?: readonly Record<string, unknown>[];
					readonly attempt?: { readonly phase?: string; readonly profileId?: string };
				}>(room.info.hostId, "inference.profiles.list", attemptId ? { attemptId } : {}, {
					signal: querySignal,
					force: true,
				}),
			);
		const TERMINAL_SIGNIN = new Set(["completed", "failed", "cancelled", "expired", "interrupted"]);
		let signInSeq = 0;
		let activeSignIn:
			| { readonly token: number; attemptId?: string | undefined; readonly abort: AbortController }
			| undefined;
		const refreshOpenAiSignIn = async () => {
			if (activeSignIn || signal.aborted) return;
			const seqAtStart = signInSeq;
			try {
				const listed = await queryProfiles();
				if (activeSignIn || signInSeq !== seqAtStart || signal.aborted) return;
				const signedIn = (listed.profiles ?? []).some(isProfileSignedIn);
				if (signedIn) void loadReplySpeed(controller, room.info.hostId, signal);
				update((prev) => ({
					...prev,
					openAiSignIn: signedIn ? undefined : { status: "signed_out" },
				}));
			} catch {}
		};
		const startOpenAiSignIn = async () => {
			if (activeSignIn) return;
			const token = ++signInSeq;
			const controllerAbort = new AbortController();
			const combined = AbortSignal.any([signal, controllerAbort.signal]);
			activeSignIn = { token, abort: controllerAbort };
			try {
				const started = await mutateRoom("inference.signin.start", {
					mode: "first",
					listen: "host",
				});
				const attemptId = typeof started.attemptId === "string" ? started.attemptId : "";
				const authUrl = typeof started.authUrl === "string" ? started.authUrl : "";
				if (combined.aborted || activeSignIn?.token !== token) {
					if (attemptId) {
						void mutateRoom("inference.signin.cancel", { attemptId }).catch(() => undefined);
					}
					return;
				}
				if (!attemptId || !authUrl) throw new Error("OpenAI sign-in could not start.");
				activeSignIn.attemptId = attemptId;
				update((prev) => ({ ...prev, openAiSignIn: { status: "pending", authUrl } }));
				openExternalAuthUrl(authUrl);
				while (!combined.aborted) {
					const { attempt } = await queryProfiles(attemptId, combined);
					if (combined.aborted || activeSignIn?.token !== token) return;
					const phase = attempt?.phase ?? "";
					if (TERMINAL_SIGNIN.has(phase)) {
						if (phase === "cancelled") {
							update((prev) => ({ ...prev, openAiSignIn: { status: "signed_out" } }));
							return;
						}
						if (phase !== "completed" || !attempt?.profileId) {
							update((prev) => ({
								...prev,
								openAiSignIn: {
									status: "failed",
									error: `Sign-in did not finish (${phase || "failed"}).`,
								},
							}));
							return;
						}
						await mutateRoom("inference.limit.probe", { profileId: attempt.profileId });
						await mutateRoom("inference.profile.update", {
							profileId: attempt.profileId,
							defaultProfile: true,
						}).catch(() => undefined);
						await mutateRoom("account.op", {
							op: "setup",
							args: { profileId: attempt.profileId },
						}).catch(() => undefined);
						if (combined.aborted || activeSignIn?.token !== token) return;
						const after = await queryProfiles(undefined, combined);
						if (combined.aborted || activeSignIn?.token !== token) return;
						const profile = (after.profiles ?? []).find((p) => p.profileId === attempt.profileId);
						if (profile && isProfileSignedIn(profile)) {
							update((prev) => ({ ...prev, openAiSignIn: undefined }));
						} else {
							update((prev) => ({
								...prev,
								openAiSignIn: {
									status: "failed",
									error: "Signed in, but this OpenAI account cannot run Hudson.",
								},
							}));
						}
						return;
					}
					await Effect.runPromise(Effect.sleep("1 second"), { signal: combined });
				}
			} catch (error) {
				if (!combined.aborted)
					update((prev) => ({
						...prev,
						openAiSignIn: {
							status: "failed",
							error: error instanceof Error ? error.message : "OpenAI sign-in failed.",
						},
					}));
			} finally {
				if (activeSignIn?.token === token) activeSignIn = undefined;
			}
		};
		registry.registerAction("openai:signin", ({ event }) => {
			event.preventDefault();
			void startOpenAiSignIn();
		});
		registry.registerAction("openai:cancel", ({ event }) => {
			if (!activeSignIn) return;
			event.preventDefault();
			const current = activeSignIn;
			activeSignIn = undefined;
			current.abort.abort();
			if (current.attemptId) {
				void mutateRoom("inference.signin.cancel", { attemptId: current.attemptId }).catch(
					() => undefined,
				);
			}
			update((prev) => ({ ...prev, openAiSignIn: { status: "signed_out" } }));
		});
		const handleClick = (event: Event) => {
			const target = event.target as Element | null;
			const roomButton = target?.closest?.<HTMLElement>("[data-room-action]");
			if (roomButton) {
				const actionName = roomButton.dataset.roomAction ?? "";
				if (actionName) {
					registry.dispatchAction(actionName, {
						event,
						button: roomButton,
						value: roomButton.dataset.roomValue ?? "",
					});
				}
				return;
			}
			const openAiButton = target?.closest?.<HTMLElement>("[data-openai-action]");
			if (openAiButton) {
				const kind = openAiButton.dataset.openaiAction ?? "";
				if (kind) {
					registry.dispatchAction(`openai:${kind}`, {
						event,
						button: openAiButton,
						value: "",
					});
				}
				return;
			}
			if (!executiveHandlers) return;
			const memoryButton = target?.closest?.<HTMLElement>("[data-memory-action]");
			if (memoryButton) {
				const kind = memoryButton.dataset.memoryAction ?? "";
				if (kind) {
					registry.dispatchAction(`memory:${kind}`, {
						event,
						button: memoryButton,
						value:
							memoryButton.dataset.memoryTarget ??
							memoryButton.closest<HTMLElement>("[data-memory-id]")?.dataset.memoryId ??
							"",
					});
				}
				return;
			}
			const option = executiveHandlers.optionTarget(target);
			if (option) {
				executiveHandlers.choose(option.button, option.card);
				return;
			}
			if (target?.closest?.('[data-slot="drawer-close"]')) {
				const popup = target.closest('[data-slot="drawer-popup"]');
				if (popup?.querySelector('[data-slot="memories-drawer"]')) {
					executiveHandlers.closeMemories();
				} else if (popup?.querySelector('[data-slot="backstage-drawer"]')) {
					executiveHandlers.closeDrawer();
				}
				return;
			}
			if (target?.matches?.('[data-slot="setup-modal-backdrop"]')) {
				executiveHandlers.closeSetup();
			}
		};
		mountEl.addEventListener("click", handleClick, { signal });
		if ((doc as unknown) !== mountEl) {
			doc.addEventListener(
				"click",
				(event) => {
					const target = event.target as Element | null;
					const matched = target?.closest?.(CLICK_MATCH_SELECTOR);
					if (!matched || mountEl.contains(matched)) return;
					const roots = activeMountRoots.get(doc);
					if (roots) {
						for (const otherRoot of roots) {
							if (otherRoot !== mountEl && otherRoot.contains(matched)) return;
						}
					}
					handleClick(event);
				},
				{ signal },
			);
		}
		void refreshOpenAiSignIn();
		refreshPreauthCards();
		let screens: Promise<ReturnType<typeof attachHostScreens>> | undefined;
		let screenKey = "";
		const syncScreen = () => {
			const { history, workspace } = controller.getState();
			const target = hostScreenTarget(history, workspace.settings);
			const key = target ? JSON.stringify(target) : "";
			if (key === screenKey) return;
			const previousKey = screenKey;
			screenKey = key;
			if (!target && previousKey) refreshPreauthCards();
			if (!target && !screens) return;
			screens ??= import("./host-screens.ts")
				.then((m) =>
					m.attachHostScreens({
						doc,
						mountEl,
						signal,
						controller,
						hostId: room.info.hostId,
						wire: room.wire,
						upload: (file, hash) =>
							roomAttachmentUploader(room.authorizedFetch)(file, hash, () => {}),
						install: (view) => controller.setHostScreensRenderer(view),
					}),
				)
				.catch((error) => {
					screens = undefined;
					screenKey = "";
					throw error;
				});
			void screens
				.then((loaded) => {
					if (!signal.aborted) loaded.show(target);
				})
				.catch(() => undefined);
		};
		cleanups.push(
			controller.subscribe(syncScreen),
			followThreadHops(win, controller, room.info, post),
			followRoomQuestions(controller, thread, post),
		);
		syncScreen();

		const onEvent = async (event: Stream.Success<typeof room.events>) => {
			switch (event.kind) {
				case "connected":
					await run(controller.services.hostQueries.attachHost(room.info.hostId));
					void refreshOpenAiSignIn();
					refreshPreauthCards();
					drain();
					return restoreReceipt();
				case "transcript": {
					const presentations = room.info.executive ? roomPresentations(event.rows) : [];
					if (presentations.length)
						update((prev) => ({
							...prev,
							project: {
								...prev.project,
								presentations: [
									...(prev.project.presentations ?? []).filter(
										(p) => !presentations.some((v) => v.callId === p.callId),
									),
									...presentations,
								].slice(-12),
							},
						}));
					await run(
						controller.ingestThreadEntries(
							thread,
							roomTranscriptEntries(event.rows, { missionReportsApart: true }),
						),
					);
					refreshPreauthCards();
					return;
				}
				case "state":
					onState(event.state);
					return restoreReceipt();
				case "home":
					refreshPreauthCards();
					return onHome();
				case "threads":
					await run(announce(event.threads));
					update((prev) => ({
						...prev,
						directory: {
							...prev.directory,
							seq: prev.directory.seq + 1,
							threads: new Map(event.threads.map((t) => [t.threadId, t])),
						},
					}));
					return loadInbox();
				case "inbox":
					return loadInbox();
				case "revoked":
					preauthRevoked = true;
					preauthAbort.abort();
					patch({ preauthCards: undefined });
					await run(controller.services.hostQueries.detachHost(room.info.hostId));
					patch({ preauthCards: undefined });
					return onRevoked();
				case "unavailable":
					await run(controller.services.hostQueries.detachHost(room.info.hostId));
					return onUnavailable();
			}
		};
		const { leases } = controller.services;
		const holder = `room:${yield* mintUuidv7}`;
		yield* leases.acquire(room.info.hostId, thread, holder, "focused");
		let events: Fiber.Fiber<unknown, unknown> | undefined = yield* follow(room.events, onEvent);
		yield* follow(SubscriptionRef.changes(leases.leases), async (current) => {
			const delivery = current.get(thread)?.delivery;
			const delivering = delivery !== undefined && delivery !== "none";
			if (!delivering && events) {
				const stopped = events;
				events = undefined;
				await run(Fiber.interrupt(stopped));
			} else if (delivering && !events) events = await run(follow(room.events, onEvent));
		});
		listen("visibilitychange", () => {
			void run(leases.setVisibility(doc.visibilityState === "visible"));
		});
		cleanups.push(() => void Effect.runFork(leases.release(thread, holder)));
		listen("online", () => void restoreReceipt().catch(() => undefined), win);

		let released = false;
		const release = () => {
			if (released) return;
			released = true;
			abort.abort();
			preauthAbort.abort();
			for (const cleanup of cleanups) cleanup();
			for (const fiber of fibers) Effect.runFork(Fiber.interrupt(fiber));
		};
		yield* Scope.addFinalizer(appScope, Effect.sync(release));
		return release;
	});
}
