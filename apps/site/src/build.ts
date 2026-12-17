import {
	cp,
	mkdir,
	mkdtemp,
	readdir,
	readFile,
	rename,
	rm,
	stat,
	writeFile,
} from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { equalCanonicalJson } from "@hudson/protocol/canonical";
import { constantTimeEqual } from "@hudson/protocol/crypto";
import { parseSemVer, type StandardReleaseChannel } from "@hudson/protocol/release";
import * as Clock from "effect/Clock";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import {
	checkSiteLinks,
	type LinkCheckReport,
	runPythonLinkChecker,
	type SiteLinkError,
} from "./check-links.ts";
import {
	listExistingFilesRelative,
	type ReleaseBundleInputArtifact,
	type SiteReleaseError,
	type SiteReleasesManifest,
	stageSiteReleases,
} from "./install-downloads.ts";
import {
	buildProtocolRegistryBytes,
	buildSspRegistryDocument,
	escapeHtml,
	generateReferencePages,
	type ReferenceBuildSummary,
	renderSiteLayout,
	type SiteReferenceError,
} from "./reference.ts";

const MINOR_ARCHIVE_RE = /^\d+\.\d+$/u;
const SECURITY_TXT_EXPIRY_MS = 180 * 86_400_000;

type SiteBuildErrorCode =
	| "invalid_version"
	| "invalid_origin"
	| "invalid_archive_entry"
	| "stale_protocol_registry"
	| "check_drift"
	| "reference_failed"
	| "release_failed"
	| "link_check_failed"
	| "io_error";

interface SiteDriftReport {
	readonly missingInOut: readonly string[];
	readonly extraInOut: readonly string[];
	readonly changedFiles: readonly string[];
}

class SiteBuildError extends Data.TaggedError("SiteBuildError")<{
	readonly code: SiteBuildErrorCode;
	readonly message: string;
	readonly drift?: SiteDriftReport;
	readonly cause?: unknown;
}> {}

interface BuildSiteOptions {
	readonly outDir: string;
	readonly version: string;
	readonly channel?: StandardReleaseChannel | string;
	readonly origin?: string;
	readonly securityContact?: string;
	readonly previousSiteDir?: string;
	readonly protocolRegistryPath?: string;
	readonly releaseDir?: string;
	readonly releaseArtifacts?: readonly ReleaseBundleInputArtifact[];
	readonly signingKey?: {
		readonly privateKeyPem: string;
		readonly publicKeyPem: string;
		readonly keyId?: string;
	};
	readonly publicKeyPem?: string;
	readonly releaseNotes?: string;
	readonly minFrom?: string;
	readonly releasedAtIso?: string;
	readonly check?: boolean;
	readonly stageParentDir?: string;
	readonly verifyWithPython?: boolean;
}

interface SiteBuildResult {
	readonly mode: "build" | "check";
	readonly outDir: string;
	readonly version: string;
	readonly minor: string;
	readonly channel: string;
	readonly builtAtIso: string;
	readonly preservedMinors: readonly string[];
	readonly reference: ReferenceBuildSummary;
	readonly manifest: SiteReleasesManifest;
	readonly links: LinkCheckReport;
	readonly filesCount: number;
}

const SITE_CSS = [
	":root {",
	"\tcolor-scheme: light dark;",
	'\tfont-family: "Source Sans 3", system-ui, sans-serif;',
	"\tbackground: Canvas;",
	"\tcolor: CanvasText;",
	"\tline-height: 1.55;",
	"}",
	"* { box-sizing: border-box; }",
	"body { margin: 0; }",
	"header, main { width: min(100% - 3rem, 52rem); margin-inline: auto; }",
	"header { display: flex; flex-wrap: wrap; align-items: baseline; gap: 1rem; padding-block: 1.25rem; border-bottom: 1px solid GrayText; }",
	"header a { font-weight: 700; color: inherit; text-decoration: none; }",
	"header span { color: GrayText; }",
	"header nav { margin-left: auto; font-size: 0.95rem; }",
	"main { padding: clamp(2rem, 6vw, 4.5rem) 0 5rem; }",
	'h1 { font-family: "Charter", Georgia, serif; font-weight: 500; font-size: clamp(2.2rem, 6vw, 3.8rem); line-height: 1.08; margin: 0 0 1rem; }',
	"h2 { margin: 2.5rem 0 0.5rem; font-size: 1.4rem; }",
	".intro { font-size: 1.2rem; max-width: 58ch; }",
	".action { display: inline-block; margin-top: 0.8rem; font-weight: 650; }",
	"a { text-underline-offset: 0.2em; }",
	"pre { overflow-x: auto; padding: 1rem; border: 1px solid GrayText; border-radius: 0.3rem; }",
	"dt { font-weight: 650; }",
	"dd { margin: 0.2rem 0 1rem; }",
	"",
].join("\n");

