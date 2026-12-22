import type * as Html from "@effect/ui/html/Html";
import type * as View from "@effect/ui/View";
import { Card, Empty } from "@hudson/ui";
import type { SettingsScreenId } from "@hudson/ui-logic";
import {
	action,
	asRec,
	bytes,
	check,
	choose,
	day,
	form,
	type Live,
	list,
	productTelemetryFields,
	sentence,
	str,
	table,
	text,
	when,
} from "./host-screen-fields.ts";
import { modelsView } from "./host-settings-models.ts";
import { trustSettingsView } from "./host-settings-trust.ts";

type Node<Msg> = View.Input<Msg>;

const AREAS: Readonly<Record<string, string>> = {
	threads: "Threads",
	blobs: "Files and attachments",
	exports: "Exports",
	trash: "Trash",
	quarantine: "Held for review",
	moves: "Threads being moved",
	releases: "Updates",
	logs: "Logs",
	skills: "Skills",
	databases: "Databases",
};
const CHANNEL_PLATFORMS: Readonly<Record<string, string>> = {
	telegram: "Telegram",
	slack: "Slack",
	imessage: "Messages",
	discord: "Discord",
	whatsapp: "WhatsApp",
	github: "GitHub",
};

const TIME_ZONES_LIST = "hudson-time-zones";
function timeZoneList<Msg>(h: Html.H<Msg>) {
	return h.datalist
		.attr("id", TIME_ZONES_LIST)
		.children(Intl.supportedValuesOf("timeZone").map((zone) => h.option.attr("value", zone)));
}

export function settingsView<Msg>(
	h: Html.H<Msg>,
	screenId: SettingsScreenId | "privacy",
	state: Live,
): Node<Msg> {
	const d = state.data;
	const resolvedId: string = screenId;
	if (resolvedId === "privacy") {
		return privacyView(h, d);
	}
	switch (screenId) {
		case "account": {
			const row = list(asRec(d.overview).rows)[0] ?? {};
			const accountId = str(row.id);
			return h.div.children(
				Card(h, {
					title: "Account",
					description: accountId
						? "How Hudson addresses you, and the time zone it plans your day in."
						: "This computer has no Hudson account yet.",
					children: [
						form(h, "account-save", "Save account", [
							text(h, "Your name", "ownerName", str(row.ownerName), { autocomplete: "name" }),
							text(h, "Time zone", "timezone", str(row.timezone), {
								placeholder: "Europe/Amsterdam",
								list: TIME_ZONES_LIST,
								autocomplete: "off",
							}),
						]),
						timeZoneList(h),
					],
				}),
				accountId
					? Card(h, {
							title: "Delete this account",
							description:
								"Erasing the account removes every thread and its history from this computer. It cannot be undone.",
							children: form(
								h,
								"account-erase",
								"Erase account",
								[text(h, 'Type "erase" to confirm', "confirm", "", { autocomplete: "off" })],
								accountId,
							),
						}).attr("data-slot", "settings-danger-zone")
					: null,
			);
		}
		case "advanced": {
			const s = asRec(asRec(d.settings).settings);
			return Card(h, {
				title: "Advanced",
				description: "How Hudson runs on this computer.",
				children: form(h, "host-settings", "Save advanced settings", [
					text(h, "Computer name", "name", str(s.name), {
						placeholder: "Uses the computer's own name",
					}),
					text(
						h,
						"Threads that can run at once (blank for no limit)",
						"runSlots.limit",
						str(s["runSlots.limit"]),
						{ inputmode: "numeric" },
					),
					...productTelemetryFields(h, s),
				]),
			});
		}
		case "storage": {
			const st = asRec(d.storage);
			const disk = asRec(st.disk);
			const titles = new Map(
				list(asRec(d.threads).threads).map((t) => [str(t.threadId), str(t.title)] as const),
			);
			return h.div.children(
				Card(h, {
					title: "Storage",
					description:
						(st.disk ? `${bytes(disk.freeBytes)} free of ${bytes(disk.totalBytes)} · ` : "") +
						`measured ${when(st.measuredAt)}`,
					children: [
						table(
							h,
							"Space by area",
							["Area", "Size"],
							list(st.areas).map((a) => [AREAS[str(a.area)] ?? sentence(a.area), bytes(a.bytes)]),
							"Nothing stored yet.",
						),
						table(
							h,
							"Largest threads",
							["Thread", "Size"],
							list(st.threads)
								.filter((t) => typeof t.bytes === "number" && t.bytes > 0)
								.slice(0, 20)
								.map((t) => [titles.get(str(t.threadId)) || "Untitled thread", bytes(t.bytes)]),
							"No threads take up space yet.",
						),
					],
				}),
				Card(h, {
					title: "Import a thread",
					description:
						"Upload a thread archive exported from Hudson. It arrives as a new thread on this computer.",
					children: form(h, "thread-import", "Import archive", [
						h.label
							.attr("data-slot", "setting-row")
							.children(
								h.span.children("Archive file"),
								h.input.attrs({ type: "file", name: "archive", "aria-label": "Archive file" }),
							),
						text(h, "Title (optional)", "title"),
					]),
				}),
			);
		}
		case "browser":
			return browserView(h, d);
		case "channels":
			return channelsView(h, d);
		case "models":
			return modelsView(h, d);
		case "usage": {
			const rows = list(asRec(d.usage).rows);
			const columns = [
				["bucketStartMs", "Date"],
				["model", "Model"],
				["attempts", "Requests"],
				["failedAttempts", "Failed"],
				["inputTokens", "Input tokens"],
				["outputTokens", "Output tokens"],
				["cachedTokens", "Cached tokens"],
				["reasoningTokens", "Reasoning tokens"],
			] as const;
			const shown = columns.filter(([key]) => rows.some((r) => r[key] !== undefined));
			return Card(h, {
				title: "Usage",
				description: "Model use on this computer over the last 30 days.",
				children: table(
					h,
					"Model use",
					shown.map(([, label]) => label),
					rows.map((r) =>
						shown.map(([key]) =>
							key === "bucketStartMs"
								? day(r[key])
								: typeof r[key] === "number"
									? r[key].toLocaleString()
									: str(r[key]),
						),
					),
					"No model use in the last 30 days.",
				),
			});
		}
		case "notifications":
			return notificationsView(h, d);
		default:
			return trustSettingsView(h, screenId as SettingsScreenId, state);
	}
}

