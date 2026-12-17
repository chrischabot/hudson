import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { extname, isAbsolute, relative, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { ToolExecutionError, ToolExecutionResult } from "@hudson/agent/types";
import * as Effect from "effect/Effect";
import type { RunnerPortContext } from "./context.ts";
import { type LanguageServer, readWorkspaceSetup, WORKSPACE_CONFIG } from "./workspace-setup.ts";

const REQUEST_TIMEOUT_MS = 15_000;
const IDLE_SHUTDOWN_MS = 120_000;
const MAX_RESULTS = 200;
const SYMBOL_KINDS = [
	"",
	"file",
	"module",
	"namespace",
	"package",
	"class",
	"method",
	"property",
	"field",
	"constructor",
	"enum",
	"interface",
	"function",
	"variable",
	"constant",
	"string",
	"number",
	"boolean",
	"array",
	"object",
	"key",
	"null",
	"enum member",
	"struct",
	"event",
	"operator",
	"type parameter",
];

type Json = Record<string, unknown>;
type Position = { readonly line: number; readonly character: number };
type Range = { readonly start: Position; readonly end: Position };

interface Server {
	readonly request: (method: string, params: unknown) => Promise<unknown>;
	readonly notify: (method: string, params: unknown) => void;
	readonly opened: Map<string, { version: number; text: string }>;
	readonly touch: () => void;
	readonly close: () => void;
	alive: boolean;
}

const frame = (message: unknown) => {
	const body = Buffer.from(JSON.stringify({ jsonrpc: "2.0", ...(message as Json) }), "utf8");
	return Buffer.concat([Buffer.from(`Content-Length: ${body.length}\r\n\r\n`, "ascii"), body]);
};

const startServer = (config: LanguageServer, root: string, env: Record<string, string>) => {
	const child = Bun.spawn([...config.command], {
		cwd: root,
		env,
		stdin: "pipe",
		stdout: "pipe",
		stderr: "ignore",
	});
	const pending = new Map<
		number,
		{ resolve: (value: unknown) => void; reject: (e: Error) => void }
	>();
	let nextId = 1;
	let idle: ReturnType<typeof setTimeout> | undefined;
	const server: Server = {
		alive: true,
		opened: new Map(),
		notify: (method, params) => {
			if (!server.alive) return;
			child.stdin.write(frame({ method, params }));
			child.stdin.flush();
		},
		request: (method, params) =>
			new Promise((resolvePromise, reject) => {
				if (!server.alive) {
					reject(new Error(`The ${config.name} language server has stopped.`));
					return;
				}
				const id = nextId++;
				const timer = setTimeout(() => {
					pending.delete(id);
					reject(new Error(`The ${config.name} language server did not answer ${method} in time.`));
				}, REQUEST_TIMEOUT_MS);
				pending.set(id, {
					resolve: (value) => {
						clearTimeout(timer);
						resolvePromise(value);
					},
					reject: (error) => {
						clearTimeout(timer);
						reject(error);
					},
				});
				child.stdin.write(frame({ id, method, params }));
				child.stdin.flush();
			}),
		touch: () => {
			if (idle) clearTimeout(idle);
			idle = setTimeout(() => server.close(), IDLE_SHUTDOWN_MS);
			idle.unref?.();
		},
		close: () => {
			if (!server.alive) return;
			server.request("shutdown", null).then(
				() => {
					server.notify("exit", null);
					server.alive = false;
				},
				() => {
					server.alive = false;
					child.kill();
				},
			);
			setTimeout(() => child.kill(), 2_000).unref?.();
		},
	};
	const fail = (error: Error) => {
		server.alive = false;
		for (const entry of pending.values()) entry.reject(error);
		pending.clear();
	};
	void child.exited.then((code) =>
		fail(new Error(`The ${config.name} language server exited with code ${code}.`)),
	);
	void (async () => {
		let buffer = Buffer.alloc(0);
		for await (const chunk of child.stdout) {
			buffer = Buffer.concat([buffer, Buffer.from(chunk)]);
			for (;;) {
				const headerEnd = buffer.indexOf("\r\n\r\n");
				if (headerEnd < 0) break;
				const length = /content-length:\s*(\d+)/iu.exec(buffer.subarray(0, headerEnd).toString());
				const size = Number(length?.[1] ?? Number.NaN);
				if (!Number.isFinite(size)) {
					buffer = buffer.subarray(headerEnd + 4);
					continue;
				}
				if (buffer.length < headerEnd + 4 + size) break;
				const body = buffer.subarray(headerEnd + 4, headerEnd + 4 + size).toString("utf8");
				buffer = buffer.subarray(headerEnd + 4 + size);
				let message: Json;
				try {
					message = JSON.parse(body) as Json;
				} catch {
					continue;
				}
				if (typeof message.id === "number" && !("method" in message)) {
					const entry = pending.get(message.id);
					pending.delete(message.id);
					const error = message.error as { message?: string } | undefined;
					if (error) entry?.reject(new Error(error.message ?? "The language server refused."));
					else entry?.resolve(message.result);
				} else if ("id" in message && typeof message.method === "string") {
					child.stdin.write(frame({ id: message.id, result: null }));
					child.stdin.flush();
				}
			}
		}
	})().catch((error: unknown) => fail(error instanceof Error ? error : new Error(String(error))));
	process.once("exit", () => child.kill());
	return server;
};

export const makeCodeIntel = (context: RunnerPortContext) => {
	const servers = new Map<string, Promise<Server>>();
	const fail = (code: ToolExecutionError["code"], message: string) =>
		new context.ToolExecutionError({ code, toolName: "code_intel", message });
	const root = () => realpathSync(context.workspace);

	const shown = (uri: string) => {
		const path = uri.startsWith("file:") ? fileURLToPath(uri) : uri;
		const rel = relative(root(), existsSync(path) ? realpathSync(path) : path);
		return rel.startsWith("..") || isAbsolute(rel) ? path : rel.split(sep).join("/");
	};
	const at = (uri: string, range: Range) =>
		`${shown(uri)}:${range.start.line + 1}:${range.start.character + 1}`;

	const serverFor = (config: LanguageServer) => {
		const key = JSON.stringify([config.name, config.command]);
		const existing = servers.get(key);
		const started =
			existing ??
			(async () => {
				const server = startServer(config, root(), {
					...(process.env as Record<string, string>),
					...context.commandEnv,
				});
				await server.request("initialize", {
					processId: process.pid,
					rootUri: pathToFileURL(root()).href,
					workspaceFolders: [{ uri: pathToFileURL(root()).href, name: "workspace" }],
					capabilities: {
						textDocument: {
							definition: { linkSupport: true },
							references: {},
							documentSymbol: { hierarchicalDocumentSymbolSupport: true },
							rename: { prepareSupport: false },
							synchronization: { didSave: false },
						},
						general: { positionEncodings: ["utf-16"] },
					},
				});
				server.notify("initialized", {});
				return server;
			})();
		servers.set(key, started);
		return started.then(
			(server) => {
				if (server.alive) return server;
				servers.delete(key);
				throw new Error(`The ${config.name} language server has stopped.`);
			},
			(error: unknown) => {
				servers.delete(key);
				throw error;
			},
		);
	};

	const open = (server: Server, file: string, language: string) => {
		const uri = pathToFileURL(file).href;
		const text = readFileSync(file, "utf8");
		const known = server.opened.get(uri);
		if (!known) {
			server.opened.set(uri, { version: 1, text });
			server.notify("textDocument/didOpen", {
				textDocument: { uri, languageId: language, version: 1, text },
			});
		} else if (known.text !== text) {
			known.version += 1;
			known.text = text;
			server.notify("textDocument/didChange", {
				textDocument: { uri, version: known.version },
				contentChanges: [{ text }],
			});
		}
		return { uri, text };
	};

	const locations = (value: unknown): string[] =>
		(Array.isArray(value) ? value : value ? [value] : []).flatMap((item) => {
			const row = item as Json;
			if (typeof row.targetUri === "string")
				return [at(row.targetUri, (row.targetSelectionRange ?? row.targetRange) as Range)];
			if (typeof row.uri === "string" && row.range) return [at(row.uri, row.range as Range)];
			return [];
		});

	const symbols = (value: unknown, depth = 0): string[] =>
		(Array.isArray(value) ? value : []).flatMap((item) => {
			const row = item as Json;
			const kind = SYMBOL_KINDS[Number(row.kind)] ?? "symbol";
			const range = (row.selectionRange ??
				row.range ??
				(row.location as Json | undefined)?.range ??
				undefined) as Range | undefined;
			const line = range ? `:${range.start.line + 1}:${range.start.character + 1}` : "";
			return [
				`${"  ".repeat(depth)}${kind} ${String(row.name)}${line}`,
				...symbols(row.children, depth + 1),
			];
		});

	const renameEdits = (value: unknown): string[] => {
		const edit = (value ?? {}) as Json;
		const rows: { uri: string; edits: Json[] }[] = [];
		for (const [uri, edits] of Object.entries((edit.changes ?? {}) as Record<string, Json[]>))
			rows.push({ uri, edits });
		for (const change of (edit.documentChanges ?? []) as Json[])
			if (change.textDocument && Array.isArray(change.edits))
				rows.push({
					uri: String((change.textDocument as Json).uri),
					edits: change.edits as Json[],
				});
		return rows.flatMap(({ uri, edits }) =>
			edits.map(
				(row) => `${at(uri, row.range as Range)} → ${JSON.stringify(String(row.newText ?? ""))}`,
			),
		);
	};

	const query = (args: Record<string, unknown>) =>
		Effect.gen(function* () {
			const operation = String(args.operation);
			const requested = typeof args.path === "string" ? args.path : "";
			const file = resolve(context.workspace, requested);
			const inside = relative(root(), existsSync(file) ? realpathSync(file) : file);
			if (requested === "" || inside.startsWith("..") || isAbsolute(inside))
				return yield* fail(
					"invalid_arguments",
					`${requested || "That path"} is outside this checkout.`,
				);
			if (!existsSync(file) || !statSync(file).isFile())
				return yield* fail("invalid_arguments", `${requested} is not a file in this checkout.`);
			const setup = readWorkspaceSetup(context.workspace);
			if (setup.error) return yield* fail("failed", setup.error);
			const extension = extname(file);
			const config = setup.languageServers.find((server) => server.extensions.includes(extension));
			if (!config)
				return yield* fail(
					"unavailable",
					`No language server is configured for ${extension || "this kind of"} files. Add an [[lsp]] entry with name, command and extensions to ${WORKSPACE_CONFIG}.`,
				);
			const needsPosition = operation !== "symbols";
			const line = typeof args.line === "number" ? args.line : undefined;
			const column = typeof args.column === "number" ? args.column : 1;
			if (needsPosition && line === undefined)
				return yield* fail("invalid_arguments", `${operation} needs a one-based line and column.`);
			if (operation === "rename" && (typeof args.new_name !== "string" || args.new_name === ""))
				return yield* fail("invalid_arguments", "rename needs new_name.");
			const server = yield* Effect.tryPromise({
				try: () => serverFor(config),
				catch: (error) =>
					fail(
						"unavailable",
						`The ${config.name} language server could not start: ${error instanceof Error ? error.message : String(error)}`,
					),
			});
			server.touch();
			const { uri, text } = open(server, file, extension.slice(1));
			const lines = text.split("\n");
			if (needsPosition && (line === undefined || line > lines.length || line < 1))
				return yield* fail(
					"invalid_arguments",
					`Line ${String(line)} is outside ${requested}, which has ${lines.length} lines.`,
				);
			if (needsPosition && column > (lines[(line ?? 1) - 1] ?? "").length + 1)
				return yield* fail(
					"invalid_arguments",
					`Column ${column} is past the end of line ${line}.`,
				);
			const position = { line: (line ?? 1) - 1, character: column - 1 };
			const textDocument = { uri };
			const [method, params] =
				operation === "definition"
					? ["textDocument/definition", { textDocument, position }]
					: operation === "references"
						? [
								"textDocument/references",
								{ textDocument, position, context: { includeDeclaration: true } },
							]
						: operation === "rename"
							? ["textDocument/rename", { textDocument, position, newName: args.new_name }]
							: ["textDocument/documentSymbol", { textDocument }];
			const answer = yield* Effect.tryPromise({
				try: () => server.request(method, params),
				catch: (error) =>
					fail("unavailable", error instanceof Error ? error.message : String(error)),
			});
			const rows =
				operation === "symbols"
					? symbols(answer)
					: operation === "rename"
						? renameEdits(answer)
						: locations(answer);
			const capped = rows.slice(0, MAX_RESULTS);
			const heading =
				operation === "rename"
					? rows.length === 0
						? `${config.name} proposes no edits for that rename.`
						: `${config.name} proposes ${rows.length} edit${rows.length === 1 ? "" : "s"} to rename the symbol to ${String(args.new_name)} (preview only; nothing was changed):`
					: rows.length === 0
						? `${config.name} found no ${operation} at ${requested}${needsPosition ? `:${line}:${column}` : ""}.`
						: `${config.name} found ${rows.length} ${operation === "symbols" ? "symbols" : operation === "references" ? "references" : `definition${rows.length === 1 ? "" : "s"}`}:`;
			return {
				content: [
					{
						type: "text",
						text: [
							heading,
							...capped,
							...(rows.length > capped.length ? [`…and ${rows.length - capped.length} more.`] : []),
						].join("\n"),
					},
				],
				structured: { server: config.name, operation, results: capped, total: rows.length },
			} satisfies ToolExecutionResult;
		});

	return { query };
};
