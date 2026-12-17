const runner = "packages/runner/test/runner-durability.test.ts";
export const cases: Array<{
	name: string;
	file: string;
	pattern: string;
	releaseJourney?: string;
}> = [];
function journey(releaseJourney: string | undefined, name: string, path: string, pattern = ".") {
	cases.push({
		...(releaseJourney ? { releaseJourney } : {}),
		name,
		file: `e2e/executive/${path}.test.ts`,
		pattern,
	});
}
journey("J00", "J00", "p1/superseded-move");
journey(
	undefined,
	"P0-direct-cache-probe",
	"p0/subscription-boundary",
	"direct cache qualification",
);
journey(undefined, "P0-injected-origin", "p0/subscription-boundary", "injected inference requires");
journey(
	undefined,
	"P0-subscription-provenance",
	"p0/subscription-boundary",
	"qualification and turn reject",
);
journey(undefined, "P0-grant-signature", "p0/subscription-boundary", "runner rejects forged");
journey(undefined, "P0-external", "p0/external-work");
journey(undefined, "P0-browser", "p0/browser-turn");
journey(undefined, "P0-supervised-turn", "p0/supervised-turn");
journey(undefined, "P0-migration", "p0/migration");
journey(undefined, "P0-hard-wire", "p0/hard-wire");
for (const tier of ["unqualified", "30m", "12h"])
	journey(undefined, `P0-wire-${tier}`, "p0/cache-wire", `sends the ${tier} subscription`);
for (const stage of [
	"beforeRequest",
	"earlyStream",
	"midStream",
	"afterResponse",
	"beforeTool",
	"safeExecute",
	"unsafeExecute",
	"afterSafeTool",
	"afterUnsafeTool",
	"afterTools",
]) {
	cases.push({
		name: `P0-cut-${stage}`,
		file: "e2e/executive/p0/supervisor-cuts.test.ts",
		pattern: `\\b${stage}$`,
	});
}
for (const role of ["chief", "manager", "ops", "mission", "errand"]) {
	cases.push({
		...(role === "ops" ? { releaseJourney: "J28" } : {}),
		name: `P0-budget-${role}`,
		file: runner,
		pattern: `${role} reopens past `,
	});
}
for (const stage of [
	"spawn_agent",
	"materialize",
	"mission_member_result",
	"writer-wake",
	"mission_settle",
	"settlement-delivery",
	"runner-delivery",
	"tool-receipt",
]) {
	for (const side of stage === "tool-receipt" ? ["after"] : ["before", "after"])
		journey("J17", `J17-${side}-${stage}`, "p1/crash-matrix", `${side}:${stage} `);
}
journey("J17", "J17-file-ack", "p1/effect-recovery", "a remote file effect");
journey("J17", "J17-external-commit", "p1/effect-recovery", "a committed external order");
journey(undefined, "P1-settlement-evidence", "p1/settlement-evidence", "owner briefing publishes");
journey(undefined, "P1-settlement-retry", "p1/settlement-retry");
journey(undefined, "P1-standing-seat", "p1/standing-seat");
journey(undefined, "P1-account-mission", "p1/account-mission");
for (const side of ["before", "after"])
	journey(undefined, `P1-fenced-reservation-${side}`, "p1/placement-races", `${side}:materialize`);
journey(undefined, "P1-actor-placement", "p1/placement-races", "already signed actor");
journey("J21", "J21", "p1/concurrent");
for (const side of ["before", "after"])
	journey("J22", `J22-${side}`, "p1/question", `tactical question ${side} `);
journey("J23", "J23", "p1/timeout");
journey("J24", "J24", "p1/relocation", "J24 a parked");
journey(undefined, "P1-independent-home", "p1/independent-home");
journey("J24", "P1-report-home-move", "p1/relocation", "Ops coordination report");
journey("J24", "P1-home-move", "p1/relocation", "Project Home moves");
journey(undefined, "P0-breakpoint-wire", "p0/cache-wire", "final Responses bytes");
journey("J04", "J04-to-Ops", "p1/assignment", "J04 backstage Ops");
journey(undefined, "P1-home-dispatch", "p1/home-dispatch");
journey(undefined, "P1-model-pin", "p1/cross-host");
journey(undefined, "P1-ops-release", "p1/ops-worker");
for (const mode of ["any", "n"])
	journey(undefined, `P1-threshold-${mode}`, "p1/threshold", `Mission wait_${mode} `);

for (const kind of ["project", "account"])
	cases.push({
		name: `P1-H2-${kind}`,
		file: "packages/project/test/home-migration.test.ts",
		pattern: `populated v1 ${kind} Home`,
	});
journey("J19", "J19-direct-unknown", "p2/direct", "J19 a crash");
journey("J11", "J11-connectors", "p2/direct", "J11 the destination");
journey("J11", "J11-resume", "p2/direct", "J11 owner approval");
journey("J19", "J19-malformed", "p2/direct", "J19 malformed Direct");
journey("J11", "J11-decision", "p2/direct", "J11 a displayed decision");
journey("J11", "J11-staged-tree", "p2/direct", "J11 the exact");
for (const bound of ["calls", "bytes", "deadline"])
	journey("J19", `J19-direct-${bound}`, "p2/direct", `J19 direct ${bound}`);
