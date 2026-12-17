import type * as Html from "@effect/ui/html/Html";
import { Card } from "@hudson/ui";
import {
	action,
	asRec,
	bytes,
	check,
	choose,
	confirmAction,
	form,
	type Live,
	list,
	type Rec,
	sentence,
	str,
	table,
	text,
} from "./host-screen-fields.ts";

export function hostsView<Msg>(
	h: Html.H<Msg>,
	active: string | undefined,
	d: Rec,
	confirm: Live["confirm"],
) {
	const fleet = list(asRec(d.fleet).hosts);
	const detail = asRec(d.detail);
	if (active) {
		const facts = asRec(detail.facts);
		const lines = list(asRec(d.logs).lines);
		return h.div.attr("data-slot", "host-detail").children(
			h.header
				.attr("data-slot", "index-header")
				.children(
					h.h1.children(computerName(detail.name, active)),
					action(h, "host-open", "All computers", "", "outline"),
				),
			Card(h, {
				title: "Details",
				description: [
					str(detail.mode) === "local"
						? ""
						: (HOST_MODES[str(detail.mode)] ?? sentence(detail.mode)),
					sentence(detail.state),
				]
					.filter(Boolean)
					.join(" · "),
				children: table(
					h,
					"As reported by the computer",
					[],
					[
						...Object.entries(HOST_FACTS)
							.filter(([key]) => facts[key] !== undefined && facts[key] !== null)
							.map(([key, label]) => [
								label,
								key === "platform"
									? platformName(str(facts[key]))
									: key === "memoryBytes"
										? bytes(facts[key])
										: str(facts[key], String(facts[key])),
							]),
						...list(facts.problems).map((p) => ["Needs attention", str(asRec(p).detail)]),
					],
					"This computer did not say anything about itself.",
				),
				footer: h.div
					.attr("data-slot", "host-detail-actions")
					.children(
						action(h, "host-refresh", "Refresh"),
						str(detail.mode) === "container" || str(detail.name).startsWith("cth_")
							? [
									action(
										h,
										"container-start",
										"Start",
										str(detail.containerHostId, str(detail.name)),
									),
									action(
										h,
										"container-stop",
										"Stop",
										str(detail.containerHostId, str(detail.name)),
									),
									confirmAction(
										h,
										confirm,
										"container-destroy",
										"container-destroy-confirm",
										"Remove container",
										"Confirm remove container",
										str(detail.containerHostId, str(detail.name)),
									),
								]
							: null,
					),
			}),
			Card(h, {
				title: "Logs",
				children: lines.length
					? h.pre
							.attrs({ "data-slot": "host-logs", tabindex: "0", "aria-label": "Host logs" })
							.children(
								lines
									.slice(-200)
									.map(
										(l) =>
											[
												logTime(l.ts ?? l.time ?? l.t),
												str(l.level),
												str(l.msg ?? l.message ?? l.event),
											]
												.filter(Boolean)
												.join(" ") || JSON.stringify(l),
									)
									.join("\n"),
							)
					: h.p.children("Nothing logged yet."),
			}),
		);
	}
	const preflight = asRec(d.sandboxPreflight);
	const sandboxProvider = (selected: string) =>
		choose(h, "Sandbox provider", "provider", SANDBOX_PROVIDERS, selected);
	return h.div.attr("data-slot", "host-fleet").children(
		h.header.attr("data-slot", "index-header").children(h.h1.children("Hosts")),
		Card(h, {
			title: "Computers",
			description: "Computers Hudson can run work on.",
			children: table(
				h,
				"Computers",
				["Computer", "Connection", "State", ""],
				fleet.map((x) => [
					computerName(x.name, str(x.name)),
					HOST_MODES[str(x.mode)] ?? sentence(x.mode),
					sentence(x.state),
					action(
						h,
						"host-open",
						`Open ${computerName(x.name, str(x.name))}`,
						str(x.name),
						"outline",
					),
				]),
				"No computers yet.",
			),
		}),
		Card(h, {
			title: "Add a computer",
			description: "Connect another machine over SSH, start one as a container, or rent a sandbox.",
			children: [
				h.div
					.attr("data-slot", "host-add-mode")
					.children(
						h.h4.children("Over SSH"),
						form(h, "host-add-ssh", "Add over SSH", [
							text(h, "SSH alias", "alias", "", { placeholder: "build-box" }),
							text(h, "Hostname (optional)", "hostname"),
							text(h, "User (optional)", "user"),
							text(h, "Port (optional)", "port", "", { inputmode: "numeric" }),
							text(h, "Identity file (optional)", "identityFile"),
						]),
					),
				h.div.attr("data-slot", "host-add-mode").children(
					h.h4.children("As a container"),
					form(h, "host-add-container", "Add container", [
						text(h, "Container name", "name", "", { placeholder: "scratch" }),
						choose(
							h,
							"Engine",
							"engine",
							[
								["docker", "Docker"],
								["apple", "Apple containers"],
							],
							"docker",
						),
						text(h, "Container image", "image", "", {
							placeholder: "ghcr.io/you/hudson-host:latest",
						}),
						text(h, "Container image digest (optional)", "imageDigest", "", {
							placeholder: "sha256:…",
						}),
						check(h, "No network", "isolated", false),
					]),
				),
				h.div.attr("data-slot", "host-add-mode").children(
					h.h4.children("As a sandbox"),
					form(h, "sandbox-preflight", "Check sandbox", [
						sandboxProvider(str(preflight.provider, "docker")),
						text(h, "CPUs (optional)", "cpu", "", { inputmode: "decimal", placeholder: "2" }),
						text(h, "Memory in MB (optional)", "memoryMb", "", {
							inputmode: "numeric",
							placeholder: "4096",
						}),
					]),
					preflight.provider
						? h.p
								.attrs({ role: "status", "data-slot": "sandbox-preflight" })
								.children(preflightText(preflight))
						: null,
					form(h, "host-add-sandbox", "Add sandbox", [
						sandboxProvider(str(preflight.provider, "docker")),
						text(h, "Sandbox image", "image", "", {
							placeholder: "ghcr.io/you/hudson-host:latest",
						}),
						text(h, "Sandbox image digest (optional)", "imageDigest", "", {
							placeholder: "sha256:…",
						}),
						text(h, "CPUs (optional)", "cpu", "", { inputmode: "decimal", placeholder: "2" }),
						text(h, "Memory in MB (optional)", "memoryMb", "", {
							inputmode: "numeric",
							placeholder: "4096",
						}),
					]),
				),
			],
		}),
	);
}

