import type { RunnerInferenceSession } from "@hudson/inference/providers";
import type { JsonObject } from "@hudson/protocol/canonical";
import type * as Effect from "effect/Effect";
import type * as Scope from "effect/Scope";
import type * as Stream from "effect/Stream";
import type {
	DriverFault,
	ExternalHarnessCapabilities,
	ExternalProcessIdentity,
} from "../types.ts";

export const MAX_NDJSON_LINE_BYTES = 16 * 1024 * 1024;

export const MAX_STDERR_TAIL_BYTES = 32_768;

export const MIN_ANTIGRAVITY_VERSION = "1.5.1";

export const MAX_ANTIGRAVITY_TOOL_PAYLOAD_CHARS = 24_000;

export const DEFAULT_SIWC_BASE_URL = "https://api.openai.com/v1";

export const CODEX_CAPABILITIES: ExternalHarnessCapabilities = {
	midTurnSteer: true,
	nativeFork: true,
	nativeRewind: true,
	nativeCompact: true,
	dynamicMode: false,
	historyInjection: true,
	singleToolCancel: false,
};

export const CLAUDE_CAPABILITIES: ExternalHarnessCapabilities = {
	midTurnSteer: true,
	nativeFork: true,
	nativeRewind: false,
	nativeCompact: false,
	dynamicMode: true,
	historyInjection: false,
	singleToolCancel: false,
};

export const ANTIGRAVITY_CAPABILITIES: ExternalHarnessCapabilities = {
	midTurnSteer: false,
	nativeFork: false,
	nativeRewind: false,
	nativeCompact: false,
	dynamicMode: false,
	historyInjection: false,
	singleToolCancel: false,
};

export interface ProcessExitInfo {
	readonly exitCode: number | null;
	readonly signalCode: string | null;
}

export interface ProcessStartInfo {
	readonly pgid: number;
	readonly startSignature: string;
	readonly command: string;
}

export interface SpawnProcessRequest {
	readonly binary: string;
	readonly args: readonly string[];
	readonly cwd: string;
	readonly env: Readonly<Record<string, string>>;
	readonly bootId?: string;
	readonly containerHost?: boolean;
	readonly harnessUser?: string;
}

export interface SpawnedProcessHandle {
	readonly identity: ExternalProcessIdentity;
	readonly writeStdin: (chunk: string) => Effect.Effect<void, Error>;
	readonly closeStdin: () => Effect.Effect<void>;
	readonly stdoutLines: Stream.Stream<string>;
	readonly stderrLines: Stream.Stream<string>;
	readonly exited: Effect.Effect<ProcessExitInfo>;
	readonly isExited: () => boolean;
}

interface ExecCaptureRequest {
	readonly binary: string;
	readonly args: readonly string[];
	readonly env: Readonly<Record<string, string>>;
	readonly cwd?: string;
	readonly timeoutMs?: number;
}

interface ExecCaptureResult {
	readonly exitCode: number | null;
	readonly stdout: string;
	readonly stderr: string;
}

export interface ProcessTransport {
	readonly spawn: (
		request: SpawnProcessRequest,
	) => Effect.Effect<SpawnedProcessHandle, Error, Scope.Scope>;
	readonly execCapture: (request: ExecCaptureRequest) => Effect.Effect<ExecCaptureResult, Error>;
}

export interface ProcessIdentityProbe {
	readonly readStartSignature: (pid: number) => Effect.Effect<ProcessStartInfo | null>;
	readonly sendGroupSignal: (targetPidOrPgid: number, signal: "SIGTERM" | "SIGKILL") => boolean;
}

export interface TerminateProcessGroupOptions {
	readonly graceMs?: number;
	readonly expectedBootId?: string;
	readonly liveHandle?: SpawnedProcessHandle;
	readonly probe?: ProcessIdentityProbe;
}

export interface DriverInteractionOption {
	readonly id: string;
	readonly label: string;
	readonly warning?: string;
}

export interface DriverInteractionRequest {
	readonly callId: string;
	readonly kind: "approval" | "elicitation";
	readonly title: string;
	readonly body: string;
	readonly warning?: string;
	readonly options?: readonly DriverInteractionOption[];
	readonly payload: JsonObject;
	readonly signal?: AbortSignal;
}

export interface DriverInteractionAnswer {
	readonly outcome: "approved" | "answered" | "denied" | "cancelled";
	readonly selectedOptionId?: string;
	readonly answers?: Record<string, unknown>;
}

export interface ExternalDriverRuntimePorts {
	readonly transport?: ProcessTransport;
	readonly processProbe?: ProcessIdentityProbe;
	readonly binaryPath: string;
	readonly hudsonHome: string;
	readonly threadDir?: string;
	readonly profileDir?: string;
	readonly importedProfile?: boolean;
	readonly requireModel?: boolean;
	readonly hostId: string;
	readonly bootId?: string;
	readonly containerHost?: boolean;
	readonly mcpServerName?: string;
	readonly authMode?: "hudson_broker" | "local_login";
	readonly cliEntrypoint?: string;
	readonly siwcBaseUrl?: string;
	readonly runnerSubscription?: RunnerInferenceSession;
	readonly fetchCredentialToken?: () => Effect.Effect<
		{ readonly accessToken: string; readonly expiresAtMs: number },
		DriverFault
	>;
	readonly requestInteraction?: (
		request: DriverInteractionRequest,
	) => Effect.Effect<DriverInteractionAnswer, DriverFault>;
	readonly recordFrame?: (direction: "in" | "out" | "stderr", line: string) => void;
	readonly sourceEnv?: Readonly<Record<string, string | undefined>>;
}

export interface JsonRpcMessage {
	readonly jsonrpc?: string;
	readonly id?: number | string;
	readonly method?: string;
	readonly params?: Record<string, unknown>;
	readonly result?: unknown;
	readonly error?: { readonly code?: number; readonly message?: string; readonly data?: unknown };
}
