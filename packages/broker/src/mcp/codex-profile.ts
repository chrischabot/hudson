import { spawn } from "node:child_process";
import { homedir } from "node:os";
import { createInterface } from "node:readline";
import type { BpMcpServerEntry } from "@hudson/protocol/bp";
import * as Effect from "effect/Effect";
import { BrokerFault, brokerFault, brokerPreEffectFault } from "../errors.ts";
import { profileQuestions } from "./profile-questions.ts";
import { mapCallToolResponse, resourceContent } from "./results.ts";
import type { McpServerTransportPort, McpToolDefinition } from "./types.ts";

type Row = Record<string, unknown>;
type Registration = {
	readonly authState: "none" | "signed_in" | "signed_out";
	readonly tools: readonly McpToolDefinition[];
	readonly resources: readonly { uri: string; name: string; mimeType?: string }[];
	readonly environmentId?: string;
	readonly problem?: BrokerFault;
};

const row = (value: unknown): value is Row =>
	typeof value === "object" && value !== null && !Array.isArray(value);
const invalid = () =>
	brokerFault("invalid", undefined, { message: "Codex returned an invalid MCP response." });
const disconnected = () =>
	brokerFault("unavailable", undefined, { message: "The local Codex MCP connection closed." });
const fault = (error: unknown) => (error instanceof BrokerFault ? error : disconnected());

function registration(data: Row): Registration {
	if (!row(data.tools) || !Array.isArray(data.resources)) throw invalid();
	const tools = Object.values(data.tools).map((value): McpToolDefinition => {
		if (!row(value) || typeof value.name !== "string" || !row(value.inputSchema)) throw invalid();
		return {
			name: value.name,
			...(typeof value.title === "string" ? { title: value.title } : {}),
			...(typeof value.description === "string" ? { description: value.description } : {}),
			inputSchema: value.inputSchema,
			readOnly: row(value.annotations) && value.annotations.readOnlyHint === true,
			...(row(value._meta) ? { _meta: value._meta } : {}),
		};
	});
	const resources = data.resources.map((value) => {
		if (!row(value) || typeof value.uri !== "string" || typeof value.name !== "string")
			throw invalid();
		return {
			uri: value.uri,
			name: value.name,
			...(typeof value.mimeType === "string" ? { mimeType: value.mimeType } : {}),
		};
	});
	const problem =
		data.runtimeStatus === "authenticationRequired"
			? brokerPreEffectFault(
					"not_authenticated",
					{},
					`Sign in to ${data.name} in the main Codex profile.`,
				)
			: data.toolsError || ["failed", "disabled", "cancelled"].includes(String(data.runtimeStatus))
				? brokerPreEffectFault("unavailable", {}, `Codex could not connect to ${data.name}.`)
				: undefined;
	return {
		authState:
			data.authStatus === "oAuth" || data.authStatus === "bearerToken"
				? "signed_in"
				: data.authStatus === "notLoggedIn"
					? "signed_out"
					: "none",
		tools,
		resources,
		...(typeof data.environmentId === "string" ? { environmentId: data.environmentId } : {}),
		...(problem ? { problem } : {}),
	};
}

