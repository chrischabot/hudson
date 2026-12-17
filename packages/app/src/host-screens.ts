import type * as Html from "@effect/ui/html/Html";
import type * as View from "@effect/ui/View";
import type { OutboxWirePort } from "@hudson/client";
import { DESKTOP_BRIDGE_GLOBAL_KEY } from "@hudson/platform/desktop-ipc";
import { encodeUlidAt, mintUuidv7Sync } from "@hudson/shared/identity";
import { Banner, Card } from "@hudson/ui";
import {
	SETTINGS_SCREEN_REGISTRY,
	type SettingsProbeKind,
	type SettingsScreenId,
} from "@hudson/ui-logic";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { agentSettings } from "./agents/settings.ts";
import { hostsView } from "./host-hosts-view.ts";
import {
	action,
	asRec,
	check,
	choose,
	confirmAction,
	form,
	type Live,
	list,
	optional,
	PRODUCT_ORIGIN,
	positive,
	type Rec,
	str,
	table,
	text,
	when,
} from "./host-screen-fields.ts";
import { keyOf, reads, sourceTarget } from "./host-screen-reads.ts";
import { installModelStyles, modelPolicyChange } from "./host-settings-models.ts";
import { OWNED, railOrder } from "./host-settings-trust.ts";
import { settingsView } from "./host-settings-views.ts";
import { sourcesView } from "./host-sources-view.ts";
import { showReplySpeed } from "./reply-speed.ts";
import type { MountedHudsonApp } from "./shell.ts";
import { type HostScreensView, type HostScreenTarget, PROBE_LABELS } from "./workspace-views.ts";

type Form = Readonly<Record<string, string>>;
type Node<Msg> = View.Input<Msg>;

const HOST_SCREENS: ReadonlySet<SettingsScreenId> = new Set([
	"account",
	"advanced",
	"browser",
	"channels",
	"models",
	"payments",
	"preauthorisations",
	"projects",
	"storage",
	"usage",
]);
const gesture = () => {
	let raw = "";
	for (const b of crypto.getRandomValues(new Uint8Array(64))) raw += String.fromCharCode(b);
	return btoa(raw).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/u, "");
};
const probeEntry = (server: Rec) => {
	const t = asRec(asRec(server.entry).transport);
	return {
		transport:
			t.type === "http"
				? { type: "http", url: str(t.url), ...(t.headers ? { headers: t.headers } : {}) }
				: {
						type: "stdio",
						command: str(t.command),
						...(Array.isArray(t.args) ? { args: t.args } : {}),
						...(t.env ? { env: t.env } : {}),
						...(typeof t.cwd === "string" ? { cwd: t.cwd } : {}),
					},
	};
};
const ATTACH_TRIES = 40;
const ATTACH_PAUSE_MS = 250;
const quoteIdent = (name: string) => `"${name.replaceAll('"', '""')}"`;

const ulid = (prefix: string) =>
	`${prefix}${encodeUlidAt(Effect.runSync(Clock.currentTimeMillis))}`;

const hostScreensView: HostScreensView = {
	replaces: (target) => target.kind !== "settings" || HOST_SCREENS.has(target.screenId),
	render: (h, target, raw) => {
		const live = asRec(raw) as Partial<Live>;
		const key = keyOf(target);
		if (live.key !== key || live.loading)
			return h.p
				.attrs({ role: "status", "data-slot": "host-screen-loading" })
				.children("Loading from the host…");
		const state = live as Live;
		const body = renderTarget(h, target, state);
		return h.div.attrs({ "data-slot": "host-screen", "data-host-screen": key }).children(
			h.div.key("notice").children(
				state.notice
					? Banner(h, {
							tone: state.notice.tone,
							title: state.notice.tone === "destructive" ? "Not saved" : "Done",
							description: state.notice.text,
						}).attrs({ role: state.notice.tone === "destructive" ? "alert" : "status" })
					: null,
			),
			h.div.key("errors").children(
				Object.keys(state.errors).length > 0
					? Banner(h, {
							tone: "warning",
							title: "Some of this couldn’t load",
							description: [...new Set(Object.values(state.errors))].join(" "),
						})
					: null,
			),
			h.div.key("probes").children(probesRow(h, target, state)),
			h.div.key(`body:${key}`).children(body),
		);
	},
};

function probesRow<Msg>(h: Html.H<Msg>, target: HostScreenTarget, state: Live) {
	const kinds =
		target.kind === "settings" && target.screenId !== "models"
			? SETTINGS_SCREEN_REGISTRY[target.screenId].probeKinds
			: [];
	return kinds.length
		? h.div
				.attr("data-slot", "settings-probes")
				.children(
					kinds.map((kind) =>
						h.div
							.key(kind)
							.children(
								action(h, "probe", PROBE_LABELS[kind], kind),
								state.probes[kind]
									? h.span
											.attrs({ "data-probe-result": kind, role: "status" })
											.children(state.probes[kind])
									: null,
							),
					),
				)
		: null;
}

function renderTarget<Msg>(h: Html.H<Msg>, target: HostScreenTarget, state: Live): Node<Msg> {
	const d = state.data;
	switch (target.kind) {
		case "hosts":
			return hostsView(h, target.hostId, d, state.confirm);
		case "spaces":
			return target.slug ? spaceView(h, d, state.confirm) : spacesView(h, d);
		case "sources":
			return sourcesView(h, target.projectId, d);
		case "settings":
			break;
	}
	return settingsView(h, target.screenId, state);
}