function minorFromSemVer(version: string): string | undefined {
	const parsed = parseSemVer(version);
	if (!parsed) return undefined;
	return `${parsed.major}.${parsed.minor}`;
}

function renderLandingHtml(params: {
	readonly version: string;
	readonly minor: string;
	readonly channel: string;
	readonly preservedMinors: readonly string[];
}): string {
	const archiveLinks =
		params.preservedMinors.length > 0
			? `<p>Earlier minor archives: ${params.preservedMinors
					.map((older) => `<a href="/v/${escapeHtml(older)}/">v${escapeHtml(older)}</a>`)
					.join(" · ")}</p>`
			: "";

	return renderSiteLayout({
		title: "Hudson documentation",
		heading: "Run Hudson on your machine",
		intro:
			"Hudson runs durable agent threads on hosts you own using your ChatGPT subscription and optional consumer-subscription CLI harnesses.",
		bodyHtml: [
			`<p><a class="action" href="/install/">Install Hudson ${escapeHtml(params.version)} (${escapeHtml(params.channel)}) →</a></p>`,
			`<nav aria-label="Handbook"><a href="/reference/">Reference index</a> · <a href="/reference/cli/">CLI reference</a> · <a href="/reference/ssp/">SSP/1 method registry</a> · <a href="/reference/config/">Configuration &amp; channels</a> · <a href="/v/${escapeHtml(params.minor)}/">Handbook v${escapeHtml(params.minor)}</a> · <a href="/costs/">Costs</a> · <a href="/data-lifecycle/">Export and deletion</a> · <a href="/releases.json">releases.json</a> · <a href="/install.sh">install.sh</a> · <a href="/.well-known/security.txt">security.txt</a></nav>`,
			archiveLinks,
		].join("\n"),
	});
}

function renderVersionHandbookHtml(params: {
	readonly version: string;
	readonly minor: string;
	readonly channel: string;
	readonly preservedMinors: readonly string[];
}): string {
	const olderList =
		params.preservedMinors.length > 0
			? `<section id="older-versions"><h2>Earlier Minor Versions</h2><ul>${params.preservedMinors
					.map(
						(older) =>
							`<li><a href="/v/${escapeHtml(older)}/">v${escapeHtml(older)}</a> · <a href="/v/${escapeHtml(older)}/protocol.json">protocol.json</a></li>`,
					)
					.join("\n")}</ul></section>`
			: "";

	return renderSiteLayout({
		title: `Handbook v${params.minor}`,
		heading: `Hudson Handbook v${params.minor}`,
		intro: `Versioned documentation snapshot for Hudson ${params.version} (${params.channel}).`,
		bodyHtml: [
			`<section id="snapshot"><h2>Versioned Artifacts</h2><ul><li><a href="/v/${escapeHtml(params.minor)}/protocol.json">Verified SSP/1 protocol registry (protocol.json)</a></li><li><a href="/reference/cli/">CLI command reference</a></li><li><a href="/reference/ssp/">SSP/1 method registry reference</a></li><li><a href="/reference/config/">Configuration &amp; release channels</a></li><li><a href="/install/">Installers &amp; Ed25519 verification</a></li></ul></section>`,
			olderList,
		].join("\n"),
	});
}

