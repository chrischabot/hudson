import { readFileSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { parseArgs } from "node:util";
import * as Html from "@effect/ui/html/Html";
import * as HtmlServer from "@effect/ui/html/HtmlServer";
import {
	parseSemVer,
	RELEASE_CHANNELS,
	type StandardReleaseChannel,
} from "@hudson/protocol/release";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import welcomeCss from "./whiteboard/welcome.css" with { type: "text" };

interface DesktopReleaseKeyConfig {
	readonly keyId: string;
	readonly publicKey: string;
}

interface DesktopRoomBuildOptions {
	readonly version?: string;
	readonly channel?: StandardReleaseChannel;
	readonly updateOrigin?: string;
	readonly releaseKeys?: readonly DesktopReleaseKeyConfig[];
}

interface ShellPageSpec {
	readonly title: string;
	readonly heading: string;
	readonly lines: readonly string[];
	readonly status?: boolean;
	readonly roomForm?: boolean;
	readonly enrolForm?: boolean;
	readonly footer?: { readonly heading: string; readonly line: string };
	readonly actions: readonly (readonly [path: string, label: string])[];
}

const PAGES: Readonly<Record<string, ShellPageSpec>> = {
	"pair.html": {
		title: "Connect Hudson",
		heading: "Connect your Hudson room",
		lines: [
			"Open the Chief room on this machine, paste a room link, or paste a host invitation from another Hudson device.",
		],
		roomForm: true,
		enrolForm: true,
		footer: {
			heading: "New to Hudson?",
			line: "Set up Hudson on this computer and sign in with your AI subscription.",
		},
		actions: [["/setup", "Set up this computer"]],
	},
	"working.html": {
		title: "Hudson",
		heading: "Setting up Hudson",
		lines: ["This takes a moment. Hudson opens your Chief room when it is ready."],
		status: true,
		actions: [],
	},
	"signin.html": {
		title: "Sign in with OpenAI",
		heading: "Sign in with OpenAI",
		lines: [
			"Sign in with your OpenAI account. Your browser opens to finish signing in, and Hudson continues here once you finish.",
		],
		actions: [["/signin/start", "Sign in with OpenAI"]],
	},
	"signin-wait.html": {
		title: "Finish signing in",
		heading: "Finish signing in in your browser",
		lines: [
			"Hudson is waiting for the browser to confirm. You can close the browser tab afterwards.",
		],
		status: true,
		actions: [["/signin/cancel", "Cancel"]],
	},
	"signin-failed.html": {
		title: "Sign-in did not finish",
		heading: "Sign-in did not finish",
		lines: ["The browser did not confirm the sign-in, or this subscription cannot run Hudson."],
		actions: [["/signin/start", "Try again"]],
	},
};

const render = async (spec: ShellPageSpec) => {
	const Page = Html.component({
		name: "DesktopShellPage",
		model: Schema.Null,
		message: Schema.Never,
	}).make({
		init: () => null,
		update: ($) => $.model,
		view: (h) =>
			h.main.children(
				spec.roomForm
					? h.form
							.class("personal")
							.attrs({ method: "get", action: "hudson-desktop://app/whiteboard" })
							.children(
								h.svg
									.attrs({
										viewBox: "0 0 86 46",
										width: "72",
										height: "42",
										fill: "none",
										stroke: "currentColor",
										"stroke-width": "1.65",
										"stroke-linejoin": "round",
										"stroke-linecap": "round",
										"aria-hidden": "true",
									})
									.children(
										h.path.attr(
											"d",
											"M4 8Q13 6 27 7L26 28Q14 30 3 28ZM57 18Q70 16 81 18L81 39Q69 40 56 39Z M9 14h12m-12 6h7m46 5h12m-12 6h7",
										),
										h.path.attrs({ d: "M32 19Q43 9 52 24l-7-2m7 2-1-8", stroke: "var(--focus)" }),
									),
								h.div.children(
									h.strong.children("Whiteboard"),
									h.p.children("Draw on this Mac or talk it through with your Codex plan."),
								),
								h.button.attr("type", "submit").children("Open personal whiteboard"),
							)
					: null,
				h.h1.children(spec.heading),
				...spec.lines.map((line) =>
					(spec.status ? h.p.attr("role", "status") : h.p).children(line),
				),
				...(spec.roomForm
					? [
							h.form
								.attr("method", "get")
								.attr("action", "hudson-desktop://app/connect")
								.children(
									h.label.children("Room link", h.input.attr("name", "room").attr("type", "url")),
									h.button.attr("type", "submit").children("Open room"),
								),
						]
					: []),
				...(spec.enrolForm
					? [
							h.h2.children("Use this computer with your account"),
							h.form
								.attr("method", "get")
								.attr("action", "hudson-desktop://app/enrol/start")
								.children(
									h.label.children(
										"Control plane",
										h.input.attr("name", "origin").attr("type", "url"),
									),
									h.label.children("Account", h.input.attr("name", "account").attr("type", "text")),
									h.button.attr("type", "submit").children("Get a device code"),
								),
						]
					: []),
				...(spec.footer
					? [h.h2.children(spec.footer.heading), h.p.children(spec.footer.line)]
					: []),
				...spec.actions.map(([path, label]) =>
					h.form
						.attr("method", "get")
						.attr("action", `hudson-desktop://app${path}`)
						.children(h.button.attr("type", "submit").children(label)),
				),
			),
	});
	const { html } = await Effect.runPromise(HtmlServer.renderToHtml(Page, {}));
	return `<!doctype html><html lang=en><head><meta charset="utf-8"><title>${spec.title}</title>${spec.roomForm ? `<style>${welcomeCss}</style>` : ""}</head>${html}</html>`;
};

const AUTHORITY_USERINFO_RE = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\/[^/?#]*@/u;
const BASE64_RE = /^[A-Za-z0-9+/]+={0,2}$/u;

function validateReleaseChannel(raw: string): StandardReleaseChannel {
	if (!(RELEASE_CHANNELS as readonly string[]).includes(raw)) {
		throw new Error(
			`Invalid release channel "${raw}". Expected one of: ${RELEASE_CHANNELS.join(", ")}.`,
		);
	}
	return raw as StandardReleaseChannel;
}

function validateVersion(raw: string): string {
	if (parseSemVer(raw) === undefined) {
		throw new Error(`Invalid semantic version "${raw}".`);
	}
	return raw;
}

function validateUpdateOrigin(raw: string): string {
	if (AUTHORITY_USERINFO_RE.test(raw)) {
		throw new Error("updateOrigin must not include credentials.");
	}
	let parsed: URL;
	try {
		parsed = new URL(raw);
	} catch {
		throw new Error(`Invalid updateOrigin URL "${raw}".`);
	}
	if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
		throw new Error(`updateOrigin must use https: or http: protocol, got "${parsed.protocol}".`);
	}
	if (parsed.username !== "" || parsed.password !== "") {
		throw new Error("updateOrigin must not include credentials.");
	}
	if (parsed.pathname !== "/" || parsed.search !== "" || parsed.hash !== "") {
		throw new Error(`updateOrigin must be an origin without path, query, or fragment: "${raw}".`);
	}
	return parsed.origin;
}

function validateReleaseKeys(raw: unknown): readonly DesktopReleaseKeyConfig[] {
	if (!Array.isArray(raw) || raw.length === 0) {
		throw new Error("releaseKeys must be a non-empty array of { keyId, publicKey }.");
	}
	return raw.map((entry, index) => {
		if (entry === null || typeof entry !== "object") {
			throw new Error(`releaseKeys[${index}] must be an object with keyId and publicKey.`);
		}
		const candidate = entry as { readonly keyId?: unknown; readonly publicKey?: unknown };
		if (typeof candidate.keyId !== "string" || candidate.keyId.trim().length === 0) {
			throw new Error(`releaseKeys[${index}].keyId must be a non-empty string.`);
		}
		if (typeof candidate.publicKey !== "string" || candidate.publicKey.trim().length === 0) {
			throw new Error(`releaseKeys[${index}].publicKey must be a non-empty base64 string.`);
		}
		const normalizedKey = candidate.publicKey.trim();
		if (!BASE64_RE.test(normalizedKey) || normalizedKey.length % 4 !== 0) {
			throw new Error(`releaseKeys[${index}].publicKey is not valid base64.`);
		}
		const decoded = Buffer.from(normalizedKey, "base64");
		if (decoded.byteLength !== 32 && decoded.byteLength !== 44) {
			throw new Error(
				`releaseKeys[${index}].publicKey must decode to a 32-byte raw or 44-byte SPKI Ed25519 key (got ${decoded.byteLength} bytes).`,
			);
		}
		return { keyId: candidate.keyId.trim(), publicKey: normalizedKey };
	});
}

export async function buildDesktopRoom(outdir: string, options: DesktopRoomBuildOptions = {}) {
	const version = validateVersion(options.version ?? "0.1.0");
	const channel = validateReleaseChannel(options.channel ?? "stable");
	if ((options.updateOrigin !== undefined) !== (options.releaseKeys !== undefined)) {
		throw new Error("Self-update configuration requires both updateOrigin and releaseKeys.");
	}
	const updateOrigin =
		options.updateOrigin !== undefined ? validateUpdateOrigin(options.updateOrigin) : undefined;
	const releaseKeys =
		options.releaseKeys !== undefined ? validateReleaseKeys(options.releaseKeys) : undefined;

	await mkdir(outdir, { recursive: true });
	for (const [entry, naming, target] of [
		["./owner-room.cjs", "main.cjs", "node"],
		["./room-preload.cjs", "preload.cjs", "browser"],
	] as const) {
		const result = await Bun.build({
			entrypoints: [new URL(entry, import.meta.url).pathname],
			outdir,
			naming,
			format: "cjs",
			target,
			external: ["electron"],
		});
		if (!result.success) throw new AggregateError(result.logs, "Desktop room build failed");
	}
	for (const [entry, source] of [
		["remote", "./remote-entry.ts"],
		["whiteboard", "./whiteboard-entry.ts"],
	] as const) {
		const surface = await Bun.build({
			entrypoints: [new URL(source, import.meta.url).pathname],
			outdir,
			naming: { entry: `${entry}.js`, chunk: "assets/[name]-[hash].[ext]" },
			format: "esm",
			target: "browser",
			minify: true,
			splitting: entry === "remote",
		});
		if (!surface.success)
			throw new AggregateError(surface.logs, `Desktop ${entry} page build failed`);
	}
	for (const [file, spec] of Object.entries(PAGES))
		await writeFile(join(outdir, file), await render(spec));
	await writeFile(
		join(outdir, "package.json"),
		JSON.stringify({
			name: "@hudson/desktop",
			productName: "Hudson",
			version,
			main: "main.cjs",
			private: true,
		}),
	);
	await writeFile(
		join(outdir, "desktop.json"),
		JSON.stringify({
			channel,
			...(updateOrigin !== undefined ? { updateOrigin } : {}),
			...(releaseKeys !== undefined ? { releaseKeys } : {}),
		}),
	);
	return outdir;
}

const USAGE = [
	"Usage:",
	"  build-owner-room [<out-dir>] [--out-dir <dir>] [--version <semver>] [--channel <stable|beta|nightly>] [--update-origin <url>] [--release-keys <json> | --release-keys-file <path>]",
].join("\n");

function parseBuildOwnerRoomCliArgs(
	argv: readonly string[],
): { readonly outdir: string; readonly options: DesktopRoomBuildOptions } | "help" {
	const { values, positionals } = parseArgs({
		args: [...argv],
		allowPositionals: true,
		options: {
			"out-dir": { type: "string" },
			version: { type: "string" },
			channel: { type: "string" },
			"update-origin": { type: "string" },
			"release-keys": { type: "string" },
			"release-keys-file": { type: "string" },
			help: { type: "boolean", short: "h" },
		},
	});
	if (values.help) return "help";
	if (positionals.length > 1 || (values["out-dir"] !== undefined && positionals.length > 0)) {
		throw new Error(`Unexpected positional arguments.\n${USAGE}`);
	}
	const outdir = values["out-dir"] ?? positionals[0];
	if (!outdir) {
		throw new Error(`Expected desktop distribution directory.\n${USAGE}`);
	}
	if (values["release-keys"] !== undefined && values["release-keys-file"] !== undefined) {
		throw new Error("Pass either --release-keys or --release-keys-file, not both.");
	}
	const rawKeysText =
		values["release-keys"] ??
		(values["release-keys-file"] !== undefined
			? readFileSync(values["release-keys-file"], "utf8")
			: undefined);
	let releaseKeys: readonly DesktopReleaseKeyConfig[] | undefined;
	if (rawKeysText !== undefined) {
		let parsed: unknown;
		try {
			parsed = JSON.parse(rawKeysText);
		} catch (error) {
			throw new Error(
				`Invalid JSON for release keys: ${error instanceof Error ? error.message : String(error)}`,
			);
		}
		releaseKeys = validateReleaseKeys(parsed);
	}
	const channel = values.channel !== undefined ? validateReleaseChannel(values.channel) : undefined;
	const version = values.version !== undefined ? validateVersion(values.version) : undefined;
	const updateOrigin =
		values["update-origin"] !== undefined
			? validateUpdateOrigin(values["update-origin"])
			: undefined;
	return {
		outdir,
		options: {
			...(version !== undefined ? { version } : {}),
			...(channel !== undefined ? { channel } : {}),
			...(updateOrigin !== undefined ? { updateOrigin } : {}),
			...(releaseKeys !== undefined ? { releaseKeys } : {}),
		},
	};
}

if (import.meta.main) {
	try {
		const parsed = parseBuildOwnerRoomCliArgs(process.argv.slice(2));
		if (parsed === "help") {
			process.stdout.write(`${USAGE}\n`);
			process.exit(0);
		}
		await buildDesktopRoom(parsed.outdir, parsed.options);
		if (parsed.options.updateOrigin === undefined && parsed.options.releaseKeys === undefined) {
			process.stderr.write(
				"Warning: building desktop owner-room without --update-origin and --release-keys; self-update is disabled.\n",
			);
		}
	} catch (error) {
		process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
		process.exit(1);
	}
}
