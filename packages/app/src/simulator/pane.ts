import * as Component from "@effect/ui/Component";
import * as Html from "@effect/ui/html/Html";
import * as HtmlServer from "@effect/ui/html/HtmlServer";
import * as Mount from "@effect/ui/Mount";
import * as UiSchema from "@effect/ui/UiSchema";
import type {
	SimulatorDevice,
	SimulatorHardwareButton,
	SimulatorIsolationMode,
	SimulatorSlot,
} from "@hudson/protocol/bp/simulator";
import { Badge, Banner, Button, renderIcon } from "@hudson/ui";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

interface SimulatorSlotViewData {
	readonly slot: SimulatorSlot;
	readonly udid: string | null;
	readonly generation: number;
	readonly fps: number;
	readonly frameSeq: number;
	readonly width: number;
	readonly height: number;
	readonly frameDataUrl?: string | undefined;
	readonly inputAvailable: boolean;
	readonly banner?: string | undefined;
}

export interface SimulatorPaneViewData {
	readonly devices: readonly SimulatorDevice[];
	readonly slots: {
		readonly primary: SimulatorSlotViewData;
		readonly secondary: SimulatorSlotViewData | null;
	};
	readonly agentToolsEnabled: boolean;
	readonly isolationMode: SimulatorIsolationMode;
	readonly consentPopoverOpen: boolean;
	readonly activeThreadId?: string | undefined;
}

export type SimulatorPaneEvent =
	| { readonly kind: "select_device"; readonly slot: SimulatorSlot; readonly udid: string }
	| { readonly kind: "close_slot"; readonly slot: SimulatorSlot }
	| { readonly kind: "add_secondary_slot" }
	| { readonly kind: "boot"; readonly udid: string }
	| { readonly kind: "shutdown"; readonly udid: string }
	| { readonly kind: "rotate"; readonly udid: string; readonly direction: "left" | "right" }
	| { readonly kind: "fold"; readonly udid: string; readonly angle: number }
	| { readonly kind: "button"; readonly udid: string; readonly button: SimulatorHardwareButton }
	| { readonly kind: "screenshot"; readonly udid: string }
	| {
			readonly kind: "tap";
			readonly slot: SimulatorSlot;
			readonly udid: string;
			readonly generation: number;
			readonly x: number;
			readonly y: number;
	  }
	| { readonly kind: "toggle_consent_popover" }
	| { readonly kind: "toggle_device_consent"; readonly udid: string; readonly allow: boolean }
	| { readonly kind: "toggle_agent_tools"; readonly enabled: boolean }
	| { readonly kind: "set_isolation_mode"; readonly mode: SimulatorIsolationMode }
	| { readonly kind: "release_lease"; readonly udid: string; readonly threadId: string }
	| { readonly kind: "claim_lease"; readonly udid: string; readonly threadId: string };

type SimulatorPaneEmit<Msg> = (event: SimulatorPaneEvent) => Msg;

const USAGE_LABELS: Record<SimulatorDevice["usageState"], string> = {
	in_use: "In use",
	leased: "Leased",
	unassigned: "Unassigned",
	off: "Off",
};

const COVER_MAX_ANGLE = 36;

const SimulatorCanvasMount = Mount.make(
	"HudsonSimulatorCanvas",
	{ args: { frameDataUrl: Schema.String, generation: Schema.Number } },
	(node: HTMLCanvasElement, args) =>
		Effect.sync(() => {
			const ctx = node.getContext("2d");
			if (!ctx) return;
			const currentGen = Number(node.dataset.generation ?? "0");
			if (currentGen !== args.generation) {
				node.dataset.generation = String(args.generation);
			}
			if (!args.frameDataUrl) return;
			const img = new Image();
			img.onload = () => {
				if (Number(node.dataset.generation ?? "0") !== args.generation) return;
				ctx.clearRect(0, 0, node.width, node.height);
				ctx.drawImage(img, 0, 0, node.width, node.height);
			};
			img.src = args.frameDataUrl;
		}).pipe(Effect.as(Component.noop)),
);

