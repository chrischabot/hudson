import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import {
	array,
	asRow,
	CheckFailed,
	fail,
	type Row,
	receiptDiagnostic,
	verificationEntries,
	verificationOwner,
} from "./verification-owner.ts";

let model = process.env.HUDSON_LIVE_AGENT_MODEL?.trim() ?? "";
const cases = [
	"files",
	"edit",
	"git",
	"terminal",
	"code",
	"vision",
	"history",
	"web",
	"structured",
	"search",
	"docs",
];
const page = "https://www.iana.org/help/example-domains";
const docs = "openaiDeveloperDocs__search_openai_docs";
const check = "é — 東京 🧭";
const terminalCommand = 'read -r word && test "$word" = release && cat example.txt';
type Owner = Awaited<ReturnType<typeof verificationOwner>>;

function invoked(tool: Row) {
	if (tool.name !== "call_tool") return String(tool.name);
	return String(asRow(JSON.parse(String(tool.argumentsJson))).name);
}

function verifyTerminal(calls: Row[], results: Row[], reference: string) {
	if (calls.map((call) => call.name).join(",") !== "exec_command,write_stdin,write_stdin,read")
		fail("Expected a command, one write, an exit check and a saved command output read.");
	const args = (index: number) => asRow(JSON.parse(String(calls[index]?.argumentsJson)));
	const receipt = (index: number) =>
		asRow(asRow(results.find((r) => r.callId === calls[index]?.callId)?.result).structured);
	const start = receipt(0);
	const write = receipt(1);
	const exit = receipt(2);
	if (
		args(0).cmd !== terminalCommand ||
		args(0).yield_time_ms !== 250 ||
		start.state !== "running" ||
		typeof start.wallTimeSeconds !== "number" ||
		start.wallTimeSeconds < 0.1 ||
		typeof start.sessionId !== "number" ||
		typeof start.commandId !== "string" ||
		!start.commandId
	)
		fail("The terminal did not start the requested command and report its initial wait.");
	if (
		args(1).chars !== "release\n" ||
		args(2).chars !== "" ||
		![1, 2].every(
			(index) =>
				args(index).session_id === start.sessionId &&
				receipt(index).sessionId === start.sessionId &&
				receipt(index).commandId === start.commandId &&
				receipt(index).interruptedBeforeWrite !== true,
		) ||
		exit.state !== "exited" ||
		exit.exitCode !== 0 ||
		exit.bytes !== Buffer.byteLength(reference) ||
		[start.output, write.output, exit.output].join("") !== reference
	)
		fail("The terminal did not deliver the expected input and complete output in one session.");
	if (args(3).path !== `cmd:${start.commandId}`)
		fail("Expected to read the saved command output from the same session.");
}

