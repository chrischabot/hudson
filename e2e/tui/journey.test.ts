import { expect, test } from "bun:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startHost, until } from "../executive/driver/host.ts";
import { startResponses } from "../executive/fixtures/responses.ts";

const MAIN = new URL("../../apps/cli/src/main.ts", import.meta.url).pathname;
const PROFILE = "prof_aaaaaaaaaaaaaaaaaaaaaaaaaa";
const COLS = 140;
const ROWS = 34;
const HEAD = "The Nile is the longest river";
const TAIL = " in Africa.";
const SLOW = "Counting one two three";

class Screen {
	private main = Screen.blank();
	private alt = Screen.blank();
	private altActive = false;
	private row = 0;
	private col = 0;
	private state: "text" | "esc" | "csi" | "string" | "stringEsc" = "text";
	private params = "";
	private readonly decoder = new TextDecoder();

	private static blank() {
		return Array.from({ length: ROWS }, () => Array<string>(COLS).fill(" "));
	}

	private get cells() {
		return this.altActive ? this.alt : this.main;
	}

	feed(bytes: Uint8Array) {
		for (const ch of this.decoder.decode(bytes, { stream: true })) this.step(ch);
	}

	text(screen: "visible" | "main" = "visible") {
		const cells = screen === "main" ? this.main : this.cells;
		return cells.map((line) => line.join("")).join("\n");
	}

	private step(ch: string) {
		switch (this.state) {
			case "esc":
				if (ch === "[") {
					this.state = "csi";
					this.params = "";
				} else
					this.state = ch === "]" || ch === "P" || ch === "_" || ch === "^" ? "string" : "text";
				return;
			case "string":
				if (ch === "\x07") this.state = "text";
				else if (ch === "\x1b") this.state = "stringEsc";
				return;
			case "stringEsc":
				this.state = ch === "\\" ? "text" : "string";
				return;
			case "csi":
				if (ch >= "@" && ch <= "~") {
					this.state = "text";
					this.csi(ch);
				} else this.params += ch;
				return;
		}
		if (ch === "\x1b") this.state = "esc";
		else if (ch === "\r") this.col = 0;
		else if (ch === "\n") this.lineFeed();
		else if (ch >= " ") {
			if (this.col >= COLS) {
				this.col = 0;
				this.lineFeed();
			}
			const line = this.cells[this.row];
			if (line) line[this.col] = ch;
			this.col += 1;
		}
	}

	private lineFeed() {
		if (this.row < ROWS - 1) this.row += 1;
		else {
			this.cells.shift();
			this.cells.push(Array<string>(COLS).fill(" "));
		}
	}

	private csi(final: string) {
		const numbers = this.params.replace(/^[?>]/u, "").split(";").map(Number);
		if (final === "H" || final === "f") {
			this.row = Math.min(ROWS - 1, Math.max(0, (numbers[0] || 1) - 1));
			this.col = Math.min(COLS - 1, Math.max(0, (numbers[1] || 1) - 1));
		} else if (final === "J" && numbers[0] === 2) {
			for (const line of this.cells) line.fill(" ");
		} else if (final === "K") {
			this.cells[this.row]?.fill(" ", this.col);
		} else if ((final === "h" || final === "l") && this.params === "?1049") {
			const entering = final === "h";
			if (entering && !this.altActive) this.alt = Screen.blank();
			this.altActive = entering;
		}
	}
}

const sse = (events: readonly Record<string, unknown>[]) =>
	new TextEncoder().encode(
		events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""),
	);

const streamed = (head: string, rest: Promise<string | undefined>) => {
	const response = { id: `resp_${crypto.randomUUID()}`, model: "gpt-5.2-codex" };
	return new Response(
		new ReadableStream({
			async start(controller) {
				controller.enqueue(
					sse([
						{ type: "response.created", response },
						{ type: "response.output_text.delta", output_index: 0, delta: head },
					]),
				);
				const tail = await rest;
				if (tail === undefined) return;
				controller.enqueue(
					sse([
						{ type: "response.output_text.delta", output_index: 0, delta: tail },
						{
							type: "response.completed",
							response: {
								...response,
								output: [
									{ type: "message", content: [{ type: "output_text", text: head + tail }] },
								],
								usage: {
									input_tokens: 100,
									output_tokens: 8,
									total_tokens: 108,
									input_tokens_details: { cached_tokens: 0 },
								},
							},
						},
					]),
				);
				controller.close();
			},
		}),
		{ headers: { "Content-Type": "text/event-stream" } },
	);
};

