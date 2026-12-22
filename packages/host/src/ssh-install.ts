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
import { encodeSshBootstrapCommand } from "./environments-ssh.ts";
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

const SAFE_VERSION_RE = /^[A-Za-z0-9._+-]{1,64}$/u;
const SAFE_OP_ID_RE = /^[A-Za-z0-9._-]{1,64}$/u;
const SAFE_MARKER_RE = /^[A-Za-z0-9_-]{1,64}$/u;

const ProtocolVersionsSchema = Schema.Struct({
	ssp: Schema.Struct({
		major: Schema.Int,
		min: Schema.Int,
		max: Schema.Int,
	}),
	rp: Schema.optionalKey(Schema.String),
	bp: Schema.optionalKey(Schema.String),
	hubSubprotocol: Schema.optionalKey(Schema.String),
});
export type ProtocolVersions = typeof ProtocolVersionsSchema.Type;

export interface ConnectedPeerProtocol {
	readonly name: string;
	readonly sspMajor: number;
	readonly sspMinor: number;
	readonly rp?: string;
	readonly bp?: string;
}

export type SwapGuardVerdict =
	| { readonly compatible: true }
	| {
			readonly compatible: false;
			readonly reason: string;
			readonly heldBy: readonly string[];
	  };

export function parseProtocolVersionsOutput(raw: string): ProtocolVersions | undefined {
	for (const line of raw.split(/\r?\n/u)) {
		const trimmed = line.trim();
		if (!trimmed.startsWith("{")) continue;
		try {
			return Schema.decodeUnknownSync(ProtocolVersionsSchema)(JSON.parse(trimmed));
		} catch {}
	}
	return undefined;
}

export function evaluateSwapProtocolGuard(
	candidate: ProtocolVersions,
	peers: readonly ConnectedPeerProtocol[],
): SwapGuardVerdict {
	const heldBy: string[] = [];
	for (const peer of peers) {
		const sspOk =
			candidate.ssp.major === peer.sspMajor &&
			candidate.ssp.min <= peer.sspMinor &&
			peer.sspMinor <= candidate.ssp.max;
		const rpOk = peer.rp === undefined || candidate.rp === undefined || candidate.rp === peer.rp;
		const bpOk = peer.bp === undefined || candidate.bp === undefined || candidate.bp === peer.bp;
		if (!sspOk || !rpOk || !bpOk) {
			heldBy.push(peer.name);
		}
	}
	if (heldBy.length > 0) {
		return { compatible: false, reason: "protocol_incompatible", heldBy };
	}
	return { compatible: true };
}

const DetachedSwapStatusSchema = Schema.Struct({
	opId: Schema.String,
	ok: Schema.Boolean,
	version: Schema.String,
	error: Schema.optionalKey(Schema.String),
});
export type DetachedSwapStatus = typeof DetachedSwapStatusSchema.Type;

interface SshInstallGuardOptions {
	readonly requiredSspMajor?: number;
	readonly requiredSspMinor?: number;
}

const PROTOCOL_PROBE_FN = [
	"probe_protocol_versions() {",
	'  _raw=$("$1" --protocol-versions 2>/dev/null || "$1" --version --json 2>/dev/null || true)',
	'  printf "%s" "$_raw" | tr -d "\\r\\n"',
	"}",
	"check_protocol_guard() {",
	"  _json=$1; _req_maj=$2; _req_min=$3",
	'  [ -n "$_req_maj" ] || return 0',
	'  [ -n "$_json" ] || return 1',
	// biome-ignore lint/suspicious/noTemplateCurlyInString: remote shell parameter expansion
	'  _ssp=${_json#*\\"ssp\\":}',
	'  _maj=$(printf "%s" "$_ssp" | sed -n \'s/.*"major":[[:space:]]*\\([0-9]*\\).*/\\1/p\')',
	'  _min=$(printf "%s" "$_ssp" | sed -n \'s/.*"min":[[:space:]]*\\([0-9]*\\).*/\\1/p\')',
	'  _max=$(printf "%s" "$_ssp" | sed -n \'s/.*"max":[[:space:]]*\\([0-9]*\\).*/\\1/p\')',
	'  [ -n "$_maj" ] && [ -n "$_min" ] && [ -n "$_max" ] || return 1',
	'  [ "$_maj" -eq "$_req_maj" ] && [ "$_min" -le "$_req_min" ] && [ "$_req_min" -le "$_max" ]',
	"}",
].join("\n");

