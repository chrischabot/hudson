import { Backstage, InspectorPage, SetupState } from "@hudson/protocol/frontstage";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { followRoomIntents } from "./shell/room-intents.ts";
import type { MountedHudsonApp } from "./shell.ts";
import type { ProjectAndChiefViewData } from "./workspace-views.ts";

export type RoomActionContext = {
	readonly event: Event;
	readonly button: HTMLElement;
	readonly value: string;
};
export type RoomActionHandler = (ctx: RoomActionContext) => unknown;
export type RegisterRoomAction = (name: string, handler: RoomActionHandler) => void;

const SetupResult = Schema.Struct({
	setup: Schema.NullOr(SetupState),
	directory: Schema.optionalKey(
		Schema.Array(
			Schema.Struct({
				id: Schema.String,
				name: Schema.String,
				state: Schema.String,
				status: Schema.optionalKey(Schema.String),
			}),
		),
	),
	project: Schema.optionalKey(
		Schema.Struct({
			id: Schema.String,
			name: Schema.String,
			status: Schema.String,
			goal: Schema.optionalKey(Schema.String),
		}),
	),
});
const SETUP_FAILURES: Readonly<Record<string, string>> = {
	preview: "Hudson could not prepare a setup from this description. Try again in a moment.",
	activate: "Hudson could not start this project. Try activating it again.",
	"open-project": "Hudson could not open the project room. Try again in a moment.",
	"project-pause": "Hudson could not pause this project. Try again in a moment.",
	"project-resume": "Hudson could not resume this project. Try again in a moment.",
	"project-archive": "Hudson could not archive this project. Try again in a moment.",
};
class RoomRefusal extends Error {}
type Inspection = { kind: string; id: string; thread: string; offset: number; charOffset?: number };

