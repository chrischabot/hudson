import { existsSync, readFileSync } from "node:fs";
import { appendFile, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createInterface } from "node:readline";

const root = process.argv[2];
if (!root || process.argv[3] !== "app-server" || !process.argv.includes("--stdio"))
	throw new Error("Expected a test app-server");
const currentMode = () => readFileSync(join(root, "mode"), "utf8").trim();
let mode = currentMode();
const log = (value: object) =>
	appendFile(join(root, "calls"), `${JSON.stringify({ ...value, pid: process.pid })}\n`);
const send = (data: unknown) => process.stdout.write(`${JSON.stringify(data)}\n`);
const threadId = "demo-thread";
const notify = (method: string, params: object) =>
	send({ method, params: { threadId, ...params } });
let turnId = "";
let nextThread = 0;
let usageChecks = 0;
let revision = 0;
let voice = "glimmer";
const research = new Map<string, { thread: string; turn: string; source: string }>();
function finish(thread: string, turn: string, data: unknown) {
	notify("item/completed", {
		threadId: thread,
		turnId: turn,
		item: { type: "agentMessage", phase: "final_answer", text: JSON.stringify(data) },
	});
	notify("turn/completed", { threadId: thread, turn: { id: turn, status: "completed" } });
}
function inspect(
	task: { thread: string; turn: string; source: string },
	name: string,
	args: object,
	id: string,
) {
	research.set(id, task);
	send({
		method: "item/tool/call",
		id,
		params: {
			threadId: task.thread,
			turnId: task.turn,
			tool: name,
			arguments: args,
			callId: id,
			supportedResultFormat: "structuredContent",
		},
	});
}
const tool = (id: string, name: string, args: object, thread = threadId) =>
	send({
		method: "item/tool/call",
		id,
		params: {
			threadId: thread,
			turnId,
			tool: name,
			callId: id,
			arguments: args,
			supportedResultFormat: "structuredContent",
		},
	});
