import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { delimiter, isAbsolute, join } from "node:path";
import { BoardFault } from "./document.ts";

export type Fields = Record<string, unknown>;
export const record = (input: unknown): Fields =>
	typeof input === "object" && input !== null && !Array.isArray(input) ? (input as Fields) : {};

const stopped = "Codex stopped responding. The whiteboard is still saved. Reconnect to continue.";
const unavailable =
	"This Codex sign-in couldn’t start voice. Check voice access in the local Codex app and try again.";
const limit =
	"Voice stopped to protect your included usage. Check the Codex usage page before reconnecting.";
const missing =
	"Hudson needs the local Codex CLI. Install Codex and sign in with ChatGPT to use voice.";

function command() {
	const home = homedir();
	const paths = [
		...(process.env.PATH ?? "").split(delimiter).filter(isAbsolute),
		"/opt/homebrew/bin",
		"/usr/local/bin",
		join(home, ".local", "bin"),
		join(home, ".bun", "bin"),
		"/usr/bin",
		"/bin",
	];
	const exe = paths
		.map((path) => join(path, process.platform === "win32" ? "codex.exe" : "codex"))
		.find((path) => existsSync(path));
	if (!exe) throw new BoardFault(missing);
	const env: NodeJS.ProcessEnv = { HOME: home, PATH: [...new Set(paths)].join(delimiter) };
	for (const name of [
		"USER",
		"LOGNAME",
		"TMPDIR",
		"LANG",
		"LC_CTYPE",
		"USERPROFILE",
		"LOCALAPPDATA",
		"SystemRoot",
		"TEMP",
		"TMP",
	]) {
		const v = process.env[name];
		if (v !== undefined) env[name] = v;
	}
	return { exe, env };
}

function fault(value: unknown) {
	const m = typeof value === "string" ? value : "";
	if (/rate.limit|usage.limit|insufficient.quota|429|credit.balance/i.test(m))
		return new BoardFault(limit);
	if (/login|log.in|unauth|sign.in|401/i.test(m))
		return new BoardFault("Sign in to Codex with ChatGPT on this computer and try again.");
	return new BoardFault(unavailable);
}

interface Pending {
	readonly resolve: (result: Fields) => void;
	readonly reject: (error: BoardFault) => void;
	readonly timer: ReturnType<typeof setTimeout>;
}

export type Incoming = (method: string, params: Fields, id?: string | number) => void;
export class CodexPipe {
	private readonly child: ChildProcessWithoutNullStreams;
	private readonly pending = new Map<number, Pending>();
	private serial = 0;
	private model: string | undefined;
	private listedModels: readonly Fields[] | undefined;
	private accountId: string | undefined;
	private balance: number | undefined;
	private closed = false;
	private buffer = "";
	constructor(
		readonly cwd: string,
		disabled: readonly string[],
		private readonly incoming: Incoming,
		private readonly fail: (error: BoardFault) => void,
	) {
		const { exe, env } = command();
		const args = [
			"app-server",
			"--stdio",
			"-c",
			'model_provider="openai"',
			"-c",
			"notify=[]",
			"-c",
			'web_search="disabled"',
			"-c",
			"agents.enabled=false",
			"-c",
			"analytics.enabled=false",
			"-c",
			"include_environment_context=false",
		];
		for (const key of [
			"hooks",
			"apps",
			"plugins",
			"memories",
			"shell_tool",
			"shell_snapshot",
			"multi_agent_v2",
			"in_app_local_automation",
		])
			args.push("--disable", key);
		for (const key of disabled) args.push("-c", `mcp_servers.${key}.enabled=false`);
		const child = spawn(exe, args, {
			cwd,
			env,
			stdio: ["pipe", "pipe", "pipe"],
			windowsHide: true,
		});
		this.child = child;
		child.stdout.setEncoding("utf8");
		child.stdout.on("data", (chunk: string) => this.read(chunk));
		child.stderr.resume();
		child.once("error", () => this.abort(new BoardFault(missing)));
		child.once("exit", () => this.abort(new BoardFault(stopped)));
		for (const stream of [child.stdin, child.stdout, child.stderr])
			stream.on("error", () => this.abort(new BoardFault(stopped)));
	}

