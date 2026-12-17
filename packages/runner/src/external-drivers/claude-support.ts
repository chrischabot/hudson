import type { JsonObject } from "@hudson/protocol/canonical";
import * as Effect from "effect/Effect";
import { DriverFault } from "../types.ts";
import { bunProcessTransport } from "./process.ts";
import type { ProcessTransport } from "./types.ts";

export function classifyClaudeFault(detail: string): DriverFault {
	const lower = detail.toLowerCase();
	if (lower.includes("overage") || lower.includes("extra usage")) {
		return new DriverFault({
			harness: "claude",
			code: "overage_blocked",
			recoverable: false,
			cta: "switch_to_native",
			message: detail,
		});
	}
	if (lower.includes("auth") || lower.includes("login") || lower.includes("unauthorized")) {
		return new DriverFault({
			harness: "claude",
			code: "auth_required",
			recoverable: true,
			cta: "terminal_login",
			message: detail,
		});
	}
	if (lower.includes("rate limit") || lower.includes("quota")) {
		return new DriverFault({
			harness: "claude",
			code: "quota_exceeded",
			recoverable: true,
			cta: "switch_to_native",
			message: detail,
		});
	}
	return new DriverFault({
		harness: "claude",
		code: "cli_crashed",
		recoverable: true,
		cta: "resume",
		message: detail,
	});
}

type ClaudeSubscriptionCheckResult = {
	readonly ok: true;
	readonly accountLabel?: string;
};

export function verifyClaudeSubscriptionStatus(
	binaryPath: string,
	env: Readonly<Record<string, string>>,
	options?: { readonly transport?: ProcessTransport; readonly timeoutMs?: number },
): Effect.Effect<ClaudeSubscriptionCheckResult, DriverFault> {
	const transport = options?.transport ?? bunProcessTransport;
	const timeoutMs = options?.timeoutMs ?? 5_000;
	return Effect.gen(function* () {
		const res = yield* transport
			.execCapture({
				binary: binaryPath,
				args: ["auth", "status", "--json"],
				env,
				timeoutMs,
			})
			.pipe(
				Effect.mapError(
					(error) =>
						new DriverFault({
							harness: "claude",
							code: "auth_required",
							recoverable: true,
							cta: "terminal_login",
							message: error.message,
						}),
				),
			);

		if (res.exitCode !== 0 && res.stdout.trim().length === 0) {
			return yield* Effect.fail(
				new DriverFault({
					harness: "claude",
					code: "auth_required",
					recoverable: true,
					cta: "terminal_login",
					message: res.stderr.trim() || "Run `claude auth login` in your terminal to sign in",
				}),
			);
		}

		let parsed: Record<string, unknown>;
		try {
			const raw: unknown = JSON.parse(res.stdout);
			if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
				throw new Error("Invalid auth status JSON");
			}
			parsed = raw as Record<string, unknown>;
		} catch (error) {
			return yield* Effect.fail(
				new DriverFault({
					harness: "claude",
					code: "auth_required",
					recoverable: true,
					cta: "terminal_login",
					message: error instanceof Error ? error.message : String(error),
				}),
			);
		}

		if (parsed.loggedIn !== true) {
			return yield* Effect.fail(
				new DriverFault({
					harness: "claude",
					code: "auth_required",
					recoverable: true,
					cta: "terminal_login",
					message: "Run `claude auth login` in your terminal to sign in",
				}),
			);
		}
		// invariant(AD-46): positive subscription allowlist; fail closed on Extra Usage overage.
		if (parsed.authMethod !== "claude.ai") {
			return yield* Effect.fail(
				new DriverFault({
					harness: "claude",
					code: "auth_required",
					recoverable: true,
					cta: "terminal_login",
					message: "Claude must be authenticated with a claude.ai subscription",
				}),
			);
		}
		if (parsed.isUsingOverage === true || parsed.overageInUse === true) {
			return yield* Effect.fail(
				new DriverFault({
					harness: "claude",
					code: "overage_blocked",
					recoverable: false,
					cta: "switch_to_native",
					message: "Claude Extra Usage overage is active and blocked under AD-46",
				}),
			);
		}
		return {
			ok: true as const,
			...(typeof parsed.email === "string" ? { accountLabel: parsed.email } : {}),
		};
	});
}

export function assertClaudePermissionMode(
	mode: string,
	accessLevel: "sealed" | "workspace" | "full",
	containerHost: boolean,
): Effect.Effect<void, DriverFault> {
	if (mode === "default" || mode === "acceptEdits" || mode === "plan") {
		return Effect.void;
	}
	if (
		(mode === "bypassPermissions" || mode === "dontAsk") &&
		accessLevel === "full" &&
		(containerHost || process.getuid?.() !== 0)
	) {
		return Effect.void;
	}
	return Effect.fail(
		new DriverFault({
			harness: "claude",
			code: "sandbox_unavailable",
			recoverable: false,
			message: `Claude permission mode "${mode}" is not permitted at access level "${accessLevel}"`,
		}),
	);
}

export function extractClaudeToolResultText(content: unknown): string {
	if (typeof content === "string") return content;
	if (Array.isArray(content)) {
		const texts: string[] = [];
		for (const block of content) {
			if (
				block &&
				typeof block === "object" &&
				(block as Record<string, unknown>).type === "text" &&
				typeof (block as Record<string, unknown>).text === "string"
			) {
				texts.push((block as Record<string, unknown>).text as string);
			}
		}
		if (texts.length > 0) return texts.join("\n");
	}
	return JSON.stringify(content ?? "");
}

export function buildClaudeFileDiff(
	toolName: string,
	input: JsonObject | undefined,
): { readonly path: string; readonly before?: string; readonly after?: string } | undefined {
	if (!input) return undefined;
	const path =
		typeof input.file_path === "string"
			? input.file_path
			: typeof input.path === "string"
				? input.path
				: undefined;
	if (!path) return undefined;
	if (toolName === "Edit" || toolName === "MultiEdit") {
		const before = typeof input.old_string === "string" ? input.old_string : undefined;
		const after = typeof input.new_string === "string" ? input.new_string : undefined;
		if (before !== undefined || after !== undefined) {
			return {
				path,
				...(before !== undefined ? { before } : {}),
				...(after !== undefined ? { after } : {}),
			};
		}
	}
	if (toolName === "Write") {
		const after = typeof input.content === "string" ? input.content : undefined;
		if (after !== undefined) return { path, after };
	}
	return undefined;
}

export function formatClaudeUserContent(
	text: string,
	images?: readonly { readonly mediaType: string; readonly dataBase64: string }[],
): string | Record<string, unknown>[] {
	if (!images || images.length === 0) return text;
	return [
		{ type: "text", text },
		...images.map((img) => ({
			type: "image",
			source: {
				type: "base64",
				media_type: img.mediaType,
				data: img.dataBase64,
			},
		})),
	];
}
