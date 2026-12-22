import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import {
	type BoardInvestigation,
	type BoardReport,
	privateBoardText,
} from "@hudson/platform/whiteboard";
import { canonicalJson, sha256Hex } from "@hudson/protocol/canonical";
import {
	InvestigationDispatch,
	InvestigationLaunch,
	InvestigationSettlement,
	type InvestigationStart,
	InvestigationWake,
} from "@hudson/protocol/investigation";
import * as Schema from "effect/Schema";
import type { DesktopHostBridge } from "../host-bridge.ts";
import type { CodexPipe } from "./codex-pipe.ts";
import { BoardFault } from "./document.ts";
import { type Folder, folderIndex, verifyFolder } from "./folder.ts";
import { Investigators } from "./investigators.ts";
import { type ProjectAccess, projectIndex, verifyProject } from "./project.ts";
import { scheduleClockTimeout } from "./session-gate.ts";

export const Question = Schema.Struct({
	question: Schema.NonEmptyString.check(Schema.isMaxLength(1024), Schema.isPattern(/\S/u)),
	source: Schema.Literals(["project", "folder", "both"]),
	diagram: Schema.Boolean,
	terms: Schema.optionalKey(
		Schema.Array(Schema.NonEmptyString.check(Schema.isMaxLength(72))).check(Schema.isMaxLength(5)),
	),
});

export interface InvestigationAccess {
	readonly host: DesktopHostBridge;
	readonly project?: ProjectAccess;
	readonly folder?: Folder;
}
const failed =
	"Hudson couldn’t complete the investigation. Check the selected sources and local host.";
const unavailable = () => new BoardFault(failed);

function launch(host: DesktopHostBridge, dir: string, signal: AbortSignal) {
	signal.throwIfAborted();
	const [command, ...args] = host.command;
	if (!command) throw unavailable();
	const child = spawn(command, [...args, "--role=whiteboard-mission"], {
		cwd: dir,
		windowsHide: true,
		env: {
			HOME: dir,
			TMPDIR: dir,
			TMP: dir,
			TEMP: dir,
			PATH: process.env.PATH,
			LANG: process.env.LANG,
			SystemRoot: process.env.SystemRoot,
		},
		stdio: ["pipe", "pipe", "pipe"],
	});
	const reader = createInterface({ input: child.stdout, terminal: false });
	const lines = reader[Symbol.asyncIterator]();
	const done = new Promise<boolean>((resolve) => {
		child.once("close", (code) => resolve(code === 0));
		child.once("error", () => resolve(false));
	});
	const stop = () => {
		child.stdin.end();
		if (child.exitCode === null && child.signalCode === null) {
			const timer = scheduleClockTimeout(1800, () => {
				if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
			});
			child.once("close", () => timer.cancel());
		}
	};
	signal.addEventListener("abort", stop, { once: true });
	child.stderr.resume();
	for (const stream of [child.stdout, child.stdin, child.stderr])
		stream.on("error", () => reader.close());
	const exchange = async <S extends Schema.Decoder<unknown>>(value: unknown, schema: S) => {
		signal.throwIfAborted();
		if (!child.stdin.writable) throw unavailable();
		child.stdin.write(`${JSON.stringify(value)}\n`);
		const next = await lines.next();
		signal.throwIfAborted();
		if (next.done || next.value.length > 32768) throw unavailable();
		return Schema.decodeUnknownSync(schema)(JSON.parse(next.value), { onExcessProperty: "error" });
	};
	return {
		exchange,
		done,
		close: () => {
			signal.removeEventListener("abort", stop);
			if (!signal.aborted) stop();
			reader.close();
		},
	};
}

export class Investigation {
	private readonly controller = new AbortController();
	private question = "";
	private readonly signal = AbortSignal.any([this.controller.signal, AbortSignal.timeout(90000)]);
	readonly team: Investigators;
	constructor(
		private readonly access: InvestigationAccess,
		private readonly pipe: CodexPipe,
		voice: string,
		private readonly notify: (event: BoardInvestigation) => void,
	) {
		this.team = new Investigators(pipe, voice, this.signal);
	}

	cancel() {
		if (this.controller.signal.aborted) return;
		this.controller.abort();
		if (this.question)
			this.notify({
				question: this.question,
				status: "stopped",
				message: "Investigation stopped.",
			});
	}

