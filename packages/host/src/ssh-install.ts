import { readFileSync } from "node:fs";
import { base64UrlEncode } from "@hudson/protocol/crypto";
import { type ReleaseTarget, SignedReleaseManifestEnvelopeSchema } from "@hudson/protocol/release";
import {
	parseTrustedReleaseKeys,
	validateReleaseArtifactUrl,
	verifySignedReleaseFeed,
	verifySignedReleaseManifest,
} from "@hudson/protocol/release-signing";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { readSshRelease, type VerifiedSshRelease } from "./environments.ts";
import { SshProblem } from "./errors.ts";
import { type HostIdentityRecord, signHostPayload } from "./identity.ts";
import type { HostLayout } from "./layout.ts";
import {
	MAX_RELEASE_JSON_BYTES,
	MAX_RELEASE_SIG_BYTES,
	readResponseBytesCapped,
	releaseTrust,
} from "./releases.ts";
import { shellQuote } from "./ssh-prompts.ts";

export const SSH_INSTALLER_RECEIPT_DOMAIN = "hudson/ssh-installer-receipt/v1";
// biome-ignore lint/suspicious/noTemplateCurlyInString: remote shell parameter expansion
export const SSH_MANAGED_HUDSON = '"${HUDSON_HOME:-$HOME/.hudson}/bin/hudson"';

interface SshReleaseSource {
	readonly origin: string;
	readonly keysJson: string;
	readonly channel: string;
}

export const sshReleaseSource = (layout: HostLayout): SshReleaseSource | undefined => {
	const { origin, keysJson } = releaseTrust();
	if (!origin || !keysJson) return undefined;
	let channel = "stable";
	try {
		const state = JSON.parse(readFileSync(layout.serviceJson, "utf8")) as { channel?: unknown };
		if (typeof state.channel === "string" && state.channel.length > 0) channel = state.channel;
	} catch {}
	return { origin, keysJson, channel };
};

const invalid = (message: string, reason: string) =>
	new SshProblem({
		step: "install",
		code: "release_invalid",
		message,
		retryable: false,
		details: { reason },
	});

const download = (url: string, maxBytes: number) =>
	Effect.tryPromise({
		try: async () => {
			const response = await fetch(url, { redirect: "error" });
			if (response.status >= 300 && response.status < 400) {
				await response.body?.cancel().catch(() => {});
				throw new Error(`${url} returned redirect HTTP ${response.status}`);
			}
			if (!response.ok) {
				await response.body?.cancel().catch(() => {});
				throw new Error(`${url} returned HTTP ${response.status}`);
			}
			return readResponseBytesCapped(response, url, maxBytes);
		},
		catch: (error) =>
			new SshProblem({
				step: "install",
				code: "install_failed",
				message: `Could not download the signed release: ${error instanceof Error ? error.message : String(error)}`,
				retryable: true,
			}),
	});

const json = (bytes: Uint8Array, what: string) =>
	Effect.try({
		try: () => JSON.parse(new TextDecoder().decode(bytes)) as unknown,
		catch: () => invalid(`The ${what} is not JSON`, "invalid_json"),
	});

export const fetchSshRelease = (
	source: SshReleaseSource,
	target: ReleaseTarget,
): Effect.Effect<
	{ readonly release: VerifiedSshRelease; readonly bytes: Uint8Array },
	SshProblem
