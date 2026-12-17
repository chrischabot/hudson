import { auditVerbs } from "./audit.ts";
import { brokerVerbs } from "./broker.ts";
import { channelVerbs } from "./channel.ts";
import { daemonVerbs } from "./daemon.ts";
import { eventsVerbs } from "./events.ts";
import { exportVerbs } from "./export.ts";
import { harnessVerbs } from "./harness.ts";
import { hostVerbs } from "./host.ts";
import { hubVerbs } from "./hub.ts";
import { inferenceVerbs } from "./inference.ts";
import { initVerbs } from "./init.ts";
import { policyVerbs } from "./policy.ts";
import { projectVerbs } from "./project.ts";
import { sandboxVerbs } from "./sandbox.ts";
import { serviceVerbs } from "./service.ts";
import { shimsVerbs } from "./shims.ts";
import type { CliVerb, VerbHandler } from "./support.ts";
import { threadVerbs } from "./thread.ts";

export const CLI_VERBS: Readonly<Record<CliVerb, VerbHandler>> = {
	...initVerbs,
	...hostVerbs,
	...daemonVerbs,
	...serviceVerbs,
	...threadVerbs,
	...harnessVerbs,
	...inferenceVerbs,
	...policyVerbs,
	...brokerVerbs,
	...shimsVerbs,
	...sandboxVerbs,
	...hubVerbs,
	...projectVerbs,
	...channelVerbs,
	...eventsVerbs,
	...exportVerbs,
	...auditVerbs,
};
