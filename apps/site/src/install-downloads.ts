import { createPrivateKey, generateKeyPairSync, sign as nodeSign } from "node:crypto";
import {
	copyFile,
	cp,
	mkdir,
	readdir,
	readFile,
	realpath,
	stat,
	writeFile,
} from "node:fs/promises";
import { dirname, join, relative, resolve, sep } from "node:path";
import { canonicalJson } from "@hudson/protocol/canonical";
import {
	constantTimeEqual,
	ed25519Verify,
	hexDecode,
	hexEncode,
	sha256,
	toOwnedBytes,
} from "@hudson/protocol/crypto";
import { parseSemVer, type StandardReleaseChannel } from "@hudson/protocol/release";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import { pythonEd25519Verifier, swiftEd25519Verifier } from "./install-verifiers.ts";
import { escapeHtml, renderSiteLayout } from "./reference.ts";

const POSIX_INSTALL_TARGETS = ["darwin-arm64", "darwin-x64", "linux-arm64", "linux-x64"] as const;

type PosixInstallTarget = (typeof POSIX_INSTALL_TARGETS)[number];

export const WINDOWS_REMOTE_SHELL_NOTE =
	"Windows hosts are not a Ring 6A native daemon target (ADR-E08). Connect from Windows over SSH/remote shell or WSL2 to a Linux or macOS Hudson host.";

const CARRIER_FILE_RE = /\.(?:dmg|deb|rpm|AppImage|tar\.gz|tar\.zst|zip)$/iu;
const SHA256SUM_LINE_RE = /^([0-9a-f]{64}) {2}(.+)$/u;
const MINOR_DIR_RE = /^\d+\.\d+$/u;

type SiteReleaseErrorCode =
	| "invalid_version"
	| "invalid_checksums"
	| "invalid_signature"
	| "checksum_mismatch"
	| "missing_file"
	| "unlisted_installer"
	| "empty_release"
	| "invalid_previous_site"
	| "io_error";

export class SiteReleaseError extends Data.TaggedError("SiteReleaseError")<{
	readonly code: SiteReleaseErrorCode;
	readonly message: string;
	readonly cause?: unknown;
}> {}

interface ReleaseSigningKeyPair {
	readonly keyId: string;
	readonly publicKeyPem: string;
	readonly privateKeyPem: string;
}

interface Sha256SumEntry {
	readonly filename: string;
	readonly sha256: string;
}

export interface ReleaseBundleInputArtifact {
	readonly filename: string;
	readonly target?: PosixInstallTarget;
	readonly bytes: Uint8Array;
}

interface SiteReleaseArtifactRecord {
	readonly filename: string;
	readonly target?: PosixInstallTarget;
	readonly sha256: string;
	readonly bytes: number;
	readonly url: string;
	readonly versionedUrl: string;
}

interface SiteReleaseVersionRecord {
	readonly version: string;
	readonly minor: string;
	readonly channel: string;
	readonly releasedAt: string;
	readonly minFrom: string;
	readonly notes: string;
	readonly keyId?: string;
	readonly checksumsUrl?: string;
	readonly signatureUrl?: string;
	readonly publicKeyUrl?: string;
	readonly installScriptUrl: string;
	readonly protocolRegistryUrl: string;
	readonly artifacts: readonly SiteReleaseArtifactRecord[];
}

export interface SiteReleasesManifest {
	readonly schemaVersion: 1;
	readonly origin: string;
	readonly current: SiteReleaseVersionRecord;
	readonly platforms: {
		readonly supported: readonly PosixInstallTarget[];
		readonly windowsNote: string;
	};
	readonly previousVersions: readonly SiteReleaseVersionRecord[];
}

interface StageSiteReleasesOptions {
	readonly stageDir: string;
	readonly version: string;
	readonly minor: string;
	readonly channel: StandardReleaseChannel | string;
	readonly origin: string;
	readonly releasedAtIso: string;
	readonly minFrom?: string;
	readonly notes?: string;
	readonly releaseDir?: string;
	readonly releaseArtifacts?: readonly ReleaseBundleInputArtifact[];
	readonly signingKey?: {
		readonly privateKeyPem: string;
		readonly publicKeyPem: string;
		readonly keyId?: string;
	};
	readonly publicKeyPem?: string;
	readonly previousSiteDir?: string;
}

interface StageSiteReleasesResult {
	readonly manifest: SiteReleasesManifest;
	readonly sha256Sums?: string;
	readonly signatureBytes?: Uint8Array<ArrayBuffer>;
	readonly publicKeyPem?: string;
	readonly preservedMinors: readonly string[];
}

function deriveKeyId(publicKeyPem: string): string {
	const digest = sha256(new TextEncoder().encode(publicKeyPem.trim()));
	return hexEncode(digest).slice(0, 16);
}

export function generateReleaseSigningKeyPair(): ReleaseSigningKeyPair {
	const { publicKey, privateKey } = generateKeyPairSync("ed25519");
	const publicKeyPem = publicKey.export({ format: "pem", type: "spki" }).toString();
	const privateKeyPem = privateKey.export({ format: "pem", type: "pkcs8" }).toString();
	return {
		keyId: deriveKeyId(publicKeyPem),
		publicKeyPem,
		privateKeyPem,
	};
}

