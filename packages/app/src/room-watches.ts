import type * as Html from "@effect/ui/html/Html";
import type * as View from "@effect/ui/View";
import type { OwnerRoom } from "@hudson/platform";
import type { composerObjective } from "@hudson/protocol/decisions-executive";
import { mintUuidv7Sync } from "@hudson/shared/identity";
import type { Drawer } from "@hudson/ui";
import type * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type { FrontstageData, RoomExtrasRenderer } from "./frontstage-view.ts";
import type { MountedHudsonApp } from "./shell.ts";
import type { ProjectAndChiefViewData } from "./workspace-views.ts";

const Scalar = Schema.Union([Schema.String, Schema.Finite, Schema.Boolean]);
const Filter = Schema.Struct({
	attribute: Schema.String,
	test: Schema.Literals(["eq", "gte", "lte"]),
	value: Scalar,
});
const Consent = Schema.Struct({
	watchDigest: Schema.String,
	epoch: Schema.Int,
	state: Schema.String,
	merchant: Schema.String,
	limit: Schema.Int,
	currency: Schema.String,
	expiresMs: Schema.Finite,
	terms: Schema.String,
});
const Watches = Schema.Struct({
	watches: Schema.Array(
		Schema.Struct({
			source: Schema.String,
			domain: Schema.String,
			status: Schema.String,
			health: Schema.String,
			version: Schema.Int,
			nextMs: Schema.Finite,
			watchDigest: Schema.String,
			spec: Schema.Struct({ filters: Schema.Array(Filter), intervalMs: Schema.Finite }),
			consent: Schema.NullOr(Consent),
			consentHistory: Schema.Array(Consent),
			hits: Schema.Array(
				Schema.Struct({ item: Schema.String, revision: Schema.String, disposition: Schema.String }),
			),
		}),
	),
	missions: Schema.Array(
		Schema.Struct({
			id: Schema.String,
			generation: Schema.Int,
			revision: Schema.Int,
			state: Schema.String,
			brief: Schema.optionalKey(Schema.NullOr(Schema.String)),
		}),
	),
	ledger: Schema.Array(
		Schema.Struct({
			source: Schema.String,
			occurrence: Schema.String,
			tier: Schema.Int,
			notice: Schema.NullOr(Schema.String),
			subject: Schema.NullOr(Schema.String),
		}),
	),
	guests: Schema.Array(
		Schema.Struct({
			source: Schema.String,
			guest: Schema.String,
			status: Schema.String,
			occurrence: Schema.String,
		}),
	),
	homeEpoch: Schema.NullOr(Schema.Int),
	ops: Schema.NullOr(Schema.Struct({ thread: Schema.String, generation: Schema.Int })),
});
type WatchesData = typeof Watches.Type;
const decodeWatches = Schema.decodeUnknownSync(Watches);
const GRANT_TERMS = [
	["merchant", "Merchant"],
	["recipients", "Recipients (comma separated)"],
	["fields", "Disclosed fields (comma separated)"],
	["body", "Message body"],
	["terms", "Exact booking terms"],
	["currency", "Currency"],
	["limit", "Maximum reservations"],
	["expiry", "Expires at (UTC, ISO 8601)"],
] as const;
const ENDED = new Set(["settled", "failed", "cancelled"]);
const MISSION_STATES: Readonly<Record<string, string>> = {
	reserved: "Queued",
	running: "Working",
	waiting: "Waiting",
	settled: "Done",
	failed: "Failed",
	cancelled: "Cancelled",
};
const EMPTY: WatchesData = {
	watches: [],
	missions: [],
	ledger: [],
	guests: [],
	homeEpoch: null,
	ops: null,
};

const filterText = (filters: readonly (typeof Filter.Type)[]) =>
	filters.map((f) => `${f.attribute} ${f.test} ${String(f.value)}`).join("; ");
const when = (ms: number) => `${new Date(ms).toISOString().slice(0, 16).replace("T", " ")} UTC`;

