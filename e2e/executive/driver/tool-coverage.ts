import { appendFileSync } from "node:fs";
import { relative, resolve } from "node:path";
import { canonicalJson, sha256Hex } from "@hudson/protocol/canonical";

type Message = Record<string, unknown>;
type Receipt = {
	role: string;
	status: "completed" | "failed";
	elapsed: number | undefined;
	output: "full" | "bounded" | "saved";
};
type Observation = {
	names: string[];
	journey?: string;
	receipt?: Receipt;
	reported?: boolean;
};
const path = process.env.HUDSON_AGENT_OBSERVED;
const roles = new Map<string, Map<string, string>>();
const observations = new Map<string, Map<string, Observation>>();
const row = (item: unknown): item is Message =>
	typeof item === "object" && item !== null && !Array.isArray(item);

export function startToolObservation(origin: string) {
	observations.delete(origin);
	roles.delete(origin);
}

function observation(endpoint: string, id: string, name: unknown, args: unknown) {
	if (typeof name !== "string") return;
	let parsed: unknown;
	if (typeof args === "string") {
		try {
			parsed = JSON.parse(args);
		} catch {
			parsed = args;
		}
	}
	const names = [name];
	if (name === "call_tool" && row(parsed) && typeof parsed.name === "string")
		names.push(parsed.name);
	if (names.some((n) => !/^[A-Za-z0-9_.:-]{1,128}$/u.test(n))) return;
	const origin = URL.parse(endpoint)?.origin ?? endpoint;
	let requests = observations.get(origin);
	if (!requests) {
		requests = new Map();
		observations.set(origin, requests);
	}
	const key = sha256Hex(
		canonicalJson([
			id,
			names,
			name === "apply_patch" && row(parsed) && typeof parsed.input === "string"
				? parsed.input
				: (parsed ?? null),
		]),
	);
	let item = requests.get(key);
	if (item === undefined) {
		item = { names };
		requests.set(key, item);
	}
	return item;
}

function report(item: Observation) {
	if (!path || !item.journey || !item.receipt || item.reported) return;
	const { status, elapsed, output, role } = item.receipt;
	const { journey } = item;
	appendFileSync(
		path,
		item.names
			.map((name, index) => {
				const kind = index === item.names.length - 1 ? "target" : "wrapper";
				return `${status}\t${name}\t${elapsed ?? ""}\t${output}\t${role}\t${journey}\t${kind}\n`;
			})
			.join(""),
		{ mode: 0o600 },
	);
	item.reported = true;
}

export function recordToolResults(endpoint: string, input: unknown) {
	if (!path || !Array.isArray(input)) return;
	const pending = new Map<string, Message>();
	for (const item of input) {
		if (!row(item) || typeof item.call_id !== "string") continue;
		if (item.type === "function_call" || item.type === "custom_tool_call")
			pending.set(item.call_id, item);
		if (item.type !== "function_call_output" && item.type !== "custom_tool_call_output") continue;
		const call = pending.get(item.call_id);
		if (!call || item.output === undefined || item.output === null) continue;
		pending.delete(item.call_id);
		const match = observation(endpoint, item.call_id, call.name, call.arguments ?? call.input);
		if (!match || match.journey) continue;
		const file = relative(resolve(import.meta.dir, "../.."), Bun.main);
		const journey = file.startsWith("..") || !file.endsWith(".test.ts") ? "unknown" : file;
		match.journey = journey;
		appendFileSync(
			path,
			match.names.map((name) => `paired\t${name}\t\t\t\t${journey}\n`).join(""),
			{ mode: 0o600 },
		);
		report(match);
	}
}