export function computeSha256Hex(bytes: Uint8Array): string {
	return hexEncode(sha256(bytes));
}

export function verifySha256Hex(bytes: Uint8Array, expectedHex: string): boolean {
	if (!/^[0-9a-f]{64}$/u.test(expectedHex)) {
		return false;
	}
	const actual = sha256(bytes);
	const expected = hexDecode(expectedHex);
	return constantTimeEqual(actual, expected);
}

export function signReleaseBytes(
	bytes: Uint8Array,
	privateKeyPem: string,
): Uint8Array<ArrayBuffer> {
	const sig = nodeSign(null, bytes, createPrivateKey(privateKeyPem));
	return toOwnedBytes(sig);
}

export function verifyReleaseBytes(
	bytes: Uint8Array,
	signature: Uint8Array,
	publicKeyPem: string,
): boolean {
	return ed25519Verify(publicKeyPem, bytes, signature);
}

function validateReleaseFilename(filename: string): string {
	if (
		filename.length === 0 ||
		filename.startsWith("/") ||
		filename.includes("\\") ||
		filename.includes("\0")
	) {
		throw new SiteReleaseError({
			code: "invalid_checksums",
			message: `Unsafe release filename: ${filename}`,
		});
	}
	const segments = filename.split("/");
	for (const segment of segments) {
		if (segment.length === 0 || segment === "." || segment === "..") {
			throw new SiteReleaseError({
				code: "invalid_checksums",
				message: `Unsafe path segment in release filename: ${filename}`,
			});
		}
	}
	return filename;
}

export function formatSha256Sums(entries: readonly Sha256SumEntry[]): string {
	const sorted = [...entries].sort((left, right) =>
		left.filename < right.filename ? -1 : left.filename > right.filename ? 1 : 0,
	);
	return `${sorted.map((entry) => `${entry.sha256}  ${validateReleaseFilename(entry.filename)}`).join("\n")}\n`;
}

export function parseSha256Sums(content: string | Uint8Array): ReadonlyMap<string, string> {
	const text = typeof content === "string" ? content : new TextDecoder().decode(content);
	const lines = text
		.split(/\r?\n/u)
		.map((line) => line.trimEnd())
		.filter((line) => line.length > 0);
	if (lines.length === 0) {
		throw new SiteReleaseError({
			code: "invalid_checksums",
			message: "SHA256SUMS is empty",
		});
	}
	const entries = new Map<string, string>();
	for (const line of lines) {
		const match = SHA256SUM_LINE_RE.exec(line);
		if (!match?.[1] || !match[2]) {
			throw new SiteReleaseError({
				code: "invalid_checksums",
				message: `Malformed SHA256SUMS entry: ${line}`,
			});
		}
		const digest = match[1];
		const filename = validateReleaseFilename(match[2]);
		if (entries.has(filename)) {
			throw new SiteReleaseError({
				code: "invalid_checksums",
				message: `Duplicate SHA256SUMS entry: ${filename}`,
			});
		}
		entries.set(filename, digest);
	}
	return entries;
}

function inferTargetFromFilename(filename: string): PosixInstallTarget | undefined {
	const lower = filename.toLowerCase();
	if (lower.includes("darwin-arm64") || lower.includes("macos-arm64")) return "darwin-arm64";
	if (lower.includes("darwin-x64") || lower.includes("macos-x64")) return "darwin-x64";
	if (lower.includes("linux-arm64") || lower.includes("linux-aarch64")) return "linux-arm64";
	if (lower.includes("linux-x64") || lower.includes("linux-amd64")) return "linux-x64";
	return undefined;
}

function encodeUrlPath(file: string): string {
	return file.split("/").map(encodeURIComponent).join("/");
}

function resolveReleaseFile(releaseRoot: string, filename: string): string {
	const safe = validateReleaseFilename(filename);
	const target = resolve(releaseRoot, safe);
	const rel = relative(releaseRoot, target);
	if (rel.startsWith("..") || rel.startsWith(`..${sep}`)) {
		throw new SiteReleaseError({
			code: "invalid_checksums",
			message: `Release path escapes directory: ${filename}`,
		});
	}
	return target;
}

