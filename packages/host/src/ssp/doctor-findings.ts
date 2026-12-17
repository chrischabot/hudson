import type { DoctorRow, DoctorStatus } from "@hudson/telemetry/doctor";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import { asRecord } from "../call-support.ts";
import { ownerBrokerCall } from "./broker-owner.ts";
import type { SspCall, SspDeps } from "./context.ts";

const PENDING_POLICY_DELIVERY_WARN_MS = 10 * 60_000;
const SECRET_CODES = [
	"secrets.desktop_auth",
	"secrets.service_account",
	"secrets.rate_limit_headroom",
	"secrets.macos_shared_data_grant",
	"secrets.1password_mcp",
] as const;

export const LIVE_DOCTOR_CODES: ReadonlySet<string> = new Set([
	"hosts.reachable",
	"policy.revision",
	"caps.near_limit",
	"mcp.handshake",
	...SECRET_CODES,
]);

const row = (code: string, status: DoctorStatus, detail: string, command?: string): DoctorRow => ({
	code,
	status,
	detail,
	...(command !== undefined ? { command } : {}),
});

const policyRows = (deps: SspDeps, nowMs: number) =>
	Effect.all([deps.policy.service.getSettings, deps.policy.service.listPendingDistribution()]).pipe(
		Effect.map(([settings, pending]): readonly DoctorRow[] => {
			const stale = pending.filter(
				(entry) => nowMs - entry.createdMs > PENDING_POLICY_DELIVERY_WARN_MS,
			);
			const hosts = new Set(stale.map((entry) => entry.targetHost));
			return [
				row(
					"policy.revision",
					stale.length > 0 ? "warn" : "ok",
					`Policy settings revision ${settings.rev} for ${settings.account === "local" ? "this host" : `account ${settings.account}`}${pending.length === 0 ? "; every member host has it." : stale.length > 0 ? `; ${hosts.size} member host(s) have not received it for over ten minutes.` : `; ${pending.length} delivery(ies) to member hosts in flight.`}`,
				),
			];
		}),
		Effect.catch(() =>
			Effect.succeed([
				row(
					"policy.revision",
					"unknown",
					"The policy store could not report its settings revision.",
				),
			]),
		),
	);

const capRows = (deps: SspDeps) =>
	deps.policy.service.getSettings.pipe(
		Effect.flatMap((settings) => deps.policy.service.spend.budgetDoctor(settings.caps)),
		Effect.map((finding): readonly DoctorRow[] => [
			row(finding.code, finding.status, finding.detail),
		]),
		Effect.catch(() =>
			Effect.succeed([
				row("caps.near_limit", "unknown", "The host could not read current budget settings."),
			]),
		),
	);

const mcpRows = (deps: SspDeps, call: SspCall) =>
	deps
		.dispatchSspCall({
			...call.req,
			method: "capability.list",
			params: { type: "mcp_server" },
		})
		.pipe(
			Effect.map((result): readonly DoctorRow[] => {
				const items = Array.isArray(asRecord(result).items)
					? (asRecord(result).items as readonly unknown[]).map(asRecord)
					: [];
				if (items.length === 0)
					return [row("mcp.handshake", "ok", "The host has no configured MCP servers.")];
				return items.map((item) => {
					const server = asRecord(item.server);
					const at = server.lastHandshakeAt;
					const state = typeof server.state === "string" ? server.state : undefined;
					const handshake =
						typeof at === "number" ? new Date(at).toISOString() : at === null ? null : undefined;
					const status: DoctorStatus =
						item.enabled !== true
							? "ok"
							: item.availableHere !== true ||
									state === "failed" ||
									state === "auth_required" ||
									state === "degraded" ||
									handshake === null
								? "warn"
								: handshake === undefined || state === undefined
									? "unknown"
									: "ok";
					return row(
						"mcp.handshake",
						status,
						`MCP server ${String(item.name)} is ${item.enabled !== true ? "disabled" : (state ?? "unavailable")}. ${handshake ? `Its last successful handshake was ${handshake}.` : handshake === null ? "It has never completed a handshake." : "Its last successful handshake was not reported."}`,
					);
				});
			}),
			Effect.catch(() =>
				Effect.succeed([
					row("mcp.handshake", "unknown", "The capability catalogue could not list MCP servers."),
				]),
			),
		);

