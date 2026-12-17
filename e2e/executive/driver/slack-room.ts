import { createHmac } from "node:crypto";
import { makeSlackAdapter } from "@hudson/channels";
import { ChannelGatewayObject } from "@hudson/control/durable-objects";
import { type ControlWorkerEnv, controlWorker } from "@hudson/control/worker";
import type { P256PublicJwk } from "@hudson/protocol/crypto";
import { jwkThumbprint } from "@hudson/protocol/trust";
import * as Effect from "effect/Effect";
import { makeSqliteDO } from "../../../apps/control/test/durable-fixture.ts";
import { type startHost, until } from "./host.ts";
import { recordTrace } from "./trace.ts";

export async function slackRoomEdge(stack: AsyncDisposableStack) {
	const binding = "bnd_slack_room",
		account = `acct_${"c".repeat(26)}`,
		owner = "U1001",
		secret = crypto.randomUUID();
	type Post = {
		channel: string;
		ts: string;
		blocks: { text?: { text: string }; elements?: { value?: string; action_id: string }[] }[];
	};
	const posts: Post[] = [],
		acks: string[] = [],
		errors: string[] = [];
	let env: ControlWorkerEnv | undefined;
	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		async fetch(request) {
			const path = new URL(request.url).pathname;
			if (path === "/conversations.open")
				return Response.json({ ok: true, channel: { id: "D1001" } });
			if (path === "/chat.postMessage") {
				const data = await request.json();
				const ts = `${String(posts.length + 1)}.000001`;
				posts.push({ ...data, ts });
				return Response.json({ ok: true, ts, channel: "D1001" });
			}
			if (path === "/chat.update") return Response.json({ ok: true });
			if (!env) return new Response(null, { status: 503 });
			if (path.includes("/events/offers")) return Response.json({ offers: [] });
			const body = path.endsWith("/ack") ? await request.clone().json() : undefined;
			const res = await controlWorker.fetch(request, env);
			if (body && res.ok && body.submissionId && !acks.includes(body.submissionId))
				acks.push(body.submissionId);
			if (path.endsWith("/decisions") || path === `/ch/${binding}`)
				recordTrace("control.route", { path, status: res.status });
			if (!res.ok && errors.length < 24)
				errors.push(`${path} ${res.status} ${(await res.clone().text()).slice(0, 120)}`);
			return res;
		},
	});
	stack.defer(() => server.stop(true));
	return {
		config: { binding, account, origin: server.url.origin },
		acks,
		async attach(host: Awaited<ReturnType<typeof startHost>>) {
			const identity = await host.call("host.identity");
			const thumbprint = jwkThumbprint(identity.signingPublicJwk as P256PublicJwk);
			const hub = {
				getByName: () => ({
					fetch: async (request: Request) => {
						const url = new URL(request.url);
						if (url.pathname === "/_internal/placements/verify") {
							const id = url.searchParams.get("thread");
							if (!id) return Response.json({ verified: false });
							const thread = (await host.call("thread.get", { threadId: id })).thread as {
								host_id: string;
								placement_epoch: number;
								project_id: string | null;
								placement_state: string;
							};
							return Response.json({
								verified:
									thread.host_id === url.searchParams.get("host") &&
									thread.placement_epoch === Number(url.searchParams.get("epoch")) &&
									thread.placement_state === "here" &&
									url.searchParams.get("target") ===
										(thread.project_id ? `project:${thread.project_id}` : "account"),
								placement: { threadId: id, epoch: thread.placement_epoch },
							});
						}
						if (url.pathname === `/_internal/hosts/${host.hostId}`)
							return Response.json({
								ok: true,
								hostId: host.hostId,
								kx: identity.kxPublicJwk,
								epoch: 1,
							});
						if (
							(url.pathname === "/v1/token" || url.pathname === "/_internal/authority/check") &&
							request.headers.get("x-hudson-account") === account &&
							request.headers.get("x-hudson-principal") === identity.principalId &&
							request.headers.get("x-hudson-dpop-thumbprint") === thumbprint
						)
							return Response.json({
								ok: true,
								principalId: identity.principalId,
								account,
								principal: identity.principalId,
								thumbprint,
								hostId: host.hostId,
								kind: "host",
								role: "host",
								mseq: 1,
								epoch: 1,
								scope: "cp:channels cp:events",
							});
						return new Response(null, { status: 403 });
					},
				}),
			};
			const actor = new ChannelGatewayObject(makeSqliteDO(binding).cfState, {
				HOOK_URL_KEY: crypto.randomUUID(),
				HUB_MASTER_KEY: crypto.randomUUID(),
				TICKET_KEY: secret,
				DEPLOYMENT_ORIGIN: "https://hudson.test",
				HUB: hub,
				CHANNEL_ADAPTER_FACTORY: (b) =>
					Effect.succeed(makeSlackAdapter(b, { apiBaseUrl: server.url.origin })),
			});
			const keys = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, [
				"sign",
				"verify",
			]);
			env = {
				HUB: hub,
				GATEWAY: { getByName: () => actor },
				TOKEN_SIGNING_KEY: JSON.stringify(await crypto.subtle.exportKey("jwk", keys.privateKey)),
				TICKET_KEY: secret,
			};
			const setup = async (path: string, body: unknown) => {
				const res = await actor.fetch(
					new Request(`https://gateway.internal/_internal/${path}`, {
						method: "POST",
						headers: {
							"content-type": "application/json",
							"x-hudson-account": account,
							"x-hudson-caller-kind": "device",
							"x-hudson-caller-role": "admin",
						},
						body: JSON.stringify(body),
					}),
				);
				if (!res.ok) throw new Error(`Gateway setup ${path} ${res.status} ${await res.text()}`);
			};
			await setup("bindings", {
				bindingId: binding,
				accountId: account,
				platform: "slack",
				runtime: "gateway",
				hostId: host.hostId,
				credentials: { signingSecret: secret, botToken: "offline-fixture", botUserId: "UBOT" },
			});
			await setup("identities", {
				bindingId: binding,
				platformUserId: owner,
				principalId: "p_owner123456789012345",
				principalKind: "owner",
			});
			return {
				post: (question: string) =>
					until(async () =>
						posts.find((p) => p.blocks.some((b) => b.text?.text.includes(question))),
					).catch((e) => {
						throw new Error(`Missing Slack card. ${errors.join(" ")}`, { cause: e });
					}),
				choose: async (index: number, post: Post) => {
					const action = post.blocks.flatMap((b) => b.elements ?? []).filter((a) => a.value)[index];
					if (!action) throw new Error("No displayed Slack option");
					const payload = {
						type: "block_actions",
						user: { id: owner },
						channel: { id: "D1001" },
						message: { ts: post.ts },
						actions: [{ ...action, action_ts: `${Date.now() / 1000}` }],
					};
					const body = new URLSearchParams({ payload: JSON.stringify(payload) }).toString();
					const time = String(Math.floor(Date.now() / 1000));
					const mac = createHmac("sha256", secret).update(`v0:${time}:${body}`).digest("hex");
					const res = await fetch(new URL(`/ch/${binding}`, server.url), {
						method: "POST",
						headers: {
							"content-type": "application/x-www-form-urlencoded",
							"x-slack-signature": `v0=${mac}`,
							"x-slack-request-timestamp": time,
						},
						body,
					});
					if (!res.ok) throw new Error(`Slack callback ${res.status} ${await res.text()}`);
				},
			};
		},
	};
}
