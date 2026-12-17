import { Database } from "bun:sqlite";
import { join } from "node:path";
import { modelPolicyContracts } from "@hudson/protocol/ssp/model-policy";
import * as Schema from "effect/Schema";
import { startHost, until } from "../executive/driver/host.ts";
import { startResponses } from "../executive/fixtures/responses.ts";
import { PROFILE } from "./morning.ts";

export const PRO_MODEL = "gpt-5.2-pro";
const FAMILIES = ["gpt-5.2-codex", "gpt-5-mini", "gpt-5.1-vision", PRO_MODEL];

type Reply = Awaited<ReturnType<NonNullable<Parameters<typeof startResponses>[0]>>>;
export interface Sent {
	readonly model: string;
	readonly service_tier?: string;
	readonly reasoning?: { readonly effort?: string };
	readonly text?: unknown;
	readonly input: unknown;
	readonly tools?: readonly { readonly name?: string }[];
}
interface Entry {
	readonly kind: string;
	readonly payload: {
		readonly text?: string;
		readonly modelId?: string;
		readonly run?: Readonly<Record<string, string>>;
	};
}

const answer = (text: string, model: string, tier?: string) => {
	const response = {
		id: `resp_${crypto.randomUUID()}`,
		model,
		...(tier ? { service_tier: tier } : {}),
		output: [{ type: "message", content: [{ type: "output_text", text }] }],
		usage: { input_tokens: 100, output_tokens: 8, total_tokens: 108 },
	};
	return new Response(
		[
			{ type: "response.created", response: { id: response.id, model } },
			{ type: "response.output_text.delta", output_index: 0, delta: text },
			{ type: "response.completed", response },
		]
			.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`)
			.join(""),
		{ headers: { "Content-Type": "text/event-stream" } },
	);
};

export async function startEngine(
	clean: AsyncDisposableStack,
	options: {
		readonly families?: readonly string[];
		readonly tier?: (asked: string | undefined) => string | undefined;
		readonly before?: () => Promise<void>;
		readonly script?: (request: Sent) => Reply | undefined | Promise<Reply | undefined>;
	} = {},
) {
	const { endpoint, requests } = startResponses(async (raw) => {
		const request = raw as unknown as Sent;
		await options.before?.();
		const scripted = await options.script?.(request);
		if (scripted !== undefined) return scripted;
		return answer(
			"All set.",
			request.model,
			options.tier
				? options.tier(request.service_tier)
				: request.service_tier === "fast"
					? "priority"
					: "default",
		);
	}, options.families ?? FAMILIES);
	clean.defer(() => endpoint.stop(true));
	const host = await startHost(endpoint.url.origin);
	clean.defer(() => host.stop());
	await host.call("inference.profile.update", {
		profileId: PROFILE,
		label: "robin@example.com",
		defaultProfile: true,
	});
	const sent = () => requests.map((raw) => JSON.parse(raw) as Sent);
	const entries = async (thread: string) =>
		(
			(await host.call("thread.entries", {
				thread,
				conversation: "active",
				limit: 100,
				bodies: "full",
			})) as { entries: readonly Entry[] }
		).entries;
	const chat = async (title?: string) => {
		const threadId = `thr_${crypto
			.randomUUID()
			.replaceAll("-", "")
			.slice(0, 25)
			.toUpperCase()
			.replace(/[ILOU]/gu, "0")
			.padStart(26, "0")}`;
		await host.call("thread.create", {
			threadId,
			inferenceProfileId: PROFILE,
			...(title ? { title } : {}),
		});
		const say = async (text: string, data?: Readonly<Record<string, unknown>>) => {
			const before = (await entries(threadId).catch(() => [])).filter(
				(entry) => entry.kind === "assistant",
			).length;
			await host.call("thread.submit", { thread: threadId, text, ...(data ? { data } : {}) });
			return until(async () => {
				const replies = (await entries(threadId).catch(() => [])).filter(
					(entry) => entry.kind === "assistant",
				);
				return replies.length > before ? replies.at(-1)?.payload : undefined;
			}, 30_000);
		};
		return { threadId, say };
	};
	const qualifyFast = (model = PRO_MODEL) => {
		using db = new Database(join(host.home, "host.sqlite"));
		db.run("PRAGMA busy_timeout = 5000");
		db.run(
			"INSERT INTO inference_capability_obs(route,profile_id,model,capability,source,state,param,observed_at_ms,expires_at_ms) VALUES('siwc',?,?,'serviceTier','probe','yes',NULL,?,?)",
			[PROFILE, model, Date.now(), Date.now() + 3_600_000],
		);
	};
	const view = Schema.decodeUnknownSync(modelPolicyContracts["inference.policy.get"].result);
	const policy = async () => view(await host.call("inference.policy.get", {}));
	const change = async (patch: Readonly<Record<string, unknown>>) =>
		view(
			await host.call("inference.policy.set", { revision: (await policy()).revision, ...patch }),
		);
	return { host, sent, entries, chat, qualifyFast, policy, change };
}