function button<Msg>(
	h: Html.H<Msg>,
	action: string,
	label: string,
	value: unknown,
	variant: "ghost" | "outline" | "primary" = "outline",
) {
	return h.button
		.attrs({
			type: "button",
			"data-room-action": action,
			"data-room-value": typeof value === "string" ? value : JSON.stringify(value),
			"data-slot": "room-action-button",
			"data-variant": variant,
		})
		.children(label);
}
function table<Msg>(
	h: Html.H<Msg>,
	caption: string,
	head: readonly string[],
	rows: readonly (readonly View.Input<Msg>[])[],
	empty: string,
) {
	return rows.length
		? h.table
				.attr("data-slot", "drawer-table")
				.children(
					h.caption.children(caption),
					h.thead.children(
						h.tr.children(head.map((label) => h.th.attr("scope", "col").children(label))),
					),
					h.tbody.children(
						rows.map((cells) => h.tr.children(cells.map((cell) => h.td.children(cell)))),
					),
				)
		: h.p.attr("data-slot", "drawer-empty").children(empty);
}

function watchTables<Msg>(h: Html.H<Msg>, data: WatchesData) {
	if (data.watches.length + data.missions.length + data.ledger.length + data.guests.length === 0)
		return h.div
			.attr("data-slot", "watches-tables")
			.children(
				h.p
					.attr("data-slot", "drawer-empty")
					.children(
						"Nothing is being watched yet. Ask your Chief to keep an eye on something, such as a lecture series, a price or a calendar, and it appears here with what it finds.",
					),
			);
	return h.div.attr("data-slot", "watches-tables").children(
		h.section.attr("data-slot", "drawer-section").children(
			h.h3.attr("data-slot", "drawer-section-title").children("Watches"),
			data.watches.length
				? data.watches.map((w) =>
						h.article
							.key(w.source)
							.attr("aria-label", `Watch ${w.source}`)
							.attr("data-receipt-subject", w.source)
							.children(
								h.h4.children(`${w.source} · ${w.domain.replaceAll("_", " ")}`),
								h.p.children(
									`Version ${w.version} · ${w.status} · ${w.health} · next read ${when(w.nextMs)}`,
								),
								w.status === "paused"
									? button(h, "watch-resume", "Resume watch", [w.source, w.version])
									: button(h, "watch-pause", "Pause watch", [w.source, w.version]),
								h.label.children(
									"Filters (attribute eq|gte|lte value; …)",
									h.input
										.attr("data-watch-filters", w.source)
										.attr("value", filterText(w.spec.filters)),
								),
								button(h, "watch-filters", "Save filters", [w.source, w.version]),
								table(
									h,
									`Hits for ${w.source}`,
									["Item", "Revision", "Disposition", ""],
									w.hits.map((hit) => [
										hit.item,
										hit.revision,
										hit.disposition,
										hit.disposition === "rejected"
											? ""
											: button(h, "watch-reject", `Reject ${hit.item}`, [w.source, hit.item]),
									]),
									"No hits yet.",
								),
								w.consent && w.consent.state === "active"
									? h.p.children(
											`Consent epoch ${w.consent.epoch} · ${w.consent.merchant} · up to ${w.consent.limit} ${w.consent.currency} · until ${when(w.consent.expiresMs)} `,
											button(h, "consent-revoke", "Revoke consent", [
												w.source,
												w.consent.watchDigest,
											]),
										)
									: w.domain === "lectures"
										? data.homeEpoch && data.ops
											? h.details.children(
													h.summary.children(`Grant RSVP consent for ${w.source}`),
													GRANT_TERMS.map(([field, label]) =>
														h.label.children(
															label,
															h.input.attr("data-grant-term", `${w.source}:${field}`),
														),
													),
													button(h, "consent-grant", "Grant consent", [w.source, w.watchDigest]),
												)
											: h.p
													.attr("data-slot", "drawer-empty")
													.children("Consent needs an active Backstage Ops seat.")
										: null,
								table(
									h,
									`Consent history for ${w.source}`,
									["Epoch", "Merchant", "Terms", "State"],
									w.consentHistory.map((c) => [String(c.epoch), c.merchant, c.terms, c.state]),
									"No earlier consents.",
								),
							),
					)
				: h.p.attr("data-slot", "drawer-empty").children("Nothing is being watched yet."),
		),
		h.section.attr("data-slot", "drawer-section").children(
			h.h3.attr("data-slot", "drawer-section-title").children("Missions"),
			data.missions.length
				? data.missions.map((m) =>
						h.article
							.key(m.id)
							.attr("aria-label", `Mission ${m.id}`)
							.attr("data-receipt-subject", m.id)
							.children(
								h.p.children(
									m.state === "cancelled"
										? `${m.brief || "Mission"} · Cancelled`
										: `${m.brief || "Mission"} · ${MISSION_STATES[m.state] ?? m.state} · attempt ${m.generation}`,
								),
								ENDED.has(m.state)
									? null
									: [
											h.label.children("New brief", h.input.attr("data-mission-brief", m.id)),
											button(h, "mission-steer", "Steer mission", [m.id, m.generation, m.revision]),
											button(h, "mission-cancel", "Cancel mission", [
												m.id,
												m.generation,
												m.revision,
											]),
										],
							),
					)
				: h.p.attr("data-slot", "drawer-empty").children("No missions."),
		),
		h.section.attr("data-slot", "drawer-section").children(
			h.h3.attr("data-slot", "drawer-section-title").children("Signal ledger"),
			table(
				h,
				"Signal ledger",
				["Source", "Occurrence", "Tier", "Subject", "Notice"],
				data.ledger.map((o) => [
					o.source,
					o.occurrence,
					String(o.tier),
					o.subject ?? "",
					o.notice ?? "",
				]),
				"Nothing your watches noticed yet.",
			),
		),
		h.section.attr("data-slot", "drawer-section").children(
			h.h3.attr("data-slot", "drawer-section-title").children("Guests"),
			table(
				h,
				"Guests",
				["Source", "Guest", "Status", "Occurrence"],
				data.guests.map((g) => [g.source, g.guest, g.status, g.occurrence]),
				"No guest lists yet.",
			),
		),
	);
}