function privacyView<Msg>(h: Html.H<Msg>, d: Live["data"]) {
	const s = asRec(asRec(d.settings).settings);
	const row = list(asRec(d.overview).rows)[0] ?? {};
	const accountId = str(row.id);
	const origin = str(s["telemetry.product.origin"]);
	return h.div.attr("data-slot", "host-privacy-view").children(
		Card(h, {
			title: "Privacy & Telemetry",
			description: "Every outbound data flow and local redaction guard on this computer.",
			children: [
				form(h, "host-settings", "Save privacy settings", [...productTelemetryFields(h, s)]),
				table(
					h,
					"Outbound data & redaction audit",
					["Flow", "Status", "Detail"],
					[
						[
							"Anonymous usage counts",
							s["telemetry.product.usage"] === true ? "Enabled" : "Off",
							"Daily active install, version, and platform counts only.",
						],
						[
							"Crash reports",
							s["telemetry.product.crashes"] === true ? "Enabled" : "Off",
							"Hudson stack positions only; paths and prompts stripped.",
						],
						[
							"Telemetry endpoint",
							origin ? origin : "Disabled",
							origin ? "Configured on host." : "Nothing is sent until a telemetry server is set.",
						],
						[
							"Secret redaction",
							"Active",
							"Registered secrets, PEM keys, JWTs, and tokens are scrubbed before disk persistence.",
						],
					],
					"",
				),
			],
		}),
		Card(h, {
			title: "Local history & erasure",
			description:
				"Delete local conversation history while keeping settings, or erase the entire account.",
			children: [
				action(h, "history-delete-confirm", "Delete local history", "", "outline"),
				accountId
					? form(
							h,
							"account-erase",
							"Erase everything",
							[text(h, 'Type "erase" to confirm', "confirm", "", { autocomplete: "off" })],
							accountId,
						)
					: null,
			],
		}).attr("data-slot", "settings-danger-zone"),
	);
}

function browserView<Msg>(h: Html.H<Msg>, d: Live["data"]) {
	const b = asRec(d.browsers);
	const hosts = list(b.hosts);
	const pairing = asRec(d.pairing);
	const ext = asRec(pairing.extensionSettings);
	const code = asRec(d.code);
	const relay = str(pairing.relay);
	const headless = str(pairing.headless);
	return h.div.children(
		Card(h, {
			title: "Browser",
			description: "Choose which computer's Chrome Hudson uses for browser tasks.",
			children: [
				table(
					h,
					"Computers with Chrome",
					["Computer", "Online", "Your Chrome", "Background Chrome"],
					hosts.map((x) => [
						str(x.name),
						x.connected === true ? "Online" : "Offline",
						x.ownerChromeConnected === true ? "Connected" : "Not connected",
						str(x.headless) === "unknown" ? "Not checked" : sentence(x.headless),
					]),
					"No computers with Chrome yet.",
				),
				form(h, "browser-preferences", "Save", [
					choose(
						h,
						"Use Chrome on",
						"preferredOwnerHost",
						[
							["", "Any available computer"],
							...hosts.map((x) => [str(x.name), str(x.name)] as const),
						],
						str(b.preferredOwnerHost),
					),
				]),
			],
		}),
		Card(h, {
			title: "Chrome extension",
			description: [
				relay === "running"
					? "The extension relay is running."
					: relay
						? `The extension relay is ${sentence(relay).toLowerCase()}.`
						: "",
				headless === "available"
					? "Background Chrome is available."
					: headless && headless !== "unknown"
						? `Background Chrome is ${sentence(headless).toLowerCase()}.`
						: "",
			]
				.filter(Boolean)
				.join(" "),
			children: [
				table(
					h,
					"Paired browsers",
					["Browser", "Connected", "Tabs", "Paired", ""],
					list(pairing.pairings).map((p) => [
						str(p.name, "Chrome"),
						p.connected === true ? "Yes" : "No",
						str(p.tabs, "0"),
						when(p.pairedAt),
						action(
							h,
							"browser-unpair",
							`Unpair ${str(p.name, "this browser")}`,
							str(p.key),
							"ghost",
						),
					]),
					"No browsers paired yet.",
				),
				code.code
					? h.p
							.attrs({ "data-slot": "pairing-code", role: "status" })
							.children(
								`Enter ${str(code.display, str(code.code))} in the Hudson extension before ${when(code.expiresAt)}.`,
							)
					: null,
				action(h, "browser-pair", "Pair a browser", "", "secondary"),
				form(h, "browser-extension", "Save extension settings", [
					check(h, "Allow human-like typing and clicking", "humanInput", ext.humanInput !== false),
					choose(
						h,
						"Close the browser after inactivity",
						"idleCloseMinutes",
						[
							["", "Never"],
							["10", "10 minutes"],
							["30", "30 minutes"],
							["60", "60 minutes"],
						],
						ext.idleCloseMinutes === null || ext.idleCloseMinutes === undefined
							? ""
							: str(ext.idleCloseMinutes),
					),
				]),
			],
		}),
	);
}