async function exercise(owner: Owner, profileId: string, name: string) {
	const { call, home } = owner;
	const { threadId } = await call("thread.create", {
		kind: "direct",
		title: `Hudson verification ${name}`,
		inferenceProfileId: profileId,
	});
	if (typeof threadId !== "string" || !/^thr_[A-Za-z0-9]{26}$/u.test(threadId))
		fail("Hudson did not create a disposable thread.");
	const workspace = join(home, "threads", threadId, "workspace");
	const marker = crypto.randomUUID().slice(0, 12);
	const reference = `Check: ${check}\nKey: ${marker}\nFooter: complete\n`;
	const notes = new Map<string, number>();
	const cacheBreaks: {
		reason: string;
		inputTokens: number;
		cachedTokens: number;
		previousInputTokens?: number;
		cacheKeyPresent?: boolean;
	}[] = [];
	const tools: string[] = [];
	const durations: number[] = [];
	const resultMs: number[] = [];
	let hostedSearches = 0;
	let active = false;
	const entries = () => verificationEntries(call, threadId);

	async function turn(prompt: string, required: string[], optional: string[] = []) {
		const before = (await entries()).length;
		const start = performance.now();
		active = true;
		await call("thread.submit", { threadId, text: prompt });
		while (performance.now() - start < 120_000) {
			const events = (await entries()).slice(before);
			const end = events.find((e) => asRow(e.payload).kind === "run_end");
			if (!end) {
				await Bun.sleep(200);
				continue;
			}
			active = false;
			durations.push(Math.round(performance.now() - start));
			if (asRow(end.payload).outcome !== "done") {
				const { outcome, errorCode, code, message } = asRow(end.payload);
				fail(`The turn ended as ${JSON.stringify({ outcome, errorCode, code, message })}.`);
			}
			const assistants = events.filter((e) => e.kind === "assistant").map((e) => asRow(e.payload));
			if (!assistants.length || !assistants.every((a) => a.modelId === model))
				fail(`The native agent did not use ${model} throughout.`);
			const calls = assistants.flatMap((a) => array(a.toolCalls));
			const actions = calls.map(invoked);
			for (const event of events.filter((e) => e.kind === "notice" && e !== end)) {
				const {
					kind: type,
					reason,
					inputTokens,
					cachedTokens,
					previousInputTokens,
					cacheKeyPresent,
				} = asRow(event.payload);
				const kind = String(type);
				notes.set(kind, (notes.get(kind) ?? 0) + 1);
				if (
					kind === "cache_break" &&
					typeof reason === "string" &&
					/^(?:prefix_changed|model_change|cache_expired|aborted_rerun|new_epoch|unexplained)$/u.test(
						reason,
					) &&
					typeof inputTokens === "number" &&
					typeof cachedTokens === "number"
				)
					cacheBreaks.push({
						reason,
						inputTokens,
						cachedTokens,
						...(typeof previousInputTokens === "number" ? { previousInputTokens } : {}),
						...(typeof cacheKeyPresent === "boolean" ? { cacheKeyPresent } : {}),
					});
			}
			const results = events.filter((e) => e.kind === "tool_result").map((e) => asRow(e.payload));
			tools.push(...actions);
			const ids = new Set<string>();
			for (const receipt of results) {
				const { category: status } = receiptDiagnostic(receipt);
				if (status !== "ok") {
					const action = actions[calls.findIndex((call) => call.callId === receipt.callId)];
					const label =
						action && (required.includes(action) || optional.includes(action))
							? action
							: "unexpected or nested tool";
					fail(`Result from ${label} reported ${status}.`);
				}
				if (typeof receipt.callId !== "string" || !receipt.callId || ids.has(receipt.callId))
					fail("Invalid or duplicate tool receipt.");
				ids.add(receipt.callId);
			}
			if (new Set(calls.map((c) => c.callId)).size !== calls.length)
				fail("Repeated model call ID.");
			for (const entry of events.filter((event) => event.kind === "assistant")) {
				for (const tool of array(asRow(entry.payload).toolCalls)) {
					const matched = events.filter(
						(e) => e.kind === "tool_result" && asRow(e.payload).callId === tool.callId,
					);
					const time = matched[0]?.createdMs;
					if (
						typeof tool.callId !== "string" ||
						matched.length !== 1 ||
						asRow(matched[0]?.payload).toolName !== tool.name ||
						typeof time !== "number" ||
						typeof entry.createdMs !== "number" ||
						time < entry.createdMs
					)
						fail("Missing, duplicate or mistimed tool result.");
					resultMs.push(time - entry.createdMs);
				}
			}
			const nested = results.filter((r) => !calls.some((c) => c.callId === r.callId));
			if (name === "code") {
				const parent = calls[0];
				if (
					calls.length !== 1 ||
					nested.length !== 1 ||
					nested[0]?.toolName !== "read" ||
					nested[0]?.runId !== `exec:${parent?.callId}` ||
					!JSON.stringify(nested[0]?.result).includes(marker)
				)
					fail("The Code Mode read receipt did not match the parent call and file.");
			} else if (nested.length) {
				if (
					nested.some(
						(result) =>
							!calls.some((call) => call.name === "exec" && result.runId === `exec:${call.callId}`),
					)
				)
					fail("A tool result had no matching model call or Code Mode parent.");
				fail("The model used Code Mode where the journey requires direct tool calls.");
			}
			if (!required.every((tool) => actions.includes(tool))) fail("Missing required tool call.");
			if (!actions.every((tool) => required.includes(tool) || optional.includes(tool)))
				fail("Unexpected tool call.");
			const text = calls.map((call) => {
				const receipt = results.find((entry) => entry.callId === call.callId);
				return array(asRow(receipt?.result).content)
					.map((block) => block.text)
					.join("");
			});
			const requireContent = (tool: string, expected: string[]) => {
				const found = text.some(
					(body, index) =>
						actions[index] === tool && expected.every((value) => body.includes(value)),
				);
				if (!found) fail(`Missing expected content in the ${tool} result.`);
			};
			const answer = String(assistants.at(-1)?.text ?? "").trim();
			if (name === "terminal") verifyTerminal(calls, results, reference);
			if (name === "docs") {
				if (actions.join(",") !== `tool_search,${docs}`)
					fail("Expected discovery followed by one documentation lookup.");
				const args = asRow(asRow(JSON.parse(String(calls[1]?.argumentsJson))).arguments);
				if (args.query !== "Responses API" || args.limit !== 1)
					fail("Expected one result for the requested documentation query.");
				requireContent("tool_search", [docs]);
				const result = asRow(results.find((entry) => entry.callId === calls[1]?.callId)?.result);
				let hits = array(asRow(result.structured).hits);
				if (!hits.length) {
					try {
						hits = array(asRow(JSON.parse(text[1] ?? "")).hits);
					} catch {
						fail("The documentation lookup returned no readable hits.");
					}
				}
				const url = hits[0]?.url;
				if (
					typeof url !== "string" ||
					!url.startsWith("https://developers.openai.com/") ||
					answer !== url
				)
					fail(
						"The answer must contain the complete first documentation URL, including its fragment.",
					);
			}
			if (name === "files") {
				requireContent("tool_search", ["list_files"]);
				requireContent("list_files", ["example.txt"]);
				requireContent("grep", [`Key: ${marker}`]);
				requireContent("read", reference.trimEnd().split("\n"));
			}
			if (name === "edit") {
				const readAt = (index: number, file: string, expected: string) => {
					const call = calls[index];
					if (call?.name !== "read") return false;
					const { path } = asRow(JSON.parse(String(call.argumentsJson)));
					return (
						typeof path === "string" &&
						resolve(workspace, path) === join(workspace, file) &&
						text[index]?.includes(expected)
					);
				};
				if (
					actions.indexOf("read") >= actions.indexOf("apply_patch") ||
					!readAt(actions.indexOf("read"), "example.txt", `Key: ${marker}`)
				)
					fail("Missing source read of example.txt before the patch.");
				if (
					actions.lastIndexOf("read") <= actions.lastIndexOf("apply_patch") ||
					!readAt(actions.lastIndexOf("read"), "result.txt", marker)
				)
					fail("Missing readback of result.txt after the patch.");
			}
			if (name === "git") {
				if (
					calls.map((call) => call.name).join(",") !== "tool_search,call_tool,call_tool" ||
					actions.join(",") !== required.join(",")
				)
					fail("Expected discovery followed by direct status and diff calls.");
				const diff = asRow(JSON.parse(String(calls[2]?.argumentsJson)));
				const { scope, paths } = asRow(diff.arguments);
				if (
					scope !== "working" ||
					!Array.isArray(paths) ||
					paths.length !== 1 ||
					paths[0] !== "example.txt"
				)
					fail("Expected only the working diff of example.txt.");
				requireContent("tool_search", ["workspace_status", "workspace_diff"]);
				requireContent("workspace_status", ["example.txt"]);
				requireContent("workspace_diff", [
					"example.txt",
					"-Before",
					`+Check: ${check}`,
					`+Key: ${marker}`,
				]);
			}
			return {
				answer,
				proof: JSON.stringify(results.filter((r) => !nested.includes(r))),
				requireContent,
				actions,
			};
		}
		return fail("No final response within 120 seconds.");
	}
	try {
		if (["files", "edit", "git", "terminal", "code", "vision"].includes(name)) {
			await mkdir(workspace, { recursive: true });
			if (name === "vision") {
				await writeFile(
					join(workspace, "sample.png"),
					await readFile(join(import.meta.dir, "../apps/web/public/icons/icon-192.png")),
					{ flag: "wx", mode: 0o600 },
				);
			} else {
				const file = join(workspace, "example.txt");
				await writeFile(file, name === "git" ? "Before\n" : reference, { flag: "wx", mode: 0o600 });
				if (name === "git") {
					await Bun.$`git init --quiet --template= && git add -- example.txt && git -c user.name=Hudson -c user.email=verification@example.invalid commit --quiet --no-gpg-sign -m "Record original file"`
						.cwd(workspace)
						.env({
							PATH: process.env.PATH ?? "/usr/bin:/bin",
							HOME: workspace,
							GIT_CONFIG_NOSYSTEM: "1",
							GIT_CONFIG_GLOBAL: "/dev/null",
						})
						.quiet();
					await writeFile(file, reference);
				}
			}
		}
		if (name === "files" || name === "code" || name === "git") {
			const { answer, proof } =
				name === "files"
					? await turn(
							"Only in this workspace, find list_files via tool_search and call it via call_tool. Then use standalone grep to locate the Key line and read to read all of example.txt, including its footer. Give the exact Key and Check lines. No shell, exec or other actions.",
							["tool_search", "list_files", "grep", "read"],
						)
					: name === "git"
						? await turn(
								'Make exactly three direct function calls. First use tool_search with query "select:workspace_status,workspace_diff". Then use call_tool for workspace_status and call_tool for workspace_diff with scope "working" and paths ["example.txt"]. Return the exact added Check and Key lines. Do not use exec, Code Mode, shell commands or any other tools.',
								["tool_search", "workspace_status", "workspace_diff"],
							)
						: await turn(
								'Run just one exec Code Mode call using this source: const f=await tools.read({path:"example.txt"}); return f.text; Give the exact Key and Check lines. Do not use commands or other tools.',
								["exec"],
							);
			if (![marker, check].every((value) => answer.includes(value) && proof.includes(value)))
				fail("The unique marker and Unicode line did not round-trip.");
		} else if (name === "terminal") {
			const { answer, requireContent } = await turn(
				`Only in this workspace, test an interactive command with these four sequential direct calls. First use exec_command with yield_time_ms 250 and exactly this cmd: ${terminalCommand}\nSecond use write_stdin on that session with chars "release\\n" (one newline) and yield_time_ms 5000. Third use write_stdin on the same session with empty chars and yield_time_ms 5000 to confirm exit, even if the previous reply already said exited. Fourth use read on the cmd: reference from that exit result. Return the exact Check and Key lines. No other tools or actions.`,
				["exec_command", "write_stdin", "read"],
			);
			requireContent("read", reference.trimEnd().split("\n"));
			if (![marker, check].every((value) => answer.includes(value)))
				fail("The terminal response lost the marker or Unicode line.");
		} else if (name === "edit") {
			const { answer } = await turn(
				"Read example.txt. Use apply_patch to create result.txt containing only the Key value with a final newline. Read result.txt back. Do not run commands, delegate, or touch other files. Answer with the Key value.",
				["read", "apply_patch"],
				["update_plan"],
			);
			if (
				!answer.includes(marker) ||
				(await readFile(join(workspace, "result.txt"), "utf8")) !== `${marker}\n` ||
				(await readFile(join(workspace, "example.txt"), "utf8")) !== reference
			)
				fail("File readback or source preservation failed.");
		} else if (name === "vision") {
			const { answer } = await turn(
				"Only use read on sample.png. Name the colour at its very centre, the shape and colour around it and the colour of the background.",
				["read"],
			);
			if (
				!/orange|rust|terra.?cotta|brown|copper|ochre/iu.test(answer) ||
				!/black|dark/iu.test(answer) ||
				!/cream|ivory|white|beige/iu.test(answer)
			)
				fail("The image answer did not match the fixture palette.");
		} else if (name === "history") {
			const value = `Tokyo 東京 🧭 ${marker}`;
			await turn(
				`The identifier for the meridian project marker is exactly [${value}]. Respond only Recorded. Use no tools and store nothing outside this chat.`,
				[],
			);
			const saved = await turn(
				"Use tool_search and call_tool for context_checkpoint exactly once. Use only this summary, without the earlier value, 'The previous test note is in archived thread history. Wait for a recall request.' Then output exactly the single word 'Checkpointed' with no punctuation. Do not use any other tools or actions.",
				["tool_search", "context_checkpoint"],
			);
			if (
				saved.actions.length !== 2 ||
				saved.answer !== "Checkpointed" ||
				!saved.proof.includes("Context checkpoint saved") ||
				saved.proof.includes(marker)
			)
				fail("The active request, checkpoint receipt or invocation count was wrong.");
			const recovered = await turn(
				"Use tool_search to find history_search and history_read. Search this thread for 'meridian project marker' with history_search, then use history_read on the matching numbered original note. Answer with only the identifier inside the brackets. Use no other tools.",
				["tool_search", "history_search", "history_read"],
			);
			recovered.requireContent("history_read", [value]);
			if (recovered.answer !== value) fail("Archived Unicode recall differed from the original.");
		} else if (name === "search") {
			const { answer } = await turn(
				"Use only hosted web search to find the official IANA Example Domains page. Return just its title and URL. Do not use local tools or delegate.",
				[],
			);
			const records = array(
				(await call("audit.query", { thread: threadId, kind: "action", limit: 50 })).records,
			);
			hostedSearches = records.filter((record) => {
				const action = asRow(record.action);
				return (
					record.outcome === "done" &&
					action.route === "hosted" &&
					action.tool === "web_search" &&
					/^[0-9a-f]{64}$/u.test(String(action.argsDigest))
				);
			}).length;
			if (!answer.includes(page) || hostedSearches === 0)
				fail("Missing public URL or completed hosted search audit record.");
		} else if (name === "web" || name === "structured") {
			const tool = name === "web" ? "web_fetch" : "web_structured";
			const { answer, requireContent } = await turn(
				`Use tool_search and call_tool to call ${tool} on ${page}. ${name === "web" ? "Use markdown format and return the heading, first RFC link label and destination." : "Return the status and URL it reports."} No other actions.`,
				["tool_search", tool],
			);
			const expected =
				name === "web"
					? ["Example Domains", "Special-Use Domain Names", "https://www.iana.org/go/rfc6761"]
					: ["200", page];
			requireContent(tool, expected);
			if (!expected.every((value) => answer.includes(value)))
				fail("The web response and answer did not agree with the reference page.");
		} else if (name === "docs") {
			await turn(
				`Use tool_search for select:${docs} and then call it via call_tool with query "Responses API" and limit 1. Return only the first hit's complete URL as plain text, including any #fragment. Only this documentation service. No other actions.`,
				["tool_search", docs],
			);
		}
		return {
			name,
			model,
			turnMs: durations,
			tools,
			resultMs,
			hostedSearches,
			notices: Object.fromEntries(notes),
			...(cacheBreaks.length ? { cacheBreaks } : {}),
		};
	} finally {
		if (active)
			await call("thread.interrupt", { thread: threadId, queue: "withdraw" }).catch(
				() => undefined,
			);
		await call("thread.delete", { threadId }).catch(() =>
			fail(`Could not remove verification thread ${threadId}.`),
		);
	}
}