function spacesView<Msg>(h: Html.H<Msg>, d: Rec) {
	const spaces = list(asRec(d.list).spaces);
	return h.div.attr("data-slot", "spaces-index").children(
		Card(h, {
			title: "Spaces",
			description: "Small databases with a view, kept on this host.",
			children: table(
				h,
				"Spaces",
				["Title", "Tables", "Updated", ""],
				spaces.map((sp) => [
					str(sp.title) + (sp.pinned === true ? " · pinned" : ""),
					str(sp.tableCount, "0"),
					when(sp.updatedAt),
					action(h, "space-open", `Open ${str(sp.title)}`, str(sp.slug), "ghost"),
				]),
				"No Spaces yet.",
			),
		}),
		Card(h, {
			title: "New Space",
			children: form(h, "space-create", "Create Space", [
				text(h, "Title", "title", "", { placeholder: "Reading list" }),
				text(h, "Short name for links", "slug", "", { placeholder: "reading-list" }),
				text(h, "Description (optional)", "description"),
				choose(
					h,
					"Start from",
					"template",
					[
						["tracker", "Tracker"],
						["comparison", "Comparison"],
						["itinerary", "Itinerary"],
						["blank", "Blank"],
					],
					"tracker",
				),
				check(h, "Pin to the top", "pinned", false),
			]),
		}),
	);
}

function spaceView<Msg>(h: Html.H<Msg>, d: Rec, confirm: Live["confirm"]) {
	const space = asRec(asRec(d.space).space);
	const slug = str(space.slug);
	const previews = asRec(d.previews);
	const result = asRec(d.result);
	const columns = Array.isArray(result.columns) ? result.columns.map((c) => str(c)) : [];
	return h.div.attrs({ "data-slot": "space-board", "data-space": slug }).children(
		Card(h, {
			title: str(space.title, slug),
			description: [str(space.description), `updated ${when(space.updatedAt)}`]
				.filter(Boolean)
				.join(" · "),
			children: list(space.tables).map((t) => {
				const preview = asRec(previews[str(t.name)]);
				const cols = Array.isArray(preview.columns) ? preview.columns.map((c) => str(c)) : [];
				return h.section.key(str(t.name)).children(
					table(
						h,
						`${str(t.name)} (${str(t.rowCount, "0")} rows)`,
						cols,
						list(preview.rows).map((r) =>
							cols.map((c) => str(r[c], r[c] === null ? "" : JSON.stringify(r[c]))),
						),
						`No rows in ${str(t.name)}.`,
					),
				);
			}),
			footer: h.div.children(
				action(h, "space-pin", space.pinned === true ? "Unpin" : "Pin", {
					slug,
					pinned: space.pinned !== true,
				}),
				confirmAction(
					h,
					confirm,
					"space-delete",
					"space-delete-confirm",
					"Delete Space",
					"Confirm delete Space",
					slug,
				),
			),
		}),
		Card(h, {
			title: "Ask the Space",
			description: "Read with a SELECT, or change rows with INSERT, UPDATE or DELETE.",
			children: [
				form(
					h,
					"space-sql",
					"Run",
					[
						h.label.attr("data-slot", "setting-row").children(
							h.span.children("SQL"),
							h.textarea
								.key(`sql:${str(d.sql)}`)
								.class("hudson-input")
								.attrs({
									name: "sql",
									"aria-label": "SQL",
									rows: "4",
									spellcheck: "false",
									value: str(d.sql),
								}),
						),
					],
					slug,
				),
				result.columns
					? table(
							h,
							`Result (${str(result.rowCount, "0")} rows${result.truncated === true ? ", truncated" : ""})`,
							columns,
							list(result.rows).map((r) =>
								columns.map((c) => str(r[c], r[c] === null ? "" : JSON.stringify(r[c]))),
							),
							"The query returned no rows.",
						)
					: result.changes !== undefined
						? h.p.attr("role", "status").children(`${str(result.changes)} rows changed.`)
						: null,
			],
		}),
	);
}