type Read = (method: string, params: Message) => Promise<Message>;
const threadRole = async (endpoint: string, threadId: unknown, call: Read) => {
	if (typeof threadId !== "string") return "unknown";
	const origin = URL.parse(endpoint)?.origin ?? endpoint;
	const seen = roles.get(origin) ?? new Map<string, string>();
	roles.set(origin, seen);
	const cached = seen.get(threadId);
	if (cached) return cached;
	const info = await call("thread.get", { threadId }).catch(() => undefined);
	if (!row(info?.thread)) return "unknown";
	const { kind, role, title } = info.thread;
	const resolve = () => {
		if (role === "staff") return "assigned_staff";
		if (role === "chief-of-staff" || role === "chief" || kind === "chief") return "chief";
		if (role === "project-manager" || role === "manager" || kind === "project") return "manager";
		if (
			typeof role === "string" &&
			[
				"mission",
				"ops",
				"assigned_staff",
				"dream",
				"leaf",
				"reviewer",
				"quarantined_reader",
			].includes(role)
		)
			return role;
		if (kind === "helper") {
			const shape =
				typeof title === "string" &&
				/\((explorer|verifier|worker|specialist|reviewer)\)$/u.exec(title)?.[1];
			return shape ? `helper:${shape}` : "helper";
		}
		if (kind === "direct" || kind === "errand") return kind;
		return "unknown";
	};
	const result = resolve();
	seen.set(threadId, result);
	return result;
};
export async function recordToolReceipts(
	endpoint: string,
	entries: unknown,
	threadId: unknown,
	callOwner: Read,
) {
	if (!path || !Array.isArray(entries)) return;
	let role: string | undefined;
	const pending = new Map<string, { call: Message; start: unknown }>();
	for (const entry of entries) {
		if (!row(entry) || !row(entry.payload)) continue;
		const payload = entry.payload;
		if (entry.kind === "assistant" && Array.isArray(payload.toolCalls)) {
			for (const call of payload.toolCalls)
				if (row(call) && typeof call.callId === "string")
					pending.set(call.callId, { call, start: entry.createdMs });
		}
		if (entry.kind !== "tool_result" || typeof payload.callId !== "string") continue;
		const request = pending.get(payload.callId);
		if (!request || request.call.name !== payload.toolName) continue;
		pending.delete(payload.callId);
		const { call, start } = request;
		const item = observation(endpoint, payload.callId, call.name, call.argumentsJson);
		if (!item || item.receipt) continue;
		const result = row(payload.result) ? payload.result : undefined;
		const complete =
			payload.isError === false &&
			payload.interrupted === false &&
			result !== undefined &&
			result.isError !== true;
		role ??= await threadRole(endpoint, threadId, callOwner);
		if (item.receipt) continue;
		item.receipt = {
			role,
			status: complete ? "completed" : "failed",
			elapsed:
				typeof start === "number" && typeof entry.createdMs === "number" && start <= entry.createdMs
					? entry.createdMs - start
					: undefined,
			output: result?.savedRef ? "saved" : result?.truncated ? "bounded" : "full",
		};
		report(item);
	}
}

export async function collectPendingReceipts(endpoint: string, call: Read) {
	if (!path) return;
	const requests = observations.get(URL.parse(endpoint)?.origin ?? endpoint);
	const pending = () =>
		requests && [...requests.values()].some((item) => item.journey && !item.receipt);
	if (!pending()) return;
	const list = await call("thread.list", { limit: 500 }).catch(() => undefined);
	if (!Array.isArray(list?.threads)) return;
	for (const thread of list.threads) {
		if (!row(thread) || typeof thread.threadId !== "string") continue;
		const pages: unknown[][] = [];
		let before: number | undefined;
		while (true) {
			const page = await call("thread.entries", {
				thread: thread.threadId,
				conversation: "active",
				bodies: "full",
				limit: 200,
				...(before === undefined ? {} : { before }),
			}).catch(() => undefined);
			if (!Array.isArray(page?.entries)) break;
			pages.push(page.entries);
			if (
				!page.more ||
				typeof page.before !== "number" ||
				(before !== undefined && page.before >= before)
			)
				break;
			before = page.before;
		}
		await recordToolReceipts(endpoint, pages.reverse().flat(), thread.threadId, call);
		if (!pending()) break;
	}
}
