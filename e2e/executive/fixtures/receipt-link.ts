import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
export async function receiptLink(
	clean: AsyncDisposableStack,
	operation = "mission_member_result",
) {
	const root = await mkdtemp(join(tmpdir(), "hh-link-")),
		path = join(root, "peer.sock");
	clean.defer(() => rm(root, { recursive: true, force: true }));
	let target = "",
		pending = "",
		block = true,
		offline = false;
	const replies: Array<{ code?: string; current?: { homeHostId: string; homeEpoch: number } }> = [];
	const arrived = Promise.withResolvers<void>();
	const forward = (body: string) =>
		fetch("http://localhost/mission", {
			unix: target,
			method: "POST",
			body,
			headers: { "Content-Type": "application/json" },
		});
	const proxy = Bun.serve({
		unix: path,
		async fetch(req) {
			if (offline) return new Response(null, { status: 503 });
			const body = await req.text();
			const { message } = JSON.parse(body);
			if (message.action === "command" && message.body.cmd?.op === operation) {
				pending = body;
				arrived.resolve();
				if (block) return new Response(null, { status: 503 });
				const response = await forward(body);
				if (response.ok) replies.push((await response.clone().json()).result);
				return response;
			}
			return forward(body);
		},
	});
	clean.defer(() => proxy.stop(true));
	return {
		arrived: arrived.promise,
		replies,
		setOffline: (value: boolean) => {
			offline = value;
		},
		route: (socket: string) => {
			target = socket;
			return path;
		},
		replay: async () => {
			if (!pending) throw new Error("No retained receipt");
			const response = await forward(pending);
			if (!response.ok) throw new Error(`Receipt replay failed: ${response.status}`);
			return (await response.json()).result;
		},
		unblock: () => {
			block = false;
		},
	};
}
