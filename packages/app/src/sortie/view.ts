import * as BrowserHost from "@effect/ui/html/BrowserHost";
import * as Html from "@effect/ui/html/Html";
import * as UiSchema from "@effect/ui/UiSchema";
import { Badge, Button, Card } from "@hudson/ui";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import { createAppTranslator, type SupportedLocale } from "../i18n.ts";
import { createSortieAudioSynth, type SortieAudioSynth } from "./audio-synth.ts";
import {
	appendHexLine,
	createFrameGovernor,
	type FrameGovernorController,
	generateHexTelemetryLine,
} from "./frame-governor.ts";
import { renderFleetGlobe } from "./globe.ts";
import type { SortieHostNode, SortieMode, SortiePaletteState, SortieRouteArc } from "./types.ts";

export const DEFAULT_SORTIE_NODES: readonly SortieHostNode[] = [
	{
		hostId: "host_mac",
		label: "Studio Mac",
		region: "US-West",
		latDeg: 37.77,
		lonDeg: -122.41,
		status: "running",
		activeThreads: 14,
		rttMs: 4,
	},
	{
		hostId: "host_linux",
		label: "Build Linux",
		region: "US-East",
		latDeg: 40.71,
		lonDeg: -74.0,
		status: "running",
		activeThreads: 9,
		rttMs: 28,
	},
	{
		hostId: "host_eu",
		label: "EU Runner",
		region: "EU-Central",
		latDeg: 52.37,
		lonDeg: 4.9,
		status: "waiting",
		activeThreads: 5,
		rttMs: 84,
	},
	{
		hostId: "host_ap",
		label: "Tokyo Edge",
		region: "AP-Northeast",
		latDeg: 35.67,
		lonDeg: 139.65,
		status: "idle",
		activeThreads: 2,
		rttMs: 112,
	},
];

export const DEFAULT_SORTIE_ARCS: readonly SortieRouteArc[] = [
	{ id: "arc_1", fromHostId: "host_mac", toHostId: "host_linux", carrier: "rtc", active: true },
	{ id: "arc_2", fromHostId: "host_linux", toHostId: "host_eu", carrier: "hub", active: true },
	{ id: "arc_3", fromHostId: "host_mac", toHostId: "host_ap", carrier: "lan", active: false },
];

export function createSortieState(options?: {
	readonly open?: boolean;
	readonly mode?: SortieMode;
	readonly locale?: SupportedLocale;
	readonly nodes?: readonly SortieHostNode[];
	readonly arcs?: readonly SortieRouteArc[];
}): SortiePaletteState {
	const mode = options?.mode ?? "full";
	const nodes = options?.nodes ?? DEFAULT_SORTIE_NODES;
	const arcs = options?.arcs ?? DEFAULT_SORTIE_ARCS;
	const governor = createFrameGovernor(mode === "calm" ? "tier3-minimal" : "tier1-11hz");
	const audio = createSortieAudioSynth({ enabled: false, muted: mode === "calm" });
	return {
		open: options?.open ?? true,
		mode,
		locale: options?.locale ?? "en",
		yawRad: 0.4,
		pitchRad: 0.22,
		selectedHostId: nodes[0]?.hostId ?? null,
		nodes,
		arcs,
		hexLines: [generateHexTelemetryLine(0, nodes, 0, governor.snapshot().tier)],
		governor: governor.snapshot(),
		audio: audio.snapshot(),
	};
}

export function reduceSortiePaletteState(
	prev: SortiePaletteState | undefined,
	action: Record<string, unknown>,
): SortiePaletteState {
	let next = prev ?? createSortieState({ open: true });
	if (action.type === "sortie.mode" && (action.mode === "full" || action.mode === "calm")) {
		next = { ...next, mode: action.mode };
	} else if (action.type === "sortie.host" && typeof action.hostId === "string") {
		next = { ...next, selectedHostId: action.hostId };
	} else if (action.type === "sortie.audio" && typeof action.enabled === "boolean") {
		next = { ...next, audio: { ...next.audio, enabled: action.enabled, muted: !action.enabled } };
	}
	return next;
}