export function attachRoomInspections(
	fetchRoom: (path: string, init: RequestInit) => Promise<Response>,
	doc: Document,
	mounted: MountedHudsonApp,
	registerAction: RegisterRoomAction,
) {
	const abort = new AbortController();
	let drawerOpen = false;
	let reading = false;
	let stale = false;
	let version = 0;
	let setupVersion = 0;
	let activating = false;
	let page = 0;
	let setup: SetupState | null = null;
	let inspection: Inspection | undefined;
	let next: number | null = null;
	let charOffset = 0;
	const update = (patch: Partial<ProjectAndChiefViewData>) => {
		if (!abort.signal.aborted)
			mounted.controller.updateWorkspace((p) => ({ ...p, project: { ...p.project, ...patch } }));
	};
	const post = async (path: string, payload: unknown) => {
		const r = await fetchRoom(`/room/${path}`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify(payload),
			signal: AbortSignal.any([abort.signal, AbortSignal.timeout(15000)]),
		});
		if (!r.ok) {
			const { error } = await r.json().catch(() => ({}));
			throw typeof error === "string"
				? new RoomRefusal(error)
				: new Error(`Room ${path} ${r.status}`);
		}
		return r.json();
	};
	const reset = (patch: Partial<ProjectAndChiefViewData>) => {
		version++;
		inspection = undefined;
		next = null;
		charOffset = 0;
		update({ inspector: null, ...patch });
	};
	const close = () => {
		page = 0;
		drawerOpen = false;
		reset({ backstage: null, drawerError: "" });
	};
	const inspect = async (
		current: Inspection,
		v: number,
		patch: Partial<ProjectAndChiefViewData>,
	) => {
		const data = Schema.decodeUnknownSync(InspectorPage)(await post("inspect", current));
		if (v !== version) return;
		next = data.next;
		charOffset = data.charOffset ?? 0;
		update({ ...patch, inspector: { ...data, subjectId: current.id }, drawerError: "" });
	};
	const refresh = async (): Promise<void> => {
		if (!drawerOpen) return;
		if (reading) {
			stale = true;
			return;
		}
		reading = true;
		stale = false;
		const v = ++version;
		try {
			const backstage = Schema.decodeUnknownSync(Backstage)(
				await post("inspect", { kind: "backstage", offset: page }),
			);
			if (v !== version) return;
			const current = inspection;
			const visible =
				current?.kind === "proof"
					? backstage.evidence.some((e) => e.id === current.id)
					: current?.kind === "wiki"
						? backstage.memory.some((m) => m.id === current.id)
						: [...backstage.roster, ...backstage.missions].some(
								(r) => r.thread === current?.thread,
							);
			if (!current) update({ backstage, drawerError: "" });
			else if (!visible) reset({ backstage, drawerError: "" });
			else await inspect(current, v, { backstage });
		} catch {
			if (v === version)
				reset({
					backstage: null,
					drawerError: "Backstage could not be loaded. It reloads when something changes.",
				});
		} finally {
			reading = false;
		}
		if (stale) return refresh();
	};
	const open = () => {
		drawerOpen = true;
		return refresh();
	};
	const setupState = async (args: Record<string, unknown>, draftOnly = false) => {
		const v = ++setupVersion;
		const result = Schema.decodeUnknownSync(SetupResult)(await post("setup", args));
		if (v !== setupVersion || abort.signal.aborted) return;
		setup = draftOnly && result.setup?.state === "active" ? null : result.setup;
		update({
			setup,
			...(result.directory ? { setupDirectory: result.directory } : {}),
			...(result.project &&
			result.project.id === mounted.controller.getState().workspace.project.projectId
				? {
						projectName: result.project.name,
						projectStatus: result.project.status,
						goal: result.project.goal ?? "",
					}
				: {}),
			setupError: "",
		});
	};
	const goalField = () => doc.querySelector<HTMLTextAreaElement>("[data-project-goal]");
	const focusGoal = () =>
		doc.defaultView?.requestAnimationFrame(() => {
			const field = goalField();
			if (field && !field.value && setup?.state !== "active") field.value = setup?.card.goal ?? "";
			field?.focus();
		});
	const previewSetup = async () => {
		const goal = goalField()?.value.trim() ?? "";
		if (!goal) {
			update({ setupError: "Describe the project first, then preview its setup." });
			focusGoal();
			return;
		}
		await setupState({ action: "preview", goal });
	};
	const openRoom = async (id: string, path?: string) => {
		const workspace = mounted.controller.getState().workspace;
		const url = new URL((await post("setup", { action: "open", id })).url, doc.location?.href);
		if (path) url.pathname = path;
		update({ setupOpen: false, setupError: "" });
		if (doc.location && url.origin !== doc.location.origin) {
			doc.location.assign(url.href);
			return;
		}
		const fromCard = setup?.card.id === id ? setup.card : undefined;
		const projectId = id === "chief" ? undefined : (fromCard?.projectId ?? id);
		if (projectId?.startsWith("proj_")) {
			const dirProject = workspace.directory.projects.get(projectId);
			const setupEntry = workspace.project.setupDirectory?.find((entry) => entry.id === projectId);
			const projectName = dirProject?.name ?? setupEntry?.name ?? fromCard?.name;
			const projectStatus =
				dirProject?.status ?? setupEntry?.status ?? (fromCard ? "active" : undefined);
			update({
				projectId,
				...(projectName ? { projectName } : {}),
				...(projectStatus ? { projectStatus } : {}),
			});
		}
		await Effect.runPromise(mounted.controller.navigate(`${url.pathname}${url.search}${url.hash}`));
	};
	const lifecycle = (op: string, id: string) =>
		setupState({ action: "lifecycle", id, op, requestId: crypto.randomUUID() });
	const setupAction = async (action: string, id: string) => {
		if (action === "open-setup") {
			setup = null;
			update({ setupOpen: true, setup: null, setupError: "" });
			focusGoal();
			await setupState({ action: "state" }, true).catch(() => undefined);
			focusGoal();
		} else if (action === "close-setup") {
			update({ setupOpen: false, setupError: "" });
		} else if (action === "review-setup") {
			update({ setupOpen: true, setupError: "" });
			await setupState({ action: "state", id });
			focusGoal();
		} else if (action === "preview") await previewSetup();
		else if (action === "activate" && setup?.card.id === id) {
			if (activating) return;
			activating = true;
			try {
				await setupState({ action: "confirm", id, digest: setup.digest });
				await setupState({ action: "state", id });
			} finally {
				activating = false;
			}
		} else if (action === "open-project") await openRoom(id);
		else if (action === "open-chief") await openRoom("chief", id || "/chief");
		else if (action.startsWith("project-")) await lifecycle(action.slice(8), id);
	};
	const closeMemories = () =>
		update({
			memoriesOpen: false,
			editingMemory: undefined,
			confirmingForgetMemoryId: undefined,
		});
	const closeSetup = () => update({ setupOpen: false, setupError: "" });
	const runInspection = (nextInspection: Inspection) => {
		inspection = nextInspection;
		const v = ++version;
		void inspect(inspection, v, {}).catch(() => {
			if (v === version) reset({ backstage: null, drawerError: "This inspection is unavailable." });
		});
	};
	registerAction("open-memories", () => update({ memoriesOpen: true }));
	registerAction("close-memories", closeMemories);
	registerAction("close", close);
	registerAction("drawer", () => {
		if (drawerOpen) close();
		else void open();
	});
	for (const name of [
		"open-setup",
		"close-setup",
		"review-setup",
		"preview",
		"activate",
		"open-project",
		"open-chief",
		"project-pause",
		"project-resume",
		"project-archive",
	] as const) {
		registerAction(name, ({ value }) => {
			void setupAction(name, value).catch((error: unknown) => {
				const message =
					error instanceof RoomRefusal
						? error.message
						: (SETUP_FAILURES[name] ?? "Hudson could not complete that. Try again in a moment.");
				update(
					name.startsWith("project-") || name === "open-chief"
						? { roomError: message }
						: { setupError: message },
				);
			});
		});
	}
	registerAction("backstage-page", ({ value }) => {
		if (!drawerOpen) return;
		page = Number(value);
		reset({});
		void refresh();
	});
	registerAction("next", ({ value }) => {
		if (!drawerOpen || !inspection || next === null || value !== JSON.stringify([next, charOffset]))
			return;
		const updated = { ...inspection, offset: next, charOffset };
		next = null;
		runInspection(updated);
	});
	for (const kind of ["wiki", "proof", "log", "history"] as const) {
		registerAction(kind, ({ value }) => {
			if (!drawerOpen) return;
			runInspection({ kind, id: value, thread: value, offset: 0 });
		});
	}
	const keydown = (event: Event) => {
		if ((event as KeyboardEvent).key !== "Escape") return;
		const project = mounted.controller.getState().workspace.project;
		if (project.setupOpen) closeSetup();
		if (project.memoriesOpen) closeMemories();
	};
	const { signal } = abort;
	followRoomIntents(mounted.controller, signal, (intent) => {
		if (intent.kind !== "drawer") return;
		if (intent.open) void open();
		else close();
	});
	doc.addEventListener("keydown", keydown, { signal });
	void setupState({ action: "state" }).catch(() => undefined);
	return {
		refresh: () => void refresh(),
		closeDrawer: close,
		closeMemories,
		closeSetup,
		close: () => {
			version++;
			abort.abort();
		},
	};
}
