import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { startHost, until } from "../executive/driver/host.ts";
import { startResponses } from "../executive/fixtures/responses.ts";

type Host = Awaited<ReturnType<typeof startHost>>;
type Step = { name: string; args: Record<string, unknown> };
type Driver = (outputs: readonly string[]) => Step | undefined | Promise<Step | undefined>;

export const callTool = (name: string, args: Record<string, unknown> = {}): Step => ({
	name: "call_tool",
	args: { name, arguments: args },
});

export const toolSearch = (query: string, limit = 8): Step => ({
	name: "tool_search",
	args: { query, limit },
});

export const toolSession = async (
	steps: readonly Step[] | Driver,
	options: {
		text?: string;
		prior?: string;
		checkpoint?: string;
		localWeb?: boolean;
		runner?: string;
		kind?: "direct" | "errand" | "helper";
		role?: string;
		setup?: (host: Host) => Promise<void>;
		prepare?: (workspace: string, host: Host, threadId: string) => Promise<void>;
		during?: (host: Host, threadId: string, outputs: readonly string[]) => Promise<void>;
		inspect?: (workspace: string, host: Host, threadId: string) => Promise<void>;
	} = {},
) => {
	const resident: { name: string; type: string; parameters?: unknown }[] = [];
	const outputs: string[] = [];
	const timings: number[] = [];
	let checkpoints = 0;
	let resumed = false;
	let started = 0;
	let preparing = options.prior !== undefined;
	const completed = Promise.withResolvers<void>();
	let failure: Error | undefined;
	let waitingOn = "the first model request";
	let timer: ReturnType<typeof setTimeout> | undefined;
	const advance = () => {
		clearTimeout(timer);
		timer = setTimeout(() => {
			failure = new Error(`No response for ${waitingOn} after ${outputs.length} tool results`);
			completed.resolve();
		}, 40000);
	};
	const { endpoint } = startResponses(
		async (request) => {
			if (
				options.checkpoint &&
				(String(request.instructions).startsWith("<hudson_compaction ") ||
					(Array.isArray(request.input) &&
						request.input.some(
							(item) =>
								typeof item === "object" &&
								item !== null &&
								(item as { role?: unknown }).role === "user" &&
								JSON.stringify(item).includes("<hudson_compaction "),
						)))
			) {
				checkpoints++;
				return options.checkpoint;
			}
			if (
				options.checkpoint &&
				checkpoints > 0 &&
				JSON.stringify(request.input).includes(options.checkpoint)
			)
				resumed = true;
			if (
				(!Array.isArray(request.tools) || !request.tools.length) &&
				JSON.stringify(request).includes("Give this conversation a title")
			)
				return JSON.stringify({ title: "Tools" });
			if (preparing) return "Recorded the reference.";
			if (!resident.length && Array.isArray(request.tools))
				for (const tool of request.tools)
					resident.push({
						name: tool.name ?? tool.type,
						type: tool.type,
						parameters: tool.parameters,
					});
			const now = performance.now();
			try {
				if (started > 0) {
					const items = request.input as { call_id?: string; output?: unknown }[];
					const item = items.findLast(
						(i) => i.call_id === `step_${outputs.length}` && i.output !== undefined,
					);
					if (!item) throw new Error(`No result delivered for step ${outputs.length}`);
					outputs.push(typeof item.output === "string" ? item.output : JSON.stringify(item.output));
					timings.push(now - started);
				}
				const next = typeof steps === "function" ? await steps(outputs) : steps[outputs.length];
				if (next && outputs.length < 31) {
					waitingOn = String(next.args.name ?? next.name);
					if (timer) advance();
					started = performance.now();
					return [{ ...next, id: `step_${outputs.length}` }];
				}
				if (next)
					throw new Error("A 32-turn session needs a final response after at most 31 tool calls");
				completed.resolve();
			} catch (error) {
				failure = error instanceof Error ? error : new Error(String(error));
				completed.resolve();
			}
			return "Finished tool session.";
		},
		["gpt-5.2-pro", "gpt-5.2-codex", "gpt-5-mini"],
	);
	const host = await startHost(endpoint.url.origin, "unqualified", undefined, false, {
		...(options.localWeb ? { localWeb: true } : {}),
		...(options.runner ? { runner: options.runner } : {}),
	});
	try {
		await options.setup?.(host);
		const threadId = String(
			(
				await host.call("thread.create", {
					kind: options.kind ?? "direct",
					...(options.role ? { role: options.role } : {}),
					title: "Tools",
					inferenceProfileId: "prof_aaaaaaaaaaaaaaaaaaaaaaaaaa",
				})
			).threadId,
		);
		const workspace = join(host.home, "threads", threadId, "workspace");
		await mkdir(workspace, { recursive: true });
		await options.prepare?.(workspace, host, threadId);
		const waitForRun = (count: number) =>
			until(async () => {
				const { entries } = await host.call("thread.entries", {
					thread: threadId,
					conversation: "active",
					bodies: "full",
					limit: 200,
				});
				if (
					!Array.isArray(entries) ||
					entries.filter((entry) => entry.payload?.kind === "run_end").length < count
				)
					return;
				return true;
			}, 12_000);
		if (options.prior !== undefined) {
			await host.call("thread.submit", { threadId, text: options.prior });
			await waitForRun(1);
			preparing = false;
		}
		await host.call("thread.submit", {
			threadId,
			text: options.text ?? "Complete this tool session.",
		});
		await options.during?.(host, threadId, outputs);
		advance();
		try {
			await completed.promise;
		} finally {
			clearTimeout(timer);
		}
		if (failure) {
			const events = await host
				.call("thread.entries", {
					thread: threadId,
					conversation: "active",
					bodies: "full",
					limit: 200,
				})
				.catch(() => undefined);
			const kinds = (Array.isArray(events?.entries) ? events.entries : [])
				.slice(-8)
				.map(
					(entry: {
						payload?: { kind?: string; toolName?: string; reason?: string; state?: string };
					}) =>
						[
							entry.payload?.kind,
							entry.payload?.toolName,
							entry.payload?.state,
							entry.payload?.reason,
						]
							.filter(Boolean)
							.join("/"),
				);
			throw new Error(
				`${failure.message}. Last events ${JSON.stringify(kinds)}. Round trips in ms ${timings.map(Math.round).join(", ")}`,
				{ cause: failure },
			);
		}
		await waitForRun(options.prior === undefined ? 1 : 2);
		await options.inspect?.(workspace, host, threadId);
		return { outputs, timings, resident, checkpoints, resumed };
	} finally {
		clearTimeout(timer);
		await host.stop();
		endpoint.stop(true);
	}
};