const secretRows = (deps: SspDeps) =>
	ownerBrokerCall(deps, "secrets.owner.providers", {}).pipe(
		Effect.timeout(Duration.seconds(20)),
		Effect.map((result): readonly DoctorRow[] => {
			const providers = (Array.isArray(result.providers) ? result.providers : []).map(asRecord);
			const desktop = providers.find((entry) => entry.provider === "1password_desktop");
			const account = providers.find((entry) => entry.provider === "1password_service_account");
			const mcp = asRecord(result.onePasswordMcp);
			const macos = process.platform === "darwin";
			const desktopState = typeof desktop?.state === "string" ? desktop.state : undefined;
			const desktopEnabled = providers.some((entry) => entry.desktopEnabled === true);
			const accountConfigured = providers.some((entry) => entry.serviceAccountConfigured === true);
			return [
				!macos
					? row(
							"secrets.desktop_auth",
							"ok",
							"1Password Desktop App integration is macOS-only; service accounts serve this host.",
						)
					: desktopState === "vault_locked" || desktopState === "auth_denied"
						? row(
								"secrets.desktop_auth",
								"warn",
								`1Password Desktop App integration reported ${desktopState}; unlock 1Password to use it.`,
							)
						: desktopState === "ready"
							? row("secrets.desktop_auth", "ok", "1Password Desktop App integration is ready.")
							: row(
									"secrets.desktop_auth",
									desktopEnabled ? "warn" : "ok",
									desktopEnabled
										? "1Password Desktop App integration is enabled but the app did not answer."
										: "1Password Desktop App integration is not enabled.",
								),
				!accountConfigured
					? row(
							"secrets.service_account",
							"ok",
							"No 1Password Service Account token is configured on this host.",
						)
					: account?.state === "ready"
						? row(
								"secrets.service_account",
								"ok",
								"The 1Password Service Account token is sealed in the broker vault and authenticates.",
							)
						: row(
								"secrets.service_account",
								"warn",
								`The 1Password Service Account is configured but reported ${String(account?.state ?? "unavailable")}.`,
							),
				providers.some((entry) => entry.state === "rate_limited")
					? row(
							"secrets.rate_limit_headroom",
							"warn",
							"1Password API rate-limit backoff is active; cached metadata keeps serving lookups.",
						)
					: row(
							"secrets.rate_limit_headroom",
							"ok",
							"No 1Password provider reports an active rate-limit backoff.",
						),
				!macos
					? row(
							"secrets.macos_shared_data_grant",
							"ok",
							"The macOS 1Password shared-data grant applies only on macOS hosts.",
						)
					: desktopEnabled && desktopState === "auth_denied"
						? row(
								"secrets.macos_shared_data_grant",
								"warn",
								"macOS denied Hudson access to data shared by 1Password.",
								"hudson service install",
							)
						: row(
								"secrets.macos_shared_data_grant",
								"ok",
								desktopState === "ready"
									? "macOS allows Hudson to reach data shared by 1Password."
									: "The macOS shared-data grant is not needed while Desktop App integration is off.",
							),
				typeof mcp.path === "string"
					? row(
							"secrets.1password_mcp",
							"ok",
							`1password-mcp (1Password Developer Environments) is installed at ${mcp.path}.`,
						)
					: row(
							"secrets.1password_mcp",
							"ok",
							"1password-mcp (1Password Developer Environments) is not installed on this host.",
						),
			];
		}),
		Effect.catch((error) =>
			Effect.succeed(
				SECRET_CODES.map((code) =>
					row(
						code,
						"unknown",
						`The broker did not report its secret providers: ${error instanceof Error ? error.message : String(error)}`,
					),
				),
			),
		),
	);

export const liveDoctorFindings = (deps: SspDeps, call: SspCall) =>
	Effect.all(
		[
			Effect.succeed([
				row(
					"hosts.reachable",
					"ok",
					`${deps.identity.hostId} is reachable and running Hudson ${deps.version}.`,
				),
			]),
			policyRows(deps, call.nowMs),
			capRows(deps),
			mcpRows(deps, call),
			secretRows(deps),
		],
		{ concurrency: "unbounded" },
	).pipe(Effect.map((groups) => groups.flat()));
