import { mintPrefixedId, mintUuidv7 } from "@hudson/shared/identity";
import * as Effect from "effect/Effect";
import { clientHello, type RawSspConnection, type SocketKind } from "./session-trace.ts";

interface ScenarioClient {
	readonly call: (
		method: string,
		params?: Record<string, unknown>,
	) => Promise<Record<string, unknown>>;
	readonly newId: (prefix: string) => string;
}

interface Scenario {
	readonly name: string;
	readonly socket: SocketKind;
	readonly description: string;
	readonly run: (client: ScenarioClient) => Promise<void>;
}

export async function openScenarioClient(
	connection: RawSspConnection,
	auth: string,
): Promise<ScenarioClient> {
	connection.send(clientHello(auth));
	const ack = await connection.next(10_000);
	if (ack.header.t !== "hello.ack")
		throw new Error(`Expected hello.ack, got ${JSON.stringify(ack.header)}`);
	let nextId = 1;
	return {
		call: async (method, params = {}) => {
			const id = nextId++;
			connection.send({ t: "call", id, method, params, requestId: Effect.runSync(mintUuidv7) });
			const res = await connection.next(10_000);
			if (res.header.t !== "res" || res.header.id !== id) {
				throw new Error(`Expected res ${id} for ${method}, got ${JSON.stringify(res.header)}`);
			}
			return res.header;
		},
		newId: (prefix) => Effect.runSync(mintPrefixedId(`${prefix}_`)),
	};
}

export const scenarios: readonly Scenario[] = [
	{
		name: "owner-host-identity",
		socket: "owner",
		description: "Owner socket handshake followed by host.identity and host.status reads.",
		run: async (client) => {
			await client.call("host.identity");
			await client.call("host.status");
		},
	},
	{
		name: "owner-thread-lifecycle",
		socket: "owner",
		description:
			"Create, read, rename, archive, unarchive and list a thread over the owner socket.",
		run: async (client) => {
			const threadId = client.newId("thr");
			await client.call("thread.create", { threadId, title: "Replay lifecycle" });
			await client.call("thread.get", { threadId });
			await client.call("thread.rename", { threadId, title: "Replay lifecycle (renamed)" });
			await client.call("thread.archive", { threadId });
			await client.call("thread.unarchive", { threadId });
			await client.call("thread.list", {});
		},
	},
	{
		name: "owner-thread-input",
		socket: "owner",
		description:
			"Pin and unpin a thread, submit, send, steer and follow up on it, then list, edit, cancel and withdraw its queued inputs and list its workspace.",
		run: async (client) => {
			const threadId = client.newId("thr");
			await client.call("thread.create", { threadId, title: "Replay input" });
			await client.call("thread.pin", { threadId, pinned: true, pinOrderKey: "a0" });
			await client.call("thread.pin", { threadId, pinned: false });
			await client.call("thread.submit", {
				thread: threadId,
				content: [{ type: "text", text: "Which river is longest?" }],
				attachments: [],
				whenBusy: "followUp",
			});
			await client.call("thread.send", { threadId, text: "And the widest?", whenBusy: "steer" });
			await client.call("thread.steer", { threadId, text: "Only rivers in Africa." });
			await client.call("thread.followUp", { threadId, text: "Then the deepest." });
			const listed = await client.call("thread.queue.list", { threadId });
			const queued = (listed.result as { readonly items: readonly { request_id: string }[] }).items;
			const requestAt = (index: number) => {
				const item = queued[index];
				if (item === undefined) throw new Error(`Expected a queued input at ${index}`);
				return item.request_id;
			};
			await client.call("thread.queue.edit", {
				threadId,
				submission: requestAt(0),
				text: "Which river is longest in Europe?",
			});
			await client.call("thread.queue.cancel", { threadId, targetRequestId: requestAt(1) });
			await client.call("thread.queue.withdraw", {
				threadId,
				targetRequestId: requestAt(2),
				reason: "superseded",
			});
			await client.call("thread.queue.list", { threadId });
			await client.call("workspace.list", { threadId });
		},
	},
	{
		name: "daemon-boundary",
		socket: "daemon",
		description:
			"Member daemon socket: allowlisted reads succeed while privileged RPCs are refused as forbidden.",
		run: async (client) => {
			await client.call("host.identity");
			await client.call("thread.list", {});
			await client.call("host.halt", {});
			await client.call("secrets.list", {});
			await client.call("host.settings.set", { settings: { sandboxRequired: false } });
		},
	},
	{
		name: "owner-call-errors",
		socket: "owner",
		description: "Error payloads for an unknown method, malformed params and a missing thread.",
		run: async (client) => {
			await client.call("no.such.method", {});
			await client.call("thread.get", { threadId: 42 });
			await client.call("thread.get", { threadId: client.newId("thr") });
		},
	},
];

export function findScenario(name: string): Scenario | undefined {
	return scenarios.find((scenario) => scenario.name === name);
}
