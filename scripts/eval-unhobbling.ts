import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import * as Effect from "effect/Effect";
import { codeModeSection } from "../apps/cli/src/runner-codemode.ts";
import {
	extractLosslessEntryText,
	isHistoryMetaToolEntry,
	rankHistoryEntries,
} from "../apps/cli/src/runner-ports/history-search.ts";
import {
	executiveMount,
	executiveReadTools,
	quarantinedReaderInstructions,
} from "../packages/agent/src/executive-tools.ts";
import { loadBundledSkills } from "../packages/agent/src/skills.ts";
import { FIXED_TOOL_CATALOGUE } from "../packages/agent/src/tools/catalogue.ts";
import {
	createCoreLocalTools,
	createLocalHistoryReadTools,
	makeToolRegistry,
} from "../packages/agent/src/tools.ts";
import type { RegisteredTool } from "../packages/agent/src/types.ts";

interface UnhobblingFinding {
	readonly check: string;
	readonly message: string;
}

const ROOT = resolve(import.meta.dir, "..");

const SEAT_BYTE_CEILINGS = {
	thread: { maxBytes: 7_450, maxResidentCount: 13 },
	errand: { maxBytes: 4_700, maxResidentCount: 10 },
	chief: { maxBytes: 9_350, maxResidentCount: 23 },
	manager: { maxBytes: 9_150, maxResidentCount: 22 },
	assigned_staff: { maxBytes: 7_200, maxResidentCount: 14 },
	leaf: { maxBytes: 2_950, maxResidentCount: 7 },
	reviewer: { maxBytes: 3_800, maxResidentCount: 8 },
} as const;

const TOTAL_7_SEATS_MAX_BYTES = 44_000;
const UI_RENDER_MAX_BYTES = 700;
const CODE_MODE_MAX_BYTES = 900;

const bytes = (text: string) => Buffer.byteLength(text, "utf8");

function wireSchemaBytes(
	tools: readonly {
		readonly name: string;
		readonly description?: string;
		readonly parameters?: unknown;
	}[],
): number {
	return bytes(
		JSON.stringify(
			tools.map((t) => ({ name: t.name, description: t.description, parameters: t.parameters })),
		),
	);
}

async function measureSeatResident(
	seat: keyof typeof SEAT_BYTE_CEILINGS,
	coreNonFrontstage: readonly RegisteredTool[],
	coreErrand: readonly RegisteredTool[],
	coreFrontstage: readonly RegisteredTool[],
	execTools: readonly RegisteredTool[],
): Promise<{ readonly count: number; readonly wireBytes: number }> {
	const frontstage = seat === "chief" || seat === "manager";
	const ceiling = seat === "thread" || seat === "errand" ? undefined : executiveMount(seat);
	const initialTools = [
		...(frontstage ? coreFrontstage : seat === "errand" ? coreErrand : coreNonFrontstage),
		...(ceiling !== undefined && ceiling.length > 0 ? execTools : []),
	];
	const registry = await Effect.runPromise(
		makeToolRegistry({
			residentBudget: { frontstagePresentation: frontstage },
			initialTools,
			...(ceiling !== undefined ? { allowedNames: ceiling } : {}),
		}),
	);
	const exposed = await Effect.runPromise(registry.listExposed());
	return { count: exposed.length, wireBytes: wireSchemaBytes(exposed) };
}