const lastUserText = (request: Record<string, unknown>) =>
	JSON.stringify(
		(request.input as { role?: string; content?: unknown }[]).findLast(
			(item) => item.role === "user",
		)?.content ?? "",
	);

test("the terminal UI sends, streams, approves, interrupts and hands the terminal to a command", async () => {
	const release = Promise.withResolvers<string | undefined>();
	const hang = Promise.withResolvers<string | undefined>();
	let marker = "";
	const { endpoint } = startResponses((request) => {
		const raw = JSON.stringify(request);
		if (raw.includes("Give this conversation a title")) return JSON.stringify({ title: "Rivers" });
		const asked = lastUserText(request);
		if (asked.includes("Which river")) return streamed(HEAD, release.promise);
		if (asked.includes("Count slowly")) return streamed(SLOW, hang.promise);
		if (asked.includes("Force push")) {
			const output = (request.input as { call_id?: string; output?: string }[]).findLast(
				(item) => item.call_id === "push-1" && typeof item.output === "string",
			)?.output;
			if (output === undefined)
				return [
					{
						name: "exec_command",
						id: "push-1",
						args: {
							cmd: `echo run >> ${marker}; git push --force origin main; true`,
							yield_time_ms: 30000,
						},
					},
				];
			return "Push finished after approval.";
		}
		return "Back from the shell.";
	});
	const host = await startHost(endpoint.url.origin);
	marker = join(host.home, "push.log");
	const screen = new Screen();
	let tui: ReturnType<typeof Bun.spawn> | undefined;
	try {
		const threadId = "thr_01J9MANT000000000000000701";
		await host.call("thread.create", { threadId, title: "Rivers", inferenceProfileId: PROFILE });
		await host.call("access.set", { threadId, setting: { level: "full" } });
		await host.call("thread.create", {
			threadId: "thr_01J9MANT000000000000000702",
			title: "Rivers of Europe",
			inferenceProfileId: PROFILE,
		});
		const entries = async () =>
			(
				(await host.call("thread.entries", {
					thread: threadId,
					conversation: "active",
					bodies: "full",
				})) as {
					entries: { id: number; kind: string; payload: { text?: string; outcome?: string } }[];
				}
			).entries;
		const shows = (needle: string, which: "visible" | "main" = "visible", timeout = 30000) =>
			until(async () => (screen.text(which).includes(needle) ? true : undefined), timeout).catch(
				(error: unknown) => {
					throw new Error(
						`The terminal never showed ${JSON.stringify(needle)}:\n${screen.text(which)}`,
						{
							cause: error,
						},
					);
				},
			);

		tui = Bun.spawn([process.execPath, MAIN, "tui", "--thread", threadId], {
			env: {
				PATH: process.env.PATH ?? "/usr/bin:/bin",
				HUDSON_HOME: host.home,
				TERM: "xterm-256color",
				LANG: "en_US.UTF-8",
				SHELL: "/bin/sh",
			},
			terminal: { cols: COLS, rows: ROWS, data: (_terminal, bytes) => screen.feed(bytes) },
		});
		const terminal = tui.terminal;
		if (!terminal) throw new Error("The TUI has no terminal");
		const type = async (text: string) => {
			terminal.write(text);
			await Bun.sleep(150);
			terminal.write("\r");
		};

		await shows("Threads 2");
		await shows("F1 help · Ctrl+C quit");
		expect(screen.text()).toContain("Rivers of Europe");
		expect(screen.text()).not.toContain("LEADER");
		expect(screen.text()).not.toContain("Session details");

		terminal.write("\x1bOP");
		for (const line of ["Keys and commands", "!command", "Ctrl+N", "hudson project open"])
			await shows(line);
		terminal.write("\x1b");
		await until(async () => (screen.text().includes("Keys and commands") ? undefined : true));
		terminal.write("\x1b[44;5u");
		await shows(
			"Settings is not available in the terminal; open the room with hudson project open",
		);
		expect(screen.text()).not.toContain("Settings:");

		terminal.write("\x1b[1;3B");
		await shows("┌─Rivers of Europe─");
		const pick = async (move: string) => {
			terminal.write("\x0b");
			await shows("Search (");
			terminal.write("Rivers");
			await shows("[thread] Rivers of Europe");
			await shows("> [thread] Rivers");
			const first = screen.text().includes("> [thread] Rivers of Europe")
				? "Rivers of Europe"
				: "Rivers";
			terminal.write(move);
			if (move) await shows(`> [thread] ${first === "Rivers" ? "Rivers of Europe" : "Rivers"}`);
			terminal.write("\r");
			return move ? (first === "Rivers" ? "Rivers of Europe" : "Rivers") : first;
		};
		const second = await pick("\x1b[B");
		await shows(`┌─${second}─`);
		const back = second === "Rivers" ? await pick("\x1b[B") : await pick("");
		expect(back).toBe("Rivers");
		await shows("┌─Rivers─");
		await type("Which river is longest?");
		await shows(`[LIVE*] ${HEAD}`);
		expect((await entries()).some((entry) => entry.kind === "assistant")).toBe(false);
		release.resolve(TAIL);
		await shows(`${HEAD}${TAIL}`);
		await until(async () => (screen.text().includes("[LIVE") ? undefined : true));

		await type("Force push main.");
		await shows("Approval needed");
		terminal.write("1");
		await shows("Push finished after approval.");
		expect((await readFile(marker, "utf8")).trim().split("\n")).toEqual(["run"]);
		expect(screen.text()).not.toContain("Approval needed");

		await type("Count slowly.");
		await shows(`[LIVE*] ${SLOW}`);
		terminal.write("\x1b");
		await until(async () =>
			(await entries()).some(
				(entry) => entry.kind === "notice" && entry.payload.outcome === "interrupted",
			)
				? true
				: undefined,
		);
		await until(async () => (screen.text().includes("[LIVE") ? undefined : true));

		await type("!echo hudson-pty-$((6*7))");
		await shows("hudson-pty-42", "main");
		await shows("Press Enter to return to Hudson", "main");
		expect(screen.text()).not.toContain("Threads 2");
		terminal.write("\r");
		await shows("exited with code 0");
		expect(screen.text()).toContain("Threads 2");

		await type("Anything else?");
		await shows("Back from the shell.");

		terminal.write("\x0e");
		await shows("┌─New thread─");
		await shows("press Enter to start the thread");
		await type("Plan a trip to the coast.");
		await shows("You  Plan a trip to the coast.");
		await shows("Threads 3");
		const listed = (await host.call("thread.list", { limit: 50 })) as {
			threads: { threadId: string }[];
		};
		const started = listed.threads.find(
			(thread) => !thread.threadId.startsWith("thr_01J9MANT0000000000000007"),
		);
		if (!started) throw new Error("The terminal UI did not start a thread");
		const startedEntries = (await host.call("thread.entries", {
			thread: started.threadId,
			conversation: "active",
			bodies: "full",
		})) as { entries: { kind: string; payload: { text?: string } }[] };
		expect(
			startedEntries.entries.some(
				(entry) => entry.kind === "user" && entry.payload.text === "Plan a trip to the coast.",
			),
		).toBe(true);

		terminal.write("\x03");
		expect(await tui.exited).toBe(0);
	} finally {
		hang.resolve(undefined);
		release.resolve(undefined);
		tui?.kill();
		await host.stop();
		endpoint.stop(true);
	}
}, 180000);

test("the terminal UI says how to start a daemon that is not running", async () => {
	const home = await mkdtemp(join(tmpdir(), "hh-tui-nodaemon-"));
	try {
		const screen = new Screen();
		const tui = Bun.spawn([process.execPath, MAIN, "tui"], {
			env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HUDSON_HOME: home, TERM: "xterm-256color" },
			terminal: { cols: COLS, rows: ROWS, data: (_terminal, bytes) => screen.feed(bytes) },
		});
		expect(await tui.exited).toBe(69);
		await until(async () =>
			screen
				.text("main")
				.includes("The Hudson daemon is not running; start it with hudson daemon run.")
				? true
				: undefined,
		);
	} finally {
		await rm(home, { recursive: true, force: true });
	}
}, 60000);
