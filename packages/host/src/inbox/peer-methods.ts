import { AccountId, ProjectId, ThreadId } from "@hudson/protocol/ids";
import { sspMethodTable } from "@hudson/protocol/ssp";
import * as Schema from "effect/Schema";

const THREAD_METHODS: readonly string[] = [
	"thread.get",
	"thread.entries",
	"thread.queue.list",
	"thread.queue.edit",
	"thread.submit",
	"thread.interrupt",
	"thread.continue",
	"thread.withdraw",
	"thread.visit",
	"interaction.list",
	"interaction.answer",
	"artifact.list",
	"studio.board",
	"studio.mark",
	"studio.allow",
];
const SCOPE_METHODS: readonly string[] = [
	"room.answer",
	"artifact.open",
	"inbox.place",
	"studio.open",
	"studio.direct",
	"studio.follow",
	"document.open",
	"document.change",
	"document.save",
	"document.ask",
	"instruction.list",
	"instruction.save",
	"instruction.end",
	"instruction.refuse",
	"review.get",
	"review.note",
	"review.apply",
	"review.resolve",
	"shared.me",
	"shared.introduce",
	"shared.meet",
	"shared.forget",
	"shared.list",
	"shared.start",
	"shared.people",
	"shared.move",
	"shared.close",
	"shared.choose",
	"shared.apply",
	"shared.follow",
	"shared.page",
	"shared.act",
	"shared.live",
	"shared.draft",
	"shared.point",
	"agents.assign",
	"project.op",
	"project.read",
];
const ROOM_OPS: readonly string[] = [
	"room_bind",
	"room_state",
	"room_match",
	"room_briefings",
	"room_log",
	"room_log_access",
	"room_presence",
	"room_backstage",
	"room_wiki",
	"room_proof",
	"room_setup_state",
	"room_control",
	"history_search",
	"decision_answer",
	"memory_read",
	"memory_write",
	"work_relay",
];

const isThread = Schema.is(ThreadId);
const isScope = Schema.is(Schema.Union([ProjectId, AccountId]));

const text = (value: unknown) => (typeof value === "string" ? value : "");
const ITEM_METHODS: readonly string[] = ["inbox.get", "inbox.receipt"];

// invariant(mission-control-13): the owner's own reading, answers and messages follow a conversation to the computer it lives on. Settings, secrets, payments, files, terminals and moves are asked for on that computer.
export function forwarded(
	method: string,
	params: Readonly<Record<string, unknown>>,
): { readonly id: string | null; readonly mutates: boolean } | undefined {
	const descriptor = Object.hasOwn(sspMethodTable, method)
		? sspMethodTable[method as keyof typeof sspMethodTable]
		: undefined;
	if (!descriptor) return undefined;
	const mutates = descriptor.mutation;
	if (THREAD_METHODS.includes(method)) {
		const id = text(params.threadId) || text(params.thread) || text(params.source);
		return isThread(id) ? { id, mutates } : undefined;
	}
	if (ITEM_METHODS.includes(method)) return { id: null, mutates };
	if (!SCOPE_METHODS.includes(method)) return undefined;
	if (method === "project.op" && !ROOM_OPS.includes(text(params.op))) return undefined;
	const id = text(params.scope) || text(params.projectId) || text(params.source);
	return isThread(id) || isScope(id) ? { id, mutates } : undefined;
}