function renderCostsHtml(): string {
	return renderSiteLayout({
		title: "Costs",
		heading: "Subscription-Only Inference",
		intro:
			"Hudson uses your own ChatGPT subscription for native inference and optional consumer-subscription CLI harnesses with zero API key billing.",
		bodyHtml: [
			'<section id="model-costs"><h2>No Per-Token API Keys</h2><p>Native inference authenticates through your ChatGPT subscription. Optional external harnesses (Codex, Claude Code, Antigravity) run through their installed consumer CLIs.</p><p><a href="/reference/config/">Review configuration &amp; channels</a></p></section>',
		].join("\n"),
	});
}

function renderDataLifecycleHtml(): string {
	return renderSiteLayout({
		title: "Export and deletion",
		heading: "Export and Deletion",
		intro:
			"Thread databases, audit logs and portable memories stay on the hosts you own, and you can copy thread records and account configuration out at any time.",
		bodyHtml: [
			'<section id="lifecycle"><h2>Owner Custody</h2><p><code>hudson export thread THREAD_ID</code> and <code>hudson export account</code> write a JSON archive of thread records, and for an account also its channel, mail, memory and project configuration, with a SHA-256 checksum for every record. The archive is not encrypted, so keep it as carefully as the host itself.</p><p><code>hudson uninstall</code> (without <code>--purge</code>) stops the daemon, removes the OS service unit (<code>launchd</code> or <code>systemd</code>), deletes managed binaries (<code>bin/</code> and <code>releases/</code>), and removes <code>service.json</code>, while preserving thread databases, identity keys, audit logs, and configuration in the Hudson home directory.</p><p><code>hudson uninstall --purge --yes</code> permanently and recursively deletes the entire Hudson home directory (including thread databases, identity keys, audit logs, and configuration); <code>--yes</code> is required when live threads exist. Run <code>hudson export account</code> and <code>hudson uninstall --purge --dry-run</code> first to export your data and preview the paths targeted for deletion.</p><p><a href="/reference/cli/#cmd-export">See hudson export in CLI reference</a> · <a href="/reference/cli/#cmd-uninstall">See hudson uninstall in CLI reference</a></p></section>',
		].join("\n"),
	});
}

function renderNotFoundHtml(): string {
	return renderSiteLayout({
		title: "Not found",
		heading: "Page Not Found",
		intro: "The requested documentation page does not exist in this release.",
		bodyHtml:
			'<p><a href="/">Return to Hudson documentation</a> · <a href="/reference/">Open reference index</a></p>',
	});
}

async function copyPreviousMinorArchives(
	previousSiteDir: string,
	stageDir: string,
	currentMinor: string,
): Promise<readonly string[]> {
	const archivedRoot = join(previousSiteDir, "v");
	let entries: readonly import("node:fs").Dirent[];
	try {
		entries = await readdir(archivedRoot, { withFileTypes: true });
	} catch {
		return [];
	}
	const preserved: string[] = [];
	const sorted = [...entries].sort((left, right) =>
		left.name < right.name ? -1 : left.name > right.name ? 1 : 0,
	);
	for (const entry of sorted) {
		if (!entry.isDirectory() || !MINOR_ARCHIVE_RE.test(entry.name)) {
			throw new SiteBuildError({
				code: "invalid_archive_entry",
				message: `Unexpected documentation archive entry under v/: ${entry.name}`,
			});
		}
		if (entry.name !== currentMinor) {
			await cp(join(archivedRoot, entry.name), join(stageDir, "v", entry.name), {
				recursive: true,
			});
			preserved.push(entry.name);
		}
	}
	return preserved;
}

async function diffDirectoriesByteExact(
	stageDir: string,
	outDir: string,
): Promise<SiteDriftReport> {
	const stageFiles = await listExistingFilesRelative(stageDir);
	const outFiles = await listExistingFilesRelative(outDir);
	const stageSet = new Set(stageFiles);
	const outSet = new Set(outFiles);

	const missingInOut: string[] = [];
	const extraInOut: string[] = [];
	const changedFiles: string[] = [];

	for (const file of stageFiles) {
		if (!outSet.has(file)) {
			missingInOut.push(file);
			continue;
		}
		const [stageBytes, outBytes] = await Promise.all([
			readFile(join(stageDir, file)),
			readFile(join(outDir, file)),
		]);
		if (!constantTimeEqual(stageBytes, outBytes)) {
			changedFiles.push(file);
		}
	}
	for (const file of outFiles) {
		if (!stageSet.has(file)) {
			extraInOut.push(file);
		}
	}

	return {
		missingInOut,
		extraInOut,
		changedFiles,
	};
}