function parseFilters(text: string) {
	return text
		.split(";")
		.map((part) => part.trim())
		.filter(Boolean)
		.map((part) => {
			const [, attribute, test, rest] = /^(\S+)\s+(eq|gte|lte)\s+(.+)$/u.exec(part) ?? [];
			if (!attribute || !test || !rest)
				throw new Error("Write each filter as: attribute eq|gte|lte value");
			const raw = rest.trim();
			const value =
				raw === "true"
					? true
					: raw === "false"
						? false
						: Number.isFinite(Number(raw))
							? Number(raw)
							: raw;
			return { attribute, test: test as "eq" | "gte" | "lte", value };
		});
}

interface Extras {
	readonly watches: WatchesData | null;
	readonly watchesError?: string;
	readonly objective?: {
		readonly title: string;
		readonly summary?: string;
		readonly error?: string;
	};
}
type Command = NonNullable<ReturnType<typeof composerObjective>>;
const OBJECTIVE_TITLES: Record<string, string> = {
	mission_dispatch: "Send this mission?",
	fast_path_open: "Let the Chief do this directly for two minutes?",
	requested_briefing: "Ask for this briefing?",
	effect_authorize: "Allow this action?",
	effect_revoke: "Withdraw this permission?",
	mission_steer: "Change this mission's brief?",
	mission_cancel: "Cancel this mission?",
	domain_reject: "Reject this item?",
	lecture_consent: "Give this consent?",
	lecture_revoke: "Withdraw this consent?",
};
const objectiveView = (command: Command) => {
	const terms = (command.terms ?? {}) as Record<string, unknown>;
	const text = (key: string) => (typeof terms[key] === "string" ? (terms[key] as string) : "");
	const operation = command.objective.operation;
	const title =
		operation === "domain_watch"
			? terms.action === "pause"
				? `Pause watching ${text("source")}?`
				: terms.action === "resume"
					? `Resume watching ${text("source")}?`
					: `Change the filters for ${text("source")}?`
			: (OBJECTIVE_TITLES[operation] ?? "Confirm this change?");
	const summary =
		text("brief") ||
		text("subject") ||
		(operation === "lecture_consent"
			? `${text("merchant")}, up to ${String(terms.limit ?? "")} ${text("currency")}`
			: "");
	return { title, ...(summary ? { summary } : {}) };
};
const MISSING_TASK: Record<string, string> = {
	dispatch:
		"Write the task after /dispatch, for example: /dispatch Find three venues for the offsite.",
	direct: "Write the task after /direct, for example: /direct Fix the typo in the invitation.",
};
type Pending =
	| { readonly text: string; readonly error: string }
	| { readonly text: string; readonly command: Command };

