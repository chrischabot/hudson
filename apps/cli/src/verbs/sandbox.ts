import { chmodSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ensureHostLayoutSync, resolveHostLayout } from "@hudson/host/layout";
import { processExitCodes } from "@hudson/protocol/exit-codes";
import { usageText } from "../usage.ts";
import { withOwnerCall } from "./audit.ts";
import { daemonVerbs } from "./daemon.ts";
import {
	readFlagValue,
	type VerbHandler,
	type VerbHandlers,
	writeErrLine,
	writeOutLine,
} from "./support.ts";

const CONTAINER_USAGE = usageText("container");
const SANDBOX_USAGE = usageText("sandbox");

const CONTAINER_METHODS: Readonly<Record<string, string>> = {
	engines: "container.engines",
	list: "environment.list",
	create: "container.create",
	start: "container.start",
	stop: "container.stop",
	recreate: "container.recreate",
	destroy: "container.destroy",
};

const SANDBOX_METHODS: Readonly<Record<string, string>> = {
	status: "environment.list",
	start: "host.add",
	resume: "sandbox.resume",
	release: "sandbox.release",
	reclaim: "sandbox.reclaim",
	resize: "sandbox.resize",
};

const paramsFlag = (args: readonly string[]): Record<string, unknown> | string => {
	const raw = readFlagValue(args, "--params");
	if (raw === undefined) return {};
	try {
		const parsed: unknown = JSON.parse(raw);
		return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
			? (parsed as Record<string, unknown>)
			: "--params must be a JSON object.";
	} catch {
		return "--params must be a JSON object.";
	}
};

const LIFECYCLE_CALL_MS = 180_000;

type Row = Readonly<Record<string, unknown>>;

const rows = (value: unknown): readonly Row[] =>
	Array.isArray(value)
		? value.filter((row): row is Row => typeof row === "object" && row !== null)
		: [];

const engineLine = (engine: Row) => {
	const name = [engine.product || engine.kind, engine.version].filter(Boolean).join(" ");
	const problems = Array.isArray(engine.problems) ? engine.problems.map(String) : [];
	return engine.available
		? `  ${name}: ready`
		: `  ${name}: not available${problems.length > 0 ? ` (${problems.join("; ")})` : ""}`;
};

const itemLine = (row: Row) =>
	`  ${String(row.name ?? row.label ?? row.id ?? row.containerId ?? row.hostId ?? "unnamed")}${
		(row.state ?? row.phase) ? `  ${String(row.state ?? row.phase)}` : ""
	}`;

const environmentText = (result: Row) =>
	[
		...(result.engines !== undefined
			? ["Container engines:", ...rows(result.engines).map(engineLine)]
			: []),
		...(["containers", "sandboxes", "hosts"] as const).flatMap((key) =>
			result[key] === undefined
				? []
				: rows(result[key]).length === 0
					? [`No ${key === "hosts" ? "remote hosts" : key}.`]
					: [`${key[0]?.toUpperCase()}${key.slice(1)}:`, ...rows(result[key]).map(itemLine)],
		),
	].join("\n") || "Nothing to show.";

const sspVerb = (
	usage: string,
	methods: Readonly<Record<string, string>>,
	fallback: string,
	shape: (sub: string, params: Record<string, unknown>) => Record<string, unknown> = (_, p) => p,
): VerbHandler =>
	withOwnerCall(async (call, { args, io, json }) => {
		const sub = args.find((a) => !a.startsWith("-") && a !== readFlagValue(args, "--params"));
		const method = methods[sub ?? fallback];
		const params = paramsFlag(args);
		if (method === undefined || typeof params === "string") {
			writeErrLine(io, typeof params === "string" ? params : usage);
			return processExitCodes.usage;
		}
		const result = await call(method, shape(sub ?? fallback, params));
		writeOutLine(
			io,
			json
				? JSON.stringify(result)
				: method === "environment.list" || method === "container.engines"
					? environmentText(result)
					: JSON.stringify(result, null, 2),
		);
		return processExitCodes.clean;
	}, LIFECYCLE_CALL_MS);

const containerInit: VerbHandler = async (context) => {
	const { CONTAINER_GUEST_HOME, GUEST_PARENT_FILE, guestParentFromEnv } = await import(
		"@hudson/host/environments"
	);
	const home = context.io.env.HUDSON_HOME ?? CONTAINER_GUEST_HOME;
	mkdirSync(home, { recursive: true, mode: 0o700 });
	chmodSync(home, 0o700);
	ensureHostLayoutSync(home);
	const parent = guestParentFromEnv(context.io.env);
	if (parent && !existsSync(join(home, GUEST_PARENT_FILE)))
		writeFileSync(join(home, GUEST_PARENT_FILE), JSON.stringify(parent), { mode: 0o600 });
	if (context.io.env.HUDSON_GUEST_LINK_KEY)
		(await import("../fly-link.ts")).serveFlyGuestLink(home, context.io.env);
	const daemon = daemonVerbs.daemon;
	return daemon({
		...context,
		args: ["run"],
		home,
		layout: resolveHostLayout(home),
	});
};

const guestLink: VerbHandler = async (context) => {
	const [{ relayMissionLink }, Effect] = await Promise.all([
		import("@hudson/host/guest-link"),
		import("effect/Effect"),
	]);
	const home = context.home;
	await Effect.runPromise(
		Effect.scoped(
			relayMissionLink({
				readable: Bun.stdin.stream(),
				write: (line) => {
					process.stdout.write(line);
				},
				listen: join(home, "links", "parent.sock"),
				forward: join(home, "mission.sock"),
			}),
		),
	);
	return processExitCodes.clean;
};

export const sandboxVerbs = {
	sandbox: async (context) => {
		const { args } = context;
		if (args[0] === "fly-attach") return (await import("../fly-link.ts")).flyAttach(context);
		if (args[0] === "tools-proxy" || args[0] === "tools-command") {
			const tools = await import("../sandbox-tools.ts");
			return args[0] === "tools-proxy" ? tools.toolsProxy(context) : tools.toolsCommand(context);
		}
		return sspVerb(SANDBOX_USAGE, SANDBOX_METHODS, "status", (sub, params) =>
			sub === "start" ? { ...params, mode: "sandbox" } : params,
		)(context);
	},
	container: sspVerb(CONTAINER_USAGE, CONTAINER_METHODS, "list"),
	"container-init": containerInit,
	"guest-link": guestLink,
} satisfies VerbHandlers;
