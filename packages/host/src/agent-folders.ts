import { rmSync } from "node:fs";
import { join } from "node:path";
import type { HostLayout } from "./layout.ts";

type Home = Pick<HostLayout, "home">;

// invariant(mission-control-11): outside agents are kept out of the Hudson folder, so their working folders sit next to it.
export const agentWorkRoot = (layout: Home) => `${layout.home}-work`;
export const agentWorkspace = (layout: Home, threadId: string) =>
	join(agentWorkRoot(layout), threadId);
export const forgetAgentWork = (layout: Home, threadId: string) =>
	rmSync(agentWorkspace(layout, threadId), { recursive: true, force: true });