	private read(chunk: string) {
		if (this.closed) return;
		this.buffer += chunk;
		if (this.buffer.length > 16 * 1024 * 1024) {
			this.abort(new BoardFault(stopped));
			return;
		}
		let idx = this.buffer.indexOf("\n");
		while (idx >= 0 && !this.closed) {
			const line = this.buffer.slice(0, idx);
			this.buffer = this.buffer.slice(idx + 1);
			try {
				const msg = record(JSON.parse(line));
				const id = msg.id;
				if (typeof msg.method === "string") {
					this.incoming(
						msg.method,
						record(msg.params),
						typeof id === "string" || typeof id === "number" ? id : undefined,
					);
				} else if (typeof id === "number") {
					const waiting = this.pending.get(id);
					if (waiting) {
						clearTimeout(waiting.timer);
						this.pending.delete(id);
						if (msg.error) waiting.reject(fault(record(msg.error).message));
						else waiting.resolve(record(msg.result));
					}
				}
			} catch {
				this.abort(new BoardFault(stopped));
			}
			idx = this.buffer.indexOf("\n");
		}
	}

	private send(data: Fields) {
		if (this.closed || !this.child.stdin.writable) return;
		this.child.stdin.write(`${JSON.stringify(data)}\n`);
	}

	respond(id: number | string, result?: Fields) {
		this.send(
			result
				? { id, result }
				: {
						id,
						error: { code: -32601, message: "This action isn't available in a whiteboard call." },
					},
		);
	}

	rpc(method: string, params: Fields, timeout = 14000): Promise<Fields> {
		if (this.closed) return Promise.reject(new BoardFault(stopped));
		if (this.pending.size >= 24)
			return Promise.reject(new BoardFault("Codex is busy. Wait a moment before asking again."));
		return new Promise((resolve, reject) => {
			const id = ++this.serial;
			const timer = setTimeout(() => {
				this.pending.delete(id);
				reject(new BoardFault(stopped));
			}, timeout);
			this.pending.set(id, { resolve, reject, timer });
			this.send({ method, id, params });
		});
	}

	toolResult(id: string | number, params: Fields, success: boolean, value: unknown) {
		const text = typeof value === "string" ? value : JSON.stringify(value);
		this.respond(
			id,
			params.supportedResultFormat === "structuredContent"
				? success
					? { success, structuredContent: value }
					: { success, errorMessage: text }
				: { success, contentItems: [{ type: "inputText", text }] },
		);
	}

	private async listModels(): Promise<readonly Fields[]> {
		if (this.listedModels !== undefined) return this.listedModels;
		const response = await this.rpc("model/list", { includeHidden: false, limit: 100 });
		this.listedModels = Array.isArray(response.data) ? response.data.map(record) : [];
		return this.listedModels;
	}

	async reasoningModel() {
		if (this.model) return this.model;
		const configured = process.env.HUDSON_WHITEBOARD_MODEL?.trim();
		if (configured) return configured;
		const choices = await this.listModels();
		const selected = choices.find((choice) => choice.isDefault === true && choice.hidden !== true);
		if (typeof selected?.model !== "string" || !selected.model.trim())
			throw new BoardFault("Codex did not offer a default reasoning model for this sign-in.");
		this.model = selected.model;
		return selected.model;
	}

	async voiceModel(): Promise<string | undefined> {
		const configured = process.env.HUDSON_WHITEBOARD_VOICE_MODEL?.trim();
		if (configured) return configured;
		const choices = await this.listModels();
		const selected = choices.find((choice) => {
			if (choice.hidden === true || typeof choice.model !== "string" || !choice.model.trim()) {
				return false;
			}
			const outputs = Array.isArray(choice.outputModalities)
				? choice.outputModalities
				: Array.isArray(choice.modalities)
					? choice.modalities
					: [];
			return choice.realtime === true || outputs.includes("audio");
		});
		return typeof selected?.model === "string" ? selected.model : undefined;
	}

	async startThread(
		baseInstructions: string,
		developerInstructions: string,
		dynamicTools: readonly unknown[],
	) {
		const model = await this.reasoningModel();
		const result = await this.rpc("thread/start", {
			ephemeral: true,
			cwd: this.cwd,
			modelProvider: "openai",
			model,
			allowProviderModelFallback: false,
			sandbox: "read-only",
			approvalPolicy: "never",
			selectedCapabilityRoots: [],
			environments: [],
			baseInstructions,
			developerInstructions,
			dynamicTools,
			config: { web_search: "disabled", model_reasoning_effort: "low" },
		});
		const thread = record(result.thread);
		if (
			result.model !== model ||
			result.modelProvider !== "openai" ||
			thread.ephemeral !== true ||
			typeof thread.id !== "string" ||
			!thread.id
		)
			throw new BoardFault(`${model} isn’t available in this Codex session. Voice stopped.`);
		this.model = model;
		return thread.id;
	}

	async initialize() {
		await this.rpc("initialize", {
			clientInfo: { name: "hudson", title: "Hudson", version: "1.0.0" },
			capabilities: { experimentalApi: true },
		});
		this.send({ method: "initialized", params: {} });
		return this.verify();
	}