const INSTALLER = [
	"set -eu",
	"umask 077",
	// biome-ignore lint/suspicious/noTemplateCurlyInString: remote shell parameter expansion
	"V=$1; SUM=$2; SIZE=$3; M=$4; RECEIPT=$5; REQ_MAJ=${6:-}; REQ_MIN=${7:-}",
	'fail() { printf \'%s:ERR=%s\\n\' "$M" "$1"; exit 1; }',
	PROTOCOL_PROBE_FN,
	// biome-ignore lint/suspicious/noTemplateCurlyInString: remote shell parameter expansion
	'BASE=${HUDSON_HOME:-$HOME/.hudson}; DIR="$BASE/releases/$V"',
	'if [ -L "$BASE" ] || [ -L "$BASE/releases" ] || [ -L "$BASE/bin" ] || [ -L "$DIR" ]; then fail layout; fi',
	'mkdir -p "$DIR" "$BASE/bin" || fail layout',
	'STG=$(mktemp "$DIR/.hudson.XXXXXXXX") || fail layout',
	"trap 'rm -f \"$STG\"' EXIT",
	"printf '%s:HUDSON_READY\\n' \"$M\"",
	"IFS= read -r _hudson_go || fail fence",
	'[ "$_hudson_go" = "GO" ] || fail fence',
	'cat > "$STG" || fail transfer',
	'[ "$(wc -c < "$STG" | tr -d "[:space:]")" = "$SIZE" ] || fail size',
	'if command -v sha256sum >/dev/null 2>&1; then GOT=$(sha256sum < "$STG"); elif command -v shasum >/dev/null 2>&1; then GOT=$(shasum -a 256 < "$STG"); else fail no-sha256; fi',
	// biome-ignore lint/suspicious/noTemplateCurlyInString: remote shell parameter expansion
	'[ "${GOT%% *}" = "$SUM" ] || fail digest',
	'chmod 755 "$STG"',
	'GOTV=$("$STG" --version 2>/dev/null | head -n 1) || fail exec',
	'case "$GOTV" in "Hudson $V "*|"Hudson $V") ;; *) fail version;; esac',
	'PROTO_JSON=$(probe_protocol_versions "$STG")',
	'if [ -n "$PROTO_JSON" ]; then printf \'%s:PROTOCOL_VERSIONS=%s\\n\' "$M" "$PROTO_JSON"; fi',
	'check_protocol_guard "$PROTO_JSON" "$REQ_MAJ" "$REQ_MIN" || fail protocol_guard',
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
	options?: SshInstallGuardOptions,
) =>
	encodeSshBootstrapCommand(
		INSTALLER,
		[
			shellQuote(release.version),
			release.sha256,
			String(release.bytes),
			marker,
			shellQuote(JSON.stringify(receipt)),
			shellQuote(options?.requiredSspMajor !== undefined ? String(options.requiredSspMajor) : ""),
			shellQuote(options?.requiredSspMinor !== undefined ? String(options.requiredSspMinor) : ""),
		],
		"hudson-install",
	);

const SWAP_GUARD_SCRIPT = [
	"set -eu",
	// biome-ignore lint/suspicious/noTemplateCurlyInString: remote shell parameter expansion
	"M=$1; BIN=$2; REQ_MAJ=${3:-}; REQ_MIN=${4:-}",
	'fail() { printf \'%s:ERR=%s\\n\' "$M" "$1"; exit 1; }',
	PROTOCOL_PROBE_FN,
	// biome-ignore lint/suspicious/noTemplateCurlyInString: remote shell parameter expansion
	'[ -n "$BIN" ] || BIN="${HUDSON_HOME:-$HOME/.hudson}/bin/hudson"',
	'[ -x "$BIN" ] || fail missing_binary',
	'PROTO_JSON=$(probe_protocol_versions "$BIN")',
	'[ -n "$PROTO_JSON" ] || fail missing_protocol_versions',
	'printf \'%s:PROTOCOL_VERSIONS=%s\\n\' "$M" "$PROTO_JSON"',
	'check_protocol_guard "$PROTO_JSON" "$REQ_MAJ" "$REQ_MIN" || fail protocol_guard',
].join("\n");