const SANDBOX_PROVIDERS: readonly (readonly [string, string])[] = [
	["docker", "Docker on this computer"],
	["fly", "Fly Machines"],
];
const preflightText = (preflight: Rec) => {
	const size = asRec(preflight.size);
	const name =
		SANDBOX_PROVIDERS.find(([id]) => id === str(preflight.provider))?.[1] ??
		str(preflight.provider);
	const cost =
		typeof size.costPerDay === "number"
			? `about US$${size.costPerDay.toFixed(2)} a day`
			: "no running cost";
	return preflight.refusal
		? `${name}: not available. ${str(preflight.refusal)}`
		: `${name}: ready, ${cost}.`;
};
const HOST_MODES: Readonly<Record<string, string>> = {
	local: "This computer",
	ssh: "SSH",
	container: "Container",
	sandbox: "Sandbox",
};
const HOST_FACTS: Readonly<Record<string, string>> = {
	version: "Hudson version",
	platform: "System",
	arch: "Processor",
	cores: "Cores",
	memoryBytes: "Memory",
	homePath: "Hudson data folder",
};
const PLATFORMS: Readonly<Record<string, string>> = {
	darwin: "macOS",
	linux: "Linux",
	win32: "Windows",
};
const platformName = (raw: string) => {
	const [os = "", arch] = raw.split("-");
	return `${PLATFORMS[os] ?? os}${arch ? ` (${arch})` : ""}`;
};
const computerName = (name: unknown, fallback: string) =>
	str(name) === "local" ? "This computer" : str(name, fallback);
const logTime = (value: unknown) =>
	typeof value === "number" && value > 0
		? new Date(value).toLocaleTimeString(undefined, { hour12: false })
		: str(value);
