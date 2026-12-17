import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

interface WorkspaceAction {
	readonly name: string;
	readonly run: string;
	readonly kind: "service" | "task";
}

export interface LanguageServer {
	readonly name: string;
	readonly command: readonly [string, ...string[]];
	readonly extensions: readonly string[];
}

interface WorkspaceSetup {
	readonly actions: readonly WorkspaceAction[];
	readonly languageServers: readonly LanguageServer[];
	readonly base: string | undefined;
	readonly error?: string;
}

export const WORKSPACE_CONFIG = join(".hudson", "workspace.toml");

const records = (value: unknown): readonly Record<string, unknown>[] =>
	Array.isArray(value)
		? value.filter(
				(item): item is Record<string, unknown> => typeof item === "object" && item !== null,
			)
		: [];

const text = (value: unknown) =>
	typeof value === "string" && value.trim() !== "" ? value : undefined;

const strings = (value: unknown) =>
	Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];

export const readWorkspaceSetup = (workspace: string): WorkspaceSetup => {
	const path = join(workspace, WORKSPACE_CONFIG);
	if (!existsSync(path)) return { actions: [], languageServers: [], base: undefined };
	let parsed: Record<string, unknown>;
	try {
		parsed = Bun.TOML.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
	} catch (error) {
		return {
			actions: [],
			languageServers: [],
			base: undefined,
			error: `${WORKSPACE_CONFIG} is not valid TOML: ${error instanceof Error ? error.message : String(error)}`,
		};
	}
	const actions = [...records(parsed.actions), ...records(parsed.action)].flatMap(
		(item): WorkspaceAction[] => {
			const name = text(item.name);
			const run = text(item.run);
			return name && run ? [{ name, run, kind: item.kind === "service" ? "service" : "task" }] : [];
		},
	);
	const languageServers = records(parsed.lsp).flatMap((item): LanguageServer[] => {
		const name = text(item.name);
		const [program, ...rest] = strings(item.command);
		return name && program
			? [
					{
						name,
						command: [program, ...rest],
						extensions: strings(item.extensions).map((ext) =>
							ext.startsWith(".") ? ext : `.${ext}`,
						),
					},
				]
			: [];
	});
	const publish = records([parsed.publish])[0];
	return { actions, languageServers, base: text(publish?.base) };
};

export const toolShellCommand = (
	workspace: string,
	input: { readonly toolName: string; readonly args: Record<string, unknown> },
) =>
	input.toolName === "exec_command" && typeof input.args.cmd === "string"
		? input.args.cmd
		: input.toolName === "action_run"
			? readWorkspaceSetup(workspace).actions.find((action) => action.name === input.args.name)?.run
			: input.toolName === "workspace_sync"
				? input.args.strategy === "merge"
					? "git pull --no-rebase --autostash"
					: "git pull --rebase --autostash"
				: undefined;