export function sshSwapGuardCommand(
	marker: string,
	binaryPath = "",
	required?: SshInstallGuardOptions,
): string {
	if (!SAFE_MARKER_RE.test(marker)) {
		throw new Error(`Invalid SSH swap guard marker: ${marker}`);
	}
	return encodeSshBootstrapCommand(
		SWAP_GUARD_SCRIPT,
		[
			shellQuote(marker),
			shellQuote(binaryPath),
			shellQuote(required?.requiredSspMajor !== undefined ? String(required.requiredSspMajor) : ""),
			shellQuote(required?.requiredSspMinor !== undefined ? String(required.requiredSspMinor) : ""),
		],
		"hudson-swap-guard",
	);
}

const DETACHED_SWAP_WORKER = [
	"set -u",
	"trap '' HUP",
	"OP=$1; V=$2; BASE=$3; DELAY=$4; STOP_D=$5; START_D=$6",
	'STATUS="$BASE/.swap-op-$OP.json"',
	'write_status() { _tmp="$STATUS.tmp.$$"; printf "%s\\n" "$1" > "$_tmp" && mv -f "$_tmp" "$STATUS"; }',
	'if [ "$DELAY" -gt 0 ] 2>/dev/null; then sleep "$DELAY"; fi',
	'if [ "$STOP_D" = "1" ] && [ -f "$BASE/daemon.json" ]; then',
	'  _pid=$(sed -n \'s/.*"pid":[[:space:]]*\\([0-9][0-9]*\\).*/\\1/p\' "$BASE/daemon.json" | head -n 1)',
	'  if [ -n "$_pid" ]; then',
	'    kill -TERM "$_pid" 2>/dev/null || true',
	'    _i=0; while kill -0 "$_pid" 2>/dev/null && [ $_i -lt 50 ]; do sleep 0.1; _i=$((_i + 1)); done',
	'    kill -0 "$_pid" 2>/dev/null && kill -KILL "$_pid" 2>/dev/null || true',
	"  fi",
	"fi",
	'if ! ln -s "../releases/$V/hudson" "$BASE/bin/.hudson.$$"; then',
	'  write_status "{\\"opId\\":\\"$OP\\",\\"ok\\":false,\\"version\\":\\"$V\\",\\"error\\":\\"symlink_failed\\"}"',
	"  exit 1",
	"fi",
	'if ! mv -f "$BASE/bin/.hudson.$$" "$BASE/bin/hudson"; then',
	'  rm -f "$BASE/bin/.hudson.$$"',
	'  write_status "{\\"opId\\":\\"$OP\\",\\"ok\\":false,\\"version\\":\\"$V\\",\\"error\\":\\"swap_failed\\"}"',
	"  exit 1",
	"fi",
	'if [ "$START_D" = "1" ]; then',
	'  nohup "$BASE/bin/hudson" daemon run --home "$BASE" </dev/null >/dev/null 2>&1 &',
	"fi",
	'write_status "{\\"opId\\":\\"$OP\\",\\"ok\\":true,\\"version\\":\\"$V\\"}"',
].join("\n");

const DETACHED_SWAP_LAUNCHER = [
	"set -eu",
	"umask 077",
	// biome-ignore lint/suspicious/noTemplateCurlyInString: remote shell parameter expansion
	"M=$1; OP=$2; V=$3; DELAY=$4; STOP_D=$5; START_D=$6; REQ_MAJ=${7:-}; REQ_MIN=${8:-}; WORKER_B64=$9",
	'fail() { printf \'%s:ERR=%s\\n\' "$M" "$1"; exit 1; }',
	PROTOCOL_PROBE_FN,
	// biome-ignore lint/suspicious/noTemplateCurlyInString: remote shell parameter expansion
	'BASE=${HUDSON_HOME:-$HOME/.hudson}; TARGET="$BASE/releases/$V/hudson"',
	'if [ -L "$BASE" ] || [ -L "$BASE/releases" ] || [ -L "$BASE/bin" ] || [ -L "$TARGET" ]; then fail layout; fi',
	'[ -x "$TARGET" ] || fail missing_release',
	'GOTV=$("$TARGET" --version 2>/dev/null | head -n 1) || fail exec',
	'case "$GOTV" in "Hudson $V "*|"Hudson $V") ;; *) fail version;; esac',
	'PROTO_JSON=$(probe_protocol_versions "$TARGET")',
	'if [ -n "$PROTO_JSON" ]; then printf \'%s:PROTOCOL_VERSIONS=%s\\n\' "$M" "$PROTO_JSON"; fi',
	'check_protocol_guard "$PROTO_JSON" "$REQ_MAJ" "$REQ_MIN" || fail protocol_guard',
	'rm -f "$BASE/.swap-op-$OP.json"',
	"trap '' HUP",
	'WORKER_CMD=$( (printf %s "$WORKER_B64"; echo) | (base64 -d 2>/dev/null || base64 -D 2>/dev/null || openssl base64 -d -A) )',
	'nohup sh -c "$WORKER_CMD" hudson-detached-swap "$OP" "$V" "$BASE" "$DELAY" "$STOP_D" "$START_D" </dev/null >/dev/null 2>&1 &',
	'printf \'%s:DETACHED=%s\\n\' "$M" "$OP"',
].join("\n");