export function SortiePaletteView<Msg>(
	h: Html.H<Msg>,
	props: {
		readonly state: SortiePaletteState;
		readonly onModeChange: (mode: SortieMode) => Msg;
		readonly onSelectHost: (hostId: string) => Msg;
		readonly onToggleAudio: (enabled: boolean) => Msg;
		readonly onTriggerChime: () => Msg;
		readonly onClose: () => Msg;
	},
) {
	const { state } = props;
	const tr = createAppTranslator(state.locale);
	const selected = state.nodes.find((n) => n.hostId === state.selectedHostId) ?? state.nodes[0];

	return h.section
		.attrs({
			"data-slot": "sortie-palette",
			"data-sortie-mode": state.mode,
			"data-governor-tier": state.governor.tier,
			"data-locale": tr.locale,
			role: "dialog",
			"aria-label": tr.t("sortieTitle"),
		})
		.children(
			Card(h, {
				title: tr.t("sortieTitle"),
				description: tr.t("threadCountSummary", {
					count: state.nodes.reduce((sum, n) => sum + n.activeThreads, 0),
					hosts: state.nodes.length,
				}),
				children: [
					h.div.attr("data-slot", "sortie-toolbar").children(
						Button(h, {
							variant: state.mode === "full" ? "default" : "outline",
							size: "sm",
							onPress: props.onModeChange("full"),
							children: tr.t("sortieModeFull"),
						}).attr("data-sortie-mode-btn", "full"),
						Button(h, {
							variant: state.mode === "calm" ? "default" : "outline",
							size: "sm",
							onPress: props.onModeChange("calm"),
							children: tr.t("sortieModeCalm"),
						}).attr("data-sortie-mode-btn", "calm"),
						Button(h, {
							variant: state.audio.enabled && !state.audio.muted ? "default" : "outline",
							size: "sm",
							onPress: props.onToggleAudio(!state.audio.enabled),
							children: tr.t("sortieAudioLabel"),
						}).attrs({
							"data-slot": "sortie-audio-synth",
							"data-ceiling-dbfs": String(state.audio.ceilingDbfs),
							"data-audio-enabled": state.audio.enabled ? "true" : "false",
						}),
						Button(h, {
							variant: "ghost",
							size: "sm",
							onPress: props.onTriggerChime(),
							children: "Ping",
						}).attr("data-sortie-chime", "true"),
						Badge(h, {
							variant: "outline",
							children: `${state.governor.tier} · ${state.governor.targetHz} Hz`,
						}).attr("data-slot", "sortie-governor-badge"),
						Button(h, {
							variant: "ghost",
							size: "sm",
							onPress: props.onClose(),
							children: tr.ui("close"),
						}).attr("data-sortie-close", "true"),
					),
					h.div.attr("data-slot", "sortie-grid").children(
						renderFleetGlobe(h, {
							nodes: state.nodes,
							arcs: state.arcs,
							yawRad: state.yawRad,
							pitchRad: state.pitchRad,
							mode: state.mode,
							selectedHostId: state.selectedHostId,
							onSelectNode: props.onSelectHost,
							ariaLabel: tr.t("sortieGlobeLabel"),
						}),
						h.div
							.attrs({
								"data-slot": "sortie-hex-console",
								"data-governor-tier": state.governor.tier,
								"aria-label": tr.t("sortieHexConsole"),
							})
							.children(
								selected
									? h.div.attr("data-slot", "sortie-selected-host").children(
											h.strong.children(`${selected.label} (${selected.region})`),
											Badge(h, {
												variant: "secondary",
												children: `${selected.status} · ${selected.activeThreads} threads · ${selected.rttMs ?? "--"} ms`,
											}),
										)
									: null,
								h.pre
									.attrs({
										"data-slot": "sortie-hex-stream",
										style:
											"font-family:var(--font-mono,monospace);font-size:11px;line-height:1.4;margin:0",
									})
									.children(
										state.hexLines
											.slice(-10)
											.map((line) => `${line.hexAddr}  ${line.payloadHex}  |${line.ascii}|`)
											.join("\n"),
									),
							),
					),
				],
			}),
		);
}

const SortieMsg = UiSchema.TaggedEnum({
	Tick: { timestampMs: Schema.Number, frameMs: Schema.Number },
	SetMode: { mode: Schema.Literals(["full", "calm"]) },
	SelectHost: { hostId: Schema.String },
	ToggleAudio: { enabled: Schema.Boolean },
	TriggerChime: {},
	Close: {},
});

interface SortieRuntimeEntry {
	state: SortiePaletteState;
	readonly governor: FrameGovernorController;
	readonly audio: SortieAudioSynth;
	readonly onClose?: () => void;
}

const sortieRegistry = new Map<string, SortieRuntimeEntry>();
let nextSortieId = 0;

