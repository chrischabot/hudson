import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { canonicalJson, sha256Hex } from "@hudson/protocol/canonical";
import type { HistoryReply } from "@hudson/store/history";
import { startResponses } from "../fixtures/responses.ts";
import { type startHost, until } from "./host.ts";
import { opsThreadId, projectId, startMissionProject } from "./mission.ts";

export type Host = Awaited<ReturnType<typeof startHost>>;
type Hit = (typeof HistoryReply.Type)[number];
export type Span = Hit["span"];

export function homeOps(home: Pick<Host, "call">, scope = projectId) {
	const op = (
		name: string,
		args: Record<string, unknown> = {},
		token?: string,
		requestId?: string,
	) =>
		home.call(
			"project.op",
			{ projectId: scope, op: name, args, ...(token ? { grantToken: token } : {}) },
			requestId,
		);
	const result = async <T = Record<string, unknown>>(
		name: string,
		args: Record<string, unknown> = {},
		token?: string,
	) => (await op(name, args, token)).result as T;
	const search = async (threadId: string, query: string, token?: string) =>
		(await result<{ hits: Hit[] }>("history_search", { threadId, query }, token)).hits;
	const find = (threadId: string, query: string, token?: string) =>
		until(async () => (await search(threadId, query, token).catch(() => []))[0]);
	const submit = async (thread: string, text: string, data: Record<string, unknown> = {}) => {
		await home.call("thread.submit", { thread, text, data });
		return find(thread, text.slice(0, 90));
	};
	const grant = async (args: Record<string, unknown>) =>
		String((await result<{ grantToken: string }>("executive_principal_set", args)).grantToken);
	const save = (
		entryId: string,
		text: string,
		source_spans: unknown[],
		token?: string,
		extra: Record<string, unknown> = {},
	) =>
		op(
			"memory_write",
			{
				action: "save",
				entryId,
				expectedRevision: 0,
				category: "knowledge",
				subject: entryId,
				text,
				source_spans,
				...extra,
			},
			token,
		);
	const forgetIntent = async (entryId: string, expectedRevision = 1) =>
		(
			await submit(opsThreadId, `Forget ${entryId} ${crypto.randomUUID()}`, {
				objective: {
					operation: "memory_forget",
					target: entryId,
					payloadDigest: sha256Hex(canonicalJson({ scope, entryId, expectedRevision })),
				},
			})
		).submission;
	const forget = async (entryId: string, expectedRevision = 1, intent?: unknown) =>
		op("memory_write", {
			action: "forget",
			entryId,
			expectedRevision,
			source_spans: [],
			owner_submission_ref: intent ?? (await forgetIntent(entryId, expectedRevision)),
		});
	const entries = (thread: string) =>
		home.call("thread.entries", { thread, conversation: "active", bodies: "full", limit: 100 });
	const transcript = async (thread: string) => JSON.stringify(await entries(thread));
	const cards = async () =>
		(await result<{ cards: Record<string, unknown>[] }>("room_state")).cards;
	return {
		op,
		result,
		search,
		find,
		submit,
		grant,
		save,
		forgetIntent,
		forget,
		entries,
		transcript,
		cards,
	};
}

export async function executive(
	stack: AsyncDisposableStack,
	options: {
		script?: Parameters<typeof startResponses>[0];
		families?: readonly string[];
		hosts?: number;
		scope?: string;
		route?: Parameters<typeof startMissionProject>[3];
		settings?: Record<string, unknown>;
		manageRooms?: boolean;
	} = {},
) {
	const model = startResponses(options.script, options.families);
	stack.defer(() => model.endpoint.stop(true));
	const scope = options.scope ?? projectId;
	const project = await startMissionProject(
		stack,
		model.endpoint.url.origin,
		options.hosts ?? 1,
		options.route,
		scope,
		undefined,
		options.settings,
		options.manageRooms,
	);
	return { model, scope, ...project, ...homeOps(project.home, scope) };
}

export async function effectDestination(
	stack: AsyncDisposableStack,
	home: string,
	routes: { operation: string; recipient: string }[],
) {
	const dir = await mkdtemp(join(tmpdir(), "fx-"));
	stack.defer(() => rm(dir, { recursive: true, force: true }));
	const socket = join(dir, "fx.sock"),
		ledger: Record<string, unknown>[] = [];
	const server = Bun.serve({
		unix: socket,
		async fetch(request) {
			const body = (await request.json()) as Record<string, unknown>;
			ledger.push(body);
			return new Response(null, {
				headers: {
					"x-hudson-binding": String(body.bindingDigest),
					"x-hudson-receipt": `receipt-${ledger.length}`,
				},
			});
		},
	});
	stack.defer(() => server.stop(true));
	await writeFile(
		join(home, "effect-destinations.json"),
		JSON.stringify(routes.map((route) => ({ ...route, socket }))),
		{ mode: 0o600 },
	);
	const blob = async (body: string) => {
		const hash = sha256Hex(body),
			root = join(home, "blobs", hash.slice(0, 2));
		await mkdir(root, { recursive: true, mode: 0o700 });
		await writeFile(join(root, hash), body, { mode: 0o600 });
		return hash;
	};
	return { ledger, blob };
}