function roomExtrasView<Msg>(h: Html.H<Msg>, data: FrontstageData, drawer: typeof Drawer) {
	const extras = data.roomExtras as Extras | undefined;
	const alert = (message?: string) =>
		message ? h.p.attr("role", "alert").children(message) : null;
	const objective = extras?.objective;
	const panel = objective
		? h.section
				.attr("aria-label", "Confirm request")
				.attr("data-slot", "objective-confirm")
				.children(
					h.h3.children(objective.title),
					objective.summary ? h.p.children(objective.summary) : null,
					alert(objective.error),
					objective.error ? null : button(h, "objective-confirm", "Confirm", ""),
					button(h, "objective-cancel", objective.error ? "Dismiss" : "Cancel", ""),
				)
		: null;
	return h.div.attr("data-slot", "room-extras").children(
		drawer(h, {
			key: "executive-watches",
			id: "executive-watches",
			title: "Watches & signals",
			open: !!extras?.watches,
			swipeDirection: "right",
			children: extras?.watches
				? h.aside
						.attrs({
							"aria-label": "Watches & signals",
							"data-slot": "watches-drawer",
						})
						.children(panel, alert(extras.watchesError), watchTables(h, extras.watches))
				: h.div,
		}),
		extras?.watches ? null : panel,
	);
}

