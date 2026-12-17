import * as Schema from "effect/Schema";

const Invocation = Schema.Struct({
	url: Schema.String,
	token: Schema.NonEmptyString,
	name: Schema.Literals(["read", "apply_patch"]),
	args: Schema.Record(Schema.String, Schema.Json),
});
if (import.meta.main) {
	const input = Schema.decodeUnknownSync(Invocation)(await Bun.stdin.json());
	const endpoint = new URL(input.url);
	if (
		endpoint.protocol !== "http:" ||
		endpoint.hostname !== "127.0.0.1" ||
		endpoint.username ||
		endpoint.password
	)
		throw new Error("Helper requires a runner-local endpoint");
	const response = await fetch(endpoint, {
		method: "POST",
		redirect: "error",
		signal: AbortSignal.timeout(15000),
		headers: { authorization: `Bearer ${input.token}`, "content-type": "application/json" },
		body: JSON.stringify({
			jsonrpc: "2.0",
			id: 1,
			method: "tools/call",
			params: { name: `mcp__hudson__${input.name}`, arguments: input.args },
		}),
	});
	const reply = await response.json();
	if (!response.ok || reply.error || reply.result?.isError)
		throw new Error("Parent refused the helper operation");
	process.stdout.write(JSON.stringify(reply.result));
}