> =>
	Effect.gen(function* () {
		const keys = yield* Effect.try({
			try: () => parseTrustedReleaseKeys(source.keysJson),
			catch: () => invalid("The pinned release keys are unreadable", "invalid_keys"),
		});
		const allowedOrigin = yield* validateReleaseArtifactUrl(source.origin, source.origin).pipe(
			Effect.mapError((error) => invalid(error.message, error.code)),
		);
		const feedUrl = new URL(
			`/channels/${encodeURIComponent(source.channel)}/feed.json`,
			allowedOrigin.origin,
		).href;
		yield* validateReleaseArtifactUrl(feedUrl, allowedOrigin.origin).pipe(
			Effect.mapError((error) => invalid(error.message, error.code)),
		);
		yield* validateReleaseArtifactUrl(`${feedUrl}.sig`, allowedOrigin.origin).pipe(
			Effect.mapError((error) => invalid(error.message, error.code)),
		);
		const [feedBytes, feedSignature] = yield* Effect.all(
			[
				download(feedUrl, MAX_RELEASE_JSON_BYTES),
				download(`${feedUrl}.sig`, MAX_RELEASE_SIG_BYTES),
			],
			{ concurrency: 2 },
		);
		const feed = yield* verifySignedReleaseFeed({
			feed: yield* json(feedBytes, "update feed"),
			signature: feedSignature,
			trustedPublicKeys: keys,
			expectedChannel: source.channel,
		}).pipe(Effect.mapError((error) => invalid(error.message, error.code)));
		const manifestUrl = yield* validateReleaseArtifactUrl(feed.current, allowedOrigin.origin).pipe(
			Effect.mapError((error) => invalid(error.message, "foreign_manifest")),
		);
		const envelope = yield* Schema.decodeUnknownEffect(SignedReleaseManifestEnvelopeSchema)(
			yield* json(yield* download(manifestUrl.href, MAX_RELEASE_JSON_BYTES), "release manifest"),
		).pipe(
			Effect.mapError(() =>
				invalid("The signed release manifest failed schema validation", "invalid_manifest"),
			),
		);
		const verifiedManifest = yield* verifySignedReleaseManifest({
			manifest: envelope.manifest,
			signature: envelope.signature,
			trustedPublicKeys: keys,
			expectedChannel: source.channel,
			target,
		}).pipe(
			Effect.mapError((error) =>
				error.code === "missing_target_artifact"
					? new SshProblem({
							step: "install",
							code: "unsupported_platform",
							message: error.message,
							retryable: false,
						})
					: invalid(error.message, error.code),
			),
		);
		yield* validateReleaseArtifactUrl(verifiedManifest.artifact.url, allowedOrigin.origin).pipe(
			Effect.mapError((error) => invalid(error.message, error.code)),
		);
		const bytes = yield* download(verifiedManifest.artifact.url, verifiedManifest.artifact.bytes);
		const release = yield* readSshRelease({
			manifest: verifiedManifest.manifest,
			signature: envelope.signature,
			trustedKeys: keys,
			channel: source.channel,
			target,
			archiveBytes: bytes,
		});
		return { release, bytes };
	});

interface SshInstallerReceipt {
	readonly installer: string;
	readonly alias: string;
	readonly version: string;
	readonly target: ReleaseTarget;
	readonly sha256: string;
	readonly bytes: number;
	readonly releaseKeyId: string;
	readonly installedAtMs: number;
}

export const signSshInstallerReceipt = (
	identity: HostIdentityRecord,
	receipt: SshInstallerReceipt,
) => ({
	receipt,
	signature: base64UrlEncode(
		signHostPayload(identity.ed25519PrivateKeyPem, SSH_INSTALLER_RECEIPT_DOMAIN, receipt),
	),
});

const INSTALLER = [
	"set -eu",
	"umask 077",
	"V=$1; SUM=$2; SIZE=$3; M=$4; RECEIPT=$5",
	'fail() { printf \'%s:ERR=%s\\n\' "$M" "$1"; exit 1; }',
	// biome-ignore lint/suspicious/noTemplateCurlyInString: remote shell parameter expansion
	'BASE=${HUDSON_HOME:-$HOME/.hudson}; DIR="$BASE/releases/$V"',
	'if [ -L "$BASE" ] || [ -L "$BASE/releases" ] || [ -L "$BASE/bin" ]; then fail layout; fi',
	'mkdir -p "$DIR" "$BASE/bin" || fail layout',
	'STG=$(mktemp "$DIR/.hudson.XXXXXXXX") || fail layout',
	"trap 'rm -f \"$STG\"' EXIT",
	'cat > "$STG" || fail transfer',
	'[ "$(wc -c < "$STG" | tr -d "[:space:]")" = "$SIZE" ] || fail size',
	'if command -v sha256sum >/dev/null 2>&1; then GOT=$(sha256sum < "$STG"); elif command -v shasum >/dev/null 2>&1; then GOT=$(shasum -a 256 < "$STG"); else fail no-sha256; fi',
	// biome-ignore lint/suspicious/noTemplateCurlyInString: remote shell parameter expansion
	'[ "${GOT%% *}" = "$SUM" ] || fail digest',
	'chmod 755 "$STG"',
	'GOTV=$("$STG" --version 2>/dev/null | head -n 1) || fail exec',
	'case "$GOTV" in "Hudson $V "*|"Hudson $V") ;; *) fail version;; esac',
	'mv -f "$STG" "$DIR/hudson"',
	'ln -s "../releases/$V/hudson" "$BASE/bin/.hudson.$$" || fail link',
	'mv -f "$BASE/bin/.hudson.$$" "$BASE/bin/hudson" || fail link',
	'printf "%s\\n" "$RECEIPT" > "$BASE/installer-receipt.json"',
	'printf \'%s:INSTALLED=%s\\n\' "$M" "$BASE/bin/hudson"',
].join("\n");

export const sshInstallCommand = (
	marker: string,
	release: VerifiedSshRelease,
	receipt: ReturnType<typeof signSshInstallerReceipt>,
) =>
	[
		"sh",
		"-c",
		shellQuote(INSTALLER),
		"hudson-install",
		shellQuote(release.version),
		release.sha256,
		String(release.bytes),
		marker,
		shellQuote(JSON.stringify(receipt)),
	].join(" ");