journey("J19", "J19-seat-fence", "p2/segregation", "J19 an ordinary runner");
journey("J19", "J19-dispatch", "p2/segregation", "J19 a manager dispatch");
journey("J25", "J25-account-adoption", "p2/privacy", "J25 moving and restoring an Account");
journey("J25", "J25-partial-publication", "p2/privacy", "J25 a forget before partial publication");
journey("J25", "J25-final-publication", "p2/privacy", "J25 a forget before publication");
journey("J25", "J25-dream-context", "p2/privacy", "J25 a supervised Dream");
journey("J25", "J25-midstream", "p2/privacy", "J25 a forget during streaming");
journey("J25", "J25-private", "p2/privacy", "J25 Chief-private");
journey("J19", "J19-quarantine", "p2/segregation", "J19 the manager sees");
journey("J25", "J25-remote", "p2/privacy", "J25 a remote");
journey("J04", "P2-review", "p2/independent-review", "Supervised Mission assigns");
for (const scope of ["proj", "acct"])
	journey("J25", `J25-${scope}`, "p2/privacy", `forget fences in ${scope}`);
for (const scope of ["proj", "acct"])
	journey("J26", `J26-${scope}`, "p3/quiet-room", `separate in ${scope}`);
journey("J10", "J10-typing", "p3/quiet-room", "J10 active typing");
journey("J18", "J18-storm", "p3/quiet-room", "J18 forty");
journey("J04", "J04-frontstage", "p3/routing", "J04 PM dispatch");
journey("J16", "J16-escalations", "p3/routing", "owner can steer");
journey("J16", "J16-stall-cancel", "p3/routing", "owner can cancel");
journey("J10", "J10-spend", "p3/inline", "J10 web and channel");
journey("J27", "J27-expired", "p3/inline", "J27 ambiguous");
journey("J28", "J28-mission", "p3/mission-prefix", "J28 Mission crosses");
journey("J28", "J28-capacity", "p3/capacity", "J28 a rate-limited");
journey("J10", "J10-five-rooms", "p3/inline", "J10 returning from five");
journey("J16", "J16-telegram", "p3/channel", "J16 a paired Telegram");
journey("J18", "J18-fresh", "p3/quiet-room", "J18 a fresh-group");
journey("J18", "J18-independent", "p3/quiet-room", "J18 independent sources");
journey("J04", "J04-private", "p3/home-recovery", "J04 owner-only");
journey("J16", "J16-progress", "p3/sweep", "J16 a recent child");
journey("J16", "J16-stalled-payment", "p3/sweep", "J16 a confirmed stall");
journey("J04", "J04-chief-private", "p3/home-recovery", "J04 a personal settlement");
journey("J16", "J16-dm-scope", "p3/channel", "J16 two Projects");
for (const scope of ["proj", "acct"])
	journey(
		"J26",
		`J26-moved-source-${scope}`,
		"p3/home-recovery",
		`moving a source-enrolled ${scope}`,
	);
for (const [file, ids] of [
	["ferrite", ["J01", "J02", "J03"]],
	["editorial", ["J05", "J06"]],
	["concierge", ["J07", "J12", "J13", "J14"]],
	["shopping", ["J08"]],
	["logistics", ["J09", "J15"]],
	["investigator", ["J25"]],
] as const)
	for (const id of ids) journey(id, `${id}-P4`, `p4/${file}`, `${id} `);
for (const scope of ["proj", "acct"])
	journey("J25", `P4-home-${scope}`, "p4/home-durability", `restore for ${scope}`);
journey("J08", "P4-watch-pages", "p4/shopping", "A paginated watch");
journey("J11", "P4-quote-audience", "p4/shopping", "Only enrolled principals");
journey("J25", "P4-pin-backoff", "p4/investigator", "A missing Investigator family");
journey("J20", "J20", "p5/parity");
journey("J20", "P5-room-supervision", "p5/setup", "The shipped open command");
journey("J20", "P5-setup-constraints", "p5/setup", "The Chief previews only requested");
journey("J20", "P5-setup-consent", "p5/setup", "An owner previews exact free RSVP");
journey("J00", "P5-briefing-layout", "p5/briefing-layout", "Twelve settled owner missions");
journey("J20", "P5-setup", "p5/setup", "The owner previews a scoped project");
journey("J20", "P5-lost-answer", "p5/decision", "A lost decision");
journey("J20", "J20-bridge-restart", "p5/decision", "A queued answer");
journey("J20", "J20-no-storage", "p5/decision", "Unavailable device storage");
journey("J25", "J25-drawer-revocation", "p5/memory");
journey(undefined, "P5-evaluation-admission", "p5/evaluation");

journey("J20", "J20-decision-link", "p5/decision", "A channel handoff focuses");

journey("J20", "J20-no-indexeddb", "p5/decision", "A room without IndexedDB");