const note = { kind: "note", id: "source", color: "blue", x: 20, y: 60, text: "Cache" };
const changes = [
	note,
	{ kind: "note", id: "target", color: "green", x: 460, y: 60, text: "Origin" },
	{ kind: "arrow", id: "request", color: "amber", from: "source", to: "target", text: "miss" },
	{ kind: "focus", id: "request" },
];
const end = () => {
	const message = (text: string, phase = "final_answer", turn = turnId) =>
		notify("item/completed", {
			turnId: turn,
			item: { type: "agentMessage", phase, text },
		});
	if (turnId === "Interrupt") message("Abandoned investigation");
	if (turnId === "Compare") message("A second version of the same answer");
	if (turnId === "Highlight") {
		message("Look at the difference.");
		message("Stale reply", "final_answer", "Compare");
		message("Checking the arrow", "commentary");
	}
	if (turnId === "Refocus") message(`secret=${"x".repeat(30)}`);
	if (turnId === "Readback") message("Read this aloud.");
	notify("turn/completed", { turn: { id: turnId, status: "completed" } });
};
const waitForFile = async (name: string) => {
	const file = join(root, name);
	const until = Date.now() + 11000;
	while (!existsSync(file) && Date.now() < until) await Bun.sleep(15);
	return readFile(file, "utf8");
};
await log({
	mode,
	started: true,
	secretInChild: Object.keys(process.env).some((key) => /API_KEY|^CODEX_HOME$|^OPENAI_/u.test(key)),
});
for await (const line of createInterface({ input: process.stdin })) {
	const { method, id, params, result } = JSON.parse(line);
	mode = currentMode();
	const answer = (data: unknown) => send({ id, result: data });
	if (method) await log({ mode, method });
	if (method === "initialize") answer({});
	if (method === "initialized")
		send({ method: "account/updated", params: { authMode: "chatgpt", planType: "plus" } });
	if (method === "config/read") {
		const features = Object.fromEntries(
			process.argv.flatMap((key, i) => (key === "--disable" ? [[process.argv[i + 1], false]] : [])),
		);
		answer({
			config: {
				model_provider: "openai",
				features,
				mcp_servers: {
					project: { enabled: !process.argv.includes("mcp_servers.project.enabled=false") },
				},
				...(mode === "ws-override"
					? { experimental_realtime_ws_base_url: "wss://unexpected.invalid" }
					: {}),
				...(mode === "override" ? { openai_base_url: "https://unexpected.invalid" } : {}),
			},
		});
	}
	if (method === "account/read")
		answer({
			account: {
				type: mode === "key" ? "apiKey" : "chatgpt",
				planType:
					mode === "metered"
						? "self_serve_business_usage_based"
						: mode === "no-plan"
							? undefined
							: "plus",
			},
		});
	if (method === "account/rateLimits/read")
		answer({
			accountId: mode === "missing-account" ? null : "included-account",
			ordinaryUsageAllowed:
				mode === "unknown" ? null : mode !== "over" && (mode !== "depleted" || ++usageChecks === 1),
			rateLimits: {
				primary: { usedPercent: mode === "low" ? 95 : 42 },
				credits: { balance: "10" },
			},
		});
	if (method === "account/voiceSettings/read")
		answer({
			selected: voice,
			voices: [
				{ voice: "glimmer", name: "Glimmer", accent: "English (United States)" },
				{ voice: "ivy", name: "Ivy", accent: "English (United Kingdom)" },
			],
		});
	if (method === "account/voiceSettings/write") {
		voice = params.voice;
		await log({ accountVoice: voice });
		answer({});
	}
	if (method === "model/list")
		answer({
			data: [
				{ model: "alternate", isDefault: false, hidden: false },
				{ model: "hidden", isDefault: true, hidden: true },
				{ model: "plan-default", isDefault: mode !== "no-default", hidden: false },
				{
					model: "plan-realtime",
					isDefault: false,
					hidden: false,
					outputModalities: ["audio"],
				},
			],
		});
	if (method === "thread/start") {
		if (mode === "spent") {
			notify("account/rateLimits/updated", { rateLimits: { credits: { balance: "9.95" } } });
			continue;
		}
		await log({
			mode,
			model: params.model,
			isolated:
				params.ephemeral === true &&
				params.allowProviderModelFallback === false &&
				params.approvalPolicy === "never" &&
				params.sandbox === "read-only" &&
				params.modelProvider === "openai" &&
				params.environments?.length === 0 &&
				process.argv.includes("mcp_servers.project.enabled=false"),
			tools: params.dynamicTools.map((t: { name: string }) => t.name),
		});
		answer({
			model: mode === "rerouted" ? "other" : params.model,
			modelProvider: params.modelProvider,
			thread: { id: nextThread++ === 0 ? threadId : `agent-${nextThread}`, ephemeral: true },
		});
	}
	if (method === "thread/realtime/start") {
		await log({
			mode,
			voice: "model" in params ? params.model : "configured by Codex",
			transport: params.transport.type,
			patient: params.prompt.includes("Allow long pauses"),
			visuals: params.transport.sdp.includes("m=video "),
			version: params.version,
			startup: params.includeStartupContext,
			managed: params.clientManagedHandoffs,
		});
		answer({});
		notify("thread/realtime/started", { version: "v3" });
		await writeFile(join(root, "offer"), params.transport.sdp);
		notify("thread/realtime/sdp", { sdp: await waitForFile("answer") });
		if (mode === "caption") {
			await waitForFile("caption");
			notify("thread/realtime/transcript/done", { role: "assistant", text: "Ready to draw." });
		}
	}
	if (method === "thread/realtime/appendText") {
		await log({ live: params.text, role: params.role });
		if (params.role === "user" && params.text.includes("End included usage")) {
			notify("account/rateLimits/updated", {
				ordinaryUsageAllowed: false,
				rateLimits: { primary: { usedPercent: 41 } },
			});
			continue;
		}
		answer({});
	}
	if (method === "thread/realtime/appendSpeech") {
		await log({ spoken: params.text });
		if (turnId === "Readback") {
			send({ id, error: { code: -32601, message: "Speech unavailable" } });
			continue;
		}
		answer({});
		notify("thread/realtime/transcript/done", { role: "assistant", text: params.text });
	}
	if (method === "thread/unsubscribe" || method === "turn/interrupt") {
		answer({});
		if (method === "turn/interrupt")
			finish(params.threadId, params.turnId, { summary: "Late response", citations: ["E1"] });
	}
	if (method === "turn/start" && params.threadId !== threadId) {
		const thread = params.threadId;
		const data = JSON.parse(params.input[0].text);
		const turn = thread + (data.findings ? "-settle" : "-start");
		answer({ turn: { id: turn, status: "inProgress" } });
		notify("turn/started", { threadId: thread, turn: { id: turn, status: "inProgress" } });
		if (data.findings) {
			await log({ mode, thread, findings: data.findings, diagram: data.diagram });
			const summary = data.findings.map((r: { summary: string }) => r.summary).join(" ");
			if (data.diagram) {
				if (turnId === "Interrupt") await waitForFile("proceed");
				finish(thread, turn, {
					summary,
					path: [data.findings[0].summary, "difference", data.findings[1].summary],
				});
			} else finish(thread, turn, { summary });
		} else {
			const task = { thread, turn, source: data.source };
			await log({ mode, thread, assignment: data.source, question: turnId, initial: data.initial });
			if (["Compare", "Interrupt", "Records", "Solo"].includes(turnId)) {
				const evidence = data.initial?.find((item: { excerpt: string }) =>
					item.excerpt.includes(data.source === "project" ? "refund window" : "refundDays"),
				);
				const days = evidence?.excerpt.match(
					data.source === "project" ? /window is (\d+)/u : /refundDays = (\d+)/u,
				)?.[1];
				finish(thread, turn, {
					summary: days ? `${data.source} ${days} days` : "No evidence",
					citations: days ? [evidence.evidenceId] : [],
					...(data.diagram ? { path: ["Refund window", "closes after", `${days} days`] } : {}),
				});
				continue;
			}
			if (turnId === "Cancel") continue;
			if (data.source === "project")
				inspect(
					task,
					"search_sources",
					turnId === "Previous"
						? { query: "counter sample", filter: "missions/" }
						: { query: "agreed expiry", filter: "work/" },
					`agreed-${thread}`,
				);
			else inspect(task, "list_sources", {}, `paths-${thread}`);
		}
		continue;
	}
	if (method === "turn/start") {
		const text = params.input[0].text;
		answer({ turn: { id: text, status: "inProgress" } });
		if (text === "Limit") {
			notify("account/rateLimits/updated", { rateLimits: { primary: { usedPercent: 95 } } });
			continue;
		}
		turnId = text;
		notify("turn/started", { turn: { id: turnId, status: "inProgress" } });
		if (text === "Readback") {
			end();
			continue;
		}
		if (text === "Draw") {
			tool("foreign", "read_whiteboard", {}, "other");
			tool("unread", "draw_whiteboard", { revision: 0, changes });
		}
		if (text === "Extend" || text === "Reapply") {
			const connector = {
				kind: "arrow",
				id: "later",
				from: "step-1",
				to: "future",
				text: "Then",
			};
			const extra = { ...note, id: "future", text: "Manual review", x: 440, y: 180 };
			if (text === "Extend") {
				tool("overwrite", "draw_whiteboard", {
					revision: 3,
					changes: [
						{ ...extra, id: "step-0" },
						{ ...connector, to: "step-0" },
					],
				});
				tool("rewrite-link", "draw_whiteboard", {
					revision: 3,
					changes: [extra, { ...connector, id: "link-0" }],
				});
			}
			tool(`add-${text}`, "draw_whiteboard", {
				revision: 3,
				changes: [extra, connector, { kind: "focus", id: null }],
			});
		} else if (text === "Highlight") {
			tool("blind-change", "draw_whiteboard", { revision: 1, changes: [note] });
			tool("direct-focus", "draw_whiteboard", {
				revision: 1,
				changes: [{ kind: "focus", id: "link-0" }],
			});
		} else if (text === "Refocus") {
			tool("stale-focus", "draw_whiteboard", {
				revision: 1,
				changes: [{ kind: "focus", id: "step-0" }],
			});
		} else if (["Compare", "Interrupt", "Records", "Solo", "NoAccess"].includes(text)) {
			tool(`quick-${turnId}`, "investigate_project", {
				question: "What is the refund window?",
				terms: ["refundDays", "refund window"],
				source:
					text === "Records" || text === "Solo"
						? "project"
						: text === "NoAccess"
							? "folder"
							: "both",
				diagram: text !== "Records",
			});
		} else tool(`read-${text}`, "read_whiteboard", {});
	}
	if (method === "thread/realtime/stop") {
		answer({});
		await log({ mode, stopped: true });
	}
	if (!method && typeof id === "string") {
		await log({
			mode,
			id,
			ok: result?.success,
			selected: result?.structuredContent?.selected,
			context: result?.structuredContent?.sharedContext,
		});
		if (id.startsWith("quick-")) {
			await log({ mode, question: turnId, answer: result.structuredContent });
			if (result.structuredContent?.drawn)
				tool("duplicate", "draw_whiteboard", {
					revision: result.structuredContent.revision,
					changes,
				});
			else end();
			continue;
		}
		if (
			id === "duplicate" ||
			id === "direct-focus" ||
			id === "stale-focus" ||
			id.startsWith("add-")
		)
			end();
		const task = research.get(id);
		if (task) {
			const data = result?.structuredContent;
			await log({ mode, id, source: task.source, data });
			const { thread, turn } = task;
			if (id.startsWith("paths-"))
				inspect(task, "read_source", { path: "../outside.ts", line: 1 }, `escape-${thread}`);
			else if (id.startsWith("escape-"))
				inspect(task, "read_source", { path: "settings.ts", line: 1 }, `sensitive-${thread}`);
			else if (id.startsWith("sensitive-"))
				inspect(task, "draw_whiteboard", { revision, changes }, `worker-edit-${thread}`);
			else if (id.startsWith("worker-edit-"))
				inspect(task, "read_source", { path: "src/expiry.ts", line: 2 }, `file-${thread}`);
			else {
				const evidence = data?.hits?.[0] ?? data;
				finish(thread, turn, {
					summary: evidence?.excerpt ?? "No excerpt",
					citations: turnId === "Invent" ? ["E999"] : [evidence?.evidenceId ?? "E1"],
				});
			}
			continue;
		}
		if (
			[
				"read-Check",
				"read-Cancel",
				"read-Invent",
				"read-Disabled",
				"read-Again",
				"read-Previous",
				"read-Partial",
			].includes(id)
		) {
			revision = result.structuredContent.revision;
			tool(`investigate-${turnId}`, "investigate_project", {
				source: turnId === "Previous" ? "project" : "both",
				diagram: false,
				question:
					turnId === "Previous"
						? "What did the earlier worker find?"
						: "What expiry did we agree and what do we use?",
			});
		}
		if (id === "read-Point" && result.structuredContent.lastFinding) {
			tool("investigated-Point", "draw_whiteboard", {
				revision: result.structuredContent.revision,
				changes: [
					{ ...note, id: "test", x: 460, text: "Checkout test" },
					{ ...note, id: "worker", x: 220, y: 250, text: "Worker report" },
					{
						kind: "arrow",
						id: "source-link",
						color: "blue",
						from: "worker",
						to: "source",
						text: "result",
					},
					{
						kind: "arrow",
						id: "test-link",
						color: "blue",
						from: "test",
						to: "worker",
						text: "measured",
					},
					{ kind: "focus", id: "worker" },
				],
			});
		}
		if (id === "read-Mark" && result.structuredContent.lastFinding)
			tool("investigated-Mark", "draw_whiteboard", {
				revision: result.structuredContent.revision,
				changes: [
					{ ...note, id: "marker", x: 860, y: 180, text: "One minute later" },
					{ kind: "focus", id: "marker" },
				],
			});
		if (id === "read-Explain") {
			const finding = result.structuredContent.lastFinding;
			await log({ mode, previous: finding?.missionId ?? null });
			if (finding)
				tool("investigated-Explain", "draw_whiteboard", {
					revision: result.structuredContent.revision,
					changes: [{ ...note, text: `Earlier evidence • ${finding.message.slice(0, 145)}` }],
				});
			else end();
		}
		if (id.startsWith("investigate-")) {
			await log({ mode, answer: result.structuredContent, question: turnId });
			if (result.success) {
				tool(`investigated-${turnId}`, "draw_whiteboard", {
					revision,
					changes: [{ ...note, text: result.structuredContent.message.slice(0, 160) }],
				});
			} else if (turnId === "Invent")
				tool("investigated-invented", "draw_whiteboard", { revision, changes });
			else if (turnId === "Cancel") tool("abandoned", "draw_whiteboard", { revision, changes });
			else end();
		}
		if (id.startsWith("investigated-") || id === "abandoned") end();
		if (id === "read-Draw") {
			const revision = result.structuredContent.revision;
			tool("stale", "draw_whiteboard", { revision: revision + 1, changes });
			tool("invalid", "draw_whiteboard", {
				revision,
				changes: [
					note,
					{ kind: "arrow", color: "slate", from: "source", to: "absent", id: "bad", text: "" },
				],
			});
			tool("draw", "draw_whiteboard", { revision, changes });
		}
		if (id === "draw") {
			notify("thread/realtime/transcript/delta", { role: "assistant", delta: "On a " });
			notify("thread/realtime/transcript/done", {
				role: "assistant",
				text: "On a miss the cache asks the origin.",
			});
			end();
		}
		if (id === "read-Wait") {
			await waitForFile("continue");
			tool("late", "draw_whiteboard", {
				revision: result.structuredContent.revision,
				changes: [{ kind: "remove", id: "source" }],
			});
		}
		if (id === "late") end();
		if (id === "read-Point")
			tool("zoom", "draw_whiteboard", {
				revision: result.structuredContent.revision,
				changes: [{ kind: "focus", id: "target" }],
			});
		if (id === "zoom") end();
	}
}
await log({ mode, exited: true });