export async function checkUnhobblingGuards(): Promise<readonly UnhobblingFinding[]> {
	const findings: UnhobblingFinding[] = [];
	const push = (check: string, message: string) => findings.push({ check, message });

	const execProps = (FIXED_TOOL_CATALOGUE.exec_command.parameters.properties ?? {}) as Record<
		string,
		Record<string, unknown>
	>;
	if (execProps.yield_time_ms?.maximum !== 300_000) {
		push(
			"change-2-shell",
			`exec_command.yield_time_ms.maximum is ${String(execProps.yield_time_ms?.maximum)}, expected 300000`,
		);
	}
	if (!("timeout_s" in execProps)) {
		push("change-2-shell", "exec_command schema is missing timeout_s");
	}
	if ("tty" in execProps) {
		push("change-2-shell", "exec_command schema re-introduced dead tty parameter");
	}
	if (/prefer read\/grep/iu.test(FIXED_TOOL_CATALOGUE.exec_command.description)) {
		push("change-2-shell", "exec_command description re-introduced prefer read/grep nudge");
	}
	const askProps = (FIXED_TOOL_CATALOGUE.request_user_input.parameters.properties ?? {}) as Record<
		string,
		unknown
	>;
	if (!("wait" in askProps)) {
		push("change-2-shell", "request_user_input schema is missing non-blocking wait parameter");
	}

	const dummyHistory = () => Effect.succeed({ content: [{ type: "text" as const, text: "ok" }] });
	const coreLocal = createCoreLocalTools({ history: dummyHistory }, true);
	const coreStandard = createCoreLocalTools({ history: dummyHistory }, false);
	const coreErrand = createCoreLocalTools({ history: dummyHistory }, false, true);
	const localHistory = createLocalHistoryReadTools({ history: dummyHistory });
	const execTools = executiveReadTools(() => Effect.die("eval fixture"));

	const uiRender = coreLocal.find((t) => t.name === "ui_render");
	if (!uiRender) {
		push("change-5-size", "ui_render tool missing from coreLocal(presentation=true)");
	} else {
		const uiBytes = wireSchemaBytes([uiRender]);
		if (uiBytes > UI_RENDER_MAX_BYTES) {
			push(
				"change-5-size",
				`ui_render schema regressed to ${uiBytes} B (hard ceiling ${UI_RENDER_MAX_BYTES} B)`,
			);
		}
	}

	const viewImage = coreLocal.find((t) => t.name === "view_image");
	if (viewImage?.policy?.deferred !== true) {
		push("change-5-size", "view_image must remain deferred=true");
	}

	const cmText = await Effect.runPromise(codeModeSection());
	const cmBytes = bytes(cmText);
	if (cmBytes > CODE_MODE_MAX_BYTES) {
		push(
			"change-5-size",
			`codeModeSection regressed to ${cmBytes} B (hard ceiling ${CODE_MODE_MAX_BYTES} B)`,
		);
	}
	if (cmText.includes("fixture_") || cmText.includes("browser_")) {
		push("change-5-size", "codeModeSection leaked unmounted fixture_* or browser_* tools");
	}

	let total7SeatsBytes = 0;
	for (const [seat, cap] of Object.entries(SEAT_BYTE_CEILINGS) as [
		keyof typeof SEAT_BYTE_CEILINGS,
		{ readonly maxBytes: number; readonly maxResidentCount: number },
	][]) {
		const measured = await measureSeatResident(
			seat,
			coreStandard,
			coreErrand,
			coreLocal,
			execTools,
		);
		total7SeatsBytes += measured.wireBytes;
		if (measured.wireBytes > cap.maxBytes) {
			push(
				"change-5-size",
				`seat "${seat}" resident tools regressed to ${measured.wireBytes} B (hard ceiling ${cap.maxBytes} B)`,
			);
		}
		if (measured.count > cap.maxResidentCount) {
			push(
				"change-5-size",
				`seat "${seat}" resident tool count regressed to ${measured.count} (hard ceiling ${cap.maxResidentCount})`,
			);
		}
	}
	if (total7SeatsBytes > TOTAL_7_SEATS_MAX_BYTES) {
		push(
			"change-5-size",
			`7-seat total resident tools regressed to ${total7SeatsBytes} B (hard ceiling ${TOTAL_7_SEATS_MAX_BYTES} B)`,
		);
	}

	const checkpointTool = coreLocal.find((t) => t.name === "context_checkpoint");
	if (checkpointTool?.policy?.deferred !== true) {
		push("change-6-checkpoint", "context_checkpoint must be registered and deferred=true");
	}
	for (const hName of ["history_search", "history_read"] as const) {
		const ht = localHistory.find((t) => t.name === hName);
		if (ht?.policy?.deferred !== true) {
			push(
				"change-6-checkpoint",
				`${hName} must be registered in local history tools and deferred=true`,
			);
		}
	}

	const longOriginal = `START:${"x".repeat(12_000)}:END_MARKER`;
	const extracted = extractLosslessEntryText(
		JSON.stringify({ text: longOriginal }),
		longOriginal.slice(0, 100),
	);
	if (extracted !== longOriginal) {
		push("change-6-checkpoint", "extractLosslessEntryText lost bytes compared to payload_json");
	}
	if (!isHistoryMetaToolEntry("tool_call", JSON.stringify({ toolName: "history_search" }))) {
		push("change-6-checkpoint", "isHistoryMetaToolEntry failed to filter history_search self-echo");
	}
	const semanticHits = rankHistoryEntries(
		[
			{ id: 1, kind: "user", text: "Cafeteria lunch menu features soup and bread." },
			{ id: 2, kind: "user", text: "AWS monthly cost cap is $4,200 for analytics." },
		],
		"cloud spend ceiling",
		3,
	);
	if (semanticHits[0]?.entry !== 2) {
		push(
			"change-6-checkpoint",
			`meaning-based history search failed to rank entry #2 first (got ${String(semanticHits[0]?.entry)})`,
		);
	}
	const negativeHits = rankHistoryEntries(
		[{ id: 1, kind: "user", text: "Postgres migration completed Tuesday." }],
		"quantum flamingo spacecraft",
		3,
	);
	if (negativeHits.length !== 0) {
		push(
			"change-6-checkpoint",
			`negative history search returned ${negativeHits.length} spurious hits (expected 0)`,
		);
	}

	for (const role of [
		"mission",
		"assigned_staff",
		"leaf",
		"reviewer",
		"ops",
		"chief",
		"manager",
	] as const) {
		const m = executiveMount(role);
		if (!m?.includes("report_problem")) {
			push("change-7-problem", `seat "${role}" executiveMount is missing report_problem`);
		}
	}

	const workCreate = execTools.find((t) => t.name === "work_create");
	const workCreateProps = (
		workCreate?.parameters as {
			readonly properties?: Record<string, { readonly enum?: readonly string[] }>;
		}
	)?.properties;
	const reviewEnum = workCreateProps?.reviewPolicy?.enum ?? [];
	if (!reviewEnum.includes("independent") || !reviewEnum.includes("self_verified")) {
		push(
			"change-8-review",
			`work_create.reviewPolicy enum missing independent/self_verified (got ${JSON.stringify(reviewEnum)})`,
		);
	}

	const staffHire = execTools.find((t) => t.name === "staff_hire");
	if (!staffHire || !JSON.stringify(staffHire).includes("custom:")) {
		push(
			"change-9-org",
			"staff_hire tool schema/description does not document custom:<slug> roles",
		);
	}
	for (const topic of ["code", "security", "policy", "research", "contract", "message"] as const) {
		if (!quarantinedReaderInstructions.includes(topic)) {
			push("change-9-org", `quarantinedReaderInstructions missing general topic "${topic}"`);
		}
	}
	const helperPrompt = readFileSync(resolve(ROOT, "packages/agent/prompt/helper.md"), "utf8");
	if (/Checklist:/u.test(helperPrompt)) {
		push("change-9-org", "packages/agent/prompt/helper.md re-introduced rigid Checklist:");
	}
	const promptsSource = readFileSync(resolve(ROOT, "packages/agent/src/prompts.ts"), "utf8");
	if (promptsSource.includes("Delegate ops to Ops.")) {
		push(
			"change-9-org",
			"packages/agent/src/prompts.ts re-introduced rigid 'Delegate ops to Ops.'",
		);
	}
	const bundled = await Effect.runPromise(loadBundledSkills());
	for (const skill of bundled) {
		if (/^#{1,3}\s+Checklist\b/mu.test(skill.record.body)) {
			push(
				"change-9-org",
				`bundled skill "${skill.record.name}" re-introduced rigid Checklist heading`,
			);
		}
	}

	return findings;
}

if (import.meta.main) {
	const findings = await checkUnhobblingGuards();
	if (findings.length > 0) {
		for (const f of findings) console.error(`FAIL [${f.check}] ${f.message}`);
		process.exitCode = 1;
	} else {
		console.log(
			"eval-unhobbling: passed all hard size guards and contract checks (Changes 2, 5, 6, 7, 8, 9).",
		);
	}
}