export function attachHostScreens(input: {
	readonly doc: Document;
	readonly mountEl?: HTMLElement;
	readonly signal: AbortSignal;
	readonly controller: MountedHudsonApp["controller"];
	readonly hostId: string;
	readonly wire: OutboxWirePort;
	readonly upload: (file: File, hash: string) => Promise<void>;
	readonly install: (view: HostScreensView) => () => void;
}) {
	const { controller, doc, hostId, signal } = input;
	if (signal.aborted) return { show: () => {} };
	const run = <A, E>(effect: Effect.Effect<A, E>) => Effect.runPromise(effect);
	const uninstall = input.install(hostScreensView);
	installModelStyles(doc);
	signal.addEventListener("abort", uninstall, { once: true });
	let target: HostScreenTarget | undefined;
	let live: Live | undefined;
	let generation = 0;
	let screenGeneration = 0;
	let signInSeq = 0;
	let activeSignIn:
		| { readonly token: number; attemptId?: string | undefined; readonly abort: AbortController }
		| undefined;
	signal.addEventListener("abort", () => {
		activeSignIn?.abort.abort();
		activeSignIn = undefined;
	});
	const currentScreen = () => ({
		screen: screenGeneration,
		key: target ? keyOf(target) : live?.key,
	});
	const onScreen = (snap: { readonly screen: number; readonly key: string | undefined }) =>
		!signal.aborted && screenGeneration === snap.screen && live?.key === snap.key;
	const publish = (next: Live) => {
		live = next;
		if (!signal.aborted)
			controller.updateWorkspace((prev) => ({
				...prev,
				settings: { ...prev.settings, live: next },
			}));
	};
	const patch = (change: Partial<Live>) => {
		if (live) publish({ ...live, ...change });
	};
	const read = <A = unknown>(method: string, params: Rec, readSignal: AbortSignal = signal) =>
		run(
			controller.services.hostQueries.fetch<A>(hostId, method, params, {
				signal: readSignal,
				force: true,
			}),
		);
	const write = async (method: string, params: Rec) => {
		const requestId = mintUuidv7Sync();
		const targetKey = `${method}:screen:${requestId}`;
		await run(
			controller.outbox.enqueue({
				requestId,
				hostId,
				threadId: null,
				localId: requestId,
				operationKind: "mutation",
				targetKey,
				payload: params,
			}),
		);
		await run(controller.outbox.dispatchOnce(controller.controllerId, input.wire));
		const receipt = await run(controller.outbox.getUiReceipt("mutation", targetKey, requestId));
		const detail = receipt?.detailJson ? (JSON.parse(receipt.detailJson) as unknown) : null;
		if (receipt?.status === "applied") return asRec(detail);
		if (receipt?.status === "rejected" || receipt?.status === "conflict")
			throw new Error(str(asRec(detail).reason, "The host refused this change."));
		throw new Error("Saved on this device. It is sent when the host is reachable again.");
	};

	const load = async (next: HostScreenTarget, attempt = 0): Promise<void> => {
		const mine = ++generation;
		const key = keyOf(next);
		publish({
			key,
			loading: true,
			data: {},
			errors: {},
			probes: live?.key === key ? live.probes : {},
		});
		const entries = Object.entries(reads(next, hostId));
		const settled = await Promise.allSettled(entries.map(([, [m, p]]) => read(m, p)));
		const detached = settled.some(
			(outcome) => outcome.status === "rejected" && asRec(outcome.reason).code === "detached",
		);
		if (detached && attempt < ATTACH_TRIES) {
			await run(Effect.sleep(ATTACH_PAUSE_MS));
			return mine === generation && !signal.aborted ? load(next, attempt + 1) : undefined;
		}
		const data: Record<string, unknown> = {};
		const errors: Record<string, string> = {};
		settled.forEach((outcome, i) => {
			const name = entries[i]?.[0] ?? "";
			if (outcome.status === "fulfilled") data[name] = outcome.value;
			else errors[name] = str(asRec(outcome.reason).message, "The host could not be reached.");
		});
		if (next.kind === "hosts" && next.hostId) {
			const entry = list(asRec(data.fleet).hosts).find(
				(x) => x.name === next.hostId || x.hostId === next.hostId,
			);
			await read("host.detail", { host: str(entry?.name, next.hostId) }).then(
				(value) => {
					data.detail = value;
				},
				(error) => {
					errors.detail = str(asRec(error).message, "The host did not answer.");
				},
			);
		}
		if (next.kind === "spaces" && next.slug && data.space) {
			const previews: Record<string, unknown> = {};
			for (const t of list(asRec(asRec(data.space).space).tables))
				previews[str(t.name)] = await read("spaces.query", {
					slug: next.slug,
					sql: `SELECT * FROM ${quoteIdent(str(t.name))} LIMIT 50`,
				}).catch(() => ({}));
			data.previews = previews;
		}
		if (mine !== generation) return;
		publish({ key, loading: false, data, errors, probes: live?.probes ?? {} });
	};

	const done = async (text: string) => {
		const snap = currentScreen();
		const current = target;
		if (current) await load(current);
		if (onScreen(snap)) patch({ notice: { tone: "success", text } });
	};
	const settingsWrite = async (change: Rec) => {
		const fresh = asRec(await read("host.settings.get", {}));
		const loaded = asRec(live?.data.settings).settingsRevision;
		if (loaded !== undefined && fresh.settingsRevision !== loaded) {
			if (target) await load(target);
			throw new Error(
				"These settings changed on the host since you opened them. Review and save again.",
			);
		}
		await write("host.settings.set", { settings: change });
		return done("Saved on the host.");
	};

	const agents = agentSettings({
		read,
		write,
		done,
		show: (agentSignIn) => {
			if (live) patch({ data: { ...live.data, agentSignIn } });
		},
		waiting: () => str(asRec(live?.data.agentSignIn).attemptId),
	});
	const forms: Record<string, (form: Form, value: string, el: HTMLFormElement) => Promise<void>> = {
		...agents.forms,
		"account-save": async (f) => {
			if (!f.ownerName?.trim()) throw new Error("Give your name.");
			const zone = f.timezone?.trim() ?? "";
			if (zone && !Intl.supportedValuesOf("timeZone").includes(zone) && zone !== "UTC")
				throw new Error(
					`Unknown time zone ${zone}. Pick one from the list, such as Europe/Amsterdam.`,
				);
			await write("account.op", {
				op: "setup",
				args: { ...optional(f, "ownerName"), ...optional(f, "timezone") },
			});
			return done("Account updated.");
		},
		"account-erase": async (f, accountId) => {
			if (f.confirm?.trim().toLowerCase() !== "erase")
				throw new Error('Type "erase" to confirm erasing the account.');
			const snap = currentScreen();
			const erased = await write("account.erase", { accountId, confirm: true });
			if (onScreen(snap))
				patch({
					notice: {
						tone: "success",
						text: `Account erased. ${list(erased.erasedThreads).length} threads removed.`,
					},
				});
		},
		"host-settings": (f, _value, el) => {
			const change: Record<string, unknown> = {};
			for (const box of Array.from(el.querySelectorAll<HTMLInputElement>("input[type=checkbox]")))
				change[box.name] = box.checked;
			const name = f.name?.trim() ?? "";
			const loaded = str(asRec(asRec(live?.data.settings).settings).name);
			if (name) change.name = name;
			else if (loaded) throw new Error("Give this computer a name.");
			const origin = f[PRODUCT_ORIGIN]?.trim() ?? "";
			const url = origin ? URL.parse(origin) : null;
			if (origin && (!url || !/^https?:$/u.test(url.protocol) || url.username || url.password))
				throw new Error(
					"Give the telemetry server as a web address, such as https://telemetry.example.",
				);
			if (PRODUCT_ORIGIN in f) change[PRODUCT_ORIGIN] = origin || null;
			const slots = f["runSlots.limit"]?.trim() ?? "";
			if (slots && !/^[1-9]\d*$/u.test(slots))
				throw new Error(
					"Threads that can run at once must be a whole number above zero, or blank.",
				);
			if ("runSlots.limit" in f) change["runSlots.limit"] = slots ? Number(slots) : null;
			return settingsWrite(change);
		},
		"thread-import": async (f, _value, el) => {
			const file = el.querySelector<HTMLInputElement>("input[type=file]")?.files?.[0];
			if (!file) throw new Error("Choose a thread archive to import.");
			patch({ busy: `Uploading ${file.name}…` });
			const digest = await crypto.subtle.digest("SHA-256", await file.arrayBuffer());
			const hash = Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join(
				"",
			);
			await input.upload(file, hash);
			await write("thread.import", { blob: hash, title: f.title?.trim() ?? "" });
			return done(
				`Imported ${f.title?.trim() ? `“${f.title.trim()}”` : file.name} as a new thread.`,
			);
		},
		"browser-preferences": async (f) => {
			await write("browser.preferences.set", {
				hostId,
				preferredOwnerHost: f.preferredOwnerHost?.trim() || null,
			});
			return done("Browser preference saved.");
		},
		"channel-update": async (f, bindingId, el) => {
			await write("channel.binding.update", {
				bindingId,
				label: f.label?.trim() ?? "",
				status: el.querySelector<HTMLInputElement>("input[name=active]")?.checked
					? "active"
					: "paused",
			});
			return done("Channel saved.");
		},
		"preauth-add": async (f) => {
			const statement = f.statement?.trim() ?? "";
			if (!statement) throw new Error("Describe what the approval allows.");
			const items = (name: string) =>
				(f[name] ?? "")
					.split(",")
					.map((m) => m.trim())
					.filter(Boolean);
			const kind = f.kind === "send" || f.kind === "action" ? f.kind : "spend";
			const currency = (f.currency?.trim() || "EUR").toUpperCase();
			if (kind === "spend" && !/^[A-Z]{3}$/u.test(currency))
				throw new Error("Give the currency as a three-letter code, such as EUR or USD.");
			const amount = f.perAction?.trim().replace(",", ".") ?? "";
			if (amount && !/^\d+(\.\d{1,2})?$/u.test(amount))
				throw new Error("Give the most per purchase as an amount, such as 80 or 12.50.");
			const digits =
				new Intl.NumberFormat("en", { style: "currency", currency }).resolvedOptions()
					.maximumFractionDigits ?? 2;
			const terms =
				kind === "spend"
					? {
							...(items("merchants").length ? { merchants: items("merchants") } : {}),
							...(amount
								? { perAction: { minor: Math.round(Number(amount) * 10 ** digits), currency } }
								: {}),
						}
					: kind === "send"
						? {
								...(items("recipients").length ? { recipients: items("recipients") } : {}),
								...optional(f, "channel"),
							}
						: optional(f, "pattern");
			await write("preauth.set", {
				preauth: {
					id: ulid("pa_"),
					kind,
					scope: { kind: "account" },
					statement,
					...terms,
					source: { kind: "settings" },
					createdAt: new Date().toISOString().replace(/\.\d{3}Z$/u, "Z"),
				},
			});
			return done("Approval added.");
		},
		"space-create": async (f, _value, el) => {
			const slug = f.slug?.trim() ?? "";
			const title = f.title?.trim() ?? "";
			if (!title || !slug) throw new Error("Give the Space a title and a short name.");
			await write("spaces.create", {
				slug,
				title,
				...optional(f, "description"),
				template: f.template ?? "blank",
				pinned: el.querySelector<HTMLInputElement>("input[name=pinned]")?.checked === true,
			});
			await run(controller.navigate(`/spaces/${encodeURIComponent(slug)}`));
		},
		"space-sql": async (f, slug) => {
			const sql = f.sql?.trim() ?? "";
			if (!sql) throw new Error("Write a statement to run.");
			const snap = currentScreen();
			const reading = /^\s*(select|with|pragma|explain)\b/iu.test(sql);
			const result = reading
				? await read("spaces.query", { slug, sql })
				: await write("spaces.mutate", { slug, sql });
			if (!reading && target && onScreen(snap)) await load(target);
			if (live && onScreen(snap)) patch({ data: { ...live.data, sql, result } });
		},
		"source-create": async (f, _value, el) => {
			const scope = target?.kind === "sources" ? target.projectId : "";
			if (!el.querySelector<HTMLInputElement>("input[name=consent]")?.checked)
				throw new Error("Agree that this source may alert this room before adding it.");
			let config: unknown = {};
			if (f.config?.trim())
				try {
					config = JSON.parse(f.config);
				} catch {
					throw new Error("Settings must be valid JSON.");
				}
			const snap = currentScreen();
			const created = await write("events.source.create", {
				target: sourceTarget(scope),
				provider: f.provider ?? "github",
				config,
				...optional(f, "secret"),
				consent: true,
			});
			if (target && onScreen(snap)) await load(target);
			if (live && onScreen(snap))
				patch({
					data: { ...live.data, setup: created.setup },
					notice: {
						tone: "success",
						text:
							str(asRec(created.receipt).status) === "needs_owner"
								? "The source needs your approval before it starts."
								: "Source added.",
					},
				});
		},
		"browser-extension": async (f, _value, el) => {
			await write("browser.preferences.set", {
				hostId,
				humanInput: el.querySelector<HTMLInputElement>("input[name=humanInput]")?.checked === true,
				idleCloseMinutes: f.idleCloseMinutes ? Number(f.idleCloseMinutes) : null,
			});
			return done("Extension settings saved.");
		},
		onepassword: async (f, _value, el) => {
			const vaults = (f.allowedVaults ?? "")
				.split(",")
				.map((v) => v.trim())
				.filter(Boolean);
			await write("secrets.1password.configure", {
				desktopEnabled:
					el.querySelector<HTMLInputElement>("input[name=desktopEnabled]")?.checked === true,
				...optional(f, "serviceAccountToken"),
				allowedVaults: vaults,
			});
			return done("1Password settings saved.");
		},
		"capability-server": async (f) => {
			const name = f.name?.trim() ?? "";
			if (!name) throw new Error("Give the tool server a name.");
			const transport =
				f.transport === "http"
					? (() => {
							const url = f.url?.trim() ?? "";
							if (!/^https?:\/\//u.test(url))
								throw new Error("Give the server's http or https URL.");
							return { type: "http", url };
						})()
					: (() => {
							const command = f.command?.trim() ?? "";
							if (!command) throw new Error("Give the command that starts the server.");
							const args = (f.args ?? "")
								.split("\n")
								.map((a) => a.trim())
								.filter(Boolean);
							return { type: "stdio", command, ...(args.length ? { args } : {}) };
						})();
			patch({ busy: `Testing ${name}…` });
			const tested = asRec(await read("capability.server.probe", { entry: { transport } }));
			if (tested.ok !== true)
				throw new Error(`${name} did not answer (${str(tested.stage)}): ${str(tested.error)}`);
			await write("capability.server.save", { name, entry: { transport }, gesture: gesture() });
			return done(`${name} added with ${str(tested.toolCount, "0")} tools.`);
		},
		"capability-skill": async (f) => {
			const source = f.source?.trim() ?? "";
			if (!source) throw new Error("Give the folder, archive or repository of the skill.");
			const installed = asRec(
				await write("capability.skill.install", { source, gesture: gesture() }),
			);
			return done(`Skill ${str(asRec(installed.item).name)} installed.`);
		},
		"host-add-ssh": async (f) => {
			const alias = f.alias?.trim() ?? "";
			if (!alias) throw new Error("Give the SSH alias of the computer.");
			await write("host.add", {
				mode: "ssh",
				alias,
				...optional(f, "hostname"),
				...optional(f, "user"),
				...optional(f, "port", (v) => Math.round(positive(v, "Port"))),
				...optional(f, "identityFile"),
			});
			return done(`${alias} added.`);
		},
		"host-add-container": async (f, _value, el) => {
			await write("host.add", {
				mode: "container",
				name: f.name?.trim() ?? "",
				engine: f.engine === "apple" ? "apple" : "docker",
				image: f.image?.trim() ?? "",
				...optional(f, "imageDigest"),
				...(el.querySelector<HTMLInputElement>("input[name=isolated]")?.checked
					? { network: "none" }
					: {}),
			});
			return done(`${f.name ?? "Container"} added.`);
		},
		"notifications-quiet-hours": async (f) => {
			const start = f.quietStart?.trim() ?? "";
			const end = f.quietEnd?.trim() ?? "";
			const hhmm = /^([01]\d|2[0-3]):[0-5]\d$/u;
			if ((start && !end) || (!start && end))
				throw new Error("Give both a start and end time for quiet hours, or leave both blank.");
			if (start && (!hhmm.test(start) || !hhmm.test(end)))
				throw new Error("Give quiet hours as times of day, such as 22:00 and 07:00.");
			const timezone = f.timezone?.trim() || "UTC";
			if (timezone !== "UTC" && !Intl.supportedValuesOf("timeZone").includes(timezone))
				throw new Error(
					`Unknown time zone ${timezone}. Pick one from the list, such as Europe/Amsterdam.`,
				);
			await write("channel.notify.preferences", {
				quietHours: start && end ? { start, end } : null,
				timezone,
			});
			return done(start ? `Quiet from ${start} until ${end}.` : "Quiet hours turned off.");
		},
		"channel-connect": async (f) => {
			const platform =
				f.platform === "slack" || f.platform === "imessage" ? f.platform : "telegram";
			const label = f.label?.trim() ?? "";
			if (!label) throw new Error("Give the channel a name, such as My phone.");
			const botToken = f.botToken?.trim() ?? "";
			const appToken = f.appToken?.trim() ?? "";
			if (platform !== "imessage" && !botToken)
				throw new Error(`Paste the bot token from ${platform === "slack" ? "Slack" : "Telegram"}.`);
			if (platform === "slack" && !appToken)
				throw new Error("Paste the app-level token from Slack as well.");
			const snap = currentScreen();
			const created = await write("channel.binding.create", {
				platform,
				label,
				runtime: "local",
				secrets: {
					...(botToken ? { botToken } : {}),
					...(appToken ? { appToken } : {}),
				},
			});
			const bindingId = str(asRec(created.binding).bindingId);
			const link = bindingId ? await write("channel.link.begin", { bindingId }) : {};
			if (target && onScreen(snap)) await load(target);
			if (live && onScreen(snap))
				patch({
					data: { ...live.data, link: { ...link, bindingId } },
					notice: { tone: "success", text: `${label} connected. Link it to you to finish.` },
				});
		},
		"sandbox-preflight": async (f) => {
			const snap = currentScreen();
			const spec: Record<string, unknown> = {
				provider: f.provider?.trim() || "docker",
				...optional(f, "cpu", (v) => positive(v, "CPUs")),
				...optional(f, "memoryMb", (v) => Math.round(positive(v, "Memory"))),
			};
			const preflight = asRec(await read("sandbox.preflight", { spec }));
			if (live && onScreen(snap)) patch({ data: { ...live.data, sandboxPreflight: preflight } });
		},
		"host-add-sandbox": async (f) => {
			await write("host.add", {
				mode: "sandbox",
				provider: f.provider?.trim() ?? "",
				image: f.image?.trim() ?? "",
				...optional(f, "imageDigest"),
				...optional(f, "cpu", (v) => positive(v, "CPUs")),
				...optional(f, "memoryMb", (v) => Math.round(positive(v, "Memory"))),
			});
			return done("Sandbox added.");
		},
	};
	const actions: Record<string, (value: string) => Promise<void>> = {
		...agents.actions,
		probe: (kind) => probe(kind as SettingsProbeKind),
		"preauth-remove": async (id) => {
			await write("preauth.remove", { id });
			return done("Approval removed.");
		},
		"hire-notice-approve": async (value) => {
			await write("preauth.set", { hireNotice: JSON.parse(value) });
			return done("Hire notice preauthorised.");
		},
		"suggestion-approve": async (value) => {
			await write("preauth.set", { preauth: JSON.parse(value) });
			return done("Standing approval added.");
		},
		"payments-move": async (value) => {
			const { rail, by } = JSON.parse(value) as { rail: string; by: number };
			const order = [...railOrder(asRec(live?.data.payments))];
			const from = order.indexOf(rail);
			const to = from + by;
			if (from < 0 || to < 0 || to >= order.length) return;
			[order[from], order[to]] = [order[to] ?? rail, rail];
			await write("payments.preferences.set", { hostId, railOrder: order });
			return done("Payment order saved.");
		},
		"project-open": async (projectId) => {
			await run(controller.navigate(`/p/${encodeURIComponent(projectId)}`));
		},
		"channel-link": async (bindingId) => {
			const snap = currentScreen();
			const link = await write("channel.link.begin", { bindingId });
			if (live && onScreen(snap)) patch({ data: { ...live.data, link: { ...link, bindingId } } });
		},
		"channel-remove": async (bindingId) => {
			await write("channel.binding.remove", { bindingId });
			return done("Channel removed.");
		},
		"payments-reset": async () => {
			await write("payments.preferences.set", { hostId, railOrder: null });
			return done("Default payment order restored.");
		},
		"host-open": async (name) => {
			await run(controller.navigate(name ? `/hosts/${encodeURIComponent(name)}` : "/hosts"));
		},
		"container-start": async (containerHostId) => {
			await write("container.start", { containerHostId });
			return done("Container started.");
		},
		"container-stop": async (containerHostId) => {
			await write("container.stop", { containerHostId });
			return done("Container stopped.");
		},
		"container-destroy-confirm": async (containerHostId) => {
			await write("container.destroy", { containerHostId });
			await run(controller.navigate("/hosts"));
		},
		"space-open": async (slug) => {
			await run(controller.navigate(`/spaces/${encodeURIComponent(slug)}`));
		},
		"space-pin": async (value) => {
			const { slug, pinned } = JSON.parse(value) as { slug: string; pinned: boolean };
			await write("spaces.update", { slug, pinned });
			return done(pinned ? "Pinned." : "Unpinned.");
		},
		"space-delete-confirm": async (slug) => {
			await write("spaces.delete", { slug });
			await run(controller.navigate("/spaces"));
		},
		"source-test": async (sourceId) => {
			const snap = currentScreen();
			const scope = target?.kind === "sources" ? target.projectId : "";
			const tested = asRec(
				await write("events.source.test", { target: sourceTarget(scope), sourceId }),
			);
			if (target && onScreen(snap)) await load(target);
			if (live && onScreen(snap))
				patch({ data: { ...live.data, checks: tested.checks, checkDetail: tested.detail } });
		},
		"source-state": async (value) => {
			const scope = target?.kind === "sources" ? target.projectId : "";
			const { sourceId, state } = JSON.parse(value) as { sourceId: string; state: string };
			await write("events.source.update", { target: sourceTarget(scope), sourceId, state });
			return done(state === "paused" ? "Source paused." : "Source resumed.");
		},
		"source-remove": async (sourceId) => {
			const scope = target?.kind === "sources" ? target.projectId : "";
			await write("events.source.remove", { target: sourceTarget(scope), sourceId });
			return done("Source removed.");
		},
		"browser-pair": async () => {
			const snap = currentScreen();
			const code = await write("browser.pair.begin", {});
			if (live && onScreen(snap)) patch({ data: { ...live.data, code } });
		},
		"browser-unpair": async (key) => {
			await write("browser.pair.revoke", { key });
			return done("Browser unpaired.");
		},
		"onepassword-refresh": async () => {
			const refreshed = await write("secrets.1password.refresh", { force: true });
			return done(`${str(refreshed.itemCount, "0")} 1Password items refreshed.`);
		},
		"capability-mutate": async (value) => {
			const ref = JSON.parse(value) as Rec;
			if (ref.action === "remove") return;
			await write("capability.item.mutate", { ...ref, gesture: gesture() });
			return done(str(ref.name) + (ref.action === "enable" ? " enabled." : " disabled."));
		},
		"capability-remove-confirm": async (value) => {
			const ref = JSON.parse(value) as Rec;
			await write("capability.item.mutate", { ...ref, action: "remove", gesture: gesture() });
			return done(`${str(ref.name)} removed.`);
		},
		"capability-restart": async (server) => {
			const restarted = asRec(await write("capability.server.restart", { server }));
			return done(`${server} restarted: ${str(restarted.state)}.`);
		},
		"capability-undo": async (value) => {
			const { type, source, scope, scopeRef } = JSON.parse(value) as Rec;
			if (type === "mcp_server")
				await write("capability.server.undo", {
					source,
					scope: OWNED.has(str(scope)) ? scope : "owner",
					...(scopeRef ? { scopeRef } : {}),
					gesture: gesture(),
				});
			else await write("capability.skill.install", { source, gesture: gesture() });
			return done("Change undone.");
		},
		"host-refresh": async () => {
			if (target) await load(target);
		},
		"model-policy": async (value) => {
			const policy = await write(
				"inference.policy.set",
				modelPolicyChange(live?.data.policy, value),
			);
			if (live) patch({ data: { ...live.data, policy } });
			showReplySpeed(controller, policy);
		},
		"inference-signin": async () => {
			if (activeSignIn) return;
			const snap = currentScreen();
			const token = ++signInSeq;
			const abort = new AbortController();
			const combined = AbortSignal.any([signal, abort.signal]);
			activeSignIn = { token, abort };
			try {
				const started = await write("inference.signin.start", { mode: "first", listen: "host" });
				const attemptId = str(started.attemptId);
				const authUrl = str(started.authUrl);
				if (combined.aborted || activeSignIn?.token !== token) {
					if (attemptId)
						await write("inference.signin.cancel", { attemptId }).catch(() => undefined);
					return;
				}
				if (!attemptId || !authUrl) throw new Error("OpenAI sign-in could not start.");
				activeSignIn.attemptId = attemptId;
				if (live && onScreen(snap))
					patch({ data: { ...live.data, pendingSignIn: { attemptId, authUrl } } });
				const win = doc.defaultView;
				const bridge = (win as Record<string, unknown> | null)?.[DESKTOP_BRIDGE_GLOBAL_KEY] as
					| { readonly invoke?: (channel: string, payload?: unknown) => Promise<unknown> }
					| undefined;
				if (typeof bridge?.invoke === "function") {
					void bridge.invoke("hudson:auth:external", authUrl).catch(() => undefined);
				} else {
					win?.open(authUrl, "_blank", "noopener,noreferrer");
				}
				const terminal = new Set(["completed", "failed", "cancelled", "expired", "interrupted"]);
				while (!combined.aborted) {
					const listed = asRec(await read("inference.profiles.list", { attemptId }, combined));
					if (combined.aborted || activeSignIn?.token !== token) return;
					const attempt = asRec(listed.attempt);
					const phase = str(attempt.phase);
					if (terminal.has(phase)) {
						if (activeSignIn?.token === token) activeSignIn = undefined;
						if (phase === "cancelled") {
							if (target && onScreen(snap)) await load(target);
							return;
						}
						const profileId = str(attempt.profileId);
						if (phase !== "completed" || !profileId) {
							if (target && onScreen(snap)) await load(target);
							throw new Error(`Sign-in did not finish (${phase || "failed"}).`);
						}
						await write("inference.limit.probe", { profileId });
						await write("inference.profile.update", { profileId, defaultProfile: true }).catch(
							() => undefined,
						);
						await write("account.op", { op: "setup", args: { profileId } }).catch(() => undefined);
						if (combined.aborted) return;
						const after = asRec(await read("inference.profiles.list", {}, combined));
						if (combined.aborted) return;
						const profile = list(after.profiles).find((p) => p.profileId === profileId);
						if (
							profile &&
							profile.connection === "connected" &&
							profile.planUsage === "enabled" &&
							(profile.admission === "ok" || profile.admission === "unchecked")
						) {
							controller.updateWorkspace((prev) => ({ ...prev, openAiSignIn: undefined }));
							return done("Signed in with OpenAI.");
						}
						controller.updateWorkspace((prev) => ({
							...prev,
							openAiSignIn: {
								status: "failed",
								error: "Signed in, but this OpenAI account cannot run Hudson.",
							},
						}));
						if (target && onScreen(snap)) await load(target);
						throw new Error("Signed in, but this OpenAI account cannot run Hudson.");
					}
					await Effect.runPromise(Effect.sleep("1 second"), { signal: combined });
				}
			} catch (error) {
				if (combined.aborted) return;
				throw error;
			} finally {
				if (activeSignIn?.token === token) activeSignIn = undefined;
			}
		},
		"inference-signin-cancel": async (attemptId) => {
			const snap = currentScreen();
			const current = activeSignIn;
			activeSignIn = undefined;
			current?.abort.abort();
			const id = attemptId || current?.attemptId || "";
			if (id) await write("inference.signin.cancel", { attemptId: id }).catch(() => undefined);
			if (target && onScreen(snap)) await load(target);
		},
		"inference-signout": async (profileId) => {
			if (!profileId) return;
			await write("inference.signout", { profileId, scope: "host" });
			const after = asRec(await read("inference.profiles.list", {}));
			const stillSignedIn = list(after.profiles).some(
				(p) =>
					p.connection === "connected" &&
					p.planUsage === "enabled" &&
					(p.admission === "ok" || p.admission === "unchecked"),
			);
			controller.updateWorkspace((prev) => ({
				...prev,
				openAiSignIn: stillSignedIn ? undefined : { status: "signed_out" },
			}));
			return done("Signed out of OpenAI.");
		},
	};

	const probes = controller.services.settingsProbes;
	const probe = async (kind: SettingsProbeKind) => {
		const execute = async (): Promise<string> => {
			switch (kind) {
				case "ReadFacts": {
					const f = asRec(await read("host.facts", {}));
					return `Hudson ${str(f.version)} on ${str(f.name)} (${str(f.platform)})`;
				}
				case "ToolServerProbe": {
					const servers = list(
						asRec(await read("capability.list", { type: "mcp_server" })).items,
					).filter((i) => i.enabled === true);
					if (!servers.length) return "No tool servers enabled.";
					const out = await Promise.all(
						servers.map((i) =>
							read("capability.server.probe", { entry: probeEntry(asRec(i.server)) }).then(
								(r) =>
									asRec(r).ok === true
										? `${str(i.name)} answered with ${str(asRec(r).toolCount, "0")} tools`
										: `${str(i.name)} failed at ${str(asRec(r).stage)}: ${str(asRec(r).error)}`,
								(e) => `${str(i.name)} failed: ${str(asRec(e).message)}`,
							),
						),
					);
					return out.join(" · ");
				}
			}
		};
		await run(
			probes.runProbe({
				hostId,
				kind,
				inputs: target ? keyOf(target) : null,
				execute: () => Effect.tryPromise(execute),
			}),
		);
	};
	const probeWatch = Effect.runFork(
		Stream.runForEach(SubscriptionRef.changes(probes.state), (state) =>
			Effect.sync(() => {
				const next: Record<string, string> = {};
				for (const [kind, entry] of state)
					next[kind] =
						entry.status === "ready"
							? str(entry.result)
							: entry.status === "error"
								? `Failed: ${str(entry.errorMessage)}`
								: entry.status === "probing"
									? "Testing…"
									: "";
				if (live && JSON.stringify(next) !== JSON.stringify(live.probes)) patch({ probes: next });
			}),
		),
	);
	signal.addEventListener("abort", () => void Effect.runFork(Fiber.interrupt(probeWatch)));
	void run(probes.setActiveHost(hostId));

	const inFlightActions = new Set<string>();
	const perform = async (actionKey: string, task: () => Promise<void>) => {
		if (inFlightActions.has(actionKey)) return;
		const snap = currentScreen();
		inFlightActions.add(actionKey);
		patch({ notice: undefined, busy: "Working…" });
		try {
			await task();
		} catch (error) {
			if (onScreen(snap)) {
				patch({
					notice: {
						tone: "destructive",
						text: error instanceof Error ? error.message : "The host refused this change.",
					},
				});
			}
		} finally {
			inFlightActions.delete(actionKey);
			if (inFlightActions.size === 0 && onScreen(snap)) {
				patch({ busy: undefined });
			}
		}
	};
	let secretField = controller.getState().workspace.settings.toolSecretField;
	const stopSecrets = controller.subscribe(() => {
		const { toolSecretField, lastSavedScreen } = controller.getState().workspace.settings;
		if (toolSecretField === secretField) return;
		secretField = toolSecretField;
		if (lastSavedScreen === "tools" && target && keyOf(target) === "settings:tools")
			void load(target);
	});
	signal.addEventListener("abort", stopSecrets, { once: true });
	const eventTarget: EventTarget = input.mountEl ?? doc;
	const act = (actionName: string, value: string) => {
		const handler = actions[actionName];
		const actionKey = `action:${actionName}:${value}`;
		if (!handler || inFlightActions.has(actionKey)) return handler !== undefined;
		if (live?.confirm) patch({ confirm: undefined });
		void perform(actionKey, () => handler(value));
		return true;
	};
	eventTarget.addEventListener(
		"click",
		(event) => {
			const button = (event.target as Element | null)?.closest?.<HTMLElement>(
				"[data-screen-action]",
			);
			if (!button) return;
			const actionName = button.dataset.screenAction ?? "";
			const value = button.dataset.screenValue ?? "";
			if (actionName === "confirm-cancel") {
				event.preventDefault();
				patch({ confirm: undefined });
				return;
			}
			if (actionName === "container-destroy" || actionName === "space-delete") {
				event.preventDefault();
				patch({ confirm: { action: actionName, value }, notice: undefined });
				return;
			}
			if (actionName === "capability-mutate") {
				let isRemove = false;
				try {
					isRemove = (JSON.parse(value) as Rec).action === "remove";
				} catch {}
				if (isRemove) {
					event.preventDefault();
					patch({ confirm: { action: actionName, value }, notice: undefined });
					return;
				}
			}
			if (act(actionName, value)) event.preventDefault();
		},
		{ signal },
	);
	eventTarget.addEventListener(
		"change",
		(event) => {
			const { dataset, value } = event.target as HTMLSelectElement;
			if (dataset.screenChoice)
				act(
					dataset.screenChoice,
					JSON.stringify({ ...JSON.parse(dataset.screenValue ?? "{}"), value }),
				);
		},
		{ signal },
	);
	eventTarget.addEventListener(
		"submit",
		(event) => {
			const el = (event.target as Element | null)?.closest?.<HTMLFormElement>("[data-screen-form]");
			const formName = el?.dataset.screenForm ?? "";
			const handler = forms[formName];
			if (!el || !handler) return;
			event.preventDefault();
			const value = el.dataset.screenValue ?? "";
			const actionKey = `form:${formName}:${value}`;
			if (inFlightActions.has(actionKey)) return;
			if (live?.confirm) patch({ confirm: undefined });
			const fields: Record<string, string> = {};
			for (const [name, fieldValue] of new FormData(el))
				if (typeof fieldValue === "string") fields[name] = fieldValue;
			void perform(actionKey, () => handler(fields, value, el));
		},
		{ signal },
	);
	doc.addEventListener(
		"keydown",
		(event) => {
			if ((event as KeyboardEvent).key === "Escape" && live?.confirm) {
				patch({ confirm: undefined });
			}
		},
		{ signal },
	);

	return {
		show: (next: HostScreenTarget | undefined) => {
			const changed = (next && keyOf(next)) !== (target && keyOf(target));
			target = next;
			if (!changed) return;
			screenGeneration += 1;
			if (next) {
				void load(next);
			} else {
				generation += 1;
				live = undefined;
				if (!signal.aborted) {
					controller.updateWorkspace((prev) =>
						prev.settings.live === undefined
							? prev
							: { ...prev, settings: { ...prev.settings, live: undefined } },
					);
				}
			}
		},
	};
}
