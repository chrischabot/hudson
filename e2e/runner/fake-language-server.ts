import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

type Json = Record<string, unknown>;
type Position = { line: number; character: number };

const documents = new Map<string, string>();

const scan = (dir: string) => {
	for (const name of readdirSync(dir)) {
		if (name === ".git" || name === "node_modules") continue;
		const path = join(dir, name);
		if (statSync(path).isDirectory()) scan(path);
		else if (path.endsWith(".ts"))
			documents.set(pathToFileURL(path).href, readFileSync(path, "utf8"));
	}
};

const wordAt = (uri: string, position: Position) => {
	const line = (documents.get(uri) ?? "").split("\n")[position.line] ?? "";
	const left = /\w*$/u.exec(line.slice(0, position.character))?.[0] ?? "";
	const right = /^\w*/u.exec(line.slice(position.character))?.[0] ?? "";
	return left + right;
};

const occurrences = (word: string) =>
	[...documents].flatMap(([uri, text]) =>
		text.split("\n").flatMap((line, index) =>
			[...line.matchAll(new RegExp(`\\b${word}\\b`, "gu"))].map((match) => ({
				uri,
				range: {
					start: { line: index, character: match.index ?? 0 },
					end: { line: index, character: (match.index ?? 0) + word.length },
				},
			})),
		),
	);

const declarations = (text: string) =>
	text.split("\n").flatMap((line, index) => {
		const match = /^(export )?(function|const|class) (\w+)/u.exec(line);
		if (!match?.[3]) return [];
		const character = line.indexOf(match[3]);
		const range = {
			start: { line: index, character },
			end: { line: index, character: character + match[3].length },
		};
		return [
			{
				name: match[3],
				kind: match[2] === "function" ? 12 : match[2] === "class" ? 5 : 13,
				range,
				selectionRange: range,
			},
		];
	});

const answer = (message: Json): unknown => {
	const params = (message.params ?? {}) as Json;
	const textDocument = (params.textDocument ?? {}) as { uri?: string; text?: string };
	const position = params.position as Position;
	switch (message.method) {
		case "initialize":
			scan(fileURLToPath(String(params.rootUri)));
			return {
				capabilities: {
					definitionProvider: true,
					referencesProvider: true,
					documentSymbolProvider: true,
					renameProvider: true,
					textDocumentSync: 1,
				},
			};
		case "textDocument/definition": {
			const word = wordAt(String(textDocument.uri), position);
			return occurrences(word).filter(({ uri, range }) =>
				declarations(documents.get(uri) ?? "").some(
					(decl) => decl.name === word && decl.range.start.line === range.start.line,
				),
			);
		}
		case "textDocument/references":
			return occurrences(wordAt(String(textDocument.uri), position));
		case "textDocument/documentSymbol":
			return declarations(documents.get(String(textDocument.uri)) ?? "");
		case "textDocument/rename": {
			const changes: Record<string, unknown[]> = {};
			for (const { uri, range } of occurrences(wordAt(String(textDocument.uri), position)))
				changes[uri] = [...(changes[uri] ?? []), { range, newText: params.newName }];
			return { changes };
		}
		case "shutdown":
			return null;
		default:
			throw new Error(`Unsupported method ${String(message.method)}`);
	}
};

const send = (message: Json) => {
	const body = JSON.stringify({ jsonrpc: "2.0", ...message });
	process.stdout.write(`Content-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`);
};

let buffer = Buffer.alloc(0);
process.stdin.on("data", (chunk: Buffer) => {
	buffer = Buffer.concat([buffer, chunk]);
	for (;;) {
		const end = buffer.indexOf("\r\n\r\n");
		if (end < 0) return;
		const size = Number(/Content-Length: (\d+)/iu.exec(buffer.subarray(0, end).toString())?.[1]);
		if (buffer.length < end + 4 + size) return;
		const message = JSON.parse(buffer.subarray(end + 4, end + 4 + size).toString()) as Json;
		buffer = buffer.subarray(end + 4 + size);
		const params = (message.params ?? {}) as Json;
		const doc = params.textDocument as { uri?: string; text?: string } | undefined;
		if (message.method === "exit") process.exit(0);
		if (message.method === "textDocument/didOpen" && doc?.uri)
			documents.set(doc.uri, String(doc.text));
		if (message.method === "textDocument/didChange" && doc?.uri)
			documents.set(doc.uri, String((params.contentChanges as { text: string }[])[0]?.text));
		if (typeof message.id !== "number") continue;
		try {
			send({ id: message.id, result: answer(message) });
		} catch (error) {
			send({ id: message.id, error: { code: -32601, message: String(error) } });
		}
	}
});
