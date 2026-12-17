type Arguments = Record<string, unknown>;

function entry(value: unknown): value is Arguments {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}
function named(value: unknown): value is string {
	return typeof value === "string" && value.trim().length > 0;
}

export function serverRequestError(name: string, args: Arguments): string | undefined {
	if (name === "server_remove" || name === "server_auth") {
		if (!named(args.server)) return "Specify the connected MCP server name.";
		return;
	}
	if (name !== "server_add") return;
	if ((args.entry === undefined) === (args.service === undefined))
		return "Specify exactly one MCP entry or connected service name.";
	if (args.scope !== undefined && args.scope !== "thread")
		return "Only thread connections can be added here. The owner can share a server from Settings.";
	if (!entry(args.entry))
		return named(args.service) ? undefined : "Specify the connected service name.";
	const { url, command, args: argv, name: server } = args.entry;
	if ((url === undefined) === (command === undefined))
		return "Specify exactly one server URL or command.";
	if (server !== undefined && !named(server)) return "A server name cannot be blank.";
	if (command !== undefined)
		return named(command) ? undefined : "A server command cannot be blank.";
	if (argv !== undefined) return "Command arguments cannot accompany a server URL.";
	if (!named(url) || !URL.canParse(url) || !["https:", "http:"].includes(new URL(url).protocol))
		return "Specify a valid HTTP or HTTPS MCP URL.";
}

export function serverEntry(value: unknown): unknown {
	if (!entry(value)) return value;
	const { url, command, args, ...rest } = value;
	return {
		...rest,
		transport:
			typeof url === "string"
				? { type: "http", url }
				: { type: "stdio", command, ...(args === undefined ? {} : { args }) },
	};
}