function renderDevicePicker<Msg>(
	h: Html.H<Msg>,
	devices: readonly SimulatorDevice[],
	selectedUdid: string | null,
	otherSlotUdid: string | null,
	slot: SimulatorSlot,
	emit: SimulatorPaneEmit<Msg>,
) {
	const booted = devices.filter((d) => d.state === "Booted");
	const off = devices.filter((d) => d.state !== "Booted");
	const renderGroup = (label: string, items: readonly SimulatorDevice[]) =>
		items.length === 0
			? null
			: h.optgroup.attr("label", label).children(
					items.map((dev) => {
						const blocked = otherSlotUdid === dev.udid;
						const suffix = `${USAGE_LABELS[dev.usageState]}${dev.ownerThreadId ? ` (${dev.ownerThreadId.slice(0, 10)})` : ""}`;
						return h.option
							.key(dev.udid)
							.attrs({
								value: dev.udid,
								...(blocked ? { disabled: "" } : {}),
							})
							.children(`${dev.name} — ${suffix}`);
					}),
				);
	return h.select
		.attrs({
			"data-slot": "simulator-device-picker",
			"data-sim-slot": slot,
			"aria-label": `Select ${slot} simulator device`,
		})
		.value(selectedUdid ?? "")
		.on("change", ({ value }) => emit({ kind: "select_device", slot, udid: value }))
		.children(
			h.option.attr("value", "").children("Choose simulator…"),
			renderGroup("Booted", booted),
			renderGroup("Off", off),
		);
}

