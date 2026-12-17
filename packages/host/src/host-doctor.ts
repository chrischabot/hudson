import { Database } from "bun:sqlite";
import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { verifyAuditCheckpoint } from "@hudson/policy/service";
import { type P256PublicJwk, p256JwkToPublicKey } from "@hudson/protocol/crypto";
import type { AuditSignatureVerifier } from "@hudson/telemetry/audit";
import type { DoctorProbe, DoctorRow, LocalDoctorOptions } from "@hudson/telemetry/doctor";
import * as Effect from "effect/Effect";
import { BOOT_RECOVERY_META_KEY, type BootRecoveryReceipt } from "./daemon/boot-recovery.ts";
import { deriveHostIdFromSigningJwk } from "./identity.ts";
import type { HostLayout } from "./layout.ts";
import { HOST_DB_SCHEMA_VERSION } from "./store.ts";

export const auditCheckpointVerifier =
	(publicKey: Uint8Array): AuditSignatureVerifier =>
	(point) =>
		Effect.sync(() => verifyAuditCheckpoint(point, publicKey));

function readOnlyDatabase(path: string): Database {
	return existsSync(`${path}-wal`)
		? new Database(path, { readonly: true })
		: new Database(`${pathToFileURL(path).href}?immutable=1`, { readonly: true });
}

export function sqliteQuickCheck(path: string): "ok" | "corrupt" | "unknown" {
	let db: Database | undefined;
	try {
		db = readOnlyDatabase(path);
		const rows = db.query<{ readonly quick_check: string }, []>("PRAGMA quick_check").all();
		return rows.length === 1 && rows[0]?.quick_check === "ok" ? "ok" : "corrupt";
	} catch {
		return "corrupt";
	} finally {
		db?.close();
	}
}

function readIdentityJwk(layout: HostLayout): { hostId: unknown; jwk: P256PublicJwk } | undefined {
	if (!existsSync(layout.identityJson)) return undefined;
	const parsed = JSON.parse(readFileSync(layout.identityJson, "utf8")) as {
		readonly hostId?: unknown;
		readonly signingPublicJwk?: P256PublicJwk;
	};
	if (parsed.signingPublicJwk === undefined) throw new Error("identity.json has no signing key");
	return { hostId: parsed.hostId, jwk: parsed.signingPublicJwk };
}

export function localAuditVerifier(layout: HostLayout): AuditSignatureVerifier | undefined {
	try {
		const identity = readIdentityJwk(layout);
		return identity ? auditCheckpointVerifier(p256JwkToPublicKey(identity.jwk)) : undefined;
	} catch {
		return undefined;
	}
}

const rows =
	(collect: () => readonly DoctorRow[]): DoctorProbe =>
	() =>
		Effect.sync(collect);

function custodyRows(layout: HostLayout): readonly DoctorRow[] {
	try {
		const identity = readIdentityJwk(layout);
		if (!identity) {
			return [
				{
					code: "custody.keys",
					status: "warn",
					detail: "This host has no identity yet; the daemon creates one on first start.",
					command: "hudson daemon run",
				},
			];
		}
		const derived = deriveHostIdFromSigningJwk(identity.jwk);
		return [
			derived === identity.hostId
				? {
						code: "custody.keys",
						status: "ok",
						detail: `Host identity ${derived} matches its signing key.`,
					}
				: {
						code: "custody.keys",
						status: "fail",
						detail: "The host identity does not match its signing key.",
					},
		];
	} catch {
		return [{ code: "custody.keys", status: "fail", detail: "identity.json could not be read." }];
	}
}

function migrationRows(layout: HostLayout): readonly DoctorRow[] {
	if (!existsSync(layout.hostDb)) {
		return [
			{
				code: "migrations.schema",
				status: "unknown",
				detail: "host.sqlite does not exist yet.",
			},
			{
				code: "migrations.pending",
				status: "unknown",
				detail: "host.sqlite does not exist yet.",
			},
		];
	}
	let db: Database | undefined;
	try {
		db = readOnlyDatabase(layout.hostDb);
		const row = db
			.query<{ readonly value_json: string }, []>(
				"SELECT value_json FROM daemon_meta WHERE key = 'schema_version'",
			)
			.get();
		const version = Number(row?.value_json);
		const current = version === HOST_DB_SCHEMA_VERSION;
		return [
			{
				code: "migrations.schema",
				status: current ? "ok" : version > HOST_DB_SCHEMA_VERSION ? "fail" : "warn",
				detail: current
					? `host.sqlite is at schema version ${version}, the version this build writes.`
					: `host.sqlite is at schema version ${String(row?.value_json)}; this build writes version ${HOST_DB_SCHEMA_VERSION}.`,
			},
			{
				code: "migrations.pending",
				status: current ? "ok" : "warn",
				detail: current
					? "No schema migrations are pending."
					: "host.sqlite needs a schema migration before this build can use it.",
			},
		];
	} catch {
		return [
			{
				code: "migrations.schema",
				status: "fail",
				detail: "host.sqlite schema version could not be read.",
			},
		];
	} finally {
		db?.close();
	}
}

function bootRecoveryRows(layout: HostLayout): readonly DoctorRow[] {
	if (!existsSync(layout.hostDb)) return [];
	let db: Database | undefined;
	try {
		db = readOnlyDatabase(layout.hostDb);
		const row = db
			.query<{ readonly value_json: string }, [string]>(
				"SELECT value_json FROM daemon_meta WHERE key = ?",
			)
			.get(BOOT_RECOVERY_META_KEY);
		if (!row) return [];
		const receipt = JSON.parse(row.value_json) as BootRecoveryReceipt;
		const at = new Date(receipt.atMs).toISOString();
		if (receipt.status === "failed")
			return [
				{
					code: "migrations.boot_recovery",
					status: "fail",
					detail: `Thread recovery at the last daemon start (${at}) failed: ${receipt.error}`,
					command: "hudson service restart",
				},
			];
		return [
			{
				code: "migrations.boot_recovery",
				status: receipt.status === "ok" ? "ok" : "warn",
				detail: `Thread recovery at the last daemon start (${at}) restored ${receipt.restored}, quarantined ${receipt.quarantined} and could not quarantine ${receipt.failed} thread(s).`,
			},
		];
	} catch {
		return [
			{
				code: "migrations.boot_recovery",
				status: "unknown",
				detail: "The last boot recovery receipt could not be read.",
			},
		];
	} finally {
		db?.close();
	}
}

export function hostDoctorOptions(
	layout: HostLayout,
	buildId: string,
): Omit<LocalDoctorOptions, "telemetry" | "ledgerStatus" | "nativeProbe" | "hooksProbe"> {
	const verifySignature = localAuditVerifier(layout);
	return {
		home: layout.home,
		buildId,
		quickCheck: async (path) => sqliteQuickCheck(path),
		inspectThread: async (directory, _thread, touchedSince) => {
			const path = join(directory, "thread.sqlite");
			if (!existsSync(path)) return { integrity: "unknown" };
			const wal = existsSync(`${path}-wal`) ? statSync(`${path}-wal`) : undefined;
			const touched = Math.max(statSync(path).mtimeMs, wal?.mtimeMs ?? 0);
			if (touched < touchedSince) return { integrity: "older" };
			return { integrity: sqliteQuickCheck(path), walBytes: wal?.size ?? 0 };
		},
		...(verifySignature ? { verifySignature } : {}),
		migrationsProbe: rows(() => [...migrationRows(layout), ...bootRecoveryRows(layout)]),
		custodyProbe: rows(() => custodyRows(layout)),
	};
}