export function sshDetachedSwapCommand(options: {
	readonly marker: string;
	readonly opId: string;
	readonly version: string;
	readonly delaySeconds?: number;
	readonly stopDaemon?: boolean;
	readonly startDaemon?: boolean;
	readonly requiredSspMajor?: number;
	readonly requiredSspMinor?: number;
}): string {
	if (!SAFE_MARKER_RE.test(options.marker)) {
		throw new Error(`Invalid detached swap marker: ${options.marker}`);
	}
	if (!SAFE_OP_ID_RE.test(options.opId)) {
		throw new Error(`Invalid detached swap opId: ${options.opId}`);
	}
	if (!SAFE_VERSION_RE.test(options.version)) {
		throw new Error(`Invalid detached swap version: ${options.version}`);
	}
	const delay = Math.max(0, Math.min(30, Math.floor(options.delaySeconds ?? 1)));
	const workerB64 = Buffer.from(DETACHED_SWAP_WORKER, "utf8").toString("base64");
	return encodeSshBootstrapCommand(
		DETACHED_SWAP_LAUNCHER,
		[
			shellQuote(options.marker),
			shellQuote(options.opId),
			shellQuote(options.version),
			String(delay),
			options.stopDaemon === false ? "0" : "1",
			options.startDaemon === false ? "0" : "1",
			shellQuote(options.requiredSspMajor !== undefined ? String(options.requiredSspMajor) : ""),
			shellQuote(options.requiredSspMinor !== undefined ? String(options.requiredSspMinor) : ""),
			shellQuote(workerB64),
		],
		"hudson-detached-swap",
	);
}

const DETACHED_SWAP_STATUS_SCRIPT = [
	"set -eu",
	"M=$1; OP=$2",
	// biome-ignore lint/suspicious/noTemplateCurlyInString: remote shell parameter expansion
	'BASE=${HUDSON_HOME:-$HOME/.hudson}; STATUS="$BASE/.swap-op-$OP.json"',
	'if [ -f "$STATUS" ]; then',
	'  printf \'%s:SWAP_RESULT=%s\\n\' "$M" "$(tr -d "\\r\\n" < "$STATUS")"',
	"else",
	"  printf '%s:SWAP_PENDING=1\\n' \"$M\"",
	"fi",
].join("\n");

export function sshDetachedSwapStatusCommand(marker: string, opId: string): string {
	if (!SAFE_MARKER_RE.test(marker)) {
		throw new Error(`Invalid detached swap status marker: ${marker}`);
	}
	if (!SAFE_OP_ID_RE.test(opId)) {
		throw new Error(`Invalid detached swap status opId: ${opId}`);
	}
	return encodeSshBootstrapCommand(
		DETACHED_SWAP_STATUS_SCRIPT,
		[shellQuote(marker), shellQuote(opId)],
		"hudson-swap-status",
	);
}

export function parseDetachedSwapStatus(
	markers: Readonly<Record<string, string>>,
): DetachedSwapStatus | "pending" | undefined {
	if (markers.SWAP_RESULT !== undefined) {
		try {
			return Schema.decodeUnknownSync(DetachedSwapStatusSchema)(JSON.parse(markers.SWAP_RESULT));
		} catch {
			return undefined;
		}
	}
	if (markers.SWAP_PENDING === "1") return "pending";
	return undefined;
}
