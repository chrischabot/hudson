import { RefusalSignal } from "@hudson/project/refusals";
import type { SqliteConnection, SqliteReadSyncTx, SqliteSyncTx } from "@hudson/store/sqlite";
import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";
import * as Match from "effect/Match";

declare const FencedWriteTxBrand: unique symbol;

export type FencedWriteTx = SqliteSyncTx & { readonly [FencedWriteTxBrand]: true };

type CustodyCapability =
	| "owner_instruction"
	| "studio_sitting"
	| "studio_direction"
	| "runner_finish"
	| "maintenance_migration";

type CustodyState =
	| {
			readonly _tag: "Active";
			readonly homeHostId: string;
			readonly homeEpoch: number;
	  }
	| {
			readonly _tag: "Paused";
			readonly homeHostId: string;
			readonly homeEpoch: number;
	  }
	| {
			readonly _tag: "DrainingRunnerFinish";
			readonly homeHostId: string;
			readonly homeEpoch: number;
	  }
	| {
			readonly _tag: "Moved";
			readonly status: "migrating" | "moved" | "released";
			readonly homeHostId: string;
			readonly homeEpoch: number;
	  };

interface CustodyAuthorityApi {
	readonly readState: (tx: SqliteReadSyncTx) => CustodyState;
	readonly withHomeWrite: <A>(
		projectId: string,
		capability: CustodyCapability,
		fn: (tx: FencedWriteTx) => A,
	) => Effect.Effect<A, unknown>;
}

export class CustodyAuthority extends Context.Service<CustodyAuthority, CustodyAuthorityApi>()(
	"@hudson/host/CustodyAuthority",
) {}

const CAPABILITY_TABLE: Readonly<Record<CustodyState["_tag"], ReadonlySet<CustodyCapability>>> = {
	Active: new Set([
		"owner_instruction",
		"studio_sitting",
		"studio_direction",
		"runner_finish",
		"maintenance_migration",
	]),
	Paused: new Set(["owner_instruction", "studio_sitting", "maintenance_migration"]),
	DrainingRunnerFinish: new Set(["runner_finish", "maintenance_migration"]),
	Moved: new Set(["maintenance_migration"]),
};

export function capabilityAllowedInCustodyState(
	state: CustodyState,
	capability: CustodyCapability,
): boolean {
	return Match.value(state).pipe(
		Match.tagsExhaustive({
			Active: () => CAPABILITY_TABLE.Active.has(capability),
			Paused: () => CAPABILITY_TABLE.Paused.has(capability),
			DrainingRunnerFinish: () => CAPABILITY_TABLE.DrainingRunnerFinish.has(capability),
			Moved: () => CAPABILITY_TABLE.Moved.has(capability),
		}),
	);
}

export function readCustodyStateSync(tx: SqliteReadSyncTx): CustodyState {
	let meta:
		| {
				readonly status: string;
				readonly home_host_id: string;
				readonly home_epoch: number;
		  }
		| undefined;
	try {
		meta = tx.get<{
			readonly status: string;
			readonly home_host_id: string;
			readonly home_epoch: number;
		}>("SELECT status, home_host_id, home_epoch FROM project_meta LIMIT 1");
	} catch {
		return { _tag: "Active", homeHostId: "", homeEpoch: 0 };
	}
	if (!meta) return { _tag: "Active", homeHostId: "", homeEpoch: 0 };
	if (meta.status === "migrating" || meta.status === "moved" || meta.status === "released") {
		return {
			_tag: "Moved",
			status: meta.status,
			homeHostId: meta.home_host_id,
			homeEpoch: meta.home_epoch,
		};
	}
	if (meta.status === "draining") {
		return {
			_tag: "DrainingRunnerFinish",
			homeHostId: meta.home_host_id,
			homeEpoch: meta.home_epoch,
		};
	}
	if (meta.status === "paused" || meta.status === "archived") {
		return {
			_tag: "Paused",
			homeHostId: meta.home_host_id,
			homeEpoch: meta.home_epoch,
		};
	}
	return {
		_tag: "Active",
		homeHostId: meta.home_host_id,
		homeEpoch: meta.home_epoch,
	};
}

function assertCustodyCapabilitySync(
	tx: SqliteSyncTx,
	capability: CustodyCapability,
): FencedWriteTx {
	const state = readCustodyStateSync(tx);
	if (capabilityAllowedInCustodyState(state, capability)) {
		return tx as FencedWriteTx;
	}
	if (state._tag === "Moved") {
		throw new RefusalSignal("wrong_home", {
			detail: `Project home is '${state.status}' and no longer accepts '${capability}' writes.`,
			current: {
				homeHostId: state.homeHostId,
				homeEpoch: state.homeEpoch,
				status: state.status,
			},
		});
	}
	throw new RefusalSignal("wrong_home", {
		detail: `Project home custody state '${state._tag}' does not permit '${capability}'.`,
		current: {
			homeHostId: state.homeHostId,
			homeEpoch: state.homeEpoch,
			status: state._tag,
		},
	});
}

export function makeCustodyAuthority(home: {
	readonly maintenanceConnection: <A, E>(
		scope: string,
		work: (db: SqliteConnection) => Effect.Effect<A, E>,
	) => Effect.Effect<A, E | unknown>;
}): CustodyAuthorityApi {
	return {
		readState: readCustodyStateSync,
		withHomeWrite: (projectId, capability, fn) =>
			home.maintenanceConnection(projectId, (db) =>
				db.writeImmediate((tx) => fn(assertCustodyCapabilitySync(tx, capability))),
			),
	};
}