function startProfile(command: string, env: Record<string, string>, startupMs: number) {
	const home = env.HOME ?? homedir();
	const child = spawn(command, ["app-server", "--stdio"], {
		cwd: home,
		env: { ...env, HOME: home },
		stdio: ["pipe", "pipe", "ignore"],
	});
	const statuses = new Map<string, string>();
	const startupListeners = new Set<() => void>();
	const listings = new Map<string, { readonly data: Promise<Registration>; expiresAt: number }>();
	const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
	const pending = new Map<number, (response: Row | BrokerFault) => void>();
	let nextId = 0;
	let stopped = false;
	const close = () => {
		if (stopped) return;
		stopped = true;
		for (const check of startupListeners) check();
		for (const finish of pending.values()) finish(disconnected());
		lines.close();
		child.stdin.end();
		if (child.exitCode === null && child.signalCode === null)
			setTimeout(() => {
				if (child.exitCode === null && child.signalCode === null) child.kill("SIGTERM");
			}, 1_000).unref();
	};
	child.once("error", close);
	child.once("exit", close);
	child.stdin.once("error", close);
	child.stdout.once("error", close);
	lines.once("close", close);
	const send = (message: Row) => child.stdin.write(`${JSON.stringify(message)}\n`);
	let profileThread: string | undefined;
	const questions = profileQuestions((message) => {
		if (!stopped) send(message);
	});
	lines.on("line", (line) => {
		if (stopped) return;
		try {
			const response: unknown = JSON.parse(line);
			if (!row(response)) return close();
			if ("method" in response) {
				if (response.method === "mcpServer/startupStatus/updated") {
					const info = response.params;
					if (row(info) && typeof info.name === "string") {
						if (typeof info.status === "string") statuses.set(info.name, info.status);
						listings.delete(info.name);
						for (const check of startupListeners) check();
					}
				} else if (response.method === "mcpServer/oauthLogin/completed") listings.clear();
				if (response.id !== undefined) {
					if (response.method === "mcpServer/elicitation/request") {
						if (!questions.receive(response.id, response.params, profileThread))
							send({ id: response.id, result: { action: "decline", content: null, _meta: null } });
					} else
						send({
							id: response.id,
							error: { code: -32601, message: "Unsupported client request" },
						});
				}
				return;
			}
			if (typeof response.id === "number") pending.get(response.id)?.(response);
		} catch {
			close();
		}
	});

	function request(method: string, params: Row, ms: number, signal?: AbortSignal) {
		return new Promise<Row>((resolve, reject) => {
			if (stopped || signal?.aborted) return reject(disconnected());
			const id = ++nextId;
			const abort = () =>
				finish(brokerFault("timeout", {}, { message: `Codex ${method} timed out.` }));
			const timer = setTimeout(abort, ms);
			const finish = (response: Row | BrokerFault) => {
				if (!pending.delete(id)) return;
				clearTimeout(timer);
				signal?.removeEventListener("abort", abort);
				if (response instanceof BrokerFault) reject(response);
				else if (row(response.error))
					reject(
						brokerFault(
							"unavailable",
							{},
							{
								message: `Codex declined ${method} (${typeof response.error.code === "number" ? response.error.code : "unknown"}).`,
							},
						),
					);
				else if (!row(response.result)) reject(invalid());
				else resolve(response.result);
			};
			pending.set(id, finish);
			signal?.addEventListener("abort", abort, { once: true });
			try {
				send({ id, method, params });
			} catch {
				finish(disconnected());
			}
		});
	}

	const session = (async () => {
		await request(
			"initialize",
			{
				clientInfo: { name: "hudson", title: "Hudson", version: "1.0.0" },
				capabilities: { experimentalApi: true },
			},
			startupMs,
		);
		send({ method: "initialized", params: {} });
		const { thread } = await request("thread/start", { ephemeral: true, cwd: home }, startupMs);
		if (!row(thread) || thread.ephemeral !== true || typeof thread.id !== "string") throw invalid();
		profileThread = thread.id;
		return thread.id;
	})();
	void session.catch(close);
	const readCatalogue = async (
		serverName: string,
		detail: "full" | "toolsAndAuthOnly",
		timeout: number,
		signal?: AbortSignal,
	) => {
		const threadId = await session;
		let found: Registration | undefined;
		const seen = new Set<string>();
		let cursor: string | null = null;
		do {
			const page = await request(
				"mcpServerStatus/list",
				{ threadId, serverName, limit: 64, detail, cursor },
				timeout,
				signal,
			);
			if (!Array.isArray(page.data)) throw invalid();
			for (const server of page.data) {
				if (!row(server) || typeof server.name !== "string") throw invalid();
				if (server.name !== serverName) continue;
				if (found) throw invalid();
				found = registration(server);
			}
			if (
				page.nextCursor != null &&
				(typeof page.nextCursor !== "string" || page.nextCursor === "" || seen.has(page.nextCursor))
			)
				throw invalid();
			cursor = page.nextCursor ?? null;
			if (cursor !== null) seen.add(cursor);
		} while (cursor !== null);
		return found;
	};
	const awaitRegistration = (server: string, deadline: number, signal?: AbortSignal) =>
		new Promise<boolean>((resolve) => {
			const announcementDeadline = Math.min(deadline, performance.now() + 2000);
			let timer: ReturnType<typeof setTimeout> | undefined;
			function check() {
				clearTimeout(timer);
				const status = statuses.get(server);
				const remaining =
					(status === "starting" ? deadline : announcementDeadline) - performance.now();
				if (
					!stopped &&
					!signal?.aborted &&
					(status === undefined || status === "starting") &&
					remaining > 0
				) {
					timer = setTimeout(check, remaining);
					return;
				}
				signal?.removeEventListener("abort", check);
				startupListeners.delete(check);
				resolve(!stopped && !signal?.aborted && status === "ready");
			}
			startupListeners.add(check);
			signal?.addEventListener("abort", check, { once: true });
			check();
		});
	const discover = async (
		server: string,
		detail: "full" | "toolsAndAuthOnly",
		timeout: number,
		signal?: AbortSignal,
	) => {
		await session;
		const deadline = performance.now() + timeout;
		let data = await readCatalogue(server, detail, timeout, signal);
		if (!data && (await awaitRegistration(server, deadline, signal))) {
			data = await readCatalogue(server, detail, Math.max(1, deadline - performance.now()), signal);
		}
		if (stopped || signal?.aborted) throw disconnected();
		if (!data)
			throw brokerPreEffectFault(
				"not_found",
				{ server },
				`No MCP server named ${server} in the main Codex profile.`,
			);
		if (data.problem) throw data.problem;
		return data;
	};
	const lookup = (server: string, timeout: number) => {
		if (stopped) throw disconnected();
		const cached = listings.get(server);
		if (cached && performance.now() < cached.expiresAt) return cached.data;
		const entry = { data: discover(server, "toolsAndAuthOnly", timeout), expiresAt: Infinity };
		listings.set(server, entry);
		entry.data.then(
			() => {
				entry.expiresAt = performance.now() + 10_000;
			},
			() => {
				if (listings.get(server) === entry) listings.delete(server);
			},
		);
		return entry.data;
	};
	const resources = async (server: string, timeout: number, signal: AbortSignal) => {
		const data = await discover(server, "full", timeout, signal);
		return { resources: data.resources };
	};
	const invoke = async (
		method: string,
		server: string,
		params: Row,
		ms: number,
		signal: AbortSignal,
	) => {
		const threadId = await session;
		const { environmentId } = await (listings.get(server)?.data ?? lookup(server, ms));
		return request(method, { threadId, server, environmentId, ...params }, ms, signal);
	};
	return { lookup, resources, invoke, questions, close, stopped: () => stopped };
}