function channelsView<Msg>(h: Html.H<Msg>, d: Live["data"]) {
	const bindings = list(asRec(d.bindings).bindings);
	const link = asRec(d.link);
	return h.div.children(
		Card(h, {
			title: "Channels",
			description: bindings.length
				? "Chat apps where you can talk to Hudson."
				: "Talk to Hudson from a chat app on your phone.",
			children: bindings.length
				? bindings.map((b) => {
						const id = str(b.bindingId);
						const platform = CHANNEL_PLATFORMS[str(b.platform)] ?? sentence(b.platform);
						return h.article
							.key(id)
							.attrs({ "aria-label": `Channel ${str(b.label, platform)}` })
							.children(
								h.h4.children(`${str(b.label, platform)} · ${platform}`),
								h.p.children(
									sentence(b.status) +
										(b.statusReason ? ` (${sentence(b.statusReason).toLowerCase()})` : "") +
										(typeof b.lastInboundAt === "number" && b.lastInboundAt > 0
											? ` · last message ${when(b.lastInboundAt)}`
											: " · no messages yet"),
								),
								link.bindingId === id && link.code
									? h.p.attrs({ "data-slot": "channel-link-code", role: "status" }).children(
											str(link.instructions).startsWith("https://")
												? [
														"To link it to you, ",
														h.a
															.attrs({
																href: str(link.instructions),
																target: "_blank",
																rel: "noopener noreferrer",
															})
															.children(`open the chat in ${platform}`),
														".",
													]
												: [
														`To link it to you, send this message to Hudson in ${platform}: `,
														h.code.children(str(link.instructions, str(link.code))),
													],
										)
									: action(h, "channel-link", "Link my account", id, "secondary"),
								form(
									h,
									"channel-update",
									"Save channel",
									[
										text(h, "Channel name", "label", str(b.label)),
										check(h, "Active", "active", str(b.status) === "active"),
									],
									id,
								),
								action(h, "channel-remove", `Remove ${str(b.label, platform)}`, id, "ghost"),
							);
					})
				: Empty(h, {
						icon: "mail",
						title: "No channels connected",
						description: "Connect a Telegram bot, a Slack app or Messages below.",
					}),
		}),
		Card(h, {
			title: "Connect a channel",
			children: form(
				h,
				"channel-connect",
				"Connect",
				[
					choose(
						h,
						"App",
						"platform",
						[
							["telegram", "Telegram"],
							["slack", "Slack"],
							["imessage", "Messages (this Mac)"],
						],
						"telegram",
					),
					text(h, "Channel name", "label", "", { placeholder: "My phone" }),
					h.div
						.attr("data-channel-fields", "telegram slack")
						.children(
							text(h, "Bot token", "botToken", "", { type: "password", autocomplete: "off" }),
						),
					h.div
						.attr("data-channel-fields", "slack")
						.children(
							text(h, "App-level token", "appToken", "", { type: "password", autocomplete: "off" }),
						),
				],
				"",
				"telegram",
			).attr("data-slot", "channel-connect"),
		}),
	);
}

function notificationsView<Msg>(h: Html.H<Msg>, d: Live["data"]) {
	const prefs = asRec(d.prefs);
	const quiet = asRec(prefs.quietHours);
	return Card(h, {
		title: "Quiet hours",
		description:
			"Hold back non-urgent notifications overnight. Leave both times blank to be notified at any hour.",
		children: [
			form(h, "notifications-quiet-hours", "Save quiet hours", [
				text(h, "Quiet from", "quietStart", str(quiet.start), { type: "time" }),
				text(h, "Quiet until", "quietEnd", str(quiet.end), { type: "time" }),
				text(h, "Time zone", "timezone", str(prefs.timezone, "UTC"), {
					placeholder: "Europe/Amsterdam",
					list: TIME_ZONES_LIST,
					autocomplete: "off",
				}),
			]),
			timeZoneList(h),
		],
	});
}