const SortieComponent = Html.component({
	name: "HudsonSortiePalette",
	props: Schema.Struct({ sortieId: Schema.String }),
	model: Schema.Struct({ revision: Schema.Int }),
	message: SortieMsg,
}).make({
	init: () => ({ revision: 0 }),
	update: {
		Tick: ($, { timestampMs, frameMs }) => {
			const entry = sortieRegistry.get($.props.sortieId);
			if (!entry?.state.open) return $.model;
			const doc = typeof document !== "undefined" ? document : undefined;
			const hidden = doc?.visibilityState === "hidden";
			const reducedMotion =
				typeof matchMedia === "function" && matchMedia("(prefers-reduced-motion: reduce)").matches;
			const gov = entry.governor.recordFrame(frameMs, {
				mode: entry.state.mode,
				hidden,
				reducedMotion,
			});
			const nextSeq = (entry.state.hexLines.at(-1)?.seq ?? 0) + 1;
			const line = generateHexTelemetryLine(nextSeq, entry.state.nodes, timestampMs, gov.tier);
			const yawStep = entry.state.mode === "calm" ? 0.005 : 0.028;
			entry.state = {
				...entry.state,
				yawRad: (entry.state.yawRad + yawStep) % (Math.PI * 2),
				hexLines: appendHexLine(entry.state.hexLines, line),
				governor: gov,
				audio: entry.audio.snapshot(),
			};
			return $.evolve({ revision: $.model.revision + 1 });
		},
		SetMode: ($, { mode }) => {
			const entry = sortieRegistry.get($.props.sortieId);
			if (!entry) return $.model;
			const audio = entry.audio.syncMode(mode);
			const gov = entry.governor.recordFrame(0, {
				mode,
				hidden: false,
				reducedMotion: mode === "calm",
			});
			entry.state = { ...entry.state, mode, audio, governor: gov };
			return $.evolve({ revision: $.model.revision + 1 });
		},
		SelectHost: ($, { hostId }) => {
			const entry = sortieRegistry.get($.props.sortieId);
			if (!entry) return $.model;
			const audio = entry.audio.triggerCue("select", entry.state.mode);
			entry.state = { ...entry.state, selectedHostId: hostId, audio };
			return $.evolve({ revision: $.model.revision + 1 });
		},
		ToggleAudio: ($, { enabled }) => {
			const entry = sortieRegistry.get($.props.sortieId);
			if (!entry) return $.model;
			const muted = entry.state.mode === "calm" ? true : !enabled;
			entry.audio.setMuted(muted);
			const audio = entry.audio.setEnabled(enabled);
			entry.state = { ...entry.state, audio };
			return $.evolve({ revision: $.model.revision + 1 });
		},
		TriggerChime: ($) => {
			const entry = sortieRegistry.get($.props.sortieId);
			if (!entry) return $.model;
			const audio = entry.audio.triggerCue("pulse", entry.state.mode);
			entry.state = { ...entry.state, audio };
			return $.evolve({ revision: $.model.revision + 1 });
		},
		Close: ($) => {
			const entry = sortieRegistry.get($.props.sortieId);
			if (entry) {
				entry.state = { ...entry.state, open: false };
				entry.onClose?.();
			}
			return $.evolve({ revision: $.model.revision + 1 });
		},
	},
	view: (h, _model) => {
		const entry = sortieRegistry.get(h.props.sortieId);
		if (!entry?.state.open) return h.div.attr("data-slot", "sortie-closed");
		return SortiePaletteView(h, {
			state: entry.state,
			onModeChange: (mode) => SortieMsg.SetMode({ mode }),
			onSelectHost: (hostId) => SortieMsg.SelectHost({ hostId }),
			onToggleAudio: (enabled) => SortieMsg.ToggleAudio({ enabled }),
			onTriggerChime: () => SortieMsg.TriggerChime(),
			onClose: () => SortieMsg.Close(),
		});
	},
});

export interface MountedSortiePalette {
	readonly sortieId: string;
	readonly getState: () => SortiePaletteState;
	readonly setMode: (mode: SortieMode) => void;
	readonly dispose: () => Effect.Effect<void>;
}

export function mountSortiePalette(
	container: HTMLElement,
	options?: {
		readonly mode?: SortieMode;
		readonly locale?: SupportedLocale;
		readonly nodes?: readonly SortieHostNode[];
		readonly arcs?: readonly SortieRouteArc[];
		readonly staticRender?: boolean;
		readonly onClose?: () => void;
	},
): Effect.Effect<MountedSortiePalette> {
	return Effect.gen(function* () {
		const sortieId = `sortie-${++nextSortieId}`;
		const initial = createSortieState({ open: true, ...options });
		const governor = createFrameGovernor(initial.governor.tier);
		const audio = createSortieAudioSynth({
			enabled: initial.audio.enabled,
			muted: initial.audio.muted,
		});
		const entry: SortieRuntimeEntry = {
			state: initial,
			governor,
			audio,
			...(options?.onClose ? { onClose: options.onClose } : {}),
		};
		sortieRegistry.set(sortieId, entry);
		const mountScope = yield* Scope.make();
		const envLayer = Layer.succeed(AtomRegistry.AtomRegistry, AtomRegistry.make());
		const root = yield* BrowserHost.mountEffect(SortieComponent, { sortieId }, container).pipe(
			Effect.provide(envLayer),
			Effect.provideService(Scope.Scope, mountScope),
		);

		if (!options?.staticRender) {
			let lastTickMs = yield* Clock.currentTimeMillis;
			yield* Effect.forkIn(
				Effect.forever(
					Effect.gen(function* () {
						const interval = entry.governor.snapshot().intervalMs;
						yield* Effect.sleep(Duration.millis(interval));
						const nowMs = yield* Clock.currentTimeMillis;
						const delta = Math.max(0, nowMs - lastTickMs);
						lastTickMs = nowMs;
						const frameOverhead = Math.max(0, delta - interval);
						root.send(SortieMsg.Tick({ timestampMs: nowMs, frameMs: frameOverhead }));
					}),
				),
				mountScope,
			);
		}

		const mounted: MountedSortiePalette = {
			sortieId,
			getState: () => entry.state,
			setMode: (mode) => root.send(SortieMsg.SetMode({ mode })),
			dispose: () =>
				Effect.gen(function* () {
					yield* Scope.close(mountScope, Exit.void);
					yield* Effect.promise(() => audio.dispose());
					sortieRegistry.delete(sortieId);
				}),
		};
		return mounted;
	});
}
