import { canonicalJson } from "@hudson/protocol/canonical";
import { processExitCodes } from "@hudson/protocol/exit-codes";
import { usageText } from "../usage.ts";
import { withOwnerCall } from "./audit.ts";
import { openBrowser } from "./inference.ts";
import {
	emitOutput,
	readFlagValue,
	stripFlags,
	type VerbHandler,
	type VerbHandlers,
	writeErrLine,
} from "./support.ts";

interface ProjectRow {
	readonly projectId: string;
	readonly name: string;
	readonly status: string;
}

const count = (value: unknown, one: string, many: string) =>
	`${Number(value ?? 0)} ${Number(value ?? 0) === 1 ? one : many}`;

const overviewText = (row: Record<string, unknown> | undefined) => {
	if (!row) return "Nothing is recorded for this Home yet.";
	const tallies = [
		...(row.projects !== undefined ? [count(row.projects, "project", "projects")] : []),
		...(row.openWork !== undefined
			? [count(row.openWork, "work item waiting", "work items waiting")]
			: []),
		count(row.openDecisions, "open decision", "open decisions"),
		count(row.missions, "mission", "missions"),
		count(row.activeStaff, "active staff member", "active staff members"),
	].join(", ");
	const name =
		typeof row.name === "string"
			? `${row.name}${row.goal ? `: ${String(row.goal)}` : ""}`
			: `${String(row.ownerName ?? "Your")}'s account Home (${String(row.timezone ?? "no timezone")})`;
	return `${name}\nStatus: ${String(row.status ?? "unknown")}\n${tallies}.`;
};

const PROJECT_DAEMON_OPS = new Set(["list", "status", "read", "op", "archive"]);

const projectRequest = (
	op: string,
	scope: string | undefined,
	arg: string | undefined,
	detail: string | undefined,
): { method: string; params: Record<string, unknown> } | undefined => {
	if (op === "list") return scope ? undefined : { method: "project.list", params: {} };
	if (!scope) return undefined;
	if (op === "status")
		return arg
			? undefined
			: { method: "project.read", params: { projectId: scope, view: "overview" } };
	if (op === "read")
		return arg
			? {
					method: "project.read",
					params: { projectId: scope, view: arg, ...(detail ? { id: detail } : {}) },
				}
			: undefined;
	if (op === "archive")
		return arg
			? undefined
			: { method: "project.op", params: { projectId: scope, op: "project_archive", args: {} } };
	if (!arg) return undefined;
	const parsed = detail ? JSON.parse(detail) : {};
	return parsed && typeof parsed === "object" && !Array.isArray(parsed)
		? { method: "project.op", params: { projectId: scope, op: arg, args: parsed } }
		: undefined;
};

const projectVerb: VerbHandler = withOwnerCall(async (call, { args, io, json }) => {
	const [op, scope, arg, detail, ...extra] = args.filter((x) => x !== "--json");
	if (op === "open") {
		const scope = args.slice(1).find((value) => !value.startsWith("--")) ?? "chief";
		const result = await call("room.open", {
			scope,
			...(args.includes("--rebind") ? { rebind: true } : {}),
		});
		const url = String(result.url);
		const room =
			scope === "chief" || scope.startsWith("acct_") ? "your Chief room" : "the project room";
		const opened = !json && !args.includes("--no-browser") && openBrowser(url);
		emitOutput(
			io,
			json,
			result,
			opened
				? `Opened ${room} in your browser. The link works once: ${url}`
				: `Open ${room} with this link. It works once, so run hudson project open again for another device: ${url}`,
		);
		return processExitCodes.clean;
	}
	if (op === "backup" || op === "restore" || op === "move") {
		if (
			!scope ||
			extra.length > 0 ||
			(op === "backup" && detail !== undefined) ||
			(op === "restore" && !arg) ||
			(op === "move" && (!arg || !Number.isSafeInteger(Number(detail)) || Number(detail) < 1))
		) {
			writeErrLine(io, usageText("project"));
			return processExitCodes.usage;
		}
		const result = await call(`${scope.startsWith("acct_") ? "account" : "project"}.${op}`, {
			projectId: scope,
			...(op === "move"
				? { destination: arg, expectEpoch: Number(detail) }
				: op === "restore"
					? { backupId: arg, ...(detail ? { archivePath: detail } : {}) }
					: arg
						? { witness: arg }
						: {}),
		});
		emitOutput(io, json, result, canonicalJson(result));
		return processExitCodes.clean;
	}
	if (op === "create") {
		writeErrLine(
			io,
			"Start a project from the New project flow in the owner room: hudson project open",
		);
		return processExitCodes.usage;
	}
	let request: ReturnType<typeof projectRequest>;
	try {
		request =
			op === undefined || PROJECT_DAEMON_OPS.has(op)
				? projectRequest(op ?? "list", scope, arg, detail)
				: undefined;
	} catch {
		request = undefined;
	}
	if (!request || extra.length > 0) {
		writeErrLine(io, usageText("project"));
		return processExitCodes.usage;
	}
	const result = await call(request.method, request.params);
	const projects =
		request.method === "project.list" ? (result.projects as readonly ProjectRow[]) : undefined;
	emitOutput(
		io,
		json,
		result,
		op === "status"
			? overviewText((result.rows as readonly Record<string, unknown>[] | undefined)?.[0])
			: projects === undefined
				? canonicalJson(result)
				: projects.length === 0
					? "No projects."
					: projects.map((p) => `${p.projectId}  ${p.name} (${p.status})`).join("\n"),
	);
	return processExitCodes.clean;
}, 120000);

const MEMORY_USAGE = usageText("memory");

const memoryVerb: VerbHandler = withOwnerCall(async (call, { args, io, json }) => {
	const [sub = "list", home, ...extra] = stripFlags(
		args,
		new Set(["--query", "--limit"]),
		new Set(["--json"]),
	);
	const query = readFlagValue(args, "--query");
	const limitRaw = readFlagValue(args, "--limit");
	const limit = limitRaw === undefined ? 50 : Number(limitRaw);
	if (
		sub !== "list" ||
		extra.length > 0 ||
		!Number.isSafeInteger(limit) ||
		limit < 1 ||
		limit > 200 ||
		(home !== undefined && !/^(acct|proj)_[0-9a-z]{26}$/u.test(home))
	) {
		writeErrLine(io, MEMORY_USAGE);
		return processExitCodes.usage;
	}
	const params = { view: "memory", limit, ...(query !== undefined ? { query } : {}) };
	const page =
		home === undefined
			? await call("account.read", params)
			: await call("project.read", { ...params, projectId: home });
	const rows = (page.rows ?? []) as readonly {
		readonly id: string;
		readonly payload: Readonly<Record<string, unknown>>;
	}[];
	emitOutput(
		io,
		json,
		page,
		rows.length === 0
			? "No memory entries."
			: rows
					.map(
						({ id, payload }) =>
							`${id}  ${String(payload.category)}  ${String(payload.subject)}: ${String(payload.text)}`,
					)
					.join("\n"),
	);
	return processExitCodes.clean;
});

export const projectVerbs = {
	project: projectVerb,
	memory: memoryVerb,
} satisfies VerbHandlers;
