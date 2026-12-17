import * as Effect from "effect/Effect";
import { HostCallError } from "../errors.ts";
import { ownerOnly, type SspDeps, type SspHandlers } from "./context.ts";
import { decodeSspParams } from "./settings.ts";

const hubRefusal: Readonly<Record<number, HostCallError["code"]>> = {
	400: "invalid",
	401: "not_authorised",
	403: "forbidden",
	404: "not_found",
	503: "unavailable",
};

const reply = (response: Response) =>
	Effect.tryPromise({
		try: () => response.json() as Promise<Record<string, unknown>>,
		catch: () =>
			new HostCallError({
				code: "unavailable",
				message: "The control plane sent a malformed reply.",
			}),
	}).pipe(
		Effect.flatMap((body) =>
			response.ok
				? Effect.succeed(body)
				: Effect.fail(
						new HostCallError({
							code: hubRefusal[response.status] ?? "unavailable",
							message: `The control plane refused the push request (HTTP ${response.status}${typeof body.message === "string" ? `: ${body.message.slice(0, 200)}` : ""}).`,
						}),
					),
		),
	);

export const makePushHandlers = (deps: SspDeps): SspHandlers => {
	const enrolled = Effect.suspend(() =>
		deps.edgeUplink && deps.options.edgeUplink
			? Effect.succeed({
					uplink: deps.edgeUplink,
					path: `/v1/accounts/${encodeURIComponent(deps.options.edgeUplink.accountId)}/push`,
				})
			: Effect.fail(
					new HostCallError({
						code: "unavailable",
						message:
							"This host is not enrolled with a control plane, which delivers push notifications.",
					}),
				),
	);
	return {
		"push.vapid": ({ params }) =>
			Effect.gen(function* () {
				yield* decodeSspParams("push.vapid", params);
				const { uplink, path } = yield* enrolled;
				const body = yield* reply(
					yield* uplink.authorizedFetch({ method: "GET", path: `${path}/vapid` }),
				);
				return { publicKey: body.publicKey };
			}),
		"push.subscribe": ownerOnly(({ params }) =>
			Effect.gen(function* () {
				const subscription = yield* decodeSspParams("push.subscribe", params);
				const { uplink, path } = yield* enrolled;
				yield* reply(
					yield* uplink.authorizedFetch({
						method: "POST",
						path,
						body: { keys: {}, ...subscription },
					}),
				);
				return { subId: subscription.subId };
			}),
		),
	};
};