async function verify() {
	const { values } = parseArgs({
		args: process.argv.slice(2),
		options: { live: { type: "boolean" }, profile: { type: "string" }, only: { type: "string" } },
	});
	if (values.live !== true)
		fail(
			"Use --live to spend signed-in ChatGPT plan quota in disposable Hudson chats. Optional --only accepts comma-separated case names.",
		);
	const selected = values.only?.split(",") ?? cases;
	if (
		!selected.length ||
		!selected.every((name) => cases.includes(name)) ||
		new Set(selected).size !== selected.length
	)
		fail(`Choose each case once from ${cases.join(", ")}.`);
	const owner = await verificationOwner();
	const profiles = array((await owner.call("inference.profiles.list")).profiles).filter(
		(profile) => profile.kind === "siwc",
	);
	const chosen = values.profile
		? profiles.find((p) => p.profileId === values.profile)
		: (profiles.find((p) => p.defaultProfile === true) ??
			(profiles.length === 1 ? profiles[0] : undefined));
	if (typeof chosen?.profileId !== "string")
		fail("Select one signed-in ChatGPT profile with --profile.");
	if (
		chosen.connection !== "connected" ||
		chosen.planUsage !== "enabled" ||
		chosen.admission !== "ok" ||
		asRow(chosen.limit).state !== "ok"
	)
		fail("The selected ChatGPT plan is not ready for live inference.");
	const profileId = chosen.profileId;
	const catalog = await owner.call("inference.models.list", { profileId });
	const roles = array((await owner.call("inference.policy.get")).roles);
	model ||= String(asRow(roles.find(({ role }) => role === "conversation")?.model).slug);
	if (catalog.status !== "live" || !array(catalog.models).some((entry) => entry.slug === model))
		fail(`${model} is unavailable in the current model catalogue.`);
	if (
		selected.includes("search") &&
		asRow((await owner.call("host.settings.get")).settings)["capabilities.web.hosted_search"] !==
			true
	)
		fail("Hosted web search is disabled on this host.");
	const warnings: string[] = [];
	for (const name of selected) {
		try {
			const summary = await exercise(owner, profileId, name);
			console.log(JSON.stringify(summary));
			const notices = Object.keys(summary.notices);
			if (notices.length) warnings.push(`${name} (${notices.join(", ")})`);
		} catch (error) {
			const reason =
				error instanceof CheckFailed
					? error.message
					: "The installed agent did not complete the requested check.";
			fail(`${name} failed. ${reason}`);
		}
	}
	if (warnings.length) fail(`Unexpected notices in completed turns: ${warnings.join(", ")}.`);
}
await verify().catch((error: unknown) => {
	console.error(
		error instanceof CheckFailed
			? error.message
			: "Check the arguments, running daemon and signed-in profile.",
	);
	process.exitCode = 1;
});