	async run({ question, source, diagram, terms = [] }: typeof Question.Type) {
		const { signal, team } = this;
		const { host } = this.access;
		const project = source === "folder" ? undefined : this.access.project;
		const folder = source === "project" ? undefined : this.access.folder;
		if ((source !== "folder" && !project) || (source !== "project" && !folder))
			throw new BoardFault("Choose only sources the user shared.");
		if (privateBoardText(question) || terms.some(privateBoardText))
			throw new BoardFault("Remove credentials from the question.");
		this.question = question;
		const progress = (message: string) => {
			signal.throwIfAborted();
			this.notify({ question, status: "working", message });
		};
		let peer: ReturnType<typeof launch> | undefined;
		try {
			progress("Checking sources…");
			const files = folder ? folderIndex(folder, signal).catch(() => undefined) : undefined;
			const home = project ? await projectIndex(host, project, signal) : undefined;
			const sources: InvestigationStart["sources"][number][] = [];
			if (home) sources.push("project");
			if (folder) sources.push("folder");
			const start: InvestigationStart = {
				question,
				sources,
				...(home ? { project: home.project } : {}),
			};
			peer = launch(host, this.pipe.cwd, signal);
			const dispatch = await peer.exchange(start, InvestigationDispatch);
			if (dispatch.brief !== question) throw unavailable();
			const assignments = sources.map((source) => ({ source, task: dispatch.brief }));
			const { workers } = await peer.exchange({ assignments }, InvestigationLaunch);
			if (
				workers.length !== assignments.length ||
				workers.some((w, i) => w.source !== assignments[i]?.source || w.task !== dispatch.brief)
			)
				throw unavailable();
			progress(workers.length === 1 ? "One worker investigating…" : "Two workers investigating…");
			const contributions = await Promise.all(
				workers.map(async (assignment) => {
					const index = assignment.source === "project" ? home?.index : await files;
					signal.throwIfAborted();
					if (!index)
						return {
							report: {
								source: assignment.source,
								threadId: assignment.threadId,
								task: assignment.task,
								summary: "No readable files were found in the chosen folder.",
								outcome: "failed" as const,
								citations: [],
							},
						};
					return team.work(assignment, index, terms, diagram && workers.length === 1);
				}),
			);
			const reports: BoardReport[] = contributions.map(({ report }) => report);
			const submitted = reports.map(({ threadId, summary, outcome, citations }) => ({
				threadId,
				summary,
				outcome,
				evidenceDigest: sha256Hex(canonicalJson(citations)),
			}));
			const wake = await peer.exchange({ reports: submitted }, InvestigationWake);
			progress("Orchestrator checking evidence…");
			const answer = await team.reconcile(
				question,
				wake,
				reports,
				diagram && reports.every((r) => r.outcome === "succeeded"),
			);
			const settlement = await peer.exchange({ summary: answer.summary }, InvestigationSettlement);
			if (
				!(await peer.done) ||
				settlement.missionId !== dispatch.missionId ||
				settlement.receipts.length !== reports.length ||
				settlement.summary !== answer.summary ||
				!submitted.every((r) =>
					settlement.receipts.some(
						(receipt) =>
							receipt.threadId === r.threadId &&
							receipt.digest ===
								sha256Hex(canonicalJson([r.outcome, 1, r.evidenceDigest, r.summary])),
					),
				)
			)
				throw unavailable();
			if (project) await verifyProject(host, project, signal);
			if (folder) await verifyFolder(folder);
			signal.throwIfAborted();
			const result: BoardInvestigation = {
				question,
				status: settlement.outcome,
				message: settlement.summary,
				missionId: settlement.missionId,
				reports,
			};
			this.notify(result);
			return { result, path: contributions.length === 1 ? contributions[0]?.path : answer.path };
		} catch (e) {
			const stopped = this.controller.signal.aborted;
			const message = stopped
				? "Investigation stopped."
				: signal.aborted
					? "The investigation timed out. Try a more specific question."
					: e instanceof BoardFault
						? e.message
						: failed;
			if (!stopped) this.notify({ question, status: "failed", message });
			throw new BoardFault(message);
		} finally {
			team.close();
			peer?.close();
			this.controller.abort();
		}
	}
}