async function atomicSwapDirectory(
	stageDir: string,
	outDir: string,
	stageParent: string,
): Promise<void> {
	await mkdir(dirname(outDir), { recursive: true });
	let outExists = false;
	try {
		await stat(outDir);
		outExists = true;
	} catch {
		outExists = false;
	}

	if (!outExists) {
		await rename(stageDir, outDir);
		return;
	}

	const backupParent = await mkdtemp(join(stageParent, ".site-swap-"));
	const backupDir = join(backupParent, "previous");
	let movedOld = false;
	try {
		await rename(outDir, backupDir);
		movedOld = true;
		await rename(stageDir, outDir);
	} catch (error) {
		if (movedOld) {
			try {
				await rename(backupDir, outDir);
			} catch {}
		}
		throw error;
	} finally {
		await rm(backupParent, { recursive: true, force: true });
	}
}

function mapReferenceError(error: SiteReferenceError): SiteBuildError {
	return new SiteBuildError({
		code: "reference_failed",
		message: error.message,
		cause: error,
	});
}

function mapReleaseError(error: SiteReleaseError): SiteBuildError {
	return new SiteBuildError({
		code: "release_failed",
		message: error.message,
		cause: error,
	});
}

function mapLinkError(error: SiteLinkError): SiteBuildError {
	return new SiteBuildError({
		code: "link_check_failed",
		message: error.message,
		cause: error,
	});
}

async function readExistingBuildTimestampMs(
	outDir: string,
	version: string,
): Promise<number | undefined> {
	try {
		const raw = await readFile(join(outDir, "releases.json"), "utf8");
		const parsed = JSON.parse(raw) as unknown;
		if (typeof parsed !== "object" || parsed === null || !("current" in parsed)) {
			return undefined;
		}
		const current = (parsed as { readonly current?: unknown }).current;
		if (
			typeof current !== "object" ||
			current === null ||
			!("version" in current) ||
			!("releasedAt" in current)
		) {
			return undefined;
		}
		const rec = current as { readonly version?: unknown; readonly releasedAt?: unknown };
		if (rec.version !== version || typeof rec.releasedAt !== "string") {
			return undefined;
		}
		const parsedMs = Date.parse(rec.releasedAt);
		return Number.isFinite(parsedMs) ? parsedMs : undefined;
	} catch {
		return undefined;
	}
}

