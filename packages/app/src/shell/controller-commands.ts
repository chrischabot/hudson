import type { CommandCategory, CommandContext } from "@hudson/ui-logic";
import * as Effect from "effect/Effect";
import { resolveWorkspaceRoute, SETTINGS_TEXT_SIZES } from "../workspace-views.ts";
import type { ShellControllerRuntime } from "./controller-context.ts";
import { applyQuestionnaireAnswer, applyQuestionnaireStep } from "./root-handlers.ts";
import { decodeStrictSspParams } from "./ssp-helpers.ts";

export function registerShellCommands(runtime: ShellControllerRuntime): void {
	const { commands, options, toaster, state, receipts, services, nextIntentId, flushOutbox } =
		runtime;
	const controller = runtime.getController();

	const activeDoc = () =>
		state.attachedWindow?.document ??
		options.rootDocument ??
		(typeof globalThis.document !== "undefined" ? globalThis.document : null);
	const currentThreadId = () => {
		const screen = resolveWorkspaceRoute(
			state.historySnap.settingsOpen
				? state.historySnap.background.parsed
				: state.historySnap.current.parsed,
		);
		return screen.kind === "thread" ? screen.threadId : null;
	};
	const orderedThreadIds = () => {
		const dir = [...state.workspace.directory.threads.values()]
			.filter((t) => t.lifecycle !== "archived")
			.map((t) => t.threadId);
		return dir.length > 0
			? dir
			: Object.keys(state.workspace.threads).filter((id) => id !== "_new_");
	};
	const cycleF6Landmark = (delta: 1 | -1) => {
		const doc = activeDoc();
		if (!doc) return;
		const entries: { readonly container: Element; readonly focus: () => void }[] = [];
		const sidebar = doc.querySelector('[data-slot="sidebar"][data-open="true"]');
		if (sidebar) {
			entries.push({
				container: sidebar,
				focus: () =>
					(
						sidebar.querySelector<HTMLElement>("button,a[href],[tabindex]") ??
						(sidebar as HTMLElement)
					).focus(),
			});
		}
		const main = doc.querySelector<HTMLElement>('[data-f6-landmark="main"]');
		if (main) entries.push({ container: main, focus: () => main.focus() });
		const composer = doc.querySelector<HTMLElement>('[data-slot="composer-textarea"]');
		if (composer) entries.push({ container: composer, focus: () => composer.focus() });
		const inspector = !state.inspectorSplit.collapsed
			? doc.querySelector<HTMLElement>('[data-f6-landmark="inspector"]')
			: null;
		if (inspector) entries.push({ container: inspector, focus: () => inspector.focus() });
		const bottom = !state.bottomSplit.collapsed
			? doc.querySelector<HTMLElement>('[data-f6-landmark="bottom"]')
			: null;
		if (bottom) entries.push({ container: bottom, focus: () => bottom.focus() });
		const notices = doc.querySelector<HTMLElement>('[data-f6-landmark="notifications"]');
		if (notices?.querySelector('[data-hudson-toast]:not([data-hidden="true"])')) {
			entries.push({
				container: notices,
				focus: () => (notices.querySelector<HTMLElement>("button,[tabindex]") ?? notices).focus(),
			});
		}
		if (entries.length === 0) return;
		const active = doc.activeElement;
		let idx = -1;
		if (active) {
			for (let i = entries.length - 1; i >= 0; i -= 1) {
				if (entries[i]?.container.contains(active)) {
					idx = i;
					break;
				}
			}
		}
		const nextIdx =
			idx < 0
				? delta > 0
					? 0
					: entries.length - 1
				: (idx + delta + entries.length) % entries.length;
		entries[nextIdx]?.focus();
	};
	const registerCmd = (
		id: string,
		title: string,
		category: CommandCategory,
		run: (ctx: CommandContext) => unknown,
	) => {
		if (commands.command(id) !== undefined) return;
		commands.register({
			id,
			title,
			category,
			run: (ctx) => {
				const out = run(ctx);
				return Effect.isEffect(out)
					? (out as Effect.Effect<unknown, unknown>).pipe(
							Effect.asVoid,
							Effect.catch(() => Effect.void),
						)
					: undefined;
			},
		});
	};
	registerCmd("app.palette", "Search Hudson", "App", () =>
		state.paletteSnap.open ? controller.closeCommandPalette() : controller.openCommandPalette(),
	);
	registerCmd("app.keyboard-shortcuts", "Keyboard shortcuts", "App", () =>
		controller.openSettings("keyboard"),
	);
	registerCmd("app.settings", "Settings", "App", () => controller.openSettings("general"));
	registerCmd("app.search", "Search threads and messages", "Navigation", () =>
		controller.openCommandPalette(),
	);
	registerCmd("app.back", "Back", "Navigation", () => controller.back());
	registerCmd("app.forward", "Forward", "Navigation", () => controller.forward());
	registerCmd("thread.new", "New thread", "Thread", () => controller.navigate("/new"));
	registerCmd("thread.choose-location", "New thread in another location", "Thread", () =>
		controller.navigate("/hosts"),
	);
	registerCmd("chief.open", "Open chief", "Navigation", () => controller.navigate("/chief"));
	registerCmd("chief.capture", "Capture to chief", "Project", () => controller.navigate("/chief"));
	registerCmd("attention.open", "Open Inbox", "Navigation", () =>
		controller.navigate("/needs-you"),
	);
	registerCmd("attention.next", "Next thread needing attention", "Navigation", () =>
		controller.navigate("/needs-you"),
	);
	registerCmd("project.new", "New project", "Project", () => controller.navigate("/projects"));
	registerCmd("sidebar.toggle", "Toggle sidebar", "Navigation", () =>
		controller.setSidebarOpen(!state.sidebarState.open),
	);
	registerCmd("list.undo", "Undo last list action", "List", () =>
		controller.archiveThreads([], false),
	);
	registerCmd("focus.next", "Focus next region", "Navigation", () => cycleF6Landmark(1));
	registerCmd("focus.previous", "Focus previous region", "Navigation", () => cycleF6Landmark(-1));
	registerCmd("composer.focus", "Focus composer", "Composer", () => {
		activeDoc()?.querySelector<HTMLElement>('[data-slot="composer-textarea"]')?.focus();
	});
	const stepThread = (delta: 1 | -1) => {
		const ids = orderedThreadIds();
		if (ids.length === 0) return;
		const cur = currentThreadId();
		const idx = cur ? ids.indexOf(cur) : -1;
		const next = ids[(idx < 0 ? 0 : idx + delta + ids.length) % ids.length];
		if (next) return controller.navigate(`/t/${next}`);
	};
	registerCmd("thread.previous", "Previous thread", "Navigation", () => stepThread(-1));
	registerCmd("thread.next", "Next thread", "Navigation", () => stepThread(1));
	for (let i = 0; i < 9; i += 1) {
		registerCmd(`thread.jump.${i + 1}`, `Jump to thread ${i + 1}`, "Navigation", () => {
			const target = orderedThreadIds()[i];
			if (target) return controller.navigate(`/t/${target}`);
		});
	}
	registerCmd("thread.find", "Find in thread", "Thread", () => {
		const tid = currentThreadId();
		if (!tid) return;
		controller.updateWorkspace((prev) => {
			const cur = prev.threads[tid];
			if (!cur) return prev;
			return {
				...prev,
				threads: { ...prev.threads, [tid]: { ...cur, searchOpen: true } },
			};
		});
		const focusSearch = () =>
			activeDoc()?.querySelector<HTMLElement>('[data-slot="thread-search-bar"] input')?.focus();
		focusSearch();
		state.attachedWindow?.requestAnimationFrame?.(focusSearch);
	});
	registerCmd("thread.fork", "Fork thread", "Thread", () => {
		const tid = currentThreadId();
		if (tid && tid !== "_new_") return controller.runThreadAction(tid, "fork");
	});
	registerCmd("thread.archive", "Archive thread", "Thread", () => {
		const tid = currentThreadId();
		if (tid && tid !== "_new_") return controller.archiveThreads([tid], true);
	});
	registerCmd("thread.copy-link", "Copy thread link", "Thread", () => {
		const href = state.attachedWindow?.location?.href ?? state.historySnap.current.parsed.pathname;
		return Effect.gen(function* () {
			yield* Effect.tryPromise(() =>
				globalThis.navigator?.clipboard
					? globalThis.navigator.clipboard.writeText(href)
					: Promise.resolve(),
			).pipe(Effect.ignore);
			yield* toaster.add({
				id: `copy-link:${++state.actionSeq}`,
				title: "Copied thread link",
				type: "default",
				timeout: 2500,
				priority: "low",
			});
		});
	});
	const stepPrompt = (delta: 1 | -1) => {
		const tid = currentThreadId();
		const thread = tid ? state.workspace.threads[tid] : undefined;
		if (!tid || !thread) return;
		const openers = thread.rows.filter((r) => r.kind === "user");
		if (openers.length === 0) return;
		const idx = openers.findIndex((r) => r.key === thread.selectedRowKey);
		const next =
			idx < 0
				? delta < 0
					? openers.at(-1)
					: openers[0]
				: openers[(idx + delta + openers.length) % openers.length];
		if (!next) return;
		controller.updateWorkspace((prev) => {
			const cur = prev.threads[tid];
			if (!cur) return prev;
			return {
				...prev,
				threads: { ...prev.threads, [tid]: { ...cur, selectedRowKey: next.key } },
			};
		});
	};
	registerCmd("thread.previous-prompt", "Previous prompt", "Thread", () => stepPrompt(-1));
	registerCmd("thread.next-prompt", "Next prompt", "Thread", () => stepPrompt(1));
	registerCmd("composer.stop", "Stop run", "Composer", () => {
		const tid = currentThreadId();
		if (tid && tid !== "_new_") return controller.runThreadAction(tid, "interrupt");
	});
	registerCmd("composer.rewind", "Rewind conversation", "Composer", () => {
		const tid = currentThreadId();
		if (tid && tid !== "_new_") return controller.runThreadAction(tid, "rewind");
	});
	registerCmd("composer.edit-last", "Edit last message", "Composer", () => {
		const tid = currentThreadId();
		const thread = tid ? state.workspace.threads[tid] : undefined;
		if (!tid || !thread) return;
		const lastUser = thread.rows.findLast((r) => r.kind === "user");
		if (lastUser?.kind !== "user") return;
		controller.updateWorkspace((prev) => {
			const cur = prev.threads[tid];
			if (!cur) return prev;
			return {
				...prev,
				threads: { ...prev.threads, [tid]: { ...cur, composerDraft: lastUser.text } },
			};
		});
	});
	registerCmd("composer.attach", "Attach file", "Composer", () => {
		activeDoc()?.querySelector<HTMLInputElement>('[data-slot="composer-attach-input"]')?.click();
	});
	registerCmd("panel.toggle", "Toggle inspector panel", "Panels", () => {
		if (state.layoutSnap.inspectorPlacement === "docked") {
			controller.handleSplitKey("inspector", "Enter");
			return;
		}
		return state.historySnap.compactPanelOpen
			? controller.closeCompactPanel()
			: controller.openCompactPanel("inspector");
	});
	registerCmd("panel.bottom.toggle", "Toggle bottom panel", "Panels", () => {
		if (state.layoutSnap.bottomPlacement === "docked") {
			controller.handleSplitKey("bottom", "Enter");
			return;
		}
		return state.historySnap.compactPanelOpen
			? controller.closeCompactPanel()
			: controller.openCompactPanel("bottom");
	});
	registerCmd("request.focus", "Focus pending request", "Requests", () => {
		activeDoc()
			?.querySelector<HTMLElement>(
				'[data-slot="thread-questionnaire-host"] button,[data-slot="inbox-screen"] [data-slot="inbox-primary"]',
			)
			?.focus();
	});
	registerCmd("request.deny", "Deny request", "Requests", () => {
		activeDoc()?.querySelector<HTMLElement>('[data-slot="hudson-main"]')?.focus();
	});
	const stepTextSize = (delta: -1 | 0 | 1) => {
		const at = SETTINGS_TEXT_SIZES.findIndex(
			(s) => s.textSize === state.workspace.settings.textSize,
		);
		const next =
			SETTINGS_TEXT_SIZES[
				delta === 0
					? 1
					: Math.max(0, Math.min(SETTINGS_TEXT_SIZES.length - 1, (at < 0 ? 1 : at) + delta))
			];
		if (!next) return;
		controller.updateWorkspace((prev) => ({
			...prev,
			settings: { ...prev.settings, textSize: next.textSize, fontScale: next.fontScale },
		}));
		return services.devicePrefs.save({ textSize: next.textSize });
	};
	registerCmd("app.zoom-in", "Zoom in", "App", () => stepTextSize(1));
	registerCmd("app.zoom-out", "Zoom out", "App", () => stepTextSize(-1));
	registerCmd("app.zoom-reset", "Actual size", "App", () => stepTextSize(0));
	registerCmd("list.toggle-order", "Toggle sidebar order", "List", () =>
		controller.updateWorkspace((prev) => ({
			...prev,
			directoryOrder: prev.directoryOrder === "activity" ? "host" : "activity",
		})),
	);
	const haltAccount = (set: boolean) =>
		controller.haltAccount(set).pipe(
			Effect.tap((sent) => {
				const missed = sent.filter((receipt) => receipt.delivery === "refused").length;
				return toaster.add({
					id: `account-halt:${++state.actionSeq}`,
					title: set ? "Holding every host" : "Resuming every host",
					description:
						missed === 0
							? `Sent to ${sent.length} host(s); offline hosts apply it when they reconnect.`
							: `${missed} of ${sent.length} host(s) refused it.`,
					type: missed === 0 ? "default" : "error",
					timeout: 6000,
					priority: "high",
				});
			}),
			Effect.tapError((error) =>
				toaster.add({
					id: `account-halt:${++state.actionSeq}`,
					title: set ? "Could not hold every host" : "Could not resume every host",
					description: error instanceof Error ? error.message : String(error),
					type: "error",
					timeout: 0,
					priority: "high",
				}),
			),
		);
	registerCmd("app.hold-everything", "Hold everything", "App", () => {
		if (options.accountMail !== undefined) return haltAccount(true);
		const running = state.workspace.hosts.filter((item) => !item.halted).map((i) => i.host.hostId);
		const targets =
			running.length > 0 || state.workspace.hosts.length > 0
				? running
				: [state.workspace.settings.hostId].filter(Boolean);
		return Effect.forEach(targets, (hostId) => controller.haltHost(hostId), { discard: true });
	});
	registerCmd("app.resume-everything", "Resume everything", "App", () => {
		if (options.accountMail !== undefined) return haltAccount(false);
		const halted = state.workspace.hosts.filter((item) => item.halted).map((i) => i.host.hostId);
		return Effect.forEach(halted, (hostId) => controller.haltHost(hostId), { discard: true });
	});
	registerCmd("thread.regenerate", "Regenerate response", "Thread", () => {
		const tid = currentThreadId();
		if (tid && tid !== "_new_") return controller.runThreadAction(tid, "regenerate");
	});
	registerCmd("thread.pin", "Pin or unpin thread", "Thread", () => {
		const tid = currentThreadId();
		const thread = tid ? state.workspace.threads[tid] : undefined;
		if (!tid || tid === "_new_" || !thread) return;
		const pinned = (state.workspace.directory.threads.get(tid)?.pinnedAt ?? null) === null;
		return Effect.gen(function* () {
			yield* receipts.submitDurableIntent({
				clientIntentId: nextIntentId(`thread-pin-${tid}`),
				hostId: thread.hostId,
				threadId: tid,
				operationKind: "mutation",
				targetKey: `thread.pin:${tid}`,
				payload: yield* decodeStrictSspParams("thread.pin", { threadId: tid, pinned }),
			});
			yield* flushOutbox;
		});
	});
	const pendingQuestionnaire = () => {
		const tid = currentThreadId();
		return tid ? state.workspace.threads[tid]?.questionnaire : undefined;
	};
	for (let i = 0; i < 9; i += 1) {
		registerCmd(`request.choose.${i + 1}`, `Choose request option ${i + 1}`, "Requests", () => {
			const q = pendingQuestionnaire();
			const question = q?.questions[q.stepIndex];
			const option = question?.options?.[i];
			if (!q || !question || !option) return;
			const chosen = q.answers[question.id]?.multi ?? [];
			controller.updateWorkspace((prev) =>
				applyQuestionnaireAnswer(
					prev,
					q.interactionId,
					question.id,
					question.kind === "multi"
						? {
								multi: chosen.includes(option.value)
									? chosen.filter((v) => v !== option.value)
									: [...chosen, option.value],
							}
						: { single: option.value },
				),
			);
		});
	}
	registerCmd("request.submit", "Submit request", "Requests", () => {
		const q = pendingQuestionnaire();
		if (!q) return;
		if (q.stepIndex < q.questions.length - 1) {
			controller.updateWorkspace((prev) => applyQuestionnaireStep(prev, q.interactionId, 1));
			return;
		}
		return controller.submitThreadQuestionnaire(q.interactionId);
	});
	registerCmd("request.skip", "Skip request", "Requests", () => {
		const q = pendingQuestionnaire();
		if (q && q.questions[q.stepIndex]?.required !== true)
			controller.updateWorkspace((prev) => applyQuestionnaireStep(prev, q.interactionId, 1));
	});
}
