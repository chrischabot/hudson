import * as Schema from "effect/Schema";

export const processExitCodes = Object.freeze({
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
	signal(signalNumber: number): number {
		if (!Number.isSafeInteger(signalNumber) || signalNumber < 1 || signalNumber > 127) {
			throw new RangeError("Expected a POSIX signal number between 1 and 127");
		}
		return 128 + signalNumber;
	},
});

export const KNOWN_PROCESS_EXIT_CODES = [
	processExitCodes.clean,
	processExitCodes.failed,
	processExitCodes.usage,
	processExitCodes.releaseInvalid,
	processExitCodes.serviceUnavailable,
	processExitCodes.storageFailure,
	processExitCodes.threadLocked,
	processExitCodes.cannotWrite,
	processExitCodes.temporaryFailure,
	processExitCodes.handshakeRefused,
	processExitCodes.incompatible,
	processExitCodes.executableUnusable,
] as const;

const KnownProcessExitCode = Schema.Literals(KNOWN_PROCESS_EXIT_CODES);
type KnownProcessExitCode = typeof KnownProcessExitCode.Type;

export const ProcessExitCode = Schema.Int.pipe(
	Schema.check(Schema.isBetween({ minimum: 0, maximum: 255 })),
);
export type ProcessExitCode = typeof ProcessExitCode.Type;

export const installerExitCodes = Object.freeze({
	releaseInvalid: processExitCodes.releaseInvalid,
	downloadUnavailable: processExitCodes.serviceUnavailable,
	cannotExtract: processExitCodes.cannotWrite,
	installLocked: processExitCodes.temporaryFailure,
	executableUnusable: processExitCodes.executableUnusable,
});

const InstallerExitCode = Schema.Literals([
	installerExitCodes.releaseInvalid,
	installerExitCodes.downloadUnavailable,
	installerExitCodes.cannotExtract,
	installerExitCodes.installLocked,
	installerExitCodes.executableUnusable,
]);
type InstallerExitCode = typeof InstallerExitCode.Type;

export const installerExitMessages: Readonly<Record<InstallerExitCode, string>> = Object.freeze({
	[installerExitCodes.releaseInvalid]:
		"The release checksum, archive layout or executable version did not match.",
	[installerExitCodes.downloadUnavailable]: "The host could not download the Hudson release.",
	[installerExitCodes.cannotExtract]:
		"The host could not extract the archive. Check its disk space and permissions.",
	[installerExitCodes.installLocked]: "Another installer holds the installation lock.",
	[installerExitCodes.executableUnusable]: "The host could not run the downloaded executable.",
});

export const processExitDescriptions: Readonly<Record<KnownProcessExitCode, string>> =
	Object.freeze({
		[processExitCodes.clean]: "Clean exit.",
		[processExitCodes.failed]: "General failure.",
		[processExitCodes.usage]: "Invalid command-line usage or arguments.",
		[processExitCodes.releaseInvalid]: "Release artifact checksum, layout or version mismatch.",
		[processExitCodes.serviceUnavailable]: "Required service or upstream resource is unavailable.",
		[processExitCodes.storageFailure]: "Fatal local storage or SQLite failure.",
		[processExitCodes.threadLocked]: "Thread database or lock is held by another active writer.",
		[processExitCodes.cannotWrite]: "Target path or output cannot be created or written.",
		[processExitCodes.temporaryFailure]: "Transient failure; caller may retry.",
		[processExitCodes.handshakeRefused]: "Peer protocol handshake or authentication refused.",
		[processExitCodes.incompatible]:
			"Incompatible protocol version or missing required capability.",
		[processExitCodes.executableUnusable]: "Executable cannot be invoked on this host.",
	});