export const makeProfileConnections = (env: Record<string, string>, connectMs: number) =>
	Effect.gen(function* () {
		const profiles = new Map<string, { client: ReturnType<typeof startProfile>; users: number }>();
		yield* Effect.addFinalizer(() =>
			Effect.sync(() => {
				for (const { client } of profiles.values()) client.close();
				profiles.clear();
			}),
		);
		return (
			name: string,
			sourceId: string,
			config: Extract<BpMcpServerEntry["transport"], { type: "codex" }>,
			timeouts: BpMcpServerEntry["timeouts"],
		): McpServerTransportPort => {
			const { command, server } = config;
			const ms = Math.min(timeouts?.callMs ?? 60_000, timeouts?.maxCallMs ?? 3_600_000);
			let profile = profiles.get(command);
			if (!profile || profile.client.stopped()) {
				profile = {
					client: startProfile(command, env, connectMs),
					users: 0,
				};
				profiles.set(command, profile);
			}
			const active = profile;
			active.users++;
			const { client } = active;
			const owner = Symbol(name);
			let authState: Registration["authState"] = "none";
			const lookup = Effect.tryPromise({
				try: () => client.lookup(server, timeouts?.startupMs ?? connectMs),
				catch: fault,
			}).pipe(
				Effect.tap((registration) =>
					Effect.sync(() => {
						authState = registration.authState;
					}),
				),
			);
			let released = false;
			return {
				server: name,
				sourceId,
				protocolMode: "modern",
				authState: () => authState,
				listTools: () => Effect.map(lookup, (data) => data.tools),
				listResources: () =>
					Effect.tryPromise({
						try: (signal) => client.resources(server, ms, signal),
						catch: fault,
					}),
				readResource: (uri) =>
					Effect.tryPromise({
						try: async (signal) => {
							const { contents } = await client.invoke(
								"mcpServer/resource/read",
								server,
								{ uri },
								ms,
								signal,
							);
							if (!Array.isArray(contents) || !contents.length) throw invalid();
							return resourceContent(contents);
						},
						catch: fault,
					}),
				callTool: (tool, args, options) =>
					Effect.tryPromise({
						try: (signal) =>
							client.questions.start(owner, server, options, ms, signal, async (clientSignal) => {
								const response = await client.invoke(
									"mcpServer/tool/call",
									server,
									{ tool, arguments: args },
									timeouts?.maxCallMs ?? 3_600_000,
									clientSignal,
								);
								if (!Array.isArray(response.content)) throw invalid();
								return mapCallToolResponse({
									content: response.content,
									structuredContent: response.structuredContent,
									isError: response.isError === true,
								});
							}),
						catch: fault,
					}),
				answerElicitation: (input) =>
					Effect.tryPromise({
						try: (signal) => client.questions.answer(owner, input, signal),
						catch: fault,
					}),
				close: () =>
					Effect.sync(() => {
						if (released) return;
						released = true;
						client.questions.close(owner);
						if (--active.users === 0) {
							if (profiles.get(command) === active) profiles.delete(command);
							client.close();
						}
					}),
			};
		};
	});
