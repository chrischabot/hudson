import {
	LOCAL_WHITEBOARD_ORIGIN,
	type WhiteboardEvent,
	WhiteboardRequest,
	type WhiteboardResponse,
} from "@hudson/platform/whiteboard";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type { DesktopNativeContext, NativeHandlers } from "../native.ts";
import { VoiceCall } from "./call.ts";
import { BoardFault, boardPath, Drawing } from "./document.ts";
import { type Folder, grantFolder } from "./folder.ts";
import { localProject, type ProjectAccess } from "./project.ts";
import { CodexStandby } from "./standby.ts";
import { voiceSettings } from "./voice-settings.ts";

interface Room {
	readonly origin: string;
	readonly session: string;
	readonly page: Drawing;
	readonly threadId?: string;
	project?: ProjectAccess | undefined;
	folder?: Folder | undefined;
	picking?: boolean;
	call?: VoiceCall | undefined;
}

const decode = Schema.decodeUnknownSync(WhiteboardRequest);
const fail = (message: string): WhiteboardResponse => ({ ok: false, message });
const expired = "This whiteboard session has ended. Reopen it in the conversation.";

export function makeWhiteboard(ctx: DesktopNativeContext) {
	const rooms = new Map<string, Room>();
	let standby: CodexStandby | undefined;
	const close = (windowId: string | undefined) => {
		if (!windowId) return;
		const room = rooms.get(windowId);
		rooms.delete(windowId);
		room?.call?.stop();
		if (!rooms.size) standby?.drop();
	};
	ctx.onWindowClosed(close);

	const handle = async (
		key: string,
		origin: string,
		q: WhiteboardRequest,
	): Promise<WhiteboardResponse> => {
		if (q.op === "open" || q.op === "personal") {
			if ((q.op === "personal") !== (origin === LOCAL_WHITEBOARD_ORIGIN)) return fail(expired);
			const path =
				q.op === "open"
					? boardPath(ctx.userData, q.owner, q.threadId)
					: boardPath(ctx.userData, "personal", "board");
			const current = rooms.get(key);
			if (current?.session === q.session && current.origin === origin && current.page.path === path)
				return { ok: true, state: current.page.state() };
			if ([...rooms.entries()].some(([id, room]) => id !== key && room.page.path === path))
				return fail(
					"This board is open in another Hudson window. Close it there before editing here.",
				);
			const page = new Drawing(path);
			close(key);
			rooms.set(key, {
				origin,
				session: q.session,
				page,
				...(q.op === "open" ? { threadId: q.threadId } : {}),
			});
			return { ok: true, state: page.state() };
		}
		const room = rooms.get(key);
		if (!room || room.session !== q.session || room.origin !== origin) return fail(expired);
		const { page, session } = room;
		try {
			switch (q.op) {
				case "close":
					close(key);
					return { ok: true };
				case "warm":
					if (!standby && ![...rooms.values()].some((r) => r.call))
						standby = new CodexStandby((s) => {
							if (standby === s) standby = undefined;
						});
					return { ok: true };
				case "undo":
				case "redo":
				case "clear":
					page.history(q.op, q.revision);
					room.call?.interrupt();
					return { ok: true, state: page.state() };
				case "edit":
					page.edit(q.edit);
					room.call?.interrupt();
					return { ok: true, state: page.state() };
				case "select":
					if (page.state().selection !== q.id) {
						page.select(q.id);
						room.call?.interrupt();
					}
					return { ok: true, state: page.state() };
				case "voices":
				case "saveVoice": {
					if (room.picking || [...rooms.values()].some((r) => r.call))
						return fail("End the call before changing the account voice.");
					room.picking = true;
					try {
						const accountVoices = await voiceSettings(
							ctx,
							key,
							q,
							() => rooms.get(key) === room && ![...rooms.values()].some((r) => r.call),
						);
						return { ok: true, accountVoices };
					} finally {
						room.picking = false;
					}
				}
				case "sources": {
					if (!room.threadId || room.call) return { ok: true };
					const project = await localProject(ctx.host, room.threadId, origin);
					if (rooms.get(key) !== room || room.call) return fail(expired);
					if (
						!room.project ||
						room.project.binding !== project?.binding ||
						room.project.hostId !== project.hostId ||
						room.project.projectId !== project.projectId
					)
						room.project = project;
					return { ok: true, ...(room.project ? { project: room.project.source } : {}) };
				}
				case "chooseFolder": {
					if (room.call || room.picking)
						return fail("End the call before changing project access.");
					room.picking = true;
					try {
						const result = await ctx.electron.dialog.showOpenDialog(ctx.parentWindow(key), {
							title: "Let Hudson investigate a project",
							message:
								"Read-only workers can send file names and source excerpts from this folder to OpenAI during this call. Choose a project without sensitive material.",
							buttonLabel: "Allow read access",
							properties: ["openDirectory", "dontAddToRecent"],
						});
						const selected = result.filePaths[0];
						if (result.canceled || !selected) return { ok: true };
						const folder = await grantFolder(selected);
						if (rooms.get(key) !== room || room.call) return fail(expired);
						room.folder = folder;
						return { ok: true, folder: folder.source };
					} finally {
						room.picking = false;
					}
				}
				case "forgetFolder":
					if (room.call || room.picking)
						return fail("End the call before changing project access.");
					room.folder = undefined;
					return { ok: true };
				case "prepare": {
					if (
						room.picking ||
						(q.folder && room.folder?.source.ticket !== q.folder) ||
						(q.project && room.project?.source.ticket !== q.project)
					)
						return fail("Select project access again in Context.");
					const access =
						q.folder || q.project
							? {
									host: ctx.host,
									...(q.project && room.project ? { project: room.project } : {}),
									...(q.folder && room.folder ? { folder: room.folder } : {}),
								}
							: undefined;
					if ([...rooms.values()].some((r) => r.call))
						return fail("End your other Hudson voice call before starting this one.");
					const call = new VoiceCall(
						q.call,
						page,
						q.context,
						(notice) => {
							if (rooms.get(key) !== room || room.call !== call) return;
							if (notice.kind === "ended") room.call = undefined;
							const event: WhiteboardEvent = { ...notice, session, call: q.call };
							Effect.runFork(ctx.emit("hudson:whiteboard:event", event, key));
						},
						access,
						q.pace,
						q.visuals,
					);
					room.call = call;
					room.folder = undefined;
					room.project = undefined;
					const warm = standby;
					standby = undefined;
					await call.prepare(warm);
					if (rooms.get(key) !== room || room.call !== call) return fail(expired);
					return { ok: true };
				}
				default: {
					const call = room.call;
					if (!call || call.id !== q.call)
						return q.op === "stop" ? { ok: true } : fail("The voice call has ended.");
					switch (q.op) {
						case "start": {
							const sdp = await call.start(q.sdp);
							if (rooms.get(key) !== room || room.call !== call) return fail(expired);
							return { ok: true, sdp };
						}
						case "sharing":
							await call.share(q.source);
							break;
						case "ask":
							await call.ask(q.text);
							break;
						case "interrupt":
							call.interrupt();
							break;
						case "stop":
							call.stop();
							break;
						case "heartbeat":
							call.ping();
							break;
					}
					return { ok: true };
				}
			}
		} catch (e) {
			return {
				ok: false,
				message: e instanceof BoardFault ? e.message : "Couldn’t complete this whiteboard action.",
				state: page.state(),
			};
		}
	};
	const handlers: NativeHandlers = {
		"hudson:whiteboard:request": (payload, sender) =>
			Effect.promise(async () => {
				const { windowId, origin } = sender;
				if (
					!windowId ||
					(origin !== LOCAL_WHITEBOARD_ORIGIN && !/^http:\/\/127\.0\.0\.1:\d+$/u.test(origin))
				)
					return fail("Open a local Hudson conversation to use the whiteboard.");
				try {
					return await handle(windowId, origin, decode(payload));
				} catch (e) {
					return fail(
						e instanceof BoardFault
							? e.message
							: "The whiteboard could not open its local storage.",
					);
				}
			}),
	};
	return {
		handlers,
		close,
		displayCall: (key: string, origin: string) => {
			const room = rooms.get(key);
			return room?.origin === origin && room.call?.canShare ? room.call.id : undefined;
		},
	};
}
