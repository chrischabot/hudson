import { randomUUID } from "node:crypto";
import { privateBoardText, type WhiteboardSource } from "@hudson/platform/whiteboard";
import { HostIdString, ProjectIdString, ThreadIdString, Ulid } from "@hudson/protocol/ids";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type { DesktopHostBridge } from "../host-bridge.ts";
import { type Fields, record } from "./codex-pipe.ts";
import { BoardFault } from "./document.ts";
import type { SourceIndex } from "./evidence.ts";

const rows = (value: unknown) => (Array.isArray(value) ? value.map(record) : []);
const changed = () =>
	new BoardFault("This project is no longer available here. Reopen its whiteboard.");
const metadata = {
	overview: ["name", "goal", "status", "openDecisions", "openWork", "missions", "updatedAt"],
	work: ["title", "brief", "status", "wait_reason", "revision", "updated_at"],
	missions: ["brief", "state", "generation", "revision"],
	decisions: ["question", "state", "recommendation", "answered_option", "note", "updated_at"],
	reports: ["headline", "kind", "workItemId", "workRevision", "createdAt"],
} as const;
const hostCall = (host: DesktopHostBridge, method: string, params: Fields, signal?: AbortSignal) =>
	Effect.runPromise(host.owner(method, params), { signal: signal ?? AbortSignal.timeout(6000) });
const textOf = (row: Fields, fields: readonly string[]) =>
	fields
		.flatMap((field) => {
			const value = row[field];
			if (typeof value !== "string" && typeof value !== "number") return [];
			const text =
				typeof value === "number" &&
				/(?:_at|At)$/u.test(field) &&
				Number.isFinite(new Date(value).getTime())
					? new Date(value).toISOString()
					: String(value).trim();
			if (!text || text === "[]" || text === "{}" || privateBoardText(text)) return [];
			const label = field
				.replaceAll("_", " ")
				.replace(/([a-z])([A-Z])/gu, "$1 $2")
				.toLowerCase();
			return [`${label}  ${text.slice(0, 6000)}`];
		})
		.join("\n");

export interface ProjectAccess {
	readonly source: WhiteboardSource;
	readonly hostId: string;
	readonly projectId: string;
	readonly threadId: string;
	readonly origin: string;
	readonly binding: string;
}

export async function localProject(
	host: DesktopHostBridge,
	threadId: string,
	origin: string,
	signal?: AbortSignal,
): Promise<ProjectAccess | undefined> {
	const hostId = host.discovery()?.hostId;
	if (!Schema.is(HostIdString)(hostId)) return;
	const detail = await hostCall(host, "thread.get", { threadId }, signal);
	const thread = record(detail.thread);
	const projectId = thread.project_id;
	if (
		!Schema.is(ProjectIdString)(projectId) ||
		thread.thread_id !== threadId ||
		thread.host_id !== hostId ||
		thread.placement_state !== "here" ||
		(thread.role !== "project-manager" && thread.role !== "manager")
	)
		return;
	const { valid } = await hostCall(host, "room.verifyOrigin", { scope: threadId, origin }, signal);
	if (valid !== true) return;
	const directory = await hostCall(host, "room.directory", {}, signal);
	const seat = rows(directory.seats).find((s) => s.thread === threadId && s.scope === projectId);
	if (!seat || typeof seat.binding !== "string" || !seat.binding) return;
	const name =
		typeof seat.name === "string" && !privateBoardText(seat.name)
			? seat.name.trim().slice(0, 256)
			: "";
	return {
		hostId,
		projectId,
		threadId,
		origin,
		binding: seat.binding,
		source: { name: name || "Current project", ticket: randomUUID() },
	};
}

export async function verifyProject(
	host: DesktopHostBridge,
	grant: ProjectAccess,
	signal?: AbortSignal,
) {
	const { threadId, origin, binding, hostId, projectId } = grant;
	const now = await localProject(host, threadId, origin, signal);
	if (!now || now.binding !== binding || now.hostId !== hostId || now.projectId !== projectId)
		throw changed();
}

export async function projectIndex(
	host: DesktopHostBridge,
	grant: ProjectAccess,
	signal: AbortSignal,
) {
	await verifyProject(host, grant, signal);
	const projectId = grant.projectId;
	const read = (view: string, extra: Fields = {}) =>
		hostCall(host, "project.read", { projectId, view, ...extra }, signal);
	const overview = rows((await read("overview")).rows)[0];
	if (!overview || overview.id !== projectId || overview.status !== "active") throw changed();
	const ops = rows((await read("staff", { limit: 200 })).rows).find(
		(s) => s.role === "ops" && s.active === 1,
	);
	const opsThreadId = ops?.threadId;
	const records = new Map<string, () => Promise<string | undefined>>();
	records.set("overview", async () => textOf(overview, metadata.overview));
	let partial = false;
	for (const view of ["missions", "work", "decisions", "reports"] as const) {
		let cursor: string | undefined;
		const recent: Fields[] = [];
		for (let i = 0; i < 4; i++) {
			const page = await read(view, { limit: 100, ...(cursor ? { cursor } : {}) });
			recent.push(...rows(page.rows));
			cursor = typeof page.nextCursor === "string" ? page.nextCursor : undefined;
			if (!cursor) break;
		}
		if (cursor || recent.length > 100) partial = true;
		for (const row of recent.slice(-100).reverse()) {
			const id = row.id;
			if (typeof id !== "string" || !/^[\w.:-]{1,180}$/u.test(id) || privateBoardText(id)) continue;
			const title = textOf(row, metadata[view]);
			if (!title) continue;
			records.set(`${view}/${id}`, async () => {
				if (view === "missions" && Schema.is(Ulid)(id)) {
					const members = rows((await read("mission_team", { id, limit: 65 })).rows);
					if (
						!members.length ||
						members.some(
							(member) =>
								member.missionId !== id ||
								member.generation !== row.generation ||
								member.revision !== row.revision,
						)
					)
						return;
					const team = members.map((member) =>
						textOf(member, ["role", "state", "task", "result", "verdict", "lastAt"]),
					);
					return [title, ...team].join("\n\n");
				}
				if (view === "reports") {
					const body = rows((await read("report", { id })).rows)[0];
					return body?.id === id && body.fingerprint === row.fingerprint
						? `${title}\n${textOf(body, ["body"])}`
						: title;
				}
				if (view === "work") {
					const item = rows((await read("work_item", { id })).rows)[0];
					return item?.id === id && item.revision === row.revision
						? `${title}\n${textOf(item, ["evidence", "reviews"])}`
						: title;
				}
				return title;
			});
		}
	}
	const index: SourceIndex = {
		paths: [...records.keys()],
		verify: () => verifyProject(host, grant, signal),
		partial,
		read: async (key) => {
			signal.throwIfAborted();
			const value = await records.get(key)?.();
			return value && !privateBoardText(value) ? value.slice(0, 24000) : undefined;
		},
	};
	return {
		index,
		project: {
			projectId,
			hostId: grant.hostId,
			...(Schema.is(ThreadIdString)(opsThreadId) ? { opsThreadId } : {}),
		},
	};
}