function renderInstallScript(params: {
	readonly origin: string;
	readonly version: string;
	readonly minor: string;
	readonly channel: string;
	readonly publicKeyPem?: string;
}): string {
	const cleanOrigin = params.origin.replace(/\/+$/u, "");
	const embeddedKeyBlock =
		params.publicKeyPem !== undefined
			? ["cat <<'EOF' >\"$KEY_FILE\"", params.publicKeyPem.trimEnd(), "EOF"].join("\n")
			: `fetch "\${BASE_URL}/downloads/hudson-release.pem" "$KEY_FILE"`;

	return [
		"#!/bin/sh",
		"set -eu",
		"",
		`HUDSON_ORIGIN="\${HUDSON_SITE_ORIGIN:-${cleanOrigin}}"`,
		`HUDSON_VERSION="\${HUDSON_VERSION:-${params.version}}"`,
		`HUDSON_MINOR="${params.minor}"`,
		`HUDSON_CHANNEL="\${HUDSON_RELEASE_CHANNEL:-${params.channel}}"`,
		`HUDSON_BIN_DIR="\${HUDSON_BIN_DIR:-$HOME/.local/bin}"`,
		`BASE_URL="\${HUDSON_ORIGIN%/}"`,
		"",
		"fail() {",
		'  printf "hudson installer error: %s\\n" "$1" >&2',
		"  exit 1",
		"}",
		"",
		"detect_target() {",
		'  os="$(uname -s 2>/dev/null || echo unknown)"',
		'  arch="$(uname -m 2>/dev/null || echo unknown)"',
		'  case "$os" in',
		"    MINGW*|MSYS*|CYGWIN*|Windows_NT)",
		`      printf "%s\\n" "${WINDOWS_REMOTE_SHELL_NOTE}" >&2`,
		"      exit 1",
		"      ;;",
		"    Darwin)",
		'      case "$arch" in',
		'        arm64|aarch64) printf "darwin-arm64" ;;',
		'        x86_64|amd64) printf "darwin-x64" ;;',
		'        *) fail "unsupported macOS architecture: $arch" ;;',
		"      esac",
		"      ;;",
		"    Linux)",
		'      case "$arch" in',
		'        arm64|aarch64) printf "linux-arm64" ;;',
		'        x86_64|amd64) printf "linux-x64" ;;',
		'        *) fail "unsupported Linux architecture: $arch" ;;',
		"      esac",
		"      ;;",
		"    *)",
		'      fail "unsupported operating system: $os"',
		"      ;;",
		"  esac",
		"}",
		"",
		"fetch() {",
		'  url="$1"',
		'  dest="$2"',
		"  if command -v curl >/dev/null 2>&1; then",
		'    curl -fsSL "$url" -o "$dest"',
		"  elif command -v wget >/dev/null 2>&1; then",
		'    wget -qO "$dest" "$url"',
		"  else",
		'    fail "curl or wget is required to download Hudson releases"',
		"  fi",
		"}",
		"",
		"sha256_file() {",
		'  file="$1"',
		"  if command -v sha256sum >/dev/null 2>&1; then",
		"    sha256sum \"$file\" | awk '{print $1}'",
		"  elif command -v shasum >/dev/null 2>&1; then",
		"    shasum -a 256 \"$file\" | awk '{print $1}'",
		"  else",
		'    fail "sha256sum or shasum is required for integrity verification"',
		"  fi",
		"}",
		"",
		"openssl_supports_ed25519() {",
		'  bin="$1"',
		'  [ -x "$bin" ] || return 1',
		'  ver="$("$bin" version 2>/dev/null || true)"',
		'  case "$ver" in',
		'    "OpenSSL "[3-9].*|"OpenSSL "[1-9][0-9].*)',
		'      if "$bin" pkeyutl -help 2>&1 | grep -q -- "-rawin"; then',
		"        return 0",
		"      fi",
		"      return 1",
		"      ;;",
		"    *)",
		"      return 1",
		"      ;;",
		"  esac",
		"}",
		"",
		"verify_signature() {",
		'  key_file="$1"',
		'  data_file="$2"',
		'  sig_file="$3"',
		"",
		'  if command -v openssl >/dev/null 2>&1 && openssl_supports_ed25519 "$(command -v openssl)"; then',
		'    if openssl pkeyutl -verify -pubin -inkey "$key_file" -rawin -in "$data_file" -sigfile "$sig_file" >/dev/null 2>&1; then',
		"      return 0",
		"    fi",
		'    fail "Ed25519 signature verification failed for SHA256SUMS"',
		"  fi",
		"",
		"  if command -v bun >/dev/null 2>&1; then",
		'    if HUDSON_VERIFY_DATA="$data_file" HUDSON_VERIFY_KEY="$key_file" HUDSON_VERIFY_SIG="$sig_file" bun -e \'const fs = require("node:fs"); const crypto = require("node:crypto"); const sig = fs.readFileSync(process.env.HUDSON_VERIFY_SIG); const ok = sig.byteLength === 64 && crypto.verify(null, fs.readFileSync(process.env.HUDSON_VERIFY_DATA), crypto.createPublicKey(fs.readFileSync(process.env.HUDSON_VERIFY_KEY, "utf8")), sig); process.exit(ok ? 0 : 1);\' >/dev/null 2>&1; then',
		"      return 0",
		"    fi",
		'    fail "Ed25519 signature verification failed for SHA256SUMS"',
		"  fi",
		"",
		"  if command -v node >/dev/null 2>&1; then",
		'    if HUDSON_VERIFY_DATA="$data_file" HUDSON_VERIFY_KEY="$key_file" HUDSON_VERIFY_SIG="$sig_file" node -e \'const fs = require("node:fs"); const crypto = require("node:crypto"); const sig = fs.readFileSync(process.env.HUDSON_VERIFY_SIG); const ok = sig.byteLength === 64 && crypto.verify(null, fs.readFileSync(process.env.HUDSON_VERIFY_DATA), crypto.createPublicKey(fs.readFileSync(process.env.HUDSON_VERIFY_KEY, "utf8")), sig); process.exit(ok ? 0 : 1);\' >/dev/null 2>&1; then',
		"      return 0",
		"    fi",
		'    fail "Ed25519 signature verification failed for SHA256SUMS"',
		"  fi",
		"",
		"  if command -v python3 >/dev/null 2>&1 && python3 -I -S -c 'import base64, hashlib, pathlib' >/dev/null 2>&1; then",
		'    python3 -I -S - "$key_file" "$data_file" "$sig_file" <<\'PYTHON\' || fail "Ed25519 signature verification failed for SHA256SUMS"',
		pythonEd25519Verifier,
		"PYTHON",
		"    return 0",
		"  fi",
		"",
		"  if command -v swift >/dev/null 2>&1; then",
		'    swift - "$key_file" "$data_file" "$sig_file" <<\'SWIFT\' || fail "Ed25519 signature verification failed for SHA256SUMS"',
		swiftEd25519Verifier,
		"SWIFT",
		"    return 0",
		"  fi",
		"",
		'  fail "OpenSSL 3+, bun, node, python3, or Swift with CryptoKit is required to verify Ed25519 release signatures"',
		"}",
		"",
		'TARGET="$(detect_target)"',
		`ARCHIVE="hudson-\${HUDSON_VERSION}-\${TARGET}.tar.gz"`,
		'TMP_DIR="$(mktemp -d)"',
		"trap 'rm -rf \"$TMP_DIR\"' EXIT INT TERM",
		"",
		'KEY_FILE="$TMP_DIR/hudson-release.pem"',
		'SUMS_FILE="$TMP_DIR/SHA256SUMS"',
		'SIG_FILE="$TMP_DIR/SHA256SUMS.sig"',
		'ARCHIVE_FILE="$TMP_DIR/$ARCHIVE"',
		"",
		embeddedKeyBlock,
		"",
		`fetch "\${BASE_URL}/downloads/v/\${HUDSON_MINOR}/SHA256SUMS" "$SUMS_FILE"`,
		`fetch "\${BASE_URL}/downloads/v/\${HUDSON_MINOR}/SHA256SUMS.sig" "$SIG_FILE"`,
		"",
		'verify_signature "$KEY_FILE" "$SUMS_FILE" "$SIG_FILE"',
		"",
		'EXPECTED_SHA="$(awk -v name="$ARCHIVE" \'$2 == name { print $1 }\' "$SUMS_FILE")"',
		'if [ -z "$EXPECTED_SHA" ]; then',
		'  fail "release archive $ARCHIVE not listed in authenticated SHA256SUMS"',
		"fi",
		"",
		`fetch "\${BASE_URL}/downloads/v/\${HUDSON_MINOR}/\${ARCHIVE}" "$ARCHIVE_FILE"`,
		'ACTUAL_SHA="$(sha256_file "$ARCHIVE_FILE")"',
		'if [ "$ACTUAL_SHA" != "$EXPECTED_SHA" ]; then',
		'  fail "SHA-256 checksum mismatch for $ARCHIVE"',
		"fi",
		"",
		'EXTRACT_DIR="$TMP_DIR/extract"',
		'mkdir -p "$EXTRACT_DIR" "$HUDSON_BIN_DIR"',
		'tar -xzf "$ARCHIVE_FILE" -C "$EXTRACT_DIR"',
		'if [ ! -f "$EXTRACT_DIR/hudson" ]; then',
		'  fail "extracted archive does not contain hudson executable"',
		"fi",
		'chmod 0755 "$EXTRACT_DIR/hudson"',
		`mv "$EXTRACT_DIR/hudson" "\${HUDSON_BIN_DIR}/hudson"`,
		`"\${HUDSON_BIN_DIR}/hudson" --version`,
		'printf "Installed Hudson %s (%s, %s) to %s/hudson\\n" "$HUDSON_VERSION" "$HUDSON_CHANNEL" "$TARGET" "$HUDSON_BIN_DIR"',
		"",
	].join("\n");
}

