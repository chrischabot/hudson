import type { ToolPortHandler, ToolRuntimePorts } from "@hudson/agent/tools";
import { mountBrokerPorts } from "./broker.ts";
import { mountCommandPorts } from "./commands.ts";
import type { RunnerPortContext, RunnerPortMount } from "./context.ts";
import { mountCoordinationPorts } from "./coordination.ts";
import { mountDiscoveryPorts } from "./discovery.ts";
import { mountHelperSocket } from "./helper.ts";
import { mountHistoryPorts } from "./history.ts";
import { mountPresentationPorts } from "./presentation.ts";
import { mountScmPorts } from "./scm.ts";
import { mountSettingsPorts } from "./settings.ts";
import { mountSkillPorts } from "./skills.ts";

const RUNNER_PORT_MOUNTS: readonly RunnerPortMount[] = [
	mountPresentationPorts,
	mountCoordinationPorts,
	mountCommandPorts,
	mountBrokerPorts,
	mountSkillPorts,
	mountDiscoveryPorts,
	mountScmPorts,
	mountHelperSocket,
	mountHistoryPorts,
	mountSettingsPorts,
];

type ToolHandlerPort = {
	[K in keyof ToolRuntimePorts]-?: NonNullable<ToolRuntimePorts[K]> extends ToolPortHandler
		? K
		: never;
}[keyof ToolRuntimePorts];

const JOURNALLED_PORTS: Record<ToolHandlerPort, boolean> = {
	command: false,
	coordination: true,
	threads: true,
	discovery: true,
	skills: true,
	settings: true,
	scm: true,
	history: true,
	presentation: true,
	browser: true,
	connectors: true,
	secrets: true,
	web: true,
	website: true,
	fixtures: true,
};

export const mountRunnerPorts = (context: RunnerPortContext): ToolRuntimePorts => {
	const ports: Record<string, unknown> = {};
	for (const mount of RUNNER_PORT_MOUNTS)
		for (const [name, port] of Object.entries(mount(context))) {
			if (name in ports) throw new Error(`Two runner mounts provide the ${name} port`);
			ports[name] =
				context.policy !== undefined && JOURNALLED_PORTS[name as ToolHandlerPort] === true
					? context.policy.withEffect(port as ToolPortHandler)
					: port;
		}
	return ports as ToolRuntimePorts;
};