	async verify() {
		const config = record((await this.rpc("config/read", { includeLayers: false })).config);
		const features = record(config.features);
		const endpoint = config.chatgpt_base_url;
		if (
			config.model_provider !== "openai" ||
			config.openai_base_url ||
			config.experimental_realtime_webrtc_call_base_url ||
			config.experimental_realtime_ws_base_url ||
			config.experimental_realtime_ws_model ||
			record(config.model_providers).openai ||
			config.realtime ||
			(endpoint !== undefined &&
				endpoint !== null &&
				endpoint !== "https://chatgpt.com/backend-api" &&
				endpoint !== "https://chatgpt.com/backend-api/") ||
			["hooks", "apps", "plugins", "memories", "shell_tool"].some((k) => features[k] !== false)
		)
			throw new BoardFault(
				"This Codex profile overrides voice, tools or the provider. Use a standard ChatGPT profile for whiteboard calls.",
			);
		const names = Object.entries(record(config.mcp_servers))
			.filter(([, server]) => record(server).enabled !== false)
			.map(([name]) => name);
		if (names.length > 100 || names.some((k) => !/^[a-zA-Z0-9_-]{1,100}$/u.test(k)))
			throw new BoardFault("Couldn’t isolate Codex tools for this call.");
		return names;
	}

	async authorize() {
		const account = record((await this.rpc("account/read", { refreshToken: false })).account);
		if (account.type !== "chatgpt")
			throw new BoardFault(
				"Sign in to Codex with ChatGPT. Whiteboard voice never uses an API key.",
			);
		if (!includedPlan(account.planType))
			throw new BoardFault("Whiteboard voice requires included usage on a personal ChatGPT plan.");
		const usage = await this.rpc(
			"account/rateLimits/read",
			{ excludeResetCreditDetails: true, supportsLunaReserve: false },
			9000,
		);
		if (typeof usage.accountId !== "string" || !usage.accountId.trim()) throw new BoardFault(limit);
		if (this.accountId && this.accountId !== usage.accountId)
			throw new BoardFault("Your Codex account changed. Reconnect to start a new conversation.");
		this.accountId = usage.accountId;
		const limits = record(usage.rateLimits);
		if (usage.ordinaryUsageAllowed !== true || !this.usable(limits, true))
			throw new BoardFault(limit);
	}

	usable(limits: Fields, requireWindow = false) {
		if (limits.planType != null && !includedPlan(limits.planType)) return false;
		const reported = record(limits.credits).balance;
		if (typeof reported === "string" && reported.trim() && Number.isFinite(Number(reported))) {
			const next = Number(reported);
			if (this.balance !== undefined && next < this.balance) return false;
			this.balance = next;
		}
		return usable(limits, requireWindow);
	}

	private abort(e: BoardFault) {
		if (this.closed) return;
		this.close();
		this.fail(e);
	}

	close() {
		if (this.closed) return;
		this.closed = true;
		for (const waiting of this.pending.values()) {
			clearTimeout(waiting.timer);
			waiting.reject(new BoardFault(stopped));
		}
		this.pending.clear();
		this.buffer = "";
		const child = this.child;
		child.stdin.end();
		if (child.exitCode === null && child.signalCode === null) {
			const timer = setTimeout(() => {
				if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
			}, 1800);
			timer.unref();
			child.once("exit", () => clearTimeout(timer));
		}
	}
}

function includedPlan(plan: unknown) {
	return (
		typeof plan === "string" && ["free", "go", "plus", "pro", "prolite", "promax"].includes(plan)
	);
}
function usable(limits: Fields, requireWindow: boolean) {
	const main = record(limits.primary).usedPercent;
	const secondary = record(limits.secondary).usedPercent;
	const valid = (v: unknown) => typeof v === "number" && v >= 0 && v < 95;
	return (
		!limits.rateLimitReachedType &&
		!limits.spendControlReached &&
		(main === undefined ? !requireWindow : valid(main)) &&
		(secondary === undefined || valid(secondary))
	);
}

export async function isolatedCodex(
	cwd: string,
	launch: (pipe: CodexPipe) => void,
	incoming: Incoming,
	fail: (error: BoardFault) => void,
	check: () => void,
) {
	const open = (disabled: readonly string[]) => {
		const pipe = new CodexPipe(cwd, disabled, incoming, fail);
		launch(pipe);
		return pipe;
	};
	let pipe = open([]);
	const names = await pipe.initialize();
	check();
	if (names.length) {
		pipe.close();
		pipe = open(names);
		if ((await pipe.initialize()).length)
			throw new BoardFault("Couldn’t isolate Codex tools for this call.");
		check();
	}
	await pipe.authorize();
	check();
	return pipe;
}

export function privateDirectory() {
	const path = mkdtempSync(join(tmpdir(), "hudson-voice-"));
	return { path, release: () => rmSync(path, { recursive: true, force: true }) };
}