function renderInstallPageHtml(params: {
	readonly manifest: SiteReleasesManifest;
	readonly receiptFiles: readonly string[];
}): string {
	const current = params.manifest.current;
	const hasRelease = current.artifacts.length > 0;

	const releaseSectionHtml = hasRelease
		? [
				"<ul>",
				...current.artifacts.map(
					(artifact) =>
						`<li><a href="${escapeHtml(artifact.url)}">${escapeHtml(artifact.filename)}</a> (<code>${escapeHtml(artifact.sha256.slice(0, 16))}…</code>, ${artifact.bytes} bytes)</li>`,
				),
				...params.receiptFiles.map(
					(receipt) =>
						`<li><a href="/downloads/${encodeUrlPath(receipt)}">${escapeHtml(receipt)}</a></li>`,
				),
				"</ul>",
			].join("\n")
		: '<p id="release-status">This documentation build has no desktop release attached.</p>';

	const previousHtml =
		params.manifest.previousVersions.length > 0
			? [
					'<section id="previous-releases"><h2>Preserved Minor Releases</h2><ul>',
					...params.manifest.previousVersions.map(
						(prev) =>
							`<li><a href="/v/${escapeHtml(prev.minor)}/">v${escapeHtml(prev.minor)} (${escapeHtml(prev.version)})</a> · <a href="${escapeHtml(prev.protocolRegistryUrl)}">protocol.json</a></li>`,
					),
					"</ul></section>",
				].join("\n")
			: "";

	return renderSiteLayout({
		title: "Install Hudson",
		heading: "Install Hudson",
		intro:
			"Choose an installer for your host and verify its Ed25519 signature and SHA-256 checksum before running it.",
		bodyHtml: [
			`<section id="quick-install"><h2>POSIX Installer Script</h2><p>macOS (<code>darwin-arm64</code>, <code>darwin-x64</code>) and Linux (<code>linux-arm64</code>, <code>linux-x64</code>) hosts can use the verified <a href="/install.sh">install.sh</a> script, which authenticates <code>SHA256SUMS.sig</code> with Ed25519 and checks SHA-256 digests before installing.</p><pre><code>curl -fsSL ${escapeHtml(params.manifest.origin.replace(/\/+$/u, ""))}/install.sh | sh</code></pre><p><a href="/releases.json">Machine-readable releases.json</a></p></section>`,
			`<section id="windows-note"><h2>Windows Remote Shell (ADR-E08)</h2><p>${escapeHtml(WINDOWS_REMOTE_SHELL_NOTE)}</p></section>`,
			`<section id="release-files" aria-label="Release files"><h2>Download Release ${escapeHtml(current.version)}</h2>${releaseSectionHtml}</section>`,
			'<section id="verify"><h2>Verify Signature and Checksum</h2><p>Save the installer, <code>SHA256SUMS</code>, and <code>SHA256SUMS.sig</code> from the same release into one directory. Obtain the trusted Hudson Ed25519 public key PEM independently and save it as <code>hudson-release.pem</code>.</p><pre><code>openssl pkeyutl -verify -pubin -inkey hudson-release.pem \\\n  -rawin -in SHA256SUMS -sigfile SHA256SUMS.sig</code></pre><p>Continue only if OpenSSL prints <samp>Signature Verified Successfully</samp>, then verify the downloaded archive with <code>shasum -a 256</code> on macOS or <code>sha256sum</code> on Linux.</p></section>',
			previousHtml,
		].join("\n"),
	});
}