function renderSlotCard<Msg>(
	h: Html.H<Msg>,
	slotData: SimulatorSlotViewData,
	data: SimulatorPaneViewData,
	otherSlotUdid: string | null,
	emit: SimulatorPaneEmit<Msg>,
) {
	const device = data.devices.find((d) => d.udid === slotData.udid) ?? null;
	const hingeAngle = device?.hingeAngle ?? 180;
	const displayMode = hingeAngle <= COVER_MAX_ANGLE ? "cover" : "inner";
	const buttons: readonly { readonly id: SimulatorHardwareButton; readonly label: string }[] =
		device?.platform === "android"
			? [
					{ id: "back", label: "Back" },
					{ id: "home", label: "Home" },
					{ id: "lock", label: "Lock" },
					{ id: "vol_up", label: "Vol+" },
					{ id: "vol_down", label: "Vol-" },
				]
			: [
					{ id: "home", label: "Home" },
					{ id: "lock", label: "Lock" },
					{ id: "vol_up", label: "Vol+" },
					{ id: "vol_down", label: "Vol-" },
				];

	return h.section
		.key(`sim-slot-${slotData.slot}`)
		.attrs({
			"data-slot": "simulator-slot",
			"data-sim-slot": slotData.slot,
			"data-generation": String(slotData.generation),
		})
		.style({
			display: "grid",
			gap: "10px",
			padding: "12px",
			borderRadius: "10px",
			border: "1px solid var(--mc-line, #e5e5e7)",
			background: "var(--mc-surface, #ffffff)",
		})
		.children(
			h.header
				.style({
					display: "flex",
					alignItems: "center",
					justifyContent: "space-between",
					gap: "8px",
				})
				.children(
					renderDevicePicker(h, data.devices, slotData.udid, otherSlotUdid, slotData.slot, emit),
					device
						? Badge(h, {
								variant: device.usageState === "in_use" ? "default" : "secondary",
								children: USAGE_LABELS[device.usageState],
							})
						: null,
					slotData.slot === "secondary"
						? Button(h, {
								variant: "ghost",
								size: "sm",
								onPress: emit({ kind: "close_slot", slot: "secondary" }),
								children: renderIcon(h, "close", { size: 14 }),
							})
						: null,
				),
			!slotData.inputAvailable
				? Banner(h, {
						tone: "warning",
						title: slotData.banner ?? "View-only mode (Xcode 27+ required for touch/keyboard)",
					})
				: null,
			device
				? h.div
						.attrs({ "data-slot": "simulator-toolbar" })
						.style({ display: "flex", flexWrap: "wrap", gap: "6px", alignItems: "center" })
						.children(
							Button(h, {
								variant: "outline",
								size: "sm",
								onPress: emit({
									kind: device.state === "Booted" ? "shutdown" : "boot",
									udid: device.udid,
								}),
								children: device.state === "Booted" ? "Shutdown" : "Boot",
							}),
							Button(h, {
								variant: "outline",
								size: "sm",
								disabled: device.foldable,
								onPress: emit({ kind: "rotate", udid: device.udid, direction: "left" }),
								children: "Rotate L",
							}),
							Button(h, {
								variant: "outline",
								size: "sm",
								disabled: device.foldable,
								onPress: emit({ kind: "rotate", udid: device.udid, direction: "right" }),
								children: "Rotate R",
							}),
							Button(h, {
								variant: "outline",
								size: "sm",
								onPress: emit({ kind: "screenshot", udid: device.udid }),
								children: "Save Screenshot",
							}),
						)
				: null,
			device?.foldable
				? h.div
						.attrs({ "data-slot": "simulator-foldable-control" })
						.style({ display: "grid", gap: "4px" })
						.children(
							h.div
								.style({ display: "flex", justifyContent: "space-between", fontSize: "12px" })
								.children(
									h.span.children("Foldable hinge posture"),
									h.span
										.attr("data-slot", "simulator-hinge-readout")
										.children(`${Math.round(hingeAngle)}° (${displayMode})`),
								),
							h.input
								.attrs({
									type: "range",
									min: "0",
									max: "180",
									step: "1",
									"data-slot": "simulator-hinge-slider",
									"aria-label": `Hinge angle for ${device.name}`,
								})
								.value(String(Math.round(hingeAngle)))
								.on("input", ({ value }) =>
									emit({ kind: "fold", udid: device.udid, angle: Number(value) || 0 }),
								),
						)
				: null,
			h.div
				.attrs({ "data-slot": "simulator-stage" })
				.style({
					position: "relative",
					display: "grid",
					placeItems: "center",
					background: "#0f1115",
					borderRadius: "8px",
					padding: "8px",
				})
				.children(
					h.canvas
						.key(`canvas-${slotData.slot}-${slotData.generation}`)
						.attrs({
							width: String(slotData.width),
							height: String(slotData.height),
							"data-slot": "simulator-canvas",
							"data-fps": String(slotData.fps),
							"data-seq": String(slotData.frameSeq),
							"data-generation": String(slotData.generation),
							"aria-label": device ? `${device.name} live screen` : "Simulator live screen",
						})
						.style({ maxWidth: "100%", maxHeight: "460px", borderRadius: "6px" })
						.onMount(
							SimulatorCanvasMount({
								frameDataUrl: slotData.frameDataUrl ?? "",
								generation: slotData.generation,
							}),
						)
						.on("click", () =>
							device
								? emit({
										kind: "tap",
										slot: slotData.slot,
										udid: device.udid,
										generation: slotData.generation,
										x: Math.round(slotData.width / 2),
										y: Math.round(slotData.height / 2),
									})
								: emit({ kind: "toggle_consent_popover" }),
						),
				),
			device
				? h.div
						.attrs({ "data-slot": "simulator-hardware-buttons" })
						.style({ display: "flex", flexWrap: "wrap", gap: "6px" })
						.children(
							buttons.map((btn) =>
								Button(h, {
									variant: "ghost",
									size: "sm",
									onPress: emit({ kind: "button", udid: device.udid, button: btn.id }),
									children: btn.label,
								}).key(btn.id),
							),
						)
				: null,
		);
}

