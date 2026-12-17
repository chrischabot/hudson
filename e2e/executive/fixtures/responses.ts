import type { startHost } from "../driver/host.ts";
import { recordToolResults, startToolObservation } from "../driver/tool-coverage.ts";
import { recordTrace } from "../driver/trace.ts";

// external(OpenAI Responses API): text.format json_object needs the word "json" somewhere in input, and every function_call_output or custom_tool_call_output in input must follow a function_call or custom_tool_call with the same call_id, or the request fails with HTTP 400.
const unpairedOutput = (request: Record<string, unknown>) => {
	const input = Array.isArray(request.input) ? (request.input as Record<string, unknown>[]) : [];
	const calls = new Set<unknown>();
	for (const item of input) {
		if (item.type === "function_call" || item.type === "custom_tool_call") calls.add(item.call_id);
		if (
			(item.type === "function_call_output" || item.type === "custom_tool_call_output") &&
			!calls.has(item.call_id)
		)
			return String(item.call_id);
	}
	return undefined;
};

type ScriptedReply =
	| string
	| Response
	| readonly { name: string; args: Record<string, unknown>; id: string }[];
export function startResponses(
	choose?: (request: Record<string, unknown>) => ScriptedReply | Promise<ScriptedReply>,
	families: readonly string[] = ["gpt-5.2-codex", "gpt-5-mini", "gpt-5.2-pro"],
	cachedTokens: () => number = () => 0,
) {
	const requests: string[] = [];
	let dispatch: { goal: string; thread: string; host: string; key: string } | undefined;
	const managerTurn = (
		request: Record<string, unknown>,
		plan: NonNullable<typeof dispatch>,
	): ScriptedReply | undefined => {
		const prompt = String(request.instructions);
		if (prompt.includes("Classify each supplied source"))
			return JSON.stringify({
				findings: [{ index: 0, status: "relevant", topic: "schedule", reference: null }],
			});
		if (!prompt.includes("You manage this project")) return;
		if (!JSON.stringify(request.input).includes(plan.goal)) return "Acknowledged.";
		const input = request.input as { call_id?: string; output?: string }[];
		const hit = input.findLast((i) => i.output && i.call_id === `read-${plan.key}`);
		if (!hit?.output)
			return [
				{
					name: "history_search",
					id: `read-${plan.key}`,
					args: { threadId: plan.thread, query: plan.goal },
				},
			];
		const submitted = JSON.parse(hit.output).find(
			(value: { owner_submission_ref?: unknown }) => value.owner_submission_ref,
		);
		if (!submitted) throw new Error("Missing placed owner dispatch.");
		if (!input.some((i) => i.output && i.call_id === `dispatch-${plan.key}`))
			return [
				{
					name: "mission_dispatch",
					id: `dispatch-${plan.key}`,
					args: {
						owner_submission_ref: submitted.owner_submission_ref,
						terms: { brief: plan.goal, targetHostId: plan.host, audience: ["owner", "manager"] },
					},
				},
			];
		return `Dispatched: ${plan.goal}`;
	};
	const endpoint = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		async fetch(req) {
			if (req.headers.get("authorization") !== "Bearer local-executive-fixture")
				return new Response(null, { status: 403 });
			if (req.method === "GET" && new URL(req.url).pathname.endsWith("/models"))
				return Response.json({
					models: families.map((slug) => ({ slug, display_name: slug, visibility: "list" })),
				});
			const id = `resp_${requests.length + 1}`;
			const bytes = new Uint8Array(await req.arrayBuffer());
			recordTrace("responses.request", {
				request: req.headers.get("x-client-request-id"),
				digest: new Bun.CryptoHasher("sha256").update(bytes).digest("hex"),
				body: Buffer.from(bytes).toString("base64"),
			});
			requests.push(new TextDecoder().decode(bytes));
			const raw = requests.at(-1);
			const parsedBody = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
			if (
				(parsedBody.text as { format?: { type?: string } } | undefined)?.format?.type ===
					"json_object" &&
				!/json/iu.test(JSON.stringify(parsedBody.input))
			)
				return Response.json(
					{
						error: {
							message:
								"Response input messages must contain the word 'json' in some form to use 'text.format' of type 'json_object'.",
							type: "invalid_request_error",
							param: "input",
							code: null,
						},
					},
					{ status: 400 },
				);
			const unpaired = raw ? unpairedOutput(parsedBody) : undefined;
			if (unpaired !== undefined)
				return Response.json(
					{
						error: {
							message: `No tool call found for function call output with call_id ${unpaired}.`,
							type: "invalid_request_error",
							param: "input",
							code: null,
						},
					},
					{ status: 400 },
				);
			if (!String(parsedBody.instructions).startsWith("<hudson_compaction "))
				recordToolResults(req.url, parsedBody.input);
			const selected =
				(dispatch && raw ? managerTurn(JSON.parse(raw), dispatch) : undefined) ??
				(choose && raw ? await choose(JSON.parse(raw)) : "Verified supervised answer.");
			if (selected instanceof Response) return selected;
			const response = { id, model: parsedBody.model ?? "gpt-5.2-codex" };
			const events: Array<Record<string, unknown>> = [{ type: "response.created", response }];
			const output = [];
			if (typeof selected === "string") {
				for (let offset = 0; offset < selected.length; offset += 4096)
					events.push({
						type: "response.output_text.delta",
						output_index: 0,
						delta: selected.slice(offset, offset + 4096),
					});
				output.push({ type: "message", content: [{ type: "output_text", text: selected }] });
			} else {
				for (const [index, call] of selected.entries()) {
					const item = {
						type: "function_call",
						id: `item_${call.id}`,
						call_id: call.id,
						name: call.name,
						arguments: JSON.stringify(call.args),
					};
					events.push(
						{
							type: "response.output_item.added",
							output_index: index,
							item: { ...item, arguments: "" },
						},
						{
							type: "response.function_call_arguments.done",
							output_index: index,
							item_id: item.id,
							arguments: item.arguments,
						},
						{ type: "response.output_item.done", output_index: index, item },
					);
					output.push(item);
				}
			}
			events.push({
				type: "response.completed",
				response: {
					...response,
					output,
					usage: {
						input_tokens: 100,
						output_tokens: 8,
						total_tokens: 108,
						input_tokens_details: { cached_tokens: cachedTokens() },
					},
				},
			});
			return new Response(
				events.map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join(""),
				{ headers: { "Content-Type": "text/event-stream" } },
			);
		},
	});
	const dispatchFromRoom = async (
		stack: AsyncDisposableStack,
		home: Awaited<ReturnType<typeof startHost>>,
		goal: string,
		targetHost = home.hostId,
	) => {
		const { chromeRoom, visibleReceipt } = await import("../driver/front-room.ts");
		const { installFront } = await import("../driver/mission.ts");
		const thread = await installFront(home);
		const room = await chromeRoom(stack, home, thread);
		dispatch = { thread, goal, host: targetHost, key: crypto.randomUUID() };
		await room.send(`/dispatch ${targetHost === home.hostId ? "" : `@${targetHost} `}${goal}`);
		await room.page.getByText(`Dispatched: ${goal}`, { exact: true }).first().waitFor();
		const inspect = room.page.waitForResponse(
			(r) =>
				r.ok() &&
				r.url().endsWith("/room/inspect") &&
				r.request().postDataJSON()?.kind === "backstage",
		);
		await room.page.getByRole("button", { name: /specialists? active/ }).click();
		const result = await (await inspect).json();
		const row = result.missions.find((m: { brief: string }) => m.brief === goal);
		if (!row) throw new Error("Dispatch is missing from the PM roster.");
		await visibleReceipt(room.page, room.page.getByRole("heading", { name: goal, exact: true }));
		await room.page.getByRole("button", { name: "Close drawer" }).click();
		return {
			id: String(row.id),
			thread: String(row.thread),
			room,
			async change(name: "mission_steer" | "mission_cancel", terms: Record<string, unknown>) {
				const content = `/${name} ${JSON.stringify({ missionId: row.id, ...terms })}`;
				const response = room.page.waitForResponse(
					(r) =>
						r.url().endsWith("/room/submit") &&
						r.request().postDataJSON()?.content?.[0]?.text === content,
				);
				await room.send(content);
				const answer = await (await response).json();
				if (answer.control !== name || !answer.submission)
					throw new Error(`Mission command refused: ${JSON.stringify(answer)}`);
				return answer.controlResult;
			},
		};
	};
	startToolObservation(endpoint.url.origin);
	return { requests, endpoint, dispatchFromRoom };
}