async function readPreviousManifest(
	previousSiteDir: string,
): Promise<SiteReleasesManifest | undefined> {
	const manifestPath = join(previousSiteDir, "releases.json");
	try {
		const raw = await readFile(manifestPath, "utf8");
		const parsed = JSON.parse(raw) as unknown;
		if (
			typeof parsed !== "object" ||
			parsed === null ||
			!("schemaVersion" in parsed) ||
			!("current" in parsed)
		) {
			return undefined;
		}
		return parsed as SiteReleasesManifest;
	} catch {
		return undefined;
	}
}

async function copyPreviousVersionedDownloads(
	previousSiteDir: string,
	stageDir: string,
	currentMinor: string,
): Promise<readonly string[]> {
	const prevDownloadsV = join(previousSiteDir, "downloads", "v");
	let entries: readonly import("node:fs").Dirent[];
	try {
		entries = await readdir(prevDownloadsV, { withFileTypes: true });
	} catch {
		return [];
	}
	const preserved: string[] = [];
	const sorted = [...entries].sort((left, right) =>
		left.name < right.name ? -1 : left.name > right.name ? 1 : 0,
	);
	for (const entry of sorted) {
		if (!entry.isDirectory() || !MINOR_DIR_RE.test(entry.name)) {
			throw new SiteReleaseError({
				code: "invalid_previous_site",
				message: `Unexpected versioned downloads entry: ${entry.name}`,
			});
		}
		if (entry.name !== currentMinor) {
			await cp(join(prevDownloadsV, entry.name), join(stageDir, "downloads", "v", entry.name), {
				recursive: true,
			});
			preserved.push(entry.name);
		}
	}
	return preserved;
}