export function SimulatorPane<Msg>(
	h: Html.H<Msg>,
	options: {
		readonly data: SimulatorPaneViewData;
		readonly emit: SimulatorPaneEmit<Msg>;
	},
) {
	const { data, emit } = options;
	const primaryUdid = data.slots.primary.udid;
	const secondaryUdid = data.slots.secondary?.udid ?? null;

	return h.section
		.attrs({
			"data-slot": "simulator-pane",
			"aria-label": "Mobile Simulator",
		})
		.style({ display: "grid", gap: "12px", padding: "12px" })
		.children(
			h.header
				.style({
					display: "flex",
					alignItems: "center",
					justifyContent: "space-between",
					gap: "8px",
				})
				.children(
					h.div
						.style({ display: "flex", alignItems: "center", gap: "8px" })
						.children(
							h.strong.children("Simulators"),
							Badge(h, { variant: "secondary", children: `${data.slots.primary.fps} fps` }),
						),
					h.div.style({ display: "flex", gap: "6px" }).children(
						data.slots.secondary === null
							? Button(h, {
									variant: "outline",
									size: "sm",
									onPress: emit({ kind: "add_secondary_slot" }),
									children: "Add Secondary Slot",
								})
							: null,
						Button(h, {
							variant: "outline",
							size: "sm",
							onPress: emit({ kind: "toggle_consent_popover" }),
							children: "Consent & Isolation",
						}),
					),
				),
			data.consentPopoverOpen
				? h.div
						.attrs({ "data-slot": "simulator-consent-popover" })
						.style({
							display: "grid",
							gap: "8px",
							padding: "10px",
							borderRadius: "8px",
							border: "1px solid var(--mc-line, #e5e5e7)",
							background: "var(--mc-surface-muted, #f7f7f8)",
						})
						.children(
							h.div.style({ display: "flex", gap: "8px", alignItems: "center" }).children(
								Button(h, {
									variant: data.agentToolsEnabled ? "default" : "outline",
									size: "sm",
									onPress: emit({
										kind: "toggle_agent_tools",
										enabled: !data.agentToolsEnabled,
									}),
									children: data.agentToolsEnabled ? "Agent Tools: On" : "Agent Tools: Off",
								}),
								Button(h, {
									variant: "outline",
									size: "sm",
									onPress: emit({
										kind: "set_isolation_mode",
										mode: data.isolationMode === "isolated" ? "shared" : "isolated",
									}),
									children: `Mode: ${data.isolationMode}`,
								}),
							),
							...data.devices.map((dev) =>
								h.div
									.key(`consent-${dev.udid}`)
									.style({ display: "flex", justifyContent: "space-between", alignItems: "center" })
									.children(
										h.span.children(`${dev.name} (${dev.platform})`),
										h.div.style({ display: "flex", gap: "6px" }).children(
											Button(h, {
												variant: dev.consented ? "default" : "outline",
												size: "sm",
												onPress: emit({
													kind: "toggle_device_consent",
													udid: dev.udid,
													allow: !dev.consented,
												}),
												children: dev.consented ? "Revoke" : "Allow",
											}),
											dev.ownerThreadId && data.activeThreadId
												? Button(h, {
														variant: "ghost",
														size: "sm",
														onPress: emit({
															kind: "release_lease",
															udid: dev.udid,
															threadId: dev.ownerThreadId,
														}),
														children: "Release",
													})
												: data.activeThreadId
													? Button(h, {
															variant: "ghost",
															size: "sm",
															onPress: emit({
																kind: "claim_lease",
																udid: dev.udid,
																threadId: data.activeThreadId,
															}),
															children: "Claim",
														})
													: null,
										),
									),
							),
						)
				: null,
			h.div
				.attrs({ "data-slot": "simulator-slots-grid" })
				.style({
					display: "grid",
					gap: "12px",
					gridTemplateColumns: data.slots.secondary ? "1fr 1fr" : "1fr",
				})
				.children(
					renderSlotCard(h, data.slots.primary, data, secondaryUdid, emit),
					data.slots.secondary
						? renderSlotCard(h, data.slots.secondary, data, primaryUdid, emit)
						: null,
				),
		);
}

const SimulatorPaneHostMsg = UiSchema.TaggedEnum({
	Emit: { payload: Schema.String },
});

const SimulatorPaneHost = Html.component({
	name: "HudsonSimulatorPaneHost",
	props: Schema.Struct({
		dataJson: Schema.String,
	}),
	model: Schema.Struct({ revision: Schema.Int }),
	message: SimulatorPaneHostMsg,
}).make({
	init: () => ({ revision: 0 }),
	update: {
		Emit: ($) => $.model,
	},
	view: (h) => {
		const data = JSON.parse(h.props.dataJson) as SimulatorPaneViewData;
		return h.div.children(
			SimulatorPane(h, {
				data,
				emit: (ev) => SimulatorPaneHostMsg.Emit({ payload: JSON.stringify(ev) }),
			}),
		);
	},
});

export function renderSimulatorPaneHtml(data: SimulatorPaneViewData) {
	return HtmlServer.renderToHtml(SimulatorPaneHost, { dataJson: JSON.stringify(data) });
}