export function attachRoomExtras(input: {
	readonly room: OwnerRoom;
	readonly doc: Document;
	readonly mountEl?: HTMLElement;
	readonly signal: AbortSignal;
	readonly controller: MountedHudsonApp["controller"];
	readonly run: <A, E>(effect: Effect.Effect<A, E>) => Promise<A>;
	readonly patch: (project: Partial<ProjectAndChiefViewData>) => void;
	readonly drain: () => void;
	readonly install: (view: RoomExtrasRenderer) => () => void;
	readonly objective: typeof composerObjective;
}) {
	const { room, doc, controller } = input;
	if (input.signal.aborted) {
		return {
			act: async () => undefined,
			propose: () => undefined,
			refresh: () => undefined,
		};
	}
	const thread = room.info.threadId;
	const uninstall = input.install(roomExtrasView);
	input.signal.addEventListener("abort", uninstall, { once: true });
	const fetchWatches = async () => {
		const response = await room.authorizedFetch("/room/watches", { signal: input.signal });
		if (!response.ok) throw new Error("Watches unavailable");
		return response.json();
	};
	const submit = async (text: string, confirmedObjective?: string) => {
		if (confirmedObjective)
			input.patch({
				controlStatus:
					doc.defaultView?.navigator.onLine === false
						? "Saved on this device. It is sent when the room reconnects."
						: "Sending…",
			});
		const saved = input.run(
			controller.outbox.enqueue({
				requestId: mintUuidv7Sync(),
				targetKey: `thread.submit:${thread}`,
				hostId: room.info.hostId,
				threadId: thread,
				operationKind: "thread.message",
				payload: {
					thread,
					content: [{ type: "text", text }],
					attachments: [],
					whenBusy: "queue",
					...(confirmedObjective ? { confirmedObjective } : {}),
				},
			}),
		);
		await saved.catch((error: unknown) => {
			if (confirmedObjective) input.patch({ controlStatus: "Not saved. Send the request again." });
			throw error;
		});
		controller.updateWorkspace((prev) => {
			const view = prev.threads[thread];
			return view?.composerDraft.trim() === text
				? { ...prev, threads: { ...prev.threads, [thread]: { ...view, composerDraft: "" } } }
				: prev;
		});
		input.drain();
	};

	let open = false;
	let reading: Promise<void> | undefined;
	let stale = false;
	let current: WatchesData | null = null;
	let pending: Pending | undefined;
	let loadError: string | undefined;
	let actionError: string | undefined;
	const show = () =>
		input.patch({
			roomExtras: {
				watches: open ? (current ?? EMPTY) : null,
				...((actionError ?? loadError) ? { watchesError: actionError ?? loadError } : {}),
				...(pending
					? {
							objective:
								"error" in pending
									? { title: "This command needs more", error: pending.error }
									: objectiveView(pending.command),
						}
					: {}),
			},
		});
	const refresh = async (): Promise<void> => {
		if (!open) return;
		if (reading) {
			stale = true;
			return reading;
		}
		stale = false;
		reading = fetchWatches()
			.then((raw) => {
				current = decodeWatches(raw);
				loadError = undefined;
			})
			.catch(() => {
				loadError = "Watches could not be loaded. They reload when something changes.";
			})
			.finally(() => {
				reading = undefined;
				show();
			});
		await reading;
		if (stale) return refresh();
	};
	const field = (selector: string) =>
		doc.querySelector<HTMLInputElement>(selector)?.value.trim() ?? "";
	const control = (op: string, terms: Record<string, unknown>) =>
		propose(`/${op} ${JSON.stringify(terms)}`);
	const propose = (text: string) => {
		try {
			const command = input.objective(
				room.info.projectId ?? room.info.accountId,
				room.info.hostId,
				text,
			);
			const missing = MISSING_TASK[/^\/(\w+)\s*$/u.exec(text.trim())?.[1] ?? ""];
			if (missing) pending = { text, error: missing };
			else if (!command) return submit(text);
			else pending = { text, command };
		} catch (error) {
			const name = /^\/(\w+)/u.exec(text.trim())?.[1] ?? "";
			pending = {
				text,
				error:
					error instanceof Error && !/JSON/u.test(error.message)
						? error.message
						: `Add the details for /${name} as JSON after the command, for example /${name} {"source": "…"}.`,
			};
		}
		show();
	};
	const confirm = async () => {
		const chosen = pending;
		pending = undefined;
		show();
		if (chosen && "command" in chosen)
			await submit(chosen.text, chosen.command.objective.payloadDigest);
	};
	const act = async (action: string, value: string) => {
		actionError = undefined;
		if (action === "objective-confirm") return confirm();
		if (action === "objective-cancel") {
			pending = undefined;
			return show();
		}
		if (action === "watches") {
			open = true;
			return refresh();
		}
		if (action === "watches-close") {
			open = false;
			return show();
		}
		if (!open) return;
		const args = JSON.parse(value) as [string, ...unknown[]];
		const [source] = args;
		try {
			if (action === "watch-pause" || action === "watch-resume")
				control("domain_watch", {
					action: action === "watch-pause" ? "pause" : "resume",
					source,
					expectedVersion: args[1],
				});
			else if (action === "watch-filters")
				control("domain_watch", {
					action: "filters",
					source,
					expectedVersion: args[1],
					filters: parseFilters(field(`[data-watch-filters="${CSS.escape(source)}"]`)),
				});
			else if (action === "watch-reject") control("domain_reject", { source, item: args[1] });
			else if (action === "consent-revoke")
				control("lecture_revoke", { source, watchDigest: args[1] });
			else if (action === "consent-grant") {
				const term = (name: string) =>
					field(`[data-grant-term="${CSS.escape(`${source}:${name}`)}"]`);
				const list = (name: string) =>
					term(name)
						.split(",")
						.map((item) => item.trim())
						.filter(Boolean);
				const expiresMs = Date.parse(term("expiry"));
				if (!Number.isFinite(expiresMs))
					throw new Error("Enter the consent expiry as an ISO 8601 UTC time.");
				control("lecture_consent", {
					source,
					watchDigest: args[1],
					homeEpoch: current?.homeEpoch,
					thread: current?.ops?.thread,
					generation: current?.ops?.generation,
					merchant: term("merchant"),
					recipients: list("recipients"),
					fields: list("fields"),
					body: term("body"),
					terms: term("terms"),
					currency: term("currency").toUpperCase(),
					limit: Number(term("limit")),
					expiresMs,
				});
			} else if (action === "mission-steer")
				control("mission_steer", {
					missionId: source,
					generation: args[1],
					revision: args[2],
					brief: field(`[data-mission-brief="${CSS.escape(source)}"]`),
				});
			else if (action === "mission-cancel")
				control("mission_cancel", { missionId: source, generation: args[1], revision: args[2] });
		} catch (error) {
			actionError = error instanceof Error ? error.message : String(error);
			show();
		}
	};
	const onDocClick = (event: Event) => {
		const target = event.target as Element | null;
		if (!open) return;
		if (
			target?.closest?.('[data-slot="drawer-close"]') &&
			target.closest('[data-slot="drawer-popup"]')?.querySelector('[data-slot="watches-drawer"]')
		) {
			open = false;
			show();
		} else if (
			target?.matches?.('[data-slot="drawer-overlay"]') &&
			doc.querySelector('[data-slot="watches-drawer"]')
		) {
			open = false;
			show();
		}
	};
	const onDocKey = (event: Event) => {
		if (open && (event as KeyboardEvent).key === "Escape") {
			open = false;
			show();
		}
	};
	const clickTarget: EventTarget = input.mountEl ?? doc;
	clickTarget.addEventListener("click", onDocClick, { signal: input.signal });
	doc.addEventListener("keydown", onDocKey, { signal: input.signal });
	return {
		act,
		propose,
		dismiss: () => {
			if (pending === undefined) return;
			pending = undefined;
			show();
		},
		refresh: () => void refresh(),
	};
}