export function stageSiteReleases(
	options: StageSiteReleasesOptions,
): Effect.Effect<StageSiteReleasesResult, SiteReleaseError> {
	return Effect.gen(function* () {
		if (!parseSemVer(options.version)) {
			return yield* Effect.fail(
				new SiteReleaseError({
					code: "invalid_version",
					message: `Invalid semantic version: ${options.version}`,
				}),
			);
		}

		const preservedMinors: string[] = [];
		const previousVersions: SiteReleaseVersionRecord[] = [];
		if (options.previousSiteDir !== undefined) {
			const prevDir = options.previousSiteDir;
			const copiedMinors = yield* Effect.tryPromise({
				try: () => copyPreviousVersionedDownloads(prevDir, options.stageDir, options.minor),
				catch: (cause) =>
					cause instanceof SiteReleaseError
						? cause
						: new SiteReleaseError({
								code: "invalid_previous_site",
								message: `Failed to preserve previous release downloads from ${prevDir}`,
								cause,
							}),
			});
			preservedMinors.push(...copiedMinors);

			const previousManifest = yield* Effect.tryPromise({
				try: () => readPreviousManifest(prevDir),
				catch: (cause) =>
					new SiteReleaseError({
						code: "invalid_previous_site",
						message: `Failed to read previous releases.json from ${prevDir}`,
						cause,
					}),
			});
			if (previousManifest) {
				const seenMinors = new Set<string>([options.minor]);
				for (const candidate of [
					previousManifest.current,
					...(previousManifest.previousVersions ?? []),
				]) {
					if (candidate && !seenMinors.has(candidate.minor)) {
						seenMinors.add(candidate.minor);
						previousVersions.push(candidate);
					}
				}
			}
		}

		let artifacts: SiteReleaseArtifactRecord[] = [];
		let receiptFiles: string[] = [];
		let sha256Sums: string | undefined;
		let signatureBytes: Uint8Array<ArrayBuffer> | undefined;
		let publicKeyPem: string | undefined = options.signingKey?.publicKeyPem ?? options.publicKeyPem;
		let keyId: string | undefined =
			options.signingKey?.keyId ?? (publicKeyPem ? deriveKeyId(publicKeyPem) : undefined);

		if (options.releaseDir !== undefined) {
			const releaseDirInput = options.releaseDir;
			const releaseRoot = yield* Effect.tryPromise({
				try: () => realpath(releaseDirInput),
				catch: (cause) =>
					new SiteReleaseError({
						code: "missing_file",
						message: `Release directory not found: ${releaseDirInput}`,
						cause,
					}),
			});

			const sumsRaw = yield* Effect.tryPromise({
				try: () => readFile(resolveReleaseFile(releaseRoot, "SHA256SUMS")),
				catch: (cause) =>
					new SiteReleaseError({
						code: "missing_file",
						message: `Missing SHA256SUMS in ${releaseRoot}`,
						cause,
					}),
			});
			const sigRaw = yield* Effect.tryPromise({
				try: () => readFile(resolveReleaseFile(releaseRoot, "SHA256SUMS.sig")),
				catch: (cause) =>
					new SiteReleaseError({
						code: "missing_file",
						message: `Missing SHA256SUMS.sig in ${releaseRoot}`,
						cause,
					}),
			});

			const sumsBytes = toOwnedBytes(sumsRaw);
			const sigOwned = toOwnedBytes(sigRaw);
			sha256Sums = new TextDecoder().decode(sumsBytes);
			signatureBytes = sigOwned;

			const listed = yield* Effect.try({
				try: () => parseSha256Sums(sumsBytes),
				catch: (cause) =>
					cause instanceof SiteReleaseError
						? cause
						: new SiteReleaseError({
								code: "invalid_checksums",
								message: "Failed to parse SHA256SUMS",
								cause,
							}),
			});

			const dirEntries = yield* Effect.tryPromise({
				try: () => readdir(releaseRoot),
				catch: (cause) =>
					new SiteReleaseError({
						code: "io_error",
						message: `Failed to list release directory ${releaseRoot}`,
						cause,
					}),
			});

			if (!publicKeyPem && dirEntries.includes("hudson-release.pem")) {
				publicKeyPem = yield* Effect.tryPromise({
					try: () => readFile(resolveReleaseFile(releaseRoot, "hudson-release.pem"), "utf8"),
					catch: (cause) =>
						new SiteReleaseError({
							code: "io_error",
							message: "Failed to read hudson-release.pem from release directory",
							cause,
						}),
				});
				keyId = deriveKeyId(publicKeyPem);
			}

			if (publicKeyPem !== undefined) {
				if (!verifyReleaseBytes(sumsBytes, sigOwned, publicKeyPem)) {
					return yield* Effect.fail(
						new SiteReleaseError({
							code: "invalid_signature",
							message: "Ed25519 signature verification failed for SHA256SUMS.sig",
						}),
					);
				}
			}

			for (const name of dirEntries) {
				if (CARRIER_FILE_RE.test(name) && !listed.has(name)) {
					return yield* Effect.fail(
						new SiteReleaseError({
							code: "unlisted_installer",
							message: `Missing installer in SHA256SUMS: ${name}`,
						}),
					);
				}
			}

			const installers = [...listed.keys()].filter((file) => CARRIER_FILE_RE.test(file)).sort();
			if (installers.length === 0) {
				return yield* Effect.fail(
					new SiteReleaseError({
						code: "empty_release",
						message: "The release checksum list names no installer or archive",
					}),
				);
			}

			receiptFiles = ["SHA256SUMS", "SHA256SUMS.sig"];
			if (dirEntries.includes("SHA256SUMS.minisig")) {
				receiptFiles.push("SHA256SUMS.minisig");
			}
			if (dirEntries.includes("hudson-release.pem")) {
				receiptFiles.push("hudson-release.pem");
			}

			const builtArtifacts: SiteReleaseArtifactRecord[] = [];
			for (const file of installers) {
				const sourcePath = resolveReleaseFile(releaseRoot, file);
				const fileBytes = yield* Effect.tryPromise({
					try: () => readFile(sourcePath),
					catch: (cause) =>
						new SiteReleaseError({
							code: "missing_file",
							message: `Missing release artifact ${file}`,
							cause,
						}),
				});
				const expectedDigest = listed.get(file) ?? "";
				if (!verifySha256Hex(fileBytes, expectedDigest)) {
					return yield* Effect.fail(
						new SiteReleaseError({
							code: "checksum_mismatch",
							message: `SHA-256 checksum mismatch for release artifact ${file}`,
						}),
					);
				}

				const directTarget = join(options.stageDir, "downloads", file);
				const versionedTarget = join(options.stageDir, "downloads", "v", options.minor, file);
				yield* Effect.tryPromise({
					try: async () => {
						await mkdir(dirname(directTarget), { recursive: true });
						await copyFile(sourcePath, directTarget);
						await mkdir(dirname(versionedTarget), { recursive: true });
						await copyFile(sourcePath, versionedTarget);
					},
					catch: (cause) =>
						new SiteReleaseError({
							code: "io_error",
							message: `Failed to stage release artifact ${file}`,
							cause,
						}),
				});

				const target = inferTargetFromFilename(file);
				const encoded = encodeUrlPath(file);
				builtArtifacts.push({
					filename: file,
					...(target !== undefined ? { target } : {}),
					sha256: expectedDigest,
					bytes: fileBytes.byteLength,
					url: `/downloads/${encoded}`,
					versionedUrl: `/downloads/v/${options.minor}/${encoded}`,
				});
			}

			for (const receipt of receiptFiles) {
				const sourcePath = resolveReleaseFile(releaseRoot, receipt);
				const directTarget = join(options.stageDir, "downloads", receipt);
				const versionedTarget = join(options.stageDir, "downloads", "v", options.minor, receipt);
				yield* Effect.tryPromise({
					try: async () => {
						await mkdir(dirname(directTarget), { recursive: true });
						await copyFile(sourcePath, directTarget);
						await mkdir(dirname(versionedTarget), { recursive: true });
						await copyFile(sourcePath, versionedTarget);
					},
					catch: (cause) =>
						new SiteReleaseError({
							code: "io_error",
							message: `Failed to stage release receipt ${receipt}`,
							cause,
						}),
				});
			}

			if (publicKeyPem !== undefined && !receiptFiles.includes("hudson-release.pem")) {
				receiptFiles.push("hudson-release.pem");
				const pem = publicKeyPem;
				yield* Effect.tryPromise({
					try: async () => {
						const directPem = join(options.stageDir, "downloads", "hudson-release.pem");
						const versionedPem = join(
							options.stageDir,
							"downloads",
							"v",
							options.minor,
							"hudson-release.pem",
						);
						await mkdir(dirname(directPem), { recursive: true });
						await writeFile(directPem, pem, "utf8");
						await mkdir(dirname(versionedPem), { recursive: true });
						await writeFile(versionedPem, pem, "utf8");
					},
					catch: (cause) =>
						new SiteReleaseError({
							code: "io_error",
							message: "Failed to write hudson-release.pem",
							cause,
						}),
				});
			}

			artifacts = builtArtifacts;
		} else if (options.releaseArtifacts !== undefined && options.releaseArtifacts.length > 0) {
			if (!options.signingKey) {
				return yield* Effect.fail(
					new SiteReleaseError({
						code: "invalid_signature",
						message: "Release signing key is required to sign generated SHA256SUMS",
					}),
				);
			}
			const signingKey = options.signingKey;
			publicKeyPem = signingKey.publicKeyPem;
			keyId = signingKey.keyId ?? deriveKeyId(signingKey.publicKeyPem);

			const sortedInputs = [...options.releaseArtifacts].sort((left, right) =>
				left.filename < right.filename ? -1 : left.filename > right.filename ? 1 : 0,
			);
			const sumEntries: Sha256SumEntry[] = [];
			const builtArtifacts: SiteReleaseArtifactRecord[] = [];

			for (const artifact of sortedInputs) {
				const safeFilename = yield* Effect.try({
					try: () => validateReleaseFilename(artifact.filename),
					catch: (cause) =>
						cause instanceof SiteReleaseError
							? cause
							: new SiteReleaseError({
									code: "invalid_checksums",
									message: `Invalid artifact filename ${artifact.filename}`,
									cause,
								}),
				});
				const digest = computeSha256Hex(artifact.bytes);
				sumEntries.push({ filename: safeFilename, sha256: digest });
				const directTarget = join(options.stageDir, "downloads", safeFilename);
				const versionedTarget = join(
					options.stageDir,
					"downloads",
					"v",
					options.minor,
					safeFilename,
				);
				yield* Effect.tryPromise({
					try: async () => {
						await mkdir(dirname(directTarget), { recursive: true });
						await writeFile(directTarget, artifact.bytes);
						await mkdir(dirname(versionedTarget), { recursive: true });
						await writeFile(versionedTarget, artifact.bytes);
					},
					catch: (cause) =>
						new SiteReleaseError({
							code: "io_error",
							message: `Failed to write artifact ${safeFilename}`,
							cause,
						}),
				});

				const target = artifact.target ?? inferTargetFromFilename(safeFilename);
				const encoded = encodeUrlPath(safeFilename);
				builtArtifacts.push({
					filename: safeFilename,
					...(target !== undefined ? { target } : {}),
					sha256: digest,
					bytes: artifact.bytes.byteLength,
					url: `/downloads/${encoded}`,
					versionedUrl: `/downloads/v/${options.minor}/${encoded}`,
				});
			}

			const sumsText = formatSha256Sums(sumEntries);
			const sumsBytes = toOwnedBytes(new TextEncoder().encode(sumsText));
			const sigOwned = signReleaseBytes(sumsBytes, signingKey.privateKeyPem);
			if (!verifyReleaseBytes(sumsBytes, sigOwned, signingKey.publicKeyPem)) {
				return yield* Effect.fail(
					new SiteReleaseError({
						code: "invalid_signature",
						message: "Generated Ed25519 signature failed self-verification against public key",
					}),
				);
			}
			sha256Sums = sumsText;
			signatureBytes = sigOwned;
			receiptFiles = ["SHA256SUMS", "SHA256SUMS.sig", "hudson-release.pem"];

			const pemText = signingKey.publicKeyPem;
			yield* Effect.tryPromise({
				try: async () => {
					for (const base of [
						join(options.stageDir, "downloads"),
						join(options.stageDir, "downloads", "v", options.minor),
					]) {
						await mkdir(base, { recursive: true });
						await writeFile(join(base, "SHA256SUMS"), sumsBytes);
						await writeFile(join(base, "SHA256SUMS.sig"), sigOwned);
						await writeFile(join(base, "hudson-release.pem"), pemText, "utf8");
					}
				},
				catch: (cause) =>
					new SiteReleaseError({
						code: "io_error",
						message: "Failed to write SHA256SUMS receipts",
						cause,
					}),
			});
			artifacts = builtArtifacts;
		}

		const currentRecord: SiteReleaseVersionRecord = {
			version: options.version,
			minor: options.minor,
			channel: options.channel,
			releasedAt: options.releasedAtIso,
			minFrom: options.minFrom ?? options.version,
			notes: options.notes ?? `Hudson ${options.version} (${options.channel})`,
			...(keyId !== undefined ? { keyId } : {}),
			...(sha256Sums !== undefined
				? {
						checksumsUrl: `/downloads/v/${options.minor}/SHA256SUMS`,
						signatureUrl: `/downloads/v/${options.minor}/SHA256SUMS.sig`,
					}
				: {}),
			...(publicKeyPem !== undefined
				? { publicKeyUrl: `/downloads/v/${options.minor}/hudson-release.pem` }
				: {}),
			installScriptUrl: "/install.sh",
			protocolRegistryUrl: `/v/${options.minor}/protocol.json`,
			artifacts,
		};

		const manifest: SiteReleasesManifest = {
			schemaVersion: 1,
			origin: options.origin,
			current: currentRecord,
			platforms: {
				supported: POSIX_INSTALL_TARGETS,
				windowsNote: WINDOWS_REMOTE_SHELL_NOTE,
			},
			previousVersions,
		};

		const manifestJson = `${canonicalJson(manifest)}\n`;
		const installScript = renderInstallScript({
			origin: options.origin,
			version: options.version,
			minor: options.minor,
			channel: options.channel,
			...(publicKeyPem !== undefined ? { publicKeyPem } : {}),
		});
		const installPageHtml = renderInstallPageHtml({
			manifest,
			receiptFiles,
		});

		yield* Effect.tryPromise({
			try: async () => {
				await writeFile(join(options.stageDir, "releases.json"), manifestJson, "utf8");
				await writeFile(join(options.stageDir, "install.sh"), installScript, {
					encoding: "utf8",
					mode: 0o755,
				});
				const installPagePath = join(options.stageDir, "install", "index.html");
				await mkdir(dirname(installPagePath), { recursive: true });
				await writeFile(installPagePath, installPageHtml, "utf8");
			},
			catch: (cause) =>
				new SiteReleaseError({
					code: "io_error",
					message: "Failed to write releases.json, install.sh, or install page",
					cause,
				}),
		});

		return {
			manifest,
			...(sha256Sums !== undefined ? { sha256Sums } : {}),
			...(signatureBytes !== undefined ? { signatureBytes } : {}),
			...(publicKeyPem !== undefined ? { publicKeyPem } : {}),
			preservedMinors,
		};
	});
}

export async function listExistingFilesRelative(dir: string): Promise<readonly string[]> {
	const rootDir = resolve(dir);
	const results: string[] = [];
	const walk = async (current: string): Promise<void> => {
		const entries = await readdir(current, { withFileTypes: true });
		entries.sort((left, right) => (left.name < right.name ? -1 : left.name > right.name ? 1 : 0));
		for (const entry of entries) {
			const full = join(current, entry.name);
			if (entry.isDirectory()) {
				await walk(full);
			} else if (entry.isFile()) {
				results.push(relative(rootDir, full).split(sep).join("/"));
			}
		}
	};
	try {
		const info = await stat(rootDir);
		if (!info.isDirectory()) return [];
	} catch {
		return [];
	}
	await walk(rootDir);
	return results;
}