export function buildSite(
	options: BuildSiteOptions,
): Effect.Effect<SiteBuildResult, SiteBuildError> {
	return Effect.scoped(
		Effect.gen(function* () {
			const minor = minorFromSemVer(options.version);
			if (!minor) {
				return yield* Effect.fail(
					new SiteBuildError({
						code: "invalid_version",
						message: `Invalid semantic version: ${options.version}`,
					}),
				);
			}

			const checkOnly = options.check ?? false;
			const channel = options.channel ?? "stable";
			const rawOrigin = options.origin ?? process.env.HUDSON_SITE_ORIGIN;
			const origin = rawOrigin?.trim().replace(/\/+$/u, "") ?? "";
			if (origin.length === 0) {
				return yield* Effect.fail(
					new SiteBuildError({
						code: "invalid_origin",
						message: "Site origin is required: pass origin (--origin) or set HUDSON_SITE_ORIGIN.",
					}),
				);
			}
			try {
				const parsedOrigin = new URL(origin);
				if (parsedOrigin.protocol !== "http:" && parsedOrigin.protocol !== "https:") {
					return yield* Effect.fail(
						new SiteBuildError({
							code: "invalid_origin",
							message: `Site origin must use http or https protocol: ${origin}`,
						}),
					);
				}
			} catch {
				return yield* Effect.fail(
					new SiteBuildError({
						code: "invalid_origin",
						message: `Invalid site origin URL: ${origin}`,
					}),
				);
			}
			const securityContact =
				options.securityContact ?? "https://github.com/chrischabot/hudson/security";
			const resolvedOutDir = resolve(options.outDir);
			const stageParent = resolve(options.stageParentDir ?? dirname(resolvedOutDir));

			const clockNowMs = yield* Clock.currentTimeMillis;
			let effectiveMs = clockNowMs;
			if (options.releasedAtIso !== undefined) {
				const explicitMs = Date.parse(options.releasedAtIso);
				if (Number.isFinite(explicitMs)) {
					effectiveMs = explicitMs;
				}
			} else if (checkOnly) {
				const existingMs = yield* Effect.promise(() =>
					readExistingBuildTimestampMs(resolvedOutDir, options.version),
				);
				if (existingMs !== undefined) {
					effectiveMs = existingMs;
				}
			}
			const builtAtIso = new Date(effectiveMs).toISOString();
			const securityExpiresIso = new Date(effectiveMs + SECURITY_TXT_EXPIRY_MS).toISOString();

			const stageHandle = yield* Effect.acquireRelease(
				Effect.tryPromise({
					try: async () => {
						await mkdir(stageParent, { recursive: true });
						const dir = await mkdtemp(join(stageParent, ".site-build-"));
						return { dir, swapped: false };
					},
					catch: (cause) =>
						new SiteBuildError({
							code: "io_error",
							message: `Failed to create staging directory in ${stageParent}`,
							cause,
						}),
				}),
				(handle) =>
					// invariant(05-effect-ui-client-and-multi-frontend.md §7.3): release always deletes temporary staging files on --check pass, --check drift, build error, and fiber interruption.
					Effect.promise(async () => {
						if (!handle.swapped) {
							await rm(handle.dir, { recursive: true, force: true });
						}
					}),
			);

			const stageDir = stageHandle.dir;

			let preservedMinors: readonly string[] = [];
			if (options.previousSiteDir !== undefined) {
				const prevDir = resolve(options.previousSiteDir);
				preservedMinors = yield* Effect.tryPromise({
					try: () => copyPreviousMinorArchives(prevDir, stageDir, minor),
					catch: (cause) =>
						cause instanceof SiteBuildError
							? cause
							: new SiteBuildError({
									code: "io_error",
									message: `Failed to preserve previous minor archives from ${prevDir}`,
									cause,
								}),
				});
			}

			const protocolRegistryBytes = yield* Effect.gen(function* () {
				if (options.protocolRegistryPath === undefined) {
					return buildProtocolRegistryBytes();
				}
				const candidatePath = resolve(options.protocolRegistryPath);
				const candidateBytes = yield* Effect.tryPromise({
					try: () => readFile(candidatePath),
					catch: (cause) =>
						new SiteBuildError({
							code: "stale_protocol_registry",
							message: `Failed to read protocol registry candidate ${candidatePath}`,
							cause,
						}),
				});
				const parsedCandidate = yield* Effect.try({
					try: () => JSON.parse(new TextDecoder().decode(candidateBytes)) as unknown,
					catch: (cause) =>
						new SiteBuildError({
							code: "stale_protocol_registry",
							message: `Protocol registry candidate ${candidatePath} is not valid JSON`,
							cause,
						}),
				});
				const currentDoc = buildSspRegistryDocument();
				if (!equalCanonicalJson(parsedCandidate, currentDoc)) {
					return yield* Effect.fail(
						new SiteBuildError({
							code: "stale_protocol_registry",
							message: `Protocol registry candidate ${candidatePath} does not match current @hudson/protocol/ssp declarations`,
						}),
					);
				}
				return candidateBytes;
			});

			yield* Effect.tryPromise({
				try: async () => {
					await writeFile(join(stageDir, "site.css"), SITE_CSS, "utf8");
					await writeFile(join(stageDir, "404.html"), renderNotFoundHtml(), "utf8");
					await mkdir(join(stageDir, ".well-known"), { recursive: true });
					await writeFile(
						join(stageDir, ".well-known", "security.txt"),
						`Contact: ${securityContact}\nExpires: ${securityExpiresIso}\nPreferred-Languages: en\n`,
						"utf8",
					);
					await mkdir(join(stageDir, "costs"), { recursive: true });
					await writeFile(join(stageDir, "costs", "index.html"), renderCostsHtml(), "utf8");
					await mkdir(join(stageDir, "data-lifecycle"), { recursive: true });
					await writeFile(
						join(stageDir, "data-lifecycle", "index.html"),
						renderDataLifecycleHtml(),
						"utf8",
					);
					await mkdir(join(stageDir, "v", minor), { recursive: true });
					await writeFile(join(stageDir, "v", minor, "protocol.json"), protocolRegistryBytes);
					await writeFile(
						join(stageDir, "v", minor, "index.html"),
						renderVersionHandbookHtml({
							version: options.version,
							minor,
							channel,
							preservedMinors,
						}),
						"utf8",
					);
					await writeFile(
						join(stageDir, "index.html"),
						renderLandingHtml({
							version: options.version,
							minor,
							channel,
							preservedMinors,
						}),
						"utf8",
					);
				},
				catch: (cause) =>
					new SiteBuildError({
						code: "io_error",
						message: "Failed to write staged static documentation pages",
						cause,
					}),
			});

			const reference = yield* generateReferencePages(stageDir, {
				version: options.version,
				minor,
				channel,
				origin,
			}).pipe(Effect.mapError(mapReferenceError));

			const releaseResult = yield* stageSiteReleases({
				stageDir,
				version: options.version,
				minor,
				channel,
				origin,
				releasedAtIso: builtAtIso,
				...(options.minFrom !== undefined ? { minFrom: options.minFrom } : {}),
				...(options.releaseNotes !== undefined ? { notes: options.releaseNotes } : {}),
				...(options.releaseDir !== undefined ? { releaseDir: options.releaseDir } : {}),
				...(options.releaseArtifacts !== undefined
					? { releaseArtifacts: options.releaseArtifacts }
					: {}),
				...(options.signingKey !== undefined ? { signingKey: options.signingKey } : {}),
				...(options.publicKeyPem !== undefined ? { publicKeyPem: options.publicKeyPem } : {}),
				...(options.previousSiteDir !== undefined
					? { previousSiteDir: options.previousSiteDir }
					: {}),
			}).pipe(Effect.mapError(mapReleaseError));

			const links = yield* checkSiteLinks(stageDir).pipe(Effect.mapError(mapLinkError));

			if (options.verifyWithPython === true) {
				yield* runPythonLinkChecker(stageDir).pipe(Effect.mapError(mapLinkError));
			}

			const stagedFiles = yield* Effect.tryPromise({
				try: () => listExistingFilesRelative(stageDir),
				catch: (cause) =>
					new SiteBuildError({
						code: "io_error",
						message: "Failed to enumerate staged site files",
						cause,
					}),
			});

			const allPreservedMinors = [
				...new Set([...preservedMinors, ...releaseResult.preservedMinors]),
			].sort((left, right) => (left < right ? -1 : left > right ? 1 : 0));

			if (checkOnly) {
				const outExists = yield* Effect.tryPromise({
					try: async () => {
						try {
							const info = await stat(resolvedOutDir);
							return info.isDirectory();
						} catch {
							return false;
						}
					},
					catch: (cause) =>
						new SiteBuildError({
							code: "io_error",
							message: `Failed to stat output directory ${resolvedOutDir}`,
							cause,
						}),
				});

				if (!outExists) {
					return yield* Effect.fail(
						new SiteBuildError({
							code: "check_drift",
							message: `Site --check failed: output directory does not exist at ${resolvedOutDir}`,
							drift: {
								missingInOut: stagedFiles,
								extraInOut: [],
								changedFiles: [],
							},
						}),
					);
				}

				const drift = yield* Effect.tryPromise({
					try: () => diffDirectoriesByteExact(stageDir, resolvedOutDir),
					catch: (cause) =>
						new SiteBuildError({
							code: "io_error",
							message: `Failed to compare staged output against ${resolvedOutDir}`,
							cause,
						}),
				});

				if (
					drift.missingInOut.length > 0 ||
					drift.extraInOut.length > 0 ||
					drift.changedFiles.length > 0
				) {
					const summary = [
						drift.changedFiles.length > 0 ? `changed(${drift.changedFiles.join(", ")})` : undefined,
						drift.missingInOut.length > 0 ? `missing(${drift.missingInOut.join(", ")})` : undefined,
						drift.extraInOut.length > 0 ? `extra(${drift.extraInOut.join(", ")})` : undefined,
					]
						.filter((part): part is string => part !== undefined)
						.join("; ");
					return yield* Effect.fail(
						new SiteBuildError({
							code: "check_drift",
							message: `Site --check detected drift against ${resolvedOutDir}: ${summary}`,
							drift,
						}),
					);
				}

				return {
					mode: "check",
					outDir: resolvedOutDir,
					version: options.version,
					minor,
					channel,
					builtAtIso,
					preservedMinors: allPreservedMinors,
					reference,
					manifest: releaseResult.manifest,
					links,
					filesCount: stagedFiles.length,
				};
			}

			yield* Effect.tryPromise({
				try: async () => {
					await atomicSwapDirectory(stageDir, resolvedOutDir, stageParent);
					stageHandle.swapped = true;
				},
				catch: (cause) =>
					new SiteBuildError({
						code: "io_error",
						message: `Failed to atomically publish site to ${resolvedOutDir}`,
						cause,
					}),
			});

			return {
				mode: "build",
				outDir: resolvedOutDir,
				version: options.version,
				minor,
				channel,
				builtAtIso,
				preservedMinors: allPreservedMinors,
				reference,
				manifest: releaseResult.manifest,
				links,
				filesCount: stagedFiles.length,
			};
		}),
	);
}

