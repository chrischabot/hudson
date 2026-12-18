import { expect } from "bun:test";
import { createHmac } from "node:crypto";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { makeSlackAdapter } from "@hudson/channels";
import { openOwnerSocket } from "@hudson/client/owner-socket";
import { ChannelGatewayObject } from "@hudson/control/durable-objects";
import * as Effect from "effect/Effect";
import { makeSqliteDO } from "../../apps/control/test/durable-fixture.ts";
import { createAccount } from "./admin.ts";
import { hudson, startDaemon } from "./cli.ts";
import { type LocalControlPlane, startControlPlane } from "./control-plane.ts";

interface SlackPost {
	readonly channel: string;
	readonly text?: string;
	readonly blocks?: readonly { readonly text?: { readonly text: string } }[];
}

export async function slackGatewayEdge(stack: AsyncDisposableStack) {
	const posts: SlackPost[] = [];
	const shown = new Map<string, string>();
	const refusal = { edits: 0, seen: 0 };
	const slack = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		async fetch(request) {
			const path = new URL(request.url).pathname;
			if (path === "/conversations.open")
				return Response.json({ ok: true, channel: { id: "D0OWNER" } });
			if (path === "/chat.postMessage") {
				const data = (await request.json()) as SlackPost;
				posts.push(data);
				const ts = `${posts.length}.000100`;
				shown.set(ts, JSON.stringify(data));
				return Response.json({ ok: true, ts, channel: data.channel });
			}
			if (path === "/chat.update") {
				const data = (await request.json()) as SlackPost & { readonly ts: string };
				if (refusal.edits > 0) {
					refusal.edits -= 1;
					refusal.seen += 1;
					return Response.json({ ok: false, error: "internal_error" }, { status: 503 });
				}
				shown.set(data.ts, JSON.stringify(data));
				return Response.json({ ok: true, ts: data.ts, channel: data.channel });
			}
			return Response.json({ ok: true });
		},
	});
	stack.defer(() => slack.stop(true));
	let cp: LocalControlPlane | undefined;
	const gateways = new Map<string, ChannelGatewayObject>();
	const alarms = new Map<string, () => Promise<number | null>>();
	const gatewayFor = (name: string) => {
		const existing = gateways.get(name);
		if (existing) return existing;
		if (!cp) throw new Error("The control plane is not started");
		const { cfState } = makeSqliteDO(`gw:${name}`);
		alarms.set(name, async () => {
			const due = await cfState.storage.getAlarm();
			await cfState.storage.deleteAlarm();
			return due;
		});
		const created = new ChannelGatewayObject(cfState, {
			HUB_MASTER_KEY: cp.env.HUB_MASTER_KEY,
			HOOK_URL_KEY: cp.env.HOOK_URL_KEY,
			TICKET_KEY: cp.env.TICKET_KEY,
			DEPLOYMENT_ORIGIN: cp.env.DEPLOYMENT_ORIGIN,
			...(cp.env.BLOBS ? { BLOBS: cp.env.BLOBS } : {}),
			...(cp.env.HUB ? { HUB: cp.env.HUB } : {}),
			CHANNEL_ADAPTER_FACTORY: (binding) =>
				Effect.succeed(makeSlackAdapter(binding, { apiBaseUrl: slack.url.origin })),
		} as ConstructorParameters<typeof ChannelGatewayObject>[1]);
		gateways.set(name, created);
		return created;
	};
	const namespace = {
		getByName: (name: string) => ({ fetch: (request: Request) => gatewayFor(name).fetch(request) }),
		jurisdiction: () => namespace,
	};
	cp = await startControlPlane(stack, { GATEWAY: namespace });
	return {
		cp,
		posts,
		shown,
		refusal,
		gatewayFor,
		takeAlarm: (name: string) => alarms.get(name)?.(),
	};
}

export async function enrolledDaemon(
	stack: AsyncDisposableStack,
	cp: LocalControlPlane,
	extraEnv?: Readonly<Record<string, string>>,
	initArgs: readonly string[] = ["--timezone", "UTC"],
) {
	const owner = await createAccount(cp.origin);
	const home = await mkdtemp(join(tmpdir(), "hh-edge-bind-"));
	const invite = await owner.inviteHost();
	const [joined] = await Promise.all([
		hudson(home, ["join", invite.link, "--assume-yes", "--json"]),
		invite.welcome(),
	]);
	expect(joined.code, joined.stderr).toBe(0);
	const daemon = await startDaemon(stack, home, extraEnv);
	const init = await hudson(home, ["init", "--no-login", "--name", "Owner", ...initArgs, "--json"]);
	expect(init.code, init.stderr).toBe(0);
	const { chiefThreadId, accountId } = JSON.parse(init.stdout) as {
		chiefThreadId: string;
		accountId: string;
	};
	return {
		owner,
		home,
		daemon,
		chiefThreadId,
		accountId,
		call: openOwnerSocket(daemon.discovery),
	};
}

export async function bindSlackOwner(
	owner: Awaited<ReturnType<typeof createAccount>>,
	bindingId: string,
	signingSecret: string,
) {
	const bound = await owner.call("POST", `/v1/accounts/${owner.account}/channels/bindings`, {
		bindingId,
		platform: "slack",
		runtime: "gateway",
		credentials: { signingSecret, botToken: "xoxb-offline-fixture", botUserId: "UBOT" },
	});
	expect(bound.status, await bound.clone().text()).toBe(201);
	const linked = await owner.call(
		"POST",
		`/v1/accounts/${owner.account}/channels/bindings/${bindingId}/identities`,
		{ platformUserId: "UOWNER", principalKind: "owner", principalId: owner.admin.principalId },
	);
	expect(linked.status, await linked.clone().text()).toBe(201);
}

export async function slackDirectMessage(
	origin: string,
	bindingId: string,
	signingSecret: string,
	text: string,
) {
	const ts = `${Math.floor(Date.now() / 1000)}.${String(Math.floor(Math.random() * 1e6)).padStart(6, "0")}`;
	const body = JSON.stringify({
		type: "event_callback",
		event_id: `Ev${crypto.randomUUID().replaceAll("-", "")}`,
		event: { type: "message", channel_type: "im", channel: "D0OWNER", user: "UOWNER", text, ts },
	});
	const time = String(Math.floor(Date.now() / 1000));
	const mac = createHmac("sha256", signingSecret).update(`v0:${time}:${body}`).digest("hex");
	return fetch(`${origin}/ch/${bindingId}`, {
		method: "POST",
		headers: {
			"content-type": "application/json",
			"x-slack-signature": `v0=${mac}`,
			"x-slack-request-timestamp": time,
		},
		body,
	});
}
