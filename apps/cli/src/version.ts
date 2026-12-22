declare const HUDSON_VERSION: string | undefined;
declare const HUDSON_COMMIT: string | undefined;
declare const HUDSON_BUILD_TIME: string | undefined;
declare const HUDSON_LIBC: string | undefined;

const HUDSON_CLI_VERSION = "0.1.0";

export const HUDSON_CLI_PROTOCOL_SUMMARY = Object.freeze({
	sspMajor: 1,
	sspMinor: 2,
	sspMinMinor: 0,
	rpVersion: "1.0",
	bpVersion: "1.0",
	hubSubprotocol: "hudson.hub.v1",
});

export const CLI_EXIT_CODES = Object.freeze({
	clean: 0,
	failed: 1,
	usage: 64,
	releaseInvalid: 65,
	serviceUnavailable: 69,
	storageFailure: 70,
	threadLocked: 73,
	cannotWrite: 74,
	temporaryFailure: 75,
	handshakeRefused: 76,
	incompatible: 78,
	executableUnusable: 126,
	commandNotFound: 127,
	sigint: 130,
});

export function resolveCliVersion(): string {
	return typeof HUDSON_VERSION === "string" && HUDSON_VERSION.length > 0
		? HUDSON_VERSION
		: HUDSON_CLI_VERSION;
}

export function formatVersionText(version: string, json: boolean): string {
	const bunRuntime = (
		globalThis as { readonly Bun?: { readonly version?: string; readonly revision?: string } }
	).Bun;
	const info = {
		version,
		commit: typeof HUDSON_COMMIT === "string" ? HUDSON_COMMIT : "development",
		rp: HUDSON_CLI_PROTOCOL_SUMMARY.rpVersion,
		bp: HUDSON_CLI_PROTOCOL_SUMMARY.bpVersion,
		hubSubprotocol: HUDSON_CLI_PROTOCOL_SUMMARY.hubSubprotocol,
		ssp: {
			major: HUDSON_CLI_PROTOCOL_SUMMARY.sspMajor,
			min: HUDSON_CLI_PROTOCOL_SUMMARY.sspMinMinor,
			max: HUDSON_CLI_PROTOCOL_SUMMARY.sspMinor,
		},
		bun: bunRuntime?.version ?? "unknown",
		revision: bunRuntime?.revision ?? "unknown",
		platform: process.platform,
		arch: process.arch,
		libc:
			typeof HUDSON_LIBC === "string"
				? HUDSON_LIBC
				: process.platform === "darwin"
					? "libSystem"
					: "unknown",
		buildTime: typeof HUDSON_BUILD_TIME === "string" ? HUDSON_BUILD_TIME : null,
		nodeEnv: process.env.NODE_ENV ?? "development",
	};
	if (json) {
		return JSON.stringify(info);
	}
	return [
		`Hudson ${info.version} (${info.commit}), RP/${info.rp}, SSP/${info.ssp.major} minors ${info.ssp.min}-${info.ssp.max}`,
		`Bun ${info.bun}+${info.revision}, ${info.platform} ${info.arch} ${info.libc}, ${info.nodeEnv}, built ${info.buildTime ?? "from source"}`,
	].join("\n");
}
