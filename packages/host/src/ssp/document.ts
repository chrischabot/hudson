import { askAbout, changeDocument, readDocument, saveDocument } from "@hudson/project/documents";
import type { SspParams } from "@hudson/protocol/ssp";
import type { SqliteReadSyncTx, SqliteSyncTx } from "@hudson/store/sqlite";
import * as Effect from "effect/Effect";
import { contracted, type SspCall, type SspDeps, type SspHandlers } from "./context.ts";
import { frontThread, homeRefusal, ownerOf, tellFront } from "./front.ts";

const TRY = "Make a version I can try. Nothing that is live changes.";

export const makeDocumentHandlers = (deps: SspDeps): SspHandlers => {
	const { missionHome } = deps;
	const shown = (tx: SqliteReadSyncTx, scope: string, owner: string) => {
		const name = tx.get<{ name: string }>("SELECT name FROM project_meta WHERE id=?", scope)?.name;
		return {
			document: name ? { scope, projectName: name, ...readDocument(tx, scope, owner) } : null,
		};
	};
	const written = (call: SspCall, scope: string, work: (tx: SqliteSyncTx, owner: string) => void) =>
		missionHome
			.maintenanceConnection(scope, (db) =>
				db.writeImmediate((tx) => {
					const owner = ownerOf(deps, call);
					work(tx, owner);
					return shown(tx, scope, owner);
				}),
			)
			.pipe(
				Effect.mapError(homeRefusal),
				Effect.tap(() => Effect.sync(() => deps.onMissionWake?.(scope))),
			);
	return {
		"document.open": contracted((call) => {
			const { scope } = call.params as SspParams<"document.open">;
			return missionHome
				.maintenanceConnection(scope, (db) =>
					db.readQueryOnly((tx) => shown(tx, scope, ownerOf(deps, call))),
				)
				.pipe(Effect.mapError(homeRefusal));
		}),
		"document.change": contracted((call) => {
			const { change, scope } = call.params as SspParams<"document.change">;
			return written(call, scope, (tx, owner) =>
				changeDocument(tx, owner, change, call.reqId, call.nowMs),
			);
		}),
		"document.save": contracted((call) => {
			const { scope, ...input } = call.params as SspParams<"document.save">;
			return written(call, scope, (tx, owner) =>
				saveDocument(tx, owner, input, call.reqId, call.nowMs),
			);
		}),
		// invariant(mission-control-16): only the passage and the words beside it leave the draft. The message goes to the project's own conversation once, however often the request is repeated.
		"document.ask": contracted((call) =>
			Effect.gen(function* () {
				const { kind, scope, ...input } = call.params as SspParams<"document.ask">;
				const { front, passageId } = yield* missionHome
					.maintenanceConnection(scope, (db) =>
						db.writeImmediate((tx) => ({
							passageId: askAbout(tx, ownerOf(deps, call), input, call.reqId, call.nowMs),
							front: frontThread(tx, scope),
						})),
					)
					.pipe(Effect.mapError(homeRefusal));
				const threadId = yield* tellFront(
					deps,
					front,
					`${call.reqId}:ask`,
					`“${input.text}”\n\n${input.asked}${kind === "try" ? `\n\n${TRY}` : ""}\n\nPlan passage ${passageId}. Suggest new wording or show a version with plan_page.`,
				);
				return { passageId, threadId };
			}),
		),
	};
};