export function parseSiteBuildCliArgs(argv: readonly string[]): BuildSiteOptions {
	const { values } = parseArgs({
		args: [...argv],
		options: {
			"out-dir": { type: "string" },
			version: { type: "string" },
			channel: { type: "string" },
			origin: { type: "string" },
			"security-contact": { type: "string" },
			"release-dir": { type: "string" },
			"previous-site": { type: "string" },
			"protocol-registry": { type: "string" },
			"public-key": { type: "string" },
			"released-at": { type: "string" },
			"stage-parent": { type: "string" },
			check: { type: "boolean" },
			"verify-python": { type: "boolean" },
		},
	});

	const rawOrigin = values.origin ?? process.env.HUDSON_SITE_ORIGIN;
	const normalizedOrigin = rawOrigin?.trim().replace(/\/+$/u, "");

	return {
		outDir: values["out-dir"] ?? resolve(import.meta.dirname, "../dist"),
		version: values.version ?? "0.1.0",
		...(values.channel !== undefined ? { channel: values.channel } : {}),
		...(normalizedOrigin !== undefined ? { origin: normalizedOrigin } : {}),
		...(values["security-contact"] !== undefined
			? { securityContact: values["security-contact"] }
			: {}),
		...(values["release-dir"] !== undefined ? { releaseDir: values["release-dir"] } : {}),
		...(values["previous-site"] !== undefined ? { previousSiteDir: values["previous-site"] } : {}),
		...(values["protocol-registry"] !== undefined
			? { protocolRegistryPath: values["protocol-registry"] }
			: {}),
		...(values["public-key"] !== undefined ? { publicKeyPem: values["public-key"] } : {}),
		...(values["released-at"] !== undefined ? { releasedAtIso: values["released-at"] } : {}),
		...(values["stage-parent"] !== undefined ? { stageParentDir: values["stage-parent"] } : {}),
		check: values.check ?? false,
		verifyWithPython: values["verify-python"] ?? false,
	};
}

if (import.meta.main) {
	const parsedOptions = parseSiteBuildCliArgs(process.argv.slice(2));
	const exitCode = await Effect.runPromise(
		buildSite(parsedOptions).pipe(
			Effect.match({
				onFailure: (error) => {
					process.stderr.write(`${error.code}: ${error.message}\n`);
					return 1;
				},
				onSuccess: (result) => {
					process.stdout.write(
						`${result.mode} ok (${result.filesCount} files, ${result.links.pagesChecked} pages checked, v${result.version})\n`,
					);
					return 0;
				},
			}),
		),
	);
	process.exit(exitCode);
}
